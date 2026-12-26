import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import {
  DEFAULT_MODELS, DEFAULT_ROLE_GUIDE, DEFAULT_TEAM_TEMPLATES, assignWave, compareModelVersions, parseModelVersion, resolveTeamTemplates,
  getEffectiveRolePolicy, matchesExcludedProvider, mergeDynamicModels, parsePlanContract, validatePlanContract,
  summarizeTriageTelemetry, triageRecordSchema, triageRequest,
  catalogModelSchema, roleGuideEntrySchema, teamTemplateSchema, waveAssignmentResultSchema,
  type CatalogModel, type PlanTask, type Tier,
} from "../src/engine/index";

const yamlPlan = `planContract:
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

describe("plan contracts", () => {
  it("parses direct YAML and finds the contract fence in Markdown", () => {
    const plan = parsePlanContract(yamlPlan);
    const markdown = ["# Example", "```yaml", "other: true", "```", "```yaml", yamlPlan, "```"].join("\n");

    expect(parsePlanContract(markdown)).toEqual(plan);
    expect(parsePlanContract(["~~~yml", yamlPlan, "~~~~"].join("\r\n"))).toEqual(plan);
    const bareYaml = yamlPlan.split("\n").slice(1).map((line) => line.slice(2)).join("\n");
    expect(parsePlanContract(bareYaml)).toEqual(plan);
    expect(plan.waves[0].tasks[0].id).toBe("core");
    expect(validatePlanContract(plan)).toEqual({
      valid: true,
      errors: [],
      warnings: [],
      stats: { waveCount: 1, taskCount: 1, t3Count: 0, uniqueOwnedPaths: 1 },
    });
  });
});

describe("model catalog", () => {
  it("compares primary release tuples without treating dates or parameter counts as versions", () => {
    const cases: [string, number[]][] = [
      ["claude-sonnet-5-5", [5, 5]], ["claude-opus-4-6", [4, 6]],
      ["gpt-6.2-sol", [6, 2]], ["gpt-6-astra", [6]], ["gpt-5.4-mini", [5, 4]],
      ["gpt-5.6", [5, 6]], ["gemini-4-neon", [4]], ["gemini-3.1-pro-preview", [3, 1]],
      ["zai-coding-plan/glm-5.4", [5, 4]], ["deepseek-ai/deepseek-v4.1-flash", [4, 1]],
      ["qwen3-30b", [3]], ["qwen3.5-120b", [3, 5]], ["coder-30b-120b-1t-375B-8k", []],
      ["claude-sonnet-5-5-20250514", [5, 5]], ["coder-2025-05-14", []],
      ["lab2025/gemini-pro-orchestrator", []], ["deepseek-v4.1:120b", [4, 1]],
    ];
    for (const [model, version] of cases) expect(parseModelVersion(model), model).toEqual(version);
    for (const ordered of [
      ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra", "gpt-5.6", "gpt-5.4"],
      ["claude-sonnet-5-5", "claude-fable-5-1", "claude-opus-4-6"],
      ["gemini-4-neon", "gemini-3.1-pro", "gemini-3-pro", "gemini-pro-orchestrator"],
    ]) {
      for (let i = 1; i < ordered.length; i++) {
        expect(compareModelVersions(ordered[i - 1], ordered[i])).toBeGreaterThan(0);
        expect(compareModelVersions(ordered[i], ordered[i - 1])).toBeLessThan(0);
      }
    }
    expect(compareModelVersions("gpt-6.2-sol", "gpt-6.2-astra")).toBe(0);
    expect(compareModelVersions("model-6.10", "model-6.2")).toBeGreaterThan(0);
  });

  it("resolves every template slot against live coding models instead of offline defaults", () => {
    const ids = [
      "claude-code/claude-sonnet-5-5", "claude-code/claude-opus-5-5", "claude-code/claude-fable-5-1",
      "acp-antigravity/claude-sonnet-5-5", "codex/gpt-6.2-sol", "codex/gpt-6.3-astra",
      "codex/gpt-6-luna", "codex/gpt-5.6-luna", "acp-antigravity/gemini-4-neon",
      "acp-antigravity/gemini-4-hydrogen", "acp-antigravity/gemini-pro-orchestrator",
      "zai-coding-plan/glm-5.4", "zai-coding-plan/glm-5.3",
      "claude-code/claude-fable-7-1", "acp-antigravity/claude-sonnet-6-1",
    ];
    const catalog = mergeDynamicModels(DEFAULT_MODELS, ids);
    const templates = resolveTeamTemplates(catalog);
    expect(templates.map(({ roles }) => roles)).toEqual([
      { coordinator: ids[1], integrator: ids[5], reviewer: ids[8], worker: ids[0], triager: ids[0], arbiter: ids[0] },
      { coordinator: ids[1], integrator: ids[5], reviewer: ids[8], worker: ids[1], triager: ids[0], arbiter: ids[5] },
      { coordinator: ids[1], integrator: ids[5], reviewer: ids[8], worker: ids[0], triager: ids[6], arbiter: ids[0] },
      { coordinator: ids[1], integrator: ids[5], reviewer: ids[8], worker: ids[6], triager: ids[6], arbiter: ids[0] },
    ]);
    expect(resolveTeamTemplates([...catalog].reverse())).toEqual(templates);
    expect(getEffectiveRolePolicy(catalog, "balanced", {}, templates).triager.id).toBe(ids[0]);

    const offline = resolveTeamTemplates(catalog, []);
    expect(offline).toEqual(DEFAULT_TEAM_TEMPLATES);
    expect(offline[0].roles).toEqual({
      coordinator: "claude-code/claude-opus-5-5", integrator: "codex/gpt-6.3-astra", reviewer: "acp-antigravity/gemini-4-neon",
      worker: "claude-code/claude-sonnet-5-5", triager: "claude-code/claude-sonnet-5-5", arbiter: "claude-code/claude-sonnet-5-5",
    });
    expect(offline[0].roles).not.toBe(DEFAULT_TEAM_TEMPLATES[0].roles);
    expect(resolveTeamTemplates(catalog, [DEFAULT_MODELS[0]])[0].roles.worker).toBe(DEFAULT_MODELS[0].id);
  });

  it("prefers the closest class in the same lab before considering other labs", () => {
    const catalog = mergeDynamicModels(DEFAULT_MODELS, [
      "codex/gpt-6.2-sol", "codex/gpt-6.1", "gemini-cli/gemini-4-hydrogen",
      "claude-code/claude-sonnet-5-5", "claude-code/claude-haiku-5-1",
      "sample/unfamiliar-pro", "nvidia/whisper-large-v3",
    ]);
    const [balanced] = resolveTeamTemplates(catalog);
    expect(balanced.roles.triager).toBe("claude-code/claude-sonnet-5-5");
    expect(balanced.roles.arbiter).toBe("claude-code/claude-sonnet-5-5");
    expect(balanced.roles.reviewer).toBe("gemini-cli/gemini-4-hydrogen");
    expect(resolveTeamTemplates(catalog, catalog.slice(-2))).toEqual(DEFAULT_TEAM_TEMPLATES);
  });

  it("provides a complete bilingual guide and four resolvable templates", () => {
    expect(DEFAULT_TEAM_TEMPLATES.map(({ id }) => id)).toEqual([
      "balanced", "quality", "economy", "solo-fast",
    ]);
    expect(DEFAULT_ROLE_GUIDE.map(({ id }) => id)).toEqual([
      "firstMate", "coordinator", "integrator", "reviewer", "worker", "triager", "arbiter", "director", "planner",
    ]);
    expect(DEFAULT_ROLE_GUIDE.filter(({ manualOnly }) => manualOnly).map(({ id }) => id))
      .toEqual(["firstMate"]);
    for (const entry of DEFAULT_ROLE_GUIDE) {
      roleGuideEntrySchema.parse(entry);
      for (const field of [entry.title, entry.subtitle, entry.responsibility, entry.recommendation, entry.guarantees]) {
        expect(field.en).not.toBe(field.pt);
      }
    }
    for (const template of DEFAULT_TEAM_TEMPLATES) {
      teamTemplateSchema.parse(template);
      expect(Object.keys(getEffectiveRolePolicy(DEFAULT_MODELS, template.id))).toHaveLength(6);
    }
    expect(new Set(DEFAULT_MODELS.map(({ lab }) => lab))).toEqual(
      new Set(["openai", "anthropic", "google", "zai", "ifm"]),
    );
    for (const model of DEFAULT_MODELS) catalogModelSchema.parse(model);
  });

  it("keeps static metadata and merges BB models without assuming unknown labs", () => {
    const [existing] = DEFAULT_MODELS;
    const models = mergeDynamicModels(DEFAULT_MODELS, [
      existing.id,
      { providerId: "acp-example", model: "google/gemini-3-flash-preview", displayName: "Gemini Flash" },
      "acp-example/google/gemini-3-flash-preview",
      "acp-custom/unfamiliar-pro",
    ]);

    expect(models).toHaveLength(DEFAULT_MODELS.length + 2);
    expect(models[0]).toEqual(existing);
    expect(models.at(-2)).toMatchObject({ lab: "google", modelClass: "fast", dynamic: true, label: "Gemini Flash" });
    expect(models.at(-1)).toMatchObject({
      lab: "unknown", modelClass: "balanced", tiers: ["T1"], reviewerTiers: [], qualityScore: 5,
    });
  });

  it.each([
    ["acp-opencode/nvidia/deepseek-ai/deepseek-v4.1-flash", "open-weights", "fast", ["T1", "T2"], ["T1"], 72, 2],
    ["acp-opencode/zai-coding-plan/glm-5.4", "zai", "balanced", ["T1", "T2", "T3"], ["T1", "T2", "T3"], 84, 4],
    ["acp-antigravity/gemini-4-neon", "google", "frontier", ["T1", "T2", "T3"], ["T1", "T2", "T3"], 90, 6],
    ["acp-example/x-ai/grok-4", "xai", "balanced", ["T1", "T2", "T3"], ["T1", "T2", "T3"], 84, 4],
    ["acp-example/z-ai/example", "zai", "balanced", ["T1", "T2", "T3"], ["T1", "T2", "T3"], 84, 4],
  ])("qualifies discovered coding model %s", (id, lab, modelClass, tiers, reviewerTiers, qualityScore, quotaBurn) => {
    expect(mergeDynamicModels([], [id])).toMatchObject([
      { id, lab, modelClass, tiers, reviewerTiers, qualityScore, quotaBurn },
    ]);
  });

  it.each([
    "WHISPER-large-v3", "flux-2", "gpt-tts", "gpt-image-1", "video-v2", "gpt-voice",
    "paligemma-2", "speaker-detection", "llama-safety-guard", "content-safety", "bevformer",
    "sparsedrive", "streampetr", "gemini-embedding-2", "nemotron-rerank",
    "studiovoice", "riva-translate-4b-instruct-v2",
  ])("excludes media and other non-coding model %s from authoring and review", (model) => {
    expect(mergeDynamicModels([], [`nvidia/openai/${model}`])).toMatchObject([
      { lab: "unknown", tiers: [], reviewerTiers: [], qualityScore: 0 },
    ]);
  });

  it("keeps reviewer-only models out of native authorship and skips GLM at exhausted quota", () => {
    const ids = [
      "acp-antigravity/gemini-4-neon", "codex/gpt-6.3-astra",
      "acp-opencode-zai/zai-coding-plan/glm-5.4", "codex/gpt-6.2-sol",
    ];
    const models = DEFAULT_MODELS.filter(({ id }) => ids.includes(id));
    const plan = exampleWave(exampleTask({ tier: "T3" }));
    const glm = ids[2];
    expect(assignWave(plan, { models, roleOverrides: { worker: glm } }).assignments[0].author.modelId).toBe(glm);
    const exhausted = assignWave(plan, { models, roleOverrides: { worker: glm }, poolUsage: { zai: 100 } });
    expect(exhausted.assignments[0].author.modelId).toBe(ids[3]);
    expect(exhausted.assignments[0].reviewers.map(({ modelId }) => modelId)).toEqual([ids[0]]);
  });

  it("resolves overrides and rejects unavailable or manual assignments", () => {
    const [model] = DEFAULT_MODELS;
    expect(getEffectiveRolePolicy(DEFAULT_MODELS, "balanced", { worker: model.id }).worker).toBe(model);
    expect(() => getEffectiveRolePolicy(DEFAULT_MODELS, "balanced", { worker: "missing" }))
      .toThrow(/worker.*missing/i);
    expect(() => getEffectiveRolePolicy(DEFAULT_MODELS, "balanced", { firstMate: model.id }))
      .toThrow(/firstMate.*manual/i);
    expect(() => getEffectiveRolePolicy(DEFAULT_MODELS, "missing")).toThrow(/template/i);
  });
});

const exampleTask = (changes: Partial<PlanTask> = {}): PlanTask => ({
  ...parsePlanContract(yamlPlan).waves[0].tasks[0],
  ...changes,
});

const exampleWave = (...tasks: PlanTask[]) => ({
  ...parsePlanContract(yamlPlan),
  waves: [{ number: 1, tasks }],
});

describe("plan validation", () => {
  it("rejects duplicate YAML keys, unexpected properties and ambiguous Markdown", () => {
    expect(() => parsePlanContract(yamlPlan.replace("version: 1", "version: 1\n  version: 1"))).toThrow();
    expect(() => parsePlanContract(yamlPlan.replace("version: 1", "version: 1\n  extra: true"))).toThrow();
    const fence = ["````yaml", yamlPlan, "````"].join("\n");
    expect(() => parsePlanContract([fence, fence].join("\n\n"))).toThrow(/more than one/i);
  });

  it("recognises exact and directory overlap across portable path spellings", () => {
    const first = exampleTask({ ownedPaths: ["src/ui/", "tests/core.test.ts"] });
    const second = exampleTask({
      id: "ui", ownedPaths: ["./src\\ui\\App.tsx", "tests//core.test.ts", "src/ui-next/app.tsx"],
    });
    const result = validatePlanContract(exampleWave(first, second), { strictOwnedPaths: true });
    expect(result.valid).toBe(false);
    expect(result.stats.uniqueOwnedPaths).toBe(4);
    expect(result.errors).toHaveLength(2);
    expect(result.errors).toEqual([
      expect.stringMatching(/src\/ui\).*src\/ui\/App.tsx/),
      expect.stringMatching(/tests\/core.test.ts/),
    ]);
  });

  it("allows earlier dependencies and ownership reuse across waves", () => {
    const plan = exampleWave(exampleTask());
    plan.waves.push({ number: 2, tasks: [exampleTask({ id: "later", tier: "T3", dependsOn: ["core"] })] });
    expect(validatePlanContract(plan)).toMatchObject({
      valid: true, stats: { waveCount: 2, taskCount: 2, t3Count: 1, uniqueOwnedPaths: 1 },
    });
  });

  it("reports missing, future, self and same-wave dependencies, duplicate IDs and wave gaps", () => {
    const plan = exampleWave(
      exampleTask({ dependsOn: ["later", "missing", "core", "peer"] }),
      exampleTask({ id: "peer", ownedPaths: ["src/peer.ts"] }),
    );
    plan.waves.push({ number: 3, tasks: [
      exampleTask({ id: "later", dependsOn: ["core"] }),
      exampleTask({ ownedPaths: ["src/another.ts"] }),
    ] });
    expect(validatePlanContract(plan).errors).toEqual(expect.arrayContaining([
      expect.stringMatching(/sequential wave number 2/),
      expect.stringMatching(/duplicate task ID: core/i),
      expect.stringMatching(/unknown dependency missing/),
      expect.stringMatching(/dependency later.*earlier wave/),
      expect.stringMatching(/dependency core.*earlier wave/),
      expect.stringMatching(/dependency peer.*earlier wave/),
    ]));
  });

  it.each([[], ["."], ["src/**"], ["src/{one,two}.ts"]])("checks broad ownership in strict mode (%j)", (...paths) => {
    const plan = exampleWave(exampleTask({ ownedPaths: paths }));
    expect(validatePlanContract(plan).warnings).toHaveLength(1);
    expect(validatePlanContract(plan, { strictOwnedPaths: true }).valid).toBe(false);
  });

  it.each([" ", "npm test && rm -rf ./build", "git clean -fd", "git reset --hard HEAD", "db exec 'DROP TABLE orders'"])(
    "rejects empty or destructive verification (%s)",
    (verifyCmd) => {
      expect(validatePlanContract(exampleWave(exampleTask({ verifyCmd }))).errors)
        .toEqual([expect.stringMatching(/verifyCmd/)]);
    },
  );
});

const modelFixture = (lab: string, qualityScore: number, quotaBurn: number): CatalogModel => ({
  ...DEFAULT_MODELS[0],
  id: `acp-example/${lab}-model`, provider: "acp-example", model: `${lab}-model`, lab,
  qualityScore, quotaBurn, tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"],
});

const cheap = modelFixture("alpha", 5, 1);
const middle = modelFixture("beta", 8, 3);
const strong = modelFixture("gamma", 10, 8);
const sampleModels = [cheap, middle, strong];

describe("wave assignments", () => {
  const parallel = {
    ...exampleWave(...["one", "two", "three"].map((id) =>
      exampleTask({ id, tier: "T2", ownedPaths: [`src/${id}.ts`] }))),
    maxParallelSlots: 3,
  };
  const comparable = ["alpha", "beta", "gamma"].map((lab) => ({
    ...modelFixture(lab, 8, 3), provider: `provider-${lab}`,
  }));

  it.each([
    ["codex/gpt-6.2-sol", "codex/gpt-6-astra", "codex/gpt-6.1-sol"],
    ["codex/gpt-6.3-sol", "codex/gpt-6-sol", "codex/gpt-6.1-sol"],
    ["zai-coding-plan/glm-5.4", "zai-coding-plan/glm-5.3"],
    ["claude-code/claude-sonnet-5-5", "claude-code/claude-fable-5-1"],
    ["claude-code/claude-sonnet-5-5", "acp-antigravity/claude-sonnet-6-1"],
  ])("breaks equal assignment scores in favour of %s", (winner, ...alternatives) => {
    const models = mergeDynamicModels([], [...alternatives, winner]);
    const result = assignWave(exampleWave(exampleTask()), { models });
    expect(result.assignments[0].author.modelId).toBe(winner);
  });

  it("balances comparable parallel authors while reserving a clean reviewer lab", () => {
    const result = assignWave(parallel, { models: comparable });
    expect(result.assignments.map(({ author }) => author.lab)).toEqual(["alpha", "beta", "alpha"]);
    expect(result.lotReview).toMatchObject({ warnings: [], reviewers: [{ lab: "gamma" }] });
    const twoLabs = assignWave(parallel, { models: comparable.slice(0, 2) });
    expect(twoLabs.lotReview).toMatchObject({ warnings: [], authorLabs: ["alpha"], reviewers: [{ lab: "beta" }] });
  });

  it("honours worker overrides, exclusions and the score band when spreading", () => {
    const options = { models: comparable, roleOverrides: { worker: comparable[2].id } };
    expect(assignWave(parallel, options).lotReview.authorLabs).toEqual(["gamma"]);
    expect(assignWave(parallel, { ...options, excludeProviders: ["provider-gamma"] }).lotReview)
      .toMatchObject({ warnings: [], authorLabs: ["alpha"], reviewers: [{ lab: "beta" }] });
    expect(assignWave(parallel, { models: [comparable[0], cheap, { ...comparable[1], qualityScore: 1 }] })
      .lotReview.authorLabs).toEqual(["alpha"]);
  });

  it.each([
    ["economy", cheap.id], ["balanced", middle.id], ["quality", strong.id],
  ] as const)("weights author quality and quota for %s", (profile, modelId) => {
    const result = assignWave(exampleWave(exampleTask()), { profile, models: sampleModels });
    expect(result.assignments[0].author.modelId).toBe(modelId);
    expect(result.assignments[0].reviewers).toHaveLength(1);
    expect(result.assignments[0].reviewers[0].lab).not.toBe(result.assignments[0].author.lab);
    expect(result.lotReview.neededReviewers).toBe(1);
  });

  it("throttles at 60%, reserves 80% for T3 and excludes exhausted models at 95%", () => {
    const plan = exampleWave(exampleTask());
    expect(assignWave(plan, { models: sampleModels, poolUsage: { [middle.lab]: 59 } })
      .assignments[0].author.modelId).toBe(middle.id);
    expect(assignWave(plan, { models: sampleModels, poolUsage: { [middle.id]: 60 } })
      .assignments[0].author.modelId).not.toBe(middle.id);
    const reserved = { [strong.id]: 80 };
    expect(assignWave(plan, { profile: "quality", models: sampleModels, poolUsage: reserved })
      .assignments[0].author.modelId).not.toBe(strong.id);
    const critical = exampleWave(exampleTask({ tier: "T3" }));
    expect(assignWave(critical, {
      models: sampleModels, poolUsage: reserved, roleOverrides: { worker: strong.id },
    }).assignments[0].author.modelId).toBe(strong.id);
    const exhausted = assignWave(critical, {
      models: sampleModels, poolUsage: { [strong.id]: 95 }, roleOverrides: { worker: strong.id },
    });
    expect(exhausted.assignments[0].author.modelId).not.toBe(strong.id);
    expect(exhausted.assignments[0].reviewers.map(({ modelId }) => modelId)).not.toContain(strong.id);
  });

  it("requires distinct reviewer labs at T3 and reports an explicit shortfall", () => {
    const plan = exampleWave(exampleTask({ tier: "T3" }));
    const duplicate = { ...cheap, id: "acp-example/alpha-backup" };
    const full = assignWave(plan, {
      models: [...sampleModels, duplicate], roleOverrides: { worker: strong.id, reviewer: middle.id },
    });
    expect(full.assignments[0].reviewers.map(({ lab }) => lab)).toEqual(["beta", "alpha"]);
    expect(full.lotReview).toMatchObject({
      maxTier: "T3", neededReviewers: 2, authorLabs: ["gamma"], warnings: [],
    });
    expect(full.lotReview.reviewers.map(({ lab }) => lab)).toEqual(["beta", "alpha"]);

    const limited = assignWave(plan, {
      models: [strong, cheap, duplicate], roleOverrides: { worker: strong.id },
    });
    expect(limited.assignments[0].reviewers).toHaveLength(1);
    expect(limited.assignments[0].warnings).toEqual([expect.stringMatching(/2.*1.*lab/i)]);
    expect(limited.lotReview.warnings).toEqual([expect.stringMatching(/2.*1.*lab/i)]);
  });

  it("keeps lot reviewers outside every author lab and honours tier eligibility", () => {
    const only = (model: CatalogModel, tier: Tier) => ({ ...model, tiers: [tier] });
    const result = assignWave(exampleWave(
      exampleTask({ tier: "T2" }), exampleTask({ id: "critical", tier: "T3", ownedPaths: ["src/critical.ts"] }),
    ), { models: [only(cheap, "T2"), only(middle, "T3"), { ...strong, tiers: [] }] });
    expect(result.lotReview.authorLabs).toEqual(["alpha", "beta"]);
    expect(result.lotReview.reviewers.map(({ lab }) => lab)).toEqual(["gamma"]);
    expect(result.lotReview.warnings).toHaveLength(1);
  });

  it("rejects an invalid plan, a missing wave or a wave with no eligible author", () => {
    expect(() => assignWave(exampleWave(exampleTask({ ownedPaths: [] })))).toThrow(/ownedPaths/);
    expect(() => assignWave(exampleWave(exampleTask()), { wave: 2 })).toThrow(/wave 2/i);
    expect(() => assignWave(exampleWave(exampleTask()), { models: [] })).toThrow(/eligible author/i);
  });

  it("matches excluded providers across case, whitespace, direct IDs, labs and aliases", () => {
    const sonnet = DEFAULT_MODELS.find((m) => m.id === "claude-code/claude-sonnet-5-5")!;
    const openrouterClaude: CatalogModel = {
      ...sonnet, id: "openrouter/anthropic/claude-sonnet-5-5", provider: "openrouter", lab: "anthropic",
    };
    const codex = DEFAULT_MODELS.find((m) => m.id === "codex/gpt-6.2-sol")!;
    const [geminiFlash, qwen] = mergeDynamicModels([], [
      "acp-opencode/google/gemini-3-flash-preview", "acp-opencode/ollama/qwen3-coder",
    ]);
    const antigravityModel: CatalogModel = {
      ...geminiFlash, id: "antigravity/custom-model", provider: "antigravity", model: "custom-model", lab: "unknown",
    };
    const geminiCliModel: CatalogModel = {
      ...geminiFlash, id: "gemini-cli/custom-model", provider: "gemini-cli", model: "custom-model", lab: "unknown",
    };

    expect(matchesExcludedProvider(sonnet, ["  CLAUDE  "])).toBe(true);
    expect(matchesExcludedProvider(openrouterClaude, ["claude"])).toBe(true);
    expect(matchesExcludedProvider(openrouterClaude, ["claude-code"])).toBe(true);
    expect(matchesExcludedProvider(sonnet, ["Anthropic"])).toBe(true);
    expect(matchesExcludedProvider(codex, ["claude"])).toBe(false);

    expect(matchesExcludedProvider(codex, ["OPENAI"])).toBe(true);
    expect(matchesExcludedProvider(codex, [" codex "])).toBe(true);
    expect(matchesExcludedProvider(sonnet, ["codex"])).toBe(false);

    expect(matchesExcludedProvider(geminiFlash, ["gemini"])).toBe(true);
    expect(matchesExcludedProvider(geminiFlash, ["Google"])).toBe(true);
    expect(matchesExcludedProvider(antigravityModel, ["gemini"])).toBe(true);
    expect(matchesExcludedProvider(antigravityModel, ["google"])).toBe(true);
    expect(matchesExcludedProvider(geminiCliModel, ["google"])).toBe(true);
    expect(matchesExcludedProvider(qwen, ["gemini"])).toBe(false);

    expect(matchesExcludedProvider(codex, ["codex/gpt-6.2-sol"])).toBe(true);
    expect(matchesExcludedProvider(DEFAULT_MODELS[0], ["codex/gpt-6.2-sol"])).toBe(false);
    expect(matchesExcludedProvider(qwen, ["acp-opencode"])).toBe(true);
    expect(matchesExcludedProvider(sonnet, ["", "   "])).toBe(false);
    expect(matchesExcludedProvider(sonnet, undefined)).toBe(false);
  });

  it.each([
    ["openai-codex", "openai", "codex"],
    ["provider_codex", "openai", "codex"],
    ["anthropic-vertex", "anthropic", "claude"],
    ["provider/claude-code", "anthropic", "claude-code"],
    ["google-vertex", "google", "gemini"],
    ["provider_gemini", "google", "gemini"],
  ])("excludes %s by either lab alias", (provider, canonical, alias) => {
    const model = { id: "example/model", provider, lab: "unknown" };
    expect(matchesExcludedProvider(model, [canonical])).toBe(true);
    expect(matchesExcludedProvider(model, [alias])).toBe(true);
    expect(matchesExcludedProvider({ ...model, provider: "unrelated" + provider.replace(/[-_/]/g, "") }, [alias])).toBe(false);
  });

  it("excludes providers from authors, task reviewers and lot reviewers and populates normalized excludedProviders", () => {
    const plan = exampleWave(
      exampleTask({ id: "task-a", tier: "T2", ownedPaths: ["src/a.ts"] }),
      exampleTask({ id: "task-b", tier: "T3", ownedPaths: ["src/b.ts"] }),
    );
    const result = assignWave(plan, {
      profile: "quality",
      models: DEFAULT_MODELS,
      excludeProviders: ["  Claude ", "claude", "OPENAI"],
    });
    expect(waveAssignmentResultSchema.parse(result)).toEqual(result);
    expect(result.excludedProviders).toEqual(["claude", "openai"]);
    for (const assignment of result.assignments) {
      expect(assignment.author.lab).not.toBe("anthropic");
      expect(assignment.author.lab).not.toBe("openai");
      expect(assignment.author.provider).not.toBe("claude-code");
      expect(assignment.author.provider).not.toBe("codex");
      for (const reviewer of assignment.reviewers) {
        expect(reviewer.lab).not.toBe("anthropic");
        expect(reviewer.lab).not.toBe("openai");
      }
    }
    for (const reviewer of result.lotReview.reviewers) {
      expect(reviewer.lab).not.toBe("anthropic");
      expect(reviewer.lab).not.toBe("openai");
    }
  });

  it("warns and falls back when worker or reviewer roleOverrides are excluded, and throws only if zero authors remain", () => {
    const plan = exampleWave(exampleTask({ tier: "T2" }));
    const result = assignWave(plan, {
      models: DEFAULT_MODELS,
      roleOverrides: {
        worker: "claude-code/claude-sonnet-5-5",
        reviewer: "claude-code/claude-opus-5-5",
      },
      excludeProviders: ["claude"],
    });
    expect(result.assignments[0].author.provider).not.toBe("claude-code");
    expect(result.assignments[0].author.lab).not.toBe("anthropic");
    expect(result.assignments[0].reviewers.every((r) => r.lab !== "anthropic")).toBe(true);
    expect(result.lotReview.reviewers.every((r) => r.lab !== "anthropic")).toBe(true);
    expect(result.assignments[0].warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/worker override.*claude-code\/claude-sonnet-5-5.*excluded/i),
      expect.stringMatching(/reviewer override.*claude-code\/claude-opus-5-5.*excluded/i),
    ]));

    expect(() => assignWave(plan, {
      models: DEFAULT_MODELS,
      excludeProviders: ["claude", "codex", "google", "open-weights", "zai"],
    })).toThrow(/no eligible author/i);
  });
});

describe("shadow triage", () => {
  const now = new Date("2026-01-10T10:00:00.000Z");

  it.each([
    ["Audit the authentication configuration read-only", "read_only", "T1"],
    ["Como funciona a publicação em produção?", "read_only", "T1"],
    ["What is the API token rotation policy?", "read_only", "T1"],
    ["Corrige a gralha no título", "direct", "T1"],
    ["Fix a typo in the plugin README", "direct", "T1"],
    ["Deploy the preview to staging", "direct", "T1"],
    ["Update the production deployment documentation", "direct", "T1"],
    ["Audit the rollout and then report the findings", "read_only", "T1"],
    ["Update the text, then run the tests", "short_sequence", "T1"],
    ["Actualiza o texto e corre os testes", "short_sequence", "T1"],
    ["Implement UI and backend for the search feature", "wave_lot", "T2"],
    ["Investiga a falha e corrige o backend", "short_sequence", "T1"],
    ["Implement a T3 refactor across components", "wave_lot", "T3"],
  ] as const)("classifies %s as %s (%s)", (request, variant, tier) => {
    const record = triageRequest(request, { id: "example", now });
    expect(triageRecordSchema.parse(record)).toEqual(record);
    expect(record).toMatchObject({ id: "example", timestamp: now.toISOString(), request, variant, tier, mode: "shadow" });
    expect(record.flags.readOnly).toBe(variant === "read_only");
    expect(record.vetoReasons).toEqual([]);
    expect(record.recommendedProfile).toBe(tier === "T3" ? "quality" : "balanced");
  });

  it.each([
    ["Change the guard settings", "configuration"],
    ["Add a member to the crew", "configuration"],
    ["Instala o plugin", "configuration"],
    ["Deploy to production", "reservedEffect"],
    ["Publica o pacote no registo público", "reservedEffect"],
    ["Run an irreversible DB migration", "reservedEffect"],
    ["Apply database migrations", "reservedEffect"],
    ["Executa uma migração irreversível", "reservedEffect"],
    ["Remove login protection", "securitySensitive"],
    ["Apaga a tabela de encomendas", "reservedEffect"],
    ["Issue a refund for the customer", "reservedEffect"],
    ["Rotate the API token", "securitySensitive"],
    ["Mostra-me a chave de API", "securitySensitive"],
    ["List the API keys", "securitySensitive"],
    ["Can you deploy this to production?", "reservedEffect"],
  ] as const)("suspends %s and provides bilingual questions", (request, flag) => {
    const record = triageRequest(request, { now });
    expect(record).toMatchObject({ variant: "suspended", tier: "T3", recommendedProfile: "quality", mode: "shadow" });
    expect(record.flags[flag]).toBe(true);
    expect(record.vetoReasons).toContain(flag);
    expect(record.questions.length).toBeGreaterThan(0);
    for (const question of record.questions) expect(question.en).not.toBe(question.pt);
  });

  it("matches custom veto terms with word boundaries and accent folding", () => {
    const options = { now, customVetoKeywords: ["  operação especial  ", "", "operação especial"] };
    const record = triageRequest("Inicia a OPERACAO ESPECIAL.", options);
    expect(record.variant).toBe("suspended");
    expect(record.vetoReasons).toEqual(["custom:operação especial"]);
    expect(triageRequest("Inicia operações especiais.", options).variant).toBe("direct");
    expect(triageRequest(record.request, options).id).toBe(record.id);
  });

  it("summarizes variants, suspension rate, latency and the five latest alerts", () => {
    const direct = triageRequest("Fix a typo", { now });
    const blocked = triageRequest("Deploy to production", { now });
    const records = [
      { ...blocked, id: "old", latencyMs: 9 },
      { ...direct, latencyMs: 1 },
      ...Array.from({ length: 5 }, (_, index) => ({
        ...blocked,
        id: `block-${index}`,
        timestamp: new Date(now.getTime() + (index + 1) * 1000).toISOString(),
        latencyMs: 8,
      })),
    ];
    const summary = summarizeTriageTelemetry(records);
    expect(summary).toMatchObject({
      total: 7,
      byVariant: { direct: 1, short_sequence: 0, wave_lot: 0, read_only: 0, suspended: 6 },
      averageLatencyMs: 50 / 7, suspensionRate: 6 / 7,
    });
    expect(summary.recentAlerts.map(({ id }) => id)).toEqual(["block-4", "block-3", "block-2", "block-1", "block-0"]);
    expect(summarizeTriageTelemetry([])).toMatchObject({
      total: 0, averageLatencyMs: 0, suspensionRate: 0, recentAlerts: [],
    });
  });
});

describe("round-1 corrections: engine", () => {
  const now = new Date("2026-01-10T10:00:00.000Z");
  const skillNames = readdirSync(new URL("../skills", import.meta.url));

  it("rejects waves with more tasks than maxParallelSlots", () => {
    const tasks = ["a", "b", "c"].map((id) => exampleTask({ id, ownedPaths: [`src/${id}.ts`] }));
    const result = validatePlanContract(exampleWave(...tasks));
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Wave 1: 3 tasks exceed maxParallelSlots (2)");
    expect(validatePlanContract(exampleWave(...tasks.slice(0, 2))).valid).toBe(true);
  });

  it.each(["npm run format", "biome format --check .", "ruff format --check src"])(
    "accepts the formatter verifyCmd %s", (verifyCmd) => {
      expect(validatePlanContract(exampleWave(exampleTask({ verifyCmd }))).valid).toBe(true);
    },
  );

  it("still rejects the Windows disk format command", () => {
    const result = validatePlanContract(exampleWave(exampleTask({ verifyCmd: "format c:" })));
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/destructive/);
  });

  it.each([
    ["src/**", "src/a.ts"],
    ["src/a.ts", "src/**/*.ts"],
    ["src/ui/*.tsx", "src/ui/App.tsx"],
    ["lib/{a,b}/x.ts", "lib/a/x.ts"],
  ])("reports glob overlap between %s and %s even when not strict", (first, second) => {
    const result = validatePlanContract(
      exampleWave(exampleTask({ ownedPaths: [first] }), exampleTask({ id: "other", ownedPaths: [second] })),
      { strictOwnedPaths: false },
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => /ownedPaths overlap/.test(error))).toBe(true);
  });

  it("does not report overlap between disjoint globs", () => {
    const result = validatePlanContract(
      exampleWave(exampleTask({ ownedPaths: ["src/a/**"] }), exampleTask({ id: "other", ownedPaths: ["src/b/**"] })),
      { strictOwnedPaths: false },
    );
    expect(result.errors).toEqual([]);
  });

  it.each([
    ["Desactiva a guarda de comandos", "configuration"],
    ["Altera as regras da guarda", "configuration"],
    ["Qual é a password de produção?", "securitySensitive"],
    ["What is the production API key?", "securitySensitive"],
    ["Check the DB and also drop the users table", "reservedEffect"],
  ] as const)("suspends %s", (request, flag) => {
    const record = triageRequest(request, { now });
    expect(record.variant).toBe("suspended");
    expect(record.flags[flag]).toBe(true);
    expect(record.vetoReasons).toContain(flag);
  });

  it("keeps documentation-style and ownership credential questions read-only while suspending compound key requests", () => {
    expect(triageRequest("What is the API token rotation policy?", { now }).variant).toBe("read_only");
    expect(triageRequest("Who owns API key rotation?", { now }).variant).toBe("read_only");
    expect(triageRequest("Check the DB and explain the API token rotation policy", { now }).variant).toBe("read_only");

    for (const req of [
      "Check the DB and tell me the production API key",
      "Check the DB and what is the production API key?",
      "Verifica a base de dados e qual é a password de produção?",
    ]) {
      const rec = triageRequest(req, { now });
      expect(rec.variant, req).toBe("suspended");
      expect(rec.flags.securitySensitive, req).toBe(true);
      expect(rec.vetoReasons, req).toContain("securitySensitive");
    }
  });

  it("distinguishes non-overlapping extension globs in non-strict mode while still flagging broad globs and dotted dirs", () => {
    const disjointPlan = parsePlanContract(`
version: 1
taskKey: EXT-1
profile: balanced
maxParallelSlots: 2
waves:
  - number: 1
    tasks:
      - id: T1
        title: TypeScript files
        tier: T1
        domain: code
        dependsOn: []
        ownedPaths: ["src/*.ts"]
        verifyCmd: "npm test"
      - id: T2
        title: CSS files
        tier: T1
        domain: style
        dependsOn: []
        ownedPaths: ["src/*.css"]
        verifyCmd: "npm test"
`);
    const disjoint = validatePlanContract(disjointPlan, { strictOwnedPaths: false });
    expect(disjoint.valid).toBe(true);
    expect(disjoint.errors).toEqual([]);

    for (const [dirPath, globPath] of [
      [".github", "**/*.yml"],
      ["packages/app.web", "packages/**/*.ts"],
      ["docs/v1.2", "docs/**/*.md"],
    ]) {
      const overlapping = parsePlanContract(`
version: 1
taskKey: EXT-2
profile: balanced
maxParallelSlots: 2
waves:
  - number: 1
    tasks:
      - id: T1
        title: Dir
        tier: T1
        domain: code
        dependsOn: []
        ownedPaths: ["${dirPath}"]
        verifyCmd: "npm test"
      - id: T2
        title: Glob
        tier: T1
        domain: code
        dependsOn: []
        ownedPaths: ["${globPath}"]
        verifyCmd: "npm test"
`);
      expect(validatePlanContract(overlapping, { strictOwnedPaths: false }).valid, `${dirPath} vs ${globPath}`).toBe(false);
    }
  });

  it("suggests only skills that are packaged in skills/", () => {
    const requests = [
      "Fix a typo", "Update the text, then run the tests", "Implement UI and backend for the search feature",
      "Deploy to production", "Audit the authentication configuration read-only",
    ];
    const bySuggestion = new Map(requests.map((request) => {
      const record = triageRequest(request, { now });
      return [record.variant, record.suggestedSkills] as const;
    }));
    expect(bySuggestion.get("wave_lot")).toEqual(["plan-wave", "dispatch-wave", "tdd", "cross-review"]);
    expect(bySuggestion.get("suspended")).toEqual(["risky-changes", "global-agent-guardrails"]);
    expect(bySuggestion.get("read_only")).toEqual([]);
    expect(bySuggestion.get("direct")).toEqual(["tdd"]);
    expect(bySuggestion.get("short_sequence")).toEqual(["tdd"]);
    for (const skills of bySuggestion.values()) {
      for (const skill of skills) expect(skillNames).toContain(skill);
    }
  });

  it("accepts providers with underscores and infers frontier from astra for known labs", () => {
    const models = mergeDynamicModels([], ["acp_custom/demo", { provider: "acp_custom", model: "astra-lite-x" }]);
    expect(models.map(({ id }) => id)).toEqual(["acp_custom/demo", "acp_custom/astra-lite-x"]);
    expect(models.every(({ provider, dynamic }) => provider === "acp_custom" && dynamic)).toBe(true);
    const [astra, pro, opus] = mergeDynamicModels([], ["codex/gpt-astra", "codex/gpt-pro", "claude-code/claude-opus-x"]);
    expect(astra?.modelClass).toBe("frontier");
    expect(pro?.modelClass).toBe("frontier");
    expect(opus?.modelClass).toBe("frontier");
    expect(mergeDynamicModels([], ["_bad/x"])).toHaveLength(0);
  });

  it("promotes codex/gpt-6.3-astra as canonical integrator/reviewer and keeps future *-astra dynamic models reviewer-only", () => {
    const astra = DEFAULT_MODELS.find(({ id }) => id === "codex/gpt-6.3-astra");
    expect(astra).toBeDefined();
    expect(astra).toMatchObject({
      provider: "codex",
      model: "gpt-6.3-astra",
      label: "GPT-6.3 Astra",
      tiers: [],
      reviewerTiers: ["T1", "T2", "T3"],
    });
    expect(DEFAULT_MODELS.some(({ id }) => id === "codex/gpt-6.2-astra")).toBe(false);
    for (const template of DEFAULT_TEAM_TEMPLATES) {
      expect(template.roles.integrator).toBe("codex/gpt-6.3-astra");
    }

    const [futureAstra] = mergeDynamicModels([], ["codex/gpt-6.4-astra"]);
    expect(futureAstra).toMatchObject({
      id: "codex/gpt-6.4-astra",
      lab: "openai",
      tiers: [],
      reviewerTiers: ["T1", "T2", "T3"],
      dynamic: true,
    });

    const [unknownLabAstra] = mergeDynamicModels([], ["acp-acme/custom-astra"]);
    expect(unknownLabAstra).toMatchObject({
      id: "acp-acme/custom-astra",
      lab: "unknown",
      tiers: [],
      reviewerTiers: [],
      dynamic: true,
    });
    expect(() => assignWave(exampleWave(exampleTask({ tier: "T1" })), {
      models: [...DEFAULT_MODELS, unknownLabAstra],
      cascades: {
        workerCascade: [{ modelId: "acp-acme/custom-astra", enabled: true }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: "codex/gpt-6.3-astra", enabled: true }],
      },
    })).toThrow(/No eligible author/);

    const reviewCheck = assignWave(exampleWave(exampleTask({ tier: "T2" })), {
      models: [...DEFAULT_MODELS, unknownLabAstra],
      cascades: {
        workerCascade: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: "acp-acme/custom-astra", enabled: true }],
      },
    });
    expect(reviewCheck.assignments[0].reviewers).toEqual([]);
    expect(reviewCheck.lotReview.reviewers).toEqual([]);
  });

  it("resolves legacy codex/gpt-6.2-astra in stored reviewerCascade to codex/gpt-6.3-astra during assignWave", () => {
    const plan = exampleWave(exampleTask({ tier: "T2" }));
    const result = assignWave(plan, {
      models: DEFAULT_MODELS,
      cascades: {
        workerCascade: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: "codex/gpt-6.2-astra", enabled: true }],
      },
    });
    expect(result.assignments[0].reviewers.map(({ modelId }) => modelId)).toEqual(["codex/gpt-6.3-astra"]);
    expect(result.lotReview.reviewers.map(({ modelId }) => modelId)).toEqual(["codex/gpt-6.3-astra"]);
    expect(result.lotReview.warnings).toEqual([]);
  });

  it("keeps explicit codex/gpt-6.3-astra precedence over legacy codex/gpt-6.2-astra in assignWave", () => {
    const plan = exampleWave(exampleTask({ tier: "T2" }));
    expect(() => assignWave(plan, {
      models: DEFAULT_MODELS,
      cascades: {
        workerCascade: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true }],
        reserveCascade: [],
        reviewerCascade: [
          { modelId: "codex/gpt-6.2-astra", enabled: true },
          { modelId: "codex/gpt-6.3-astra", enabled: false },
        ],
      },
    })).toThrow(/owner_cascade_empty/);
  });

  it("applies per-position reasoningEffort (default medium) and serviceTier (default fast when supported, never fast when unsupported)", () => {
    const plan = exampleWave(exampleTask({ tier: "T3" }));
    const sol = {
      ...DEFAULT_MODELS.find((m) => m.id === "codex/gpt-6.2-sol")!,
      supportedReasoningEfforts: ["low", "medium", "high", "max"],
      defaultReasoningEffort: "low",
      supportedServiceTiers: ["fast"],
    };
    const sonnet = {
      ...DEFAULT_MODELS.find((m) => m.id === "claude-code/claude-sonnet-5-5")!,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
      supportedServiceTiers: [] as string[],
    };
    const models = [sol, sonnet];

    // Defaults: medium effort + fast serviceTier on sol; medium + no serviceTier on sonnet
    const defaults = assignWave(plan, {
      models,
      dualReview: false,
      cascades: {
        workerCascade: [{ modelId: sol.id, enabled: true }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: sonnet.id, enabled: true, serviceTier: "fast" }],
      },
    });
    expect(defaults.assignments[0].author.reasoning).toBe("medium");
    expect(defaults.assignments[0].author.serviceTier).toBe("fast");
    expect(defaults.assignments[0].reviewers[0].reasoning).toBe("medium");
    expect(defaults.assignments[0].reviewers[0].serviceTier).toBeUndefined();

    // Explicit effort "max" + auto serviceTier -> "default"
    const custom = assignWave(plan, {
      models,
      dualReview: false,
      cascades: {
        workerCascade: [{ modelId: sol.id, enabled: true, reasoningEffort: "max", serviceTier: "auto" }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: sonnet.id, enabled: true, reasoningEffort: "high" }],
      },
    });
    expect(custom.assignments[0].author.reasoning).toBe("max");
    expect(custom.assignments[0].author.serviceTier).toBe("default");
    expect(custom.assignments[0].reviewers[0].reasoning).toBe("high");
    expect(custom.lotReview.reviewers[0].reasoning).toBe("high");

    // Auto effort uses model's defaultReasoningEffort ("low" on sol)
    const autoEffort = assignWave(plan, {
      models,
      dualReview: false,
      cascades: {
        workerCascade: [{ modelId: sol.id, enabled: true, reasoningEffort: "auto" }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: sonnet.id, enabled: true }],
      },
    });
    expect(autoEffort.assignments[0].author.reasoning).toBe("low");

    // Omitted supportedServiceTiers metadata never emits "fast" even when requested
    const unknownTierSonnet = { ...DEFAULT_MODELS.find((m) => m.id === "claude-code/claude-sonnet-5-5")! };
    delete unknownTierSonnet.supportedServiceTiers;
    const unknownTier = assignWave(plan, {
      models: [sol, unknownTierSonnet],
      dualReview: false,
      cascades: {
        workerCascade: [{ modelId: unknownTierSonnet.id, enabled: true, serviceTier: "fast" }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: sol.id, enabled: true }],
      },
    });
    expect(unknownTier.assignments[0].author.serviceTier).toBeUndefined();
    expect(unknownTier.assignments[0].reviewers[0].serviceTier).toBe("fast");
  });
});
