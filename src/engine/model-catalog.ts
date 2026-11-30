import { DEFAULT_TEAM_TEMPLATES } from "./catalog-data";
import { roleIdSchema, type CatalogModel, type ModelClass, type RoleId } from "./types";

export type DiscoveredModel = string | ({
  model: string;
  label?: string;
  displayName?: string;
} & ({ provider: string } | { providerId: string }));

function modelLab(provider: string, model: string): string {
  if (provider === "codex") return "openai";
  if (provider === "claude-code") return "anthropic";

  const identity = model.toLowerCase();
  if (/^(?:(?:openrouter\/)?openai\/|gpt-|o[134](?:-|$))/.test(identity)) return "openai";
  if (/^(?:(?:openrouter\/)?anthropic\/|claude-)/.test(identity)) return "anthropic";
  if (/^(?:(?:openrouter\/)?google\/|gemini-)/.test(identity)) return "google";
  if (/^(?:[\w.-]+\/)*(?:qwen[\d.-]|llama[\d.-]|deepseek-)/.test(identity)) return "open-weights";
  return "unknown";
}

function inferredClass(lab: string, model: string): ModelClass {
  if (lab === "unknown") return "balanced";
  if (/(?:^|[\W_])(?:mini|nano|haiku|flash|lite)(?:$|[\W_])/i.test(model)) return "fast";
  if (/(?:^|[\W_])(?:opus|pro)(?:$|[\W_])/i.test(model)) return "frontier";
  return "balanced";
}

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

    const lab = modelLab(provider, model);
    merged.set(id, {
      id, provider, model, lab, modelClass: inferredClass(lab, model),
      tiers: ["T1"], reviewerTiers: [], quotaBurn: 5, qualityScore: 5,
      label: (typeof item === "string" ? undefined : (item.label ?? item.displayName)?.trim()) || model,
      usageNote: { en: "Discovered from a configured provider.", pt: "Descoberto num fornecedor configurado." },
      whenToUse: { en: "Trial runs on scoped T1 tasks.", pt: "Ensaios em tarefas T1 delimitadas." },
      whenNotToUse: { en: "Critical tasks or independent review without catalog qualification.", pt: "Tarefas críticas ou revisão independente sem qualificação no catálogo." },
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
