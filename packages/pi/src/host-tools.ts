import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { HOST_TOOL_LIMITS, hostToolDefinitions, hostToolTarget, type RuntimeHostToolDefinition, type RuntimeHostToolTarget } from "@minu/runtime-core";

const unavailable = () => new Error("Native host tool unavailable");
/** Own actual HTTP I/O through cancellation; never reflect a target, credential or upstream body. */
export function hostToolRequest(target: RuntimeHostToolTarget, path: "/definitions" | "/invoke", input: unknown | undefined,
  signal: AbortSignal): Promise<unknown> {
  const config = hostToolTarget(target);
  const body = input === undefined ? undefined : JSON.stringify(input);
  if (body && Buffer.byteLength(body) > HOST_TOOL_LIMITS.requestBytes) return Promise.reject(unavailable());
  return new Promise((resolve, reject) => {
    let response: IncomingMessage | undefined, settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return; settled = true; signal.removeEventListener("abort", abort);
      if (error) { response?.destroy(); request.destroy(); reject(unavailable()); } else resolve(value);
    };
    const abort = () => finish(unavailable());
    const request = httpRequest(config.origin + path, { method: input === undefined ? "GET" : "POST", agent: false,
      headers: { authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) } }, incoming => {
      response = incoming;
      if (settled) { incoming.destroy(); return; }
      incoming.once("error", abort); incoming.once("aborted", abort);
      incoming.once("close", () => { if (!incoming.complete) abort(); });
      if (incoming.statusCode !== 200 || incoming.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") { abort(); return; }
      let bytes = 0; const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => {
        if (settled) return; bytes += chunk.length;
        if (bytes > HOST_TOOL_LIMITS.responseBytes) abort(); else chunks.push(chunk);
      });
      incoming.once("end", () => {
        if (settled) return;
        try { finish(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { abort(); }
      });
    });
    request.once("error", abort); signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    request.end(body);
  });
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(value));
}
async function read(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") throw unavailable();
  let bytes = 0; const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); bytes += buffer.length;
    if (bytes > HOST_TOOL_LIMITS.requestBytes) throw unavailable(); chunks.push(buffer);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable(); return value;
}

export interface OwnedHostTools {
  /** Only this worker-bridge capability is supplied to the SDK extension. */
  extensionTarget: RuntimeHostToolTarget;
  configure(target: RuntimeHostToolTarget | undefined): void;
  close(): Promise<void>;
}
export async function createOwnedHostTools(options: {
  definitions: RuntimeHostToolDefinition[];
  /** Object identity fences reuse of an operation id after the original turn ends. */
  getTurn(): { operationId: string } | undefined;
}): Promise<OwnedHostTools> {
  const definitions = hostToolDefinitions(options.definitions);
  const tools = new Map(definitions.map(tool => [tool.name, tool]));
  const token = randomBytes(32).toString("base64url");
  let target: RuntimeHostToolTarget | undefined, active = 0, authority = "";
  const calls = new Set<AbortController>();
  const server = createServer((request, response) => { void (async () => {
    const raw = request.rawHeaders.filter((name, i) => i % 2 === 0 && name.toLowerCase() === "authorization");
    const secret = typeof request.headers.authorization === "string" ? request.headers.authorization.slice(7) : "";
    if (request.headers.host !== authority || request.headers.origin !== undefined || raw.length !== 1
      || !request.headers.authorization?.startsWith("Bearer ") || secret.length !== token.length
      || !timingSafeEqual(Buffer.from(secret), Buffer.from(token))) { json(response, 401, { error: "unavailable" }); return; }
    if (request.method === "GET" && request.url === "/definitions") { json(response, 200, { tools: definitions }); return; }
    if (request.method !== "POST" || request.url !== "/invoke" || active >= HOST_TOOL_LIMITS.calls) { json(response, 503, { error: "unavailable" }); return; }
    const turn = options.getTurn(), destination = target;
    if (!turn || !destination) { json(response, 503, { error: "unavailable" }); return; }
    active++; const cancellation = new AbortController(); calls.add(cancellation);
    cancellation.signal.addEventListener("abort", () => { if (!request.complete) request.destroy(); }, { once: true });
    const abort = () => { cancellation.abort(); if (!request.complete) request.destroy(); };
    response.once("close", abort); request.once("aborted", abort);
    // Body admission is bounded even when the trusted host permits an indefinite execution.
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(abort, HOST_TOOL_LIMITS.callMs);
    const fence = setInterval(() => { if (options.getTurn() !== turn || target !== destination) abort(); }, 50);
    try {
      const body = await read(request);
      if (Object.keys(body).some(key => !["toolName", "toolCallId", "arguments"].includes(key))
        || typeof body.toolName !== "string" || !tools.has(body.toolName)
        || typeof body.toolCallId !== "string" || !body.toolCallId || body.toolCallId.length > 200
        || !body.arguments || typeof body.arguments !== "object" || Array.isArray(body.arguments)
        || options.getTurn() !== turn || cancellation.signal.aborted) throw unavailable();
      clearTimeout(timer);
      const timeoutMs = tools.get(body.toolName)!.timeoutMs ?? HOST_TOOL_LIMITS.callMs;
      timer = timeoutMs === 0 ? undefined : setTimeout(abort, timeoutMs);
      const value = await hostToolRequest(destination, "/invoke", { ...body, operationId: turn.operationId }, cancellation.signal);
      if (options.getTurn() !== turn || cancellation.signal.aborted) throw unavailable();
      json(response, 200, value);
    } catch { json(response, 503, { error: "unavailable" }); }
    finally { clearTimeout(timer); clearInterval(fence); response.off("close", abort); request.off("aborted", abort); calls.delete(cancellation); active--; }
  })().catch(() => json(response, 503, { error: "unavailable" })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw unavailable();
  authority = `127.0.0.1:${address.port}`;
  return { extensionTarget: { origin: `http://${authority}`, token },
    configure(value) {
      const next = value === undefined ? undefined : hostToolTarget(value);
      if (target?.origin === next?.origin && target?.token === next?.token) return;
      target = next; for (const call of calls) call.abort();
    },
    async close() { target = undefined; for (const call of calls) call.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
