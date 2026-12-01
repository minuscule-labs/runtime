import assert from "node:assert/strict";
import test from "node:test";
import { nativeQueueState, PiSteeringRejectedError, settleOwnedTurn, steerOwnedTurn, type PiSteeringTurn } from "../src/turn-steering.js";

const turn = (): PiSteeringTurn => ({ operationId: "A", dispatched: true, accepted: true, canceling: false, nativeSettled: false, steering: new Set() });
const idle = { sessionId: "native", isStreaming: false, pendingMessageCount: 0 };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("owned Pi steering preserves the reviewed ID and refuses stale, preparing or canceling turns before native write", async () => {
  const current = turn(), calls: unknown[] = [];
  const rpc = { async request(type: string, body?: Record<string, unknown>) { calls.push([type, body]); } };
  for (const candidate of [undefined, { ...current, operationId: "B" }, { ...current, dispatched: false }, { ...current, accepted: false }, { ...current, canceling: true }, { ...current, nativeSettled: true }]) {
    await assert.rejects(steerOwnedTurn(rpc, () => candidate, "A", "focus"), PiSteeringRejectedError);
  }
  assert.deepEqual(calls, []);
  await steerOwnedTurn(rpc, () => current, "A", "focus");
  assert.deepEqual(calls, [["steer", { message: "focus" }]]);
});

test("owned Pi completion closes admission and waits for an in-flight native steering acknowledgment", async () => {
  const current = turn(), held = deferred(), calls: string[] = [];
  const rpc = { async request(type: string) { calls.push(type); if (type === "steer") await held.promise; return idle; } };
  const delivery = steerOwnedTurn(rpc, () => current, "A", "late").then(() => "accepted", error => error);
  const settling = settleOwnedTurn(rpc, current, "native");
  assert.equal(current.nativeSettled, true);
  await assert.rejects(steerOwnedTurn(rpc, () => current, "A", "new"), PiSteeringRejectedError);
  assert.deepEqual(calls, ["steer"], "native state cannot be inspected ahead of the outstanding write");
  held.resolve();
  const outcome = await delivery;
  assert.match(outcome.message, /uncertain/);
  assert.equal(outcome.steeringOutcome, undefined, "a possible write cannot claim non-delivery");
  await settling;
  assert.deepEqual(calls, ["steer", "get_state"]);
});

test("owned Pi cannot release the next prompt with leftover, working, missing or wrong-session queue evidence", async () => {
  for (const state of [
    { ...idle, pendingMessageCount: 1 }, { ...idle, isStreaming: true },
    { ...idle, pendingMessageCount: undefined }, { ...idle, sessionId: "other" },
  ]) {
    await assert.rejects(settleOwnedTurn({ async request() { return state; } }, turn(), "native"), /recovery is required/);
  }
});

test("native steering errors stay uncertain while the completion queue can still be verified", async () => {
  const current = turn();
  const rpc = { async request(type: string) { if (type === "steer") throw new Error("lost acknowledgment"); return idle; } };
  await assert.rejects(steerOwnedTurn(rpc, () => current, "A", "focus"), error => {
    assert.equal((error as { steeringOutcome?: string }).steeringOutcome, undefined);
    return true;
  });
  await settleOwnedTurn(rpc, current, "native");
});

test("native queue capability requires exact session identity and honest typed fields", () => {
  assert.deepEqual(nativeQueueState(idle, "native"), { pending: 0, working: false });
  for (const state of [null, {}, { ...idle, pendingMessageCount: "0" }, { ...idle, pendingMessageCount: -1 }, { ...idle, pendingMessageCount: 0.5 }]) {
    assert.equal(nativeQueueState(state, "native"), undefined);
  }
});
