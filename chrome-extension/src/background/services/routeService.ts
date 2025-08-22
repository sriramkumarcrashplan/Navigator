// CREATE: src/background/services/routeService.ts

import { RouteManager, RouteContext, RouteMatchResult } from '../agent/routeManager';
import { RouteInfo } from '../agent/types';

export class RouteService {
  private static instance: RouteService;
  private routeHistory: RouteContext[] = [];
  private baseAppUrl: string = 'https://portal-in.parablu.com/devdeepak/portal'; // Configure this

  private constructor() {}

  static getInstance(): RouteService {
    if (!RouteService.instance) {
      RouteService.instance = new RouteService();
    }
    return RouteService.instance;
  }

  /**
   * High-level route navigation
   */
  async navigateToRoute(
    route: string,
    context?: any,
  ): Promise<{
    success: boolean;
    url: string;
    routeInfo: RouteInfo | undefined;
    error?: string;
  }> {
    try {
      // Validate route
      if (!RouteManager.validateRoute(route)) {
        return {
          success: false,
          url: '',
          routeInfo: undefined,
          error: `Invalid route: ${route}`,
        };
      }

      // Get route information
      const routeInfo = RouteManager.getRouteInfo(route);
      const fullUrl = this.baseAppUrl + route;

      // Create route context
      const routeContext = RouteManager.createRouteContext(
        route,
        routeInfo?.triggers || [],
        1.0, // High confidence for direct navigation
        context?.currentRoute,
      );

      // Add to history
      this.routeHistory.push(routeContext);

      return {
        success: true,
        url: fullUrl,
        routeInfo,
      };
    } catch (error) {
      return {
        success: false,
        url: '',
        routeInfo: undefined,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Find and navigate to best matching route
   */
  async navigateByIntent(
    userPrompt: string,
    context?: any,
  ): Promise<{
    success: boolean;
    route: string;
    confidence: number;
    matchedTriggers: string[];
    url: string;
    error?: string;
  }> {
    try {
      // Find matching route
      const routeMatch = RouteManager.findMatchingRoute(userPrompt);

      // Navigate to the matched route
      const navResult = await this.navigateToRoute(routeMatch.route, context);

      if (!navResult.success) {
        return {
          success: false,
          route: routeMatch.route,
          confidence: routeMatch.confidence,
          matchedTriggers: routeMatch.matchedTriggers,
          url: '',
          error: navResult.error,
        };
      }

      return {
        success: true,
        route: routeMatch.route,
        confidence: routeMatch.confidence,
        matchedTriggers: routeMatch.matchedTriggers,
        url: navResult.url,
      };
    } catch (error) {
      return {
        success: false,
        route: '',
        confidence: 0,
        matchedTriggers: [],
        url: '',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get route suggestions
   */
  getRouteSuggestions(userPrompt: string, limit: number = 5): RouteMatchResult[] {
    return RouteManager.getRouteSuggestions(userPrompt, limit);
  }

  /**
   * Get route by category
   */
  getRoutesByCategory(category: string): RouteInfo[] {
    return RouteManager.getRoutesByCategory(category);
  }

  /**
   * Get all available routes
   */
  getAllRoutes(): RouteInfo[] {
    return [...RouteManager.routeKnowledgeBase];
  }

  /**
   * Get route statistics
   */
  getRouteStatistics() {
    return RouteManager.getRouteStats();
  }

  /**
   * Get navigation history
   */
  getRouteHistory(limit?: number): RouteContext[] {
    if (limit) {
      return this.routeHistory.slice(-limit);
    }
    return [...this.routeHistory];
  }

  /**
   * Clear navigation history
   */
  clearRouteHistory(): void {
    this.routeHistory = [];
  }

  /**
   * Validate current route
   */
  validateCurrentRoute(
    currentUrl: string,
    expectedRoute: string,
  ): {
    isValid: boolean;
    actualRoute: string;
    expectedRoute: string;
    reason: string;
  } {
    try {
      const url = new URL(currentUrl);
      const actualRoute = url.pathname;

      const isValid = actualRoute === expectedRoute;

      return {
        isValid,
        actualRoute,
        expectedRoute,
        reason: isValid ? 'Route matches expectation' : `Expected ${expectedRoute}, but currently on ${actualRoute}`,
      };
    } catch {
      return {
        isValid: false,
        actualRoute: 'unknown',
        expectedRoute,
        reason: 'Invalid URL format',
      };
    }
  }

  /**
   * Get route breadcrumbs for navigation context
   */
  getRouteBreadcrumbs(currentRoute: string): Array<{ route: string; label: string }> {
    const breadcrumbs = [];
    const routeInfo = RouteManager.getRouteInfo(currentRoute);

    // Add home/dashboard
    breadcrumbs.push({ route: '/dashboard', label: 'Dashboard' });

    // Add category level if different from dashboard
    if (routeInfo && routeInfo.category !== 'dashboard') {
      const categoryLabel = routeInfo.category
        .replace('_', ' ')
        .split(' ')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');

      breadcrumbs.push({
        route: `/${routeInfo.category}`,
        label: categoryLabel,
      });
    }

    // Add current route if not dashboard
    if (currentRoute !== '/dashboard' && routeInfo) {
      breadcrumbs.push({
        route: currentRoute,
        label: routeInfo.description,
      });
    }

    return breadcrumbs;
  }

  /**
   * Check if route requires authentication
   */
  routeRequiresAuth(route: string): boolean {
    const authRoutes = ['/adminConsent', '/adminConsentBilling', '/adminConsentExchange', '/adminConsentMultiTenant'];

    return authRoutes.includes(route);
  }

  /**
   * Get route accessibility information
   */
  getRouteAccessibility(
    route: string,
    userRole?: string,
  ): {
    accessible: boolean;
    reason: string;
    requiredRole?: string;
  } {
    const routeInfo = RouteManager.getRouteInfo(route);
    if (!routeInfo) {
      return {
        accessible: false,
        reason: 'Route does not exist',
      };
    }

    // Basic accessibility rules (expand based on your application's needs)
    const adminRoutes = ['/adminConsent', '/bulkPolicyMapping'];
    const userRoutes = ['/users/profile', '/downloads'];

    if (adminRoutes.includes(route)) {
      if (userRole !== 'admin') {
        return {
          accessible: false,
          reason: 'Admin privileges required',
          requiredRole: 'admin',
        };
      }
    }

    return {
      accessible: true,
      reason: 'Route is accessible',
    };
  }

  /**
   * Configure base application URL
   */
  setBaseUrl(url: string): void {
    this.baseAppUrl = url.endsWith('/') ? url.slice(0, -1) : url;
  }

  /**
   * Get base application URL
   */
  getBaseUrl(): string {
    return this.baseAppUrl;
  }
}
