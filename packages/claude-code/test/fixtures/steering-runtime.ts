import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAgentRuntime } from "../../src/client.js";
import { CLAUDE_TURN_GUIDANCE_PREFIX } from "../../src/turn-steering.js";
import { scriptedProvider } from "./scripted-provider.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
export async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!await check()) { assert.ok(Date.now() < deadline, "Claude steering condition timed out"); await new Promise(done => setTimeout(done, 10)); }
}

/** Actual bundled engine, controlled local provider, public owner-per-call managed adapter. */
export async function steeringFixture(tool = false, isolate = false) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "claude-steering-")));
  const config = join(directory, "config"), cwd = join(directory, "workspace");
  await mkdir(config, { mode: 0o700 }); await mkdir(cwd, { mode: 0o700 });
  const first = deferred(), third = deferred();
  const provider = await scriptedProvider([
    tool ? [{ type: "tool_use", name: "Bash", input: { command: "echo tool-finished" } }] : [{ type: "text", text: "initial response" }],
    [{ type: "text", text: "guided response" }], [{ type: "text", text: "next response" }],
  ], { gate: call => call === 1 ? first.promise : call === 3 ? third.promise : undefined });
  const options = { managedRoot: join(directory, "managed"), nativeConfigRoot: config, executable: "bundled", permissions: "full" as const,
    isolateConfiguration: isolate,
    startupTimeoutMs: 15000, shutdownTimeoutMs: 3000, controlTimeoutMs: 3000, managedTimeoutMs: 15000,
    env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "local-synthetic-only",
      ANTHROPIC_BASE_URL: provider.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", NO_PROXY: "127.0.0.1,localhost" } };
  const runtime = new ClaudeCodeAgentRuntime(options), owner = "steering-owner";
  let id: string | undefined;
  try {
    id = (await runtime.startManaged({ cwd }, owner)).id;
    return { runtime, id, owner, provider, options, cwd, config, release: () => first.resolve(),
      async start(turnId: string) {
        await runtime.startTurn(id!, turnId, `input ${turnId}`);
        await until(() => provider.calls() >= (turnId === "A" ? 1 : 3));
      },
      async finish() {
        first.resolve();
        await until(async () => (await runtime.turn(id!, "A"))?.status !== "running");
        assert.equal((await runtime.turn(id!, "A"))?.status, "completed");
      },
      async steeringCalls() {
        return provider.bodies.filter(body => JSON.stringify(body.messages?.at(-1)).includes(CLAUDE_TURN_GUIDANCE_PREFIX.trim()));
      },
      async close() {
        first.resolve(); third.resolve();
        try { await runtime.forceStopManaged(id!, owner); }
        finally { await provider.close(); await rm(directory, { recursive: true, force: true }); }
      },
    };
  } catch (error) {
    first.resolve(); third.resolve();
    if (id) await runtime.forceStopManaged(id, owner).catch(() => {});
    await provider.close(); await rm(directory, { recursive: true, force: true }); throw error;
  }
}
