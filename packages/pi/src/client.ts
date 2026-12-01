import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentEvent,
  AgentRuntime,
  AgentSession,
  AgentStartConfig,
  AgentStatus,
  AgentTurn,
  ManagedAgentSession,
  ManagedSessionSummary,
  RuntimeActivityEvent,
  RuntimeActivityOptions,
  RuntimeActivityPhase,
  RuntimeLaunchCapabilities,
  RuntimeMessage,
  RuntimeImageContent,
  RuntimeInputCapabilities,
  RuntimeSessionCapabilities,
  RuntimeSessionProfile,
  RuntimeSessionEvents,
  RuntimeSkillCapability,
} from "@minu/runtime-core";
import { sessionProfile, SESSION_PROFILE_LIMITS, sessionEvents, SESSION_EVENTS_LIMITS, sessionIntegrations, SESSION_INTEGRATIONS_LIMITS, type RuntimeIntegrationSnapshot, runtimeInput } from "@minu/runtime-core";
import { PiRpcProcess } from "./pi-rpc.js";
import { hostToolDefinitions, hostToolTarget, type RuntimeHostToolTarget } from "@minu/runtime-core";
import { processGroupExists, terminateManagedWorker } from "./worker-recovery.js";
import { removeRegistration } from "./registry.js";
import { inspectRegistration, listRegistrations, readRegistration, registryDirectory, type PiSessionRegistration } from "./registry.js";
import {
  createManagedSessionManifest,
  listManagedSessionManifests,
  managedSessionAvailability,
  managedWorkerProcessExists,
  ManagedSessionBusyError,
  ManagedSessionNotFoundError,
  readManagedSessionManifest,
  removeManagedSessionManifest,
  validateManagedSessionIdentity,
  validatePiSessionFile,
  validateRuntimeOwnerId,
  withManagedSessionLock,
  writeManagedSessionManifest,
} from "./managed-sessions.js";

export class SessionOfflineError extends Error {}

async function registrationFor(sessionId: string) {
  const registration = await readRegistration(sessionId);
  if (!registration) throw new SessionOfflineError(`Pi session is offline: ${sessionId}`);
  return registration;
}

const SHORT_REQUEST_TIMEOUT_MS = 10_000;
const CONTROL_REQUEST_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;

async function checkedFetch(
  sessionId: string,
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<Response> {
  const registration = await registrationFor(sessionId);
  let response: Response;
  const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = init?.signal && timeoutSignal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : init?.signal ?? timeoutSignal;
  try {
    response = await fetch(`${registration.endpoint}${path}`, {
      ...init,
      signal,
      headers: {
        authorization: `Bearer ${registration.token}`,
        ...init?.headers,
      },
    });
  } catch (error) {
    if (timeoutSignal?.aborted && !init?.signal?.aborted) {
      throw new Error(`Pi session request timed out after ${timeoutMs}ms: ${path}`);
    }
    throw new SessionOfflineError(`Could not reach Pi session ${sessionId}: ${String(error)}`);
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string; steeringOutcome?: unknown };
    const error = new Error(body.error ?? `Runtime request failed (${response.status})`);
    if (path === "/steer-turn" && [400, 405, 409].includes(response.status) && body.steeringOutcome === "not_delivered") {
      Object.assign(error, { steeringOutcome: "not_delivered" as const });
    }
    throw error;
  }
  return response;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

async function terminateChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  child.kill("SIGTERM");
  if (await Promise.race([exited.then(() => true), delay(5_000).then(() => false)])) return;
  child.kill("SIGKILL");
  await Promise.race([exited, delay(1_000)]);
}

interface DiscoveredPiSkill extends RuntimeSkillCapability {
  path: string;
}

async function discoverSkills(rpc: PiRpcProcess, selected: string[] = []): Promise<DiscoveredPiSkill[]> {
  const available = (await rpc.request("get_commands")) as { commands?: unknown[] };
  // A selection must not be emptied by an answer that cannot be read.
  if (selected.length && !Array.isArray(available?.commands)) throw new Error("Pi skill discovery is unavailable");
  const seen = new Set<string>();
  return (available.commands ?? []).flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const command = value as Record<string, unknown>;
    const sourceInfo = command.sourceInfo;
    if (command.source !== "skill") return [];
    if (typeof command.name !== "string"
      || !sourceInfo || typeof sourceInfo !== "object"
      || typeof (sourceInfo as Record<string, unknown>).path !== "string") {
      if (selected.length && (typeof command.name !== "string" || selected.includes(command.name))) {
        throw new Error("Pi skill discovery is unavailable");
      }
      return [];
    }
    if (seen.has(command.name)) return [];
    seen.add(command.name);
    return [{
      id: command.name,
      name: command.name.startsWith("skill:") ? command.name.slice(6) : command.name,
      description: typeof command.description === "string" ? command.description : "",
      path: (sourceInfo as Record<string, unknown>).path as string,
    }];
  });
}

export interface PiAgentRuntimeOptions {
  requestTimeoutMs?: number;
  controlRequestTimeoutMs?: number;
  startTimeoutMs?: number;
  workerPath?: string;
}

export class PiAgentRuntime implements AgentRuntime {
  private readonly inspectionReads = new Set<string>();
  constructor(private readonly options: PiAgentRuntimeOptions = {}) {
    for (const [name, value] of Object.entries({
      requestTimeoutMs: options.requestTimeoutMs,
      controlRequestTimeoutMs: options.controlRequestTimeoutMs,
      startTimeoutMs: options.startTimeoutMs,
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
        throw new RangeError(`${name} must be a positive integer`);
      }
    }
  }

  async capabilities(config: Pick<AgentStartConfig, "cwd"> = {}): Promise<RuntimeLaunchCapabilities> {
    const rpc = new PiRpcProcess(resolve(config.cwd ?? process.cwd()), () => {});
    try {
      const available = (await rpc.request("get_available_models")) as { models?: unknown[] };
      const models = (available.models ?? []).flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const model = value as Record<string, unknown>;
        if (typeof model.provider !== "string" || typeof model.id !== "string") return [];
        return [{
          provider: model.provider,
          id: model.id,
          name: typeof model.name === "string" ? model.name : model.id,
          reasoning: model.reasoning === true,
        }];
      });
      const reasoningLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
      const state = (await rpc.request("get_state")) as Record<string, unknown>;
      const stateModel = state.model && typeof state.model === "object"
        ? state.model as Record<string, unknown>
        : undefined;
      const defaultModel = stateModel
        && typeof stateModel.provider === "string"
        && typeof stateModel.id === "string"
        && models.some((model) => model.provider === stateModel.provider && model.id === stateModel.id)
        ? { provider: stateModel.provider, id: stateModel.id }
        : undefined;
      const defaultReasoningLevel = typeof state.thinkingLevel === "string"
        && reasoningLevels.includes(state.thinkingLevel as typeof reasoningLevels[number])
        ? state.thinkingLevel as typeof reasoningLevels[number]
        : undefined;
      const skills = (await discoverSkills(rpc)).map(({ path: _path, ...skill }) => skill);
      return {
        models,
        reasoningLevels: [...reasoningLevels],
        skills,
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
      };
    } finally {
      await rpc.stop();
    }
  }

  async start(config: AgentStartConfig = {}): Promise<AgentSession> {
    return this.startWorker(config);
  }

  async startManaged(config: AgentStartConfig, ownerId: string): Promise<ManagedAgentSession> {
    validateRuntimeOwnerId(ownerId);
    const managedSessionId = randomUUID();
    return withManagedSessionLock(managedSessionId, ownerId, async () => {
      const manifest = await createManagedSessionManifest(config, ownerId, managedSessionId);
      try {
        const session = await this.startWorker(manifest.launchConfig, {
          managedSessionId,
          ownerId,
          sessionFile: manifest.sessionFile,
        });
        return { ...session, id: managedSessionId, ownerId, ownership: "owned" };
      } catch (error) {
        if (manifest.sessionFile) await rm(manifest.sessionFile, { force: true }).catch(() => {});
        await removeManagedSessionManifest(managedSessionId, ownerId).catch(() => {});
        throw error;
      }
    });
  }

  private async startWorker(
    config: AgentStartConfig,
    managed?: { managedSessionId: string; ownerId: string; sessionFile?: string },
  ): Promise<AgentSession> {
    const hostTools = hostToolDefinitions(config.hostTools ?? []);
    if (hostTools.length && !managed) throw new Error("Native host tools require an owned managed session");
    if (config.systemPrompt !== undefined && config.appendSystemPrompt !== undefined) {
      throw new Error("systemPrompt and appendSystemPrompt cannot both be set");
    }
    if (config.model && (!config.model.provider.trim() || !config.model.id.trim())) {
      throw new Error("model provider and id must be non-empty");
    }
    if (config.model && (config.model.provider.length > 100 || config.model.id.length > 300)) {
      throw new Error("model provider or id is too large");
    }
    if (config.skillIds !== undefined && (!Array.isArray(config.skillIds)
      || config.skillIds.length > 100
      || config.skillIds.some((id) => typeof id !== "string" || !id.trim() || id !== id.trim() || id.length > 200)
      || new Set(config.skillIds).size !== config.skillIds.length)) {
      throw new Error("skillIds must contain at most 100 unique, non-empty skill ids");
    }
    const cwd = resolve(config.cwd ?? process.cwd());
    let skillPaths: string[] | undefined;
    if (config.skillIds !== undefined) {
      const discovery = new PiRpcProcess(cwd, () => {});
      try {
        const skills = await discoverSkills(discovery, config.skillIds);
        const byId = new Map(skills.map((skill) => [skill.id, skill.path]));
        skillPaths = config.skillIds.flatMap((id) => byId.get(id) ?? []);
      } finally {
        await discovery.stop();
      }
    }
    const launchId = randomUUID();
    const directory = registryDirectory();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const readyFile = resolve(directory, `.launch-${launchId}.json`);
    const logFile = resolve(directory, `.launch-${launchId}.log`);
    const promptFile = resolve(directory, `.launch-${launchId}.prompt`);
    const toolsFile = resolve(directory, `.launch-${launchId}.host-tools.json`);
    const worker = this.options.workerPath
      ? resolve(this.options.workerPath)
      : fileURLToPath(new URL("./owned-worker.js", import.meta.url));
    const workerArgs = [worker, "--cwd", cwd, "--ready-file", readyFile, "--log-file", logFile];
    if (hostTools.length) {
      await writeFile(toolsFile, JSON.stringify(hostTools), { mode: 0o600 });
      workerArgs.push("--host-tools-file", toolsFile);
    }
    if (managed) {
      workerArgs.push("--runtime-session-id", managed.managedSessionId, "--runtime-owner-id", managed.ownerId);
      if (managed.sessionFile) workerArgs.push("--resume-session-file", managed.sessionFile);
    }
    if (config.systemPrompt !== undefined) {
      await writeFile(promptFile, config.systemPrompt, { mode: 0o600 });
      workerArgs.push("--system-prompt-file", promptFile);
    }
    if (config.appendSystemPrompt !== undefined) {
      await writeFile(promptFile, config.appendSystemPrompt, { mode: 0o600 });
      workerArgs.push("--append-system-prompt-file", promptFile);
    }
    if (config.model) {
      workerArgs.push("--model-provider", config.model.provider.trim(), "--model-id", config.model.id.trim());
    }
    if (config.reasoningLevel) workerArgs.push("--reasoning-level", config.reasoningLevel);
    if (skillPaths !== undefined) {
      workerArgs.push("--disable-skill-discovery");
      for (const path of skillPaths) workerArgs.push("--skill-path", path);
    }
    const isolated = Boolean(managed) && process.platform !== "win32";
    if (isolated) workerArgs.push("--isolated-process-group");
    const child = spawn(process.execPath, workerArgs, {
      detached: isolated,
      stdio: "ignore",
      env: process.env,
    });
    let cancelled = false;
    const failed = new Promise<never>((_resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        setTimeout(async () => {
          try {
            const result = JSON.parse(await readFile(readyFile, "utf8")) as { error?: string };
            if (result.error) {
              reject(new Error(result.error));
              return;
            }
          } catch {}
          reject(new Error(`Pi Runtime worker exited before readiness (${signal ?? code ?? "unknown"}). See ${logFile}`));
        }, 20);
      });
    });
    const timeoutMs = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    let started = false;
    void failed.catch(() => {});
    try {
      if (managed) {
        const manifest = await readManagedSessionManifest(managed.managedSessionId, managed.ownerId);
        if (!manifest || !child.pid) throw new Error("Managed worker launch lost its manifest");
        manifest.workerPid = child.pid;
        manifest.workerProcessGroup = isolated ? child.pid : undefined;
        manifest.updatedAt = new Date().toISOString();
        await writeManagedSessionManifest(manifest);
      }
      const ready = (async () => {
        const deadline = Date.now() + timeoutMs;
        while (!cancelled && Date.now() < deadline) {
          try {
            const result = JSON.parse(await readFile(readyFile, "utf8")) as {
              sessionId?: string;
              runtimeSessionId?: string;
              error?: string;
            };
            if (result.error) throw new Error(result.error);
            if (result.sessionId) {
              if (child.exitCode !== null || child.signalCode !== null) {
                throw new Error(`Pi Runtime worker exited during startup. See ${logFile}`);
              }
              return result.sessionId;
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          await delay(Math.min(100, Math.max(1, deadline - Date.now())));
        }
        throw new Error(`Timed out starting Pi runtime after ${timeoutMs}ms. See ${logFile}`);
      })();
      const sessionId = await Promise.race([ready, failed]);
      started = true;
      child.unref();
      return { id: sessionId, runtime: "pi", ownership: "owned", cwd };
    } finally {
      cancelled = true;
      if (!started) await terminateChild(child);
      await Promise.all([readyFile, `${readyFile}.tmp`, promptFile, toolsFile].map((path) => rm(path, { force: true })));
    }
  }

  private async activeManagedRegistration(
    manifest: NonNullable<Awaited<ReturnType<typeof readManagedSessionManifest>>>,
    ownerId: string,
  ): Promise<PiSessionRegistration | undefined> {
    const readActive = async () => {
      const registration = await readRegistration(manifest.managedSessionId);
      if (registration && registration.ownerId !== ownerId) {
        throw new ManagedSessionNotFoundError("Runtime-managed session is not available for this owner");
      }
      return registration;
    };
    let registration = await readActive();
    if (registration || !manifest.workerPid || !managedWorkerProcessExists(manifest.workerPid)) return registration;
    const deadline = Date.now() + (this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
    while (Date.now() < deadline && managedWorkerProcessExists(manifest.workerPid)) {
      registration = await readActive();
      if (registration) return registration;
      await delay(25);
    }
    registration = await readActive();
    if (registration) return registration;
    if (managedWorkerProcessExists(manifest.workerPid)) {
      throw new ManagedSessionBusyError("Runtime-managed session worker is still starting");
    }
    return undefined;
  }

  async resume(managedSessionId: string, ownerId: string, options?: { allowStopped?: boolean }): Promise<ManagedAgentSession> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    return withManagedSessionLock(managedSessionId, ownerId, async () => {
      const manifest = await readManagedSessionManifest(managedSessionId, ownerId);
      if (!manifest || manifest.state === "destroying") {
        throw new ManagedSessionNotFoundError("Runtime-managed session is not available for this owner");
      }
      if (manifest.requiresExplicitResume && !options?.allowStopped) {
        throw new ManagedSessionBusyError("Runtime session was manually stopped; explicit resume is required");
      }
      const active = await this.activeManagedRegistration(manifest, ownerId);
      if (active) {
        if (manifest.requiresExplicitResume) {
          delete manifest.requiresExplicitResume;
          manifest.updatedAt = new Date().toISOString();
          await writeManagedSessionManifest(manifest);
        }
        return { id: managedSessionId, runtime: "pi", ownership: "owned", cwd: active.cwd, ownerId };
      }
      if (!manifest.sessionFile) {
        throw new ManagedSessionNotFoundError("Runtime-managed session has no verified resume material");
      }
      await validatePiSessionFile(manifest.sessionFile, manifest.cwd, manifest.transcriptId);
      manifest.state = "resuming";
      manifest.updatedAt = new Date().toISOString();
      await writeManagedSessionManifest(manifest);
      try {
        const session = await this.startWorker(manifest.launchConfig, {
          managedSessionId,
          ownerId,
          sessionFile: manifest.sessionFile,
        });
        if (manifest.requiresExplicitResume) {
          const latest = await readManagedSessionManifest(managedSessionId, ownerId);
          if (!latest) throw new Error("Managed session disappeared during resume");
          delete latest.requiresExplicitResume;
          await writeManagedSessionManifest(latest);
        }
        return { ...session, id: managedSessionId, ownerId, ownership: "owned" };
      } catch (error) {
        const latest = await readManagedSessionManifest(managedSessionId, ownerId).catch(() => undefined);
        if (latest) {
          latest.state = "suspended";
          latest.updatedAt = new Date().toISOString();
          await writeManagedSessionManifest(latest).catch(() => {});
        }
        throw error;
      }
    });
  }

  async forceStopManaged(managedSessionId: string, ownerId: string): Promise<void> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    return withManagedSessionLock(managedSessionId, ownerId, async () => {
      const manifest = await readManagedSessionManifest(managedSessionId, ownerId);
      if (!manifest || manifest.state === "destroying") {
        throw new ManagedSessionNotFoundError("Runtime-managed session is not available for this owner");
      }
      const registration = await inspectRegistration(managedSessionId);
      if (registration && (registration.ownerId !== ownerId || registration.pid !== manifest.workerPid)) {
        throw new ManagedSessionNotFoundError("Runtime-managed worker ownership does not match");
      }
      const previousState = manifest.state;
      manifest.state = "suspending";
      manifest.requiresExplicitResume = true;
      manifest.updatedAt = new Date().toISOString();
      await writeManagedSessionManifest(manifest);
      if (!registration && !manifest.workerProcessGroup && manifest.workerPid
        && !managedWorkerProcessExists(manifest.workerPid) && previousState !== "suspended") {
        // A dead legacy bridge does not prove its native writer also exited.
        throw new Error("Legacy Runtime worker descendants cannot be verified; session remains fenced");
      }
      if (registration) {
        // Bypass normal idle admission, not ownership. Do not depend on Pi RPC/status.
        await fetch(`${registration.endpoint}/managed/stop`, {
          method: "POST",
          redirect: "error",
          headers: { authorization: `Bearer ${registration.token}`, "content-type": "application/json" },
          body: JSON.stringify({ managedSessionId, ownerId }),
          signal: AbortSignal.timeout(2_000),
        }).then((response) => response.body?.cancel()).catch(() => {});
      }
      const alive = () => manifest.workerProcessGroup
        ? processGroupExists(manifest.workerProcessGroup)
        : Boolean(manifest.workerPid && managedWorkerProcessExists(manifest.workerPid));
      if (registration) {
        const deadline = Date.now() + 7_000;
        while (alive() && Date.now() < deadline) await delay(50);
      }
      if (alive()) await terminateManagedWorker(manifest, resolve(this.options.workerPath ?? fileURLToPath(new URL("./owned-worker.js", import.meta.url))));
      if (alive()) throw new Error("Runtime worker exit could not be confirmed");
      // Stop succeeds even if resume material is invalid. Resume validates it separately.
      await removeRegistration(managedSessionId);
      delete manifest.workerPid;
      delete manifest.workerProcessGroup;
      manifest.state = "suspended";
      manifest.updatedAt = new Date().toISOString();
      await writeManagedSessionManifest(manifest);
    });
  }

  async suspend(managedSessionId: string, ownerId: string): Promise<void> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    return withManagedSessionLock(managedSessionId, ownerId, async () => {
      const manifest = await readManagedSessionManifest(managedSessionId, ownerId);
      if (!manifest || manifest.state === "destroying") {
        throw new ManagedSessionNotFoundError("Runtime-managed session is not available for this owner");
      }
      const registration = await this.activeManagedRegistration(manifest, ownerId);
      if (!registration) {
        if (!manifest.sessionFile) throw new ManagedSessionNotFoundError("Runtime-managed session has no resume material");
        await validatePiSessionFile(manifest.sessionFile, manifest.cwd, manifest.transcriptId);
        manifest.state = "suspended";
        manifest.updatedAt = new Date().toISOString();
        await writeManagedSessionManifest(manifest);
        return;
      }
      if (await this.status(managedSessionId) === "working") {
        throw new ManagedSessionBusyError("A working Runtime-managed session cannot be suspended");
      }
      manifest.state = "suspending";
      manifest.updatedAt = new Date().toISOString();
      await writeManagedSessionManifest(manifest);
      try {
        await this.stopWorker(managedSessionId);
      } catch (error) {
        const stillActive = await readRegistration(managedSessionId).catch(() => undefined);
        if (stillActive) {
          manifest.state = "active";
          manifest.updatedAt = new Date().toISOString();
          await writeManagedSessionManifest(manifest).catch(() => {});
          throw error;
        }
      }
      const latest = await readManagedSessionManifest(managedSessionId, ownerId);
      if (!latest) throw new ManagedSessionNotFoundError("Runtime-managed session metadata disappeared during suspend");
      if (!latest.sessionFile) throw new ManagedSessionNotFoundError("Runtime-managed session has no resume material");
      await validatePiSessionFile(latest.sessionFile, latest.cwd, latest.transcriptId);
      latest.state = "suspended";
      latest.updatedAt = new Date().toISOString();
      await writeManagedSessionManifest(latest);
    });
  }

  async destroy(managedSessionId: string, ownerId: string): Promise<void> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    return withManagedSessionLock(managedSessionId, ownerId, async () => {
      let manifest;
      let unreadableManifest = false;
      try {
        manifest = await readManagedSessionManifest(managedSessionId, ownerId);
      } catch {
        unreadableManifest = true;
      }
      if (!manifest) {
        const orphaned = await readRegistration(managedSessionId);
        if (orphaned && orphaned.ownerId !== ownerId) {
          throw new ManagedSessionNotFoundError("Runtime-managed session is not available for this owner");
        }
        if (orphaned) {
          if (await this.status(managedSessionId) === "working") {
            throw new ManagedSessionBusyError("A working Runtime-managed session cannot be destroyed");
          }
          try {
            await this.stopWorker(managedSessionId);
          } catch (error) {
            if (await readRegistration(managedSessionId)) throw error;
          }
        }
        if (unreadableManifest) await removeManagedSessionManifest(managedSessionId, ownerId);
        return;
      }
      const registration = await this.activeManagedRegistration(manifest, ownerId);
      if (registration) {
        if (await this.status(managedSessionId) === "working") {
          throw new ManagedSessionBusyError("A working Runtime-managed session cannot be destroyed");
        }
      }
      manifest.state = "destroying";
      manifest.updatedAt = new Date().toISOString();
      await writeManagedSessionManifest(manifest);
      if (registration) {
        try {
          await this.stopWorker(managedSessionId);
        } catch (error) {
          const stillActive = await readRegistration(managedSessionId).catch(() => undefined);
          if (stillActive) {
            manifest.state = "active";
            manifest.updatedAt = new Date().toISOString();
            await writeManagedSessionManifest(manifest).catch(() => {});
            throw error;
          }
        }
      }
      await removeManagedSessionManifest(managedSessionId, ownerId);
    });
  }

  async getManagedSession(managedSessionId: string, ownerId: string, options: { signal?: AbortSignal } = {}): Promise<ManagedSessionSummary | undefined> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    options.signal?.throwIfAborted();
    let manifest;
    try {
      manifest = await readManagedSessionManifest(managedSessionId, ownerId);
    } catch {
      options.signal?.throwIfAborted();
      return { id: managedSessionId, ownerId, state: "unavailable", unavailableReason: "session_metadata_unavailable" };
    }
    options.signal?.throwIfAborted();
    if (!manifest) return undefined;
    const registration = await inspectRegistration(managedSessionId);
    options.signal?.throwIfAborted();
    const mismatch = registration && (registration.ownerId !== ownerId
      || (manifest.workerPid !== undefined && registration.pid !== manifest.workerPid));
    const active = !mismatch && (registration !== undefined
      || (manifest.workerPid !== undefined && managedWorkerProcessExists(manifest.workerPid)));
    // Status never opens the transcript. The selected transcript is validated by resume,
    // under the same lifecycle lock that excludes a second writer.
    return {
      id: managedSessionId,
      ownerId,
      ...(mismatch || manifest.state === "destroying" || (!active && (!manifest.sessionFile || manifest.state === "starting"))
        ? { state: "unavailable" as const, unavailableReason: "session_metadata_unavailable" as const }
        : { state: active ? "active" as const : "suspended" as const }),
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
    };
  }

  async listManagedSessions(ownerId: string, options: { signal?: AbortSignal } = {}): Promise<ManagedSessionSummary[]> {
    validateRuntimeOwnerId(ownerId);
    options.signal?.throwIfAborted();
    const manifests = await listManagedSessionManifests(ownerId);
    options.signal?.throwIfAborted();
    const summaries = await Promise.all(manifests.map(async (entry) => {
      options.signal?.throwIfAborted();
      const manifest = entry.manifest;
      if (!manifest) {
        return {
          id: entry.managedSessionId,
          ownerId,
          state: "unavailable" as const,
          unavailableReason: "session_metadata_unavailable" as const,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        };
      }
      const registration = await readRegistration(entry.managedSessionId).catch(() => undefined);
      options.signal?.throwIfAborted();
      const registrationOwnerMatches = registration?.ownerId === ownerId;
      const isActive = registrationOwnerMatches
        || (!registration && manifest.state === "active" && manifest.workerPid !== undefined
          && managedWorkerProcessExists(manifest.workerPid));
      return {
        id: entry.managedSessionId,
        ownerId,
        ...(registration && !registrationOwnerMatches
          ? { state: "unavailable" as const, unavailableReason: "session_metadata_unavailable" as const }
          : await managedSessionAvailability(manifest, isActive, options)),
        ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      };
    }));
    options.signal?.throwIfAborted();
    const knownIds = new Set(summaries.map(({ id }) => id));
    for (const registration of await listRegistrations()) {
      if (registration.ownerId !== ownerId || knownIds.has(registration.sessionId)) continue;
      const updatedAt = Number.isFinite(Date.parse(registration.updatedAt)) ? registration.updatedAt : undefined;
      summaries.push({
        id: registration.sessionId,
        ownerId,
        state: "unavailable",
        ...(updatedAt ? { updatedAt } : {}),
      });
    }
    options.signal?.throwIfAborted();
    return summaries;
  }

  async send(sessionId: string, input: string, images?: RuntimeImageContent[]): Promise<void> {
    const content = runtimeInput(input, images);
    await checkedFetch(sessionId, "/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: content.input, ...(content.images.length ? { images: content.images } : {}) }),
    }, this.options.controlRequestTimeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS);
  }

  async startTurn(sessionId: string, turnId: string, input: string, images?: RuntimeImageContent[]): Promise<AgentTurn> {
    const content = runtimeInput(input, images);
    const response = await checkedFetch(sessionId, "/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId, input: content.input, ...(content.images.length ? { images: content.images } : {}) }),
    }, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
    return ((await response.json()) as { turn: AgentTurn }).turn;
  }

  async inputCapabilities(sessionId: string): Promise<RuntimeInputCapabilities> {
    const response = await checkedFetch(sessionId, "/input-capabilities", undefined, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
    const { capabilities } = await response.json() as { capabilities?: RuntimeInputCapabilities };
    if (capabilities?.version !== 1 || typeof capabilities.images !== "boolean") throw new Error("Invalid Runtime input capability response");
    return { version: 1, images: capabilities.images };
  }

  async turn(sessionId: string, turnId: string): Promise<AgentTurn | undefined> {
    const response = await checkedFetch(sessionId, `/turns/${encodeURIComponent(turnId)}`, undefined, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
    const body = (await response.json()) as { turn: AgentTurn | null };
    return body.turn ?? undefined;
  }

  async steer(sessionId: string, input: string): Promise<void> {
    await checkedFetch(sessionId, "/steer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input }),
    }, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
  }

  async steerTurn(sessionId: string, expectedTurnId: string, input: string): Promise<void> {
    if (typeof expectedTurnId !== "string" || !expectedTurnId.trim() || expectedTurnId.includes("\0") || Buffer.byteLength(expectedTurnId) > 256) {
      throw Object.assign(new Error("Expected Runtime turn is required"), { steeringOutcome: "not_delivered" as const });
    }
    const text = runtimeInput(input, undefined).input;
    await checkedFetch(sessionId, "/steer-turn", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedTurnId, input: text }),
    }, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
  }

  async interrupt(sessionId: string): Promise<void> {
    await checkedFetch(sessionId, "/interrupt", { method: "POST" }, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
  }

  async status(sessionId: string): Promise<AgentStatus> {
    try {
      const response = await checkedFetch(sessionId, "/status", undefined, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
      const body = (await response.json()) as { status: AgentStatus };
      return body.status;
    } catch (error) {
      if (error instanceof SessionOfflineError) return "offline";
      throw error;
    }
  }

  async sessionCapabilities(sessionId: string): Promise<RuntimeSessionCapabilities> {
    const response = await checkedFetch(
      sessionId,
      "/capabilities",
      undefined,
      this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS,
    );
    const body = (await response.json()) as { capabilities?: unknown };
    const value = body.capabilities;
    if (!value || typeof value !== "object") throw new Error("Invalid Runtime capability response");
    const candidate = value as Record<string, unknown>;
    const booleanFields = [
      "safeActivityEvents",
      "interrupt",
      "reconnectExisting",
      "interactiveAttach",
      "openDiagnostic",
      "liveSkillVerification",
    ] as const;
    if (candidate.version !== 1
      || booleanFields.some((field) => typeof candidate[field] !== "boolean")) {
      throw new Error("Invalid Runtime capability response");
    }
    return {
      version: 1,
      safeActivityEvents: candidate.safeActivityEvents as boolean,
      interrupt: candidate.interrupt as boolean,
      reconnectExisting: candidate.reconnectExisting as boolean,
      interactiveAttach: candidate.interactiveAttach as boolean,
      openDiagnostic: candidate.openDiagnostic as boolean,
      liveSkillVerification: candidate.liveSkillVerification as boolean,
      exactTurnSteering: candidate.exactTurnSteering === true,
    };
  }

  async inspectSessionProfile(managedSessionId: string, ownerId: string, options: { signal?: AbortSignal } = {}): Promise<RuntimeSessionProfile | undefined> {
    return this.inspectManaged(managedSessionId, ownerId, options, {
      path: "/session-profile", limits: SESSION_PROFILE_LIMITS, decode: value => sessionProfile(value.profile),
    });
  }

  async configureHostTools(managedSessionId: string, ownerId: string, target: RuntimeHostToolTarget | undefined): Promise<void> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    const value = target === undefined ? null : hostToolTarget(target);
    const registration = await inspectRegistration(managedSessionId);
    if (!registration || registration.ownerId !== ownerId) throw new Error("Native host tools unavailable");
    const response = await fetch(`${registration.endpoint}/host-tools`, { method: "POST", redirect: "error",
      signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${registration.token}`,
        "content-type": "application/json", "x-minu-runtime-owner": ownerId, "x-minu-runtime-session": managedSessionId },
      body: JSON.stringify({ target: value }) });
    // The response is empty. Never consume or reflect a worker's diagnostic body.
    await response.body?.cancel();
    const current = await inspectRegistration(managedSessionId);
    if (response.status !== 204 || !current || current.ownerId !== ownerId || current.endpoint !== registration.endpoint
      || current.token !== registration.token || current.pid !== registration.pid) throw new Error("Native host tools unavailable");
  }

  async inspectSessionIntegrations(managedSessionId: string, ownerId: string, options: { signal?: AbortSignal } = {}): Promise<RuntimeIntegrationSnapshot | undefined> {
    return this.inspectManaged(managedSessionId, ownerId, options, {
      path: "/session-integrations", limits: SESSION_INTEGRATIONS_LIMITS, decode: value => sessionIntegrations(value.snapshot),
    });
  }

  async inspectSessionEvents(managedSessionId: string, ownerId: string, options: { signal?: AbortSignal } = {}): Promise<RuntimeSessionEvents | undefined> {
    return this.inspectManaged(managedSessionId, ownerId, options, {
      path: "/session-events", limits: SESSION_EVENTS_LIMITS, decode: value => sessionEvents(value.events),
    });
  }

  /** Shared physical resource budget for optional reads, without lifecycle/discovery helpers. */
  private async inspectManaged<T>(managedSessionId: string, ownerId: string, options: { signal?: AbortSignal },
    resource: { path: string; limits: { readMs: number; bytes: number }; decode(value: Record<string, unknown>): T }): Promise<T | undefined> {
    validateManagedSessionIdentity(managedSessionId, ownerId);
    const signal = AbortSignal.any([AbortSignal.timeout(resource.limits.readMs), ...(options.signal ? [options.signal] : [])]);
    const same = (a: Awaited<ReturnType<typeof inspectRegistration>>, b: Awaited<ReturnType<typeof inspectRegistration>>) =>
      a && b && a.sessionId === b.sessionId && a.ownerId === b.ownerId && a.endpoint === b.endpoint && a.token === b.token && a.pid === b.pid;
    let aborted: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const key = JSON.stringify([ownerId, managedSessionId]);
      if (this.inspectionReads.has(key) || this.inspectionReads.size >= 16) return undefined;
      this.inspectionReads.add(key);
      const task = (async () => {
        const registration = await inspectRegistration(managedSessionId);
        signal.throwIfAborted();
        if (!registration || registration.ownerId !== ownerId) return undefined;
        const response = await fetch(`${registration.endpoint}${resource.path}`, { signal, redirect: "error", headers: {
          authorization: `Bearer ${registration.token}`, "x-minu-runtime-owner": ownerId, "x-minu-runtime-session": managedSessionId,
        } });
        if (!response.ok) { await response.body?.cancel(); return undefined; }
        const reader = response.body?.getReader();
        if (!reader) return undefined;
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          while (true) {
            const value = await reader.read();
            signal.throwIfAborted();
            if (value.done) break;
            bytes += value.value.byteLength;
            // The fixed envelope is included in each resource's transport bound.
            if (bytes > resource.limits.bytes) { await reader.cancel(); return undefined; }
            chunks.push(value.value);
          }
        } finally { reader.releaseLock(); }
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const projection = resource.decode(value);
        const current = await inspectRegistration(managedSessionId);
        signal.throwIfAborted();
        return same(registration, current) ? projection : undefined;
      })();
      const release = () => { this.inspectionReads.delete(key); };
      void task.then(release, release);
      return await Promise.race([task, new Promise<never>((_, reject) => {
        aborted = () => reject(new DOMException("Session inspection aborted", "AbortError"));
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
      })]);
    } catch {
      if (options.signal?.aborted) throw new DOMException("Session inspection aborted", "AbortError");
      return undefined;
    } finally { if (aborted) signal.removeEventListener("abort", aborted); }
  }

  async openDiagnostic(sessionId: string): Promise<void> {
    await checkedFetch(
      sessionId,
      "/diagnostic/open",
      { method: "POST" },
      this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS,
    );
  }

  async messages(sessionId: string): Promise<RuntimeMessage[]> {
    const response = await checkedFetch(sessionId, "/messages", undefined, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
    const body = (await response.json()) as { messages: RuntimeMessage[] };
    return body.messages;
  }

  async stop(sessionId: string): Promise<void> {
    const registration = await readRegistration(sessionId);
    if (registration?.ownerId) {
      await this.suspend(sessionId, registration.ownerId);
      return;
    }
    await this.stopWorker(sessionId);
  }

  private async stopWorker(sessionId: string): Promise<void> {
    await checkedFetch(sessionId, "/stop", { method: "POST" }, this.options.requestTimeoutMs ?? SHORT_REQUEST_TIMEOUT_MS);
    for (let attempt = 0; attempt < 50; attempt++) {
      // The bridge reports offline as soon as shutdown starts; wait for the worker to deregister too.
      if (!(await readRegistration(sessionId))) return;
      await delay(100);
    }
    throw new Error(`Timed out stopping Pi session: ${sessionId}`);
  }

  private async *eventStream(sessionId: string, signal?: AbortSignal): AsyncIterable<AgentEvent> {
    const controller = new AbortController();
    const streamSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    try {
      const registration = await registrationFor(sessionId);
      const response = await checkedFetch(sessionId, "/events", { signal: streamSignal });
      if (!response.body) throw new Error("Runtime event stream has no body");
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        while (true) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary < 0) break;
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const event = JSON.parse(line.slice(6)) as AgentEvent;
            yield registration.ownerId
              ? { ...event, sessionId }
              : event;
          }
        }
      }
    } finally {
      controller.abort();
    }
  }

  events(sessionId: string): AsyncIterable<AgentEvent> {
    return this.eventStream(sessionId);
  }

  async *activityEvents(
    sessionId: string,
    options: RuntimeActivityOptions,
  ): AsyncIterable<RuntimeActivityEvent> {
    const activeTools = new Set<string>();
    let currentPhase: RuntimeActivityPhase | undefined;
    try {
      for await (const event of this.eventStream(sessionId, options.signal)) {
        if (typeof event.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp))) continue;
        let nextPhase: RuntimeActivityPhase | undefined;
        if (event.type === "status") {
          if (event.status === "working" && activeTools.size === 0) nextPhase = "working";
          else if (event.status !== "working") {
            activeTools.clear();
            currentPhase = undefined;
          }
        } else if (event.type === "turn_started") {
          activeTools.clear();
          nextPhase = "working";
        } else if (event.type === "tool_started") {
          if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) continue;
          activeTools.add(event.toolCallId);
          nextPhase = "using_tools";
        } else if (event.type === "tool_completed") {
          if (typeof event.toolCallId !== "string" || !activeTools.delete(event.toolCallId)) continue;
          nextPhase = activeTools.size > 0 ? "using_tools" : "working";
        } else if (event.type === "message_delta" && activeTools.size === 0) {
          nextPhase = "responding";
        } else if (event.type === "turn_completed") {
          activeTools.clear();
          currentPhase = undefined;
        }
        if (nextPhase && nextPhase !== currentPhase) {
          currentPhase = nextPhase;
          yield { phase: nextPhase, observedAt: event.timestamp };
        }
      }
    } catch (error) {
      if (!options.signal.aborted) throw error;
    }
  }
}
