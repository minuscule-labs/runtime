import assert from "node:assert/strict";
import test from "node:test";
import { nativeAuthenticationError, nativeAuthenticationErrorMessage, RuntimeAuthenticationRequiredError } from "../src/authentication.js";

test("native auth metadata is bounded and distinct from network, permission, billing and arbitrary text", () => {
  for (const value of [{ httpStatusCode: 401 }, { type: "authentication_error" }, { code: "invalid_grant" },
    { codexErrorInfo: "unauthorized" }, { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }]) assert.equal(nativeAuthenticationError(value), true);
  for (const value of [{status:403}, {status:429}, {status:500}, {code:"ECONNRESET"}, {message:"401 quoted by a model"},
    {type:"tool_result",content:"401 authentication_error"}, "authentication_error", null]) assert.equal(nativeAuthenticationError(value), false);
  const cycle: Record<string, unknown> = {}; cycle.error = cycle;
  assert.equal(nativeAuthenticationError(cycle), false);
  assert.equal(nativeAuthenticationErrorMessage("401 authentication_error PRIVATE_DATA"), true);
  assert.equal(nativeAuthenticationErrorMessage("Error: 401 token expired"), true);
  assert.equal(nativeAuthenticationErrorMessage("No API key for anthropic/claude"), true);
  assert.equal(nativeAuthenticationErrorMessage("OAuth token has expired; use /login"), true);
  for (const text of ["Network fetch failed while refreshing OAuth", "Tool returned 401", "403 forbidden", "4010 arbitrary", "Please run /login", "Quote: 401 invalid API key"]) assert.equal(nativeAuthenticationErrorMessage(text), false);
});

test("auth-required errors expose only fixed adapter-specific guidance", () => {
  for (const adapter of ["claude-code", "codex", "pi"] as const) {
    const error = new RuntimeAuthenticationRequiredError(adapter);
    assert.equal(error.failureCode, "authentication_required");
    assert.match(error.message, /authentication required/);
    assert.match(error.message, adapter === "claude-code" ? /`claude`/ : adapter === "codex" ? /`codex login`/ : /`\/login`/);
  }
});
