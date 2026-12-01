import { RUNTIME_INPUT_LIMITS } from "@minu/runtime-core";

export class ClaudeCodeSteeringRejectedError extends Error {
  readonly steeringOutcome = "not_delivered" as const;
  constructor() { super("Expected Claude Code turn is unavailable for exact steering"); }
}

export const CLAUDE_TURN_GUIDANCE_PREFIX = "Runtime guidance for this turn:\n";

/** Nothing in this queue enters the SDK's streaming user-input channel. */
export class ClaudeTurnGuidance {
  private target?: object;
  private promptId?: string;
  private messages: string[] = [];
  private bytes = 0;
  verified = false;

  bind(target: object, promptId: string): void {
    if (this.target === target && this.promptId !== promptId) { this.close(target); return; }
    if (this.target !== target) { this.messages = []; this.bytes = 0; }
    this.target = target;
    this.promptId = promptId;
    this.verified = true;
  }
  accepts(target: object): boolean { return this.target === target; }
  enqueue(target: object, text: string): void {
    const bytes = Buffer.byteLength(text) + 2;
    const context = CLAUDE_TURN_GUIDANCE_PREFIX + [...this.messages, text].join("\n\n");
    if (this.target !== target || this.messages.length >= 64
      || this.bytes + bytes + Buffer.byteLength(CLAUDE_TURN_GUIDANCE_PREFIX) > RUNTIME_INPUT_LIMITS.textBytes
      // Native stores both context and its rendered wrapper in one bounded history row.
      || Buffer.byteLength(JSON.stringify(context)) * 2 + 8192 > RUNTIME_INPUT_LIMITS.textBytes) {
      throw new ClaudeCodeSteeringRejectedError();
    }
    this.messages.push(text); this.bytes += bytes;
  }
  take(target: object, promptId: string): { context: string; messages: string[] } | undefined {
    if (this.target !== target || this.promptId !== promptId || !this.messages.length) return undefined;
    const messages = this.messages;
    this.messages = []; this.bytes = 0;
    return { context: CLAUDE_TURN_GUIDANCE_PREFIX + messages.join("\n\n"), messages };
  }
  close(target: object): void {
    if (this.target !== target) return;
    this.target = undefined; this.promptId = undefined; this.messages = []; this.bytes = 0;
  }
}
