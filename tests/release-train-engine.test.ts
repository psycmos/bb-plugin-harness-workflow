import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireAtomicFileLock,
  buildGraphFlowEventKey,
  computeAttestationContentDigest,
  createDefaultReleaseTrainStore,
  createDefaultRepoConfig,
  createReleaseTrainEngine,
  executeTrainDelivery,
  ReleaseTrainLockBusyError,
  ReleaseTrainLockLostError,
  type AttentionProposalEvent,
  type ReleaseTrainStore,
} from "../src/release-train";
import {
  createHarnessStore,
  KV_VALUE_LIMIT,
  ReleaseTrainRevisionConflictError,
  type KvLike,
} from "../src/server/storage";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeAndCommit(repo: string, files: Record<string, string>, message: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repo, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    git(repo, ["add", relPath]);
  }
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function initRepoWithOrigin(): { bareOrigin: string; repo: string; initialSha: string } {
  const root = createTempDir("rt-engine-repo-");
  const bareOrigin = join(root, "origin.git");
  const repo = join(root, "work");
  mkdirSync(bareOrigin, { recursive: true });
  mkdirSync(repo, { recursive: true });

  git(bareOrigin, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["remote", "add", "origin", bareOrigin]);

  const initialSha = writeAndCommit(
    repo,
    {
      "README.md": "# Demo Repo\n",
      "src/base.ts": "export const base = 1;\n",
    },
    "chore: initial commit",
  );
  git(repo, ["push", "-u", "origin", "main"]);
  return { bareOrigin, repo, initialSha };
}

function createLotBranch(
  repo: string,
  baseSha: string,
  branchName: string,
  files: Record<string, string>,
  message: string,
): { headSha: string; treeSha: string } {
  git(repo, ["checkout", "-b", branchName, baseSha]);
  const headSha = writeAndCommit(repo, files, message);
  const treeSha = git(repo, ["rev-parse", `${headSha}^{tree}`]);
  git(repo, ["checkout", "main"]);
  return { headSha, treeSha };
}

function buildAttestedLotInput(params: {
  id: string;
  taskKey: string;
  baseSha: string;
  headSha: string;
  treeSha: string;
  ownedPaths: string[];
  sealedAtMs: number;
  passedCount?: number;
}) {
  const manifestDigest = createHash("sha256")
    .update(`${params.id}:${params.headSha}`)
    .digest("hex");
  const payloadObj = {
    lotId: params.id,
    taskKey: params.taskKey,
    manifestDigest,
    compositeTree: params.treeSha,
    exitCode: 0,
    passedCount: params.passedCount ?? 5,
  };
  const integritySha256 = computeAttestationContentDigest(payloadObj);
  const payload = JSON.stringify({ ...payloadObj, integritySha256 });

  return {
    lot: {
      id: params.id,
      taskKey: params.taskKey,
      baseSha: params.baseSha,
      headSha: params.headSha,
      bundleDigest: manifestDigest,
      manifestDigest,
      compositeTree: params.treeSha,
      ownedPaths: params.ownedPaths,
      sealedAtMs: params.sealedAtMs,
      passedCount: params.passedCount ?? 5,
      c1Count: 0,
      securityActive: [] as string[],
      attestation: {
        integritySha256,
        exitCode: 0,
        passedCount: params.passedCount ?? 5,
        payload,
      },
    },
    trustAnchor: {
      expectedIntegritySha256: integritySha256,
    },
  };
}

function memoryKv(): KvLike {
  const values = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return values.get(key) as T | undefined;
    },
    async set(key, value) {
      values.set(key, structuredClone(value));
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("storage: harness:release-train:config", () => {
  it("round-trips getReleaseTrainConfig/setReleaseTrainConfig and rejects stale configRevision", async () => {
    const kv = memoryKv();
    const changedTopics: string[] = [];
    const store = createHarnessStore(kv, (topic) => changedTopics.push(topic));

    const initial = await store.getReleaseTrainConfig();
    expect(initial).toEqual(createDefaultReleaseTrainStore());

    const cfg = createDefaultRepoConfig();
    cfg.mode = "auto";
    cfg.integrationStrategy = "local-merge-push";

    const saved = await store.upsertReleaseTrainProjectConfig("app-alpha", cfg, 0);
    expect(saved.configRevision).toBe(1);
    expect(saved.projects["app-alpha"]?.mode).toBe("auto");
    expect(changedTopics).toContain("release-train");

    const loaded = await store.getReleaseTrainConfig();
    expect(loaded).toEqual(saved);

    await expect(store.setReleaseTrainConfig(saved, 0)).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
    });
    await expect(store.setReleaseTrainConfig(saved, 0)).rejects.toBeInstanceOf(
      ReleaseTrainRevisionConflictError,
    );

    const reset = await store.resetReleaseTrainProjectConfig("app-alpha", 1);
    expect(reset.configRevision).toBe(2);
    expect(reset.projects["app-alpha"]).toBeUndefined();
  });

  it("falls back to default store when stored KV value is corrupt and enforces KV_VALUE_LIMIT", async () => {
    const kv = memoryKv();
    await kv.set("harness:release-train:config", { version: 999, bogus: true });
    const store = createHarnessStore(kv);

    const recovered = await store.getReleaseTrainConfig();
    expect(recovered).toEqual(createDefaultReleaseTrainStore());

    const hugeProjects: Record<string, ReturnType<typeof createDefaultRepoConfig>> = {};
    for (let i = 0; i < 400; i += 1) {
      hugeProjects[`project-${String(i).padStart(4, "0")}-${"x".repeat(40)}`] =
        createDefaultRepoConfig();
    }
    const oversized = {
      version: 1 as const,
      configRevision: 0,
      projects: hugeProjects,
    };
    expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBeGreaterThan(KV_VALUE_LIMIT);
    await expect(store.setReleaseTrainConfig(oversized, 0)).rejects.toThrow(/KV/i);
  });

  it("serializes concurrent setReleaseTrainConfig and upsertReleaseTrainProjectConfig calls to prevent lost updates", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);

    // Seed revision 4
    let current = await store.getReleaseTrainConfig();
    for (let i = 0; i < 4; i += 1) {
      current = await store.setReleaseTrainConfig(current, i);
    }
    expect(current.configRevision).toBe(4);

    const cfgA = createDefaultRepoConfig();
    cfgA.mode = "auto";
    const cfgB = createDefaultRepoConfig();
    cfgB.mode = "propose";

    const [resA, resB] = await Promise.allSettled([
      store.setReleaseTrainConfig(
        { version: 1, configRevision: 4, projects: { "proj-a": cfgA } },
        4,
      ),
      store.setReleaseTrainConfig(
        { version: 1, configRevision: 4, projects: { "proj-b": cfgB } },
        4,
      ),
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
    const rejected = [resA, resB].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ReleaseTrainRevisionConflictError,
    );
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "REVISION_CONFLICT",
    });

    const afterFirst = await store.getReleaseTrainConfig();
    expect(afterFirst.configRevision).toBe(5);
    expect(afterFirst.projects["proj-a"]?.mode).toBe("auto");
    expect(afterFirst.projects["proj-b"]).toBeUndefined();

    // Also cover parallel upsertReleaseTrainProjectConfig on revision 5
    const [upA, upB] = await Promise.allSettled([
      store.upsertReleaseTrainProjectConfig("proj-c", cfgA, 5),
      store.upsertReleaseTrainProjectConfig("proj-d", cfgB, 5),
    ]);
    expect([upA, upB].filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const upRejected = [upA, upB].filter((r) => r.status === "rejected");
    expect(upRejected).toHaveLength(1);
    expect((upRejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "REVISION_CONFLICT",
    });

    const afterSecond = await store.getReleaseTrainConfig();
    expect(afterSecond.configRevision).toBe(6);
    expect(afterSecond.projects["proj-a"]?.mode).toBe("auto");
    expect(afterSecond.projects["proj-c"]?.mode).toBe("auto");
    expect(afterSecond.projects["proj-d"]).toBeUndefined();
  });
});

describe("release-train engine: standalone deterministic-git, bisection, propose, timers, locks", () => {
  it("delivers 3 disjoint lots in 1 train with verifyCommand, local ff-only sync, and savings metrics", async () => {
    const { repo, bareOrigin, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-storage-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/a.ts": "export const a = 1;\n" }, "feat: a");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/b.ts": "export const b = 2;\n" }, "feat: b");
    const lot3 = createLotBranch(repo, initialSha, "lot-3", { "src/c.ts": "export const c = 3;\n" }, "feat: c");

    let clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "local-merge-push";
    repoCfg.window.minLots = 2;
    repoCfg.window.maxLots = 6;
    repoCfg.verifyCommand = {
      program: "node",
      args: ["verify-script.mjs"],
      timeoutMs: 30_000,
    };

    const configStore: ReleaseTrainStore = {
      version: 1,
      configRevision: 1,
      projects: { "app-alpha": repoCfg },
    };

    const verifyCalls: Array<{ cwd?: string; includedLotIds?: readonly string[] }> = [];
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => configStore,
      nowMs: () => clock,
      deps: {
        execFile: (_program, _args, opts) => {
          verifyCalls.push({ cwd: opts?.cwd, includedLotIds: opts?.includedLotIds });
          // Verify the ephemeral worktree actually contains all 3 composed files
          const hasAll =
            Boolean(opts?.cwd) &&
            existsSync(join(opts!.cwd!, "src/a.ts")) &&
            existsSync(join(opts!.cwd!, "src/b.ts")) &&
            existsSync(join(opts!.cwd!, "src/c.ts"));
          return {
            status: hasAll ? 0 : 1,
            stdout: hasAll ? "ok" : "missing composed files",
            stderr: "",
          };
        },
      },
    });

    const a1 = buildAttestedLotInput({
      id: "lot-1",
      taskKey: "TASK-1",
      baseSha: initialSha,
      headSha: lot1.headSha,
      treeSha: lot1.treeSha,
      ownedPaths: ["src/a.ts"],
      sealedAtMs: clock,
    });
    const a2 = buildAttestedLotInput({
      id: "lot-2",
      taskKey: "TASK-2",
      baseSha: initialSha,
      headSha: lot2.headSha,
      treeSha: lot2.treeSha,
      ownedPaths: ["src/b.ts"],
      sealedAtMs: clock + 10_000,
    });
    const a3 = buildAttestedLotInput({
      id: "lot-3",
      taskKey: "TASK-3",
      baseSha: initialSha,
      headSha: lot3.headSha,
      treeSha: lot3.treeSha,
      ownedPaths: ["src/c.ts"],
      sealedAtMs: clock + 20_000,
    });

    const r1 = await engine.ingestLot({ projectId: "app-alpha", repo, ...a1 });
    expect(r1.ingested).toBe(true);
    expect(r1.lot.attestation.canSkipIntermediateSuite).toBe(true);

    // Idempotent re-ingest by manifestDigest
    const r1Dup = await engine.ingestLot({ projectId: "app-alpha", repo, ...a1 });
    expect(r1Dup.ingested).toBe(false);
    expect(r1Dup.deduplicated).toBe(true);

    await engine.ingestLot({ projectId: "app-alpha", repo, ...a2 });
    await engine.ingestLot({ projectId: "app-alpha", repo, ...a3 });

    // Dry-run does not mutate HEAD or queue
    const dry = await engine.composeDryRun({ projectId: "app-alpha", repo, baseSha: initialSha });
    expect(dry.includedLots).toHaveLength(3);
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(initialSha);

    clock += 120_000;
    const evalRes = await engine.evaluateRepo({
      projectId: "app-alpha",
      repo,
      activeRepoRuns: 0,
    });

    expect(evalRes.action).toBe("executed");
    expect(evalRes.delivery?.status).toBe("delivered");
    expect(evalRes.delivery?.includedLotIds).toEqual(["lot-1", "lot-2", "lot-3"]);
    expect(evalRes.delivery?.localSync?.status).toBe("synced");
    expect(verifyCalls).toHaveLength(1);

    const headAfter = git(repo, ["rev-parse", "HEAD"]);
    const originMain = git(bareOrigin, ["rev-parse", "refs/heads/main"]);
    expect(headAfter).toBe(evalRes.delivery?.compositeSha);
    expect(originMain).toBe(evalRes.delivery?.compositeSha);

    const metrics = await engine.getMetrics("app-alpha");
    expect(metrics.trainsCompleted).toBe(1);
    expect(metrics.lotsDelivered).toBe(3);
    expect(metrics.prsSaved).toBe(2);
    expect(metrics.deploysSaved).toBe(2);
    expect(metrics.verifyRunsSaved).toBe(3);
    expect(metrics.lastLocalSyncStatus).toBe("synced");
    expect(metrics.avgLeadTimeMs).toBeGreaterThan(0);

    const status = await engine.getStatus("app-alpha");
    expect(status.trains).toHaveLength(1);
    expect(status.trains[0]?.collected).toBe(0);
    expect(status.trains[0]?.state).toBe("idle");
  });

  it("bisects 4 real Git lots to evict 1 defective lot and deliver the 3 good lots", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-bisect-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/f1.ts": "export const ok1 = true;\n" }, "feat: f1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/f2.ts": "export const ok2 = true;\n" }, "feat: f2");
    const lot3 = createLotBranch(repo, initialSha, "lot-3", { "src/f3.ts": "BROKEN_SYNTAX\n" }, "feat: f3 broken");
    const lot4 = createLotBranch(repo, initialSha, "lot-4", { "src/f4.ts": "export const ok4 = true;\n" }, "feat: f4");

    const clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "local-merge-push";
    repoCfg.verifyCommand = { program: "node", args: ["check.mjs"], timeoutMs: 30_000 };
    repoCfg.bisection = {
      enabled: true,
      speculativeCulpritEviction: true,
      maxDepth: 3,
      maxVerifyAttemptsPerTrain: 8,
      maxBaseRebaseRetries: 2,
    };

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-bisect": repoCfg } }),
      nowMs: () => clock,
      deps: {
        execFile: (_program, _args, opts) => {
          const brokenPath = join(opts!.cwd!, "src/f3.ts");
          if (existsSync(brokenPath) && readFileSync(brokenPath, "utf8").includes("BROKEN_SYNTAX")) {
            // Do not mention src/f3.ts in stderr to exercise Bors-style binary split end-to-end
            return { status: 1, stdout: "", stderr: "AssertionError: suite failed" };
          }
          return { status: 0, stdout: "all green", stderr: "" };
        },
      },
    });

    for (const [idx, branch] of [
      { id: "lot-1", taskKey: "T-1", file: "src/f1.ts", ...lot1 },
      { id: "lot-2", taskKey: "T-2", file: "src/f2.ts", ...lot2 },
      { id: "lot-3", taskKey: "T-3", file: "src/f3.ts", ...lot3 },
      { id: "lot-4", taskKey: "T-4", file: "src/f4.ts", ...lot4 },
    ].entries()) {
      const att = buildAttestedLotInput({
        id: branch.id,
        taskKey: branch.taskKey,
        baseSha: initialSha,
        headSha: branch.headSha,
        treeSha: branch.treeSha,
        ownedPaths: [branch.file],
        sealedAtMs: clock + idx * 1000,
      });
      await engine.ingestLot({ projectId: "app-bisect", repo, ...att });
    }

    const res = await engine.evaluateRepo({
      projectId: "app-bisect",
      repo,
      activeRepoRuns: 0,
    });

    expect(res.action).toBe("executed");
    expect(res.delivery?.status).toBe("delivered");
    expect(res.delivery?.includedLotIds).toEqual(["lot-1", "lot-2", "lot-4"]);
    expect(res.delivery?.evictedLotIds).toEqual(["lot-3"]);
    expect(res.delivery?.bisectionSteps).toBeGreaterThan(0);

    const metrics = await engine.getMetrics("app-bisect");
    expect(metrics.lotsEvictedByBisect).toBe(1);
    expect(metrics.lotsDelivered).toBe(3);
    expect(existsSync(join(repo, "src/f1.ts"))).toBe(true);
    expect(existsSync(join(repo, "src/f2.ts"))).toBe(true);
    expect(existsSync(join(repo, "src/f4.ts"))).toBe(true);
    expect(existsSync(join(repo, "src/f3.ts"))).toBe(false);
  });

  it("never bisects on external failure and returns parked-external", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-ext-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/e1.ts": "export const e1 = 1;\n" }, "feat: e1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/e2.ts": "export const e2 = 2;\n" }, "feat: e2");

    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "local-merge-push";
    repoCfg.verifyCommand = { program: "node", args: ["check.mjs"], timeoutMs: 30_000 };

    const execFileSpy = vi.fn(() => ({
      status: 1,
      stdout: "",
      stderr: "Error: ECONNREFUSED upstream registry",
      errorCode: "ECONNREFUSED",
    }));

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-ext": repoCfg } }),
      nowMs: () => 1_700_000_000_000,
      deps: { execFile: execFileSpy },
    });

    await engine.ingestLot({
      projectId: "app-ext",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-1",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/e1.ts"],
        sealedAtMs: 1_700_000_000_000,
      }),
    });
    await engine.ingestLot({
      projectId: "app-ext",
      repo,
      ...buildAttestedLotInput({
        id: "lot-2",
        taskKey: "T-2",
        baseSha: initialSha,
        headSha: lot2.headSha,
        treeSha: lot2.treeSha,
        ownedPaths: ["src/e2.ts"],
        sealedAtMs: 1_700_000_001_000,
      }),
    });

    const res = await engine.evaluateRepo({ projectId: "app-ext", repo, activeRepoRuns: 0 });
    expect(res.action).toBe("executed");
    expect(res.delivery?.status).toBe("parked-external");
    expect(res.delivery?.bisectionSteps).toBe(0);
    expect(res.delivery?.evictedLotIds).toEqual([]);
    expect(execFileSpy).toHaveBeenCalledTimes(1);
  });

  it("propose mode emits 1 deduplicated Attention item and does not duplicate on repeated evaluations", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-propose-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/p1.ts": "export const p1 = 1;\n" }, "feat: p1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/p2.ts": "export const p2 = 2;\n" }, "feat: p2");

    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "propose";
    repoCfg.integrationStrategy = "local-merge-push";

    const published: AttentionProposalEvent[] = [];
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-prop": repoCfg } }),
      nowMs: () => 1_700_000_000_000,
      attentionSink: {
        publish: (event) => {
          published.push(event);
        },
      },
    });

    await engine.ingestLot({
      projectId: "app-prop",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-10",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/p1.ts"],
        sealedAtMs: 1_700_000_000_000,
      }),
    });
    await engine.ingestLot({
      projectId: "app-prop",
      repo,
      ...buildAttestedLotInput({
        id: "lot-2",
        taskKey: "T-11",
        baseSha: initialSha,
        headSha: lot2.headSha,
        treeSha: lot2.treeSha,
        ownedPaths: ["src/p2.ts"],
        sealedAtMs: 1_700_000_001_000,
      }),
    });

    const first = await engine.evaluateRepo({ projectId: "app-prop", repo, activeRepoRuns: 0 });
    const second = await engine.evaluateRepo({ projectId: "app-prop", repo, activeRepoRuns: 0 });

    expect(first.action).toBe("proposed");
    expect(second.action).toBe("proposed");
    expect(first.dedupeKey).toBe(`release-train:${first.trainId}`);
    expect(second.dedupeKey).toBe(first.dedupeKey);
    expect(published).toHaveLength(1);
    expect(published[0]?.options).toEqual([
      { key: "a", label: "Aprovar comboio", recommended: true },
      { key: "b", label: "Pausar comboio" },
    ]);

    // Approving proposal via flushNow delivers the train
    const flushed = await engine.flushNow({
      projectId: "app-prop",
      repo,
      forceApproveProposal: true,
    });
    expect(flushed.status).toBe("delivered");
    expect(flushed.includedLotIds).toEqual(["lot-1", "lot-2"]);
  });

  it("schedules one-shot timer while collecting and cancels it upon dispatch", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-timer-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/t1.ts": "export const t1 = 1;\n" }, "feat: t1");

    let clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "local-merge-push";
    repoCfg.window.minLots = 2;
    repoCfg.window.quiescenceSeconds = 60;
    repoCfg.window.maxWaitMinutes = 10;

    const scheduled: Array<{ wakeAtMs: number; repoKey: string }> = [];
    const cancelled: string[] = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-timer": repoCfg } }),
      nowMs: () => clock,
      timerScheduler: {
        scheduleOneShot: (wakeAtMs, repoKey) => {
          scheduled.push({ wakeAtMs, repoKey });
        },
        cancelOneShot: (repoKey) => {
          cancelled.push(repoKey);
        },
      },
    });

    await engine.ingestLot({
      projectId: "app-timer",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-20",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/t1.ts"],
        sealedAtMs: clock,
      }),
    });

    // activeRepoRuns = 1 + 1 lot (< minLots 2) -> collecting, schedules one-shot timer
    const waitRes = await engine.evaluateRepo({ projectId: "app-timer", repo, activeRepoRuns: 1 });
    expect(waitRes.action).toBe("wait");
    expect(waitRes.nextWakeAtMs).not.toBeNull();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.wakeAtMs).toBe(waitRes.nextWakeAtMs);
    expect(cancelled).toHaveLength(0);

    // Now activeRepoRuns drops to 0 -> dispatches and cancels one-shot timer
    clock += 5_000;
    const dispatchRes = await engine.evaluateRepo({ projectId: "app-timer", repo, activeRepoRuns: 0 });
    expect(dispatchRes.action).toBe("executed");
    expect(dispatchRes.delivery?.status).toBe("delivered");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toBe(scheduled[0]?.repoKey);
  });

  it("enforces kernel flock exclusion in-process, never creating stealgate/recover files", async () => {
    const dir = createTempDir("rt-lock-");
    const lockPath = join(dir, "state.lock");
    const clock = 1_000_000;

    const results = await Promise.allSettled([
      acquireAtomicFileLock(lockPath, () => clock, 60_000),
      acquireAtomicFileLock(lockPath, () => clock, 60_000),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(ReleaseTrainLockBusyError);

    const holder = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireAtomicFileLock>>>).value;
    expect(holder.isHeld()).toBe(true);
    // Far past the lease the live holder is still never stolen.
    await expect(acquireAtomicFileLock(lockPath, () => clock + 60_000, 60_000)).rejects.toBeInstanceOf(
      ReleaseTrainLockBusyError,
    );
    expect(holder.renew()).toBe(true);
    expect(existsSync(`${lockPath}.stealgate`)).toBe(false);
    expect(existsSync(`${lockPath}.stealgate.recover`)).toBe(false);

    holder.release();
    holder.release();
    expect(holder.isHeld()).toBe(false);
    expect(() => holder.assertHeld()).toThrow(ReleaseTrainLockLostError);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.flock`)).toBe(true);

    const again = await acquireAtomicFileLock(lockPath, () => clock, 60_000);
    expect(again.isHeld()).toBe(true);
    again();
    expect(existsSync(`${lockPath}.stealgate`)).toBe(false);
    expect(existsSync(`${lockPath}.stealgate.recover`)).toBe(false);
  });

  it("frees the kernel flock as soon as release() completes, even with the lock holder suspended", async () => {
    const dir = createTempDir("rt-lock-susp-");
    const lockPath = join(dir, "state.lock");
    const holder = await acquireAtomicFileLock(lockPath, () => 1_000_000, 60_000);
    const meta = JSON.parse(readFileSync(lockPath, "utf8")) as { helperPid: number };
    // Suspend every process in the helper's tree (wrapper and any descendant holding the descriptor).
    const tree = [meta.helperPid];
    const kids = spawnSync("pgrep", ["-P", String(meta.helperPid)], { encoding: "utf8" }).stdout
      .split("\n")
      .filter(Boolean)
      .map(Number);
    tree.push(...kids);
    const descendants = tree;
    for (const pid of descendants) process.kill(pid, "SIGSTOP");
    try {
      holder.release();
      const again = await acquireAtomicFileLock(lockPath, () => 1_000_000, 60_000);
      expect(again.isHeld()).toBe(true);
      again();
    } finally {
      for (const pid of descendants) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("supports all 4 non-git pluggable DeliveryExecutors with deterministic eventKey and no shell", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const lot = createLotBranch(repo, initialSha, "lot-1", { "src/x.ts": "export const x = 1;\n" }, "feat: x");
    const lots = [
      {
        id: "lot-1",
        taskKey: "T-30",
        baseSha: initialSha,
        headSha: lot.headSha,
        bundleDigest: "a".repeat(64),
        ownedPaths: ["src/x.ts"],
      },
    ];

    // 1. ephemeral-integrator-thread
    const spawnSpy = vi.fn(() => ({ ok: true, threadId: "t-ephemeral-1" }));
    const cfgThread = createDefaultRepoConfig();
    cfgThread.deliveryExecutor = { kind: "ephemeral-integrator-thread", modelOverride: "vendor/model-x" };
    const rThread = await executeTrainDelivery({
      projectId: "app-exec",
      repo,
      baseSha: initialSha,
      trainId: "tr-exec-1",
      lots,
      config: cfgThread,
      deps: { spawnThread: spawnSpy },
    });
    expect(rThread.status).toBe("dispatched");
    expect(rThread.externalRef).toBe("t-ephemeral-1");
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "app-exec",
        trainId: "tr-exec-1",
        modelOverride: "vendor/model-x",
      }),
    );

    // 2. crew-member
    const crewSpy = vi.fn(() => ({ ok: true, messageId: "msg-42" }));
    const cfgCrew = createDefaultRepoConfig();
    cfgCrew.deliveryExecutor = {
      kind: "crew-member",
      crew: "release-crew",
      memberAddress: "integrator@release-crew",
    };
    const rCrew = await executeTrainDelivery({
      projectId: "app-exec",
      repo,
      baseSha: initialSha,
      trainId: "tr-exec-2",
      lots,
      config: cfgCrew,
      deps: { sendCrew: crewSpy },
    });
    expect(rCrew.status).toBe("dispatched");
    expect(crewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        crew: "release-crew",
        memberAddress: "integrator@release-crew",
        projectId: "app-exec",
        trainId: "tr-exec-2",
      }),
    );

    // 3. graph-studio-flow
    const graphSpy = vi.fn(() => ({ ok: true, runId: "run-99" }));
    const cfgGraph = createDefaultRepoConfig();
    cfgGraph.deliveryExecutor = { kind: "graph-studio-flow", graphId: "release-flow" };
    const expectedKey = buildGraphFlowEventKey(repo, lots);
    const rGraph = await executeTrainDelivery({
      projectId: "app-exec",
      repo,
      baseSha: initialSha,
      trainId: "tr-exec-3",
      lots,
      config: cfgGraph,
      deps: { runGraph: graphSpy },
    });
    expect(rGraph.status).toBe("dispatched");
    expect(expectedKey).toMatch(/^train:[0-9a-f]{16}:[0-9a-f]{16}$/);
    expect(graphSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        graphId: "release-flow",
        eventKey: expectedKey,
      }),
    );

    // 4. external-command
    const execSpy = vi.fn(() => ({ status: 0, stdout: "shipped", stderr: "" }));
    const cfgExt = createDefaultRepoConfig();
    cfgExt.deliveryExecutor = {
      kind: "external-command",
      program: "node",
      args: ["scripts/ship.mjs", "--manifest"],
      timeoutMs: 30_000,
    };
    const rExt = await executeTrainDelivery({
      projectId: "app-exec",
      repo,
      baseSha: initialSha,
      trainId: "tr-exec-4",
      lots,
      config: cfgExt,
      deps: { execFile: execSpy },
    });
    expect(rExt.status).toBe("delivered");
    expect(execSpy).toHaveBeenCalledWith(
      "node",
      expect.arrayContaining(["scripts/ship.mjs", "--manifest"]),
      expect.objectContaining({ cwd: repo, timeoutMs: 30_000 }),
    );
  });

  it("supports pauseRepo, resumeRepo, excludeLot, promoteLot and never dispatches in mode off", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-ops-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/o1.ts": "export const o1 = 1;\n" }, "feat: o1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/o2.ts": "export const o2 = 2;\n" }, "feat: o2");

    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "off";
    repoCfg.integrationStrategy = "local-merge-push";

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-ops": repoCfg } }),
      nowMs: () => 1_700_000_000_000,
    });

    await engine.ingestLot({
      projectId: "app-ops",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-40",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/o1.ts"],
        sealedAtMs: 1_700_000_000_000,
      }),
    });
    await engine.ingestLot({
      projectId: "app-ops",
      repo,
      ...buildAttestedLotInput({
        id: "lot-2",
        taskKey: "T-41",
        baseSha: initialSha,
        headSha: lot2.headSha,
        treeSha: lot2.treeSha,
        ownedPaths: ["src/o2.ts"],
        sealedAtMs: 1_700_000_001_000,
      }),
    });

    const offRes = await engine.evaluateRepo({ projectId: "app-ops", repo, activeRepoRuns: 0 });
    expect(offRes.action).toBe("noop");
    expect(offRes.reason).toBe("mode-off");

    repoCfg.mode = "auto";
    await engine.pauseRepo("app-ops", repo);
    const pausedRes = await engine.evaluateRepo({ projectId: "app-ops", repo, activeRepoRuns: 0 });
    expect(pausedRes.action).toBe("noop");
    expect(pausedRes.reason).toBe("paused");

    expect(await engine.promoteLot("app-ops", "lot-2", repo)).toBe(true);
    expect(await engine.excludeLot("app-ops", "lot-1", repo)).toBe(true);

    const st = await engine.getStatus("app-ops");
    expect(st.trains[0]?.lots).toHaveLength(1);
    expect(st.trains[0]?.lots[0]?.id).toBe("lot-2");
    expect(st.trains[0]?.lots[0]?.risk).toBe("urgent");

    await engine.resumeRepo("app-ops", repo);
    const urgentRes = await engine.evaluateRepo({ projectId: "app-ops", repo, activeRepoRuns: 1 });
    expect(urgentRes.action).toBe("executed");
    expect(urgentRes.reason).toBe("urgent-bypass");
    expect(urgentRes.delivery?.includedLotIds).toEqual(["lot-2"]);
  });

  it("treats worktree mount failure in runVerifyOnComposite as parked-external without running verifyCommand on original checkout", async () => {
    const { repo, bareOrigin, initialSha } = initRepoWithOrigin();
    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/w1.ts": "export const w1 = 1;\n" }, "feat: w1");

    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "local-merge-push";
    repoCfg.verifyCommand = { program: "node", args: ["verify.mjs"], timeoutMs: 30_000 };

    const execFileSpy = vi.fn((_program: string, _args: readonly string[], opts?: { cwd?: string }) => ({
      // Would return green if wrongly invoked on the original repo checkout
      status: opts?.cwd === repo ? 0 : 1,
      stdout: "green on original checkout",
      stderr: "",
    }));

    const gitRunnerWithMountFailure = (cwd: string, args: readonly string[]) => {
      if (args[0] === "worktree" && args[1] === "add") {
        return { status: 1, stdout: "", stderr: "fatal: could not add worktree" };
      }
      try {
        const stdout = execFileSync("git", ["--no-replace-objects", ...args], {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { status: 0, stdout, stderr: "" };
      } catch (error) {
        const err = error as { status?: number; stdout?: string; stderr?: string };
        return {
          status: typeof err.status === "number" ? err.status : 1,
          stdout: typeof err.stdout === "string" ? err.stdout : "",
          stderr: typeof err.stderr === "string" ? err.stderr : "",
        };
      }
    };

    const res = await executeTrainDelivery({
      projectId: "app-mount-fail",
      repo,
      baseSha: initialSha,
      trainId: "tr-mount-fail",
      lots: [
        {
          id: "lot-1",
          taskKey: "T-50",
          baseSha: initialSha,
          headSha: lot1.headSha,
          bundleDigest: "b".repeat(64),
          ownedPaths: ["src/w1.ts"],
        },
      ],
      config: repoCfg,
      deps: {
        gitRunner: gitRunnerWithMountFailure,
        execFile: execFileSpy,
      },
    });

    expect(res.status).toBe("parked-external");
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(res.bisectionSteps).toBe(0);
    expect(git(bareOrigin, ["rev-parse", "refs/heads/main"])).toBe(initialSha);
  });

  it("keeps lots queued with zero delivery metrics for streaming-train-pr until PR merge is confirmed", async () => {
    const { repo, bareOrigin, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-stream-pr-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/s1.ts": "export const s1 = 1;\n" }, "feat: s1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/s2.ts": "export const s2 = 2;\n" }, "feat: s2");

    let clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "streaming-train-pr";
    repoCfg.window.minLots = 2;

    let prMerged = false;
    const prCalls: Array<{ headBranch: string; baseBranch: string; strategy: string; lotIds: readonly string[] }> = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-pr": repoCfg } }),
      nowMs: () => clock,
      deps: {
        ensurePullRequest: (input) => {
          prCalls.push({
            headBranch: input.headBranch,
            baseBranch: input.baseBranch,
            strategy: input.strategy,
            lotIds: input.lotIds,
          });
          return {
            ok: true,
            prNumber: 42,
            prUrl: "https://example.test/org/repo/pull/42",
            merged: prMerged,
          };
        },
      },
    });

    await engine.ingestLot({
      projectId: "app-pr",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-60",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/s1.ts"],
        sealedAtMs: clock,
      }),
    });
    await engine.ingestLot({
      projectId: "app-pr",
      repo,
      ...buildAttestedLotInput({
        id: "lot-2",
        taskKey: "T-61",
        baseSha: initialSha,
        headSha: lot2.headSha,
        treeSha: lot2.treeSha,
        ownedPaths: ["src/s2.ts"],
        sealedAtMs: clock + 5_000,
      }),
    });

    clock += 60_000;
    const firstEval = await engine.evaluateRepo({ projectId: "app-pr", repo, activeRepoRuns: 0 });
    expect(firstEval.delivery?.status).toBe("pending-pr");
    expect(prCalls).toHaveLength(1);
    expect(prCalls[0]?.strategy).toBe("streaming-train-pr");
    expect(prCalls[0]?.lotIds).toEqual(["lot-1", "lot-2"]);

    // Lots must still be queued and delivery metrics must remain 0 before merge confirmation
    const statusPending = await engine.getStatus("app-pr");
    expect(statusPending.trains[0]?.collected).toBe(2);
    const metricsPending = await engine.getMetrics("app-pr");
    expect(metricsPending.trainsCompleted).toBe(0);
    expect(metricsPending.lotsDelivered).toBe(0);
    expect(metricsPending.prsSaved).toBe(0);
    expect(metricsPending.deploysSaved).toBe(0);

    // Simulate PR merge onto bareOrigin/main and confirm delivery
    const compositeSha = firstEval.delivery!.compositeSha!;
    git(repo, ["push", "origin", `${compositeSha}:refs/heads/main`]);
    prMerged = true;
    clock += 30_000;

    const confirmed = await engine.confirmPendingDelivery({ projectId: "app-pr", repo });
    expect(confirmed.confirmed).toBe(true);
    expect(git(bareOrigin, ["rev-parse", "refs/heads/main"])).toBe(compositeSha);

    const statusDone = await engine.getStatus("app-pr");
    expect(statusDone.trains[0]?.collected).toBe(0);
    expect(statusDone.trains[0]?.state).toBe("idle");

    const metricsDone = await engine.getMetrics("app-pr");
    expect(metricsDone.trainsCompleted).toBe(1);
    expect(metricsDone.lotsDelivered).toBe(2);
    expect(metricsDone.prsSaved).toBe(1);
    expect(metricsDone.deploysSaved).toBe(1);
  });

  it("rejects an unrelated mergedSha as delivery confirmation and keeps lots and metrics untouched", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-stream-foreign-sha-");
    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/f1.ts": "export const f1 = 1;\n" }, "feat: f1");
    let clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "streaming-train-pr";
    repoCfg.window.minLots = 1;
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-foreign": repoCfg } }),
      nowMs: () => clock,
      deps: {
        ensurePullRequest: () => ({ ok: true, prNumber: 7, prUrl: "https://example.test/pull/7", merged: false }),
      },
    });
    await engine.ingestLot({
      projectId: "app-foreign",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-80",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/f1.ts"],
        sealedAtMs: clock,
      }),
    });
    clock += 60_000;
    const evalRes = await engine.evaluateRepo({ projectId: "app-foreign", repo, activeRepoRuns: 0 });
    expect(evalRes.delivery?.status).toBe("pending-pr");
    // initialSha is on main but is not this train's PR content.
    const res = await engine.confirmPendingDelivery({ projectId: "app-foreign", repo, mergedSha: initialSha });
    expect(res.confirmed).toBe(false);
    expect((await engine.getStatus("app-foreign")).trains[0]?.collected).toBe(1);
    const metrics = await engine.getMetrics("app-foreign");
    expect(metrics.trainsCompleted).toBe(0);
    expect(metrics.lotsDelivered).toBe(0);
    expect(metrics.prsSaved).toBe(0);
  });

  it("never steals a live holder in another process past the lease, and frees the lock on SIGKILL", async () => {
    const dir = createTempDir("rt-lock-xproc-");
    const lockPath = join(dir, "state.lock");
    const { spawn } = await import("node:child_process");
    const { rolldown } = await import("rolldown");
    const entry = join(dir, "holder.entry.ts");
    writeFileSync(
      entry,
      `import { acquireAtomicFileLock } from ${JSON.stringify(join(process.cwd(), "src/release-train/queue.ts"))};
await acquireAtomicFileLock(${JSON.stringify(lockPath)}, () => Date.now(), 50);
process.stdout.write("held\\n");
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const bundled = join(dir, "holder.mjs");
    const bundle = await rolldown({ input: entry, platform: "node", logLevel: "silent" });
    await bundle.write({ file: bundled, format: "esm" });
    await bundle.close();
    const child = spawn(process.execPath, [bundled], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("holder did not start")), 20_000);
        child.stdout!.on("data", (chunk: Buffer) => {
          if (String(chunk).includes("held")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.on("exit", () => reject(new Error("holder exited early")));
      });
      // Lease (50ms) is long expired (clock +60s) while the holder process is alive/suspended.
      child.kill("SIGSTOP");
      await expect(acquireAtomicFileLock(lockPath, () => Date.now() + 60_000, 50)).rejects.toBeInstanceOf(
        ReleaseTrainLockBusyError,
      );
      child.kill("SIGCONT");
      child.kill("SIGKILL");
      await new Promise((resolve) => child.on("exit", resolve));
      // Kernel releases the flock on SIGKILL: immediate takeover, no lease wait, no stealgate.
      const takeover = await acquireAtomicFileLock(lockPath, () => Date.now(), 50);
      expect(takeover.isHeld()).toBe(true);
      takeover();
      expect(existsSync(`${lockPath}.stealgate`)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  }, 40_000);

  it("keeps lots queued for streaming-train-burst-prs until all per-lot PRs are confirmed merged", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-burst-prs-");

    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/b1.ts": "export const b1 = 1;\n" }, "feat: b1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/b2.ts": "export const b2 = 2;\n" }, "feat: b2");

    let clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "streaming-train-burst-prs";
    repoCfg.window.minLots = 2;

    const mergedBranches = new Set<string>();
    const prCalls: Array<{ headBranch: string; lotIds: readonly string[] }> = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-burst": repoCfg } }),
      nowMs: () => clock,
      deps: {
        ensurePullRequest: (input) => {
          prCalls.push({ headBranch: input.headBranch, lotIds: input.lotIds });
          return {
            ok: true,
            prNumber: prCalls.length,
            prUrl: `https://example.test/org/repo/pull/${prCalls.length}`,
            merged: mergedBranches.has(input.headBranch),
          };
        },
      },
    });

    await engine.ingestLot({
      projectId: "app-burst",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-70",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/b1.ts"],
        sealedAtMs: clock,
      }),
    });
    await engine.ingestLot({
      projectId: "app-burst",
      repo,
      ...buildAttestedLotInput({
        id: "lot-2",
        taskKey: "T-71",
        baseSha: initialSha,
        headSha: lot2.headSha,
        treeSha: lot2.treeSha,
        ownedPaths: ["src/b2.ts"],
        sealedAtMs: clock + 5_000,
      }),
    });

    clock += 60_000;
    const evalRes = await engine.evaluateRepo({ projectId: "app-burst", repo, activeRepoRuns: 0 });
    expect(evalRes.delivery?.status).toBe("pending-pr");
    expect(evalRes.delivery?.pullRequests).toHaveLength(2);
    expect((await engine.getStatus("app-burst")).trains[0]?.collected).toBe(2);
    expect((await engine.getMetrics("app-burst")).lotsDelivered).toBe(0);

    // Only 1 of 2 PRs merged -> still pending
    mergedBranches.add(evalRes.delivery!.pullRequests![0]!.headBranch);
    const partial = await engine.confirmPendingDelivery({ projectId: "app-burst", repo });
    expect(partial.confirmed).toBe(false);
    expect((await engine.getStatus("app-burst")).trains[0]?.collected).toBe(2);
    expect((await engine.getMetrics("app-burst")).trainsCompleted).toBe(0);

    // Both PRs merged -> delivery confirmed and metrics applied
    mergedBranches.add(evalRes.delivery!.pullRequests![1]!.headBranch);
    const complete = await engine.confirmPendingDelivery({ projectId: "app-burst", repo });
    expect(complete.confirmed).toBe(true);
    expect(complete.deliveredLotIds).toEqual(["lot-1", "lot-2"]);
    expect((await engine.getStatus("app-burst")).trains[0]?.collected).toBe(0);

    const metrics = await engine.getMetrics("app-burst");
    expect(metrics.trainsCompleted).toBe(1);
    expect(metrics.lotsDelivered).toBe(2);
    expect(metrics.prsSaved).toBe(0);
    expect(metrics.deploysSaved).toBe(1);
  });

  it("does not confirm the whole burst train when only one PR merge sha is explicit", async () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-burst-partial-");
    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/b1.ts": "export const b1 = 1;\n" }, "feat: b1");
    const lot2 = createLotBranch(repo, initialSha, "lot-2", { "src/b2.ts": "export const b2 = 2;\n" }, "feat: b2");

    let clock = 1_700_000_000_000;
    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "streaming-train-burst-prs";
    repoCfg.window.minLots = 2;

    const mergedBranches = new Set<string>();
    const checkedBranches: string[] = [];
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-burst-partial": repoCfg } }),
      nowMs: () => clock,
      deps: {
        ensurePullRequest: (input) => {
          checkedBranches.push(input.headBranch);
          return {
            ok: true,
            prNumber: 1,
            prUrl: "https://example.test/org/repo/pull/1",
            merged: mergedBranches.has(input.headBranch),
          };
        },
      },
    });
    for (const [id, key, lot, path, at] of [
      ["lot-1", "T-80", lot1, "src/b1.ts", clock],
      ["lot-2", "T-81", lot2, "src/b2.ts", clock + 5_000],
    ] as const) {
      await engine.ingestLot({
        projectId: "app-burst-partial",
        repo,
        ...buildAttestedLotInput({
          id,
          taskKey: key,
          baseSha: initialSha,
          headSha: lot.headSha,
          treeSha: lot.treeSha,
          ownedPaths: [path],
          sealedAtMs: at,
        }),
      });
    }
    clock += 60_000;
    const evalRes = await engine.evaluateRepo({ projectId: "app-burst-partial", repo, activeRepoRuns: 0 });
    expect(evalRes.delivery?.pullRequests).toHaveLength(2);
    const [pr1, pr2] = evalRes.delivery!.pullRequests!;

    // PR1 is merged into the target branch (merge commit published on origin); PR2 is still open.
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--no-ff", "-m", "merge pr1", "lot-1"]);
    const pr1MergeSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["push", "origin", "main"]);

    const partial = await engine.confirmPendingDelivery({
      projectId: "app-burst-partial",
      repo,
      mergedSha: pr1MergeSha,
    });
    expect(partial.confirmed).toBe(false);
    expect(partial.reason).toBe("awaiting-merge");
    expect(partial.deliveredLotIds).toEqual([]);
    expect((await engine.getStatus("app-burst-partial")).trains[0]?.collected).toBe(2);
    expect((await engine.getMetrics("app-burst-partial")).lotsDelivered).toBe(0);

    // PR1 was persisted as merged: only the still-open PR2 is queried now.
    checkedBranches.length = 0;
    const stillOpen = await engine.confirmPendingDelivery({ projectId: "app-burst-partial", repo });
    expect(stillOpen.confirmed).toBe(false);
    expect(checkedBranches).toEqual([pr2!.headBranch]);
    expect(checkedBranches).not.toContain(pr1!.headBranch);

    mergedBranches.add(pr2!.headBranch);
    const complete = await engine.confirmPendingDelivery({ projectId: "app-burst-partial", repo });
    expect(complete.confirmed).toBe(true);
    expect(complete.deliveredLotIds).toEqual(["lot-1", "lot-2"]);
    expect((await engine.getStatus("app-burst-partial")).trains[0]?.collected).toBe(0);
  });

  it("keeps live lock owner exclusive past lease duration and blocks stale holder from mutating state", async () => {
    const dir = createTempDir("rt-lock-live-");
    const lockPath = join(dir, "state.lock");
    let clock = 1_000_000;

    const firstLock = await acquireAtomicFileLock(lockPath, () => clock, 60_000);
    // Advance past 60s lease while first holder is still active -> must remain exclusive
    clock += 60_001;
    await expect(acquireAtomicFileLock(lockPath, () => clock, 60_000)).rejects.toBeInstanceOf(
      ReleaseTrainLockBusyError,
    );
    firstLock();
    expect(existsSync(lockPath)).toBe(false);

    // Two concurrent engine dispatches where first exceeds leaseMs
    const { repo, bareOrigin, initialSha } = initRepoWithOrigin();
    const storageDir = createTempDir("rt-lock-concurrent-");
    const lot1 = createLotBranch(repo, initialSha, "lot-1", { "src/c1.ts": "export const c1 = 1;\n" }, "feat: c1");

    const repoCfg = createDefaultRepoConfig();
    repoCfg.mode = "auto";
    repoCfg.integrationStrategy = "local-merge-push";
    repoCfg.window.minLots = 1;
    repoCfg.verifyCommand = { program: "node", args: ["slow-verify.mjs"], timeoutMs: 30_000 };

    let resolveVerify!: () => void;
    let verifyStarted!: () => void;
    const verifyStartedPromise = new Promise<void>((resolve) => {
      verifyStarted = resolve;
    });
    const verifyGate = new Promise<void>((resolve) => {
      resolveVerify = resolve;
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-conc": repoCfg } }),
      nowMs: () => clock,
      leaseMs: 80,
      deps: {
        execFile: async () => {
          verifyStarted();
          await verifyGate;
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    await engine.ingestLot({
      projectId: "app-conc",
      repo,
      ...buildAttestedLotInput({
        id: "lot-1",
        taskKey: "T-80",
        baseSha: initialSha,
        headSha: lot1.headSha,
        treeSha: lot1.treeSha,
        ownedPaths: ["src/c1.ts"],
        sealedAtMs: clock,
      }),
    });

    const firstDispatch = engine.evaluateRepo({ projectId: "app-conc", repo, activeRepoRuns: 0 });
    await verifyStartedPromise;

    // Advance clock well past leaseMs while firstDispatch is still running
    clock += 120_000;
    await expect(
      engine.evaluateRepo({ projectId: "app-conc", repo, activeRepoRuns: 0 }),
    ).rejects.toThrow(ReleaseTrainLockBusyError);

    resolveVerify();
    const firstResult = await firstDispatch;
    expect(firstResult.action).toBe("executed");
    expect(firstResult.delivery?.status).toBe("delivered");
    expect(git(bareOrigin, ["rev-parse", "refs/heads/main"])).toBe(firstResult.delivery?.compositeSha);

    // If a holder loses its lock externally mid-flight, it must NOT promote or save state
    const lot2 = createLotBranch(
      repo,
      firstResult.delivery!.compositeSha!,
      "lot-2",
      { "src/c2.ts": "export const c2 = 2;\n" },
      "feat: c2",
    );
    await engine.ingestLot({
      projectId: "app-conc",
      repo,
      ...buildAttestedLotInput({
        id: "lot-2",
        taskKey: "T-81",
        baseSha: firstResult.delivery!.compositeSha!,
        headSha: lot2.headSha,
        treeSha: lot2.treeSha,
        ownedPaths: ["src/c2.ts"],
        sealedAtMs: clock + 1_000,
      }),
    });

    let releaseSecondGate!: () => void;
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecondGate = resolve;
    });

    const engineLost = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "app-conc": repoCfg } }),
      nowMs: () => clock,
      leaseMs: 60_000,
      deps: {
        execFile: async () => {
          secondStarted();
          await secondGate;
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    const staleDispatch = engineLost.evaluateRepo({ projectId: "app-conc", repo, activeRepoRuns: 0 });
    await secondStartedPromise;

    // Simulate loss of the kernel flock: the helper that holds it dies (the kernel frees the lock)
    const repoLockPath = join(
      storageDir,
      "release-train",
      createHash("sha256").update(`${repo}\0main`, "utf8").digest("hex").slice(0, 16),
      "state.lock",
    );
    const helperPid = JSON.parse(readFileSync(repoLockPath, "utf8")).helperPid as number;
    expect(Number.isInteger(helperPid) && helperPid > 0).toBe(true);
    process.kill(helperPid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 200));

    releaseSecondGate();
    await expect(staleDispatch).rejects.toThrow(ReleaseTrainLockLostError);
    // Remote main must NOT have been advanced by the stale holder
    expect(git(bareOrigin, ["rev-parse", "refs/heads/main"])).toBe(firstResult.delivery?.compositeSha);
    // Lot 2 must still be queued in state.json
    expect((await engineLost.getStatus("app-conc")).trains[0]?.collected).toBe(1);
    // The lost holder cleaned its own diagnostic metadata and the kernel lock is free again
    const reacquired = await acquireAtomicFileLock(repoLockPath, () => clock, 60_000);
    expect(reacquired.isHeld()).toBe(true);
    reacquired();
  });
});
