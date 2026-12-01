import { request as httpRequest, type IncomingMessage } from "node:http";
import { HOST_TOOL_LIMITS, hostToolTarget, type RuntimeHostToolTarget } from "./host-tools.js";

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
