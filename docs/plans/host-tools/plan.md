# Owned native host tools

The Channels user authorized native focused-task delegation, narrow child context,
durable result return and continuation in the same main session. Runtime needs a
small trusted invocation port; observed tool events are not authorization. This
worktree starts at the exact Channels Runtime pin `8239db9`, also current Runtime
main. Preserve unrelated primary Runtime changes.

- [x] Add bounded JSON-only host tool declarations to the managed launch contract.
  Persist declarations for resume, never callback credentials or user API keys.
- [x] Add exact-owner, existing-worker callback configuration. Volatile numeric
  loopback origin/token; no discovery, start, resume or arbitrary remote transport.
- [x] Load a built-in extension into owned Pi workers only when declarations exist.
  The extension receives only its private worker bridge capability. The worker
  attaches the actual active operation ID; model arguments cannot supply authority.
- [x] Bound requests/results/concurrency and own HTTP cancellation. Reject idle,
  changed/cancelled turns, origin/host/credential mismatches and undeclared tools.
- [x] Validate real SDK extension invocation plus fixture worker round trips,
  owner mismatch, lifecycle/cancellation and credential-safe errors. Use focused
  core/Pi files and type checks; required CI supplies broad integration coverage.
- [ ] Document capability/support boundaries, required CI and merge. Channels
  advances its Runtime pin only to the verified merged commit.

Expected files: core `host-tools.ts` (new), `index.ts`; Pi `host-tools.ts` and
`host-tools-extension.ts` (new), `pi-rpc.ts`, `client.ts`, `server.ts`,
`managed-sessions.ts`, `owned-worker.ts`; focused core/Pi host tool tests and
existing fixture adjustments if needed. Runtime contains no Channels business
policy, database access, task scheduler or MCP catalog. Other adapters remain
explicitly unsupported for native invocation until they implement this port.

Focused verification: `pnpm exec tsc -b packages/pi --pretty false`; all six
`host-tools.test.js` cases passed, including actual SDK command/tool registration
and an owned subprocess round trip plus resume. Existing managed-session (14)
and headless interaction (13) cases passed. No local workspace-wide suite.
Required PR CI remains the integration gate.
