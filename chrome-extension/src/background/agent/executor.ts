// src/background/agent/executor.ts

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { type ActionResult, AgentContext, type AgentOptions } from './types';
import { NavigatorAgent, NavigatorActionRegistry } from './agents/navigator';
import { PlannerAgent, type PlannerOutput } from './agents/planner';
import { ValidatorAgent } from './agents/validator';
import { NavigatorPrompt } from './prompts/navigator';
import { PlannerPrompt } from './prompts/planner';
import { ValidatorPrompt } from './prompts/validator';
import { createLogger } from '@src/background/log';
import MessageManager from './messages/service';
import type BrowserContext from '../browser/context';
import { ActionBuilder } from './actions/builder';
import { EventManager } from './event/manager';
import { Actors, type EventCallback, EventType, ExecutionState } from './event/types';
import {
  ChatModelAuthError,
  ChatModelForbiddenError,
  ExtensionConflictError,
  RequestCancelledError,
} from './agents/errors';
import { wrapUntrustedContent } from './messages/utils';
import { URLNotAllowedError } from '../browser/views';
import { chatHistoryStore } from '@extension/storage/lib/chat';
import type { AgentStepHistory } from './history';
import type { GeneralSettingsConfig } from '@extension/storage';

import { RouteManager, RouteContext } from './routeManager';
import { RouteMatchResult } from './types';

const logger = createLogger('Executor');

export interface ExecutorExtraArgs {
  plannerLLM?: BaseChatModel;
  validatorLLM?: BaseChatModel;
  extractorLLM?: BaseChatModel;
  agentOptions?: Partial<AgentOptions>;
  generalSettings?: GeneralSettingsConfig;
}

export class Executor {
  private readonly navigator: NavigatorAgent;
  private readonly planner: PlannerAgent;
  private readonly validator: ValidatorAgent;
  private readonly context: AgentContext;
  private readonly plannerPrompt: PlannerPrompt;
  private readonly navigatorPrompt: NavigatorPrompt;
  private readonly validatorPrompt: ValidatorPrompt;
  private readonly generalSettings: GeneralSettingsConfig | undefined;
  private tasks: string[] = [];

  constructor(
    task: string,
    taskId: string,
    browserContext: BrowserContext,
    navigatorLLM: BaseChatModel,
    extraArgs?: Partial<ExecutorExtraArgs>,
  ) {
    const messageManager = new MessageManager();

    const plannerLLM = extraArgs?.plannerLLM ?? navigatorLLM;
    const validatorLLM = extraArgs?.validatorLLM ?? navigatorLLM;
    const extractorLLM = extraArgs?.extractorLLM ?? navigatorLLM;
    const eventManager = new EventManager();
    const context = new AgentContext(
      taskId,
      browserContext,
      messageManager,
      eventManager,
      extraArgs?.agentOptions ?? {},
    );

    this.generalSettings = extraArgs?.generalSettings;
    this.tasks.push(task);
    this.navigatorPrompt = new NavigatorPrompt(context.options.maxActionsPerStep);
    this.plannerPrompt = new PlannerPrompt();
    this.validatorPrompt = new ValidatorPrompt(task);

    const actionBuilder = new ActionBuilder(context, extractorLLM);
    const navigatorActionRegistry = new NavigatorActionRegistry(actionBuilder.buildDefaultActions());

    this.navigator = new NavigatorAgent(navigatorActionRegistry, {
      chatLLM: navigatorLLM,
      context: context,
      prompt: this.navigatorPrompt,
    });

    this.planner = new PlannerAgent({
      chatLLM: plannerLLM,
      context: context,
      prompt: this.plannerPrompt,
    });

    this.validator = new ValidatorAgent({
      chatLLM: validatorLLM,
      context: context,
      prompt: this.validatorPrompt,
    });

    this.context = context;
    this.context.messageManager.initTaskMessages(this.navigatorPrompt.getSystemMessage(), task);
  }

  subscribeExecutionEvents(callback: EventCallback): void {
    this.context.eventManager.subscribe(EventType.EXECUTION, callback);
  }

  clearExecutionEvents(): void {
    this.context.eventManager.clearSubscribers(EventType.EXECUTION);
  }

  addFollowUpTask(task: string): void {
    this.tasks.push(task);
    this.context.messageManager.addNewTask(task);
    this.validatorPrompt.addFollowUpTask(task);
    this.context.actionResults = this.context.actionResults.filter(result => result.includeInMemory);
  }

  async execute(): Promise<void> {
    logger.info(`🚀 Executing task: ${this.tasks[this.tasks.length - 1]}`);
    const context = this.context;
    context.nSteps = 0;
    const allowedMaxSteps = this.context.options.maxSteps;

    try {
      this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_START, this.context.taskId);

      let done = false;
      let step = 0;
      let validatorFailed = false;
      let webTask = undefined;

      for (step = 0; step < allowedMaxSteps; step++) {
        context.stepInfo = {
          stepNumber: context.nSteps,
          maxSteps: context.options.maxSteps,
        };

        logger.info(`🔄 Step ${step + 1} / ${allowedMaxSteps}`);
        if (await this.shouldStop()) break;

        if (this.planner && (context.nSteps % context.options.planningInterval === 0 || validatorFailed)) {
          validatorFailed = false;
          let positionForPlan = 0;
          if (this.tasks.length > 1 || step > 0) {
            await this.navigator.addStateMessageToMemory();
            positionForPlan = this.context.messageManager.length() - 1;
          } else {
            positionForPlan = this.context.messageManager.length();
          }

          const planOutput = await this.planner.execute();
          if (planOutput.result) {
            const observation = wrapUntrustedContent(planOutput.result.observation);
            const plan: PlannerOutput = {
              ...planOutput.result,
              observation,
            };
            this.context.messageManager.addPlan(JSON.stringify(plan), positionForPlan);

            if (webTask === undefined) {
              webTask = planOutput.result.web_task;
            }

            if (planOutput.result.done) {
              done = true;
              this.validator.setPlan(planOutput.result.next_steps);
            } else {
              this.validator.setPlan(null);
              done = false;
            }

            if (!webTask && planOutput.result.done) break;
          }
        }

        if (!done) {
          done = await this.navigate();
        }

        if (done && this.context.options.validateOutput && !this.context.stopped && !this.context.paused) {
          const validatorOutput = await this.validator.execute();
          if (validatorOutput.result?.is_valid) {
            logger.info('✅ Task completed successfully');
            break;
          }
          validatorFailed = true;
          context.consecutiveValidatorFailures++;
          if (context.consecutiveValidatorFailures >= context.options.maxValidatorFailures) {
            logger.error(`Stopping due to ${context.options.maxValidatorFailures} consecutive validator failures`);
            throw new Error('Too many failures of validation');
          }
        }
      }

      if (done) {
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_OK, this.context.taskId);
      } else if (step >= allowedMaxSteps) {
        logger.info('❌ Task failed: Max steps reached');
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, 'Task failed: Max steps reached');
      } else if (this.context.stopped) {
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_CANCEL, 'Task cancelled');
      } else {
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_PAUSE, 'Task paused');
      }
    } catch (error) {
      if (error instanceof RequestCancelledError) {
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_CANCEL, 'Task cancelled');
      } else {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, `Task failed: ${errorMessage}`);
      }
    } finally {
      if (import.meta.env.DEV) {
        logger.debug('Executor history', JSON.stringify(this.context.history, null, 2));
      }
      if (this.generalSettings?.replayHistoricalTasks) {
        const historyString = JSON.stringify(this.context.history);
        logger.info(`Executor history size: ${historyString.length}`);
        await chatHistoryStore.storeAgentStepHistory(this.context.taskId, this.tasks[0], historyString);
      } else {
        logger.info('Replay historical tasks is disabled, skipping history storage');
      }
    }
  }

  private async navigate(): Promise<boolean> {
    const context = this.context;
    try {
      if (context.paused || context.stopped) return false;
      const navOutput = await this.navigator.execute();
      if (context.paused || context.stopped) return false;
      context.nSteps++;
      if (navOutput.error) throw new Error(navOutput.error);
      context.consecutiveFailures = 0;
      if (navOutput.result?.done) return true;
    } catch (error) {
      logger.error(`Failed to execute step: ${error}`);
      if (
        error instanceof ChatModelAuthError ||
        error instanceof ChatModelForbiddenError ||
        error instanceof URLNotAllowedError ||
        error instanceof RequestCancelledError ||
        error instanceof ExtensionConflictError
      ) {
        throw error;
      }
      context.consecutiveFailures++;
      logger.error(`Failed to execute step: ${error}`);
      if (context.consecutiveFailures >= context.options.maxFailures) {
        throw new Error('Max failures reached');
      }
    }
    return false;
  }

  private async shouldStop(): Promise<boolean> {
    if (this.context.stopped) {
      logger.info('Agent stopped');
      return true;
    }
    while (this.context.paused) {
      await new Promise(resolve => setTimeout(resolve, 200));
      if (this.context.stopped) return true;
    }
    if (this.context.consecutiveFailures >= this.context.options.maxFailures) {
      logger.error(`Stopping due to ${this.context.options.maxFailures} consecutive failures`);
      return true;
    }
    return false;
  }

  async cancel(): Promise<void> {
    this.context.stop();
  }

  async resume(): Promise<void> {
    this.context.resume();
  }

  async pause(): Promise<void> {
    this.context.pause();
  }

  async cleanup(): Promise<void> {
    try {
      await this.context.browserContext.cleanup();
    } catch (error) {
      logger.error(`Failed to cleanup browser context: ${error}`);
    }
  }

  async getCurrentTaskId(): Promise<string> {
    return this.context.taskId;
  }

  async replayHistory(
    sessionId: string,
    maxRetries = 3,
    skipFailures = true,
    delayBetweenActions = 2.0,
  ): Promise<ActionResult[]> {
    const results: ActionResult[] = [];
    const replayLogger = createLogger('Executor:replayHistory');

    logger.info('replay task', this.tasks[0]);

    try {
      const historyFromStorage = await chatHistoryStore.loadAgentStepHistory(sessionId);
      if (!historyFromStorage) {
        throw new Error('History not found');
      }

      const history = JSON.parse(historyFromStorage.history) as AgentStepHistory;
      if (history.history.length === 0) {
        throw new Error('History is empty');
      }
      logger.debug(`🔄 Replaying history: ${JSON.stringify(history, null, 2)}`);
      this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_START, this.context.taskId);

      for (let i = 0; i < history.history.length; i++) {
        const historyItem = history.history[i];

        if (this.context.stopped) {
          replayLogger.info('Replay stopped by user');
          break;
        }

        const stepResults = await this.navigator.executeHistoryStep(
          historyItem,
          i,
          history.history.length,
          maxRetries,
          delayBetweenActions * 1000,
          skipFailures,
        );

        results.push(...stepResults);

        if (this.context.stopped) {
          break;
        }
      }

      if (this.context.stopped) {
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_CANCEL, 'Replay cancelled');
      } else {
        this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_OK, 'Replay completed');
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      replayLogger.error(`Replay failed: ${errorMessage}`);
      this.context.emitEvent(Actors.SYSTEM, ExecutionState.TASK_FAIL, `Replay failed: ${errorMessage}`);
    }

    return results;
  }
}

// -----------------------------------------------------------------------------
// Route-aware AgentExecutor and Utilities
// -----------------------------------------------------------------------------

export class AgentExecutor {
  private routeHistory: RouteContext[] = [];
  private currentRouteContext?: RouteContext;

  // All existing Executor methods and properties remain available...

  /**
   * Enhanced execution with route awareness
   */
  async executeWithRoutes(userPrompt: string, context: any): Promise<any> {
    const routeAnalysis = this.analyzeRouteRequirements(userPrompt);

    this.currentRouteContext = RouteManager.createRouteContext(
      routeAnalysis.route,
      routeAnalysis.matchedTriggers,
      routeAnalysis.confidence,
      this.extractCurrentRoute(context),
    );

    const plannerResult = await this.plannerAgent.planWithRoutes(userPrompt, {
      ...context,
      routeContext: this.currentRouteContext,
    });

    const navigatorResult = await this.navigatorAgent.navigateWithRoute(
      userPrompt,
      context,
      plannerResult.suggestedRoute,
    );

    const validatorResult = await this.validatorAgent.validateWithRoute(
      userPrompt,
      navigatorResult.action,
      context,
      this.currentRouteContext.targetRoute,
    );

    this.updateRouteHistory();

    return {
      ...validatorResult,
      routeContext: this.currentRouteContext,
      routeHistory: this.getRecentRouteHistory(),
      executionMetadata: {
        routeAnalysis,
        routeConfidence: routeAnalysis.confidence,
        routeTransitions: this.getRouteTransitions(),
      },
    };
  }

  private analyzeRouteRequirements(userPrompt: string): RouteMatchResult {
    return RouteManager.findMatchingRoute(userPrompt);
  }

  private extractCurrentRoute(context: any): string | undefined {
    const currentUrl = context?.currentTab?.url || context?.url;
    if (!currentUrl) return undefined;

    try {
      const url = new URL(currentUrl);
      return url.pathname;
    } catch {
      return undefined;
    }
  }

  private updateRouteHistory(): void {
    if (this.currentRouteContext) {
      this.routeHistory.push({
        ...this.currentRouteContext,
        timestamp: Date.now(),
      });

      if (this.routeHistory.length > 10) {
        this.routeHistory = this.routeHistory.slice(-10);
      }
    }
  }

  private getRecentRouteHistory(limit: number = 5): RouteContext[] {
    return this.routeHistory.slice(-limit);
  }

  private getRouteTransitions(): Array<{ from: string; to: string; timestamp: number }> {
    const transitions = [];
    for (let i = 1; i < this.routeHistory.length; i++) {
      const prev = this.routeHistory[i - 1];
      const curr = this.routeHistory[i];
      if (prev.targetRoute !== curr.targetRoute) {
        transitions.push({
          from: prev.targetRoute,
          to: curr.targetRoute,
          timestamp: curr.timestamp,
        });
      }
    }
    return transitions;
  }

  async handleRouteExecutionError(error: any, context: RouteContext): Promise<any> {
    console.error('Route execution error:', error);

    const routeInfo = RouteManager.getRouteInfo(context.targetRoute);
    if (routeInfo) {
      const alternatives = RouteManager.getRoutesByCategory(routeInfo.category)
        .filter(r => r.route !== context.targetRoute)
        .slice(0, 2);

      if (alternatives.length > 0) {
        console.log(`Trying alternative route: ${alternatives[0].route}`);

        const alternativeContext = RouteManager.createRouteContext(
          alternatives[0].route,
          alternatives[0].triggers,
          0.7,
          context.currentRoute,
        );

        return this.executeWithRoutes(`Navigate to ${alternatives[0].route}`, {
          routeContext: alternativeContext,
        });
      }
    }

    const defaultContext = RouteManager.createRouteContext(
      RouteManager.defaultRoute,
      ['default', 'fallback'],
      0.5,
      context.currentRoute,
    );

    return this.executeWithRoutes(`Navigate to dashboard`, {
      routeContext: defaultContext,
    });
  }

  getRouteExecutionStats(): {
    totalExecutions: number;
    routeDistribution: Record<string, number>;
    averageConfidence: number;
    successfulTransitions: number;
  } {
    const routeDistribution: Record<string, number> = {};
    let totalConfidence = 0;
    let successfulTransitions = 0;

    for (const ctx of this.routeHistory) {
      routeDistribution[ctx.targetRoute] = (routeDistribution[ctx.targetRoute] || 0) + 1;
      totalConfidence += ctx.confidence;
      if (ctx.confidence > 0.7) {
        successfulTransitions++;
      }
    }

    return {
      totalExecutions: this.routeHistory.length,
      routeDistribution,
      averageConfidence: this.routeHistory.length > 0 ? totalConfidence / this.routeHistory.length : 0,
      successfulTransitions,
    };
  }

  clearRouteHistory(): void {
    this.routeHistory = [];
    this.currentRouteContext = undefined;
  }

  getCurrentRouteContext(): RouteContext | undefined {
    return this.currentRouteContext;
  }

  setRouteContext(context: RouteContext): void {
    this.currentRouteContext = context;
  }

  validateRouteTransition(fromRoute: string, toRoute: string): boolean {
    return RouteManager.isValidTransition(fromRoute, toRoute);
  }

  getRouteContextSuggestions(userPrompt: string): RouteMatchResult[] {
    return RouteManager.getRouteSuggestions(userPrompt, 3);
  }

  // All other existing methods remain unchanged...
}

/**
 * Utility functions for route-aware execution
 */
export const RouteExecutionUtils = {
  createRouteAwareContext(baseContext: any, routeContext: RouteContext): any {
    return {
      ...baseContext,
      routeContext,
      routing: {
        currentRoute: routeContext.currentRoute,
        targetRoute: routeContext.targetRoute,
        confidence: routeContext.confidence,
        category: routeContext.category,
      },
    };
  },

  extractRouteInfo(result: any): { route?: string; confidence?: number; category?: string } {
    return {
      route: result.routeContext?.targetRoute,
      confidence: result.routeContext?.confidence,
      category: result.routeContext?.category,
    };
  },

  isRouteNavigationSuccessful(result: any): boolean {
    return result.routeContext?.confidence > 0.7 && result.is_valid === true;
  },
};
