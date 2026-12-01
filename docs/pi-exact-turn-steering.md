# Pi exact turn steering

Owned Pi RPC workers now implement `steerTurn(sessionId, expectedTurnId, input)`. The ID is the caller's stable `startTurn` ID. The public client, authenticated worker bridge and owned native writer all preserve the reviewed target. Guidance remains text-only. Attached TUI sessions and workers without verified native queue observations remain unavailable.

## Native boundary decision

The pinned Pi 0.84.3 RPC `steer` command has no expected-turn argument. Its native `AgentSession.steer` expands text synchronously, inserts the guidance into the native steering queue and acknowledges it. Its RPC state exposes `isStreaming` and `pendingMessageCount`; `agent_settled` follows native run settlement. Queue insertion while idle is possible, so a preceding local `working` check is insufficient.

Runtime owns the sole native input writer for this mode. It supplies the missing target boundary by keeping new input closed until outstanding steering RPCs finish and a subsequent native state query confirms the exact native session is idle with zero pending messages. This protects both guidance that was queued inside the run and guidance whose write raced native completion.

1. Startup requires typed queue observations from the exact native session. A verified nonempty or running startup queue is refused; absence of queue observations retains legacy operation without advertising exact steering.
2. A new prompt reserves one execution object before asynchronous preparation. Writing `prompt` is not acceptance: steering is refused until Pi acknowledges prompt preflight successfully.
3. Exact steering validates the expected ID and captures the dispatched, accepted execution. Preparing, canceling, completed, unavailable and stale executions reject before any native write. A replacement execution cannot inherit an earlier request.
4. Every native steering request is registered before its write. Native completion synchronously closes steering admission, then waits for those requests to finish before querying native state. Legacy session steering on these workers uses the same barrier.
5. A native acknowledgment observed after completion or cancellation yields an uncertain steering outcome. It cannot be relabeled as an explicit pre-dispatch refusal.
6. A turn releases Runtime admission only after the native state confirms idle and zero pending input. Prompt-dispatch failure uses the same verification. Unknown state, read failure, a running native engine, or leftover guidance fences the worker offline; subsequent prompts remain rejected until explicit worker recovery. Runtime does not silently replay guidance, clear a queue, replace history, or restart a session.

Successful steering means the owned worker accepted guidance into the reviewed execution's exclusively fenced delivery path. It does not guarantee that the model applied the guidance. A later poisoned-queue observation can make that worker unavailable even after acknowledgment; safety is preserved by refusing later input. Ordinary native history may retain previously consumed guidance.

The authenticated `/steer-turn` endpoint returns an explicit `steeringOutcome: "not_delivered"` only for known pre-dispatch refusals. Native failures and lost responses remain uncertain. Capability propagation is additive: `exactTurnSteering` is true only for workers implementing this barrier and false when the worker is offline. Existing attached and old-worker behavior remains available for ordinary input.

## Verification

`packages/pi/test/turn-steering.test.ts` checks execution identity, preflight/cancellation rejection, acknowledgment/settlement ordering and honest native-state evidence. `steering-worker.test.ts` traverses the public adapter and managed worker using a controlled RPC peer, with file-controlled barriers rather than timing assumptions. It covers late acknowledgments, pending guidance, refusal of the next prompt and legacy-worker compatibility.

`native-steering.test.ts` runs the actual pinned Pi CLI against a loopback synthetic OpenAI-compatible model. It observes guidance consumed inside A, then a separate B input without an extra native turn. It also confirms the real native idle-queue failure mode and the verification barrier's refusal of that queue. No real provider credentials or external model calls are used.

The shared conformance runner registers reviewed-target steering for Pi, Codex and Claude Code. Channels' cross-repository integration checks the adapters through Relay against an explicit built Runtime root. Channels must pin a Runtime commit containing this implementation before shipping Pi support. Once the selected Runtime exposes Pi's public method, missing fixtures or failed eligibility are errors.

Focused checks from the Runtime root:

```bash
pnpm exec tsc -b packages/pi
node --test packages/pi/dist/test/turn-steering.test.js packages/pi/dist/test/steering-worker.test.js packages/pi/dist/test/native-steering.test.js
node test/run-headless-conformance.mjs --test-name-pattern='parity:exact-turn-steering:'
```

Required CI, supported-platform coverage, packaged/installed adoption and real-provider acceptance remain separate. Changing the Pi native dependency requires rerunning the native queue/consumption test; the implementation relies on its synchronous queue admission and ordered state semantics, not on a field name alone.
