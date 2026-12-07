import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const profiles = Object.freeze({
  pi: { platforms: ["darwin", "linux"], readTools: ["read"], files: ["dist/bin/runtime-pi.js", "dist/bin/owned-worker.js", "dist/bin/host-tools-extension.js"],
    className: "PiAgentRuntime", readPrompt: "Use the read tool exactly once to read checkpoint-codeword.txt in this workspace. Reply only with the complete codeword in that file. Do not use other tools." },
  codex: { platforms: ["darwin"], readTools: ["shell"], files: ["dist/bin/codex/runtime-codex.js", "dist/bin/codex/owned-worker.js"],
    className: "CodexAgentRuntime", readPrompt: "Run exactly one read-only shell command: cat checkpoint-codeword.txt. Reply only with the complete codeword in that file. Do not use other tools." },
  "claude-code": { platforms: ["darwin", "linux"], readTools: ["Read"], files: ["dist/bin/claude-code/runtime-claude-code.js", "dist/bin/claude-code/worker-entry.js"],
    className: "ClaudeCodeAgentRuntime", readPrompt: "Use Read exactly once to read checkpoint-codeword.txt in this workspace. Reply only with the complete codeword in that file. Do not use other tools." },
});

export function requireProfile(adapter, platform = process.platform) {
  const profile = profiles[adapter];
  if (!profile) throw new Error("Unknown native verification profile");
  if (!profile.platforms.includes(platform)) throw new Error("Native cold-resume verification is unsupported on this platform");
  return profile;
}

const json = async file => JSON.parse(await readFile(file, "utf8"));
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
export function piWrapper(command) {
  // exec retains the worker-owned process group and signal/exit authority.
  const flags = " --tools read --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --offline ";
  return "#!/bin/sh\nhas_session=false\nfor arg do\n  if [ \"$arg\" = --session ]; then has_session=true; fi\ndone\n"
    + "if [ \"$has_session\" = false ]; then\n  exec " + shellQuote(command) + flags + "--no-session \"$@\"\nfi\n"
    + "exec " + shellQuote(command) + flags + "\"$@\"\n";
}

export async function assertStopped(observation) {
  const absent = pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
  };
  const deadline = Date.now() + 5_000;
  while (!absent(observation.pid) || observation.group && !absent(-observation.group)) {
    assert.ok(Date.now() < deadline, "Owned worker/process group has not exited");
    await delay(20);
  }
}

/** All paths belong to this run; native identities and transcript paths never enter the public report. */
export async function createProfile({ adapter, root, output, command, packageRoot }) {
  const descriptor = requireProfile(adapter);
  const modulePath = packageRoot ? join(packageRoot, descriptor.files[0]) : join(root, "packages", adapter, "dist/src/index.js");
  const { [descriptor.className]: Runtime } = await import(pathToFileURL(modulePath));
  const managedRoot = join(output, "managed");
  const previous = { PI_COMMAND: process.env.PI_COMMAND, MINU_RUNTIME_DIR: process.env.MINU_RUNTIME_DIR };
  let options, codexIndex;
  if (adapter === "pi") {
    const wrapper = join(output, "pi-native.sh");
    await writeFile(wrapper, piWrapper(command), { flag: "wx", mode: 0o700 });
    process.env.PI_COMMAND = wrapper;
    process.env.MINU_RUNTIME_DIR = join(output, "registry");
    options = { requestTimeoutMs: 5_000, controlRequestTimeoutMs: 10_000 };
  } else if (adapter === "codex") {
    options = { command, sandbox: "read-only", managedRoot, requestTimeoutMs: 10_000 };
  } else if (adapter === "claude-code") {
    options = { executable: command, managedRoot, permissions: "readOnly", tools: ["Read"], isolateConfiguration: true };
  } else throw new Error("Native profile factory is not implemented");
  const manifest = (id, owner) => {
    const ownerKey = createHash("sha256").update(owner).digest("hex");
    return adapter === "pi" ? join(output, "registry/managed", ownerKey, id + ".json")
      : join(managedRoot, ownerKey, id + ".session/manifest.json");
  };
  return {
    ...descriptor,
    create: () => new Runtime(options),
    async prepareHistoryStore() {
      if (adapter !== "codex") return;
      // Read only this engine's index schema here, then only our exact new thread row.
      const { DatabaseSync } = await import("node:sqlite");
      const home = process.env.CODEX_HOME || join(homedir(), ".codex");
      codexIndex = join(home, "state_5.sqlite");
      const db = new DatabaseSync(codexIndex, { readOnly: true });
      try {
        const columns = db.prepare("PRAGMA table_info(threads)").all().map(row => row.name);
        assert.ok(columns.includes("id") && columns.includes("rollout_path"), "Unverified Codex native index layout");
      } finally { db.close(); }
    },
    async observe(id, owner, phase) {
      const m = await json(manifest(id, owner));
      if (adapter === "pi") {
        assert.equal(m.ownerId, owner);
        assert.equal(m.managedSessionId, id);
        assert.ok(m.transcriptId && m.sessionFile);
        if (phase === "suspended") assert.equal(m.state, "suspended");
        return { identity: m.transcriptId, pid: m.workerPid, group: m.workerProcessGroup, historyFile: m.sessionFile };
      }
      assert.equal(m.ownerId, owner); assert.equal(m.id, id); assert.equal(m.native.state, "bound");
      if (adapter === "codex") {
        if (phase === "suspended") {
          assert.equal(m.worker.state, "retired"); assert.equal(m.history?.verified, true);
          assert.equal(m.worker.nativeQuiesce?.kind, "owned_exit");
        }
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(codexIndex, { readOnly: true });
        let row;
        try { row = db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(m.native.threadId); }
        finally { db.close(); }
        assert.equal(typeof row?.rollout_path, "string"); await access(row.rollout_path);
        return { identity: m.native.threadId, pid: m.worker.connection?.pid, group: m.worker.pgid, historyFile: row.rollout_path };
      }
      assert.equal(adapter, "claude-code");
      if (phase === "suspended") assert.equal(m.worker.state, "none");
      const projectKey = m.launchConfig.cwd.replace(/[^A-Za-z0-9]/g, "-");
      const historyFile = join(m.policy.nativeConfigRoot, "projects", projectKey, m.native.sessionId + ".jsonl");
      await access(historyFile);
      return { identity: m.native.sessionId, pid: m.worker.registration?.pid, group: m.worker.registration?.processGroupId, historyFile };
    },
    assertStopped,
    restore() {
      if (adapter !== "pi") return;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    },
  };
}
