import { z } from 'zod';
import type BrowserContext from '../browser/context';
import type MessageManager from './messages/service';
import type { EventManager } from './event/manager';
import { type Actors, type ExecutionState, AgentEvent } from './event/types';
import { AgentStepHistory } from './history';
import { DOMHistoryElement } from '../browser/dom/history/view';

export interface AgentOptions {
  maxSteps: number;
  maxActionsPerStep: number;
  maxFailures: number;
  maxValidatorFailures: number;
  retryDelay: number;
  maxInputTokens: number;
  maxErrorLength: number;
  useVision: boolean;
  useVisionForPlanner: boolean;
  validateOutput: boolean;
  includeAttributes: string[];
  planningInterval: number;
}

export const DEFAULT_AGENT_OPTIONS: AgentOptions = {
  maxSteps: 100,
  maxActionsPerStep: 10,
  maxFailures: 3,
  maxValidatorFailures: 3,
  retryDelay: 10,
  maxInputTokens: 128000,
  maxErrorLength: 400,
  useVision: false,
  useVisionForPlanner: true,
  validateOutput: true,
  includeAttributes: [
    'title',
    'type',
    'name',
    'role',
    'aria-label',
    'placeholder',
    'value',
    'alt',
    'aria-expanded',
    'data-date-format',
    'checked',
    'data-state',
    'aria-checked',
    'href',
    'tabindex',
  ],
  planningInterval: 3,
};

export class AgentContext {
  controller: AbortController;
  taskId: string;
  browserContext: BrowserContext;
  messageManager: MessageManager;
  eventManager: EventManager;
  options: AgentOptions;
  paused: boolean;
  stopped: boolean;
  consecutiveFailures: number;
  consecutiveValidatorFailures: number;
  nSteps: number;
  stepInfo: AgentStepInfo | null;
  actionResults: ActionResult[];
  stateMessageAdded: boolean;
  history: AgentStepHistory;

  constructor(
    taskId: string,
    browserContext: BrowserContext,
    messageManager: MessageManager,
    eventManager: EventManager,
    options: Partial<AgentOptions>,
  ) {
    this.controller = new AbortController();
    this.taskId = taskId;
    this.browserContext = browserContext;
    this.messageManager = messageManager;
    this.eventManager = eventManager;
    this.options = { ...DEFAULT_AGENT_OPTIONS, ...options };

    this.paused = false;
    this.stopped = false;
    this.nSteps = 0;
    this.consecutiveFailures = 0;
    this.consecutiveValidatorFailures = 0;
    this.stepInfo = null;
    this.actionResults = [];
    this.stateMessageAdded = false;
    this.history = new AgentStepHistory();
  }

  async emitEvent(actor: Actors, state: ExecutionState, eventDetails: string) {
    const event = new AgentEvent(actor, state, {
      taskId: this.taskId,
      step: this.nSteps,
      maxSteps: this.options.maxSteps,
      details: eventDetails,
    });
    await this.eventManager.emit(event);
  }

  async pause() {
    this.paused = true;
  }

  async resume() {
    this.paused = false;
  }

  async stop() {
    this.stopped = true;
    setTimeout(() => this.controller.abort(), 300);
  }
}

export class AgentStepInfo {
  stepNumber: number;
  maxSteps: number;

  constructor(params: { stepNumber: number; maxSteps: number }) {
    this.stepNumber = params.stepNumber;
    this.maxSteps = params.maxSteps;
  }
}

export class ActionResult {
  isDone: boolean;
  success: boolean;
  extractedContent: string | null;
  error: string | null;
  includeInMemory: boolean;
  interactedElement: DOMHistoryElement | null;

  constructor(params: Partial<ActionResult> = {}) {
    this.isDone = params.isDone ?? false;
    this.success = params.success ?? false;
    this.interactedElement = params.interactedElement ?? null;
    this.extractedContent = params.extractedContent ?? null;
    this.error = params.error ?? null;
    this.includeInMemory = params.includeInMemory ?? false;
  }
}

export type WrappedActionResult = ActionResult & {
  toolCallId: string;
};

export class StepMetadata {
  stepStartTime: number;
  stepEndTime: number;
  inputTokens: number;
  stepNumber: number;

  constructor(stepStartTime: number, stepEndTime: number, inputTokens: number, stepNumber: number) {
    this.stepStartTime = stepStartTime;
    this.stepEndTime = stepEndTime;
    this.inputTokens = inputTokens;
    this.stepNumber = stepNumber;
  }

  /**
   * Calculate step duration in seconds
   */
  get durationSeconds(): number {
    return this.stepEndTime - this.stepStartTime;
  }
}

export const agentBrainSchema = z
  .object({
    evaluation_previous_goal: z.string(),
    memory: z.string(),
    next_goal: z.string(),
  })
  .describe('Current state of the agent');

export type AgentBrain = z.infer<typeof agentBrainSchema>;

// Make AgentOutput generic with Zod schema
export interface AgentOutput<T = unknown> {
  /**
   * The unique identifier for the agent
   */
  id: string;

  /**
   * The result of the agent's step
   */
  result?: T;
  /**
   * The error that occurred during the agent's action
   */
  error?: string;
}

// ===== EXISTING TYPES (keep all your existing types) =====
// ... (all your current type definitions remain unchanged)

// ===== NEW ROUTE SYSTEM TYPES =====

export interface RouteInfo {
  route: string;
  category: string;
  triggers: string[];
  priority: number;
  description: string;
}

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

export interface RouteNavigationAction {
  type: 'route_navigate';
  targetRoute: string;
  context: RouteContext;
  intent: string;
}

export interface RouteValidationResult {
  isValid: boolean;
  expectedRoute: string;
  actualRoute?: string;
  reason: string;
}

// ===== ENHANCED AGENT TYPES WITH ROUTE SUPPORT =====

export interface AgentResponse {
  // ... (keep existing properties)
  routeContext?: RouteContext;
  suggestedRoute?: string;
  routeConfidence?: number;
}

export interface PlannerResponse {
  observation: string;
  done: boolean;
  challenges: string;
  next_steps: string;
  reasoning: string;
  web_task: boolean;
  // NEW: Route-specific fields
  routeContext?: RouteContext;
  suggestedRoute?: string;
  routeReasoning?: string;
}

export interface NavigatorResponse {
  current_state: {
    evaluation_previous_goal: string;
    memory: string;
    next_goal: string;
    // NEW: Route-specific state
    currentRoute?: string;
    routeTransition?: {
      from: string;
      to: string;
      reason: string;
    };
  };
  action: Array<any>;
  // NEW: Route context
  routeContext?: RouteContext;
}

export interface ValidatorResponse {
  is_valid: boolean;
  reason: string;
  answer: string;
  // NEW: Route validation
  routeValidation?: RouteValidationResult;
}

// ===== ROUTE ACTION TYPES =====

export interface GoToRouteAction {
  type: 'go_to_route';
  targetRoute: string;
  baseUrl: string;
  context: RouteContext;
  intent: string;
}

export interface RouteAnalysisAction {
  type: 'analyze_route';
  userPrompt: string;
  context?: any;
}

export interface RouteValidationAction {
  type: 'validate_route';
  expectedRoute: string;
  actualUrl: string;
  originalPrompt: string;
}

// ===== ROUTE MANAGER TYPES =====

export interface RouteMatchingOptions {
  minConfidence: number;
  maxSuggestions: number;
  includePartialMatches: boolean;
  categoryBoost?: Record<string, number>;
}

export interface RouteTransitionRule {
  fromCategory: string;
  toCategory: string;
  allowed: boolean;
  requiresConfirmation: boolean;
}

export interface RouteStatistics {
  totalRoutes: number;
  categoryCounts: Record<string, number>;
  priorityDistribution: Record<number, number>;
  mostUsedTriggers: Array<{ trigger: string; count: number }>;
}

// ===== ROUTE HISTORY TYPES =====

export interface RouteHistoryEntry {
  route: string;
  timestamp: number;
  userPrompt: string;
  confidence: number;
  duration?: number;
  successful: boolean;
}

export interface RouteSession {
  sessionId: string;
  startTime: number;
  endTime?: number;
  routes: RouteHistoryEntry[];
  totalRoutes: number;
  uniqueRoutes: number;
}

// ===== ERROR TYPES =====

export class RouteError extends Error {
  constructor(
    message: string,
    public route?: string,
    public category?: string,
    public context?: RouteContext,
  ) {
    super(message);
    this.name = 'RouteError';
  }
}

export class RouteValidationError extends RouteError {
  constructor(
    message: string,
    public expectedRoute: string,
    public actualRoute: string,
    context?: RouteContext,
  ) {
    super(message, expectedRoute, undefined, context);
    this.name = 'RouteValidationError';
  }
}

export class RouteMatchingError extends RouteError {
  constructor(
    message: string,
    public userPrompt: string,
    public suggestions?: RouteMatchResult[],
  ) {
    super(message);
    this.name = 'RouteMatchingError';
  }
}

// ===== UTILITY TYPES =====

export type RouteCategory =
  | 'dashboard'
  | 'authentication'
  | 'asset_management'
  | 'user_management'
  | 'administration'
  | 'backup_restore'
  | 'monitoring'
  | 'settings'
  | 'system'
  | 'special';

export type RoutePriority = 1 | 2 | 3;

export type RouteMatchingStrategy = 'exact' | 'fuzzy' | 'category' | 'hybrid';

// ===== CONFIGURATION TYPES =====

export interface RouteSystemConfig {
  defaultRoute: string;
  baseUrl: string;
  matchingStrategy: RouteMatchingStrategy;
  minConfidence: number;
  enableHistory: boolean;
  enableValidation: boolean;
  debugMode: boolean;
}

// ===== UNION TYPES FOR ACTIONS =====

export type RouteAction = GoToRouteAction | RouteAnalysisAction | RouteValidationAction;

export type EnhancedAgentResponse =
  | (PlannerResponse & { type: 'planner' })
  | (NavigatorResponse & { type: 'navigator' })
  | (ValidatorResponse & { type: 'validator' });

// ===== TYPE GUARDS =====

export function isRouteAction(action: any): action is RouteAction {
  return (
    action &&
    typeof action.type === 'string' &&
    ['go_to_route', 'analyze_route', 'validate_route'].includes(action.type)
  );
}

export function isRouteContext(obj: any): obj is RouteContext {
  return (
    obj &&
    typeof obj.targetRoute === 'string' &&
    typeof obj.confidence === 'number' &&
    Array.isArray(obj.matchedTriggers)
  );
}

export function isPlannerResponse(response: any): response is PlannerResponse {
  return (
    response &&
    typeof response.observation === 'string' &&
    typeof response.done === 'boolean' &&
    typeof response.web_task === 'boolean'
  );
}

// ===== CONSTANTS =====

export const ROUTE_CONSTANTS = {
  DEFAULT_CONFIDENCE_THRESHOLD: 0.3,
  MAX_ROUTE_HISTORY: 100,
  ROUTE_TIMEOUT_MS: 30000,
  MAX_SUGGESTIONS: 5,
  DEFAULT_BASE_URL: 'https://app.example.com',
} as const;

export const ROUTE_EVENTS = {
  ROUTE_MATCHED: 'route:matched',
  ROUTE_NAVIGATED: 'route:navigated',
  ROUTE_VALIDATION_FAILED: 'route:validation_failed',
  ROUTE_ERROR: 'route:error',
} as const;
