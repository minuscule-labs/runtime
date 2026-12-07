export interface RuntimeHostToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Trusted host execution budget; zero delegates the deadline to the host. Never a model argument. */
  timeoutMs?: number;
  /** Replayed reads must reach the host for fresh authorization, rather than reuse a retained response. */
  replayPolicy?: "revalidate";
}
/** Private owner-supplied callback. Never include this in model input or persisted launch config. */
export interface RuntimeHostToolTarget { origin: string; token: string }
export interface RuntimeHostToolCall {
  toolName: string;
  toolCallId: string;
  /** Assigned by the owned worker's actual active turn, never by model arguments. */
  operationId: string;
  arguments: Record<string, unknown>;
}
export const HOST_TOOL_LIMITS = Object.freeze({ tools: 12, declarationBytes: 16_384, requestBytes: 65_536,
  responseBytes: 65_536, calls: 4, callMs: 5 * 60_000 });

function invalid(): never { throw new Error("Invalid native host tool configuration"); }
function jsonSchema(value: unknown, depth = 0, seen = new Set<unknown>(), budget = { nodes: 0 }): unknown {
  if (depth > 12 || seen.has(value) || ++budget.nodes > 4096 || (typeof value === "string" && value.length > 16384)) invalid();
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (!value || typeof value !== "object") invalid();
  seen.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    if (value.length > 256) invalid();
    result = value.map(item => jsonSchema(item, depth + 1, seen, budget));
  }
  else {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) invalid();
    const entries = Object.entries(value);
    if (entries.length > 256) invalid();
    if (entries.some(([key]) => ["$ref", "$dynamicRef", "__proto__", "constructor", "prototype"].includes(key))) invalid();
    result = Object.fromEntries(entries.map(([key, item]) => [key, jsonSchema(item, depth + 1, seen, budget)]));
  }
  seen.delete(value); return result;
}
export function hostToolDefinitions(value: unknown): RuntimeHostToolDefinition[] {
  if (!Array.isArray(value) || value.length > HOST_TOOL_LIMITS.tools) invalid();
  const result = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || Object.keys(item).some(key => !["name", "description", "inputSchema", "timeoutMs", "replayPolicy"].includes(key))
      || typeof item.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(item.name)
      || typeof item.description !== "string" || !item.description.trim() || item.description.length > 2000
      || (item.timeoutMs !== undefined && (!Number.isSafeInteger(item.timeoutMs) || item.timeoutMs < 0 || item.timeoutMs > 2_147_483_647))
      || (item.replayPolicy !== undefined && item.replayPolicy !== "revalidate")) invalid();
    const schema = jsonSchema(item.inputSchema) as Record<string, unknown>;
    if (!schema || schema.type !== "object" || schema.additionalProperties !== false) invalid();
    return { name: item.name, description: item.description, inputSchema: schema,
      ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
      ...(item.replayPolicy !== undefined ? { replayPolicy: item.replayPolicy } : {}) };
  });
  if (new Set(result.map(item => item.name)).size !== result.length
    || new TextEncoder().encode(JSON.stringify(result)).byteLength > HOST_TOOL_LIMITS.declarationBytes) invalid();
  return result;
}
export function hostToolTarget(value: unknown): RuntimeHostToolTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== 2 || typeof input.origin !== "string" || typeof input.token !== "string"
    || !/^[A-Za-z0-9_-]{32,128}$/.test(input.token)) invalid();
  let url: URL;
  try { url = new URL(input.origin); } catch { invalid(); }
  if (input.origin !== input.origin.trim() || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) invalid();
  return { origin: url.origin, token: input.token };
}
