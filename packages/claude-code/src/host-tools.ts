import { createHash, randomUUID } from "node:crypto";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { HostToolInvoker, type HostToolExecution, type RuntimeHostToolDefinition,
  type RuntimeHostToolTarget } from "@minu/runtime-core";

export const CLAUDE_HOST_TOOL_MAX_CALL_MS = 2_147_483_647;
const unavailable = "Native host tool unavailable; inspect the task and retry only the original requestId and brief";

/** Old engines may ignore per-server deadlines or omit native tool-use identity metadata. */
export function claudeCodeHostToolsSupported(version: unknown): boolean {
  const match = typeof version === "string" ? /^2\.(\d+)\.(\d+)$/.exec(version) : null;
  return Boolean(match && (Number(match[1]) > 1 || Number(match[1]) === 1 && Number(match[2]) >= 311));
}

/** One session-private SDK server. Authority comes from observed native call identity, never arguments. */
export class ClaudeCodeHostTools {
  readonly serverName: string;
  readonly invoker: HostToolInvoker;
  readonly server: ReturnType<typeof createSdkMcpServer>;
  private executions = new Map<string, { execution: HostToolExecution; name: string }>();
  private seenExecutions = new Map<string, HostToolExecution>();

  constructor(definitions: RuntimeHostToolDefinition[], nativeSessionId: string = randomUUID()) {
    // Claude retains native tool names in history: cold resume must register the same name.
    this.serverName = `minu_channels_${createHash("sha256").update(nativeSessionId).digest("hex").slice(0, 32)}`;
    this.invoker = new HostToolInvoker(definitions);
    // Zero removes the Runtime deadline; the native engine still enforces its documented maximum.
    const timeout = Math.max(...this.invoker.definitions.map(tool => tool.timeoutMs === 0
      ? CLAUDE_HOST_TOOL_MAX_CALL_MS : tool.timeoutMs ?? 300_000));
    this.server = createSdkMcpServer({ name: this.serverName, tools: [], alwaysLoad: true, timeout });
    const validator = new AjvJsonSchemaValidator();
    const tools = new Map(this.invoker.definitions.map(tool => [tool.name,
      { tool, validate: validator.getValidator<Record<string, unknown>>(tool.inputSchema) }]));
    // Register the original JSON schemas, avoiding lossy translation through a second schema language.
    this.server.instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...tools.values()].map(({ tool }) => ({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema as { type: "object" },
      _meta: { "anthropic/alwaysLoad": true },
    })) }));
    this.server.instance.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      try {
        const id = extra._meta?.["claudecode/toolUseId"];
        if (typeof id !== "string") throw new Error(unavailable);
        const observed = this.executions.get(id), tool = tools.get(request.params.name);
        if (!observed || !tool || observed.name !== request.params.name || observed.execution.signal.aborted) throw new Error(unavailable);
        const input = tool.validate(request.params.arguments ?? {});
        if (!input.valid) throw new Error(unavailable);
        const result = await this.invoker.invoke(observed.execution, tool.tool.name, id, input.data, extra.signal);
        if (this.executions.get(id) !== observed || observed.execution.signal.aborted) throw new Error(unavailable);
        return { content: [{ type: "text", text: JSON.stringify(result) }],
          ...(result && typeof result === "object" && !Array.isArray(result)
            ? { structuredContent: result as Record<string, unknown> } : {}) };
      } catch { return { isError: true, content: [{ type: "text", text: unavailable }] }; }
    });
  }

  /** Called only from the SDK's ordered top-level assistant/tool stream. */
  observe(id: string, qualifiedName: string, execution: HostToolExecution): void {
    const prefix = `mcp__${this.serverName}__`;
    if (!qualifiedName.startsWith(prefix)) return;
    const name = qualifiedName.slice(prefix.length);
    if (!this.invoker.definitions.some(tool => tool.name === name) || this.executions.size >= 64) return;
    if (!id || id.length > 200) throw new Error("Invalid Claude Code native tool identity");
    const seen = this.seenExecutions.get(id);
    if (seen && seen !== execution) throw new Error("Claude Code native tool identity was reused by another turn");
    // Keep bounded tombstones so a delayed old callback cannot acquire a later turn's authority.
    if (!seen && this.seenExecutions.size >= 4096) throw new Error("Claude Code native host-tool history limit reached; start a new session");
    this.seenExecutions.set(id, execution);
    const previous = this.executions.get(id);
    if (previous && (previous.execution !== execution || previous.name !== name)) throw new Error("Claude Code native tool identity changed");
    this.executions.set(id, previous ?? { execution, name });
  }
  forget(id: string): void { this.executions.delete(id); }
  clear(): void { this.executions.clear(); }
  configure(target: RuntimeHostToolTarget | undefined): void { this.invoker.configure(target); }
  close(): void { this.invoker.close(); this.clear(); }
}
