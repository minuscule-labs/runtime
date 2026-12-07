# Owned host tools

Pi, Codex and Claude Code managed sessions can opt into at most twelve JSON-schema
native tools using `AgentStartConfig.hostTools`. The owner configures an existing
worker with `configureHostTools(managedSessionId, ownerId, { origin, token })`.
Configuration does not discover, create, resume, replace or send to a session.
Check for the optional method before using it with an older adapter.

Declarations persist for explicit resume. Callback targets are volatile numeric
HTTP loopback capabilities and must be configured again on a cold worker. Neither
callback credentials nor user API keys belong in launch configuration, native
instructions/history, messages, diagnostics or tool results. The host validates
current binding/turn authority and enforces its own business policy on every call.
This protects the invocation boundary; it does not isolate processes running as
the same operating-system user.

## Native adapter paths

| Adapter | Registration and invocation |
| --- | --- |
| Pi | A built-in extension receives a separate worker-local capability and submits `{ toolName, toolCallId, arguments }`. The worker adds its actual active operation ID. |
| Codex | App-server dynamic tools are registered at native thread creation with experimental APIs enabled. Only the declared dynamic callback path is handled; unknown interactive/approval requests retain their refusal behavior. The callback matches the exact native thread, turn and call to its Runtime execution. |
| Claude Code | A private SDK-hosted MCP server exposes the original JSON schemas. The namespace is derived from the actual native session identity, so it remains stable across cold resume and avoids replacing user MCP names. The handler matches `claudecode/toolUseId` metadata to the ordered top-level SDK tool stream. Observations alone do not authorize a callback. |

Results return at the original pending tool boundary; no extra user message or
parent turn is synthesized. Hosts can declare a smaller catalogue for children,
such as read tools without further delegation. Idle, undeclared, stale and mismatched calls
fail before host effects. Claude rejects reuse of a native call ID by another
turn and retains at most 4096 native host-call identity tombstones per worker;
reaching that bound requires a new session rather than weakening the stale-call
fence. Native user/project integrations retain their existing configuration.

## Deadlines and cancellation

Requests/results are bounded at 64 KiB, declarations at 16 KiB, and concurrent
calls at four. Native-call responses are retained in a bounded live replay window;
matching requests reuse the pending/completed result, while conflicting reuse
rejects. Durable task identity and restart recovery remain the host's job.

For permission-sensitive reads, set trusted declaration property
`replayPolicy: "revalidate"`. A settled repeat of the same native call then invokes
the host again for current authorization; it cannot reuse the old response.
Matching pending duplicates reject instead of sharing that response, and changed
arguments still reject. The property is private transport policy, not a model
argument or Codex dynamic-tool field. Pi already makes a fresh host callback for
each invocation. Omit it to retain existing delegation replay behavior. This
does not recall data already delivered into a model's context.

`timeoutMs` is trusted launch configuration. Omission uses five minutes; zero
removes the Runtime invocation deadline and leaves timing to the authenticated
host. Body admission and configuration/read operations remain bounded.
Execution settlement/interruption, callback revocation, caller cancellation and
shutdown cancel physical upstream I/O and fence late results. Native errors never
expose callback credentials, URLs or upstream diagnostic bodies.

**Claude Code has an additional native maximum of 2,147,483,647 ms (about 24.9
days) per tool call.** Its `hostToolCapabilities` reports `unboundedWait: false`
and `maxCallMs`. Host-owned/Indefinite timing does not remove that native limit.
Host tools require the verified engine floor of Claude Code 2.1.311 within the
supported major version; older engines are refused before a prompt. The supported
SDK MCP path cannot disable the native ceiling. The owner approved this documented
limit for Channels delegation on 2026-12-01; Channels includes it in that harness's
tool description. Workspace deadlines and explicit cancellation still apply.
An adapter reporting a finite-only capability without a valid maximum is not
advertised an unbounded Channels task tool.

## Verification and availability

The source has focused invocation, worker, persistence, authority, cancellation,
consumer-reconnect and cold-resume coverage. Claude's real SDK/native engine was
exercised with a synthetic local provider, independently of genuine model calls.
The installed Codex 0.167.0 and Claude Code 2.1.311 each passed a genuine disposable
Channels main/child/test/report/continuation flow. Codex used `gpt-6.1-sol` (high);
Claude reported `claude-opus-5-5` with reasoning not verified. Both child tool
outputs show one passing temporary Node test.

These are working-source checks, not merged-source or installed-product claims.
The consumer Runtime pin, required combined CI, packaging/release verification and
installed-session adoption still need their normal gates. New declarations require
an explicit new session/replacement; ordinary restart/resume preserves the saved
declaration set. Existing API keys gain no permissions from this port.
