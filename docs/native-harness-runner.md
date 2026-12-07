# Native harness verification runner

`pnpm test:native` verifies a disposable managed session through the public Pi, Codex or Claude Code adapter. It uses the installed native CLI and its native-owned login. It does not copy credentials, send messages into existing Conversations, change an existing Runtime session, publish a release or update an installation.

Each history run attempts **two genuine prompts**: read an undisclosed random value through one native read tool, then recall it after clean suspend and cold resume through a fresh consumer. It checks native history identity, new worker PID, wrong-owner refusal, no replay/reread, a second clean suspension, physical worker/group absence, Runtime metadata destruction and unchanged native history bytes after destruction.

## Build and preflight

Use Node 22 or later and build the selected adapter and its core dependency. These are source builds, not a broad test run.

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -b packages/pi packages/codex packages/claude-code
pnpm test:native --help

pnpm test:native --adapter codex --provider openai --model gpt-6.1-sol \
  --reasoning medium --output /tmp/codex-native-preflight --preflight
```

The output parent must already exist; the output directory must be new and outside the Runtime checkout. Existing attempts are never overwritten. The directory is private (0700), with a sanitized `report.json` (0600). Native worker manifests and diagnostics in that directory remain private too. Do not upload the whole directory.

Preflight records the actual CLI version, validates the requested model/reasoning against native discovery, checks the private history-store layout and records source/executed-module fingerprints. It sends **zero model prompts**. Its report has mode `preflight` and cannot establish native history acceptance. If selection fails, the private report includes the offered model IDs and reasoning levels. Choose explicitly; the runner never falls back to another model.

## Run the native history check

Use a different new output directory for the genuine run:

```sh
pnpm test:native --adapter codex --provider openai --model gpt-6.1-sol \
  --reasoning medium --output /tmp/codex-native-history --allow-model-calls

pnpm test:native --adapter pi --provider openai-codex --model gpt-6.1-sol \
  --reasoning minimal --output /tmp/pi-native-history --allow-model-calls

# Use an exact model ID offered by the installed Claude CLI's preflight.
pnpm test:native --adapter claude-code --provider anthropic --model sonnet \
  --reasoning medium --output /tmp/claude-native-history --allow-model-calls
```

`--command /absolute/path/to/native-cli` selects an explicit installed executable. The examples are selections to preflight, not promises of account/model availability. Native-owned credential refresh and normal CLI bookkeeping remain the native CLI's responsibility.

Pi enables only its native `read` tool, disables extension/MCP/skill/context discovery and makes capability probes ephemeral. Codex uses Runtime's read-only sandbox with no selected skills and requests one `cat` command. Claude uses isolated settings and only `Read` with Runtime's read-only permission policy. Pi/Claude tool restrictions are not OS filesystem sandboxes; use a disposable account if that stronger isolation is required.

Both real prompts are recorded as attempts **before** native admission. A missing response, timeout, cancellation, changed history identity, unexpected tool or uncertain cleanup fails the run. There is no automatic prompt retry. SIGINT/SIGTERM request owned cleanup; a hard process kill can leave a `RUNNING` report and owned private resume material, which must not be treated as a pass. SDK launch/control deadlines still apply while an operation is in flight.

## Verify an exact installed artifact

Install the checksum-verified Channels tarball in a disposable prefix with scripts disabled, then use the same runner:

```sh
npm install --ignore-scripts --no-audit --no-fund --prefix /tmp/native-artifact-install /path/to/minu-channels.tgz
pnpm test:native --adapter codex --provider openai --model gpt-6.1-sol \
  --reasoning medium --output /tmp/codex-artifact-history --allow-model-calls \
  --package-root /tmp/native-artifact-install/node_modules/@minu/channels \
  --artifact /path/to/minu-channels.tgz --sha256 <accepted-64-character-digest>
```

Artifact mode checks the tarball hash, embedded Channels/Runtime pins and byte identity of the installed adapter/worker files before importing them. It rechecks those bytes, the runner source and native CLI version before publishing `PASS`. A package version alone is insufficient. The report identifies artifact-native evidence separately from source-native evidence. Artifact mode does not require source adapter builds. In artifact mode, the source fields identify the runner checkout; `artifact.runtimeCommit` identifies the SDK being tested.

This focused history check does not replace Channels' required source/main/tag CI, isolated-account Pi/data-reopen acceptance, browser/terminal acceptance, publication verification or installed-worker adoption. Codex MCP envelope/clipping and controlled reverse-order completion remain separate stress cases.

## Profiles, platforms and ongoing maintenance

The current profiles support Pi and Claude on macOS/Linux, and Codex clean cold resume on macOS. Unsupported hosts fail before launching native probes; they never become skipped passes. Run one adapter per invocation. Do not run genuine model calls in CI; the CLI rejects them when `CI` is set.

Profiles inspect only this run's owner-scoped manifests and native identity. Pi compares its immutable transcript ID, allowing its active native session ID to rotate. Claude compares the native session ID and its finalized native file. Codex compares the native thread ID and verified checkpoint, and uses the current `state_5.sqlite` index schema to locate only that exact thread's history file. A changed private native layout fails verification and needs a reviewed profile update.

`pnpm test:native-runner` exercises orchestration, opt-in/CI guards, no retries, identity changes, replay/reread, startup cleanup, history retention/rewrites, late identity changes, shell quoting and artifact byte mismatch without models. Required Runtime CI runs these focused contracts. The command builds only Pi and core for its controlled CLI/probe cancellation fixture; it does not call a real provider. A future adapter must have both the shared [parity contracts](adapter-parity.md) and an explicit native profile; unknown profiles cannot fall through to another adapter.

Reports retain source revision/dirty status, lock hash, executed module fingerprints, native version, selected model/reasoning, prompt attempts/completions, verification stage and cleanup uncertainty. They omit raw prompts, responses, native IDs, transcript content, credential values and raw native errors. Only a final `PASS` with mode `native_history`, the expected evidence scope and all required checks is history acceptance. Preflight, controlled tests, a partial `RUNNING` report and a failed cleanup are different evidence.
