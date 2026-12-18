// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  computeAttestationContentDigest,
  createDefaultRepoConfig,
  createReleaseTrainEngine,
  defaultGitRunner,
  executeTrainDelivery,
  loadRepoReleaseTrainFile,
  RATE_LIMIT_BACKOFF_MS,
  ReleaseTrainRepoConfigSchema,
  writePostMergeNotice,
  type OpenPullRequest,
  type ReleaseTrainRepoConfig,
  type ReleaseTrainStore,
} from "../src/release-train";
import {
  createHarnessService,
  createProductionReleaseTrainTimerScheduler,
} from "../server";
import { createHarnessStore } from "../src/server/storage";
import { runHarnessCli } from "../src/cli";
import { ReleaseTrainCard, type TrainView } from "../src/ui/ReleaseTrainCard";
import { ReleaseTrainSettings, type TrainProjectConfig } from "../src/ui/ReleaseTrainSettings";

const cleanupDirs: string[] = [];

afterEach(() => {
  cleanup();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepoWithBareRemote(prefix = "rt-pr-lig-"): {
  root: string;
  bare: string;
  repo: string;
  baseSha: string;
} {
  const root = makeTempDir(prefix);
  const bare = join(root, "origin.git");
  const repo = join(root, "work");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(bare, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test Bot"]);
  git(repo, ["config", "user.email", "bot@example.com"]);
  writeFileSync(join(repo, "README.md"), "base\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "initial commit"]);
  git(repo, ["remote", "add", "origin", bare]);
  git(repo, ["push", "-u", "origin", "main"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  return { root, bare, repo, baseSha };
}

function createCommitOnBranch(
  repo: string,
  baseSha: string,
  branchName: string,
  files: Record<string, string>,
  message: string,
): { headSha: string; treeSha: string } {
  git(repo, ["checkout", "-B", branchName, baseSha]);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repo, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
    git(repo, ["add", relPath]);
  }
  git(repo, ["commit", "-m", message]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);
  const treeSha = git(repo, ["rev-parse", "HEAD^{tree}"]);
  git(repo, ["checkout", "main"]);
  return { headSha, treeSha };
}

function pushPrHeadToBare(repo: string, headSha: string, prNumber: number): void {
  git(repo, ["push", "origin", `${headSha}:refs/pull/${prNumber}/head`]);
}

function makeMemoryKv() {
  const data = new Map<string, string>();
  return {
    async get(key: string) { return data.get(key) ?? null; },
    async set(key: string, value: string) { data.set(key, value); },
    async delete(key: string) { data.delete(key); },
    async list() { return [...data.keys()]; },
  };
}

function makePr(overrides: Partial<OpenPullRequest> & { number: number; headRefOid: string; baseRefOid: string }): OpenPullRequest {
  return {
    number: overrides.number,
    title: overrides.title ?? `PR #${overrides.number}`,
    url: overrides.url ?? `https://github.com/acme/demo/pull/${overrides.number}`,
    state: overrides.state ?? "OPEN",
    isDraft: overrides.isDraft ?? false,
    mergeable: overrides.mergeable ?? "MERGEABLE",
    headRefOid: overrides.headRefOid,
    baseRefOid: overrides.baseRefOid,
    baseRefName: overrides.baseRefName ?? "main",
    headRefName: overrides.headRefName ?? `feat/pr-${overrides.number}`,
    authorAssociation: overrides.authorAssociation ?? "OWNER",
    authorLogin: overrides.authorLogin ?? "alice",
    labels: overrides.labels ?? ["ready"],
    statusRollupHeadOid: overrides.statusRollupHeadOid ?? overrides.headRefOid,
    statusRollupState: overrides.statusRollupState ?? "SUCCESS",
    statusChecks: overrides.statusChecks ?? [
      { name: "ci-green", state: "COMPLETED", conclusion: "SUCCESS", appSlug: "github-actions" },
    ],
  };
}

describe("BBP-142-PR-LIGACAO · PR source wiring, guards, runtime scenarios and UI/CLI/i18n", () => {
  it("1. preserves existing behaviour when .bb/release-train.json is absent and prSource.enabled is false", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-1-");
    expect(loadRepoReleaseTrainFile(repo)).toBeNull();

    const c1 = createCommitOnBranch(repo, baseSha, "lot-a", { "src/a.ts": "export const a = 1;\n" }, "lot a");
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      prSource: { enabled: false },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({ storageDir, getConfig: () => store });

    await engine.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "lot-a",
        taskKey: "EX-1",
        baseSha,
        headSha: c1.headSha,
        bundleDigest: "d-a",
        manifestDigest: "m-a",
        compositeTree: c1.treeSha,
        ownedPaths: ["src/a.ts"],
        c1Count: 0,
        securityActive: [],
        passedCount: 1,
        attestation: { exitCode: 0, passedCount: 1 },
      },
    });
    // Trusted internal lot without verifyCommand still fails closed only for untrusted lots;
    // when attestation is untrusted without trustAnchor, wait: check trusted internal lot with verifyCommand
    const withVerifyStore: ReleaseTrainStore = {
      version: 1,
      configRevision: 2,
      projects: {
        p1: ReleaseTrainRepoConfigSchema.parse({
          ...cfg,
          verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        }),
      },
    };
    const engine2 = createReleaseTrainEngine({ storageDir, getConfig: () => withVerifyStore });
    const res = await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(res.action).toBe("executed");
    expect(res.delivery?.status).toBe("delivered");
  });

  it("2. fails closed with untrusted-lot-without-verify-command for untrusted PR lots unless skipVerifyIfUpToDate on 1-PR up-to-date train", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-2-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-10", { "src/p10.ts": "export const p10 = 1;\n" }, "pr 10");

    const baseCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      verifyCommand: null,
      window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      prSource: { enabled: true, skipVerifyIfUpToDate: false },
    });

    // Direct executeTrainDelivery must fail closed
    const directDelivery = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-untrusted",
      lots: [
        {
          id: "pr-10",
          taskKey: "PR-10",
          baseSha,
          headSha: c1.headSha,
          bundleDigest: "b10",
          ownedPaths: ["src/p10.ts"],
          trusted: false,
        } as never,
      ],
      config: baseCfg,
    });
    expect(directDelivery.status).toBe("failed");
    expect(directDelivery.error).toContain("untrusted-lot-without-verify-command");

    // evaluateRepo and flushNow must also fail closed
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: baseCfg } };
    const engine = createReleaseTrainEngine({ storageDir, getConfig: () => store });
    await engine.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "pr-10",
        taskKey: "PR-10",
        baseSha,
        headSha: c1.headSha,
        bundleDigest: "b10",
        manifestDigest: "m10",
        compositeTree: c1.treeSha,
        ownedPaths: ["src/p10.ts"],
        c1Count: 0,
        securityActive: [],
        trusted: false,
        source: { kind: "github-pr", prNumber: 10, prUrl: "https://github.com/acme/demo/pull/10", prAuthor: "alice", headRefName: "pr-10" },
      },
    });

    const evalRes = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalRes.reason).toContain("untrusted-lot-without-verify-command");

    const flushRes = await engine.flushNow({ projectId: "p1", repo });
    expect(flushRes.status).toBe("failed");
    expect(flushRes.error).toContain("untrusted-lot-without-verify-command");

    // Exception: skipVerifyIfUpToDate: true on a 1-PR train whose head already contains targetBranch tip
    const skipCfg = ReleaseTrainRepoConfigSchema.parse({
      ...baseCfg,
      prSource: { ...baseCfg.prSource, skipVerifyIfUpToDate: true },
    });
    const allowedDelivery = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-up-to-date",
      lots: [
        {
          id: "pr-10",
          taskKey: "PR-10",
          baseSha,
          headSha: c1.headSha,
          bundleDigest: "b10",
          ownedPaths: ["src/p10.ts"],
          trusted: false,
        } as never,
      ],
      config: skipCfg,
    });
    expect(allowedDelivery.status).toBe("delivered");
  });

  it("3. loads .bb/release-train.json with UI>repo precedence, rejects elevation/malformed JSON, and proposes 2 PRs in propose mode", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-3-");
    mkdirSync(join(repo, ".bb"), { recursive: true });

    // Malformed JSON -> fail-closed
    writeFileSync(join(repo, ".bb", "release-train.json"), "{ invalid json", "utf8");
    expect(() => loadRepoReleaseTrainFile(repo)).toThrow();

    // Repo tries to elevate mode: "auto" and prSource.enabled: true above owner ("propose", enabled: false)
    writeFileSync(
      join(repo, ".bb", "release-train.json"),
      JSON.stringify({
        mode: "auto",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        prSource: { enabled: true, label: "merge-ready" },
      }),
      "utf8",
    );
    const ownerProposeOff = ReleaseTrainRepoConfigSchema.parse({
      mode: "propose",
      verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      prSource: { enabled: false },
      window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
    });
    const engineRefused = createReleaseTrainEngine({
      storageDir: makeTempDir("rt-store-3a-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { p1: ownerProposeOff } }),
    });
    const evalRefused = await engineRefused.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalRefused.refusedOverrides.some((r) => r.includes("mode:"))).toBe(true);
    expect(evalRefused.refusedOverrides.some((r) => r.includes("prSource.enabled"))).toBe(true);

    // Owner enables propose + prSource.enabled: true + verifyCommand -> 2 PRs -> proposal, zero auto-merge
    const c1 = createCommitOnBranch(repo, baseSha, "pr-1", { "src/f1.ts": "export const f1 = 1;\n" }, "pr 1");
    const c2 = createCommitOnBranch(repo, baseSha, "pr-2", { "src/f2.ts": "export const f2 = 2;\n" }, "pr 2");
    const proposals: unknown[] = [];
    const ownerProposeOn = ReleaseTrainRepoConfigSchema.parse({
      mode: "propose",
      verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      prSource: { enabled: true },
      window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
    });
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { p1: ownerProposeOn } }),
      attentionSink: { publish: (ev) => { proposals.push(ev); } },
    });
    for (const [n, c, path] of [[1, c1, "src/f1.ts"], [2, c2, "src/f2.ts"]] as const) {
      await engine.ingestLot({
        projectId: "p1",
        repo,
        lot: {
          id: `pr-${n}`,
          taskKey: `PR-${n}`,
          baseSha,
          headSha: c.headSha,
          bundleDigest: `b-${n}`,
          manifestDigest: `m-${n}`,
          compositeTree: c.treeSha,
          ownedPaths: [path],
          c1Count: 0,
          securityActive: [],
          trusted: false,
          source: { kind: "github-pr", prNumber: n, prUrl: `https://github.com/acme/demo/pull/${n}`, prAuthor: "alice", headRefName: `pr-${n}` },
        },
      });
    }
    const res = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(res.action).toBe("proposed");
    expect(proposals).toHaveLength(1);
    expect(git(repo, ["rev-parse", "origin/main"])).toBe(baseSha);
  });

  it("4. delivers 2 PRs via local-merge-push with 1 composite verify, --no-ff preserving headSha, atomic postMergeNoticeDir and merge-commit in streaming-train-pr", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-4-");
    const noticeDir = makeTempDir("rt-notices-4-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-11", { "src/x.ts": "export const x = 1;\n" }, "pr 11");
    const c2 = createCommitOnBranch(repo, baseSha, "pr-12", { "src/y.ts": "export const y = 2;\n" }, "pr 12");

    let verifyCalls = 0;
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      publishCommand: null,
      window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      prSource: { enabled: true, postMergeNoticeDir: noticeDir },
    });
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { p1: cfg } }),
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    for (const [n, c, path] of [[11, c1, "src/x.ts"], [12, c2, "src/y.ts"]] as const) {
      await engine.ingestLot({
        projectId: "p1",
        repo,
        lot: {
          id: `pr-${n}`,
          taskKey: `PR-${n}`,
          baseSha,
          headSha: c.headSha,
          bundleDigest: `b-${n}`,
          manifestDigest: `m-${n}`,
          compositeTree: c.treeSha,
          ownedPaths: [path],
          c1Count: 0,
          securityActive: [],
          trusted: false,
          source: { kind: "github-pr", prNumber: n, prUrl: `https://github.com/acme/demo/pull/${n}`, prAuthor: "alice", headRefName: `pr-${n}` },
        },
      });
    }
    const res = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(res.action).toBe("executed");
    expect(res.delivery?.status).toBe("delivered");
    expect(verifyCalls).toBe(1);

    // Both headShas preserved as ancestors in --no-ff history on remote main
    git(repo, ["fetch", "origin", "main"]);
    const remoteMain = git(repo, ["rev-parse", "origin/main"]);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c1.headSha, remoteMain]).status).toBe(0);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c2.headSha, remoteMain]).status).toBe(0);

    // Atomic notice written in postMergeNoticeDir
    const notices = readdirSync(noticeDir).filter((f) => f.endsWith(".md"));
    expect(notices).toHaveLength(1);
    const noticeText = readFileSync(join(noticeDir, notices[0]), "utf8");
    expect(noticeText).toContain(res.trainId!);
    expect(noticeText).toContain("PR-11");
    expect(noticeText).toContain("PR-12");

    // streaming-train-pr passes mergeMethod: "merge" (never squash)
    const prInputs: Array<Record<string, unknown>> = [];
    const streamingCfg = ReleaseTrainRepoConfigSchema.parse({
      ...cfg,
      integrationStrategy: "streaming-train-pr",
    });
    const streamRes = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: remoteMain,
      trainId: "tr-stream-merge",
      lots: [
        {
          id: "pr-13",
          taskKey: "PR-13",
          baseSha: remoteMain,
          headSha: createCommitOnBranch(repo, remoteMain, "pr-13", { "src/z.ts": "export const z = 3;\n" }, "pr 13").headSha,
          bundleDigest: "b13",
          ownedPaths: ["src/z.ts"],
        },
      ],
      config: streamingCfg,
      deps: {
        execFile: () => ({ status: 0, stdout: "ok", stderr: "" }),
        ensurePullRequest: (input) => {
          prInputs.push(input as unknown as Record<string, unknown>);
          return { ok: true, prNumber: 99, prUrl: "https://github.com/acme/demo/pull/99", merged: false };
        },
      },
    });
    expect(streamRes.status).toBe("pending-pr");
    expect(prInputs[0]?.mergeMethod).toBe("merge");
  });

  it("5. Scenario #3 (concurrent main advance): CAS rejects stale non-ff push and recomposes onto new tip without losing PRs", async () => {
    const { repo, bare, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-5-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-21", { "src/p21.ts": "export const p21 = 1;\n" }, "pr 21");
    const c2 = createCommitOnBranch(repo, baseSha, "pr-22", { "src/p22.ts": "export const p22 = 2;\n" }, "pr 22");

    // Second clone to advance bare remote concurrently during verify
    const peer = makeTempDir("rt-peer-5-");
    git(peer, ["clone", bare, "."]);
    git(peer, ["config", "user.name", "Peer"]);
    git(peer, ["config", "user.email", "peer@example.com"]);

    let verifyCount = 0;
    let advancedMainSha = "";
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      bisection: { enabled: true, maxBaseRebaseRetries: 2 },
      prSource: { enabled: true },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { p1: cfg } }),
      deps: {
        execFile: () => {
          verifyCount += 1;
          if (verifyCount === 1) {
            // Advance remote main concurrently while first verify is running
            writeFileSync(join(peer, "CONCURRENT.md"), "concurrent main advance\n", "utf8");
            git(peer, ["add", "CONCURRENT.md"]);
            git(peer, ["commit", "-m", "concurrent advance"]);
            git(peer, ["push", "origin", "main"]);
            advancedMainSha = git(peer, ["rev-parse", "HEAD"]);
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    for (const [n, c, path] of [[21, c1, "src/p21.ts"], [22, c2, "src/p22.ts"]] as const) {
      await engine.ingestLot({
        projectId: "p1",
        repo,
        lot: {
          id: `pr-${n}`,
          taskKey: `PR-${n}`,
          baseSha,
          headSha: c.headSha,
          bundleDigest: `b-${n}`,
          manifestDigest: `m-${n}`,
          compositeTree: c.treeSha,
          ownedPaths: [path],
          c1Count: 0,
          securityActive: [],
          trusted: false,
        },
      });
    }

    const res = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(res.action).toBe("executed");
    expect(res.delivery?.status).toBe("delivered");
    expect(verifyCount).toBe(2);
    expect(res.delivery?.includedLotIds.sort()).toEqual(["pr-21", "pr-22"]);

    git(repo, ["fetch", "origin", "main"]);
    const finalRemoteMain = git(repo, ["rev-parse", "origin/main"]);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", advancedMainSha, finalRemoteMain]).status).toBe(0);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c1.headSha, finalRemoteMain]).status).toBe(0);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c2.headSha, finalRemoteMain]).status).toBe(0);
  });

  it("6. Scenario #4 (rate-limit / timeout / AbortSignal / adaptive cadence / OID short-circuit / reload idempotency)", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-6-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-31", { "src/p31.ts": "export const p31 = 1;\n" }, "pr 31");
    pushPrHeadToBare(repo, c1.headSha, 31);

    let nowVal = 1_700_000_000_000;
    const kv = makeMemoryKv();
    const store = createHarnessStore(kv);

    let mode: "rate-limit" | "timeout" | "ok" = "rate-limit";
    let fetchCalls = 0;
    let abortedCount = 0;

    const makeService = () =>
      createHarnessService({
        store,
        storageDir,
        now: () => nowVal,
        prSourceDeps: {
          scanTimeoutMs: 50,
          fetchOpenPrs: async ({ signal }) => {
            fetchCalls += 1;
            if (mode === "rate-limit") {
              throw new Error("API rate limit exceeded (HTTP 403)");
            }
            if (mode === "timeout") {
              return await new Promise((_resolve, reject) => {
                signal?.addEventListener("abort", () => {
                  abortedCount += 1;
                  reject(new Error("AbortError: scan timed out"));
                });
              });
            }
            return {
              prs: [makePr({ number: 31, headRefOid: c1.headSha, baseRefOid: baseSha })],
              scanComplete: true,
            };
          },
          getPrChangedFiles: async () => [{ filename: "src/p31.ts", additions: 1, deletions: 0 }],
          removePrLabel: async () => undefined,
          commentOnPr: async () => undefined,
        },
      });

    const svc1 = makeService();
    await svc1.release_train_config_upsert({
      projectId: "p1",
      repo,
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "propose",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        prSource: { enabled: true, scanIntervalSec: 30, idleScanIntervalSec: 300 },
      }),
    });

    // Rate-limit -> 15 min backoff
    const r1 = await svc1.scanPrSourcesOnce({ projectId: "p1" });
    expect(r1.results[0]?.rateLimited).toBe(true);
    expect(r1.results[0]?.nextDelayMs).toBeGreaterThanOrEqual(RATE_LIMIT_BACKOFF_MS);

    // Advance past backoff, trigger timeout -> aborts cleanly
    nowVal += RATE_LIMIT_BACKOFF_MS + 1000;
    mode = "timeout";
    const r2 = await svc1.scanPrSourcesOnce({ projectId: "p1" });
    expect(r2.results[0]?.timedOut).toBe(true);
    expect(abortedCount).toBeGreaterThanOrEqual(1);

    // Advance & succeed -> active queue cadence = 30s
    nowVal += 1000;
    mode = "ok";
    const r3 = await svc1.scanPrSourcesOnce({ projectId: "p1" });
    expect(r3.results[0]?.ingestedCount).toBe(1);
    expect(r3.results[0]?.nextDelayMs).toBe(30_000);

    // Shutdown/reload: stop svc1, create svc2 over same storageDir + kv -> idempotent re-hydration (no duplicate lots)
    svc1.stopPrSourceScanner();
    const svc2 = makeService();
    const statusAfterReload = await svc2.release_train_status({ projectId: "p1" });
    expect(statusAfterReload.trains[0]?.lots).toHaveLength(1);
    expect(statusAfterReload.trains[0]?.lots[0]?.id).toBe("pr-31");

    const r4 = await svc2.scanPrSourcesOnce({ projectId: "p1" });
    expect(r4.results[0]?.ingestedCount).toBe(0);
    const statusAfterRescan = await svc2.release_train_status({ projectId: "p1" });
    expect(statusAfterRescan.trains[0]?.lots).toHaveLength(1);

    // Empty queue + unchanged OID -> short-circuit avoids redundant GraphQL call and uses 300s idle cadence
    await svc2.release_train_action({ action: "exclude", projectId: "p1", lotId: "pr-31" });
    const callsBeforeIdle = fetchCalls;
    const r5 = await svc2.scanPrSourcesOnce({ projectId: "p1" });
    expect(r5.results[0]?.nextDelayMs).toBe(300_000);
    // Immediate second scan with same local OID short-circuits
    const r6 = await svc2.scanPrSourcesOnce({ projectId: "p1" });
    expect(r6.results[0]?.shortCircuited).toBe(true);
    expect(fetchCalls).toBe(callsBeforeIdle + 1);
    svc2.stopPrSourceScanner();
  });

  it("7. Scenario #5 (external vs internal failure): park-external keeps innocent PRs untouched; internal bisects culprit, removes label and posts 1 deduplicated comment", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-7-");
    const cGood = createCommitOnBranch(repo, baseSha, "pr-41", { "src/good.ts": "export const good = 1;\n" }, "good pr");
    const cBad = createCommitOnBranch(repo, baseSha, "pr-42", { "src/bad.ts": "export const bad = 0;\n" }, "bad pr");
    pushPrHeadToBare(repo, cGood.headSha, 41);
    pushPrHeadToBare(repo, cBad.headSha, 42);

    const removedLabels: Array<{ prNumber: number; label: string }> = [];
    const postedComments: Array<{ prNumber: number; body: string }> = [];
    let simulateExternal = true;

    const kv = makeMemoryKv();
    const store = createHarnessStore(kv);
    const svc = createHarnessService({
      store,
      storageDir,
      releaseTrainDeps: {
        execFile: (_prog, _args, opts) => {
          if (simulateExternal) {
            return { status: 1, stdout: "", stderr: "ECONNREFUSED runner offline", errorCode: "ECONNREFUSED" };
          }
          if (opts?.includedLotIds?.includes("pr-42")) {
            return { status: 1, stdout: "", stderr: "FAIL src/bad.ts assertion failed" };
          }
          return { status: 0, stdout: "PASS", stderr: "" };
        },
      },
      prSourceDeps: {
        fetchOpenPrs: async () => ({
          prs: [
            makePr({ number: 41, headRefOid: cGood.headSha, baseRefOid: baseSha }),
            makePr({ number: 42, headRefOid: cBad.headSha, baseRefOid: baseSha }),
          ],
          scanComplete: true,
        }),
        getPrChangedFiles: async ({ prNumber }) => [
          { filename: prNumber === 41 ? "src/good.ts" : "src/bad.ts", additions: 1, deletions: 0 },
        ],
        removePrLabel: async ({ prNumber, label }) => {
          removedLabels.push({ prNumber, label });
        },
        commentOnPr: async ({ prNumber, body }) => {
          postedComments.push({ prNumber, body });
        },
      },
    });

    await svc.release_train_config_upsert({
      projectId: "p1",
      repo,
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "auto",
        integrationStrategy: "local-merge-push",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
        bisection: { enabled: true, speculativeCulpritEviction: true },
        prSource: {
          enabled: true,
          requiredStatusSources: ["app:github-actions"],
          removeLabelOnEviction: true,
          commentOnEviction: true,
        },
      }),
    });

    await svc.scanPrSourcesOnce({ projectId: "p1" });

    // External failure: park-external -> 0 evictions, 0 labels removed, 0 comments
    await svc.release_train_evaluate({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(removedLabels).toHaveLength(0);
    expect(postedComments).toHaveLength(0);
    const statusAfterExternal = await svc.release_train_status({ projectId: "p1" });
    expect(statusAfterExternal.trains[0]?.lots.map((l) => l.id).sort()).toEqual(["pr-41", "pr-42"]);

    // Internal failure: speculative-o1 / binary-split evicts only pr-42, removes label, comments once, merges pr-41
    simulateExternal = false;
    await svc.release_train_evaluate({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(removedLabels).toEqual([{ prNumber: 42, label: "ready" }]);
    expect(postedComments).toHaveLength(1);
    expect(postedComments[0]?.prNumber).toBe(42);

    git(repo, ["fetch", "origin", "main"]);
    const remoteMain = git(repo, ["rev-parse", "origin/main"]);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", cGood.headSha, remoteMain]).status).toBe(0);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", cBad.headSha, remoteMain]).status).not.toBe(0);
    svc.stopPrSourceScanner();
  });

  it("8. replaces pending PR lot in-place on new push (exact-SHA) and evicts stale PR lots", async () => {
    const { repo, baseSha } = createRepoWithBareRemote();
    const storageDir = makeTempDir("rt-store-8-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-42-v1", { "src/f.ts": "export const v = 1;\n" }, "v1");
    const c2 = createCommitOnBranch(repo, baseSha, "pr-42-v2", { "src/f.ts": "export const v = 2;\n" }, "v2");

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { p1: createDefaultRepoConfig() } }),
    });

    await engine.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "pr-42",
        taskKey: "PR-42",
        baseSha,
        headSha: c1.headSha,
        bundleDigest: "d1",
        manifestDigest: "m1",
        compositeTree: c1.treeSha,
        ownedPaths: ["src/f.ts"],
        c1Count: 0,
        securityActive: [],
        trusted: false,
      },
    });
    await engine.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "pr-42",
        taskKey: "PR-42",
        baseSha,
        headSha: c2.headSha,
        bundleDigest: "d2",
        manifestDigest: "m2",
        compositeTree: c2.treeSha,
        ownedPaths: ["src/f.ts"],
        c1Count: 0,
        securityActive: [],
        trusted: false,
      },
    });

    const status1 = await engine.getStatus("p1");
    expect(status1.trains[0]?.lots).toHaveLength(1);
    expect(status1.trains[0]?.lots[0]?.headSha).toBe(c2.headSha);

    const evicted = await engine.evictStalePrLots("p1", ["pr-42"], repo);
    expect(evicted.evictedIds).toEqual(["pr-42"]);
    const status2 = await engine.getStatus("p1");
    expect(status2.trains[0]?.lots).toHaveLength(0);
  });

  it("9. wires UI, CLI and RPC for prSource (blocks prSourceEnabled without verifyCommand and renders PR source badge)", async () => {
    const kv = makeMemoryKv();
    const store = createHarnessStore(kv);
    const service = createHarnessService({ store, storageDir: makeTempDir("rt-store-9-") });

    // RPC rejects prSourceEnabled: true with verifyCommand: ""
    await expect(
      service.release_train_config_upsert({
        projectId: "p1",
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
          strategy: "local-merge-push",
          minLots: 1,
          maxLots: 4,
          maxWaitMinutes: 10,
          quiescenceSeconds: 30,
          riskGlobs: "",
          attestation: true,
          bisect: true,
          syncFfOnly: true,
          blackouts: "",
          guards: "",
          verifyCommand: "",
          prSourceEnabled: true,
        },
      }),
    ).rejects.toThrow(/verifyCommand|untrusted-lot-without-verify-command/i);

    // CLI supports --pr-source-enabled true|false (with verifyCommand configured first)
    await service.release_train_config_upsert({
      projectId: "p1",
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "propose",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      }),
    });
    const cliEnable = await runHarnessCli(["release-train", "set", "p1", "--pr-source-enabled", "true", "--json"], {
      service,
      pluginDir: process.cwd(),
    });
    expect(cliEnable.exitCode).toBe(0);
    const cfgAfterEnable = await service.release_train_config_get({ projectId: "p1" });
    expect(cfgAfterEnable.rawProjects.p1?.prSource.enabled).toBe(true);

    const cliDisable = await runHarnessCli(["release-train", "set", "p1", "--pr-source-enabled", "false", "--json"], {
      service,
      pluginDir: process.cwd(),
    });
    expect(cliDisable.exitCode).toBe(0);
    const cfgAfterDisable = await service.release_train_config_get({ projectId: "p1" });
    expect(cfgAfterDisable.rawProjects.p1?.prSource.enabled).toBe(false);

    // ReleaseTrainSettings blocks saving when prSourceEnabled is checked without verifyCommand
    const baseUiCfg: TrainProjectConfig = {
      mode: "propose",
      executor: "deterministic-git",
      crew: "",
      memberAddress: "",
      graphId: "",
      modelOverride: "",
      externalProgram: "",
      externalArgs: "",
      externalTimeoutMs: 300_000,
      strategy: "local-merge-push",
      minLots: 1,
      maxLots: 4,
      maxWaitMinutes: 10,
      quiescenceSeconds: 30,
      riskGlobs: "",
      attestation: true,
      bisect: true,
      syncFfOnly: true,
      blackouts: "",
      guards: "",
      verifyCommand: "",
      prSourceEnabled: false,
    };
    render(
      createElement(ReleaseTrainSettings, {
        projects: [{ id: "p1", name: "Alpha", config: baseUiCfg }],
        capabilities: { mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] },
        onSaveProject: vi.fn(),
        onResetProject: vi.fn(),
      }),
    );
    const prToggle = screen.getByLabelText(/PR source/i) as HTMLInputElement;
    fireEvent.click(prToggle);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toMatch(/verification/i);
    cleanup();

    // ReleaseTrainCard renders optional PR source badge
    const view: TrainView = {
      projectId: "p1",
      projectName: "Alpha",
      mode: "propose",
      state: "collecting",
      collected: 1,
      maxLots: 4,
      paused: false,
      guards: [],
      localTruthMinutes: null,
      lots: [
        {
          id: "pr-77",
          taskKey: "PR-77",
          headSha: "1234567890abcdef1234567890abcdef12345678",
          risk: "code-only",
          ageMinutes: 2,
          mergeTreeOk: true,
          source: {
            kind: "github-pr",
            prNumber: 77,
            prUrl: "https://github.com/acme/demo/pull/77",
            prAuthor: "alice",
            headRefName: "feat/77",
          },
        },
      ],
    };
    render(
      createElement(ReleaseTrainCard, {
        trains: [view],
        onFlush: vi.fn(),
        onTogglePause: vi.fn(),
        onExcludeLot: vi.fn(),
        onPromoteLot: vi.fn(),
      }),
    );
    expect(screen.getByText(/PR #77/)).toBeTruthy();

    // Reject symlinked postMergeNoticeDir and path traversal
    const targetDir = makeTempDir("rt-symlink-target-");
    const linkParent = makeTempDir("rt-symlink-parent-");
    const linkPath = join(linkParent, "link-notices");
    symlinkSync(targetDir, linkPath);
    expect(existsSync(linkPath)).toBe(true);
    expect(() =>
      writePostMergeNotice({
        noticeDir: linkPath,
        trainId: "tr-symlink",
        projectId: "p1",
        repo: targetDir,
        targetBranch: "main",
        compositeSha: "a".repeat(40),
        deliveredLots: [],
        deliveredAtMs: Date.now(),
      }),
    ).toThrow(/symlink/i);
    expect(() =>
      writePostMergeNotice({
        noticeDir: `${targetDir}/../escape`,
        trainId: "tr-trav",
        projectId: "p1",
        repo: targetDir,
        targetBranch: "main",
        compositeSha: "a".repeat(40),
        deliveredLots: [],
        deliveredAtMs: Date.now(),
      }),
    ).toThrow(/traversal/i);
  });

  it("10. BBP-148: aborts fail-closed in CAS retry when skipVerifyIfUpToDate 1-PR lot loses ancestry after concurrent main advance", async () => {
    const { repo, bare, baseSha: m1Sha } = createRepoWithBareRemote("rt-cas-guard-");
    const c1 = createCommitOnBranch(repo, m1Sha, "pr-10", { "src/p10.ts": "export const p10 = 1;\n" }, "pr 10");

    // Second clone used to advance bare remote M1 -> M2 on a disjoint file during first push
    const peer = makeTempDir("rt-peer-cas-");
    git(peer, ["clone", bare, "."]);
    git(peer, ["config", "user.name", "Peer"]);
    git(peer, ["config", "user.email", "peer@example.com"]);

    let pushCalls = 0;
    let m2Sha = "";

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      verifyCommand: null,
      window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      bisection: { enabled: true, maxBaseRebaseRetries: 2 },
      prSource: { enabled: true, skipVerifyIfUpToDate: true },
    });

    const delivery = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: m1Sha,
      trainId: "tr-cas-untrusted",
      lots: [
        {
          id: "pr-10",
          taskKey: "PR-10",
          baseSha: m1Sha,
          headSha: c1.headSha,
          bundleDigest: "b10",
          ownedPaths: ["src/p10.ts"],
          trusted: false,
        } as never,
      ],
      config: cfg,
      deps: {
        gitRunner: (cwd, args) => {
          if (args[0] === "push") {
            pushCalls += 1;
            if (pushCalls === 1) {
              writeFileSync(join(peer, "CONCURRENT_CAS.md"), "concurrent M2 commit\n", "utf8");
              git(peer, ["add", "CONCURRENT_CAS.md"]);
              git(peer, ["commit", "-m", "concurrent advance M1 -> M2"]);
              git(peer, ["push", "origin", "main"]);
              m2Sha = git(peer, ["rev-parse", "HEAD"]);
            }
          }
          return defaultGitRunner(cwd, args);
        },
      },
    });

    expect(m2Sha).toMatch(/^[0-9a-f]{40}$/);
    expect(m2Sha).not.toBe(m1Sha);
    expect(pushCalls).toBe(1);
    expect(delivery.status).toBe("failed");
    expect(delivery.includedLotIds).toEqual([]);
    expect(delivery.compositeSha).toBeNull();
    expect(delivery.compositeTree).toBeNull();
    expect(delivery.error).toContain("untrusted-lot-without-verify-command");
    expect(git(bare, ["rev-parse", "refs/heads/main"])).toBe(m2Sha);
    expect(delivery.trainRef).toBe("refs/heads/train/tr-cas-untrusted");
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", m2Sha, delivery.trainRef!]).status).not.toBe(0);
  });

  it("11. BBP-148: blocks skipVerifyIfUpToDate when prSource.enabled is false", async () => {
    const { repo, baseSha } = createRepoWithBareRemote("rt-prsrc-off-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-10", { "src/p10.ts": "export const p10 = 1;\n" }, "pr 10");

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      verifyCommand: null,
      window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      prSource: { enabled: false, skipVerifyIfUpToDate: true },
    });

    const delivery = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-prsource-disabled",
      lots: [
        {
          id: "pr-10",
          taskKey: "PR-10",
          baseSha,
          headSha: c1.headSha,
          bundleDigest: "b10",
          ownedPaths: ["src/p10.ts"],
          trusted: false,
        } as never,
      ],
      config: cfg,
    });

    expect(delivery.status).toBe("failed");
    expect(delivery.includedLotIds).toEqual([]);
    expect(delivery.compositeSha).toBeNull();
    expect(delivery.error).toContain("untrusted-lot-without-verify-command");
  });

  it("12. BBP-149: with prSource.enabled false and verifyCommand null, blocks unattested internal lots while delivering validly attested internal lots", async () => {
    const { repo, bare, baseSha } = createRepoWithBareRemote("rt-bbp149-");
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      verifyCommand: null,
      window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
      prSource: { enabled: false },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };

    // (a) Unattested internal lot (attestation.trusted === false) fails closed
    const storageUnattested = makeTempDir("rt-store-149a-");
    const engineUnattested = createReleaseTrainEngine({ storageDir: storageUnattested, getConfig: () => store });
    const cUnattested = createCommitOnBranch(
      repo,
      baseSha,
      "lot-unattested",
      { "src/unattested.ts": "export const u = 1;\n" },
      "unattested internal lot",
    );
    await engineUnattested.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "lot-unattested",
        taskKey: "EX-149-A",
        baseSha,
        headSha: cUnattested.headSha,
        bundleDigest: "d-unatt",
        manifestDigest: "m-unatt",
        compositeTree: cUnattested.treeSha,
        ownedPaths: ["src/unattested.ts"],
        c1Count: 0,
        securityActive: [],
        passedCount: 1,
        attestation: { exitCode: 0, passedCount: 1 },
      },
    });
    const evalUnattested = await engineUnattested.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalUnattested.reason).toContain("untrusted-lot-without-verify-command");
    const flushUnattested = await engineUnattested.flushNow({ projectId: "p1", repo });
    expect(flushUnattested.status).toBe("failed");
    expect(flushUnattested.error).toContain("untrusted-lot-without-verify-command");
    expect(git(bare, ["rev-parse", "refs/heads/main"])).toBe(baseSha);

    // (b) Validly attested internal lot (attestation.trusted === true via valid trustAnchor) delivers normally
    const storageAttested = makeTempDir("rt-store-149b-");
    const engineAttested = createReleaseTrainEngine({ storageDir: storageAttested, getConfig: () => store });
    const cAttested = createCommitOnBranch(
      repo,
      baseSha,
      "lot-attested",
      { "src/attested.ts": "export const a = 1;\n" },
      "attested internal lot",
    );
    const manifestDigest = createHash("sha256").update(`lot-attested:${cAttested.headSha}`).digest("hex");
    const payloadObj = {
      lotId: "lot-attested",
      taskKey: "EX-149-B",
      manifestDigest,
      compositeTree: cAttested.treeSha,
      exitCode: 0,
      passedCount: 3,
    };
    const integritySha256 = computeAttestationContentDigest(payloadObj);
    const payload = JSON.stringify({ ...payloadObj, integritySha256 });

    await engineAttested.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "lot-attested",
        taskKey: "EX-149-B",
        baseSha,
        headSha: cAttested.headSha,
        bundleDigest: manifestDigest,
        manifestDigest,
        compositeTree: cAttested.treeSha,
        ownedPaths: ["src/attested.ts"],
        c1Count: 0,
        securityActive: [],
        passedCount: 3,
        attestation: {
          integritySha256,
          exitCode: 0,
          passedCount: 3,
          payload,
        },
      },
      trustAnchor: {
        expectedIntegritySha256: integritySha256,
      },
    });
    const evalAttested = await engineAttested.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalAttested.action).toBe("executed");
    expect(evalAttested.delivery?.status).toBe("delivered");
    expect(evalAttested.delivery?.includedLotIds).toEqual(["lot-attested"]);
  });

  it("13. BBP-164 (a): scanPrSourcesOnce automatically invokes evaluateRepo after ingesting PRs", async () => {
    const { repo, baseSha } = createRepoWithBareRemote("rt-bbp164-a-");
    const storageDir = makeTempDir("rt-store-164a-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-51", { "src/p51.ts": "export const p51 = 1;\n" }, "pr 51");
    pushPrHeadToBare(repo, c1.headSha, 51);

    const kv = makeMemoryKv();
    const store = createHarnessStore(kv);
    const svc = createHarnessService({
      store,
      storageDir,
      prSourceDeps: {
        fetchOpenPrs: async () => ({
          prs: [makePr({ number: 51, headRefOid: c1.headSha, baseRefOid: baseSha })],
          scanComplete: true,
        }),
        getPrChangedFiles: async () => [{ filename: "src/p51.ts", additions: 1, deletions: 0 }],
        removePrLabel: async () => undefined,
        commentOnPr: async () => undefined,
      },
    });

    await svc.release_train_config_upsert({
      projectId: "p1",
      repo,
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "propose",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
        prSource: { enabled: true },
      }),
    });

    const scanRes = await svc.scanPrSourcesOnce({ projectId: "p1" });
    expect(scanRes.results[0]?.ingestedCount).toBe(1);

    // Without calling release_train_evaluate manually, propose mode must already have produced a proposal
    const attention = await svc.attention_list({ status: "open" });
    expect(attention.items.some((item) => item.kind === "decision" && item.dedupeKey?.includes("release-train"))).toBe(true);
    const status = await svc.release_train_status({ projectId: "p1" });
    expect(status.trains[0]?.lots.map((l) => l.id)).toEqual(["pr-51"]);
    svc.stopPrSourceScanner();
  });

  it("14. BBP-164 (b): release_train_evaluate forces a prSource scan before evaluating even inside idleScanIntervalSec", async () => {
    const { repo, baseSha } = createRepoWithBareRemote("rt-bbp164-b-");
    const storageDir = makeTempDir("rt-store-164b-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-52", { "src/p52.ts": "export const p52 = 2;\n" }, "pr 52");
    pushPrHeadToBare(repo, c1.headSha, 52);

    const nowVal = 1_700_100_000_000;
    let availablePrs: OpenPullRequest[] = [];
    const kv = makeMemoryKv();
    const store = createHarnessStore(kv);
    const svc = createHarnessService({
      store,
      storageDir,
      now: () => nowVal,
      prSourceDeps: {
        fetchOpenPrs: async () => ({ prs: availablePrs, scanComplete: true }),
        getPrChangedFiles: async () => [{ filename: "src/p52.ts", additions: 1, deletions: 0 }],
        removePrLabel: async () => undefined,
        commentOnPr: async () => undefined,
      },
    });

    await svc.release_train_config_upsert({
      projectId: "p1",
      repo,
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "propose",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
        prSource: { enabled: true, scanIntervalSec: 30, idleScanIntervalSec: 300 },
      }),
    });

    // Initial scan with empty queue caches OID and enters 300s idle window
    const initial = await svc.scanPrSourcesOnce({ projectId: "p1" });
    expect(initial.results[0]?.ingestedCount).toBe(0);

    // New PR arrives immediately (0ms elapsed -> normal scan short-circuits)
    availablePrs = [makePr({ number: 52, headRefOid: c1.headSha, baseRefOid: baseSha })];
    const idleScan = await svc.scanPrSourcesOnce({ projectId: "p1" });
    expect(idleScan.results[0]?.shortCircuited).toBe(true);

    // release_train_evaluate must force scan immediately and propose pr-52
    const evalRes = await svc.release_train_evaluate({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalRes.evaluated[0]?.action).toBe("proposed");
    const status = await svc.release_train_status({ projectId: "p1" });
    expect(status.trains[0]?.lots.map((l) => l.id)).toEqual(["pr-52"]);
    svc.stopPrSourceScanner();
  });

  it("15. BBP-164 (c): createProductionReleaseTrainTimerScheduler schedules, replaces, cancels, fires wake callback and cleans up on dispose", async () => {
    vi.useFakeTimers();
    try {
      let nowVal = 1_700_200_000_000;
      const woken: string[] = [];
      const scheduler = createProductionReleaseTrainTimerScheduler({
        now: () => nowVal,
        onWake: (repoKey) => {
          woken.push(repoKey);
        },
      });

      // Schedule and replace same repoKey -> only the newer wake fires
      scheduler.scheduleOneShot(nowVal + 5_000, "repo-a");
      expect(scheduler.pendingCount()).toBe(1);
      scheduler.scheduleOneShot(nowVal + 10_000, "repo-a");
      expect(scheduler.pendingCount()).toBe(1);

      // Schedule second repoKey and cancel it explicitly
      scheduler.scheduleOneShot(nowVal + 3_000, "repo-b");
      expect(scheduler.pendingCount()).toBe(2);
      scheduler.cancelOneShot("repo-b");
      expect(scheduler.pendingCount()).toBe(1);

      nowVal += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(woken).toEqual([]);

      nowVal += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(woken).toEqual(["repo-a"]);
      expect(scheduler.pendingCount()).toBe(0);

      // Schedule and dispose before firing -> callback must not fire
      scheduler.scheduleOneShot(nowVal + 4_000, "repo-c");
      expect(scheduler.pendingCount()).toBe(1);
      scheduler.dispose();
      expect(scheduler.pendingCount()).toBe(0);

      nowVal += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(woken).toEqual(["repo-a"]);

      // Post-dispose scheduleOneShot is ignored
      scheduler.scheduleOneShot(nowVal + 1_000, "repo-d");
      expect(scheduler.pendingCount()).toBe(0);

      // End-to-end integration with createHarnessService: quiescence timer wakes evaluateReleaseTrainByRepoKey
      const { repo, baseSha } = createRepoWithBareRemote("rt-bbp164-c-");
      const storageDir = makeTempDir("rt-store-164c-");
      const c1 = createCommitOnBranch(repo, baseSha, "pr-54", { "src/p54.ts": "export const p54 = 4;\n" }, "pr 54");
      pushPrHeadToBare(repo, c1.headSha, 54);
      let svcEvalByRepoKey: ((repoKey: string) => Promise<void>) | null = null;
      let resolveWake!: () => void;
      const wakeDone = new Promise<void>((r) => { resolveWake = r; });
      const liveScheduler = createProductionReleaseTrainTimerScheduler({
        now: () => nowVal,
        onWake: async (repoKey) => {
          await svcEvalByRepoKey?.(repoKey);
          resolveWake();
        },
      });
      const svc = createHarnessService({
        store: createHarnessStore(makeMemoryKv()),
        storageDir,
        now: () => nowVal,
        releaseTrainTimerScheduler: liveScheduler,
        prSourceDeps: {
          fetchOpenPrs: async () => ({
            prs: [makePr({ number: 54, headRefOid: c1.headSha, baseRefOid: baseSha })],
            scanComplete: true,
          }),
          getPrChangedFiles: async () => [{ filename: "src/p54.ts", additions: 1, deletions: 0 }],
          removePrLabel: async () => undefined,
          commentOnPr: async () => undefined,
        },
      });
      svcEvalByRepoKey = svc.evaluateReleaseTrainByRepoKey;
      await svc.release_train_config_upsert({
        projectId: "p1",
        repo,
        config: ReleaseTrainRepoConfigSchema.parse({
          mode: "propose",
          verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
          window: { minLots: 2, maxLots: 4, maxWaitMinutes: 1, quiescenceSeconds: 0, dispatchOnRepoIdle: false },
          prSource: { enabled: true },
        }),
      });
      await svc.scanPrSourcesOnce({ projectId: "p1" });
      expect(liveScheduler.pendingCount()).toBe(1);
      const beforeWake = await svc.attention_list({ status: "open" });
      expect(beforeWake.items.some((item) => item.kind === "decision" && item.dedupeKey?.includes("release-train"))).toBe(false);

      nowVal += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      await wakeDone;
      const afterWake = await svc.attention_list({ status: "open" });
      expect(afterWake.items.some((item) => item.kind === "decision" && item.dedupeKey?.includes("release-train"))).toBe(true);
      liveScheduler.dispose();
      svc.stopPrSourceScanner();
    } finally {
      vi.useRealTimers();
    }
  });

  it("16. BBP-164 (d): records lastScanError in release_train_status on scan failure and clears it to null on next success", async () => {
    const { repo, baseSha } = createRepoWithBareRemote("rt-bbp164-d-");
    const storageDir = makeTempDir("rt-store-164d-");
    const c1 = createCommitOnBranch(repo, baseSha, "pr-53", { "src/p53.ts": "export const p53 = 3;\n" }, "pr 53");
    pushPrHeadToBare(repo, c1.headSha, 53);

    let nowVal = 1_700_300_000_000;
    let shouldFail = true;
    const kv = makeMemoryKv();
    const store = createHarnessStore(kv);
    const svc = createHarnessService({
      store,
      storageDir,
      now: () => nowVal,
      prSourceDeps: {
        fetchOpenPrs: async () => {
          if (shouldFail) {
            throw new Error("gh auth failed: token missing");
          }
          return {
            prs: [makePr({ number: 53, headRefOid: c1.headSha, baseRefOid: baseSha })],
            scanComplete: true,
          };
        },
        getPrChangedFiles: async () => [{ filename: "src/p53.ts", additions: 1, deletions: 0 }],
        removePrLabel: async () => undefined,
        commentOnPr: async () => undefined,
      },
    });

    await svc.release_train_config_upsert({
      projectId: "p1",
      repo,
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "propose",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
        prSource: { enabled: true, scanIntervalSec: 30, idleScanIntervalSec: 300 },
      }),
    });

    const failedScan = await svc.scanPrSourcesOnce({ projectId: "p1" });
    expect(failedScan.results[0]?.error).toContain("gh auth failed: token missing");

    const statusAfterError = await svc.release_train_status({ projectId: "p1" });
    expect(statusAfterError.trains[0]?.lastScanError).toContain("gh auth failed: token missing");
    expect(statusAfterError.trains[0]?.lastScanAtMs).toBe(nowVal);

    // Next scan (even 1s later inside idleScanIntervalSec) must retry and clear lastScanError to null
    nowVal += 1_000;
    shouldFail = false;
    const okScan = await svc.scanPrSourcesOnce({ projectId: "p1" });
    expect(okScan.results[0]?.ingestedCount).toBe(1);

    const statusAfterOk = await svc.release_train_status({ projectId: "p1" });
    expect(statusAfterOk.trains[0]?.lastScanError).toBeNull();
    expect(statusAfterOk.trains[0]?.lastScanAtMs).toBe(nowVal);
    svc.stopPrSourceScanner();
  });
});
