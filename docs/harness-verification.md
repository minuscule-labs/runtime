# Harness verification

Use one public Runtime contract for Pi, Codex, Claude Code and future adapters. Native transports and transcript formats differ, so fixtures translate native protocols while shared tests assert user-visible behavior. Passing a fixture is evidence about that contract and source revision; it does not establish a real model call, a shipped artifact or adoption by an existing worker.

## Development checks

Build affected adapters, then select the smallest behavior check. These commands use the existing TypeScript and Node runners; no additional framework is needed.

```sh
# Tool text projection and Pi's observed selection after setter success.
pnpm exec tsc -b packages/codex packages/pi
node --test --test-name-pattern='dynamic tool inputText|message projection' packages/codex/dist/test/runtime.test.js
node --test packages/pi/dist/test/selection.test.js

# Shared history, retry/conflict and live reconnect through actual worker transports.
pnpm exec tsc -b packages/codex packages/pi packages/claude-code
node test/run-headless-conformance.mjs --test-name-pattern='parity:(settled-tool-history|managed-history-reconnect):'
pnpm test:parity-inventory

# Codex's clean cold-resume contract, currently Darwin only.
node --test --test-name-pattern='managed MCP history' packages/codex/dist/test/managed-runtime.test.js
```

A focused run writes `dist/parity-report.json` with unexecuted contracts explicitly marked. Required CI runs all registered contracts without filters from the same checkout on Ubuntu and macOS. It preserves native platform exclusions as limitations; a Darwin-only lifecycle test skipped on Ubuntu is not Linux lifecycle evidence. The [inventory](../test/contracts/parity.json) is the executable coverage index and outstanding gap ledger.

## Native history and lifecycle review

| Boundary | Verify | Counterexample that must fail |
| --- | --- | --- |
| Input settlement | Acceptance, native completion and public terminal result remain distinct; matching retained turn IDs do not resend. | Setter/dispatch acknowledgement alone becomes completion; conflicting input reuses an ID. |
| Tool projection | Text and `inputText` survive; image/reasoning/metadata are omitted as specified. Check empty, large and clipped results, structured MCP envelopes and parallel completion order. | Public text is silently empty, or non-text payload leaks into text. |
| Transcript identity | Validate the engine-owned session/transcript, item identities, order and original workspace. Compare semantic projections only where the native format demonstrably transforms them. | A different tool name, item ID, user/assistant text, ordering or native session is accepted. |
| Clean suspend | Seal admission, verify history, await owned native exit and confirm final persisted history before granting cold resume. | An offline status or copied manifest substitutes for actual process absence. |
| Fresh consumer | Reconnect to a living worker without a new native input. Separately test stopped-worker cold resume with history and a follow-up. | Live reconnect is presented as cold-resume proof; recovery replays an uncertain input. |
| Authority | Wrong owner/generation cannot route input, resume, mutate or destroy another session. | A valid-looking saved snapshot grants current lifecycle authority. |
| Selection | Validate model/provider and reasoning against native catalog and observed selected state before readiness. Preserve native defaults only when omitted. | Successful setter response hides ignored, missing or changed selection. |
| Workspace changes | A legitimate in-session `cd` does not rewrite the original launch identity or invalidate structurally valid native history. | Mutable message cwd rebases ownership or causes silent fresh-session fallback. |
| Recovery | Preserve native history and uncertainty; require explicit recovery where continuity cannot be proved. | “Recovered” claims the original private thread when only public context seeded a fresh session. |

Codex compares stable completed tool identity across live/persisted MCP representation changes while retaining exact non-MCP text checks and full persisted-item hashing across shutdown. Pi validates its owned journal identity/structure without trying to mirror every evolving native payload. Claude validates the finalized native chain and committed input/final leaf after owned process absence. These are distinct engine contracts; do not impose byte equality between unrelated live and saved representations.

Adapter-specific tests remain necessary: Pi `managed-sessions.test.ts`, `selection.test.ts` and `host-tools.test.ts`; Codex `runtime.test.ts`, `managed-runtime.test.ts` and `host-tools.test.ts`; Claude `native-history.test.ts`, `managed-runtime.test.ts` and `host-tools.test.ts`. Shared live reconnect does not replace cold-resume, race or corrupted-history tests.

## Real native and release acceptance

Run genuine-provider checks deliberately, outside default CI, using disposable owned workspaces and native-owned authentication. Preflight the executable version, exact model availability and fixture tool permissions without a model call. Record attempts before dispatch; an uncertain result must not trigger an automatic paid retry. Never copy global authentication into evidence, dump raw native manifests or weaken the application's permission policy to make a test pass.

For each supported native profile, perform this bounded acceptance sequence:

1. Record source revision or downloaded artifact SHA-256/embedded Runtime pin, OS, architecture, Node, actual native CLI version and explicit model/reasoning. A dependency version or synthetic peer's advertised version is not the native executable version.
2. Start an owner-scoped managed session in a private fixture workspace. Read a controller-created random codeword file with the intended native read tool and return its value. The prompt names the file but does not contain the codeword. Require actual successful tool execution and a completed turn.
3. Cleanly suspend and verify native exit plus verified transcript identity. Construct a fresh Runtime consumer and resume the same Runtime ID and engine-specific history identity. Pi may rotate its active native session ID; its transcript identity must remain stable.
4. Ask for the previous codeword without tools. Require the correct answer and no replay or additional tool call. Suspend again, destroy only Runtime metadata and verify owned process cleanup. Preserve engine-owned history according to its lifecycle contract.
5. For Codex MCP changes, additionally use a synthetic local tool with short public text and large structured content that native persistence wraps/clips. Exercise concurrent calls completing in the reverse of received order. Preserve exact tool IDs/names/order and verify the finalized persisted digest after shutdown.

Existing opt-in native engine smoke tests are available separately:

```sh
pnpm exec tsc -b packages/codex packages/claude-code
MINU_CODEX_REAL_SMOKE=1 node --test packages/codex/dist/test/real-smoke.test.js
MINU_CLAUDE_REAL_SMOKE=1 node --test packages/claude-code/dist/test/real-smoke.test.js
```

Those tests make real model calls using the native login and include write/image actions in their disposable workspace; inspect them before choosing that broader scope. They are not substitutes for the specific codeword/MCP sequence above. Pi has controlled native RPC coverage and release-specific genuine acceptance. The reusable [native harness runner](native-harness-runner.md) now provides the common two-prompt read/suspend/cold-resume/recall sequence for all three adapters, with model-free preflight and optional checksum-verified artifact mode. It runs only by explicit opt-in; its controlled runner contracts run in required CI. It does not replace MCP clipping/parallel stress, platform-specific behavior or the broader release gates.

For a Channels release, follow Channels' `docs/releasing.md`: exact Runtime main and Channels main CI, immutable tag, checksum-verified uploaded artifact, required isolated Pi and native-surface acceptance, affected native harness acceptance, publication, and installed readiness/adoption. Reuse prior native evidence only when component bytes, relevant dependency declarations, engine version and tested behavior remain applicable; state the reused scope. Existing workers retain loaded code until explicitly restarted. Never infer their adoption from the service package version alone.

## Future adapter admission and evidence

Add the adapter to the inventory and every shared scenario, implement explicit protocol factories, and add adapter-specific lifecycle/history/selection counterexamples. Factories must fail on unknown IDs. Full reporting must fail on missing, skipped, todo, duplicate, failed or unregistered shared callbacks. New adapters must not reduce the baseline adapters' coverage.

Each review/release record should include the trigger, affected native boundary, minimal reproduction, exact fix, failing-before/passing-after checks, source/CI references, native evidence scope, platform gaps, artifact checksum and installed adoption where applicable. Use sanitized summaries and durable source/CI links. Keep raw private transcripts, prompts, credentials and temporary evidence outside the repository. List unsupported, partial and unverified cases explicitly; passing refusal does not close missing functionality.
