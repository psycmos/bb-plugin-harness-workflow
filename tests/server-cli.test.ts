import { cargoProvenanceContract } from "../src/server/cargo-provenance";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import plugin, {
  archiveBbThread, cacheGraphStudioReader, createBbRuntimeProbe, createBbTaskRoundStore,
  createHarnessService as rawCreateHarnessService,
  createProductionCapacityDeps,
  parseGraphStudioGraphs, readBbGraphStudioGraphs, readBbThreadContext,
  resolveDefaultReleaseTrainStorageDir, resolveDefaultRoleCatalogPath, resolveDefaultSkillCatalogAuthorizedRoots,
  ROUND_MARKER, rpcContract, writeSafeHarvestFile,
} from "../server";
import { resolveHarnessReleasesRoot } from "../src/server/skill-catalog";
import { runHarnessCli } from "../src/cli";
import {
  createDeliveryRoutingService,
  createRoutingRpcHandlers,
  runRoutingCli,
  serializeRoutingService,
} from "../src/delivery-routing";
import { computeDispatchReceiptHash, DispatchManifestSchema, type PrepareDispatchReady } from "../src/dispatch";
import { createDefaultRepoConfig } from "../src/release-train";
import { DEFAULT_GUARD_CONFIG } from "../src/guard";
import { DEFAULT_MODELS, DEFAULT_TEAM_TEMPLATES } from "../src/engine";
import { createHarnessStore, HARNESS_CHANGED_CHANNEL, KV_VALUE_LIMIT, type KvLike } from "../src/server/storage";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  // Model an unavailable CLI unless a test explicitly scripts its response.
  // Never delegate to the host executable, even after mockReset().
  const unavailable: typeof original.execFile = ((_file, ...args) => {
    const callback = args.at(-1);
    if (typeof callback === "function") {
      queueMicrotask(() => callback(Object.assign(new Error("Fixture CLI unavailable"), { code: "ENOENT" }), "", ""));
    }
    return {} as ReturnType<typeof original.execFile>;
  }) as typeof original.execFile;
  return { ...original, execFile: vi.fn(unavailable) };
});

function memoryKv(): KvLike {
  const values = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return values.get(key) as T | undefined; },
    async set(key, value) { values.set(key, structuredClone(value)); },
  };
}

let sharedCatalogDir = "";
let sharedCatalogPath = "";

function buildRoleCatalogDocument(
  overrides: Partial<Record<"coordenador" | "integrador" | "revisor" | "peixe" | "triador" | "arbitro", unknown>> = {},
  extraModels: unknown[] = [],
) {
  return {
    models: [
      { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T3"], reviewerTiers: ["T3"] },
      { id: "codex/gpt-6.3-astra", provider: "codex", model: "gpt-6.3-astra", lab: "openai", roles: ["planner", "reviewer", "integrator"], tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
      { id: "codex/gpt-6.2-sol", provider: "codex", model: "gpt-6.2-sol", lab: "openai", tiers: ["T2", "T3"], reviewerTiers: ["T2", "T3"] },
      { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
      { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon", lab: "gemini", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
      { id: "acp-opencode-zai/zai-coding-plan/glm-5.4", provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4", lab: "zai", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2"] },
      { id: "sample/planner-only", provider: "sample", model: "planner-only", lab: "sample", roles: ["planner", "reviewer"], tiers: [], reviewerTiers: ["T1", "T2"] },
      ...extraModels,
    ],
    rolePolicy: {
      version: 1,
      coordenador: {
        template: "claude-code/claude-opus-5-5",
        suplentes: ["acp-opencode-zai/zai-coding-plan/glm-5.4"],
        permitidos: ["claude-code/claude-opus-5-5", "acp-opencode-zai/zai-coding-plan/glm-5.4"],
        raciocinio: "high",
        override: overrides.coordenador ?? null,
      },
      integrador: {
        template: "codex/gpt-6.3-astra",
        suplentes: [],
        permitidos: ["codex/gpt-6.3-astra", "codex/gpt-6.2-sol"],
        raciocinio: "medium",
        override: overrides.integrador ?? null,
      },
      revisor: {
        template: null,
        suplentes: [],
        permitidos: "@revisoresDoGrau",
        raciocinio: "@perfil",
        override: overrides.revisor ?? null,
      },
      peixe: {
        template: null,
        suplentes: [],
        permitidos: "@executoresDoGrau",
        raciocinio: "@perfil",
        override: overrides.peixe ?? null,
      },
      triador: {
        template: "claude-code/claude-sonnet-5-5",
        suplentes: ["acp-antigravity/gemini-4-neon"],
        permitidos: ["claude-code/claude-sonnet-5-5", "acp-antigravity/gemini-4-neon"],
        raciocinio: "medium",
        override: overrides.triador ?? null,
        prompt: "locais/fluxo/prompts/triador.md",
      },
      arbitro: {
        template: "claude-code/claude-sonnet-5-5",
        suplentes: ["acp-opencode-zai/zai-coding-plan/glm-5.4"],
        permitidos: ["claude-code/claude-sonnet-5-5", "acp-opencode-zai/zai-coding-plan/glm-5.4"],
        raciocinio: "medium",
        override: overrides.arbitro ?? null,
        prompt: "locais/fluxo/prompts/arbitro.md",
      },
    },
  };
}

async function withTempCatalog(
  document: unknown,
  fn: (catalogPath: string, dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-cat-"));
  const catalogPath = join(dir, "model-catalog.json");
  try {
    const content = typeof document === "string" ? document : JSON.stringify(document, null, 2) + "\n";
    await writeFile(catalogPath, content, "utf8");
    await fn(catalogPath, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  sharedCatalogDir = await mkdtemp(join(tmpdir(), "bb-harness-shared-cat-"));
  sharedCatalogPath = join(sharedCatalogDir, "model-catalog.json");
  await writeFile(sharedCatalogPath, JSON.stringify(buildRoleCatalogDocument(), null, 2) + "\n", "utf8");
});

afterAll(async () => {
  if (sharedCatalogDir) await rm(sharedCatalogDir, { recursive: true, force: true });
});

function createHarnessService(options: Parameters<typeof rawCreateHarnessService>[0]) {
  const service = rawCreateHarnessService({ roleCatalogPath: sharedCatalogPath, ...options });
  // `get_overview` answers from the store only (plus the warm memo). The assertions below read the integrations too,
  // so this adapter warms the memo first, the way the UI's parallel `get_overview_runtime` call does.
  return {
    ...service,
    async get_overview(input: null) {
      await service.get_overview_runtime({ refresh: true });
      return service.get_overview(input);
    },
  };
}

it("starts in standalone advisory mode with no stored state", async () => {
  const service = createHarnessService({ store: createHarnessStore(memoryKv()) });
  expect(await service.get_overview(null)).toMatchObject({
    locale: "en", mode: "standalone", guardMode: "advisory", activeTemplateId: "balanced",
  });
});

const plan = `planContract:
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
const warningCommand = "git push --force";
const suspendedRequest = "Rotate the API token";
const mockModel = { id: "sample/new-model", provider: "sample", model: "new-model", label: "New model" };
const executionPolicyDefaults = {
  dualReview: false, dualReviewOnRework: false, maxSlots: 10, batchMinTasks: 4,
  batchMaxTasks: 6, batchMaxWaitMinutes: 6, maxReworkAttempts: 2,
  intakeBatchSize: 4, intakeMaxWaitMinutes: 5,
  maxWorkerFindingsPerUnit: 8, maxWorkerLedgerKb: 32, maxBusinessVisits: 4,
  arbitroExtraVisits: 2, maxWorkerRetries: 4, maxReviewFallbacks: 2,
  defaultChunkMax: 4, defaultMaxRuns: 4, launchTimeoutSeconds: 180,
  baseMeasureBudgetSeconds: 600, baseLockWaitSeconds: 280, baseQueueMarginSeconds: 5,
  harnessCliTimeoutSeconds: 10, harnessCliMaxKb: 1024,
  gcMinFreeGb: 100, gcMaxEffects: 20, gcPressureMaxEffects: 100,
  gcGraceMinutes: 20, gcPressureGraceMinutes: 5, gcPeriodicAgeHours: 24,
  diskPreemptiveCleanGb: 75, cleanExternalWorktreesOnIdle: true,
  intakeConfidenceMin: 0.6, intakeAutoLaunch: false,
  loopDescobertas: false, loopMaxAttempts: 2, loopCooldownMinutes: 360, loopMaxDepth: 3, loopMaxActiveItems: 2,
  autofillMaxDispatchesPerTurn: 3, blockOnCoupledTestPin: true,
  genericIntakeEnabled: false, genericIntakeStatuses: ["todo"], genericIntakeLabel: "loop:elegivel",
  genericIntakeOrder: "priority_then_oldest", genericIntakeCutoffAt: null, genericIntakeMaxPerCycle: 2,
  genericIntakeAllowedRoots: [],
  genericIntakeDeniedRoots: [
    ...[".ssh", ".bb", ".gnupg", ".aws", ".config", ".claude"].map((dir) => join(homedir(), dir)),
    "/etc", "/proc", "/sys", "/dev", "/var/run", "/run/secrets",
  ],
  intakeTriageMode: "off", intakeTriageConfidenceMin: 0.6, intakeTriageMaxPerCycle: 2, intakeUrgentMaxPerDayPerProject: 3,
};

function setup(
  probe?: Parameters<typeof createHarnessService>[0]["probe"],
  extra: Partial<Omit<Parameters<typeof rawCreateHarnessService>[0], "store" | "probe">> = {},
) {
  const kv = memoryKv();
  const notify = vi.fn();
  const store = createHarnessStore(kv, notify);
  const service = createHarnessService({ store, probe, ...extra });
  return { kv, notify, service };
}

it.each([["decision", "high"], ["blocker", "high"], ["finding", "medium"]] as const)(
  "adds a %s with default severity %s and publishes the attention topic", async (kind, severity) => {
    const { service, notify } = setup();
    const result = await service.attention_add({ kind, title: "  Review the integration  " });
    expect(result).toMatchObject({
      item: { kind, severity, title: "Review the integration", status: "open", source: "ui", occurrences: 1 },
      deduplicated: false,
      summary: { total: 1, open: 1, crewPending: 0 },
    });
    expect(await service.attention_list(null)).toEqual({ items: [result.item], crewItems: [], summary: result.summary });
    expect((await service.get_overview(null)).attentionSummary).toEqual(result.summary);
    expect(notify).toHaveBeenCalledExactlyOnceWith("attention");
  },
);

it("serializes concurrent attention adds and deduplicates open items", async () => {
  const { service, notify } = setup();
  const [original, duplicate, independent] = await Promise.all([
    service.attention_add({ kind: "finding", title: "Original", dedupeKey: "shared" }),
    service.attention_add({ kind: "finding", title: "Duplicate", dedupeKey: " shared ", severity: "critical", detail: "New detail" }),
    service.attention_add({ kind: "blocker", title: "Independent" }),
  ]);
  expect(duplicate).toMatchObject({
    item: { id: original.item.id, title: "Original", severity: "critical", detail: "New detail", occurrences: 2 },
    deduplicated: true, summary: { total: 1 },
  });
  expect(independent.item.id).not.toBe(original.item.id);
  expect((await service.attention_list(null)).items).toEqual([duplicate.item, independent.item]);
  expect(notify.mock.calls).toEqual([["attention"], ["attention"], ["attention"]]);
  await service.attention_resolve({ id: original.item.id, status: "resolved" });
  expect(await service.attention_add({ kind: "finding", title: "Recurring", dedupeKey: "shared" })).toMatchObject({
    item: { occurrences: 1 }, deduplicated: false, summary: { total: 3, open: 2 },
  });
});

it("persists a decision before telling the waiting thread and records delivery", async () => {
  const store = createHarnessStore(memoryKv());
  let itemsAtDelivery: Awaited<ReturnType<typeof store.getAttentionItems>> = [];
  const tellThread = vi.fn(async () => { itemsAtDelivery = await store.getAttentionItems(); });
  const service = createHarnessService({ store, tellThread });
  const { item } = await service.attention_add({
    kind: "decision", title: "Choose rollout", taskKey: "EX-1", replyThreadId: "thread-lead-01",
    options: [{ key: "pilot", label: "Pilot rollout" }],
  });
  const resolution = { id: item.id, status: "resolved", selectedOption: "pilot", resolutionNote: "Start Monday" } as const;
  const [{ item: resolved }, repeated] = await Promise.all([
    service.attention_resolve(resolution), service.attention_resolve(resolution),
  ]);
  expect(tellThread).toHaveBeenCalledExactlyOnceWith(
    "thread-lead-01", `Attention ${item.id} — Choose rollout (resolved)\nTask: EX-1\nOption: pilot — Pilot rollout\nNote: Start Monday`,
  );
  expect(itemsAtDelivery).toMatchObject([{ status: "resolved", replyDeliveredAt: null }]);
  expect(resolved).toMatchObject({ replyDeliveredAt: expect.any(String), replyDeliveryError: null });
  expect(repeated.item).toEqual(resolved);
  expect((await service.attention_list(null)).items).toEqual([resolved]);
  const reopened = await service.attention_resolve({ id: item.id, status: "open" });
  expect(reopened.item).toMatchObject({ replyThreadId: "thread-lead-01", replyDeliveredAt: null, replyDeliveryError: null });
});

it("delivers a reply through the registered Attention RPC using literal CLI arguments", async () => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    const { item } = rpcContract.attention_add.output.parse(await harness.callRpc("attention_add", {
      kind: "decision", title: "Test shell punctuation", replyThreadId: "thread-lead-01",
    }));
    const exec = vi.mocked(execFile);
    exec.mockImplementationOnce((_bin, _argv, _options, callback) => {
      callback?.(null, "", "");
      return {} as ReturnType<typeof execFile>;
    });
    const note = 'Keep `literal` and $(text) together';
    const result = await harness.callRpc("attention_resolve", { id: item.id, status: "resolved", resolutionNote: note });
    expect(result).toMatchObject({ item: { replyDeliveredAt: expect.any(String), replyDeliveryError: null } });
    expect(exec).toHaveBeenLastCalledWith(expect.any(String), [
      "thread", "tell", "thread-lead-01", `Attention ${item.id} — Test shell punctuation (resolved)\nNote: ${note}`,
    ], { timeout: 15_000 }, expect.any(Function));
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("records a redacted delivery failure and only tells on dismissal with an answer", async () => {
  const secret = "sample-credential";
  const tellThread = vi.fn(async () => { throw new Error(`CLI at "/workspace alpha/bin/bb" failed\nTOKEN=${secret}`); });
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), tellThread });
  const { item } = await service.attention_add({ kind: "decision", title: "Choose rollout", replyThreadId: "thread-lead-01" });
  await service.attention_resolve({ id: item.id, status: "dismissed", resolutionNote: "  " });
  expect(tellThread).not.toHaveBeenCalled();
  const result = await service.attention_resolve({ id: item.id, status: "dismissed", resolutionNote: "Cancel the rollout" });
  expect(tellThread).toHaveBeenCalledExactlyOnceWith("thread-lead-01", expect.stringContaining("Note: Cancel the rollout"));
  expect(result.item).toMatchObject({
    status: "dismissed", replyDeliveredAt: null, replyDeliveryError: "CLI at [path] failed TOKEN=***",
  });
  expect((await service.attention_list(null)).items).toEqual([result.item]);
});

it("keeps the active resolution and delivery result in a nearly full inbox", async () => {
  const store = createHarnessStore(memoryKv());
  const tellThread = vi.fn(async () => {});
  const service = createHarnessService({ store, tellThread });
  const { item } = await service.attention_add({ kind: "decision", title: "Choose rollout", replyThreadId: "thread-lead-01" });
  const history = [item];
  for (let index = 0; index < 199; index++) {
    const filler = { ...item, id: `filler-${index}`, replyThreadId: null, detail: "a".repeat(1400) };
    if (Buffer.byteLength(JSON.stringify([...history, filler])) > KV_VALUE_LIMIT) break;
    history.push(filler);
  }
  expect(await store.setAttentionItems(history)).toEqual(history);

  const { item: resolved } = await service.attention_resolve({
    id: item.id, status: "resolved", resolutionNote: "é".repeat(1000),
  });
  expect(tellThread).toHaveBeenCalledOnce();
  expect(resolved.replyDeliveredAt).toEqual(expect.any(String));
  expect((await service.attention_list({ status: "resolved" })).items).toEqual([resolved]);
});

it("reports reply delivery in CLI text and accepts both explicit and current-thread routing", async () => {
  const tellThread = vi.fn(async (_id: string, _message: string) => {});
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), tellThread });
  const run = (args: string[]) => runHarnessCli(args, { service, threadId: "thread-context-01" });
  const add = ["attention", "add", "--kind", "decision", "--title", "Choose rollout"];
  const explicit = await run([...add, "--reply-thread", "thread-lead-01", "--json"]);
  expect(explicit.exitCode).toBe(0);
  const { item } = JSON.parse(explicit.stdout!);
  expect(item.replyThreadId).toBe("thread-lead-01");
  expect(await run(["attention", "resolve", item.id])).toMatchObject({
    exitCode: 0, stdout: expect.stringContaining("Reply delivered to thread-lead-01"),
  });
  const self = await run([...add, "--reply-self", "--json"]);
  expect(self.exitCode).toBe(0);
  const { item: own } = JSON.parse(self.stdout!);
  expect(own.replyThreadId).toBe("thread-context-01");
  tellThread.mockRejectedValueOnce(new Error("Thread unavailable"));
  expect(await run(["attention", "resolve", own.id])).toMatchObject({
    exitCode: 0, stdout: expect.stringContaining("Reply delivery failed: Thread unavailable"),
  });
  vi.stubEnv("BB_THREAD_ID", "thread-env-01");
  try {
    const env = await runHarnessCli([...add, "--reply-self", "--json"], { service });
    expect(env.exitCode).toBe(0);
    expect(JSON.parse(env.stdout!).item.replyThreadId).toBe("thread-env-01");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("filters local attention items without changing the full summary and sorts by status, severity and update time", async () => {
  const { service } = setup();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    await service.attention_add({ kind: "finding", title: "Old high", severity: "high" });
    const resolved = await service.attention_add({ kind: "decision", title: "Closed critical", severity: "critical" });
    await service.attention_resolve({ id: resolved.item.id, status: "resolved" });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    await service.attention_add({ kind: "blocker", title: "New high" });
    await service.attention_add({ kind: "decision", title: "Open critical", severity: "critical" });
    const dismissed = await service.attention_add({ kind: "finding", title: "Closed medium" });
    await service.attention_resolve({ id: dismissed.item.id, status: "dismissed" });
    await service.attention_add({ kind: "finding", title: "Open medium" });
    await service.attention_add({ kind: "finding", title: "Open info", severity: "info" });

    const open = ["Open critical", "New high", "Old high", "Open medium", "Open info"];
    const all = [...open, "Closed critical", "Closed medium"];
    const results = [
      [null, all], [{}, all], [{ status: "all" }, all], [{ status: "open" }, open],
      [{ status: "resolved" }, ["Closed critical"]], [{ status: "dismissed" }, ["Closed medium"]],
    ] as const;
    for (const [input, titles] of results) {
      const { items, summary } = await service.attention_list(input);
      expect(items.map(({ title }) => title)).toEqual(titles);
      expect(summary).toEqual({
        total: 7, open: 5, resolved: 1, dismissed: 1, openDecisions: 1, openFindings: 3, openBlockers: 1, crewPending: 0,
      });
    }
  } finally {
    vi.useRealTimers();
  }
});

it("dismisses only proven idle release-train alerts before counting Attention", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "bb-train-attention-"));
  const trainRoot = join(storageDir, "release-train");
  const store = createHarnessStore(memoryKv());
  const gitRunner = vi.fn(() => ({ status: 1, stdout: "", stderr: "" }));
  const fixtures = [
    { projectId: "off-empty", mode: "off", queued: false },
    { projectId: "off-busy", mode: "off", queued: true },
    { projectId: "auto-busy", mode: "auto", queued: true },
    { projectId: "off-waiting", mode: "off", queued: false, waiting: true },
  ] as const;
  const service = rawCreateHarnessService({
    store, storageDir, roleCatalogPath: sharedCatalogPath,
    releaseTrainDeps: { gitRunner },
  });
  try {
    const entries = Object.fromEntries(await Promise.all(fixtures.map(async (fixture) => {
      const { projectId, queued } = fixture;
      const repo = join(storageDir, projectId);
      const targetBranch = "main";
      const repoTargetHash = createHash("sha256").update(repo + "\0" + targetBranch).digest("hex").slice(0, 16);
      const dir = join(trainRoot, repoTargetHash);
      await mkdir(repo, { recursive: true });
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "state.json"), JSON.stringify({
        version: 1, projectId, repo, targetBranch,
        runtimeState: queued ? "collecting" : "guard-blocked",
        pendingLots: queued ? [{ id: "lot-1" }] : [],
        waitingOutdatedPrs: "waiting" in fixture ? [{ prNumber: 53 }] : [],
        emittedAttentionKeys: projectId === "off-empty" ? ["release-train-reject:tr-example:lot-1"] : [],
      }));
      return [projectId, { projectId, projectName: projectId, repo, targetBranch, repoTargetHash }];
    })));
    await writeFile(join(trainRoot, "index.json"), JSON.stringify({ version: 1, entries }));
    for (const { projectId, mode } of fixtures) {
      await service.release_train_config_upsert({ projectId, config: {
        ...createDefaultRepoConfig(), mode, configSource: "target-ref",
      } });
      await service.attention_add({
        kind: "blocker", title: projectId, dedupeKey: `release-train-guard-refusal:${projectId}:blocked`,
      });
    }
    gitRunner.mockClear();
    const add = (title: string, dedupeKey: string) => service.attention_add({ kind: "finding", title, dedupeKey });
    // The rejection receipt belongs to a single queue, even though its legacy key has no project.
    await add("Old rejection", "release-train-reject:tr-example:lot-1");
    const empty = entries["off-empty"];
    const manifests = join(trainRoot, empty.repoTargetHash, "manifests");
    await mkdir(manifests);
    const legacyTrainId = "tr-2439712aed8e";
    const foreignTrainId = "tr-7f6cd7408664";
    const { projectId, repo, targetBranch } = empty;
    await writeFile(join(manifests, `${legacyTrainId}.json`), JSON.stringify({
      version: 1, trainId: legacyTrainId, projectId, repo, targetBranch, lots: [{ id: "pr-2729" }],
    }));
    await writeFile(join(manifests, `${foreignTrainId}.json`), JSON.stringify({
      version: 1, trainId: foreignTrainId, projectId: "off-busy", repo, targetBranch, lots: [{ id: "pr-2739" }],
    }));
    await add("Legacy rejection", `release-train-reject:${legacyTrainId}:pr-2729`);
    await add("Foreign manifest", `release-train-reject:${foreignTrainId}:pr-2739`);
    await add("Wrong lot", `release-train-reject:${legacyTrainId}:pr-9999`);
    await add("Pending reconciliation", "release-train-reconcile-intent:off-empty:event");
    await add("Unknown project", "release-train-guard-refusal:unknown:blocked");

    const [overview, attention] = await Promise.all([
      service.get_overview(null), service.attention_list({ status: "all" }),
    ]);
    expect(overview.attentionSummary.open).toBe(7);
    expect(gitRunner).not.toHaveBeenCalled();
    expect(attention.items.filter(({ status }) => status === "open").map(({ title }) => title).sort())
      .toEqual(["Foreign manifest", "Pending reconciliation", "Unknown project", "Wrong lot", "auto-busy", "off-busy", "off-waiting"]);
    const closed = attention.items.filter(({ status }) => status === "dismissed");
    expect(closed.map(({ title }) => title).sort()).toEqual(["Legacy rejection", "Old rejection", "off-empty"]);
    for (const { resolutionNote } of closed) expect(resolutionNote).toMatch(/off.*fila vazia/);
    expect((await service.attention_list({ status: "dismissed" })).items).toEqual(closed);
    const queuePath = join(trainRoot, entries["off-empty"].repoTargetHash, "state.json");
    expect(JSON.parse(await readFile(queuePath, "utf8")).emittedAttentionKeys).toEqual([]);
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
});

it("reports the catalog reserve by model pool through the team RPC", async () => {
  const catalog = buildRoleCatalogDocument();
  const [first, second] = catalog.models.slice(0, 2) as Array<{ id: string }>;
  const document = {
    ...catalog,
    models: catalog.models.map((model) => model === first ? { ...first, poolKey: "claude" }
      : model === second ? { ...second, poolKey: "codex" } : model),
    quotaGuard: { hardReservePercent: 77, byProvider: { codex: { hardReservePercent: 86 } } },
  };
  await withTempCatalog(document, async (roleCatalogPath) => {
    const service = rawCreateHarnessService({ store: createHarnessStore(memoryKv()), roleCatalogPath });
    const data = rpcContract.team_get.output.parse(await service.team_get(null));
    expect(data.cascadeQuotaByModel).toEqual({
      [first.id]: { poolKey: "claude", reservePercent: 77 },
      [second.id]: { poolKey: "codex", reservePercent: 86 },
    });
  });
});

it("records an attention decision, dismisses it and clears resolution fields on reopening", async () => {
  const { service } = setup();
  const { item: { id } } = await service.attention_add({
    kind: "decision", title: "Choose", options: [{ key: "a", label: "First" }],
  });
  expect(await service.attention_resolve({ id, status: "resolved", selectedOption: " a ", resolutionNote: "Agreed" }))
    .toMatchObject({ item: { status: "resolved", selectedOption: "a", resolutionNote: "Agreed", resolvedAt: expect.any(String) }, summary: { resolved: 1 } });
  expect(await service.attention_resolve({ id, status: "dismissed", resolutionNote: "Obsolete" }))
    .toMatchObject({ item: { status: "dismissed", selectedOption: null, resolutionNote: "Obsolete" }, summary: { dismissed: 1 } });
  expect(await service.attention_resolve({ id, status: "open" }))
    .toMatchObject({ item: { status: "open", selectedOption: null, resolutionNote: null, resolvedAt: null }, summary: { open: 1, dismissed: 0 } });
});

it("rejects an unknown option without writing or publishing", async () => {
  const { service, notify } = setup();
  const { item } = await service.attention_add({ kind: "decision", title: "Choose", options: [{ key: "a", label: "First" }] });
  await expect(service.attention_resolve({ id: item.id, status: "resolved", selectedOption: "b" })).rejects.toThrow("selectedOption");
  expect((await service.attention_list(null)).items).toEqual([item]);
  expect(notify).toHaveBeenCalledTimes(1);
});

it("reports the missing attention ID and keeps the queue usable", async () => {
  const { service, notify } = setup();
  await expect(service.attention_resolve({ id: "missing", status: "resolved" })).rejects.toThrow("No attention item with id missing");
  expect(notify).not.toHaveBeenCalled();
  expect(await service.attention_add({ kind: "finding", title: "Next" })).toMatchObject({ summary: { open: 1 } });
});

it("clears resolved and dismissed attention while preserving open items", async () => {
  const { service, notify } = setup();
  const { item: open } = await service.attention_add({ kind: "finding", title: "Keep" });
  const { item: resolved } = await service.attention_add({ kind: "finding", title: "Resolved" });
  const { item: dismissed } = await service.attention_add({ kind: "finding", title: "Dismissed" });
  await service.attention_resolve({ id: resolved.id, status: "resolved", selectedOption: "free-form" });
  await service.attention_resolve({ id: dismissed.id, status: "dismissed" });
  expect(await service.attention_clear_resolved(null)).toMatchObject({ removed: 2, summary: { total: 1, open: 1 } });
  expect((await service.attention_list(null)).items).toEqual([open]);
  expect(await service.attention_clear_resolved(null)).toMatchObject({ removed: 0 });
  expect(notify).toHaveBeenCalledTimes(7);
});

it("stores locale and publishes the locale topic", async () => {
  const { kv, notify, service } = setup();
  expect(await service.set_locale({ locale: "pt" })).toEqual({ locale: "pt" });
  expect(await kv.get("harness:locale")).toBe("pt");
  expect((await service.get_overview(null)).locale).toBe("pt");
  expect(notify).toHaveBeenCalledExactlyOnceWith("locale");
});

it("normalizes partially corrupt KV values and strips legacy mapped role overrides from KV", async () => {
  const { kv, service } = setup();
  await kv.set("harness:locale", "invalid");
  await kv.set("harness:team", { activeTemplateId: "missing", roleOverrides: { worker: DEFAULT_MODELS[0].id, reviewer: 3, firstMate: "forbidden" } });
  await kv.set("harness:guard:config", { mode: "enforce", enabledPacks: false });
  await kv.set("harness:guard:audit", [null, { id: "bad" }]);
  await kv.set("harness:decisor:records", "invalid");
  const team = await service.team_get(null);
  expect(team).toMatchObject({ activeTemplateId: "balanced", roleOverrides: {}, catalog: { state: "ok", error: null } });
  expect(team.roleOverrides).toEqual({});
  expect(await service.guard_get(null)).toMatchObject({ config: { mode: "advisory" }, events: [] });
  expect(await service.get_overview(null)).toMatchObject({ locale: "en", triageTelemetry: { total: 0 }, catalog: { state: "ok", error: null } });
});

it("is enhanced when an optional integration is connected", async () => {
  const { service } = setup({ listPlugins: async () => [{ id: "crew", status: "running" }] });
  expect(await service.get_overview(null)).toMatchObject({
    mode: "enhanced", integrations: expect.arrayContaining([expect.objectContaining({ id: "crew", status: "connected" })]),
  });
});

it("combines and caps guard, suspension and integration alerts in descending order", async () => {
  const { service } = setup({ listPlugins: async () => [{ id: "crew", status: "error" }] });
  await service.guard_dry_run({ command: warningCommand });
  await service.decisor_triage({ request: suspendedRequest });
  const overview = await service.get_overview(null);
  expect(overview.mode).toBe("standalone");
  expect(new Set(overview.alerts.map(({ source }) => source))).toEqual(new Set(["guard", "decisor", "integration"]));
  await Promise.all(Array.from({ length: 21 }, () => service.guard_dry_run({ command: warningCommand })));
  const { alerts } = await service.get_overview(null);
  expect(alerts).toHaveLength(20);
  expect(alerts.map(({ timestamp }) => timestamp)).toEqual(alerts.map(({ timestamp }) => timestamp).sort().reverse());
});

it("localizes overview alert titles and generated details in Portuguese", async () => {
  const { service } = setup({ listPlugins: async () => [{ id: "crew", status: "error" }] });
  await service.set_locale({ locale: "pt" });
  await service.guard_dry_run({ command: warningCommand });
  await service.guard_update_config({ mode: "enforce", confirmEnforce: true });
  await service.guard_dry_run({ command: warningCommand });
  await service.decisor_triage({ request: suspendedRequest });
  const { alerts } = await service.get_overview(null);
  expect(alerts).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "Comando bloqueado", detail: warningCommand }),
    expect.objectContaining({ title: "Aviso de comando", detail: warningCommand }),
    expect.objectContaining({ title: "Triagem sombra suspensa", detail: "Sensível à segurança" }),
    expect.objectContaining({ title: "Integração indisponível", detail: "crew: Não foi possível contactar o plugin." }),
  ]));
});

it("merges dynamic models and falls back only for unavailable catalog overrides", async () => {
  let discovered = [mockModel];
  await withTempCatalog(buildRoleCatalogDocument({
    peixe: { modelo: mockModel.id, origem: "dono", desde: "2026-12-08", task: null },
    triador: { modelo: DEFAULT_MODELS[0].id, origem: "dono", desde: "2026-12-08", task: null },
  }), async (catalogPath) => {
    const { service } = setup({ listPlugins: async () => [], listProviderModels: async () => discovered }, { roleCatalogPath: catalogPath, runtimeTtlMs: 0 });
    const base = await service.team_get(null);
    expect(base.templates).toHaveLength(4);
    expect(base.roleGuide).toHaveLength(9);
    expect(base.models).toContainEqual(expect.objectContaining({ id: mockModel.id, dynamic: true }));
    expect(base.roleOverrides.worker).toBe(mockModel.id);
    expect(base.effectivePolicy.worker.id).toBe(mockModel.id);
    expect(base.effectivePolicy.triager.id).toBe(DEFAULT_MODELS[0].id);
    discovered = [];
    const team = await service.team_get(null);
    expect(team.roleOverrides.worker).toBe(mockModel.id);
    expect(team.effectivePolicy.worker.id).not.toBe(mockModel.id);
    expect(team.effectivePolicy.triager.id).toBe(DEFAULT_MODELS[0].id);
  });
});

it("applies templates without mutating catalog overrides and reports pending catalog overrides on clearOverrides", async () => {
  const doc = buildRoleCatalogDocument({
    peixe: { modelo: DEFAULT_MODELS[0].id, origem: "dono", desde: "2026-12-08", task: null },
  });
  await withTempCatalog(doc, async (catalogPath) => {
    const beforeBytes = await readFile(catalogPath, "utf8");
    const { service, notify } = setup(undefined, { roleCatalogPath: catalogPath });
    expect(await service.team_apply_template({ templateId: "economy" })).toMatchObject({
      activeTemplateId: "economy", roleOverrides: { worker: DEFAULT_MODELS[0].id },
    });
    expect(await service.team_apply_template({ templateId: "quality", clearOverrides: true })).toMatchObject({
      activeTemplateId: "quality",
      roleOverrides: { worker: DEFAULT_MODELS[0].id },
      pendingCatalogOverrides: [{ role: "worker", modelId: DEFAULT_MODELS[0].id }],
    });
    expect(await readFile(catalogPath, "utf8")).toBe(beforeBytes);
    await expect(service.team_apply_template({ templateId: "absent" })).rejects.toThrow("Unknown team template");
    expect(notify.mock.calls).toEqual([["team"], ["team"]]);
  });
});

it("refuses team_set_override for every mapped role in any catalog state without mutating KV", async () => {
  const { kv, service } = setup(undefined, { roleCatalogPath: null });
  const modelId = DEFAULT_MODELS[0].id;
  for (const role of ["coordinator", "integrator", "reviewer", "worker", "triager", "arbiter"] as const) {
    await expect(service.team_set_override({ role, modelId })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
    await expect(service.team_set_override({ role, modelId: null })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
    await expect(service.team_set_override({ role, modelId: "unknown/model" })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
  }
  expect(await kv.get("harness:team")).toBeUndefined();
});

it("triages a trimmed request, lists telemetry and clears the history", async () => {
  const { service, notify } = setup();
  const added = await service.decisor_triage({ request: `  ${suspendedRequest}  ` });
  expect(added.record).toMatchObject({ request: suspendedRequest, mode: "shadow", variant: "suspended", tier: "T3" });
  expect(await service.decisor_list(null)).toEqual({ records: [added.record], telemetry: added.telemetry });
  await expect(service.decisor_triage({ request: "   " })).rejects.toThrow();
  expect(await service.decisor_clear(null)).toEqual({ cleared: true });
  expect(await service.decisor_list(null)).toMatchObject({ records: [], telemetry: { total: 0 } });
  expect(notify.mock.calls).toEqual([["decisor"], ["decisor"]]);
});

it("retains the newest 200 decisor records across concurrent writes", async () => {
  const { service } = setup();
  await Promise.all(Array.from({ length: 203 }, (_, i) => service.decisor_triage({ request: `Inspect item ${i}` })));
  const { records, telemetry } = await service.decisor_list(null);
  expect(telemetry.total).toBe(200);
  expect(records.map(({ request }) => request)).toEqual(Array.from({ length: 200 }, (_, i) => `Inspect item ${i + 3}`));
});

it("keeps long decisor records writable within the SDK KV value limit", async () => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    await Promise.all(Array.from({ length: 35 }, (_, i) =>
      harness.behavior.callRpc("decisor_triage", { request: `${i} ${"À".repeat(3900)}` }),
    ));
    const result = rpcContract.decisor_list.output.parse(await harness.behavior.callRpc("decisor_list", null));
    expect(result.records.length).toBeLessThan(35);
    expect(result.records.at(-1)?.request).toMatch(/^34 /);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("validates plans with strict paths and reports malformed YAML", async () => {
  const { service } = setup();
  expect(await service.plan_validate({ content: plan })).toMatchObject({ ok: true, validation: { valid: true } });
  expect(await service.plan_validate({ content: plan.replace("src/core.ts", "'src/*'"), strictOwnedPaths: true }))
    .toMatchObject({ ok: true, validation: { valid: false } });
  expect(await service.plan_validate({ content: "[" })).toMatchObject({ ok: false, error: expect.any(String) });
});

it.each(["plan_validate", "plan_assign"] as const)("%s bounds input and omits source text from parse errors", async (method) => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    await expect(harness.callRpc(method, { content: "a".repeat(256_001) })).rejects.toThrow("rpc input validation failed");
    const secret = "arbitrary-value-from-a-private-file";
    const malformed = `planContract: { key: ${secret}`;
    const invalidShape = `planContract: { "${secret}": true }`;
    for (const content of [malformed, invalidShape]) {
      const response = await harness.callRpc(method, { content });
      expect(response).toMatchObject({ ok: false, error: expect.any(String) });
      expect(JSON.stringify(response)).not.toContain(secret);
    }
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("assigns waves with the requested profile and reports invalid waves", async () => {
  const { service } = setup();
  expect(await service.plan_assign({ content: plan, wave: 1, profile: "economy" })).toMatchObject({
    ok: true, result: { wave: 1, profile: "economy", assignments: [{ taskId: "core" }] },
  });
  expect(await service.plan_assign({ content: plan, wave: 3 })).toEqual({ ok: false, error: "Wave 3 does not exist" });
  expect(await service.plan_assign({ content: "[" })).toMatchObject({ ok: false });
});

it("assigns a dynamic worker override from the catalog unless its pool usage excludes the model", async () => {
  let usage = 0;
  const liveAlternative = { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna" };
  await withTempCatalog(buildRoleCatalogDocument({
    peixe: { modelo: mockModel.id, origem: "dono", desde: "2026-12-08", task: null },
  }), async (catalogPath) => {
    const { service } = setup({
      listPlugins: async () => [{ id: "account-pool-balanced", status: "running" }],
      listProviderModels: async () => [mockModel, liveAlternative],
      callPluginRpc: async <T>() => ({ pools: [], usageMap: { [mockModel.id]: usage } }) as T,
    }, { roleCatalogPath: catalogPath, runtimeTtlMs: 0 });
    const chosen = await service.plan_assign({ content: plan });
    expect(chosen).toMatchObject({ ok: true, result: { assignments: [{ author: { modelId: mockModel.id } }] } });
    const excluded = await service.plan_assign({ content: plan, excludeProviders: ["SAMPLE"] });
    expect(excluded).toMatchObject({ ok: true, result: {
      excludedProviders: ["sample"],
      assignments: [{ author: { modelId: liveAlternative.id } }],
    } });
    usage = 100;
    const fallback = await service.plan_assign({ content: plan });
    expect(fallback).toMatchObject({ ok: true, result: {
      assignments: [{
        author: { modelId: liveAlternative.id },
        warnings: [expect.stringContaining("cross-lab reviewer"), expect.stringContaining("ineligible")],
      }],
    } });
  });
});

it("serves serializable rule metadata and applies pack updates", async () => {
  const { service } = setup();
  const before = await service.guard_get(null);
  expect(before.packs).toHaveLength(6);
  for (const pack of before.packs) {
    expect(pack.ruleCount).toBe(pack.rules.length);
    for (const rule of pack.rules) expect(Object.keys(rule).sort()).toEqual(["description", "id", "remediation", "severity", "title"]);
  }
  expect(JSON.parse(JSON.stringify(before))).toEqual(before);
  const packs = { ...DEFAULT_GUARD_CONFIG.enabledPacks, "git-safety": false };
  await service.guard_update_config({ enabledPacks: packs });
  expect(await service.guard_get(null)).toMatchObject({ config: { enabledPacks: packs } });
  expect((await service.guard_dry_run({ command: warningCommand })).decision.action).toBe("allow");
});

it("preserves disabled packs across partial updates at the SDK boundary", async () => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    await harness.callRpc("guard_update_config", { enabledPacks: { "git-safety": false } });
    await harness.callRpc("guard_update_config", { enabledPacks: { "destructive-fs": false } });
    expect(await harness.callRpc("guard_get", null)).toMatchObject({
      config: {
        enabledPacks: {
          "git-safety": false,
          "destructive-fs": false,
          "secrets-exfiltration": true,
          "database-irreversible": true,
          "plugin-runtime-safety": true,
          "harness-discipline": true,
        },
      },
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("requires explicit confirmation on every transition into enforce", async () => {
  const { service, notify } = setup();
  await expect(service.guard_update_config({ mode: "enforce" })).rejects.toThrow(
    "Explicit confirmation (confirmEnforce: true) is required to enable enforce mode",
  );
  expect(notify).not.toHaveBeenCalled();
  expect(await service.guard_update_config({ mode: "enforce", confirmEnforce: true }))
    .toMatchObject({ config: { mode: "enforce" } });
  await service.guard_update_config({ mode: "enforce" });
  await service.guard_update_config({ mode: "advisory" });
  await expect(service.guard_update_config({ mode: "enforce", confirmEnforce: false })).rejects.toThrow("Explicit confirmation");
});

it("sanitizes guard secrets before returning or persisting audit events", async () => {
  const { kv, service } = setup();
  const token = "example-credential-1234";
  const result = await service.guard_dry_run({ command: `TOKEN=${token} ${warningCommand}` });
  expect(result.decision).toMatchObject({ action: "warn", commandPreview: expect.stringContaining("***") });
  expect(result.events).toMatchObject([{ source: "ui-tester", action: "warn" }]);
  expect(JSON.stringify(result)).not.toContain(token);
  expect(JSON.stringify(await kv.get("harness:guard:audit"))).not.toContain(token);
});

it("does not audit allowed or explicitly unrecorded commands", async () => {
  const { service, notify } = setup();
  expect(await service.guard_dry_run({ command: "git status" })).toMatchObject({ decision: { action: "allow" }, events: [] });
  expect(await service.guard_dry_run({ command: warningCommand, recordAudit: false }))
    .toMatchObject({ decision: { action: "warn" }, events: [] });
  expect(notify).not.toHaveBeenCalled();
});

it("caps concurrent guard audit writes at 200 and clears with a signal", async () => {
  const { service, notify } = setup();
  await Promise.all(Array.from({ length: 203 }, (_, i) => service.guard_dry_run({ command: `${warningCommand} branch-${i}` })));
  const { events, summary } = await service.guard_get(null);
  expect(events.map(({ commandPreview }) => commandPreview))
    .toEqual(Array.from({ length: 200 }, (_, i) => `${warningCommand} branch-${i + 3}`));
  expect(summary).toMatchObject({ total: 200, warned: 200 });
  expect(await service.guard_clear_audit(null)).toEqual({ cleared: true });
  expect((await service.guard_get(null)).events).toEqual([]);
  expect(notify).toHaveBeenCalledTimes(204);
});

it.each(["account-pool-balanced", "example/account-pool-balanced", "account-pool"])("falls back to status.get for %s and reads provider models from the SDK", async (pluginId) => {
  const { bb, harness } = createFakePluginHost();
  const call = vi.fn((args: { pluginId: string; method: string }) => {
    if (args.pluginId !== pluginId || args.method !== "status.get") throw new Error("Unknown RPC");
    return { pools: [{ poolKey: "example", state: "green", usedPercent: 10, readyAccounts: 2 }], usageMap: { [mockModel.id]: 10 } };
  });
  harness.sdk.stub("plugins.list", () => ({ plugins: [{ id: pluginId, enabled: true, status: "running" }, null] }));
  harness.sdk.stub("plugins.callRpc", call);
  harness.sdk.stub("providers.models", ({ providerId }: { providerId?: string } = {}) => providerId
    ? { models: [{ id: "new-model", model: "new-model", displayName: "New model" }] }
    : { models: [], providers: [{ id: "sample", available: true }] });
  try {
    const { service } = setup(createBbRuntimeProbe(bb));
    expect(await service.get_overview(null)).toMatchObject({
      mode: "enhanced", poolCapacity: { available: true, usageMap: { [mockModel.id]: 10 } },
      modelsCount: DEFAULT_MODELS.length + 1,
    });
    expect(call.mock.calls.filter(([arg]) => arg.pluginId === pluginId).map(([arg]) => arg.method)).toEqual(["status", "status.get"]);
    expect((await service.team_get(null)).models.at(-1)).toMatchObject({ id: mockModel.id, label: "New model" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("uses the public BB command after a locked status.get and caches its result across refreshes", async () => {
  const { bb, harness } = createFakePluginHost();
  const command = "bb-test";
  const exec = vi.mocked(execFile);
  const pluginId = "account-pool";
  harness.sdk.stub("plugins.list", () => [{ id: pluginId, status: "running" }]);
  harness.sdk.stub("plugins.callRpc", ({ method }: { method: string }) => {
    if (method === "status.get") throw new Error("Pool management is locked.");
    throw new Error("Unknown RPC");
  });
  vi.stubEnv("BB_CLI", command);
  exec.mockClear();
  exec.mockImplementationOnce((_file, _args, _options, callback) => {
    queueMicrotask(() => callback?.(null, '{"providers":{"codex":{"readyCount":2,"minUsedPercent":0}}}', ""));
    return {} as ReturnType<typeof execFile>;
  });
  exec.mockImplementationOnce((_file, _args, _options, callback) => {
    queueMicrotask(() => callback?.(null, "invalid JSON", ""));
    return {} as ReturnType<typeof execFile>;
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    const { service } = setup(createBbRuntimeProbe(bb));
    const [overview, guard] = await Promise.all([service.get_overview(null), service.guard_get(null)]);
    expect(rpcContract.get_overview.output.parse(overview)).toMatchObject({
      integrations: expect.arrayContaining([expect.objectContaining({ detectedPluginId: pluginId })]),
      poolCapacity: { source: pluginId, available: true, usageMap: { codex: 0 } },
    });
    expect(rpcContract.guard_get.output.parse(guard).poolCapacity).toEqual(overview.poolCapacity);
    expect(exec).toHaveBeenCalledExactlyOnceWith(command, ["pool", "status", "--summary"], { timeout: 5000 }, expect.any(Function));

    now.mockReturnValue(30_000);
    expect((await service.get_overview(null)).poolCapacity.available).toBe(false);
    expect(exec).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    vi.unstubAllEnvs();
    await harness.lifecycle.dispose();
  }
});

it("tolerates a bind-gated SDK and accepts direct plugin lists", async () => {
  const gated = {
    get sdk() { throw new Error("SDK not bound"); },
  } as unknown as Parameters<typeof plugin>[0];
  expect(await setup(createBbRuntimeProbe(gated)).service.get_overview(null)).toMatchObject({
    mode: "standalone", modelsCount: DEFAULT_MODELS.length,
  });
  const { bb, harness } = createFakePluginHost();
  harness.sdk.stub("plugins.list", () => [{ id: "firstmate-crew", enabled: true }]);
  await expect(createBbRuntimeProbe(bb).listPlugins()).resolves.toEqual([{ id: "firstmate-crew", enabled: true }]);
  await harness.lifecycle.dispose();
});

it.each([false, true])("mirrors Crew escalations and questions when projects.list is wrapped: %s", async (wrapped) => {
  const { bb, harness } = createFakePluginHost();
  const projects = [{ id: "unavailable" }, { id: "project-1" }];
  harness.sdk.stub("projects.list", () => wrapped ? { projects } : projects);
  harness.sdk.stub("plugins.list", () => [{ id: "crew", status: "running" }]);
  const call = vi.fn(({ input }: { input: { projectId: string } }) => {
    if (input.projectId === "unavailable") throw new Error("Crew unavailable in this project");
    return { crews: [null, {
      name: "alpha", summary: "", escalated: [
        { id: "e1", owner: "lead", title: "Approve migration" },
        { id: "e1", owner: "other", title: "Duplicate escalation" },
        { id: "e2", owner: null, title: "Review run" },
        { id: 42, title: "Malformed" },
      ], members: [
        { key: "idle", needsYou: [] }, { key: "worker", activity: "needs-you", needsYou: ["approval", "review"] },
      ],
    }, { name: "beta", summary: "Release approval", members: [{ key: "lead", activity: "idle", needsYou: ["approval"] }] },
    { name: "gamma", members: [{ key: "worker", needsYou: ["approval"] }] }] };
  });
  harness.sdk.stub("plugins.callRpc", call);
  try {
    const probe = createBbRuntimeProbe(bb);
    const crewItems = await probe.readCrewAttention?.();
    expect(crewItems).toEqual([
      { id: "crew-esc-project-1-e1", crew: "alpha", member: "lead", projectId: "project-1", kind: "escalated", title: "Approve migration", detail: "Escalated item in crew alpha", threadId: null },
      { id: "crew-esc-project-1-e2", crew: "alpha", member: "alpha", projectId: "project-1", kind: "escalated", title: "Review run", detail: "Escalated item in crew alpha", threadId: null },
      { id: "crew-q-project-1-alpha-worker", crew: "alpha", member: "worker", projectId: "project-1", kind: "question", title: "worker@alpha: approval, review", detail: "needs-you", threadId: null },
      { id: "crew-q-project-1-beta-lead", crew: "beta", member: "lead", projectId: "project-1", kind: "question", title: "lead@beta: approval", detail: "Release approval", threadId: null },
      { id: "crew-q-project-1-gamma-worker", crew: "gamma", member: "worker", projectId: "project-1", kind: "question", title: "worker@gamma: approval", detail: "Waiting for human input", threadId: null },
    ]);
    expect(call.mock.calls.map(([args]) => args)).toEqual(projects.map(({ id }) => expect.objectContaining({
      pluginId: "crew", method: "projectOverview", input: { projectId: id },
    })));
    const { service, kv } = setup(probe);
    const { item, summary } = await service.attention_add({ kind: "blocker", title: "Local item" });
    expect(summary).toMatchObject({ openBlockers: 1, crewPending: 5 });
    expect(await service.attention_list({ status: "resolved" })).toEqual({ items: [], crewItems, summary });
    expect(await service.get_overview(null)).toMatchObject({ attentionSummary: summary, alerts: [] });
    expect(await service.attention_resolve({ id: item.id, status: "resolved" })).toMatchObject({ summary: { resolved: 1, crewPending: 5 } });
    expect(await service.attention_clear_resolved(null)).toMatchObject({ removed: 1, summary: { total: 0, crewPending: 5 } });
    expect(await kv.get("harness:attention")).toEqual([]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("limits Crew calls to the first 20 projects and caps the mirror at 50 unique items", async () => {
  const { bb, harness } = createFakePluginHost();
  const projects = Array.from({ length: 22 }, (_, i) => ({ id: `p${i}` }));
  harness.sdk.stub("projects.list", () => ({ projects }));
  const call = vi.fn(() => ({ crews: [{
    name: "crew", escalated: [0, 0, 1, 2].map((i) => ({ id: `e${i}`, title: `Item ${i}` })),
  }] }));
  harness.sdk.stub("plugins.callRpc", call);
  try {
    const items = await createBbRuntimeProbe(bb).readCrewAttention?.();
    expect(call).toHaveBeenCalledTimes(20);
    expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ input: { projectId: "p19" } }));
    expect(new Set(items?.map(({ id }) => id)).size).toBe(50);
    expect(items).toHaveLength(50);
    expect(items?.at(-1)?.id).toBe("crew-esc-p16-e1");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("returns an empty Crew mirror when the SDK is unbound, listing fails or Crew is unavailable", async () => {
  const gated = { get sdk() { throw new Error("SDK not bound"); } } as unknown as Parameters<typeof plugin>[0];
  await expect(createBbRuntimeProbe(gated).readCrewAttention?.()).resolves.toEqual([]);
  const { bb, harness } = createFakePluginHost();
  harness.sdk.stub("projects.list", () => { throw new Error("Cannot list projects"); });
  try {
    const probe = createBbRuntimeProbe(bb);
    await expect(probe.readCrewAttention?.()).resolves.toEqual([]);
    harness.sdk.stub("projects.list", () => [{ id: "p1" }]);
    harness.sdk.stub("plugins.callRpc", () => { throw new Error("Crew unavailable"); });
    await expect(probe.readCrewAttention?.()).resolves.toEqual([]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("registers the 71 RPCs, five discoverable reads and one CLI with the SDK, honors defaults and broadcasts mutations", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { defaultLocale: "pt", defaultGuardMode: "enforce" } });
  const registerCli = vi.spyOn(bb.cli, "register");
  const registerRpc = vi.spyOn(bb.rpc, "register");
  const onDispose = vi.spyOn(bb, "onDispose");
  await plugin(bb);
  try {
    expect(registerCli).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: "harness",
      commands: expect.arrayContaining([
        expect.objectContaining({ name: "attention", usage: expect.stringContaining("bb harness attention clear") }),
        expect.objectContaining({ name: "release-train", usage: expect.stringContaining("bb harness release-train sync-local") }),
        expect.objectContaining({ name: "capacity", usage: expect.stringContaining("bb harness capacity status") }),
      ]),
    }));
    expect(harness.registrations.rpcMethods).toEqual([...Object.keys(cargoProvenanceContract), ...Object.keys(rpcContract)]);
    expect(Object.keys(rpcContract)).toHaveLength(71);
    expect(Object.keys(cargoProvenanceContract)).toHaveLength(5);
    expect(registerRpc).toHaveBeenNthCalledWith(1, cargoProvenanceContract, expect.any(Object), { experimental_discoverable: true });
    expect(registerRpc).toHaveBeenNthCalledWith(2, rpcContract, expect.any(Object));
    await expect(harness.callRpc("cargos_intencoes", { texto: "fora do contrato" })).rejects.toThrow();
    expect(harness.registrations.rpcMethods).toEqual(expect.arrayContaining([
      "waves_get",
      "nodes_status",
      "nodes_config_get",
      "nodes_config_upsert",
      "routing_config_get",
      "routing_config_upsert",
      "prompts_list",
      "prompts_get",
      "prompts_set",
      "prompts_reset",
    ]));
    expect(harness.registrations.settingsDescriptors).toEqual({
      defaultLocale: { type: "string", label: "Default language (en or pt)", default: "en" },
      pendingQuestionAlertMinutes: {
        type: "number",
        label: "Minutes before an unanswered waiting-human question opens an Attention item",
        default: 10,
      },
      pendingQuestionPollIntervalMs: {
        type: "number",
        label: "Interval in milliseconds between read-only waiting-human polls",
        default: 60_000,
      },
      pendingQuestionPollBudgetMs: {
        type: "number",
        label: "Per-tick time budget in milliseconds for read-only waiting-human polling",
        default: 3_000,
      },
    });
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(await harness.callRpc("get_overview", null)).toMatchObject({ locale: "pt", guardMode: "advisory" });
    await expect(harness.callRpc("team_set_override", { role: "firstMate", modelId: DEFAULT_MODELS[0].id })).rejects.toThrow();
    await expect(harness.callRpc("guard_update_config", { mode: "enforce" })).rejects.toThrow("Explicit confirmation");
    expect(await harness.callRpc("set_locale", { locale: "en" })).toEqual({ locale: "en" });
    expect(harness.realtimeSignals).toEqual([{ channel: HARNESS_CHANGED_CHANNEL, payload: { topic: "locale" } }]);
    expect(await harness.runCli(["guard", "check", warningCommand])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("warn") });
    expect(await harness.callRpc("guard_get", null)).toMatchObject({ events: [{ source: "cli" }] });
  } finally {
    await harness.lifecycle.dispose();
  }
});

function cliFixture(discovered = [mockModel]) {
  const { kv, service } = setup({ listPlugins: async () => [], listProviderModels: async () => discovered });
  const files = new Map([
    ["/workspace/plan.yml", plan],
    ["/workspace/invalid.yml", plan.replace("src/core.ts", "'src/*'")],
    ["/bundled/package.json", '{"version":"1.2.3"}'],
    ["/bundled/skills/example/SKILL.md", "---\nname: example\ndescription: >\n  Example packaged skill\n---\nContents\n"],
  ]);
  const io = {
    async readFile(path: string, encoding: "utf8") {
      expect(encoding).toBe("utf8");
      const value = files.get(path);
      if (value === undefined) throw Object.assign(new Error("Missing test file"), { code: "ENOENT" });
      return value;
    },
    async readdir(path: string) {
      expect(path).toBe("/bundled/skills");
      return ["README.md", "example"];
    },
  };
  const run = (args: string[], json = false) =>
    runHarnessCli([...args, ...(json ? ["--json"] : [])], { service, fs: io, cwd: "/workspace", pluginDir: "/bundled" });
  return { kv, run, service };
}

it("lists Attention CLI operations in help", async () => {
  const { run } = cliFixture();
  const result = await run(["help"]);
  expect(result.exitCode).toBe(0);
  for (const verb of ["list", "add", "resolve", "clear"]) {
    expect(result.stdout).toContain(`bb harness attention ${verb}`);
  }
});

it("lists open attention in text and applies explicit status filters in JSON", async () => {
  const { run, service } = cliFixture();
  const { item: open } = await service.attention_add({ kind: "finding", title: "Open finding", detail: "Inspect this" });
  const { item: closed } = await service.attention_add({ kind: "decision", title: "Closed decision" });
  const { item: resolved } = await service.attention_resolve({ id: closed.id, status: "resolved" });
  const text = await run(["attention", "list"]);
  expect(text).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Open finding") });
  expect(text.stdout).toContain(open.id);
  expect(text.stdout).toContain("Inspect this");
  expect(text.stdout).not.toContain("Closed decision");
  for (const [status, items] of [["resolved", [resolved]], ["all", [open, resolved]]] as const) {
    const result = await run(["attention", "list", "--status", status], true);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout!)).toMatchObject({ items, crewItems: [], summary: { total: 2, open: 1, resolved: 1 } });
  }
});

it("adds attention in text and maps all flags and repeated decision options in JSON", async () => {
  const { run, service } = cliFixture();
  const text = await run(["attention", "add", "--kind", "finding", "--title", "Text finding"]);
  expect(text).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Text finding") });
  expect((await service.attention_list(null)).items).toMatchObject([{ title: "Text finding", source: "cli", severity: "medium" }]);
  const args = [
    "attention", "add", "--kind", "decision", "--title", "Choose rollout", "--severity", "critical",
    "--detail", "Release context", "--task", "EX-1", "--scope", "checkout", "--evidence", "docs/plan.md:2",
    "--blocks", "Release", "--option", "blue*:Blue", "--option", "green:Green (Recommended)",
    "--option", "Amarelo (Recomendada)", "--option", "red:Recommended: Red", "--option", "Wait",
    "--option", "grey:Grey: manual", "--dedupe", "rollout", "--source", "agent",
  ];
  const json = await run(args, true);
  expect(json.exitCode).toBe(0);
  expect(JSON.parse(json.stdout!)).toMatchObject({
    item: {
      kind: "decision", title: "Choose rollout", severity: "critical", detail: "Release context", taskKey: "EX-1",
      scope: "checkout", evidence: "docs/plan.md:2", blocksScope: "Release", dedupeKey: "rollout", source: "agent",
      options: [
        { key: "blue", label: "Blue", recommended: true }, { key: "green", label: "Green (Recommended)", recommended: true },
        { key: "c", label: "Amarelo (Recomendada)", recommended: true }, { key: "red", label: "Recommended: Red", recommended: true },
        { key: "e", label: "Wait" }, { key: "grey", label: "Grey: manual" },
      ],
    },
    deduplicated: false, summary: { total: 2 },
  });
  expect(JSON.parse((await run(args, true)).stdout!)).toMatchObject({ deduplicated: true, summary: { total: 2 } });
});

it.each([
  [["--title", "No kind"], "--kind"],
  [["--kind", "finding"], "--title"],
] as const)("requires both kind and title when adding attention (%s)", async (flags, expected) => {
  const { run, service } = cliFixture();
  const result = await run(["attention", "add", ...flags], true);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stderr!)).toMatchObject({ error: expect.stringContaining(expected) });
  expect((await service.attention_list(null)).items).toEqual([]);
});

it("resolves attention in text and supports dismissal and reopening in JSON", async () => {
  const { run, service } = cliFixture();
  const { item } = await service.attention_add({
    kind: "decision", title: "Choose", options: [{ key: "a", label: "First" }],
  });
  const resolved = await run(["attention", "resolve", item.id, "--option", "a", "--note", "Approved"]);
  expect(resolved).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("resolved") });
  expect((await service.attention_list(null)).items[0]).toMatchObject({ status: "resolved", selectedOption: "a", resolutionNote: "Approved" });
  const dismissed = await run(["attention", "resolve", item.id, "--dismiss"], true);
  expect(dismissed.exitCode).toBe(0);
  expect(JSON.parse(dismissed.stdout!)).toMatchObject({ item: { status: "dismissed" }, summary: { dismissed: 1 } });
  const reopened = await run(["attention", "resolve", item.id, "--reopen"], true);
  expect(reopened.exitCode).toBe(0);
  expect(JSON.parse(reopened.stdout!)).toMatchObject({ item: { status: "open", resolvedAt: null }, summary: { open: 1 } });
});

it("rejects conflicting resolve flags and repeated single-choice options", async () => {
  const { run, service } = cliFixture();
  const { item } = await service.attention_add({ kind: "decision", title: "Choose" });
  const args = ["attention", "resolve", item.id];
  const conflict = await run([...args, "--dismiss", "--reopen"], true);
  expect(conflict.exitCode).toBe(1);
  expect(JSON.parse(conflict.stderr!).error).toMatch(/--dismiss.*--reopen/);
  expect(await run([...args, "--option", "a", "--option", "b"])).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("--option"),
  });
  expect((await service.attention_list(null)).items).toEqual([item]);
});

it("clears closed attention in text and JSON", async () => {
  const { run, service } = cliFixture();
  const { item } = await service.attention_add({ kind: "blocker", title: "Keep" });
  const { item: closed } = await service.attention_add({ kind: "finding", title: "Close" });
  await service.attention_resolve({ id: closed.id, status: "dismissed" });
  expect(await run(["attention", "clear"])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("1") });
  const result = await run(["attention", "clear"], true);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({ removed: 0, summary: { total: 1, open: 1 } });
  expect((await service.attention_list(null)).items).toEqual([item]);
});

it("exports the H4 scheduling policy through the templates CLI and typed RPC", async () => {
  const { run, service } = cliFixture([]);
  const result = await run(["templates"], true);
  expect(result.exitCode).toBe(0);
  const cli = JSON.parse(result.stdout!);
  const rpc = rpcContract.team_get.output.parse(await service.team_get(null));
  expect(cli.templates).toEqual(rpc.templates);
  expect(cli.templates.find(({ id }: { id: string }) => id === cli.activeTemplateId)).toMatchObject({
    scheduling: {
      peixe: "claude-code/claude-sonnet-5-5",
      revisor: "acp-antigravity/gemini-4-neon",
      coordenador: "claude-code/claude-opus-5-5",
      integrador: "codex/gpt-6.3-astra",
      executorReserveOnly: ["acp-antigravity/gemini-4-neon"],
      reasoningByModel: { "claude-code/claude-opus-5-5": "medium" },
      serviceTierByProvider: { codex: "fast" },
    },
  });
});

it("reads and updates dual T3 review through the team RPC and templates CLI", async () => {
  const { kv, run, service } = cliFixture([]);
  const readCli = async () => {
    const result = await run(["templates"], true);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout!);
  };
  expect(await readCli()).toMatchObject({ dualReview: false });

  await kv.set("harness:team", { activeTemplateId: "quality", roleOverrides: {} });
  const legacy = rpcContract.team_get.output.parse(await service.team_get(null));
  expect(legacy).toMatchObject({ activeTemplateId: "quality", dualReview: false });

  expect(await run(["templates", "dual-review", "on"], true)).toMatchObject({
    exitCode: 0, stdout: JSON.stringify({ dualReview: true }),
  });
  expect(await kv.get("harness:team")).toEqual({
    activeTemplateId: "quality", roleOverrides: {}, executionPolicy: expect.objectContaining({ dualReview: true }), executionPolicyStoredKeys: ["dualReview"], cascadeRevision: 1,
  });
  expect(await service.team_apply_template({ templateId: "economy", clearOverrides: true }))
    .toMatchObject({ dualReview: true });

  for (const invalid of ["false", 0, null, undefined]) {
    expect(() => rpcContract.team_set_dual_review.input.parse({ dualReview: invalid })).toThrow();
  }
  expect((await run(["templates", "dual-review", "true"], true)).exitCode).toBe(1);
  expect(await readCli()).toMatchObject({ activeTemplateId: "economy", dualReview: true });

  expect(await service.team_set_dual_review({ dualReview: false })).toEqual({ dualReview: false });
  expect(await readCli()).toMatchObject({ dualReview: false });
  expect((await run(["templates", "dual-review", "on"], true)).exitCode).toBe(0);
  expect((await run(["templates", "dual-review", "off"], true)).exitCode).toBe(0);
  expect(await readCli()).toMatchObject({ dualReview: false });
});

it("reads and updates dual T3 review and the rest of the execution policy atomically", async () => {
  const { kv, run, service } = cliFixture([]);
  const defaults = executionPolicyDefaults;
  await kv.set("harness:team", { activeTemplateId: "quality", executionPolicy: { maxSlots: 12 } });
  const before = JSON.parse((await run(["templates"], true)).stdout!);
  expect(before).toMatchObject({ dualReview: false, executionPolicy: { ...defaults, maxSlots: 12 } });
  const expectedSources = Object.fromEntries(
    Object.keys(defaults).map((k) => [
      k,
      ["maxSlots", "batchMinTasks", "batchMaxTasks", "dualReviewOnRework"].includes(k) ? "stored" : "default",
    ]),
  );
  expect(await service.team_set_execution_policy({
    batchMinTasks: 8, batchMaxTasks: 9, dualReviewOnRework: true,
  })).toEqual({
    executionPolicy: {
      ...defaults, maxSlots: 12, batchMinTasks: 8, batchMaxTasks: 9, dualReviewOnRework: true,
    },
    executionPolicySources: expectedSources,
  });
  const saved = await kv.get("harness:team");
  for (const invalid of [
    { dualReviewOnRework: "true" }, { maxSlots: 0 }, { maxSlots: 17 }, { maxSlots: 1.5 },
    { batchMinTasks: 0 }, { batchMinTasks: 11 }, { batchMaxTasks: 0 },
    { batchMaxTasks: 13 }, { batchMaxTasks: 7 }, { batchMaxWaitMinutes: 0 },
    { batchMaxWaitMinutes: 31 }, { maxReworkAttempts: 0 }, { maxReworkAttempts: 6 },
  ]) {
    await expect(service.team_set_execution_policy(invalid as never)).rejects.toThrow();
    expect(await kv.get("harness:team")).toEqual(saved);
  }
  const set = await run(["templates", "set", "dualReview", "true"], true);
  expect(set.exitCode).toBe(0);
  expect((await run(["templates", "set", "maxSlots", "16"], true)).exitCode).toBe(0);
  expect(await service.team_get(null)).toMatchObject({
    dualReview: true, executionPolicy: { dualReview: true, maxSlots: 16 },
  });
  expect((await run(["templates", "set", "batchMaxTasks", "7"], true)).stderr).toContain("batchMinTasks");
  expect((await run(["templates", "set", "maxSlots", "0xA"], true)).exitCode).toBe(1);
  const reset = await run(["templates", "reset"], true);
  expect(reset.exitCode).toBe(0);
  expect(await service.team_get(null)).toMatchObject({
    activeTemplateId: "quality", dualReview: false, executionPolicy: defaults,
  });
});

it("templates set accepts true/false for every boolean execution policy field and rejects other values", async () => {
  const { run, service } = cliFixture([]);
  for (const field of ["dualReview", "dualReviewOnRework", "intakeAutoLaunch", "loopDescobertas"] as const) {
    for (const value of [true, false]) {
      const result = await run(["templates", "set", field, String(value)], true);
      expect(result.exitCode, `${field}=${value}: ${result.stderr}`).toBe(0);
      expect((await service.team_get(null)).executionPolicy[field]).toBe(value);
    }
    for (const invalid of ["1", "invalid", "TRUE"]) {
      expect((await run(["templates", "set", field, invalid], true)).exitCode).toBe(1);
    }
  }
});

it("retains the selected template but retires legacy KV overrides even when old models are discovered", async () => {
  const old = [
    { id: "codex/gpt-5.4", provider: "codex", model: "gpt-5.4", label: "Legacy GPT" },
    { id: "claude-code/claude-sonnet-4-6", provider: "claude-code", model: "claude-sonnet-4-6", label: "Legacy Sonnet" },
  ];
  const { kv, run } = cliFixture(old);
  await kv.set("harness:team", { activeTemplateId: "quality", roleOverrides: { worker: old[1].id, integrator: old[0].id } });
  const result = await run(["templates"], true);
  expect(result.exitCode).toBe(0);
  const cli = JSON.parse(result.stdout!);
  expect(cli.activeTemplateId).toBe("quality");
  expect(cli.roleOverrides).toEqual({});
  expect(cli.templates.find(({ id }: { id: string }) => id === "quality").roles).toMatchObject({
    worker: "claude-code/claude-opus-5-5", integrator: "codex/gpt-6.3-astra",
  });
  expect(await kv.get("harness:team")).toEqual({
    activeTemplateId: "quality", roleOverrides: {}, executionPolicy: executionPolicyDefaults, executionPolicyStoredKeys: [], cascadeRevision: 1,
  });
});

it("serves live templates and consistent effective policies to CLI and team RPCs", async () => {
  const ids = [
    "claude-code/claude-sonnet-5-5", "claude-code/claude-sonnet-5-1",
    "claude-code/claude-opus-5-5", "codex/gpt-6.2-sol",
    "codex/gpt-6.3-astra", "codex/gpt-6-luna",
    "acp-antigravity/gemini-4-neon", "acp-antigravity/gemini-4-hydrogen", "claude-code/claude-haiku-5-5",
  ];
  const discovered = ids.map((id) => {
    const [provider, model] = id.split("/");
    return { id, provider, model, label: model };
  });
  const { run, service } = cliFixture(discovered);
  const result = await run(["templates"], true);
  expect(result.exitCode).toBe(0);
  const team = await service.team_get(null);
  expect(JSON.parse(result.stdout!)).toMatchObject({
    activeTemplateId: "balanced",
    templates: [expect.objectContaining({ roles: {
      coordinator: ids[2], integrator: ids[4], reviewer: ids[6], worker: ids[0], triager: ids[0], arbiter: ids[0],
    } }), ...team.templates.slice(1)],
  });
  expect(JSON.parse(result.stdout!).templates).toEqual(team.templates);
  expect(team.models).toContainEqual(DEFAULT_MODELS[0]);
  expect(team.effectivePolicy.worker.id).toBe(ids[0]);
  for (const template of team.templates) {
    for (const modelId of Object.values(template.roles)) expect(ids).toContain(modelId);
  }
  expect(await service.team_apply_template({ templateId: "quality" })).toMatchObject({
    effectivePolicy: { worker: { id: ids[2] }, reviewer: { id: ids[6] } },
  });
  await expect(service.team_set_override({ role: "worker", modelId: ids[3] })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
  await expect(service.team_set_override({ role: "worker", modelId: null })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
  const offline = await cliFixture([]).run(["templates"], true);
  expect(offline.exitCode).toBe(0);
  expect(JSON.parse(offline.stdout!).templates).toEqual(
    DEFAULT_TEAM_TEMPLATES.map((template) => ({ ...template, scheduling: expect.any(Object) })),
  );
});

it.each([
  { args: [], text: "Usage:", fields: { help: expect.stringContaining("bb harness doctor") } },
  { args: ["help"], text: "bb harness plan validate", fields: { help: expect.stringContaining("bb harness skills list") } },
  { args: ["--help"], text: "bb harness plan assign", fields: { help: expect.stringContaining("bb harness guard check") } },
  { args: ["status"], text: "Mode: standalone", fields: { mode: "standalone", guardMode: "advisory" } },
  { args: ["triage", suspendedRequest], text: "Shadow triage: suspended (T3)", fields: { record: { variant: "suspended", mode: "shadow" } } },
  { args: ["plan", "validate", "plan.yml"], text: "Plan is valid.", fields: { ok: true, validation: { valid: true } } },
  { args: ["plan", "assign", "plan.yml", "--wave", "1", "--profile", "quality"], text: "Wave 1 (quality)", fields: { ok: true, result: { wave: 1, profile: "quality" } } },
  { args: ["templates"], text: "Active template: balanced", fields: { activeTemplateId: "balanced", templates: expect.arrayContaining([expect.objectContaining({ id: "solo-fast" })]) } },
  { args: ["guard", "status"], text: "Audit: 0 total", fields: { config: { mode: "advisory" }, summary: { total: 0 } } },
  { args: ["guard", "mode", "advisory"], text: "Guard mode: advisory", fields: { config: { mode: "advisory" } } },
  { args: ["guard", "mode", "enforce", "--confirm"], text: "Guard mode: enforce", fields: { config: { mode: "enforce" } } },
  { args: ["guard", "check", warningCommand], text: "warn (advisory)", fields: { decision: { action: "warn" }, events: [{ source: "cli" }] } },
  { args: ["skills", "list"], text: "example: Example packaged skill", fields: { skills: [{ name: "example", description: "Example packaged skill\n" }] } },
  { args: ["doctor"], text: "Harness Workflow v1.2.3", fields: { version: "1.2.3", guardMode: "advisory", skillsCount: 1, discoveredModels: [mockModel] } },
])("runs CLI $args in text and JSON", async ({ args, text, fields }) => {
  const plain = await cliFixture().run(args);
  expect(plain).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(text) });
  const json = await cliFixture().run(args, true);
  expect(json.exitCode).toBe(0);
  expect(JSON.parse(json.stdout!)).toMatchObject(fields);
});

it.each([false, true])("requires CLI confirmation, rejects unknown commands and reports a block (json=%s)", async (json) => {
  const { run, service } = cliFixture();
  const denied = await run(["guard", "mode", "enforce"], json);
  expect(denied.exitCode).toBe(1);
  expect(json ? JSON.parse(denied.stderr!).error : denied.stderr).toMatch(/requires --confirm/);
  const unknown = await run(["unexpected"], json);
  expect(unknown.exitCode).toBe(1);
  expect(json ? JSON.parse(unknown.stderr!).error : unknown.stderr).toMatch(/Unknown command/);
  await run(["guard", "mode", "enforce", "--confirm"], json);
  const blocked = await run(["guard", "check", warningCommand], json);
  expect(blocked.exitCode).toBe(2);
  if (json) expect(JSON.parse(blocked.stdout!)).toMatchObject({ decision: { action: "block" } });
  else expect(blocked.stdout).toContain("block (enforce)");
  expect(await service.guard_get(null)).toMatchObject({ events: [{ source: "cli", action: "block" }] });
});

it("forwards strict validation and reports file and option errors", async () => {
  const { run } = cliFixture();
  const strict = await run(["plan", "validate", "invalid.yml", "--strict-owned-paths"], true);
  expect(strict.exitCode).toBe(1);
  expect(JSON.parse(strict.stdout!)).toMatchObject({ ok: true, validation: { valid: false } });
  expect(await run(["plan", "validate", "missing.yml"])).toMatchObject({ exitCode: 1, stderr: "Missing test file" });
  expect(await run(["plan", "assign", "plan.yml", "--wave", "0"])).toMatchObject({ exitCode: 1 });
  expect(await run(["status", "--confirm"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Unexpected option") });
});

it.each(["validate", "assign"])("checks file metadata before reading a plan to %s", async (verb) => {
  const { service } = setup();
  const readFile = vi.fn(async () => plan);
  const stat = vi.fn(async () => ({ size: 256_001, isFile: () => true }));
  const run = (file: string) => runHarnessCli(["plan", verb, file], { service, fs: { readFile, stat } });
  for (const path of [".env", "config/.env.production", "config/tls.pem", "tls.key", "id_rsa", "id_ed25519", "/etc/shadow", "/proc/self/environ"]) {
    expect(await run(path)).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/sensitive/i) });
  }
  expect(stat).not.toHaveBeenCalled();
  expect(await run("large.yml")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("256000 bytes") });
  stat.mockResolvedValueOnce({ size: 0, isFile: () => false });
  expect(await run("directory")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("regular file") });
  expect(readFile).not.toHaveBeenCalled();
});

it("rejects a directory via the default stat with or without an injected reader", async () => {
  const { service } = setup();
  const readFile = vi.fn(async () => plan);
  for (const fs of [undefined, { readFile }]) {
    expect(await runHarnessCli(["plan", "validate", "tests"], { service, fs }))
      .toMatchObject({ exitCode: 1, stderr: expect.stringContaining("regular file") });
  }
  expect(readFile).not.toHaveBeenCalled();
});

it("validates a regular plan file through the default filesystem", async () => {
  const { service } = setup();
  expect(await runHarnessCli(["plan", "validate", "docs/HOW-IT-WORKS.md"], { service }))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Plan is valid.") });
});

it("smokes the packaged skill and version through the default filesystem", async () => {
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const { service } = setup();
  const result = await runHarnessCli(["doctor", "--json"], { service });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({ version: pkg.version, skillsCount: expect.any(Number) });
  expect(JSON.parse(result.stdout!).skillsCount).toBeGreaterThan(0);
});

it("isolates empty team defaults across stores and preserves a partially stored template", async () => {
  const first = setup();
  const second = setup();
  await first.service.team_apply_template({ templateId: "economy" });
  expect((await second.service.team_get(null))).toMatchObject({ activeTemplateId: "balanced", roleOverrides: {} });
  await second.kv.set("harness:team", { activeTemplateId: "quality" });
  expect(await second.service.team_get(null)).toMatchObject({ activeTemplateId: "quality", roleOverrides: {} });
});

it("recovers the write queue after a failed KV mutation", async () => {
  const kv = memoryKv();
  const originalSet = kv.set;
  kv.set = vi.fn(originalSet).mockRejectedValueOnce(new Error("KV unavailable"));
  const notify = vi.fn();
  const service = createHarnessService({ store: createHarnessStore(kv, notify) });
  await expect(service.set_locale({ locale: "pt" })).rejects.toThrow("KV unavailable");
  expect(notify).not.toHaveBeenCalled();
  await expect(service.set_locale({ locale: "pt" })).resolves.toEqual({ locale: "pt" });
  expect(notify).toHaveBeenCalledExactlyOnceWith("locale");
});

it("round-trips the original 18 RPC outputs through the SDK's validation and JSON boundary", async () => {
  vi.stubEnv("BB_ROLE_CATALOG_PATH", sharedCatalogPath);
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    const { item } = rpcContract.attention_add.output.parse(await harness.callRpc("attention_add", {
      kind: "decision", title: "Round-trip attention", options: [{ key: "a", label: "Proceed" }],
    }));
    const calls = [
      ["get_overview", null],
      ["set_locale", { locale: "pt" }],
      ["team_get", null],
      ["team_apply_template", { templateId: "quality" }],
      ["decisor_triage", { request: suspendedRequest }],
      ["decisor_list", null],
      ["decisor_clear", null],
      ["plan_validate", { content: plan }],
      ["plan_assign", { content: plan }],
      ["guard_get", null],
      ["guard_update_config", { mode: "enforce", confirmEnforce: true }],
      ["guard_dry_run", { command: warningCommand }],
      ["guard_clear_audit", null],
      ["attention_list", { status: "open" }],
      ["attention_resolve", { id: item.id, status: "resolved", selectedOption: "a" }],
      ["attention_clear_resolved", null],
    ] as const;
    expect(harness.registrations.rpcMethods).toEqual(expect.arrayContaining([
      ...calls.map(([name]) => name), "attention_add", "team_set_override",
    ]));
    await expect(harness.callRpc("team_set_override", { role: "worker", modelId: DEFAULT_MODELS[0].id }))
      .rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
    for (const [method, args] of calls) {
      const result = await harness.callRpc(method, args);
      expect(rpcContract[method].output.safeParse(result).success, method).toBe(true);
      if (method === "attention_list") expect(result).toMatchObject({ items: [item], summary: { open: 1 } });
      if (method === "attention_resolve") expect(result).toMatchObject({ item: { status: "resolved", selectedOption: "a" } });
      if (method === "attention_clear_resolved") expect(result).toMatchObject({ removed: 1, summary: { total: 0 } });
    }
    expect(harness.realtimeSignals.filter(({ payload }) =>
      typeof payload === "object" && payload !== null && "topic" in payload && payload.topic === "attention"))
      .toEqual(Array.from({ length: 3 }, () => ({ channel: HARNESS_CHANGED_CHANNEL, payload: { topic: "attention" } })));
    expect(await harness.runCli(["skills", "list", "--json"])).toMatchObject({
      exitCode: 0, stdout: expect.stringContaining('"skills"'),
    });
  } finally {
    vi.unstubAllEnvs();
    await harness.lifecycle.dispose();
  }
});

it("reads provider models from providers.list when models is missing", async () => {
  const bb = {
    sdk: { providers: { list: async () => [{ id: "sample", models: [{ id: "new-model", displayName: "New model" }, null] }] } },
  } as unknown as Parameters<typeof plugin>[0];
  await expect(createBbRuntimeProbe(bb).listProviderModels?.()).resolves.toEqual([mockModel]);
});

it("normalizes ACP models with their CLI routes and preserves nested model namespaces", async () => {
  const models = vi.fn(async (options?: { providerId: string }) =>
    options ? { models: [
      { provider: "nvidia", model: "acp-opencode-nvidia/deepseek-ai/deepseek-v4.1-flash" },
      { providerId: "acp-opencode-nvidia", model: "nvidia/deepseek-ai/deepseek-v4.1-flash" },
    ] } : {
      providers: [{ id: "acp-opencode-nvidia" }],
      models: [
        { id: "zai-coding-plan/glm-5.4", provider: "zai-coding-plan",
          routeProviderId: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4" },
        { providerId: "codex", model: "codex/gpt-6.2-sol" },
      ],
    },
  );
  const bb = { sdk: { providers: { models } } } as unknown as Parameters<typeof plugin>[0];
  await expect(createBbRuntimeProbe(bb).listProviderModels?.()).resolves.toEqual([
    { id: "acp-opencode-zai/zai-coding-plan/glm-5.4", provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4" },
    { id: "codex/gpt-6.2-sol", provider: "codex", model: "gpt-6.2-sol" },
    { id: "acp-opencode-nvidia/deepseek-ai/deepseek-v4.1-flash", provider: "acp-opencode-nvidia", model: "deepseek-ai/deepseek-v4.1-flash" },
  ]);
  expect(models).toHaveBeenCalledWith({ providerId: "acp-opencode-nvidia" });
});

it("keeps the BB providerId over an inner ACP routeProviderId like zai-coding-plan or ifm", async () => {
  const models = vi.fn(async (options?: { providerId: string }) => {
    if (options?.providerId === "acp-opencode-zai") {
      return { models: [{ id: "zai-coding-plan/glm-5.4", model: "zai-coding-plan/glm-5.4", routeProviderId: "zai-coding-plan" }] };
    }
    if (options?.providerId === "acp-opencode-ifm") {
      return { models: [{ id: "ifm/IFM/K2-Horizon-375B-A23B", model: "ifm/IFM/K2-Horizon-375B-A23B", routeProviderId: "ifm" }] };
    }
    return { providers: [{ id: "acp-opencode-zai", available: true }, { id: "acp-opencode-ifm", available: true }] };
  });
  const bb = { sdk: { providers: { models } } } as unknown as Parameters<typeof plugin>[0];
  await expect(createBbRuntimeProbe(bb).listProviderModels?.()).resolves.toEqual([
    { id: "acp-opencode-zai/zai-coding-plan/glm-5.4", provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4" },
    { id: "acp-opencode-ifm/ifm/IFM/K2-Horizon-375B-A23B", provider: "acp-opencode-ifm", model: "ifm/IFM/K2-Horizon-375B-A23B" },
  ]);
});

it("deduplicates exact IDs and equivalent ACP routes across discovery sources", async () => {
  const provider = "acp-example-vendor";
  const bb = { sdk: { providers: { models: async () => ({
    models: [
      { provider, model: "vendor/lab/model" },
      { provider, model: "lab/model", label: "Canonical model" },
    ],
    providers: [{ id: provider, models: [
      { model: "lab/model" },
      { model: "vendor/lab/other-model" },
      { model: "other/lab/model" },
    ] }],
  }) } } } as unknown as Parameters<typeof plugin>[0];

  await expect(createBbRuntimeProbe(bb).listProviderModels?.()).resolves.toEqual([
    { id: `${provider}/lab/model`, provider, model: "lab/model", label: "Canonical model" },
    { id: `${provider}/vendor/lab/other-model`, provider, model: "vendor/lab/other-model" },
    { id: `${provider}/other/lab/model`, provider, model: "other/lab/model" },
  ]);
});

it("tracks and deduplicates hard context reports, validates thresholds and checks the latest snapshot", async () => {
  const { service, notify } = setup();
  const threadId = "thread-orchestrator";
  expect(await service.watchdog_check({ threadId })).toMatchObject({ action: "allow", level: "ok" });
  const metrics = { threadId, usedTokens: 320_000, modelContextWindow: 500_000 };
  await service.watchdog_report_context({ ...metrics, nextStep: "Review the handover" });
  const report = await service.watchdog_report_context({ ...metrics, nextStep: "Review the handover" });
  expect(report.evaluation).toMatchObject({ action: "block", level: "hard" });
  expect(report.summary).toMatchObject({ trackedThreads: 1, hardAlerts: 1 });
  expect(await service.watchdog_check({ threadId })).toMatchObject({ action: "block" });
  expect(await service.watchdog_check({ threadId, operationKind: "cleanup" })).toMatchObject({ action: "warn" });
  expect(await service.attention_list(null)).toMatchObject({
    items: [{ dedupeKey: "watchdog:thread-orchestrator:hard", kind: "blocker", occurrences: 2,
      detail: expect.stringContaining("Review the handover") }],
  });
  await expect(service.watchdog_update_config({ hardTokens: 100_000 })).rejects.toThrow("hardTokens");
  await service.watchdog_update_config({ policy: "advisory" });
  expect(await service.watchdog_get(null)).toMatchObject({ config: { policy: "advisory", hardTokens: 300_000 }, snapshots: [report.snapshot] });
  expect(await service.watchdog_check({ threadId })).toMatchObject({ action: "warn" });
  expect(notify).toHaveBeenCalledWith("watchdog");
  expect(notify).toHaveBeenCalledWith("compliance");
});

const dispatchManifest = {
  taskKey: "EX-42",
  request: "Implement the report",
  units: [
    { id: "report", title: "Report", ownedPaths: ["src/report.ts"], prompt: "Implement the report." },
    { id: "format", title: "Format", ownedPaths: ["src/format.ts"], prompt: "Implement formatting." },
  ],
};

function legacyDispatchHash(input: unknown, prepared: PrepareDispatchReady, promptBytes?: Buffer) {
  const manifest = DispatchManifestSchema.parse(input);
  return computeDispatchReceiptHash({
    mode: prepared.mode, operationKind: prepared.operationKind, taskKey: prepared.taskKey,
    profile: prepared.profile, excludedProviders: prepared.excludedProviders,
    executionScope: {
      parentThreadId: null, projectId: manifest.projectId ?? null,
      promptHashes: manifest.units.map((unit) => {
        const parts = [unit.prompt?.trim() ?? "", unit.promptFile?.trim() ?? ""];
        if (unit.promptFile && promptBytes) parts.push(createHash("sha256").update(promptBytes).digest("hex"));
        return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
      }),
    },
    units: prepared.units.map((unit) => ({
      id: unit.id, title: unit.title, kind: unit.kind, tier: unit.tier, domain: unit.domain,
      ownedPaths: unit.ownedPaths, verifyCmd: unit.verifyCmd,
      workspaceMode: unit.workspace.mode, workspaceTarget: unit.workspace.target,
      provider: unit.author.provider, model: unit.author.model, lab: unit.author.lab,
      reasoningLevel: unit.author.reasoning, requiresBlindReview: unit.requiresBlindReview, skillNames: unit.skills.skillNames,
    })),
  });
}

it("accepts hybrid wave triage in the dispatch RPC output", async () => {
  const { service } = setup();
  const prepared = await service.dispatch_prepare({ manifest: {
    ...dispatchManifest,
    request: "Read-only audit of the docs alongside report work",
    units: [...dispatchManifest.units, { id: "audit", title: "Audit", kind: "readonly", prompt: "Check the docs" }],
  } });
  expect(rpcContract.dispatch_prepare.output.parse(prepared)).toMatchObject({
    ready: true, triage: { variant: "wave_lot", tier: "T2", flags: { readOnly: false } },
  });
});

it("assigns and prepares live coding models from distinct labs with only live overrides", async () => {
  const discovered = [
    { providerId: "codex", model: "codex/gpt-6.2-sol" },
    { routeProviderId: "acp-antigravity", provider: "google", model: "gemini-4-neon" },
    { routeProviderId: "acp-opencode-zai", provider: "zai-coding-plan", model: "zai-coding-plan/glm-5.4" },
    { providerId: "nvidia", model: "openai/whisper-large-v3" },
  ];
  const bb = { sdk: { providers: { models: async () => discovered } } } as unknown as Parameters<typeof plugin>[0];
  const phantomReviewer = "codex/gpt-6.3-astra";
  const author = {
    modelId: "acp-opencode-zai/zai-coding-plan/glm-5.4", lab: "zai",
    provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4",
  };
  await withTempCatalog(buildRoleCatalogDocument({
    peixe: { modelo: author.modelId, origem: "dono", desde: "2026-12-08", task: null },
    revisor: { modelo: phantomReviewer, origem: "dono", desde: "2026-12-08", task: null },
  }), async (catalogPath) => {
    const { service } = setup({
      listPlugins: async () => [],
      listProviderModels: createBbRuntimeProbe(bb).listProviderModels,
    }, { roleCatalogPath: catalogPath });
    await service.team_set_execution_policy({ dualReview: true });
    const team = await service.team_get(null);
    expect(team.models.some(({ id }) => id === "codex/gpt-5.4")).toBe(false);
    expect(team.models.some(({ id }) => id === phantomReviewer)).toBe(true);
    expect(team.models.find(({ id }) => id === "nvidia/openai/whisper-large-v3")?.tiers).toEqual([]);
    expect(team.effectivePolicy.reviewer.id).toBe(phantomReviewer);

    const excludeProviders = ["claude"];
    const reviewers = [
      { modelId: "codex/gpt-6.2-sol", lab: "openai" },
      { modelId: "acp-antigravity/gemini-4-neon", lab: "google" },
    ];
    const assignment = { author, reviewers };
    const assigned = await service.plan_assign({ content: plan.replace("tier: T1", "tier: T3"), excludeProviders });
    expect.soft(assigned).toMatchObject({ ok: true, result: { assignments: [assignment], lotReview: { reviewers } } });

    const units = dispatchManifest.units.map((unit) => ({ ...unit, tier: "T3" as const }));
    const prepared = await service.dispatch_prepare({ manifest: { ...dispatchManifest, units, excludeProviders } });
    expect.soft(prepared).toMatchObject({ ready: true, units: [assignment, assignment] });
    for (const unit of prepared.ready ? prepared.units : []) {
      expect(unit.spawnArgs[unit.spawnArgs.indexOf("--provider") + 1]).toBe(author.provider);
      expect(unit.spawnArgs[unit.spawnArgs.indexOf("--model") + 1]).toBe(author.model);
    }
  });
});

it("falls back to the catalog when discovery returns only media models", async () => {
  await withTempCatalog(buildRoleCatalogDocument({
    peixe: { modelo: "nvidia/openai/whisper-large-v3", origem: "dono", desde: "2026-12-08", task: null },
  }), async (catalogPath) => {
    const { service } = setup({
      listPlugins: async () => [],
      listProviderModels: async () => [{ id: "nvidia/openai/whisper-large-v3", provider: "nvidia", model: "openai/whisper-large-v3" }],
    }, { roleCatalogPath: catalogPath });
    await expect(service.plan_assign({ content: plan })).resolves.toMatchObject({
      ok: true, result: { assignments: [{
        author: { modelId: expect.stringMatching(/^(codex|claude-code|acp-opencode)\//) },
        warnings: [expect.stringContaining("ineligible")],
      }] },
    });
  });
});

it("requires known context under strict policy and warns under other policies", async () => {
  const { service } = setup();
  const request = { manifest: dispatchManifest, threadId: "thread-unknown" };
  await service.watchdog_update_config({ policy: "strict" });
  const blocked = {
    ready: false, blockedBy: "context-budget",
    reason: expect.stringMatching(/strict.*--thread.*--used-tokens.*--window.*--override-context-limit/),
  };
  await expect(service.dispatch_prepare({ manifest: dispatchManifest })).resolves.toMatchObject(blocked);
  await expect(service.dispatch_execute({ ...request, usedTokens: 1 })).resolves.toMatchObject({
    prepared: blocked, executed: false, spawned: [],
  });
  await expect(service.dispatch_prepare({
    ...request, manifest: { ...dispatchManifest, overrideContextLimit: "Approved exception" },
  })).resolves.toMatchObject({ ready: true, contextDecision: { action: "overridden" } });
  expect(await service.compliance_status(null)).toMatchObject({
    summary: { overrideCount: 1 }, receipts: [{ overrideContextReason: "Approved exception" }],
  });
  await expect(service.dispatch_prepare({ ...request, usedTokens: 1, modelContextWindow: 100 }))
    .resolves.toMatchObject({ ready: true });
  await service.watchdog_report_context({ ...request, usedTokens: 1, modelContextWindow: 100 });
  await expect(service.dispatch_prepare(request)).resolves.toMatchObject({ ready: true });
  for (const policy of ["progressive", "advisory"] as const) {
    await service.watchdog_update_config({ policy });
    await expect(service.dispatch_prepare({ manifest: dispatchManifest })).resolves.toMatchObject({
      ready: true, warnings: expect.arrayContaining([expect.stringMatching(/context.*unknown/i)]),
    });
  }
});

it("validates dispatch plugin directories on both RPCs and falls back to the server directory", async () => {
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), pluginDir: "/bundled" });
  const request = { manifest: dispatchManifest };
  for (const pluginDir of ["relative", "/bundled\u0000skills", "/bundled\nskills", "/bundled\u007f", "/" + "a".repeat(512)]) {
    await expect(service.dispatch_prepare({ ...request, pluginDir })).rejects.toThrow(/pluginDir/);
    await expect(service.dispatch_execute({ ...request, pluginDir, dryRun: true })).rejects.toThrow(/pluginDir/);
  }
  for (const pluginDir of [undefined, "/alternate plugin"]) {
    const { prepared } = await service.dispatch_execute({ ...request, pluginDir, dryRun: true });
    expect(prepared).toMatchObject({
      ready: true, units: expect.arrayContaining([expect.objectContaining({
        promptText: expect.stringContaining(`${pluginDir ?? "/bundled"}/skills/tdd/SKILL.md`),
      })]),
    });
  }
});

it.each(["malformed-json", "invalid-id", "receipt-write"] as const)(
  "reports untracked spawns when %s prevents tracking",
  async (failure) => {
    const kv = memoryKv();
    const spawnThread = vi.fn(async () => {
      if (failure === "malformed-json") return "password=sample-secret-value";
      return JSON.stringify({ id: failure === "invalid-id" ? "invalid id" : "thread-report" });
    });
    const service = createHarnessService({
      store: createHarnessStore({
        ...kv,
        async set(key, value) {
          if (failure === "receipt-write" && key === "harness:dispatch:receipts" &&
              JSON.stringify(value).includes("thread-report")) {
            throw new Error("password=sample-secret-value");
          }
          await kv.set(key, value);
        },
      }),
      spawnThread,
    });
    const request = { manifest: { ...dispatchManifest, units: dispatchManifest.units.slice(0, 1) } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await service.dispatch_execute(request);
      expect(result).toMatchObject({
        executed: false, spawned: [],
        failures: [{ unitId: "report", code: "untracked-spawn", error: expect.any(String) }],
      });
    }
    expect(spawnThread).toHaveBeenCalledOnce();
    const status = await service.compliance_status(null);
    const attention = await service.attention_list(null);
    expect(status.findings).toEqual([expect.objectContaining({
      kind: "untracked-spawn", severity: "high", receiptId: status.receipts[0].id,
      threadId: failure === "receipt-write" ? "thread-report" : null,
    })]);
    expect(attention.items).toEqual([expect.objectContaining({ severity: "high", kind: "finding" })]);
    expect(JSON.stringify({ status, attention })).not.toContain("sample-secret-value");
  },
);

it("blocks dispatch against the latest context, audits overrides and preserves successful units on partial failure", async () => {
  const { kv } = setup();
  const promptFiles: string[] = [];
  const spawnThread = vi.fn(async (argv: string[]) => {
    expect(argv).toContain("--json");
    expect(argv).toContain("--parent-thread");
    const file = argv[argv.indexOf("--prompt-file") + 1];
    promptFiles.push(file);
    expect(await readFile(file, "utf8")).toContain("## Dispatch Receipt");
    if (argv.some((arg) => arg.includes("format:")) && promptFiles.length === 2) throw new Error("spawn failed");
    return JSON.stringify({ id: promptFiles.length === 1 ? "thread-report" : "thread-format" });
  });
  const service = createHarnessService({ store: createHarnessStore(kv), spawnThread });
  const threadId = "thread-orchestrator";
  await service.watchdog_report_context({ threadId, usedTokens: 330_000, modelContextWindow: 500_000 });
  expect(await service.dispatch_execute({ manifest: dispatchManifest, threadId })).toMatchObject({
    prepared: { ready: false, blockedBy: "context-budget" }, executed: false, spawned: [],
  });
  expect(spawnThread).not.toHaveBeenCalled();
  const input = { manifest: { ...dispatchManifest, overrideContextLimit: "Finish current delivery" }, threadId };
  const dry = await service.dispatch_execute({ ...input, dryRun: true });
  expect(dry).toMatchObject({ prepared: { ready: true }, executed: false, spawned: [] });
  expect(spawnThread).not.toHaveBeenCalled();
  expect(await service.dispatch_list(null)).toMatchObject({ receipts: [{ executed: false }] });
  const first = await service.dispatch_execute(input);
  expect(first).toMatchObject({ executed: true, spawned: [{ unitId: "report", threadId: "thread-report" }], failures: [{ unitId: "format" }] });
  const status = await service.compliance_status(null);
  expect(status).toMatchObject({ summary: { overrideCount: 1, pendingBlindReviews: 1 }, receipts: [
    { executed: true, units: [{ spawnedThreadId: "thread-report" }, { spawnedThreadId: null }] },
  ] });
  expect(status.pendingReviews).toHaveLength(1);
  expect(await service.compliance_audit_child({ threadId: "thread-report" })).toMatchObject({ finding: null });
  expect((await service.attention_list(null)).items).toContainEqual(expect.objectContaining({ title: "Context limit overridden" }));
  expect((await service.dispatch_execute(input)).spawned).toEqual([
    { unitId: "report", threadId: "thread-report" }, { unitId: "format", threadId: "thread-format" },
  ]);
  expect(spawnThread).toHaveBeenCalledTimes(3);
  for (const file of promptFiles) await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reads live BB context without a shell and rejects unsafe IDs and invalid usage", async () => {
  const exec = vi.mocked(execFile).mockClear();
  const threadId = "thread-live";
  for (const id of ["", "-option", "padding ", "embedded space", "bad\x7fid", "a".repeat(121)]) {
    expect(await readBbThreadContext(id)).toBeNull();
  }
  expect(exec).not.toHaveBeenCalled();
  const responses = [
    ['{"usage":{"usedTokens":0,"modelContextWindow":1000}}', { usedTokens: 0, modelContextWindow: 1000 }],
    ['{"usedTokens":2.5,"modelContextWindow":1000}', { usedTokens: 2.5, modelContextWindow: 1000 }],
    ['{"usage":{"usedTokens":"1","modelContextWindow":1000}}', null],
    ['{"usedTokens":-1,"modelContextWindow":1000}', null],
    ['{"usedTokens":1,"modelContextWindow":0}', null],
    ['{"usedTokens":1e309,"modelContextWindow":1000}', null],
    ["invalid JSON", null],
  ] as const;
  for (const [body, expected] of responses) {
    exec.mockImplementationOnce((_bin, argv, options, callback) => {
      expect(argv).toEqual(["thread", "context", threadId, "--json"]);
      expect(options).toEqual({ timeout: 10_000 });
      callback?.(null, body, "");
      return {} as ReturnType<typeof execFile>;
    });
    expect(await readBbThreadContext(threadId)).toEqual(expected);
  }
  expect(exec).toHaveBeenCalledTimes(responses.length);
});

it("tracks live and explicit context with explicit metrics taking precedence", async () => {
  const threadId = "thread-live";
  const readThreadContext = vi.fn(async () => ({ usedTokens: 330_000, modelContextWindow: 500_000 }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), readThreadContext });
  expect(await service.dispatch_prepare({ manifest: dispatchManifest, threadId })).toMatchObject({
    ready: false, blockedBy: "context-budget",
  });
  expect(await service.watchdog_get(null)).toMatchObject({ summary: { trackedThreads: 1 } });
  expect(await service.watchdog_check({ threadId, usedTokens: 20 })).toMatchObject({
    usedTokens: 20, modelContextWindow: 500_000,
  });
  readThreadContext.mockRejectedValueOnce(new Error("unavailable"));
  expect(await service.watchdog_check({ threadId })).toMatchObject({ usedTokens: 20 });
  await service.watchdog_check({ threadId: "thread-explicit", usedTokens: 123, modelContextWindow: 1000 });
  await service.dispatch_prepare({ manifest: dispatchManifest, threadId: "thread-dispatch", usedTokens: 1, modelContextWindow: 1000 });
  expect(readThreadContext).toHaveBeenCalledTimes(3);
  expect(await service.watchdog_get(null)).toMatchObject({ summary: { trackedThreads: 3 } });
});

it("deduplicates a dry dispatch streak in compliance and Attention", async () => {
  const { service } = setup();
  for (let i = 1; i <= 4; i++) {
    const request = {
      manifest: { ...dispatchManifest, units: [{ ...dispatchManifest.units[0], prompt: `Update report section ${i}` }] },
    };
    if (i === 3) await service.dispatch_execute({ ...request, dryRun: true });
    else await service.dispatch_prepare(request);
    expect((await service.compliance_status(null)).summary.driftFindings).toBe(i < 3 ? 0 : 1);
  }
  expect((await service.compliance_status(null)).findings).toEqual([
    expect.objectContaining({ kind: "dry-bypass-suspect", severity: "high" }),
  ]);
  expect((await service.attention_list(null)).items).toEqual([
    expect.objectContaining({ kind: "finding", occurrences: 2 }),
  ]);
});

it("keeps a real CLI execution out of a streak of two dry dispatches", async () => {
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-worker" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  const request = (i: number) => ({
    manifest: {
      ...dispatchManifest, units: [{ ...dispatchManifest.units[0], prompt: `Update report section ${i}` }],
    },
  });
  expect(await service.dispatch_prepare(request(1))).toMatchObject({ ready: true });
  expect(await service.dispatch_execute({ ...request(2), dryRun: true })).toMatchObject({
    prepared: { ready: true }, executed: false,
  });
  expect(await runHarnessCli(["dispatch", "manifest.json", "--execute"], {
    service, fs: { readFile: async () => JSON.stringify(request(3).manifest) },
  })).toMatchObject({ exitCode: 0 });
  expect(spawnThread).toHaveBeenCalledOnce();
  expect(await service.compliance_status(null)).toMatchObject({
    receipts: [{ executed: false }, { executed: false }, { executed: true }], findings: [],
  });
  expect((await service.attention_list(null)).items).toEqual([]);
});

it("blocks the fourth renamed rework round in the CLI and audits a justified override", async () => {
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-rework-worker" }));
  const store = createHarnessStore(memoryKv());
  const service = createHarnessService({ store, spawnThread, tellThread: async () => {} });
  const threadId = "thread-lead-01";
  const manifest = (id: string, operationKind: "rework" | "review" | "cleanup" | "new-wave" = "rework") => ({
    ...dispatchManifest, taskKey: "TASK-42", operationKind,
    units: [{ ...dispatchManifest.units[0], id }],
  });
  const cli = (args: string[], input = manifest("r4")) => runHarnessCli(args, {
    service, threadId, projectId: "project-demo",
    fs: { readFile: async () => JSON.stringify(input) },
  });
  const execute = ["dispatch", "manifest.json", "--execute"];
  for (const id of ["r1", "r2", "r3"]) {
    expect(await cli(execute, manifest(id))).toMatchObject({ exitCode: 0 });
  }
  for (const args of [["dispatch", "manifest.json"], execute]) {
    expect(await cli(args)).toMatchObject({ exitCode: 2, stdout: expect.stringContaining("rework-churn") });
  }
  expect(spawnThread).toHaveBeenCalledTimes(3);
  const { receipts, findings, summary } = await service.compliance_status(null);
  expect(receipts).toHaveLength(3);
  expect(receipts.map(({ units }) => units[0].ownedPaths)).toEqual(Array(3).fill(["src/report.ts"]));
  expect(findings).toEqual([expect.objectContaining({ kind: "rework-churn", severity: "high", threadId, taskKey: "TASK-42" })]);
  expect(summary.driftFindings).toBe(1);
  expect((await service.attention_list(null)).items).toEqual([expect.objectContaining({
    kind: "decision", severity: "high", occurrences: 2, taskKey: "TASK-42",
    dedupeKey: "rework-churn:TASK-42:r4", replyThreadId: threadId,
    options: [
      { key: "a", label: "Accept current verified state and stop the rework loop", recommended: true },
      { key: "b", label: "Simplify or redesign the failing check instead of another patch" },
      { key: "c", label: "Authorize one final rework round with --override-rework-limit" },
    ],
  })]);
  const block = await service.dispatch_prepare({ manifest: manifest("r4"), threadId });
  expect(rpcContract.dispatch_prepare.output.parse(block)).toMatchObject({
    reworkDecision: {
      action: "block", maxReworkRounds: 3,
      exceededUnits: [{ unitId: "r4", priorRounds: 3, matchedReceiptIds: receipts.map(({ id }) => id) }],
    },
  });
  const override = [...execute, "--override-rework-limit", " Finish the verified fix. TOKEN=demo-secret "];
  const initialCard = (await service.attention_list(null)).items[0];
  expect(await cli(override)).toMatchObject({ exitCode: 2, stdout: expect.stringContaining(initialCard.id) });
  for (const selectedOption of ["a", "b"]) {
    const card = (await service.attention_list(null)).items.find(({ status }) => status === "open")!;
    await service.attention_resolve({ id: card.id, status: "resolved", selectedOption });
    expect(await cli([...override, "--approval-id", card.id])).toMatchObject({ exitCode: 2 });
    expect((await service.attention_list(null)).items).toContainEqual(expect.objectContaining({
      status: "open", dedupeKey: card.dedupeKey,
    }));
  }
  const approval = (await service.attention_list(null)).items.find(({ status }) => status === "open")!;
  await service.attention_resolve({ id: approval.id, status: "resolved", selectedOption: "c" });
  expect(await cli(["dispatch", "manifest.json", ...override.slice(3), "--approval-id", approval.id]))
    .toMatchObject({ exitCode: 0 });
  const release = await cli([...override, "--approval-id", approval.id, "--json"]);
  expect(release.exitCode).toBe(0);
  const output = rpcContract.dispatch_execute.output.parse(JSON.parse(release.stdout!));
  expect(output).toMatchObject({
    executed: true,
    prepared: { ready: true, reworkDecision: { action: "overridden", overrideReason: "Finish the verified fix. TOKEN=***" } },
  });
  expect(spawnThread).toHaveBeenCalledTimes(4);
  const status = await service.compliance_status(null);
  expect(status.summary.overrideCount).toBe(1);
  expect(status.findings).toContainEqual(expect.objectContaining({
    kind: "rework-override", severity: "high", detail: { en: expect.stringContaining("TOKEN=***"), pt: expect.stringContaining("TOKEN=***") },
  }));
  expect(status.receipts.at(-1)).toMatchObject({ executed: true, overrideReworkReason: "Finish the verified fix. TOKEN=***", overrideApprovalId: approval.id });
  expect(await cli([...override, "--approval-id", approval.id], manifest("r5"))).toMatchObject({ exitCode: 2 });
  expect(spawnThread).toHaveBeenCalledTimes(4);
  const inbox = await service.attention_list(null);
  expect(inbox.items).toContainEqual(expect.objectContaining({
    kind: "decision", status: "open", dedupeKey: "rework-churn:TASK-42:r5",
  }));
  expect(inbox.items).toContainEqual(expect.objectContaining({ kind: "finding", severity: "high", title: "Rework limit overridden" }));
  expect(JSON.stringify({ output, status, inbox })).not.toContain("demo-secret");
  // The approval remains consumed after its executed receipt leaves retained history.
  await store.setDispatchReceipts(receipts);
  await service.set_locale({ locale: "pt" });
  expect(await cli([...override, "--approval-id", approval.id], manifest("r5"))).toMatchObject({
    exitCode: 2,
    stdout: expect.stringContaining("Excepção de rework exige aprovação humana"),
  });
  expect(spawnThread).toHaveBeenCalledTimes(4);
  for (const operationKind of ["review", "cleanup", "new-wave"] as const) {
    expect(await cli(["dispatch", "manifest.json"], manifest("r5", operationKind))).toMatchObject({ exitCode: 0 });
  }
});

it("creates a fresh decision for a pre-emptive override and supports approval by dedupe key", async () => {
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-worker" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  const run = (round: number, override = false) => runHarnessCli([
    "dispatch", "manifest.json", "--execute", ...(override ? ["--override-rework-limit", "One more round"] : []),
  ], {
    service, projectId: "project-demo",
    fs: { readFile: async () => JSON.stringify({
      ...dispatchManifest, operationKind: "rework",
      units: [{ ...dispatchManifest.units[0], id: `round-${round}` }],
    }) },
  });
  for (const round of [1, 2, 3]) expect(await run(round)).toMatchObject({ exitCode: 0 });
  const blocked = await run(4, true);
  const { items: [item] } = await service.attention_list(null);
  expect(item).toMatchObject({ status: "open", kind: "decision", options: expect.arrayContaining([expect.objectContaining({ key: "c" })]) });
  expect(blocked).toMatchObject({ exitCode: 2, stdout: expect.stringContaining(item.id) });
  await service.attention_resolve({ id: item.id, status: "resolved", selectedOption: "c" });
  expect(await run(4, true)).toMatchObject({ exitCode: 0 });
});

it("consumes a fresh approval when an override resumes a partially executed receipt", async () => {
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-worker" }));
  const store = createHarnessStore(memoryKv());
  const service = createHarnessService({ store, spawnThread });
  await service.watchdog_update_config({ maxReworkRounds: 1 });
  const request = (round: number) => ({
    manifest: {
      ...dispatchManifest, operationKind: "rework" as const,
      units: dispatchManifest.units.map((unit) => ({ ...unit, id: `${unit.id}-${round}` })),
    },
  });
  const resume = request(2);
  const approve = async () => {
    expect(await service.dispatch_prepare(resume)).toMatchObject({ ready: false, blockedBy: "rework-churn" });
    const card = (await service.attention_list(null)).items.find(({ kind, status }) => kind === "decision" && status === "open")!;
    await service.attention_resolve({ id: card.id, status: "resolved", selectedOption: "c" });
    return card.id;
  };
  const override = (approvalId: string, input = resume) => service.dispatch_execute({
    manifest: { ...input.manifest, approvalId, overrideReworkLimit: "Finish the verified fix" },
  });

  expect(await service.dispatch_execute(request(1))).toMatchObject({ executed: true });
  const firstApproval = await approve();
  spawnThread.mockResolvedValueOnce(JSON.stringify({ id: "thread-report" }))
    .mockRejectedValueOnce(new Error("spawn failed"));
  expect(await override(firstApproval)).toMatchObject({
    executed: true, spawned: [{ unitId: "report-2" }], failures: [{ unitId: "format-2" }],
  });
  const nextApproval = await approve();
  expect(nextApproval).not.toBe(firstApproval);
  spawnThread.mockResolvedValueOnce(JSON.stringify({ id: "thread-format" }));
  expect(await override(nextApproval)).toMatchObject({
    executed: true, spawned: [{ unitId: "report-2", threadId: "thread-report" }, { unitId: "format-2", threadId: "thread-format" }],
  });
  expect(spawnThread).toHaveBeenCalledTimes(5);
  const { receipts } = await service.dispatch_list(null);
  expect.soft(receipts.at(-1)).toMatchObject({ overrideApprovalId: nextApproval });
  // Receipt rotation must not make the resumed approval reusable.
  await store.setDispatchReceipts(receipts.slice(0, -1));
  expect(await override(nextApproval, request(3))).toMatchObject({
    executed: false, prepared: { ready: false, blockedBy: "rework-churn" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(5);
});

it("limits explicit approvals for untracked rework to the exact decision key", async () => {
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-worker" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  await service.watchdog_update_config({ maxReworkRounds: 1 });
  const request = (id: string, prompt: string) => ({
    manifest: {
      request: "Inspect documentation", mode: "readonly-artifact" as const, operationKind: "rework" as const,
      units: [{ id, title: id, kind: "readonly" as const, prompt }],
    },
  });
  for (const id of ["audit-a", "audit-b"]) {
    expect(await service.dispatch_execute(request(id, "Inspect original documentation"))).toMatchObject({ executed: true });
  }
  const firstScope = request("audit-a", "Inspect revised documentation");
  expect(await service.dispatch_prepare(firstScope)).toMatchObject({ ready: false, blockedBy: "rework-churn" });
  const { items: [card] } = await service.attention_list(null);
  expect(card).toMatchObject({ dedupeKey: "rework-churn:untracked:audit-a", taskKey: null });
  await service.attention_resolve({ id: card.id, status: "resolved", selectedOption: "c" });
  const override = ({ manifest }: ReturnType<typeof request>) => service.dispatch_execute({
    manifest: { ...manifest, approvalId: card.id, overrideReworkLimit: "Inspect the revision" },
  });
  expect(await override(request("audit-b", "Inspect revised documentation"))).toMatchObject({
    executed: false, prepared: { ready: false, blockedBy: "rework-churn" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(2);
  expect(await override(firstScope)).toMatchObject({ executed: true });
});

it("uses the stored Watchdog rework limit and serializes concurrent execution attempts", async () => {
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-rework-worker" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  const cli = (...args: string[]) => runHarnessCli(args, { service });
  expect(await cli("watchdog", "status")).toMatchObject({ stdout: expect.stringContaining("Max rework rounds: 3") });
  expect(await cli("watchdog", "config", "--max-rework-rounds", "1")).toMatchObject({
    exitCode: 0, stdout: expect.stringContaining("Max rework rounds: 1"),
  });
  expect(await cli("watchdog", "config", "--max-rework-rounds", "11")).toMatchObject({ exitCode: 1 });
  const watchdog = await service.watchdog_get(null);
  expect(rpcContract.watchdog_get.output.parse(watchdog)).toMatchObject({
    config: { maxReworkRounds: 1 }, summary: { maxReworkRounds: 1 },
  });
  const request = (id: string) => ({
    manifest: {
      ...dispatchManifest, taskKey: "TASK-42", operationKind: "rework" as const,
      units: [{ ...dispatchManifest.units[0], id }],
    },
  });
  expect(await service.dispatch_execute({ ...request("preview"), dryRun: true })).toMatchObject({
    prepared: { ready: true }, executed: false,
  });
  const [first, second] = await Promise.all([
    service.dispatch_execute(request("r1")), service.dispatch_execute(request("r2")),
  ]);
  expect(first).toMatchObject({ executed: true });
  expect(second).toMatchObject({ executed: false, prepared: { blockedBy: "rework-churn" } });
  expect(spawnThread).toHaveBeenCalledOnce();
});

it("supports new CLI groups, repeatable exclusions, block exit codes and safe dispatch by default", async () => {
  const spawnThread = vi.fn(async (_argv: string[]) => JSON.stringify({ id: "thread-cli-worker" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  const deps = {
    service, threadId: "thread-cli-parent", projectId: "project-demo",
    fs: { readFile: async (path: string) => path.endsWith(".json")
      ? JSON.stringify({ ...dispatchManifest, units: dispatchManifest.units.slice(0, 1) })
      : plan },
  };
  const cli = (...args: string[]) => runHarnessCli(args, deps);
  const assignment = await cli("plan", "assign", "plan.md", "--exclude-provider", "claude, sample", "--exclude-provider", "codex", "--json");
  expect(JSON.parse(assignment.stdout!)).toMatchObject({ result: { excludedProviders: ["claude", "codex", "sample"] } });
  expect(await cli("watchdog", "config", "--policy", "strict", "--soft-tokens", "120000", "--json"))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining('"softTokens":120000') });
  expect(await cli("watchdog", "status")).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("strict") });
  expect(await cli("watchdog", "check", "--used-tokens", "150000", "--window", "500000", "--json"))
    .toMatchObject({ exitCode: 2, stdout: expect.stringContaining('"action":"block"') });
  expect(await cli("watchdog", "check", "--used-tokens", "150000", "--window", "500000", "--operation", "review"))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("warn") });
  expect(await cli("dispatch", "manifest.json", "--used-tokens", "150000", "--window", "500000", "--execute"))
    .toMatchObject({ exitCode: 2, stdout: expect.stringContaining("context-budget") });
  expect(await cli("dispatch", "manifest.json", "--thread", "thread-unknown"))
    .toMatchObject({ exitCode: 2, stdout: expect.stringContaining("requires known context") });
  expect(await cli("dispatch", "manifest.json"))
    .toMatchObject({ exitCode: 2, stdout: expect.stringContaining("Context usage reached the soft limit") });
  const knownContext = ["--used-tokens", "1000", "--window", "500000"];
  expect(await cli("dispatch", "manifest.json", ...knownContext, "--exclude-provider", "claude"))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Prepared") });
  expect(spawnThread).not.toHaveBeenCalled();
  const execution = await cli("dispatch", "manifest.json", ...knownContext, "--approved-by-owner", "--execute", "--json");
  expect(execution.exitCode).toBe(0);
  expect(spawnThread).toHaveBeenCalledOnce();
  expect(spawnThread.mock.calls[0]).toEqual([expect.arrayContaining(["--project", deps.projectId, "--parent-thread", deps.threadId])]);
  const { prepared } = JSON.parse(execution.stdout!);
  const lab = prepared.units[0].reviewers[0].lab;
  expect(await cli("compliance", "review", prepared.receiptId, "--unit", "report", "--verdict", "PASS", "--lab", lab))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("PASS") });
  expect(await cli("compliance", "status", "--json"))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining('"pendingBlindReviews":0') });
  expect(await cli("dispatch", ".env")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("sensitive") });
});

it("records supported SDK context events passively and unsubscribes on disposal", async () => {
  const { bb, harness } = createFakePluginHost();
  type Listener = (event: unknown) => Promise<void>;
  let listener: Listener | undefined;
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((event: string, callback: Listener) => {
    expect(["thread/contextWindowUsage/updated", "system/interaction/lifecycle", "system/userQuestion/lifecycle"]).toContain(event);
    if (event === "thread/contextWindowUsage/updated") listener = callback;
    return unsubscribe;
  });
  Object.defineProperty(bb, "sdk", { value: { events: { subscribe } } });
  await plugin(bb);
  const threadId = "thread-live";
  try {
    expect(subscribe).toHaveBeenCalledTimes(3);
    await listener?.({ threadId, contextWindowUsage: { usedTokens: null, modelContextWindow: null } });
    expect(await harness.callRpc("watchdog_get", null)).toMatchObject({ snapshots: [] });
    await listener?.({ type: "thread/contextWindowUsage/updated", threadId,
      contextWindowUsage: { usedTokens: 180_000, modelContextWindow: 500_000 } });
    expect(await harness.callRpc("watchdog_get", null)).toMatchObject({
      snapshots: [{ threadId, usedTokens: 180_000, modelContextWindow: 500_000 }],
      summary: { softAlerts: 1 },
    });
  } finally {
    await harness.lifecycle.dispose();
  }
  expect(unsubscribe).toHaveBeenCalledTimes(3);
  await expect(listener?.({ threadId, usedTokens: 200_000, modelContextWindow: 500_000 })).resolves.toBeUndefined();
});

it("opens no attention item when the question resolves while the graph runs are being read", async () => {
  const { bb, harness } = createFakePluginHost();
  type Listener = (event: unknown) => Promise<void>;
  const listeners: Listener[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const callRpc = vi.fn(async ({ method, input }: { method: string; input?: { status?: string } }) => {
    if (method !== "listRuns") return {};
    await gate;
    return input?.status === "running"
      ? { runs: [{ id: "run-1", graphId: "onda-limitada", status: "running", createdAt: 1, nodeRuns: [{ childThreadId: "thread-fish" }] }], nextCursor: null }
      : { runs: [], nextCursor: null };
  });
  Object.defineProperty(bb, "sdk", { value: {
    events: { subscribe: vi.fn((_event: string, callback: Listener) => { listeners.push(callback); return () => undefined; }) },
    plugins: { list: async () => [], callRpc },
  } });
  await plugin(bb);
  try {
    const flat = (status: string) => ({
      threadId: "thread-fish", interactionId: "int-1", status, providerId: "p", providerRequestId: "r",
      payload: { kind: "user_question", questions: [{ id: "q", prompt: "Continue?", multiSelect: false, allowFreeText: true, required: true }] },
    });
    const listener = listeners[0];
    const pending = listener(flat("pending"));
    const resolved = listener(flat("resolved"));
    release();
    await Promise.all([pending, resolved]);
    expect(await harness.callRpc("attention_list", { status: "open" })).toMatchObject({ items: [] });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("round-trips dispatch, compliance and Watchdog RPC outputs through the SDK JSON boundary", async () => {
  vi.stubEnv("BB_ROLE_CATALOG_PATH", sharedCatalogPath);
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    const threadId = "thread-orchestrator";
    const dispatch = { manifest: { ...dispatchManifest, units: dispatchManifest.units.slice(0, 1) }, threadId };
    const call = async <K extends keyof typeof rpcContract>(method: K, input: unknown) => {
      const output = await harness.callRpc(method, input);
      expect(rpcContract[method].output.safeParse(output).success, method).toBe(true);
      return output;
    };
    await call("watchdog_get", null);
    await call("watchdog_update_config", { maxTrackedThreads: 2 });
    const exec = vi.mocked(execFile);
    const mockContext = () => exec.mockImplementationOnce((_bin, argv, options, callback) => {
      expect(argv).toEqual(["thread", "context", threadId, "--json"]);
      expect(options).toEqual({ timeout: 10_000 });
      callback?.(null, JSON.stringify({ usage: { usedTokens: 100, modelContextWindow: 500_000 } }), "");
      return {} as ReturnType<typeof execFile>;
    });
    mockContext();
    expect(await call("watchdog_check", { threadId })).toMatchObject({ usedTokens: 100 });
    expect(await call("watchdog_get", null)).toMatchObject({ summary: { trackedThreads: 1 } });
    await call("watchdog_report_context", { threadId, usedTokens: 180_000, modelContextWindow: 500_000 });
    mockContext();
    const prepared = rpcContract.dispatch_prepare.output.parse(await call("dispatch_prepare", dispatch));
    expect(prepared.ready).toBe(true);
    if (!prepared.ready) throw new Error("Expected a ready dispatch");
    mockContext();
    exec.mockImplementationOnce((_bin, _argv, options, callback) => {
      expect(options).toEqual({ timeout: 30_000 });
      callback?.(null, JSON.stringify({ id: "thread-report" }), "");
      return {} as ReturnType<typeof execFile>;
    });
    expect(await call("dispatch_execute", dispatch)).toMatchObject({ executed: true });
    await call("dispatch_list", null);
    const { lab } = prepared.units[0].reviewers[0];
    await call("dispatch_mark_reviewed", { receiptId: prepared.receiptId, unitId: "report", verdict: "PASS", reviewerLab: lab });
    await call("compliance_record_review", {
      receiptId: prepared.receiptId, unitId: "report", verdict: "PASS", reviewerLab: lab, archiveCompleted: false,
    });
    exec.mockImplementationOnce((_bin, argv, options, callback) => {
      expect(argv).toEqual(["thread", "archive", "thread-report"]);
      expect(options).toEqual({ timeout: 15_000 });
      callback?.(null, "", "");
      return {} as ReturnType<typeof execFile>;
    });
    expect(await call("compliance_archive_receipt", { receiptId: prepared.receiptId }))
      .toMatchObject({ archivedThreadIds: ["thread-report"], archiveWarnings: [] });
    await call("compliance_status", null);
    await call("compliance_audit_child", { threadId: "thread-report", parentThreadId: threadId });
    await call("dispatch_harvest", { taskKey: "EX-42", replayKey: "evt-sdk-roundtrip", status: "done" });
    await call("compliance_clear", null);
  } finally {
    vi.unstubAllEnvs();
    await harness.lifecycle.dispose();
  }
});

it("deduplicates triage and drift findings, localizes alerts and clears only findings", async () => {
  const { service } = setup();
  await service.set_locale({ locale: "pt" });
  const threadId = "thread-outside-dispatch";
  const input = { manifest: { ...dispatchManifest, request: suspendedRequest } };
  for (let n = 0; n < 2; n++) {
    await expect(service.dispatch_prepare(input)).resolves.toMatchObject({ ready: false, blockedBy: "triage-approval" });
    await expect(service.compliance_audit_child({ threadId })).resolves.toMatchObject({ finding: { kind: "untracked-spawn" } });
  }
  await expect(service.dispatch_prepare({ manifest: { ...input.manifest, approvedByOwner: true } }))
    .resolves.toMatchObject({ ready: true });
  expect(await service.compliance_status(null)).toMatchObject({
    summary: { driftFindings: 2, totalReceipts: 1 }, findings: expect.arrayContaining([
      expect.objectContaining({ kind: "triage-approval" }), expect.objectContaining({ kind: "untracked-spawn" }),
    ]),
  });
  expect((await service.attention_list(null)).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ dedupeKey: "compliance:untracked-spawn:thread-outside-dispatch", severity: "high", occurrences: 2 }),
    expect.objectContaining({ kind: "blocker", occurrences: 2 }),
  ]));
  expect((await service.get_overview(null)).alerts).toContainEqual(expect.objectContaining({
    source: "compliance", title: "Thread filha sem registo",
  }));
  expect(await service.compliance_clear(null)).toEqual({ cleared: true });
  expect(await service.compliance_status(null)).toMatchObject({ findings: [], summary: { driftFindings: 0, totalReceipts: 1 } });
});

it("keeps newest distinct snapshots and compacts history when the tracking limit is lowered", async () => {
  const { service } = setup();
  const metrics = { usedTokens: 1_000, modelContextWindow: 500_000 };
  await service.watchdog_update_config({ maxTrackedThreads: 2 });
  for (const [id, day] of [["first", "01"], ["third", "03"], ["second", "02"]]) {
    await service.watchdog_report_context({ ...metrics, threadId: `thread-${id}`, updatedAt: `2026-10-${day}T00:00:00Z` });
  }
  const late = await service.watchdog_report_context({
    ...metrics, threadId: "thread-third", updatedAt: "2026-10-01T00:00:00Z", usedTokens: 390_000,
  });
  expect(late.snapshot).toMatchObject({ usedTokens: 1_000 });
  expect((await service.watchdog_get(null)).snapshots.map(({ threadId }) => threadId)).toEqual(["thread-second", "thread-third"]);
  await service.watchdog_update_config({ maxTrackedThreads: 1 });
  await service.watchdog_update_config({ maxTrackedThreads: 2 });
  expect((await service.watchdog_get(null)).snapshots.map(({ threadId }) => threadId)).toEqual(["thread-third"]);
  expect((await service.compliance_status(null)).findings).toEqual([]);
});

it("bounds receipts by count and findings by both count and encoded KV size", async () => {
  const { kv, service } = setup();
  const store = createHarnessStore(kv);
  expect(await service.dispatch_prepare({ manifest: dispatchManifest })).toMatchObject({ ready: true });
  const [receipt] = await store.getDispatchReceipts();
  await store.setDispatchReceipts(Array.from({ length: 110 }, (_, i) => ({ ...receipt, id: `dispatch-${i}` })));
  const { receipts } = await service.dispatch_list(null);
  expect(receipts).toHaveLength(100);
  expect(receipts[0].id).toBe("dispatch-10");
  expect(receipts.at(-1)?.id).toBe("dispatch-109");

  const { finding } = await service.compliance_audit_child({ threadId: "thread-untracked" });
  if (!finding) throw new Error("Expected the untracked child finding");
  const entries = Array.from({ length: 210 }, (_, i) => ({
    ...finding, id: `finding-${i}`, dedupeKey: `finding-${i}`, timestamp: new Date(i * 1000).toISOString(),
  }));
  await store.setComplianceFindings(entries);
  expect((await service.compliance_status(null)).findings).toHaveLength(200);
  const detail = { en: "é".repeat(2700), pt: "ç".repeat(2700) };
  await store.setComplianceFindings(entries.map((entry) => ({ ...entry, detail })));
  const { findings } = await service.compliance_status(null);
  expect(findings.length).toBeGreaterThan(0);
  expect(findings.length).toBeLessThan(200);
  expect(findings.at(-1)?.id).toBe("finding-209");
  expect(Buffer.byteLength(JSON.stringify(await kv.get("harness:compliance:findings")))).toBeLessThanOrEqual(256 * 1024);
});

it("spawns one Coordinator under the orchestrator and durably reuses it on partial resume", async () => {
  const store = createHarnessStore(memoryKv());
  const spawnThread = vi.fn(async (_argv: string[]) => JSON.stringify({ id: "thread-format" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-coordinator" }))
    .mockImplementationOnce(async () => {
      expect((await store.getDispatchReceipts())[0].coordinatorThreadId).toBe("thread-coordinator");
      return JSON.stringify({ id: "thread-report" });
    })
    .mockRejectedValueOnce(new Error("Unavailable"));
  const service = createHarnessService({ store, spawnThread });
  const manifest = { ...dispatchManifest, coordinator: { enabled: true } };
  expect(await service.dispatch_execute({ manifest, dryRun: true, threadId: "thread-orchestrator", usedTokens: 10, modelContextWindow: 1000 })).toMatchObject({ executed: false });
  expect(spawnThread).not.toHaveBeenCalled();
  const cli = (currentService = service) => runHarnessCli([
    "dispatch", "wave.json", "--execute", "--coordinator", "--thread", "thread-orchestrator",
    "--used-tokens", "10", "--window", "1000",
  ], { service: currentService, fs: { readFile: async () => JSON.stringify(dispatchManifest) } });
  expect(await cli()).toMatchObject({ exitCode: 1, stdout: expect.stringContaining("thread-coordinator") });
  expect(spawnThread.mock.calls[0][0]).toEqual([
    "thread", "spawn", "--provider", "claude-code", "--model", "claude-opus-5-5", "--reasoning-level", "medium",
    "--title", "[EX-42] Coordinator: Implement the report", "--prompt", expect.any(String),
    "--json", "--parent-thread", "thread-orchestrator",
  ]);
  expect(await cli(createHarnessService({ store, spawnThread }))).toMatchObject({ exitCode: 0 });
  expect(spawnThread).toHaveBeenCalledTimes(4);
  for (const [argv] of spawnThread.mock.calls.slice(1)) {
    expect(argv).not.toContain("--parent-self");
    expect(argv).not.toContain("thread-orchestrator");
    expect(argv.slice(argv.indexOf("--parent-thread"), argv.indexOf("--parent-thread") + 2))
      .toEqual(["--parent-thread", "thread-coordinator"]);
  }
  expect(await service.compliance_audit_child({ threadId: "thread-coordinator" })).toMatchObject({ finding: null });
});

it("attaches CLI follow-up units to an existing Coordinator without spawning another", async () => {
  const spawnThread = vi.fn(async (_argv: string[]) => JSON.stringify({ id: "thread-review" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  expect(await runHarnessCli(["dispatch", "wave.json", "--execute", "--coordinator-thread", "thread-existing"], {
    service, fs: { readFile: async () => JSON.stringify({
      ...dispatchManifest, operationKind: "review", units: dispatchManifest.units.slice(0, 1),
      coordinator: { enabled: false, title: "Existing wave" },
    }) },
  })).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("thread-existing") });
  expect(spawnThread).toHaveBeenCalledOnce();
  const argv = spawnThread.mock.calls[0][0];
  expect(argv.slice(argv.indexOf("--parent-thread"), argv.indexOf("--parent-thread") + 2))
    .toEqual(["--parent-thread", "thread-existing"]);
  expect((await service.dispatch_list(null)).receipts[0].coordinatorThreadId).toBe("thread-existing");
});

it("selects an eligible live Coordinator when its policy provider is excluded", async () => {
  const spawnThread = vi.fn(async (_argv: string[]) => JSON.stringify({ id: "thread-child" }));
  const service = createHarnessService({
    store: createHarnessStore(memoryKv()), spawnThread,
    probe: { listPlugins: async () => [], listProviderModels: async () => [
      { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5" },
      { id: "codex/gpt-6.3-astra", provider: "codex", model: "gpt-6.3-astra" },
      { id: "codex/gpt-6.2-sol", provider: "codex", model: "gpt-6.2-sol" },
    ] },
  });
  const result = await service.dispatch_execute({ manifest: {
    ...dispatchManifest, operationKind: "review", coordinator: { title: "Wave follow-up" },
    excludeProviders: ["claude"], units: [{ id: "audit", title: "Audit", kind: "readonly", prompt: "Check docs" }],
  } });
  expect(result).toMatchObject({ executed: true });
  expect(spawnThread.mock.calls[0][0]).toEqual([
    "thread", "spawn", "--provider", "codex", "--model", "gpt-6.3-astra",
    "--title", "Wave follow-up", "--prompt", expect.any(String), "--json", "--parent-self",
  ]);
});

async function archiveFixture() {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const spawnThread = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-report" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-format" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-notes" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-notes" }));
  const archiveThread = vi.fn(async (_id: string) => {});
  const service = createHarnessService({ store, spawnThread, archiveThread });
  const execution = await service.dispatch_execute({ manifest: {
    ...dispatchManifest, coordinator: { threadId: "thread-coordinator" },
    units: [...dispatchManifest.units,
      { id: "notes", title: "Notes", kind: "readonly", prompt: "Check docs." },
      { id: "extra", title: "Extra", kind: "readonly", prompt: "Check examples." }],
  } });
  if (!execution.prepared.ready) throw new Error("Expected dispatch to be ready");
  const { receiptId, units } = execution.prepared;
  const review = (index: number, ...flags: string[]) => runHarnessCli([
    "compliance", "review", receiptId, "--unit", units[index].id, "--verdict", "PASS",
    "--lab", units[index].reviewers[0].lab, "--json", ...flags,
  ], { service });
  return { kv, store, service, receiptId, review, archiveThread };
}

it("archives PASS units and only closes the Coordinator after the last blind review", async () => {
  const { review, archiveThread } = await archiveFixture();
  const first = await review(0);
  expect(first.exitCode).toBe(0);
  expect(JSON.parse(first.stdout!)).toMatchObject({ archivedThreadIds: ["thread-report"], archiveWarnings: [] });
  const last = await review(1);
  expect(last.exitCode).toBe(0);
  expect(JSON.parse(last.stdout!).archivedThreadIds).toEqual(["thread-format", "thread-notes", "thread-coordinator"]);
  expect(archiveThread.mock.calls.flat()).toEqual(["thread-report", "thread-format", "thread-notes", "thread-coordinator"]);
});

it("skips archiving with --no-archive and preserves PASS despite sanitized failures", async () => {
  const { review, archiveThread, store } = await archiveFixture();
  const first = await review(0, "--no-archive");
  expect(first.exitCode).toBe(0);
  expect(JSON.parse(first.stdout!)).toMatchObject({ archivedThreadIds: [], archiveWarnings: [] });
  expect(archiveThread).not.toHaveBeenCalled();
  archiveThread.mockRejectedValueOnce(new Error("Command failed: /private/host/path\nsecret details"));
  const last = await review(1);
  expect(last.exitCode).toBe(0);
  expect(JSON.parse(last.stdout!)).toMatchObject({
    archivedThreadIds: ["thread-report", "thread-notes", "thread-coordinator"], archiveWarnings: [expect.any(String)],
  });
  expect(last.stdout).not.toContain("/private/host/path");
  expect(last.stdout).not.toContain("secret details");
  expect((await store.getDispatchReceipts())[0].units.slice(0, 2).map((unit) => unit.reviewVerdict)).toEqual(["PASS", "PASS"]);
});

it("archives every distinct receipt thread explicitly and reads old KV receipts", async () => {
  const { kv, store, service, receiptId, archiveThread } = await archiveFixture();
  const run = (id: string) => runHarnessCli(["compliance", "archive", id, "--json"], { service });
  const result = await run(receiptId);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({
    receiptId, archivedThreadIds: ["thread-report", "thread-format", "thread-notes", "thread-coordinator"],
    skippedThreadIds: expect.any(Array), archiveWarnings: [],
  });
  expect(archiveThread).toHaveBeenCalledTimes(4);
  expect(await run("absent")).toMatchObject({ exitCode: 1 });
  const [{ coordinatorThreadId, ...legacy }] = await store.getDispatchReceipts();
  expect(coordinatorThreadId).toBe("thread-coordinator");
  await kv.set("harness:dispatch:receipts", [legacy]);
  expect((await service.dispatch_list(null)).receipts[0].coordinatorThreadId).toBeNull();
});

it.each(["", "-option", "padding ", "embedded space", "bad\x7fid", "a".repeat(121)])(
  "rejects unsafe Coordinator and archive thread identifiers (%j)", async (threadId) => {
    const exec = vi.mocked(execFile).mockClear();
    const { service } = setup();
    await expect(archiveBbThread(threadId)).rejects.toThrow();
    await expect(service.dispatch_execute({ manifest: { ...dispatchManifest, coordinator: { threadId } } }))
      .rejects.toThrow();
    expect(exec).not.toHaveBeenCalled();
  },
);

it("archives the superseded build thread on REWORK, keeps the review open and retries only outstanding work", async () => {
  const { service, store, receiptId, review, archiveThread } = await archiveFixture();
  const [receipt] = await store.getDispatchReceipts();
  const [unit] = receipt.units;
  const reviewerLab = unit.authorLab === "openai" ? "anthropic" : "openai";
  await expect(service.compliance_record_review({ receiptId, unitId: unit.id, reviewerLab, verdict: "REWORK" }))
    .resolves.toMatchObject({
      archivedThreadIds: ["thread-report"],
      receipts: [{ archivedThreadIds: ["thread-report"], units: [{ reviewVerdict: "REWORK", reviewCompleted: false }, ...receipt.units.slice(1)] }],
    });
  expect(archiveThread.mock.calls.flat()).toEqual(["thread-report"]);
  await review(0);
  await review(1);
  archiveThread.mockClear();
  const repeated = await review(1);
  expect(JSON.parse(repeated.stdout!).archivedThreadIds).toEqual([]);
  expect(archiveThread).not.toHaveBeenCalled();
});

it.each([
  ["REWORK", ["thread-rev", "thread-report"]],
  ["CHURN", ["thread-rev", "thread-report"]],
] as const)("records %s with a reviewer thread, never duplicating archived IDs", async (verdict, expected) => {
  const { service, store, receiptId, archiveThread } = await archiveFixture();
  const [{ units: [unit] }] = await store.getDispatchReceipts();
  const reviewerLab = unit.authorLab === "openai" ? "anthropic" : "openai";
  const input = { receiptId, unitId: unit.id, reviewerLab, verdict, reviewerThreadId: "thread-rev" };
  const first = await service.compliance_record_review(input);
  expect(first.archivedThreadIds).toEqual(expected);
  expect(first.receipt.units[0]).toMatchObject({ reviewerThreadId: "thread-rev", reviewCompleted: false });
  expect(first.receipt.archivedThreadIds).toEqual(expected);
  const again = await service.compliance_record_review(input);
  expect(again.archivedThreadIds).toEqual([]);
  expect(again.receipt.archivedThreadIds).toEqual(expected);
  expect(archiveThread).toHaveBeenCalledTimes(2);
});

it("honours --keep-superseded and --no-archive on REWORK, still archiving only the reviewer thread when kept", async () => {
  const { store, receiptId, archiveThread } = await archiveFixture();
  const [{ units: [unit] }] = await store.getDispatchReceipts();
  const lab = unit.authorLab === "openai" ? "anthropic" : "openai";
  const service = createHarnessService({ store, archiveThread });
  const run = (...flags: string[]) => runHarnessCli([
    "compliance", "review", receiptId, "--unit", unit.id, "--verdict", "REWORK", "--lab", lab,
    "--reviewer-thread", "thread-rev", "--json", ...flags,
  ], { service });
  expect(JSON.parse((await run("--no-archive")).stdout!)).toMatchObject({ archivedThreadIds: [] });
  expect(archiveThread).not.toHaveBeenCalled();
  expect(JSON.parse((await run("--keep-superseded")).stdout!)).toMatchObject({ archivedThreadIds: ["thread-rev"] });
  expect(archiveThread.mock.calls.flat()).toEqual(["thread-rev"]);
  expect((await store.getDispatchReceipts())[0].units[0].reviewerThreadId).toBe("thread-rev");
});

it("rejects unsafe reviewer thread IDs and keeps PASS reviewer archiving after the last review", async () => {
  const { service, receiptId, review, archiveThread } = await archiveFixture();
  const lab = (await service.dispatch_list(null)).receipts[0].units[0].authorLab === "openai" ? "anthropic" : "openai";
  await expect(service.compliance_record_review({
    receiptId, unitId: "report", verdict: "PASS", reviewerLab: lab, reviewerThreadId: "-bad",
  })).rejects.toThrow();
  expect(archiveThread).not.toHaveBeenCalled();
  await review(0, "--reviewer-thread", "thread-rev-a");
  const last = JSON.parse((await review(1, "--reviewer-thread", "thread-rev-b")).stdout!);
  expect(last.archivedThreadIds).toEqual(["thread-rev-b", "thread-format", "thread-notes", "thread-coordinator"]);
});

it("reads legacy receipts without reviewerThreadId", async () => {
  const { kv, store, service } = await archiveFixture();
  const receipts = await store.getDispatchReceipts();
  await kv.set("harness:dispatch:receipts", receipts.map((receipt) => ({
    ...receipt, units: receipt.units.map(({ reviewerThreadId: _removed, ...unit }) => unit),
  })));
  expect((await service.dispatch_list(null)).receipts[0].units.map((unit) => unit.reviewerThreadId)).toEqual([null, null, null, null]);
});

it("closes receipts without pending reviews and refuses while reviews are pending", async () => {
  const { service, receiptId, review, archiveThread } = await archiveFixture();
  const close = (id: string, ...flags: string[]) => runHarnessCli(["compliance", "close", id, "--json", ...flags], { service });
  const refused = await close(receiptId);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("pending blind review");
  expect(archiveThread).not.toHaveBeenCalled();
  expect((await close("absent")).exitCode).toBe(1);
  await review(0, "--no-archive");
  await review(1, "--no-archive");
  expect(JSON.parse((await close(receiptId, "--no-archive")).stdout!)).toMatchObject({ archivedThreadIds: [] });
  expect(archiveThread).not.toHaveBeenCalled();
  const closed = await close(receiptId);
  expect(closed.exitCode).toBe(0);
  expect(JSON.parse(closed.stdout!).archivedThreadIds).toEqual(["thread-report", "thread-format", "thread-notes", "thread-coordinator"]);
});

it("closes through one serialized RPC so a queued REWORK cannot slip past the pending-review check", async () => {
  const { service, receiptId, review, archiveThread } = await archiveFixture();
  const [{ units }] = (await service.dispatch_list(null)).receipts;
  const lab = units[1].authorLab === "openai" ? "anthropic" : "openai";
  await review(0, "--no-archive");
  await review(1, "--no-archive");
  let release!: () => void;
  archiveThread.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
  // 1) blocks the dispatch queue, 2) a REWORK queues behind it, 3) close queues behind the REWORK.
  const blocker = service.compliance_archive_receipt({ receiptId });
  await vi.waitFor(() => expect(archiveThread).toHaveBeenCalledTimes(1));
  const rework = service.compliance_record_review({
    receiptId, unitId: units[1].id, verdict: "REWORK", reviewerLab: lab, archiveCompleted: false,
  });
  const closing = runHarnessCli(["compliance", "close", receiptId, "--json"], { service });
  release();
  await blocker;
  await rework;
  const closed = await closing;
  expect(closed.exitCode).toBe(1);
  expect(closed.stderr).toContain("pending blind review");
  expect(archiveThread).toHaveBeenCalledTimes(4);
});

it("serializes dispatch_mark_reviewed behind an in-flight close so a REWORK cannot land mid-archive", async () => {
  const { service, store, receiptId, review, archiveThread } = await archiveFixture();
  const [{ units }] = (await service.dispatch_list(null)).receipts;
  const lab = units[1].authorLab === "openai" ? "anthropic" : "openai";
  await review(0, "--no-archive");
  await review(1, "--no-archive");
  let release!: () => void;
  archiveThread.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
  // close passed its pending check and is archiving; a REWORK must queue behind it, not interleave.
  const closing = service.compliance_close_receipt({ receiptId });
  await vi.waitFor(() => expect(archiveThread).toHaveBeenCalledTimes(1));
  const rework = service.dispatch_mark_reviewed({
    receiptId, unitId: units[1].id, verdict: "REWORK", reviewerLab: lab,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const midFlight = (await store.getDispatchReceipts())[0].units[1];
  expect(midFlight.reviewCompleted).toBe(true);
  release();
  await expect(closing).resolves.toMatchObject({ closed: true });
  const { receipt } = await rework;
  expect(receipt.units[1]).toMatchObject({ reviewVerdict: "REWORK", reviewCompleted: false });
  expect(archiveThread).toHaveBeenCalledTimes(4);
});

it("retries earlier builds whose archive failed when the last mandatory PASS lands", async () => {
  const { service, receiptId, review, archiveThread } = await archiveFixture();
  archiveThread.mockRejectedValueOnce(new Error("boom"));
  const first = JSON.parse((await review(0)).stdout!);
  expect(first.archivedThreadIds).toEqual([]);
  expect(first.archiveWarnings).toHaveLength(1);
  archiveThread.mockClear();
  const last = JSON.parse((await review(1)).stdout!);
  expect(last.archivedThreadIds).toEqual(["thread-format", "thread-report", "thread-notes", "thread-coordinator"]);
  expect(last.archiveWarnings).toEqual([]);
  expect((await service.dispatch_list(null)).receipts.find(({ id }) => id === receiptId)!.archivedThreadIds)
    .toEqual(expect.arrayContaining(["thread-report", "thread-format", "thread-notes", "thread-coordinator"]));
});

it("compliance_close_receipt refuses pending reviews atomically and honours archiveCompleted=false", async () => {
  const { service, receiptId, review, archiveThread } = await archiveFixture();
  await expect(service.compliance_close_receipt({ receiptId })).rejects.toThrow(/pending blind review/);
  await expect(service.compliance_close_receipt({ receiptId: "absent" })).rejects.toThrow("not found");
  expect(archiveThread).not.toHaveBeenCalled();
  await review(0, "--no-archive");
  await review(1, "--no-archive");
  await expect(service.compliance_close_receipt({ receiptId, archiveCompleted: false })).resolves.toEqual({
    receiptId, closed: true, archivedThreadIds: [], skippedThreadIds: [], archiveWarnings: [],
  });
  expect(archiveThread).not.toHaveBeenCalled();
  await expect(service.compliance_close_receipt({ receiptId })).resolves.toMatchObject({
    closed: true, archivedThreadIds: ["thread-report", "thread-format", "thread-notes", "thread-coordinator"],
  });
});

async function reviewerRetryFixture() {
  const fixture = await archiveFixture();
  const { service, store, receiptId, archiveThread } = fixture;
  const [{ units }] = await store.getDispatchReceipts();
  const lab = (index: number) => units[index].authorLab === "openai" ? "anthropic" : "openai";
  archiveThread.mockImplementation(async (id: string) => { if (id === "thread-rev-a") throw new Error("boom /secret"); });
  const rework = await service.compliance_record_review({
    receiptId, unitId: units[0].id, verdict: "REWORK", reviewerLab: lab(0), reviewerThreadId: "thread-rev-a",
  });
  expect(rework.archivedThreadIds).toEqual(["thread-report"]);
  expect(rework.archiveWarnings).toHaveLength(1);
  expect(rework.receipt.archivedThreadIds).not.toContain("thread-rev-a");
  return { ...fixture, units, lab };
}

it("keeps every observed reviewer thread on the unit and retries a failed one on the next PASS", async () => {
  const { service, receiptId, units, lab, archiveThread } = await reviewerRetryFixture();
  archiveThread.mockReset();
  archiveThread.mockResolvedValue(undefined);
  const pass = await service.compliance_record_review({
    receiptId, unitId: units[0].id, verdict: "PASS", reviewerLab: lab(0), reviewerThreadId: "thread-rev-b",
  });
  expect(pass.receipt.units[0]).toMatchObject({
    reviewerThreadId: "thread-rev-b", reviewerThreadIds: ["thread-rev-a", "thread-rev-b"],
  });
  expect(pass.archivedThreadIds).toEqual(["thread-rev-b", "thread-rev-a"]);
  expect(pass.receipt.archivedThreadIds).toEqual(expect.arrayContaining(["thread-rev-a", "thread-rev-b"]));
});

it.each(["archive", "close"] as const)("recovers a reviewer thread that failed on REWORK through compliance %s", async (verb) => {
  const { service, receiptId, units, lab, review, archiveThread } = await reviewerRetryFixture();
  archiveThread.mockReset();
  archiveThread.mockResolvedValue(undefined);
  await service.compliance_record_review({
    receiptId, unitId: units[0].id, verdict: "PASS", reviewerLab: lab(0), reviewerThreadId: "thread-rev-b",
    archiveCompleted: false,
  });
  await review(1, "--no-archive");
  const result = await runHarnessCli(["compliance", verb, receiptId, "--json"], { service });
  expect(result.exitCode).toBe(0);
  const out = JSON.parse(result.stdout!);
  expect(out.archivedThreadIds).toContain("thread-rev-a");
  expect(out.archivedThreadIds).toContain("thread-rev-b");
  expect(archiveThread.mock.calls.flat()).toContain("thread-rev-a");
});

it("reads legacy receipts without reviewerThreadIds", async () => {
  const { kv, store, service } = await archiveFixture();
  const receipts = await store.getDispatchReceipts();
  await kv.set("harness:dispatch:receipts", receipts.map((receipt) => ({
    ...receipt, units: receipt.units.map(({ reviewerThreadIds: _removed, ...unit }) => unit),
  })));
  expect((await service.dispatch_list(null)).receipts[0].units.map((unit) => unit.reviewerThreadIds)).toEqual([[], [], [], []]);
});

it("parses only the user's own graphs from the Graph Studio listing", () => {
  const listing = [
    "Your graphs", "  alpha-flow        15 nodes  Alpha flow", "  beta.2  3 nodes", "  (none)", "",
    "Patterns — established flows", "  routing   4 nodes  Routing", "",
  ].join("\n");
  expect(parseGraphStudioGraphs(listing)).toEqual(["alpha-flow", "beta.2"]);
  expect(parseGraphStudioGraphs("Patterns — established flows\n  routing  4 nodes\n")).toEqual([]);
  expect(parseGraphStudioGraphs("")).toEqual([]);
  expect(parseGraphStudioGraphs("Your graphs\n  -bad  1 node\n  ok  1 node")).toEqual(["ok"]);
});

it("reads Graph Studio graphs with execFile and no shell, returning null when unavailable", async () => {
  const exec = vi.mocked(execFile);
  exec.mockClear();
  exec.mockImplementationOnce(((_file: string, _args: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
    callback(null, "Your graphs\n  one  2 nodes\n");
  }) as never);
  await expect(readBbGraphStudioGraphs()).resolves.toEqual(["one"]);
  expect(exec.mock.calls[0][1]).toEqual(["graph-studio", "graphs"]);
  expect(exec.mock.calls[0][2]).toMatchObject({ timeout: 10_000 });
  expect(exec.mock.calls[0][2]).not.toHaveProperty("shell");
  exec.mockImplementationOnce(((_file: string, _args: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
    callback(new Error("unknown command"), "");
  }) as never);
  await expect(readBbGraphStudioGraphs()).resolves.toBeNull();
});

it("shares one Graph Studio read inside the cache window", async () => {
  const read = vi.fn(async () => ["a"]);
  const cached = cacheGraphStudioReader(read, 60_000);
  await Promise.all([cached(), cached()]);
  expect(read).toHaveBeenCalledOnce();
  const failing = cacheGraphStudioReader(async () => { throw new Error("x"); });
  await expect(failing()).resolves.toBeNull();
});

it("shows the Graph Studio integration in status and doctor", async () => {
  const mk = (graphs: string[] | null) => createHarnessService({
    store: createHarnessStore(memoryKv()), listGraphStudioGraphs: async () => graphs,
  });
  expect((await mk(["a", "b"]).diagnostics()).integrations.at(-1))
    .toMatchObject({ id: "graph-studio", status: "connected", detail: "2 custom graphs available" });
  const status = await runHarnessCli(["status"], { service: mk(["a", "b"]) });
  expect(status.stdout).toContain("graph-studio: connected — 2 custom graphs available");
  expect((await runHarnessCli(["status"], { service: mk(null) })).stdout).toContain("graph-studio: optional");
  const overview = await mk(["a"]).get_overview(null);
  expect(overview.integrations.at(-1)).toMatchObject({ id: "graph-studio", status: "connected" });
  expect(overview.alerts).toEqual([]);
});

it("treats rolePolicy model-catalog.json as read-only and refuses mapped team_set_override without mutating bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-role-cat-"));
  const catalogPath = join(dir, "model-catalog.json");
  try {
    const initialCatalog = {
      models: [
        { id: "claude-code/claude-opus-5-5", provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", tiers: ["T3"], reviewerTiers: ["T3"] },
        { id: "codex/gpt-6.2-astra", provider: "codex", model: "gpt-6.2-astra", lab: "openai", roles: ["planner", "reviewer", "integrator"], tiers: [], reviewerTiers: ["T1", "T2", "T3"] },
        { id: "claude-code/claude-sonnet-5-5", provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2", "T3"] },
        { id: "acp-opencode-zai/zai-coding-plan/glm-5.4", provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4", lab: "zai", tiers: ["T2", "T3"], reviewerTiers: ["T1", "T2"] },
        { id: "claude-code/claude-fable-5-2", provider: "claude-code", model: "claude-fable-5-2", lab: "anthropic", tiers: ["T2"], reviewerTiers: ["T2"] },
      ],
      rolePolicy: {
        version: 1,
        coordenador: { template: "claude-code/claude-opus-5-5", suplentes: [], permitidos: ["claude-code/claude-opus-5-5", "acp-opencode-zai/zai-coding-plan/glm-5.4"], raciocinio: "high", override: null },
        integrador: { template: "codex/gpt-6.2-astra", suplentes: [], permitidos: ["codex/gpt-6.2-astra"], raciocinio: "medium", override: null },
        revisor: { template: null, suplentes: [], permitidos: "@revisoresDoGrau", raciocinio: "@perfil", override: null },
        peixe: { template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null },
        triador: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", override: null, prompt: "locais/fluxo/prompts/triador.md" },
        arbitro: { template: "claude-code/claude-sonnet-5-5", suplentes: [], permitidos: ["claude-code/claude-sonnet-5-5"], raciocinio: "medium", override: null, prompt: "locais/fluxo/prompts/arbitro.md" },
      },
    };
    const originalBytes = JSON.stringify(initialCatalog, null, 2) + "\n";
    await writeFile(catalogPath, originalBytes, "utf8");
    const discovered = [
      { id: "acp-opencode-zai/zai-coding-plan/glm-5.4", provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4" },
      { id: "claude-code/claude-fable-5-2", provider: "claude-code", model: "claude-fable-5-2" },
    ];
    const kv = memoryKv();
    const svc = createHarnessService({
      store: createHarnessStore(kv),
      probe: { listPlugins: async () => [], listProviderModels: async () => discovered },
      roleCatalogPath: catalogPath,
    });

    await expect(svc.team_set_override({
      role: "coordinator", modelId: "acp-opencode-zai/zai-coding-plan/glm-5.4",
    })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
    expect(await readFile(catalogPath, "utf8")).toBe(originalBytes);
    expect(await kv.get("harness:team")).toBeUndefined();

    // External update on disk is reflected immediately on the next call without restart.
    const updatedCatalog = {
      ...initialCatalog,
      rolePolicy: {
        ...initialCatalog.rolePolicy,
        coordenador: {
          ...initialCatalog.rolePolicy.coordenador,
          override: { modelo: "claude-code/claude-fable-5-2", origem: "dono", desde: "2026-12-08", task: null },
        },
      },
    };
    const updatedBytes = JSON.stringify(updatedCatalog, null, 2) + "\n";
    await writeFile(catalogPath, updatedBytes, "utf8");
    const team = await svc.team_get(null);
    expect(team.roleOverrides.coordinator).toBe("claude-code/claude-fable-5-2");
    expect(team.catalog).toEqual({ state: "ok", error: null });

    // Resetting via team_set_override is also refused without touching catalog bytes.
    await expect(svc.team_set_override({ role: "coordinator", modelId: null })).rejects.toThrow(/CATALOG_OVERRIDE_READONLY/);
    expect(await readFile(catalogPath, "utf8")).toBe(updatedBytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("deduplicates two concurrent CLI dispatches and survives service restart with unitId -> threadId map", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let allowFinish!: () => void;
  const finishGate = new Promise<void>((resolve) => { allowFinish = resolve; });
  let calls = 0;
  const spawnThread = vi.fn(async (argv: string[]) => {
    calls += 1;
    const title = argv[argv.indexOf("--title") + 1] ?? "";
    if (calls === 1) {
      releaseFirst();
      await finishGate;
    }
    return JSON.stringify({ id: title.includes("report:") ? "thread-report" : "thread-format" });
  });
  const service = createHarnessService({ store, spawnThread });
  const cli = (svc = service, extra: string[] = []) => runHarnessCli(
    ["dispatch", "manifest.json", "--execute", "--json", ...extra],
    {
      service: svc,
      projectId: "project-demo",
      fs: { readFile: async () => JSON.stringify(dispatchManifest) },
    },
  );

  const firstPromise = cli();
  await firstStarted;
  const secondPromise = cli(service, ["--exclude-provider", "openai"]);
  allowFinish();
  const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);

  expect(firstRes.exitCode).toBe(0);
  expect(secondRes.exitCode).toBe(0);
  expect(spawnThread).toHaveBeenCalledTimes(2);
  const firstJson = rpcContract.dispatch_execute.output.parse(JSON.parse(firstRes.stdout!));
  const secondJson = rpcContract.dispatch_execute.output.parse(JSON.parse(secondRes.stdout!));
  expect(firstJson).toMatchObject({
    executed: true,
    status: "executed",
    duplicateDispatch: false,
    unitThreads: { report: "thread-report", format: "thread-format" },
  });
  expect(secondJson).toMatchObject({
    executed: true,
    status: "duplicate-dispatch",
    duplicateDispatch: true,
    idempotencyKey: firstJson.idempotencyKey,
    unitThreads: { report: "thread-report", format: "thread-format" },
  });

  // Simulated restart: fresh service instance reading the same KV store.
  const restarted = createHarnessService({ store: createHarnessStore(kv), spawnThread });
  const afterRestart = await cli(restarted);
  expect(afterRestart.exitCode).toBe(0);
  expect(JSON.parse(afterRestart.stdout!)).toMatchObject({
    status: "duplicate-dispatch",
    duplicateDispatch: true,
    idempotencyKey: firstJson.idempotencyKey,
    unitThreads: { report: "thread-report", format: "thread-format" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(2);
});

it("never expires confirmed live threads after 15 min, while uncertain records expire after 15 min", async () => {
  let currentTime = Date.parse("2026-12-04T00:00:00.000Z");
  const now = () => currentTime;
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const aliveThreads = new Set(["thread-live-1"]);
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-live-1" }));
  const service = createHarnessService({
    store,
    spawnThread,
    now,
    isThreadAlive: async (id) => aliveThreads.has(id),
  });
  const singleManifest = {
    ...dispatchManifest,
    projectId: "project-demo",
    units: dispatchManifest.units.slice(0, 1),
  };

  // Dry-run prepare must never reserve the execution key or block execution.
  expect(await service.dispatch_prepare({ manifest: singleManifest })).toMatchObject({ ready: true });
  expect(await service.dispatch_execute({ manifest: singleManifest, dryRun: true })).toMatchObject({ executed: false });
  expect(spawnThread).not.toHaveBeenCalled();

  const first = await service.dispatch_execute({ manifest: singleManifest });
  expect(first).toMatchObject({
    executed: true,
    status: "executed",
    unitThreads: { report: "thread-live-1" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(1);

  // Advance clock 2 hours (> 15 min): live confirmed thread must NOT expire.
  currentTime += 2 * 60 * 60 * 1000;
  const replay = await service.dispatch_execute({ manifest: singleManifest });
  expect(replay).toMatchObject({
    executed: true,
    status: "duplicate-dispatch",
    duplicateDispatch: true,
    unitThreads: { report: "thread-live-1" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(1);

  // If the confirmed thread dies, dispatch does NOT falsely return the dead thread; it spawns a replacement.
  aliveThreads.delete("thread-live-1");
  aliveThreads.add("thread-live-2");
  spawnThread.mockResolvedValueOnce(JSON.stringify({ id: "thread-live-2" }));
  const respawned = await service.dispatch_execute({ manifest: singleManifest });
  expect(respawned).toMatchObject({
    executed: true,
    status: "executed",
    duplicateDispatch: false,
    unitThreads: { report: "thread-live-2" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(2);

  // Uncertain record blocks within 15 min and expires after 15 min.
  const uncertainManifest = {
    ...dispatchManifest,
    taskKey: "EX-99",
    projectId: "project-demo",
    units: [{ id: "uncertain-u", title: "Uncertain", ownedPaths: ["src/u.ts"], prompt: "Do work" }],
  };
  const uncertainSpawn = vi.fn<(_argv: string[]) => Promise<string>>()
    .mockResolvedValueOnce("not-valid-json")
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-recovered" }));
  const uncertainSvc = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread: uncertainSpawn, now });
  const failed = await uncertainSvc.dispatch_execute({ manifest: uncertainManifest });
  expect(failed).toMatchObject({ executed: false, failures: [{ unitId: "uncertain-u", code: "untracked-spawn" }] });
  expect(uncertainSpawn).toHaveBeenCalledTimes(1);

  currentTime += 10 * 60 * 1000; // 10 min < 15 min: still blocked
  const withinWindow = await uncertainSvc.dispatch_execute({ manifest: uncertainManifest });
  expect(withinWindow).toMatchObject({ executed: false, failures: [{ unitId: "uncertain-u", code: "untracked-spawn" }] });
  expect(uncertainSpawn).toHaveBeenCalledTimes(1);

  currentTime += 6 * 60 * 1000; // 16 min > 15 min: uncertain record expired -> retry allowed
  const recovered = await uncertainSvc.dispatch_execute({ manifest: uncertainManifest });
  expect(recovered).toMatchObject({
    executed: true,
    status: "executed",
    unitThreads: { "uncertain-u": "thread-recovered" },
  });
  expect(uncertainSpawn).toHaveBeenCalledTimes(2);
});

it("resumes partial spawns by unitId across provider change and reversed unit order, and re-dispatches when promptFile content changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-idemp-"));
  const promptFile = join(dir, "unit-prompt.md");
  try {
    await writeFile(promptFile, "Original prompt content v1\n", "utf8");
    const store = createHarnessStore(memoryKv());
    const spawnedProviders: Array<{ unit: string; provider: string }> = [];
    let failSecond = true;
    const spawnThread = vi.fn(async (argv: string[]) => {
      const title = argv[argv.indexOf("--title") + 1] ?? "";
      const provider = argv[argv.indexOf("--provider") + 1] ?? "";
      if (title.includes("format:") && failSecond) {
        failSecond = false;
        throw new Error("Transient provider failure");
      }
      const unit = title.includes("report:") ? "report" : "format";
      spawnedProviders.push({ unit, provider });
      return JSON.stringify({ id: `thread-${unit}-${spawnedProviders.length}` });
    });
    const service = createHarnessService({ store, spawnThread, promptRoots: [dir] });

    // 1) Initial partial spawn: report succeeds, format fails.
    const manifestV1 = {
      taskKey: "EX-70",
      projectId: "project-demo",
      request: "Implement report and format",
      units: [
        { id: "report", title: "Report", ownedPaths: ["src/report.ts"], promptFile },
        { id: "format", title: "Format", ownedPaths: ["src/format.ts"], prompt: "Format output" },
      ],
    };
    const partial = await service.dispatch_execute({ manifest: manifestV1 });
    expect(partial).toMatchObject({
      executed: true,
      status: "partial",
      spawned: [{ unitId: "report", threadId: "thread-report-1" }],
      unitThreads: { report: "thread-report-1" },
      failures: [{ unitId: "format" }],
    });
    const initialProvider = spawnedProviders[0].provider;

    // 2) Retry with DIFFERENT provider AND REVERSED unit order!
    const reversedWithOtherProvider = {
      ...manifestV1,
      excludeProviders: [initialProvider],
      units: [manifestV1.units[1], manifestV1.units[0]],
    };
    const resumed = await service.dispatch_execute({ manifest: reversedWithOtherProvider });
    expect(resumed).toMatchObject({
      executed: true,
      status: "executed",
      idempotencyKey: partial.idempotencyKey,
      unitThreads: { report: "thread-report-1", format: "thread-format-2" },
    });
    // Only format was spawned on retry, with the switched provider, and associated by unitId (not index).
    expect(spawnedProviders).toHaveLength(2);
    expect(spawnedProviders[1].unit).toBe("format");
    expect(spawnedProviders[1].provider).not.toBe(initialProvider);
    expect(resumed.spawned).toEqual([
      { unitId: "format", threadId: "thread-format-2" },
      { unitId: "report", threadId: "thread-report-1" },
    ]);

    // 3) Replay after completion returns duplicate-dispatch.
    const dup = await service.dispatch_execute({ manifest: manifestV1 });
    expect(dup).toMatchObject({
      status: "duplicate-dispatch",
      duplicateDispatch: true,
      unitThreads: { report: "thread-report-1", format: "thread-format-2" },
    });
    expect(spawnThread).toHaveBeenCalledTimes(3); // 1 ok + 1 fail + 1 resumed

    // 4) Modifying the bytes inside the SAME promptFile path changes idempotencyKey and dispatches anew.
    await writeFile(promptFile, "Updated prompt content v2\n", "utf8");
    const updated = await service.dispatch_execute({ manifest: manifestV1 });
    expect(updated).toMatchObject({
      executed: true,
      status: "executed",
      duplicateDispatch: false,
    });
    expect(updated.idempotencyKey).not.toBe(partial.idempotencyKey);
    expect(spawnThread).toHaveBeenCalledTimes(5);

    // Symlink promptFile targeting a sensitive file must be rejected.
    const envTarget = join(dir, ".env");
    const envLink = join(dir, "innocent-prompt.md");
    await writeFile(envTarget, "SECRET=1\n", "utf8");
    await symlink(envTarget, envLink);
    await expect(service.dispatch_execute({
      manifest: {
        ...manifestV1,
        units: [{ id: "report", title: "Report", ownedPaths: ["src/report.ts"], promptFile: envLink }],
      },
    })).rejects.toThrow(/sensitive/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("enforces bidirectional round budget cap 4 across graph and native paths while preserving maxReworkRounds=3", async () => {
  const commentsByTask = new Map<string, Array<{ body: string }>>([
    ["TASK-CROSS", [
      { body: `${ROUND_MARKER}${JSON.stringify({ service: "project-demo", unitId: "u1", visitKey: "graph-v1", runId: "run-1", rerunGen: 0, phase: "executed", roundsUsed: 1 })}` },
      { body: `${ROUND_MARKER}${JSON.stringify({ service: "project-demo", unitId: "u1", visitKey: "graph-v2", runId: "run-1", rerunGen: 0, phase: "executed", roundsUsed: 2 })}` },
    ]],
    ["TASK-NAT", []],
  ]);
  const taskRoundStore = {
    async readComments(taskKey: string) {
      return commentsByTask.get(taskKey) ?? null;
    },
    async addComment(taskKey: string, body: string) {
      const list = commentsByTask.get(taskKey) ?? [];
      list.push({ body });
      commentsByTask.set(taskKey, list);
    },
  };

  let spawnedCount = 0;
  const spawnThread = vi.fn(async () => JSON.stringify({ id: `thread-cross-${++spawnedCount}` }));
  const service = createHarnessService({
    store: createHarnessStore(memoryKv()),
    spawnThread,
    tellThread: async () => {},
    taskRoundStore,
  });

  // Default maxReworkRounds must stay 3 (1 initial + 3 reworks = 4 business visits).
  expect((await service.watchdog_get(null)).config.maxReworkRounds).toBe(3);

  // Direction 1: graph -> native (2 visits already used in graph for u1; native gets R3 and R4 only).
  const crossManifest = (unitId: string, prompt: string, operationKind: "new-wave" | "rework" = "rework") => ({
    taskKey: "TASK-CROSS",
    projectId: "project-demo",
    request: "Continue work from graph",
    operationKind,
    units: [{ id: unitId, title: `Unit ${unitId}`, ownedPaths: [`src/${unitId}.ts`], prompt }],
  });

  // Dry-run prepare must consume 0 visits on the Task.
  expect(await service.dispatch_prepare({ manifest: crossManifest("u1", "Dry run check") })).toMatchObject({ ready: true });
  expect(commentsByTask.get("TASK-CROSS")).toHaveLength(2);

  // Native visit R3 (3/4) and R4 (4/4) succeed and persist onda-rounds-v1 comments.
  expect(await service.dispatch_execute({ manifest: crossManifest("u1", "Fix R3") })).toMatchObject({ executed: true, status: "executed" });
  expect(await service.dispatch_execute({ manifest: crossManifest("u1", "Fix R4") })).toMatchObject({ executed: true, status: "executed" });

  // 5th total visit (both rework and new-wave) for u1 is blocked by rework-churn!
  expect(await service.dispatch_execute({ manifest: crossManifest("u1", "Fix R5") })).toMatchObject({
    executed: false,
    status: "blocked",
    prepared: { ready: false, blockedBy: "rework-churn" },
  });
  expect(await service.dispatch_execute({ manifest: crossManifest("u1", "Restart R5", "new-wave") })).toMatchObject({
    executed: false,
    status: "blocked",
    prepared: { ready: false, blockedBy: "rework-churn" },
  });

  // Independent unit u2 on the same Task and service still has its own budget.
  expect(await service.dispatch_execute({ manifest: crossManifest("u2", "Start u2", "new-wave") })).toMatchObject({
    executed: true,
    status: "executed",
  });

  // Owner-approved rework override remains intact even when blocked by cross-path budget.
  const card = (await service.attention_list(null)).items.find(({ kind, status, taskKey }) =>
    kind === "decision" && status === "open" && taskKey === "TASK-CROSS");
  expect(card).toBeDefined();
  await service.attention_resolve({ id: card!.id, status: "resolved", selectedOption: "c" });
  expect(await service.dispatch_execute({
    manifest: {
      ...crossManifest("u1", "Fix R5"),
      approvalId: card!.id,
      overrideReworkLimit: "Owner authorized one final check",
    },
  })).toMatchObject({
    executed: true,
    prepared: { ready: true, reworkDecision: { action: "overridden" } },
  });

  // Direction 2: native -> graph/cycle (2 native visits written idempotently, readable by lancar-fq/onda/ciclo-artefacto).
  const natManifest = (prompt: string, operationKind: "new-wave" | "rework") => ({
    taskKey: "TASK-NAT",
    projectId: "project-demo",
    request: "Build artifact natively",
    operationKind,
    units: [{ id: "u-art", title: "Artifact", kind: "artifact" as const, prompt }],
  });
  expect(await service.dispatch_execute({ manifest: natManifest("Native visit 1", "new-wave") })).toMatchObject({ executed: true });
  expect(await service.dispatch_execute({ manifest: natManifest("Native visit 2", "rework") })).toMatchObject({ executed: true });
  // Replay of visit 2 must NOT duplicate the Task round comment.
  expect(await service.dispatch_execute({ manifest: natManifest("Native visit 2", "rework") })).toMatchObject({
    status: "duplicate-dispatch",
  });

  const persisted = (commentsByTask.get("TASK-NAT") ?? [])
    .filter(({ body }) => body.startsWith(ROUND_MARKER))
    .map(({ body }) => JSON.parse(body.slice(ROUND_MARKER.length)));
  expect(persisted).toHaveLength(2);
  expect(persisted.map(({ service: svc, unitId, phase, roundsUsed }) => ({ svc, unitId, phase, roundsUsed }))).toEqual([
    { svc: "project-demo", unitId: "u-art", phase: "executed", roundsUsed: 1 },
    { svc: "project-demo", unitId: "u-art", phase: "executed", roundsUsed: 2 },
  ]);
  for (const record of persisted) {
    expect(record.visitKey).toMatch(/^native:[a-f0-9]{64}:u-art$/);
    expect(record.runId).toBeUndefined();
    expect(record.rerunGen).toBeUndefined();
    expect(record.roundsUsed).toBeLessThanOrEqual(4);
  }

  // Manifest-supplied priorRoundsUsed also caps total visits at 4 even without a Task store.
  const noTaskSvc = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread });
  expect(await noTaskSvc.dispatch_execute({
    manifest: { ...crossManifest("u-cap", "Blocked at 4", "new-wave"), priorRoundsUsed: { "u-cap": 4 } },
  })).toMatchObject({ executed: false, prepared: { ready: false, blockedBy: "rework-churn" } });
});

it("reads and appends Task round comments via bb tasks CLI without a shell", async () => {
  const exec = vi.mocked(execFile).mockClear();
  const roundStore = createBbTaskRoundStore();
  expect(await roundStore.readComments("-unsafe")).toBeNull();
  expect(exec).not.toHaveBeenCalled();

  exec.mockImplementationOnce((_bin, argv, options, callback) => {
    expect(argv).toEqual(["tasks", "show", "EX-55", "--json"]);
    expect(options).toEqual({ timeout: 10_000 });
    callback?.(null, JSON.stringify({ task: { key: "EX-55" }, comments: [{ body: `${ROUND_MARKER}{}` }] }), "");
    return {} as ReturnType<typeof execFile>;
  });
  expect(await roundStore.readComments("EX-55")).toEqual([{ body: `${ROUND_MARKER}{}` }]);

  exec.mockImplementationOnce((_bin, argv, options, callback) => {
    expect(argv).toEqual(["tasks", "comment", "EX-55", "--body", "hello", "--json"]);
    expect(options).toEqual({ timeout: 10_000 });
    callback?.(null, JSON.stringify({ ok: true }), "");
    return {} as ReturnType<typeof execFile>;
  });
  await roundStore.addComment("EX-55", "hello");
});

it("records one idempotent T18-compatible native harvest receipt when notified twice before the first bundle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-harvest-"));
  try {
    const store = createHarnessStore(memoryKv());
    const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-never" }));
    const service = createHarnessService({ store, spawnThread });
    const run = (...args: string[]) => runHarnessCli(args, { service, cwd: dir });

    // Missing required flags must fail cleanly.
    expect(await run("dispatch", "harvest", "--task", "EX-404")).toMatchObject({
      exitCode: 1, stderr: expect.stringContaining("--replay-key"),
    });
    expect(await run("dispatch", "harvest", "--replay-key", "evt-1")).toMatchObject({
      exitCode: 1, stderr: expect.stringContaining("--task"),
    });

    // Two notifications for the same pre-bundle native failure (even concurrently) yield ONE receipt.
    const args = [
      "dispatch", "harvest", "--task", "EX-404", "--replay-key", "evt-prebundle-1",
      "--status", "failed", "--reason", "Native failure before first bundle", "--out-dir", dir, "--json",
    ];
    const [firstCli, secondCli] = await Promise.all([run(...args), run(...args)]);
    expect(firstCli.exitCode).toBe(0);
    expect(secondCli.exitCode).toBe(0);
    expect(spawnThread).not.toHaveBeenCalled();

    const first = JSON.parse(firstCli.stdout!);
    const second = JSON.parse(secondCli.stdout!);
    expect([first.deduplicated, second.deduplicated].sort()).toEqual([false, true]);
    expect(second.receipt).toEqual(first.receipt);
    expect(first.receipt).toMatchObject({
      version: 2,
      via: "nativa",
      execId: "evt-prebundle-1",
      taskKey: "EX-404",
      replayKey: "evt-prebundle-1",
      status: "failed",
      preBundle: true,
      receiptId: null,
      unitThreads: {},
      reason: "Native failure before first bundle",
    });

    // Verify exact T18 (medir-convergencia.mjs) readability contract on the persisted file.
    const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    expect(files).toHaveLength(1);
    const onDisk = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
    expect(onDisk).toEqual(first.receipt);
    expect(onDisk.via).toBe("nativa");
    expect(typeof onDisk.execId).toBe("string");
    expect(onDisk.execId.length).toBeGreaterThan(0);
    expect(onDisk.cursor.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(Number.isInteger(onDisk.cursor.total)).toBe(true);
    expect(Number.isInteger(onDisk.cursor.next)).toBe(true);
    expect(onDisk.cursor.total).toBeGreaterThanOrEqual(1);
    expect(onDisk.cursor.next).toBeGreaterThanOrEqual(onDisk.cursor.total);

    // Store also contains exactly one receipt for this replay-key.
    expect(await store.getDispatchHarvests()).toHaveLength(1);

    // Text mode replay reports deduplicated cleanly.
    const textReplay = await run("dispatch", "harvest", "--task", "EX-404", "--replay-key", "evt-prebundle-1", "--out-dir", dir);
    expect(textReplay).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("deduplicated") });

    // A distinct replay-key writes a distinct second receipt.
    const other = await run("dispatch", "harvest", "--task", "EX-404", "--replay-key", "evt-prebundle-2", "--out-dir", dir, "--json");
    expect(other.exitCode).toBe(0);
    expect(JSON.parse(other.stdout!).deduplicated).toBe(false);
    expect(await store.getDispatchHarvests()).toHaveLength(2);
    expect((await readdir(dir)).filter((name) => name.endsWith(".json"))).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps uncertain status after spawn timeout for unit and coordinator, blocking immediate retry while allowing retry after 15 min", async () => {
  let currentTime = Date.parse("2026-12-04T02:00:00.000Z");
  const now = () => currentTime;

  // 1) Unit timeout via injected spawnThread.
  const unitTimeoutError = Object.assign(new Error("Command timed out"), { killed: true, code: "ETIMEDOUT" });
  const unitSpawn = vi.fn<(_argv: string[]) => Promise<string>>()
    .mockRejectedValueOnce(unitTimeoutError)
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-unit-after-window" }));
  const unitStore = createHarnessStore(memoryKv());
  const unitSvc = createHarnessService({ store: unitStore, spawnThread: unitSpawn, now });
  const unitManifest = {
    ...dispatchManifest,
    taskKey: "EX-TO-1",
    projectId: "project-demo",
    units: dispatchManifest.units.slice(0, 1),
  };

  const firstUnit = await unitSvc.dispatch_execute({ manifest: unitManifest });
  expect(firstUnit).toMatchObject({
    executed: false,
    status: "failed",
    failures: [{ unitId: "report", code: "untracked-spawn" }],
  });
  expect(unitSpawn).toHaveBeenCalledTimes(1);

  // Immediate retry MUST be blocked because outcome is uncertain.
  const immediateUnitRetry = await unitSvc.dispatch_execute({ manifest: unitManifest });
  expect(immediateUnitRetry).toMatchObject({
    executed: false,
    status: "failed",
    failures: [{ unitId: "report", code: "untracked-spawn" }],
  });
  expect(unitSpawn).toHaveBeenCalledTimes(1);

  // After 15 min window expires, retry is allowed.
  currentTime += 16 * 60 * 1000;
  const recoveredUnit = await unitSvc.dispatch_execute({ manifest: unitManifest });
  expect(recoveredUnit).toMatchObject({
    executed: true,
    status: "executed",
    unitThreads: { report: "thread-unit-after-window" },
  });
  expect(unitSpawn).toHaveBeenCalledTimes(2);

  // 2) Coordinator timeout via injected spawnThread.
  const coordSpawn = vi.fn<(_argv: string[]) => Promise<string>>()
    .mockRejectedValueOnce(Object.assign(new Error("BB thread spawn timed out."), { killed: true }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-coord-recovered" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-unit-under-coord" }));
  const coordSvc = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread: coordSpawn, now });
  const coordManifest = { ...unitManifest, taskKey: "EX-TO-2", coordinator: { enabled: true } };

  const firstCoord = await coordSvc.dispatch_execute({ manifest: coordManifest });
  expect(firstCoord).toMatchObject({
    executed: false,
    status: "failed",
    failures: [{ unitId: "Coordinator", code: "untracked-spawn" }],
  });
  expect(coordSpawn).toHaveBeenCalledTimes(1);

  const immediateCoordRetry = await coordSvc.dispatch_execute({ manifest: coordManifest });
  expect(immediateCoordRetry).toMatchObject({
    executed: false,
    status: "failed",
    failures: [{ unitId: "Coordinator", code: "untracked-spawn" }],
  });
  expect(coordSpawn).toHaveBeenCalledTimes(1);

  currentTime += 16 * 60 * 1000;
  const recoveredCoord = await coordSvc.dispatch_execute({ manifest: coordManifest });
  expect(recoveredCoord).toMatchObject({
    executed: true,
    status: "executed",
    coordinatorThreadId: "thread-coord-recovered",
    unitThreads: { report: "thread-unit-under-coord" },
  });
  expect(coordSpawn).toHaveBeenCalledTimes(3);

  // 3) Real execFile timeout through plugin RPC preserves uncertain status, while pre-send ENOENT stays retryable.
  vi.stubEnv("BB_ROLE_CATALOG_PATH", sharedCatalogPath);
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    const exec = vi.mocked(execFile).mockClear();
    let spawnExecCalls = 0;
    let mode: "timeout" | "enoent" | "ok" = "timeout";
    exec.mockImplementation(((_bin: string, argv: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (Array.isArray(argv) && argv[0] === "thread" && argv[1] === "spawn") {
        spawnExecCalls += 1;
        if (mode === "timeout") {
          const err = Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM" as const });
          callback(err, "", "");
        } else if (mode === "enoent") {
          const err = Object.assign(new Error("spawn bb ENOENT"), { code: "ENOENT" });
          callback(err, "", "");
        } else {
          callback(null, JSON.stringify({ id: "thread-after-enoent" }), "");
        }
        return {} as ReturnType<typeof execFile>;
      }
      callback(new Error("unavailable"), "", "");
      return {} as ReturnType<typeof execFile>;
    }) as never);
    const timedOut = await harness.callRpc("dispatch_execute", { manifest: { ...unitManifest, taskKey: "EX-TO-3" } });
    expect(timedOut).toMatchObject({
      executed: false,
      failures: [{ unitId: "report", code: "untracked-spawn" }],
    });
    const retry = await harness.callRpc("dispatch_execute", { manifest: { ...unitManifest, taskKey: "EX-TO-3" } });
    expect(retry).toMatchObject({
      executed: false,
      failures: [{ unitId: "report", code: "untracked-spawn" }],
    });
    expect(spawnExecCalls).toBe(1);

    // Pre-send ENOENT failure must stay immediately retryable.
    mode = "enoent";
    const preSendFailed = await harness.callRpc("dispatch_execute", { manifest: { ...unitManifest, taskKey: "EX-TO-4" } });
    expect(preSendFailed).toMatchObject({ executed: false, failures: [{ unitId: "report" }] });
    expect((preSendFailed as { failures?: Array<{ code?: string }> }).failures?.[0]?.code).toBeUndefined();
    mode = "ok";
    const retriedAfterEnoent = await harness.callRpc("dispatch_execute", { manifest: { ...unitManifest, taskKey: "EX-TO-4" } });
    expect(retriedAfterEnoent).toMatchObject({ executed: true, status: "executed", unitThreads: { report: "thread-after-enoent" } });
    expect(spawnExecCalls).toBe(3);
  } finally {
    vi.unstubAllEnvs();
    vi.mocked(execFile).mockReset();
    await harness.lifecycle.dispose();
  }
});

it("retains active idempotency protection across both count-based and byte-based history rotation", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const aliveThreads = new Set(["thread-protected"]);
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-protected" }));
  const service = createHarnessService({
    store,
    spawnThread,
    isThreadAlive: async (id) => aliveThreads.has(id),
  });
  const manifest = {
    ...dispatchManifest,
    taskKey: "EX-ROT-1",
    projectId: "project-demo",
    units: dispatchManifest.units.slice(0, 1),
  };

  const initial = await service.dispatch_execute({ manifest });
  expect(initial).toMatchObject({ executed: true, status: "executed", unitThreads: { report: "thread-protected" } });
  expect(spawnThread).toHaveBeenCalledTimes(1);

  // 1) Count rotation: push > 200 newer idempotency records so the bounded history drops the first key.
  const existing = await store.getDispatchIdempotencyRecords();
  const makeRecord = (index: number, unitCount = 1) => {
    const hex = index.toString(16).padStart(64, "0");
    const ts = new Date(Date.parse("2026-12-04T03:00:00.000Z") + index * 1000).toISOString();
    const unitIds = Array.from({ length: unitCount }, (_, u) => `filler-unit-${index}-${u}-${"x".repeat(30)}`);
    return {
      idempotencyKey: hex,
      receiptId: `dsp-${hex.slice(0, 12)}`,
      projectId: "project-demo",
      taskKey: `EX-FILL-${index}`,
      operationKind: "new-wave" as const,
      unitIds,
      coordinatorThreadId: null,
      coordinatorStatus: "pending" as const,
      coordinatorUpdatedAt: null,
      units: Object.fromEntries(unitIds.map((uid) => [uid, {
        unitId: uid,
        projectId: "project-demo",
        threadId: `thread-fill-${index}`,
        status: "confirmed" as const,
        updatedAt: ts,
      }])),
      createdAt: ts,
      updatedAt: ts,
    };
  };
  await store.setDispatchIdempotencyRecords([
    ...existing,
    ...Array.from({ length: 210 }, (_, i) => makeRecord(i + 1)),
  ]);
  expect((await store.getDispatchIdempotencyRecords()).some((r) => r.idempotencyKey === initial.idempotencyKey)).toBe(false);

  const afterCountRotation = await service.dispatch_execute({ manifest });
  expect(afterCountRotation).toMatchObject({
    executed: true,
    status: "duplicate-dispatch",
    duplicateDispatch: true,
    unitThreads: { report: "thread-protected" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(1);

  // 2) Byte rotation: push large records exceeding KV_VALUE_LIMIT (256 KiB) with < 200 items.
  await store.setDispatchIdempotencyRecords([
    ...Array.from({ length: 120 }, (_, i) => makeRecord(1000 + i, 16)),
  ]);
  expect(Buffer.byteLength(JSON.stringify(await kv.get("harness:dispatch:idempotency")))).toBeLessThanOrEqual(KV_VALUE_LIMIT);
  expect((await store.getDispatchIdempotencyRecords()).some((r) => r.idempotencyKey === initial.idempotencyKey)).toBe(false);

  const afterByteRotation = await service.dispatch_execute({ manifest });
  expect(afterByteRotation).toMatchObject({
    executed: true,
    status: "duplicate-dispatch",
    duplicateDispatch: true,
    unitThreads: { report: "thread-protected" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(1);
});

it("reconciles executed legacy receipts from previous versions by verifiable identity and unitId on first replay after upgrade", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const aliveThreads = new Set(["thread-legacy-report", "thread-legacy-format"]);
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-unexpected-dup" }));

  // Seed an executed legacy receipt directly into KV (no harness:dispatch:idempotency entry exists).
  const baseService = createHarnessService({ store, spawnThread: vi.fn() });
  const manifest = {
    ...dispatchManifest,
    taskKey: "EX-UPGRADE-1",
    projectId: "project-demo",
  };
  const prepared = await baseService.dispatch_prepare({ manifest });
  expect(prepared.ready).toBe(true);
  if (!prepared.ready) return;
  const [rawReceipt] = await store.getDispatchReceipts();
  const receiptHash = legacyDispatchHash(manifest, prepared);
  const legacyReceipt = {
    ...rawReceipt,
    id: `dsp-${receiptHash.slice(0, 12)}`, receiptHash,
    executed: true,
    units: rawReceipt.units.map((u) => ({
      ...u,
      spawnedThreadId: u.id === "report" ? "thread-legacy-report" : "thread-legacy-format",
    })),
  };
  await kv.set("harness:dispatch:receipts", [legacyReceipt]);
  await kv.set("harness:dispatch:idempotency", []);

  const upgraded = createHarnessService({
    store: createHarnessStore(kv),
    spawnThread,
    isThreadAlive: async (id) => aliveThreads.has(id),
  });

  // First replay after upgrade (even with reversed unit order & excluded provider) must NOT duplicate live threads.
  const replay = await upgraded.dispatch_execute({
    manifest: {
      ...manifest,
      excludeProviders: ["openai"],
      units: [manifest.units[1], manifest.units[0]],
    },
  });
  expect(replay).toMatchObject({
    executed: true,
    status: "duplicate-dispatch",
    duplicateDispatch: true,
    prepared: { receiptId: legacyReceipt.id },
    unitThreads: { report: "thread-legacy-report", format: "thread-legacy-format" },
  });
  expect(spawnThread).not.toHaveBeenCalled();
  expect(await upgraded.dispatch_harvest({
    taskKey: manifest.taskKey, replayKey: "evt-legacy-receipt", execId: legacyReceipt.id,
  })).toMatchObject({ receipt: { receiptId: legacyReceipt.id, idempotencyKey: replay.idempotencyKey } });

  // A distinct dispatch with different prompt content after upgrade must NOT falsely match the legacy receipt.
  const kvChangedPrompt = memoryKv();
  await kvChangedPrompt.set("harness:dispatch:receipts", [legacyReceipt]);
  const changedSpawn = vi.fn(async () => JSON.stringify({ id: "thread-distinct-prompt" }));
  const upgradedDistinct = createHarnessService({
    store: createHarnessStore(kvChangedPrompt),
    spawnThread: changedSpawn,
    isThreadAlive: async (id) => aliveThreads.has(id) || id === "thread-distinct-prompt",
  });
  const distinct = await upgradedDistinct.dispatch_execute({
    manifest: {
      ...manifest,
      units: manifest.units.map((u) => ({ ...u, prompt: `${u.prompt} (changed)` })),
    },
  });
  expect(distinct).toMatchObject({ executed: true, status: "executed", duplicateDispatch: false });
  expect(changedSpawn).toHaveBeenCalledTimes(2);

  // Partial legacy receipt (only report live, format missing) resumes only format by unitId.
  const kvPartial = memoryKv();
  const storePartial = createHarnessStore(kvPartial);
  const partialLegacy = {
    ...legacyReceipt,
    executed: true,
    units: rawReceipt.units.map((u) => ({
      ...u,
      spawnedThreadId: u.id === "report" ? "thread-legacy-report" : null,
    })),
  };
  await kvPartial.set("harness:dispatch:receipts", [partialLegacy]);
  const partialSpawn = vi.fn(async () => JSON.stringify({ id: "thread-new-format" }));
  const upgradedPartial = createHarnessService({
    store: storePartial,
    spawnThread: partialSpawn,
    isThreadAlive: async (id) => id === "thread-legacy-report" || id === "thread-new-format",
  });
  const resumed = await upgradedPartial.dispatch_execute({
    manifest: { ...manifest, units: [manifest.units[1], manifest.units[0]] },
  });
  expect(resumed).toMatchObject({
    executed: true,
    status: "executed",
    unitThreads: { report: "thread-legacy-report", format: "thread-new-format" },
  });
  expect(partialSpawn).toHaveBeenCalledTimes(1);
});

it("carries manifest priorRoundsUsed from admission to Task visit confirmation so graph sees 4/4 on return", async () => {
  const comments: Array<{ body: string }> = [];
  const taskRoundStore = {
    async readComments() { return comments; },
    async addComment(_taskKey: string, body: string) { comments.push({ body }); },
  };
  let seq = 0;
  const spawnThread = vi.fn(async () => JSON.stringify({ id: `thread-prior-${++seq}` }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread, taskRoundStore });

  // Graph already used 3 visits (declared via priorRoundsUsed); native takes visit 4/4.
  const manifest = {
    taskKey: "TASK-PRIOR-3",
    projectId: "project-demo",
    request: "Final native visit after 3 graph visits",
    operationKind: "rework" as const,
    priorRoundsUsed: { u1: 3 },
    units: [{ id: "u1", title: "Unit 1", ownedPaths: ["src/u1.ts"], prompt: "Fix after 3 graph rounds" }],
  };
  const fourth = await service.dispatch_execute({ manifest });
  expect(fourth).toMatchObject({ executed: true, status: "executed" });

  // Task comment persisted MUST record roundsUsed: 4 (not 1), so graph and subsequent calls see cap reached.
  const persisted = comments
    .filter(({ body }) => body.startsWith(ROUND_MARKER))
    .map(({ body }) => JSON.parse(body.slice(ROUND_MARKER.length)));
  expect(persisted).toHaveLength(1);
  expect(persisted[0]).toMatchObject({
    service: "project-demo",
    unitId: "u1",
    phase: "executed",
    roundsUsed: 4,
  });

  // Returning to graph or calling native again (even without priorRoundsUsed) must now be blocked at 4/4.
  const fifth = await service.dispatch_execute({
    manifest: {
      taskKey: "TASK-PRIOR-3",
      projectId: "project-demo",
      request: "Attempt 5th visit",
      operationKind: "rework",
      units: [{ id: "u1", title: "Unit 1", ownedPaths: ["src/u1.ts"], prompt: "Should block 5th visit" }],
    },
  });
  expect(fifth).toMatchObject({
    executed: false,
    status: "blocked",
    prepared: { ready: false, blockedBy: "rework-churn" },
  });
});

it("persists unsynced Task visits on transient write failure and reconciles them idempotently after restart", async () => {
  const kv = memoryKv();
  const comments: Array<{ body: string }> = [];
  let failAdd = true;
  const taskRoundStore = {
    async readComments() { return comments; },
    async addComment(_taskKey: string, body: string) {
      if (failAdd) throw new Error("Tasks service transiently unavailable");
      comments.push({ body });
    },
  };
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-sync-1" }));
  const manifest = {
    taskKey: "TASK-SYNC-RETRY",
    projectId: "project-demo",
    request: "Persist native visit across transient Task write failure",
    operationKind: "new-wave" as const,
    units: [{ id: "u1", title: "Unit 1", ownedPaths: ["src/u1.ts"], prompt: "Implement u1" }],
  };

  const firstSvc = createHarnessService({ store: createHarnessStore(kv), spawnThread, taskRoundStore });
  const first = await firstSvc.dispatch_execute({ manifest });
  expect(first).toMatchObject({ executed: true, status: "executed", unitThreads: { u1: "thread-sync-1" } });
  expect(comments).toHaveLength(0);

  // Simulate process restart and recovery of Tasks write endpoint.
  failAdd = false;
  const restartedSvc = createHarnessService({ store: createHarnessStore(kv), spawnThread, taskRoundStore });
  const replay1 = await restartedSvc.dispatch_execute({ manifest });
  expect(replay1).toMatchObject({ status: "duplicate-dispatch", duplicateDispatch: true });
  expect(comments).toHaveLength(1);
  expect(JSON.parse(comments[0].body.slice(ROUND_MARKER.length))).toMatchObject({
    service: "project-demo",
    unitId: "u1",
    phase: "executed",
    roundsUsed: 1,
  });

  // A second replay must be idempotent and not duplicate the Task round comment.
  const replay2 = await restartedSvc.dispatch_execute({ manifest });
  expect(replay2).toMatchObject({ status: "duplicate-dispatch", duplicateDispatch: true });
  expect(comments).toHaveLength(1);
  expect(spawnThread).toHaveBeenCalledTimes(1);
});

it("blocks with a recoverable failure when Tasks is unavailable for a shared-budget task and succeeds once readable", async () => {
  let available = false;
  const comments: Array<{ body: string }> = [];
  const taskRoundStore = {
    async readComments() {
      if (!available) throw new Error("Tasks CLI timeout");
      return comments;
    },
    async addComment(_taskKey: string, body: string) { comments.push({ body }); },
  };
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-after-recovery" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread, taskRoundStore });
  const manifest = {
    taskKey: "TASK-UNAVAIL",
    projectId: "project-demo",
    request: "Work under shared budget",
    operationKind: "rework" as const,
    units: [{ id: "u1", title: "Unit 1", ownedPaths: ["src/u1.ts"], prompt: "Fix bug" }],
  };

  const blockedPrepare = await service.dispatch_prepare({ manifest });
  expect(blockedPrepare).toMatchObject({ ready: false, blockedBy: "budget-unavailable" });

  const blockedExec = await service.dispatch_execute({ manifest });
  expect(blockedExec).toMatchObject({
    executed: false,
    status: "blocked",
    spawned: [],
    prepared: { ready: false, blockedBy: "budget-unavailable" },
  });
  expect(spawnThread).not.toHaveBeenCalled();

  // Recover Tasks readability -> immediate retry succeeds cleanly.
  available = true;
  const recovered = await service.dispatch_execute({ manifest });
  expect(recovered).toMatchObject({
    executed: true,
    status: "executed",
    unitThreads: { u1: "thread-after-recovery" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(1);
});

it("resolves dispatch_harvest by event execution for out-of-order notifications and pre-bundle failure after an earlier execution", async () => {
  const store = createHarnessStore(memoryKv());
  let seq = 0;
  const spawnThread = vi.fn(async () => JSON.stringify({ id: `thread-exec-${++seq}` }));
  const service = createHarnessService({ store, spawnThread });

  const exec1 = await service.dispatch_execute({
    manifest: {
      taskKey: "TASK-HARV-ORDER",
      projectId: "project-demo",
      request: "Execution 1",
      units: [{ id: "u1", title: "Unit 1", ownedPaths: ["src/u1.ts"], prompt: "Exec 1 prompt" }],
    },
  });
  const exec2 = await service.dispatch_execute({
    manifest: {
      taskKey: "TASK-HARV-ORDER",
      projectId: "project-demo",
      request: "Execution 2",
      units: [{ id: "u1", title: "Unit 1", ownedPaths: ["src/u1.ts"], prompt: "Exec 2 prompt" }],
    },
  });
  expect(exec1.prepared.ready && exec2.prepared.ready).toBe(true);
  if (!exec1.prepared.ready || !exec2.prepared.ready) return;

  // Out-of-order: harvest Execution 2 first, then delayed notification for Execution 1.
  const h2 = await service.dispatch_harvest({
    taskKey: "TASK-HARV-ORDER",
    replayKey: "rk-exec2",
    execId: exec2.prepared.receiptId,
    status: "done",
  });
  const h1 = await service.dispatch_harvest({
    taskKey: "TASK-HARV-ORDER",
    replayKey: "rk-exec1",
    execId: exec1.prepared.receiptId,
    status: "failed",
  });
  expect(h2.receipt).toMatchObject({
    execId: exec2.prepared.receiptId,
    receiptId: exec2.prepared.receiptId,
    idempotencyKey: exec2.idempotencyKey,
    preBundle: false,
    unitThreads: { u1: "thread-exec-2" },
  });
  expect(h1.receipt).toMatchObject({
    execId: exec1.prepared.receiptId,
    receiptId: exec1.prepared.receiptId,
    idempotencyKey: exec1.idempotencyKey,
    preBundle: false,
    unitThreads: { u1: "thread-exec-1" },
  });

  // Pre-bundle failure AFTER earlier executions (without matching receipt) must NOT borrow exec2 data!
  const preBundleWithExecId = await service.dispatch_harvest({
    taskKey: "TASK-HARV-ORDER",
    replayKey: "rk-prebundle-explicit",
    execId: "prebundle-run-3",
    status: "failed",
    reason: "Failed before first bundle",
  });
  expect(preBundleWithExecId.receipt).toMatchObject({
    execId: "prebundle-run-3",
    receiptId: null,
    idempotencyKey: null,
    preBundle: true,
    unitThreads: {},
  });

  const preBundleWithoutExecId = await service.dispatch_harvest({
    taskKey: "TASK-HARV-ORDER",
    replayKey: "rk-prebundle-no-execid",
    status: "failed",
    reason: "Failed before dispatch receipt existed",
  });
  expect(preBundleWithoutExecId.receipt).toMatchObject({
    execId: "rk-prebundle-no-execid",
    receiptId: null,
    idempotencyKey: null,
    preBundle: true,
    unitThreads: {},
  });
});

it("does not reuse an archived/dead coordinator on partial resume and spawns a fresh coordinator parent", async () => {
  const store = createHarnessStore(memoryKv());
  const aliveThreads = new Set(["thread-coord-old", "thread-u1-live", "thread-coord-new", "thread-u2-new"]);
  const spawnThread = vi.fn(async (_argv: string[]) => JSON.stringify({ id: "thread-fallback" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-coord-old" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-u1-live" }))
    .mockRejectedValueOnce(new Error("Temporary failure on u2"))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-coord-new" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-u2-new" }));

  const service = createHarnessService({
    store,
    spawnThread,
    isThreadAlive: async (id) => aliveThreads.has(id),
  });
  const manifest = {
    ...dispatchManifest,
    taskKey: "EX-DEAD-COORD",
    projectId: "project-demo",
    coordinator: { enabled: true },
  };

  const partial = await service.dispatch_execute({ manifest });
  expect(partial).toMatchObject({
    executed: true,
    status: "partial",
    coordinatorThreadId: "thread-coord-old",
    unitThreads: { report: "thread-u1-live" },
    failures: [{ unitId: "format" }],
  });

  // Archive / kill the old coordinator before partial resume.
  aliveThreads.delete("thread-coord-old");

  const resumed = await service.dispatch_execute({ manifest });
  expect(resumed).toMatchObject({
    executed: true,
    status: "executed",
    coordinatorThreadId: "thread-coord-new",
    unitThreads: { report: "thread-u1-live", format: "thread-u2-new" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(5);
  const resumedUnitArgv = spawnThread.mock.calls[4][0];
  expect(resumedUnitArgv).not.toContain("thread-coord-old");
  expect(resumedUnitArgv.slice(resumedUnitArgv.indexOf("--parent-thread"), resumedUnitArgv.indexOf("--parent-thread") + 2))
    .toEqual(["--parent-thread", "thread-coord-new"]);
});

it("resolves relative promptFile paths in request context, rejects missing promptFile, and delivers verified file contents to the spawned unit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-rel-prompt-"));
  try {
    const promptsDir = join(dir, "prompts");
    await mkdir(promptsDir, { recursive: true });
    const verifiedText = "Verified relative prompt file instructions #42";
    await writeFile(join(promptsDir, "u1.md"), `${verifiedText}\n`, "utf8");

    const deliveredPrompts: string[] = [];
    const spawnThread = vi.fn(async (argv: string[]) => {
      const file = argv[argv.indexOf("--prompt-file") + 1];
      deliveredPrompts.push(await readFile(file, "utf8"));
      return JSON.stringify({ id: "thread-prompt-ok" });
    });
    const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread, promptRoots: [dir] });

    // Missing promptFile must fail before execution.
    const missingManifest = {
      taskKey: "EX-PROMPT-1",
      projectId: "project-demo",
      request: "Run missing prompt",
      units: [{ id: "u1", title: "U1", ownedPaths: ["src/u1.ts"], promptFile: "prompts/does-not-exist.md" }],
    };
    await expect(service.dispatch_execute({ manifest: missingManifest, cwd: dir })).rejects.toThrow(/promptFile|exist|not found/i);
    await expect(service.dispatch_prepare({ manifest: missingManifest, cwd: dir })).rejects.toThrow(/promptFile|exist|not found/i);
    expect(spawnThread).not.toHaveBeenCalled();

    // Relative promptFile resolved against CLI cwd delivers exact verified bytes to the spawned unit.
    const validManifest = {
      taskKey: "EX-PROMPT-2",
      projectId: "project-demo",
      request: "Run relative prompt",
      units: [{ id: "u1", title: "U1", ownedPaths: ["src/u1.ts"], promptFile: "prompts/u1.md" }],
    };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(validManifest), "utf8");
    const cliResult = await runHarnessCli(["dispatch", "manifest.json", "--execute", "--json"], {
      service,
      cwd: dir,
    });
    expect(cliResult.exitCode).toBe(0);
    expect(spawnThread).toHaveBeenCalledTimes(1);
    expect(deliveredPrompts[0]).toContain(verifiedText);
    expect(deliveredPrompts[0]).not.toContain("Follow the instructions in prompt file:");

    // Relative promptFile located next to a manifest in a subdirectory is also resolved cleanly.
    const subDir = join(dir, "waves");
    await mkdir(subDir, { recursive: true });
    const subText = "Verified manifest-relative prompt instructions #99";
    await writeFile(join(subDir, "sub-unit.md"), `${subText}\n`, "utf8");
    await writeFile(join(subDir, "wave.json"), JSON.stringify({
      taskKey: "EX-PROMPT-3",
      projectId: "project-demo",
      request: "Run manifest-relative prompt",
      units: [{ id: "u1", title: "U1", ownedPaths: ["src/u1.ts"], promptFile: "sub-unit.md" }],
    }), "utf8");
    const subCli = await runHarnessCli(["dispatch", "waves/wave.json", "--execute", "--json"], {
      service,
      cwd: dir,
    });
    expect(subCli.exitCode).toBe(0);
    expect(spawnThread).toHaveBeenCalledTimes(2);
    expect(deliveredPrompts[1]).toContain(subText);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("resumes only the missing unit after its live sibling spends visit four", async () => {
  const comments: Array<{ body: string }> = [];
  const taskRoundStore = {
    async readComments() { return comments; },
    async addComment(_taskKey: string, body: string) { comments.push({ body }); },
  };
  const spawnThread = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-report-four" }))
    .mockRejectedValueOnce(new Error("Provider unavailable"))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-format-resumed" }));
  const service = createHarnessService({ store: createHarnessStore(memoryKv()), spawnThread, taskRoundStore });
  const manifest = { ...dispatchManifest, projectId: "project-demo", priorRoundsUsed: { report: 3 } };
  expect(await service.dispatch_execute({ manifest })).toMatchObject({ status: "partial" });
  expect(JSON.parse(comments[0].body.slice(ROUND_MARKER.length))).toMatchObject({ unitId: "report", roundsUsed: 4 });
  expect(await service.dispatch_execute({ manifest })).toMatchObject({
    status: "executed", unitThreads: { report: "thread-report-four", format: "thread-format-resumed" },
  });
  expect(comments.map(({ body }) => JSON.parse(body.slice(ROUND_MARKER.length)).unitId)).toEqual(["report", "format"]);
  expect(spawnThread).toHaveBeenCalledTimes(3);
});

it("reconciles an executed visit after losing writes immediately following thread confirmation", async () => {
  const kv = memoryKv();
  const set = kv.set.bind(kv);
  let confirmed = false;
  let interrupted = true;
  kv.set = async (key, value) => {
    if (interrupted && confirmed && (key.startsWith("harness:dispatch:pending-visits:") || key === "harness:dispatch:receipts")) {
      throw new Error("Interrupted after saving confirmation");
    }
    await set(key, value);
    if (key.startsWith("harness:dispatch:idempotency:key:") &&
        (value as { units?: Record<string, { status: string }> }).units?.report?.status === "confirmed") {
      confirmed = true;
    }
  };
  const comments: Array<{ body: string }> = [];
  const taskRoundStore = {
    async readComments() { return comments; },
    async addComment(_taskKey: string, body: string) {
      if (interrupted) throw new Error("Interrupted after saving confirmation");
      comments.push({ body });
    },
  };
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-confirmed-before-sync" }));
  const manifest = { ...dispatchManifest, units: dispatchManifest.units.slice(0, 1), priorRoundsUsed: 3 };
  const service = createHarnessService({ store: createHarnessStore(kv), spawnThread, taskRoundStore });
  const first = await service.dispatch_execute({ manifest });
  expect(confirmed).toBe(true);
  expect(comments).toHaveLength(0);

  interrupted = false;
  const restarted = createHarnessService({ store: createHarnessStore(kv), spawnThread, taskRoundStore });
  if (!first.prepared.ready) throw new Error("Expected a ready dispatch");
  expect(await restarted.dispatch_harvest({
    taskKey: manifest.taskKey, replayKey: "evt-after-confirmation", execId: first.prepared.receiptId,
  })).toMatchObject({ receipt: { preBundle: false, unitThreads: { report: "thread-confirmed-before-sync" } } });
  const replay = await restarted.dispatch_execute({ manifest });
  expect(replay).toMatchObject({ status: "duplicate-dispatch" });
  expect(comments).toHaveLength(1);
  expect(JSON.parse(comments[0].body.slice(ROUND_MARKER.length))).toMatchObject({
    visitKey: `native:${replay.idempotencyKey}:report`, roundsUsed: 4, phase: "executed",
  });
  expect(spawnThread).toHaveBeenCalledTimes(1);
  expect((await restarted.dispatch_list(null)).receipts).toEqual([
    expect.objectContaining({ executed: true, units: [expect.objectContaining({ spawnedThreadId: "thread-confirmed-before-sync" })] }),
  ]);
});

it("reports a recoverable failure when the BB thread probe cannot confirm liveness", async () => {
  const exec = vi.mocked(execFile);
  const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-probe-liveness" }));
  const { readBbThreadAlive } = await import("../server");
  const service = createHarnessService({
    store: createHarnessStore(memoryKv()), spawnThread, isThreadAlive: readBbThreadAlive,
  });
  const manifest = { ...dispatchManifest, units: dispatchManifest.units.slice(0, 1) };
  expect(await service.dispatch_execute({ manifest })).toMatchObject({ status: "executed" });
  exec.mockImplementationOnce((_bin, _argv, _options, callback) => {
    callback?.(new Error("Timed out"), "", "");
    return {} as ReturnType<typeof execFile>;
  });
  expect(await service.dispatch_execute({ manifest })).toMatchObject({
    status: "blocked", executed: false, duplicateDispatch: false,
    prepared: { ready: false, blockedBy: "thread-probe-unavailable" },
  });
  exec.mockImplementationOnce((_bin, _argv, _options, callback) => {
    callback?.(null, JSON.stringify({ status: "idle" }), "");
    return {} as ReturnType<typeof execFile>;
  });
  expect(await service.dispatch_execute({ manifest })).toMatchObject({ status: "duplicate-dispatch" });
  expect(spawnThread).toHaveBeenCalledTimes(1);
});

it("requires reconciliation for a live legacy receipt that fingerprints only the prompt file path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-legacy-prompt-"));
  try {
    const promptFile = join(dir, "unit.md");
    const original = Buffer.from("Original synthetic prompt\n");
    await writeFile(promptFile, original);
    const store = createHarnessStore(memoryKv());
    const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-new" }));
    const service = createHarnessService({ store, spawnThread, promptRoots: [dir] });
    const manifest = { ...dispatchManifest, units: [{ ...dispatchManifest.units[0], promptFile }] };
    const prepared = await service.dispatch_prepare({ manifest });
    if (!prepared.ready) throw new Error("Expected a ready dispatch");
    const [receipt] = await store.getDispatchReceipts();
    const seedLegacy = async (promptBytes?: Buffer) => {
      const receiptHash = legacyDispatchHash(manifest, prepared, promptBytes);
      await store.setDispatchReceipts([{
        ...receipt, id: `dsp-${receiptHash.slice(0, 12)}`, receiptHash, executed: true,
        units: receipt.units.map((unit) => ({ ...unit, spawnedThreadId: "thread-visible-legacy" })),
      }]);
    };
    await seedLegacy();
    await writeFile(promptFile, "Updated synthetic prompt\n");
    expect(await service.dispatch_execute({ manifest })).toMatchObject({
      status: "blocked", duplicateDispatch: false, prepared: { blockedBy: "legacy-reconciliation" },
    });
    expect(spawnThread).not.toHaveBeenCalled();
    expect(await store.getDispatchIdempotencyRecords()).toEqual([]);

    await seedLegacy(original);
    await writeFile(promptFile, original);
    expect(await service.dispatch_execute({ manifest })).toMatchObject({
      status: "duplicate-dispatch", unitThreads: { report: "thread-visible-legacy" },
    });
    expect(spawnThread).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("repairs an invalid on-disk harvest and refuses mismatched disk-only replay contents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-invalid-harvest-"));
  try {
    const request = { taskKey: "EX-413", replayKey: "evt-check-disk", outDir: dir, status: "failed" as const };
    const service = createHarnessService({ store: createHarnessStore(memoryKv()) });
    const first = await service.dispatch_harvest(request);
    if (!first.receiptPath) throw new Error("Expected a harvest file");
    const { receiptPath } = first;
    await writeFile(receiptPath, "{partial");
    expect(await service.dispatch_harvest(request)).toMatchObject({ deduplicated: true, receiptPath });
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toEqual(first.receipt);

    const emptyKv = createHarnessService({ store: createHarnessStore(memoryKv()) });
    await writeFile(receiptPath, JSON.stringify({ ...first.receipt, taskKey: "EX-414" }));
    expect(await emptyKv.dispatch_harvest(request)).toMatchObject({
      deduplicated: false, receipt: { taskKey: request.taskKey, replayKey: request.replayKey },
    });
    expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({ taskKey: request.taskKey });

    const diskOnly = createHarnessService({ store: createHarnessStore(memoryKv()) });
    expect(await diskOnly.dispatch_harvest(request)).toMatchObject({ deduplicated: true, receiptPath });
    const fromDisk = JSON.parse(await readFile(receiptPath, "utf8"));
    await writeFile(receiptPath, JSON.stringify({ ...fromDisk, reason: "Altered without updating the checksum" }));
    const diskOnlyAfterCorruption = createHarnessService({ store: createHarnessStore(memoryKv()) });
    expect(await diskOnlyAfterCorruption.dispatch_harvest(request)).toMatchObject({
      deduplicated: false, receipt: { status: "failed", reason: null },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps independent receipt IDs and harvest lookups for distinct logical requests on the same route", async () => {
  const kv = memoryKv();
  const spawnThread = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-receipt-first" }))
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-receipt-second" }));
  const service = createHarnessService({ store: createHarnessStore(kv), spawnThread });
  const manifest = { ...dispatchManifest, units: dispatchManifest.units.slice(0, 1) };
  const first = await service.dispatch_execute({ manifest });
  const second = await service.dispatch_execute({ manifest: { ...manifest, request: "Implement the revised report contract" } });
  if (!first.prepared.ready || !second.prepared.ready) throw new Error("Expected both dispatches to be ready");
  expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
  expect(first.prepared.receiptId).not.toBe(second.prepared.receiptId);

  const restarted = createHarnessService({ store: createHarnessStore(kv), spawnThread });
  for (const [result, replayKey, threadId] of [
    [first, "evt-first-distinct", "thread-receipt-first"],
    [second, "evt-second-distinct", "thread-receipt-second"],
  ] as const) {
    if (!result.prepared.ready) throw new Error("Expected a ready dispatch");
    expect(await restarted.dispatch_harvest({ taskKey: manifest.taskKey, replayKey, execId: result.prepared.receiptId })).toMatchObject({
      receipt: { receiptId: result.prepared.receiptId, idempotencyKey: result.idempotencyKey, unitThreads: { report: threadId } },
    });
  }
  expect(spawnThread).toHaveBeenCalledTimes(2);
});

it("accepts prompt files only inside server-authorized roots and denies sensitive names and escaped targets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-prompt-boundary-"));
  try {
    const root = join(dir, "prompts");
    const outside = join(dir, "prompts-other");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(root, "unit.md"), "Authorized synthetic prompt");
    await writeFile(join(outside, "outside.md"), "Unapproved synthetic prompt");
    await symlink(join(outside, "outside.md"), join(root, "escaped.md"));
    await link(join(outside, "outside.md"), join(root, "linked.md"));
    for (const name of [".credentials.json", "auth.json", "hosts.yml", "id_ecdsa_demo"]) {
      await writeFile(join(root, name), "Synthetic fixture only");
    }
    const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-authorized-prompt" }));
    const store = createHarnessStore(memoryKv());
    const closed = createHarnessService({ store, spawnThread });
    const authorized = createHarnessService({ store, spawnThread, promptRoots: [root] });
    const request = (promptFile: string, cwd = root) => ({
      cwd, manifest: { ...dispatchManifest, units: [{ ...dispatchManifest.units[0], promptFile }] },
    });
    await expect(closed.dispatch_prepare(request("unit.md"))).rejects.toThrow(/authorized/i);
    await expect(authorized.dispatch_execute(request("outside.md", outside))).rejects.toThrow(/authorized/i);
    await expect(authorized.dispatch_prepare(request("../prompts-other/outside.md"))).rejects.toThrow(/authorized/i);
    await expect(authorized.dispatch_execute(request("escaped.md"))).rejects.toThrow(/authorized/i);
    await expect(authorized.dispatch_execute(request("linked.md"))).rejects.toThrow(/authorized/i);
    for (const name of [".credentials.json", "auth.json", "hosts.yml", "id_ecdsa_demo"]) {
      await expect(authorized.dispatch_execute(request(name))).rejects.toThrow(/sensitive/i);
    }
    expect(spawnThread).not.toHaveBeenCalled();
    expect(await authorized.dispatch_execute(request("unit.md"))).toMatchObject({ status: "executed" });
    expect(spawnThread).toHaveBeenCalledTimes(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("marks receipt executed on partial multi-unit resume after a post-confirmation saveReceipt failure", async () => {
  const kv = memoryKv();
  const set = kv.set.bind(kv);
  let confirmedReport = false;
  let failReceiptWrite = true;
  kv.set = async (key, value) => {
    if (failReceiptWrite && confirmedReport && key === "harness:dispatch:receipts") {
      throw new Error("Simulated saveReceipt failure after report confirmation");
    }
    await set(key, value);
    if (key.startsWith("harness:dispatch:idempotency:key:") &&
        (value as { units?: Record<string, { status: string }> }).units?.report?.status === "confirmed") {
      confirmedReport = true;
    }
  };

  const spawnThread = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ id: "thread-report-live" }))
    .mockRejectedValueOnce(new Error("Provider unavailable on first attempt"))
    .mockRejectedValueOnce(new Error("Provider still unavailable on partial resume"));

  const firstService = createHarnessService({ store: createHarnessStore(kv), spawnThread });
  const first = await firstService.dispatch_execute({ manifest: dispatchManifest });
  expect(confirmedReport).toBe(true);
  expect(first.status).toBe("failed");

  // Confirm the persisted receipt was left with executed: false by the simulated saveReceipt failure.
  const [beforeResume] = (await firstService.dispatch_list(null)).receipts;
  expect(beforeResume.executed).toBe(false);

  failReceiptWrite = false;
  const resumedService = createHarnessService({
    store: createHarnessStore(kv),
    spawnThread,
    isThreadAlive: async (id) => id === "thread-report-live",
  });
  const resumed = await resumedService.dispatch_execute({ manifest: dispatchManifest });
  expect(resumed).toMatchObject({
    status: "partial",
    executed: true,
    unitThreads: { report: "thread-report-live" },
  });
  expect(spawnThread).toHaveBeenCalledTimes(3);

  const [afterResume] = (await resumedService.dispatch_list(null)).receipts;
  expect(afterResume).toMatchObject({
    executed: true,
    units: expect.arrayContaining([
      expect.objectContaining({ id: "report", spawnedThreadId: "thread-report-live" }),
    ]),
  });
});

it("confines dispatch_harvest outDir to authorized roots, blocks sensitive paths and rejects escaping or sensitive symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-harvest-boundary-"));
  try {
    const harvestRoot = join(dir, "harvests");
    const promptRoot = join(dir, "prompts");
    const outside = join(dir, "outside");
    const siblingPrefix = join(dir, "harvests-evil");
    const fakeSsh = join(dir, "fake-home", ".ssh");
    const fakeGh = join(dir, "fake-home", ".config", "gh");
    await Promise.all([
      mkdir(harvestRoot, { recursive: true }),
      mkdir(promptRoot, { recursive: true }),
      mkdir(outside, { recursive: true }),
      mkdir(siblingPrefix, { recursive: true }),
      mkdir(fakeSsh, { recursive: true }),
      mkdir(fakeGh, { recursive: true }),
    ]);

    const escapeLink = join(harvestRoot, "escape-link");
    const sshLink = join(harvestRoot, "ssh-link");
    const ghLink = join(harvestRoot, "gh-link");
    const danglingEscape = join(harvestRoot, "dangling-escape");
    const promptEscapeLink = join(promptRoot, "escape-link");
    const standaloneLink = join(dir, "standalone-link");
    await Promise.all([
      symlink(outside, escapeLink),
      symlink(fakeSsh, sshLink),
      symlink(fakeGh, ghLink),
      symlink(join(outside, "does-not-exist"), danglingEscape),
      symlink(outside, promptEscapeLink),
      symlink(outside, standaloneLink),
    ]);

    const service = createHarnessService({
      store: createHarnessStore(memoryKv()),
      harvestDir: harvestRoot,
      promptRoots: [promptRoot],
    });

    // Rejects outDir outside authorized roots (direct, sibling prefix, traversal).
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-outside", outDir: outside, status: "done",
    })).rejects.toThrow(/authorized|root/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-sibling", outDir: siblingPrefix, status: "done",
    })).rejects.toThrow(/authorized|root/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-traversal", outDir: join(harvestRoot, "..", "outside"), status: "done",
    })).rejects.toThrow(/authorized|root/i);

    // Rejects sensitive paths detected by isSensitivePromptPath.
    for (const sensitiveDir of [
      join(homedir(), ".ssh"),
      join(homedir(), ".config", "gh"),
      join(harvestRoot, ".ssh"),
      join(harvestRoot, ".config", "gh"),
    ]) {
      await expect(service.dispatch_harvest({
        taskKey: "EX-72", replayKey: `evt-sens-${sensitiveDir}`, outDir: sensitiveDir, status: "done",
      })).rejects.toThrow(/sensitive/i);
    }

    // Rejects symlinks inside authorized roots that escape or point to sensitive paths.
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-link-escape", outDir: escapeLink, status: "done",
    })).rejects.toThrow(/symlink|symbolic link|authorized/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-link-escape-sub", outDir: join(escapeLink, "nested"), status: "done",
    })).rejects.toThrow(/symlink|symbolic link|authorized/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-link-ssh", outDir: sshLink, status: "done",
    })).rejects.toThrow(/sensitive/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-link-gh", outDir: ghLink, status: "done",
    })).rejects.toThrow(/sensitive/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-link-dangling", outDir: danglingEscape, status: "done",
    })).rejects.toThrow(/symlink|symbolic link/i);
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-prompt-link-escape", outDir: promptEscapeLink, status: "done",
    })).rejects.toThrow(/symlink|symbolic link|authorized/i);

    // Rejects a pre-existing symlink at targetPath itself.
    const symlinkTargetDir = join(harvestRoot, "symlink-file-check");
    await mkdir(symlinkTargetDir, { recursive: true });
    const fileReplayKey = "evt-target-file-symlink";
    const expectedHarvestId = `hrv-${createHash("sha256").update(JSON.stringify(["ex-72", fileReplayKey])).digest("hex").slice(0, 12)}`;
    const victimFile = join(outside, "victim.json");
    await writeFile(victimFile, "{\"untouched\":true}\n");
    await symlink(victimFile, join(symlinkTargetDir, `${expectedHarvestId}.json`));
    await expect(service.dispatch_harvest({
      taskKey: "EX-72", replayKey: fileReplayKey, outDir: symlinkTargetDir, status: "done",
    })).rejects.toThrow(/symlink|symbolic link/i);
    expect(await readFile(victimFile, "utf8")).toBe("{\"untouched\":true}\n");

    // Verify nothing was written to outside, siblingPrefix, fakeSsh or fakeGh.
    expect(await readdir(outside)).toEqual(["victim.json"]);
    expect(await readdir(siblingPrefix)).toEqual([]);
    expect(await readdir(fakeSsh)).toEqual([]);
    expect(await readdir(fakeGh)).toEqual([]);

    // Allows default harvestDir and legitimate subdirectories inside harvestDir and promptRoots.
    const defaultWrite = await service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-default-root", status: "done",
    });
    expect(defaultWrite.receiptPath).toBe(join(harvestRoot, `${defaultWrite.receipt.harvestId}.json`));

    const subHarvestDir = join(harvestRoot, "wave-1", "nested");
    const subHarvestWrite = await service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-sub-harvest", outDir: subHarvestDir, status: "done",
    });
    expect(subHarvestWrite.receiptPath).toBe(join(subHarvestDir, `${subHarvestWrite.receipt.harvestId}.json`));

    const subPromptDir = join(promptRoot, "harvest-out");
    const subPromptWrite = await service.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-sub-prompt", outDir: subPromptDir, status: "done",
    });
    expect(subPromptWrite.receiptPath).toBe(join(subPromptDir, `${subPromptWrite.receipt.harvestId}.json`));

    // Without configured roots (authorizedRoots.length === 0), still enforces sensitive paths + anti-symlink.
    const unrooted = createHarnessService({ store: createHarnessStore(memoryKv()) });
    await expect(unrooted.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-unrooted-ssh", outDir: join(homedir(), ".ssh"), status: "done",
    })).rejects.toThrow(/sensitive/i);
    await expect(unrooted.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-unrooted-gh", outDir: join(homedir(), ".config", "gh"), status: "done",
    })).rejects.toThrow(/sensitive/i);
    await expect(unrooted.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-unrooted-symlink", outDir: standaloneLink, status: "done",
    })).rejects.toThrow(/symlink|symbolic link/i);

    const standaloneOk = join(dir, "standalone-ok");
    const unrootedWrite = await unrooted.dispatch_harvest({
      taskKey: "EX-72", replayKey: "evt-unrooted-ok", outDir: standaloneOk, status: "done",
    });
    expect(unrootedWrite.receiptPath).toBe(join(standaloneOk, `${unrootedWrite.receipt.harvestId}.json`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("hardens dispatch_harvest writeHarvestFile against TOCTOU symlink and dev/ino swaps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-harvest-toctou-"));
  try {
    const harvestRoot = join(dir, "harvests");
    const outside = join(dir, "outside");
    await Promise.all([
      mkdir(harvestRoot, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ]);

    const service = createHarnessService({
      store: createHarnessStore(memoryKv()),
      harvestDir: harvestRoot,
    });

    // (a) Normal atomic write preserves mode 0600 and valid JSON receipt content.
    const normalOut = join(harvestRoot, "atomic-ok");
    const written = await service.dispatch_harvest({
      taskKey: "EX-89", replayKey: "evt-atomic-0600", outDir: normalOut, status: "done",
    });
    expect(written.receiptPath).toBe(join(normalOut, `${written.receipt.harvestId}.json`));
    const writtenStat = await lstat(written.receiptPath!);
    expect(writtenStat.isFile()).toBe(true);
    expect(writtenStat.isSymbolicLink()).toBe(false);
    expect(writtenStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(written.receiptPath!, "utf8"))).toEqual(written.receipt);

    // (b) Fail-closed when targetOutDir is a symlink or contains a symlink segment.
    const dirSymlink = join(harvestRoot, "dir-symlink");
    await symlink(outside, dirSymlink);
    await expect(writeSafeHarvestFile(
      dirSymlink,
      join(dirSymlink, "hrv-symlink-dir.json"),
      [harvestRoot],
      "{\"ok\":true}\n",
    )).rejects.toThrow(/symlink|symbolic link|ELOOP/i);
    await expect(writeSafeHarvestFile(
      join(dirSymlink, "nested"),
      join(dirSymlink, "nested", "hrv-symlink-seg.json"),
      [harvestRoot],
      "{\"ok\":true}\n",
    )).rejects.toThrow(/symlink|symbolic link|ELOOP/i);
    expect(await readdir(outside)).toEqual([]);

    // (c) Fail-closed when pre-existing targetPath is a symlink without following or overwriting target.
    const preTargetDir = join(harvestRoot, "pre-target-symlink");
    await mkdir(preTargetDir, { recursive: true });
    const victimFile = join(outside, "victim-pre.json");
    await writeFile(victimFile, "{\"victim\":true}\n");
    const preTargetPath = join(preTargetDir, "hrv-pre-target.json");
    await symlink(victimFile, preTargetPath);
    await expect(writeSafeHarvestFile(
      preTargetDir,
      preTargetPath,
      [harvestRoot],
      "{\"overwritten\":true}\n",
    )).rejects.toThrow(/symlink|symbolic link/i);
    expect(await readFile(victimFile, "utf8")).toBe("{\"victim\":true}\n");
    expect((await readdir(preTargetDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // (d1) Fail-closed when targetOutDir dev/ino diverges before rename (directory swapped in-flight).
    const swapOutDir = join(harvestRoot, "swap-dir-before-rename");
    const movedOutDir = join(harvestRoot, "swap-dir-moved");
    await mkdir(swapOutDir, { recursive: true });
    const swapTargetPath = join(swapOutDir, "hrv-swap-dir.json");
    await expect(writeSafeHarvestFile(
      swapOutDir,
      swapTargetPath,
      [harvestRoot],
      "{\"swap\":true}\n",
      {
        async beforeRename() {
          await rename(swapOutDir, movedOutDir);
          await mkdir(swapOutDir, { recursive: true });
        },
      },
    )).rejects.toThrow(/directory identity|changed|symlink/i);
    expect(await readdir(swapOutDir)).toEqual([]);
    expect(await readdir(movedOutDir)).toEqual([]);

    // (d5) C1: Temp creation must stay anchored to the validated directory fd even if targetOutDir is swapped to a symlink before open().
    const outsideRace = join(dir, "outside-race");
    await mkdir(outsideRace, { recursive: true });
    const raceTempDir = join(harvestRoot, "race-temp-open-swap");
    const raceTempMoved = join(harvestRoot, "race-temp-open-moved");
    await mkdir(raceTempDir, { recursive: true });
    const raceTempTarget = join(raceTempDir, "hrv-race-temp.json");
    let beforeTempOpenCalled = false;
    let outsideDuringTempWrite: string[] = ["not-observed"];
    await expect(writeSafeHarvestFile(
      raceTempDir,
      raceTempTarget,
      [harvestRoot],
      "{\"anchoredTemp\":true}\n",
      {
        async beforeTempOpen() {
          beforeTempOpenCalled = true;
          await rename(raceTempDir, raceTempMoved);
          await symlink(outsideRace, raceTempDir);
        },
        async beforeRename() {
          outsideDuringTempWrite = await readdir(outsideRace);
        },
      },
    )).rejects.toThrow(/directory identity|changed|symlink/i);
    expect(beforeTempOpenCalled).toBe(true);
    expect(outsideDuringTempWrite).toEqual([]);
    expect(await readdir(outsideRace)).toEqual([]);
    expect(await readdir(raceTempMoved)).toEqual([]);

    // (d6) C1: Rename publication must stay anchored to the validated directory fd even if targetOutDir is swapped right before rename().
    const raceCommitDir = join(harvestRoot, "race-rename-commit-swap");
    const raceCommitMoved = join(harvestRoot, "race-rename-commit-moved");
    await mkdir(raceCommitDir, { recursive: true });
    const raceCommitTarget = join(raceCommitDir, "hrv-race-commit.json");
    let beforeRenameCommitCalled = false;
    await expect(writeSafeHarvestFile(
      raceCommitDir,
      raceCommitTarget,
      [harvestRoot],
      "{\"anchoredCommit\":true}\n",
      {
        async beforeRenameCommit() {
          beforeRenameCommitCalled = true;
          await rename(raceCommitDir, raceCommitMoved);
          await symlink(outsideRace, raceCommitDir);
        },
      },
    )).rejects.toThrow(/directory identity|changed|symlink|diverged|regular file/i);
    expect(beforeRenameCommitCalled).toBe(true);
    expect(await readdir(outsideRace)).toEqual([]);
    expect((await readdir(raceCommitMoved)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // (d2) Fail-closed when targetPath becomes a symlink before rename (without overwriting target).
    const raceLinkDir = join(harvestRoot, "race-link-before-rename");
    await mkdir(raceLinkDir, { recursive: true });
    const raceVictim = join(outside, "victim-race.json");
    await writeFile(raceVictim, "{\"raceVictim\":true}\n");
    const raceTargetPath = join(raceLinkDir, "hrv-race-link.json");
    await expect(writeSafeHarvestFile(
      raceLinkDir,
      raceTargetPath,
      [harvestRoot],
      "{\"pwned\":true}\n",
      {
        async beforeRename() {
          await symlink(raceVictim, raceTargetPath);
        },
      },
    )).rejects.toThrow(/symlink|symbolic link/i);
    expect(await readFile(raceVictim, "utf8")).toBe("{\"raceVictim\":true}\n");
    expect((await readdir(raceLinkDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // (d3) Fail-closed when targetPath dev/ino diverges after rename (destination replaced post-rename).
    const postSwapDir = join(harvestRoot, "post-rename-swap");
    await mkdir(postSwapDir, { recursive: true });
    const postTargetPath = join(postSwapDir, "hrv-post-swap.json");
    await expect(writeSafeHarvestFile(
      postSwapDir,
      postTargetPath,
      [harvestRoot],
      "{\"original\":true}\n",
      {
        async afterRename({ targetPath }) {
          const replacement = join(postSwapDir, "replacement.json");
          await writeFile(replacement, "{\"replaced\":true}\n");
          await rename(replacement, targetPath);
        },
      },
    )).rejects.toThrow(/identity diverged|dev\/ino|after rename/i);

    // (d4) Fail-closed when targetPath becomes a symlink after rename.
    const postLinkDir = join(harvestRoot, "post-rename-symlink");
    await mkdir(postLinkDir, { recursive: true });
    const postLinkTarget = join(postLinkDir, "hrv-post-link.json");
    await expect(writeSafeHarvestFile(
      postLinkDir,
      postLinkTarget,
      [harvestRoot],
      "{\"original\":true}\n",
      {
        async afterRename({ targetPath }) {
          await rm(targetPath, { force: true });
          await symlink(raceVictim, targetPath);
        },
      },
    )).rejects.toThrow(/regular file|symlink|after rename/i);

    // (d7) C1 harvest-write-unanchored-directory: a post-rename identity failure must not leave a receipt published.
    const postRenameFailures: Array<{ name: string; swap: (ctx: { targetPath: string; dirPath: string }) => Promise<void>; pattern: RegExp }> = [
      {
        name: "post-fail-diverged",
        swap: async ({ targetPath, dirPath }) => {
          const replacement = join(dirPath, "replacement.json");
          await writeFile(replacement, "{\"replaced\":true}\n");
          await rename(replacement, targetPath);
        },
        pattern: /identity diverged|after rename/i,
      },
      {
        name: "post-fail-symlink",
        swap: async ({ targetPath }) => {
          await rm(targetPath, { force: true });
          await symlink(raceVictim, targetPath);
        },
        pattern: /regular file|symlink|after rename/i,
      },
    ];
    for (const failure of postRenameFailures) {
      const failDir = join(harvestRoot, failure.name);
      await mkdir(failDir, { recursive: true });
      const failTarget = join(failDir, "hrv-post-fail.json");
      await expect(writeSafeHarvestFile(
        failDir,
        failTarget,
        [harvestRoot],
        "{\"original\":true}\n",
        { async afterRename({ targetPath }) { await failure.swap({ targetPath, dirPath: failDir }); } },
      )).rejects.toThrow(failure.pattern);
      expect(await readdir(failDir)).toEqual([]);
    }
    expect(await readFile(raceVictim, "utf8")).toBe("{\"raceVictim\":true}\n");

    // (d8) Directory swapped to a symlink right after rename: the receipt inside the validated (moved) directory
    // must be withdrawn, and nothing may appear in the outside directory.
    const postDirDir = join(harvestRoot, "post-rename-dir-swap");
    const postDirMoved = join(harvestRoot, "post-rename-dir-moved");
    await mkdir(postDirDir, { recursive: true });
    await expect(writeSafeHarvestFile(
      postDirDir,
      join(postDirDir, "hrv-post-dir.json"),
      [harvestRoot],
      "{\"original\":true}\n",
      {
        async afterRename() {
          await rename(postDirDir, postDirMoved);
          await symlink(outsideRace, postDirDir);
        },
      },
    )).rejects.toThrow(/directory identity|changed|symlink/i);
    expect(await readdir(postDirMoved)).toEqual([]);
    expect(await readdir(outsideRace)).toEqual([]);

    // (d9) Platforms without fd-anchored directory access must refuse to write (fail-closed), creating nothing.
    const platformDir = join(harvestRoot, "unanchored-platform");
    const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const fakePlatform of ["darwin", "win32"]) {
        Object.defineProperty(process, "platform", { ...realPlatform, value: fakePlatform });
        await expect(writeSafeHarvestFile(
          platformDir,
          join(platformDir, "hrv-platform.json"),
          [harvestRoot],
          "{\"ok\":true}\n",
        )).rejects.toThrow(/anchored|platform/i);
      }
    } finally {
      Object.defineProperty(process, "platform", realPlatform);
    }
    await expect(lstat(platformDir)).rejects.toMatchObject({ code: "ENOENT" });

    // Sanity check: direct helper succeeds on clean path and sets mode 0600.
    const cleanDir = join(harvestRoot, "helper-clean");
    const cleanTarget = join(cleanDir, "hrv-clean.json");
    const resultPath = await writeSafeHarvestFile(cleanDir, cleanTarget, [harvestRoot], "{\"clean\":true}\n");
    expect(resultPath).toBe(cleanTarget);
    const cleanStat = await stat(cleanTarget);
    expect(cleanStat.mode & 0o777).toBe(0o600);
    expect(await readFile(cleanTarget, "utf8")).toBe("{\"clean\":true}\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("resolves default roleCatalogPath outside VITEST, returns null under VITEST, and rejects relative paths with invalid_path", async () => {
  // HOME isolado (sem release activa em harness-releases/current): o fallback não depende do anfitrião.
  const isolatedHome = await mkdtemp(join(tmpdir(), "bb-harness-default-home-"));
  try {
    expect(resolveDefaultRoleCatalogPath({}, isolatedHome))
      .toBe(join(isolatedHome, ".agents", "locais", "fluxo", "model-catalog.json"));
  } finally {
    await rm(isolatedHome, { recursive: true, force: true });
  }
  expect(resolveDefaultRoleCatalogPath({ VITEST: "true" })).toBeNull();
  expect(resolveDefaultRoleCatalogPath({ BB_ROLE_CATALOG_PATH: "relative/model-catalog.json" }))
    .toBe("relative/model-catalog.json");

  // Production startup path (VITEST cleared, BB_ROLE_CATALOG_PATH unset) uses join(homedir(), ".agents", ...).
  vi.stubEnv("VITEST", "");
  const fakeHome = await mkdtemp(join(tmpdir(), "bb-harness-fake-home-"));
  const originalHome = process.env.HOME;
  process.env.HOME = fakeHome;
  const originalCatalogEnv = process.env.BB_ROLE_CATALOG_PATH;
  delete process.env.BB_ROLE_CATALOG_PATH;
  const { bb, harness } = createFakePluginHost();
  try {
    await plugin(bb);
    const doctor = await harness.runCli(["doctor", "--json"]);
    expect(doctor.exitCode).toBe(0);
    const parsedDoctor = JSON.parse(doctor.stdout!);
    expect(parsedDoctor.catalog).toEqual({
      state: "missing",
      error: expect.any(String),
      path: join(fakeHome, ".agents", "locais", "fluxo", "model-catalog.json"),
    });
    expect(parsedDoctor.purgedMappedOverrides).toBe(0);
  } finally {
    process.env.HOME = originalHome;
    if (originalCatalogEnv !== undefined) process.env.BB_ROLE_CATALOG_PATH = originalCatalogEnv;
    vi.unstubAllEnvs();
    await harness.lifecycle.dispose();
    await rm(fakeHome, { recursive: true, force: true });
  }

  // Relative path must never be read and fails closed with invalid_path + CATALOG_UNAVAILABLE.
  const relSvc = rawCreateHarnessService({
    store: createHarnessStore(memoryKv()),
    roleCatalogPath: "relative/model-catalog.json",
  });
  expect((await relSvc.diagnostics()).catalog).toEqual({
    state: "invalid_path",
    error: expect.any(String),
    path: "relative/model-catalog.json",
  });
  expect(await relSvc.team_get(null)).toMatchObject({
    roleOverrides: {},
    catalog: { state: "invalid_path", error: expect.any(String) },
  });
  expect(await relSvc.get_overview(null)).toMatchObject({
    catalog: { state: "invalid_path", error: expect.any(String) },
  });
  expect(await relSvc.plan_assign({ content: plan })).toEqual({
    ok: false,
    error: expect.stringMatching(/CATALOG_UNAVAILABLE.*invalid_path/),
  });
  await expect(relSvc.dispatch_prepare({ manifest: dispatchManifest })).rejects.toThrow(/CATALOG_UNAVAILABLE.*invalid_path/);
  await expect(relSvc.dispatch_execute({ manifest: dispatchManifest })).rejects.toThrow(/CATALOG_UNAVAILABLE.*invalid_path/);
});

it("fails closed under VITEST when unconfigured, never falls back to KV, and blocks duplicate dispatch_execute path too", async () => {
  const kv = memoryKv();
  await kv.set("harness:team", {
    activeTemplateId: "balanced",
    roleOverrides: { coordinator: "codex/gpt-6.2-sol", worker: "claude-code/claude-sonnet-5-5" },
  });
  const unconfigured = rawCreateHarnessService({ store: createHarnessStore(kv) });
  expect(await unconfigured.team_get(null)).toMatchObject({
    roleOverrides: {},
    catalog: { state: "unconfigured", error: expect.any(String) },
  });
  expect(await unconfigured.get_overview(null)).toMatchObject({
    catalog: { state: "unconfigured", error: expect.any(String) },
  });
  expect((await unconfigured.diagnostics())).toMatchObject({
    catalog: { state: "unconfigured", error: expect.any(String), path: null },
    purgedMappedOverrides: 2,
  });
  expect(await unconfigured.plan_assign({ content: plan })).toEqual({
    ok: false,
    error: expect.stringMatching(/CATALOG_UNAVAILABLE.*unconfigured/),
  });
  await expect(unconfigured.dispatch_prepare({ manifest: dispatchManifest }))
    .rejects.toThrow(/CATALOG_UNAVAILABLE.*unconfigured/);
  await expect(unconfigured.dispatch_execute({ manifest: dispatchManifest }))
    .rejects.toThrow(/CATALOG_UNAVAILABLE.*unconfigured/);

  // Duplicate dispatch_execute path (server.ts:2697-2703) must also fail closed when catalog breaks before replay.
  await withTempCatalog(buildRoleCatalogDocument(), async (catalogPath) => {
    const dupKv = memoryKv();
    const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-dup-live" }));
    const manifest = { ...dispatchManifest, units: dispatchManifest.units.slice(0, 1) };
    const svc = rawCreateHarnessService({
      store: createHarnessStore(dupKv),
      spawnThread,
      roleCatalogPath: catalogPath,
      isThreadAlive: async (id) => id === "thread-dup-live",
    });
    const first = await svc.dispatch_execute({ manifest });
    expect(first).toMatchObject({ executed: true, status: "executed", unitThreads: { report: "thread-dup-live" } });
    expect(spawnThread).toHaveBeenCalledTimes(1);

    // Corrupt catalog on disk before duplicate replay.
    await writeFile(catalogPath, "{invalid-json", "utf8");
    await expect(svc.dispatch_execute({ manifest })).rejects.toThrow(/CATALOG_UNAVAILABLE.*invalid_json/);
    expect(spawnThread).toHaveBeenCalledTimes(1);

    // Unconfigured service reading the same KV must also refuse duplicate replay.
    const unconfReplay = rawCreateHarnessService({
      store: createHarnessStore(dupKv),
      spawnThread,
      roleCatalogPath: null,
      isThreadAlive: async (id) => id === "thread-dup-live",
    });
    await expect(unconfReplay.dispatch_execute({ manifest })).rejects.toThrow(/CATALOG_UNAVAILABLE.*unconfigured/);
    expect(spawnThread).toHaveBeenCalledTimes(1);
  });
});

it("enforces strict C3-2 catalog validation parity across missing, unreadable, invalid JSON, policy, missing role and provenance cases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bb-harness-c32-parity-"));
  try {
    const makeSvc = (catalogPath: string) => rawCreateHarnessService({
      store: createHarnessStore(memoryKv()),
      roleCatalogPath: catalogPath,
    });
    const expectUnavailable = async (catalogPath: string, expectedState: string) => {
      const svc = makeSvc(catalogPath);
      expect((await svc.diagnostics()).catalog).toMatchObject({ state: expectedState, path: catalogPath });
      expect(await svc.team_get(null)).toMatchObject({ roleOverrides: {}, catalog: { state: expectedState } });
      expect(await svc.get_overview(null)).toMatchObject({ catalog: { state: expectedState } });
      expect(await svc.plan_assign({ content: plan })).toEqual({
        ok: false,
        error: expect.stringContaining(`CATALOG_UNAVAILABLE: ${expectedState}`),
      });
      await expect(svc.dispatch_prepare({ manifest: dispatchManifest }))
        .rejects.toThrow(new RegExp(`CATALOG_UNAVAILABLE: ${expectedState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      await expect(svc.dispatch_execute({ manifest: dispatchManifest }))
        .rejects.toThrow(new RegExp(`CATALOG_UNAVAILABLE: ${expectedState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    };

    // 3) Missing file -> missing; directory path -> unreadable; broken JSON -> invalid_json.
    await expectUnavailable(join(dir, "does-not-exist.json"), "missing");
    await expectUnavailable(dir, "unreadable");
    const brokenJsonPath = join(dir, "broken.json");
    await writeFile(brokenJsonPath, "{not json", "utf8");
    await expectUnavailable(brokenJsonPath, "invalid_json");

    // 4) Catalog without rolePolicy, wrong version, or without models -> invalid_policy.
    const noPolicyPath = join(dir, "no-policy.json");
    await writeFile(noPolicyPath, JSON.stringify({ models: [] }), "utf8");
    await expectUnavailable(noPolicyPath, "invalid_policy");

    const badVersionPath = join(dir, "bad-version.json");
    const badVersionDoc = buildRoleCatalogDocument();
    (badVersionDoc.rolePolicy as { version: number }).version = 2;
    await writeFile(badVersionPath, JSON.stringify(badVersionDoc), "utf8");
    await expectUnavailable(badVersionPath, "invalid_policy");

    const noModelsPath = join(dir, "no-models.json");
    const { models: _omitted, ...withoutModels } = buildRoleCatalogDocument();
    await writeFile(noModelsPath, JSON.stringify(withoutModels), "utf8");
    await expectUnavailable(noModelsPath, "invalid_policy");

    // 5) Direct owner override without task AND with task: null -> accepted (ok); valid task + allowed model -> ok.
    for (const directOverride of [
      { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08" },
      { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08", task: null },
      { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08", task: "EX-250" },
      { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08", task: "H3D-42" },
    ]) {
      const okPath = join(dir, "ok.json");
      await writeFile(okPath, JSON.stringify(buildRoleCatalogDocument({
        coordenador: directOverride,
        integrador: { modelo: "codex/gpt-6.3-astra", origem: "dono", desde: "2026-12-08", task: null },
        peixe: { modelo: "codex/gpt-6.2-sol", origem: "dono", desde: "2026-12-08", task: "EX-250" },
        revisor: { modelo: "codex/gpt-6.3-astra", origem: "dono", desde: "2026-12-08", task: "H3D-42" },
      })), "utf8");
      const svc = makeSvc(okPath);
      expect(await svc.team_get(null)).toMatchObject({
        catalog: { state: "ok", error: null },
        roleOverrides: {
          coordinator: "acp-opencode-zai/zai-coding-plan/glm-5.4",
          integrator: "codex/gpt-6.3-astra",
          worker: "codex/gpt-6.2-sol",
          reviewer: "codex/gpt-6.3-astra",
        },
      });
      expect(await svc.plan_assign({ content: plan })).toMatchObject({ ok: true });
    }

    // 6) Provenance and eligibility violations -> invalid_override_provenance + CATALOG_UNAVAILABLE.
    const invalidCases: Array<[string, Parameters<typeof buildRoleCatalogDocument>[0]]> = [
      ["iso-timestamp-desde", { coordenador: { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08T00:00:00Z", task: null } }],
      ["invalid-calendar-date", { coordenador: { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-02-30", task: null } }],
      ["invalid-task-key", { coordenador: { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08", task: "abc" } }],
      ["invalid-origem-auto", { coordenador: { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "auto", desde: "2026-12-08", task: "EX-250" } }],
      ["missing-provenance", { coordenador: { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4" } }],
      ["peixe-planner-only", { peixe: { modelo: "codex/gpt-6.3-astra", origem: "dono", desde: "2026-12-08", task: null } }],
      ["integrador-no-capability", { integrador: { modelo: "sample/planner-only", origem: "dono", desde: "2026-12-08", task: null } }],
      ["task-model-outside-permitidos", { coordenador: { modelo: "codex/gpt-6.2-sol", origem: "dono", desde: "2026-12-08", task: "EX-250" } }],
      ["task-model-outside-executores-ref", { peixe: { modelo: "codex/gpt-6.3-astra", origem: "dono", desde: "2026-12-08", task: "EX-250" } }],
      ["task-model-missing-from-models", { coordenador: { modelo: "unknown/model-x", origem: "dono", desde: "2026-12-08", task: "EX-250" } }],
    ];
    for (const [name, overridePatch] of invalidCases) {
      const badPath = join(dir, `bad-${name}.json`);
      await writeFile(badPath, JSON.stringify(buildRoleCatalogDocument(overridePatch)), "utf8");
      await expectUnavailable(badPath, "invalid_override_provenance");
    }

    // 7) Omitted mapped role -> role_missing:<papel> + CATALOG_UNAVAILABLE.
    for (const missingPapel of ["revisor", "peixe", "arbitro"] as const) {
      const missingRoleDoc = buildRoleCatalogDocument();
      delete (missingRoleDoc.rolePolicy as Record<string, unknown>)[missingPapel];
      const missingRolePath = join(dir, `missing-${missingPapel}.json`);
      await writeFile(missingRolePath, JSON.stringify(missingRoleDoc), "utf8");
      await expectUnavailable(missingRolePath, `role_missing:${missingPapel}`);
    }

    // 8) Direct owner override parity with harness: surrounding whitespace with "/" is accepted (valid in harness).
    for (const directWsOverride of [
      { modelo: " demo/model ", origem: "dono", desde: "2026-12-08" },
      { modelo: " demo/model ", origem: "dono", desde: "2026-12-08", task: null },
    ]) {
      const wsPath = join(dir, "direct-owner-whitespace.json");
      await writeFile(wsPath, JSON.stringify(buildRoleCatalogDocument({ coordenador: directWsOverride })), "utf8");
      const wsSvc = makeSvc(wsPath);
      expect(await wsSvc.team_get(null)).toMatchObject({
        catalog: { state: "ok", error: null },
        roleOverrides: { coordinator: " demo/model " },
      });
      expect(await wsSvc.plan_assign({ content: plan })).toMatchObject({ ok: true });
      await expect(wsSvc.dispatch_prepare({ manifest: dispatchManifest })).resolves.toMatchObject({ ready: true });
    }
    for (const [name, badModel] of [
      ["direct-owner-blank", "   "],
      ["direct-owner-no-slash", "demo-model"],
    ] as const) {
      const badDirectPath = join(dir, `${name}.json`);
      await writeFile(badDirectPath, JSON.stringify(buildRoleCatalogDocument({
        coordenador: { modelo: badModel, origem: "dono", desde: "2026-12-08" },
      })), "utf8");
      await expectUnavailable(badDirectPath, "invalid_override_provenance");
    }

    // 9) Full rolePolicy & model configuration validation even when override is null (harness parity).
    const invalidPolicyMutations: Array<[string, (doc: ReturnType<typeof buildRoleCatalogDocument>) => void]> = [
      ["empty-permitidos-null-override", (doc) => {
        doc.rolePolicy.coordenador.override = null;
        doc.rolePolicy.coordenador.permitidos = [];
      }],
      ["missing-permitidos", (doc) => {
        delete (doc.rolePolicy.coordenador as Record<string, unknown>).permitidos;
      }],
      ["invalid-permitidos-ref", (doc) => {
        (doc.rolePolicy.revisor as Record<string, unknown>).permitidos = "@unknownRef";
      }],
      ["permitidos-model-outside-catalog", (doc) => {
        doc.rolePolicy.coordenador.permitidos = ["unknown/model-x"];
      }],
      ["missing-template", (doc) => {
        delete (doc.rolePolicy.coordenador as Record<string, unknown>).template;
      }],
      ["template-outside-permitidos", (doc) => {
        doc.rolePolicy.coordenador.template = "codex/gpt-6.2-sol";
      }],
      ["missing-suplentes", (doc) => {
        delete (doc.rolePolicy.coordenador as Record<string, unknown>).suplentes;
      }],
      ["duplicate-suplente", (doc) => {
        doc.rolePolicy.coordenador.suplentes = [
          "acp-opencode-zai/zai-coding-plan/glm-5.4",
          "acp-opencode-zai/zai-coding-plan/glm-5.4",
        ];
      }],
      ["suplente-outside-permitidos", (doc) => {
        doc.rolePolicy.coordenador.suplentes = ["codex/gpt-6.2-sol"];
      }],
      ["invalid-raciocinio", (doc) => {
        doc.rolePolicy.coordenador.raciocinio = "turbo";
      }],
      ["missing-decisor-prompt", (doc) => {
        delete (doc.rolePolicy.triador as Record<string, unknown>).prompt;
      }],
      ["invalid-prompt-traversal", (doc) => {
        doc.rolePolicy.arbitro.prompt = "locais/fluxo/prompts/../secret.md";
      }],
      ["unknown-role-policy-key", (doc) => {
        (doc.rolePolicy as Record<string, unknown>).desconhecido = {
          template: null, suplentes: [], permitidos: "@executoresDoGrau", raciocinio: "@perfil", override: null,
        };
      }],
      ["claude-model-wrong-lab", (doc) => {
        (doc.models[0] as Record<string, unknown>).lab = "openai";
      }],
      ["invalid-classification-status", (doc) => {
        (doc.models[0] as Record<string, unknown>).classificationStatus = "unknown";
      }],
      ["optin-papeis-without-optin-only", (doc) => {
        (doc.models[0] as Record<string, unknown>).optInPapeis = ["coordenador"];
      }],
      ["optin-dispensado-outside-optin-papeis", (doc) => {
        (doc.models[0] as Record<string, unknown>).optInOnly = true;
        (doc.models[0] as Record<string, unknown>).optInPapeis = ["coordenador"];
        (doc.models[0] as Record<string, unknown>).optInDispensadoPapeis = ["peixe"];
      }],
      ["invalid-efficiency-domains", (doc) => {
        (doc.models[0] as Record<string, unknown>).efficiency = { domains: [" "] };
      }],
    ];
    for (const [name, mutate] of invalidPolicyMutations) {
      const doc = buildRoleCatalogDocument();
      mutate(doc);
      const badPolicyPath = join(dir, `bad-policy-${name}.json`);
      await writeFile(badPolicyPath, JSON.stringify(doc), "utf8");
      await expectUnavailable(badPolicyPath, "invalid_policy");
    }

    // 10) Non-object model entries parity with validateClassificationCatalog:
    //     non-null primitives (e.g. "demo/model") and arrays are ignored without invalidating the catalog;
    //     null entries fail with invalid_policy + CATALOG_UNAVAILABLE.
    const primitiveEntryDoc = buildRoleCatalogDocument({
      coordenador: {
        modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4",
        origem: "dono",
        desde: "2026-12-08",
        task: "EX-286",
      },
    });
    (primitiveEntryDoc.models as unknown[]).push("demo/model", "", 0, 42, false, true, ["nested"]);
    const primitiveEntryPath = join(dir, "models-primitive-entries.json");
    await writeFile(primitiveEntryPath, JSON.stringify(primitiveEntryDoc), "utf8");
    const primitiveEntrySvc = makeSvc(primitiveEntryPath);
    expect(await primitiveEntrySvc.team_get(null)).toMatchObject({
      catalog: { state: "ok", error: null },
      roleOverrides: { coordinator: "acp-opencode-zai/zai-coding-plan/glm-5.4" },
    });
    expect(await primitiveEntrySvc.plan_assign({ content: plan })).toMatchObject({ ok: true });
    await expect(primitiveEntrySvc.dispatch_prepare({ manifest: dispatchManifest })).resolves.toMatchObject({ ready: true });

    const nullEntryDoc = buildRoleCatalogDocument();
    (nullEntryDoc.models as unknown[]).push(null);
    const nullEntryPath = join(dir, "models-null-entry.json");
    await writeFile(nullEntryPath, JSON.stringify(nullEntryDoc), "utf8");
    await expectUnavailable(nullEntryPath, "invalid_policy");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("purges legacy mapped role overrides from KV idempotently on startup and reflects external catalog edits without restart", async () => {
  await withTempCatalog(buildRoleCatalogDocument(), async (catalogPath) => {
    const kv = memoryKv();
    await kv.set("harness:team", {
      activeTemplateId: "balanced",
      roleOverrides: { coordinator: "acp-opencode-zai/zai-coding-plan/glm-5.4" },
    });
    const svc = rawCreateHarnessService({
      store: createHarnessStore(kv),
      roleCatalogPath: catalogPath,
    });

    // Startup purge removes legacy coordinator override, is idempotent, and reports count in diagnostics().
    expect(await svc.purgeMappedRoleOverrides()).toBe(1);
    expect(await svc.purgeMappedRoleOverrides()).toBe(0);
    expect(await kv.get("harness:team")).toEqual({
      activeTemplateId: "balanced", roleOverrides: {}, executionPolicy: executionPolicyDefaults, executionPolicyStoredKeys: [], cascadeRevision: 1,
    });
    expect(await svc.diagnostics()).toMatchObject({
      purgedMappedOverrides: 1,
      catalog: { state: "ok", error: null, path: catalogPath },
    });
    expect(await svc.team_get(null)).toMatchObject({
      roleOverrides: {},
      catalog: { state: "ok", error: null },
    });

    // External catalog edit without service restart is reflected immediately on the next call.
    const withOverride = buildRoleCatalogDocument({
      coordenador: { modelo: "acp-opencode-zai/zai-coding-plan/glm-5.4", origem: "dono", desde: "2026-12-08" },
    });
    const bytesWithOverride = JSON.stringify(withOverride, null, 2) + "\n";
    await writeFile(catalogPath, bytesWithOverride, "utf8");
    expect(await svc.team_get(null)).toMatchObject({
      roleOverrides: { coordinator: "acp-opencode-zai/zai-coding-plan/glm-5.4" },
      catalog: { state: "ok", error: null },
    });

    // team_apply_template({ clearOverrides: true }) leaves catalog bytes intact and reports pendingCatalogOverrides.
    const applied = await svc.team_apply_template({ templateId: "quality", clearOverrides: true });
    expect(applied).toMatchObject({
      activeTemplateId: "quality",
      roleOverrides: { coordinator: "acp-opencode-zai/zai-coding-plan/glm-5.4" },
      pendingCatalogOverrides: [{ role: "coordinator", modelId: "acp-opencode-zai/zai-coding-plan/glm-5.4" }],
      catalog: { state: "ok", error: null },
    });
    expect(rpcContract.team_apply_template.output.safeParse(applied).success).toBe(true);
    expect(await readFile(catalogPath, "utf8")).toBe(bytesWithOverride);

    // Also verify plugin(bb) executes the startup purge automatically on initialization.
    vi.stubEnv("BB_ROLE_CATALOG_PATH", catalogPath);
    const { bb, harness } = createFakePluginHost();
    await bb.storage.kv.set("harness:team", {
      activeTemplateId: "economy",
      roleOverrides: { coordinator: "codex/gpt-6.2-sol", worker: "claude-code/claude-sonnet-5-5" },
    });
    try {
      await plugin(bb);
      expect(await bb.storage.kv.get("harness:team")).toEqual({
        activeTemplateId: "economy", roleOverrides: {}, executionPolicy: executionPolicyDefaults, executionPolicyStoredKeys: [], cascadeRevision: 1,
      });
      const doctor = await harness.runCli(["doctor", "--json"]);
      expect(doctor.exitCode).toBe(0);
      expect(JSON.parse(doctor.stdout!)).toMatchObject({
        purgedMappedOverrides: 2,
        catalog: { state: "ok", error: null, path: catalogPath },
      });
    } finally {
      vi.unstubAllEnvs();
      await harness.lifecycle.dispose();
    }
  });
});

// --- W1-P: cascade ON/OFF CRUD and intake policy ---
const cascadeModelIds = {
  sonnet: "claude-code/claude-sonnet-5-5",
  opus: "claude-code/claude-opus-5-5",
  sol: "codex/gpt-6.2-sol",
  glm: "acp-opencode-zai/zai-coding-plan/glm-5.4",
};

it("serves the seed cascades by default without persisting them", async () => {
  const { kv, run, service } = cliFixture([]);
  const team = await service.team_get(null);
  expect(team).toMatchObject({ cascadeVersion: 1, cascadeRevision: 0, cascadeSource: "seed" });
  expect(team.triager).toBe(team.effectivePolicy.triager.id);
  const glm = team.cascades.workerCascade.find(({ modelId }) => modelId === cascadeModelIds.glm);
  expect(glm).toMatchObject({ enabled: false });
  expect(team.cascades.workerCascade[0]).toMatchObject({ modelId: team.templates.find(({ id }) => id === team.activeTemplateId)!.roles.worker, enabled: true });
  expect(await kv.get("harness:team")).toBeUndefined();

  const cli = JSON.parse((await run(["templates"], true)).stdout!);
  expect(cli).toMatchObject({ cascadeVersion: 1, cascadeRevision: 0, cascadeSource: "seed", triager: team.triager });
  expect(cli.executionPolicy).toMatchObject({ intakeBatchSize: 4, intakeMaxWaitMinutes: 5 });
  expect(Object.keys(cli).slice(0, 5)).toEqual(["activeTemplateId", "roleOverrides", "templates", "dualReview", "executionPolicy"]);
  for (const list of Object.values(cli.cascades) as Array<Array<Record<string, unknown>>>) {
    for (const entry of list) expect(Object.keys(entry).sort()).toEqual(["enabled", "modelId"]);
  }
});

it("stores the Director and Planner models and exports their ordered cascades and reviewer substitutes", async () => {
  const { kv, run, service } = cliFixture([]);
  const director = cascadeModelIds.sonnet;
  const planner = "codex/gpt-6.3-astra";
  await service.team_set_override({ role: "director", modelId: director });
  await service.team_set_override({ role: "planner", modelId: planner });

  for (const [list, set] of [
    ["director", director],
    ["planner", `${planner},${director}:off`],
    ["reviewer", planner],
  ]) {
    expect(await run(["templates", "cascade", list, "--set", set], true)).toMatchObject({ exitCode: 0 });
  }

  const readStoredTeam = () => createHarnessStore(kv).getTeam();
  const original = (await readStoredTeam()).cascades!;
  const expectOriginalCascades = async () => {
    const current = (await readStoredTeam()).cascades!;
    for (const list of ["reviewerCascade", "workerCascade", "reserveCascade"] as const) {
      expect(JSON.stringify(current[list])).toBe(JSON.stringify(original[list]));
    }
  };

  const disabled = cascadeModelIds.opus;
  expect(await run(["templates", "cascade", "substitutes", "--set", `${director},${disabled}:off`], true))
    .toMatchObject({ exitCode: 0 });
  const stored = await readStoredTeam();
  expect(stored.roleOverrides).toMatchObject({ director, planner });
  expect(stored.cascades?.reviewerSubstitutes).toEqual([
    { modelId: director, enabled: true }, { modelId: disabled, enabled: false },
  ]);
  await expectOriginalCascades();

  for (const set of [planner, `${planner}:off`]) {
    expect(await run(["templates", "cascade", "substitutes", "--set", set], true)).toMatchObject({
      exitCode: 1, stderr: expect.stringContaining("já está na cascata do revisor"),
    });
    expect(await readStoredTeam()).toEqual(stored);
  }
  const team = rpcContract.team_get.output.parse(await service.team_get(null));
  expect(team.effectivePolicy).toMatchObject({ director: { id: director }, planner: { id: planner } });
  expect(team.roleGuide.map(({ id }) => id)).toEqual(expect.arrayContaining(["director", "planner"]));
  const result = await run(["templates"], true);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({
    roleOverrides: { director, planner },
    cascades: {
      director: [{ modelId: director, enabled: true }],
      planner: [{ modelId: planner, enabled: true }, { modelId: director, enabled: false }],
      reviewerSubstitutes: [director],
    },
  });
  expect(await run(["templates", "cascade", "substitutes", "--set", ""], true)).toMatchObject({ exitCode: 0 });
  await expectOriginalCascades();
  for (const list of ["director", "planner"]) {
    expect(await run(["templates", "cascade", list, "--set", ""], true)).toMatchObject({ exitCode: 0 });
  }
  expect(Object.keys((await createHarnessStore(kv).getTeam()).cascades!).sort())
    .toEqual(["reserveCascade", "reviewerCascade", "workerCascade"]);
});

it("sets and resets cascades with a monotonic revision and optimistic conflict detection", async () => {
  const { kv, service } = cliFixture([]);
  const first = await service.team_set_cascade({
    list: "workerCascade", expectedRevision: 0,
    entries: [{ modelId: cascadeModelIds.sol, enabled: true }, { modelId: cascadeModelIds.glm, enabled: false }],
  });
  expect(first).toMatchObject({ cascadeRevision: 1, cascadeSource: "stored" });
  expect(first.cascades.workerCascade).toEqual([
    { modelId: cascadeModelIds.sol, enabled: true }, { modelId: cascadeModelIds.glm, enabled: false },
  ]);
  // The first save materializes the other two lists from the seed.
  expect(first.cascades.reserveCascade.length).toBeGreaterThan(0);
  expect(first.cascades.reviewerCascade.length).toBeGreaterThan(0);
  expect(await kv.get("harness:team")).toMatchObject({ cascadeRevision: 1, cascades: first.cascades });

  await expect(service.team_set_cascade({ list: "reviewerCascade", entries: [], expectedRevision: 0 }))
    .rejects.toThrow("Cascade revision changed");
  expect((await service.team_get(null))).toMatchObject({ cascadeRevision: 1, cascadeSource: "stored" });
  const second = await service.team_set_cascade({ list: "reviewerCascade", entries: [], expectedRevision: 1 });
  expect(second.cascadeRevision).toBe(2);

  const reset = await service.team_reset_cascades(null);
  expect(reset).toMatchObject({ cascadeRevision: 3, cascadeSource: "seed" });
  expect(await kv.get("harness:team")).not.toHaveProperty("cascades");
  expect(await service.team_get(null)).toMatchObject({ cascadeRevision: 3, cascadeSource: "seed" });
});

it("rejects unknown models and duplicates without saving, and moves worker/reserve overlap atomically", async () => {
  const { kv, service } = cliFixture([]);
  await expect(service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: "nope/missing", enabled: true }] }))
    .rejects.toThrow("Unknown model");
  await expect(service.team_set_cascade({
    list: "workerCascade",
    entries: [{ modelId: cascadeModelIds.sol, enabled: true }, { modelId: cascadeModelIds.sol, enabled: false }],
  })).rejects.toThrow();
  expect(await kv.get("harness:team")).toBeUndefined();

  const initial = (await service.team_get(null)).cascades!;
  const movedId = initial.reserveCascade[0].modelId;
  const movedToWorker = await service.team_set_cascade({
    list: "workerCascade",
    entries: [{ modelId: movedId, enabled: true }],
  });
  expect(movedToWorker.cascades.workerCascade).toEqual([{ modelId: movedId, enabled: true }]);
  expect(movedToWorker.cascades.reserveCascade.some((e) => e.modelId === movedId)).toBe(false);

  const movedBackToReserve = await service.team_set_cascade({
    list: "reserveCascade",
    entries: [{ modelId: movedId, enabled: true }],
  });
  expect(movedBackToReserve.cascades.reserveCascade).toEqual([{ modelId: movedId, enabled: true }]);
  expect(movedBackToReserve.cascades.workerCascade.some((e) => e.modelId === movedId)).toBe(false);
});

it("team_get returns full models (including dynamic) and filtered cascadeSelectableModels without orchestrator aliases or disabled routes", async () => {
  await withTempCatalog(buildRoleCatalogDocument({}, [
    { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: ["T1"], disabled: true },
    { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon", lab: "google", tiers: ["T2"], reviewerTiers: ["T2"] },
  ]), async (catalogPath) => {
    const service = rawCreateHarnessService({
      store: createHarnessStore(memoryKv()),
      roleCatalogPath: catalogPath,
      probe: {
        listPlugins: async () => [],
        listProviderModels: async () => [
          { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon" },
          { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon" },
          { id: "acp-dynamic/custom-coder", provider: "acp-dynamic", model: "custom-coder" },
          { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna" },
        ],
      },
    });
    const team = await service.team_get(null);
    const allIds = team.models.map((m) => m.id);
    const selectableIds = (team.cascadeSelectableModels ?? []).map((m) => m.id);
    expect(allIds).toContain("acp-dynamic/custom-coder");
    expect(allIds).toContain("codex/gpt-6-luna");
    expect(allIds).toContain("acp-antigravity/gemini-pro-orchestrator-neon");
    expect(selectableIds).toContain("acp-antigravity/gemini-4-neon");
    expect(selectableIds).not.toContain("codex/gpt-6-luna");
    expect(selectableIds).not.toContain("acp-antigravity/gemini-pro-orchestrator-neon");
    expect(selectableIds).not.toContain("acp-dynamic/custom-coder");
  });
});

it("templates --json exports cascadeModels metadata including owner-selected dynamic coding models", async () => {
  await withTempCatalog(buildRoleCatalogDocument({}, [
    { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: ["T1"], disabled: true },
  ]), async (catalogPath) => {
    const service = rawCreateHarnessService({
      store: createHarnessStore(memoryKv()),
      roleCatalogPath: catalogPath,
      probe: {
        listPlugins: async () => [],
        listProviderModels: async () => [
          { id: "codex/gpt-6.3-sol", provider: "codex", model: "gpt-6.3-sol", label: "GPT 6.3 Sol" },
          { id: "acp-antigravity/gemini-4-carbon", provider: "acp-antigravity", model: "gemini-4-carbon", label: "Gemini 4 Carbon" },
          { id: "claude-code/opus", provider: "claude-code", model: "opus" },
          { id: "claude-code/claude-fable-5-1[1m]", provider: "claude-code", model: "claude-fable-5-1[1m]" },
        ],
      },
    });
    await service.team_set_cascade({
      list: "workerCascade",
      entries: [
        { modelId: "codex/gpt-6.3-sol", enabled: true },
        { modelId: "acp-antigravity/gemini-4-carbon", enabled: true },
      ],
    });
    const out = await runHarnessCli(["templates", "--json"], { service });
    expect(out.exitCode).toBe(0);
    const parsed = JSON.parse(out.stdout!);
    expect(Array.isArray(parsed.cascadeModels)).toBe(true);
    const sol = parsed.cascadeModels.find((m: { id: string }) => m.id === "codex/gpt-6.3-sol");
    expect(sol).toEqual({
      id: "codex/gpt-6.3-sol",
      provider: "codex",
      model: "gpt-6.3-sol",
      lab: "openai",
      label: "GPT 6.3 Sol",
      tiers: ["T1", "T2", "T3"],
      reviewerTiers: ["T1", "T2", "T3"],
      dynamic: true,
    });
    const carbon = parsed.cascadeModels.find((m: { id: string }) => m.id === "acp-antigravity/gemini-4-carbon");
    expect(carbon).toMatchObject({
      id: "acp-antigravity/gemini-4-carbon",
      provider: "acp-antigravity",
      model: "gemini-4-carbon",
      lab: "google",
      dynamic: true,
    });
    // Deduplicated: no duplicate IDs in cascadeModels
    const ids = parsed.cascadeModels.map((m: { id: string }) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

it("keeps cascades across template changes and policy saves, and migrates old records to intake defaults", async () => {
  const { kv, service } = cliFixture([]);
  await kv.set("harness:team", { activeTemplateId: "quality", executionPolicy: { maxSlots: 12 } });
  expect((await service.team_get(null)).executionPolicy).toMatchObject({ maxSlots: 12, intakeBatchSize: 4, intakeMaxWaitMinutes: 5 });
  const saved = await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: cascadeModelIds.sonnet, enabled: true }] });
  await service.team_set_execution_policy({ intakeBatchSize: 7 });
  await service.team_apply_template({ templateId: "economy" });
  expect(await service.team_get(null)).toMatchObject({
    cascadeRevision: saved.cascadeRevision + 2, cascadeSource: "stored", cascades: saved.cascades,
    executionPolicy: { intakeBatchSize: 7, maxSlots: 12 },
  });
});

it("manages cascades and intake through the templates CLI verbs", async () => {
  const { run, service } = cliFixture([]);
  const set = await run(["templates", "cascade", "worker", "--set", `${cascadeModelIds.sol},${cascadeModelIds.glm}:off,${cascadeModelIds.sonnet}:on`], true);
  expect(set.exitCode).toBe(0);
  expect(JSON.parse(set.stdout!)).toMatchObject({
    cascadeRevision: 1, cascadeSource: "stored",
    cascades: { workerCascade: [
      { modelId: cascadeModelIds.sol, enabled: true },
      { modelId: cascadeModelIds.glm, enabled: false },
      { modelId: cascadeModelIds.sonnet, enabled: true },
    ] },
  });
  const cli = JSON.parse((await run(["templates"], true)).stdout!);
  expect(cli.cascades.workerCascade).toEqual([
    { modelId: cascadeModelIds.sol, enabled: true },
    { modelId: cascadeModelIds.glm, enabled: false },
    { modelId: cascadeModelIds.sonnet, enabled: true },
  ]);
  expect(cli).toMatchObject({ cascadeRevision: 1, cascadeSource: "stored" });

  const bad = await run(["templates", "cascade", "worker", "--set", "nope/missing"], true);
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr).toContain("Unknown model");
  expect((await run(["templates", "cascade", "worker"], true)).exitCode).toBe(1);
  expect((await run(["templates", "cascade", "bogus", "--set", "x"], true)).exitCode).toBe(1);

  const text = await run(["templates", "cascade", "reserve", "--set", ""]);
  expect(text).toMatchObject({ exitCode: 0, stdout: "reserveCascade: empty" });

  const reset = await run(["templates", "cascade", "reset"], true);
  expect(reset.exitCode).toBe(0);
  expect(JSON.parse(reset.stdout!)).toMatchObject({ cascadeSource: "seed", cascadeRevision: 3 });
  expect(await service.team_get(null)).toMatchObject({ cascadeSource: "seed" });

  expect((await run(["templates", "set", "intakeBatchSize", "8"], true)).exitCode).toBe(0);
  expect((await run(["templates", "set", "intakeMaxWaitMinutes", "30"], true)).exitCode).toBe(0);
  expect((await service.team_get(null)).executionPolicy).toMatchObject({ intakeBatchSize: 8, intakeMaxWaitMinutes: 30 });
  expect((await run(["templates", "set", "intakeBatchSize", "13"], true)).exitCode).toBe(1);
  expect((await run(["templates", "set", "intakeMaxWaitMinutes", "0"], true)).exitCode).toBe(1);
});

it("never exports the view-only unknown flag through the CLI", async () => {
  const { kv, run } = cliFixture([]);
  await kv.set("harness:team", {
    activeTemplateId: "balanced", cascadeRevision: 4,
    cascades: { workerCascade: [{ modelId: "gone/model", enabled: true }], reserveCascade: [], reviewerCascade: [] },
  });
  const cli = JSON.parse((await run(["templates"], true)).stdout!);
  expect(cli.cascades.workerCascade).toEqual([{ modelId: "gone/model", enabled: true }]);
  expect(cli.cascadeRevision).toBe(4);
});

// --- W1-P rework 1: revision per team write, override promotion, invalid stored cascades ---
it("bumps the cascade revision on every harness:team write so a stale seed edit is rejected", async () => {
  const { service } = cliFixture([]);
  const before = await service.team_get(null);
  expect(before).toMatchObject({ cascadeSource: "seed", cascadeRevision: 0 });
  await service.team_apply_template({ templateId: "economy" });
  const after = await service.team_get(null);
  expect(after.cascadeRevision).toBeGreaterThan(before.cascadeRevision);
  await expect(service.team_set_cascade({
    list: "workerCascade", entries: [{ modelId: cascadeModelIds.sol, enabled: true }], expectedRevision: before.cascadeRevision,
  })).rejects.toThrow("Cascade revision changed");
  await service.team_set_execution_policy({ intakeBatchSize: 6 });
  expect((await service.team_get(null)).cascadeRevision).toBe(after.cascadeRevision + 1);
});

it("promotes worker/reviewer overrides to the top of the stored cascade, and stays read-only otherwise", async () => {
  const { service } = cliFixture([]);
  await expect(service.team_set_override({ role: "worker", modelId: cascadeModelIds.sol }))
    .rejects.toThrow("CATALOG_OVERRIDE_READONLY");
  const stored = await service.team_set_cascade({
    list: "workerCascade",
    entries: [{ modelId: cascadeModelIds.sonnet, enabled: true }, { modelId: cascadeModelIds.glm, enabled: false }, { modelId: cascadeModelIds.opus, enabled: true }],
  });
  const result = await service.team_set_override({ role: "worker", modelId: cascadeModelIds.glm });
  expect(result).toMatchObject({ activeTemplateId: expect.any(String) });
  const team = await service.team_get(null);
  expect(team.cascadeRevision).toBeGreaterThan(stored.cascadeRevision);
  expect(team.cascades!.workerCascade).toEqual([
    { modelId: cascadeModelIds.glm, enabled: true },
    { modelId: cascadeModelIds.sonnet, enabled: true },
    { modelId: cascadeModelIds.opus, enabled: true },
  ]);
  const reviewer = await service.team_set_override({ role: "reviewer", modelId: cascadeModelIds.sol });
  expect(reviewer).toBeDefined();
  expect((await service.team_get(null)).cascades!.reviewerCascade[0]).toEqual({ modelId: cascadeModelIds.sol, enabled: true });
  await expect(service.team_set_override({ role: "worker", modelId: "nope/missing" })).rejects.toThrow("Unknown model");
  await expect(service.team_set_override({ role: "coordinator", modelId: cascadeModelIds.sol })).rejects.toThrow("CATALOG_OVERRIDE_READONLY");
  await expect(service.team_set_override({ role: "worker", modelId: null })).rejects.toThrow("CATALOG_OVERRIDE_READONLY");
});

it("enforces role eligibility in team_set_override matching setCascade without mutating cascades on rejection", async () => {
  await withTempCatalog(buildRoleCatalogDocument({}, [
    { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna", lab: "openai", tiers: ["T1"], reviewerTiers: ["T1"], disabled: true },
    { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon", lab: "google", tiers: ["T2"], reviewerTiers: ["T2"] },
  ]), async (catalogPath) => {
    const service = rawCreateHarnessService({
      store: createHarnessStore(memoryKv()),
      roleCatalogPath: catalogPath,
      probe: {
        listPlugins: async () => [],
        listProviderModels: async () => [
          { id: "acp-antigravity/gemini-4-neon", provider: "acp-antigravity", model: "gemini-4-neon" },
          { id: "acp-antigravity/gemini-pro-orchestrator-neon", provider: "acp-antigravity", model: "gemini-pro-orchestrator-neon" },
          { id: "codex/gpt-6-luna", provider: "codex", model: "gpt-6-luna" },
        ],
      },
    });
    await service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: cascadeModelIds.sonnet, enabled: true }],
    });
    await service.team_set_cascade({
      list: "reserveCascade",
      entries: [{ modelId: "acp-antigravity/gemini-4-neon", enabled: true }],
    });
    await service.team_set_cascade({
      list: "reviewerCascade",
      entries: [{ modelId: cascadeModelIds.sol, enabled: true }],
    });
    const before = await service.team_get(null);

    // (a) review-only model (tiers: []) is rejected for worker without mutating workerCascade/reserveCascade
    await expect(service.team_set_override({ role: "worker", modelId: "codex/gpt-6.3-astra" }))
      .rejects.toThrow("Model is not eligible for workerCascade");
    // (b) disabled model in roleCatalog is rejected without mutating cascades
    await expect(service.team_set_override({ role: "worker", modelId: "codex/gpt-6-luna" }))
      .rejects.toThrow("Model is not executable in role catalog");
    // orchestrator alias is rejected without mutating cascades
    await expect(service.team_set_override({ role: "worker", modelId: "acp-antigravity/gemini-pro-orchestrator-neon" }))
      .rejects.toThrow("Unknown model");

    const afterRejections = await service.team_get(null);
    expect(afterRejections.cascadeRevision).toBe(before.cascadeRevision);
    expect(afterRejections.cascades).toEqual(before.cascades);

    // (c) eligible worker model promotes to top of workerCascade and is removed from reserveCascade
    await service.team_set_override({ role: "worker", modelId: "acp-antigravity/gemini-4-neon" });
    const afterWorker = await service.team_get(null);
    expect(afterWorker.cascades!.workerCascade).toEqual([
      { modelId: "acp-antigravity/gemini-4-neon", enabled: true },
      { modelId: cascadeModelIds.sonnet, enabled: true },
    ]);
    expect(afterWorker.cascades!.reserveCascade).toEqual([]);

    // (d) review-only model with reviewerTiers stays allowed for reviewerCascade
    await service.team_set_override({ role: "reviewer", modelId: "codex/gpt-6.3-astra" });
    const afterReviewer = await service.team_get(null);
    expect(afterReviewer.cascades!.reviewerCascade[0]).toEqual({ modelId: "codex/gpt-6.3-astra", enabled: true });
  });
});

it("keeps an invalid stored cascade invalid through storage, RPC and CLI instead of publishing the seed", async () => {
  const { kv, run, service } = cliFixture([]);
  const dup = { modelId: cascadeModelIds.sol, enabled: true };
  await kv.set("harness:team", {
    activeTemplateId: "balanced", cascadeRevision: 2,
    cascades: { workerCascade: [dup, dup], reserveCascade: [], reviewerCascade: [] },
  });
  const team = await service.team_get(null);
  expect(team).toMatchObject({ cascadeSource: "invalid", cascades: null, cascadeRevision: 2 });
  const cli = JSON.parse((await run(["templates"], true)).stdout!);
  expect(cli).toMatchObject({ cascadeSource: "invalid", cascades: null, cascadeVersion: 1 });
  // Other saves must not launder the invalid state into a seed.
  await service.team_set_execution_policy({ intakeBatchSize: 5 });
  expect(await service.team_get(null)).toMatchObject({ cascadeSource: "invalid", cascades: null });
  await expect(service.team_set_cascade({ list: "workerCascade", entries: [] })).rejects.toThrow("invalid");
  const reset = await service.team_reset_cascades(null);
  expect(reset.cascadeSource).toBe("seed");
  expect(await service.team_get(null)).toMatchObject({ cascadeSource: "seed" });
});

it("treats an explicit null or non-cascade stored value as invalid, preserved until reset", async () => {
  for (const raw of [null, "oops", 7, []]) {
    const { kv, run, service } = cliFixture([]);
    await kv.set("harness:team", { activeTemplateId: "balanced", cascadeRevision: 1, cascades: raw });
    expect(JSON.parse((await run(["templates"], true)).stdout!)).toMatchObject({ cascadeSource: "invalid", cascades: null });
    await service.team_set_execution_policy({ intakeBatchSize: 5 });
    await service.team_apply_template({ templateId: "economy" });
    expect(await service.team_get(null)).toMatchObject({ cascadeSource: "invalid", cascades: null });
    expect(await kv.get("harness:team")).toHaveProperty("cascades", raw);
    expect((await service.team_reset_cascades(null)).cascadeSource).toBe("seed");
    expect(await kv.get("harness:team")).not.toHaveProperty("cascades");
  }
  // Only a missing property means "no stored cascades".
  const { kv, service } = cliFixture([]);
  await kv.set("harness:team", { activeTemplateId: "balanced" });
  expect(await service.team_get(null)).toMatchObject({ cascadeSource: "seed" });
});

it("hydrates H5.4 defaults without discarding unrelated valid settings in a legacy record", async () => {
  const { kv, run, service } = cliFixture([]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await kv.set("harness:team", {
      activeTemplateId: "quality",
      executionPolicy: { maxSlots: 12, maxWorkerLedgerKb: 64, gcMinFreeGb: 501, futureField: true },
    });
    const expected = { ...executionPolicyDefaults, maxSlots: 12, maxWorkerLedgerKb: 64 };
    expect((await service.team_get(null)).executionPolicy).toEqual(expected);
    expect(JSON.parse((await run(["templates"], true)).stdout!).executionPolicy).toEqual(expected);
    expect(warn.mock.calls.flat().join(" ")).toContain("gcMinFreeGb");
    expect(warn.mock.calls.flat().join(" ")).toContain("baseMeasureBudgetSeconds");
  } finally {
    warn.mockRestore();
  }
});

it("persists H5.4 fields through RPC and CLI and resets them without replacing the cascade", async () => {
  const { run, service } = cliFixture([]);
  const saved = await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: cascadeModelIds.sonnet, enabled: true }] });
  expect(await service.team_set_execution_policy({ arbitroExtraVisits: 0, launchTimeoutSeconds: 240 }))
    .toMatchObject({ executionPolicy: { arbitroExtraVisits: 0, launchTimeoutSeconds: 240 } });
  expect((await run(["templates", "set", "intakeConfidenceMin", "0.75"], true)).exitCode).toBe(0);
  expect((await run(["templates", "set", "intakeConfidenceMin", "0.99"], true)).exitCode).toBe(1);
  expect((await run(["templates", "set", "defaultMaxRuns", "2.5"], true)).exitCode).toBe(1);
  expect((await service.team_get(null)).executionPolicy.intakeConfidenceMin).toBe(0.75);
  expect((await run(["templates", "reset"], true)).exitCode).toBe(0);
  expect(await service.team_get(null)).toMatchObject({
    executionPolicy: executionPolicyDefaults, cascadeSource: "stored", cascades: saved.cascades,
  });
});

// --- F9-P02: approved role-catalog models, strict cascades and dualReview reach the selector ---
describe("F9-P02 cascades in the server", () => {
  const dynamicIds = (cascades: Record<string, Array<{ modelId: string }>>) =>
    Object.values(cascades).flat().map(({ modelId }) => modelId);
  const t2Plan = plan.replace("tier: T1", "tier: T2");
  const t3Plan = plan.replace("tier: T1", "tier: T3");
  const labProbe = {
    listPlugins: async () => [],
    listProviderModels: async () => [mockModel],
  };

  it("keeps discovered models out of the seed unless the role catalog approves them", async () => {
    const approvedDoc = buildRoleCatalogDocument({}, [
      { id: mockModel.id, provider: "sample", model: "new-model", lab: "sample", tiers: ["T1"], reviewerTiers: ["T1"], classificationStatus: "approved" },
    ]);
    const pendingDoc = buildRoleCatalogDocument({}, [
      { id: mockModel.id, provider: "sample", model: "new-model", lab: "sample", tiers: ["T1"], reviewerTiers: ["T1"], classificationStatus: "pending" },
    ]);
    await withTempCatalog(pendingDoc, async (catalogPath) => {
      const { service } = setup(labProbe, { roleCatalogPath: catalogPath, runtimeTtlMs: 0 });
      expect(dynamicIds((await service.team_get(null)).cascades!)).not.toContain(mockModel.id);
      expect(dynamicIds((await service.team_reset_cascades(null)).cascades)).not.toContain(mockModel.id);
    });
    await withTempCatalog(approvedDoc, async (catalogPath) => {
      const { service } = setup(labProbe, { roleCatalogPath: catalogPath, runtimeTtlMs: 0 });
      const view = (await service.team_get(null)).cascades!;
      expect(dynamicIds(view)).toContain(mockModel.id);
      expect([...view.workerCascade, ...view.reviewerCascade].find(({ modelId }) => modelId === mockModel.id)).toMatchObject({ enabled: false });
    });
  });

  it("plan_assign only uses ON models from the stored cascades", async () => {
    const { service } = setup(undefined);
    await service.team_set_cascade({ list: "workerCascade", entries: [
      { modelId: cascadeModelIds.glm, enabled: true }, { modelId: cascadeModelIds.sonnet, enabled: false },
    ] });
    await service.team_set_cascade({ list: "reserveCascade", entries: [] });
    await service.team_set_cascade({ list: "reviewerCascade", entries: [
      { modelId: cascadeModelIds.sol, enabled: true }, { modelId: cascadeModelIds.sonnet, enabled: false },
    ] });
    const assigned = await service.plan_assign({ content: t2Plan });
    expect(assigned).toMatchObject({ ok: true, result: { assignments: [{
      author: { modelId: cascadeModelIds.glm }, reviewers: [{ modelId: cascadeModelIds.sol }],
    }] } });
  });

  it("plan_assign refuses an empty ON cascade instead of falling back to the catalog", async () => {
    const { service } = setup(undefined);
    await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: cascadeModelIds.sol, enabled: false }] });
    await service.team_set_cascade({ list: "reserveCascade", entries: [] });
    const assigned = await service.plan_assign({ content: t2Plan });
    expect(assigned).toMatchObject({ ok: false, error: expect.stringContaining("owner_cascade_empty") });
  });

  it("plan_assign keeps two cross-lab T3 reviewers when dualReview is on", async () => {
    const { service } = setup(undefined);
    await service.team_set_execution_policy({ dualReview: true });
    const dual = await service.plan_assign({ content: t3Plan });
    expect(dual).toMatchObject({ ok: true, result: { lotReview: { neededReviewers: 2, reviewers: [expect.anything(), expect.anything()] } } });
  });

  it("plan_assign uses a single T3 reviewer when dualReview is off", async () => {
    const { service } = setup(undefined);
    await service.team_set_execution_policy({ dualReview: false });
    const single = await service.plan_assign({ content: t3Plan });
    expect(single).toMatchObject({ ok: true, result: { lotReview: { neededReviewers: 1, reviewers: [expect.anything()] } } });
    expect((single as any).result.lotReview.reviewers).toHaveLength(1);
  });

  it("dispatch_prepare forwards team dualReview to the T3 selector (false = 1, true = 2 reviewers)", async () => {
    const units = dispatchManifest.units.map((unit) => ({ ...unit, tier: "T3" as const }));
    const reviewerCounts = async (dualReview: boolean) => {
      const { service } = setup(undefined);
      await service.team_set_execution_policy({ dualReview });
      const prepared = await service.dispatch_prepare({ manifest: { ...dispatchManifest, units } });
      expect(prepared.ready).toBe(true);
      return prepared.ready ? prepared.units.map(({ reviewers }) => reviewers.length) : [];
    };
    expect(await reviewerCounts(false)).toEqual(units.map(() => 1));
    expect(await reviewerCounts(true)).toEqual(units.map(() => 2));
  });

  it("dispatch_prepare only assigns authors that are ON in the stored cascades", async () => {
    const { service } = setup(undefined);
    await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: cascadeModelIds.glm, enabled: true }] });
    await service.team_set_cascade({ list: "reserveCascade", entries: [] });
    await service.team_set_cascade({ list: "reviewerCascade", entries: [{ modelId: cascadeModelIds.sol, enabled: true }] });
    const prepared = await service.dispatch_prepare({ manifest: dispatchManifest });
    expect(prepared.ready).toBe(true);
    if (prepared.ready) for (const unit of prepared.units) expect(unit.author.model).toBe("zai-coding-plan/glm-5.4");
  });

  it("discovers dynamic capabilities, validates cascade effort/speed fail-closed, exports them in CLI templates and propagates serviceTier in dispatch_prepare", async () => {
    const probe = createBbRuntimeProbe({
      sdk: {
        plugins: { list: async () => [], callRpc: async () => null },
        projects: { list: async () => [] },
        providers: {
          models: async () => ({
            providers: [
              {
                id: "codex",
                available: true,
                models: [
                  {
                    id: "gpt-6.2-sol",
                    model: "gpt-6.2-sol",
                    displayName: "GPT-6.2 Sol",
                    supportedReasoningEfforts: [
                      { reasoningEffort: "low" },
                      { reasoningEffort: "medium" },
                      { reasoningEffort: "high" },
                      { reasoningEffort: "max" },
                    ],
                    defaultReasoningEffort: "medium",
                    supportedServiceTiers: [{ id: "fast", label: "Fast" }],
                  },
                ],
              },
              {
                id: "claude-code",
                available: true,
                models: [
                  {
                    id: "claude-sonnet-5-5",
                    model: "claude-sonnet-5-5",
                    displayName: "Claude Sonnet 5.5",
                    supportedReasoningEfforts: ["low", "medium", "high"],
                    defaultReasoningEffort: "medium",
                    supportedServiceTiers: [],
                  },
                ],
              },
            ],
          }),
        },
      },
    } as any);

    const service = createHarnessService({ store: createHarnessStore(memoryKv()), probe });
    const team = rpcContract.team_get.output.parse(await service.team_get(null));
    const sol = team.models.find((m) => m.id === "codex/gpt-6.2-sol");
    const sonnet = team.models.find((m) => m.id === "claude-code/claude-sonnet-5-5");
    expect(sol?.supportedReasoningEfforts).toEqual(["low", "medium", "high", "max"]);
    expect(sol?.defaultReasoningEffort).toBe("medium");
    expect(sol?.supportedServiceTiers).toEqual(["fast"]);
    expect(sonnet?.supportedReasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(sonnet?.supportedServiceTiers).toEqual([]);

    // Fail-closed: unsupported reasoningEffort on sonnet ("max" not in ["low", "medium", "high"])
    await expect(service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true, reasoningEffort: "max" }],
    })).rejects.toThrow(/reasoningEffort/i);

    // Fail-closed: serviceTier "fast" on sonnet whose supportedServiceTiers is []
    await expect(service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true, serviceTier: "fast" }],
    })).rejects.toThrow(/serviceTier/i);

    // Valid: CLI templates cascade --set with optional effort/tier syntax and legacy id:off syntax
    const cliSet = await runHarnessCli(
      ["templates", "cascade", "worker", "--set", "codex/gpt-6.2-sol:effort=max:tier=fast,claude-code/claude-sonnet-5-5:off:effort=auto", "--json"],
      { service },
    );
    expect(cliSet.exitCode, cliSet.stderr).toBe(0);
    const setJson = JSON.parse(cliSet.stdout!);
    expect(setJson.cascades.workerCascade).toEqual([
      { modelId: "codex/gpt-6.2-sol", enabled: true, reasoningEffort: "max", serviceTier: "fast" },
      { modelId: "claude-code/claude-sonnet-5-5", enabled: false, reasoningEffort: "auto" },
    ]);

    await service.team_set_cascade({
      list: "reviewerCascade",
      entries: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true, reasoningEffort: "high" }],
    });

    // CLI templates --json exports reasoningEffort/serviceTier and cascadeModels capabilities
    const cliTemplates = await runHarnessCli(["templates", "--json"], { service });
    expect(cliTemplates.exitCode, cliTemplates.stderr).toBe(0);
    const tplJson = JSON.parse(cliTemplates.stdout!);
    expect(tplJson.cascades.workerCascade[0]).toEqual({
      modelId: "codex/gpt-6.2-sol", enabled: true, reasoningEffort: "max", serviceTier: "fast",
    });
    const solMeta = tplJson.cascadeModels.find((m: { id: string }) => m.id === "codex/gpt-6.2-sol");
    expect(solMeta.supportedReasoningEfforts).toEqual(["low", "medium", "high", "max"]);
    expect(solMeta.supportedServiceTiers).toEqual(["fast"]);

    // dispatch_prepare propagates reasoningEffort ("max") and serviceTier ("fast") into spawnArgs
    const prepared = await service.dispatch_prepare({ manifest: dispatchManifest });
    expect(prepared.ready).toBe(true);
    if (prepared.ready) {
      expect(prepared.units[0].author.modelId).toBe("codex/gpt-6.2-sol");
      expect(prepared.units[0].author.reasoning).toBe("max");
      expect(prepared.units[0].author.serviceTier).toBe("fast");
      expect(prepared.units[0].spawnArgs).toContain("--reasoning-level");
      expect(prepared.units[0].spawnArgs[prepared.units[0].spawnArgs.indexOf("--reasoning-level") + 1]).toBe("max");
      expect(prepared.units[0].spawnArgs).toContain("--service-tier");
      expect(prepared.units[0].spawnArgs[prepared.units[0].spawnArgs.indexOf("--service-tier") + 1]).toBe("fast");
      // BBP-114/117: the receipt unit persisted by dispatch_prepare carries the selected serviceTier.
      const listed = await service.dispatch_list(null);
      const receipt = listed.receipts.find(({ id }) => id === prepared.receiptId);
      expect(receipt?.units[0]).toMatchObject({ serviceTier: "fast" });
    }
  });

  it("BBP-115: a stale serviceTier fast can be switched off or cleared, but never saved as an active choice", async () => {
    const probe = createBbRuntimeProbe({
      sdk: {
        plugins: { list: async () => [], callRpc: async () => null },
        projects: { list: async () => [] },
        providers: {
          models: async () => ({
            providers: [{
              id: "claude-code", available: true,
              models: [{
                id: "claude-sonnet-5-5", model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5",
                supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium",
                supportedServiceTiers: [],
              }],
            }],
          }),
        },
      },
    } as any);
    const service = createHarnessService({ store: createHarnessStore(memoryKv()), probe });
    const id = "claude-code/claude-sonnet-5-5";
    await expect(service.team_set_cascade({
      list: "workerCascade", entries: [{ modelId: id, enabled: true, serviceTier: "fast" }],
    })).rejects.toThrow(/serviceTier/i);
    const off = await service.team_set_cascade({
      list: "workerCascade", entries: [{ modelId: id, enabled: false, serviceTier: "fast" }],
    });
    expect(off.cascades.workerCascade[0]).toMatchObject({ modelId: id, enabled: false });
    const cleared = await service.team_set_cascade({
      list: "workerCascade", entries: [{ modelId: id, enabled: true, serviceTier: "default" }],
    });
    expect(cleared.cascades.workerCascade[0]).toMatchObject({ modelId: id, enabled: true, serviceTier: "default" });
  });

  it("BBP-115: an unchanged stale ON fast already stored in the same list does not block editing another position, but a new or reactivated one is rejected", async () => {
    const probe = createBbRuntimeProbe({
      sdk: {
        plugins: { list: async () => [], callRpc: async () => null },
        projects: { list: async () => [] },
        providers: {
          models: async () => ({
            providers: [{
              id: "claude-code", available: true,
              models: ["claude-sonnet-5-5", "claude-opus-5-5"].map((m) => ({
                id: m, model: m, displayName: m, supportedReasoningEfforts: ["low", "medium"], defaultReasoningEffort: "medium",
                supportedServiceTiers: [],
              })),
            }],
          }),
        },
      },
    } as any);
    const store = createHarnessStore(memoryKv());
    const service = createHarnessService({ store, probe });
    const a = "claude-code/claude-sonnet-5-5";
    const b = "claude-code/claude-opus-5-5";
    const team = await service.team_get(null);
    await store.setTeam({
      ...(await store.getTeam()),
      cascades: {
        workerCascade: [{ modelId: a, enabled: true, serviceTier: "fast" }, { modelId: b, enabled: true, serviceTier: "fast" }],
        reserveCascade: [], reviewerCascade: [],
      },
    } as any);
    const revision = (await service.team_get(null)).cascadeRevision;
    expect(team).toBeDefined();
    // Switching off one stale position while the other keeps its unchanged stale fast must succeed.
    const saved = await service.team_set_cascade({
      list: "workerCascade", expectedRevision: revision,
      entries: [{ modelId: a, enabled: false, serviceTier: "fast" }, { modelId: b, enabled: true, serviceTier: "fast" }],
    } as any);
    expect(saved.cascades.workerCascade[1]).toMatchObject({ modelId: b, enabled: true, serviceTier: "fast" });
    // Reactivating the switched-off stale position is still rejected.
    await expect(service.team_set_cascade({
      list: "workerCascade",
      entries: [{ modelId: a, enabled: true, serviceTier: "fast" }, { modelId: b, enabled: true, serviceTier: "fast" }],
    } as any)).rejects.toThrow(/serviceTier/i);
    // A newly added position with fast is still rejected.
    await expect(service.team_set_cascade({
      list: "reserveCascade", entries: [{ modelId: a, enabled: true, serviceTier: "fast" }],
    } as any)).rejects.toThrow(/serviceTier/i);
  });
  it("BBP-120: fast needs confirmed catalog support even when supportedServiceTiers is omitted, new or reactivated", async () => {
    const probe = createBbRuntimeProbe({
      sdk: {
        plugins: { list: async () => [], callRpc: async () => null },
        projects: { list: async () => [] },
        providers: {
          models: async () => ({
            providers: [{
              id: "claude-code", available: true,
              models: [{ id: "claude-sonnet-5-5", model: "claude-sonnet-5-5", displayName: "claude-sonnet-5-5",
                supportedReasoningEfforts: ["low", "medium"], defaultReasoningEffort: "medium" }],
            }],
          }),
        },
      },
    } as any);
    const store = createHarnessStore(memoryKv());
    const service = createHarnessService({ store, probe });
    const a = "claude-code/claude-sonnet-5-5";
    await service.team_get(null);
    await expect(service.team_set_cascade({
      list: "workerCascade", entries: [{ modelId: a, enabled: true, serviceTier: "fast" }],
    } as any)).rejects.toThrow(/serviceTier/i);
    await store.setTeam({
      ...(await store.getTeam()),
      cascades: { workerCascade: [{ modelId: a, enabled: false, serviceTier: "fast" }], reserveCascade: [], reviewerCascade: [] },
    } as any);
    await expect(service.team_set_cascade({
      list: "workerCascade", entries: [{ modelId: a, enabled: true, serviceTier: "fast" }],
    } as any)).rejects.toThrow(/serviceTier/i);
  });
});

describe("BBP-118 autofill limit and discovery projects CRUD", () => {
  const discovered = async () => ({
    projects: [
      { prefix: "XYZ", name: "Xyz tasks", bbProjectId: "xyz-bb", repo: "/work/xyz" },
      { prefix: "ALPHA", name: "Alpha tasks", bbProjectId: null, repo: null },
    ],
    warnings: [],
  });

  it("defaults autofillMaxDispatchesPerTurn to 3, hydrates old state and enforces 1..6", async () => {
    const { kv, service } = setup();
    await kv.set("harness:team", { activeTemplateId: "quality", executionPolicy: { maxSlots: 12 } });
    expect((await service.team_get(null)).executionPolicy).toMatchObject({ maxSlots: 12, autofillMaxDispatchesPerTurn: 3 });
    expect((await service.team_set_execution_policy({ autofillMaxDispatchesPerTurn: 6 })).executionPolicy.autofillMaxDispatchesPerTurn).toBe(6);
    await expect(service.team_set_execution_policy({ autofillMaxDispatchesPerTurn: 0 })).rejects.toThrow();
    await expect(service.team_set_execution_policy({ autofillMaxDispatchesPerTurn: 7 })).rejects.toThrow();
  });

  it("auto-discovers arbitrary prefixes disabled by default and exposes them in team_get and templates --json", async () => {
    const { service } = setup(undefined, { listDiscoveredProjects: discovered });
    const { projects, warnings } = await service.team_list_discovery_projects(null);
    expect(warnings).toEqual([]);
    expect(projects.map(({ prefix }) => prefix)).toEqual(["ALPHA", "XYZ"]);
    expect(projects[1]).toMatchObject({
      prefix: "XYZ", name: "Xyz tasks", discovered: true, stored: false, enabled: false, bbProjectId: "xyz-bb", repo: "/work/xyz",
    });
    const team = await service.team_get(null);
    expect(team.discoveryProjects.map(({ prefix }) => prefix)).toEqual(["ALPHA", "XYZ"]);
    const cli = JSON.parse((await runHarnessCli(["templates", "--json"], { service })).stdout!);
    expect(cli.discoveryProjects.map(({ prefix }: { prefix: string }) => prefix)).toEqual(["ALPHA", "XYZ"]);
    expect(cli.executionPolicy.autofillMaxDispatchesPerTurn).toBe(3);
  });

  it("rejects relative or blank repo paths for discovery projects in RPC and CLI", async () => {
    const { service } = setup(undefined, { listDiscoveredProjects: discovered });
    for (const repo of ["work/qrs", "   ", "./qrs", ""]) {
      await expect(service.team_upsert_discovery_project({ prefix: "QRS", enabled: true, bbProjectId: "qrs-bb", repo })).rejects.toThrow(/repo/);
      const cli = await runHarnessCli(["templates", "projects", "set", "QRS", "--enabled", "true", "--bb-project", "qrs-bb", "--repo", repo, "--json"], { service });
      expect(cli.exitCode, repo).toBe(1);
    }
    expect((await service.team_list_discovery_projects(null)).projects.some(({ prefix }) => prefix === "QRS")).toBe(false);
  });

  it("accepts templates policy as alias of set and enforces 1..6 for autofillMaxDispatchesPerTurn", async () => {
    const { service } = setup();
    const ok = await runHarnessCli(["templates", "policy", "autofillMaxDispatchesPerTurn", "5", "--json"], { service });
    expect(ok.exitCode, ok.stderr).toBe(0);
    expect((await service.team_get(null)).executionPolicy.autofillMaxDispatchesPerTurn).toBe(5);
    for (const bad of ["0", "7"]) {
      expect((await runHarnessCli(["templates", "policy", "autofillMaxDispatchesPerTurn", bad, "--json"], { service })).exitCode).toBe(1);
    }
    expect((await service.team_get(null)).executionPolicy.autofillMaxDispatchesPerTurn).toBe(5);
  });

  it("exports discoveryProjectsByPrefix next to the list in RPC and CLI JSON, for stored and discovered projects", async () => {
    const { service } = setup(undefined, { listDiscoveredProjects: discovered });
    await service.team_upsert_discovery_project({ prefix: "KEEP", enabled: true, bbProjectId: "keep-bb", repo: "/work/keep" });
    const team = await service.team_get(null);
    const cli = JSON.parse((await runHarnessCli(["templates", "--json"], { service })).stdout!);
    for (const source of [team, cli]) {
      expect(source.discoveryProjects.map(({ prefix }: { prefix: string }) => prefix)).toEqual(["ALPHA", "KEEP", "XYZ"]);
      expect(Object.keys(source.discoveryProjectsByPrefix).sort()).toEqual(["ALPHA", "KEEP", "XYZ"]);
      expect(source.discoveryProjectsByPrefix.KEEP).toMatchObject({ stored: true, enabled: true, repo: "/work/keep" });
      expect(source.discoveryProjectsByPrefix.XYZ).toMatchObject({ discovered: true, stored: false, repo: "/work/xyz" });
    }
  });

  it("fails open with a warning when discovery throws", async () => {
    const { service } = setup(undefined, { listDiscoveredProjects: async () => { throw new Error("bb down"); } });
    const result = await service.team_list_discovery_projects(null);
    expect(result.projects).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  it("runs create, update, delete and reset through RPC and CLI, refusing enabled without bbProjectId and repo", async () => {
    const { service } = setup(undefined, { listDiscoveredProjects: discovered });
    const cli = (args: string[]) => runHarnessCli([...args, "--json"], { service });

    await expect(service.team_upsert_discovery_project({ prefix: "qrs", enabled: true, bbProjectId: "qrs-bb" }))
      .rejects.toThrow(/repo/);
    await expect(service.team_upsert_discovery_project({ prefix: "qrs", enabled: true, repo: "/work/qrs" }))
      .rejects.toThrow(/bbProjectId/);
    expect((await service.team_list_discovery_projects(null)).projects.some(({ prefix }) => prefix === "QRS")).toBe(false);

    const created = await service.team_upsert_discovery_project({
      prefix: " qrs ", enabled: true, bbProjectId: "qrs-bb", repo: "/work/qrs", verifyCmdDefault: "npm test",
    });
    expect(created.project).toMatchObject({ prefix: "QRS", stored: true, discovered: false, enabled: true, repo: "/work/qrs" });

    // Auto-discovered project: enabling it reuses the discovered bbProjectId and repo.
    const enabled = await cli(["templates", "projects", "set", "XYZ", "--enabled", "true"]);
    expect(enabled.exitCode, enabled.stderr).toBe(0);
    expect(JSON.parse(enabled.stdout!).project).toMatchObject({ prefix: "XYZ", enabled: true, stored: true, discovered: true });
    const bad = await cli(["templates", "projects", "set", "ALPHA", "--enabled", "true"]);
    expect(bad.exitCode).toBe(1);

    const set = await cli(["templates", "projects", "set", "QRS", "--verify-cmd", "npm run check", "--note", "n"]);
    expect(JSON.parse(set.stdout!).project).toMatchObject({ enabled: true, verifyCmdDefault: "npm run check", note: "n" });

    const listed = JSON.parse((await cli(["templates", "projects"])).stdout!);
    expect(listed.projects.map(({ prefix }: { prefix: string }) => prefix)).toEqual(["ALPHA", "QRS", "XYZ"]);

    const del = JSON.parse((await cli(["templates", "projects", "delete", "QRS"])).stdout!);
    expect(del.deleted).toBe(true);
    const delXyz = JSON.parse((await cli(["templates", "projects", "delete", "XYZ"])).stdout!);
    expect(delXyz.projects.find(({ prefix }: { prefix: string }) => prefix === "XYZ")).toMatchObject({ stored: false, enabled: false });
    expect(JSON.parse((await cli(["templates", "projects", "delete", "NOPE"])).stdout!).deleted).toBe(false);

    await service.team_upsert_discovery_project({ prefix: "KEEP", enabled: false });
    const reset = JSON.parse((await cli(["templates", "projects", "reset"])).stdout!);
    expect(reset.projects.map(({ prefix }: { prefix: string }) => prefix)).toEqual(["ALPHA", "XYZ"]);
    expect(reset.projects.every(({ enabled, stored }: { enabled: boolean; stored: boolean }) => !enabled && !stored)).toBe(true);
  });
});

it("keeps a promoted legacy Astra reviewer ON when another cascade list is saved (legacy-reviewer-disabled-on-other-list-save)", async () => {
  const { kv, service } = cliFixture([]);
  const sol = cascadeModelIds.sol;
  const seeded = (await service.team_get(null)).cascades;
  // Stored state predating the successor: only the legacy Astra id, ON, in the reviewer list.
  await kv.set("harness:team", {
    activeTemplateId: (await service.team_get(null)).activeTemplateId,
    roleOverrides: {},
    cascadeRevision: 1,
    cascades: {
      workerCascade: seeded.workerCascade,
      reserveCascade: seeded.reserveCascade,
      reviewerCascade: [{ modelId: "codex/gpt-6.2-astra", enabled: true }],
    },
  });
  const saved = await service.team_set_cascade({ list: "workerCascade", entries: [{ modelId: sol, enabled: true }] });
  const astra = saved.cascades.reviewerCascade.filter(({ modelId }) => /astra/.test(modelId));
  expect(astra).toEqual([{ modelId: "codex/gpt-6.3-astra", enabled: true }]);
});

describe("release train RPCs, auto-discovery and CLI", () => {
  async function initTempGitRepo(): Promise<{
    rootDir: string;
    remoteDir: string;
    localDir: string;
    baseSha: string;
    lotASha: string;
    lotBSha: string;
  }> {
    const { execFileSync } = await import("node:child_process");
    const rootDir = await mkdtemp(join(tmpdir(), "bb-rt-server-cli-"));
    const remoteDir = join(rootDir, "remote.git");
    const localDir = join(rootDir, "local");
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    await mkdir(remoteDir, { recursive: true });
    await mkdir(localDir, { recursive: true });
    git(remoteDir, ["init", "--bare", "--initial-branch=main"]);
    git(localDir, ["init", "--initial-branch=main"]);
    git(localDir, ["config", "user.name", "Test User"]);
    git(localDir, ["config", "user.email", "test@example.com"]);
    git(localDir, ["remote", "add", "origin", remoteDir]);
    await writeFile(join(localDir, "README.md"), "base\n", "utf8");
    git(localDir, ["add", "README.md"]);
    git(localDir, ["commit", "-m", "base"]);
    git(localDir, ["push", "-u", "origin", "main"]);
    const baseSha = git(localDir, ["rev-parse", "HEAD"]);

    git(localDir, ["checkout", "-b", "lot-a", baseSha]);
    await mkdir(join(localDir, "src"), { recursive: true });
    await writeFile(join(localDir, "src/a.ts"), "export const a = 1;\n", "utf8");
    git(localDir, ["add", "src/a.ts"]);
    git(localDir, ["commit", "-m", "lot-a"]);
    const lotASha = git(localDir, ["rev-parse", "HEAD"]);

    git(localDir, ["checkout", "-b", "lot-b", baseSha]);
    await mkdir(join(localDir, "src"), { recursive: true });
    await writeFile(join(localDir, "src/b.ts"), "export const b = 2;\n", "utf8");
    git(localDir, ["add", "src/b.ts"]);
    git(localDir, ["commit", "-m", "lot-b"]);
    const lotBSha = git(localDir, ["rev-parse", "HEAD"]);

    git(localDir, ["checkout", "main"]);
    return { rootDir, remoteDir, localDir, baseSha, lotASha, lotBSha };
  }

  it("exposes standalone config, optimistic revision conflict, upsert (UI & repo) and reset", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "bb-rt-store-"));
    try {
      const { service } = setup(undefined, { storageDir });
      const initial = rpcContract.release_train_config_get.output.parse(
        await service.release_train_config_get(null),
      );
      expect(initial.configRevision).toBe(0);
      expect(initial.capabilities).toEqual({
        mode: "standalone",
        availableCrewIntegrators: [],
        availableGraphs: [],
      });

      const uiSaved = rpcContract.release_train_config_upsert.output.parse(
        await service.release_train_config_upsert({
          projectId: "demo-app",
          expectedRevision: 0,
          config: {
            mode: "propose",
            executor: "deterministic-git",
            crew: "",
            memberAddress: "",
            graphId: "",
            modelOverride: "",
            externalProgram: "",
            externalArgs: "",
            externalTimeoutMs: 300_000,
            strategy: "streaming-train-pr",
            minLots: 2,
            maxLots: 5,
            maxWaitMinutes: 8,
            quiescenceSeconds: 60,
            riskGlobs: "(?:^|/)billing/",
            attestation: true,
            bisect: true,
            syncFfOnly: true,
            blackouts: "",
            guards: "",
            verifyCommand: "",
          },
        }),
      );
      expect(uiSaved.configRevision).toBe(1);
      expect(uiSaved.projects.find((p) => p.id === "demo-app")?.config).toMatchObject({
        mode: "propose",
        maxLots: 5,
        maxWaitMinutes: 8,
      });

      await expect(
        service.release_train_config_upsert({
          projectId: "demo-app",
          expectedRevision: 0,
          config: uiSaved.rawProjects["demo-app"],
        }),
      ).rejects.toThrow(/revision conflict/i);

      const reset = rpcContract.release_train_config_reset.output.parse(
        await service.release_train_config_reset({ projectId: "demo-app", expectedRevision: 1 }),
      );
      expect(reset.configRevision).toBe(2);
      expect(reset.rawProjects["demo-app"]).toBeUndefined();
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  it("auto-discovers enhanced capabilities when crew integrators and graph-studio flows exist", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "bb-rt-cap-"));
    try {
      const { service } = setup(
        {
          listPlugins: async () => [
            { id: "crew", enabled: true, status: "running", version: "1.0.0" },
            { id: "graph-studio", enabled: true, status: "running", version: "1.0.0" },
          ],
          callPluginRpc: async <T>(pluginId: string, method: string) => {
            if (pluginId === "crew" && method === "projectOverview") {
              return {
                crews: [
                  {
                    name: "delivery-crew",
                    status: "running",
                    members: [
                      { key: "integrator-main", role: "integrator" },
                      { key: "worker-1", role: "worker" },
                    ],
                  },
                ],
              } as T;
            }
            return {} as T;
          },
        },
        {
          storageDir,
          listDiscoveredProjects: async () => ({
            projects: [{ prefix: "APP", name: "App", bbProjectId: "app-1", repo: "/work/app" }],
            warnings: [],
          }),
          listGraphStudioGraphs: async () => [
            { id: "release-pipeline", name: "Release Pipeline" },
            { id: "nightly-audit", name: "Nightly Audit" },
          ] as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof rawCreateHarnessService>[0]["listGraphStudioGraphs"]>>>,
        },
      );
      const cfg = await service.release_train_config_get(null);
      expect(cfg.capabilities.mode).toBe("enhanced");
      expect(cfg.capabilities.availableCrewIntegrators).toContain("delivery-crew/integrator-main");
      expect(cfg.capabilities.availableGraphs).toEqual(expect.arrayContaining(["release-pipeline", "nightly-audit"]));
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  it("supports ingest, evaluate, compose, bisect, actions, metrics, sync-local and lightweight overview runtime", async () => {
    const gitFixture = await initTempGitRepo();
    const storageDir = await mkdtemp(join(tmpdir(), "bb-rt-flow-"));
    try {
      const { service } = setup(undefined, { storageDir });
      const cli = (argv: string[]) => runHarnessCli([...argv, "--json"], { service, cwd: gitFixture.rootDir });

      // 1. CLI config & set
      const cfgRes = await cli(["release-train", "config"]);
      expect(cfgRes.exitCode, cfgRes.stderr).toBe(0);
      expect(JSON.parse(cfgRes.stdout!).capabilities.mode).toBe("standalone");

      const setRes = await cli([
        "release-train", "set", "demo-repo",
        "--preset", "propose-manual",
        "--min-lots", "2",
        "--max-lots", "4",
        "--max-wait", "10",
        "--quiescence", "0",
        "--branch", "main",
        "--sync-ff-only", "true",
      ]);
      expect(setRes.exitCode, setRes.stderr).toBe(0);
      expect(JSON.parse(setRes.stdout!).rawProjects["demo-repo"]).toMatchObject({
        mode: "propose",
        targetBranch: "main",
        window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0 },
      });

      // 2. Ingest two lots via manifest files
      const manifestA = join(gitFixture.rootDir, "lot-a.json");
      const manifestB = join(gitFixture.rootDir, "lot-b.json");
      await writeFile(manifestA, JSON.stringify({
        id: "lot-a",
        taskKey: "EX-10",
        baseSha: gitFixture.baseSha,
        headSha: gitFixture.lotASha,
        bundleDigest: "a".repeat(64),
        compositeTree: "1".repeat(40),
        ownedPaths: ["src/a.ts"],
        c1Count: 0,
        securityActive: [],
      }), "utf8");
      await writeFile(manifestB, JSON.stringify({
        id: "lot-b",
        taskKey: "EX-11",
        baseSha: gitFixture.baseSha,
        headSha: gitFixture.lotBSha,
        bundleDigest: "b".repeat(64),
        compositeTree: "2".repeat(40),
        ownedPaths: ["src/b.ts"],
        c1Count: 0,
        securityActive: [],
      }), "utf8");

      const ingestA = await cli([
        "release-train", "ingest", "--manifest", manifestA, "--project", "demo-repo", "--repo", gitFixture.localDir,
      ]);
      expect(ingestA.exitCode, ingestA.stderr).toBe(0);
      expect(JSON.parse(ingestA.stdout!)).toMatchObject({ ok: true, ingested: true, pendingCount: 1 });

      const ingestB = await cli([
        "release-train", "ingest", "--manifest", manifestB, "--project", "demo-repo", "--repo", gitFixture.localDir,
      ]);
      expect(ingestB.exitCode, ingestB.stderr).toBe(0);
      expect(JSON.parse(ingestB.stdout!)).toMatchObject({ ok: true, ingested: true, pendingCount: 2 });

      // 3. Evaluate (mode=propose -> opens deduplicated attention item)
      const evalRes = await cli(["release-train", "evaluate", "--project", "demo-repo", "--active-runs", "0"]);
      expect(evalRes.exitCode, evalRes.stderr).toBe(0);
      const evalBody = JSON.parse(evalRes.stdout!);
      expect(evalBody.ok).toBe(true);
      expect(evalBody.evaluated[0].action).toBe("proposed");
      const trainId: string = evalBody.evaluated[0].trainId;
      expect(trainId).toMatch(/^tr-/);

      const attention = await service.attention_list({ status: "open" });
      expect(attention.items.some((item) => item.dedupeKey === `release-train:${trainId}`)).toBe(true);

      // 4. Overview runtime includes lightweight releaseTrains (< 4 KiB)
      const runtimeRes = rpcContract.get_overview_runtime.output.parse(
        await service.get_overview_runtime({ refresh: true }),
      );
      expect(runtimeRes.releaseTrains).toBeDefined();
      expect(runtimeRes.releaseTrains?.length).toBeGreaterThanOrEqual(1);
      expect(Buffer.byteLength(JSON.stringify(runtimeRes.releaseTrains), "utf8")).toBeLessThan(4096);

      // 5. Compose dry-run in object store
      const composeRes = await cli([
        "release-train", "compose", "--train", trainId, "--project", "demo-repo", "--repo", gitFixture.localDir, "--base-sha", gitFixture.baseSha,
      ]);
      expect(composeRes.exitCode, composeRes.stderr).toBe(0);
      const composed = JSON.parse(composeRes.stdout!);
      expect(composed.includedLots).toHaveLength(2);
      expect(composed.compositeSha).toMatch(/^[0-9a-f]{40}$/);
      expect(composed.trainBranch).toBe(`refs/heads/train/${trainId}`);

      // 6. Bisect: external failure NEVER bisects; internal with failing-files identifies culprit
      const bisectExt = await cli([
        "release-train", "bisect", "--train", trainId, "--failure-kind", "external", "--failing-files", "src/a.ts",
      ]);
      expect(bisectExt.exitCode, bisectExt.stderr).toBe(0);
      expect(JSON.parse(bisectExt.stdout!)).toMatchObject({ action: "park-external", culpritLotIds: [] });

      const bisectInt = await cli([
        "release-train", "bisect", "--train", trainId, "--failure-kind", "internal", "--failing-files", "src/b.ts",
      ]);
      expect(bisectInt.exitCode, bisectInt.stderr).toBe(0);
      expect(JSON.parse(bisectInt.stdout!)).toMatchObject({
        action: "test-subset",
        suspectedCulprit: "lot-b",
        strategy: "speculative-o1",
      });

      // 7. Pause, resume, promote, exclude, status, metrics
      expect((await cli(["release-train", "pause", "demo-repo"])).exitCode).toBe(0);
      const statusPaused = JSON.parse((await cli(["release-train", "status", "--project", "demo-repo"])).stdout!);
      expect(statusPaused.trains[0].paused).toBe(true);

      expect((await cli(["release-train", "resume", "demo-repo"])).exitCode).toBe(0);
      expect((await cli(["release-train", "promote", "demo-repo", "--lot", "lot-a"])).exitCode).toBe(0);
      expect((await cli(["release-train", "exclude", "demo-repo", "--lot", "lot-b"])).exitCode).toBe(0);

      const statusAfterExclude = JSON.parse((await cli(["release-train", "status", "--project", "demo-repo"])).stdout!);
      expect(statusAfterExclude.trains[0].lots.map((l: { id: string }) => l.id)).toEqual(["lot-a"]);

      const metricsRes = await cli(["release-train", "metrics", "--project", "demo-repo"]);
      expect(metricsRes.exitCode, metricsRes.stderr).toBe(0);
      expect(JSON.parse(metricsRes.stdout!)).toMatchObject({
        trainsCompleted: 0,
        lotsDelivered: 0,
        prsSaved: 0,
      });

      // 8. Sync-local (--ff-only on real temp git repo)
      const syncRes = await cli([
        "release-train", "sync-local", "--repo", gitFixture.localDir, "--branch", "main", "--remote", "origin",
      ]);
      expect(syncRes.exitCode, syncRes.stderr).toBe(0);
      expect(JSON.parse(syncRes.stdout!)).toMatchObject({ status: "already-up-to-date", reason: null });

      // Dirty tree -> skipped (never --force)
      await writeFile(join(gitFixture.localDir, "dirty.txt"), "dirty\n", "utf8");
      const syncDirty = await cli([
        "release-train", "sync-local", "--repo", gitFixture.localDir, "--branch", "main",
      ]);
      expect(syncDirty.exitCode, syncDirty.stderr).toBe(0);
      expect(JSON.parse(syncDirty.stdout!)).toMatchObject({ status: "skipped", reason: "dirty" });

      // 9. Reset via CLI
      const resetCli = await cli(["release-train", "reset", "demo-repo"]);
      expect(resetCli.exitCode, resetCli.stderr).toBe(0);
      expect(JSON.parse(resetCli.stdout!).rawProjects["demo-repo"]).toBeUndefined();
    } finally {
      await rm(gitFixture.rootDir, { recursive: true, force: true });
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  it("evaluates all active projects when --project is omitted, flushes via CLI, rejects unsafe paths, and persists bisect scopes across restart", async () => {
    const gitFixture = await initTempGitRepo();
    const storageDir = await mkdtemp(join(tmpdir(), "bb-rt-restart-"));
    try {
      const kv = memoryKv();
      const store = createHarnessStore(kv);
      const service1 = createHarnessService({
        store,
        storageDir,
        releaseTrainDeps: {
          ensurePullRequest: async ({ headBranch }) => ({
            ok: true,
            prNumber: 42,
            prUrl: `https://example.test/pr/${headBranch}`,
            merged: false,
          }),
        },
      });
      const cli1 = (argv: string[]) => runHarnessCli([...argv, "--json"], { service: service1, cwd: gitFixture.rootDir });

      // Configure two projects: one active (propose), one off
      expect((await cli1(["release-train", "set", "active-proj", "--preset", "propose-manual", "--quiescence", "0", "--min-lots", "1"])).exitCode).toBe(0);
      expect((await cli1(["release-train", "set", "off-proj", "--preset", "off"])).exitCode).toBe(0);

      // Reject sensitive manifest path
      const badIngest = await cli1(["release-train", "ingest", "--manifest", ".env", "--project", "active-proj", "--repo", gitFixture.localDir]);
      expect(badIngest.exitCode).toBe(1);

      const manifestA = join(gitFixture.rootDir, "restart-a.json");
      const manifestB = join(gitFixture.rootDir, "restart-b.json");
      await writeFile(manifestA, JSON.stringify({
        id: "r-a", taskKey: "EX-20", baseSha: gitFixture.baseSha, headSha: gitFixture.lotASha,
        bundleDigest: "c".repeat(64), compositeTree: "3".repeat(40), ownedPaths: ["src/a.ts"], c1Count: 0, securityActive: [],
      }), "utf8");
      await writeFile(manifestB, JSON.stringify({
        id: "r-b", taskKey: "EX-21", baseSha: gitFixture.baseSha, headSha: gitFixture.lotBSha,
        bundleDigest: "d".repeat(64), compositeTree: "4".repeat(40), ownedPaths: ["src/b.ts"], c1Count: 0, securityActive: [],
      }), "utf8");

      expect((await cli1(["release-train", "ingest", "--manifest", manifestA, "--project", "active-proj", "--repo", gitFixture.localDir])).exitCode).toBe(0);
      expect((await cli1(["release-train", "ingest", "--manifest", manifestB, "--project", "active-proj", "--repo", gitFixture.localDir])).exitCode).toBe(0);

      // Evaluate ALL projects (no --project): only active-proj is evaluated, off-proj skipped
      const evalAll = await cli1(["release-train", "evaluate"]);
      expect(evalAll.exitCode, evalAll.stderr).toBe(0);
      const evalAllBody = JSON.parse(evalAll.stdout!);
      expect(evalAllBody.evaluated.map((e: { projectId: string }) => e.projectId)).toEqual(["active-proj"]);
      const trainId: string = evalAllBody.evaluated[0].trainId;

      // Fresh service instance pointing to the same KV & storageDir (simulates restart)
      const service2 = createHarnessService({ store, storageDir });
      const cli2 = (argv: string[]) => runHarnessCli([...argv, "--json"], { service: service2, cwd: gitFixture.rootDir });

      // Bisect recovers ownedPaths from persisted state.json on disk
      const bisectRestart = await cli2([
        "release-train", "bisect", "--train", trainId, "--failure-kind", "internal", "--failing-files", "src/a.ts",
      ]);
      expect(bisectRestart.exitCode, bisectRestart.stderr).toBe(0);
      expect(JSON.parse(bisectRestart.stdout!)).toMatchObject({
        action: "test-subset",
        suspectedCulprit: "r-a",
        strategy: "speculative-o1",
      });

      // Flush via CLI succeeds
      const flushRes = await cli1(["release-train", "flush", "active-proj"]);
      expect(flushRes.exitCode, flushRes.stderr).toBe(0);
      expect(JSON.parse(flushRes.stdout!).trains).toHaveLength(2);
    } finally {
      await rm(gitFixture.rootDir, { recursive: true, force: true });
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  it("exposes prefix and repo in release-train config, adapts multi-item LOTE-MANIFEST, resolves known repo fallback (HAR-548), durable storageDir (HAR-547), and toggles blockOnCoupledTestPin (HAR-526)", async () => {
    const gitFixture = await initTempGitRepo();
    const storageDir = await mkdtemp(join(tmpdir(), "bb-rt-live-"));
    try {
      const kv = memoryKv();
      const store = createHarnessStore(kv);
      const service = createHarnessService({
        store,
        storageDir,
        listDiscoveredProjects: async () => ({
          projects: [
            {
              prefix: "DEM",
              name: "Demo Repo",
              bbProjectId: "demo-live",
              repo: gitFixture.localDir,
              enabled: true,
              verifyCmdDefault: null,
            },
          ],
          warnings: [],
        }),
      });
      const cli = (argv: string[]) => runHarnessCli([...argv, "--json"], { service, cwd: gitFixture.rootDir });

      // 1. config --json includes optional prefix and repo
      const cfgRes = await cli(["release-train", "config"]);
      expect(cfgRes.exitCode, cfgRes.stderr).toBe(0);
      const cfgBody = JSON.parse(cfgRes.stdout!);
      expect(cfgBody.projects).toContainEqual(expect.objectContaining({
        id: "demo-live",
        name: "Demo Repo",
        prefix: "DEM",
        repo: gitFixture.localDir,
      }));

      // 2. Multi-item LOTE-MANIFEST with compositeSha + securityActive object + HAR-548 fallback (no --repo, no fileObj.repo)
      const multiManifest = join(gitFixture.rootDir, "LOTE-MANIFEST-multi.json");
      const bundleDigest = "e".repeat(64);
      const manifestDigest = "f".repeat(64);
      await writeFile(multiManifest, JSON.stringify({
        projectId: "demo-live",
        sourceId: "SRC-1",
        base: gitFixture.baseSha,
        compositeSha: gitFixture.lotASha,
        bundleDigest,
        manifestDigest,
        securityActive: ["sec-1", { fingerprint: "fp-2" }, { taskKey: "SEC-3" }],
        items: [
          { taskId: "DEM-10", commit: gitFixture.lotASha, tier: "T2", ownedPaths: ["src/b.ts", "src/a.ts"], verifyPassedCount: 4 },
          { taskId: "DEM-11", commit: gitFixture.lotBSha, tier: "T3", changedFiles: ["src/a.ts", "src/c.ts"], passedCount: 6 },
        ],
      }), "utf8");

      const ingestMulti = await cli([
        "release-train", "ingest", "--manifest", multiManifest, "--project", "demo-live",
      ]);
      expect(ingestMulti.exitCode, ingestMulti.stderr).toBe(0);
      expect(JSON.parse(ingestMulti.stdout!)).toMatchObject({
        ok: true,
        projectId: "demo-live",
        repo: gitFixture.localDir,
        ingested: true,
        pendingCount: 1,
        lot: {
          id: manifestDigest.slice(0, 16),
          taskKey: "DEM-10",
          headSha: gitFixture.lotASha,
          manifestDigest,
        },
      });

      // 3. Multi-item LOTE-MANIFEST resolving headSha from waveRoot/state.json compositeGate.compositeSha
      const waveRoot = join(gitFixture.rootDir, "wave-1");
      await mkdir(waveRoot, { recursive: true });
      await writeFile(join(waveRoot, "state.json"), JSON.stringify({
        compositeGate: {
          bundleDigest: "9".repeat(64),
          compositeSha: gitFixture.lotBSha,
        },
      }), "utf8");
      const waveManifest = join(gitFixture.rootDir, "LOTE-MANIFEST-wave.json");
      await writeFile(waveManifest, JSON.stringify({
        projectId: "demo-live",
        baseSha: gitFixture.baseSha,
        bundleDigest: "9".repeat(64),
        items: [
          { taskId: "DEM-20", commit: gitFixture.lotASha, ownedPaths: ["src/x.ts"] },
          { taskId: "DEM-21", commit: gitFixture.lotBSha, ownedPaths: ["src/y.ts"] },
        ],
      }), "utf8");
      const ingestWave = await cli([
        "release-train", "ingest", "--manifest", waveManifest, "--wave-root", waveRoot,
      ]);
      expect(ingestWave.exitCode, ingestWave.stderr).toBe(0);
      expect(JSON.parse(ingestWave.stdout!)).toMatchObject({
        ok: true,
        pendingCount: 2,
        lot: { headSha: gitFixture.lotBSha, taskKey: "DEM-20" },
      });

      // 3b. HAR-550: manifest without bundleDigest never adopts compositeGate.compositeSha
      const waveRootNoManifestDigest = join(gitFixture.rootDir, "wave-2");
      await mkdir(waveRootNoManifestDigest, { recursive: true });
      await writeFile(join(waveRootNoManifestDigest, "state.json"), JSON.stringify({
        compositeGate: { bundleDigest: "8".repeat(64), compositeSha: gitFixture.lotBSha },
      }), "utf8");
      const noDigestManifest = join(gitFixture.rootDir, "LOTE-MANIFEST-nodigest.json");
      await writeFile(noDigestManifest, JSON.stringify({
        projectId: "demo-live",
        baseSha: gitFixture.baseSha,
        items: [
          { taskId: "DEM-50", commit: gitFixture.lotASha, ownedPaths: ["src/x.ts"] },
          { taskId: "DEM-51", commit: gitFixture.lotBSha, ownedPaths: ["src/y.ts"] },
        ],
      }), "utf8");
      const ingestNoDigest = await cli([
        "release-train", "ingest", "--manifest", noDigestManifest, "--wave-root", waveRootNoManifestDigest,
      ]);
      expect(ingestNoDigest.exitCode).toBe(1);

      // 3c. HAR-550: gate without bundleDigest falls back to integratedSha, not compositeSha
      const waveRootNoGateDigest = join(gitFixture.rootDir, "wave-3");
      await mkdir(waveRootNoGateDigest, { recursive: true });
      await writeFile(join(waveRootNoGateDigest, "state.json"), JSON.stringify({
        integratedSha: gitFixture.lotASha,
        compositeGate: { compositeSha: gitFixture.lotBSha },
      }), "utf8");
      const noGateDigestManifest = join(gitFixture.rootDir, "LOTE-MANIFEST-nogatedigest.json");
      await writeFile(noGateDigestManifest, JSON.stringify({
        projectId: "demo-live",
        baseSha: gitFixture.baseSha,
        bundleDigest: "7".repeat(64),
        items: [
          { taskId: "DEM-60", commit: gitFixture.lotASha, ownedPaths: ["src/x.ts"] },
          { taskId: "DEM-61", commit: gitFixture.lotBSha, ownedPaths: ["src/y.ts"] },
        ],
      }), "utf8");
      const ingestNoGateDigest = await cli([
        "release-train", "ingest", "--manifest", noGateDigestManifest, "--wave-root", waveRootNoGateDigest,
      ]);
      expect(ingestNoGateDigest.exitCode, ingestNoGateDigest.stderr).toBe(0);
      expect(JSON.parse(ingestNoGateDigest.stdout!)).toMatchObject({
        lot: { headSha: gitFixture.lotASha, taskKey: "DEM-60" },
      });

      // 4. Multi-item LOTE-MANIFEST without compositeSha and without waveRoot fails explicitly
      const badMultiManifest = join(gitFixture.rootDir, "LOTE-MANIFEST-bad.json");
      await writeFile(badMultiManifest, JSON.stringify({
        projectId: "demo-live",
        baseSha: gitFixture.baseSha,
        items: [
          { taskId: "DEM-30", commit: gitFixture.lotASha, ownedPaths: ["src/x.ts"] },
          { taskId: "DEM-31", commit: gitFixture.lotBSha, ownedPaths: ["src/y.ts"] },
        ],
      }), "utf8");
      const ingestBad = await cli(["release-train", "ingest", "--manifest", badMultiManifest]);
      expect(ingestBad.exitCode).toBe(1);

      // 5. Single-item LOTE-MANIFEST falls back to items[0].commit
      const singleManifest = join(gitFixture.rootDir, "LOTE-MANIFEST-single.json");
      await writeFile(singleManifest, JSON.stringify({
        projectId: "demo-live",
        baseSha: gitFixture.baseSha,
        items: [{ taskId: "DEM-40", commit: gitFixture.lotASha, ownedPaths: ["src/single.ts"], verifyPassedCount: 3 }],
      }), "utf8");
      const ingestSingle = await cli(["release-train", "ingest", "--manifest", singleManifest]);
      expect(ingestSingle.exitCode, ingestSingle.stderr).toBe(0);
      expect(JSON.parse(ingestSingle.stdout!)).toMatchObject({
        ok: true,
        pendingCount: 4,
        lot: { id: "DEM-40", taskKey: "DEM-40", headSha: gitFixture.lotASha },
      });

      // 6. HAR-547: durable storageDir outside tmpdir() in production, undefined in VITEST, explicit env honoured
      const prodDir = resolveDefaultReleaseTrainStorageDir({});
      expect(prodDir).toBe(join(homedir(), ".bb", "plugin-data", "harness-workflow", "release-train"));
      expect(prodDir!.startsWith(tmpdir())).toBe(false);
      expect(resolveDefaultReleaseTrainStorageDir({ VITEST: "true" })).toBeUndefined();
      expect(resolveDefaultReleaseTrainStorageDir({ VITEST: "true", BB_HARNESS_STORAGE_DIR: "/custom/rt" })).toBe("/custom/rt");

      // 7. HAR-526: templates set blockOnCoupledTestPin false --json
      const setPolicy = await cli(["templates", "set", "blockOnCoupledTestPin", "false"]);
      expect(setPolicy.exitCode, setPolicy.stderr).toBe(0);
      expect(JSON.parse(setPolicy.stdout!).executionPolicy.blockOnCoupledTestPin).toBe(false);
    } finally {
      await rm(gitFixture.rootDir, { recursive: true, force: true });
      await rm(storageDir, { recursive: true, force: true });
    }
  });
});

describe("PR-RPC · profiles_get, profiles_update, skills_resolve, CLI v1 and dispatch parity", () => {
  it("returns identical resolution across RPC skills_resolve, CLI bb harness skills resolve and dispatch_prepare, and blocks orphan prefix without bbProjectId", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-pr-rpc-red-"));
    try {
      const envRoot = join(dir, "env-alpha");
      const pluginRoot = join(dir, "plugin");
      await mkdir(join(envRoot, ".bb", "skills", "custom-alpha"), { recursive: true });
      await writeFile(
        join(envRoot, ".bb", "skills", "custom-alpha", "SKILL.md"),
        "---\nname: custom-alpha\ndescription: Custom alpha skill\n---\n# Custom Alpha\n",
        "utf8",
      );
      for (const slug of ["global-agent-guardrails", "tdd", "side-findings", "cross-review", "plan-wave", "before-building", "risky-changes", "systematic-debugging"]) {
        await mkdir(join(pluginRoot, "skills", slug), { recursive: true });
        await writeFile(
          join(pluginRoot, "skills", slug, "SKILL.md"),
          `---\nname: ${slug}\ndescription: Bundled ${slug}\n---\n# ${slug}\n`,
          "utf8",
        );
      }

      const runBbJson = vi.fn(async (args: string[]) => {
        if (args[0] === "environment" && args[1] === "show" && args[2] === "env-alpha-1") {
          return JSON.stringify({
            id: "env-alpha-1",
            projectId: "alpha-project",
            hostId: "host-local-1",
            path: envRoot,
            status: "ready",
          });
        }
        if (args[0] === "skill" && args[1] === "list") {
          return JSON.stringify({
            skills: [
              {
                id: "plugin:global-agent-guardrails",
                name: "global-agent-guardrails",
                scope: "plugin",
                providers: [],
                filePath: join(pluginRoot, "skills", "global-agent-guardrails", "SKILL.md"),
              },
              {
                id: "plugin:tdd",
                name: "tdd",
                scope: "plugin",
                providers: [],
                filePath: join(pluginRoot, "skills", "tdd", "SKILL.md"),
              },
              {
                id: "plugin:side-findings",
                name: "side-findings",
                scope: "plugin",
                providers: [],
                filePath: join(pluginRoot, "skills", "side-findings", "SKILL.md"),
              },
              {
                id: "project:custom-alpha",
                name: "custom-alpha",
                scope: "bb-project",
                providers: [],
                filePath: join(envRoot, ".bb", "skills", "custom-alpha", "SKILL.md"),
              },
            ],
          });
        }
        throw new Error(`Unexpected bb call: ${args.join(" ")}`);
      });

      const store = createHarnessStore(memoryKv());
      const service = createHarnessService({
        store,
        pluginDir: pluginRoot,
        runBbJson,
        localHostId: "host-local-1",
      } as never);

      // Update profiles with project-specific skill
      const updated = await (service as unknown as {
        profiles_update: (input: unknown) => Promise<{ profiles: { revision: number } }>;
      }).profiles_update({
        expectedRevision: 0,
        patch: {
          projects: {
            "alpha-project": {
              skills: { always: ["project:custom-alpha"], byDomain: {} },
            },
          },
        },
      });
      expect(updated.profiles.revision).toBe(1);

      const request = {
        version: 1 as const,
        bbProjectId: "alpha-project",
        environmentId: "env-alpha-1",
        units: [
          {
            unitKey: "u1",
            role: "worker" as const,
            kind: "code" as const,
            tier: "T2" as const,
            domain: "backend",
            providerId: "claude-code",
            isBug: false,
            extraSkills: [],
          },
        ],
      };

      // 1. RPC skills_resolve
      const rpcResult = await (service as unknown as {
        skills_resolve: (input: unknown) => Promise<{ version: number; bbProjectId: string; revision: number; units: Array<{ unitKey: string; skills: Array<{ id: string; sha256: string }> }> }>;
      }).skills_resolve(request);

      // 2. CLI bb harness skills resolve --request-json <json> --json
      const cliOut = await runHarnessCli(
        ["skills", "resolve", "--request-json", JSON.stringify(request), "--json"],
        { service: service as never, pluginDir: pluginRoot },
      );
      expect(cliOut.exitCode, cliOut.stderr).toBe(0);
      const cliResult = JSON.parse(cliOut.stdout!);
      expect(cliResult).toEqual(rpcResult);

      // 3. dispatch_prepare receipt parity
      const prepared = await service.dispatch_prepare({
        pluginDir: pluginRoot,
        environmentId: "env-alpha-1",
        manifest: {
          taskKey: "ALP-1",
          request: "Implement backend feature",
          projectId: "alpha-project",
          units: [
            {
              id: "u1",
              title: "Backend unit",
              kind: "code",
              tier: "T2",
              domain: "backend",
              ownedPaths: ["src/backend.ts"],
              verifyCmd: "npm test",
              prompt: "Implement feature",
            },
          ],
        },
      } as never);
      expect(prepared.ready).toBe(true);
      if (prepared.ready) {
        const unitSkills = (prepared.units[0]!.skills as unknown as { resolvedSkills: Array<{ id: string; sha256: string }> }).resolvedSkills;
        expect(unitSkills).toEqual(rpcResult.units[0]!.skills);
      }

      // 4. Orphan prefix (no bbProjectId) cannot resolve as a project by prefix
      const orphanRes = await runHarnessCli(
        ["skills", "resolve", "--request-json", JSON.stringify({ ...request, bbProjectId: "ORP" }), "--json"],
        { service: service as never, pluginDir: pluginRoot },
      );
      expect(orphanRes.exitCode).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports save/read roundtrip, read-only GET, optimistic conflict, write error recovery, host change, duplicate id, expired catalog, replay, planner CLI and invalid/secret CLI inputs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-pr-rpc-full-"));
    try {
      const envRoot = join(dir, "env-beta");
      const pluginRoot = join(dir, "plugin");
      const customSkillFile = join(envRoot, ".bb", "skills", "beta-guide", "SKILL.md");
      await mkdir(join(envRoot, ".bb", "skills", "beta-guide"), { recursive: true });
      await writeFile(customSkillFile, "---\nname: beta-guide\ndescription: Beta guide\n---\n# v1\n", "utf8");
      for (const slug of ["global-agent-guardrails", "tdd", "side-findings", "cross-review", "plan-wave", "before-building", "risky-changes", "systematic-debugging"]) {
        await mkdir(join(pluginRoot, "skills", slug), { recursive: true });
        await writeFile(
          join(pluginRoot, "skills", slug, "SKILL.md"),
          `---\nname: ${slug}\ndescription: Bundled ${slug}\n---\n# ${slug}\n`,
          "utf8",
        );
      }

      let currentHostId = "host-local-1";
      let cliShouldFail = false;
      let duplicateSkill = false;
      const runBbJson = vi.fn(async (args: string[]) => {
        if (cliShouldFail) {
          throw Object.assign(new Error("CLI unavailable"), { code: "ENOENT" });
        }
        if (args[0] === "environment" && args[1] === "show" && args[2] === "env-beta-1") {
          return JSON.stringify({
            id: "env-beta-1",
            projectId: "beta-project",
            hostId: currentHostId,
            path: envRoot,
            status: "ready",
          });
        }
        if (args[0] === "skill" && args[1] === "list") {
          const baseSkills = [
            { id: "plugin:global-agent-guardrails", name: "global-agent-guardrails", scope: "plugin", providers: [], filePath: join(pluginRoot, "skills", "global-agent-guardrails", "SKILL.md") },
            { id: "plugin:tdd", name: "tdd", scope: "plugin", providers: [], filePath: join(pluginRoot, "skills", "tdd", "SKILL.md") },
            { id: "plugin:side-findings", name: "side-findings", scope: "plugin", providers: [], filePath: join(pluginRoot, "skills", "side-findings", "SKILL.md") },
            { id: "plugin:plan-wave", name: "plan-wave", scope: "plugin", providers: [], filePath: join(pluginRoot, "skills", "plan-wave", "SKILL.md") },
            { id: "plugin:before-building", name: "before-building", scope: "plugin", providers: [], filePath: join(pluginRoot, "skills", "before-building", "SKILL.md") },
            { id: "plugin:risky-changes", name: "risky-changes", scope: "plugin", providers: [], filePath: join(pluginRoot, "skills", "risky-changes", "SKILL.md") },
            { id: "project:beta-guide", name: "beta-guide", scope: "bb-project", providers: [], filePath: customSkillFile },
          ];
          if (duplicateSkill) {
            baseSkills.push({ id: "project:beta-guide", name: "beta-guide", scope: "bb-project", providers: [], filePath: customSkillFile });
          }
          return JSON.stringify({ skills: baseSkills });
        }
        throw new Error(`Unexpected bb call: ${args.join(" ")}`);
      });

      const baseKv = memoryKv();
      let failNextWrite = false;
      const setSpy = vi.fn(async (key: string, value: unknown) => {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("Simulated KV write failure");
        }
        return baseKv.set(key, value);
      });
      const kv: KvLike = { get: (k) => baseKv.get(k), set: setSpy };
      const spawnThread = vi.fn(async () => JSON.stringify({ id: "thread-beta-01" }));
      const service = createHarnessService({
        store: createHarnessStore(kv),
        pluginDir: pluginRoot,
        runBbJson,
        localHostId: "host-local-1",
        spawnThread,
        isThreadAlive: async () => true,
      });

      // 1. Read-only GET: profiles_get and skills_resolve do NOT mutate KV
      const initial = await service.profiles_get({ bbProjectId: "beta-project", environmentId: "env-beta-1" });
      expect(initial.profiles.revision).toBe(0);
      expect(initial.catalogStatus).toEqual({ ok: true });
      // Public UI payload must never leak internal host paths
      expect(JSON.stringify(initial.availableSkills)).not.toContain(envRoot);
      expect(JSON.stringify(initial.availableSkills)).not.toContain(pluginRoot);
      expect(setSpy).not.toHaveBeenCalled();

      const plannerReq = {
        version: 1 as const,
        bbProjectId: "beta-project",
        environmentId: "env-beta-1",
        units: [{
          unitKey: "plan-u1",
          role: "planner" as const,
          kind: "readonly" as const,
          tier: "T3" as const,
          domain: "architecture",
          providerId: "claude-code",
          isBug: false,
          extraSkills: [],
        }],
      };
      const plannerCli = await runHarnessCli(
        ["skills", "resolve", "--request-json", JSON.stringify(plannerReq), "--json"],
        { service, pluginDir: pluginRoot },
      );
      expect(plannerCli.exitCode, plannerCli.stderr).toBe(0);
      const plannerParsed = JSON.parse(plannerCli.stdout!);
      expect(plannerParsed.units[0].skills.map((s: { name: string }) => s.name)).toEqual([
        "global-agent-guardrails", "plan-wave", "before-building", "risky-changes",
      ]);
      expect(setSpy).not.toHaveBeenCalled();

      // Help documents planner policy usage
      const helpOut = await runHarnessCli(["help"], { service, pluginDir: pluginRoot });
      expect(helpOut.stdout).toContain("bb harness skills resolve --request-json <json> [--json]");
      expect(helpOut.stdout).toContain("planner");

      // 2. Save/read roundtrip + optimistic revision conflict + KV write error recovery
      const saved = await service.profiles_update({
        expectedRevision: 0,
        patch: {
          projects: {
            "beta-project": {
              skills: { always: ["project:beta-guide"], byDomain: {} },
            },
          },
        },
      });
      expect(saved.profiles.revision).toBe(1);
      expect((await service.profiles_get(null)).profiles).toEqual(saved.profiles);

      // Stale revision rejected
      await expect(service.profiles_update({
        expectedRevision: 0,
        patch: { roles: { worker: ["tdd"] } },
      })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });

      // Write failure does not corrupt state
      failNextWrite = true;
      await expect(service.profiles_update({
        expectedRevision: 1,
        patch: { roles: { worker: ["tdd"] } },
      })).rejects.toThrow("Simulated KV write failure");
      expect((await service.profiles_get(null)).profiles.revision).toBe(1);

      // 3. Dispatch execute + replay (no extra spawn) + policy bump invalidates idempotencyKey
      const execReq = {
        pluginDir: pluginRoot,
        environmentId: "env-beta-1",
        usedTokens: 1000,
        modelContextWindow: 200_000,
        manifest: {
          taskKey: "BET-1",
          request: "Implement beta feature",
          projectId: "beta-project",
          units: [{
            id: "u1",
            title: "Beta unit",
            kind: "code" as const,
            tier: "T2" as const,
            domain: "backend",
            ownedPaths: ["src/beta.ts"],
            verifyCmd: "npm test",
            prompt: "Build beta feature",
          }],
        },
      };
      const exec1 = await service.dispatch_execute(execReq);
      expect(exec1.status).toBe("executed");
      expect(spawnThread).toHaveBeenCalledTimes(1);
      const execReplay = await service.dispatch_execute(execReq);
      expect(execReplay.status).toBe("duplicate-dispatch");
      expect(execReplay.duplicateDispatch).toBe(true);
      expect(spawnThread).toHaveBeenCalledTimes(1);
      if (execReplay.prepared.ready) {
        expect(execReplay.prepared.skillPolicyRevision).toBe(1);
        expect(execReplay.prepared.units[0]!.skills.skillNames).toContain("beta-guide");
      }

      // 4. Expired / modified catalog on disk immediately updates SHA-256 without stale cache
      const workerReq = {
        version: 1 as const,
        bbProjectId: "beta-project",
        environmentId: "env-beta-1",
        units: [{
          unitKey: "u1",
          role: "worker" as const,
          kind: "code" as const,
          tier: "T2" as const,
          domain: "backend",
          providerId: "claude-code",
          isBug: false,
          extraSkills: [],
        }],
      };
      const beforeEdit = await service.skills_resolve(workerReq);
      const shaBefore = "skills" in beforeEdit.units[0]! ? beforeEdit.units[0]!.skills.find((s) => s.name === "beta-guide")!.sha256 : "";
      await writeFile(customSkillFile, "---\nname: beta-guide\ndescription: Beta guide\n---\n# v2-updated\n", "utf8");
      const afterEdit = await service.skills_resolve(workerReq);
      const shaAfter = "skills" in afterEdit.units[0]! ? afterEdit.units[0]!.skills.find((s) => s.name === "beta-guide")!.sha256 : "";
      expect(shaAfter).not.toBe(shaBefore);

      // 5. Duplicate identity in catalog withdraws entry -> unit error skill_missing
      duplicateSkill = true;
      const dupRes = await service.skills_resolve(workerReq);
      expect("error" in dupRes.units[0]!).toBe(true);
      if ("error" in dupRes.units[0]!) {
        expect(dupRes.units[0]!.error.code).toBe("skill_missing");
      }
      duplicateSkill = false;

      // 6. Host change -> remote_host_unavailable (fail-closed)
      currentHostId = "host-remote-2";
      await expect(service.skills_resolve(workerReq)).rejects.toMatchObject({ code: "remote_host_unavailable" });
      const remoteGet = await service.profiles_get({ bbProjectId: "beta-project", environmentId: "env-beta-1" });
      expect(remoteGet.catalogStatus).toMatchObject({ ok: false, code: "remote_host_unavailable" });
      expect(remoteGet.availableSkills).toEqual([]);
      currentHostId = "host-local-1";

      // 7. CLI unavailable -> exit 1 with typed error code
      cliShouldFail = true;
      const unavailCli = await runHarnessCli(
        ["skills", "resolve", "--request-json", JSON.stringify(workerReq), "--json"],
        { service, pluginDir: pluginRoot },
      );
      expect(unavailCli.exitCode).toBe(1);
      expect(JSON.parse(unavailCli.stderr!).code).toBe("environment_unavailable");
      cliShouldFail = false;

      // 8. Invalid JSON, missing flag, oversized payload and secret-like payload rejected cleanly
      expect((await runHarnessCli(["skills", "resolve", "--json"], { service, pluginDir: pluginRoot })).exitCode).toBe(1);
      expect((await runHarnessCli(["skills", "resolve", "--request-json", "{bad", "--json"], { service, pluginDir: pluginRoot })).exitCode).toBe(1);
      expect((await runHarnessCli(["skills", "resolve", "--request-json", JSON.stringify({ version: 2 }), "--json"], { service, pluginDir: pluginRoot })).exitCode).toBe(1);
      expect((await runHarnessCli(["skills", "resolve", "--request-json", "x".repeat(70_000), "--json"], { service, pluginDir: pluginRoot })).exitCode).toBe(1);
      const secretToken = ["sk", "-", "z".repeat(24)].join("");
      const secretCli = await runHarnessCli(["skills", "resolve", "--request-json", JSON.stringify({ note: secretToken }), "--json"], { service, pluginDir: pluginRoot });
      expect(secretCli.exitCode).toBe(1);
      expect(secretCli.stderr).not.toContain(secretToken);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CP-WIRE · capacity server wiring, real scheduler, CLI/RPC and lifecycle", () => {
  const healthySample = (hostId: string, nowMs: number, overrides: Record<string, unknown> = {}) => ({
    sampleId: "smp_cpwire_001",
    hostId,
    observedAtMs: nowMs,
    cpu: { load1: 1.5, cores: 8, ratio: 0.1875 },
    ram: { available: 12 * 1024 ** 3, total: 16 * 1024 ** 3 },
    volumes: [{ id: "vol_workspace", free: 180 * 1024 ** 3, total: 256 * 1024 ** 3 }],
    pids: { current: 120, max: 4096 },
    bb: { globalLimit: 22, hostLimit: 12, globalUsed: 2, hostUsed: 0 },
    pools: [{ poolKey: "pool-alpha", state: "green" as const, usedPercent: 25, readyCount: 3, exhausted: false }],
    quality: {
      host: "ok" as const,
      cpu: "ok" as const,
      ram: "ok" as const,
      volumes: "ok" as const,
      pids: "ok" as const,
      bb: "ok" as const,
      pools: "ok" as const,
      cgroup: "ok" as const,
      overall: "ok" as const,
    },
    blocked: false,
    blockingReasons: [],
    ...overrides,
  });

  it("starts real server without test timer injection, defaults OFF/OFF, rejects invalid profile and handles consumer_unavailable", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createHarnessService({ store, localHostId: "host-wire-1" });

    // RPC contract exposes only the 4 capacity RPCs and never a free-payload admission RPC
    expect(Object.keys(rpcContract)).toEqual(expect.arrayContaining([
      "capacity_status", "capacity_update", "capacity_control", "capacity_decide",
    ]));
    expect(Object.keys(rpcContract)).not.toContain("capacity_admit");
    expect(Object.keys(rpcContract)).not.toContain("capacity_exec");

    // Initial state is OFF/OFF and ready
    const initial = await service.capacity_status(null);
    expect(initial.hostId).toBe("host-wire-1");
    expect(initial.revision).toBe(0);
    expect(initial.policy.pumpEnabled).toBe(false);
    expect(initial.policy.autoPlanEnabled).toBe(false);
    expect(initial.policy.mode).toBe("ready");

    // Consumer absent -> consumer_unavailable without crashing
    const startRes = await service.startCapacityRuntime({ wakeImmediately: true });
    expect(startRes.started).toBe(false);
    expect(startRes.reason).toBe("consumer_unavailable");
    const wakeRes = await service.wakeCapacityRuntime("manual", { immediate: true });
    expect(wakeRes.status).toBe("skipped");
    expect(wakeRes.reason).toBe("consumer_unavailable");

    // Invalid profile rejected cleanly via RPC and CLI, leaving storage untouched
    await expect(service.capacity_update({
      expectedRevision: 0,
      patch: { profile: "ultra-invalid" as never },
    })).rejects.toThrow();
    const badCli = await runHarnessCli(
      ["capacity", "update", "--expected-revision", "0", "--patch-json", JSON.stringify({ profile: "invalid-tier" }), "--json"],
      { service },
    );
    expect(badCli.exitCode).toBe(1);
    expect((await service.capacity_status(null)).revision).toBe(0);

    await service.disposeCapacityRuntime();
  });

  it("wires plugin(bb) RPCs and onDispose lifecycle cleanly without injected timers", async () => {
    const { bb, harness } = createFakePluginHost();
    await plugin(bb);
    try {
      expect(harness.registrations.rpcMethods).toEqual(expect.arrayContaining([
        "capacity_status", "capacity_update", "capacity_control", "capacity_decide",
      ]));
      const res = await harness.callRpc("capacity_status", null) as {
        version: number;
        policy: { pumpEnabled: boolean; autoPlanEnabled: boolean; mode: string };
      };
      expect(res.version).toBe(1);
      expect(res.policy.pumpEnabled).toBe(false);
      expect(res.policy.autoPlanEnabled).toBe(false);
      expect(res.policy.mode).toBe("ready");
    } finally {
      await harness.dispose();
    }
  });

  it("runs full CLI -> storage -> RPC -> reload flow, preserves switches on resume, blocks manual admissions on drain and requires complete inventory for drain zero", async () => {
    const nowMs = 1_760_000_000_000;
    const kv = memoryKv();
    const store1 = createHarnessStore(kv);
    let currentSample = healthySample("host-wire-2", nowMs, {
      bb: { globalLimit: 22, hostLimit: 12, globalUsed: 3, hostUsed: 2 },
    });
    const service1 = createHarnessService({
      store: store1,
      localHostId: "host-wire-2",
      now: () => nowMs,
      capacityDeps: {
        readSample: async () => currentSample,
      },
    });

    // CLI status
    const statusCli = await runHarnessCli(["capacity", "status", "--json"], { service: service1 });
    expect(statusCli.exitCode, statusCli.stderr).toBe(0);
    expect(JSON.parse(statusCli.stdout!).policy.pumpEnabled).toBe(false);

    // CLI update enabling pump (pilot without autoPlan)
    const updateCli = await runHarnessCli(
      ["capacity", "update", "--expected-revision", "0", "--patch-json", JSON.stringify({ profile: "eco", maxWorkers: 8, pumpEnabled: true, autoPlanEnabled: false }), "--json"],
      { service: service1 },
    );
    expect(updateCli.exitCode, updateCli.stderr).toBe(0);
    const updated = JSON.parse(updateCli.stdout!);
    expect(updated.revision).toBe(1);
    expect(updated.policy.profile).toBe("eco");
    expect(updated.policy.pumpEnabled).toBe(true);
    expect(updated.policy.autoPlanEnabled).toBe(false);

    // Pause -> resume preserves both switches
    const pauseCli = await runHarnessCli(["capacity", "pause", "--expected-revision", "1", "--json"], { service: service1 });
    expect(pauseCli.exitCode, pauseCli.stderr).toBe(0);
    expect(JSON.parse(pauseCli.stdout!).policy.mode).toBe("paused");

    const resumeCli = await runHarnessCli(["capacity", "resume", "--expected-revision", "2", "--json"], { service: service1 });
    expect(resumeCli.exitCode, resumeCli.stderr).toBe(0);
    const resumed = JSON.parse(resumeCli.stdout!);
    expect(resumed.policy.mode).toBe("ready");
    expect(resumed.policy.pumpEnabled).toBe(true);
    expect(resumed.policy.autoPlanEnabled).toBe(false);

    // Drain -> blocks manual Harness new-wave admissions while allowing review/rework
    const drainCli = await runHarnessCli(["capacity", "drain", "--expected-revision", "3", "--target-count", "0", "--json"], { service: service1 });
    expect(drainCli.exitCode, drainCli.stderr).toBe(0);
    const draining = JSON.parse(drainCli.stdout!);
    expect(draining.policy.mode).toBe("draining");
    expect(draining.revision).toBe(4);
    // hostUsed = 2 -> cannot confirm zero
    expect(draining.drain?.complete).toBe(false);

    // Manual new-wave dispatch blocked while draining
    const manualNewWave = await service1.dispatch_prepare({
      usedTokens: 1000,
      modelContextWindow: 200_000,
      manifest: {
        taskKey: "CPW-1",
        request: "New manual wave while draining",
        operationKind: "new-wave",
        units: [{
          id: "u1",
          title: "Unit 1",
          kind: "code",
          tier: "T2",
          domain: "backend",
          ownedPaths: ["src/a.ts"],
          verifyCmd: "npm test",
          prompt: "Do work",
        }],
      },
    });
    expect(manualNewWave.ready).toBe(false);
    if (!manualNewWave.ready) {
      expect(manualNewWave.blockedBy).toBe("capacity-draining");
    }

    // Review continuation is NOT blocked by draining
    const reviewDispatch = await service1.dispatch_prepare({
      usedTokens: 1000,
      modelContextWindow: 200_000,
      manifest: {
        taskKey: "CPW-1",
        request: "Review existing lot while draining",
        operationKind: "review",
        units: [{
          id: "u-rev",
          title: "Review unit",
          kind: "readonly",
          tier: "T2",
          domain: "backend",
          ownedPaths: ["src/a.ts"],
          verifyCmd: "npm test",
          prompt: "Review work",
        }],
      },
    });
    expect(reviewDispatch.ready).toBe(true);

    // Incomplete inventory (bb.quality = unknown) must NEVER confirm zero even if hostUsed=0
    currentSample = healthySample("host-wire-2", nowMs, {
      bb: { globalLimit: 22, hostLimit: 12, globalUsed: 0, hostUsed: 0 },
      quality: {
        host: "ok", cpu: "ok", ram: "ok", volumes: "ok", pids: "ok",
        bb: "unknown", pools: "ok", cgroup: "ok", overall: "blocked",
      },
      blocked: true,
    });
    const incompleteDrain = await service1.capacity_status(null);
    expect(incompleteDrain.drain?.complete).toBe(false);

    // Complete inventory + hostUsed=0 + queue.running=0 -> confirms drain complete
    currentSample = healthySample("host-wire-2", nowMs, {
      bb: { globalLimit: 22, hostLimit: 12, globalUsed: 0, hostUsed: 0 },
    });
    const completeDrain = await service1.capacity_status(null);
    expect(completeDrain.drain?.complete).toBe(true);

    // Simulate reload: fresh store + fresh service over the same KV
    const service2 = createHarnessService({
      store: createHarnessStore(kv),
      localHostId: "host-wire-2",
      now: () => nowMs,
      capacityDeps: { readSample: async () => currentSample },
    });
    const reloaded = await service2.capacity_status(null);
    expect(reloaded.revision).toBe(4);
    expect(reloaded.policy.profile).toBe("eco");
    expect(reloaded.policy.maxWorkers).toBe(8);
    expect(reloaded.policy.mode).toBe("draining");
    expect(reloaded.policy.pumpEnabled).toBe(true);
    expect(reloaded.policy.autoPlanEnabled).toBe(false);

    await service1.disposeCapacityRuntime();
    await service2.disposeCapacityRuntime();
  });

  it("enforces optimistic revision conflict across two replicas during drain, idempotent legacy migration and pre-cutover cap 16", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp-wire-replicas-"));
    try {
      const kv = memoryKv();
      // Seed legacy executionPolicy with maxSlots=16 and intakeAutoLaunch=true
      await kv.set("harness:team", {
        activeTemplateId: DEFAULT_TEAM_TEMPLATES[0].id,
        roleOverrides: {},
        dualReview: false,
        executionPolicy: { maxSlots: 16, intakeAutoLaunch: true },
        cascadeRevision: 1,
      });

      const storeA = createHarnessStore(kv, undefined, { capacityLockDir: dir });
      const storeB = createHarnessStore(kv, undefined, { capacityLockDir: dir });

      // Pre-cutover client limited to 16 workers
      const serviceA = createHarnessService({
        store: storeA,
        localHostId: "host-replica",
        capacityDeps: { engineLimits: { maxWorkers: 16 } },
      });
      const serviceB = createHarnessService({
        store: storeB,
        localHostId: "host-replica",
        capacityDeps: { engineLimits: { maxWorkers: 16 } },
      });

      // Repeated reads migrate idempotently without activating pump and clamp to pre-cutover limit 16
      const read1 = await serviceA.capacity_status(null);
      const read2 = await serviceB.capacity_status(null);
      expect(read1.policy.maxWorkers).toBe(16);
      expect(read1.policy.pumpEnabled).toBe(false);
      expect(read1.policy.autoPlanEnabled).toBe(false);
      expect(read1.revision).toBe(1);
      expect(read2).toEqual(read1);

      // Exceeding pre-cutover client limit 16 is rejected
      await expect(serviceA.capacity_update({
        expectedRevision: 1,
        patch: { maxWorkers: 20 },
      })).rejects.toMatchObject({ code: "engine_limit_exceeded" });

      // Concurrent update vs drain on revision 1 -> exactly one wins, one fails with revision_conflict
      const [resA, resB] = await Promise.allSettled([
        serviceA.capacity_update({ expectedRevision: 1, patch: { maxWorkers: 12 } }),
        serviceB.capacity_control({ expectedRevision: 1, action: "drain", targetCount: 0 }),
      ]);
      const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
      const rejected = [resA, resB].filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "revision_conflict" });

      // Subsequent legacy team write never overwrites persisted capacity config
      const beforeLegacy = await serviceA.capacity_status(null);
      expect(beforeLegacy.revision).toBe(2);
      await serviceA.team_set_execution_policy({ maxSlots: 12, intakeAutoLaunch: true });
      const afterLegacy = await serviceA.capacity_status(null);
      expect(afterLegacy.revision).toBe(2);
      expect(afterLegacy.policy.pumpEnabled).toBe(false);

      await serviceA.disposeCapacityRuntime();
      await serviceB.disposeCapacityRuntime();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs intake ticks only when pumpEnabled && mode=ready with FIFO order, pilot-without-plans, partial telemetry and synthetic multilingual names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp-wire-runtime-"));
    try {
      const repoDir = join(dir, "repo-alpha");
      const execDir = join(dir, "exec");
      const scriptPath = join(execDir, "capacity-consumer.mjs");
      await mkdir(repoDir, { recursive: true });
      await mkdir(execDir, { recursive: true });
      await writeFile(scriptPath, "// stub\n", "utf8");

      const nowMs = 1_760_000_100_000;
      const kv = memoryKv();
      const store = createHarnessStore(kv);
      const admittedTasks: string[] = [];
      const draftCalls: unknown[] = [];
      let snapshotPolicyRevision = 0;

      const service = createHarnessService({
        store,
        localHostId: "host-fifo",
        now: () => nowMs,
        listDiscoveredProjects: async () => ({
          projects: [{ prefix: "SYN", name: "Projeto Águia · プロジェクト · Проект", bbProjectId: "syn-1", repo: repoDir }],
          warnings: [],
        }),
        capacityDeps: {
          readSample: async () => healthySample("host-fifo", nowMs, {
            // Partial telemetry: cgroup unsupported on non-linux host, overall degraded (not blocked)
            quality: {
              host: "ok", cpu: "ok", ram: "ok", volumes: "ok", pids: "unsupported",
              bb: "ok", pools: "ok", cgroup: "unsupported", overall: "degraded",
            },
            pids: { current: null, max: null },
          }),
          executor: {
            id: "exec-fifo-1",
            hostId: "host-fifo",
            executablePath: process.execPath,
            scriptPath,
            protocolVersion: 1,
            allowedRoots: [repoDir],
            allowedExecutorRoots: [execDir],
          },
          commandRunner: async (req) => {
            const env = JSON.parse(req.stdin) as { command: string; payload: Record<string, unknown> };
            if (env.command === "snapshot") {
              return {
                exitCode: 0,
                stderr: "",
                stdout: JSON.stringify({
                  version: 1,
                  ok: true,
                  command: "snapshot",
                  hostId: "host-fifo",
                  data: {
                    snapshot: {
                      version: 1,
                      hostId: "host-fifo",
                      policyRevision: snapshotPolicyRevision,
                      epoch: 1,
                      observedAtMs: nowMs,
                      candidates: [
                        {
                          project: "Projeto Águia · プロジェクト · Проект",
                          task: "SYN-101",
                          repo: repoDir,
                          wave: 1,
                          targetRef: "refs/heads/main",
                          baseSha: "a".repeat(40),
                          planRef: {
                            id: "plan-syn-101",
                            planHash: "b".repeat(64),
                            baseSha: "a".repeat(40),
                            approved: true,
                            approvalSource: "owner",
                            approvalId: "apr-syn-101",
                            updatedAtMs: nowMs - 1000,
                          },
                        },
                        {
                          project: "Projeto Águia · プロジェクト · Проект",
                          task: "SYN-102",
                          repo: repoDir,
                          wave: 1,
                          targetRef: "refs/heads/main",
                          baseSha: "a".repeat(40),
                          planRef: {
                            id: "plan-syn-102",
                            planHash: "c".repeat(64),
                            baseSha: "a".repeat(40),
                            approved: true,
                            approvalSource: "owner",
                            approvalId: "apr-syn-102",
                            updatedAtMs: nowMs - 1000,
                          },
                        },
                      ],
                      pendingReviews: [],
                      unplannedTasks: [
                        {
                          project: "Projeto Águia · プロジェクト · Проект",
                          task: "SYN-103",
                          repo: repoDir,
                          baseSha: "a".repeat(40),
                        },
                      ],
                    },
                  },
                }),
              };
            }
            if (env.command === "admit") {
              const intent = env.payload.intent as { task: string };
              admittedTasks.push(intent.task);
              return {
                exitCode: 0,
                stderr: "",
                stdout: JSON.stringify({
                  version: 1,
                  ok: true,
                  command: "admit",
                  hostId: "host-fifo",
                  data: { status: "acked", runId: `run-${intent.task}` },
                }),
              };
            }
            if (env.command === "draft") {
              draftCalls.push(env.payload);
              return {
                exitCode: 0,
                stderr: "",
                stdout: JSON.stringify({
                  version: 1,
                  ok: true,
                  command: "draft",
                  hostId: "host-fifo",
                  data: { status: "created" },
                }),
              };
            }
            return { exitCode: 1, stdout: "", stderr: "unexpected" };
          },
        },
      });

      // 1. Default OFF/OFF: wake must NOT admit anything or draft plans
      const started = await service.startCapacityRuntime({ wakeImmediately: true });
      expect(started.started).toBe(true);
      expect(admittedTasks).toEqual([]);
      expect(draftCalls).toEqual([]);

      // 2. Enable pumpEnabled=true, keep autoPlanEnabled=false (pilot without plans)
      await service.capacity_update({
        expectedRevision: 0,
        patch: { pumpEnabled: true, autoPlanEnabled: false },
      });
      snapshotPolicyRevision = 1;
      const tickRes = await service.wakeCapacityRuntime("manual", { immediate: true });
      expect(tickRes.admitted).toHaveLength(2);
      expect(admittedTasks).toEqual(["SYN-101", "SYN-102"]);
      expect(draftCalls).toEqual([]);

      // 3. Pause suspends pump and drafts even if autoPlanEnabled is true
      await service.capacity_update({
        expectedRevision: 1,
        patch: { autoPlanEnabled: true },
      });
      await service.capacity_control({
        expectedRevision: 2,
        action: "pause",
      });
      snapshotPolicyRevision = 3;
      const pausedTick = await service.wakeCapacityRuntime("manual", { immediate: true });
      expect(pausedTick.admitted).toEqual([]);
      expect(draftCalls).toEqual([]);

      await service.disposeCapacityRuntime();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unauthorized extraSkills in skills_resolve even when unitKey starts with preview:, while skills_preview resolves drafts (BBP-154)", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createHarnessService({ store, pluginDir: process.cwd() });

    const request = {
      version: 1 as const,
      bbProjectId: "portable-package",
      environmentId: "portable-package",
      units: [
        {
          unitKey: "preview:worker",
          role: "worker" as const,
          kind: "code" as const,
          tier: "T2" as const,
          domain: "general",
          providerId: "generic",
          isBug: false,
          extraSkills: ["cross-review"],
        },
      ],
    };

    const strictRes = await service.skills_resolve(request);
    const strictUnit = strictRes.units[0];
    expect(strictUnit && "error" in strictUnit).toBe(true);
    if (strictUnit && "error" in strictUnit) {
      expect(strictUnit.error.code).toBe("skill_forbidden");
    }

    const cliRes = await runHarnessCli(
      ["skills", "resolve", "--request-json", JSON.stringify(request), "--json"],
      { service },
    );
    expect(cliRes.exitCode, cliRes.stderr).toBe(0);
    const cliPayload = JSON.parse(cliRes.stdout!);
    expect(cliPayload.units[0].error?.code).toBe("skill_forbidden");

    const previewRes = await service.skills_preview(request);
    const previewUnit = previewRes.units[0];
    expect(previewUnit && "skills" in previewUnit).toBe(true);
    if (previewUnit && "skills" in previewUnit) {
      expect(previewUnit.skills.map((s) => s.name)).toContain("cross-review");
    }
  });

  it("enforces owner uid and 0700 directory privacy for capacity decide --input-file and avoids shared tmpdir default (BBP-157)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp-input-perm-"));
    const payload = JSON.stringify({
      version: 1,
      ledger: { epoch: 1, leases: [], tickets: [], claims: [] },
      request: {
        id: "req-perm-1",
        phase: "worker",
        runId: "run-perm-1",
        tier: "T2",
        routes: [{ modelId: "model-a", poolKey: "pool-a", lab: "lab-a" }],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u1", tier: "T2" }],
      },
    });
    try {
      const kv = memoryKv();
      const service = createHarnessService({ store: createHarnessStore(kv), localHostId: "host-perm" });

      // 1. Directory with group/other permissions (0755) is rejected
      const openDir = join(dir, "open-dir");
      await mkdir(openDir, { mode: 0o755 });
      await chmod(openDir, 0o755);
      const fileInOpenDir = join(openDir, "req.json");
      await writeFile(fileInOpenDir, payload, { mode: 0o600 });
      await chmod(fileInOpenDir, 0o600);

      const openDirRes = await runHarnessCli(
        ["capacity", "decide", "--input-file", fileInOpenDir, "--json"],
        { service, capacityInputDir: openDir },
      );
      expect(openDirRes.exitCode).toBe(1);
      expect(JSON.parse(openDirRes.stderr!).code).toBe("insecure_dir_permissions");

      // 2. Private 0700 directory + 0600 file owned by another uid is rejected
      const privateDir = join(dir, "private-dir");
      await mkdir(privateDir, { mode: 0o700 });
      await chmod(privateDir, 0o700);
      const validFile = join(privateDir, "req.json");
      await writeFile(validFile, payload, { mode: 0o600 });
      await chmod(validFile, 0o600);

      if (typeof process.getuid === "function") {
        const currentUid = process.getuid();
        const uidSpy = vi.spyOn(process, "getuid").mockReturnValue(currentUid + 12345);
        try {
          const wrongOwnerRes = await runHarnessCli(
            ["capacity", "decide", "--input-file", validFile, "--json"],
            { service, capacityInputDir: privateDir },
          );
          expect(wrongOwnerRes.exitCode).toBe(1);
          expect(["untrusted_dir_owner", "untrusted_file_owner"]).toContain(JSON.parse(wrongOwnerRes.stderr!).code);
        } finally {
          uidSpy.mockRestore();
        }
      }

      // 3. Default directory (when capacityInputDir omitted) is NOT shared tmpdir/bb-harness-capacity
      const sharedLegacyDir = join(tmpdir(), "bb-harness-capacity");
      await mkdir(sharedLegacyDir, { recursive: true, mode: 0o700 });
      const legacyFile = join(sharedLegacyDir, `legacy-${Date.now()}.json`);
      await writeFile(legacyFile, payload, { mode: 0o600 });
      try {
        const legacyRes = await runHarnessCli(
          ["capacity", "decide", "--input-file", legacyFile, "--json"],
          { service },
        );
        expect(legacyRes.exitCode).toBe(1);
        expect(JSON.parse(legacyRes.stderr!).code).toBe("path_outside_allowed_dir");
      } finally {
        await rm(legacyFile, { force: true });
      }

      // 4. Valid 0700 dir + 0600 file owned by current user succeeds
      const okRes = await runHarnessCli(
        ["capacity", "decide", "--input-file", validFile, "--json"],
        { service, capacityInputDir: privateDir },
      );
      expect(okRes.exitCode, okRes.stderr).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("wires real sensorsDeps in plugin(bb) so capacity_status reads live host CPU/RAM/volume telemetry (BBP-159)", async () => {
    const { bb, harness } = createFakePluginHost();
    await plugin(bb);
    try {
      expect(harness.registrations.rpcMethods).toContain("skills_preview");
      const status = await harness.callRpc("capacity_status", null) as {
        sample: {
          cpu: { cores: number | null; load1: number | null };
          ram: { total: number | null; available: number | null };
          volumes: Array<{ id: string; free: number; total: number }>;
        } | null;
      };
      expect(status.sample).not.toBeNull();
      expect(status.sample!.cpu.cores).toBeGreaterThan(0);
      expect(status.sample!.ram.total).toBeGreaterThan(0);
      expect(status.sample!.volumes.length).toBeGreaterThan(0);
    } finally {
      await harness.dispose();
    }

    // Also prove createProductionCapacityDeps parses concurrency-limit, paginated threads and pool summary end-to-end
    const bbCalls: string[][] = [];
    const prodDeps = createProductionCapacityDeps({
      localHostId: "host-prod-test",
      authorizedRoots: [process.cwd()],
      runBbJson: async (args) => {
        bbCalls.push(args);
        if (args[0] === "concurrency-limit") {
          return JSON.stringify({
            globalLimit: 22,
            hosts: [{ id: "host-prod-test", effectiveLimit: 12, status: "online" }],
          });
        }
        if (args[0] === "thread") {
          if (!args.includes("--cursor")) {
            return JSON.stringify({
              threads: [{ id: "thr_1", hostId: "host-prod-test", status: "running" }],
              nextCursor: "page-2",
              hasMore: true,
            });
          }
          return JSON.stringify({
            threads: [{ id: "thr_2", hostId: "host-other", status: "running" }],
            nextCursor: null,
            hasMore: false,
          });
        }
        if (args[0] === "pool") {
          return JSON.stringify({
            providers: {
              "lab-alpha": { state: "green", usedPercent: 20, readyCount: 3, exhausted: false },
            },
          });
        }
        throw new Error(`Unexpected bb call: ${args.join(" ")}`);
      },
    });
    const service = createHarnessService({
      store: createHarnessStore(memoryKv()),
      localHostId: "host-prod-test",
      capacityDeps: prodDeps,
    });
    const prodStatus = await service.capacity_status(null);
    expect(prodStatus.sample).not.toBeNull();
    expect(prodStatus.sample!.bb.globalLimit).toBe(22);
    expect(prodStatus.sample!.bb.hostLimit).toBe(12);
    expect(prodStatus.sample!.bb.globalUsed).toBe(2);
    expect(prodStatus.sample!.bb.hostUsed).toBe(1);
    expect(prodStatus.sample!.bb.complete).toBe(true);
    expect(prodStatus.sample!.volumes.length).toBeGreaterThan(0);
    expect(bbCalls.some((c) => c[0] === "concurrency-limit")).toBe(true);
    expect(bbCalls.some((c) => c[0] === "thread" && c.includes("page-2"))).toBe(true);
    expect(bbCalls.some((c) => c[0] === "pool")).toBe(true);
    await service.disposeCapacityRuntime();
  });

  it("fails closed in dispatch_prepare for new-wave when store.getCapacityConfig throws (BBP-161)", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const failingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      getCapacityConfig: vi.fn(async () => {
        throw new Error("KV backend temporarily unavailable");
      }),
    });
    const service = createHarnessService({
      store: failingStore,
      localHostId: "host-fail-closed",
    });

    const prepared = await service.dispatch_prepare({
      usedTokens: 1000,
      modelContextWindow: 200_000,
      manifest: {
        taskKey: "CPW-161",
        request: "New wave when capacity store fails",
        operationKind: "new-wave",
        units: [{
          id: "u1",
          title: "Unit 1",
          kind: "code",
          tier: "T2",
          domain: "backend",
          ownedPaths: ["src/a.ts"],
          verifyCmd: "npm test",
          prompt: "Do work",
        }],
      },
    });
    expect(prepared.ready).toBe(false);
    if (!prepared.ready) {
      expect(prepared.blockedBy).toBe("capacity-unavailable");
    }
  });
});


it("serializes an RPC routing upsert racing a CLI routing set on the shared service", async () => {
  const map = new Map<string, unknown>();
  const kv = {
    async get(key: string) {
      const v = map.get(key);
      await new Promise((r) => setTimeout(r, 5));
      return v;
    },
    async set(key: string, value: unknown) {
      await new Promise((r) => setTimeout(r, 5));
      map.set(key, value);
    },
  };
  const service = serializeRoutingService(createDeliveryRoutingService(kv as never));
  const handlers = createRoutingRpcHandlers(service);
  const empty = {
    version: 1,
    profiles: { local: null, queued: null, draft: null, pushed: null, published: null },
  };
  const rpc = handlers.routing_config_upsert({ bbProjectId: "proj-a", routing: empty as never }).catch((e) => e);
  const cli = service
    .setProfileTarget({ bbProjectId: "proj-b", profile: "local", target: { kind: "none" } as never })
    .catch((e) => e);
  await Promise.all([rpc, cli]);
  const store = await service.getStore();
  const keys = Object.keys(store.projects);
  // Either both landed (serialised) or the loser failed explicitly; never a silent lost write.
  const results = await Promise.all([rpc, cli]);
  const failures = results.filter((r) => r instanceof Error).length;
  expect(keys.length + failures).toBeGreaterThanOrEqual(2);
  expect(typeof runRoutingCli).toBe("function");
});

describe("HAR-734 r2 · skillCatalogAuthorizedRoots no bootstrap e normalização HARNESS_RELEASES_ROOT", () => {
  const home = "/fixture/home";

  it("sem env devolve raízes canónicas explícitas, incluindo current/skills", () => {
    const roots = resolveDefaultSkillCatalogAuthorizedRoots({}, home);
    expect(roots.userProviderRoots).toEqual([
      "/fixture/home/.claude/skills",
      "/fixture/home/.agents/skills",
      "/fixture/home/.codex/skills",
      "/fixture/home/.bb-main/harness-releases/current/skills",
    ]);
  });

  it("concorda com resolveHarnessReleasesRoot para normal, espaços, vazio e relativo (fail-closed)", () => {
    const fallback = "/fixture/home/.bb-main/harness-releases";
    for (const [envVal, expected] of [
      ["/rel", "/rel"],
      [" /rel ", "/rel"],
      ["", fallback],
      ["   ", fallback],
      ["rel/path", fallback],
    ] as const) {
      const env: NodeJS.ProcessEnv = { HARNESS_RELEASES_ROOT: envVal };
      expect(resolveHarnessReleasesRoot(undefined, env, home)).toBe(expected);
      expect(resolveDefaultSkillCatalogAuthorizedRoots(env, home).userProviderRoots?.at(-1)).toBe(
        join(expected, "current", "skills"),
      );
    }
  });

  it("lista explícita restringe estritamente sem alargar a releases, aceita delimiter e falha fechada com []", () => {
    expect(
      resolveDefaultSkillCatalogAuthorizedRoots({ BB_HARNESS_SKILL_USER_PROVIDER_ROOTS: "/custom/skills" }, home)
        .userProviderRoots,
    ).toEqual(["/custom/skills"]);
    expect(
      resolveDefaultSkillCatalogAuthorizedRoots({ BB_HARNESS_SKILL_USER_PROVIDER_ROOTS: "/a:rel/b: :/c" }, home)
        .userProviderRoots,
    ).toEqual(["/a", "/c"]);
    expect(
      resolveDefaultSkillCatalogAuthorizedRoots({ BB_HARNESS_SKILL_USER_PROVIDER_ROOTS: "" }, home).userProviderRoots,
    ).toEqual([]);
    expect(
      resolveDefaultSkillCatalogAuthorizedRoots({ BB_HARNESS_SKILL_USER_PROVIDER_ROOTS: "   " }, home).userProviderRoots,
    ).toEqual([]);
    expect(
      resolveDefaultSkillCatalogAuthorizedRoots({ BB_HARNESS_SKILL_USER_PROVIDER_ROOTS: "rel/x" }, home)
        .userProviderRoots,
    ).toEqual([]);
  });

  it("userBbRoots e pluginRoots só aparecem quando definidas, com a mesma semântica fail-closed", () => {
    expect(resolveDefaultSkillCatalogAuthorizedRoots({}, home)).not.toHaveProperty("userBbRoots");
    expect(resolveDefaultSkillCatalogAuthorizedRoots({}, home)).not.toHaveProperty("pluginRoots");
    const roots = resolveDefaultSkillCatalogAuthorizedRoots(
      {
        BB_HARNESS_SKILL_USER_BB_ROOTS: "/bb/skills",
        BB_HARNESS_SKILL_PLUGIN_ROOTS: "",
      },
      home,
    );
    expect(roots.userBbRoots).toEqual(["/bb/skills"]);
    expect(roots.pluginRoots).toEqual([]);
  });

  it("resolveDefaultRoleCatalogPath usa a mesma normalização de HARNESS_RELEASES_ROOT", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "har734-role-catalog-"));
    try {
      const catalogPath = join(tmp, "current", "locais", "fluxo", "model-catalog.json");
      await mkdir(join(tmp, "current", "locais", "fluxo"), { recursive: true });
      await writeFile(catalogPath, "{}");
      expect(resolveDefaultRoleCatalogPath({ HARNESS_RELEASES_ROOT: ` ${tmp} ` }, home)).toBe(catalogPath);
      expect(resolveDefaultRoleCatalogPath({ HARNESS_RELEASES_ROOT: "rel/path" }, home)).toBe(
        join(home, ".agents", "locais", "fluxo", "model-catalog.json"),
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("bootstrap real plugin(bb) passa skillCatalogAuthorizedRoots explícito a createHarnessService", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "har734-bootstrap-wire-"));
    const repoDir = join(tmp, "repo");
    const allowedRoot = join(tmp, "allowed-skills");
    const blockedRoot = join(tmp, "blocked-skills");
    const allowedSkill = join(allowedRoot, "ok-skill", "SKILL.md");
    const blockedSkill = join(blockedRoot, "no-skill", "SKILL.md");
    await mkdir(repoDir, { recursive: true });
    await mkdir(join(allowedRoot, "ok-skill"), { recursive: true });
    await mkdir(join(blockedRoot, "no-skill"), { recursive: true });
    await writeFile(allowedSkill, "# Allowed\n");
    await writeFile(blockedSkill, "# Blocked\n");

    const prevProviderRoots = process.env.BB_HARNESS_SKILL_USER_PROVIDER_ROOTS;
    const prevHostId = process.env.BB_HOST_ID;
    process.env.BB_HARNESS_SKILL_USER_PROVIDER_ROOTS = allowedRoot;
    process.env.BB_HOST_ID = "host-local";

    const execFileMock = vi.mocked(execFile);
    execFileMock.mockImplementation(((_file: unknown, ...rest: unknown[]) => {
      const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
      const callback = rest.at(-1) as ((err: Error | null, stdout: string, stderr: string) => void) | undefined;
      let stdout = "{}";
      if (args[0] === "environment" && args[1] === "show") {
        stdout = JSON.stringify({
          id: "env-boot",
          projectId: "proj-boot",
          hostId: "host-local",
          path: repoDir,
          status: "ready",
        });
      } else if (args[0] === "skill" && args[1] === "list") {
        stdout = JSON.stringify({
          skills: [
            { id: "sk_ok", name: "ok-skill", scope: "provider-user", providers: ["codex"], filePath: allowedSkill },
            { id: "sk_no", name: "no-skill", scope: "provider-user", providers: ["codex"], filePath: blockedSkill },
          ],
        });
      }
      if (typeof callback === "function") {
        queueMicrotask(() => callback(null, stdout, ""));
      }
      return {} as ReturnType<typeof execFile>;
    }) as typeof execFile);

    const { bb, harness } = createFakePluginHost();
    try {
      await plugin(bb);
      const res = (await harness.callRpc("profiles_get", {
        bbProjectId: "proj-boot",
        environmentId: "env-boot",
      })) as {
        availableSkills: Array<{ id: string }>;
        catalogStatus: { ok: boolean; code?: string; message?: string };
      };
      expect(res.catalogStatus).toEqual({ ok: true });
      expect(res.availableSkills.map((s) => s.id)).toEqual(["sk_ok"]);
    } finally {
      await harness.dispose();
      execFileMock.mockReset();
      if (prevProviderRoots === undefined) delete process.env.BB_HARNESS_SKILL_USER_PROVIDER_ROOTS;
      else process.env.BB_HARNESS_SKILL_USER_PROVIDER_ROOTS = prevProviderRoots;
      if (prevHostId === undefined) delete process.env.BB_HOST_ID;
      else process.env.BB_HOST_ID = prevHostId;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
