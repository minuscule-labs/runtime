#!/usr/bin/env node
// Controlled native RPC peer. Deliberately models steering queued after native completion.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const file = process.argv[process.argv.indexOf("--session") + 1];
const header = file ? JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) : { id: "native-steering" };
const sessionId = header.id;
const log = process.env.MINU_PI_STEERING_LOG!;
let working = false, queued = 0, count = 0;
const messages: unknown[] = [];
const output = (value: unknown) => console.log(JSON.stringify(value));
const finish = () => {
  working = false;
  messages.push({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  output({ type: "agent_settled" });
};
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  appendFileSync(log, JSON.stringify(request) + "\n");
  const respond = (data?: unknown) => output({ type: "response", command: request.type, id: request.id, success: true, data });
  if (request.type === "get_state") respond({ sessionId, sessionFile: file, isStreaming: working,
    ...(process.env.MINU_PI_STEERING_LEGACY ? {} : { pendingMessageCount: queued }) });
  else if (request.type === "get_messages") respond({ messages });
  else if (request.type === "prompt") {
    count++;
    if (request.message === "fail-preflight") {
      queued++;
      output({ type: "response", command: request.type, id: request.id, success: false, error: "fixture prompt preflight failed" });
      return;
    }
    if (request.message === "prepare") {
      const gate = setInterval(() => {
        if (!existsSync(process.env.MINU_PI_STEERING_RELEASE!)) return;
        clearInterval(gate); working = true; output({ type: "agent_start" }); respond();
      }, 5);
      return;
    }
    working = true;
    messages.push({ role: "user", content: request.message, timestamp: Date.now() });
    if (file) appendFileSync(file, JSON.stringify({ type: "message", id: `input${count}`, parentId: count === 1 ? null : `input${count - 1}`,
      timestamp: new Date().toISOString(), message: { role: "user", content: request.message } }) + "\n");
    output({ type: "agent_start" }); respond();
  } else if (request.type === "steer") {
    if (request.message === "finish-before-ack-poison" || request.message === "finish-before-ack-empty") {
      if (request.message === "finish-before-ack-poison") queued++;
      finish();
      const gate = setInterval(() => {
        if (!existsSync(process.env.MINU_PI_STEERING_RELEASE!)) return;
        clearInterval(gate); respond();
      }, 5);
    } else {
      if (!working) queued++;
      else messages.push({ role: "user", content: request.message, timestamp: Date.now() });
      respond();
    }
  } else if (request.type === "abort") { finish(); respond(); }
  else respond();
});
process.on("SIGTERM", () => process.exit());
