import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createProfile, profiles, requireProfile } from "./profiles.mjs";
import { artifactEvidence, nativeVersion, resolveCommand, sourceEvidence } from "./evidence.mjs";
import { verifyHistory } from "./verification.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: {
  help: { type: "boolean" }, adapter: { type: "string" }, provider: { type: "string" }, model: { type: "string" },
  reasoning: { type: "string" }, command: { type: "string" }, output: { type: "string" },
  preflight: { type: "boolean" }, "allow-model-calls": { type: "boolean" },
  "package-root": { type: "string" }, artifact: { type: "string" }, sha256: { type: "string" },
} });
if (values.help) {
  console.log("Usage: pnpm test:native --adapter <" + Object.keys(profiles).join("|") + "> --provider <id> --model <id> --reasoning <level> --output <new-private-directory> [--command <native-executable>] (--preflight | --allow-model-calls)\n"
    + "History verification attempts exactly two genuine prompts. Preflight makes no model calls. Neither runs in default CI.\n"
    + "For a scripts-disabled installed artifact, also supply --package-root <directory> --artifact <tgz> --sha256 <digest>.");
} else {
  let profile, report, output;
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("cancelled"));
  const save = async () => {
    await writeFile(join(output, ".report.tmp"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    await rename(join(output, ".report.tmp"), join(output, "report.json"));
  };
  try {
    if (!values.preflight && !values["allow-model-calls"]) throw new Error("Use --preflight or explicitly opt in with --allow-model-calls");
    if (values.preflight && values["allow-model-calls"]) throw new Error("Choose preflight or model calls");
    if (!values.preflight && process.env.CI) throw new Error("Genuine native model calls are disabled in CI");
    const descriptor = requireProfile(values.adapter);
    if (!values.provider || !values.model || !values.reasoning || !values.output) throw new Error("Explicit provider, model, reasoning and output are required");
    if (!isAbsolute(values.output)) throw new Error("Output must be an absolute new private directory");
    const artifactMode = Boolean(values["package-root"] || values.artifact || values.sha256);
    if (artifactMode && !(values["package-root"] && values.artifact && values.sha256)) throw new Error("Artifact mode needs package root, tarball and checksum");
    const parent = await realpath(dirname(resolve(values.output)));
    output = join(parent, basename(resolve(values.output)));
    const within = relative(root, output);
    if (!within || (!within.startsWith(".." + sep) && within !== ".." && !isAbsolute(within))) throw new Error("Keep native evidence outside the source checkout");
    await mkdir(output, { mode: 0o700 }); // Existing attempts are never overwritten or retried.
    const workspace = join(output, "workspace");
    await mkdir(workspace, { mode: 0o700 });
    report = { version: 1, result: "RUNNING", mode: values.preflight ? "preflight" : "native_history",
      evidenceScope: (artifactMode ? "artifact" : "source") + (values.preflight ? "_native_preflight" : "_native_history"),
      stage: "preflight", adapter: values.adapter, platform: process.platform, arch: process.arch, node: process.version,
      startedAt: new Date().toISOString(), selection: { provider: values.provider, model: values.model, reasoning: values.reasoning },
      genuinePromptsPlanned: values.preflight ? 0 : 2, genuinePromptsAttempted: 0, genuineTurnsCompleted: 0, checks: {} };
    await save();
    process.on("SIGINT", cancel); process.on("SIGTERM", cancel);
    report.stage = "source_identity"; await save();
    report.source = await sourceEvidence(root, values.adapter, !artifactMode);
    report.stage = "artifact_identity"; await save();
    if (artifactMode) report.artifact = await artifactEvidence({ artifact: resolve(values.artifact), expectedSha256: values.sha256,
      packageRoot: resolve(values["package-root"]), files: descriptor.files });
    report.stage = "native_version"; await save();
    const command = await resolveCommand(values.command || (values.adapter === "claude-code" ? "claude" : values.adapter));
    report.nativeVersion = await nativeVersion(command);
    profile = await createProfile({ adapter: values.adapter, root, output, command,
      ...(artifactMode ? { packageRoot: resolve(values["package-root"]) } : {}) });
    report.stage = "native_capabilities"; await save();
    const capabilities = await profile.create().capabilities({ cwd: workspace });
    report.availableModels = capabilities.models.map(({ provider, id }) => ({ provider, id }));
    report.availableReasoningLevels = capabilities.reasoningLevels;
    report.stage = "native_selection"; await save();
    if (!capabilities.models.some(model => model.provider === values.provider && model.id === values.model)
      || !capabilities.reasoningLevels.includes(values.reasoning)) throw new Error("Requested native selection is unavailable");
    report.stage = "native_history_store"; await save();
    await profile.prepareHistoryStore();
    controller.signal.throwIfAborted();
    report.checks.modelFreePreflight = true;
    await save();
    if (!values.preflight) {
      await verifyHistory({ profile, workspace, selection: { model: { provider: values.provider, id: values.model }, reasoningLevel: values.reasoning },
        report, save, signal: controller.signal });
    }
    if (report.result !== "FAIL" && (values.preflight || report.historyChecksPassed)) {
      report.stage = "identity_postflight"; await save();
      assert.deepEqual(await sourceEvidence(root, values.adapter, !artifactMode), report.source, "Source changed during verification");
      assert.equal(await nativeVersion(command), report.nativeVersion, "Native version changed during verification");
      if (artifactMode) assert.deepEqual(await artifactEvidence({ artifact: resolve(values.artifact), expectedSha256: values.sha256,
        packageRoot: resolve(values["package-root"]), files: descriptor.files }), report.artifact, "Artifact installation changed during verification");
      report.checks.executedIdentityStable = true;
      controller.signal.throwIfAborted();
      report.stage = "complete";
      report.result = "PASS";
    }
    report.finishedAt = new Date().toISOString();
    await save();
    console.log(JSON.stringify({ result: report.result, mode: report.mode, adapter: report.adapter,
      genuinePromptsAttempted: report.genuinePromptsAttempted, report: join(output, "report.json") }));
    if (report.result !== "PASS") process.exitCode = 1;
  } catch (error) {
    if (report) {
      report.result = "FAIL"; report.failure = controller.signal.aborted ? "cancelled" : "verification_failed";
      report.finishedAt = new Date().toISOString(); await save();
      console.error("Native verification failed at " + report.stage + "; see the private report.");
    } else console.error(error.message);
    process.exitCode = 1;
  } finally {
    profile?.restore();
    process.off("SIGINT", cancel); process.off("SIGTERM", cancel);
  }
}
