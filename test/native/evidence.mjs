import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, readFile, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export async function resolveCommand(command) {
  const candidates = isAbsolute(command) ? [command]
    : (process.env.PATH || "").split(delimiter).filter(isAbsolute).map(path => join(path, command));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return await realpath(candidate); } catch { /* Next PATH entry. */ }
  }
  throw new Error("Native executable is unavailable");
}

async function moduleFiles(directory, relative = "") {
  const files = [];
  for (const entry of (await readdir(join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await moduleFiles(directory, path));
    else if (entry.isFile() && /\.m?js$/.test(entry.name)) files.push([path, sha256(await readFile(join(directory, path)))]);
  }
  assert.ok(files.length, "Build the selected adapter and core before verification");
  return files;
}

export async function sourceEvidence(root, adapter, compiled = true) {
  const git = async args => (await execute("git", args, { cwd: root, maxBuffer: 1_000_000 })).stdout.trim();
  const files = [];
  if (compiled) for (const name of ["core", adapter]) {
    files.push([name, await moduleFiles(join(root, "packages", name, "dist/src"))]);
  }
  return { revision: await git(["rev-parse", "HEAD"]), dirty: Boolean(await git(["status", "--porcelain"])),
    lockfileSha256: sha256(await readFile(join(root, "pnpm-lock.yaml"))),
    runnerModulesSha256: sha256(JSON.stringify(await moduleFiles(join(root, "test/native")))),
    executedModulesSha256: compiled ? sha256(JSON.stringify(files)) : null };
}

export async function artifactEvidence({ artifact, expectedSha256, packageRoot, files }) {
  assert.match(expectedSha256 || "", /^[a-f0-9]{64}$/, "Artifact SHA-256 is required");
  assert.equal(sha256(await readFile(artifact)), expectedSha256, "Artifact checksum mismatch");
  const extract = async path => (await execute("tar", ["-xOf", artifact, "package/" + path], {
    encoding: "buffer", maxBuffer: 25_000_000, timeout: 15_000,
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  })).stdout;
  const metadata = JSON.parse(await extract("package.json"));
  const installed = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.equal(metadata.version, installed.version);
  assert.deepEqual(installed.minuRelease, metadata.minuRelease);
  assert.match(metadata.minuRelease?.channelsCommit || "", /^[a-f0-9]{40}$/);
  assert.match(metadata.minuRelease?.runtimeCommit || "", /^[a-f0-9]{40}$/);
  const hashes = {};
  for (const path of files) {
    const accepted = await extract(path);
    assert.deepEqual(await readFile(join(packageRoot, path)), accepted, "Installed adapter differs from the supplied artifact");
    hashes[path] = sha256(accepted);
  }
  return { version: metadata.version, sha256: expectedSha256, ...metadata.minuRelease, files: hashes };
}

export async function nativeVersion(command) {
  const { stdout } = await execute(command, ["--version"], { timeout: 10_000, maxBuffer: 64_000 });
  // Never publish arbitrary executable diagnostics as a version.
  const version = /(?:^|\s)(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)(?=\s|$)/.exec(stdout)?.[1];
  assert.ok(version, "Native executable did not return a version");
  return version;
}
