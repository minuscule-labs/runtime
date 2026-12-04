import { readFile, access } from "node:fs/promises";

export const inventoryUrl = new URL("./parity.json", import.meta.url);

export function validateInventory(inventory) {
  const fail = message => { throw new Error(`Invalid parity inventory: ${message}`); };
  const unique = values => new Set(values).size === values.length;
  const nonempty = value => typeof value === "string" && value.trim().length > 0;
  if (inventory?.version !== 1 || !Array.isArray(inventory.adapters)
    || !unique(inventory.adapters) || inventory.adapters.some(adapter => typeof adapter !== "string" || !/^[a-z][a-z0-9-]+$/.test(adapter))
    || !["pi", "codex", "claude-code"].every(adapter => inventory.adapters.includes(adapter))) fail("expected all three baseline adapters and valid additional adapters");
  if (!nonempty(inventory.requirementsDocument)) fail("missing requirements document");
  if (!Array.isArray(inventory.contracts) || !inventory.contracts.length || !Array.isArray(inventory.gaps)) fail("expected contracts and explicit gaps");
  const entries = [...inventory.contracts, ...inventory.gaps];
  if (!unique(entries.map(entry => entry.id))) fail("duplicate ID");
  for (const entry of entries) {
    if (!/^[a-z][a-z0-9-]+$/.test(entry.id ?? "")) fail("invalid ID");
    if (!Array.isArray(entry.requirements) || !entry.requirements.length || !unique(entry.requirements)
      || entry.requirements.some(id => !/^R(?:0[1-9]|[1-3][0-9]|4[0-4])$/.test(id))) fail(`${entry.id}: invalid requirement`);
    if (!Array.isArray(entry.adapters) || !entry.adapters.length || !unique(entry.adapters)
      || entry.adapters.some(adapter => !inventory.adapters.includes(adapter))) fail(`${entry.id}: invalid adapters`);
  }
  for (const contract of inventory.contracts) {
    if (inventory.adapters.some(adapter => !contract.adapters.includes(adapter))) fail(`${contract.id}: shared contract must cover every registered adapter`);
    if (!nonempty(contract.title) || !["owned", "managed", "attached"].includes(contract.mode)
      || !/^test\/[a-zA-Z0-9/_.-]+\.test\.mjs$/.test(contract.testFile ?? "") || contract.testFile.includes("..")) fail(`${contract.id}: invalid scenario scope`);
  }
  for (const gap of inventory.gaps) {
    if (!["missing", "partial", "unverified", "native-constraint", "later-phase"].includes(gap.status)
      || !nonempty(gap.workstream) || !nonempty(gap.followUp)) fail(`${gap.id}: gap needs a status and follow-up`);
    if (gap.status === "native-constraint" && !nonempty(gap.evidence)) fail(`${gap.id}: native constraint needs evidence`);
  }
  return inventory;
}

export async function loadInventory() {
  const inventory = validateInventory(JSON.parse(await readFile(inventoryUrl, "utf8")));
  for (const path of [inventory.requirementsDocument, ...inventory.contracts.map(contract => contract.testFile)]) {
    await access(new URL(`../../${path}`, import.meta.url));
  }
  return inventory;
}

export function contractName(inventory, adapter, id) {
  const contract = inventory.contracts.find(entry => entry.id === id);
  if (!contract?.adapters.includes(adapter)) throw new Error(`Unregistered parity contract: ${adapter}/${id}`);
  return `[parity:${id}:${adapter}] ${adapter}: ${contract.title}`;
}

/** Run outcomes stay separate from implementation debt; a refusal pass never closes a gap. */
export function coverageReport(inventory, observations) {
  validateInventory(inventory);
  const expected = new Set();
  const contracts = inventory.contracts.flatMap(contract => contract.adapters.map(adapter => {
    const name = contractName(inventory, adapter, contract.id);
    expected.add(name);
    const results = observations.filter(result => result.name === name);
    const outcome = results.length === 0 ? "not_run" : results.length > 1 ? "duplicate"
      : results[0].outcome === "passed" ? "passed" : results[0].outcome === "excluded" ? "excluded" : "failed";
    return { id: contract.id, adapter, requirements: contract.requirements, mode: contract.mode, outcome };
  }));
  const unexpected = observations.filter(result => result.name?.startsWith("[parity:") && !expected.has(result.name));
  const additionalTests = observations.filter(result => !result.name?.startsWith("[parity:"));
  return { version: 1, contracts, gaps: inventory.gaps, unexpected, additionalTests,
    complete: contracts.every(result => result.outcome === "passed") && unexpected.length === 0 };
}
