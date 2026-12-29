import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PiAgentRuntime } from "../src/client.js";
import { readManagedSessionManifest } from "../src/managed-sessions.js";
async function terminal(runtime: PiAgentRuntime, id: string, turnId: string) {
  const end = Date.now() + 7_000;
  while (Date.now() < end) { const value = await runtime.turn(id, turnId); if (value && value.status !== "running") return value; await new Promise(done => setTimeout(done, 10)); }
  throw new Error("Provider-auth fixture deadline");
}
function environment(values: Record<string, string>) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]])); Object.assign(process.env, values);
  return () => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

for (const withImages of [false, true]) test(`owned Pi classifies only model auth errors, retains receipts and does not interrupt a native retry (images=${withImages})`, { timeout: 20_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-provider-auth-")));
  const peer = fileURLToPath(new URL("./fixtures/auth-rpc.js", import.meta.url)); await chmod(peer, 0o700);
  const log = join(root, "inputs"), release = join(root, "release");
  const images = withImages ? [{ type: "image" as const, mimeType: "image/png" as const, data: Buffer.from("fixture pixels").toString("base64") }] : undefined;
  const restore = environment({ MINU_RUNTIME_DIR: join(root, "registry"), PI_COMMAND: peer, PI_AUTH_INPUTS: log, PI_AUTH_RELEASE: release });
  let runtime = new PiAgentRuntime(), id: string | undefined;
  const count = async () => (await readFile(log, "utf8")).trim().split("\n").length;
  try {
    id = (await runtime.startManaged({ cwd: root }, "owner")).id;
    const before = (await readManagedSessionManifest(id, "owner"))!;
    for (const input of ["rpc-auth", "rpc-network", "async-auth", "partial-auth", "async-network", "tool-error", "quoted-auth"]) {
      await runtime.startTurn(id, input, input, images);
      const turn = await terminal(runtime, id, input), auth = ["rpc-auth", "async-auth", "partial-auth"].includes(input);
      assert.equal(turn.status, ["tool-error", "quoted-auth"].includes(input) ? "completed" : "failed");
      assert.equal(turn.failureCode, auth ? "authentication_required" : undefined);
      if (auth) assert.match(turn.error!, /\/login/);
      assert.doesNotMatch(JSON.stringify(turn), /PRIVATE_/);
      if (images) assert.ok(!JSON.stringify(turn).includes(images[0]!.data), "polling never returns image bytes");
      const written = await count(); await runtime.startTurn(id, input, input, images); assert.equal(await count(), written, "retained caller IDs never redispatch");
    }
    runtime = new PiAgentRuntime(); await runtime.resume(id, "owner");
    await runtime.startTurn(id, "retrying", "retry-auth", images); await new Promise(done => setTimeout(done, 50));
    assert.equal((await runtime.turn(id, "retrying"))?.status, "running");
    await writeFile(release, "signed-in");
    const recovered = await terminal(runtime, id, "retrying"); assert.equal(recovered.status, "completed"); assert.equal(recovered.failureCode, undefined);
    const after = (await readManagedSessionManifest(id, "owner"))!;
    assert.equal(after.transcriptId, before.transcriptId); assert.equal(after.workerPid, before.workerPid);
    const inputs = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(inputs.length, 8, "seven explicit cases and one accepted native retry, without replay");
    for (const input of inputs) assert.deepEqual(input.images, images, "native dispatch retains the requested input form");
  } finally { if (id) await runtime.forceStopManaged(id, "owner"); restore(); await rm(root, { recursive: true, force: true }); }
});

for (const partial of [false, true]) test(`real Pi model 401 is failed, including tool-loop output (partial=${partial})`, { timeout: 30_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-real-auth-"))), agent = join(root, "agent"), note = join(root, "note.txt");
  await mkdir(agent); await writeFile(note, "Isolated fixture note");
  let expired = false, toolIssued = false, requests = 0;
  const reply = (response: ServerResponse, tool: boolean) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish_reason: string | null) => response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "isolated", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    chunk(tool ? { role: "assistant", content: "Intermediate text", tool_calls: [{ index: 0, id: "read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: note }) } }] } : { role: "assistant", content: "Successful explicit request" }, null);
    chunk({}, tool ? "tool_calls" : "stop"); response.end("data: [DONE]\n\n");
  };
  const model = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Drain the synthetic request, never forward it. */ }
    requests++;
    if (expired && (!partial || toolIssued)) { response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "authentication_error", code: "invalid_api_key", message: "PRIVATE_AUTH_DIAGNOSTIC" } })); return; }
    const tool = expired && partial; if (tool) toolIssued = true; reply(response, tool);
  });
  await new Promise<void>(done => model.listen(0, "127.0.0.1", done)); const address = model.address(); assert.ok(address && typeof address !== "string");
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { isolated: { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "isolated" }] } } }));
  await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "isolated", defaultModel: "isolated", defaultThinkingLevel: "off", autoCompaction: { enabled: false } }));
  const restore = environment({ HOME: root, PI_CODING_AGENT_DIR: agent, PI_COMMAND: resolve("node_modules/.bin/pi"), MINU_RUNTIME_DIR: join(root, "registry"), PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", NO_PROXY: "127.0.0.1,localhost" });
  let runtime = new PiAgentRuntime(), id: string | undefined;
  try {
    id = (await runtime.startManaged({ cwd: root, model: { provider: "isolated", id: "isolated" } }, "owner")).id;
    await runtime.startTurn(id, "before", "Initial explicit request"); assert.equal((await terminal(runtime, id, "before")).status, "completed");
    const before = (await readManagedSessionManifest(id, "owner"))!;
    expired = true; await runtime.startTurn(id, "auth", "Authentication failure");
    const failed = await terminal(runtime, id, "auth"); assert.equal(failed.status, "failed"); assert.equal(failed.failureCode, "authentication_required");
    assert.match(failed.error!, /\/login/); assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_|Intermediate text/);
    const writes = requests; expired = false; runtime = new PiAgentRuntime(); await runtime.resume(id, "owner");
    await runtime.startTurn(id, "auth", "Authentication failure"); assert.equal(requests, writes);
    await runtime.startTurn(id, "new", "New explicit request"); assert.equal((await terminal(runtime, id, "new")).status, "completed");
    const after = (await readManagedSessionManifest(id, "owner"))!; assert.equal(after.workerPid, before.workerPid); assert.equal(after.transcriptId, before.transcriptId);
  } finally { if (id) await runtime.forceStopManaged(id, "owner"); model.closeAllConnections(); await new Promise<void>(done => model.close(() => done())); restore(); await rm(root, { recursive: true, force: true }); }
});
