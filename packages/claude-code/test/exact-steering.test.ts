import assert from "node:assert/strict";
import test from "node:test";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeCodeAgentRuntime } from "../src/client.js";
import { steeringFixture, until } from "./fixtures/steering-runtime.js";

for (const tool of [false, true]) {
  test(`managed Claude exact steering reaches a native ${tool ? "tool-completion" : "Stop"} hook and preserves cold resume`, { timeout: 40000 }, async () => {
    const f = await steeringFixture(tool);
    try {
      assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, false, "lazy opening has no native hook evidence");
      await f.start("A");
      assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, true);
      await f.runtime.steerTurn(f.id, "A", "unique guidance for A");
      await f.finish();
      assert.equal((await f.steeringCalls()).length, 1);
      assert.match(JSON.stringify(f.provider.bodies[1]?.messages.at(-1)), /unique guidance for A/);
      await f.runtime.suspend(f.id, f.owner);
      const resumed = new ClaudeCodeAgentRuntime(f.options);
      assert.equal((await resumed.resume(f.id, f.owner, { allowStopped: true })).id, f.id);
      const history = await resumed.messages(f.id);
      assert.ok(history.some(message => message.role === "user" && message.content.includes("unique guidance for A")));
      // A consumer with the same owner can reconnect; the reviewed old ID remains stale.
      await resumed.startTurn(f.id, "B", "input B");
      await until(() => f.provider.calls() >= 3);
      await assert.rejects(resumed.steerTurn(f.id, "A", "stale"), error => {
        assert.equal((error as { steeringOutcome: string }).steeringOutcome, "not_delivered"); return true;
      });
      assert.equal((await f.steeringCalls()).length, 1);
    } finally { await f.close(); }
  });
}

test("Claude discards accepted but undelivered hook guidance on interruption", { timeout: 30000 }, async () => {
  const f = await steeringFixture();
  try {
    await f.start("A");
    await f.runtime.steerTurn(f.id, "A", "must not reach B");
    await f.runtime.interrupt(f.id);
    await until(async () => (await f.runtime.turn(f.id, "A"))?.status === "interrupted");
    await f.runtime.startTurn(f.id, "B", "input B");
    await until(async () => (await f.runtime.turn(f.id, "B"))?.status === "completed");
    assert.equal(f.provider.calls(), 2);
    assert.doesNotMatch(JSON.stringify(f.provider.bodies), /must not reach B/);
  } finally { await f.close(); }
});

test("Claude exact steering preserves isolation of configured hooks while using verified SDK callbacks", { timeout: 30000 }, async () => {
  const f = await steeringFixture(false, true);
  try {
    await writeFile(join(f.config, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "touch configured-hook-marker" }] }] } }));
    await f.start("A");
    assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, true);
    await f.runtime.steerTurn(f.id, "A", "guidance through the internal callback");
    await f.finish();
    assert.equal(f.provider.calls(), 2);
    await assert.rejects(access(join(f.cwd, "configured-hook-marker")), { code: "ENOENT" });
  } finally { await f.close(); }
});
