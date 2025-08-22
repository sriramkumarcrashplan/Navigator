// UPDATE TO: src/background/agent/agents/planner.ts

import { BaseAgent, type BaseAgentOptions, type ExtraAgentOptions } from './base';
import { createLogger } from '@src/background/log';
import { z } from 'zod';
import type { AgentOutput } from '../types';
import { HumanMessage } from '@langchain/core/messages';
import { Actors, ExecutionState } from '../event/types';
import {
  ChatModelAuthError,
  ChatModelForbiddenError,
  isAbortedError,
  isAuthenticationError,
  isForbiddenError,
  LLM_FORBIDDEN_ERROR_MESSAGE,
  RequestCancelledError,
} from './errors';

import { RouteManager, RouteContext } from '../routeManager';
import { PlannerResponse } from '../types';
import { plannerSystemPromptTemplate } from '../prompts/templates/planner';

const logger = createLogger('PlannerAgent');

// Define Zod schema for planner output with route enhancements
export const plannerOutputSchema = z.object({
  observation: z.string(),
  challenges: z.string(),
  done: z.union([
    z.boolean(),
    z.string().transform(val => {
      if (val.toLowerCase() === 'true') return true;
      if (val.toLowerCase() === 'false') return false;
      throw new Error('Invalid boolean string');
    }),
  ]),
  next_steps: z.string(),
  reasoning: z.string(),
  web_task: z.union([
    z.boolean(),
    z.string().transform(val => {
      if (val.toLowerCase() === 'true') return true;
      if (val.toLowerCase() === 'false') return false;
      throw new Error('Invalid boolean string');
    }),
  ]),

  // --- New route-related fields ---
  routeContext: z.any().optional(), // loose validation since it's a structured object from RouteManager
  suggestedRoute: z.string().optional(),
  routeReasoning: z.string().optional(),
});

export type PlannerOutput = z.infer<typeof plannerOutputSchema>;

export class PlannerAgent extends BaseAgent<typeof plannerOutputSchema, PlannerOutput> {
  constructor(options: BaseAgentOptions, extraOptions?: Partial<ExtraAgentOptions>) {
    super(plannerOutputSchema, options, { ...extraOptions, id: 'planner' });
  }

  /**
   * Core execution method (existing logic)
   */
  async execute(): Promise<AgentOutput<PlannerOutput>> {
    try {
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_START, 'Planning...');
      const messages = this.context.messageManager.getMessages();
      const plannerMessages = [this.prompt.getSystemMessage(), ...messages.slice(1)];

      if (!this.context.options.useVisionForPlanner && this.context.options.useVision) {
        const lastStateMessage = plannerMessages[plannerMessages.length - 1];
        let newMsg = '';

        if (Array.isArray(lastStateMessage.content)) {
          for (const msg of lastStateMessage.content) {
            if (msg.type === 'text') {
              newMsg += msg.text;
            }
          }
        } else {
          newMsg = lastStateMessage.content;
        }

        plannerMessages[plannerMessages.length - 1] = new HumanMessage(newMsg);
      }

      const modelOutput = await this.invoke(plannerMessages);
      if (!modelOutput) {
        throw new Error('Failed to validate planner output');
      }
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_OK, modelOutput.next_steps);
      logger.info('Planner output', JSON.stringify(modelOutput, null, 2));

      return {
        id: this.id,
        result: modelOutput,
      };
    } catch (error) {
      if (isAuthenticationError(error)) {
        throw new ChatModelAuthError('Planner API Authentication failed. Please verify your API key', error);
      }
      if (isForbiddenError(error)) {
        throw new ChatModelForbiddenError(LLM_FORBIDDEN_ERROR_MESSAGE, error);
      }
      if (isAbortedError(error)) {
        throw new RequestCancelledError((error as Error).message);
      }

      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Planning failed: ${errorMessage}`);
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_FAIL, `Planning failed: ${errorMessage}`);
      return {
        id: this.id,
        error: errorMessage,
      };
    }
  }

  /**
   * Enhanced planning with route analysis
   */
  async planWithRoutes(userPrompt: string, context?: any): Promise<PlannerResponse> {
    const routeAnalysis = RouteManager.findMatchingRoute(userPrompt);

    const routeContext: RouteContext = RouteManager.createRouteContext(
      routeAnalysis.route,
      routeAnalysis.matchedTriggers,
      routeAnalysis.confidence,
    );

    // Call existing execute logic to get the base plan
    const basicPlanResult = await this.execute();

    const enhancedResult: PlannerResponse = {
      ...(basicPlanResult.result as PlannerOutput),
      routeContext,
      suggestedRoute: routeAnalysis.route,
      routeReasoning: `Selected ${routeAnalysis.route} (confidence: ${routeAnalysis.confidence.toFixed(
        2,
      )}) because: ${routeAnalysis.description}. Matched triggers: ${routeAnalysis.matchedTriggers.join(', ')}`,
    };

    if (enhancedResult.web_task && routeAnalysis.confidence > 0.5) {
      const routeStep = `\nNavigate to ${routeAnalysis.route} for ${routeAnalysis.description}`;
      enhancedResult.next_steps = routeStep + enhancedResult.next_steps;
    }

    return enhancedResult;
  }

  /**
   * Get route suggestions for ambiguous prompts
   */
  getRouteSuggestions(userPrompt: string): Array<{ route: string; reason: string; confidence: number }> {
    const suggestions = RouteManager.getRouteSuggestions(userPrompt, 3);
    return suggestions.map(s => ({
      route: s.route,
      reason: s.description,
      confidence: s.confidence,
    }));
  }

  /**
   * Validate if a route is appropriate for the given task
   */
  validateRouteForTask(route: string, taskDescription: string): boolean {
    const routeInfo = RouteManager.getRouteInfo(route);
    if (!routeInfo) return false;

    const taskLower = taskDescription.toLowerCase();
    return routeInfo.triggers.some(trigger => taskLower.includes(trigger.toLowerCase()));
  }
}
