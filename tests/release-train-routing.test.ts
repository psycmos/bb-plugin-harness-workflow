import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultDeliveryRoutingStore, ProjectDeliveryRoutingSchema } from "../src/delivery-routing";
import {
  DEFAULT_PACKAGE_INSTALL_READBACK_PATHS,
  PackageInstallDeployStageSchema,
  PackageInstallPreconditionsSchema,
  ReleaseTrainDomainMismatchError,
  ReleaseTrainRepoConfigSchema,
  createDefaultRepoConfig,
  createReleaseTrainEngine,
  evaluatePackageInstallPreconditions,
  evaluateWindowDecision,
  executePackageInstallDeploy,
  executeTrainDelivery,
  packageInstallStageFromDeployProdTarget,
  resolveEffectiveRepoConfig,
  type ExecFileResult,
  type PackageInstallPreconditionsSnapshot,
  type ReleaseTrainRepoConfig,
  type TrainLotInput,
} from "../src/release-train";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeLot(id: string, overrides?: Partial<TrainLotInput & { domain?: string | null }>): TrainLotInput & {
  manifestDigest: string;
  compositeTree: string;
  sealedAtMs: number;
  passedCount: number;
  c1Count: number;
  securityActive: string[];
  domain?: string | null;
} {
  return {
    id,
    taskKey: `TASK-${id}`,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    bundleDigest: `bundle-${id}`,
    ownedPaths: [`src/${id}.ts`],
    manifestDigest: `manifest-${id}`,
    compositeTree: "c".repeat(40),
    sealedAtMs: 1_760_000_000_000,
    passedCount: 3,
    c1Count: 0,
    securityActive: [],
    ...overrides,
  };
}

function makeAllGreenSnapshot(): PackageInstallPreconditionsSnapshot {
  return {
    checksumVerified: true,
    defesaPresent: true,
    activeJobsCount: 0,
    backupVerified: true,
    runsActivosEmpty: true,
  };
}

describe("package-install schema & domain config precedence", () => {
  it("parses package-install deploy stage with strict defaults and rejects unsafe commands or paths", () => {
    const parsed = PackageInstallDeployStageSchema.parse({
      kind: "package-install",
      program: "install-release",
      args: ["--bundle", "v1.2.3"],
    });

    expect(parsed.kind).toBe("package-install");
    expect(parsed.timeoutMs).toBe(900_000);
    expect(parsed.preconditions).toEqual({
      requireChecksumFile: true,
      requireDefesa: true,
      requireZeroActiveJobs: true,
      requireBackup: true,
      readbackPaths: [...DEFAULT_PACKAGE_INSTALL_READBACK_PATHS],
      rollbackProgram: null,
    });

    expect(() =>
      PackageInstallDeployStageSchema.parse({
        kind: "package-install",
        program: "bash",
        args: ["-c", "echo unsafe"],
      }),
    ).toThrow();

    expect(() =>
      PackageInstallDeployStageSchema.parse({
        kind: "package-install",
        program: "install-release",
        args: ["--release", "v1; rm -rf /"],
      }),
    ).toThrow();

    expect(() =>
      PackageInstallDeployStageSchema.parse({
        kind: "package-install",
        program: "install-release",
        preconditions: {
          readbackPaths: ["/../etc/passwd"],
        },
      }),
    ).toThrow();

    expect(() =>
      PackageInstallDeployStageSchema.parse({
        kind: "package-install",
        program: "install-release",
        preconditions: {
          rollbackProgram: "sh",
        },
      }),
    ).toThrow();

    expect(PackageInstallPreconditionsSchema.parse({}).requireZeroActiveJobs).toBe(true);
  });

  it("enforces owner precedence for domain in resolveEffectiveRepoConfig", () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({ domain: "platform" });
    const overridden = resolveEffectiveRepoConfig(owner, { domain: "commerce" });
    expect(overridden.config.domain).toBe("platform");
    expect(overridden.refusedOverrides.some((r) => r.includes("domain"))).toBe(true);

    const inherited = resolveEffectiveRepoConfig(createDefaultRepoConfig(), { domain: "commerce" });
    expect(inherited.config.domain).toBe("commerce");
    expect(inherited.refusedOverrides).toEqual([]);
  });

  it("bridges DeployProdTarget package-install into a validated PackageInstallDeployStage", () => {
    const routing = ProjectDeliveryRoutingSchema.parse({
      domain: "platform",
      deployProd: {
        kind: "package-install",
        program: "deploy-pkg",
        args: ["--verify"],
        timeoutMs: 120_000,
        preconditions: {
          requireChecksumFile: true,
          requireDefesa: true,
          requireZeroActiveJobs: true,
          requireBackup: true,
          readbackPaths: ["/saude", "/metrics"],
          rollbackProgram: "rollback-pkg",
        },
      },
    });
    expect(routing.deployProd).not.toBeNull();
    const stage = packageInstallStageFromDeployProdTarget(routing.deployProd!);
    expect(stage).toEqual({
      kind: "package-install",
      program: "deploy-pkg",
      args: ["--verify"],
      timeoutMs: 120_000,
      preconditions: {
        requireChecksumFile: true,
        requireDefesa: true,
        requireZeroActiveJobs: true,
        requireBackup: true,
        readbackPaths: ["/saude", "/metrics"],
        rollbackProgram: "rollback-pkg",
      },
    });

    expect(() => packageInstallStageFromDeployProdTarget({ kind: "disabled" })).toThrow();
  });
});

describe("evaluatePackageInstallPreconditions (fail-closed)", () => {
  it("reports every missing precondition and requires runsActivosEmpty === true explicitly", () => {
    const ok = evaluatePackageInstallPreconditions(makeAllGreenSnapshot());
    expect(ok).toEqual({ ok: true, missing: [], transientOnly: false });

    const busy = evaluatePackageInstallPreconditions({
      ...makeAllGreenSnapshot(),
      activeJobsCount: 2,
    });
    expect(busy).toEqual({ ok: false, missing: ["active_jobs_running"], transientOnly: true });

    const activeRuns = evaluatePackageInstallPreconditions({
      ...makeAllGreenSnapshot(),
      runsActivosEmpty: false,
    });
    expect(activeRuns).toEqual({ ok: false, missing: ["active_runs_present"], transientOnly: true });

    const hardFail = evaluatePackageInstallPreconditions({
      checksumVerified: false,
      defesaPresent: false,
      activeJobsCount: 1,
      backupVerified: false,
      runsActivosEmpty: false,
    });
    expect(hardFail.ok).toBe(false);
    expect(hardFail.transientOnly).toBe(false);
    expect(hardFail.missing).toEqual([
      "checksum_unverified",
      "defesa_missing",
      "active_jobs_running",
      "backup_missing",
      "active_runs_present",
    ]);
  });
});

describe("executeTrainDelivery with package-install deployProd stage", () => {
  function makePackageInstallConfig(overrides?: Partial<ReleaseTrainRepoConfig>): ReleaseTrainRepoConfig {
    return ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      domain: "platform",
      postReleaseLocalSync: { enabled: false },
      deliveryExecutor: {
        kind: "external-command",
        program: "merge-step",
        args: ["--apply"],
        timeoutMs: 60_000,
      },
      deployProd: {
        kind: "package-install",
        program: "install-pkg",
        args: ["--apply"],
        timeoutMs: 60_000,
        preconditions: {
          requireChecksumFile: true,
          requireDefesa: true,
          requireZeroActiveJobs: true,
          requireBackup: true,
          readbackPaths: ["/saude", "/metrics", "/ao-vivo"],
          rollbackProgram: "rollback-pkg",
        },
      },
      ...overrides,
    });
  }

  it("fails closed without invoking execFile when preconditions or readback probes are not configured", async () => {
    const repo = makeTempDir("rt-pkg-noprobe-");
    const execFile = vi.fn<() => ExecFileResult>(() => ({ status: 0, stdout: "ok", stderr: "" }));
    const lot = makeLot("lot-1");

    const noPre = await executeTrainDelivery({
      projectId: "p-pkg",
      repo,
      baseSha: "a".repeat(40),
      trainId: "tr-1",
      lots: [lot],
      config: makePackageInstallConfig(),
      deps: { execFile },
    });
    expect(noPre.status).toBe("failed");
    expect(noPre.error).toContain("preconditions");
    expect(execFile).not.toHaveBeenCalled();

    const noReadback = await executeTrainDelivery({
      projectId: "p-pkg",
      repo,
      baseSha: "a".repeat(40),
      trainId: "tr-2",
      lots: [lot],
      config: makePackageInstallConfig(),
      deps: {
        execFile,
        checkPackageInstallPreconditions: () => makeAllGreenSnapshot(),
      },
    });
    expect(noReadback.status).toBe("failed");
    expect(noReadback.error).toContain("readback");
    expect(execFile).not.toHaveBeenCalled();
  });

  it("parks as parked-external when active jobs are running and fails hard when static guards fail", async () => {
    const repo = makeTempDir("rt-pkg-guards-");
    const execFile = vi.fn<() => ExecFileResult>(() => ({ status: 0, stdout: "ok", stderr: "" }));
    const lot = makeLot("lot-2");

    const parked = await executeTrainDelivery({
      projectId: "p-pkg",
      repo,
      baseSha: "a".repeat(40),
      trainId: "tr-busy",
      lots: [lot],
      config: makePackageInstallConfig(),
      deps: {
        execFile,
        checkPackageInstallPreconditions: () => ({
          ...makeAllGreenSnapshot(),
          activeJobsCount: 1,
        }),
        verifyPackageInstallReadback: () => ({ ok: true }),
      },
    });
    expect(parked.status).toBe("parked-external");
    expect(parked.preconditionFailures).toEqual(["active_jobs_running"]);
    expect(execFile).not.toHaveBeenCalled();

    const hardFailed = await executeTrainDelivery({
      projectId: "p-pkg",
      repo,
      baseSha: "a".repeat(40),
      trainId: "tr-no-checksum",
      lots: [lot],
      config: makePackageInstallConfig(),
      deps: {
        execFile,
        checkPackageInstallPreconditions: () => ({
          ...makeAllGreenSnapshot(),
          checksumVerified: false,
          defesaPresent: false,
        }),
        verifyPackageInstallReadback: () => ({ ok: true }),
      },
    });
    expect(hardFailed.status).toBe("failed");
    expect(hardFailed.preconditionFailures).toEqual(["checksum_unverified", "defesa_missing"]);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("executes install and readback on green preconditions, and runs rollback when readback fails", async () => {
    const repo = makeTempDir("rt-pkg-run-");
    const calls: Array<{ program: string; args: readonly string[] }> = [];
    const execFile = vi.fn((program: string, args: readonly string[]): ExecFileResult => {
      calls.push({ program, args });
      return { status: 0, stdout: "installed", stderr: "" };
    });
    const lot = makeLot("lot-3");

    const delivered = await executeTrainDelivery({
      projectId: "p-pkg",
      repo,
      baseSha: "a".repeat(40),
      trainId: "tr-ok",
      lots: [lot],
      config: makePackageInstallConfig(),
      deps: {
        execFile,
        checkPackageInstallPreconditions: () => makeAllGreenSnapshot(),
        verifyPackageInstallReadback: ({ readbackPaths }) => {
          expect(readbackPaths).toEqual(["/saude", "/metrics", "/ao-vivo"]);
          return { ok: true };
        },
      },
    });
    expect(delivered.status).toBe("delivered");
    expect(delivered.includedLotIds).toEqual(["lot-3"]);
    expect(delivered.domain).toBe("platform");
    expect(calls.map((c) => c.program)).toEqual(["merge-step", "install-pkg"]);

    calls.length = 0;
    const rolledBack = await executeTrainDelivery({
      projectId: "p-pkg",
      repo,
      baseSha: "a".repeat(40),
      trainId: "tr-rb",
      lots: [lot],
      config: makePackageInstallConfig(),
      deps: {
        execFile,
        checkPackageInstallPreconditions: () => makeAllGreenSnapshot(),
        verifyPackageInstallReadback: () => ({
          ok: false,
          failedPaths: ["/saude"],
          error: "readback /saude returned 503",
        }),
      },
    });
    expect(rolledBack.status).toBe("failed");
    expect(rolledBack.includedLotIds).toEqual([]);
    expect(rolledBack.preconditionFailures).toEqual(["readback_not_verified"]);
    expect(rolledBack.rollbackAttempted).toBe(true);
    expect(rolledBack.rollbackSucceeded).toBe(true);
    expect(calls.map((c) => c.program)).toEqual(["merge-step", "install-pkg", "rollback-pkg"]);

    // Standalone executePackageInstallDeploy: install exit != 0 invokes rollbackProgram without running readback
    calls.length = 0;
    const readbackSpy = vi.fn(() => ({ ok: true }));
    const installFailExec = vi.fn((program: string, args: readonly string[]): ExecFileResult => {
      calls.push({ program, args });
      if (program === "install-pkg") {
        return { status: 1, stdout: "", stderr: "checksum verification failed during unpack" };
      }
      return { status: 0, stdout: "rolled back", stderr: "" };
    });
    const failedInstall = await executePackageInstallDeploy({
      projectId: "p-pkg",
      repo,
      trainId: "tr-inst-fail",
      manifestPath: join(repo, "manifest.json"),
      domain: "platform",
      stage: makePackageInstallConfig().deployProd!,
      deps: {
        execFile: installFailExec,
        checkPackageInstallPreconditions: () => makeAllGreenSnapshot(),
        verifyPackageInstallReadback: readbackSpy,
      },
    });
    expect(failedInstall.status).toBe("failed");
    expect(failedInstall.rollbackAttempted).toBe(true);
    expect(failedInstall.rollbackSucceeded).toBe(true);
    expect(readbackSpy).not.toHaveBeenCalled();
    expect(calls.map((c) => c.program)).toEqual(["install-pkg", "rollback-pkg"]);
  });
});

describe("domain isolation in Release Train window and queue", () => {
  it("never mixes lots from different domains in one batch and avoids cross-domain head-of-line blocking", () => {
    const baseCfg = createDefaultRepoConfig();
    const now = 1_760_000_100_000;
    const policy = {
      ...baseCfg.window,
      minLots: 2,
      maxLots: 4,
      maxWaitMinutes: 10,
      quiescenceSeconds: 60,
      dispatchOnRepoIdle: false,
      alertAfterPendingLots: 5,
      alertAfterMinutes: 30,
    };

    // Domain A has only 1 lot (still collecting), while Domain B has 2 quiescent lots ready to dispatch.
    const decision = evaluateWindowDecision({
      pendingLots: [
        { id: "a1", ownedPaths: ["src/a1.ts"], sealedAtMs: now - 10_000, domain: "domain-a" },
        { id: "b1", ownedPaths: ["src/b1.ts"], sealedAtMs: now - 90_000, domain: "domain-b" },
        { id: "b2", ownedPaths: ["src/b2.ts"], sealedAtMs: now - 70_000, domain: "domain-b" },
      ],
      policy,
      riskPolicy: baseCfg.risk,
      activeRepoRuns: 1,
      nowMs: now,
    });

    expect(decision.action).toBe("dispatch");
    expect(decision.reason).toBe("quiescence");
    expect(decision.batch.map((l) => l.id)).toEqual(["b1", "b2"]);
    expect(decision.batch.every((l) => l.domain === "domain-b")).toBe(true);

    // When both domains are ready on repo-idle, only one domain's lots are dispatched per batch.
    const idleDecision = evaluateWindowDecision({
      pendingLots: [
        { id: "a1", ownedPaths: ["src/a1.ts"], sealedAtMs: now - 20_000, domain: "domain-a" },
        { id: "b1", ownedPaths: ["src/b1.ts"], sealedAtMs: now - 15_000, domain: "domain-b" },
        { id: "a2", ownedPaths: ["src/a2.ts"], sealedAtMs: now - 10_000, domain: "domain-a" },
      ],
      policy: { ...policy, dispatchOnRepoIdle: true },
      riskPolicy: baseCfg.risk,
      activeRepoRuns: 0,
      nowMs: now,
    });

    expect(idleDecision.action).toBe("dispatch");
    expect(idleDecision.batch.map((l) => l.id)).toEqual(["a1", "a2"]);
  });

  it("RT1 rejects cross-domain lot ingestion when project routing pins a domain and isolates queue status/flush by domain", async () => {
    const storageDir = makeTempDir("rt-domain-store-");
    const repo = makeTempDir("rt-domain-repo-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const routingStore = createDefaultDeliveryRoutingStore();
    routingStore.projects["proj-commerce"] = ProjectDeliveryRoutingSchema.parse({
      domain: "commerce",
      mergeMain: { kind: "release-train" },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({
        version: 1,
        configRevision: 1,
        projects: {
          "proj-commerce": ReleaseTrainRepoConfigSchema.parse({
            mode: "auto",
            postReleaseLocalSync: { enabled: false },
            verifyCommand: { program: "echo", args: ["verify"], timeoutMs: 10_000 },
            deliveryExecutor: {
              kind: "external-command",
              program: "merge-commerce",
              args: ["--apply"],
            },
            deployProd: {
              kind: "package-install",
              program: "install-commerce",
              args: ["--apply"],
            },
          }),
        },
      }),
      getDeliveryRouting: () => routingStore,
      nowMs: () => 1_760_000_000_000,
      deps: {
        execFile: () => ({ status: 0, stdout: "ok", stderr: "" }),
        checkPackageInstallPreconditions: () => makeAllGreenSnapshot(),
        verifyPackageInstallReadback: () => ({ ok: true }),
      },
    });

    // Cross-domain lot is rejected fail-closed
    await expect(
      engine.ingestLot({
        projectId: "proj-commerce",
        repo,
        lot: makeLot("wrong-dom", { domain: "platform" }),
      }),
    ).rejects.toBeInstanceOf(ReleaseTrainDomainMismatchError);

    // Omitting lot.domain inherits the project's routed domain ("commerce")
    const ingested = await engine.ingestLot({
      projectId: "proj-commerce",
      repo,
      lot: makeLot("right-dom"),
    });
    expect(ingested.ingested).toBe(true);
    expect(ingested.lot.domain).toBe("commerce");

    const statusAll = await engine.getStatus();
    expect(statusAll.trains[0]?.domain).toBe("commerce");
    expect(statusAll.trains[0]?.lots[0]?.domain).toBe("commerce");

    const statusFiltered = await engine.getStatus(undefined, { domain: "platform" });
    expect(statusFiltered.trains).toEqual([]);

    const statusMatch = await engine.getStatus(undefined, { domain: "commerce" });
    expect(statusMatch.trains).toHaveLength(1);

    const evalRes = await engine.evaluateRepo({
      projectId: "proj-commerce",
      repo,
      activeRepoRuns: 0,
      baseSha: "a".repeat(40),
    });
    expect(evalRes.action).toBe("executed");
    expect(evalRes.domain).toBe("commerce");
    expect(evalRes.delivery?.status).toBe("delivered");
  });

  it("RT2 isolates multi-domain lots inside a shared unpinned queue on flushNow", async () => {
    const storageDir = makeTempDir("rt-multi-dom-store-");
    const repo = makeTempDir("rt-multi-dom-repo-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const deliveredBatches: string[][] = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({
        version: 1,
        configRevision: 1,
        projects: {
          "proj-shared": ReleaseTrainRepoConfigSchema.parse({
            mode: "auto",
            postReleaseLocalSync: { enabled: false },
            verifyCommand: { program: "echo", args: ["verify"], timeoutMs: 10_000 },
            deliveryExecutor: {
              kind: "external-command",
              program: "echo",
              args: ["deliver"],
            },
          }),
        },
      }),
      nowMs: () => 1_760_000_000_000,
      deps: {
        execFile: () => ({ status: 0, stdout: "ok", stderr: "" }),
      },
    });

    await engine.ingestLot({
      projectId: "proj-shared",
      repo,
      lot: makeLot("d1-lot", { domain: "alpha", sealedAtMs: 1_760_000_000_000 }),
    });
    await engine.ingestLot({
      projectId: "proj-shared",
      repo,
      lot: makeLot("d2-lot", { domain: "beta", sealedAtMs: 1_760_000_001_000 }),
    });

    const firstFlush = await engine.flushNow({
      projectId: "proj-shared",
      repo,
      baseSha: "a".repeat(40),
    });
    expect(firstFlush.status).toBe("delivered");
    expect(firstFlush.includedLotIds).toEqual(["d1-lot"]);
    expect(firstFlush.domain).toBe("alpha");
    deliveredBatches.push(firstFlush.includedLotIds);

    const secondFlush = await engine.flushNow({
      projectId: "proj-shared",
      repo,
      baseSha: "a".repeat(40),
    });
    expect(secondFlush.status).toBe("delivered");
    expect(secondFlush.includedLotIds).toEqual(["d2-lot"]);
    expect(secondFlush.domain).toBe("beta");
    deliveredBatches.push(secondFlush.includedLotIds);

    expect(deliveredBatches).toEqual([["d1-lot"], ["d2-lot"]]);
  });

  it("RT3 parks package-install train in guard-blocked while active jobs run and delivers once drained", async () => {
    const storageDir = makeTempDir("rt-pkg-park-store-");
    const repo = makeTempDir("rt-pkg-park-repo-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    let activeJobsCount = 2;

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({
        version: 1,
        configRevision: 1,
        projects: {
          "proj-deploy": ReleaseTrainRepoConfigSchema.parse({
            mode: "auto",
            domain: "infra",
            postReleaseLocalSync: { enabled: false },
            verifyCommand: { program: "echo", args: ["verify"], timeoutMs: 10_000 },
            deliveryExecutor: {
              kind: "external-command",
              program: "merge-infra",
              args: ["--apply"],
            },
            deployProd: {
              kind: "package-install",
              program: "install-infra",
              args: ["--apply"],
            },
          }),
        },
      }),
      nowMs: () => 1_760_000_000_000,
      deps: {
        execFile: () => ({ status: 0, stdout: "ok", stderr: "" }),
        checkPackageInstallPreconditions: () => ({
          ...makeAllGreenSnapshot(),
          activeJobsCount,
        }),
        verifyPackageInstallReadback: () => ({ ok: true }),
      },
    });

    await engine.ingestLot({
      projectId: "proj-deploy",
      repo,
      lot: makeLot("infra-1", { domain: "infra" }),
    });

    const first = await engine.evaluateRepo({
      projectId: "proj-deploy",
      repo,
      activeRepoRuns: 0,
      baseSha: "a".repeat(40),
    });
    expect(first.action).toBe("executed");
    expect(first.delivery?.status).toBe("parked-external");
    const parkedStatus = await engine.getStatus("proj-deploy");
    expect(parkedStatus.trains[0]?.state).toBe("guard-blocked");
    expect(parkedStatus.trains[0]?.collected).toBe(1);

    activeJobsCount = 0;
    const second = await engine.evaluateRepo({
      projectId: "proj-deploy",
      repo,
      activeRepoRuns: 0,
      baseSha: "a".repeat(40),
    });
    expect(second.action).toBe("executed");
    expect(second.delivery?.status).toBe("delivered");
    const deliveredStatus = await engine.getStatus("proj-deploy");
    expect(deliveredStatus.trains[0]?.state).toBe("idle");
    expect(deliveredStatus.trains[0]?.collected).toBe(0);
  });

  it("fails closed when release-train config domain conflicts with delivery routing domain", async () => {
    const storageDir = makeTempDir("rt-conflict-dom-store-");
    const repo = makeTempDir("rt-conflict-dom-repo-");
    const routingStore = createDefaultDeliveryRoutingStore();
    routingStore.projects["proj-conflict"] = ProjectDeliveryRoutingSchema.parse({
      domain: "commerce",
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({
        version: 1,
        configRevision: 1,
        projects: {
          "proj-conflict": ReleaseTrainRepoConfigSchema.parse({
            mode: "auto",
            domain: "infra",
          }),
        },
      }),
      getDeliveryRouting: () => routingStore,
      nowMs: () => 1_760_000_000_000,
    });

    await expect(
      engine.ingestLot({
        projectId: "proj-conflict",
        repo,
        lot: makeLot("conflict-1"),
      }),
    ).rejects.toBeInstanceOf(ReleaseTrainDomainMismatchError);
  });
});
