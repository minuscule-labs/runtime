# Claude Code exact turn steering

Owned Claude Code sessions implement `steerTurn(sessionId, expectedTurnId, input)` through their public API, owner-scoped managed facade, authenticated worker and native handle. The caller's reviewed Runtime ID is preserved; a later active turn is never substituted. Text guidance follows a separate native-hook path, rather than the legacy streaming `steer` input channel.

## Native acceptance boundary

The pinned Agent SDK 0.3.321 and bundled Claude Code 2.1.321 expose a native `prompt_id` on `UserPromptSubmit`, `PostToolUse` and `Stop` hooks. Controlled native checks confirm that this ID stays stable through the same turn's tool/Stop callbacks, including a continuation caused by Stop-hook additional context.

Runtime registers only its own SDK callbacks. A main-thread `UserPromptSubmit` callback must match the native session, caller input, active execution object and a valid native prompt UUID before that execution becomes steerable. Subagent callbacks, canceled callbacks and unknown/missing prompt IDs cannot establish support. Capability is advertised only after native callback verification; saved configuration or method presence is insufficient. A new native prompt cannot rebind pending guidance from a still-observed earlier execution, even if its text happens to match.

`steerTurn` admits bounded guidance into the verified execution's hook-only queue. Acceptance means Runtime accepted it for that exclusive delivery path; it is not proof of model application. At the next matching main-thread tool-completion or Stop callback, Runtime drains the queue into `hookSpecificOutput.additionalContext`. The response is correlated to a native callback and the same native prompt ID; it cannot become a new streamed user prompt. A Stop response causes the same native turn to continue so the model can consider the guidance.

Completion, cancellation and shutdown discard undelivered guidance. Delivery also checks the current execution and prompt ID, so a delayed callback cannot consume another turn's queue. Queue admission is bounded by message count, UTF-8 bytes and serialized context size, including room for native history's rendered copy. No permission/classifier context is returned, and no execution policy is changed.

The existing isolation settings remain intact: native checks show that explicitly registered SDK callbacks still operate while configured hooks remain disabled. A fixture-configured marker hook stays inactive under isolation while Runtime steering succeeds. Native producers that never supply verified prompt-ID callbacks remain unavailable for exact steering and continue to support ordinary input and legacy controls.

The worker rejects a stale/unsupported reviewed target with an explicit non-delivery marker. The client preserves only that authenticated marker and the public managed facade preserves the fixed-text rejection type. Transport loss, generic native errors and unknown responses never become a claim of non-delivery or an automatic retry.

## Native history and recovery

Native hook delivery is persisted as a chained `hook_additional_context` attachment, followed by a `stop_hook_summary` record for Stop. The native handle records the context prepared for each matching callback response; the managed worker uses those hashes, alongside legacy streaming guidance hashes, when validating persisted settlement. A prepared callback response is not itself proof of native persistence or model application. No manifest format or native-history rewrite is introduced.

Completed-input validation accepts Runtime hook contexts only with the exact recorded hash and supported hook event. Delivery counts are retained so repeated identical guidance cannot be forged beyond its recorded multiplicity. A recorded Stop context may reopen its own response for the native continuation; a narrow Stop summary may advance the completed bookkeeping leaf. Unrecorded contexts, wrong chains, hidden later input, compaction and unknown system records remain refused. Resume reads validate structure without fabricating prior deliveries or replaying guidance.

## Verification and adoption

Focused checks cover execution/native-prompt matching, bounded delivery, stale native rebinding, queue disposal, capability projection, delayed worker requests, unverified producers, recorded history and existing streaming/image/resume behavior. Bundled-engine tests use a local synthetic Messages endpoint to verify Stop and tool-completion delivery, cold resume, interruption before delivery, and isolation of configured hooks. They do not use a real model provider.

The same reviewed-target conformance scenario runs against Pi, Codex and Claude Code. Channels additionally checks all three adapters through Relay using an explicit built Runtime root. Channels must pin a Runtime commit containing this implementation before shipping support. Missing fixtures or failed eligibility after method adoption are failures.

```bash
pnpm exec tsc -b packages/claude-code
node --test packages/claude-code/dist/test/turn-steering.test.js packages/claude-code/dist/test/worker-protocol.test.js
node --test packages/claude-code/dist/test/exact-steering.test.js
node test/run-headless-conformance.mjs --test-name-pattern='parity:exact-turn-steering:'
```

Required CI, Linux execution, packaged/installed adoption and real-provider acceptance remain separate gates. Dependency changes must rerun the native prompt-ID, hook-continuation and history/resume checks. Legacy session steering remains a distinct API; Channels uses the reviewed-target method exclusively.
