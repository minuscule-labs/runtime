import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const projection = messages => messages.map(({ role, content, toolName }) => ({ role, content, toolName }));
async function historyDigest(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

/** Public Runtime operations only. Profiles observe their own private resume material. */
export async function verifyHistory({ profile, workspace, selection, save, report, signal, turnTimeoutMs = 120_000 }) {
  const owner = "native-verification-" + randomUUID();
  const codeword = "NATIVE_" + randomBytes(16).toString("hex");
  await writeFile(join(workspace, "checkpoint-codeword.txt"), codeword + "\n", { flag: "wx", mode: 0o600 });
  let runtime = profile.create(), id;
  const workers = [];
  const checkAbort = () => signal?.throwIfAborted();
  const step = async name => { report.stage = name; await save(); checkAbort(); };
  const observe = async phase => {
    const observation = await profile.observe(id, owner, phase);
    assert.ok(observation.identity, "Native identity must be observed");
    if (phase === "active") {
      assert.ok(Number.isSafeInteger(observation.pid) && observation.pid > 1);
      workers.push(observation);
    }
    return observation;
  };
  const submit = async (turnId, input) => {
    checkAbort();
    // Persist BEFORE the write. A rejected/unknown admission still consumes an attempt.
    report.genuinePromptsAttempted++;
    await save();
    let turn = await runtime.startTurn(id, turnId, input);
    const deadline = Date.now() + turnTimeoutMs;
    while (turn?.status === "running") {
      checkAbort();
      assert.ok(Date.now() < deadline, "Native turn exceeded its deadline");
      await delay(100, undefined, { signal });
      turn = await runtime.turn(id, turnId);
    }
    assert.equal(turn?.status, "completed", "Native turn must complete");
    assert.equal(turn.response?.content.trim(), codeword, "Native response must match the undisclosed file value");
    report.genuineTurnsCompleted++;
    await save();
  };
  try {
    await step("start");
    const session = await runtime.startManaged({ cwd: workspace, ...selection, skillIds: [] }, owner);
    id = session.id;
    await step("native_read");
    await submit("native-read", profile.readPrompt);
    const first = await runtime.messages(id);
    const tools = first.filter(message => message.role === "tool");
    assert.equal(tools.length, 1, "Exactly one native read tool must execute");
    assert.ok(profile.readTools.includes(tools[0].toolName), "Unexpected native tool");
    assert.ok(tools[0].content.includes(codeword), "The actual tool result must contain the undisclosed value");
    report.checks.nativeRead = true;
    const before = await observe("active");
    await step("first_suspend");
    await runtime.suspend(id, owner);
    // Verification uses explicit resume, not idle-policy confirmation. Receipt-
    // capable adapters must retain their unconfirmed automatic-admission state.
    assert.equal((await runtime.getManagedSession(id, owner))?.state,
      runtime.confirmIdleSuspend ? "unavailable" : "suspended");
    const suspended = await observe("suspended");
    assert.equal(suspended.identity, before.identity, "Suspension must retain native identity");
    await profile.assertStopped(before);
    report.checks.firstCleanSuspend = true;

    await step("fresh_consumer_resume");
    runtime = profile.create();
    assert.equal(await runtime.getManagedSession(id, "wrong-owner"), undefined);
    await assert.rejects(runtime.resume(id, "wrong-owner"));
    assert.equal((await runtime.resume(id, owner, { allowStopped: true })).id, id);
    const resumed = await observe("active");
    assert.equal(resumed.identity, before.identity, "Resume must retain the same native history");
    assert.notEqual(resumed.pid, before.pid, "Cold resume needs a new worker");
    const reopened = await runtime.messages(id);
    assert.deepEqual(projection(reopened), projection(first), "Resume must preserve history without replay");
    report.checks.sameNativeHistory = true;
    report.checks.freshWorker = true;
    report.checks.noReplayOnResume = true;

    await step("history_recall");
    await submit("native-recall", "Without calling any tools, repeat only the complete codeword from the file you read in the preceding turn.");
    assert.equal((await runtime.messages(id)).filter(message => message.role === "tool").length, 1,
      "Recall must not reread the file or replay a native tool");
    report.checks.nativeHistoryRecall = true;
    await step("second_suspend");
    await runtime.suspend(id, owner);
    assert.equal((await runtime.getManagedSession(id, owner))?.state,
      runtime.confirmIdleSuspend ? "unavailable" : "suspended");
    const final = await observe("suspended");
    assert.equal(final.identity, before.identity, "The second suspension must retain native identity");
    await profile.assertStopped(resumed);
    report.checks.secondCleanSuspend = true;
    const retainedDigest = await historyDigest(final.historyFile);
    await step("destroy");
    await runtime.destroy(id, owner);
    assert.equal(await runtime.getManagedSession(id, owner), undefined);
    id = undefined;
    assert.equal(await historyDigest(final.historyFile), retainedDigest, "Destroy must not rewrite native history");
    report.checks.nativeHistoryRetainedAfterDestroy = true;
    report.checks.runtimeMetadataDestroyed = true;
    // Only the CLI's final source/artifact/native-version checks can publish PASS.
    report.historyChecksPassed = true;
  } catch {
    // Do not retain raw native errors, responses, prompts or transcript content.
    report.result = "FAIL";
    report.failure = signal?.aborted ? "cancelled" : "verification_failed";
  } finally {
    const remaining = new Set(id ? [id] : []);
    try {
      for (const session of await runtime.listManagedSessions(owner)) remaining.add(session.id);
    } catch { report.cleanupUncertain = true; }
    for (const sessionId of remaining) {
      try {
        await runtime.forceStopManaged(sessionId, owner);
        await runtime.destroy(sessionId, owner);
        assert.equal(await runtime.getManagedSession(sessionId, owner), undefined);
      } catch { report.cleanupUncertain = true; }
    }
    for (const worker of workers) {
      try { await profile.assertStopped(worker); }
      catch { report.cleanupUncertain = true; }
    }
    if (report.cleanupUncertain) report.result = "FAIL";
    report.checks.ownedCleanupVerified = !report.cleanupUncertain;
    report.nativeHistoryFinishedAt = new Date().toISOString();
    await save();
  }
  return report;
}
