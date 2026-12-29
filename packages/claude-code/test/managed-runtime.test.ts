import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ClaudeCodeManagedRuntime, type ClaudeCodeManagedRuntimeOptions } from "../src/managed-runtime.js";
import { ClaudeCodeAgentRuntime } from "../src/client.js";
import { ClaudeCodeManagedStore } from "../src/managed-store.js";
import { claudeCodeNativeProjectKey } from "../src/native-history.js";
import { ClaudeCodeWorkerClient } from "../src/worker-client.js";
import { nativeHistoryProvider } from "./fixtures/native-history-provider.js";
import { suspendClaudeCodeWorker } from "../src/worker-lifecycle.js";
import { recoverClaudeCodeWorker } from "../src/worker-recovery.js";
import { claudeCodeStartupAllowances } from "../src/startup-budget.js";

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const end = performance.now() + 8_000;
  while (true) { const value = await read(); if (done(value)) return value; if (performance.now() > end) throw Error("Managed test timed out"); await delay(10); }
}
async function fixture(t: TestContext, extraEnv: Record<string, string> = {}) {
  extraEnv = Object.fromEntries(Object.entries(extraEnv).filter(([, v]) => v !== ""));
  const root = await realpath(await mkdtemp(join(tmpdir(), "claude-managed-api-")));
  const cwd = join(root, "workspace"), native = join(root, "native"), state = join(root, "managed");
  await mkdir(cwd, { mode: 0o700 }); await mkdir(native, { mode: 0o700 });
  const options: ClaudeCodeManagedRuntimeOptions = { ownerId: "owner", storeRoot: state, nativeConfigRoot: native, timeoutMs: 4_000,
    workerExecutable: fileURLToPath(new URL("./fixtures/worker-entry.js", import.meta.url)),
    nativeOptions: { executable: fileURLToPath(new URL("./fixtures/persistent-native.js", import.meta.url)),
      startupTimeoutMs: 2_000, shutdownTimeoutMs: 1_000, controlTimeoutMs: 1_000,
      env: { HOME: root, PATH: process.env.PATH!, TMPDIR: root, CLAUDE_CONFIG_DIR: native,
        ANTHROPIC_API_KEY: "PRIVATE_MANAGED_DUMMY", MINU_CLAUDE_FIXTURE_PID: join(root, "native-pid"), ...extraEnv } } };
  const instances: ClaudeCodeManagedRuntime[] = []; let preserve = false;
  const controller = () => { const runtime = new ClaudeCodeManagedRuntime(options); instances.push(runtime); return runtime; };
  const store = new ClaudeCodeManagedStore(state), runtime = controller();
  t.after(async () => {
    const children = instances.flatMap(instance => [...(instance as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren.values()]);
    for (const child of children) {
      if (child.exitCode === null && child.stdin?.writable) {
        // The worker can close stdin between the writable check and end().
        const inputClosed = finished(child.stdin, { cleanup: true }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
        });
        child.stdin.end("dispose-owned-fixture\n");
        await inputClosed;
      }
      await until(async () => child.exitCode, code => code !== null);
      assert.equal(child.exitCode, 0);
    }
    if (preserve) t.diagnostic(`Private native integration artifacts: ${root}`);
    else await rm(root, { recursive: true, force: true });
  });
  return { root, cwd, native, state, runtime, controller, store, options, preserve: () => { preserve = true; },
    read: (id: string) => store.read(id, "owner"),
    history: (id: string) => join(native, "projects", claudeCodeNativeProjectKey(cwd), id + ".jsonl") };
}

async function confirmedIdleSuspend(runtime: ClaudeCodeManagedRuntime, id: string) {
  const receipt = await runtime.suspend(id, "owner");
  assert.ok(receipt);
  await runtime.confirmIdleSuspend(id, "owner", receipt);
  return receipt;
}

test("durable managed path: text/streams, living reconnect, clean stop and exact-history resume without replay", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  const initial = (await f.read(session.id))!; assert.equal(initial.native.state, "pending");
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
  const abort = new AbortController(), iterator = f.runtime.events(session.id, abort.signal)[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.type, "status");
  const events: unknown[] = []; const pumping = (async () => { for await (const event of { [Symbol.asyncIterator]: () => iterator }) events.push(event); })();
  await f.runtime.send(session.id, "first literal input");
  await f.runtime.startTurn(session.id, "stable-turn", "second literal input");
  const turn = await until(() => f.runtime.turn(session.id, "stable-turn"), value => value?.status === "completed");
  assert.equal(turn?.response?.content, "reply: second literal input");
  const beforeRetry = await f.read(session.id);
  const restartedApp = f.controller();
  assert.equal((await restartedApp.resume(session.id, "owner")).id, session.id);
  assert.deepEqual(await restartedApp.startTurn(session.id, "stable-turn", "second literal input"), turn);
  assert.deepEqual(await f.read(session.id), beforeRetry);
  await assert.rejects(restartedApp.startTurn(session.id, "stable-turn", "different"));
  assert.equal((await restartedApp.getManagedSession(session.id, "owner"))?.state, "active");
  const safe = JSON.stringify(await restartedApp.listManagedSessions("owner"));
  assert.doesNotMatch(safe, /PRIVATE_|native|token|fingerprint|workspace|literal input/);
  abort.abort(); await pumping; await iterator.return?.(); assert.ok(events.length > 0);
  const bound = (await f.read(session.id))!; assert.equal(bound.native.state, "bound"); if (bound.native.state !== "bound") return;
  const transcript = await readFile(f.history(bound.native.sessionId));
  await restartedApp.stop(session.id);
  const stopped = (await f.read(session.id))!;
  assert.equal(stopped.worker.state, "none"); assert.equal(stopped.requiresExplicitResume, true);
  assert.notEqual(stopped.generation, bound.generation); assert.deepEqual(stopped.native, bound.native); assert.deepEqual(stopped.lastDispatch, bound.lastDispatch);
  assert.deepEqual(await readFile(f.history(bound.native.sessionId)), transcript);
  assert.equal((await f.runtime.getManagedSession(session.id, "owner"))?.state, "suspended");
  assert.equal(await f.runtime.status(session.id), "offline");
  assert.equal((await f.runtime.messages(session.id)).filter(m => m.role === "assistant").length, 2);
  const freshApp = f.controller();
  await assert.rejects(freshApp.resume(session.id, "owner")); assert.deepEqual(await f.read(session.id), stopped);
  assert.equal((await freshApp.resume(session.id, "owner", { allowStopped: true })).id, session.id);
  assert.deepEqual((await f.read(session.id))!.native, bound.native);
  assert.deepEqual(await readFile(f.history(bound.native.sessionId)), transcript, "resume must not inject input");
  assert.equal(await freshApp.turn(session.id, "stable-turn"), undefined, "history is not a durable caller-result ledger");
  await assert.rejects(freshApp.startTurn(session.id, "stable-turn", "second literal input"));
  await freshApp.send(session.id, "after explicit resume"); await freshApp.stop(session.id);
  assert.deepEqual((await f.read(session.id))!.native, bound.native);
});

test("clean idle suspension resumes automatically, but Stop and force-stop remain explicit", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  await f.runtime.send(session.id, "before idle sleep");
  const bound = (await f.read(session.id))!;
  assert.equal(bound.native.state, "bound"); if (bound.native.state !== "bound") return;
  const history = await readFile(f.history(bound.native.sessionId));
  const receipt = await f.runtime.suspend(session.id, "owner");
  assert.ok(receipt);
  const sleeping = (await f.read(session.id))!;
  assert.equal(sleeping.worker.state, "none");
  assert.equal(sleeping.requiresExplicitResume, true, "physical suspension alone cannot authorize cold wake");
  assert.equal((await f.runtime.getManagedSession(session.id, "owner"))?.state, "unavailable");
  await assert.rejects(f.controller().resume(session.id, "owner"));
  await f.runtime.confirmIdleSuspend(session.id, "owner", receipt);
  assert.equal((await f.read(session.id))?.idleSuspension?.confirmed, true);
  assert.notEqual(sleeping.generation, bound.generation);
  assert.deepEqual(sleeping.native, bound.native);
  assert.deepEqual(sleeping.lastDispatch, bound.lastDispatch);
  assert.equal((await f.runtime.getManagedSession(session.id, "owner"))?.state, "suspended");
  assert.equal(await f.runtime.status(session.id), "offline");
  assert.equal((await f.runtime.messages(session.id)).filter(message => message.role === "assistant").length, 1);
  const next = f.controller();
  assert.equal((await next.resume(session.id, "owner")).id, session.id);
  const resumed = await f.read(session.id);
  assert.equal(resumed?.idleSuspension, undefined, "launch consumes the confirmation");
  await assert.rejects(next.confirmIdleSuspend(session.id, "owner", receipt));
  assert.deepEqual(await f.read(session.id), resumed);
  assert.deepEqual(await readFile(f.history(bound.native.sessionId)), history, "automatic wake cannot replay input");
  await next.forceStopManaged(session.id, "owner");
  const stopped = await f.read(session.id);
  assert.equal(stopped?.requiresExplicitResume, true);
  await assert.rejects(f.controller().resume(session.id, "owner"));
  assert.deepEqual(await f.read(session.id), stopped);
  await next.resume(session.id, "owner", { allowStopped: true });
  await next.stop(session.id);
  assert.equal((await f.read(session.id))?.requiresExplicitResume, true);
  await assert.rejects(f.controller().resume(session.id, "owner"));
  assert.deepEqual(await readFile(f.history(bound.native.sessionId)), history);
});

test("idle confirmation validates exact receipt scope and survives controller recreation", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  const receipt = await f.runtime.suspend(session.id, "owner"); assert.ok(receipt);
  const pending = await f.read(session.id), next = f.controller();
  await assert.rejects(next.resume(session.id, "owner"));
  for (const changed of [{ ...receipt, ownerId: "other" }, { ...receipt, sessionId: "other" },
    { ...receipt, generation: randomUUID() }, { ...receipt, receiptId: randomUUID() }]) {
    await assert.rejects(next.confirmIdleSuspend(session.id, "owner", changed));
    assert.deepEqual(await f.read(session.id), pending);
  }
  await assert.rejects(next.confirmIdleSuspend(session.id, "other", receipt));
  const wrongRoot = new ClaudeCodeManagedRuntime({ ...f.options, nativeConfigRoot: f.cwd,
    nativeOptions: { ...f.options.nativeOptions, env: { ...f.options.nativeOptions!.env, CLAUDE_CONFIG_DIR: f.cwd } } });
  await assert.rejects(wrongRoot.confirmIdleSuspend(session.id, "owner", receipt));
  assert.deepEqual(await f.read(session.id), pending);
  assert.equal(JSON.stringify(await next.listManagedSessions("owner")).includes(receipt.receiptId), false);
  await next.confirmIdleSuspend(session.id, "owner", receipt);
  const confirmed = await f.read(session.id);
  await next.confirmIdleSuspend(session.id, "owner", receipt);
  assert.deepEqual(await f.read(session.id), confirmed, "exact confirmation retry is a no-op");
  const restarted = f.controller();
  assert.equal((await restarted.resume(session.id, "owner")).id, session.id);
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
  await restarted.stop(session.id);
});

test("confirmed idle grant survives actual controller-process restart without carrying the receipt into resume", { timeout: 15_000 }, async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  const receipt = await f.runtime.suspend(session.id, "owner"); assert.ok(receipt);
  const runController = async (action: "confirm" | "resume") => {
    const child = fork(new URL("./fixtures/idle-controller.js", import.meta.url), [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(child, "exit"), message = once(child, "message");
    child.send({ options: f.options, id: session.id, action, ...(action === "confirm" ? { receipt } : {}) });
    const [result] = await message;
    assert.equal((await exited)[0], 0);
    assert.equal(result.ok, true); assert.equal(result.id, session.id);
    return result;
  };
  try {
    await runController("confirm");
    assert.equal((await f.read(session.id))?.idleSuspension?.confirmed, true);
    assert.equal((await runController("resume")).status, "idle");
    assert.equal((await f.runtime.getManagedSession(session.id, "owner"))?.state, "active");
    await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
    await f.runtime.stop(session.id);
  } finally { await f.runtime.forceStopManaged(session.id, "owner"); }
});

for (const forced of [false, true]) for (const acknowledged of [false, true]) {
  test(`Stop invalidates idle receipts without launching: forced=${forced}, acknowledged=${acknowledged}`, async t => {
    const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
    const receipt = await f.runtime.suspend(session.id, "owner"); assert.ok(receipt);
    if (acknowledged) await f.runtime.confirmIdleSuspend(session.id, "owner", receipt);
    if (forced) await f.runtime.forceStopManaged(session.id, "owner"); else await f.runtime.stop(session.id);
    const stopped = await f.read(session.id);
    assert.equal(stopped?.requiresExplicitResume, true); assert.equal(stopped?.idleSuspension, undefined);
    await assert.rejects(f.controller().confirmIdleSuspend(session.id, "owner", receipt));
    await assert.rejects(f.controller().resume(session.id, "owner"));
    assert.deepEqual(await f.read(session.id), stopped);
  });
}

for (const committed of [false, true]) test(`idle confirmation acknowledgement failure remains non-replaying: committed=${committed}`, async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  const receipt = await f.runtime.suspend(session.id, "owner"); assert.ok(receipt);
  const store = (f.runtime as unknown as { store: ClaudeCodeManagedStore }).store, lock = store.withSessionLock.bind(store);
  store.withSessionLock = (id, owner, operation, timeout) => lock(id, owner, lease => operation({ ...lease,
    update: async (...args) => {
      if (args[1].idleSuspension?.confirmed) {
        if (committed) await lease.update(...args);
        throw new Error("fixture confirmation acknowledgement failure");
      }
      return lease.update(...args);
    },
  }), timeout);
  try { await assert.rejects(f.runtime.confirmIdleSuspend(session.id, "owner", receipt)); }
  finally { store.withSessionLock = lock; }
  const next = f.controller();
  if (!committed) await assert.rejects(next.resume(session.id, "owner"));
  await next.confirmIdleSuspend(session.id, "owner", receipt);
  assert.equal((await next.resume(session.id, "owner")).id, session.id);
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
  await next.stop(session.id);
});

test("v5 idle suspension upgrades confirmation metadata without changing saved launch selections", async t => {
  const f = await fixture(t), store = (f.runtime as unknown as { store: ClaudeCodeManagedStore }).store;
  const create = store.create.bind(store);
  store.create = manifest => create({ ...manifest, version: 5 });
  try {
    const session = await f.runtime.startManaged({ cwd: f.cwd, skillIds: [] }, "owner");
    const before = (await f.read(session.id))!; assert.equal(before.version, 5);
    const receipt = await f.runtime.suspend(session.id, "owner"); assert.ok(receipt);
    const sleeping = (await f.read(session.id))!;
    assert.equal(sleeping.version, 6); assert.equal(sleeping.requiresExplicitResume, true);
    assert.deepEqual(sleeping.launchConfig, before.launchConfig); assert.deepEqual(sleeping.policy, before.policy);
    assert.deepEqual(sleeping.launchConfig.skillIds, []);
    await f.controller().confirmIdleSuspend(session.id, "owner", receipt);
    const next = f.controller(); assert.equal((await next.resume(session.id, "owner")).id, session.id);
    await next.stop(session.id);
  } finally { store.create = create; }
});

test("public managed facade forwards idle receipts and confirmation without injecting input", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  const facade = new ClaudeCodeAgentRuntime({ ...f.options.nativeOptions, managedRoot: f.state,
    workerExecutable: f.options.workerExecutable, managedTimeoutMs: f.options.timeoutMs });
  try {
    await facade.getManagedSession(session.id, "owner");
    const receipt = await facade.suspend(session.id, "owner"); assert.ok(receipt);
    await assert.rejects(facade.resume(session.id, "owner"));
    await facade.confirmIdleSuspend(session.id, "owner", receipt);
    assert.equal((await facade.resume(session.id, "owner")).id, session.id);
    await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
    await facade.stop(session.id);
  } finally { await facade.forceStopManaged(session.id, "owner"); }
});

test("public managed Stop routes to explicit Stop rather than idle suspension", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  const facade = new ClaudeCodeAgentRuntime({ ...f.options.nativeOptions, managedRoot: f.state,
    workerExecutable: f.options.workerExecutable, managedTimeoutMs: f.options.timeoutMs });
  assert.equal((await facade.getManagedSession(session.id, "owner"))?.state, "active");
  await facade.stop(session.id);
  assert.equal((await f.read(session.id))?.requiresExplicitResume, true);
  await assert.rejects(facade.resume(session.id, "owner"));
  assert.equal((await f.read(session.id))?.worker.state, "none");
});

test("force-stop during automatic resume preparation cannot be cleared by a stale caller", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  await f.runtime.send(session.id, "before suspension");
  await confirmedIdleSuspend(f.runtime, session.id);
  const next = f.controller();
  const internals = next as unknown as { preflight(...args: unknown[]): Promise<void>; ownedChildren: Map<string, ChildProcess> };
  const preflight = internals.preflight.bind(next);
  internals.preflight = async (...args) => { await preflight(...args); await f.runtime.forceStopManaged(session.id, "owner"); };
  await assert.rejects(next.resume(session.id, "owner"));
  assert.equal((await f.read(session.id))?.requiresExplicitResume, true);
  assert.equal((await f.read(session.id))?.worker.state, "none");
  assert.equal(internals.ownedChildren.size, 0, "no worker may launch after explicit Stop");
});

test("concurrent automatic resumes reconnect one worker without fencing the winner", { timeout: 15_000 }, async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
  await confirmedIdleSuspend(f.runtime, session.id);
  const first = f.controller(), second = f.controller();
  let release!: () => void, entered!: () => void, launches = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const prepared = new Promise<void>(resolve => { entered = resolve; });
  for (const controller of [first, second]) {
    const internals = controller as unknown as { launch(id: string): Promise<unknown> };
    const launch = internals.launch.bind(controller);
    internals.launch = async id => { launches++; if (controller === first) { entered(); await held; } return launch(id); };
  }
  try {
    const one = first.resume(session.id, "owner");
    await prepared;
    const two = second.resume(session.id, "owner");
    // Let a competing controller enter preparation before releasing the first.
    await delay(100); release();
    const results = await Promise.allSettled([one, two]);
    assert.deepEqual(results.map(result => result.status), ["fulfilled", "fulfilled"]);
    assert.equal(launches, 1);
    assert.equal((await f.read(session.id))?.requiresExplicitResume, false);
    assert.equal((await f.read(session.id))?.worker.state, "live");
    await first.stop(session.id);
  } finally { release(); }
});

for (const fails of [false, true]) test(`initial startup admission is isolated from automatic resume: fails=${fails}`, { timeout: 20_000 }, async t => {
  const f = await fixture(t), next = f.controller();
  const store = (f.runtime as unknown as { store: ClaudeCodeManagedStore }).store;
  const create = store.create.bind(store);
  let publish!: () => void, release!: () => void, id!: string;
  const published = new Promise<void>(resolve => { publish = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  store.create = async manifest => { await create(manifest); id = manifest.id; publish(); await held; };
  if (fails) (f.runtime as unknown as { launch(id: string): Promise<unknown> }).launch = async () => { throw new Error("fixture initial launch failure"); };
  const starting = Promise.allSettled([f.runtime.startManaged({ cwd: f.cwd }, "owner")]);
  try {
    await published;
    const waking = Promise.allSettled([next.resume(id, "owner")]);
    await delay(100); release();
    const [started] = await starting, [resumed] = await waking;
    assert.equal(started!.status, fails ? "rejected" : "fulfilled");
    assert.equal(resumed!.status, fails ? "rejected" : "fulfilled");
    assert.equal((next as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren.size, 0,
      "automatic resume must not launch or clean up the initial creator's worker");
    if (fails) assert.equal(await f.read(id), undefined);
    else {
      assert.equal((await f.read(id))?.worker.state, "live");
      assert.equal((await f.read(id))?.requiresExplicitResume, false);
      await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" }, "neither start nor reconnect may dispatch input");
      await f.runtime.stop(id);
    }
  } finally { release(); await starting; store.create = create; }
});

for (const phase of ["clear acknowledgement", "receipt acknowledgement", "lost receipt acknowledgement", "metadata lease return"] as const) {
  test(`timed-out idle suspension retains its fence after ${phase}`, { timeout: 15_000 }, async t => {
    const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner"), next = f.controller();
    const lock = f.store.withSessionLock.bind(f.store);
    let observe!: () => void, release!: () => void, faulted = false, admissionWrites = 0;
    const observed = new Promise<void>(resolve => { observe = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const stall = async () => { faulted = true; observe(); await held; };
    f.store.withSessionLock = async (id, owner, operation, timeout) => {
      let admitted = false;
      const result = await lock(id, owner, lease => operation({ ...lease,
        clearWorkerAfterExit: async (...args) => {
          const cleared = await lease.clearWorkerAfterExit(...args);
          if (!faulted && phase === "clear acknowledgement") await stall();
          return cleared;
        },
        update: async (...args) => {
          const current = await lease.update(...args);
          if (args[1].idleSuspension?.confirmed === false) {
            admitted = true; admissionWrites++;
            if (!faulted && (phase === "receipt acknowledgement" || phase === "lost receipt acknowledgement")) {
              await stall();
              if (phase === "lost receipt acknowledgement") throw new Error("fixture lost receipt acknowledgement");
            }
          }
          return current;
        },
      }), timeout);
      if (!faulted && admitted && phase === "metadata lease return") await stall();
      return result;
    };
    const suspending = Promise.allSettled([suspendClaudeCodeWorker(f.store, session.id, "owner", f.options.workerExecutable!, 500, { issueReceipt: true })]);
    try {
      await observed;
      const waking = Promise.allSettled([next.resume(session.id, "owner")]);
      await delay(550); release();
      const [suspended] = await suspending, [resumed] = await waking;
      assert.equal(suspended!.status, "rejected");
      assert.equal(resumed!.status, "rejected", "pending automatic wake cannot pass uncertain suspension");
      const current = (await f.read(session.id))!;
      assert.equal(current.worker.state, "none");
      assert.equal(current.requiresExplicitResume, true);
      if (phase === "clear acknowledgement") assert.equal(admissionWrites, 0, "expired proof cannot reopen admission");
      assert.equal((next as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren.size, 0);
      await assert.rejects(f.controller().resume(session.id, "owner"));
    } finally { release(); await suspending; f.store.withSessionLock = lock; }
  });
}

test("forced Stop remains independent of pending idle suspension and wins without a stale cleanup write", { timeout: 15_000 }, async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner"), next = f.controller();
  const quiesce = ClaudeCodeWorkerClient.prototype.requestQuiesceIdle;
  let observe!: () => void, release!: () => void;
  const observed = new Promise<void>(resolve => { observe = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = async function(...args) {
    try { await quiesce.apply(this, args); } finally { observe(); await held; }
  };
  const suspending = Promise.allSettled([f.runtime.suspend(session.id, "owner")]);
  try {
    await observed;
    await next.forceStopManaged(session.id, "owner");
    const stopped = (await f.read(session.id))!;
    assert.equal(stopped.worker.state, "none"); assert.equal(stopped.requiresExplicitResume, true);
    release();
    assert.equal((await suspending)[0]!.status, "rejected");
    assert.deepEqual(await f.read(session.id), stopped);
    await assert.rejects(next.resume(session.id, "owner"));
  } finally { release(); await suspending; ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = quiesce; }
});

test("idle suspension includes mutex waiting in its deadline without quiescing after expiry", async t => {
  const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner"), before = await f.read(session.id);
  let entered!: () => void, release!: () => void;
  const observed = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const holder = f.store.withResumeLock(session.id, "owner", async () => { entered(); await held; }, 1_000);
  try {
    await observed;
    await assert.rejects(suspendClaudeCodeWorker(f.store, session.id, "owner", f.options.workerExecutable!, 40, { issueReceipt: true }));
    assert.deepEqual(await f.read(session.id), before);
  } finally { release(); await holder; }
  assert.equal(await f.runtime.status(session.id), "idle");
  await f.runtime.stop(session.id);
});

for (const failure of ["cleanup lock timeout", "cleanup write failure"] as const) {
  test(`unconfirmed suspension blocks automatic wake despite ${failure}`, { timeout: 15_000 }, async t => {
    const f = await fixture(t), session = await f.runtime.startManaged({ cwd: f.cwd }, "owner");
    const lock = f.store.withSessionLock.bind(f.store), contender = new ClaudeCodeManagedStore(f.state);
    let lost = false, blocked = false, cleanupFailures = 0, release!: () => void;
    let holding: Promise<unknown> | undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.store.withSessionLock = async (id, owner, operation, timeout) => {
      try {
        return await lock(id, owner, lease => operation({ ...lease, update: async (...args) => {
          if (lost && args[1].requiresExplicitResume === true && failure === "cleanup write failure") {
            cleanupFailures++; throw Object.assign(new Error("fixture cleanup write failure"), { code: "EIO" });
          }
          const updated = await lease.update(...args);
          if (!lost && args[1].idleSuspension?.confirmed === false) {
            lost = true; throw new Error("fixture lost suspension receipt acknowledgement");
          }
          return updated;
        } }), timeout);
      } catch (error) {
        if (lost && !blocked && failure === "cleanup lock timeout") {
          blocked = true;
          let entered!: () => void;
          const ready = new Promise<void>(resolve => { entered = resolve; });
          holding = contender.withSessionLock(id, owner, async () => { entered(); await held; });
          await ready;
        } else if (blocked) cleanupFailures++;
        throw error;
      }
    };
    try {
      await assert.rejects(suspendClaudeCodeWorker(f.store, session.id, "owner", f.options.workerExecutable!, 1_000, { issueReceipt: true }));
      // Caller best-effort cleanup is deliberately denied as well. Safety must
      // come from absence of confirmation, not from this cleanup succeeding.
      await assert.rejects(recoverClaudeCodeWorker(f.store, session.id, "owner"));
      release(); await holding;
      assert.equal(cleanupFailures, 1, "the cleanup failure must actually be exercised");
      f.store.withSessionLock = lock;
      const next = f.controller();
      await assert.rejects(next.resume(session.id, "owner"), "failed cleanup must not authorize a fresh controller's wake");
      assert.equal((next as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren.size, 0);
    } finally { release(); await holding; f.store.withSessionLock = lock; }
  });
}

for (const cleanupFails of [false, true]) test(`unconfirmed creation after publication blocks automatic resume: cleanupFails=${cleanupFails}`, async t => {
  const f = await fixture(t), store = (f.runtime as unknown as { store: ClaudeCodeManagedStore }).store;
  const create = store.create.bind(store), lock = store.withSessionLock.bind(store);
  let id!: string, published = false, cleanupFailures = 0;
  store.create = async manifest => { await create(manifest); id = manifest.id; published = true; throw new Error("fixture creation return lost after publication"); };
  store.withSessionLock = (session, owner, operation, timeout) => lock(session, owner, lease => operation({ ...lease,
    removeSession: async (...args) => {
      if (published && cleanupFails) { cleanupFailures++; throw Object.assign(new Error("fixture creation cleanup write failure"), { code: "EIO" }); }
      return lease.removeSession(...args);
    },
  }), timeout);
  try {
    await assert.rejects(f.runtime.startManaged({ cwd: f.cwd }, "owner"));
    assert.ok(published);
    assert.equal(cleanupFailures, cleanupFails ? 1 : 0);
    if (cleanupFails) {
      assert.equal((await f.read(id))?.requiresExplicitResume, false, "even an unset legacy fence is not positive admission");
      assert.equal((await f.read(id))?.idleSuspension, undefined);
    }
    const next = f.controller();
    await assert.rejects(next.resume(id, "owner"), "an unconfirmed creation cannot become an automatic cold launch");
    assert.equal((next as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren.size, 0);
  } finally { store.create = create; store.withSessionLock = lock; }
});

test("startup allowances include shutdown and transport without extending the native budget", () => {
  const defaults = claudeCodeStartupAllowances();
  assert.ok(defaults.startTurnMs > 30_000 + 10_000);
  assert.ok(defaults.resumeMs > defaults.readinessMs);
  assert.equal(claudeCodeStartupAllowances({ startupTimeoutMs: 100, shutdownTimeoutMs: 50 }).startTurnMs, 10_350);
});

for (const expires of [false, true]) test(`cold image and explicit skills include all preparation in the acknowledgement allowance: expires=${expires}`, async t => {
  const f = await fixture(t, { MINU_PERSIST_INIT_DELAY_MS: "350", MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS,
    MINU_CLAUDE_FIXTURE_MODELS: MODELS });
  const startupMs = expires ? 600 : 1500;
  f.options.nativeOptions!.startupTimeoutMs = startupMs;
  const log = join(f.root, "user-input"), probes = join(f.root, "probes");
  Object.assign(f.options.nativeOptions!.env!, { MINU_CLAUDE_FIXTURE_USER_LOG: log, MINU_CLAUDE_FIXTURE_PROBE: probes });
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd, skillIds: ["review"] }, "owner");
  assert.ok(runtime.operationTimeouts.startTurnMs >= 2 * startupMs + 3 * f.options.nativeOptions!.shutdownTimeoutMs! + 10_000,
    "allowance includes image discovery, skill/native startup, verified exits and transport");
  const images = [{ type: "image" as const, mimeType: "image/png" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }];
  let turn = await runtime.startTurn(session.id, "image-one", "one image input", images);
  assert.equal((await readFile(probes, "utf8")).trim().split("\n").length, 3,
    "preflight, cold image capability, and skill discovery each ran");
  if (expires) {
    assert.equal(turn.status, "failed");
    await delay(500);
    await assert.rejects(readFile(log), { code: "ENOENT" });
  } else {
    turn = (await until(() => runtime.turn(session.id, "image-one"), value => value?.status === "completed"))!;
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
  }
  assert.deepEqual(await runtime.startTurn(session.id, "image-one", "one image input", images), turn);
  await runtime.forceStopManaged(session.id, "owner");
  assert.equal((await f.read(session.id))!.worker.state, "none");
});

test("skill discovery and native initialization share one startup budget with no late dispatch", async t => {
  const f = await fixture(t, { MINU_PERSIST_INIT_DELAY_MS: "350", MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  f.options.nativeOptions!.startupTimeoutMs = 600;
  const log = join(f.root, "user-input");
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_USER_LOG = log;
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd, skillIds: ["review"] }, "owner");
  const turn = await runtime.startTurn(session.id, "one", "must never dispatch");
  assert.equal(turn.status, "failed");
  await delay(500);
  await assert.rejects(readFile(log), { code: "ENOENT" });
  assert.deepEqual(await runtime.startTurn(session.id, "one", "must never dispatch"), turn);
  await runtime.forceStopManaged(session.id, "owner");
  const state = (await f.read(session.id))!;
  assert.equal(state.native.state, "creating");
  assert.equal(state.lastDispatch.state, "none");
  assert.equal(state.worker.state, "none");
  await assert.rejects(runtime.resume(session.id, "owner", { allowStopped: true }));
});

test("slow skill preparation, lost acknowledgement and same-session resume never duplicate input", async t => {
  const f = await fixture(t, { MINU_PERSIST_INIT_DELAY_MS: "350", MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  f.options.nativeOptions!.startupTimeoutMs = 2_000;
  f.options.timeoutMs = 100; // Readiness must cover native reopen, not just the short supervision setting.
  const log = join(f.root, "user-input");
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_USER_LOG = log;
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd, skillIds: ["review"] }, "owner");
  const live = (await f.read(session.id))!;
  assert.equal(live.worker.state, "live");
  if (live.worker.state !== "live") return;
  const impatient = new ClaudeCodeWorkerClient(live.worker.registration, 40);
  await assert.rejects(impatient.startTurn("one", "exactly once"));
  const turn = await until(() => runtime.turn(session.id, "one"), value => value?.status === "completed");
  assert.deepEqual(await runtime.startTurn(session.id, "one", "exactly once"), turn);
  await assert.rejects(runtime.startTurn(session.id, "one", "different"));
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
  const bound = (await f.read(session.id))!.native;
  await runtime.forceStopManaged(session.id, "owner");
  await runtime.resume(session.id, "owner", { allowStopped: true });
  assert.deepEqual((await f.read(session.id))!.native, bound);
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
  await runtime.forceStopManaged(session.id, "owner");
});

test("first input permits healthy lazy native initialization beyond short status deadlines", async t => {
  const f = await fixture(t, { MINU_PERSIST_INIT_DELAY_MS: "2_300" });
  f.options.nativeOptions!.startupTimeoutMs = 4_000;
  const runtime = f.controller(), session = await runtime.start({ cwd: f.cwd });
  await runtime.send(session.id, "delayed healthy startup");
  assert.equal(await runtime.status(session.id), "idle"); await runtime.stop(session.id);
});

test("a busy dispatch cannot be stopped normally; after an interrupted or failed turn stop and resume work once idle", async t => {
  const f = await fixture(t), session = await f.runtime.start({ cwd: f.cwd });
  await f.runtime.startTurn(session.id, "busy", "hold"); const busy = await f.read(session.id);
  await assert.rejects(f.runtime.stop(session.id)); assert.deepEqual(await f.read(session.id), busy, "a working session is still refused");
  assert.equal(await f.runtime.status(session.id), "working"); await f.runtime.interrupt(session.id);
  await until(() => f.runtime.turn(session.id, "busy"), value => value?.status === "interrupted");
  assert.equal(await f.runtime.status(session.id), "idle");
  // The MVP refused here (only a completed last dispatch was stoppable). Now an idle session stops cleanly.
  await f.runtime.stop(session.id);
  const stopped = (await f.read(session.id))!;
  assert.equal(stopped.worker.state, "none"); assert.equal(stopped.requiresExplicitResume, true);
  assert.equal(stopped.lastDispatch.state, "settled"); if (stopped.lastDispatch.state === "settled") assert.equal(stopped.lastDispatch.outcome, "interrupted");
  const next = f.controller(); await next.resume(session.id, "owner", { allowStopped: true });
  await next.startTurn(session.id, "failing", "fail");
  await until(() => next.turn(session.id, "failing"), value => value?.status === "failed");
  await next.stop(session.id);
  const failed = (await f.read(session.id))!; assert.equal(failed.worker.state, "none");
  if (failed.lastDispatch.state === "settled") assert.equal(failed.lastDispatch.outcome, "failed");
  const again = f.controller(); await again.resume(session.id, "owner", { allowStopped: true });
  await again.send(session.id, "clean completion"); await again.stop(session.id);
  assert.equal((await f.read(session.id))!.worker.state, "none");
});

test("committed native success with missing final materialization never grants clear/resume or replacement", async t => {
  const f = await fixture(t, { MINU_PERSIST_DROP_FINAL: "1" }), session = await f.runtime.start({ cwd: f.cwd });
  await f.runtime.send(session.id, "not fully persisted"); const before = (await f.read(session.id))!;
  assert.equal(before.lastDispatch.state, "settled"); await assert.rejects(f.runtime.stop(session.id));
  // The MVP left the manifest unchanged here, i.e. a DEAD worker recorded as live. History is judged only after proven absence
  // and the worker is gone either way, so it is now fenced and cleared; only resume stays refused (history is ineligible).
  const after = (await f.read(session.id))!;
  assert.equal(after.worker.state, "none"); assert.equal(after.requiresExplicitResume, true); assert.notEqual(after.generation, before.generation);
  assert.deepEqual(after.native, before.native); assert.deepEqual(after.lastDispatch, before.lastDispatch);
  assert.equal((await f.runtime.getManagedSession(session.id, "owner"))?.state, "suspended");
  await assert.rejects(f.controller().resume(session.id, "owner", { allowStopped: true }));
  assert.deepEqual(await f.read(session.id), after);
});

for (const action of ["stop", "suspend", "resume"]) test(`hidden uncompleted input plus snapshot cannot grant ${action} or mutate its checkpoint`, async t => {
  const f = await fixture(t), session = await f.runtime.start({ cwd: f.cwd });
  await f.runtime.send(session.id, "completed input");
  if (action === "resume") await f.runtime.stop(session.id);
  const before = (await f.read(session.id))!; assert.equal(before.native.state, "bound");
  if (before.native.state !== "bound") return;
  const path = f.history(before.native.sessionId), rows = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const parent = rows.filter(row => ["user", "assistant", "attachment"].includes(row.type)).at(-1);
  const hidden = { ...parent, type: "user", uuid: randomUUID(), parentUuid: parent.uuid, isMeta: true,
    message: { role: "user", content: "PRIVATE_UNCOMPLETED_TAIL" } };
  const snapshot: Record<string, any> = { ...hidden, type: "attachment", uuid: randomUUID(), parentUuid: hidden.uuid, attachment: { type: "prompt_snapshot" } };
  delete snapshot.message;
  rows.push(hidden, snapshot, { type: "last-prompt", sessionId: before.native.sessionId, leafUuid: snapshot.uuid });
  await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const bytes = await readFile(path), next = f.controller();
  await assert.rejects(action === "stop" ? f.runtime.stop(session.id) : action === "suspend"
    ? f.runtime.suspend(session.id, "owner") : next.resume(session.id, "owner", { allowStopped: true }));
  // A refused stop still ends the (proven-absent) worker: fenced and cleared, binding and dispatch untouched. A refused resume changes nothing.
  const after = (await f.read(session.id))!;
  if (action !== "resume") {
    assert.equal(after.worker.state, "none"); assert.equal(after.requiresExplicitResume, true);
    assert.deepEqual(after.native, before.native); assert.deepEqual(after.lastDispatch, before.lastDispatch);
    assert.equal((await f.runtime.getManagedSession(session.id, "owner"))?.state, "suspended");
  } else assert.deepEqual(after, before);
  assert.deepEqual(await readFile(path), bytes);
  await assert.rejects(next.resume(session.id, "owner", { allowStopped: true })); assert.deepEqual(await f.read(session.id), after);
  assert.equal((next as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren.size, 0, "rejection must not launch replacement");
});

test("transient group-probe EPERM waits for genuine absence without replaying quiesce or clearing early", { timeout: 10_000 }, async t => {
  const f = await fixture(t), session = await f.runtime.start({ cwd: f.cwd }), before = (await f.read(session.id))!;
  assert.equal(before.worker.state, "live"); if (before.worker.state !== "live") return;
  const group = before.worker.registration.pid;
  assert.equal(before.worker.registration.processGroupId, group);
  const kill = process.kill, quiesce = ClaudeCodeWorkerClient.prototype.requestQuiesceIdle;
  let allowProof = false, absenceProofs = 0, requests = 0, settled = false, observed!: () => void;
  const probe = new Promise<void>(resolve => { observed = resolve; });
  process.kill = (pid, signal) => {
    if (pid === -group && signal === 0) {
      if (!allowProof) { observed(); throw Object.assign(new Error("Unproven process group"), { code: "EPERM" }); }
      try { return kill(pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") absenceProofs++; throw error; }
    }
    return kill(pid, signal);
  };
  ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = async function(...args) { requests++; return quiesce.apply(this, args); };
  const stopping = f.runtime.stop(session.id).then(() => true, () => false).finally(() => { settled = true; });
  try {
    await probe;
    assert.deepEqual(await f.read(session.id), before, "EPERM must not grant any metadata mutation");
    assert.equal(settled, false, "Unproven absence should remain pending within the deadline");
    allowProof = true;
    assert.equal(await stopping, true);
    const stopped = (await f.read(session.id))!;
    assert.equal(stopped.worker.state, "none"); assert.equal(stopped.requiresExplicitResume, true);
    assert.deepEqual(stopped.native, before.native); assert.deepEqual(stopped.lastDispatch, before.lastDispatch);
    assert.notEqual(stopped.generation, before.generation);
    assert.ok(absenceProofs >= 3, "Fresh ESRCH is required outside and twice inside final admission");
    assert.equal(requests, 1, "Waiting for proof must not replay stop");
  } finally {
    allowProof = true; process.kill = kill; ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = quiesce;
    await stopping;
  }
});

for (const code of ["EPERM", "EIO"]) test(`persistent group-probe ${code} cannot clear metadata or grant resume`, { timeout: 10_000 }, async t => {
  const f = await fixture(t), session = await f.runtime.start({ cwd: f.cwd }), before = (await f.read(session.id))!;
  assert.equal(before.worker.state, "live"); if (before.worker.state !== "live") return;
  const group = before.worker.registration.pid, kill = process.kill;
  assert.equal(before.worker.registration.processGroupId, group);
  const quiesce = ClaudeCodeWorkerClient.prototype.requestQuiesceIdle; let probes = 0, requests = 0;
  process.kill = (pid, signal) => {
    if (pid === -group && signal === 0) { probes++; throw Object.assign(new Error("Unproven process group"), { code }); }
    return kill(pid, signal);
  };
  ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = async function(...args) { requests++; return quiesce.apply(this, args); };
  try {
    await assert.rejects(suspendClaudeCodeWorker(f.store, session.id, "owner", f.options.workerExecutable!, 2_000));
    assert.deepEqual(await f.read(session.id), before);
    assert.equal(requests, 1); assert.ok(probes >= (code === "EPERM" ? 2 : 1));
    await assert.rejects(f.controller().resume(session.id, "owner", { allowStopped: true }));
    assert.deepEqual(await f.read(session.id), before);
  } finally { process.kill = kill; ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = quiesce; }
});

test("late clear confirmation preserves the actual committed checkpoint but cannot report deadline success", async t => {
  const f = await fixture(t), session = await f.runtime.start({ cwd: f.cwd });
  const lock = f.store.withSessionLock.bind(f.store); let clears = 0, committed: Awaited<ReturnType<typeof f.read>>;
  f.store.withSessionLock = (id, owner, operation, timeout) => lock(id, owner, lease => operation({ ...lease,
    clearWorkerAfterExit: async (...args) => {
      clears++; committed = await lease.clearWorkerAfterExit(...args);
      const end = performance.now() + 1_200; while (performance.now() < end) { /* Scoped timer-starvation fault after real commit. */ }
      return committed;
    },
  }), timeout);
  try { await assert.rejects(suspendClaudeCodeWorker(f.store, session.id, "owner", f.options.workerExecutable!, 1_000)); }
  finally { f.store.withSessionLock = lock; }
  assert.equal(clears, 1); assert.ok(committed); assert.equal(committed.worker.state, "none");
  assert.equal(committed.requiresExplicitResume, true); assert.deepEqual(await f.read(session.id), committed);
});

test("generation/human fence after quiesce wins over physical absence; exact changed state is never rebased", async t => {
  const f = await fixture(t), session = await f.runtime.start({ cwd: f.cwd }); await f.runtime.send(session.id, "completed");
  const original = ClaudeCodeWorkerClient.prototype.requestQuiesceIdle; let changed: unknown;
  ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = async function(...args) {
    await original.apply(this, args);
    await f.store.withSessionLock(session.id, "owner", async lease => {
      changed = await lease.update((await f.read(session.id))!.revision, { generation: randomUUID(), requiresExplicitResume: true });
    });
  };
  try { await assert.rejects(f.runtime.stop(session.id)); } finally { ClaudeCodeWorkerClient.prototype.requestQuiesceIdle = original; }
  assert.ok(changed); assert.deepEqual(await f.read(session.id), changed);
  await assert.rejects(f.runtime.resume(session.id, "owner", { allowStopped: true })); assert.deepEqual(await f.read(session.id), changed);
});

test("bundled native managed stop/resume preserves materialized history without replay (two local requests)", { timeout: 45_000 }, async t => {
  const f = await fixture(t), provider = await nativeHistoryProvider(2, true); f.preserve();
  t.after(() => provider.close());
  f.options.nativeOptions!.executable = "bundled";
  Object.assign(f.options.nativeOptions!.env!, { ANTHROPIC_BASE_URL: provider.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", NO_PROXY: "127.0.0.1,localhost" });
  Object.assign(f.options.nativeOptions!, { startupTimeoutMs: 10_000, controlTimeoutMs: 5_000, shutdownTimeoutMs: 5_000 });
  f.options.timeoutMs = 15_000;
  const runtime = f.controller(), session = await runtime.start({ cwd: f.cwd });
  await runtime.send(session.id, "native before app restart"); assert.equal(provider.calls(), 1);
  assert.doesNotMatch(JSON.stringify(await runtime.messages(session.id)), /PRIVATE_SYNTHETIC_REASONING/);
  await runtime.stop(session.id);
  const stopped = (await f.read(session.id))!; assert.equal(stopped.native.state, "bound"); if (stopped.native.state !== "bound") return;
  const bytes = await readFile(f.history(stopped.native.sessionId));
  const next = f.controller(); await next.resume(session.id, "owner", { allowStopped: true });
  assert.equal(provider.calls(), 1, "initialization must not replay a prior prompt");
  assert.ok(bytes.length > 0);
  assert.deepEqual((await next.messages(session.id)).map(m => [m.role, m.content]), [["user", "native before app restart"], ["assistant", "history reply 1"]]);
  await next.send(session.id, "native after explicit resume"); assert.equal(provider.calls(), 2);
  await next.stop(session.id); assert.deepEqual((await f.read(session.id))!.native, stopped.native);
  assert.deepEqual((await next.messages(session.id)).filter(m => m.role === "assistant").map(m => m.content), ["history reply 1", "history reply 2"]);
});

test("bundled native confirmed idle wake preserves history and never replays the model request", { timeout: 45_000 }, async t => {
  const f = await fixture(t), provider = await nativeHistoryProvider(1, true);
  t.after(() => provider.close());
  f.options.nativeOptions!.executable = "bundled";
  Object.assign(f.options.nativeOptions!.env!, { ANTHROPIC_BASE_URL: provider.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", NO_PROXY: "127.0.0.1,localhost" });
  Object.assign(f.options.nativeOptions!, { startupTimeoutMs: 10_000, controlTimeoutMs: 5_000, shutdownTimeoutMs: 5_000 });
  f.options.timeoutMs = 15_000;
  const runtime = f.controller(), session = await runtime.start({ cwd: f.cwd });
  await runtime.send(session.id, "native before confirmed idle sleep");
  assert.equal(provider.calls(), 1);
  const receipt = await runtime.suspend(session.id, "owner"); assert.ok(receipt);
  const sleeping = (await f.read(session.id))!;
  assert.equal(sleeping.native.state, "bound"); if (sleeping.native.state !== "bound") return;
  const history = await readFile(f.history(sleeping.native.sessionId));
  const restarted = f.controller();
  await assert.rejects(restarted.resume(session.id, "owner"));
  await restarted.confirmIdleSuspend(session.id, "owner", receipt);
  assert.equal((await restarted.resume(session.id, "owner")).id, session.id);
  assert.equal(provider.calls(), 1);
  assert.deepEqual(await readFile(f.history(sleeping.native.sessionId)), history);
  assert.deepEqual((await restarted.messages(session.id)).filter(message => message.role === "assistant").map(message => message.content), ["history reply 1"]);
  await restarted.stop(session.id);
});

test("owner/config/input preflight and inventory stay private and do not start or resume anything", async t => {
  const f = await fixture(t);
  assert.throws(() => new ClaudeCodeManagedRuntime({ ...f.options, storeRoot: undefined as any }));
  await assert.rejects(f.runtime.startManaged({ cwd: f.cwd }, "wrong-owner"));
  await assert.rejects(f.runtime.start({ cwd: f.cwd, model: { provider: "x", id: "x" } }));
  const file = join(f.cwd, "file"); await writeFile(file, "fixture"); await assert.rejects(f.runtime.start({ cwd: file }));
  assert.deepEqual(await f.runtime.listManagedSessions("owner"), []);
  assert.equal(await f.runtime.getManagedSession("absent", "owner"), undefined);
  const session = await f.runtime.start({ cwd: f.cwd }), before = await f.read(session.id);
  await assert.rejects(f.runtime.startTurn(session.id, "image", "x", [{ type: "image", mimeType: "image/png", data: "AA==" }] as any));
  await assert.rejects(f.runtime.startTurn(session.id, "invalid-unicode", "\ud800"));
  await assert.rejects(f.runtime.resume(session.id, "wrong-owner")); await assert.rejects(f.runtime.suspend(session.id, "wrong-owner"));
  const abort = new AbortController(); abort.abort(new Error("PRIVATE_CANCEL_REASON"));
  await assert.rejects(f.runtime.listManagedSessions("owner", { signal: abort.signal }), error => !String(error).includes("PRIVATE_"));
  assert.deepEqual(await f.read(session.id), before); await f.runtime.stop(session.id);
  const stopped = await f.read(session.id), otherRoot = join(f.root, "other-native"); await mkdir(otherRoot, { mode: 0o700 });
  const mismatched = new ClaudeCodeManagedRuntime({ ...f.options, nativeConfigRoot: otherRoot, nativeOptions: {
    ...f.options.nativeOptions!, env: { ...f.options.nativeOptions!.env, CLAUDE_CONFIG_DIR: otherRoot },
  } });
  await assert.rejects(mismatched.resume(session.id, "owner", { allowStopped: true })); assert.deepEqual(await f.read(session.id), stopped);
  for (const patch of [{ startupTimeoutMs: 0 }, { turnRetentionLimit: 1_001 }, { eventBufferLimit: 4_097 }, { executable: join(f.root, "missing-native") }]) {
    const invalid = new ClaudeCodeManagedRuntime({ ...f.options, nativeOptions: { ...f.options.nativeOptions!, ...patch } });
    await assert.rejects(invalid.resume(session.id, "owner", { allowStopped: true }));
    assert.deepEqual(await f.read(session.id), stopped, "configuration errors must not clear the explicit-resume fence");
  }
  await f.runtime.resume(session.id, "owner", { allowStopped: true }); await f.runtime.stop(session.id);
});

test("provider auth failure keeps the session and receipt, redacts diagnostics and permits only new explicit work", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_USER_LOG: "" });
  const log = join(f.root, "auth-inputs"); f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_USER_LOG = log;
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd }, "owner");
  await runtime.startTurn(session.id, "original", "expired-auth");
  const failed = (await until(() => runtime.turn(session.id, "original"), turn => turn?.status !== "running"))!;
  assert.equal(failed.status, "failed"); assert.equal(failed.failureCode, "authentication_required"); assert.match(failed.error!, /`claude`/);
  assert.doesNotMatch(JSON.stringify([failed, await runtime.messages(session.id)]), /PRIVATE_/);
  const before = (await f.read(session.id))!;
  const reconnected = f.controller(); await reconnected.resume(session.id, "owner");
  await reconnected.startTurn(session.id, "original", "expired-auth");
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
  await reconnected.startTurn(session.id, "network", "network-error");
  const network = (await until(() => reconnected.turn(session.id, "network"), turn => turn?.status !== "running"))!;
  assert.equal(network.status, "failed"); assert.equal(network.failureCode, undefined); assert.doesNotMatch(network.error!, /PRIVATE_/);
  await reconnected.startTurn(session.id, "new", "401 /login is ordinary quoted text");
  const next = (await until(() => reconnected.turn(session.id, "new"), turn => turn?.status !== "running"))!;
  assert.equal(next.status, "completed"); assert.equal(next.failureCode, undefined);
  const after = (await f.read(session.id))!;
  assert.deepEqual(after.native, before.native); assert.equal(after.generation, before.generation);
});

test("auth observation does not interrupt an accepted native retry or poison its later success", async t => {
  const f = await fixture(t), release = join(f.root, "auth-release");
  f.options.nativeOptions!.env!.MINU_CLAUDE_AUTH_RELEASE = release;
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd }, "owner");
  await runtime.startTurn(session.id, "retrying", "auth-retry");
  await delay(50);
  const pending = (await runtime.turn(session.id, "retrying"))!;
  assert.equal(pending.status, "running"); assert.equal(pending.failureCode, undefined);
  await writeFile(release, "signed-in");
  const completed = (await until(() => runtime.turn(session.id, "retrying"), turn => turn?.status !== "running"))!;
  assert.equal(completed.status, "completed"); assert.equal(completed.failureCode, undefined);
});

for (const latest of ["assistant", "retry", "reply"]) test(`earlier auth failure does not classify a later network failure (${latest})`, async t => {
  const f = await fixture(t), release = join(f.root, "auth-release"), log = join(f.root, "auth-inputs");
  Object.assign(f.options.nativeOptions!.env!, { MINU_CLAUDE_AUTH_RELEASE: release, MINU_CLAUDE_FIXTURE_USER_LOG: log });
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd }, "owner");
  const input = `auth-then-network-${latest}`;
  await runtime.startTurn(session.id, "retrying", input);
  await delay(50);
  const pending = (await runtime.turn(session.id, "retrying"))!;
  assert.equal(pending.status, "running"); assert.equal(pending.failureCode, undefined);
  const before = (await f.read(session.id))!;
  await writeFile(release, "signed-in");
  const failed = (await until(() => runtime.turn(session.id, "retrying"), turn => turn?.status !== "running"))!;
  assert.equal(failed.status, "failed"); assert.equal(failed.failureCode, undefined);
  assert.equal(failed.error, "Claude Code turn failed"); assert.equal(failed.response, undefined);
  assert.doesNotMatch(JSON.stringify([failed, await runtime.messages(session.id)]), /PRIVATE_/);
  const reconnected = f.controller(); await reconnected.resume(session.id, "owner");
  assert.deepEqual(await reconnected.startTurn(session.id, "retrying", input), failed);
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1, "native retries and receipt recovery never redispatch input");
  await reconnected.startTurn(session.id, "new", "New explicit work");
  assert.equal((await until(() => reconnected.turn(session.id, "new"), turn => turn?.status !== "running"))?.status, "completed");
  const after = (await f.read(session.id))!;
  assert.deepEqual(after.native, before.native); assert.equal(after.generation, before.generation);
});

test("auth preflight: unauthenticated native login throws the specific error before any session exists", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_ACCOUNT: "none", MINU_CLAUDE_FIXTURE_PROBE: "" });
  const probes = join(f.root, "probes"); f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_PROBE = probes;
  const runtime = f.controller();
  const error = await runtime.startManaged({ cwd: f.cwd }, "owner").then(() => undefined, caught => caught);
  assert.equal(error?.name, "ClaudeCodeAuthRequiredError");
  assert.equal(error.message, "Claude Code is not logged in; run `claude` to sign in");
  assert.deepEqual(await runtime.listManagedSessions("owner"), [], "no manifest is created");
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" }, "no session was started");
  const pid = Number((await readFile(probes, "utf8")).trim());
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the probe process exited before the error surfaced");
  // Every other failure stays generic (never the auth error).
  const other = await runtime.startManaged({ cwd: f.cwd }, "wrong-owner").then(() => undefined, caught => caught);
  assert.equal(other?.name, "Error"); assert.match(other.message, /unavailable/);
});

test("setup preflight: an unsupported version or missing executable keeps its name from capabilities and start, before any session", async t => {
  const old = await fixture(t, { MINU_CLAUDE_FIXTURE_VERSION: "2.0.5" });
  const oldRuntime = old.controller();
  for (const attempt of [() => oldRuntime.capabilities({ cwd: old.cwd }), () => oldRuntime.startManaged({ cwd: old.cwd }, "owner")]) {
    const error = await attempt().then(() => undefined, caught => caught);
    assert.equal(error?.name, "ClaudeCodeUnsupportedVersionError");
    assert.equal(error.message, "This Claude Code version is not supported; update `claude`");
  }
  assert.deepEqual(await oldRuntime.listManagedSessions("owner"), [], "no manifest is created");
  const f = await fixture(t);
  f.options.nativeOptions!.executable = join(f.root, "missing-native");
  const missing = f.controller();
  const error = await missing.startManaged({ cwd: f.cwd }, "owner").then(() => undefined, caught => caught);
  assert.equal(error?.name, "ClaudeCodeNotInstalledError"); assert.equal(error.message.includes(f.root), false);
  assert.deepEqual(await missing.listManagedSessions("owner"), []);
});

test("auth preflight: a logged-in probe sends no input, persists nothing and exits before the session starts", async t => {
  const f = await fixture(t); const probes = join(f.root, "probes"); f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_PROBE = probes;
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd }, "owner");
  const pid = Number((await readFile(probes, "utf8")).trim());
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
  assert.equal((await f.read(session.id))!.native.state, "pending");
  await assert.rejects(readFile(join(f.native, "projects")), { code: "ENOENT" }, "no transcript or project directory was created");
  await runtime.destroy(session.id, "owner");
});

test("native config root: default resolution like Claude Code, world-readable accepted, never created or modified", async t => {
  const f = await fixture(t);
  await chmod(f.native, 0o755);
  // No explicit root: resolved from the effective environment ($CLAUDE_CONFIG_DIR override), exactly as Claude Code does.
  delete f.options.nativeConfigRoot;
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd }, "owner");
  assert.equal((await f.read(session.id))!.policy.nativeConfigRoot, f.native);
  assert.equal((await stat(f.native)).mode & 0o777, 0o755, "never chmodded");
  await runtime.send(session.id, "hello native root"); await runtime.stop(session.id);
  assert.equal((await stat(f.native)).mode & 0o777, 0o755);
  // ~/.claude fallback uses HOME and is realpath'd; a missing root is refused and never created.
  const home = join(f.root, "home"); await mkdir(home, { mode: 0o700 });
  const env = { ...f.options.nativeOptions!.env!, HOME: home }; delete (env as Record<string, string | undefined>).CLAUDE_CONFIG_DIR;
  const homeless = new ClaudeCodeManagedRuntime({ ...f.options, nativeConfigRoot: undefined, nativeOptions: { ...f.options.nativeOptions, env } });
  await assert.rejects(homeless.startManaged({ cwd: f.cwd }, "owner"));
  await assert.rejects(stat(join(home, ".claude")), { code: "ENOENT" });
  // A symlinked root resolves to its real directory, which is what is recorded.
  await symlink(f.native, join(home, ".claude"));
  const linked = new ClaudeCodeManagedRuntime({ ...f.options, nativeConfigRoot: undefined, nativeOptions: { ...f.options.nativeOptions, env } });
  const second = await linked.startManaged({ cwd: f.cwd }, "owner");
  assert.equal((await f.read(second.id))!.policy.nativeConfigRoot, f.native);
  await linked.destroy(second.id, "owner");
  // Remaining refusals: a relative explicit root and a file.
  for (const nativeConfigRoot of ["relative/root", `${f.root}/workspace/../native`]) {
    assert.throws(() => new ClaudeCodeManagedRuntime({ ...f.options, nativeConfigRoot }));
  }
  const file = join(f.root, "not-a-dir"); await writeFile(file, "x");
  const filed = new ClaudeCodeManagedRuntime({ ...f.options, nativeConfigRoot: file, nativeOptions: { ...f.options.nativeOptions, env: { ...env, CLAUDE_CONFIG_DIR: file } } });
  await assert.rejects(filed.startManaged({ cwd: f.cwd }, "owner"));
});

test("worker environment inherits the process environment with overrides; forbidden keys are refused as overrides", async t => {
  const f = await fixture(t);
  for (const key of ["NODE_OPTIONS", "NODE_PATH", "CLAUDE_CODE_PROJECT_DIR_NAME", "CLAUDE_CODE_RESUME_INTERRUPTED_TURN"]) {
    assert.throws(() => new ClaudeCodeManagedRuntime({ ...f.options, nativeOptions: { ...f.options.nativeOptions, env: { ...f.options.nativeOptions!.env!, [key]: "x" } } }));
  }
  assert.throws(() => new ClaudeCodeManagedRuntime({ ...f.options, nativeOptions: { ...f.options.nativeOptions,
    env: { ...f.options.nativeOptions!.env!, CLAUDE_CONFIG_DIR: join(f.root, "elsewhere") } } }), "explicit root and a different override conflict");
});

const MODELS = JSON.stringify([
  { value: "default", displayName: "Default", description: "d", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
  { value: "sonnet", resolvedModel: "claude-sonnet-fixture", displayName: "Sonnet", description: "s", supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
]);
const COMMANDS = JSON.stringify([{ name: "compact", description: "builtin", argumentHint: "", builtin: true }, { name: "review", description: "Review code", argumentHint: "" }]);

test("managed capabilities(): models, reasoning levels, skills and the default from the engine, with no session or input", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_MODELS: MODELS, MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  const capabilities = await f.runtime.capabilities({ cwd: f.cwd });
  assert.deepEqual(capabilities.models.map(m => m.id), ["default", "sonnet"]);
  assert.deepEqual(capabilities.reasoningLevels, ["off", "low", "high", "max"]);
  assert.deepEqual(capabilities.skills.map(s => s.id), ["review"]);
  assert.deepEqual(capabilities.defaultModel, { provider: "anthropic", id: "default" });
  assert.deepEqual(await f.runtime.listManagedSessions("owner"), []);
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
  const loggedOut = await fixture(t, { MINU_CLAUDE_FIXTURE_ACCOUNT: "none" });
  assert.equal((await loggedOut.runtime.capabilities({ cwd: loggedOut.cwd }).catch(error => error)).name, "ClaudeCodeAuthRequiredError");
});

test("managed launch selections are validated, persisted in launchConfig and re-applied on resume", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_MODELS: MODELS, MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  const argv = join(f.root, "argv"); f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_ARGV = argv;
  const config = { cwd: f.cwd, model: { provider: "anthropic", id: "sonnet" }, reasoningLevel: "max" as const, skillIds: ["review"] };
  const runtime = f.controller(), session = await runtime.startManaged(config, "owner");
  const stored = (await f.read(session.id))!;
  assert.deepEqual(stored.launchConfig, config); assert.equal(stored.version, 6);
  await runtime.send(session.id, "first"); await runtime.stop(session.id);
  const resumed = f.controller(); await resumed.resume(session.id, "owner", { allowStopped: true });
  const launches = (await readFile(argv, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { probe: boolean; argv: string[] }).filter(entry => !entry.probe);
  assert.equal(launches.length, 2);
  for (const launch of launches) {
    assert.ok(launch.argv.includes("--model=sonnet")); assert.ok(launch.argv.includes("--effort=max"));
  }
  assert.deepEqual((await f.read(session.id))!.launchConfig, config, "resume never rewrites the stored selections");
  await resumed.send(session.id, "second"); await resumed.stop(session.id); await resumed.destroy(session.id, "owner");
});

test("failed probe cannot establish that selected skills are missing", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_MODE: "startup-exit" });
  await assert.rejects(f.runtime.startManaged({ cwd: f.cwd, skillIds: ["review"] }, "owner"),
    { name: "ClaudeCodeSkillSelectionError", code: "claude_skill_discovery_failed" });
  assert.deepEqual(await f.runtime.listManagedSessions("owner"), []);
});

test("managed launches skip missing skills, keep explicit restrictions and restore returning skills on resume", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  const log = join(f.root, "selection"), users = join(f.root, "inputs");
  const env = f.options.nativeOptions!.env!;
  env.MINU_CLAUDE_FIXTURE_SKILL_LOG = log;
  env.MINU_CLAUDE_FIXTURE_USER_LOG = users;
  const runtime = f.controller();
  const config = { cwd: f.cwd, skillIds: ["review", "returning", "compact"] };
  const session = await runtime.startManaged(config, "owner");
  await runtime.send(session.id, "first");
  const observed = async (instance: ClaudeCodeManagedRuntime) => (await instance.inspectSessionProfile(session.id, "owner"))?.skills;
  assert.deepEqual(await observed(runtime), { status: "verified", commandIds: ["review"], complete: true });
  await runtime.stop(session.id);
  env.MINU_CLAUDE_FIXTURE_COMMANDS = JSON.stringify([{ name: "plugin:returning" }, { name: "other" }]);
  const missing = f.controller();
  await missing.resume(session.id, "owner", { allowStopped: true });
  assert.deepEqual(await observed(missing), { status: "verified", commandIds: [], complete: true });
  await missing.stop(session.id);
  env.MINU_CLAUDE_FIXTURE_COMMANDS = JSON.stringify([{ name: "returning" }, { name: "other" }]);
  const restored = f.controller();
  await restored.resume(session.id, "owner", { allowStopped: true });
  assert.deepEqual(await observed(restored), { status: "verified", commandIds: ["returning"], complete: true });
  assert.deepEqual((await f.read(session.id))!.launchConfig, config);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)),
    [{ skills: ["review"] }, { skills: [] }, { skills: ["returning"] }]);
  assert.equal((await readFile(users, "utf8")).trim().split("\n").length, 1, "resume must not dispatch input");
  await restored.stop(session.id);
  await restored.destroy(session.id, "owner");
});

test("managed first input succeeds with no matching skills or a catalog that changes after preflight", async t => {
  for (const commands of ["[]", COMMANDS]) {
    const f = await fixture(t, { MINU_CLAUDE_FIXTURE_COMMANDS: commands, MINU_CLAUDE_FIXTURE_OPEN_COMMANDS: "[]" });
    const session = await f.runtime.startManaged({ cwd: f.cwd, skillIds: ["review", "missing"] }, "owner");
    await f.runtime.send(session.id, "first");
    assert.deepEqual((await f.runtime.inspectSessionProfile(session.id, "owner"))?.skills,
      { status: "verified", commandIds: [], complete: true });
    assert.equal((await f.read(session.id))!.native.state, "bound");
    await f.runtime.stop(session.id);
    await f.runtime.destroy(session.id, "owner");
  }
});

test(`managed skill preflight: failed discovery before manifest or dispatch`, async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_COMMANDS: "null" });
  await assert.rejects(f.runtime.startManaged({ cwd: f.cwd, skillIds: Array.from({ length: 17 }, (_, i) => `private-${i}`) }, "owner"),
    { name: "ClaudeCodeSkillSelectionError", code: "claude_skill_discovery_failed" });
  assert.deepEqual(await f.runtime.listManagedSessions("owner"), []);
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
});

test("managed SDK filters skip ambiguous suffixes without dropping safe or explicitly selected plugin skills", async t => {
  const commands = ["review", "plugin:review", "safe"].map(name => ({ name }));
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_COMMANDS: JSON.stringify(commands) });
  const log = join(f.root, "selection");
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_SKILL_LOG = log;
  const runtime = f.controller();
  for (const skillIds of [["review", "safe"], ["plugin:review"], ["review", "plugin:review"]]) {
    const session = await runtime.startManaged({ cwd: f.cwd, skillIds }, "owner");
    await runtime.send(session.id, "first");
    const expected = skillIds.includes("safe") ? ["safe"] : skillIds;
    assert.deepEqual((await runtime.inspectSessionProfile(session.id, "owner"))?.skills,
      { status: "verified", commandIds: expected, complete: true });
    assert.deepEqual((await f.read(session.id))!.launchConfig.skillIds, skillIds);
    await runtime.stop(session.id);
    await runtime.destroy(session.id, "owner");
  }
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)),
    [{ skills: ["safe"] }, { skills: ["plugin:review"] }, { skills: ["review", "plugin:review"] }]);
});

for (const [reason, commands] of [["failed discovery", "null"], ["new plugin suffix", '[{"name":"plugin:review"}]'],
  ["additional plugin suffix", '[{"name":"review"},{"name":"plugin:review"}]']]) test(`managed native open: ${reason} remains fenced without dispatch or replay`, async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS, MINU_CLAUDE_FIXTURE_OPEN_COMMANDS: commands });
  const log = join(f.root, "user-input");
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_USER_LOG = log;
  const runtime = f.controller();
  const session = await runtime.startManaged({ cwd: f.cwd, skillIds: ["review"] }, "owner");
  const turn = await runtime.startTurn(session.id, "one", "do not replay");
  assert.equal(turn.status, "failed");
  assert.equal(turn.failureCode, "claude_skill_discovery_failed");
  assert.equal(turn.error, "Claude Code skill discovery failed. Retry discovery before starting a new session.");
  assert.deepEqual(await runtime.startTurn(session.id, "one", "do not replay"), turn);
  await assert.rejects(runtime.startTurn(session.id, "two", "new"));
  await runtime.forceStopManaged(session.id, "owner");
  await assert.rejects(runtime.resume(session.id, "owner", { allowStopped: true }));
  const state = (await f.read(session.id))!;
  assert.equal(state.native.state, "creating");
  assert.equal(state.lastDispatch.state, "none");
  assert.equal(state.worker.state, "none");
  await assert.rejects(readFile(log), { code: "ENOENT" });
});

test("managed unsupported selections are refused before any manifest or worker exists", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_MODELS: MODELS, MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  for (const config of [{ model: { provider: "anthropic", id: "gone" } }, { model: { provider: "x", id: "sonnet" } }, { reasoningLevel: "xhigh" as const },
    { reasoningLevel: "minimal" as const }, { skillIds: ["review", "review"] }]) {
    await assert.rejects(f.runtime.startManaged({ cwd: f.cwd, ...config } as never, "owner"), /unavailable/);
  }
  assert.deepEqual(await f.runtime.listManagedSessions("owner"), []);
  await assert.rejects(readFile(join(f.root, "native-pid")), { code: "ENOENT" });
});

test("a resumed session whose stored model is no longer offered fails closed and stays fenced", async t => {
  const f = await fixture(t, { MINU_CLAUDE_FIXTURE_MODELS: MODELS, MINU_CLAUDE_FIXTURE_COMMANDS: COMMANDS });
  const runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd, model: { provider: "anthropic", id: "sonnet" } }, "owner");
  await runtime.send(session.id, "first"); await runtime.stop(session.id);
  const stopped = await f.read(session.id);
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_MODELS = JSON.stringify([{ value: "default", displayName: "Default", description: "" }]);
  const next = f.controller();
  await assert.rejects(next.resume(session.id, "owner", { allowStopped: true }));
  const children = (next as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren;
  for (const child of children.values()) await until(async () => child.exitCode ?? child.signalCode, code => code !== null);
  children.clear(); // The failed relaunch's worker is confirmed gone (force-stopped), so the fixture has nothing left to dispose.
  const after = await f.read(session.id);
  assert.equal(after!.worker.state, "none"); assert.equal(after!.requiresExplicitResume, true); assert.equal(after!.native.state, stopped!.native.state);
});

test("engine version is recorded; resume accepts a newer minor/patch and refuses an unsupported engine, staying fenced", async t => {
  const f = await fixture(t), runtime = f.controller(), session = await runtime.startManaged({ cwd: f.cwd }, "owner");
  assert.equal((await f.read(session.id))!.policy.engineVersion, "2.1.321");
  await runtime.send(session.id, "first"); await runtime.stop(session.id);
  const children = (c: ClaudeCodeManagedRuntime) => (c as unknown as { ownedChildren: Map<string, ChildProcess> }).ownedChildren;
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_VERSION = "3.0.0";
  const refused = f.controller();
  await assert.rejects(refused.resume(session.id, "owner", { allowStopped: true }));
  for (const child of children(refused).values()) await until(async () => child.exitCode ?? child.signalCode, code => code !== null);
  children(refused).clear();
  assert.equal((await f.read(session.id))!.worker.state, "none"); assert.equal((await f.read(session.id))!.requiresExplicitResume, true);
  f.options.nativeOptions!.env!.MINU_CLAUDE_FIXTURE_VERSION = "2.1.999";
  const next = f.controller(); await next.resume(session.id, "owner", { allowStopped: true });
  assert.equal((await f.read(session.id))!.policy.engineVersion, "2.1.321", "the pin is the creation version");
  await next.send(session.id, "newer patch"); await next.stop(session.id);
});
