import { parse } from "yaml";
import { z } from "zod";
import { resolveLabAlias } from "../lab-aliases";
import { resolveCascadeEntries, type CascadeServiceTier } from "./cascade";
import { DEFAULT_MODELS, DEFAULT_REASONING_EFFORT } from "./catalog-data";
import { compareModelVersions, isNativeProviderForLab } from "./model-catalog";
import {
  planContractSchema, roleIdSchema, tierSchema,
  type CatalogModel, type PlanContract, type ProfileId, type ReasoningLevel, type RoleId,
  type ServiceTier, type TaskAssignment, type Tier, type ValidationResult, type WaveAssignmentResult,
} from "./types";

const wrappedPlanSchema = z.strictObject({ planContract: planContractSchema });
const yamlFence = /^[ \t]{0,3}((`|~)\2{2,})[ \t]*([^\r\n]*)\r?\n([\s\S]*?)^[ \t]{0,3}\1\2*[ \t]*\r?$/gm;

export function parsePlanContract(markdownOrYaml: string): PlanContract {
  const contracts = Array.from(markdownOrYaml.matchAll(yamlFence))
    .filter(([, , , language, content]) =>
      /^ya?ml$/i.test(language.trim()) && /^[ \t]*planContract[ \t]*:/m.test(content),
    );
  if (contracts.length > 1) {
    throw new Error("Markdown contains more than one planContract block");
  }

  const source = contracts[0]?.[4] ?? markdownOrYaml;
  const document: unknown = parse(source, { version: "1.2" });
  if (typeof document === "object" && document !== null && Object.hasOwn(document, "planContract")) {
    return wrappedPlanSchema.parse(document).planContract;
  }

  return planContractSchema.parse(document);
}

const destructiveCommand = [
  /(?:^|[\s;&|(`/])(?:rm|rmdir|shred|del|remove-item|wipefs|mkfs(?:\.[\w-]+)?|diskpart|shutdown|reboot)(?=$|[\s;&|)])/i,
  /\bformat\s+[a-z]:/i,
  /\bgit\s+(?:reset\b[^;&|\n]*\s--hard\b|clean\b[^;&|\n]*\s-(?:-[\w-]*force|[a-z]*f[a-z]*)\b)/i,
  /\b(?:(?:drop|truncate)\s+(?:table|database|schema|index)|delete\s+from)\b/i,
  /(?:^|[\s;&|(`/])dd\s+[^\n;&|]*\bof\s*=/i,
  />\s*\/?dev\/(?!null\b|stdout\b|stderr\b|fd\/)/i,
];

export function pathInfo(path: string): { normalized: string; invalid: boolean; broad: boolean } {
  const portable = path.trim().replaceAll("\\", "/");
  const normalized = portable.split("/").filter((part) => part !== "" && part !== ".").join("/") || ".";
  return {
    normalized,
    invalid: !portable || /^(?:\/|[a-z]:)/i.test(portable) ||
      portable.split("/").includes("..") || /[\x00-\x1f]/.test(path),
    broad: normalized === "." || /[*?\[\]{}]/.test(normalized),
  };
}

/** Static prefix of a path before the first glob metacharacter, cut back to a whole directory. */
function staticPrefix(path: string): string {
  const glob = path.search(/[*?[{]/);
  if (glob < 0) return path;
  const head = path.slice(0, glob);
  return head.slice(0, Math.max(0, head.lastIndexOf("/")));
}

function prefixOverlap(first: string, second: string): boolean {
  return first === "" || second === "" || first === second ||
    first.startsWith(second + "/") || second.startsWith(first + "/");
}

/** Literal file extension suffix from a glob leaf (e.g. `.ts` from `src/*.ts`), or null if unconstrained/non-extension. */
function literalGlobExtension(path: string): string | null {
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  if (!leaf || leaf === "*" || leaf === "**") return null;
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = leaf.slice(dot);
  return /^\.[a-z0-9_-]+$/i.test(ext) ? ext.toLowerCase() : null;
}

export function pathsOverlap(first: string, second: string): boolean {
  if (first === second || first === "." || second === "." ||
    first.startsWith(second + "/") || second.startsWith(first + "/")) return true;
  // Globs: `src/**` and `src/a.ts` overlap because their static prefixes nest,
  // unless both are globs constraining distinct literal file extensions (e.g. `src/*.ts` vs `src/*.css`).
  const a = staticPrefix(first);
  const b = staticPrefix(second);
  const firstIsGlob = a !== first;
  const secondIsGlob = b !== second;
  if (!firstIsGlob && !secondIsGlob) return false;
  if (!prefixOverlap(a, b)) return false;
  if (firstIsGlob && secondIsGlob) {
    const extA = literalGlobExtension(first);
    const extB = literalGlobExtension(second);
    if (extA && extB && extA !== extB) return false;
  }
  return true;
}

export function validatePlanContract(
  plan: PlanContract,
  options: { strictOwnedPaths?: boolean } = {},
): ValidationResult {
  const parsed = planContractSchema.safeParse(plan);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      warnings: [],
      stats: { waveCount: 0, taskCount: 0, t3Count: 0, uniqueOwnedPaths: 0 },
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const taskWaves = new Map<string, number>();
  const uniquePaths = new Set<string>();
  let taskCount = 0;
  let t3Count = 0;

  for (const [index, wave] of parsed.data.waves.entries()) {
    if (wave.number !== index + 1) {
      errors.push(`Wave ${wave.number}: expected sequential wave number ${index + 1}`);
    }
    if (wave.tasks.length > parsed.data.maxParallelSlots) {
      errors.push(
        `Wave ${wave.number}: ${wave.tasks.length} tasks exceed maxParallelSlots (${parsed.data.maxParallelSlots})`,
      );
    }
    for (const task of wave.tasks) {
      taskCount++;
      if (task.tier === "T3") t3Count++;
      if (taskWaves.has(task.id)) {
        errors.push(`Duplicate task ID: ${task.id}`);
      } else {
        taskWaves.set(task.id, index);
      }
    }
  }

  for (const [index, wave] of parsed.data.waves.entries()) {
    const owned: Array<{ taskId: string; path: string }> = [];
    for (const task of wave.tasks) {
      for (const dependency of task.dependsOn) {
        const dependencyWave = taskWaves.get(dependency);
        if (dependencyWave === undefined) {
          errors.push(`Task ${task.id}: unknown dependency ${dependency}`);
        } else if (dependencyWave >= index) {
          errors.push(`Task ${task.id}: dependency ${dependency} must be in an earlier wave (possible cycle)`);
        }
      }

      if (!task.verifyCmd.trim()) {
        errors.push(`Task ${task.id}: verifyCmd must not be empty`);
      } else if (destructiveCommand.some((pattern) => pattern.test(task.verifyCmd))) {
        errors.push(`Task ${task.id}: verifyCmd contains a destructive command or operator`);
      }

      const pathFindings = options.strictOwnedPaths ? errors : warnings;
      if (!task.ownedPaths.length) pathFindings.push(`Task ${task.id}: ownedPaths is empty`);
      for (const path of task.ownedPaths) {
        const info = pathInfo(path);
        if (info.invalid) {
          errors.push(`Task ${task.id}: ownedPaths must contain repository-relative paths: ${JSON.stringify(path)}`);
          continue;
        }
        if (info.broad) {
          pathFindings.push(`Task ${task.id}: ownedPaths contains a wildcard or repository root: ${path}`);
        }
        uniquePaths.add(info.normalized);
        for (const previous of owned) {
          if (previous.taskId !== task.id && pathsOverlap(previous.path, info.normalized)) {
            errors.push(
              `Wave ${wave.number}: ownedPaths overlap between ${previous.taskId} (${previous.path}) and ${task.id} (${info.normalized})`,
            );
          }
        }
        owned.push({ taskId: task.id, path: info.normalized });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    stats: { waveCount: plan.waves.length, taskCount, t3Count, uniqueOwnedPaths: uniquePaths.size },
  };
}

const profileWeights: Record<ProfileId, { quality: number; quota: number }> = {
  economy: { quality: 1, quota: 1.75 },
  balanced: { quality: 1, quota: 0.65 },
  quality: { quality: 2, quota: 0.15 },
};

const SOFT_THROTTLE = 60;
const HARD_RESERVE = 80;
const EXHAUSTED = 95;

type RankedModel = { model: CatalogModel; score: number; usage: number };

export function normalizeExcludedProviders(excludeProviders?: readonly string[]): string[] {
  if (!excludeProviders?.length) return [];
  return [...new Set(
    excludeProviders
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  )].sort();
}

export function matchesExcludedProvider(
  model: Pick<CatalogModel, "id" | "provider" | "lab">,
  excludeProviders?: readonly string[],
): boolean {
  const normalized = normalizeExcludedProviders(excludeProviders);
  if (!normalized.length) return false;

  const modelId = model.id.trim().toLowerCase();
  const provider = model.provider.trim().toLowerCase();
  const lab = model.lab.trim().toLowerCase();

  const providerLabs = provider.split(/[-_/]/).map((part) =>
    part === "antigravity" ? "google" : resolveLabAlias(part));
  return normalized.some((token) => {
    if (modelId === token || provider === token || lab === token) return true;
    const canonical = resolveLabAlias(token);
    return canonical !== undefined && (resolveLabAlias(lab) === canonical || providerLabs.includes(canonical));
  });
}

export type AssignmentOptions = {
  wave?: number;
  profile?: ProfileId;
  models?: readonly CatalogModel[];
  /** Percent used, keyed by model ID, provider or lab. The highest matching value applies. */
  poolUsage?: Record<string, number>;
  roleOverrides?: Partial<Record<RoleId, string>>;
  excludeProviders?: readonly string[];
  /** Strict ON/OFF cascades: when present, only ON entries (in order) may author or review. */
  cascades?: AssignmentCascades;
  /** Owner opt-in for a second reviewer lab at T3. Omitted keeps the legacy count. */
  dualReview?: boolean;
};

export type AssignmentCascadeEntry = {
  modelId: string;
  enabled: boolean;
  reasoningEffort?: string | null;
  serviceTier?: CascadeServiceTier | null;
};

export type AssignmentCascades = {
  workerCascade: ReadonlyArray<AssignmentCascadeEntry>;
  reserveCascade: ReadonlyArray<AssignmentCascadeEntry>;
  reviewerCascade: ReadonlyArray<AssignmentCascadeEntry>;
};

function isQuotaEligible(usage: number, tier: Tier): boolean {
  return usage < EXHAUSTED && (usage < HARD_RESERVE || tier === "T3");
}

function scoreModels(
  models: readonly CatalogModel[],
  profile: ProfileId,
  poolUsage: Record<string, number>,
): RankedModel[] {
  const weights = profileWeights[profile];
  return models.map((model) => {
    const usage = Math.max(0, ...[model.id, model.provider, model.lab]
      .filter((key) => Object.hasOwn(poolUsage, key) && Number.isFinite(poolUsage[key]))
      .map((key) => poolUsage[key]));
    const throttle = usage >= SOFT_THROTTLE ? 3 + (usage - SOFT_THROTTLE) / 10 : 0;
    return { model, usage, score: model.qualityScore * weights.quality - model.quotaBurn * weights.quota - throttle };
  }).sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const nativePreference = Number(isNativeProviderForLab(b.model.provider, b.model.lab)) -
      Number(isNativeProviderForLab(a.model.provider, a.model.lab));
    if (nativePreference) return nativePreference;
    const recency = compareModelVersions(b.model.model, a.model.model);
    if (recency) return recency;
    if (a.model.id < b.model.id) return -1;
    return Number(a.model.id > b.model.id);
  });
}

export function selectCoordinatorFallback(
  models: readonly CatalogModel[],
  profile: ProfileId,
  poolUsage: Record<string, number>,
  exclusions: readonly string[],
): CatalogModel | undefined {
  return scoreModels(models.filter((model) =>
    model.tiers.length > 0 && !matchesExcludedProvider(model, exclusions),
  ), profile, poolUsage).find(({ usage }) => isQuotaEligible(usage, "T2"))?.model;
}

function preferredFirst(models: RankedModel[], preferredId: string | undefined): RankedModel[] {
  const preferred = models.find(({ model }) => model.id === preferredId);
  return preferred ? [preferred, ...models.filter((entry) => entry !== preferred)] : models;
}

function labKey(lab: string): string {
  return lab.trim().toLowerCase();
}

function reviewerModels(
  candidates: RankedModel[],
  tier: Tier,
  authorLabs: readonly string[],
  count?: number,
): CatalogModel[] {
  const excludedLabs = new Set(authorLabs.map(labKey));
  if (excludedLabs.has("unknown") || excludedLabs.has("")) return [];

  const reviewers: CatalogModel[] = [];
  const target = count ?? reviewerCount(tier);
  for (const { model, usage } of candidates) {
    const lab = labKey(model.lab);
    if (!lab || lab === "unknown" || excludedLabs.has(lab)) continue;
    if (!model.reviewerTiers.includes(tier) || !isQuotaEligible(usage, tier)) continue;
    reviewers.push(model);
    excludedLabs.add(lab);
    if (reviewers.length === target) break;
  }
  return reviewers;
}

function reviewerCount(tier: Tier): number {
  return tier === "T3" ? 2 : 1;
}

function reviewWarnings(tier: Tier, found: number, needed = reviewerCount(tier)): string[] {
  return found >= needed ? [] : [
    `${tier} requires ${needed} cross-lab reviewer(s) from distinct labs; only ${found} eligible alternative lab(s) available`,
  ];
}

function resolveReasoningEffort(model: CatalogModel, entry?: AssignmentCascadeEntry): ReasoningLevel {
  const supported = model.supportedReasoningEfforts;
  const requested = entry?.reasoningEffort;
  if (requested && requested !== "auto") {
    if (supported === undefined || supported.includes(requested)) return requested;
    if (supported.includes(DEFAULT_REASONING_EFFORT)) return DEFAULT_REASONING_EFFORT;
    return model.defaultReasoningEffort ?? supported[0] ?? DEFAULT_REASONING_EFFORT;
  }
  if (requested === "auto") {
    const autoChoice = model.defaultReasoningEffort ?? DEFAULT_REASONING_EFFORT;
    if (supported === undefined || supported.length === 0 || supported.includes(autoChoice)) return autoChoice;
    return supported.includes(DEFAULT_REASONING_EFFORT) ? DEFAULT_REASONING_EFFORT : supported[0];
  }
  if (supported !== undefined && supported.length > 0 && !supported.includes(DEFAULT_REASONING_EFFORT)) {
    return model.defaultReasoningEffort && supported.includes(model.defaultReasoningEffort)
      ? model.defaultReasoningEffort
      : supported[0];
  }
  return DEFAULT_REASONING_EFFORT;
}

function resolveServiceTier(model: CatalogModel, entry?: AssignmentCascadeEntry): ServiceTier | undefined {
  const tiers = model.supportedServiceTiers;
  const tiersKnown = tiers !== undefined;
  const supportsFast = tiers?.includes("fast") === true;
  const requested = entry?.serviceTier;

  if (tiersKnown) {
    if (!supportsFast) return undefined;
    if (requested === "default" || requested === "auto") return "default";
    return "fast";
  }
  if (requested === "fast") return "fast";
  if (requested === "default") return "default";
  return undefined;
}

function reviewerIdentity(model: CatalogModel, reasoning: ReasoningLevel, serviceTier?: ServiceTier) {
  return {
    modelId: model.id,
    lab: model.lab,
    reasoning,
    ...(serviceTier !== undefined ? { serviceTier } : {}),
  };
}

function assignmentIdentity(model: CatalogModel, reasoning: ReasoningLevel, serviceTier?: ServiceTier) {
  return { ...reviewerIdentity(model, reasoning, serviceTier), provider: model.provider, model: model.model };
}

export function assignWave(
  plan: PlanContract,
  {
    wave = 1, profile = plan.profile, models = DEFAULT_MODELS, poolUsage = {}, roleOverrides = {}, excludeProviders,
    cascades, dualReview,
  }: AssignmentOptions = {},
): WaveAssignmentResult {
  const validation = validatePlanContract(plan, { strictOwnedPaths: true });
  if (!validation.valid) throw new Error(`Invalid plan contract: ${validation.errors.join("; ")}`);
  const selected = plan.waves.find(({ number }) => number === wave);
  if (!selected) throw new Error(`Wave ${wave} does not exist`);

  for (const [role, modelId] of Object.entries(roleOverrides)) {
    if (!roleIdSchema.safeParse(role).success) throw new Error(`Unknown role: ${role}`);
    if (modelId === undefined) continue;
    if (role === "firstMate") throw new Error("firstMate is a manual selection");
    if (!models.some(({ id }) => id === modelId)) throw new Error(`Model unavailable for ${role}: ${modelId}`);
  }

  const excludedProviders = normalizeExcludedProviders(excludeProviders);
  const eligibleModels = excludedProviders.length
    ? models.filter((model) => !matchesExcludedProvider(model, excludedProviders))
    : models;

  const workerOverrideModel = roleOverrides.worker
    ? models.find(({ id }) => id === roleOverrides.worker)
    : undefined;
  const reviewerOverrideModel = roleOverrides.reviewer
    ? models.find(({ id }) => id === roleOverrides.reviewer)
    : undefined;
  const workerOverrideExcluded = Boolean(
    workerOverrideModel && matchesExcludedProvider(workerOverrideModel, excludedProviders),
  );
  const reviewerOverrideExcluded = Boolean(
    reviewerOverrideModel && matchesExcludedProvider(reviewerOverrideModel, excludedProviders),
  );

  const ranked = scoreModels(eligibleModels, profile, poolUsage);
  const onOrder = (lists: ReadonlyArray<AssignmentCascades[keyof AssignmentCascades]>) => {
    const ids: string[] = [];
    for (const list of lists) for (const { modelId, enabled } of list) if (enabled && !ids.includes(modelId)) ids.push(modelId);
    return ids;
  };
  const restrict = (entries: RankedModel[], ids: readonly string[]) =>
    ids.flatMap((id) => entries.filter(({ model }) => model.id === id));
  let authorPool = ranked;
  let reviewerPool = ranked;
  const workerCascadeById = new Map<string, AssignmentCascadeEntry>();
  const reviewerCascadeById = new Map<string, AssignmentCascadeEntry>();
  if (cascades) {
    const knownModelIds = new Set(models.map(({ id }) => id));
    const resolvedWorker = resolveCascadeEntries(cascades.workerCascade, knownModelIds);
    const resolvedReserve = resolveCascadeEntries(cascades.reserveCascade, knownModelIds);
    const resolvedReviewer = resolveCascadeEntries(cascades.reviewerCascade, knownModelIds);
    for (const entry of [...resolvedWorker, ...resolvedReserve]) {
      if (entry.enabled && !workerCascadeById.has(entry.modelId)) workerCascadeById.set(entry.modelId, entry);
    }
    for (const entry of resolvedReviewer) {
      if (entry.enabled && !reviewerCascadeById.has(entry.modelId)) reviewerCascadeById.set(entry.modelId, entry);
    }
    const workerIds = onOrder([resolvedWorker, resolvedReserve]);
    const reviewerIds = onOrder([resolvedReviewer]);
    if (workerIds.length === 0) throw new Error("owner_cascade_empty: no ON model in the worker/reserve cascades");
    if (reviewerIds.length === 0) throw new Error("owner_cascade_empty: no ON model in the reviewer cascade");
    authorPool = restrict(ranked, workerIds);
    reviewerPool = restrict(ranked, reviewerIds);
  }
  // dualReview undefined keeps the legacy count; an explicit boolean decides: true => 2 reviewers at T3, false => 1.
  const lotCount = (tier: Tier) => dualReview === undefined ? reviewerCount(tier) : (tier === "T3" && dualReview ? 2 : 1);
  const effectiveWorkerOverride = workerOverrideExcluded ? undefined : roleOverrides.worker;
  const effectiveReviewerOverride = reviewerOverrideExcluded ? undefined : roleOverrides.reviewer;
  const authors = preferredFirst(authorPool, effectiveWorkerOverride);
  const reviewers = preferredFirst(reviewerPool, effectiveReviewerOverride);
  const maxTier = tierSchema.options.reduce((highest, tier) =>
    selected.tasks.some((task) => task.tier === tier) ? tier : highest,
  );
  const spread = selected.tasks.length >= 2 && effectiveWorkerOverride === undefined;
  const assignedLabs = new Map<string, number>();
  const assignedProviders = new Map<string, number>();
  const assignments = selected.tasks.map((task): TaskAssignment => {
    const { id: taskId, title, tier, domain, ownedPaths, verifyCmd } = task;
    const candidates = authors.filter(({ model, usage }) => model.tiers.includes(tier) && isQuotaEligible(usage, tier));
    if (!candidates.length) {
      throw new Error(
        excludedProviders.length
          ? `No eligible author for task ${taskId} (${tier}) after excluding providers: ${excludedProviders.join(", ")}`
          : `No eligible author for task ${taskId} (${tier})`,
      );
    }

    const eligible = candidates.map((author) => ({
      author, review: reviewerModels(reviewers, tier, [author.model.lab], lotCount(tier)),
    }));
    // Prefer coverage before score, while retaining an eligible explicit worker choice.
    const best = eligible.reduce((best, entry) => entry.review.length > best.review.length ? entry : best);
    let choice = eligible.find(({ author }) => author.model.id === effectiveWorkerOverride) ?? best;
    if (spread) {
      const covered = eligible.filter(({ review }) => review.length === best.review.length);
      const withHeadroom = covered.map((entry) => ({
        entry,
        headroom: reviewerModels(reviewers, maxTier, [...assignedLabs.keys(), entry.author.model.lab], lotCount(maxTier)).length,
      }));
      const bestHeadroom = Math.max(...withHeadroom.map(({ headroom }) => headroom));
      const eligibleWithHeadroom = withHeadroom.filter(({ headroom }) => headroom === bestHeadroom)
        .map(({ entry }) => entry);
      const topScore = eligibleWithHeadroom[0].author.score;
      // Stable sorting preserves score, native provider and recency order on equal load.
      choice = eligibleWithHeadroom.filter(({ author }) => topScore - author.score <= 2.5)
        .sort((a, b) => {
          const providerLoad = ({ provider }: CatalogModel) => assignedProviders.get(provider) ?? 0;
          const labLoad = ({ lab }: CatalogModel) => assignedLabs.get(labKey(lab)) ?? 0;
          return providerLoad(a.author.model) - providerLoad(b.author.model) ||
            labLoad(a.author.model) - labLoad(b.author.model);
        })[0];
      const { provider, lab } = choice.author.model;
      assignedProviders.set(provider, (assignedProviders.get(provider) ?? 0) + 1);
      const canonical = labKey(lab);
      assignedLabs.set(canonical, (assignedLabs.get(canonical) ?? 0) + 1);
    }
    const { author, review } = choice;
    const warnings = reviewWarnings(tier, review.length, lotCount(tier));
    if (roleOverrides.worker && author.model.id !== roleOverrides.worker) {
      warnings.push(
        workerOverrideExcluded
          ? `Worker override ${roleOverrides.worker} was excluded by excludeProviders; selected ${author.model.id}`
          : `Worker override ${roleOverrides.worker} is ineligible at ${tier}; selected ${author.model.id}`,
      );
    }
    if (roleOverrides.reviewer && !review.some(({ id }) => id === roleOverrides.reviewer)) {
      warnings.push(
        reviewerOverrideExcluded
          ? `Reviewer override ${roleOverrides.reviewer} was excluded by excludeProviders; fell back to eligible reviewers`
          : `Reviewer override ${roleOverrides.reviewer} is ineligible for independent ${tier} review`,
      );
    }
    const authorEntry = workerCascadeById.get(author.model.id);
    const authorReasoning = resolveReasoningEffort(author.model, authorEntry);
    const authorServiceTier = resolveServiceTier(author.model, authorEntry);
    return {
      taskId, title, tier, domain, ownedPaths: [...ownedPaths], verifyCmd,
      author: { ...assignmentIdentity(author.model, authorReasoning, authorServiceTier), score: author.score },
      reviewers: review.map((model) => {
        const revEntry = reviewerCascadeById.get(model.id);
        return assignmentIdentity(
          model,
          resolveReasoningEffort(model, revEntry),
          resolveServiceTier(model, revEntry),
        );
      }),
      warnings,
    };
  });

  const authorLabs = [...new Set(assignments.map(({ author }) => author.lab))].sort();
  const lotReviewers = reviewerModels(reviewers, maxTier, authorLabs, lotCount(maxTier));
  const lotReviewWarnings = reviewWarnings(maxTier, lotReviewers.length, lotCount(maxTier));
  if (reviewerOverrideExcluded && roleOverrides.reviewer) {
    lotReviewWarnings.push(
      `Reviewer override ${roleOverrides.reviewer} was excluded by excludeProviders; fell back to eligible lot reviewers`,
    );
  }
  return {
    taskKey: plan.taskKey, wave, profile,
    ...(excludeProviders !== undefined ? { excludedProviders } : {}),
    assignments,
    lotReview: {
      maxTier, neededReviewers: lotCount(maxTier), authorLabs,
      reviewers: lotReviewers.map((model) => {
        const revEntry = reviewerCascadeById.get(model.id);
        return reviewerIdentity(
          model,
          resolveReasoningEffort(model, revEntry),
          resolveServiceTier(model, revEntry),
        );
      }),
      warnings: lotReviewWarnings,
    },
  };
}
