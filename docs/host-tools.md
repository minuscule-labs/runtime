# Owned host tools

Pi managed sessions can opt into at most four JSON-schema tool declarations with
`AgentStartConfig.hostTools`. The owner configures an existing worker using
`configureHostTools(managedSessionId, ownerId, { origin, token })`. This operation
does not discover, create, resume, replace or send to a session. Other adapters do
not implement this port yet; callers must check support before offering tools.

Declarations are retained for explicit resume. The callback target is volatile,
numeric HTTP loopback only, and must be configured again on a resumed worker.
Neither callback credentials nor a user API key belong in launch configuration,
prompts, messages or result data. The host must keep its server/token private,
validate the actual binding and turn on every call, and enforce business policy.

The built-in extension receives a separate worker-local capability. It calls the
worker with `{ toolName, toolCallId, arguments }`. Only the worker adds its current
`operationId`, forwarding a POST to the owner's `/invoke`. The callback responds
with JSON task data, which becomes a native tool result. Idle workers, undeclared
tools, model-supplied authority fields and changed turn objects are rejected.
An event observer's tool activity is not an authenticated invocation.

Requests/results are limited to 64 KiB, declarations to 16 KiB, concurrency to
four, and each invocation defaults to five minutes. A trusted tool declaration
can supply `timeoutMs` (a nonnegative integer); zero delegates the execution
deadline to the authenticated host. This is launch configuration, never a model
argument. Request-body admission and discovery remain bounded. Abort owns request/response sockets;
turn replacement, callback revocation, caller cancellation and shutdown fence
late results. Errors do not expose callback URLs, credentials or upstream bodies.
Configuration does not grant the host permission to resume a stopped parent.

This is an execution port, not an MCP transport, task scheduler or collaboration
database. Durable task identity, retry/recovery semantics, access checks, result
publication and safe parent continuation remain the host's responsibility.
