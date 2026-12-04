import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PiAgentRuntime } from "../src/client.js";
import { listRegistrations } from "../src/registry.js";

test("owned Pi verifies explicit model and reasoning after successful setter acknowledgments", async (t) => {
  for (const scenario of ["exact", "wrong-model", "wrong-provider", "missing-model", "wrong-reasoning", "missing-reasoning", "defaults"]) {
    await t.test(scenario, async () => {
      const directory = await mkdtemp(join(tmpdir(), "pi-selection-"));
      const command = join(directory, "pi.mjs");
      const previous = { PI_COMMAND: process.env.PI_COMMAND, MINU_RUNTIME_DIR: process.env.MINU_RUNTIME_DIR };
      const model = scenario === "missing-model" ? undefined : {
        provider: scenario === "wrong-provider" ? "other" : "fixture",
        id: scenario === "wrong-model" || scenario === "defaults" ? "other" : "selected",
      };
      const thinkingLevel = scenario === "missing-reasoning" ? undefined : scenario === "wrong-reasoning" ? "low" : "high";
      await writeFile(command, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(join(directory, "pid"))}, String(process.pid));
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  const data = request.type === "get_available_models" ? { models: [{ provider: "fixture", id: "selected" }] }
    : request.type === "get_available_thinking_levels" ? { levels: ["high"] }
    : request.type === "get_state" ? ${JSON.stringify({ sessionId: "selection-fixture", model, thinkingLevel, isStreaming: false })}
    : request.type === "get_messages" ? { messages: [] } : {};
  console.log(JSON.stringify({ type: "response", command: request.type, id: request.id, success: true, data }));
});
process.on("SIGTERM", () => process.exit(0));
`);
      await chmod(command, 0o700);
      process.env.PI_COMMAND = command;
      process.env.MINU_RUNTIME_DIR = join(directory, "registry");
      const runtime = new PiAgentRuntime();
      let id: string | undefined;
      try {
        const start = runtime.start({ cwd: directory, ...(scenario === "defaults" ? {} : {
          model: { provider: "fixture", id: "selected" }, reasoningLevel: "high" as const,
        }) });
        if (scenario === "exact" || scenario === "defaults") id = (await start).id;
        else {
          // Keep cleanup possible on the deliberately failing pre-fix regression.
          const result = await start.then(session => { id = session.id; return undefined; }, error => error);
          assert.ok(result instanceof Error, "setter success cannot substitute for observed selection");
          assert.match(result.message, /Pi did not apply the requested (model|reasoning level)/);
          assert.deepEqual(await listRegistrations(), [], "an unverified selection must never become ready");
        }
      } finally {
        if (id) await runtime.stop(id);
        const pid = Number(await readFile(join(directory, "pid"), "utf8"));
        let exited = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          try { process.kill(pid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") { exited = true; break; }
            throw error;
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(exited, "owned native process must exit after rejection or explicit stop");
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});
