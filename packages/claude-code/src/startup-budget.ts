/** Native preparation shares one startup window. Process-exit verification has its
 * own allowance; callers must also allow transport/publication overhead. */
export function claudeCodeStartupAllowances(options: { startupTimeoutMs?: number; shutdownTimeoutMs?: number; managedTimeoutMs?: number } = {}) {
  const startupMs = options.startupTimeoutMs ?? 30_000;
  const shutdownMs = options.shutdownTimeoutMs ?? 10_000;
  const bounded = (value: number) => Math.min(2_147_483_647, value);
  // A failed probe and a failed native open must each be allowed to prove exit.
  const preparationMs = startupMs + 2 * shutdownMs;
  const readinessMs = bounded(Math.max(options.managedTimeoutMs ?? 15_000, preparationMs + 5_000));
  return {
    readinessMs,
    // A cold image turn first probes image support, before native open begins.
    // Its independent initialization and verified exit must fit the same outer wait.
    startTurnMs: bounded(startupMs + shutdownMs + preparationMs + 10_000),
    resumeMs: bounded(readinessMs + 10_000),
  };
}
