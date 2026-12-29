import type { RuntimeHostToolDefinition, RuntimeHostToolTarget } from "./host-tools.js";
export { hostToolDefinitions, hostToolTarget, HOST_TOOL_LIMITS, type RuntimeHostToolDefinition, type RuntimeHostToolTarget, type RuntimeHostToolCall } from "./host-tools.js";
import type { RuntimeSessionProfile } from "./session-profile.js";
import type { RuntimeIntegrationSnapshot } from "./session-integrations.js";
import type { RuntimeSessionEvents } from "./session-events.js";
import type { RuntimeImageContent, RuntimeInputCapabilities } from "./input.js";
export { runtimeInput, RuntimeInputError, RUNTIME_INPUT_LIMITS, type RuntimeImageContent, type RuntimeInputCapabilities } from "./input.js";
export { sessionProfile, SESSION_PROFILE_LIMITS, type RuntimeSessionProfile } from "./session-profile.js";
export { sessionIntegrations, unavailableIntegrationSnapshot, SESSION_INTEGRATIONS_LIMITS, INTEGRATION_ISSUE_CODES, type RuntimeIntegrationSnapshot, type RuntimeIntegration, type RuntimeIntegrationTool, type RuntimeIntegrationIssue, type RuntimeIntegrationCoverage, type RuntimeIntegrationSupport } from "./session-integrations.js";
export { sessionEvents, SESSION_EVENT_CODES, SESSION_EVENTS_LIMITS, type RuntimeSessionEvents, type RuntimeSessionEvent, type RuntimeSessionEventCode } from "./session-events.js";

export type AgentStatus = "idle" | "working" | "offline";
export type AgentOwnership = "owned" | "attached";

export interface AgentSession {
  id: string;
  runtime: string;
  ownership: AgentOwnership;
  cwd: string;
}

/** An owned session addressed by a Runtime-managed ID that survives worker restarts. */
export interface ManagedAgentSession extends AgentSession {
  ownership: "owned";
  ownerId: string;
}

export type ManagedSessionState = "active" | "suspended" | "unavailable";

/** Owner-scoped, presentation-safe summary; native harness identifiers remain private. */
export interface ManagedSessionSummary {
  id: string;
  ownerId: string;
  state: ManagedSessionState;
  /** Bounded cause only; never native paths, transcript content, or raw errors. */
  unavailableReason?: "session_metadata_unavailable" | "session_transcript_invalid";
  createdAt?: string;
  updatedAt?: string;
}

export type AgentReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentModelSelection {
  provider: string;
  id: string;
}

export interface AgentStartConfig {
  cwd?: string;
  /** Replace the harness's default system prompt. Prefer appendSystemPrompt for personas. */
  systemPrompt?: string;
  /** Add persistent role/persona instructions while preserving the harness defaults. */
  appendSystemPrompt?: string;
  /** Select one adapter-supported model for the new session. */
  model?: AgentModelSelection;
  /** Select an adapter-supported reasoning level for the new session. */
  reasoningLevel?: AgentReasoningLevel;
  /** Restrict the session to these adapter-discovered skills. Omit to preserve harness defaults.
   * A missing id is skipped, never replaced with another skill or a fallback to defaults. */
  skillIds?: string[];
  /** Bounded data-only declarations for native host callbacks in owned managed sessions. */
  hostTools?: RuntimeHostToolDefinition[];
}

export interface RuntimeModelCapability {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
}

export interface RuntimeSkillCapability {
  /** Stable within this Runtime adapter; callers scope it by adapter identity. */
  id: string;
  name: string;
  description: string;
}

export interface RuntimeLaunchCapabilities {
  models: RuntimeModelCapability[];
  reasoningLevels: AgentReasoningLevel[];
  skills: RuntimeSkillCapability[];
  /** Sanitized effective model selected when AgentStartConfig.model is omitted. */
  defaultModel?: AgentModelSelection;
  /** Sanitized effective reasoning selected when AgentStartConfig.reasoningLevel is omitted. */
  defaultReasoningLevel?: AgentReasoningLevel;
}

export interface RuntimeMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  timestamp?: number;
  toolName?: string;
}

export { authenticationRequiredMessage, RuntimeAuthenticationRequiredError, nativeAuthenticationError, nativeAuthenticationErrorMessage } from "./authentication.js";

export type AgentTurnStatus = "running" | "completed" | "failed" | "interrupted";

export interface AgentTurn {
  id: string;
  status: AgentTurnStatus;
  input: string;
  response?: RuntimeMessage;
  error?: string;
  /** Bounded failure classification; consumers must not parse error text. */
  failureCode?: "claude_skills_unavailable" | "claude_skill_discovery_failed" | "authentication_required";
  createdAt: string;
  updatedAt: string;
}

interface EventBase {
  sessionId: string;
  timestamp: string;
}

export type AgentEvent =
  | (EventBase & { type: "status"; status: AgentStatus })
  | (EventBase & { type: "turn_started"; operationId: string })
  | (EventBase & { type: "turn_completed"; operationId: string })
  | (EventBase & { type: "message_delta"; delta: string })
  | (EventBase & { type: "tool_started"; toolCallId: string; toolName: string })
  | (EventBase & {
      type: "tool_completed";
      toolCallId: string;
      toolName: string;
      isError: boolean;
    })
  | (EventBase & { type: "error"; operationId?: string; message: string });

/** Presentation-safe activity vocabulary. Raw AgentEvent fields must not cross this boundary. */
export type RuntimeActivityPhase = "working" | "using_tools" | "responding";

export interface RuntimeActivityEvent {
  phase: RuntimeActivityPhase;
  observedAt: string;
}

export interface RuntimeActivityOptions {
  signal: AbortSignal;
}

/** Sanitized capabilities verified for one currently reachable Runtime session. */
export interface RuntimeSessionCapabilities {
  version: 1;
  safeActivityEvents: boolean;
  interrupt: boolean;
  reconnectExisting: boolean;
  interactiveAttach: boolean;
  openDiagnostic: boolean;
  liveSkillVerification: boolean;
  /** Missing/false means caller-selected exact-turn steering is not verified. */
  exactTurnSteering?: boolean;
}

/** Private host lifecycle evidence, never model input or presentation metadata. */
export interface ManagedSessionSuspendReceipt {
  sessionId: string;
  ownerId: string;
  generation: string;
  receiptId: string;
}

export interface AgentRuntime {
  /** Optional bounded acknowledgement allowances, including lazy startup/cleanup.
   * Not execution deadlines or permission to retry an uncertain operation. */
  readonly operationTimeouts?: { startTurnMs?: number; resumeMs?: number };
  /** Launch and own a new agent process. */
  start(config?: AgentStartConfig): Promise<AgentSession>;
  /** Start an owned, persistent session with a stable Runtime ID scoped to ownerId. */
  startManaged?(config: AgentStartConfig, ownerId: string): Promise<ManagedAgentSession>;
  /** Stop its worker while preserving resume material. An optional receipt is
   * returned only after confirmed completion; retirement/task closure discard it. */
  suspend?(managedSessionId: string, ownerId: string): Promise<void | ManagedSessionSuspendReceipt>;
  /** Optional two-phase capability. Only intentional idle sleep may acknowledge
   * a successfully returned receipt and enable automatic cold resume. */
  confirmIdleSuspend?(managedSessionId: string, ownerId: string, receipt: ManagedSessionSuspendReceipt): Promise<void>;
  /** Explicit recovery: terminate the exact owner's worker, even if busy, and confirm exit.
   * Preserves resume material; never resumes or replaces the session. */
  forceStopManaged?(managedSessionId: string, ownerId: string): Promise<void>;
  /** Reopen the same persisted transcript; repeated calls return the active session. */
  resume?(managedSessionId: string, ownerId: string, options?: { allowStopped?: boolean }): Promise<ManagedAgentSession>;
  /** Stop the worker and discard Runtime resume metadata without deleting the transcript. */
  destroy?(managedSessionId: string, ownerId: string): Promise<void>;
  /** Exact metadata-only lookup. Suspended means resume material is recorded, not validated;
   * resume validates the selected transcript before launching a writer. Never enumerates other sessions. */
  getManagedSession?(managedSessionId: string, ownerId: string, options?: { signal?: AbortSignal }): Promise<ManagedSessionSummary | undefined>;
  /** Enumerate only sessions belonging to the exact owner scope. */
  listManagedSessions?(ownerId: string, options?: { signal?: AbortSignal }): Promise<ManagedSessionSummary[]>;
  /** Discover adapter launch options without exposing provider credentials. */
  capabilities?(config?: Pick<AgentStartConfig, "cwd">): Promise<RuntimeLaunchCapabilities>;
  /** Send input to an idle session and resolve after the resulting run settles. */
  send(sessionId: string, input: string, images?: RuntimeImageContent[]): Promise<void>;
  /** Idempotently start or recover a turn identified by a caller-stable id. */
  startTurn(sessionId: string, turnId: string, input: string, images?: RuntimeImageContent[]): Promise<AgentTurn>;
  /** Verify the current adapter and model can consume pixels. Missing means not verified. */
  inputCapabilities?(sessionId: string): Promise<RuntimeInputCapabilities>;
  /** Read a previously accepted turn. */
  turn(sessionId: string, turnId: string): Promise<AgentTurn | undefined>;
  /** Adjust an active run at the harness's next safe model boundary. */
  steer(sessionId: string, input: string): Promise<void>;
  /** Steer only the named stable Runtime turn. Never retarget, queue or retry.
   * Requires a live exactTurnSteering capability; resolution means adapter acceptance only. */
  steerTurn?(sessionId: string, expectedTurnId: string, input: string): Promise<void>;
  /** Abort the active run. This does not undo tool side effects. */
  interrupt(sessionId: string): Promise<void>;
  status(sessionId: string): Promise<AgentStatus>;
  /** Query allowlisted live-session capabilities without exposing adapter internals. */
  sessionCapabilities?(sessionId: string): Promise<RuntimeSessionCapabilities>;
  /** Configure callbacks on the exact existing owned worker. No start/resume/discovery or persisted credentials. */
  configureHostTools?(managedSessionId: string, ownerId: string, target: RuntimeHostToolTarget | undefined): Promise<void>;
  /** Native adapter restriction. Omission preserves the original host-owned deadline contract. */
  readonly hostToolCapabilities?: { unboundedWait: boolean; maxCallMs?: number };
  /** Inspect an existing exact-owner managed worker. No start/resume/discovery or stored-data mutation. */
  inspectSessionProfile?(managedSessionId: string, ownerId: string, options?: { signal?: AbortSignal }): Promise<RuntimeSessionProfile | undefined>;
  /** Read current integrations from the exact-owner existing worker. Missing method means unsupported, not absent integrations. */
  inspectSessionIntegrations?(managedSessionId: string, ownerId: string, options?: { signal?: AbortSignal }): Promise<RuntimeIntegrationSnapshot | undefined>;
  /** Read bounded structured Runtime observations from the current exact-owner worker, without waking it. */
  inspectSessionEvents?(managedSessionId: string, ownerId: string, options?: { signal?: AbortSignal }): Promise<RuntimeSessionEvents | undefined>;
  /** Open an adapter-owned local diagnostic without returning its path or contents. */
  openDiagnostic?(sessionId: string): Promise<void>;
  events(sessionId: string): AsyncIterable<AgentEvent>;
  /** Optional sanitized activity stream for presentation layers. */
  activityEvents?(sessionId: string, options: RuntimeActivityOptions): AsyncIterable<RuntimeActivityEvent>;
  messages(sessionId: string): Promise<RuntimeMessage[]>;
  /** Stop a Runtime-owned worker; managed sessions preserve resume metadata. Attached sessions cannot be stopped by Runtime. */
  stop(sessionId: string): Promise<void>;
}
export { readBootIdentity, readProcessGroup, bootChanged, processGroupAbsent, terminateVerifiedGroup, type VerifiedTerminationOptions } from "./process-recovery.js";

export { hostToolRequest } from "./host-tool-request.js";
export { HostToolInvoker, type HostToolExecution } from "./host-tool-invoker.js";
