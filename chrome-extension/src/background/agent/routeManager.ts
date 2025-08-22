import { routeKnowledgeBase, defaultRoute, RouteInfo, routeCategories } from './prompts/templates/common';

export interface RouteMatchResult {
  route: string;
  confidence: number;
  matchedTriggers: string[];
  category: string;
  description: string;
}

export interface RouteContext {
  currentRoute?: string;
  targetRoute: string;
  previousRoute?: string;
  matchedTriggers: string[];
  confidence: number;
  category: string;
  timestamp: number;
}

export class RouteManager {
  private static readonly EXACT_MATCH_SCORE = 50;
  private static readonly TRIGGER_MATCH_SCORE = 10;
  private static readonly PARTIAL_MATCH_SCORE = 5;
  private static readonly MIN_CONFIDENCE_THRESHOLD = 0.3;
  static routeKnowledgeBase: any;

  /**
   * Find the best matching route for a given user prompt
   */
  static findMatchingRoute(userPrompt: string): RouteMatchResult {
    if (!userPrompt || userPrompt.trim().length === 0) {
      return this.createDefaultRouteResult();
    }

    const prompt = userPrompt.toLowerCase().trim();
    let bestMatch: RouteMatchResult = this.createDefaultRouteResult();
    let highestScore = 0;

    for (const routeInfo of routeKnowledgeBase) {
      const result = this.scoreRoute(prompt, routeInfo);

      if (result.confidence > highestScore) {
        highestScore = result.confidence;
        bestMatch = result;
      }
    }

    // If confidence is too low, return default route
    if (bestMatch.confidence < this.MIN_CONFIDENCE_THRESHOLD) {
      return this.createDefaultRouteResult();
    }

    return bestMatch;
  }

  /**
   * Score a route against the user prompt
   */
  private static scoreRoute(prompt: string, routeInfo: RouteInfo): RouteMatchResult {
    let score = 0;
    const matchedTriggers: string[] = [];

    // Check for exact route match
    if (prompt === routeInfo.route.toLowerCase()) {
      score += this.EXACT_MATCH_SCORE;
      matchedTriggers.push(routeInfo.route);
    }

    // Check trigger matches
    for (const trigger of routeInfo.triggers) {
      const triggerLower = trigger.toLowerCase();

      // Exact trigger match
      if (prompt.includes(triggerLower)) {
        score += this.TRIGGER_MATCH_SCORE;
        matchedTriggers.push(trigger);
      }

      // Word boundary match (more precise)
      const regex = new RegExp(`\\b${this.escapeRegex(triggerLower)}\\b`, 'i');
      if (regex.test(prompt)) {
        score += this.PARTIAL_MATCH_SCORE;
        if (!matchedTriggers.includes(trigger)) {
          matchedTriggers.push(trigger);
        }
      }
    }

    // Category boost for related terms
    if (prompt.includes(routeInfo.category.replace('_', ' '))) {
      score += this.PARTIAL_MATCH_SCORE;
    }

    // Apply priority weighting (lower priority number = higher importance)
    const weightedScore = score / routeInfo.priority;

    // Convert to confidence (0-1 scale)
    const confidence = Math.min(1.0, weightedScore / 20); // Normalize to 0-1

    return {
      route: routeInfo.route,
      confidence,
      matchedTriggers,
      category: routeInfo.category,
      description: routeInfo.description,
    };
  }

  /**
   * Get route information by route path
   */
  static getRouteInfo(route: string): RouteInfo | undefined {
    return routeKnowledgeBase.find(r => r.route === route);
  }

  /**
   * Get all routes in a specific category
   */
  static getRoutesByCategory(category: string): RouteInfo[] {
    return routeKnowledgeBase.filter(r => r.category === category);
  }

  /**
   * Validate if a route exists in the knowledge base
   */
  static validateRoute(route: string): boolean {
    return routeKnowledgeBase.some(r => r.route === route);
  }

  /**
   * Get route suggestions based on partial input
   */
  static getRouteSuggestions(partialPrompt: string, limit: number = 5): RouteMatchResult[] {
    const results: RouteMatchResult[] = [];

    for (const routeInfo of routeKnowledgeBase) {
      const result = this.scoreRoute(partialPrompt.toLowerCase(), routeInfo);
      if (result.confidence > 0) {
        results.push(result);
      }
    }

    return results.sort((a, b) => b.confidence - a.confidence).slice(0, limit);
  }

  /**
   * Create route context for tracking
   */
  static createRouteContext(
    targetRoute: string,
    matchedTriggers: string[] = [],
    confidence: number = 1.0,
    currentRoute?: string,
  ): RouteContext {
    const routeInfo = this.getRouteInfo(targetRoute);

    return {
      currentRoute,
      targetRoute,
      previousRoute: currentRoute,
      matchedTriggers,
      confidence,
      category: routeInfo?.category || 'unknown',
      timestamp: Date.now(),
    };
  }

  /**
   * Check if route transition is valid
   */
  static isValidTransition(fromRoute: string, toRoute: string): boolean {
    // Add any business logic for valid route transitions
    // For now, all transitions are allowed
    return this.validateRoute(toRoute);
  }

  /**
   * Get default route result
   */
  private static createDefaultRouteResult(): RouteMatchResult {
    const defaultRouteInfo = this.getRouteInfo(defaultRoute);
    return {
      route: defaultRoute,
      confidence: 0.5, // Medium confidence for default
      matchedTriggers: ['default'],
      category: defaultRouteInfo?.category || 'dashboard',
      description: defaultRouteInfo?.description || 'Default dashboard route',
    };
  }

  /**
   * Escape special regex characters
   */
  private static escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * Debug function to analyze route matching
   */
  static debugRouteMatching(userPrompt: string): {
    result: RouteMatchResult;
    allScores: Array<{ route: string; score: number; triggers: string[] }>;
  } {
    const prompt = userPrompt.toLowerCase().trim();
    const allScores = [];

    for (const routeInfo of routeKnowledgeBase) {
      const result = this.scoreRoute(prompt, routeInfo);
      allScores.push({
        route: routeInfo.route,
        score: result.confidence,
        triggers: result.matchedTriggers,
      });
    }

    allScores.sort((a, b) => b.score - a.score);

    return {
      result: this.findMatchingRoute(userPrompt),
      allScores: allScores.slice(0, 10), // Top 10 scores
    };
  }

  /**
   * Get route statistics
   */
  static getRouteStats(): {
    totalRoutes: number;
    categoryCounts: Record<string, number>;
    priorityDistribution: Record<number, number>;
  } {
    const categoryCounts: Record<string, number> = {};
    const priorityDistribution: Record<number, number> = {};

    for (const route of routeKnowledgeBase) {
      categoryCounts[route.category] = (categoryCounts[route.category] || 0) + 1;
      priorityDistribution[route.priority] = (priorityDistribution[route.priority] || 0) + 1;
    }

    return {
      totalRoutes: routeKnowledgeBase.length,
      categoryCounts,
      priorityDistribution,
    };
  }
}
