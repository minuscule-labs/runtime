import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PiAgentRuntime } from "../src/client.js";
import { PiRpcProcess } from "../src/pi-rpc.js";
import { nativeQueueState, settleOwnedTurn } from "../src/turn-steering.js";

async function until(check: () => Promise<boolean> | boolean) {
  const end = Date.now() + 10_000;
  while (!await check()) { assert.ok(Date.now() < end, "native condition timed out"); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test("Pi 0.84.3 native queue is fenced across owned turns with a local synthetic model", { timeout: 30_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "native-pi-steering-")));
  const agentDir = join(directory, "agent"), command = resolve("node_modules/.bin/pi");
  const saved = { ...process.env };
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let firstResponse: ServerResponse | undefined;
  const reply = (response: ServerResponse) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish_reason: string | null) => response.write(`data: ${JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", model: "held", choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    chunk({ role: "assistant", content: "done" }, null); chunk({}, "stop"); response.end("data: [DONE]\n\n");
  };
  const model = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      if (requests.length === 1) firstResponse = response;
      else reply(response);
    });
  });
  const runtime = new PiAgentRuntime(), owner = "native-steering-owner";
  let id: string | undefined, rpc: PiRpcProcess | undefined;
  try {
    await mkdir(agentDir);
    await new Promise<void>(done => model.listen(0, "127.0.0.1", done));
    const address = model.address(); assert.ok(address && typeof address !== "string");
    await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { steering: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "local-fixture-only", models: [{ id: "held" }],
    } } }));
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "steering", defaultModel: "held", defaultThinkingLevel: "off", autoCompaction: { enabled: false } }));
    Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_COMMAND: command, MINU_RUNTIME_DIR: join(directory, "registry"),
      PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" });
    id = (await runtime.startManaged({ cwd: directory, model: { provider: "steering", id: "held" } }, owner)).id;
    assert.equal((await runtime.sessionCapabilities(id)).exactTurnSteering, true);
    await runtime.startTurn(id, "A", "first input");
    await until(() => requests.length === 1);
    await runtime.steerTurn(id, "A", "guidance for A");
    reply(firstResponse!);
    await until(async () => (await runtime.turn(id!, "A"))?.status === "completed");
    assert.equal(requests.length, 2, "native guidance must be consumed inside A");
    assert.match(JSON.stringify(requests[1]!.messages.at(-1)), /guidance for A/);
    await runtime.startTurn(id, "B", "new input B");
    await until(async () => (await runtime.turn(id!, "B"))?.status === "completed");
    assert.equal(requests.length, 3, "no leftover guidance may create an extra turn");
    assert.match(JSON.stringify(requests[2]!.messages.filter(message => message.role === "user").at(-1)), /new input B/);
    await assert.rejects(runtime.steerTurn(id, "A", "stale"));

    // Confirm the real native failure mode, not only the protocol peer's simulation.
    rpc = new PiRpcProcess(directory, () => {}, { command });
    const state = await rpc.request("get_state") as { sessionId: string };
    assert.deepEqual(nativeQueueState(state, state.sessionId), { working: false, pending: 0 });
    await rpc.request("steer", { message: "queued while idle" });
    assert.deepEqual(nativeQueueState(await rpc.request("get_state"), state.sessionId), { working: false, pending: 1 });
    await assert.rejects(settleOwnedTurn(rpc, {
      operationId: "ended", dispatched: true, accepted: true, canceling: false, nativeSettled: false, steering: new Set(),
    }, state.sessionId), /explicit worker recovery/);
    assert.equal(requests.length, 3, "idle native steering must not silently wake another model run");
  } finally {
    await rpc?.stop();
    if (id) await runtime.forceStopManaged(id, owner);
    model.closeAllConnections(); await new Promise<void>(done => model.close(() => done()));
    for (const name of ["PI_CODING_AGENT_DIR", "PI_COMMAND", "MINU_RUNTIME_DIR", "PI_OFFLINE", "PI_TELEMETRY", "PI_SKIP_VERSION_CHECK"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    await rm(directory, { recursive: true, force: true });
  }
});
