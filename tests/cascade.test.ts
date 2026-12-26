import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cascadeEntrySchema, cascadesSchema, effectiveCascades, moveEntry, seedCascades, SEED_ENABLED_LABS, toggleEntry,
} from "../src/engine/cascade";
import {
  DEFAULT_EXECUTION_POLICY, executionPolicyFields, executionPolicySchema, isCodingCatalogModel, mergeDynamicModels, resolveTeamTemplates,
} from "../src/engine/model-catalog";
import { DEFAULT_MODELS, DEFAULT_TEAM_TEMPLATES, H4_SCHEDULING_DEFAULTS } from "../src/engine/catalog-data";
import { createHarnessService } from "../server";
import { createHarnessStore } from "../src/server/storage";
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
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true, reasoningEffort: "max", serviceTier: "fast" }).success).toBe(true);
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true, reasoningEffort: "auto", serviceTier: "auto" }).success).toBe(true);
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true, reasoningEffort: null, serviceTier: null }).success).toBe(true);
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true, serviceTier: "turbo" }).success).toBe(false);
    expect(cascadeEntrySchema.safeParse({ modelId: "a/b", enabled: true, reasoningEffort: "--bad" }).success).toBe(false);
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
    "acp-antigravity/gemini-4-pro", "acp-antigravity/gemini-5-pro",
    ...Array.from({ length: 24 }, (_, i) => `acp-nvidia/nvidia/model-${i}`),
  ];
  const models = mergeDynamicModels(DEFAULT_MODELS, discovered);
  const real = resolveTeamTemplates(models)[0];
  const result = seedCascades(real, models, H4_SCHEDULING_DEFAULTS);
  const dynamicIds = new Set(models.filter((m) => m.dynamic).map((m) => m.id));
  it("keeps the approved worker and reviewer first after template resolution", () => {
    expect(real.roles.worker).toBe("claude-code/claude-opus-5-6");
    expect(real.roles.reviewer).toBe("acp-antigravity/gemini-5-pro");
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
    expect(result.cascades).toEqual({
      ...seedCascades(template, arbitrary, scheduling), director: [], planner: [], reviewerSubstitutes: [],
    });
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
  it("promotes legacy codex/gpt-6.2-astra in-place to codex/gpt-6.3-astra when 6.2 is absent and 6.3 is known", () => {
    const stored = {
      workerCascade: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true }],
      reserveCascade: [],
      reviewerCascade: [
        { modelId: "acp-antigravity/gemini-4-neon", enabled: true },
        { modelId: "codex/gpt-6.2-astra", enabled: true },
        { modelId: "gone/unknown-reviewer", enabled: true },
      ],
    };
    const result = effectiveCascades({ cascades: stored, cascadeRevision: 7 }, DEFAULT_TEAM_TEMPLATES[0], DEFAULT_MODELS, H4_SCHEDULING_DEFAULTS);
    expect(result).toMatchObject({ source: "stored", revision: 7 });
    expect(result.cascades!.reviewerCascade).toEqual([
      { modelId: "acp-antigravity/gemini-4-neon", enabled: true },
      { modelId: "codex/gpt-6.3-astra", enabled: true },
      { modelId: "gone/unknown-reviewer", enabled: true, unknown: true },
    ]);
    expect("unknown" in result.cascades!.reviewerCascade[1]).toBe(false);
  });
  it("lets an explicit codex/gpt-6.3-astra entry win over legacy codex/gpt-6.2-astra without duplication", () => {
    const stored = {
      workerCascade: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true }],
      reserveCascade: [],
      reviewerCascade: [
        { modelId: "codex/gpt-6.2-astra", enabled: true },
        { modelId: "codex/gpt-6.3-astra", enabled: false },
      ],
    };
    const result = effectiveCascades({ cascades: stored, cascadeRevision: 8 }, DEFAULT_TEAM_TEMPLATES[0], DEFAULT_MODELS, H4_SCHEDULING_DEFAULTS);
    expect(result.cascades!.reviewerCascade).toEqual([
      { modelId: "codex/gpt-6.3-astra", enabled: false },
    ]);
  });
  it("keeps codex/gpt-6.2-astra intact when it exists in the passed models fixture", () => {
    const customModels = [
      ...arbitrary,
      fake("codex/gpt-6.2-astra", "openai", { tiers: [], reviewerTiers: ["T1", "T2", "T3"] }),
      fake("codex/gpt-6.3-astra", "openai", { tiers: [], reviewerTiers: ["T1", "T2", "T3"] }),
    ];
    const stored = {
      workerCascade: [{ modelId: "p/w-open", enabled: true }],
      reserveCascade: [],
      reviewerCascade: [{ modelId: "codex/gpt-6.2-astra", enabled: true }],
    };
    const result = effectiveCascades({ cascades: stored, cascadeRevision: 9 }, template, customModels, scheduling);
    expect(result.cascades!.reviewerCascade).toEqual([
      { modelId: "codex/gpt-6.2-astra", enabled: true },
    ]);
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
  ["harnessCliTimeoutSeconds", 1, 60], ["harnessCliMaxKb", 64, 8192],
] as const)("enforces the H5.4 bounds for %s", (key, min, max) => {
  const accepts = (value: number) => executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, [key]: value }).success;
  expect(accepts(min)).toBe(true);
  expect(accepts(max)).toBe(true);
  expect(accepts(min - 0.01)).toBe(false);
  expect(accepts(max + 0.01)).toBe(false);
  expect(accepts(min + 0.5)).toBe(key === "intakeConfidenceMin");
});

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> { return map.get(key) as T | undefined; },
    async set(key: string, value: unknown): Promise<void> { map.set(key, value); },
    async delete(key: string): Promise<void> { map.delete(key); },
  };
}

describe("HAR-CASCATA-RESPEITO-TOTAL-PLUGIN: Neon dinâmico, exclusão de orchestrator e respeito pela cascata", () => {
  it("expõe acp-antigravity/gemini-4-neon com tiers T1/T2/T3 e textos sem hardcode de reserva fixa", () => {
    const neon = DEFAULT_MODELS.find((m) => m.id === "acp-antigravity/gemini-4-neon");
    expect(neon).toBeDefined();
    expect(neon!.label).toBe("Gemini 4 Neon");
    expect(neon!.tiers).toEqual(["T1", "T2", "T3"]);
    expect(neon!.reviewerTiers).toEqual(["T1", "T2", "T3"]);
    const texts = [
      neon!.usageNote.en, neon!.usageNote.pt,
      neon!.whenToUse.en, neon!.whenToUse.pt,
      neon!.whenNotToUse.en, neon!.whenNotToUse.pt,
    ].join(" ");
    expect(texts).not.toMatch(/reserve executor only|executor apenas em reserva|primary execution|execução primária|orchestrator/i);
  });

  it("preserva aliases *-orchestrator* no catálogo completo em mergeDynamicModels mas exclui-os em isCodingCatalogModel", () => {
    const aliases = [
      { provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon", displayName: "Orchestrator (Neon)" },
      { provider: "acp-antigravity", model: "gemini-pro-orchestrator", displayName: "Orchestrator" },
      { provider: "acp-antigravity", model: "gemini-pro-orchestrator-argon", displayName: "Orchestrator (Argon)" },
    ];
    const merged = mergeDynamicModels(DEFAULT_MODELS, aliases);
    for (const alias of aliases) {
      const id = `${alias.provider}/${alias.model}`;
      const found = merged.find((m) => m.id === id);
      expect(found, id).toBeDefined();
      expect(isCodingCatalogModel(found!), id).toBe(false);
      expect(isCodingCatalogModel(fake(id, "google", { provider: alias.provider, model: alias.model }))).toBe(false);
    }
  });

  it("move modelos atomicamente entre workerCascade e reserveCascade em setCascade sem falhar com overlap", async () => {
    const service = createHarnessService({ store: createHarnessStore(memoryKv()) });
    const initial = await service.team_get(null);
    const neonId = "acp-antigravity/gemini-4-neon";
    expect(initial.cascades!.reserveCascade.some((e) => e.modelId === neonId)).toBe(true);
    expect(initial.cascades!.workerCascade.some((e) => e.modelId === neonId)).toBe(false);

    const movedToWorker = await service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: neonId, enabled: true }, ...initial.cascades!.workerCascade.map(({ modelId, enabled }) => ({ modelId, enabled }))],
    });
    expect(movedToWorker.cascades.workerCascade[0]).toEqual({ modelId: neonId, enabled: true });
    expect(movedToWorker.cascades.reserveCascade.some((e) => e.modelId === neonId)).toBe(false);

    const movedBackToReserve = await service.team_set_cascade({
      list: "reserveCascade",
      entries: [{ modelId: neonId, enabled: true }],
    });
    expect(movedBackToReserve.cascades.reserveCascade).toEqual([{ modelId: neonId, enabled: true }]);
    expect(movedBackToReserve.cascades.workerCascade.some((e) => e.modelId === neonId)).toBe(false);
  });

  it("filtra team_get para modelos executáveis do roleCatalog e rejeita não-executáveis em setCascade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-rc-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, JSON.stringify({
        version: 1,
        models: [
          { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T3"] },
          { id: "codex/gpt-6.2-astra", provider: "codex", model: "gpt-6.2-astra", lab: "openai", tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon", lab: "google", tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "acp-antigravity/claude-sonnet-5-5", provider: "acp-antigravity", model: "claude-sonnet-5-5", lab: "anthropic", tiers: [], reviewerTiers: [], disabled: true },
        ],
        rolePolicy: {
          version: 1,
          coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", override: null },
          integrador: { template: "codex/gpt-6.2-astra", suplentes: [], permitidos: ["codex/gpt-6.2-astra"], raciocinio: "medium", override: null },
          revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
          peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
          triador: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/triador.md", override: null },
          arbitro: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/arbitro.md", override: null },
        },
      }), "utf8");

      const service = createHarnessService({
        store: createHarnessStore(memoryKv()),
        roleCatalogPath: catalogPath,
        probe: {
          listPlugins: async () => [],
          listProviderModels: async () => [
            { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon" },
            { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon" },
            { id: "acp-antigravity/claude-sonnet-5-5", provider: "acp-antigravity", model: "claude-sonnet-5-5" },
            { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna" },
          ],
        },
      });

      const team = await service.team_get(null);
      expect(team.catalog).toEqual({ state: "ok", error: null });
      const ids = (team.cascadeSelectableModels ?? []).map((m) => m.id);
      expect(ids).toContain("acp-antigravity/gemini-4-neon");
      expect(ids).toContain("claude-code/claude-sonnet-5-5");
      expect(ids).not.toContain("acp-antigravity/gemini-pro-orchestrator-neon");
      expect(ids).not.toContain("acp-antigravity/claude-sonnet-5-5");
      expect(ids).not.toContain("codex/gpt-6-luna");
      // team.models preserva o catálogo completo (incluindo aliases descobertos); cascadeSelectableModels exclui-os
      const allIds = team.models.map((m) => m.id);
      expect(allIds).toContain("acp-antigravity/claude-sonnet-5-5");
      expect(allIds).toContain("codex/gpt-6-luna");
      expect(allIds).toContain("acp-antigravity/gemini-pro-orchestrator-neon");

      await expect(service.team_set_cascade({
        list: "workerCascade",
        entries: [{ modelId: "acp-antigravity/claude-sonnet-5-5", enabled: true }],
      })).rejects.toThrow();
      await expect(service.team_set_cascade({
        list: "workerCascade",
        entries: [{ modelId: "acp-antigravity/gemini-pro-orchestrator-neon", enabled: true }],
      })).rejects.toThrow();
      await expect(service.team_set_cascade({
        list: "workerCascade",
        entries: [{ modelId: "codex/gpt-6-luna", enabled: true }],
      })).rejects.toThrow();

      const ok = await service.team_set_cascade({
        list: "workerCascade",
        entries: [{ modelId: "acp-antigravity/gemini-4-neon", enabled: true }],
      });
      expect(ok.cascades.workerCascade).toEqual([{ modelId: "acp-antigravity/gemini-4-neon", enabled: true }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserva aliases *-orchestrator* em team_get.models e exclui-os da cascata mesmo sem roleCatalog", async () => {
    const service = createHarnessService({
      store: createHarnessStore(memoryKv()),
      probe: {
        listPlugins: async () => [],
        listProviderModels: async () => [
          { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon" },
          { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon" },
        ],
      },
    });
    const team = await service.team_get(null);
    expect(team.models.map((m) => m.id)).toContain("acp-antigravity/gemini-pro-orchestrator-neon");
    expect((team.cascadeSelectableModels ?? []).map((m) => m.id)).not.toContain("acp-antigravity/gemini-pro-orchestrator-neon");
    for (const list of [team.cascades!.workerCascade, team.cascades!.reserveCascade, team.cascades!.reviewerCascade]) {
      expect(list.map((e) => e.modelId)).not.toContain("acp-antigravity/gemini-pro-orchestrator-neon");
    }
    await expect(service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: "acp-antigravity/gemini-pro-orchestrator-neon", enabled: true }],
    })).rejects.toThrow();
  });

  it("rejeita modelos exclusivos de revisão em workerCascade/reserveCascade e modelos sem reviewerTiers em reviewerCascade (cascade-reviewer-only-executor)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-role-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, JSON.stringify({
        version: 1,
        models: [
          { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T3"] },
          { id: "codex/gpt-6.3-astra", provider: "codex", model: "gpt-6.3-astra", lab: "openai", tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: [] },
          { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon", lab: "google", tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
        ],
        rolePolicy: {
          version: 1,
          coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", override: null },
          integrador: { template: "codex/gpt-6.3-astra", suplentes: [], permitidos: ["codex/gpt-6.3-astra"], raciocinio: "medium", override: null },
          revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
          peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
          triador: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/triador.md", override: null },
          arbitro: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/arbitro.md", override: null },
        },
      }), "utf8");

      const service = createHarnessService({
        store: createHarnessStore(memoryKv()),
        roleCatalogPath: catalogPath,
      });

      // codex/gpt-6.3-astra tem tiers: [] no roleCatalog — rejeitado em workerCascade e reserveCascade, aceite em reviewerCascade
      await expect(service.team_set_cascade({
        list: "workerCascade",
        entries: [{ modelId: "codex/gpt-6.3-astra", enabled: true }],
      })).rejects.toThrow();
      await expect(service.team_set_cascade({
        list: "reserveCascade",
        entries: [{ modelId: "codex/gpt-6.3-astra", enabled: true }],
      })).rejects.toThrow();
      const revOk = await service.team_set_cascade({
        list: "reviewerCascade",
        entries: [{ modelId: "codex/gpt-6.3-astra", enabled: true }],
      });
      expect(revOk.cascades.reviewerCascade).toEqual([{ modelId: "codex/gpt-6.3-astra", enabled: true }]);

      // codex/gpt-6-luna tem reviewerTiers: [] no roleCatalog — rejeitado em reviewerCascade, aceite em workerCascade
      await expect(service.team_set_cascade({
        list: "reviewerCascade",
        entries: [{ modelId: "codex/gpt-6-luna", enabled: true }],
      })).rejects.toThrow();
      const workerOk = await service.team_set_cascade({
        list: "workerCascade",
        entries: [{ modelId: "codex/gpt-6-luna", enabled: true }],
      });
      expect(workerOk.cascades.workerCascade).toEqual([{ modelId: "codex/gpt-6-luna", enabled: true }]);

      // team_get reflecte a elegibilidade do roleCatalog em cascadeSelectableModels (preservando models completo)
      const team = await service.team_get(null);
      expect(team.cascadeSelectableModels?.find((m) => m.id === "codex/gpt-6-luna")?.reviewerTiers).toEqual([]);
      expect(team.cascadeSelectableModels?.find((m) => m.id === "codex/gpt-6.3-astra")?.tiers).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omite modelos desactivados (incluindo papéis do template e reserva) em team_get, team_reset_cascades e primeira gravação (cascade-seed-reintroduces-disabled-models)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-seed-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, JSON.stringify({
        version: 1,
        models: [
          { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"], disabled: true },
          { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T3"] },
          { id: "codex/gpt-6.2-sol", provider: "codex", model: "gpt-6.2-sol", lab: "openai", tiers: ["T2", "T3"], reviewerTiers: ["T2", "T3"] },
          { id: "codex/gpt-6.3-astra", provider: "codex", model: "gpt-6.3-astra", lab: "openai", tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: ["T1"], disabled: true },
          { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon", lab: "google", tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"], disabled: true },
        ],
        rolePolicy: {
          version: 1,
          coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", override: null },
          integrador: { template: "codex/gpt-6.3-astra", suplentes: [], permitidos: ["codex/gpt-6.3-astra"], raciocinio: "medium", override: null },
          revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
          peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
          triador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/triador.md", override: null },
          arbitro: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/arbitro.md", override: null },
        },
      }), "utf8");

      const service = createHarnessService({
        store: createHarnessStore(memoryKv()),
        roleCatalogPath: catalogPath,
      });

      const disabledIds = [
        "codex/gpt-6-luna",
        "claude-code/claude-sonnet-5-5",
        "acp-antigravity/gemini-4-neon",
      ];
      const allIds = (c: { workerCascade: { modelId: string }[]; reserveCascade: { modelId: string }[]; reviewerCascade: { modelId: string }[] }) => [
        ...c.workerCascade, ...c.reserveCascade, ...c.reviewerCascade,
      ].map((e) => e.modelId);

      // 1. Leitura inicial (team_get)
      const initial = await service.team_get(null);
      for (const id of disabledIds) {
        expect(allIds(initial.cascades!), `team_get não deve conter ${id}`).not.toContain(id);
      }

      // 2. Primeira gravação (team_set_cascade a partir da semente)
      const firstSave = await service.team_set_cascade({
        list: "reviewerCascade",
        entries: [{ modelId: "codex/gpt-6.3-astra", enabled: true }],
      });
      for (const id of disabledIds) {
        expect(allIds(firstSave.cascades), `primeira gravação não deve reintroduzir ${id}`).not.toContain(id);
      }

      // 3. Reposição (team_reset_cascades)
      const reset = await service.team_reset_cascades(null);
      expect(reset.cascades).toEqual(initial.cascades);
      for (const id of disabledIds) {
        expect(allIds(reset.cascades), `reset não deve reintroduzir ${id}`).not.toContain(id);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const staleCatalog = (disabled: string[]) => JSON.stringify({
    version: 1,
    models: [
      { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T3"] },
      { id: "codex/gpt-6.2-sol", provider: "codex", model: "gpt-6.2-sol", lab: "openai", tiers: ["T1", "T2", "T3"], reviewerTiers: ["T2", "T3"], ...(disabled.includes("codex/gpt-6.2-sol") ? { disabled: true } : {}) },
      { id: "codex/gpt-6.3-astra", provider: "codex", model: "gpt-6.3-astra", lab: "openai", tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
      { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1"], ...(disabled.includes("codex/gpt-6-luna") ? { disabled: true } : {}) },
    ],
    rolePolicy: {
      version: 1,
      coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", override: null },
      integrador: { template: "codex/gpt-6.3-astra", suplentes: [], permitidos: ["codex/gpt-6.3-astra"], raciocinio: "medium", override: null },
      revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
      peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
      triador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/triador.md", override: null },
      arbitro: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/arbitro.md", override: null },
    },
  });
  const t1Plan = `planContract:
  version: 1
  taskKey: EX-1
  profile: balanced
  maxParallelSlots: 2
  waves:
    - number: 1
      tasks:
        - id: core
          title: Add core
          tier: T1
          domain: core
          dependsOn: []
          ownedPaths: [src/core.ts]
          verifyCmd: npm test
`;

  it("valida as entradas ON das três listas resultantes e permite desligar ou remover entradas antigas (cascade-retains-ineligible-stored-entries)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-stale-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, staleCatalog([]), "utf8");
      const service = createHarnessService({ store: createHarnessStore(memoryKv()), roleCatalogPath: catalogPath });
      const luna = "codex/gpt-6-luna";
      const sol = "codex/gpt-6.2-sol";
      await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: luna, enabled: true }, { modelId: sol, enabled: true }] });

      // O catálogo desactiva o Luna depois de gravado ON na lista de executores.
      writeFileSync(catalogPath, staleCatalog([luna]), "utf8");

      // Gravar outra lista não pode deixar o Luna activo na lista de executores nem na de revisão (passa a OFF, fica visível).
      const reviewerSave = await service.team_set_cascade({
        list: "reviewerCascade", entries: [{ modelId: "codex/gpt-6.3-astra", enabled: true }, { modelId: luna, enabled: true }],
      }).catch((error: Error) => error);
      expect(reviewerSave).toBeInstanceOf(Error); // ligar o desactivado na lista gravada é rejeitado
      expect((reviewerSave as Error).message).toContain(luna);
      const saved = await service.team_set_cascade({ list: "reviewerCascade", entries: [{ modelId: "codex/gpt-6.3-astra", enabled: true }] });
      expect(saved.cascades.reviewerCascade).toEqual([{ modelId: "codex/gpt-6.3-astra", enabled: true }]);
      expect(saved.cascades.workerCascade).toEqual([{ modelId: luna, enabled: false }, { modelId: sol, enabled: true }]);

      // Desligar ou remover a entrada antiga continua permitido; voltar a ligá-la é rejeitado.
      await expect(service.team_set_cascade({
        list: "workerCascade", entries: [{ modelId: luna, enabled: true }, { modelId: sol, enabled: true }],
      })).rejects.toThrow(luna);
      const removed = await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: sol, enabled: true }] });
      expect(removed.cascades.workerCascade).toEqual([{ modelId: sol, enabled: true }]);
      const final = JSON.stringify((await service.team_get(null)).cascades);
      expect(final).not.toContain('{"modelId":"codex/gpt-6-luna","enabled":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plan_assign ignora entradas ON inelegíveis guardadas na cascata (cascade-retains-ineligible-stored-entries)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-sel-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, staleCatalog([]), "utf8");
      const service = createHarnessService({ store: createHarnessStore(memoryKv()), roleCatalogPath: catalogPath });
      const luna = "codex/gpt-6-luna";
      const sol = "codex/gpt-6.2-sol";
      await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: luna, enabled: true }, { modelId: sol, enabled: false }] });
      const before = await service.plan_assign({ content: t1Plan });
      expect(before, JSON.stringify(before)).toMatchObject({ ok: true }); expect(before.ok && before.result.assignments[0].author.model).toBe("gpt-6-luna");

      // Com o Luna desactivado e o Sol OFF, não há rota: nada de recurso oculto ao Luna.
      writeFileSync(catalogPath, staleCatalog([luna]), "utf8");
      const after = await service.plan_assign({ content: t1Plan });
      expect(after).toMatchObject({ ok: false, error: expect.stringContaining("No eligible author") });

      // Ligar o Sol (elegível) volta a dar rota, e nunca ao Luna.
      await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: luna, enabled: false }, { modelId: sol, enabled: true }] });
      const routed = await service.plan_assign({ content: t1Plan.replace("tier: T1", "tier: T2") });
      expect(routed.ok && routed.result.assignments[0].author.model).toBe("gpt-6.2-sol");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plan_assign usa os tiers projectados e exclui IDs removidos do catálogo com cascata gravada (cascade-retains-ineligible-stored-entries)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-proj-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, staleCatalog([]), "utf8");
      const service = createHarnessService({ store: createHarnessStore(memoryKv()), roleCatalogPath: catalogPath });
      const luna = "codex/gpt-6-luna";
      const sol = "codex/gpt-6.2-sol";
      const t2Plan = t1Plan.replace("tier: T1", "tier: T2");
      await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: luna, enabled: false }, { modelId: sol, enabled: true }] });
      const before = await service.plan_assign({ content: t2Plan });
      expect(before.ok && before.result.assignments[0].author.model).toBe("gpt-6.2-sol");

      // 1. O Sol perde o papel de executor (só revisão): a entrada ON guardada não o pode voltar a pôr a executar.
      const withoutRole = JSON.parse(staleCatalog([]));
      for (const model of withoutRole.models) if (model.id === sol) model.tiers = [];
      writeFileSync(catalogPath, JSON.stringify(withoutRole), "utf8");
      const lostRole = await service.plan_assign({ content: t2Plan });
      expect(lostRole).toMatchObject({ ok: false, error: expect.stringContaining("No eligible author") });

      // 2. O Luna é removido do catálogo antes de qualquer nova gravação: a entrada ON guardada não o revive.
      writeFileSync(catalogPath, staleCatalog([]), "utf8");
      await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: luna, enabled: true }, { modelId: sol, enabled: false }] });
      const lunaRoutes = await service.plan_assign({ content: t1Plan });
      expect(lunaRoutes.ok && lunaRoutes.result.assignments[0].author.model).toBe("gpt-6-luna");
      const removed = JSON.parse(staleCatalog([]));
      removed.models = removed.models.filter((model: { id: string }) => model.id !== luna);
      writeFileSync(catalogPath, JSON.stringify(removed), "utf8");
      const gone = await service.plan_assign({ content: t1Plan });
      expect(gone).toMatchObject({ ok: false, error: expect.stringContaining("No eligible author") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("admite modelos de coding descobertos ao vivo fora do roleCatalog mantendo exclusões e semente curada (HAR-CASCATA-MODELOS-DINAMICOS-UI)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-dyn-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, JSON.stringify({
        version: 1,
        models: [
          { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T3"] },
          { id: "codex/gpt-6.2-astra", provider: "codex", model: "gpt-6.2-astra", lab: "openai", tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: ["T1"], disabled: true },
        ],
        rolePolicy: {
          version: 1,
          coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", override: null },
          integrador: { template: "codex/gpt-6.2-astra", suplentes: [], permitidos: ["codex/gpt-6.2-astra"], raciocinio: "medium", override: null },
          revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
          peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
          triador: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/triador.md", override: null },
          arbitro: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/arbitro.md", override: null },
        },
      }), "utf8");

      const service = createHarnessService({
        store: createHarnessStore(memoryKv()),
        roleCatalogPath: catalogPath,
        probe: {
          listPlugins: async () => [],
          listProviderModels: async () => [
            { id: "codex/gpt-6.3-sol", provider: "codex", model: "gpt-6.3-sol", displayName: "GPT 6.3 Sol" },
            { id: "acp-antigravity/gemini-4-carbon", provider: "acp-antigravity", model: "gemini-4-carbon", displayName: "Gemini 4 Carbon" },
            { id: "acp-grok/grok-4.7", provider: "acp-grok", model: "grok-4.7", displayName: "Grok 4.7" },
            { id: "claude-code/claude-fable-5-2", provider: "claude-code", model: "claude-fable-5-2" },
            // Must stay excluded:
            { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna" },
            { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon" },
            { id: "claude-code/opus", provider: "claude-code", model: "opus" },
            { id: "claude-code/sonnet", provider: "claude-code", model: "sonnet" },
            { id: "claude-code/haiku", provider: "claude-code", model: "haiku" },
            { id: "claude-code/claude-fable-5-1[1m]", provider: "claude-code", model: "claude-fable-5-1[1m]" },
            { id: "acp-media/flux-pro", provider: "acp-media", model: "flux-pro" },
            { id: "acp-media/whisper-large-v3", provider: "acp-media", model: "whisper-large-v3" },
            { id: "acp-dynamic/custom-coder", provider: "acp-dynamic", model: "custom-coder" },
          ],
        },
      });

      const team = await service.team_get(null);
      const selectableIds = (team.cascadeSelectableModels ?? []).map((m) => m.id);
      for (const allowed of [
        "codex/gpt-6.3-sol",
        "acp-antigravity/gemini-4-carbon",
        "acp-grok/grok-4.7",
        "claude-code/claude-fable-5-2",
      ]) {
        expect(selectableIds, `${allowed} deve aparecer em cascadeSelectableModels`).toContain(allowed);
      }
      for (const excluded of [
        "codex/gpt-6-luna",
        "acp-antigravity/gemini-pro-orchestrator-neon",
        "claude-code/opus",
        "claude-code/sonnet",
        "claude-code/haiku",
        "claude-code/claude-fable-5-1[1m]",
        "acp-media/flux-pro",
        "acp-media/whisper-large-v3",
        "acp-dynamic/custom-coder",
      ]) {
        expect(selectableIds, `${excluded} deve continuar excluído`).not.toContain(excluded);
      }

      // buildSeedCascades mantém semente curada (não injecta modelos dinâmicos não listados)
      const seedIds = [
        ...team.cascades!.workerCascade,
        ...team.cascades!.reserveCascade,
        ...team.cascades!.reviewerCascade,
      ].map((e) => e.modelId);
      expect(seedIds).not.toContain("codex/gpt-6.3-sol");
      expect(seedIds).not.toContain("acp-antigravity/gemini-4-carbon");
      expect(seedIds).not.toContain("acp-grok/grok-4.7");

      // team_set_cascade aceita modelos descobertos válidos e rejeita excluídos e review-only em worker
      const saved = await service.team_set_cascade({
        list: "workerCascade",
        entries: [
          { modelId: "codex/gpt-6.3-sol", enabled: true },
          { modelId: "acp-antigravity/gemini-4-carbon", enabled: true },
        ],
      });
      expect(saved.cascades.workerCascade).toEqual([
        { modelId: "codex/gpt-6.3-sol", enabled: true },
        { modelId: "acp-antigravity/gemini-4-carbon", enabled: true },
      ]);

      // team_set_override também aceita modelo descoberto válido
      const promoted = await service.team_set_override({ role: "worker", modelId: "acp-grok/grok-4.7" });
      expect(promoted.effectivePolicy).toBeDefined();
      const afterPromote = await service.team_get(null);
      expect(afterPromote.cascades!.workerCascade[0]).toEqual({ modelId: "acp-grok/grok-4.7", enabled: true });

      // Exclusões continuam rejeitadas em team_set_cascade e team_set_override
      for (const badId of [
        "codex/gpt-6-luna",
        "codex/gpt-6.2-astra",
        "claude-code/opus",
        "claude-code/claude-fable-5-1[1m]",
        "acp-media/whisper-large-v3",
        "acp-dynamic/custom-coder",
      ]) {
        await expect(service.team_set_cascade({
          list: "workerCascade",
          entries: [{ modelId: badId, enabled: true }],
        }), badId).rejects.toThrow();
        await expect(service.team_set_override({ role: "worker", modelId: badId }), badId).rejects.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("permite a primeira promoção via team_set_override de modelo dinâmico elegível a partir da semente com KV vazio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "har-cascata-seed-override-"));
    try {
      const catalogPath = join(dir, "model-catalog.json");
      writeFileSync(catalogPath, JSON.stringify({
        version: 1,
        models: [
          { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T3"] },
          { id: "codex/gpt-6.2-astra", provider: "codex", model: "gpt-6.2-astra", lab: "openai", tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
          { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: ["T1"], disabled: true },
        ],
        rolePolicy: {
          version: 1,
          coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5"], raciocinio: "medium", override: null },
          integrador: { template: "codex/gpt-6.2-astra", suplentes: [], permitidos: ["codex/gpt-6.2-astra"], raciocinio: "medium", override: null },
          revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
          peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
          triador: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/triador.md", override: null },
          arbitro: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", prompt: "locais/fluxo/prompts/arbitro.md", override: null },
        },
      }), "utf8");
      const kv = memoryKv();
      const service = createHarnessService({
        store: createHarnessStore(kv),
        roleCatalogPath: catalogPath,
        probe: {
          listPlugins: async () => [],
          listProviderModels: async () => [
            { id: "codex/gpt-6.3-sol", provider: "codex", model: "gpt-6.3-sol" },
            { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna" },
            { id: "acp-dynamic/custom-coder", provider: "acp-dynamic", model: "custom-coder" },
            { id: "claude-code/opus", provider: "claude-code", model: "opus" },
          ],
        },
      });

      const initial = await service.team_get(null);
      expect(initial.cascadeSource).toBe("seed");
      expect((initial.cascadeSelectableModels ?? []).map((m) => m.id)).toContain("codex/gpt-6.3-sol");

      // Modelos dinâmicos inelegíveis e modelos estáticos continuam rejeitados em semente sem mutar KV
      await expect(service.team_set_override({ role: "worker", modelId: "acp-dynamic/custom-coder" })).rejects.toThrow();
      await expect(service.team_set_override({ role: "worker", modelId: "codex/gpt-6-luna" })).rejects.toThrow();
      await expect(service.team_set_override({ role: "worker", modelId: "claude-code/opus" })).rejects.toThrow();
      await expect(service.team_set_override({ role: "worker", modelId: "claude-code/claude-sonnet-5-5" })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
      await expect(service.team_set_override({ role: "coordinator", modelId: "codex/gpt-6.3-sol" })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
      expect(await kv.get("harness:team")).toBeUndefined();

      // Primeira promoção directa de modelo dinâmico elegível a partir da semente curada
      const promoted = await service.team_set_override({ role: "worker", modelId: "codex/gpt-6.3-sol" });
      expect(promoted.effectivePolicy).toBeDefined();
      const after = await service.team_get(null);
      expect(after.cascadeSource).toBe("stored");
      expect(after.cascades!.workerCascade[0]).toEqual({ modelId: "codex/gpt-6.3-sol", enabled: true });
      expect(after.cascades!.workerCascade.length).toBeGreaterThan(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exclui modelos dinâmicos com lab unknown mesmo quando o roleCatalog está ausente", async () => {
    const missingCatalogPath = join(tmpdir(), `missing-role-catalog-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const service = createHarnessService({
      store: createHarnessStore(memoryKv()),
      roleCatalogPath: missingCatalogPath,
      probe: {
        listPlugins: async () => [],
        listProviderModels: async () => [
          { id: "acp-dynamic/custom-coder", provider: "acp-dynamic", model: "custom-coder" },
          { id: "acp-media/whisper-large-v3", provider: "acp-media", model: "whisper-large-v3" },
          { id: "codex/gpt-6.3-sol", provider: "codex", model: "gpt-6.3-sol" },
        ],
      },
    });

    const team = await service.team_get(null);
    expect(team.catalog?.state).toBe("missing");
    const selectableIds = (team.cascadeSelectableModels ?? []).map((m) => m.id);
    expect(selectableIds).not.toContain("acp-dynamic/custom-coder");
    expect(selectableIds).not.toContain("acp-media/whisper-large-v3");
    expect(selectableIds).toContain("codex/gpt-6.3-sol");

    await expect(service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: "acp-dynamic/custom-coder", enabled: true }],
    })).rejects.toThrow();
    await expect(service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: "acp-media/whisper-large-v3", enabled: true }],
    })).rejects.toThrow();
    await expect(service.team_set_override({
      role: "worker",
      modelId: "acp-dynamic/custom-coder",
    })).rejects.toThrow();
  });
});
