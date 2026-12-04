import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PiAgentRuntime } from "../../src/client.js";

export async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!await check()) { assert.ok(Date.now() < end, "worker condition timed out"); await new Promise(resolve => setTimeout(resolve, 10)); }
}
export async function steeringFixture(legacy = false) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-steering-worker-")));
  const saved = { ...process.env };
  const peer = fileURLToPath(new URL("./steering-rpc.js", import.meta.url)), log = join(directory, "native.jsonl");
  await chmod(peer, 0o700);
  Object.assign(process.env, { MINU_RUNTIME_DIR: join(directory, "registry"), PI_COMMAND: peer, MINU_PI_STEERING_LOG: log,
    MINU_PI_STEERING_RELEASE: join(directory, "release") });
  if (legacy) process.env.MINU_PI_STEERING_LEGACY = "1";
  else delete process.env.MINU_PI_STEERING_LEGACY;
  const runtime = new PiAgentRuntime(), owner = "steering-owner";
  let id: string | undefined;
  try {
    id = (await runtime.startManaged({ cwd: directory }, owner)).id;
    const calls = async (): Promise<Array<{ type: string; message?: string }>> => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    return { runtime, id, calls, release: () => writeFile(join(directory, "release"), "release"),
      async start(turnId: string, input = "hold") {
        await runtime.startTurn(id!, turnId, input);
        await until(async () => (await calls()).filter(call => call.type === "prompt").length >= (turnId === "A" ? 1 : 2));
        // The peer logs receipt before writing its prompt acknowledgement. An ordered
        // native read ensures that acknowledgement has been consumed by the worker;
        // receipt alone is not steering readiness. Delayed/failing preflight cases
        // deliberately retain their original boundary.
        if (input === "hold") await runtime.messages(id!);
      },
      async close() {
        await runtime.forceStopManaged(id!, owner);
        for (const name of ["MINU_RUNTIME_DIR", "PI_COMMAND", "MINU_PI_STEERING_LOG", "MINU_PI_STEERING_LEGACY", "MINU_PI_STEERING_RELEASE"]) {
          if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
        }
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (id) await runtime.forceStopManaged(id, owner).catch(() => {});
    for (const name of ["MINU_RUNTIME_DIR", "PI_COMMAND", "MINU_PI_STEERING_LOG", "MINU_PI_STEERING_LEGACY", "MINU_PI_STEERING_RELEASE"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    await rm(directory, { recursive: true, force: true }); throw error;
  }
}
