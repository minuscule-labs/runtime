import assert from "node:assert/strict";
import test from "node:test";
import { CLAUDE_TURN_GUIDANCE_PREFIX, ClaudeCodeSteeringRejectedError, ClaudeTurnGuidance } from "../src/turn-steering.js";

test("hook steering requires native admission and preserves both execution and native prompt identity", () => {
  const guidance = new ClaudeTurnGuidance(), a = {}, b = {};
  assert.equal(guidance.verified, false);
  assert.throws(() => guidance.enqueue(a, "early"), ClaudeCodeSteeringRejectedError);
  guidance.bind(a, "native-A"); guidance.enqueue(a, "focus");
  assert.equal(guidance.take(b, "native-A"), undefined);
  assert.equal(guidance.take(a, "native-B"), undefined);
  assert.deepEqual(guidance.take(a, "native-A"), { context: CLAUDE_TURN_GUIDANCE_PREFIX + "focus", messages: ["focus"] });
  assert.equal(guidance.take(a, "native-A"), undefined);
});

test("completion discards undelivered guidance instead of transferring it to a subsequent turn", () => {
  const guidance = new ClaudeTurnGuidance(), a = {}, b = {};
  guidance.bind(a, "native-A"); guidance.enqueue(a, "must not leak");
  guidance.close(a); guidance.bind(b, "native-B");
  assert.equal(guidance.take(b, "native-B"), undefined);
  assert.throws(() => guidance.enqueue(a, "stale"), ClaudeCodeSteeringRejectedError);
});

test("a new native prompt cannot inherit pending guidance even if Runtime has not observed the old result", () => {
  const guidance = new ClaudeTurnGuidance(), a = {};
  guidance.bind(a, "native-A"); guidance.enqueue(a, "old");
  guidance.bind(a, "native-B");
  assert.equal(guidance.take(a, "native-B"), undefined);
  assert.equal(guidance.accepts(a), false);
});

test("hook guidance is bounded and drains in order without reusing a delivery", () => {
  const guidance = new ClaudeTurnGuidance(), a = {};
  guidance.bind(a, "native-A");
  for (let i = 0; i < 64; i++) guidance.enqueue(a, String(i));
  assert.throws(() => guidance.enqueue(a, "overflow"), ClaudeCodeSteeringRejectedError);
  const batch = guidance.take(a, "native-A")!;
  assert.deepEqual(batch.messages, Array.from({ length: 64 }, (_, i) => String(i)));
  assert.throws(() => guidance.enqueue(a, "x".repeat(1024 * 1024)), ClaudeCodeSteeringRejectedError);
  guidance.enqueue(a, "after drain");
  assert.deepEqual(guidance.take(a, "native-A")?.messages, ["after drain"]);
});
