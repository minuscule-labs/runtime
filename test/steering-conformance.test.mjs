import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { contractTest } from "./contracts/register.mjs";
import { steeringFixture, until } from "../packages/pi/dist/test/fixtures/steering-runtime.js";
import { steeringFixture as claudeSteeringFixture } from "../packages/claude-code/dist/test/fixtures/steering-runtime.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const codexRoot = process.env.MINU_RUNTIME_CODEX_TEST_ROOT ?? root;
const { CodexAgentRuntime } = await import(pathToFileURL(join(codexRoot, "packages/codex/dist/src/index.js")));

async function fixture(adapter) {
  if (adapter === "claude-code") return claudeSteeringFixture();
  if (adapter === "pi") {
    const f = await steeringFixture();
    return { ...f, async steeringCalls() { return (await f.calls()).filter(call => call.type === "steer"); } };
  }
  if (adapter !== "codex") throw new Error(`No steering fixture for registered adapter: ${adapter}`);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codex-steering-contract-")));
  const log = join(directory, "native.jsonl"), owner = "steering-contract-owner";
  const runtime = new CodexAgentRuntime({ managedRoot: join(directory, "managed"), command: process.execPath,
    args: [join(codexRoot, "packages/codex/dist/test/fixtures/app-server.js"), "held", log], requestTimeoutMs: 2000, shutdownTimeoutMs: 100 });
  const session = await runtime.startManaged({ cwd: directory }, owner);
  const calls = async () => {
    try { return (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  };
  return { runtime, id: session.id,
    async start(turnId) {
      await runtime.startTurn(session.id, turnId, "hold");
      await until(async () => (await calls()).filter(call => call.method === "turn/start").length >= (turnId === "A" ? 1 : 2));
    },
    async steeringCalls() { return (await calls()).filter(call => call.method === "turn/steer"); },
    async close() { await runtime.forceStopManaged(session.id, owner); await rm(directory, { recursive: true, force: true }); },
  };
}

for (const adapter of ["pi", "codex", "claude-code"]) {
  contractTest(adapter, "exact-turn-steering", { timeout: 30000 }, async () => {
    const f = await fixture(adapter);
    try {
      await f.start("A");
      assert.equal((await f.runtime.sessionCapabilities(f.id)).exactTurnSteering, true);
      await f.runtime.steerTurn(f.id, "A", "guidance");
      if (f.finish) await f.finish();
      else {
        await f.runtime.interrupt(f.id);
        await until(async () => await f.runtime.status(f.id) === "idle");
      }
      assert.equal((await f.steeringCalls()).length, 1);
      await f.start("B");
      await assert.rejects(f.runtime.steerTurn(f.id, "A", "must not retarget"), error => {
        assert.equal(error.steeringOutcome, "not_delivered"); return true;
      });
      assert.equal((await f.steeringCalls()).length, 1);
    } finally { await f.close(); }
  });
}
