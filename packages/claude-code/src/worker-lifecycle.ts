import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { ManagedSessionSuspendReceipt } from "@minu/runtime-core";
import { ClaudeCodeManagedStore, type ClaudeCodeManagedManifest } from "./managed-store.js";
import { inspectClaudeCodeHistory } from "./native-history.js";
import { ClaudeCodeWorkerClient } from "./worker-client.js";
import { encodeClaudeCodeWorkerRegistration } from "./worker-registration.js";

const unavailable = () => new Error("Claude Code managed lifecycle unavailable");

/** Trusted-host eligibility, NOT OS containment or PID attestation. v3/v4 manifests predate the permission policy and
 * launch selections, so they keep the strict read-only MVP rules; v5 manifests carry a validated policy. */
export function requireClaudeCodePolicy(m: ClaudeCodeManagedManifest): void {
  if (process.platform === "win32") throw unavailable();
  if (m.version >= 5) return;
  if (m.policy.configuration !== "isolated" || m.policy.permissionMode !== "default"
    || !m.policy.tools || m.policy.tools.some(tool => !["Read", "Grep", "Glob"].includes(tool))
    || m.launchConfig.model !== undefined || m.launchConfig.reasoningLevel !== undefined || m.launchConfig.skillIds !== undefined) throw unavailable();
}
export function claudeCodeLiveWorker(m: ClaudeCodeManagedManifest, workerExecutable: string) {
  requireClaudeCodePolicy(m);
  if (m.requiresExplicitResume || m.worker.state !== "live" || m.worker.generation !== m.generation
    || m.worker.workerExecutable !== workerExecutable || m.worker.registration.processGroupId !== m.worker.registration.pid) throw unavailable();
  const scope = { sessionId: m.id, ownerId: m.ownerId, generation: m.generation, reservationId: m.worker.reservationId,
    workerExecutable, cwd: m.launchConfig.cwd, nativeConfigRoot: m.policy.nativeConfigRoot };
  return { scope, registration: m.worker.registration, bytes: encodeClaudeCodeWorkerRegistration(m.worker.registration, scope) };
}

/** Call under the session lease with no native writer (after PROVEN ABSENCE: the real engine finalizes its transcript only
 * after exit). Does NOT derive settlement: only a committed dispatch outcome requests this check.
 * - completed: exact input match, terminal end_turn, final leaf, drained queue (and exactly the recorded steering).
 * - failed/interrupted: structure only. The transcript legitimately ends mid-turn, so there is no tail to match; it must still
 *   parse (or be absent: nothing was materialized). Stop never validates total size. */
export async function claudeCodeCleanHistory(m: ClaudeCodeManagedManifest) {
  requireClaudeCodePolicy(m);
  if (m.native.state === "pending" && m.lastDispatch.state === "none") return [];
  if (m.native.state !== "bound" || m.lastDispatch.state !== "settled") throw unavailable();
  const common = { nativeSessionId: m.native.sessionId, canonicalCwd: m.launchConfig.cwd, nativeConfigRoot: m.policy.nativeConfigRoot, nativeRoot: true, acceptQueuedDeliveries: true };
  if (m.lastDispatch.outcome !== "completed") {
    const history = await inspectClaudeCodeHistory(common);
    return history.state === "present" ? history.messages : [];
  }
  const history = await inspectClaudeCodeHistory({ ...common, completedInput: {
    nativeMessageId: m.lastDispatch.nativeMessageId, fingerprint: m.lastDispatch.fingerprint,
    ...(m.lastDispatch.steers ? { steers: m.lastDispatch.steers } : {}),
  } });
  if (history.state !== "present") throw unavailable();
  return history.messages;
}
function cleanDispatch(m: ClaudeCodeManagedManifest): boolean {
  return m.native.state === "pending" ? m.lastDispatch.state === "none"
    : m.native.state === "bound" && m.lastDispatch.state === "settled";
}
/** Signal 0 ONLY: ESRCH means absent. EPERM leaves absence unproven, allowing
 * the caller's bounded read-only wait to continue; it never authorizes clearing.
 * Used only for the qualified current fresh-origin group under the accepted contract.
 * No nonzero signals, recovered-PID control, process-name search or fallback. */
function groupAbsent(group: number): boolean {
  try { process.kill(-group, 0); return false; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
    if (code === "EPERM") return false;
    throw unavailable();
  }
}

/** Healthy normal stop only. No lease across HTTP, no forced recovery or replay.
 * Unknown reply may still retire; absence + unchanged state + materialized history
 * are separate gates. Every mutation is attempted once; lost returns stay uncertain. */
export async function suspendClaudeCodeWorker(store: ClaudeCodeManagedStore, id: string, ownerId: string,
  workerExecutable: string, timeoutMs = 15_000, options: { issueReceipt?: boolean } = {}): Promise<void | ManagedSessionSuspendReceipt> {
  try {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw unavailable();
    const end = performance.now() + timeoutMs;
    const remaining = () => { const ms = Math.ceil(end - performance.now()); if (ms <= 0) throw unavailable(); return ms; };
    // Keep wake behind physical suspension and its confirmation/cleanup, not
    // merely behind the metadata write. Forced Stop uses no such mutex.
    let receipt: ManagedSessionSuspendReceipt | undefined;
    await store.withResumeLock(id, ownerId, async () => {
      remaining();
      const snapshot = await store.read(id, ownerId); if (!snapshot) throw unavailable();
      // Stop also revokes a receipt for an already suspended worker. No native
      // RPC or new writer is needed, and repeated Stop remains a no-op.
      if (!options.issueReceipt && snapshot.worker.state === "none") {
        await store.withSessionLock(id, ownerId, async lease => {
          const current = await store.read(id, ownerId);
          if (!current || JSON.stringify(current) !== JSON.stringify(snapshot)) throw unavailable();
          if (!current.requiresExplicitResume || current.idleSuspension) await lease.update(current.revision, { requiresExplicitResume: true });
        }, remaining());
        return;
      }
      if (!cleanDispatch(snapshot)) throw unavailable();
      const live = claudeCodeLiveWorker(snapshot, workerExecutable), frozen = JSON.stringify(snapshot);
      const exact = (current: ClaudeCodeManagedManifest | undefined) => { if (!current || JSON.stringify(current) !== frozen) throw unavailable(); };
      await store.withWorkerAdmission(live.scope, live.bytes, async (_, current) => { exact(current); }, remaining());
      // Require a living, authenticated idle worker before the one normal-stop request.
      const client = new ClaudeCodeWorkerClient(live.registration, Math.min(2_000, remaining()));
      if (await client.status() !== "idle") throw unavailable(); remaining();
      await store.withWorkerAdmission(live.scope, live.bytes, async (_, current) => { exact(current); }, remaining());
      try { await client.requestQuiesceIdle(); } catch { /* No retry: physical absence remains mandatory. */ }
      while (true) {
        remaining();
        if (groupAbsent(live.registration.pid)) break;
        await delay(Math.min(20, remaining()));
      }
      await store.withSessionLock(id, ownerId, async lease => {
        const current = await store.read(id, ownerId); exact(current); remaining();
        if (!groupAbsent(live.registration.pid)) throw unavailable();
        // History is judged only after proven exit. Even invalid history must
        // leave the proven-gone worker fenced and cleared, never recorded live.
        let history: unknown;
        try { await claudeCodeCleanHistory(current!); } catch (error) { history = error ?? unavailable(); }
        if (!groupAbsent(live.registration.pid)) throw unavailable();
        const fenced = await lease.update(current!.revision, { requiresExplicitResume: true });
        const cleared = await lease.clearWorkerAfterExit(fenced.revision, snapshot.generation, live.scope.reservationId, live.registration.pid);
        if (history !== undefined) throw unavailable();
        if (options.issueReceipt && cleared.version >= 5) {
          remaining();
          const pending = { generation: cleared.generation, receiptId: randomUUID(), confirmed: false };
          // Publication is still fenced. Even a lost return or failed cleanup
          // cannot authorize wake: only a caller receiving this receipt may
          // acknowledge intentional idle sleep in a separate operation.
          await lease.update(cleared.revision, { version: 6, idleSuspension: pending });
          remaining();
          receipt = { sessionId: id, ownerId, generation: pending.generation, receiptId: pending.receiptId };
        }
      }, remaining());
      remaining();
    }, remaining());
    remaining(); // Do not return a receipt after an unconfirmed mutex release.
    return receipt;
  } catch { throw unavailable(); }
}

/** Clean resume preparation; never clears an occupied/uncertain slot. Only explicit
 * admission may clear a Stop fence. The existing one-shot launcher follows outside this lease. */
export async function prepareClaudeCodeResume(store: ClaudeCodeManagedStore, id: string, ownerId: string, allowStopped = false): Promise<void> {
  try {
    const initial = await store.read(id, ownerId); if (!initial) throw unavailable();
    await store.withSessionLock(id, ownerId, async lease => {
      const m = await store.read(id, ownerId);
      if (!m || JSON.stringify(m) !== JSON.stringify(initial) || m.worker.state !== "none"
        || (!allowStopped && (m.requiresExplicitResume || !m.idleSuspension?.confirmed))) throw unavailable();
      await claudeCodeCleanHistory(m);
      if (m.requiresExplicitResume || m.idleSuspension) await lease.update(m.revision, { requiresExplicitResume: false, idleSuspension: null });
    });
  } catch { throw unavailable(); }
}
