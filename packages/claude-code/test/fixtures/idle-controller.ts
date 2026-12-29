import { ClaudeCodeManagedRuntime, type ClaudeCodeManagedRuntimeOptions } from "../../src/managed-runtime.js";
import type { ManagedSessionSuspendReceipt } from "@minu/runtime-core";

interface Command {
  options: ClaudeCodeManagedRuntimeOptions;
  id: string;
  action: "confirm" | "resume";
  receipt?: ManagedSessionSuspendReceipt;
}

process.once("message", async (command: Command) => {
  const reply = (value: object) => process.send?.(value, () => { if (process.connected) process.disconnect(); });
  try {
    const runtime = new ClaudeCodeManagedRuntime(command.options), owner = command.options.ownerId;
    if (command.action === "confirm") {
      if (!command.receipt) throw new Error("Missing fixture receipt");
      await runtime.confirmIdleSuspend(command.id, owner, command.receipt);
      reply({ ok: true, id: command.id });
    } else {
      const session = await runtime.resume(command.id, owner);
      reply({ ok: true, id: session.id, status: await runtime.status(session.id) });
    }
  } catch {
    reply({ ok: false });
  }
});
