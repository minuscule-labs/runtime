/** Fixed public guidance; never include native diagnostics, account details or credentials. */
export function authenticationRequiredMessage(adapter: "claude-code" | "codex" | "pi"): string {
  switch (adapter) {
    case "claude-code": return "Claude Code authentication required; sign in using `claude` or renew the configured provider credentials";
    case "codex": return "Codex authentication required; use `codex login` for OpenAI or renew the configured provider credentials";
    case "pi": return "Pi authentication required; open `pi` and use `/login` or renew the configured provider credentials";
  }
}

export class RuntimeAuthenticationRequiredError extends Error {
  readonly failureCode = "authentication_required" as const;
  constructor(adapter: "claude-code" | "codex" | "pi") {
    super(authenticationRequiredMessage(adapter));
    this.name = "RuntimeAuthenticationRequiredError";
  }
}

/** Only call on model-error metadata from the native protocol, never tool output or assistant text. */
export function nativeAuthenticationError(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return false;
  const error = value as Record<string, unknown>;
  if ([error.status, error.statusCode, error.httpStatusCode].includes(401)) return true;
  if ([error.code, error.type, error.codexErrorInfo].some(code => typeof code === "string"
    && ["unauthorized", "authentication_error", "authentication_failed", "invalid_api_key", "token_expired", "invalid_grant"].includes(code))) return true;
  return [error.error, error.data, error.codexErrorInfo, error.httpConnectionFailed].some(child => nativeAuthenticationError(child, depth + 1));
}

/** Some native model RPCs expose only an HTTP-prefixed error string. Do not inspect ordinary reply/tool text. */
export function nativeAuthenticationErrorMessage(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const message = value.slice(0, 512).trimStart().replace(/^Error:\s*/, "");
  return /^401(?:\s|:|$)/.test(message)
    || /^No API key (?:found )?for [A-Za-z0-9_.-]+(?:[\/.:\s]|$)/.test(message)
    || /^OAuth (?:token|credentials) (?:has |have )?(?:expired|been revoked)(?:[.\s;:]|$)/.test(message);
}
