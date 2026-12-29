// A stream-json protocol peer for the real SDK. No provider calls or native tools.
import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync, existsSync } from "node:fs";

const mode = process.env.MINU_CLAUDE_FIXTURE_MODE;
// Short-lived probes (auth/capabilities, marked MINU_RUNTIME_PROBE) never receive input: they must not look like a
// started session, so they are recorded separately.
const probe = process.env.MINU_RUNTIME_PROBE === "1";
if (process.env.MINU_CLAUDE_FIXTURE_PID && !probe) writeFileSync(process.env.MINU_CLAUDE_FIXTURE_PID, String(process.pid));
else if (probe && process.env.MINU_CLAUDE_FIXTURE_PROBE) appendFileSync(process.env.MINU_CLAUDE_FIXTURE_PROBE, `${process.pid}\n`);
if (process.env.MINU_CLAUDE_FIXTURE_PROJECT_DIR) writeFileSync(process.env.MINU_CLAUDE_FIXTURE_PROJECT_DIR, process.env.CLAUDE_CODE_PROJECT_DIR_NAME ?? "<default>");
let current: any;
let turnCount = 0;
let pendingPermission: any;
if (process.env.MINU_CLAUDE_FIXTURE_ARGV) appendFileSync(process.env.MINU_CLAUDE_FIXTURE_ARGV, JSON.stringify({ probe, argv: process.argv.slice(2),
  env: { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } }) + "\n", { mode: 0o600 });
const flag = (name: string) => process.argv.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
// The engine reports the model it actually runs: the requested one resolved through its model list, unless overridden.
const initModel = () => {
  if (process.env.MINU_CLAUDE_FIXTURE_INIT_MODEL) return process.env.MINU_CLAUDE_FIXTURE_INIT_MODEL;
  const requested = flag("--model");
  const row = (JSON.parse(process.env.MINU_CLAUDE_FIXTURE_MODELS ?? "[]") as any[]).find(model => model.value === requested);
  return requested ? (row?.resolvedModel ?? requested) : "fixture-model";
};
const output = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const base = () => ({ session_id: current.session_id, uuid: crypto.randomUUID() });
function result(text: string, extra: Record<string, unknown> = {}) {
  // A folded-in steering message makes the engine stamp ITS uuid on the turn's result frames (observed from the real engine).
  const steered = current.steerUuid;
  current.done = true;
  output({ ...base(), type: "result", subtype: "success", is_error: false,
    result: text, user_message_uuid: steered ?? current.uuid, ...extra });
}
function assistant(content: unknown[], parent: string | null = null) {
  output({ ...base(), type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content } });
}
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_response" && process.env.MINU_CLAUDE_FIXTURE_REPLIES) {
    appendFileSync(process.env.MINU_CLAUDE_FIXTURE_REPLIES, JSON.stringify({
      subtype: message.response?.subtype, behavior: message.response?.response?.behavior,
    }) + "\n", { mode: 0o600 });
  }
  if (message.type === "control_request") {
    const request = message.request;
    if (!probe && request.subtype === "initialize" && process.env.MINU_CLAUDE_FIXTURE_SKILL_LOG) {
      appendFileSync(process.env.MINU_CLAUDE_FIXTURE_SKILL_LOG, JSON.stringify({ skills: request.skills }) + "\n");
    }
    if (request.subtype === "initialize" && mode === "startup-hang") return;
    if (request.subtype === "initialize" && mode === "startup-exit") process.exit(2);
    if (request.subtype === "interrupt" && mode === "interrupt-hang") return;
    if (request.subtype === "mcp_status") {
      output({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
        response: { mcpServers: JSON.parse(process.env.MINU_CLAUDE_FIXTURE_MCP ?? "[]") } } });
      return;
    }
    output({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
      response: request.subtype === "initialize" ? { commands: JSON.parse((!probe ? process.env.MINU_CLAUDE_FIXTURE_OPEN_COMMANDS : undefined) ?? process.env.MINU_CLAUDE_FIXTURE_COMMANDS ?? "[]"), agents: [], models: JSON.parse(process.env.MINU_CLAUDE_FIXTURE_MODELS ?? "[]"), account: process.env.MINU_CLAUDE_FIXTURE_ACCOUNT === "none" ? {} : { apiKeySource: "ANTHROPIC_API_KEY" }, output_style: "default", available_output_styles: [],
        claude_code_version: process.env.MINU_CLAUDE_FIXTURE_VERSION ?? "2.1.321" } : {} } });
    if (request.subtype === "interrupt" && mode !== "interrupt-no-result") {
      setTimeout(() => result("interrupted", { subtype: "error_during_execution", is_error: true, errors: ["interrupted"] }), 20);
    }
    return;
  }
  if (message.type === "control_response" && pendingPermission) {
    const response = message.response.response;
    if (pendingPermission === "elicitation") result(response?.action === "decline" ? "elicitation declined" : "unexpected elicitation answer",
      { is_error: response?.action !== "decline" });
    else result(response?.behavior === "allow" ? "allowed" : "denied");
    pendingPermission = undefined;
    return;
  }
  if (message.type !== "user") return;
  if (message.priority === "next" && current && !current.done) {
    // Steering: folded into the running turn at its next boundary, never a new turn.
    current.steerUuid = message.uuid;
    const text = typeof message.message.content === "string" ? message.message.content : message.message.content[0].text;
    if (process.env.MINU_CLAUDE_FIXTURE_STEERS) appendFileSync(process.env.MINU_CLAUDE_FIXTURE_STEERS, JSON.stringify({ text, uuid: message.uuid }) + "\n", { mode: 0o600 });
    if (current.waitSteer) { assistant([{ type: "text", text: `steered: ${text}` }]); result(`steered: ${text}`); }
    return;
  }
  current = message;
  turnCount++;
  const blocks = Array.isArray(message.message.content) ? message.message.content : [];
  const input = typeof message.message.content === "string" ? message.message.content : (blocks.find((block: any) => block.type === "text")?.text ?? "");
  if (process.env.MINU_CLAUDE_FIXTURE_IMAGES) writeFileSync(process.env.MINU_CLAUDE_FIXTURE_IMAGES, JSON.stringify(blocks.filter((block: any) => block.type === "image")));
  if (process.env.MINU_CLAUDE_FIXTURE_INPUT) writeFileSync(process.env.MINU_CLAUDE_FIXTURE_INPUT, input);
  const moved = mode?.startsWith("changed-workspace-") && turnCount > 1;
  output({ ...base(), type: "system", subtype: "init",
    permissionMode: moved && mode === "changed-workspace-permissions" ? "bypassPermissions" : flag("--permission-mode") ?? "default",
    cwd: moved && mode === "changed-workspace-relative" ? "relative" : mode === "wrong-workspace-init" || moved ? "/" : process.cwd(),
    model: initModel(), claude_code_version: moved && mode === "changed-workspace-version" ? "3.0.0" : process.env.MINU_CLAUDE_FIXTURE_VERSION ?? "2.1.321" });
  const authThenNetwork = input.startsWith("auth-then-network-");
  if (input === "expired-auth" || input === "auth-retry" || authThenNetwork) {
    output({ ...base(), type: "assistant", error: "authentication_failed", parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: "PRIVATE_AUTH_DIAGNOSTIC" }] } });
    if (input === "auth-retry" || authThenNetwork) {
      const timer = setInterval(() => {
        if (!existsSync(process.env.MINU_CLAUDE_AUTH_RELEASE!)) return;
        clearInterval(timer);
        if (!authThenNetwork) { assistant([{ type: "text", text: "Recovered accepted turn" }]); result("Recovered accepted turn"); return; }
        if (input.endsWith("-assistant")) output({ ...base(), type: "assistant", error: "server_error", parent_tool_use_id: null,
          message: { role: "assistant", content: [{ type: "text", text: "PRIVATE_NETWORK_DIAGNOSTIC" }] } });
        else if (input.endsWith("-retry")) output({ ...base(), type: "system", subtype: "api_retry", error: "server_error",
          error_status: null, attempt: 1, max_retries: 1, retry_delay_ms: 1 });
        else assistant([{ type: "text", text: "Intermediate text after authentication recovered" }]);
        result("", { subtype: "error_during_execution", is_error: true, errors: ["ECONNRESET PRIVATE_NETWORK_DIAGNOSTIC"] });
      }, 5);
    } else result("", { subtype: "error_during_execution", is_error: true, errors: ["401 expired PRIVATE_AUTH_DIAGNOSTIC"] });
    return;
  }
  if (input === "network-error") {
    output({ ...base(), type: "assistant", error: "server_error", message: { role: "assistant", content: [] } });
    result("", { subtype: "error_during_execution", is_error: true, errors: ["ECONNRESET PRIVATE_NETWORK_DIAGNOSTIC"] }); return;
  }
  if (input === "plugin-collision") {
    output({ ...base(), type: "system", subtype: "commands_changed", commands: [{ name: "plugin:review" }] });
    result("unexpected success");
    return;
  }
  if (input === "hold") return;
  if (input === "wait-steer") { current.waitSteer = true; return; }
  if (input === "crash") process.exit(3);
  if (input === "wrong-session") { result("wrong", { session_id: crypto.randomUUID() }); return; }
  if (input === "wrong-turn") { result("wrong", { user_message_uuid: crypto.randomUUID() }); return; }
  if (input === "fail") { result("private error should not escape", { is_error: true }); return; }
  if (input === "malformed-result") { result(123 as unknown as string); return; }
  if (input.startsWith("user-dialog:")) {
    pendingPermission = true;
    output({ type: "control_request", request_id: crypto.randomUUID(), request: {
      subtype: "request_user_dialog", dialog_kind: input.slice("user-dialog:".length),
      payload: { question: "PRIVATE_DIALOG_QUESTION", choices: ["PRIVATE_DIALOG_CHOICE"] },
    } });
    return;
  }
  if (input === "elicitation") {
    pendingPermission = "elicitation";
    output({ type: "control_request", request_id: crypto.randomUUID(), request: {
      subtype: "elicitation", mcp_server_name: "fixture", mode: "form", message: "PRIVATE_ELICITATION_QUESTION",
      requested_schema: { type: "object", properties: { answer: { type: "string" } } },
    } });
    return;
  }
  if (input === "permission" || input === "permission-cancel") {
    pendingPermission = true;
    const requestId = crypto.randomUUID();
    output({ type: "control_request", request_id: requestId, request: {
      subtype: "can_use_tool", tool_name: "Write", input: { file_path: "fixture-only", content: "test" }, tool_use_id: "write-1",
    } });
    if (input === "permission-cancel") setTimeout(() => {
      pendingPermission = undefined; // The native request was withdrawn; late replies cannot settle it.
      output({ type: "control_cancel_request", request_id: requestId });
    }, 30);
    return;
  }
  if (input === "tool") {
    output({ ...base(), type: "stream_event", parent_tool_use_id: null,
      event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "Read", input: {} } } });
    assistant([{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "private-path" } }]);
    output({ ...base(), type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: "file contents" }, { type: "image", source: { data: "private-pixels" } }] },
    ] } });
    assistant([{ type: "text", text: "private subagent text" }], "tool-1");
  }
  const answer = `reply: ${input}`;
  const count = input === "worker-burst" ? 1024 : input === "burst" ? 20 : 1;
  const delta = input === "worker-burst" ? "x".repeat(16 * 1024) : answer;
  for (let n = 0; n < count; n++) output({ ...base(), type: "stream_event", parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } } });
  output({ ...base(), type: "stream_event", parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "private reasoning" } } });
  assistant([{ type: "text", text: answer }]);
  result(answer);
});
lines.on("close", () => process.exit(0));
