import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contractName, coverageReport, loadInventory, validateInventory } from "./inventory.mjs";

const inventory = await loadInventory();
const observations = () => inventory.contracts.flatMap(contract => contract.adapters.map(adapter => ({
  name: contractName(inventory, adapter, contract.id), outcome: "passed",
})));

test("inventory retains all adapters, existing source references and explicit required gaps", () => {
  assert.ok(["pi", "codex", "claude-code"].every(adapter => inventory.adapters.includes(adapter)));
  assert.equal(inventory.contracts.reduce((count, contract) => count + contract.adapters.length, 0), observations().length);
  assert.deepEqual(inventory.contracts.find(contract => contract.id === "exact-turn-steering").adapters, inventory.adapters);
  assert.ok(inventory.gaps.some(gap => gap.id === "pi-attached-exact-steering"));
  assert.ok(inventory.gaps.every(gap => gap.workstream && gap.followUp));
});

test("passing shared scenarios retain implementation gaps as separate debt", () => {
  const report = coverageReport(inventory, observations());
  assert.equal(report.complete, true);
  assert.deepEqual(report.gaps, inventory.gaps);
});

test("future adapters must register and execute every shared contract", () => {
  const next = structuredClone(inventory);
  next.adapters.push("future-harness");
  assert.throws(() => validateInventory(next), /every registered adapter/);
  for (const contract of next.contracts) contract.adapters.push("future-harness");
  validateInventory(next);
  const incomplete = coverageReport(next, observations());
  assert.equal(incomplete.complete, false);
  assert.ok(incomplete.contracts.filter(row => row.adapter === "future-harness").every(row => row.outcome === "not_run"));
  const complete = [...observations(), ...next.contracts.map(contract => ({
    name: contractName(next, "future-harness", contract.id), outcome: "passed",
  }))];
  assert.equal(coverageReport(next, complete).complete, true);
  next.adapters.push("INVALID adapter");
  assert.throws(() => validateInventory(next), /valid additional adapters/);
});

test("missing, skipped, todo, failed or duplicate execution cannot establish full conformance", () => {
  const cases = [
    { mutate: rows => rows.slice(1), expected: "not_run" },
    { mutate: rows => [{ ...rows[0], outcome: "excluded" }, ...rows.slice(1)], expected: "excluded" },
    { mutate: rows => [{ ...rows[0], outcome: "failed" }, ...rows.slice(1)], expected: "failed" },
    { mutate: rows => [...rows, rows[0]], expected: "duplicate" },
  ];
  for (const { mutate, expected } of cases) {
    const report = coverageReport(inventory, mutate(observations()));
    assert.equal(report.complete, false, expected);
    assert.equal(report.contracts[0].outcome, expected);
  }
});

test("renamed or unregistered scenarios cannot replace the registered coverage", () => {
  const rows = observations();
  rows[0].name = "[parity:unknown:pi] renamed";
  assert.equal(coverageReport(inventory, rows).complete, false);
  assert.equal(coverageReport(inventory, rows).unexpected.length, 1);
  assert.throws(() => contractName(inventory, "pi", "unknown"), /Unregistered/);
});

test("inventory rejects lost adapters, duplicate IDs and unowned gap entries", () => {
  const mutations = [
    value => { value.adapters.pop(); },
    value => { value.contracts.push(value.contracts[0]); },
    value => { value.gaps[0].workstream = ""; },
    value => { value.contracts[0].requirements = ["R99"]; },
    value => { value.gaps[0].status = "native-constraint"; },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(inventory);
    mutate(changed);
    assert.throws(() => validateInventory(changed), /Invalid parity inventory/);
  }
});

test("required conformance rejects filtering and external adapter snapshots before running fixtures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parity-preflight-"));
  const runner = fileURLToPath(new URL("../run-headless-conformance.mjs", import.meta.url));
  const env = { ...process.env, MINU_RUNTIME_CONFORMANCE_REQUIRED: "1" };
  delete env.NODE_TEST_CONTEXT;
  try {
    await assert.rejects(promisify(execFile)(process.execPath, [runner, "--test-name-pattern=pi"], { env }), error => {
      assert.match(error.stderr, /Required conformance must run without a name filter/);
      return true;
    });
    await assert.rejects(promisify(execFile)(process.execPath, [runner], { env: { ...env, MINU_RUNTIME_CODEX_TEST_ROOT: directory } }), error => {
      assert.match(error.stderr, /same Runtime checkout/);
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Node reporter observes actual pass, skip and todo events without treating them alike", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parity-reporter-"));
  try {
    const fixture = join(directory, "events.test.mjs"), output = join(directory, "results.json");
    await writeFile(fixture, `import test from "node:test";
test("passed", () => {});
test("skipped", { skip: true }, () => { throw new Error("must not run"); });
test("todo", { todo: true }, () => {});
`);
    // This is an independent test-runner process, not a child test worker.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    await promisify(execFile)(process.execPath, ["--test",
      `--test-reporter=${fileURLToPath(new URL("./reporter.mjs", import.meta.url))}`,
      `--test-reporter-destination=${output}`, fixture], { env });
    const result = JSON.parse(await readFile(output, "utf8"));
    assert.deepEqual(result.observations, [
      { name: "passed", outcome: "passed" }, { name: "skipped", outcome: "excluded" }, { name: "todo", outcome: "excluded" },
    ]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
