/** A refusal made before the native steering write. All later failures stay uncertain. */
export class PiSteeringRejectedError extends Error {
  readonly steeringOutcome = "not_delivered" as const;
}

export interface PiSteeringTurn {
  operationId: string;
  dispatched: boolean;
  accepted: boolean;
  canceling: boolean;
  nativeSettled: boolean;
  steering: Set<Promise<unknown>>;
}

type NativeRpc = { request(type: string, fields?: Record<string, unknown>): Promise<unknown> };

/** Native queue observations are mandatory; absence must never become an empty queue. */
export function nativeQueueState(value: unknown, sessionId: string): { pending: number; working: boolean } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const state = value as Record<string, unknown>;
  if (state.sessionId !== sessionId || typeof state.isStreaming !== "boolean"
    || !Number.isSafeInteger(state.pendingMessageCount) || (state.pendingMessageCount as number) < 0) return undefined;
  return { pending: state.pendingMessageCount as number, working: state.isStreaming };
}

/** The owned worker is the sole native input writer. Keep every write attached to its execution. */
export async function steerOwnedTurn(rpc: NativeRpc, current: () => PiSteeringTurn | undefined,
  expectedTurnId: string, input: string): Promise<void> {
  const turn = current();
  if (!turn || turn.operationId !== expectedTurnId || !turn.dispatched || !turn.accepted || turn.canceling || turn.nativeSettled) {
    throw new PiSteeringRejectedError("Expected Pi turn is no longer steerable");
  }
  // Register before invoking RPC so even synchronous completion cannot bypass the barrier.
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  turn.steering.add(pending);
  try {
    await rpc.request("steer", { message: input });
    if (current() !== turn || turn.nativeSettled || turn.canceling) {
      throw new Error("Pi steering outcome is uncertain: the target settled during native delivery");
    }
  } finally { turn.steering.delete(pending); release(); }
}

/** Close admission synchronously, then confirm native quiescence before allowing any later prompt. */
export async function settleOwnedTurn(rpc: NativeRpc, turn: PiSteeringTurn, sessionId: string): Promise<void> {
  turn.nativeSettled = true;
  await Promise.all([...turn.steering]);
  const state = nativeQueueState(await rpc.request("get_state"), sessionId);
  if (!state || state.working || state.pending !== 0) {
    throw new Error("Pi native guidance queue is unverified; explicit worker recovery is required");
  }
}
