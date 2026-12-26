import { z } from "zod";
import { resolveSupersededModelId } from "./model-catalog";
import type { CatalogModel, TeamTemplate } from "./types";

export const MAX_CASCADE_ENTRIES = 24;
const LEGACY_CASCADE_LISTS = ["workerCascade", "reserveCascade", "reviewerCascade"] as const;
export const CASCADE_LISTS = [...LEGACY_CASCADE_LISTS, "director", "planner", "reviewerSubstitutes"] as const;
export const CASCADE_ALTERNATIVES: Partial<Record<typeof CASCADE_LISTS[number], typeof CASCADE_LISTS[number]>> = {
  workerCascade: "reserveCascade",
  reserveCascade: "workerCascade",
  reviewerCascade: "reviewerSubstitutes",
};
export type CascadeList = typeof CASCADE_LISTS[number];

// D-H5-1 = (a): only these labs start ON in the seed; every other lab starts OFF.
export const SEED_ENABLED_LABS = ["anthropic", "openai"] as const;

export const cascadeServiceTierSchema = z.enum(["default", "fast", "auto"]);
export type CascadeServiceTier = z.infer<typeof cascadeServiceTierSchema>;

export const cascadeReasoningEffortSchema = z.string().trim().min(1).max(40).regex(/^[a-z0-9][a-z0-9._-]*$/i);

export const cascadeEntrySchema = z.strictObject({
  modelId: z.string().min(1),
  enabled: z.boolean(),
  reasoningEffort: cascadeReasoningEffortSchema.nullable().optional(),
  serviceTier: cascadeServiceTierSchema.nullable().optional(),
});
export type CascadeEntry = z.infer<typeof cascadeEntrySchema>;

const cascadeList = z.array(cascadeEntrySchema).max(MAX_CASCADE_ENTRIES).refine(
  (list) => new Set(list.map(({ modelId }) => modelId)).size === list.length,
  { message: "Duplicate model in cascade" },
);

export const cascadesSchema = z.strictObject({
  workerCascade: cascadeList,
  reserveCascade: cascadeList,
  reviewerCascade: cascadeList,
  director: cascadeList.optional(),
  planner: cascadeList.optional(),
  reviewerSubstitutes: cascadeList.optional(),
}).refine(
  ({ workerCascade, reserveCascade }) => {
    const reserve = new Set(reserveCascade.map(({ modelId }) => modelId));
    return !workerCascade.some(({ modelId }) => reserve.has(modelId));
  },
  { path: ["reserveCascade"], message: "A model cannot be in both workerCascade and reserveCascade" },
);
export type Cascades = z.infer<typeof cascadesSchema>;

export function keepCascadeList(list: CascadeList, entries: readonly CascadeEntry[]): boolean {
  return entries.length > 0 || LEGACY_CASCADE_LISTS.some((required) => required === list);
}

export type ViewCascadeEntry = CascadeEntry & { unknown?: true };
export type ViewCascades = { [K in keyof Cascades]: ViewCascadeEntry[] };

export const requiresReviewTiers = (list: CascadeList) => list === "reviewerCascade" || list === "reviewerSubstitutes";
export const isConfigurableRoleCascade = (list: CascadeList) => list === "director" || list === "planner";

type SeedTemplate = Pick<TeamTemplate, "roles">;
type SeedModel = Pick<CatalogModel, "id" | "lab" | "tiers" | "reviewerTiers" | "qualityScore"> & { dynamic?: boolean };
type SeedScheduling = { readonly executorReserveOnly: readonly string[] };

const labOn = (lab: string) => (SEED_ENABLED_LABS as readonly string[]).includes(lab);
// Approved (bundled) models always outrank discovered ones; discovered models never start ON.
const byQuality = (a: SeedModel, b: SeedModel) => Number(!!a.dynamic) - Number(!!b.dynamic) || b.qualityScore - a.qualityScore || a.id.localeCompare(b.id);

function ordered(first: string, rest: readonly SeedModel[], enabledFor: (model: SeedModel) => boolean, firstOn: boolean,
  labs: ReadonlyMap<string, SeedModel>): CascadeEntry[] {
  // A discovered (dynamic) template role is never promoted: it stays OFF in its sorted slot after the approved ones.
  const promote = !labs.get(first)?.dynamic;
  const seen = new Set<string>(promote ? [first] : []);
  const entries: CascadeEntry[] = promote
    ? [{ modelId: first, enabled: firstOn || (labs.has(first) && enabledFor(labs.get(first)!)) }]
    : [];
  for (const model of rest) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    entries.push({ modelId: model.id, enabled: enabledFor(model) });
  }
  return entries.slice(0, MAX_CASCADE_ENTRIES);
}

export function seedCascades(
  template: SeedTemplate, models: readonly SeedModel[], scheduling: SeedScheduling,
): Cascades {
  const reserveIds = new Set(scheduling.executorReserveOnly);
  const byId = new Map(models.map((model) => [model.id, model]));
  const workers = models.filter((m) => m.tiers.length > 0 && !reserveIds.has(m.id)).sort(byQuality);
  const reviewers = models.filter((m) => m.reviewerTiers.length > 0).sort(byQuality);
  const enabled = (model: SeedModel) => !model.dynamic && labOn(model.lab);
  const workerFirst = template.roles.worker;
  const workerList = reserveIds.has(workerFirst)
    ? workers.map((m) => ({ modelId: m.id, enabled: enabled(m) })).slice(0, MAX_CASCADE_ENTRIES)
    : ordered(workerFirst, workers, enabled, false, byId);
  const reviewerFirst = template.roles.reviewer;
  return {
    workerCascade: workerList,
    reserveCascade: [...new Set(scheduling.executorReserveOnly)].map((modelId) => ({ modelId, enabled: true })),
    reviewerCascade: ordered(reviewerFirst, reviewers, enabled, reserveIds.has(reviewerFirst), byId),
  };
}

export function moveEntry<T>(list: readonly T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length || target === index) return [...list];
  const next = [...list];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function toggleEntry(list: readonly CascadeEntry[], index: number): CascadeEntry[] {
  return list.map((entry, i) => i === index ? { ...entry, enabled: !entry.enabled } : { ...entry });
}

export function updateEntry(
  list: readonly CascadeEntry[],
  index: number,
  patch: Partial<Pick<CascadeEntry, "enabled" | "reasoningEffort" | "serviceTier">>,
): CascadeEntry[] {
  return list.map((entry, i) => i === index ? { ...entry, ...patch } : { ...entry });
}

export function resolveCascadeEntries<T extends { modelId: string; enabled: boolean }>(
  list: readonly T[],
  knownIds: ReadonlySet<string>,
): T[] {
  const explicitIds = new Set(list.map(({ modelId }) => modelId));
  const seen = new Set<string>();
  const resolved: T[] = [];
  for (const entry of list) {
    const targetId = resolveSupersededModelId(entry.modelId, knownIds);
    // When the successor is already explicitly present, it wins (preserving order and enabled flag).
    if (targetId !== entry.modelId && explicitIds.has(targetId)) continue;
    if (seen.has(targetId)) continue;
    seen.add(targetId);
    resolved.push(targetId === entry.modelId ? { ...entry } : { ...entry, modelId: targetId });
  }
  return resolved;
}

export function effectiveCascades(
  stored: { cascades?: Cascades; cascadesInvalid?: unknown; cascadeRevision: number },
  template: SeedTemplate, models: readonly SeedModel[], scheduling: SeedScheduling,
): { cascades: ViewCascades | null; source: "stored" | "seed" | "invalid"; revision: number } {
  // A stored-but-invalid value is never replaced by the seed: the caller must see it.
  if (stored.cascadesInvalid !== undefined) return { cascades: null, source: "invalid", revision: stored.cascadeRevision };
  const source = stored.cascades ? "stored" : "seed";
  const base = stored.cascades ?? seedCascades(template, models, scheduling);
  const known = new Set(models.map(({ id }) => id));
  const annotate = (list: readonly CascadeEntry[]): ViewCascadeEntry[] =>
    resolveCascadeEntries(list, known).map((entry) =>
      known.has(entry.modelId) ? { ...entry } : { ...entry, unknown: true as const },
    );
  return {
    cascades: {
      workerCascade: annotate(base.workerCascade),
      reserveCascade: annotate(base.reserveCascade),
      reviewerCascade: annotate(base.reviewerCascade),
      director: annotate(base.director ?? []),
      planner: annotate(base.planner ?? []),
      reviewerSubstitutes: annotate(base.reviewerSubstitutes ?? []),
    },
    source,
    revision: stored.cascadeRevision,
  };
}
