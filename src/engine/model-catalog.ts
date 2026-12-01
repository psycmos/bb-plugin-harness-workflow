import { DEFAULT_TEAM_TEMPLATES } from "./catalog-data";
import { roleIdSchema, type CatalogModel, type ModelClass, type RoleId } from "./types";

export type DiscoveredModel = string | ({
  model: string;
  label?: string;
  displayName?: string;
} & ({ provider: string } | { providerId: string }));

function isNonCodingMediaModel(model: string): boolean {
  return /(?:^|[\W_])(?:whisper|flux|tts|image|video|voice|paligemma|speaker-detection|safety-guard|content-safety|bevformer|sparsedrive|streampetr|embedding|rerank)(?:$|[\W_])/i.test(model);
}

function modelLab(provider: string, model: string): string {
  if (provider === "codex") return "openai";
  if (provider === "claude-code") return "anthropic";

  const identity = model.toLowerCase();
  if (/^(?:(?:openrouter\/)?openai\/|gpt-|o[134](?:-|$))/.test(identity)) return "openai";
  if (/^(?:(?:openrouter\/)?anthropic\/|claude-)/.test(identity)) return "anthropic";
  if (/(?:^|\/)(?:google\/|gemini-)/.test(identity)) return "google";
  if (/(?:^|\/)(?:glm-|zai-coding-plan(?:\/|$)|z-ai\/)/.test(identity)) return "zai";
  if (/(?:^|\/)grok-/.test(identity)) return "xai";
  if (/(?:^|\/)(?:qwen|llama|deepseek|kimi|mistral|minimax|nemotron|horizon)(?:$|[\d./_-])/.test(identity)) return "open-weights";
  return "unknown";
}

function inferredClass(lab: string, model: string): ModelClass {
  if (lab === "unknown") return "balanced";
  if (/(?:^|[\W_])(?:mini|nano|haiku|flash|lite|hydrogen|luna|lightning)(?:$|[\W_])/i.test(model)) return "fast";
  if (/(?:^|[\W_])(?:opus|pro|astra|sol|neon|ultra|max)(?:$|[\W_])/i.test(model)) return "frontier";
  return "balanced";
}

type ModelEligibility = Pick<CatalogModel, "tiers" | "reviewerTiers" | "qualityScore" | "quotaBurn">;

const codingEligibility: Record<ModelClass, ModelEligibility> = {
  fast: { tiers: ["T1", "T2"], reviewerTiers: ["T1"], qualityScore: 72, quotaBurn: 2 },
  balanced: { tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"], qualityScore: 84, quotaBurn: 4 },
  frontier: { tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"], qualityScore: 90, quotaBurn: 6 },
};

export function mergeDynamicModels(
  baseModels: readonly CatalogModel[],
  discovered: readonly DiscoveredModel[],
): CatalogModel[] {
  const merged = new Map<string, CatalogModel>();
  for (const entry of baseModels) {
    if (!merged.has(entry.id)) merged.set(entry.id, entry);
  }

  for (const item of discovered) {
    const separator = typeof item === "string" ? item.indexOf("/") : -1;
    if (typeof item === "string" && separator < 1) continue;
    const provider = (typeof item === "string"
      ? item.slice(0, separator)
      : "provider" in item ? item.provider : item.providerId).trim();
    const model = (typeof item === "string" ? item.slice(separator + 1) : item.model).trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(provider) || !model || /\s|^\/|\/$/.test(model)) continue;

    const id = `${provider}/${model}`;
    if (merged.has(id)) continue;

    const nonCoding = isNonCodingMediaModel(model);
    const lab = nonCoding ? "unknown" : modelLab(provider, model);
    const modelClass = inferredClass(lab, model);
    const eligibility: ModelEligibility = nonCoding
      ? { tiers: [], reviewerTiers: [], qualityScore: 0, quotaBurn: 5 }
      : lab === "unknown"
        ? { tiers: ["T1"], reviewerTiers: [], qualityScore: 5, quotaBurn: 5 }
        : codingEligibility[modelClass];
    merged.set(id, {
      id, provider, model, lab, modelClass, ...eligibility,
      label: (typeof item === "string" ? undefined : (item.label ?? item.displayName)?.trim()) || model,
      usageNote: { en: "Discovered from a configured provider.", pt: "Descoberto num fornecedor configurado." },
      whenToUse: nonCoding
        ? { en: "Specialized non-coding tasks.", pt: "Tarefas especializadas fora de programação." }
        : lab === "unknown"
          ? { en: "Trial runs on scoped T1 tasks.", pt: "Ensaios em tarefas T1 delimitadas." }
          : { en: "Implementation or review at the eligible tiers.", pt: "Implementação ou revisão nos níveis elegíveis." },
      whenNotToUse: nonCoding
        ? { en: "Code authoring or review.", pt: "Implementação ou revisão de código." }
        : { en: "Tasks outside the eligible tiers.", pt: "Tarefas fora dos níveis elegíveis." },
      dynamic: true,
    });
  }
  return [...merged.values()];
}

export type RolePolicy = Record<Exclude<RoleId, "firstMate">, CatalogModel>;

export function getEffectiveRolePolicy(
  catalog: readonly CatalogModel[],
  templateId: string,
  overrides: Partial<Record<RoleId, string>> = {},
): RolePolicy {
  const template = DEFAULT_TEAM_TEMPLATES.find(({ id }) => id === templateId);
  if (!template) throw new Error(`Unknown team template: ${templateId}`);

  for (const role of Object.keys(overrides)) {
    if (!roleIdSchema.safeParse(role).success) throw new Error(`Unknown role: ${role}`);
    if (role === "firstMate" && overrides.firstMate !== undefined) {
      throw new Error("firstMate is a manual selection");
    }
  }

  const models = new Map(catalog.map((entry) => [entry.id, entry]));
  const roles = roleIdSchema.exclude(["firstMate"]).options;
  const policy = {} as RolePolicy;
  for (const role of roles) {
    const modelId = overrides[role] ?? template.roles[role];
    const entry = models.get(modelId);
    if (!entry) throw new Error(`Model unavailable for ${role}: ${modelId}`);
    policy[role] = entry;
  }
  return policy;
}
