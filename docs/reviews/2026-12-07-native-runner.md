# Native verification runner review — 2026-12-07

The existing guide described native history acceptance, but operators still needed per-release scripts. This change supplies `pnpm test:native` for model-free preflight, explicit native history checks and checksum-verified installed artifacts. See the [operator guide](../native-harness-runner.md) for commands and boundaries.

## Executed native evidence

All genuine runs below used macOS arm64 and Node 22.23.0, disposable workspaces and native-owned authentication. Each run attempted and completed two prompts; no failed genuine prompt was replayed.

| Scope | Native CLI | Selection | Result |
| --- | --- | --- | --- |
| Source Pi read/cold-resume/recall | Pi 1.4.0 | openai-codex / gpt-6.1-sol, minimal | PASS |
| Source Codex read/cold-resume/recall | Codex 0.167.0 | openai / gpt-6.1-sol, medium | PASS |
| Source Claude read/cold-resume/recall | Claude Code 2.1.311 | anthropic / sonnet, medium | PASS |
| Archived artifact Pi from a checkout without SDK builds or source dependencies | Pi 1.4.0 | openai-codex / gpt-6.1-sol, minimal | PASS |
| Final identity/byte-retention hardening, source Codex | Codex 0.167.0 | openai / gpt-6.1-sol, medium | PASS |

The first three source runs used runner commit `88bef74659a4750d92660dc9d9175819d8ed1546`. All three model-free preflights also passed after the cancellation correction at `41640a8f96806ff9c602e80ad306397cf5663fac`. That correction added abort checks without changing the native profiles, history controller or evidence reader.

The artifact run used the cancellation-corrected runner at `41640a8f96806ff9c602e80ad306397cf5663fac` and the published 0.0.57 tarball, SHA-256 `e43c0d1a82b7715e6c2f4b423b19de231baab954fc5f6de1a4b3c3868a6f1695`, with embedded Runtime pin `c94c0e94f60d52e433560218cd7b662e0482bec2`. It verified installed adapter/worker bytes before import and after completion. This covers the archived 0.0.57 artifact; another release requires its own exact-artifact evidence.

Final Codex validation at `76285bfa972f5390579b83d3a85091867831acf0` additionally required unchanged native identity after the second suspension and identical native history bytes before/after Runtime metadata destruction. The earlier source/artifact runs checked continued file existence; they are retained with that narrower scope.

## Runner counterexamples and CI

Fifteen focused controlled checks cover wrong output, native identity changes before and after recall, replay, reread, startup failure, uncertain cleanup, deleted/rewritten history, unknown profiles/platforms, opt-in/CI guards, output-directory reuse, shell quoting and changed artifact bytes. The CLI cancellation fixture uses the real Pi adapter against a local protocol peer and confirms the probe actually exits, with zero prompts.

Before correction, cancelling a gated preflight still exited successfully. The regression failed with exit 0 instead of 1; the fixed CLI records cancellation and exits unsuccessfully. Late identity changes and rewritten history likewise failed their new negative tests before the final controller hardening. The complete focused runner file passes afterward.

Required Runtime CI runs the controlled runner checks on Ubuntu and macOS alongside existing package and shared-contract verification. Genuine provider calls remain an explicit local action. Native Linux acceptance was not run in this review. Codex cold resume remains Darwin-only, and its private native index layout needs maintenance when the engine changes.

Raw reports, prompts, native IDs, manifests and diagnostics remain in private local evidence directories. No release tag, publication, live service installation or existing Conversation was changed by this work.
