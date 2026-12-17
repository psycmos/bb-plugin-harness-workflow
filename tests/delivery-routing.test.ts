import { describe, expect, it } from "vitest";
import {
  DELIVERY_ROUTING_KEY,
  DeliveryRoutingRevisionConflictError,
  DeliveryRoutingStoreInvalidError,
  DeliveryRoutingStoreV1Schema,
  ProjectDeliveryRoutingSchema,
  checkDeployPreconditions,
  createDefaultDeliveryRoutingStore,
  createDeliveryRoutingService,
  createEmptyProjectDeliveryRouting,
  isLocalNonMainRef,
  parseRoutingTargetSpec,
  preCondicoesDeploy,
  resolveProjectDeliveryRoute,
  resolverPerfil,
  routingCliCommands,
  runRoutingCli,
  type DeliveryRoutingKvAdapter,
} from "../src/delivery-routing";

function createMemoryKv(initial?: Record<string, unknown>): DeliveryRoutingKvAdapter {
  const map = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
  };
}

describe("ProjectDeliveryRoutingSchema", () => {
  it("accepts a full declarative project routing configuration with defaults and extensions", () => {
    const parsed = ProjectDeliveryRoutingSchema.parse({
      domain: "platform-core",
      preferredNode: "runner-alpha",
      capabilities: ["node22", "docker"],
      holdUntil: { allOf: ["tower-pool", "train-p3"] },
      sealLocal: { kind: "deterministic-seal" },
      sealLocalSmokeFallback: {
        kind: "crew-member",
        crew: "delivery",
        memberAddress: "sealer@delivery",
      },
      mergeMain: { kind: "release-train" },
      deployProd: {
        kind: "package-install",
        program: "instalar.sh",
        args: ["--release", "v1"],
        preconditions: {
          requireChecksumFile: true,
          requireDefesa: true,
          requireZeroActiveJobs: true,
          requireBackup: true,
          readbackPaths: ["/saude", "/metrics", "/ao-vivo"],
          rollbackProgram: "repor.sh",
        },
      },
      legacyIntegrator: {
        kind: "crew-member",
        crew: "delivery",
        memberAddress: "integrator@delivery",
      },
    });

    expect(parsed.domain).toBe("platform-core");
    expect(parsed.preferredNode).toBe("runner-alpha");
    expect(parsed.capabilities).toEqual(["node22", "docker"]);
    expect(parsed.holdUntil).toEqual({ allOf: ["tower-pool", "train-p3"] });
    expect(parsed.sealLocal).toEqual({ kind: "deterministic-seal" });
    expect(parsed.mergeMain).toEqual({ kind: "release-train" });
    expect(parsed.deployProd?.kind).toBe("package-install");
  });

  it("rejects unknown fields, forbidden programs, inline eval flags, shell metacharacters, and invalid addresses", () => {
    expect(() =>
      ProjectDeliveryRoutingSchema.parse({
        sealLocal: { kind: "deterministic-seal" },
        extraField: true,
      }),
    ).toThrow();

    expect(() =>
      ProjectDeliveryRoutingSchema.parse({
        legacyIntegrator: {
          kind: "crew-member",
          crew: "delivery",
          memberAddress: "not-an-address",
        },
      }),
    ).toThrow();

    expect(() =>
      ProjectDeliveryRoutingSchema.parse({
        deployProd: {
          kind: "external-command",
          program: "bash",
          args: ["-c", "echo pwn"],
        },
      }),
    ).toThrow();

    expect(() =>
      ProjectDeliveryRoutingSchema.parse({
        deployProd: {
          kind: "external-command",
          program: "node",
          args: ["-e", "process.exit(0)"],
        },
      }),
    ).toThrow();

    expect(() =>
      ProjectDeliveryRoutingSchema.parse({
        deployProd: {
          kind: "package-install",
          program: "instalar.sh",
          args: ["--pkg", "foo; rm -rf /"],
        },
      }),
    ).toThrow();

    expect(() =>
      ProjectDeliveryRoutingSchema.parse({
        deployProd: {
          kind: "package-install",
          program: "instalar.sh",
          preconditions: {
            readbackPaths: ["https://evil.example/steal"],
          },
        },
      }),
    ).toThrow();
  });

  it("creates an empty default store with zero hardcoded projects", () => {
    const store = createDefaultDeliveryRoutingStore();
    expect(DELIVERY_ROUTING_KEY).toBe("harness:delivery-routing");
    expect(DeliveryRoutingStoreV1Schema.parse(store)).toEqual({
      version: 1,
      revision: 0,
      projects: {},
    });
    expect(createEmptyProjectDeliveryRouting()).toEqual({
      domain: null,
      preferredNode: null,
      capabilities: [],
      holdUntil: null,
      sealLocal: null,
      sealLocalSmokeFallback: null,
      mergeMain: null,
      deployProd: null,
      legacyIntegrator: null,
    });
  });
});

describe("resolveProjectDeliveryRoute & resolverPerfil", () => {
  const baseStore = DeliveryRoutingStoreV1Schema.parse({
    version: 1,
    revision: 3,
    projects: {
      "project-alpha": {
        domain: "storefront",
        preferredNode: "node-a",
        capabilities: ["playwright"],
        sealLocal: { kind: "deterministic-seal" },
        sealLocalSmokeFallback: {
          kind: "crew-member",
          crew: "delivery",
          memberAddress: "sealer@delivery",
        },
        mergeMain: { kind: "release-train" },
        deployProd: {
          kind: "graph-studio-flow",
          graphId: "entrega-integrador",
        },
        legacyIntegrator: {
          kind: "crew-member",
          crew: "delivery",
          memberAddress: "integrator@delivery",
        },
      },
      "project-disabled-prod": {
        sealLocal: { kind: "deterministic-seal" },
        deployProd: { kind: "disabled" },
      },
      "project-held": {
        holdUntil: { allOf: ["tower-pool", "train-p3"] },
        sealLocal: { kind: "deterministic-seal" },
      },
      "project-legacy-only": {
        legacyIntegrator: {
          kind: "crew-member",
          crew: "ops",
          memberAddress: "legacy@ops",
        },
      },
    },
  });

  it("resolves seal-local to deterministic-seal with canonical 64-hex routeDigest", () => {
    const result = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "local-only",
      targetRef: "refs/heads/ld/feature-1",
      smoke: "off",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.profile).toBe("seal-local");
    expect(result.executor).toEqual({ kind: "deterministic-seal" });
    expect(result.fallbackMemberAddress).toBe("integrator@delivery");
    expect(result.domain).toBe("storefront");
    expect(result.preferredNode).toBe("node-a");
    expect(result.capabilities).toEqual(["playwright"]);
    expect(result.revision).toBe(3);
    expect(result.source).toBe("plugin");
    expect(result.routeDigest).toMatch(/^[a-f0-9]{64}$/);

    // Deterministic digest for identical inputs via resolverPerfil alias
    const repeated = resolverPerfil(
      { store: baseStore, bbProjectId: "project-alpha" },
      { deliveryMode: "local-only", targetRef: "refs/heads/ld/feature-1", smoke: "off" },
    );
    expect(repeated.ok).toBe(true);
    if (repeated.ok) {
      expect(repeated.routeDigest).toBe(result.routeDigest);
    }
  });

  it("fails closed with project_routing_unconfigured when project has no route", () => {
    const result = resolverPerfil(
      { store: baseStore, bbProjectId: "project-unknown" },
      { deliveryMode: "local-only", targetRef: "refs/heads/ld/x" },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("project_routing_unconfigured");
  });

  it("rejects local-only or queued-train targeting refs/heads/main or malformed refs", () => {
    expect(isLocalNonMainRef("refs/heads/main")).toBe(false);
    expect(isLocalNonMainRef("refs/heads/master")).toBe(false);
    expect(isLocalNonMainRef("refs/heads/ld/ok-branch")).toBe(true);
    expect(isLocalNonMainRef("refs/heads/ld/../main")).toBe(false);

    const onMain = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "local-only",
      targetRef: "refs/heads/main",
    });
    expect(onMain.ok).toBe(false);
    if (!onMain.ok) {
      expect(onMain.code).toBe("invalid_local_main_target");
    }

    const queuedMain = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "queued-train",
      targetRef: "refs/heads/main",
    });
    expect(queuedMain.ok).toBe(false);
    if (!queuedMain.ok) {
      expect(queuedMain.code).toBe("invalid_local_main_target");
    }

    const badRef = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "local-only",
      targetRef: "refs/tags/v1.0.0",
    });
    expect(badRef.ok).toBe(false);
    if (!badRef.ok) {
      expect(badRef.code).toBe("invalid_target_ref");
    }
  });

  it("routes smoke=required away from deterministic-seal and fails closed without an agent sealer", () => {
    const withFallback = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "local-only",
      targetRef: "refs/heads/ld/smoke-test",
      smoke: "required",
    });
    expect(withFallback.ok).toBe(true);
    if (withFallback.ok) {
      expect(withFallback.executor).toEqual({
        kind: "crew-member",
        crew: "delivery",
        memberAddress: "sealer@delivery",
      });
    }

    const noFallback = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-disabled-prod",
      deliveryMode: "local-only",
      targetRef: "refs/heads/ld/smoke-test",
      smoke: "required",
    });
    expect(noFallback.ok).toBe(false);
    if (!noFallback.ok) {
      expect(noFallback.code).toBe("smoke_required_no_agent_sealer");
    }
  });

  it("resolves merge-main, deploy-prod, disabled deploy, holdUntil milestones, and legacyIntegrator fallback", () => {
    const mergeMain = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "pushed",
      targetRef: "refs/heads/main",
    });
    expect(mergeMain.ok).toBe(true);
    if (mergeMain.ok) {
      expect(mergeMain.profile).toBe("merge-main");
      expect(mergeMain.executor).toEqual({ kind: "release-train" });
    }

    const missingTrain = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-alpha",
      deliveryMode: "draft-pr",
      targetRef: "refs/heads/main",
      hasReleaseTrainConfig: false,
    });
    expect(missingTrain.ok).toBe(false);
    if (!missingTrain.ok) {
      expect(missingTrain.code).toBe("release_train_unconfigured");
    }

    const deployDisabled = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-disabled-prod",
      deliveryMode: "published",
      targetRef: "refs/heads/main",
    });
    expect(deployDisabled.ok).toBe(false);
    if (!deployDisabled.ok) {
      expect(deployDisabled.code).toBe("deploy_prod_disabled");
    }

    const held = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-held",
      deliveryMode: "local-only",
      targetRef: "refs/heads/ld/a",
      satisfiedMilestones: ["tower-pool"],
    });
    expect(held.ok).toBe(false);
    if (!held.ok) {
      expect(held.code).toBe("project_routing_held");
      expect(held.missingMilestones).toEqual(["train-p3"]);
    }

    const unheld = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-held",
      deliveryMode: "local-only",
      targetRef: "refs/heads/ld/a",
      satisfiedMilestones: ["tower-pool", "train-p3"],
    });
    expect(unheld.ok).toBe(true);

    const legacy = resolveProjectDeliveryRoute(baseStore, {
      bbProjectId: "project-legacy-only",
      deliveryMode: "published",
      targetRef: "refs/heads/main",
    });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.profile).toBe("deploy-prod");
      expect(legacy.executor).toEqual({
        kind: "crew-member",
        crew: "ops",
        memberAddress: "legacy@ops",
      });
    }
  });
});

describe("preCondicoesDeploy / checkDeployPreconditions", () => {
  it("returns ok=true only when all 4 guards and readback/runs-activos checks pass", () => {
    const ok = preCondicoesDeploy({
      checksumVerified: true,
      defesaPresent: true,
      activeJobsCount: 0,
      backupVerified: true,
      readbackOk: true,
      runsActivosEmpty: true,
    });
    expect(ok).toEqual({ ok: true, missing: [], faltam: [] });
  });

  it("fails closed when 1 active job is running or any guard is missing", () => {
    const busy = preCondicoesDeploy({
      checksumVerified: true,
      defesaPresent: true,
      activeJobsCount: 1,
      backupVerified: true,
      readbackOk: true,
      runsActivosEmpty: true,
    });
    expect(busy.ok).toBe(false);
    expect(busy.faltam).toEqual(["active_jobs_running"]);

    const allBad = checkDeployPreconditions({
      checksumVerified: false,
      defesaPresent: false,
      activeJobsCount: 2,
      backupVerified: false,
      readbackOk: false,
      runsActivosEmpty: false,
    });
    expect(allBad.ok).toBe(false);
    expect(allBad.missing).toEqual([
      "checksum_unverified",
      "defesa_missing",
      "active_jobs_running",
      "backup_missing",
      "readback_not_verified",
      "active_runs_present",
    ]);
  });
});

describe("createDeliveryRoutingService (KV + CAS)", () => {
  it("persists routing in KV with optimistic concurrency and rejects stale revisions", async () => {
    const kv = createMemoryKv();
    const service = createDeliveryRoutingService(kv);

    const initial = await service.getStore();
    expect(initial.revision).toBe(0);

    const rev1 = await service.setProfileTarget({
      bbProjectId: "project-alpha",
      expectedRevision: 0,
      profile: "seal-local",
      target: { kind: "deterministic-seal" },
      metadata: { domain: "harness" },
    });
    expect(rev1.revision).toBe(1);
    expect(rev1.projects["project-alpha"].domain).toBe("harness");

    await expect(
      service.setProfileTarget({
        bbProjectId: "project-alpha",
        expectedRevision: 0,
        profile: "merge-main",
        target: { kind: "release-train" },
      }),
    ).rejects.toBeInstanceOf(DeliveryRoutingRevisionConflictError);

    const rev2 = await service.deleteProject({
      bbProjectId: "project-alpha",
      expectedRevision: 1,
    });
    expect(rev2.revision).toBe(2);
    expect(rev2.projects["project-alpha"]).toBeUndefined();
  });

  it("fails closed with STORE_INVALID when persisted KV payload is corrupted", async () => {
    const kv = createMemoryKv({
      [DELIVERY_ROUTING_KEY]: { version: 99, revision: -1, projects: "bad" },
    });
    const service = createDeliveryRoutingService(kv);

    await expect(service.getStore()).rejects.toBeInstanceOf(DeliveryRoutingStoreInvalidError);
    await expect(
      service.setProfileTarget({
        bbProjectId: "project-alpha",
        profile: "seal-local",
        target: { kind: "deterministic-seal" },
      }),
    ).rejects.toBeInstanceOf(DeliveryRoutingStoreInvalidError);
  });
});

describe("runRoutingCli (bb harness routing config|set|resolve)", () => {
  it("exposes command metadata and supports config, set, and resolve with --json", async () => {
    expect(routingCliCommands.map((c) => c.name)).toEqual([
      "routing config",
      "routing set",
      "routing resolve",
    ]);

    const service = createDeliveryRoutingService(createMemoryKv());

    const emptyCfg = await runRoutingCli(["routing", "config", "--json"], service);
    expect(emptyCfg.exitCode).toBe(0);
    expect(JSON.parse(emptyCfg.stdout ?? "{}")).toEqual({
      version: 1,
      revision: 0,
      projects: {},
    });

    const setSeal = await runRoutingCli(
      [
        "routing",
        "set",
        "project-alpha",
        "--profile",
        "seal-local",
        "--target",
        "deterministic-seal",
        "--domain",
        "harness",
        "--expected-revision",
        "0",
        "--json",
      ],
      service,
    );
    expect(setSeal.exitCode).toBe(0);
    expect(JSON.parse(setSeal.stdout ?? "{}").revision).toBe(1);

    const setDeploy = await runRoutingCli(
      [
        "routing",
        "set",
        "project-alpha",
        "--profile",
        "deploy-prod",
        "--target",
        JSON.stringify({
          kind: "package-install",
          program: "instalar.sh",
          args: ["--verify"],
        }),
        "--json",
      ],
      service,
    );
    expect(setDeploy.exitCode).toBe(0);
    expect(JSON.parse(setDeploy.stdout ?? "{}").revision).toBe(2);

    const resolvedSeal = await runRoutingCli(
      [
        "routing",
        "resolve",
        "--project",
        "project-alpha",
        "--delivery-mode",
        "local-only",
        "--target-ref",
        "refs/heads/ld/w1",
        "--json",
      ],
      service,
    );
    expect(resolvedSeal.exitCode).toBe(0);
    const sealPayload = JSON.parse(resolvedSeal.stdout ?? "{}");
    expect(sealPayload.ok).toBe(true);
    expect(sealPayload.profile).toBe("seal-local");
    expect(sealPayload.executor).toEqual({ kind: "deterministic-seal" });
    expect(sealPayload.routeDigest).toMatch(/^[a-f0-9]{64}$/);

    const resolvedMainFail = await runRoutingCli(
      [
        "routing",
        "resolve",
        "--project",
        "project-alpha",
        "--delivery-mode",
        "local-only",
        "--target-ref",
        "refs/heads/main",
        "--json",
      ],
      service,
    );
    expect(resolvedMainFail.exitCode).toBe(1);
    const failPayload = JSON.parse(resolvedMainFail.stdout ?? "{}");
    expect(failPayload.ok).toBe(false);
    expect(failPayload.code).toBe("invalid_local_main_target");
  });

  it("rejects secret-like material and malformed specs in --target", async () => {
    const fakeToken = ["ghp", "_", "a1b2c3d4e5f6g7h8i9j0k1l2m3"].join("");
    expect(() =>
      parseRoutingTargetSpec(
        "deploy-prod",
        JSON.stringify({ kind: "external-command", program: "deploy", args: [fakeToken] }),
      ),
    ).toThrow(/secret-like/i);

    const service = createDeliveryRoutingService(createMemoryKv());
    const badCrew = await runRoutingCli(
      ["routing", "set", "project-alpha", "--profile", "legacy", "--target", "crew:missing-colon", "--json"],
      service,
    );
    expect(badCrew.exitCode).toBe(1);
    expect(JSON.parse(badCrew.stderr ?? "{}").error).toMatch(/crew:<crewName>:<member@crew>/);
  });
});
