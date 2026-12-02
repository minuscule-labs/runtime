# Adapter parity and conformance

The [functionality requirements](runtime-functionality-matrix.md) remain the completion target. The [parity inventory](../test/contracts/parity.json) indexes an initial set of shared executable contracts and known gaps. It is not a claim of complete R01–R44 coverage or real-provider acceptance.

The index now includes seven scenario groups across all three adapters, twenty-one adapter/scenario combinations in total. [Pi steering](pi-exact-turn-steering.md) and [Claude steering](claude-exact-turn-steering.md) record their native boundaries and verification. Attached Pi support remains an explicit gap. Source support, CI evidence, the Channels dependency pin and installed adoption remain separate.

`pnpm test:parity-inventory` validates the inventory and reporting rules. `pnpm test:headless` builds Runtime and runs the existing headless suite across all three adapters. Required CI runs the built suite directly after package checks, with `MINU_RUNTIME_CONFORMANCE_REQUIRED=1`; it rejects filters and external Codex snapshots.

For focused development after an affected build:

```bash
node test/run-headless-conformance.mjs --test-name-pattern='parity:nonblocking-activity:'
```

A focused run explicitly reports unexecuted contracts. It does not establish full conformance. A full run fails if a registered adapter/scenario is missing, skipped, todo, duplicated or failed, or if an unregistered parity scenario appears. Ordinary adapter-specific headless tests still run and must pass; their results do not substitute for another adapter's shared contracts.

The generated `dist/parity-report.json` records shared outcomes, remaining gaps, source revisions, dirty-source status, dependency lock hash, OS, Node version and evidence scope. CI uploads it per platform. Protocol fixtures and the bundled Claude engine with a local synthetic provider are distinct from real-provider acceptance. Source CI also does not establish packaged or installed worker adoption.

To add a shared contract, add its requirement IDs, session mode, source test file and applicable adapters to the inventory, then register its existing Node test callback with `contractTest`. Exercise actual public adapters and worker transports; adapter fixture factories should model native protocol differences, not implement missing adapter behavior. Extend adapter-specific race tests at the boundary they protect.

Known missing/partial/unverified features retain a workstream and concrete follow-up. A passing refusal test does not close an implementation gap. Native constraints require evidence; a missing optional method is implementation debt. Changes that reduce previously supported coverage or add exclusions must be explicit in review. The inventory does not set running workers' live capabilities.

Expand this initial index with managed lifecycle, turns/history, skills/images, observation and native host-tool scenarios as they gain shared assertions. Preserve focused local verification and use required CI for combined evidence rather than running every adapter suite after each edit.
