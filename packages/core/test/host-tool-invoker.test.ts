import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { hostToolDefinitions, HOST_TOOL_LIMITS } from "../src/host-tools.js";
import { HostToolInvoker } from "../src/host-tool-invoker.js";

const definition = { name: "check", description: "Run a check", timeoutMs: 0,
  inputSchema: { type: "object", additionalProperties: false } };
function execution(id = "actual-operation") {
  const controller = new AbortController();
  return { controller, value: { operationId: id, signal: controller.signal } };
}
async function fixture(t: import("node:test").TestContext) {
  let calls = 0, cancelled = 0, hold = false, denied = false;
  const server = createServer((req, res) => { void (async () => {
    for await (const _ of req) { /* drain bounded fixture input */ }
    calls++;
    if (hold) await new Promise<void>(resolve => res.once("close", () => { cancelled++; resolve(); }));
    if (!res.destroyed) { res.writeHead(denied ? 403 : 200, { "content-type": "application/json" }); res.end('{"ok":true}'); }
  })().catch(() => res.destroy()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { target: { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "a".repeat(43) },
    calls: () => calls, cancelled: () => cancelled, hold() { hold = true; }, deny() { denied = true; } };
}
async function until(check: () => boolean) {
  const end = Date.now() + 3000;
  while (!check()) { assert.ok(Date.now() < end); await delay(5); }
}
test("host invoker reuses matching native calls and rejects conflicting reuse", async t => {
  const f = await fixture(t), invoker = new HostToolInvoker([definition]), turn = execution();
  t.after(() => invoker.close()); invoker.configure(f.target);
  const first = invoker.invoke(turn.value, "check", "call", {});
  const second = invoker.invoke(turn.value, "check", "call", {});
  assert.equal(first, second);
  assert.deepEqual(await first, { ok: true });
  await invoker.invoke(turn.value, "check", "call", {});
  await assert.rejects(invoker.invoke(turn.value, "check", "call", { changed: true }));
  assert.equal(f.calls(), 1);
  await invoker.invoke(execution("next-operation").value, "check", "call", {});
  assert.equal(f.calls(), 2);
});
test("revalidated read replay calls the host again and cannot release a previously authorized result", async t => {
  const f = await fixture(t), invoker = new HostToolInvoker([{ ...definition, replayPolicy: "revalidate" }]), turn = execution();
  t.after(() => invoker.close()); invoker.configure(f.target);
  assert.deepEqual(await invoker.invoke(turn.value, "check", "read", {}), { ok: true });
  f.deny();
  await assert.rejects(invoker.invoke(turn.value, "check", "read", {}), /Native host tool unavailable/);
  assert.equal(f.calls(), 2, "current resource access is checked for the same native call after revocation");
  await assert.rejects(invoker.invoke(turn.value, "check", "read", { changed: true }));
  assert.equal(f.calls(), 2, "a failed revalidation still retains the native argument fingerprint");
});
test("pending revalidated read duplicates are refused rather than sharing an authorized result", async t => {
  const f = await fixture(t); f.hold();
  const invoker = new HostToolInvoker([{ ...definition, replayPolicy: "revalidate" }]), turn = execution();
  t.after(() => invoker.close()); invoker.configure(f.target);
  const pending = assert.rejects(invoker.invoke(turn.value, "check", "read", {}));
  await until(() => f.calls() === 1);
  await assert.rejects(invoker.invoke(turn.value, "check", "read", {}));
  await assert.rejects(invoker.invoke(turn.value, "check", "read", { changed: true }));
  assert.equal(f.calls(), 1, "duplicates do not consume extra physical host calls");
  turn.controller.abort();
  await pending; await until(() => f.cancelled() === 1);
});
for (const cause of ["execution", "revocation", "caller"] as const) test(`host invoker ${cause} cancellation stops physical HTTP I/O`, async t => {
  const f = await fixture(t); f.hold();
  const invoker = new HostToolInvoker([definition]), turn = execution(), caller = new AbortController();
  t.after(() => invoker.close()); invoker.configure(f.target);
  const failed = assert.rejects(invoker.invoke(turn.value, "check", "call", {}, caller.signal));
  await until(() => f.calls() === 1);
  if (cause === "execution") turn.controller.abort();
  else if (cause === "revocation") invoker.configure(undefined);
  else caller.abort();
  await failed; await until(() => f.cancelled() === 1);
});
test("host invoker applies finite execution deadlines without leaking credentials", async t => {
  const f = await fixture(t); f.hold();
  const invoker = new HostToolInvoker([{ ...definition, timeoutMs: 25 }]), turn = execution();
  t.after(() => invoker.close()); invoker.configure(f.target);
  await assert.rejects(invoker.invoke(turn.value, "check", "call", {}), error => {
    assert.doesNotMatch(String(error), new RegExp(f.target.token)); return true;
  });
  await until(() => f.cancelled() === 1);
});


test("expanded native catalogue accepts collaboration tools while retaining count and byte caps", () => {
  const tools=Array.from({length:12},(_,i)=>({...definition,name:`tool_${i}`}));
  assert.equal(hostToolDefinitions(tools).length,12);
  assert.throws(()=>hostToolDefinitions([...tools,{...definition,name:"over_limit"}]));
  assert.throws(()=>hostToolDefinitions(tools.map(t=>({...t,description:"x".repeat(1800)}))));
  assert.equal(HOST_TOOL_LIMITS.declarationBytes,16384);
});
