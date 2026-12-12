import { describe, expect, it } from "vitest";
import {
  cascadeEntrySchema, cascadesSchema, effectiveCascades, moveEntry, seedCascades, SEED_ENABLED_LABS, toggleEntry,
} from "../src/engine/cascade";
import { DEFAULT_EXECUTION_POLICY, executionPolicyFields, executionPolicySchema, mergeDynamicModels, resolveTeamTemplates } from "../src/engine/model-catalog";
import { DEFAULT_MODELS, DEFAULT_TEAM_TEMPLATES, H4_SCHEDULING_DEFAULTS } from "../src/engine/catalog-data";
import type { CatalogModel, TeamTemplate } from "../src/engine/types";

const base = DEFAULT_MODELS[0];
function fake(id: string, lab: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return { ...base, id, provider: "p", model: id, lab, tiers: ["T2"], reviewerTiers: ["T2"], qualityScore: 50, label: id, ...over };
}
const arbitrary = [
  fake("p/w-anth", "anthropic", { qualityScore: 90 }),
  fake("p/w-open", "openai", { qualityScore: 95 }),
  fake("p/w-zai", "zai", { qualityScore: 99 }),
  fake("p/w-ow", "open-weights", { qualityScore: 60 }),
  fake("p/w-xai", "xai", { qualityScore: 61 }),
  fake("p/w-unk", "unknown", { qualityScore: 62 }),
  fake("p/w-first", "anthropic", { qualityScore: 10 }),
  fake("p/res", "google", { tiers: [], reviewerTiers: ["T2"], qualityScore: 91 }),
  fake("p/integ", "openai", { tiers: [], reviewerTiers: ["T2"], qualityScore: 80 }),
  fake("p/rev-z", "zai", { tiers: [], reviewerTiers: ["T2"], qualityScore: 70 }),
];
const template = { ...DEFAULT_TEAM_TEMPLATES[0], roles: { ...DEFAULT_TEAM_TEMPLATES[0].roles, worker: "p/w-first", reviewer: "p/res" } } as TeamTemplate;
const scheduling = { executorReserveOnly: ["p/res"] };

describe("cascade schema", () => {
  const entry = (modelId: string, enabled = true) => ({ modelId, enabled });
  it("accepts valid lists and rejects extras, duplicates, overlaps and >24", () => {
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true }).success).toBe(true);
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true, unknown: true }).success).toBe(false);
    expect(cascadeEntrySchema.safeParse({ modelId: "", enabled: true }).success).toBe(false);
    const ok = { workerCascade: [entry("a/1")], reserveCascade: [entry("a/2")], reviewerCascade: [entry("a/1")] };
    expect(cascadesSchema.safeParse(ok).success).toBe(true);
    expect(cascadesSchema.safeParse({ ...ok, workerCascade: [entry("a/1"), entry("a/1", false)] }).success).toBe(false);
    expect(cascadesSchema.safeParse({ ...ok, reserveCascade: [entry("a/1")] }).success).toBe(false);
    const many = Array.from({ length: 25 }, (_, i) => entry(`a/${i}`));
    expect(cascadesSchema.safeParse({ ...ok, reviewerCascade: many }).success).toBe(false);
    expect(cascadesSchema.safeParse({ ...ok, reviewerCascade: many.slice(0, 24) }).success).toBe(true);
    expect(cascadesSchema.safeParse({ ...ok, extra: [] }).success).toBe(false);
  });
});

describe("seedCascades", () => {
  const seed = seedCascades(template, arbitrary, scheduling);
  it("is data-driven: anthropic/openai ON, every other lab OFF, template worker first", () => {
    expect(SEED_ENABLED_LABS).toEqual(["anthropic", "openai"]);
    expect(seed.workerCascade.map((e) => e.modelId)).toEqual([
      "p/w-first", "p/w-zai", "p/w-open", "p/w-anth", "p/w-unk", "p/w-xai", "p/w-ow",
    ]);
    const on = Object.fromEntries(seed.workerCascade.map((e) => [e.modelId, e.enabled]));
    expect(on).toEqual({
      "p/w-first": true, "p/w-open": true, "p/w-zai": false, "p/w-anth": true,
      "p/w-unk": false, "p/w-xai": false, "p/w-ow": false,
    });
  });
  it("keeps models without tiers and reserve-only ids out of the worker list", () => {
    const ids = seed.workerCascade.map((e) => e.modelId);
    expect(ids).not.toContain("p/integ");
    expect(ids).not.toContain("p/res");
  });
  it("reserve is executorReserveOnly in order, ON", () => {
    expect(seed.reserveCascade).toEqual([{ modelId: "p/res", enabled: true }]);
  });
  it("reviewer starts with the template reviewer ON, then reviewers by lab", () => {
    expect(seed.reviewerCascade[0]).toEqual({ modelId: "p/res", enabled: true });
    const rest = Object.fromEntries(seed.reviewerCascade.slice(1).map((e) => [e.modelId, e.enabled]));
    expect(rest["p/integ"]).toBe(true);
    expect(rest["p/rev-z"]).toBe(false);
    expect(rest["p/w-zai"]).toBe(false);
    expect(rest["p/w-anth"]).toBe(true);
    expect(new Set(seed.reviewerCascade.map((e) => e.modelId)).size).toBe(seed.reviewerCascade.length);
  });
  it("is valid against the schema", () => {
    expect(cascadesSchema.safeParse(seed).success).toBe(true);
  });
  it("on the real catalog the ON/OFF follows the lab, not the name", () => {
    const real = DEFAULT_TEAM_TEMPLATES[0];
    const result = seedCascades(real, DEFAULT_MODELS, H4_SCHEDULING_DEFAULTS);
    const lab = new Map(DEFAULT_MODELS.map((m) => [m.id, m.lab]));
    expect(result.workerCascade[0]).toEqual({ modelId: real.roles.worker, enabled: true });
    for (const e of result.workerCascade) {
      expect(e.enabled).toBe(["anthropic", "openai"].includes(lab.get(e.modelId)!));
    }
    expect(result.workerCascade.some((e) => lab.get(e.modelId) === "zai" && !e.enabled)).toBe(true);
    expect(result.reserveCascade).toEqual(H4_SCHEDULING_DEFAULTS.executorReserveOnly.map((modelId) => ({ modelId, enabled: true })));
    expect(result.reviewerCascade[0]).toEqual({ modelId: real.roles.reviewer, enabled: true });
    for (const e of result.reviewerCascade.slice(1)) {
      expect(e.enabled).toBe(["anthropic", "openai"].includes(lab.get(e.modelId)!));
    }
    const workerIds = new Set(result.workerCascade.map((e) => e.modelId));
    expect(result.reserveCascade.some((e) => workerIds.has(e.modelId))).toBe(false);
  });
});

describe("seedCascades with a dynamic template role", () => {
  const dyn = fake("p/dyn-rev", "anthropic", { dynamic: true, qualityScore: 99 } as Partial<CatalogModel>);
  const models = [...arbitrary, dyn];
  const dynTemplate = { ...template, roles: { ...template.roles, worker: "p/dyn-rev", reviewer: "p/dyn-rev" } } as TeamTemplate;
  const result = seedCascades(dynTemplate, models, scheduling);
  it("never promotes or enables a discovered template role", () => {
    for (const list of [result.workerCascade, result.reviewerCascade]) {
      expect(list.find((e) => e.modelId === "p/dyn-rev")).toEqual({ modelId: "p/dyn-rev", enabled: false });
      expect(list[list.length - 1].modelId).toBe("p/dyn-rev");
      expect(list[0].modelId).not.toBe("p/dyn-rev");
      expect(list.some((e) => e.enabled)).toBe(true);
    }
  });
});

describe("seedCascades with a single live bundled reviewer", () => {
  it.each([
    "acp-opencode-zai/zai-coding-plan/glm-5.4",
    "acp-opencode-ifm/ifm/IFM/K2-Horizon-375B-A23B",
  ])("keeps %s OFF after template resolution", (modelId) => {
    const models = mergeDynamicModels(DEFAULT_MODELS, [modelId]);
    const resolved = resolveTeamTemplates(models)[0];
    expect(resolved.roles.reviewer).toBe(modelId);

    const { reviewerCascade } = seedCascades(resolved, models, H4_SCHEDULING_DEFAULTS);
    expect(reviewerCascade).toContainEqual({ modelId, enabled: false });
  });
});

describe("seedCascades with many discovered models", () => {
  const discovered = [
    ...["4", "4-1", "4-5", "4-6", "5", "5-1", "5-2", "5-3", "5-4", "5-6"].map((v) => `claude-code/claude-opus-${v}`),
    ...["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-astra", "gpt-7-astra", "gpt-7-sol"].map((m) => `codex/${m}`),
    "acp-opencode-zai/zai-coding-plan/glm-5.3", "acp-opencode-zai/zai-coding-plan/glm-5.2",
    "acp-antigravity/gemini-pro-orchestrator", "acp-antigravity/gemini-pro-orchestrator-2",
    ...Array.from({ length: 24 }, (_, i) => `acp-nvidia/nvidia/model-${i}`),
  ];
  const models = mergeDynamicModels(DEFAULT_MODELS, discovered);
  const real = resolveTeamTemplates(models)[0];
  const result = seedCascades(real, models, H4_SCHEDULING_DEFAULTS);
  const dynamicIds = new Set(models.filter((m) => m.dynamic).map((m) => m.id));
  it("keeps the approved worker and reviewer first after template resolution", () => {
    expect(real.roles.worker).toBe("claude-code/claude-opus-5-6");
    expect(real.roles.reviewer).toBe("acp-antigravity/gemini-pro-orchestrator-2");
    expect(result.workerCascade[0]).toEqual({ modelId: "claude-code/claude-opus-5-5", enabled: true });
    expect(result.reviewerCascade[0]).toEqual({ modelId: "claude-code/claude-opus-5-5", enabled: true });
  });
  it("has 40+ dynamic models and keeps zero of them ON", () => {
    expect(dynamicIds.size).toBeGreaterThanOrEqual(40);
    for (const list of [result.workerCascade, result.reviewerCascade]) {
      expect(list.filter((e) => dynamicIds.has(e.modelId) && e.enabled)).toEqual([]);
    }
  });
  it("never ranks a dynamic model above an approved one", () => {
    for (const list of [result.workerCascade, result.reviewerCascade]) {
      const firstDynamic = list.findIndex((e) => dynamicIds.has(e.modelId));
      if (firstDynamic >= 0) expect(list.slice(firstDynamic).every((e) => dynamicIds.has(e.modelId))).toBe(true);
    }
  });
  it("preserves glm-5.4 (OFF), haiku-5-5 and luna in the worker seed", () => {
    const get = (id: string) => result.workerCascade.find((e) => e.modelId === id);
    expect(get("acp-opencode-zai/zai-coding-plan/glm-5.4")).toEqual({ modelId: "acp-opencode-zai/zai-coding-plan/glm-5.4", enabled: false });
    expect(get("claude-code/claude-haiku-5-5")?.enabled).toBe(true);
    expect(get("codex/gpt-6-luna")?.enabled).toBe(true);
  });
  it("keeps the seed valid against the schema", () => {
    expect(cascadesSchema.safeParse(result).success).toBe(true);
  });
});

describe("loop execution policy (H5.4 loop)", () => {
  it("defaults", () => {
    expect(DEFAULT_EXECUTION_POLICY).toMatchObject({
      intakeAutoLaunch: false, loopDescobertas: false, loopMaxAttempts: 2,
      loopCooldownMinutes: 360, loopMaxDepth: 3, loopMaxActiveItems: 2,
    });
    expect(executionPolicySchema.safeParse(DEFAULT_EXECUTION_POLICY).success).toBe(true);
  });
  it.each([["intakeAutoLaunch"], ["loopDescobertas"]] as const)("%s is boolean", (key) => {
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, [key]: true }).success).toBe(true);
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, [key]: 1 }).success).toBe(false);
  });
  it.each([
    ["loopMaxAttempts", 1, 3], ["loopCooldownMinutes", 30, 1440], ["loopMaxDepth", 1, 3], ["loopMaxActiveItems", 1, 4],
  ] as const)("enforces integer bounds for %s", (key, min, max) => {
    const accepts = (value: number) => executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, [key]: value }).success;
    expect(accepts(min)).toBe(true);
    expect(accepts(max)).toBe(true);
    expect(accepts(min - 1)).toBe(false);
    expect(accepts(max + 1)).toBe(false);
    expect(accepts(min + 0.5)).toBe(false);
  });
});

describe("list helpers", () => {
  const list = [{ modelId: "a/1", enabled: true }, { modelId: "a/2", enabled: false }, { modelId: "a/3", enabled: true }];
  it("moveEntry is pure and clamps", () => {
    expect(moveEntry(list, 2, -1).map((e) => e.modelId)).toEqual(["a/1", "a/3", "a/2"]);
    expect(moveEntry(list, 0, 1).map((e) => e.modelId)).toEqual(["a/2", "a/1", "a/3"]);
    expect(moveEntry(list, 0, -1)).toEqual(list);
    expect(moveEntry(list, 2, 1)).toEqual(list);
    expect(list.map((e) => e.modelId)).toEqual(["a/1", "a/2", "a/3"]);
  });
  it("toggleEntry flips one entry purely", () => {
    const next = toggleEntry(list, 1);
    expect(next[1].enabled).toBe(true);
    expect(list[1].enabled).toBe(false);
    expect(toggleEntry(list, 9)).toEqual(list);
  });
});

describe("effectiveCascades", () => {
  it("falls back to the seed with source seed and the stored revision", () => {
    const result = effectiveCascades({ cascadeRevision: 3 }, template, arbitrary, scheduling);
    expect(result).toMatchObject({ source: "seed", revision: 3 });
    expect(result.cascades).toEqual(seedCascades(template, arbitrary, scheduling));
  });
  it("reports invalid stored cascades without falling back to the seed", () => {
    const result = effectiveCascades({ cascadesInvalid: true, cascadeRevision: 2 }, template, arbitrary, scheduling);
    expect(result).toEqual({ cascades: null, source: "invalid", revision: 2 });
  });
  it("uses stored cascades and flags unknown ids for the view only", () => {
    const stored = {
      workerCascade: [{ modelId: "p/w-open", enabled: true }, { modelId: "gone/x", enabled: true }],
      reserveCascade: [], reviewerCascade: [],
    };
    const result = effectiveCascades({ cascades: stored, cascadeRevision: 5 }, template, arbitrary, scheduling);
    expect(result).toMatchObject({ source: "stored", revision: 5 });
    expect(result.cascades.workerCascade).toEqual([
      { modelId: "p/w-open", enabled: true },
      { modelId: "gone/x", enabled: true, unknown: true },
    ]);
    expect("unknown" in result.cascades.workerCascade[0]).toBe(false);
  });
});

describe("intake execution policy", () => {
  it("has bounded intake fields and defaults 4/5", () => {
    expect(DEFAULT_EXECUTION_POLICY).toMatchObject({ intakeBatchSize: 4, intakeMaxWaitMinutes: 5 });
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, intakeBatchSize: 0 }).success).toBe(false);
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, intakeBatchSize: 13 }).success).toBe(false);
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, intakeMaxWaitMinutes: 31 }).success).toBe(false);
    expect(executionPolicyFields.shape.intakeMaxWaitMinutes.maxValue).toBe(30);
  });
});

it.each([
  ["maxWorkerFindingsPerUnit", 1, 20], ["maxWorkerLedgerKb", 8, 128],
  ["maxBusinessVisits", 2, 8], ["arbitroExtraVisits", 0, 4],
  ["maxWorkerRetries", 1, 6], ["maxReviewFallbacks", 1, 4],
  ["defaultChunkMax", 1, 6], ["defaultMaxRuns", 1, 6], ["launchTimeoutSeconds", 60, 600],
  ["baseMeasureBudgetSeconds", 120, 1200], ["baseLockWaitSeconds", 60, 600],
  ["baseQueueMarginSeconds", 5, 120], ["gcMinFreeGb", 20, 500],
  ["gcMaxEffects", 5, 50], ["gcPressureMaxEffects", 20, 200],
  ["gcGraceMinutes", 5, 120], ["gcPressureGraceMinutes", 1, 30], ["gcPeriodicAgeHours", 1, 168],
  ["intakeConfidenceMin", 0.3, 0.95],
] as const)("enforces the H5.4 bounds for %s", (key, min, max) => {
  const accepts = (value: number) => executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, [key]: value }).success;
  expect(accepts(min)).toBe(true);
  expect(accepts(max)).toBe(true);
  expect(accepts(min - 0.01)).toBe(false);
  expect(accepts(max + 0.01)).toBe(false);
  expect(accepts(min + 0.5)).toBe(key === "intakeConfidenceMin");
});
