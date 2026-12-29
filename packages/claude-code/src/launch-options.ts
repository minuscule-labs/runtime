import type { ModelInfo, Options, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import type { AgentReasoningLevel, AgentStartConfig, AgentTurn, RuntimeLaunchCapabilities } from "@minu/runtime-core";

const PROVIDER = "anthropic";
const EFFORT = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = typeof EFFORT[number];

/** What the native engine reported at initialization (never user-supplied). */
export interface ClaudeCodeDiscovery { models: ModelInfo[]; skills: SlashCommand[]; skillDiscoveryFailed?: boolean }

export class ClaudeCodeSkillSelectionError extends Error {
  constructor(readonly code: Exclude<NonNullable<AgentTurn["failureCode"]>, "authentication_required">) {
    super(code === "claude_skills_unavailable"
      ? "Claude Code did not report one or more selected skills. Review Skills before starting a new session."
      : "Claude Code skill discovery failed. Retry discovery before starting a new session.");
    this.name = "ClaudeCodeSkillSelectionError";
  }
}

function find(models: ModelInfo[], id: string): ModelInfo | undefined {
  return models.find(model => model.value === id || model.resolvedModel === id);
}
/** The engine's alias row for "whatever the user's login/settings select". */
function defaultRow(models: ModelInfo[]): ModelInfo | undefined { return models.find(model => model.value === "default"); }
function efforts(model: ModelInfo | undefined): Effort[] {
  return model?.supportsEffort === false ? [] : (model?.supportedEffortLevels ?? []).filter((level): level is Effort => EFFORT.includes(level));
}

/** Pure projection of discovery into the shared capabilities shape. Ids and names only: no credentials or accounts. */
export function claudeCodeCapabilities(discovery: ClaudeCodeDiscovery): RuntimeLaunchCapabilities {
  if (discovery.skillDiscoveryFailed) throw new ClaudeCodeSkillSelectionError("claude_skill_discovery_failed");
  const levels = new Set<AgentReasoningLevel>(["off"]);
  for (const model of discovery.models) for (const level of efforts(model)) levels.add(level);
  const fallback = defaultRow(discovery.models);
  return {
    models: discovery.models.map(model => ({ provider: PROVIDER, id: model.value, name: model.displayName || model.value,
      reasoning: efforts(model).length > 0 })),
    reasoningLevels: ["off", ...EFFORT.filter(level => levels.has(level))],
    skills: discovery.skills.map(skill => ({ id: skill.name, name: skill.name, description: skill.description ?? "" })),
    ...(fallback ? { defaultModel: { provider: PROVIDER, id: fallback.value } } : {}),
  };
}

/** Shape check only (usable before any process exists). */
export function validateClaudeCodeSelection(config: AgentStartConfig): void {
  const { model, reasoningLevel, skillIds } = config;
  if (model !== undefined && (!model || typeof model !== "object" || Array.isArray(model) || model.provider !== PROVIDER
    || typeof model.id !== "string" || !model.id.trim() || model.id !== model.id.trim() || Buffer.byteLength(model.id) > 200
    || Object.keys(model).some(key => !["provider", "id"].includes(key)))) throw new Error("Unsupported Claude Code model selection");
  if (reasoningLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(reasoningLevel)) {
    throw new Error("Unsupported Claude Code reasoning level");
  }
  if (skillIds !== undefined && (!Array.isArray(skillIds) || skillIds.length > 64 || new Set(skillIds).size !== skillIds.length
    || skillIds.some(id => typeof id !== "string" || !id.trim() || id !== id.trim() || Buffer.byteLength(id) > 200))) {
    throw new Error("skillIds must contain at most 64 unique, non-empty skill ids");
  }
}

/** Launch-time SDK options for the selections (model/effort/thinking). Skills are applied by `claudeCodeSkillOptions`. */
export function claudeCodeSelectionOptions(config: AgentStartConfig): Pick<Options, "model" | "effort" | "maxThinkingTokens"> {
  const level = config.reasoningLevel;
  return {
    ...(config.model ? { model: config.model.id } : {}),
    ...(level === "off" ? { maxThinkingTokens: 0 } : level !== undefined ? { effort: level as Effort } : {}),
  };
}
export function claudeCodeSkillOptions(config: AgentStartConfig): Pick<Options, "skills"> {
  return config.skillIds === undefined ? {} : { skills: [...config.skillIds] };
}

/** The SDK accepts canonical names OR a colon-delimited suffix. Never send an
 * ambiguous filter when the SDK would also enable an unselected plugin skill. */
export function claudeCodeSkillFilter(ids: string[], discovery: ClaudeCodeDiscovery): string[] {
  if (!ids.length) return [];
  if (discovery.skillDiscoveryFailed) throw new ClaudeCodeSkillSelectionError("claude_skill_discovery_failed");
  const known = new Set(discovery.skills.map(skill => skill.name));
  const unselected = [...known].filter(name => !ids.includes(name));
  return ids.filter(id => known.has(id) && !unselected.some(name => name.endsWith(`:${id}`)));
}

/** The SDK filter is fixed at launch. If the catalog changed underneath it,
 * verify every native match before reporting a complete profile or sending input. */
export function observedClaudeCodeSkills(selected: string[] | undefined, filter: string[] | undefined,
  discovery: ClaudeCodeDiscovery): string[] | undefined {
  if (selected === undefined) return discovery.skillDiscoveryFailed ? undefined : discovery.skills.map(skill => skill.name);
  if (!selected.length) return [];
  if (!filter || discovery.skillDiscoveryFailed) throw new ClaudeCodeSkillSelectionError("claude_skill_discovery_failed");
  const matched = new Set<string>();
  for (const { name } of discovery.skills) {
    if (!filter.some(id => name === id || name.endsWith(`:${id}`))) continue;
    if (!selected.includes(name)) throw new ClaudeCodeSkillSelectionError("claude_skill_discovery_failed");
    matched.add(name);
  }
  return selected.filter(id => matched.has(id));
}

/** Unsupported models and effort levels still fail rather than silently falling back. */
export function verifyClaudeCodeSelection(config: AgentStartConfig, discovery: ClaudeCodeDiscovery): void {
  validateClaudeCodeSelection(config);
  const row = config.model ? find(discovery.models, config.model.id) : defaultRow(discovery.models);
  if (config.model && !row) throw new Error("Unsupported Claude Code model selection");
  const level = config.reasoningLevel;
  if (level !== undefined && level !== "off" && !efforts(row).includes(level as Effort)) throw new Error("Unsupported Claude Code reasoning level");
  if (config.skillIds?.length && discovery.skillDiscoveryFailed) throw new ClaudeCodeSkillSelectionError("claude_skill_discovery_failed");
}

/** Vision support of the selected (or default) model. The engine reports no per-model flag; every Claude model it lists
 * accepts images, so a discovered model means true and anything undiscovered means not verified (false). */
export function claudeCodeSupportsImages(config: AgentStartConfig, discovery: ClaudeCodeDiscovery): boolean {
  return !!(config.model ? find(discovery.models, config.model.id) : defaultRow(discovery.models));
}

/** From the initialize answer. Skills are the non-builtin commands (user/project/plugin/MCP defined). */
export function claudeCodeDiscovery(init: { models?: ModelInfo[]; commands?: SlashCommand[] }): ClaudeCodeDiscovery {
  const models = Array.isArray(init.models) ? init.models : [];
  if (!Array.isArray(init.commands) || init.commands.some(command => !command || typeof command.name !== "string" || !command.name.trim())) {
    return { models, skills: [], skillDiscoveryFailed: true };
  }
  return { models, skills: init.commands.filter(command => command.builtin !== true) };
}

/** Model ids the engine may report in system/init for a requested selection, or undefined when it cannot be checked (an alias
 * whose resolution the engine did not tell us). A mismatch means the native engine ran something else than was requested. */
export function claudeCodeExpectedModels(config: AgentStartConfig, discovery: ClaudeCodeDiscovery): string[] | undefined {
  if (!config.model) return undefined;
  const row = find(discovery.models, config.model.id);
  if (!row || (!row.resolvedModel && !/^claude-/.test(config.model.id))) return undefined;
  return [...new Set([config.model.id, row.value, ...(row.resolvedModel ? [row.resolvedModel] : [])])];
}
