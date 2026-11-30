import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { hostToolDefinitions, hostToolTarget, HOST_TOOL_LIMITS } from "@minu/runtime-core";
import { hostToolRequest } from "./host-tools.js";

/** Built-in owned-worker extension; business policy stays in the authenticated host. */
export default async function nativeHostTools(pi: ExtensionAPI): Promise<void> {
  const target = hostToolTarget({ origin: process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN, token: process.env.MINU_RUNTIME_HOST_TOOL_TOKEN });
  const discovery = await hostToolRequest(target, "/definitions", undefined, AbortSignal.timeout(5000)) as { tools?: unknown };
  for (const definition of hostToolDefinitions(discovery.tools)) pi.registerTool({
    name: definition.name, label: definition.name, description: definition.description,
    parameters: definition.inputSchema as ToolDefinition["parameters"], executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      const cancellation = new AbortController(); const abort = () => cancellation.abort();
      signal?.addEventListener("abort", abort, { once: true });
      const timeoutMs = definition.timeoutMs ?? HOST_TOOL_LIMITS.callMs;
      const timer = timeoutMs === 0 ? undefined : setTimeout(abort, timeoutMs);
      if (signal?.aborted) abort();
      try {
        const value = await hostToolRequest(target, "/invoke", { toolName: definition.name, toolCallId, arguments: args }, cancellation.signal);
        return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
      } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    },
  });
}
