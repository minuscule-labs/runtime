import { hostToolRequest } from "./host-tool-request.js";
import { HOST_TOOL_LIMITS, hostToolDefinitions, hostToolTarget,
  type RuntimeHostToolDefinition, type RuntimeHostToolTarget } from "./host-tools.js";

/** A worker-created execution identity. Abort it when that exact execution ends. */
export interface HostToolExecution { operationId: string; signal: AbortSignal }
const unavailable = () => new Error("Native host tool unavailable; inspect the task and retry only the original requestId and brief");
interface RetainedCall { fingerprint: string; result: Promise<unknown>; pending: boolean }

/** Volatile callback authority and bounded native-call replay, shared by owned adapters. */
export class HostToolInvoker {
  readonly definitions: RuntimeHostToolDefinition[];
  private target?: RuntimeHostToolTarget;
  private calls = new Set<AbortController>();
  private responses = new WeakMap<HostToolExecution, Map<string, RetainedCall>>();
  private completed: Array<{ calls: Map<string, RetainedCall>; id: string; call: RetainedCall }> = [];
  constructor(definitions: RuntimeHostToolDefinition[]) { this.definitions = hostToolDefinitions(definitions); }
  configure(value: RuntimeHostToolTarget | undefined): void {
    const next = value === undefined ? undefined : hostToolTarget(value);
    if (this.target?.origin === next?.origin && this.target?.token === next?.token) return;
    this.target = next;
    for (const call of this.calls) call.abort();
    this.responses = new WeakMap();
    this.completed = [];
  }
  invoke(execution: HostToolExecution, name: string, callId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const definition = this.definitions.find(tool => tool.name === name), target = this.target;
    if (!definition || !target || execution.signal.aborted || signal?.aborted || typeof callId !== "string"
      || !callId || callId.length > 200 || !args || typeof args !== "object" || Array.isArray(args)) return Promise.reject(unavailable());
    let fingerprint: string;
    try { fingerprint = JSON.stringify([name, args]); } catch { return Promise.reject(unavailable()); }
    if (Buffer.byteLength(fingerprint) > HOST_TOOL_LIMITS.requestBytes) return Promise.reject(unavailable());
    const retained = this.responses.get(execution) ?? new Map();
    const previous = retained.get(callId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return Promise.reject(unavailable());
      if (definition.replayPolicy !== "revalidate") return previous.result;
      // A second pending read must not gain a second response release from the first
      // authorization. Once settled, the same native call is admitted afresh below.
      if (previous.pending) return Promise.reject(unavailable());
    }
    if ((!previous && retained.size >= 64) || this.calls.size >= HOST_TOOL_LIMITS.calls) return Promise.reject(unavailable());
    this.responses.set(execution, retained);
    const cancellation = new AbortController(); this.calls.add(cancellation);
    const combined = AbortSignal.any([execution.signal, cancellation.signal, ...(signal ? [signal] : [])]);
    const timeoutMs = definition.timeoutMs ?? HOST_TOOL_LIMITS.callMs;
    const timer = timeoutMs === 0 ? undefined : setTimeout(() => cancellation.abort(), timeoutMs);
    const result = (async () => {
      try {
        const value = await hostToolRequest(target, "/invoke", { toolName: name, toolCallId: callId,
          operationId: execution.operationId, arguments: args }, combined);
        if (combined.aborted || this.target !== target) throw unavailable();
        return value;
      } catch { throw unavailable(); }
      finally { clearTimeout(timer); this.calls.delete(cancellation); }
    })();
    const call: RetainedCall = { fingerprint, result, pending: true };
    retained.set(callId, call);
    const completed = () => {
      call.pending = false;
      // Keep a read's fingerprint tombstone for this execution so changing its
      // arguments cannot acquire a new authority after a revalidated release.
      if (definition.replayPolicy === "revalidate") return;
      this.completed.push({ calls: retained, id: callId, call });
      while (this.completed.length > 64) {
        const previous = this.completed.shift()!;
        if (previous.calls.get(previous.id) === previous.call) previous.calls.delete(previous.id);
      }
    };
    void result.then(completed, completed);
    return result;
  }
  close(): void { this.configure(undefined); }
}
