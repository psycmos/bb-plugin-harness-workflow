import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { GitCommandResult, GitRunner } from "../src/release-train/git-ops";
import {
  RATE_LIMIT_BACKOFF_MS,
  buildOpenPrsGraphQlQuery,
  classifyRequiredStatusOnHead,
  collectPrLots,
  computeAdaptiveScanDelayMs,
  matchesAnyRegex,
  type OpenPullRequest,
  type PrChangedFile,
} from "../src/release-train/pr-source";
import {
  ReleaseTrainPrSourceSchema,
  ReleaseTrainRepoConfigSchema,
  parseRepoReleaseTrainFile,
  resolveEffectiveRepoConfig,
} from "../src/release-train/schema";

describe("ReleaseTrainPrSourceSchema and parseRepoReleaseTrainFile (fail-closed)", () => {
  it("provides fail-closed defaults for prSource on repo config", () => {
    const prSource = ReleaseTrainPrSourceSchema.parse({});
    expect(prSource).toEqual({
      enabled: false,
      label: "ready",
      requiredStatus: "ci-green",
      scanIntervalSec: 30,
      idleScanIntervalSec: 300,
      requireUpToDateBranch: false,
      skipVerifyIfUpToDate: false,
      removeLabelOnEviction: true,
      commentOnEviction: true,
      allowedAuthorAssociations: ["OWNER", "MEMBER", "COLLABORATOR"],
    });

    const repoConfig = ReleaseTrainRepoConfigSchema.parse({});
    expect(repoConfig.prSource).toEqual(prSource);
  });

  it("rejects glob patterns like drizzle/** and workers/*/migrations/** in pathClassifiers and accepts valid regexes", () => {
    expect(() =>
      parseRepoReleaseTrainFile(
        JSON.stringify({
          pathClassifiers: {
            migrations: ["drizzle/**"],
          },
        }),
      ),
    ).toThrow();

    expect(() =>
      parseRepoReleaseTrainFile(
        JSON.stringify({
          pathClassifiers: {
            migrations: ["workers/*/migrations/**"],
          },
        }),
      ),
    ).toThrow();

    const valid = parseRepoReleaseTrainFile(
      JSON.stringify({
        mode: "propose",
        pathClassifiers: {
          migrations: ["^drizzle/", "^migrations?/", "^workers/[^/]+/(?:memory-)?migrations/", "\\.sql$"],
        },
        prSource: {
          label: "merge-ready",
          requiredStatus: "ci-green",
          postMergeNoticeDir: "notices/merged",
        },
      }),
    );

    expect(valid.mode).toBe("propose");
    expect(valid.pathClassifiers?.migrations).toEqual([
      "^drizzle/",
      "^migrations?/",
      "^workers/[^/]+/(?:memory-)?migrations/",
      "\\.sql$",
    ]);
    expect(valid.prSource?.postMergeNoticeDir).toBe("notices/merged");
  });

  it("rejects malformed JSON, unknown keys, mode propose-manual, and unsafe postMergeNoticeDir", () => {
    expect(() => parseRepoReleaseTrainFile("{not-json")).toThrow();
    expect(() => parseRepoReleaseTrainFile(JSON.stringify({ unknownKey: true }))).toThrow();
    expect(() => parseRepoReleaseTrainFile(JSON.stringify({ mode: "propose-manual" }))).toThrow();
    expect(() =>
      parseRepoReleaseTrainFile(
        JSON.stringify({
          prSource: { postMergeNoticeDir: "../escape" },
        }),
      ),
    ).toThrow();
    expect(() =>
      parseRepoReleaseTrainFile(
        JSON.stringify({
          prSource: { postMergeNoticeDir: "notices;rm -rf /" },
        }),
      ),
    ).toThrow();
    expect(() =>
      parseRepoReleaseTrainFile(
        JSON.stringify({
          prSource: { label: "ready\nnext" },
        }),
      ),
    ).toThrow();
  });

  it("enforces UI > repo fail-closed precedence for prSource fields", () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: {
        enabled: false,
        skipVerifyIfUpToDate: false,
        requireUpToDateBranch: true,
        scanIntervalSec: 45,
        idleScanIntervalSec: 360,
        allowedAuthorAssociations: ["OWNER", "MEMBER"],
      },
    });

    const attempted = resolveEffectiveRepoConfig(owner, {
      prSource: {
        enabled: true,
        skipVerifyIfUpToDate: true,
        requireUpToDateBranch: false,
        scanIntervalSec: 15,
        idleScanIntervalSec: 60,
        allowedAuthorAssociations: ["OWNER", "COLLABORATOR"],
        label: "queue-ready",
        requiredStatus: "ci/all-green",
        removeLabelOnEviction: false,
        commentOnEviction: false,
        postMergeNoticeDir: "var/notices",
      },
    });

    expect(attempted.config.prSource.enabled).toBe(false);
    expect(attempted.config.prSource.skipVerifyIfUpToDate).toBe(false);
    expect(attempted.config.prSource.requireUpToDateBranch).toBe(true);
    expect(attempted.config.prSource.scanIntervalSec).toBe(45);
    expect(attempted.config.prSource.idleScanIntervalSec).toBe(360);
    expect(attempted.config.prSource.allowedAuthorAssociations).toEqual(["OWNER"]);
    expect(attempted.config.prSource.label).toBe("queue-ready");
    expect(attempted.config.prSource.requiredStatus).toBe("ci/all-green");
    expect(attempted.config.prSource.removeLabelOnEviction).toBe(false);
    expect(attempted.config.prSource.commentOnEviction).toBe(false);
    expect(attempted.config.prSource.postMergeNoticeDir).toBe("var/notices");
    expect(attempted.refusedOverrides).toEqual(
      expect.arrayContaining([
        expect.stringContaining("prSource.enabled"),
        expect.stringContaining("prSource.skipVerifyIfUpToDate"),
        expect.stringContaining("prSource.requireUpToDateBranch"),
        expect.stringContaining("prSource.scanIntervalSec"),
        expect.stringContaining("prSource.idleScanIntervalSec"),
        expect.stringContaining("prSource.allowedAuthorAssociations"),
      ]),
    );

    // Repo can always tighten: disable enabled, enable requireUpToDateBranch, increase intervals.
    const ownerPermissive = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: {
        enabled: true,
        skipVerifyIfUpToDate: true,
        requireUpToDateBranch: false,
        scanIntervalSec: 30,
        idleScanIntervalSec: 300,
        allowedAuthorAssociations: ["OWNER", "MEMBER", "COLLABORATOR"],
      },
    });
    const tightened = resolveEffectiveRepoConfig(ownerPermissive, {
      prSource: {
        enabled: false,
        skipVerifyIfUpToDate: false,
        requireUpToDateBranch: true,
        scanIntervalSec: 60,
        idleScanIntervalSec: 600,
        allowedAuthorAssociations: ["OWNER"],
      },
    });
    expect(tightened.config.prSource.enabled).toBe(false);
    expect(tightened.config.prSource.skipVerifyIfUpToDate).toBe(false);
    expect(tightened.config.prSource.requireUpToDateBranch).toBe(true);
    expect(tightened.config.prSource.scanIntervalSec).toBe(60);
    expect(tightened.config.prSource.idleScanIntervalSec).toBe(600);
    expect(tightened.config.prSource.allowedAuthorAssociations).toEqual(["OWNER"]);
    expect(tightened.refusedOverrides).toEqual([]);
  });

  it("does not inject defaults for omitted prSource fields in partial repo config (pr-source-partial-defaults)", () => {
    const parsed = parseRepoReleaseTrainFile(
      JSON.stringify({
        prSource: {
          label: "merge-ready",
        },
      }),
    );

    expect(parsed.prSource).toEqual({ label: "merge-ready" });
    expect(parsed.prSource?.enabled).toBeUndefined();
    expect(parsed.prSource?.requiredStatus).toBeUndefined();
    expect(parsed.prSource?.scanIntervalSec).toBeUndefined();
    expect(parsed.prSource?.idleScanIntervalSec).toBeUndefined();
    expect(parsed.prSource?.requireUpToDateBranch).toBeUndefined();
    expect(parsed.prSource?.skipVerifyIfUpToDate).toBeUndefined();
    expect(parsed.prSource?.removeLabelOnEviction).toBeUndefined();
    expect(parsed.prSource?.commentOnEviction).toBeUndefined();
    expect(parsed.prSource?.allowedAuthorAssociations).toBeUndefined();

    const owner = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: {
        enabled: true,
        label: "ready",
        requiredStatus: "custom-ci",
        scanIntervalSec: 60,
        idleScanIntervalSec: 600,
        requireUpToDateBranch: true,
        skipVerifyIfUpToDate: true,
        removeLabelOnEviction: false,
        commentOnEviction: false,
        allowedAuthorAssociations: ["OWNER"],
        postMergeNoticeDir: "owner/notices",
      },
    });

    const resolved = resolveEffectiveRepoConfig(owner, parsed);
    expect(resolved.refusedOverrides).toEqual([]);
    expect(resolved.config.prSource).toEqual({
      enabled: true,
      label: "merge-ready",
      requiredStatus: "custom-ci",
      scanIntervalSec: 60,
      idleScanIntervalSec: 600,
      requireUpToDateBranch: true,
      skipVerifyIfUpToDate: true,
      removeLabelOnEviction: false,
      commentOnEviction: false,
      allowedAuthorAssociations: ["OWNER"],
      postMergeNoticeDir: "owner/notices",
    });
  });

  it("disables prSource ingestion fail-closed when owner/repo allowedAuthorAssociations intersection is empty (pr-source-empty-author-intersection)", async () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: {
        enabled: true,
        allowedAuthorAssociations: ["OWNER"],
      },
    });

    const resolved = resolveEffectiveRepoConfig(owner, {
      prSource: {
        allowedAuthorAssociations: ["COLLABORATOR"],
      },
    });

    expect(resolved.config.prSource.enabled).toBe(false);
    expect(resolved.refusedOverrides).toEqual(
      expect.arrayContaining([expect.stringContaining("prSource.allowedAuthorAssociations")]),
    );

    const fetchOpenPrs = vi.fn(async () => [makePr({ number: 91, authorAssociation: "OWNER" })]);
    const collectRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: resolved.config,
      deps: {
        fetchOpenPrs,
        getPrChangedFiles: async () => [{ filename: "src/app.ts" }],
        gitRunner: makeGitRunner(),
      },
    });

    expect(collectRes.lots).toEqual([]);
    expect(fetchOpenPrs).not.toHaveBeenCalled();
  });
});

const BASE_SHA = "1111111111111111111111111111111111111111";
const HEAD_SHA = "2222222222222222222222222222222222222222";
const HEAD_SHA_2 = "3333333333333333333333333333333333333333";
const TREE_SHA = "4444444444444444444444444444444444444444";
const TARGET_SHA = "5555555555555555555555555555555555555555";

function makePr(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number: 42,
    title: "feat: add widget",
    url: "https://github.com/acme/demo/pull/42",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefOid: HEAD_SHA,
    baseRefOid: BASE_SHA,
    baseRefName: "main",
    headRefName: "feat/widget",
    authorAssociation: "MEMBER",
    authorLogin: "alice",
    labels: ["ready"],
    statusRollupHeadOid: HEAD_SHA,
    statusRollupState: "SUCCESS",
    statusChecks: [{ name: "ci-green", state: "SUCCESS" }],
    ...overrides,
  };
}

function makeGitRunner(options: {
  fetchStatus?: number;
  targetFetchStatus?: number;
  fetchHeadSha?: string;
  commitExists?: boolean;
  treeSha?: string;
  targetSha?: string;
  staleLocalTargetSha?: string;
  exclusiveRefMissing?: boolean;
  isAncestor?: boolean;
  calls?: string[][];
} = {}): GitRunner {
  const {
    fetchStatus = 0,
    targetFetchStatus = 0,
    fetchHeadSha = HEAD_SHA,
    commitExists = true,
    treeSha = TREE_SHA,
    targetSha = TARGET_SHA,
    staleLocalTargetSha,
    exclusiveRefMissing = false,
    isAncestor = true,
    calls,
  } = options;

  let lastFetchedSha = fetchHeadSha;

  return (_repo: string, args: readonly string[]): GitCommandResult => {
    calls?.push([...args]);
    if (args[0] === "fetch") {
      const refSpec = args[args.length - 1] ?? "";
      if (refSpec.startsWith("pull/")) {
        if (fetchStatus === 0) {
          lastFetchedSha = fetchHeadSha;
        }
        return { status: fetchStatus, stdout: "", stderr: fetchStatus === 0 ? "" : "fetch failed" };
      }
      if (targetFetchStatus === 0) {
        lastFetchedSha = targetSha;
      }
      return {
        status: targetFetchStatus,
        stdout: "",
        stderr: targetFetchStatus === 0 ? "" : "target fetch failed",
      };
    }
    if (args[0] === "rev-parse") {
      const target = args[args.length - 1] ?? "";
      if (target === "FETCH_HEAD") {
        return { status: 0, stdout: `${lastFetchedSha}\n`, stderr: "" };
      }
      if (target.endsWith("^{commit}")) {
        const sha = target.slice(0, -"^{commit}".length);
        return commitExists
          ? { status: 0, stdout: `${sha}\n`, stderr: "" }
          : { status: 128, stdout: "", stderr: "missing commit" };
      }
      if (target.endsWith("^{tree}")) {
        return { status: 0, stdout: `${treeSha}\n`, stderr: "" };
      }
      if (target.startsWith("refs/bb-release-train/tmp/target-")) {
        return exclusiveRefMissing || targetFetchStatus !== 0
          ? { status: 1, stdout: "", stderr: "" }
          : { status: 0, stdout: `${targetSha}\n`, stderr: "" };
      }
      if (target.includes("main")) {
        return { status: 0, stdout: `${staleLocalTargetSha ?? targetSha}\n`, stderr: "" };
      }
    }
    if (args[0] === "update-ref" && args[1] === "-d") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
      return { status: isAncestor ? 0 : 1, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected git args: ${args.join(" ")}` };
  };
}

describe("pr-source pure helpers (GraphQL query, adaptive cadence, regex matching)", () => {
  it("builds a single batch GraphQL query covering PR metadata, labels, and head commit statusCheckRollup", () => {
    const query = buildOpenPrsGraphQlQuery();
    for (const token of [
      "headRefOid",
      "baseRefOid",
      "baseRefName",
      "headRefName",
      "isDraft",
      "state",
      "mergeable",
      "authorAssociation",
      "author",
      "url",
      "labels(first: 20)",
      "commits(last: 1)",
      "statusCheckRollup",
    ]) {
      expect(query).toContain(token);
    }
  });

  it("computes adaptive scan delay: 30s active, 300s idle, 900s rate-limit backoff", () => {
    const config = ReleaseTrainPrSourceSchema.parse({});
    const nowMs = 1_700_000_000_000;

    expect(
      computeAdaptiveScanDelayMs({ activeQueueCount: 2, rateLimitedUntilMs: null, nowMs, config }),
    ).toBe(30_000);

    expect(
      computeAdaptiveScanDelayMs({ activeQueueCount: 0, rateLimitedUntilMs: null, nowMs, config }),
    ).toBe(300_000);

    expect(RATE_LIMIT_BACKOFF_MS).toBe(900_000);
    expect(
      computeAdaptiveScanDelayMs({
        activeQueueCount: 3,
        rateLimitedUntilMs: nowMs + RATE_LIMIT_BACKOFF_MS,
        nowMs,
        config,
      }),
    ).toBe(900_000);

    // Expired rate-limit falls back to normal cadence.
    expect(
      computeAdaptiveScanDelayMs({
        activeQueueCount: 1,
        rateLimitedUntilMs: nowMs - 1,
        nowMs,
        config,
      }),
    ).toBe(30_000);
  });

  it("matches paths strictly via regex (never glob)", () => {
    const patterns = ["^drizzle/", "^migrations?/", "^workers/[^/]+/(?:memory-)?migrations/", "\\.sql$"];
    expect(matchesAnyRegex(["drizzle/migrations/001.sql"], patterns)).toBe(true);
    expect(matchesAnyRegex(["workers/sync/migrations/002.sql"], patterns)).toBe(true);
    expect(matchesAnyRegex(["workers/ingest/memory-migrations/003.sql"], patterns)).toBe(true);
    expect(matchesAnyRegex(["src/app/widget.ts"], patterns)).toBe(false);
  });
});

describe("collectPrLots deterministic admission, git fetch, renames, risk guards, and exact-SHA pinning", () => {
  it("fetches pull/<n>/head before resolving tree, includes previousFilename on renames, and builds untrusted IngestLotInput", async () => {
    const gitCalls: string[][] = [];
    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });
    const files: PrChangedFile[] = [
      { filename: "src/new-name.ts", previousFilename: "src/old-name.ts", additions: 12, deletions: 4 },
      { filename: "src/alpha.ts", additions: 5, deletions: 1 },
    ];

    const res = await collectPrLots({
      projectId: "demo-project",
      projectName: "Demo",
      repo: "/tmp/demo-repo",
      config,
      deps: {
        fetchOpenPrs: async () => [makePr()],
        getPrChangedFiles: async () => files,
        gitRunner: makeGitRunner({ calls: gitCalls }),
        nowMs: () => 1_700_000_000_000,
      },
    });

    expect(res.evictions).toEqual([]);
    expect(res.lots).toHaveLength(1);

    const fetchIdx = gitCalls.findIndex((c) => c[0] === "fetch" && c.includes("pull/42/head"));
    const treeIdx = gitCalls.findIndex((c) => c[0] === "rev-parse" && c.includes(`${HEAD_SHA}^{tree}`));
    expect(fetchIdx).toBeGreaterThanOrEqual(0);
    expect(treeIdx).toBeGreaterThan(fetchIdx);
    expect(gitCalls[fetchIdx]).toEqual(["fetch", "--no-tags", "origin", "pull/42/head"]);

    const lot = res.lots[0].lot;
    expect(lot.id).toBe("pr-42");
    expect(lot.taskKey).toBe("PR-42");
    expect(lot.baseSha).toBe(BASE_SHA);
    expect(lot.headSha).toBe(HEAD_SHA);
    expect(lot.compositeTree).toBe(TREE_SHA);
    expect(lot.ownedPaths).toEqual(["src/alpha.ts", "src/new-name.ts", "src/old-name.ts"]);
    expect(lot.c1Count).toBe(0);
    expect(lot.securityActive).toEqual([]);
    expect(lot.trusted).toBe(false);
    expect(lot.pesado).toBeUndefined();
    expect(lot.attestation).toBeUndefined();
    expect(lot.source).toEqual({
      kind: "github-pr",
      prNumber: 42,
      prUrl: "https://github.com/acme/demo/pull/42",
      prAuthor: "alice",
      headRefName: "feat/widget",
    });

    const expectedDigest = createHash("sha256")
      .update(
        JSON.stringify({
          source: "github-pr",
          prNumber: 42,
          headSha: HEAD_SHA,
          compositeTree: TREE_SHA,
          ownedPaths: ["src/alpha.ts", "src/new-name.ts", "src/old-name.ts"],
        }),
      )
      .digest("hex");
    expect(lot.manifestDigest).toBe(expectedDigest);
    expect(lot.bundleDigest).toBe(expectedDigest);
  });

  it("evicts PR with head-not-fetchable when git fetch pull/<n>/head fails (C1-5)", async () => {
    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });

    const res = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      deps: {
        fetchOpenPrs: async () => [makePr()],
        getPrChangedFiles: async () => [{ filename: "src/app.ts" }],
        gitRunner: makeGitRunner({ fetchStatus: 128 }),
      },
    });

    expect(res.lots).toEqual([]);
    expect(res.evictions).toHaveLength(1);
    expect(res.evictions[0]).toMatchObject({
      prNumber: 42,
      lotId: "pr-42",
      reason: "head-not-fetchable",
      removeLabel: true,
      comment: true,
    });
  });

  it("excludes migration paths via regex including drizzle, workers/*/migrations, memory-migrations, and renames", async () => {
    const config = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      risk: {
        pathClassifiers: {
          migrations: ["^drizzle/", "^migrations?/", "^workers/[^/]+/(?:memory-)?migrations/", "\\.sql$"],
        },
      },
      prSource: { enabled: true },
    });

    const migrationPaths: PrChangedFile[][] = [
      [{ filename: "drizzle/migrations/001.sql" }],
      [{ filename: "workers/sync/migrations/002.sql" }],
      [{ filename: "workers/ingest/memory-migrations/003.sql" }],
      [{ filename: "docs/notes.md", previousFilename: "drizzle/004_old.ts" }],
    ];

    for (const [idx, changed] of migrationPaths.entries()) {
      const res = await collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config,
        deps: {
          fetchOpenPrs: async () => [makePr({ number: 50 + idx })],
          getPrChangedFiles: async () => changed,
          gitRunner: makeGitRunner(),
        },
      });
      expect(res.lots).toEqual([]);
      expect(res.evictions).toHaveLength(1);
      expect(res.evictions[0].reason).toBe("migration-path-excluded");
    }
  });

  it("evicts untrusted authorAssociation (NONE), draft PRs, merge conflicts, empty diffs, and stale/non-success status", async () => {
    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });

    const cases: Array<{ pr: OpenPullRequest; files?: PrChangedFile[]; expectedReason: string }> = [
      { pr: makePr({ number: 1, authorAssociation: "NONE" }), expectedReason: "untrusted-author" },
      { pr: makePr({ number: 2, isDraft: true }), expectedReason: "draft-pr" },
      { pr: makePr({ number: 3, mergeable: "CONFLICTING" }), expectedReason: "merge-conflict" },
      {
        pr: makePr({ number: 4, statusChecks: [{ name: "ci-green", state: "FAILURE" }] }),
        expectedReason: "status-not-success",
      },
      {
        pr: makePr({ number: 5, statusRollupHeadOid: BASE_SHA }),
        expectedReason: "status-not-success",
      },
      { pr: makePr({ number: 6 }), files: [], expectedReason: "empty-diff" },
    ];

    for (const c of cases) {
      const res = await collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config,
        deps: {
          fetchOpenPrs: async () => [c.pr],
          getPrChangedFiles: async () => c.files ?? [{ filename: "src/ok.ts" }],
          gitRunner: makeGitRunner(),
        },
      });
      expect(res.lots).toEqual([]);
      expect(res.evictions).toHaveLength(1);
      expect(res.evictions[0].reason).toBe(c.expectedReason);
    }
  });

  it("blocks critical paths in auto mode (critical-path-requires-propose) and admits them in propose mode", async () => {
    const autoConfig = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });
    const autoRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: autoConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 77 })],
        getPrChangedFiles: async () => [{ filename: "src/auth/session.ts" }],
        gitRunner: makeGitRunner(),
      },
    });
    expect(autoRes.lots).toEqual([]);
    expect(autoRes.evictions[0]?.reason).toBe("critical-path-requires-propose");

    const proposeConfig = ReleaseTrainRepoConfigSchema.parse({ mode: "propose", prSource: { enabled: true } });
    const proposeRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: proposeConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 77 })],
        getPrChangedFiles: async () => [{ filename: "src/auth/session.ts" }],
        gitRunner: makeGitRunner(),
      },
    });
    expect(proposeRes.evictions).toEqual([]);
    expect(proposeRes.lots).toHaveLength(1);
    expect(proposeRes.lots[0].lot.id).toBe("pr-77");
  });

  it("supports Bors-style requireUpToDateBranch: false admits older base, true evicts branch-behind-target", async () => {
    const borsConfig = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: { enabled: true, requireUpToDateBranch: false },
    });
    const borsRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: borsConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 88 })],
        getPrChangedFiles: async () => [{ filename: "src/feature.ts" }],
        gitRunner: makeGitRunner({ isAncestor: false }),
      },
    });
    expect(borsRes.lots).toHaveLength(1);
    expect(borsRes.evictions).toEqual([]);

    const strictConfig = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: { enabled: true, requireUpToDateBranch: true },
    });
    const strictRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: strictConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 88 })],
        getPrChangedFiles: async () => [{ filename: "src/feature.ts" }],
        gitRunner: makeGitRunner({ isAncestor: false }),
      },
    });
    expect(strictRes.lots).toEqual([]);
    expect(strictRes.evictions).toHaveLength(1);
    expect(strictRes.evictions[0].reason).toBe("branch-behind-target");
  });

  it("implements exact-SHA pinning: supersedesLotIds on new green headSha and stalePendingLotIds + evictions on lost green status", async () => {
    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });

    // Case A: pending pr-42 had HEAD_SHA, PR now has green HEAD_SHA_2 -> supersedesLotIds includes pr-42
    const supersededRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots: [{ id: "pr-42", headSha: HEAD_SHA }],
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 42, headRefOid: HEAD_SHA_2, statusRollupHeadOid: HEAD_SHA_2 })],
        getPrChangedFiles: async () => [{ filename: "src/updated.ts" }],
        gitRunner: makeGitRunner({ fetchHeadSha: HEAD_SHA_2 }),
      },
    });
    expect(supersededRes.supersedesLotIds).toEqual(["pr-42"]);
    expect(supersededRes.stalePendingLotIds).toEqual([]);
    expect(supersededRes.lots).toHaveLength(1);
    expect(supersededRes.lots[0].lot.headSha).toBe(HEAD_SHA_2);

    // Case B: pending pr-42 lost green status -> stalePendingLotIds + evictions[]
    const staleRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots: [{ id: "pr-42", headSha: HEAD_SHA }],
      deps: {
        fetchOpenPrs: async () => [
          makePr({
            number: 42,
            headRefOid: HEAD_SHA_2,
            statusRollupHeadOid: HEAD_SHA_2,
            statusChecks: [{ name: "ci-green", state: "FAILURE" }],
          }),
        ],
        getPrChangedFiles: vi.fn(async () => [{ filename: "src/updated.ts" }]),
        gitRunner: makeGitRunner(),
      },
    });
    expect(staleRes.lots).toEqual([]);
    expect(staleRes.supersedesLotIds).toEqual([]);
    expect(staleRes.stalePendingLotIds).toEqual(["pr-42"]);
    expect(staleRes.evictions).toHaveLength(1);
    expect(staleRes.evictions[0]).toMatchObject({
      prNumber: 42,
      lotId: "pr-42",
      reason: "status-not-success",
    });
  });

  it("evicts PR with status-not-success when statusRollupHeadOid is missing, null, or invalid (pr-source-missing-rollup-sha)", async () => {
    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });

    const missingRollupCases: Array<OpenPullRequest["statusRollupHeadOid"]> = [
      undefined,
      null,
      "",
      "not-a-valid-sha",
    ];

    for (const [idx, statusRollupHeadOid] of missingRollupCases.entries()) {
      const res = await collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config,
        deps: {
          fetchOpenPrs: async () => [makePr({ number: 120 + idx, statusRollupHeadOid })],
          getPrChangedFiles: async () => [{ filename: "src/ok.ts" }],
          gitRunner: makeGitRunner(),
        },
      });
      expect(res.lots).toEqual([]);
      expect(res.evictions).toHaveLength(1);
      expect(res.evictions[0].reason).toBe("status-not-success");
    }
  });

  it("fetches remote targetBranch before ancestry check and fails closed if remote target cannot be fetched (pr-source-stale-target-ref)", async () => {
    const strictConfig = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: { enabled: true, requireUpToDateBranch: true },
    });

    const staleLocalSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const freshRemoteSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const gitCalls: string[][] = [];

    const upToDateRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: strictConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 130 })],
        getPrChangedFiles: async () => [{ filename: "src/feature.ts" }],
        gitRunner: makeGitRunner({
          targetSha: freshRemoteSha,
          staleLocalTargetSha: staleLocalSha,
          isAncestor: true,
          calls: gitCalls,
        }),
      },
    });

    expect(upToDateRes.lots).toHaveLength(1);
    const targetFetchIdx = gitCalls.findIndex(
      (c) =>
        c[0] === "fetch" &&
        c[1] === "--no-tags" &&
        c[2] === "origin" &&
        (c[3] ?? "").startsWith("+refs/heads/main:refs/bb-release-train/tmp/target-"),
    );
    const fetchedTmpRef = targetFetchIdx >= 0 ? (gitCalls[targetFetchIdx][3] ?? "").split(":")[1] : "";
    const deleteTmpRefIdx = gitCalls.findIndex(
      (c) => c[0] === "update-ref" && c[1] === "-d" && c[2] === fetchedTmpRef,
    );
    const ancestorIdx = gitCalls.findIndex((c) => c[0] === "merge-base" && c[1] === "--is-ancestor");
    expect(targetFetchIdx).toBeGreaterThanOrEqual(0);
    expect(deleteTmpRefIdx).toBeGreaterThan(targetFetchIdx);
    expect(ancestorIdx).toBeGreaterThan(targetFetchIdx);
    expect(gitCalls[ancestorIdx]).toEqual(["merge-base", "--is-ancestor", freshRemoteSha, HEAD_SHA]);

    // When remote target fetch fails, must refuse fail-closed even if a stale local ref exists.
    const failedFetchRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: strictConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 131 })],
        getPrChangedFiles: async () => [{ filename: "src/feature.ts" }],
        gitRunner: makeGitRunner({
          targetFetchStatus: 128,
          staleLocalTargetSha: staleLocalSha,
          isAncestor: true,
        }),
      },
    });
    expect(failedFetchRes.lots).toEqual([]);
    expect(failedFetchRes.evictions).toHaveLength(1);
    expect(failedFetchRes.evictions[0].reason).toBe("branch-behind-target");

    // Fetch succeeds but the exclusive ref cannot be confirmed: never fall back to FETCH_HEAD or local refs.
    const unconfirmedRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: strictConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 132 })],
        getPrChangedFiles: async () => [{ filename: "src/feature.ts" }],
        gitRunner: makeGitRunner({
          exclusiveRefMissing: true,
          staleLocalTargetSha: staleLocalSha,
          isAncestor: true,
        }),
      },
    });
    expect(unconfirmedRes.lots).toEqual([]);
    expect(unconfirmedRes.evictions).toHaveLength(1);
    expect(unconfirmedRes.evictions[0].reason).toBe("branch-behind-target");
  });

  it("uses exclusive per-operation tmp ref for concurrent target fetches and always cleans up in finally (BBP-144)", async () => {
    const strictConfig = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: { enabled: true, requireUpToDateBranch: true },
    });

    const targetShaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const targetShaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha1 = "1111111111111111111111111111111111111112";
    const headSha2 = "2222222222222222222222222222222222222223";

    const liveRefs = new Map<string, string>();
    const fetchedTargetRefs: string[] = [];
    const deletedTargetRefs: string[] = [];
    const ancestorTargetsByHead = new Map<string, string>();
    let targetFetchCounter = 0;

    const sharedGitRunner: GitRunner = (_repo, args) => {
      if (args[0] === "fetch") {
        const refSpec = args[args.length - 1] ?? "";
        if (refSpec.startsWith("pull/")) {
          return { status: 0, stdout: "", stderr: "" };
        }
        const colonIdx = refSpec.indexOf(":");
        const dstRef = colonIdx >= 0 ? refSpec.slice(colonIdx + 1) : "";
        fetchedTargetRefs.push(dstRef);
        const sha = targetFetchCounter === 0 ? targetShaB : targetShaA;
        targetFetchCounter += 1;
        liveRefs.set(dstRef, sha);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "rev-parse") {
        const target = args[args.length - 1] ?? "";
        if (target === "FETCH_HEAD") {
          return { status: 1, stdout: "", stderr: "" };
        }
        if (target.endsWith("^{commit}")) {
          return { status: 0, stdout: `${target.slice(0, -"^{commit}".length)}\n`, stderr: "" };
        }
        if (target.endsWith("^{tree}")) {
          return { status: 0, stdout: `${TREE_SHA}\n`, stderr: "" };
        }
        const val = liveRefs.get(target);
        return val ? { status: 0, stdout: `${val}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "update-ref" && args[1] === "-d") {
        const ref = args[2] ?? "";
        deletedTargetRefs.push(ref);
        liveRefs.delete(ref);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        ancestorTargetsByHead.set(args[3] ?? "", args[2] ?? "");
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected git args: ${args.join(" ")}` };
    };

    const [res1, res2] = await Promise.all([
      collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config: strictConfig,
        deps: {
          fetchOpenPrs: async () => [makePr({ number: 201, headRefOid: headSha1, statusRollupHeadOid: headSha1 })],
          getPrChangedFiles: async () => [{ filename: "src/a.ts" }],
          gitRunner: sharedGitRunner,
          randomId: () => "op-one",
        },
      }),
      collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config: strictConfig,
        deps: {
          fetchOpenPrs: async () => [makePr({ number: 202, headRefOid: headSha2, statusRollupHeadOid: headSha2 })],
          getPrChangedFiles: async () => [{ filename: "src/b.ts" }],
          gitRunner: sharedGitRunner,
          randomId: () => "op-two",
        },
      }),
    ]);

    expect(res1.lots).toHaveLength(1);
    expect(res2.lots).toHaveLength(1);
    expect(fetchedTargetRefs).toHaveLength(2);
    expect(fetchedTargetRefs[0]).toBe("refs/bb-release-train/tmp/target-op-one");
    expect(fetchedTargetRefs[1]).toBe("refs/bb-release-train/tmp/target-op-two");
    expect(new Set(fetchedTargetRefs).size).toBe(2);
    expect(ancestorTargetsByHead.get(headSha1)).toBe(targetShaB);
    expect(ancestorTargetsByHead.get(headSha2)).toBe(targetShaA);
    expect(deletedTargetRefs).toEqual(fetchedTargetRefs);
    expect(liveRefs.size).toBe(0);

    // Cleanup must also run in finally when fetch fails.
    const failedCalls: string[][] = [];
    const failRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config: strictConfig,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 203 })],
        getPrChangedFiles: async () => [{ filename: "src/c.ts" }],
        gitRunner: makeGitRunner({ targetFetchStatus: 128, calls: failedCalls }),
        randomId: () => "op-fail",
      },
    });
    expect(failRes.lots).toEqual([]);
    expect(failRes.evictions[0]?.reason).toBe("branch-behind-target");
    expect(failedCalls).toContainEqual(["update-ref", "-d", "refs/bb-release-train/tmp/target-op-fail"]);
  });

  it("includes GraphQL pagination fields and avoids marking unseen pending lots stale when scanComplete is false (BBP-143)", async () => {
    const query = buildOpenPrsGraphQlQuery();
    expect(query).toContain("$after: String = null");
    expect(query).toContain("after: $after");
    expect(query).toContain("pageInfo");
    expect(query).toContain("hasNextPage");
    expect(query).toContain("endCursor");

    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });
    const existingPendingLots = [
      { id: "pr-42", headSha: HEAD_SHA },
      { id: "pr-99", headSha: HEAD_SHA_2 },
    ];

    // Partial page (hasNextPage: true) -> scanComplete: false, pr-99 must NOT be marked stale
    const partialRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots,
      deps: {
        fetchOpenPrs: async () => ({ prs: [makePr({ number: 42 })], hasNextPage: true }),
        getPrChangedFiles: async () => [{ filename: "src/ok.ts" }],
        gitRunner: makeGitRunner(),
      },
    });
    expect(partialRes.scanComplete).toBe(false);
    expect(partialRes.lots).toHaveLength(1);
    expect(partialRes.stalePendingLotIds).toEqual([]);

    // Explicit scanComplete: false -> pr-99 must NOT be marked stale
    const explicitIncompleteRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots,
      deps: {
        fetchOpenPrs: async () => ({ prs: [makePr({ number: 42 })], scanComplete: false }),
        getPrChangedFiles: async () => [{ filename: "src/ok.ts" }],
        gitRunner: makeGitRunner(),
      },
    });
    expect(explicitIncompleteRes.scanComplete).toBe(false);
    expect(explicitIncompleteRes.stalePendingLotIds).toEqual([]);

    // Complete scan -> pr-99 IS marked stale
    const completeRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots,
      deps: {
        fetchOpenPrs: async () => ({ prs: [makePr({ number: 42 })], hasNextPage: false, scanComplete: true }),
        getPrChangedFiles: async () => [{ filename: "src/ok.ts" }],
        gitRunner: makeGitRunner(),
      },
    });
    expect(completeRes.scanComplete).toBe(true);
    expect(completeRes.stalePendingLotIds).toEqual(["pr-99"]);

    // Legacy array return remains backward-compatible and treated as scanComplete: true
    const legacyRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots,
      deps: {
        fetchOpenPrs: async () => [makePr({ number: 42 })],
        getPrChangedFiles: async () => [{ filename: "src/ok.ts" }],
        gitRunner: makeGitRunner(),
      },
    });
    expect(legacyRes.scanComplete).toBe(true);
    expect(legacyRes.stalePendingLotIds).toEqual(["pr-99"]);
  });

  it("defers PRs with pending/in-progress requiredStatus on exact head without eviction while preserving fail-closed evictions (BBP-164)", async () => {
    const config = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", prSource: { enabled: true } });

    const pendingStates = ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "EXPECTED", "REQUESTED"] as const;
    for (const [idx, state] of pendingStates.entries()) {
      const getPrChangedFiles = vi.fn(async () => [{ filename: "src/ok.ts" }]);
      const res = await collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config,
        deps: {
          fetchOpenPrs: async () => [
            makePr({
              number: 300 + idx,
              statusRollupHeadOid: HEAD_SHA,
              statusChecks: [{ name: "ci-green", state, conclusion: null }],
            }),
          ],
          getPrChangedFiles,
          gitRunner: makeGitRunner(),
        },
      });
      expect(res.lots).toEqual([]);
      expect(res.evictions).toEqual([]);
      expect(getPrChangedFiles).not.toHaveBeenCalled();
    }

    // Pending check on a new head still marks an existing pending lot from an older head as stale, without evicting the PR.
    const pendingWithOldLotRes = await collectPrLots({
      projectId: "demo-project",
      repo: "/tmp/demo-repo",
      config,
      existingPendingLots: [{ id: "pr-310", headSha: HEAD_SHA }],
      deps: {
        fetchOpenPrs: async () => [
          makePr({
            number: 310,
            headRefOid: HEAD_SHA_2,
            statusRollupHeadOid: HEAD_SHA_2,
            statusChecks: [{ name: "ci-green", state: "IN_PROGRESS", conclusion: null }],
          }),
        ],
        getPrChangedFiles: vi.fn(async () => [{ filename: "src/ok.ts" }]),
        gitRunner: makeGitRunner(),
      },
    });
    expect(pendingWithOldLotRes.lots).toEqual([]);
    expect(pendingWithOldLotRes.evictions).toEqual([]);
    expect(pendingWithOldLotRes.stalePendingLotIds).toEqual(["pr-310"]);

    // Terminal failures, missing/invalid/stale statusRollupHeadOid, or absent required check still evict fail-closed.
    const terminalFailCases: OpenPullRequest[] = [
      makePr({
        number: 320,
        statusChecks: [{ name: "ci-green", state: "COMPLETED", conclusion: "FAILURE" }],
      }),
      makePr({
        number: 321,
        statusChecks: [{ name: "ci-green", state: "COMPLETED", conclusion: "CANCELLED" }],
      }),
      makePr({
        number: 322,
        statusChecks: [{ name: "ci-green", state: "COMPLETED", conclusion: "TIMED_OUT" }],
      }),
      makePr({
        number: 323,
        statusChecks: [{ name: "ci-green", state: "PENDING", conclusion: "FAILURE" }],
      }),
      makePr({
        number: 324,
        statusRollupHeadOid: BASE_SHA,
        statusChecks: [{ name: "ci-green", state: "IN_PROGRESS", conclusion: null }],
      }),
      makePr({
        number: 325,
        statusRollupHeadOid: null,
        statusChecks: [{ name: "ci-green", state: "PENDING", conclusion: null }],
      }),
      makePr({
        number: 326,
        statusChecks: [{ name: "other-check", state: "IN_PROGRESS", conclusion: null }],
      }),
    ];

    for (const pr of terminalFailCases) {
      const res = await collectPrLots({
        projectId: "demo-project",
        repo: "/tmp/demo-repo",
        config,
        deps: {
          fetchOpenPrs: async () => [pr],
          getPrChangedFiles: async () => [{ filename: "src/ok.ts" }],
          gitRunner: makeGitRunner(),
        },
      });
      expect(res.lots).toEqual([]);
      expect(res.evictions).toHaveLength(1);
      expect(res.evictions[0].reason).toBe("status-not-success");
    }

    // Direct classifier fail-closed semantics (BBP-193 C1): with >1 checks of the same name,
    // any in-progress/queued check keeps status pending; only a unique latest timestamped SUCCESS is green.
    expect(
      classifyRequiredStatusOnHead(
        makePr({
          statusChecks: [
            { name: "ci-green", state: "IN_PROGRESS", conclusion: null },
            { name: "ci-green", state: "COMPLETED", conclusion: "SUCCESS" },
          ],
        }),
        "ci-green",
      ),
    ).toBe("pending");
    expect(
      classifyRequiredStatusOnHead(
        makePr({
          statusChecks: [
            { name: "ci-green", state: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-18T09:00:00Z" },
            { name: "ci-green", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ],
        }),
        "ci-green",
      ),
    ).toBe("green");
    expect(
      classifyRequiredStatusOnHead(
        makePr({
          statusChecks: [
            { name: "ci-green", state: "COMPLETED", conclusion: "FAILURE" },
            { name: "ci-green", state: "QUEUED", conclusion: null },
          ],
        }),
        "ci-green",
      ),
    ).toBe("pending");
    expect(
      classifyRequiredStatusOnHead(
        makePr({
          statusChecks: [{ name: "ci-green", state: "COMPLETED", conclusion: "ACTION_REQUIRED" }],
        }),
        "ci-green",
      ),
    ).toBe("failed");
  });
});
