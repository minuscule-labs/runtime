import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RuntimeHostToolCall } from "@minu/runtime-core";
import { CLAUDE_HOST_TOOL_MAX_CALL_MS, ClaudeCodeHostTools } from "../src/host-tools.js";
import { ClaudeCodeAgentRuntime } from "../src/client.js";
import { ClaudeCodeManagedStore } from "../src/managed-store.js";
import { scriptedProvider, type ScriptedReply } from "./fixtures/scripted-provider.js";

const definitions = [{ name: "channels_delegate_task", description: "Run a focused task", timeoutMs: 10_000,
  inputSchema: { type: "object", additionalProperties: false, properties: { task: { type: "string", minLength: 1 } }, required: ["task"] } }];
async function host(t: TestContext) {
  const calls: RuntimeHostToolCall[] = [];
  let denied = false, hold = false, cancelled = false;
  const server = createServer((req, res) => { void (async () => {
    assert.equal(req.headers.authorization, `Bearer ${"a".repeat(43)}`);
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (hold) await new Promise<void>(resolve => res.once("close", () => { cancelled = true; resolve(); }));
    if (!res.destroyed) { res.writeHead(denied ? 503 : 200, { "content-type": "application/json" }); res.end(JSON.stringify({ outcome: "passed" })); }
  })().catch(() => res.destroy()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { target: { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "a".repeat(43) },
    calls, deny() { denied = true; }, hold() { hold = true; }, cancelled: () => cancelled };
}
async function sdk(t: TestContext) {
  const h = await host(t), bridge = new ClaudeCodeHostTools(definitions), controller = new AbortController();
  const execution = { operationId: "actual-runtime-operation", signal: controller.signal };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "native-fixture", version: "1" });
  await bridge.server.instance.connect(serverTransport); await client.connect(clientTransport);
  bridge.configure(h.target); t.after(async () => { controller.abort(); bridge.close(); await client.close(); await bridge.server.instance.close(); });
  const observe = (id: string) => bridge.observe(id, `mcp__${bridge.serverName}__channels_delegate_task`, execution);
  const call = (id: string, args: Record<string, unknown> = { task: "narrow" }) => client.callTool({ name: "channels_delegate_task", arguments: args,
    _meta: { "claudecode/toolUseId": id } });
  return { h, bridge, client, controller, observe, call };
}
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!await check()) { assert.ok(Date.now() < deadline, "condition timed out"); await delay(10); }
}

test("Claude SDK server preserves its JSON schema and forwards observed native identity", async t => {
  const f = await sdk(t);
  assert.deepEqual((await f.client.listTools()).tools[0].inputSchema, definitions[0].inputSchema);
  f.observe("native-id");
  const result = await f.call("native-id");
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent, { outcome: "passed" });
  assert.deepEqual(f.h.calls, [{ toolName: "channels_delegate_task", toolCallId: "native-id", operationId: "actual-runtime-operation", arguments: { task: "narrow" } }]);
  await f.call("native-id"); assert.equal(f.h.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(f.h.target.token));
});

test("Claude nine-tool SDK catalogue revalidates replayed reads after host access removal", async t => {
  const h = await host(t), controller = new AbortController();
  const catalogue = Array.from({ length: 9 }, (_, index) => ({ ...definitions[0], name: `conversation_${index}`,
    ...(index < 5 ? { replayPolicy: "revalidate" as const } : {}) }));
  const bridge = new ClaudeCodeHostTools(catalogue);
  const execution = { operationId: "actual-read-operation", signal: controller.signal };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "native-read-fixture", version: "1" });
  await bridge.server.instance.connect(serverTransport); await client.connect(clientTransport);
  t.after(async () => { controller.abort(); bridge.close(); await client.close(); await bridge.server.instance.close(); });
  bridge.configure(h.target);
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 9);
  assert.ok(listed.every(tool => !("replayPolicy" in tool)));
  bridge.observe("same-read", `mcp__${bridge.serverName}__conversation_0`, execution);
  const call = () => client.callTool({ name: "conversation_0", arguments: { task: "narrow" },
    _meta: { "claudecode/toolUseId": "same-read" } });
  assert.notEqual((await call()).isError, true);
  h.deny();
  assert.equal((await call()).isError, true);
  assert.equal(h.calls.length, 2, "settled native read replay reaches current host authorization");
});

test("Claude SDK rejects missing/stale metadata and model-selected authority before host effects", async t => {
  const f = await sdk(t);
  assert.equal((await f.client.callTool({ name: "channels_delegate_task", arguments: { task: "narrow" } })).isError, true);
  assert.equal((await f.call("not-observed")).isError, true);
  f.observe("native-id");
  for (const args of [{ task: "" }, { task: "narrow", operationId: "forged" }, { task: "narrow", toolUseId: "forged" }])
    assert.equal((await f.call("native-id", args)).isError, true);
  f.bridge.forget("native-id");
  assert.equal((await f.call("native-id")).isError, true);
  assert.equal(f.h.calls.length, 0);
});

test("Claude SDK callback revocation cancels waiting I/O and returns a safe tool error", async t => {
  const f = await sdk(t); f.h.hold(); f.observe("native-id");
  const pending = f.call("native-id"); await until(() => f.h.calls.length === 1);
  f.bridge.configure(undefined);
  assert.equal((await pending).isError, true); await until(f.h.cancelled);
});

test("a delayed Claude callback cannot acquire another turn's authority through native ID reuse", async t => {
  const f = await sdk(t); f.observe("native-id");
  await f.call("native-id");
  f.bridge.clear();
  const next = { operationId: "next-turn", signal: new AbortController().signal };
  assert.throws(() => f.bridge.observe("native-id", `mcp__${f.bridge.serverName}__channels_delegate_task`, next), /reused/);
  assert.equal((await f.call("native-id")).isError, true);
  assert.equal(f.h.calls.length, 1);
});

test("Claude exposes its native maximum separately from the host-owned execution deadline", () => {
  const runtime = new ClaudeCodeAgentRuntime();
  const bridge = new ClaudeCodeHostTools([{ ...definitions[0], timeoutMs: 0 }]);
  assert.deepEqual(runtime.hostToolCapabilities, { unboundedWait: false, maxCallMs: CLAUDE_HOST_TOOL_MAX_CALL_MS });
  assert.equal(bridge.server.timeout, CLAUDE_HOST_TOOL_MAX_CALL_MS);
  assert.equal(bridge.invoker.definitions[0].timeoutMs, 0);
  bridge.close();
});

test("an older Claude engine is refused before prompt dispatch when host tools are requested", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-old-host-tools-"));
  const runtime = new ClaudeCodeAgentRuntime({ executable: fileURLToPath(new URL("./fixtures/claude.js", import.meta.url)),
    env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: join(root, "config"), MINU_CLAUDE_FIXTURE_VERSION: "2.1.310" } });
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(runtime.start({ cwd: root, hostTools: definitions }), { name: "ClaudeCodeUnsupportedVersionError" });
});

async function native(t: TestContext, expectedError = false, permissions: "full" | "readOnly" = "full") {
  const h = await host(t), root = await realpath(await mkdtemp(join(tmpdir(), "claude-native-host-")));
  let toolName: string | undefined, verified = false;
  const script: ScriptedReply[] = [body => {
    toolName = body.tools?.find((tool: { name?: string }) => tool.name?.endsWith("__channels_delegate_task"))?.name;
    assert.ok(toolName, "native context must include the host tool");
    return [{ type: "tool_use", name: toolName, input: { task: "narrow" } }];
  }, body => {
    const result = body.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
      .find((block: any) => block.type === "tool_result" && block.tool_use_id === "toolu_scripted_1_0");
    assert.ok(result, "native result must match the pending call"); assert.equal(result.is_error === true, expectedError);
    verified = true; return [{ type: "text", text: "Continued in the original turn" }];
  }];
  const provider = await scriptedProvider(script);
  const runtime = new ClaudeCodeAgentRuntime({ executable: "bundled", permissions, isolateConfiguration: true,
    env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: join(root, "config"),
      ANTHROPIC_API_KEY: "synthetic-local-only", ANTHROPIC_BASE_URL: provider.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
  let id: string | undefined;
  t.after(async () => { if (id) await runtime.stop(id); await provider.close(); await rm(root, { recursive: true, force: true }); });
  const session = await runtime.start({ cwd: root, hostTools: definitions }); id = session.id;
  return { h, runtime, session, provider, verified: () => verified, root };
}

test("native Claude engine and real SDK use the native tool and continue the same Runtime turn", { timeout: 30_000 }, async t => {
  const f = await native(t);
  await f.runtime.configureNativeHostTools(f.session.id, f.h.target);
  await f.runtime.startTurn(f.session.id, "original-runtime-turn", "Delegate");
  await until(async () => (await f.runtime.turn(f.session.id, "original-runtime-turn"))?.status === "completed");
  assert.equal(f.verified(), true);
  assert.deepEqual(f.h.calls, [{ toolName: "channels_delegate_task", toolCallId: "toolu_scripted_1_0", operationId: "original-runtime-turn", arguments: { task: "narrow" } }]);
  assert.match((await f.runtime.turn(f.session.id, "original-runtime-turn"))!.response!.content, /Continued in the original turn/);
  assert.equal(f.provider.calls(), 2);
});

test("Claude read-only native permissions admit only explicitly supplied host tools", { timeout: 30_000 }, async t => {
  const f = await native(t, false, "readOnly");
  await f.runtime.configureNativeHostTools(f.session.id, f.h.target);
  await f.runtime.send(f.session.id, "Delegate");
  assert.equal(f.verified(), true); assert.equal(f.h.calls.length, 1);
});

test("Claude full native permission does not bypass host denial", { timeout: 30_000 }, async t => {
  const f = await native(t, true); f.h.deny();
  await f.runtime.configureNativeHostTools(f.session.id, f.h.target);
  await f.runtime.send(f.session.id, "Delegate");
  assert.equal(f.verified(), true); assert.equal(f.h.calls.length, 1);
});

test("Claude interruption cancels a waiting native host callback", { timeout: 30_000 }, async t => {
  const f = await native(t); f.h.hold();
  await f.runtime.configureNativeHostTools(f.session.id, f.h.target);
  await f.runtime.startTurn(f.session.id, "running", "Delegate");
  await until(() => f.h.calls.length === 1);
  await f.runtime.interrupt(f.session.id);
  await until(f.h.cancelled);
  await until(async () => (await f.runtime.turn(f.session.id, "running"))?.status !== "running");
  assert.equal((await f.runtime.turn(f.session.id, "running"))?.status, "interrupted");
});

test("Claude managed tool survives consumer reconnect and cold native resume with fresh callback authority", { timeout: 45_000 }, async t => {
  const h = await host(t), root = await realpath(await mkdtemp(join(tmpdir(), "claude-managed-host-")));
  const config = join(root, "config"); await mkdir(config, { mode: 0o700 });
  const tool: ScriptedReply = body => {
    const name = body.tools?.find((candidate: { name?: string }) => candidate.name?.endsWith("__channels_delegate_task"))?.name;
    assert.ok(name); return [{ type: "tool_use", name, input: { task: "narrow" } }];
  };
  const answer: ScriptedReply = [{ type: "text", text: "Task result accepted" }];
  const provider = await scriptedProvider([tool, answer, tool, answer, tool, answer]);
  const options = { executable: "bundled", permissions: "full" as const, isolateConfiguration: true, managedRoot: join(root, "managed"),
    nativeConfigRoot: config, env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_API_KEY: "synthetic-local-only", ANTHROPIC_BASE_URL: provider.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } };
  const first = new ClaudeCodeAgentRuntime(options), second = new ClaudeCodeAgentRuntime(options);
  let id: string | undefined;
  t.after(async () => {
    if (id) { await second.forceStopManaged(id, "owner").catch(() => {}); await second.destroy(id, "owner").catch(() => {}); }
    await provider.close(); await rm(root, { recursive: true, force: true });
  });
  const session = await first.startManaged({ cwd: root, hostTools: definitions }, "owner"); id = session.id;
  await assert.rejects(first.configureHostTools(id, "wrong-owner", h.target));
  await assert.rejects(first.configureHostTools("missing", "owner", h.target));
  const store = new ClaudeCodeManagedStore(join(root, "managed"));
  assert.equal((await store.read(id, "owner"))!.native.state, "pending", "configuration must not allocate native history");
  await first.configureHostTools(id, "owner", h.target);
  await first.send(id, "Delegate once");
  const original = (await store.read(id, "owner"))!;
  assert.deepEqual(original.launchConfig.hostTools, definitions);
  assert.doesNotMatch(JSON.stringify(original), new RegExp(h.target.token));
  await second.resume(id, "owner");
  await second.configureHostTools(id, "owner", h.target);
  await second.send(id, "Delegate again");
  assert.deepEqual((await store.read(id, "owner"))!.native, original.native);
  assert.equal(h.calls.length, 2);
  await second.suspend(id, "owner");
  await second.resume(id, "owner", { allowStopped: true });
  // A cold worker has no callback target until the consumer supplies a fresh one.
  await second.configureHostTools(id, "owner", h.target);
  await second.send(id, "Delegate after cold resume");
  const resumed = (await store.read(id, "owner"))!;
  assert.deepEqual(resumed.native, original.native);
  assert.equal(h.calls.length, 3);
  const names = provider.bodies.map(body => body.tools?.filter((tool: { name?: string }) => tool.name?.endsWith("__channels_delegate_task")));
  assert.ok(names.every(tools => tools.length === 1), "cold resume must not leave a stale duplicate native tool declaration");
  assert.equal(new Set(h.calls.map(call => call.operationId)).size, 3);
  assert.deepEqual(h.calls.map(call => call.toolCallId), ["toolu_scripted_1_0", "toolu_scripted_3_0", "toolu_scripted_5_0"]);
});
