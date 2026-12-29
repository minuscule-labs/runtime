import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { verifyHistory } from "./verification.mjs";
import { profiles, requireProfile, piWrapper } from "./profiles.mjs";
import { artifactEvidence, sha256 } from "./evidence.mjs";
import { loadInventory } from "../contracts/inventory.mjs";

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
async function fixture(scenario = "healthy") {
  const directory = await mkdtemp(join(tmpdir(), "native-runner-contract-"));
  const workspace = join(directory, "workspace"); await mkdir(workspace);
  const historyFile = join(directory, "native-history"); await writeFile(historyFile, "native-owned history");
  const state = { exists: false, suspended: false, resumed: false, submissions: [], messages: [], stops: 0, creates: 0 };
  let secret;
  const profile = {
    readTools: ["Read"], readPrompt: "Read checkpoint-codeword.txt exactly once.",
    create() {
      state.creates++;
      return {
        async startManaged() { state.exists = true; if (scenario === "startup") throw Error("private native error"); return { id: "owned" }; },
        async startTurn(_id, turnId, input) {
          state.submissions.push(input);
          secret = (await readFile(join(workspace, "checkpoint-codeword.txt"), "utf8")).trim();
          state.messages.push({ role: "user", content: input });
          if (turnId === "native-read" || scenario === "reread") state.messages.push({ role: "tool", toolName: "Read", content: secret });
          state.messages.push({ role: "assistant", content: secret });
          return { status: "completed", response: { content: scenario === "response" ? "wrong" : secret } };
        },
        async messages() {
          const messages = structuredClone(state.messages);
          if (scenario === "replay" && state.resumed) messages.push({ role: "user", content: "duplicate input" });
          return messages;
        },
        async suspend() { state.suspended = true; },
        async resume(_id, owner) {
          if (owner === "wrong-owner") throw Error("unavailable");
          state.suspended = false; state.resumed = true; return { id: "owned" };
        },
        async getManagedSession(_id, owner) { return owner === "wrong-owner" || !state.exists ? undefined : { state: state.suspended ? "suspended" : "active" }; },
        async listManagedSessions() { return state.exists ? [{ id: "owned" }] : []; },
        async forceStopManaged() { state.stops++; state.suspended = true; if (scenario === "cleanup") throw Error("unknown exit"); },
        async destroy() { state.exists = false; if (scenario === "deleted-history") await rm(historyFile, { force: true });
          if (scenario === "rewritten-history") await writeFile(historyFile, "rewritten"); },
      };
    },
    async observe() { return { identity: scenario === "identity" && state.resumed
      || scenario === "late-identity" && state.submissions.length === 2 && state.suspended ? "different" : "same",
      pid: state.resumed ? 102 : 101, historyFile }; },
    async assertStopped() { if (!state.suspended || scenario === "cleanup") throw Error("worker still present"); },
  };
  const report = { result: "RUNNING", genuinePromptsAttempted: 0, genuineTurnsCompleted: 0, checks: {} };
  return { directory, profile, workspace, state, report, get secret() { return secret; },
    run: () => verifyHistory({ profile, workspace, report, save: async () => {} }),
    close: () => rm(directory, { recursive: true, force: true }) };
}

test("native history runner proves tool output, cold resume, undisclosed recall and owned cleanup", async () => {
  const f = await fixture();
  try {
    const report = await f.run();
    assert.equal(report.result, "RUNNING", "history checks alone cannot publish final acceptance");
    assert.equal(report.historyChecksPassed, true);
    assert.equal(report.genuinePromptsAttempted, 2);
    assert.equal(report.genuineTurnsCompleted, 2);
    assert.ok(Object.values(report.checks).every(value => value === true));
    assert.equal(f.state.creates, 2);
    assert.equal(f.state.exists, false);
    assert.ok(f.state.submissions.every(input => !input.includes(f.secret)), "neither prompt supplies the answer");
    assert.ok(!JSON.stringify(report).includes(f.secret), "reports never contain the synthetic value");
    await access(join(f.directory, "native-history"));
  } finally { await f.close(); }
});

test("native runner never confirms manual suspension when an optional idle handshake is available", async () => {
  const f = await fixture(), create = f.profile.create.bind(f.profile);
  let confirmations = 0;
  f.profile.create = () => {
    const runtime = create(), lookup = runtime.getManagedSession.bind(runtime), suspend = runtime.suspend.bind(runtime);
    return { ...runtime,
      async suspend(id, ownerId) { await suspend(id, ownerId); return { sessionId: id, ownerId, generation: "fixture-generation", receiptId: "fixture-receipt" }; },
      async confirmIdleSuspend() { confirmations++; throw Error("Manual verification must not grant automatic wake"); },
      async getManagedSession(id, ownerId) {
        const value = await lookup(id, ownerId);
        return value?.state === "suspended" ? { ...value, state: "unavailable" } : value;
      },
    };
  };
  try {
    const report = await f.run();
    assert.equal(report.historyChecksPassed, true);
    assert.equal(confirmations, 0);
    assert.equal(f.state.creates, 2);
  } finally { await f.close(); }
});

for (const scenario of ["response", "identity", "late-identity", "replay", "reread", "cleanup", "deleted-history", "rewritten-history", "startup"]) {
  test("native runner fails closed without retry: " + scenario, async () => {
    const f = await fixture(scenario);
    try {
      const report = await f.run();
      assert.equal(report.result, "FAIL");
      assert.ok(report.genuinePromptsAttempted <= 2);
      if (["response", "identity", "replay", "cleanup"].includes(scenario)) assert.equal(report.genuinePromptsAttempted, 1);
      if (scenario === "startup") { assert.equal(report.genuinePromptsAttempted, 0); assert.equal(f.state.stops, 1); }
      if (scenario === "cleanup") assert.equal(report.cleanupUncertain, true);
      assert.ok(!JSON.stringify(report).includes("private native error"));
    } finally { await f.close(); }
  });
}

test("every current/future parity adapter needs an explicit native profile and platform scope", async () => {
  const inventory = await loadInventory();
  assert.deepEqual(Object.keys(profiles).sort(), [...inventory.adapters].sort());
  assert.throws(() => requireProfile("future-harness"), /Unknown/);
  assert.throws(() => requireProfile("codex", "linux"), /unsupported/);
  assert.equal(requireProfile("codex", "darwin"), profiles.codex);
});

test("CLI opt-in, CI and evidence directory guards run before a native executable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-runner-cli-"));
  const options = { env: { ...process.env, CI: "1" } };
  try {
    await assert.rejects(execute(process.execPath, [cli], options), error => {
      assert.match(error.stderr, /explicitly opt in/); return true;
    });
    await assert.rejects(execute(process.execPath, [cli, "--allow-model-calls"], options), error => {
      assert.match(error.stderr, /disabled in CI/); return true;
    });
    await assert.rejects(execute(process.execPath, [cli, "--preflight", "--adapter", "future"], options), error => {
      assert.match(error.stderr, /Unknown/); return true;
    });
    const sentinel = join(directory, "report.json"); await writeFile(sentinel, "prior attempt");
    await assert.rejects(execute(process.execPath, [cli, "--preflight", "--adapter", "pi", "--provider", "fixture",
      "--model", "fixture", "--reasoning", "high", "--output", directory, "--command", "/must/not/run"], options));
    assert.equal(await readFile(sentinel, "utf8"), "prior attempt");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Pi native wrapper quotes executable paths and keeps discovery ephemeral", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-runner-wrapper-"));
  try {
    const command = join(directory, "pi ' $(touch injected)");
    const wrapper = join(directory, "wrapper");
    await writeFile(command, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o700 });
    await writeFile(wrapper, piWrapper(command), { mode: 0o700 });
    const probe = (await execute(wrapper, ["--mode", "rpc"], { cwd: directory })).stdout.split("\n");
    assert.ok(probe.includes("--no-session")); assert.ok(probe.includes("--no-mcp"));
    const managed = (await execute(wrapper, ["--session", "private transcript"], { cwd: directory })).stdout.split("\n");
    assert.ok(!managed.includes("--no-session")); assert.ok(managed.includes("private transcript"));
    await assert.rejects(access(join(directory, "injected")));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("artifact mode rejects changed installed bytes despite matching version and source pins", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-runner-artifact-"));
  try {
    const pkg = join(directory, "package"); await mkdir(pkg);
    const metadata = { version: "0.0.99", minuRelease: { channelsCommit: "a".repeat(40), runtimeCommit: "b".repeat(40) } };
    await writeFile(join(pkg, "package.json"), JSON.stringify(metadata));
    await writeFile(join(pkg, "runtime.js"), "export const proof = 1;");
    const artifact = join(directory, "accepted.tgz");
    await execute("tar", ["-czf", artifact, "-C", directory, "package"]);
    const options = { artifact, expectedSha256: sha256(await readFile(artifact)), packageRoot: pkg, files: ["runtime.js"] };
    assert.equal((await artifactEvidence(options)).version, "0.0.99");
    await writeFile(join(pkg, "runtime.js"), "export const proof = 2;");
    await assert.rejects(artifactEvidence(options), /differs/);
    await assert.rejects(artifactEvidence({ ...options, expectedSha256: "0".repeat(64) }), /checksum/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("cancelled preflight cannot become a pass and closes its native probe", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-runner-cancel-"));
  const executable = join(directory, "native-peer"), gate = join(directory, "release");
  const started = join(directory, "started"), signalSeen = join(directory, "signal-seen"), witness = join(directory, "signal.mjs");
  const output = join(directory, "evidence");
  const waitFor = async file => {
    const deadline = Date.now() + 8_000;
    while (true) {
      try { await access(file); return; } catch {}
      assert.ok(Date.now() < deadline, "controlled native preflight did not reach its barrier");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await writeFile(witness, 'import {writeFileSync} from "node:fs";\nprocess.on("SIGINT",()=>setImmediate(()=>writeFileSync('
    + JSON.stringify(signalSeen) + ',"seen")));\n');
  await writeFile(executable, '#!/usr/bin/env node\n'
    + 'const fs=require("fs"),readline=require("readline");\n'
    + 'if(process.argv.includes("--version")){console.log("1.0.0");process.exit(0);}\n'
    + 'fs.writeFileSync(' + JSON.stringify(started) + ',String(process.pid));\n'
    + 'readline.createInterface({input:process.stdin}).on("close",()=>process.exit(0)).on("line",line=>{\n'
    + 'const r=JSON.parse(line),reply=data=>console.log(JSON.stringify({type:"response",command:r.type,id:r.id,success:true,data}));\n'
    + 'if(r.type==="get_available_models"){const timer=setInterval(()=>{if(!fs.existsSync(' + JSON.stringify(gate)
    + '))return;clearInterval(timer);reply({models:[{provider:"fixture",id:"fixture-model",reasoning:true}]});},5);}\n'
    + 'else if(r.type==="get_state")reply({sessionId:"fixture-probe",model:{provider:"fixture",id:"fixture-model"},thinkingLevel:"minimal",isStreaming:false});\n'
    + 'else if(r.type==="get_commands")reply({commands:[]});else reply({});\n});\n', { mode: 0o700 });
  const child = spawn(process.execPath, ["--import", witness, cli, "--preflight", "--adapter", "pi",
    "--provider", "fixture", "--model", "fixture-model", "--reasoning", "minimal", "--output", output, "--command", executable],
  { env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume(); child.stderr.resume();
  const exited = once(child, "exit");
  try {
    await waitFor(started);
    child.kill("SIGINT");
    await waitFor(signalSeen); // setImmediate runs after the CLI's signal callback.
    await writeFile(gate, "release");
    const [code] = await exited;
    assert.equal(code, 1, "a cancelled preflight must fail");
    const report = JSON.parse(await readFile(join(output, "report.json"), "utf8"));
    assert.equal(report.result, "FAIL");
    assert.equal(report.failure, "cancelled");
    assert.equal(report.genuinePromptsAttempted, 0);
    const pid = Number(await readFile(started, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await writeFile(gate, "release");
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
    await rm(directory, { recursive: true, force: true });
  }
});
