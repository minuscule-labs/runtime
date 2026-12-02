import test from "node:test";
import { contractName, loadInventory } from "./inventory.mjs";

const inventory = await loadInventory();

/** Metadata only: the callback still exercises the real public adapter and worker. */
export function contractTest(adapter, id, options, callback) {
  return test(contractName(inventory, adapter, id), options, callback);
}
