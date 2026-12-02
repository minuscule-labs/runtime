import assert from "node:assert/strict";
import test from "node:test";
import { steeringFixture as fixture, until } from "./fixtures/steering-runtime.js";

test("managed Pi prompt failure cannot release a native queue containing leftover input", async () => {
  const f = await fixture();
  try {
    await f.start("A", "fail-preflight");
    await until(async () => await f.runtime.status(f.id) === "offline");
    await until(async () => (await f.runtime.turn(f.id, "A"))?.status === "failed");
    await assert.rejects(f.runtime.startTurn(f.id, "B", "must not enter"), /working|unavailable/);
    assert.equal((await f.calls()).filter(call => call.type === "prompt").length, 1);
  } finally { await f.close(); }
});

test("managed Pi refuses steering until native prompt preflight is accepted", async () => {
  const f = await fixture();
  try {
    await f.start("A", "prepare");
    await assert.rejects(f.runtime.steerTurn(f.id, "A", "too early"), error => {
      assert.equal((error as { steeringOutcome: string }).steeringOutcome, "not_delivered"); return true;
    });
    assert.equal((await f.calls()).filter(call => call.type === "steer").length, 0);
    await f.release();
    await until(async () => {
      try { await f.runtime.steerTurn(f.id, "A", "after acceptance"); return true; }
      catch (error) { if ((error as { steeringOutcome?: string }).steeringOutcome === "not_delivered") return false; throw error; }
    });
    assert.deepEqual((await f.calls()).filter(call => call.type === "steer").map(call => call.message), ["after acceptance"]);
  } finally { await f.close(); }
});

test("managed Pi exact steering reaches the native writer once and cannot retarget a later turn", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, true);
    await f.start("A");
    await f.runtime.steerTurn(f.id, "A", "focus");
    await f.runtime.interrupt(f.id);
    await until(async () => await f.runtime.status(f.id) === "idle");
    await f.start("B");
    await assert.rejects(f.runtime.steerTurn(f.id, "A", "stale"), error => {
      assert.equal((error as { steeringOutcome: string }).steeringOutcome, "not_delivered"); return true;
    });
    assert.deepEqual((await f.calls()).filter(call => call.type === "steer").map(call => call.message), ["focus"]);
  } finally { await f.close(); }
});

test("managed Pi completion waits out late steering before verifying the empty native queue", async () => {
  const f = await fixture();
  try {
    await f.start("A");
    const steering = f.runtime.steerTurn(f.id, "A", "finish-before-ack-empty").then(() => undefined, error => error);
    await until(async () => (await f.calls()).some(call => call.type === "steer"));
    await assert.rejects(f.runtime.startTurn(f.id, "B", "must not enter yet"), /working/);
    await f.release();
    const outcome = await steering;
    assert.match(outcome.message, /uncertain/);
    assert.equal(outcome.steeringOutcome, undefined);
    await until(async () => await f.runtime.status(f.id) === "idle");
    await f.start("B");
    const calls = await f.calls(), steeringIndex = calls.findIndex(call => call.type === "steer");
    assert.equal(calls[steeringIndex + 1]?.type, "get_state", "settlement must verify the queue before another prompt");
  } finally { await f.close(); }
});

test("managed Pi leftover guidance fences the worker offline and never reaches a later prompt", async () => {
  const f = await fixture();
  try {
    await f.start("A");
    const steering = f.runtime.steerTurn(f.id, "A", "finish-before-ack-poison").then(() => undefined, error => error);
    await until(async () => (await f.calls()).some(call => call.type === "steer"));
    await f.release();
    assert.match((await steering).message, /uncertain/);
    await until(async () => await f.runtime.status(f.id) === "offline");
    await assert.rejects(f.runtime.startTurn(f.id, "B", "must not dispatch"), /working|unavailable/);
    await assert.rejects(f.runtime.send(f.id, "must not dispatch"), /working|unavailable/);
    assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, false);
    assert.equal((await f.calls()).filter(call => call.type === "prompt").length, 1);
  } finally { await f.close(); }
});

test("legacy Pi workers keep ordinary turns but do not advertise exact steering", async () => {
  const f = await fixture(true);
  try {
    assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, false);
    await f.start("A");
    await assert.rejects(f.runtime.steerTurn(f.id, "A", "unsupported"), error => {
      assert.equal((error as { steeringOutcome: string }).steeringOutcome, "not_delivered"); return true;
    });
    assert.equal((await f.calls()).filter(call => call.type === "steer").length, 0);
  } finally { await f.close(); }
});
