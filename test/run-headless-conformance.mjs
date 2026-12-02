// Run in a fresh process: Pi's worker inherits its environment, so isolate before imports/startup.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { coverageReport, loadInventory } from "./contracts/inventory.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const filtered = args.length > 0;
if (filtered && !(args.length === 1 && args[0].startsWith("--test-name-pattern=")
  || args.length === 2 && args[0] === "--test-name-pattern")) {
  throw new Error("Only --test-name-pattern is supported for focused conformance runs");
}
if (process.env.MINU_RUNTIME_CONFORMANCE_REQUIRED === "1") {
  if (filtered) throw new Error("Required conformance must run without a name filter");
  if (process.env.MINU_RUNTIME_CODEX_TEST_ROOT
    && await realpath(process.env.MINU_RUNTIME_CODEX_TEST_ROOT) !== await realpath(root)) {
    throw new Error("Required conformance must test all adapters from the same Runtime checkout");
  }
}
const inventory = await loadInventory();
const home = await mkdtemp(join(tmpdir(), "runtime-headless-home-"));
try {
  await Promise.all(["tmp", "codex", "claude"].map(name => mkdir(join(home, name))));
  const observationsPath = join(home, "observations.json");
  const child = spawn(process.execPath, ["--test", "--test-concurrency=1", ...args,
    "--test-reporter=spec", "--test-reporter-destination=stdout",
    `--test-reporter=${fileURLToPath(new URL("./contracts/reporter.mjs", import.meta.url))}`,
    `--test-reporter-destination=${observationsPath}`, ...new Set(inventory.contracts.map(contract => contract.testFile))], {
    cwd: root, stdio: "inherit",
    env: {
      HOME: home, TMPDIR: join(home, "tmp"), CODEX_HOME: join(home, "codex"),
      CLAUDE_CONFIG_DIR: join(home, "claude"), MINU_RUNTIME_DIR: join(home, "runtime"),
      PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      ...(process.env.MINU_RUNTIME_CODEX_TEST_ROOT
        ? { MINU_RUNTIME_CODEX_TEST_ROOT: process.env.MINU_RUNTIME_CODEX_TEST_ROOT } : {}),
    },
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
  const { observations } = JSON.parse(await readFile(observationsPath, "utf8"));
  const report = coverageReport(inventory, observations);
  report.contractsComplete = report.complete;
  report.complete = report.contractsComplete && process.exitCode === 0 && !filtered;
  const revision = directory => execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();
  report.execution = {
    sourceRevision: revision(root),
    sourceDirty: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim().length > 0,
    codexSourceRevision: revision(process.env.MINU_RUNTIME_CODEX_TEST_ROOT ?? root),
    lockfileSha256: createHash("sha256").update(await readFile(join(root, "pnpm-lock.yaml"))).digest("hex"),
    platform: process.platform, node: process.version, filtered,
    evidence: "Controlled native peers and bundled Claude engine with local synthetic provider; no real-provider acceptance",
    suiteOutcome: process.exitCode === 0 ? "passed" : "failed",
  };
  await mkdir(join(root, "dist"), { recursive: true });
  const reportPath = join(root, "dist/parity-report.json");
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  const passed = report.contracts.filter(result => result.outcome === "passed").length;
  console.log(`${filtered ? "Focused" : "Full"} conformance: ${passed}/${report.contracts.length} shared contracts passed; ${report.gaps.length} gap entries remain. Report: ${reportPath}`);
  if (!filtered && !report.complete) {
    console.error("Required shared contracts failed, were excluded, duplicated, or did not run.");
    process.exitCode = 1;
  }
} finally { await rm(home, { recursive: true, force: true }); }
