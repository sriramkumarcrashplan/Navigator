// src/background/agent/agents/validator.ts

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AgentContext } from '../context';
import { RouteManager } from '../routeManager';
import { ValidatorResponse, RouteValidationResult } from '../types';
import { validatorSystemPromptTemplate } from '../prompts/templates/validator';
import { createLogger } from '@src/background/log';

export class ValidatorAgent {
  private readonly chatLLM: BaseChatModel;
  private readonly context: AgentContext;
  private readonly systemPrompt: string;
  private readonly logger = createLogger('ValidatorAgent');
  private routeValidationCache = new Map<string, RouteValidationResult>();

  constructor(options: { chatLLM: BaseChatModel; context: AgentContext; systemPrompt?: string }) {
    this.chatLLM = options.chatLLM;
    this.context = options.context;
    this.systemPrompt = options.systemPrompt ?? validatorSystemPromptTemplate;
  }

  /**
   * Basic validation method (existing)
   */
  async validate(originalTask: string, agentActions: any[], currentContext: any): Promise<ValidatorResponse> {
    // existing validation logic...
    // returns { is_valid, reason, answer }
    // (preserve your original implementation here)
    return {
      is_valid: true,
      reason: 'Basic validation passed',
      answer: '',
    };
  }

  /**
   * Enhanced validation with route awareness
   */
  async validateWithRoute(
    originalTask: string,
    agentActions: any[],
    currentContext: any,
    expectedRoute?: string,
  ): Promise<ValidatorResponse> {
    const startTime = Date.now();
    this.logger.debug('Route validation started', {
      task: originalTask,
      expectedRoute,
      actionsCount: agentActions.length,
    });

    // Determine expected route
    let targetRoute = expectedRoute;
    if (!targetRoute) {
      const routeAnalysis = RouteManager.findMatchingRoute(originalTask);
      targetRoute = routeAnalysis.route;
    }

    // Extract actual route
    const actualRoute = this.extractActualRoute(currentContext, agentActions);

    // Build cache key
    const cacheKey = `${originalTask}|${targetRoute}|${actualRoute}`;
    let routeValidation = this.getCachedRouteValidation(cacheKey);
    if (!routeValidation) {
      routeValidation = this.validateRouteAlignment(originalTask, targetRoute, actualRoute, agentActions);
      this.cacheRouteValidation(cacheKey, routeValidation);
    }

    // Perform basic validation
    const basicResult = await this.validate(originalTask, agentActions, currentContext);

    // Merge results
    const enhanced: ValidatorResponse = {
      ...basicResult,
      routeValidation,
      suggestions: [],
    };

    if (!routeValidation.isValid) {
      enhanced.is_valid = false;
      enhanced.reason = `Route validation failed: ${routeValidation.reason}. ${basicResult.reason}`;
      enhanced.answer = '';
      enhanced.suggestions = this.getRouteValidationSuggestions(originalTask, targetRoute, actualRoute);
    } else if (routeValidation.isValid && basicResult.is_valid) {
      enhanced.reason = `Task completed successfully using correct route (${actualRoute}). ${basicResult.reason}`;
    }

    this.trackValidationMetrics(startTime, enhanced);
    this.logger.info('Route validation completed', {
      isValid: routeValidation.isValid,
      actualRoute,
    });
    return enhanced;
  }

  /**
   * Validate route alignment with task intent
   */
  private validateRouteAlignment(
    originalTask: string,
    expectedRoute: string,
    actualRoute: string,
    agentActions: any[],
  ): RouteValidationResult {
    const expectedInfo = RouteManager.getRouteInfo(expectedRoute);
    const actualInfo = RouteManager.getRouteInfo(actualRoute);

    // Exact match
    if (expectedRoute === actualRoute) {
      return {
        isValid: true,
        expectedRoute,
        actualRoute,
        reason: 'Agent navigated to the exact expected route',
      };
    }

    // Category match
    if (expectedInfo && actualInfo && expectedInfo.category === actualInfo.category) {
      return {
        isValid: true,
        expectedRoute,
        actualRoute,
        reason: `Agent used functionally equivalent route in ${expectedInfo.category} category`,
      };
    }

    // Functional equivalence
    if (this.areRoutesFunctionallyEquivalent(expectedRoute, actualRoute)) {
      return {
        isValid: true,
        expectedRoute,
        actualRoute,
        reason: 'Agent used functionally equivalent route',
      };
    }

    // Capability-based
    if (this.canRouteAccomplishTask(originalTask, actualRoute)) {
      return {
        isValid: true,
        expectedRoute,
        actualRoute,
        reason: 'Agent used alternative route capable of task completion',
      };
    }

    // Mismatch
    return {
      isValid: false,
      expectedRoute,
      actualRoute,
      reason: `Task required ${expectedRoute} (${expectedInfo?.category || 'unknown'}) but agent used ${actualRoute} (${
        actualInfo?.category || 'unknown'
      })`,
    };
  }

  /**
   * Extract actual route from context or actions
   */
  private extractActualRoute(context: any, actions: any[]): string {
    // Try context first
    const ctxUrl = this.extractCurrentUrl(context);
    if (ctxUrl) {
      try {
        return new URL(ctxUrl).pathname;
      } catch {}
    }

    // Try latest actions
    for (const action of [...actions].reverse()) {
      if (action.go_to_url) {
        try {
          return new URL(action.go_to_url.url).pathname;
        } catch {}
      }
      if (action.go_to_route) {
        return action.go_to_route.targetRoute;
      }
    }

    return '/';
  }

  /**
   * Extract current URL from context
   */
  private extractCurrentUrl(context: any): string | undefined {
    return context?.currentTab?.url || context?.url || context?.page?.url || context?.browser?.currentUrl;
  }

  /**
   * Check if two routes are functionally equivalent
   */
  private areRoutesFunctionallyEquivalent(route1: string, route2: string): boolean {
    const equivalent: Record<string, string[]> = {
      '/dashboard': ['/mspDashboard'],
      '/manageAssets': ['/manageAssets/Exchange', '/manageAssets/ODB', '/manageAssets/Sharepoint'],
      '/settings': ['/settings/m365Settings/exchangeSettings', '/settings/m365Settings/m365TenantSettings'],
      '/adminConsent': ['/adminConsentBilling', '/adminConsentExchange', '/adminConsentMultiTenant'],
    };

    for (const [primary, alts] of Object.entries(equivalent)) {
      if (
        (route1 === primary && alts.includes(route2)) ||
        (route2 === primary && alts.includes(route1)) ||
        (alts.includes(route1) && alts.includes(route2))
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Check if a route can accomplish the given task
   */
  private canRouteAccomplishTask(task: string, route: string): boolean {
    const info = RouteManager.getRouteInfo(route);
    if (!info) return false;

    const lower = task.toLowerCase();
    const map: Record<string, string[]> = {
      dashboard: ['overview', 'status', 'display', 'view'],
      asset_management: ['manage', 'exchange', 'sharepoint', 'email'],
      user_management: ['user', 'profile', 'account', 'migrate'],
      administration: ['policy', 'admin', 'configure', 'bulk'],
      authentication: ['login', 'consent', 'auth', 'sign'],
      monitoring: ['monitor', 'activity', 'audit', 'security'],
      settings: ['setting', 'config', 'preference'],
      system: ['create', 'edit', 'clone', 'new', 'modify'],
      backup_restore: ['backup', 'restore', 'export', 'download'],
      special: ['vault', 'pms', 'builder'],
    };

    const caps = map[info.category] || [];
    return caps.some(cap => lower.includes(cap));
  }

  /**
   * Suggestions on failed route validation
   */
  getRouteValidationSuggestions(originalTask: string, expectedRoute: string, actualRoute: string): string[] {
    const suggestions: string[] = [];
    const expInfo = RouteManager.getRouteInfo(expectedRoute);
    if (expInfo) {
      suggestions.push(`Navigate to ${expectedRoute} for ${expInfo.description}`);
      RouteManager.getRoutesByCategory(expInfo.category)
        .filter(r => r.route !== expectedRoute)
        .slice(0, 2)
        .forEach(alt => suggestions.push(`Alternative: Use ${alt.route} for ${alt.description}`));
    }
    suggestions.push('Verify the task requirements and select the most appropriate route');
    return suggestions;
  }

  /**
   * Detailed route validation report
   */
  generateRouteValidationReport(
    originalTask: string,
    expectedRoute: string,
    actualRoute: string,
    actions: any[],
  ): string {
    const expInfo = RouteManager.getRouteInfo(expectedRoute);
    const actInfo = RouteManager.getRouteInfo(actualRoute);
    let report = `Route Validation Report:\n`;
    report += `Task: ${originalTask}\n`;
    report += `Expected Route: ${expectedRoute} (${expInfo?.category || 'unknown'})\n`;
    report += `Actual Route: ${actualRoute} (${actInfo?.category || 'unknown'})\n`;

    if (expectedRoute === actualRoute) {
      report += `Status: ✅ Perfect Match\n`;
    } else if (expInfo && actInfo && expInfo.category === actInfo.category) {
      report += `Status: ✅ Category Match\n`;
    } else {
      report += `Status: ❌ Route Mismatch\n`;
      if (expInfo) {
        report += `Expected Capabilities: ${expInfo.triggers.join(', ')}\n`;
      }
      if (actInfo) {
        report += `Actual Capabilities: ${actInfo.triggers.join(', ')}\n`;
      }
    }

    return report;
  }

  /**
   * Caching helpers
   */
  private getCachedRouteValidation(key: string): RouteValidationResult | undefined {
    return this.routeValidationCache.get(key);
  }
  private cacheRouteValidation(key: string, result: RouteValidationResult): void {
    if (this.routeValidationCache.size > 1000) {
      const firstKey = this.routeValidationCache.keys().next().value;
      this.routeValidationCache.delete(firstKey);
    }
    this.routeValidationCache.set(key, result);
  }

  /**
   * Metrics tracking
   */
  private trackValidationMetrics(startTime: number, result: ValidatorResponse): void {
    const duration = Date.now() - startTime;
    this.context.metricsCollector.record({
      routeValidationAccuracy: result.routeValidation?.isValid ? 1 : 0,
      validationLatencyMs: duration,
    });
  }
}
