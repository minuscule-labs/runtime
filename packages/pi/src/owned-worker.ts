#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hostToolDefinitions, RuntimeAuthenticationRequiredError, nativeAuthenticationError, nativeAuthenticationErrorMessage } from "@minu/runtime-core";
import { createOwnedHostTools, type OwnedHostTools } from "./host-tools.js";
import type { AgentReasoningLevel, AgentStatus, RuntimeImageContent } from "@minu/runtime-core";
import { normalizePiMessages } from "./messages.js";
import { PiRpcProcess, type RpcEvent } from "./pi-rpc.js";
import { createSessionProfileReader } from "./session-profile.js";
import { createSessionIntegrationsReader } from "./session-integrations.js";
import { removeRegistration, writeRegistration } from "./registry.js";
import {
  readManagedSessionManifest,
  recordManagedSessionWorker,
  recordManagedSessionWorkerStarted,
  validateManagedSessionIdentity,
  validatePiSessionFile,
} from "./managed-sessions.js";
import { BoundedDiagnosticLog, openLocalDiagnosticFile, resolveLocalDiagnosticOpener } from "./diagnostic.js";
import { createPiBridgeServer, SessionBusyError, type PiBridgeServer } from "./server.js";
import { nativeQueueState, PiSteeringRejectedError, settleOwnedTurn, steerOwnedTurn, type PiSteeringTurn } from "./turn-steering.js";

interface PendingTurn extends PiSteeringTurn {
  nativeFailure?: Error;
  resolve(): void;
  reject(error: Error): void;
}

function optionalArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function argumentsFor(name: string): string[] {
  return process.argv.flatMap((value, index) => value === name && process.argv[index + 1]
    ? [process.argv[index + 1]!]
    : []);
}

function argument(name: string): string {
  const value = optionalArgument(name);
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const cwd = argument("--cwd");
const readyFile = argument("--ready-file");
const logFile = argument("--log-file");
const systemPromptFile = optionalArgument("--system-prompt-file");
const appendSystemPromptFile = optionalArgument("--append-system-prompt-file");
const modelProvider = optionalArgument("--model-provider");
const modelId = optionalArgument("--model-id");
const reasoningLevel = optionalArgument("--reasoning-level") as AgentReasoningLevel | undefined;
const disableSkillDiscovery = process.argv.includes("--disable-skill-discovery");
const skillPaths = argumentsFor("--skill-path");
const runtimeSessionId = optionalArgument("--runtime-session-id");
const runtimeOwnerId = optionalArgument("--runtime-owner-id");
const resumeSessionFile = optionalArgument("--resume-session-file");
const reasoningLevels: readonly AgentReasoningLevel[] = [
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
];
if (Boolean(modelProvider) !== Boolean(modelId)) {
  throw new Error("Model provider and id must be supplied together");
}
if (reasoningLevel && !reasoningLevels.includes(reasoningLevel)) {
  throw new Error(`Unsupported reasoning level: ${reasoningLevel}`);
}
if (Boolean(runtimeSessionId) !== Boolean(runtimeOwnerId)) {
  throw new Error("Managed Runtime session id and owner id must be supplied together");
}
if (runtimeSessionId && runtimeOwnerId) validateManagedSessionIdentity(runtimeSessionId, runtimeOwnerId);
if (resumeSessionFile && !runtimeSessionId) throw new Error("Only managed Runtime sessions can resume a transcript");
let rpc: PiRpcProcess | undefined;
let bridge: PiBridgeServer | undefined;
let hostTools: OwnedHostTools | undefined;
let sessionId: string | undefined;
let registrationId: string | undefined;
let status: AgentStatus = "offline";
let pending: PendingTurn | undefined;
let shuttingDown = false;
let queueVerified = false;
let unavailable = false;
const diagnosticLog = new BoundedDiagnosticLog(logFile);

async function log(text: string): Promise<void> {
  await diagnosticLog.append(text);
}

function publishStatus(next: AgentStatus): void {
  if ((unavailable || shuttingDown) && next !== "offline") return;
  if (status === next) return;
  status = next;
  if (sessionId) {
    bridge?.publish({ type: "status", sessionId, status, timestamp: new Date().toISOString() });
  }
}

function finishTurn(completed: PendingTurn, error?: Error): void {
  if (completed.nativeSettled) return;
  // Close steering admission before any await, including prompt-preflight failure.
  const settling = queueVerified && completed.dispatched ? settleOwnedTurn(rpc!, completed, sessionId!) : Promise.resolve();
  completed.nativeSettled = true;
  const failure = error ?? completed.nativeFailure;
  void settling.then(() => {
    if (pending !== completed || shuttingDown) return;
    pending = undefined;
    if (failure) completed.reject(failure);
    else {
      bridge?.publish({ type: "turn_completed", sessionId: sessionId!, operationId: completed.operationId, timestamp: new Date().toISOString() });
      completed.resolve();
    }
    publishStatus("idle");
  }, () => {
    unavailable = true;
    if (pending === completed) pending = undefined;
    completed.reject(new Error("Pi native guidance queue is unverified; explicit worker recovery is required"));
    publishStatus("offline");
  });
}

function handleEvent(event: RpcEvent): void {
  if (event.type === "extension_error") {
    void log(`Pi extension error: ${String(event.error ?? "Unknown extension error")}\n`).catch(() => {});
  }
  if (!sessionId) return;
  const timestamp = new Date().toISOString();
  if (event.type === "agent_start") publishStatus("working");
  else if (event.type === "message_end") {
    const message = event.message as Record<string, unknown> | undefined;
    if (pending?.dispatched && !pending.nativeSettled && message?.role === "assistant") {
      if (message.stopReason === "error") {
        // Scope failure to this execution and await genuine native settlement/queue proof.
        // A previous tool-loop assistant is not a successful final answer after this error.
        pending.nativeFailure = nativeAuthenticationError(message.error) || nativeAuthenticationErrorMessage(message.errorMessage)
          ? new RuntimeAuthenticationRequiredError("pi") : new Error("Pi native turn failed");
      } else if (message.stopReason === "stop" || message.stopReason === "length") {
        // A native retry may recover inside the same accepted operation.
        pending.nativeFailure = undefined;
      }
    }
  } else if (event.type === "agent_settled") {
    const completed = pending;
    if (completed) {
      finishTurn(completed);
    } else if (!unavailable) {
      publishStatus("idle");
    }
  } else if (event.type === "message_update") {
    const update = event.assistantMessageEvent as Record<string, unknown> | undefined;
    if (update?.type === "text_delta" && typeof update.delta === "string") {
      bridge?.publish({ type: "message_delta", sessionId, delta: update.delta, timestamp });
    }
  } else if (event.type === "tool_execution_start") {
    if (typeof event.toolCallId === "string" && typeof event.toolName === "string") {
      bridge?.publish({
        type: "tool_started",
        sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        timestamp,
      });
    }
  } else if (event.type === "tool_execution_end") {
    if (typeof event.toolCallId === "string" && typeof event.toolName === "string") {
      bridge?.publish({
        type: "tool_completed",
        sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError === true,
        timestamp,
      });
    }
  } else if (event.type === "extension_error" || event.type === "rpc_parse_error" || event.type === "rpc_interaction_error") {
    bridge?.publish({ type: "error", sessionId, message: String(event.error ?? event.type), timestamp });
  }
}

async function supportsImages(): Promise<boolean> {
  if (!rpc || !sessionId) return false;
  try {
    const state = await rpc.request("get_state") as { sessionId?: unknown; model?: { input?: unknown } };
    return state.sessionId === sessionId && Array.isArray(state.model?.input) && state.model.input.includes("image");
  } catch { return false; }
}

async function inject(input: string, operationId: string, images?: RuntimeImageContent[]): Promise<void> {
  if (!rpc || unavailable || shuttingDown || status !== "idle" || pending) throw new SessionBusyError("Pi session is unavailable or working");
  return new Promise<void>((resolve, reject) => {
    // Reserve the operation before any capability await so cancellation can own it.
    const turn: PendingTurn = { operationId, dispatched: false, accepted: false, canceling: false, nativeSettled: false, steering: new Set(), resolve, reject };
    pending = turn;
    publishStatus("working");
    bridge?.publish({
      type: "turn_started",
      sessionId: sessionId!,
      operationId,
      timestamp: new Date().toISOString(),
    });
    void (async () => {
      const supported = !images?.length || await supportsImages();
      // An interrupted preparation may return after another turn has started.
      if (pending !== turn) return;
      if (!supported) throw new Error("Image input is not supported by the active Pi model");
      turn.dispatched = true;
      await rpc!.request("prompt", { message: input, ...(images?.length ? { images } : {}) });
      if (pending === turn && !turn.nativeSettled) turn.accepted = true;
    })().catch((error) => {
      if (pending !== turn) return;
      finishTurn(turn, error instanceof Error ? error : new Error(String(error)));
    });
  });
}

async function steer(input: string): Promise<void> {
  if (!rpc || status !== "working" || !pending?.dispatched) {
    throw new SessionBusyError("Pi session must be working to steer it");
  }
  if (queueVerified) await steerTurn(pending.operationId, input);
  else await rpc.request("steer", { message: input });
}

async function steerTurn(expectedTurnId: string, input: string): Promise<void> {
  if (!rpc || unavailable || shuttingDown || status !== "working" || !queueVerified) {
    throw new PiSteeringRejectedError("Expected Pi turn is unavailable");
  }
  await steerOwnedTurn(rpc, () => pending, expectedTurnId, input);
}

async function interrupt(): Promise<void> {
  if (!rpc || status !== "working") {
    throw new SessionBusyError("Pi session must be working to interrupt it");
  }
  if (pending && !pending.dispatched) {
    const canceled = pending;
    pending = undefined;
    publishStatus("idle");
    canceled.resolve();
    return;
  }
  if (pending) pending.canceling = true;
  await rpc.request("abort");
}

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  publishStatus("offline");
  pending?.reject(new Error("Runtime-owned Pi session stopped before the turn completed"));
  pending = undefined;
  await hostTools?.close();
  await rpc?.stop().catch((error) => log(`Failed to stop Pi: ${String(error)}\n`));
  await bridge?.close().catch((error) => log(`Failed to close bridge: ${String(error)}\n`));
  if (registrationId) await removeRegistration(registrationId);
  process.exit(exitCode);
}

/** The launcher polls for this file, so it must never be visible half-written. */
async function writeReady(result: { sessionId?: string; runtimeSessionId?: string; error?: string }): Promise<void> {
  const temporary = `${readyFile}.tmp`;
  await writeFile(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600 });
  await rename(temporary, readyFile);
}

async function main(): Promise<void> {
  await mkdir(dirname(readyFile), { recursive: true });
  if (runtimeSessionId && runtimeOwnerId) {
    const manifest = await readManagedSessionManifest(runtimeSessionId, runtimeOwnerId);
    if (!manifest || !resumeSessionFile || manifest.sessionFile !== resumeSessionFile) {
      throw new Error("Runtime-managed Pi session is missing its verified transcript");
    }
    await validatePiSessionFile(resumeSessionFile, cwd, manifest.transcriptId);
    await recordManagedSessionWorkerStarted(runtimeSessionId, runtimeOwnerId, process.argv.includes("--isolated-process-group"));
  }
  const toolsFile = optionalArgument("--host-tools-file");
  if (toolsFile) {
    if (!runtimeSessionId || !runtimeOwnerId) throw new Error("Native host tools require an owned managed session");
    const definitions = hostToolDefinitions(JSON.parse(await readFile(toolsFile, "utf8")));
    hostTools = await createOwnedHostTools({ definitions, getTurn: () => pending?.dispatched ? pending : undefined });
  }
  rpc = new PiRpcProcess(cwd, (text) => void log(text), {
    systemPromptFile,
    appendSystemPromptFile,
    sessionFile: resumeSessionFile,
    disableSkillDiscovery,
    skillPaths,
    ...(hostTools ? { extensionPaths: [fileURLToPath(new URL("./host-tools-extension.js", import.meta.url))],
      privateEnv: { MINU_RUNTIME_HOST_TOOL_ORIGIN: hostTools.extensionTarget.origin,
        MINU_RUNTIME_HOST_TOOL_TOKEN: hostTools.extensionTarget.token } } : {}),
  });
  rpc.onEvent(handleEvent);
  rpc.onExit((_code, _signal) => {
    if (!shuttingDown) void shutdown(1);
  });

  if (modelProvider && modelId) {
    const available = (await rpc.request("get_available_models")) as {
      models?: Array<{ provider?: unknown; id?: unknown }>;
    };
    const exists = available.models?.some(
      (model) => model.provider === modelProvider && model.id === modelId,
    );
    if (!exists) throw new Error(`Pi model is not available: ${modelProvider}/${modelId}`);
    await rpc.request("set_model", { provider: modelProvider, modelId });
  }
  if (reasoningLevel) {
    const available = (await rpc.request("get_available_thinking_levels")) as { levels?: unknown[] };
    if (!available.levels?.includes(reasoningLevel)) {
      throw new Error(`Pi reasoning level is not available for the selected model: ${reasoningLevel}`);
    }
    await rpc.request("set_thinking_level", { level: reasoningLevel });
  }

  const state = (await rpc.request("get_state")) as Record<string, unknown>;
  if (typeof state.sessionId !== "string") throw new Error("Pi RPC did not return a session id");
  if (modelProvider && modelId) {
    const selected = state.model as { provider?: unknown; id?: unknown } | undefined;
    if (selected?.provider !== modelProvider || selected?.id !== modelId) {
      throw new Error("Pi did not apply the requested model");
    }
  }
  if (reasoningLevel && state.thinkingLevel !== reasoningLevel) {
    throw new Error("Pi did not apply the requested reasoning level");
  }
  sessionId = state.sessionId;
  const initialQueue = nativeQueueState(state, sessionId);
  if (initialQueue && (initialQueue.working || initialQueue.pending !== 0)) {
    throw new Error("Owned Pi startup requires a verified idle native input queue");
  }
  queueVerified = initialQueue !== undefined;
  status = state.isStreaming === true ? "working" : "idle";
  registrationId = runtimeSessionId ?? sessionId;
  await log("");
  const diagnosticOpener = await resolveLocalDiagnosticOpener();
  const token = randomBytes(32).toString("hex");
  bridge = await createPiBridgeServer({
    sessionId,
    token,
    getStatus: () => status,
    ...(runtimeSessionId && runtimeOwnerId ? {
      managedSession: { id: runtimeSessionId, ownerId: runtimeOwnerId },
      getSessionProfile: createSessionProfileReader(rpc, sessionId),
      getSessionIntegrations: createSessionIntegrationsReader(rpc, sessionId),
      ...(hostTools ? { configureHostTools: (target) => hostTools!.configure(target) } : {}),
    } : {}),
    send: inject,
    supportsImages,
    steer,
    ...(queueVerified ? { steerTurn } : {}),
    interrupt,
    openDiagnostic: diagnosticOpener
      ? () => openLocalDiagnosticFile(logFile, diagnosticOpener)
      : undefined,
    getMessages: async () => {
      const data = (await rpc!.request("get_messages")) as { messages?: unknown[] };
      return normalizePiMessages(data.messages ?? []);
    },
    stop: () => shutdown(),
    stopRequiresIdle: Boolean(runtimeSessionId),
  });
  await writeRegistration({
    sessionId: registrationId,
    ...(runtimeSessionId ? { ownerId: runtimeOwnerId } : {}),
    endpoint: bridge.endpoint,
    token,
    pid: process.pid,
    cwd,
    sessionFile: typeof state.sessionFile === "string" ? state.sessionFile : undefined,
    ownership: "owned",
    logFile,
    updatedAt: new Date().toISOString(),
  });
  if (runtimeSessionId && runtimeOwnerId) {
    await recordManagedSessionWorker(
      runtimeSessionId,
      runtimeOwnerId,
      typeof state.sessionFile === "string" ? state.sessionFile : undefined,
      sessionId,
    );
  }
  await writeReady({ sessionId, runtimeSessionId });
}

process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));

main().catch(async (error) => {
  await log(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`).catch(() => {});
  await writeReady({ error: error instanceof Error ? error.message : String(error) }).catch(() => {});
  await shutdown(1);
});
