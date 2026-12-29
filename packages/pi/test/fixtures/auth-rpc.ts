#!/usr/bin/env node
// Native-shaped model error/settlement peer; never reads credentials or calls a provider.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const file = process.argv[process.argv.indexOf("--session") + 1]!;
const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
const header = rows[0], messages: any[] = rows.slice(1).filter(row => row.type === "message").map(row => row.message);
let working = false;
const output = (value: unknown) => console.log(JSON.stringify(value));
const save = () => writeFileSync(file, [header, ...messages.map((message, i) => ({ type: "message", id: String(i + 1).padStart(8, "0"),
  parentId: i ? String(i).padStart(8, "0") : null, timestamp: new Date(message.timestamp).toISOString(), message }))].map(row => JSON.stringify(row)).join("\n") + "\n");
const assistant = (text: string, stopReason: string, errorMessage?: string) => {
  const message = { role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, errorMessage, timestamp: Date.now() };
  messages.push(message); output({ type: "message_end", message });
};
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line), respond = (data?: unknown) => output({ type: "response", id: request.id, command: request.type, success: true, data });
  if (request.type === "get_state") return respond({ sessionId: header.id, sessionFile: file, isStreaming: working, pendingMessageCount: 0, model: { input: ["text", "image"] } });
  if (request.type === "get_messages") return respond({ messages });
  if (request.type !== "prompt") return respond();
  appendFileSync(process.env.PI_AUTH_INPUTS!, JSON.stringify({ input: request.message, images: request.images }) + "\n");
  if (request.message === "rpc-auth" || request.message === "rpc-network") return output({ type: "response", id: request.id, command: "prompt", success: false,
    error: request.message === "rpc-auth" ? "401 OAuth token expired PRIVATE_AUTH_DIAGNOSTIC" : "ECONNRESET PRIVATE_NETWORK_DIAGNOSTIC" });
  working = true; messages.push({ role: "user", content: request.message, timestamp: Date.now() });
  output({ type: "agent_start" }); respond();
  const finish = () => { save(); working = false; output({ type: "agent_settled" }); };
  if (["async-auth", "partial-auth", "retry-auth"].includes(request.message)) {
    if (request.message === "partial-auth") assistant("Intermediate output", "toolUse");
    assistant("", "error", "401 OAuth token expired PRIVATE_AUTH_DIAGNOSTIC");
    if (request.message === "retry-auth") {
      const timer = setInterval(() => { if (existsSync(process.env.PI_AUTH_RELEASE!)) { clearInterval(timer); assistant("Recovered accepted native retry", "stop"); finish(); } }, 5);
      return;
    }
  } else if (request.message === "async-network") assistant("", "error", "ECONNRESET; earlier tool text 401 PRIVATE_NETWORK_DIAGNOSTIC");
  else {
    if (request.message === "tool-error") output({ type: "tool_execution_end", toolCallId: "tool", toolName: "read", isError: true, error: "401 PRIVATE_TOOL_DIAGNOSTIC" });
    assistant(request.message === "quoted-auth" ? "401 /login is ordinary quoted text" : "Successful explicit request", "stop");
  }
  finish();
});
process.on("SIGTERM", () => process.exit(0));
