import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { RuntimeHostToolCall } from "@minu/runtime-core";
import { CodexAgentRuntime } from "../src/client.js";

const definitions = [{ name: "channels_delegate_task", description: "Run a focused task", timeoutMs: 0,
  inputSchema: { type: "object", additionalProperties: false, properties: { task: { type: "string" } }, required: ["task"] } }];
async function fixture(t: TestContext, scenario = "host-tools") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "codex-host-tools-")));
  const calls: RuntimeHostToolCall[] = [];
  let hold = false, cancelled = false;
  const server = createServer((req, res) => { void (async () => {
    assert.equal(req.headers.authorization, `Bearer ${"a".repeat(43)}`);
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (hold) await new Promise<void>(resolve => res.once("close", () => { cancelled = true; resolve(); }));
    if (!res.destroyed) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ outcome: "passed" })); }
  })().catch(() => res.destroy()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const target = { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "a".repeat(43) };
  const log = join(cwd, "requests.jsonl");
  const runtime = new CodexAgentRuntime({ managedRoot: join(cwd, "managed"), command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/app-server.js", import.meta.url)), scenario, log], shutdownTimeoutMs: 500 });
  const sessions: string[] = [];
  t.after(async () => { for (const id of sessions) await runtime.stop(id).catch(() => {}); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve())); await rm(cwd, { recursive: true, force: true }); });
  return { runtime, cwd, calls, target, log, sessions, hold() { hold = true; }, cancelled: () => cancelled };
}
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!await check()) { assert.ok(Date.now() < deadline, "condition timed out"); await delay(10); }
}

for (const scenario of ["host-tools", "host-tools-early"]) test(`Codex ${scenario}: native call forwards actual operation and resumes the same turn`, async t => {
  const f = await fixture(t, scenario);
  const session = await f.runtime.start({ cwd: f.cwd, hostTools: definitions }); f.sessions.push(session.id);
  await f.runtime.configureNativeHostTools(session.id, f.target);
  await f.runtime.startTurn(session.id, "actual-runtime-turn", "Delegate a check");
  await until(async () => (await f.runtime.turn(session.id, "actual-runtime-turn"))?.status === "completed");
  assert.deepEqual(f.calls, [{ toolName: "channels_delegate_task", toolCallId: "native-call", operationId: "actual-runtime-turn", arguments: { task: "narrow" } }]);
  const frames = (await readFile(f.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(frames.find(frame => frame.method === "initialize").params.capabilities.experimentalApi, true);
  assert.equal(frames.find(frame => frame.method === "thread/start").params.dynamicTools[0].name, "channels_delegate_task");
  assert.equal(frames.filter(frame => frame.method === "turn/start").length, 1);
  assert.equal(frames.find(frame => frame.id === 700 && frame.result).result.success, true);
  assert.match((await f.runtime.turn(session.id, "actual-runtime-turn"))!.response!.content, /Continued after native host result/);
  assert.doesNotMatch(JSON.stringify(frames), new RegExp(f.target.token));
});

test("Codex stale native thread is denied before the host callback", async t => {
  const f = await fixture(t, "host-tools-wrong-thread");
  const session = await f.runtime.start({ cwd: f.cwd, hostTools: definitions }); f.sessions.push(session.id);
  await f.runtime.configureNativeHostTools(session.id, f.target);
  await f.runtime.send(session.id, "Delegate");
  assert.equal(f.calls.length, 0);
  assert.match((await f.runtime.messages(session.id)).at(-1)!.content, /Native host tool denied/);
});

test("Codex declares nine tools without exposing trusted replay policy to the native engine", async t => {
  const f = await fixture(t);
  const catalogue = [definitions[0], ...Array.from({ length: 8 }, (_, index) => ({ ...definitions[0],
    name: `conversation_${index}`, replayPolicy: "revalidate" as const }))];
  const session = await f.runtime.start({ cwd: f.cwd, hostTools: catalogue }); f.sessions.push(session.id);
  await f.runtime.configureNativeHostTools(session.id, f.target);
  await f.runtime.send(session.id, "Delegate a check");
  const frames = (await readFile(f.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const tools = frames.find(frame => frame.method === "thread/start").params.dynamicTools;
  assert.equal(tools.length, 9);
  assert.ok(tools.every((tool: Record<string, unknown>) => !("replayPolicy" in tool) && !("timeoutMs" in tool)));
  assert.equal(f.calls.length, 1);
});

test("Codex interrupt drains while a host callback waits and cancels upstream I/O", async t => {
  const f = await fixture(t); f.hold();
  const session = await f.runtime.start({ cwd: f.cwd, hostTools: definitions }); f.sessions.push(session.id);
  await f.runtime.configureNativeHostTools(session.id, f.target);
  await f.runtime.startTurn(session.id, "running", "Delegate");
  await until(() => f.calls.length === 1);
  await f.runtime.interrupt(session.id);
  await until(f.cancelled);
  await until(async () => (await f.runtime.turn(session.id, "running"))?.status !== "running");
  assert.equal(f.calls.length, 1);
});

test("Codex managed worker retains declarations, configures only the exact existing owner and supports lazy dispatch", async t => {
  const f = await fixture(t);
  const session = await f.runtime.startManaged({ cwd: f.cwd, hostTools: definitions }, "owner"); f.sessions.push(session.id);
  await assert.rejects(f.runtime.configureHostTools(session.id, "wrong-owner", f.target));
  await assert.rejects(f.runtime.configureHostTools("missing", "owner", f.target));
  await f.runtime.configureHostTools(session.id, "owner", f.target);
  await f.runtime.startTurn(session.id, "managed-turn", "Delegate");
  await until(async () => (await f.runtime.turn(session.id, "managed-turn"))?.status !== "running");
  const turn = await f.runtime.turn(session.id, "managed-turn");
  assert.equal(turn?.status, "completed", turn?.error);
  assert.equal(f.calls[0]?.operationId, "managed-turn");
  const { CodexManagedStore } = await import("../src/managed-store.js");
  const saved = await new CodexManagedStore(join(f.cwd, "managed")).read(session.id, "owner");
  assert.deepEqual(saved?.launchConfig.hostTools, definitions);
  assert.doesNotMatch(JSON.stringify(saved), new RegExp(f.target.token));
  const reconnected = new CodexAgentRuntime({ managedRoot: join(f.cwd, "managed") });
  await reconnected.connectManaged(session.id, "owner");
  await reconnected.configureHostTools(session.id, "owner", f.target);
  await reconnected.startTurn(session.id, "reconnected-turn", "Delegate again");
  await until(async () => (await reconnected.turn(session.id, "reconnected-turn"))?.status === "completed");
  assert.deepEqual(f.calls.map(call => call.operationId), ["managed-turn", "reconnected-turn"]);
  const frames = (await readFile(f.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(frames.filter(frame => frame.method === "thread/start").length, 1, "reconnect must reuse the existing native thread");
});

test("Codex rejects malformed host declarations before launching a worker", async t => {
  const f = await fixture(t);
  await assert.rejects(f.runtime.startManaged({ cwd: f.cwd, hostTools: [...definitions, ...definitions] }, "owner"));
  assert.equal(f.calls.length, 0);
});

test("Codex cold managed resume keeps the native thread and restores fresh callback authority", {
  skip: process.platform !== "darwin", // The existing managed cold-resume proof is Darwin-specific.
}, async t => {
  const f = await fixture(t, "lifecycle-host-tools");
  const session = await f.runtime.startManaged({ cwd: f.cwd, hostTools: definitions }, "owner"); f.sessions.push(session.id);
  await f.runtime.configureHostTools(session.id, "owner", f.target);
  await f.runtime.startTurn(session.id, "before-suspend", "Delegate");
  await until(async () => (await f.runtime.turn(session.id, "before-suspend"))?.status === "completed");
  const { CodexManagedStore } = await import("../src/managed-store.js");
  const store = new CodexManagedStore(join(f.cwd, "managed")), original = (await store.read(session.id, "owner"))!;
  await f.runtime.suspend(session.id, "owner");
  const resumed = await f.runtime.resume(session.id, "owner", { allowStopped: true });
  assert.equal(resumed.id, session.id);
  await f.runtime.configureHostTools(session.id, "owner", f.target);
  await f.runtime.startTurn(session.id, "after-resume", "Delegate again");
  await until(async () => (await f.runtime.turn(session.id, "after-resume"))?.status === "completed");
  assert.deepEqual((await store.read(session.id, "owner"))!.native, original.native);
  assert.deepEqual(f.calls.map(call => call.operationId), ["before-suspend", "after-resume"]);
  const frames = (await readFile(f.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(frames.filter(frame => frame.method === "thread/start").length, 1);
  assert.equal(frames.filter(frame => frame.method === "thread/resume").length, 1);
});
