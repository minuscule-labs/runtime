import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostToolDefinitions, hostToolTarget, HOST_TOOL_LIMITS, type RuntimeHostToolCall } from "@minu/runtime-core";
import { createOwnedHostTools, hostToolRequest } from "../src/host-tools.js";
import nativeHostTools from "../src/host-tools-extension.js";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createPiBridgeServer } from "../src/server.js";
import { PiAgentRuntime } from "../src/client.js";
import { writeRegistration } from "../src/registry.js";
import { readManagedSessionManifest } from "../src/managed-sessions.js";
import { PiRpcProcess } from "../src/pi-rpc.js";

const definitions = [{ name: "channels_delegate_task", description: "Delegate one focused task", timeoutMs: 0, inputSchema: {
  type: "object", additionalProperties: false, properties: { task: { type: "string" } }, required: ["task"],
} }];
const token = "a".repeat(43);
async function host(handler: (call: RuntimeHostToolCall, signal: AbortSignal) => Promise<unknown>) {
  const calls: RuntimeHostToolCall[] = [];
  const server = createServer((req, res) => { void (async () => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks).toString()); calls.push(call);
    const controller = new AbortController(); res.once("close", () => controller.abort());
    const result = await handler(call, controller.signal);
    if (!res.destroyed) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(result)); }
  })().catch(() => res.destroy()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { target: { origin: `http://127.0.0.1:${address.port}`, token }, calls,
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) { assert.ok(Date.now() < deadline); await delay(10); }
}

test("host declarations and private targets are bounded data, without remote schemas or remote callback hosts", () => {
  assert.deepEqual(hostToolDefinitions(definitions), definitions);
  for (const timeoutMs of [-1, 1.5, Infinity, 2_147_483_648, "0", null])
    assert.throws(() => hostToolDefinitions([{ ...definitions[0], timeoutMs }]));
  const { timeoutMs: _timeout, ...defaultDefinition } = definitions[0];
  assert.deepEqual(hostToolDefinitions([defaultDefinition]), [defaultDefinition], "omission preserves the default transport budget");
  for (const value of [[...definitions, ...definitions], [{ ...definitions[0], inputSchema: { type: "object", additionalProperties: false, $ref: "https://secret" } }],
    [{ ...definitions[0], inputSchema: { type: "object", additionalProperties: false, enum: Array(257).fill("x") } }],
    [{ ...definitions[0], token: "secret" }]]) assert.throws(() => hostToolDefinitions(value));
  assert.equal(hostToolTarget({ origin: "http://127.0.0.1:123", token }).origin, "http://127.0.0.1:123");
  for (const origin of ["https://127.0.0.1:123", "http://localhost:123", "http://example.com", "http://127.0.0.1:123/path", "http://u:p@127.0.0.1", "http://127.0.0.1?q=x"])
    assert.throws(() => hostToolTarget({ origin, token }));
});

test("the bounded catalogue accepts nine tools and preserves trusted read replay policy", () => {
  const catalogue = Array.from({ length: 9 }, (_, index) => ({ ...definitions[0], name: `conversation_${index}`,
    ...(index < 5 ? { replayPolicy: "revalidate" as const } : {}) }));
  assert.deepEqual(hostToolDefinitions(catalogue), catalogue);
  assert.equal(HOST_TOOL_LIMITS.tools, 12);
  for (const replayPolicy of [null, true, "cache", "revalidate ", 0])
    assert.throws(() => hostToolDefinitions([{ ...definitions[0], replayPolicy }]));
  assert.throws(() => hostToolDefinitions(Array.from({ length: 13 }, (_, index) => ({ ...definitions[0], name: `tool_${index}` }))));
  assert.throws(() => hostToolDefinitions(catalogue.map(tool => ({ ...tool, description: "x".repeat(2000),
    inputSchema: { type: "object", additionalProperties: false, description: "x".repeat(2000) } }))));
});

test("Pi loads nine native tools and repeats read callbacks under current host authority", async () => {
  const catalogue = Array.from({ length: 9 }, (_, index) => ({ ...definitions[0], name: `conversation_${index}`,
    ...(index < 5 ? { replayPolicy: "revalidate" as const } : {}) }));
  let permitted = true;
  const h = await host(async () => { if (!permitted) throw new Error("access removed"); return { marker: "permitted" }; });
  const turn = { operationId: "actual-read-turn" };
  const worker = await createOwnedHostTools({ definitions: catalogue, getTurn: () => turn });
  const previous = { origin: process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN, token: process.env.MINU_RUNTIME_HOST_TOOL_TOKEN };
  try {
    worker.configure(h.target);
    process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN = worker.extensionTarget.origin;
    process.env.MINU_RUNTIME_HOST_TOOL_TOKEN = worker.extensionTarget.token;
    const tools: ToolDefinition[] = [];
    await nativeHostTools({ registerTool(tool: ToolDefinition) { tools.push(tool); } } as unknown as ExtensionAPI);
    assert.equal(tools.length, 9);
    assert.equal(Object.hasOwn(tools[0], "replayPolicy"), false, "host replay authority is not a model-visible tool property");
    const invoke = () => tools[0].execute("same-read", { task: "narrow" }, new AbortController().signal, undefined, {} as never);
    assert.match(JSON.stringify((await invoke()).content), /permitted/);
    permitted = false;
    await assert.rejects(invoke());
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls.map(call => call.operationId), [turn.operationId, turn.operationId]);
  } finally {
    if (previous.origin === undefined) delete process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN; else process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN = previous.origin;
    if (previous.token === undefined) delete process.env.MINU_RUNTIME_HOST_TOOL_TOKEN; else process.env.MINU_RUNTIME_HOST_TOOL_TOKEN = previous.token;
    await worker.close(); await h.close();
  }
});

test("owned extension invokes declared tools using the actual worker turn, never caller-supplied authority", async () => {
  let turn: { operationId: string } | undefined;
  const h = await host(async () => ({ outcome: "passed", summary: "Only explicit child result" }));
  const worker = await createOwnedHostTools({ definitions, getTurn: () => turn });
  const previous = { origin: process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN, token: process.env.MINU_RUNTIME_HOST_TOOL_TOKEN };
  try {
    worker.configure(h.target);
    await assert.rejects(hostToolRequest(worker.extensionTarget, "/invoke", { toolName: definitions[0].name, toolCallId: "c", arguments: { task: "narrow" } }, AbortSignal.timeout(3000)));
    turn = { operationId: "trusted-parent-turn" };
    await assert.rejects(hostToolRequest(worker.extensionTarget, "/invoke", { toolName: definitions[0].name, toolCallId: "c", operationId: "forged", arguments: {} }, AbortSignal.timeout(3000)));
    assert.equal(h.calls.length, 0);
    process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN = worker.extensionTarget.origin;
    process.env.MINU_RUNTIME_HOST_TOOL_TOKEN = worker.extensionTarget.token;
    const tools: ToolDefinition[] = [];
    await nativeHostTools({ registerTool(tool: ToolDefinition) { tools.push(tool); } } as unknown as ExtensionAPI);
    assert.equal(tools.length, 1);
    const result = await tools[0].execute("native-call", { task: "narrow" }, new AbortController().signal, undefined, {} as never);
    assert.match(JSON.stringify(result.content), /Only explicit child result/);
    assert.deepEqual(h.calls, [{ toolName: definitions[0].name, toolCallId: "native-call", arguments: { task: "narrow" }, operationId: "trusted-parent-turn" }]);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  } finally {
    if (previous.origin === undefined) delete process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN; else process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN = previous.origin;
    if (previous.token === undefined) delete process.env.MINU_RUNTIME_HOST_TOOL_TOKEN; else process.env.MINU_RUNTIME_HOST_TOOL_TOKEN = previous.token;
    await worker.close(); await h.close();
  }
});

test("turn replacement, revocation and caller abort cancel physical upstream I/O and release admission", async () => {
  let turn: { operationId: string } | undefined = { operationId: "same-id" }, cancelled = 0;
  const h = await host(async (_call, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => { cancelled++; resolve(); }, { once: true })); return {};
  });
  const worker = await createOwnedHostTools({ definitions, getTurn: () => turn }); worker.configure(h.target);
  const invoke = (signal: AbortSignal) => hostToolRequest(worker.extensionTarget, "/invoke", { toolName: definitions[0].name, toolCallId: "c", arguments: {} }, signal);
  try {
    const first = assert.rejects(invoke(AbortSignal.timeout(3000))); await until(() => h.calls.length === 1);
    turn = { operationId: "same-id" }; await first; await until(() => cancelled === 1);
    const second = assert.rejects(invoke(AbortSignal.timeout(3000))); await until(() => h.calls.length === 2);
    worker.configure(undefined); await second; await until(() => cancelled === 2);
    worker.configure(h.target); const controller = new AbortController();
    const third = assert.rejects(invoke(controller.signal)); await until(() => h.calls.length === 3);
    controller.abort(); await third; await until(() => cancelled === 3);
    turn = undefined; await assert.rejects(invoke(AbortSignal.timeout(3000)));
    assert.equal(h.calls.length, 3);
  } finally { await worker.close(); await h.close(); }
});

for (const timeoutMs of [0,25]) test(`trusted ${timeoutMs===0?"host-owned":"finite"} tool budget applies through extension and worker`, { timeout: 5000 }, async t => {
  const originalTimeout = globalThis.setTimeout;
  // Accelerate only the old five-minute ceiling, leaving network and cancellation timers real.
  t.mock.method(globalThis,"setTimeout",((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    originalTimeout(callback, ms===HOST_TOOL_LIMITS.callMs ? 100 : ms, ...args)) as typeof setTimeout);
  let release!: () => void, aborted=false, settled=false;
  const h=await host(async (_call,signal)=>{
    signal.addEventListener("abort",()=>{aborted=true;},{once:true});
    await new Promise<void>(resolve=>{release=resolve;});return {outcome:"passed"};
  });
  const worker=await createOwnedHostTools({definitions:[{...definitions[0],timeoutMs}],getTurn:()=>turn});
  const turn={operationId:"trusted-turn"};
  const previous={origin:process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN,token:process.env.MINU_RUNTIME_HOST_TOOL_TOKEN};
  try {
    worker.configure(h.target);
    process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN=worker.extensionTarget.origin;
    process.env.MINU_RUNTIME_HOST_TOOL_TOKEN=worker.extensionTarget.token;
    const tools: ToolDefinition[]=[];
    await nativeHostTools({registerTool(tool:ToolDefinition){tools.push(tool);}} as unknown as ExtensionAPI);
    const execution=tools[0].execute("budget-call",{},new AbortController().signal,undefined,{} as never);
    const rejected=timeoutMs===0 ? undefined : assert.rejects(execution);
    void execution.then(()=>{settled=true;},()=>{settled=true;});
    await until(()=>h.calls.length===1);
    if(timeoutMs===0){
      await delay(150);
      assert.equal(settled,false,"host-owned execution survives the former transport ceiling");
      assert.equal(aborted,false);
      release();assert.match(JSON.stringify((await execution).content),/passed/);
    }else{
      await rejected;await until(()=>aborted);
    }
  } finally {
    release?.();
    if(previous.origin===undefined)delete process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN;else process.env.MINU_RUNTIME_HOST_TOOL_ORIGIN=previous.origin;
    if(previous.token===undefined)delete process.env.MINU_RUNTIME_HOST_TOOL_TOKEN;else process.env.MINU_RUNTIME_HOST_TOOL_TOKEN=previous.token;
    await worker.close();await h.close();
  }
});

test("owner configuration uses only an existing exact managed worker and never launches or discovers a session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-host-owner-")); const previous = process.env.MINU_RUNTIME_DIR;
  process.env.MINU_RUNTIME_DIR = directory;
  const configured: unknown[] = [];
  const bridge = await createPiBridgeServer({ sessionId: "native", token, managedSession: { id: "managed", ownerId: "owner" },
    getStatus: () => "idle", async send() { throw new Error("must not send"); }, configureHostTools: value => configured.push(value) });
  try {
    await writeRegistration({ sessionId: "managed", ownerId: "owner", endpoint: bridge.endpoint, token, pid: process.pid,
      cwd: directory, ownership: "owned", updatedAt: new Date().toISOString() });
    const runtime = new PiAgentRuntime();
    await assert.rejects(runtime.configureHostTools("managed", "other", { origin: "http://127.0.0.1:123", token }));
    await assert.rejects(runtime.configureHostTools("missing", "owner", undefined));
    assert.deepEqual(configured, []);
    await runtime.configureHostTools("managed", "owner", { origin: "http://127.0.0.1:123", token });
    await runtime.configureHostTools("managed", "owner", undefined);
    assert.deepEqual(configured, [{ origin: "http://127.0.0.1:123", token }, undefined]);
  } finally { await bridge.close(); await rm(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.MINU_RUNTIME_DIR; else process.env.MINU_RUNTIME_DIR = previous; }
});

test("owned worker launches its private extension, forwards its real turn and retains declarations across suspend/resume", { timeout: 20_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "runtime-host-worker-")));
  const previous = { registry: process.env.MINU_RUNTIME_DIR, command: process.env.PI_COMMAND };
  const command = join(directory, "pi-fixture.mjs");
  await writeFile(command, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const reply = (r, data) => process.stdout.write(JSON.stringify({type:'response',id:r.id,success:true,data})+'\\n');
const event = value => process.stdout.write(JSON.stringify(value)+'\\n');
const extensionIndex = process.argv.indexOf('--extension');
const tools = [];
if (extensionIndex >= 0) {
  const extension = await import(process.argv[extensionIndex+1]);
  await extension.default({ registerTool: tool => tools.push(tool) });
}
appendFileSync('worker-observations.jsonl', JSON.stringify({ tools: tools.map(t=>t.name), hostCallbackVisible: process.env.HOST_CALLBACK_TOKEN !== undefined })+'\\n');
let messages=[];
createInterface({input:process.stdin}).on('line', async line => {
  const r=JSON.parse(line);
  if(r.type==='get_state') reply(r,{sessionId:'native-fixture',sessionFile:process.argv[process.argv.indexOf('--session')+1],isStreaming:false});
  else if(r.type==='get_messages') reply(r,{messages});
  else if(r.type==='prompt') {
    reply(r,{}); event({type:'agent_start'});
    try {
      const result=await tools[0].execute('actual-native-call',{task:r.message},new AbortController().signal);
      messages.push({role:'assistant',content:result.content,timestamp:Date.now()});
      event({type:'agent_settled'});
    } catch { event({type:'extension_error',error:'Tool call failed'}); event({type:'agent_settled'}); }
  } else reply(r,{});
});

`, { mode: 0o700 });
  process.env.MINU_RUNTIME_DIR = join(directory, "registry"); process.env.PI_COMMAND = command;
  const h = await host(async () => ({ outcome: "passed", summary: "Child result for main" }));
  const runtime = new PiAgentRuntime({ startTimeoutMs: 7000 }); let id: string | undefined;
  try {
    const session = await runtime.startManaged({ cwd: directory, hostTools: definitions }, "owner"); id = session.id;
    await runtime.configureHostTools(id, "owner", h.target);
    await runtime.startTurn(id, "trusted-active-turn", "Only this narrow task");
    await until(() => h.calls.length === 1);
    let result = await runtime.turn(id, "trusted-active-turn");
    const deadline = Date.now() + 3000;
    while (result?.status === "running" && Date.now() < deadline) { await delay(10); result = await runtime.turn(id, "trusted-active-turn"); }
    assert.equal(result?.status, "completed"); assert.match(result?.response?.content ?? "", /Child result for main/);
    assert.equal(h.calls[0].operationId, "trusted-active-turn");
    const manifest = await readManagedSessionManifest(id, "owner");
    assert.deepEqual(manifest?.launchConfig.hostTools, definitions);
    assert.doesNotMatch(JSON.stringify(manifest), new RegExp(token));
    assert.equal((await readdir(join(directory, "registry"))).some(name => name.endsWith(".host-tools.json")), false);
    await runtime.suspend(id, "owner");
    await runtime.resume(id, "owner");
    await runtime.configureHostTools(id, "owner", h.target);
    await runtime.startTurn(id, "second-trusted-turn", "Another narrow task");
    await until(() => h.calls.length === 2);
    assert.equal(h.calls[1].operationId, "second-trusted-turn");
    const observations = (await readFile(join(directory, "worker-observations.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(observations.map(value => value.tools), [["channels_delegate_task"], ["channels_delegate_task"]]);
  } finally {
    if (id) await runtime.forceStopManaged(id, "owner").catch(() => {});
    await h.close();
    if (previous.registry === undefined) delete process.env.MINU_RUNTIME_DIR; else process.env.MINU_RUNTIME_DIR = previous.registry;
    if (previous.command === undefined) delete process.env.PI_COMMAND; else process.env.PI_COMMAND = previous.command;
    await rm(directory, { recursive: true, force: true });
  }
});


test("real Pi SDK loads the built-in tool and returns its result at a native command boundary without model credentials", { timeout: 20_000 }, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "runtime-host-sdk-")));
  const h = await host(async () => ({ summary: "Native SDK result" }));
  const worker = await createOwnedHostTools({ definitions, getTurn: () => turn });
  const turn = { operationId: "trusted-sdk-turn" }; worker.configure(h.target);
  const extension = join(directory, "extension.mjs"), receipt = join(directory, "receipt.json");
  const implementation = fileURLToPath(new URL("../src/host-tools-extension.js", import.meta.url));
  await writeFile(extension, `import nativeTools from ${JSON.stringify(implementation)};
import { writeFileSync } from 'node:fs';
export default async function(pi) {
  let tool;
  await nativeTools(new Proxy(pi, { get(target,key) {
    if(key==='registerTool') return value => { tool=value; target.registerTool(value); };
    return target[key];
  }}));
  pi.registerCommand('runtime-host-call', {description:'Disposable callback test', handler:async()=>{
    const result=await tool.execute('sdk-tool-call',{task:'Explicit SDK test'},new AbortController().signal);
    writeFileSync(${JSON.stringify(receipt)},JSON.stringify(result));
  }});
}
`);
  const cli = fileURLToPath(new URL("../../../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = join(directory, "native-pi");
  await writeFile(command, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} --no-extensions "$@"\n`, { mode: 0o700 });
  const rpc = new PiRpcProcess(directory, () => {}, { command, extensionPaths: [extension], privateEnv: {
    MINU_RUNTIME_HOST_TOOL_ORIGIN: worker.extensionTarget.origin, MINU_RUNTIME_HOST_TOOL_TOKEN: worker.extensionTarget.token } });
  try {
    await rpc.request("get_state");
    await rpc.request("prompt", { message: "/runtime-host-call" });
    const value = JSON.parse(await readFile(receipt, "utf8"));
    assert.match(JSON.stringify(value.content), /Native SDK result/);
    assert.equal(h.calls[0].operationId, "trusted-sdk-turn");
  } finally { await rpc.stop(); await worker.close(); await h.close(); await rm(directory, { recursive: true, force: true }); }
});
