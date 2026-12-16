import { chmod, mkdtemp, open, readdir, readFile, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runHarnessCli } from "../src/cli";
import type { CapacitySample as SensorCapacitySample } from "../src/server/capacity-sensors";
import { createCapacityService, type CapacityDecideInput } from "../src/server/capacity-service";
import {
  capacityConfigKey,
  capacityTelemetryKey,
  createFileInterprocessLock,
  createHarnessStore,
  type KvLike,
} from "../src/server/storage";

function memoryKv(initial?: Record<string, unknown>) {
  const values = new Map<string, unknown>(Object.entries(initial ?? {}));
  let setCount = 0;
  const kv: KvLike & { getSetCount(): number; dump(): Map<string, unknown> } = {
    async get<T>(key: string) {
      const val = values.get(key);
      return (val === undefined ? undefined : structuredClone(val)) as T | undefined;
    },
    async set(key, value) {
      setCount += 1;
      values.set(key, structuredClone(value));
    },
    getSetCount() {
      return setCount;
    },
    dump() {
      return values;
    },
  };
  return kv;
}

function makeHealthySample(hostId: string, observedAtMs: number, sampleId = "smp_001"): SensorCapacitySample {
  return {
    sampleId,
    hostId,
    observedAtMs,
    cpu: { load1: 1.2, cores: 8, ratio: 0.15 },
    ram: { available: 24 * 1024 ** 3, total: 32 * 1024 ** 3 },
    volumes: [{ id: "vol_demo01", free: 350 * 1024 ** 3, total: 500 * 1024 ** 3 }],
    pids: { current: 120, max: 4096 },
    bb: { globalLimit: 22, hostLimit: 12, globalUsed: 2, hostUsed: 1 },
    pools: [
      { poolKey: "pool_alpha", state: "green", usedPercent: 25, readyCount: 2, exhausted: false },
      { poolKey: "pool_beta", state: "yellow", usedPercent: 65, readyCount: 2, exhausted: false },
    ],
    quality: {
      host: "ok",
      cpu: "ok",
      ram: "ok",
      volumes: "ok",
      pids: "ok",
      bb: "ok",
      pools: "ok",
      cgroup: "ok",
      overall: "ok",
    },
    blocked: false,
    blockingReasons: [],
  };
}

function makeDecideInput(hostId = "host_demo"): CapacityDecideInput {
  return {
    version: 1,
    hostId,
    ledger: {
      epoch: 3,
      leases: [],
      tickets: [],
      claims: [],
    },
    request: {
      id: "req_demo_1",
      phase: "worker",
      runId: "run_demo_1",
      tier: "T2",
      routes: [
        { modelId: "provider-a/model-1", poolKey: "pool_alpha", lab: "lab_a" },
      ],
      authorLabs: [],
      dualReview: false,
      units: [
        { id: "u1", tier: "T2", ownedPaths: ["src/a.ts"] },
      ],
    },
  };
}

describe("capacity-service: persistence, CAS, telemetry separation & fail-closed guards", () => {
  const BASE_NOW = 1_700_000_000_000;

  it("performs pure read on capacity_status with zero KV mutations", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    const status = await service.capacity_status(null);
    expect(kv.getSetCount()).toBe(0);
    expect(status.version).toBe(1);
    expect(status.hostId).toBe("host_demo");
    expect(status.revision).toBe(0);
    expect(status.policy.pumpEnabled).toBe(false);
    expect(status.policy.autoPlanEnabled).toBe(false);
    expect(status.sample).toBeNull();
    expect(status.limits).toEqual({ maxRuns: 0, maxWorkers: 0, poolCaps: {} });
    expect(status.decision?.reason).toBe("capacity_unknown");
  });

  it("serializes two concurrent writers on the same revision (pause vs enable) with revision_conflict", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    const results = await Promise.allSettled([
      service.capacity_control({ expectedRevision: 0, action: "pause" }),
      service.capacity_update({ expectedRevision: 0, patch: { pumpEnabled: true } }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "revision_conflict",
      expectedRevision: 0,
      actualRevision: 1,
    });

    const after = await service.capacity_status(null);
    expect(after.revision).toBe(1);
  });

  it("rejects stale expectedRevision on update and control with revision_conflict", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    await service.capacity_update({ expectedRevision: 0, patch: { maxWorkers: 8 } });

    await expect(
      service.capacity_update({ expectedRevision: 0, patch: { maxWorkers: 6 } }),
    ).rejects.toMatchObject({ code: "revision_conflict", expectedRevision: 0, actualRevision: 1 });

    await expect(
      service.capacity_control({ expectedRevision: 0, action: "drain" }),
    ).rejects.toMatchObject({ code: "revision_conflict", expectedRevision: 0, actualRevision: 1 });
  });

  it("separates telemetry/sample updates from config revision so ticks never cause CAS conflicts", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    const r1 = await service.capacity_update({ expectedRevision: 0, patch: { maxWorkers: 10 } });
    expect(r1.revision).toBe(1);

    // Simulate multiple telemetry ticks
    await store.setCapacityTelemetry("host_demo", {
      sample: makeHealthySample("host_demo", BASE_NOW - 1000, "smp_t1"),
      queue: { ready: 2, running: 1, held: 0 },
      updatedAtMs: BASE_NOW - 1000,
    });
    await store.setCapacityTelemetry("host_demo", {
      sample: makeHealthySample("host_demo", BASE_NOW - 500, "smp_t2"),
      queue: { ready: 3, running: 2, held: 1 },
      updatedAtMs: BASE_NOW - 500,
    });

    // Config revision is still 1, so update with expectedRevision: 1 succeeds!
    const status = await service.capacity_status(null);
    expect(status.revision).toBe(1);
    expect(status.sample?.sampleId).toBe("smp_t2");
    expect(status.limits.maxWorkers).toBe(10);
    expect(status.limits.maxRuns).toBe(6);

    const r2 = await service.capacity_update({ expectedRevision: 1, patch: { maxRuns: 4 } });
    expect(r2.revision).toBe(2);
    expect(r2.policy.maxRuns).toBe(4);
  });

  it("persists policy, mode, drain and telemetry across store/service reload", async () => {
    const kv = memoryKv();
    const store1 = createHarnessStore(kv);
    const service1 = createCapacityService({ store: store1, hostId: "host_demo", now: () => BASE_NOW });

    await store1.setCapacityTelemetry("host_demo", {
      sample: makeHealthySample("host_demo", BASE_NOW - 500, "smp_reload"),
      queue: { ready: 1, running: 2, held: 0 },
      updatedAtMs: BASE_NOW - 500,
    });
    const u1 = await service1.capacity_update({ expectedRevision: 0, patch: { profile: "eco", maxWorkers: 6 } });
    expect(u1.revision).toBe(1);
    const c1 = await service1.capacity_control({ expectedRevision: 1, action: "drain", targetCount: 0 });
    expect(c1.revision).toBe(2);
    expect(c1.policy.mode).toBe("draining");
    expect(c1.drain).toEqual({ activeCount: 2, targetCount: 0, complete: false });

    // Reload fresh store & service over the same KV
    const store2 = createHarnessStore(kv);
    const service2 = createCapacityService({ store: store2, hostId: "host_demo", now: () => BASE_NOW });
    const reloaded = await service2.capacity_status(null);
    expect(reloaded.revision).toBe(2);
    expect(reloaded.policy.profile).toBe("eco");
    expect(reloaded.policy.maxWorkers).toBe(6);
    expect(reloaded.policy.mode).toBe("draining");
    expect(reloaded.policy.pumpEnabled).toBe(false);
    expect(reloaded.policy.autoPlanEnabled).toBe(false);
    expect(reloaded.drain).toEqual({ activeCount: 2, targetCount: 0, complete: false });
    expect(reloaded.sample?.sampleId).toBe("smp_reload");
  });

  it("preserves pumpEnabled=false and autoPlanEnabled=false across partial patches", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    const res = await service.capacity_update({
      expectedRevision: 0,
      patch: { profile: "turbo", maxWorkers: 12, maxRuns: 5 },
    });
    expect(res.policy.profile).toBe("turbo");
    expect(res.policy.targetPct).toBe(90);
    expect(res.policy.maxWorkers).toBe(12);
    expect(res.policy.pumpEnabled).toBe(false);
    expect(res.policy.autoPlanEnabled).toBe(false);
  });

  it("enforces host_mismatch on unauthorized hostId and mismatched stored records", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    await expect(service.capacity_status({ hostId: "host_other" })).rejects.toMatchObject({ code: "host_mismatch" });
    await expect(
      service.capacity_update({ hostId: "host_other", expectedRevision: 0, patch: { maxWorkers: 4 } }),
    ).rejects.toMatchObject({ code: "host_mismatch" });
    await expect(
      service.capacity_control({ hostId: "host_other", expectedRevision: 0, action: "pause" }),
    ).rejects.toMatchObject({ code: "host_mismatch" });
    await expect(
      service.capacity_decide(makeDecideInput("host_other")),
    ).rejects.toMatchObject({ code: "host_mismatch" });

    // Corrupted record with wrong hostId inside KV slot
    await kv.set(capacityConfigKey("host_demo"), {
      version: 1,
      hostId: "host_other",
      policy: (await createCapacityService({ store: createHarnessStore(memoryKv()), hostId: "host_demo" }).capacity_status(null)).policy,
      updatedAtMs: BASE_NOW,
    });
    await expect(service.capacity_status(null)).rejects.toMatchObject({ code: "host_mismatch" });
  });

  it("fails closed on unsupported_version and invalid_state without ever falling back to preset", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    await kv.set(capacityConfigKey("host_demo"), {
      version: 2,
      hostId: "host_demo",
      policy: {},
      updatedAtMs: BASE_NOW,
    });
    await expect(service.capacity_status(null)).rejects.toMatchObject({ code: "unsupported_version" });
    await expect(
      service.capacity_update({ expectedRevision: 0, patch: { maxWorkers: 4 } }),
    ).rejects.toMatchObject({ code: "unsupported_version" });

    // Corrupted v1 policy (invalid profile / targetPct)
    await kv.set(capacityConfigKey("host_demo"), {
      version: 1,
      hostId: "host_demo",
      policy: { version: 1, revision: 3, profile: "nonexistent", targetPct: 0 },
      updatedAtMs: BASE_NOW,
    });
    await expect(service.capacity_status(null)).rejects.toMatchObject({ code: "invalid_state" });
    await expect(
      service.capacity_update({ expectedRevision: 3, patch: { maxWorkers: 4 } }),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // Unsupported telemetry version
    const kv2 = memoryKv();
    const store2 = createHarnessStore(kv2);
    const service2 = createCapacityService({ store: store2, hostId: "host_demo", now: () => BASE_NOW });
    await kv2.set(capacityTelemetryKey("host_demo"), { version: 9, hostId: "host_demo", updatedAtMs: BASE_NOW });
    await expect(service2.capacity_status(null)).rejects.toMatchObject({ code: "unsupported_version" });
  });

  it("reports capacity_unknown on missing/blocked telemetry and stale_sample on expired telemetry", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({
      store,
      hostId: "host_demo",
      now: () => BASE_NOW,
      maxSampleAgeMs: 10_000,
    });

    // 1. Missing sample -> capacity_unknown
    const emptyStatus = await service.capacity_status(null);
    expect(emptyStatus.decision?.reason).toBe("capacity_unknown");
    expect(emptyStatus.limits.maxWorkers).toBe(0);
    const emptyDecide = await service.capacity_decide(makeDecideInput("host_demo"));
    expect(emptyDecide.reason).toBe("capacity_unknown");
    expect(emptyDecide.grants).toEqual([]);

    // 2. Blocked sample (pools unknown) -> capacity_unknown
    const blockedSample = makeHealthySample("host_demo", BASE_NOW - 1000, "smp_blocked");
    blockedSample.pools = null;
    blockedSample.quality.pools = "unknown";
    blockedSample.quality.overall = "blocked";
    blockedSample.blocked = true;
    await store.setCapacityTelemetry("host_demo", { sample: blockedSample, updatedAtMs: BASE_NOW - 1000 });
    const blockedStatus = await service.capacity_status(null);
    expect(blockedStatus.decision?.reason).toBe("capacity_unknown");
    expect(blockedStatus.limits.maxWorkers).toBe(0);

    // 3. Stale sample -> stale_sample
    const staleSample = makeHealthySample("host_demo", BASE_NOW - 60_000, "smp_stale");
    await store.setCapacityTelemetry("host_demo", { sample: staleSample, updatedAtMs: BASE_NOW - 60_000 });
    const staleStatus = await service.capacity_status(null);
    expect(staleStatus.decision?.reason).toBe("stale_sample");
    expect(staleStatus.limits.maxWorkers).toBe(0);
    const staleDecide = await service.capacity_decide(makeDecideInput("host_demo"));
    expect(staleDecide.reason).toBe("stale_sample");
    expect(staleDecide.grants).toEqual([]);
  });

  it("preserves legacy executionPolicy without elevating limits, rejects legacy pump patch and enforces engine limits", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const team = await store.getTeam();
    await store.setTeam({
      ...team,
      executionPolicy: {
        ...team.executionPolicy,
        maxSlots: 7,
        intakeAutoLaunch: true,
      },
    });

    const service = createCapacityService({
      store,
      hostId: "host_demo",
      engineLimits: { maxRuns: 4, maxWorkers: 8, slotsPerReadyAccount: 2 },
      now: () => BASE_NOW,
    });

    // Migrated view adopts maxSlots=7 -> maxWorkers=7, ignores intakeAutoLaunch=true -> pumpEnabled=false
    const initial = await service.capacity_status(null);
    expect(initial.policy.maxWorkers).toBe(7);
    expect(initial.policy.pumpEnabled).toBe(false);
    expect(initial.policy.autoPlanEnabled).toBe(false);

    // Legacy patch trying to activate the pump is rejected
    await expect(
      service.capacity_update({
        expectedRevision: initial.revision,
        patch: { intakeAutoLaunch: true } as never,
      }),
    ).rejects.toMatchObject({ code: "legacy_field_rejected" });

    await expect(
      service.capacity_update({
        expectedRevision: initial.revision,
        patch: { maxSlots: 12 } as never,
      }),
    ).rejects.toMatchObject({ code: "legacy_field_rejected" });

    // Patch exceeding installed engineLimits is rejected
    await expect(
      service.capacity_update({
        expectedRevision: initial.revision,
        patch: { maxWorkers: 12 },
      }),
    ).rejects.toMatchObject({ code: "engine_limit_exceeded" });

    await expect(
      service.capacity_update({
        expectedRevision: initial.revision,
        patch: { maxRuns: 6 },
      }),
    ).rejects.toMatchObject({ code: "engine_limit_exceeded" });

    // Persist valid update within engine limits
    const persisted = await service.capacity_update({
      expectedRevision: initial.revision,
      patch: { maxWorkers: 6, maxRuns: 4 },
    });
    expect(persisted.policy.maxWorkers).toBe(6);

    // Post-handshake changes to legacy executionPolicy do NOT overwrite persisted capacity policy
    const teamNow = await store.getTeam();
    await store.setTeam({
      ...teamNow,
      executionPolicy: { ...teamNow.executionPolicy, maxSlots: 16, intakeAutoLaunch: true },
    });
    const afterLegacyWrite = await service.capacity_status(null);
    expect(afterLegacyWrite.policy.maxWorkers).toBe(6);
    expect(afterLegacyWrite.policy.pumpEnabled).toBe(false);

    // Public RPC surface exposes only the 4 capacity methods (no argv/exec/reservation mutation)
    expect(Object.keys(service).sort()).toEqual([
      "capacity_control",
      "capacity_decide",
      "capacity_status",
      "capacity_update",
    ]);
  });

  it("enforces real filesystem interprocess lock serialization and timeout", async () => {
    const lockDir = await mkdtemp(join(tmpdir(), "cap-lock-test-"));
    try {
      const kv = memoryKv();
      const storeA = createHarnessStore(kv, undefined, { capacityLockDir: lockDir, capacityLockTimeoutMs: 2_000 });
      const storeB = createHarnessStore(kv, undefined, { capacityLockDir: lockDir, capacityLockTimeoutMs: 2_000 });
      const serviceA = createCapacityService({ store: storeA, hostId: "host_demo", now: () => BASE_NOW });
      const serviceB = createCapacityService({ store: storeB, hostId: "host_demo", now: () => BASE_NOW });

      const [rA, rB] = await Promise.allSettled([
        serviceA.capacity_update({ expectedRevision: 0, patch: { maxWorkers: 8 } }),
        serviceB.capacity_update({ expectedRevision: 0, patch: { maxWorkers: 6 } }),
      ]);
      const statuses = [rA.status, rB.status].sort();
      expect(statuses).toEqual(["fulfilled", "rejected"]);

      // Hold the lock externally and verify a short-timeout writer fails with lock_timeout
      const extLock = createFileInterprocessLock(lockDir, { timeoutMs: 1_000 });
      const release = await extLock.acquire("host_demo");
      try {
        const fastFailStore = createHarnessStore(kv, undefined, {
          capacityLockDir: lockDir,
          capacityLockTimeoutMs: 80,
          capacityLockStaleMs: 60_000,
        });
        const fastFailService = createCapacityService({
          store: fastFailStore,
          hostId: "host_demo",
          now: () => BASE_NOW,
        });
        await expect(
          fastFailService.capacity_control({ expectedRevision: 1, action: "pause" }),
        ).rejects.toMatchObject({ code: "lock_timeout" });
      } finally {
        await release();
      }
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  });

  it("preserves lock ownership with a token so a stale holder releasing late never deletes the new holder's lock", async () => {
    const lockDir = await mkdtemp(join(tmpdir(), "cap-lock-token-"));
    try {
      const lock = createFileInterprocessLock(lockDir, {
        timeoutMs: 2_000,
        staleMs: 1_000,
        retryMs: 10,
      });

      const releaseOld = await lock.acquire("host_demo");
      const files = await readdir(lockDir);
      expect(files).toHaveLength(1);
      const lockPath = join(lockDir, files[0]!);
      const lockPayloadOld = JSON.parse(await readFile(lockPath, "utf8")) as { token?: unknown };
      expect(typeof lockPayloadOld.token).toBe("string");
      expect((lockPayloadOld.token as string).length).toBeGreaterThan(0);

      // Force the lock file to look stale deterministically
      const staleDate = new Date(Date.now() - 10_000);
      await utimes(lockPath, staleDate, staleDate);

      // New holder steals the stale lock
      const releaseNew = await lock.acquire("host_demo");
      try {
        const lockPayloadNew = JSON.parse(await readFile(lockPath, "utf8")) as { token?: unknown };
        expect(typeof lockPayloadNew.token).toBe("string");
        expect(lockPayloadNew.token).not.toBe(lockPayloadOld.token);

        // Old holder releases late: must NOT remove the new holder's lock
        await releaseOld();

        const afterOldRelease = JSON.parse(await readFile(lockPath, "utf8")) as { token?: unknown };
        expect(afterOldRelease.token).toBe(lockPayloadNew.token);

        // A third contender must still time out because the new holder still owns the lock
        const contender = createFileInterprocessLock(lockDir, {
          timeoutMs: 80,
          staleMs: 60_000,
          retryMs: 10,
        });
        await expect(contender.acquire("host_demo")).rejects.toMatchObject({ code: "lock_timeout" });
      } finally {
        await releaseNew();
      }

      // After the real owner releases, a subsequent acquire succeeds
      const releaseAfter = await lock.acquire("host_demo");
      await releaseAfter();
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  });

  it("computes drain.complete fail-closed requiring complete BB and queue inventory and hostUsed <= targetCount", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    // Enter draining mode targeting 1
    await service.capacity_control({ expectedRevision: 0, action: "drain", targetCount: 1 });

    // 1. Missing sample -> activeCount null, complete false
    const noSample = await service.capacity_status(null);
    expect(noSample.drain).toEqual({ activeCount: null, targetCount: 1, complete: false });

    // 2. bb.complete: false -> activeCount null, complete false even if queue.running === 0
    const bbIncompleteSample = makeHealthySample("host_demo", BASE_NOW - 500, "smp_bb_inc");
    bbIncompleteSample.bb = { ...bbIncompleteSample.bb, hostUsed: 0, complete: false } as typeof bbIncompleteSample.bb;
    await store.setCapacityTelemetry("host_demo", {
      sample: bbIncompleteSample,
      queue: { ready: 0, running: 0, held: 0, complete: true },
      updatedAtMs: BASE_NOW - 500,
    });
    const bbIncompleteStatus = await service.capacity_status(null);
    expect(bbIncompleteStatus.drain).toEqual({ activeCount: null, targetCount: 1, complete: false });

    // 3. quality.bb !== "ok" -> activeCount null, complete false
    const bbUnknownSample = makeHealthySample("host_demo", BASE_NOW - 400, "smp_bb_unk");
    bbUnknownSample.bb.hostUsed = 0;
    bbUnknownSample.quality.bb = "unknown";
    await store.setCapacityTelemetry("host_demo", {
      sample: bbUnknownSample,
      queue: { ready: 0, running: 0, held: 0, complete: true },
      updatedAtMs: BASE_NOW - 400,
    });
    const bbUnknownStatus = await service.capacity_status(null);
    expect(bbUnknownStatus.drain).toEqual({ activeCount: null, targetCount: 1, complete: false });

    // 4. queue.complete: false -> activeCount null, complete false even if bb.hostUsed === 0
    const healthyZeroSample = makeHealthySample("host_demo", BASE_NOW - 300, "smp_q_inc");
    healthyZeroSample.bb.hostUsed = 0;
    await store.setCapacityTelemetry("host_demo", {
      sample: healthyZeroSample,
      queue: { ready: 0, running: 0, held: 0, complete: false },
      updatedAtMs: BASE_NOW - 300,
    });
    const queueIncompleteStatus = await service.capacity_status(null);
    expect(queueIncompleteStatus.drain).toEqual({ activeCount: null, targetCount: 1, complete: false });

    // 5. hostUsed > targetCount (3 > 1) with queue.running === 0 -> activeCount 3, complete false
    const hostBusySample = makeHealthySample("host_demo", BASE_NOW - 200, "smp_host_busy");
    hostBusySample.bb.hostUsed = 3;
    await store.setCapacityTelemetry("host_demo", {
      sample: hostBusySample,
      queue: { ready: 0, running: 0, held: 0, complete: true },
      updatedAtMs: BASE_NOW - 200,
    });
    const hostBusyStatus = await service.capacity_status(null);
    expect(hostBusyStatus.drain).toEqual({ activeCount: 3, targetCount: 1, complete: false });

    // 6. hostUsed <= targetCount (1 <= 1) and queue.running <= targetCount -> activeCount 1, complete true
    const hostReadySample = makeHealthySample("host_demo", BASE_NOW - 100, "smp_host_ok");
    hostReadySample.bb.hostUsed = 1;
    await store.setCapacityTelemetry("host_demo", {
      sample: hostReadySample,
      queue: { ready: 0, running: 0, held: 0, complete: true },
      updatedAtMs: BASE_NOW - 100,
    });
    const hostReadyStatus = await service.capacity_status(null);
    expect(hostReadyStatus.drain).toEqual({ activeCount: 1, targetCount: 1, complete: true });
  });
});

describe("capacity CLI: parity with RPC & --input-file / --patch-json security", () => {
  const BASE_NOW = 1_700_000_000_000;

  it("maintains exact CLI/RPC parity for status, update, pause, resume, drain and decide", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    await store.setCapacityTelemetry("host_demo", {
      sample: makeHealthySample("host_demo", BASE_NOW - 500, "smp_cli_1"),
      queue: { ready: 2, running: 1, held: 0 },
      updatedAtMs: BASE_NOW - 500,
    });
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    // status parity
    const rpcStatus = await service.capacity_status(null);
    const cliStatus = await runHarnessCli(["capacity", "status", "--json"], { service: service as never });
    expect(cliStatus.exitCode).toBe(0);
    expect(JSON.parse(cliStatus.stdout ?? "{}")).toEqual(rpcStatus);

    // update parity
    const cliUpdate = await runHarnessCli(
      ["capacity", "update", "--expected-revision", "0", "--patch-json", JSON.stringify({ maxWorkers: 9, profile: "eco" }), "--json"],
      { service: service as never },
    );
    expect(cliUpdate.exitCode).toBe(0);
    const updatedBody = JSON.parse(cliUpdate.stdout ?? "{}");
    expect(updatedBody.revision).toBe(1);
    expect(updatedBody.policy.maxWorkers).toBe(9);
    expect(updatedBody.policy.profile).toBe("eco");
    expect(updatedBody.policy.pumpEnabled).toBe(false);
    expect(updatedBody.policy.autoPlanEnabled).toBe(false);
    expect(await service.capacity_status(null)).toEqual(updatedBody);

    // pause -> drain -> resume
    const cliPause = await runHarnessCli(
      ["capacity", "pause", "--expected-revision", "1", "--json"],
      { service: service as never },
    );
    expect(cliPause.exitCode).toBe(0);
    expect(JSON.parse(cliPause.stdout ?? "{}").policy.mode).toBe("paused");

    const cliDrain = await runHarnessCli(
      ["capacity", "drain", "--expected-revision", "2", "--target-count", "0", "--json"],
      { service: service as never },
    );
    expect(cliDrain.exitCode).toBe(0);
    const drainBody = JSON.parse(cliDrain.stdout ?? "{}");
    expect(drainBody.policy.mode).toBe("draining");
    expect(drainBody.drain).toEqual({ activeCount: 1, targetCount: 0, complete: false });

    const cliResume = await runHarnessCli(
      ["capacity", "resume", "--expected-revision", "3", "--json"],
      { service: service as never },
    );
    expect(cliResume.exitCode).toBe(0);
    expect(JSON.parse(cliResume.stdout ?? "{}").policy.mode).toBe("ready");

    // decide parity via private input file (0o600) inside allowed dir
    const inputDir = await mkdtemp(join(tmpdir(), "cap-decide-in-"));
    const inputFile = join(inputDir, "decide-req.json");
    try {
      const payload = makeDecideInput("host_demo");
      await writeFile(inputFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      await chmod(inputFile, 0o600);

      const rpcDecide = await service.capacity_decide(payload);
      const cliDecide = await runHarnessCli(
        ["capacity", "decide", "--input-file", inputFile, "--json"],
        { service: service as never, capacityInputDir: inputDir },
      );
      expect(cliDecide.exitCode).toBe(0);
      expect(JSON.parse(cliDecide.stdout ?? "{}")).toEqual(rpcDecide);
      expect(rpcDecide.grants).toHaveLength(1);
      expect(rpcDecide.reason).toBe("granted");
    } finally {
      await unlink(inputFile).catch(() => undefined);
      await rm(inputDir, { recursive: true, force: true });
    }
  });

  it("rejects out-of-dir files, symlinks, non-private permissions, secrets, and excessive bodies", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const service = createCapacityService({ store, hostId: "host_demo", now: () => BASE_NOW });

    const allowedDir = await mkdtemp(join(tmpdir(), "cap-allowed-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "cap-outside-"));
    const secretToken = ["sk", "-", "a".repeat(24)].join("");

    try {
      // 1. File outside allowed directory
      const outsideFile = join(outsideDir, "req.json");
      await writeFile(outsideFile, JSON.stringify(makeDecideInput("host_demo")), { mode: 0o600 });
      await chmod(outsideFile, 0o600);
      const resOutside = await runHarnessCli(
        ["capacity", "decide", "--input-file", outsideFile, "--json"],
        { service: service as never, capacityInputDir: allowedDir },
      );
      expect(resOutside.exitCode).toBe(1);
      expect(JSON.parse(resOutside.stderr ?? "{}")).toMatchObject({ code: "path_outside_allowed_dir" });

      // 2. Traversal segment
      const resTraversal = await runHarnessCli(
        ["capacity", "decide", "--input-file", "../outside/req.json", "--json"],
        { service: service as never, capacityInputDir: allowedDir },
      );
      expect(resTraversal.exitCode).toBe(1);
      expect(JSON.parse(resTraversal.stderr ?? "{}")).toMatchObject({ code: "path_outside_allowed_dir" });

      // 3. Symlink inside allowed directory
      const linkPath = join(allowedDir, "link.json");
      await symlink(outsideFile, linkPath);
      const resSymlink = await runHarnessCli(
        ["capacity", "decide", "--input-file", linkPath, "--json"],
        { service: service as never, capacityInputDir: allowedDir },
      );
      expect(resSymlink.exitCode).toBe(1);
      expect(JSON.parse(resSymlink.stderr ?? "{}")).toMatchObject({ code: "symlink_rejected" });

      // 4. Non-private permissions (0o644)
      const worldReadable = join(allowedDir, "public.json");
      await writeFile(worldReadable, JSON.stringify(makeDecideInput("host_demo")), { mode: 0o644 });
      await chmod(worldReadable, 0o644);
      const resPerms = await runHarnessCli(
        ["capacity", "decide", "--input-file", worldReadable, "--json"],
        { service: service as never, capacityInputDir: allowedDir },
      );
      expect(resPerms.exitCode).toBe(1);
      expect(JSON.parse(resPerms.stderr ?? "{}")).toMatchObject({ code: "insecure_file_permissions" });

      // 5. Secret inside --input-file
      const secretFile = join(allowedDir, "secret.json");
      const secretPayload = { ...makeDecideInput("host_demo"), request: { ...makeDecideInput("host_demo").request, id: secretToken } };
      await writeFile(secretFile, JSON.stringify(secretPayload), { mode: 0o600 });
      await chmod(secretFile, 0o600);
      const resSecretFile = await runHarnessCli(
        ["capacity", "decide", "--input-file", secretFile, "--json"],
        { service: service as never, capacityInputDir: allowedDir },
      );
      expect(resSecretFile.exitCode).toBe(1);
      expect(JSON.parse(resSecretFile.stderr ?? "{}")).toMatchObject({ code: "secret_detected" });

      // 6. Excessive body in --input-file (> 64 KiB)
      const hugeFile = join(allowedDir, "huge.json");
      await writeFile(hugeFile, "x".repeat(70_000), { mode: 0o600 });
      await chmod(hugeFile, 0o600);
      const resHugeFile = await runHarnessCli(
        ["capacity", "decide", "--input-file", hugeFile, "--json"],
        { service: service as never, capacityInputDir: allowedDir },
      );
      expect(resHugeFile.exitCode).toBe(1);
      expect(JSON.parse(resHugeFile.stderr ?? "{}")).toMatchObject({ code: "payload_too_large" });

      // 7. Secret and excessive body and invalid JSON in --patch-json
      const resSecretPatch = await runHarnessCli(
        ["capacity", "update", "--expected-revision", "0", "--patch-json", JSON.stringify({ profile: secretToken }), "--json"],
        { service: service as never },
      );
      expect(resSecretPatch.exitCode).toBe(1);
      expect(JSON.parse(resSecretPatch.stderr ?? "{}")).toMatchObject({ code: "secret_detected" });

      const resHugePatch = await runHarnessCli(
        ["capacity", "update", "--expected-revision", "0", "--patch-json", `{"pad":"${"a".repeat(70_000)}"}`, "--json"],
        { service: service as never },
      );
      expect(resHugePatch.exitCode).toBe(1);
      expect(JSON.parse(resHugePatch.stderr ?? "{}")).toMatchObject({ code: "payload_too_large" });

      const resInvalidJson = await runHarnessCli(
        ["capacity", "update", "--expected-revision", "0", "--patch-json", "{bad-json", "--json"],
        { service: service as never },
      );
      expect(resInvalidJson.exitCode).toBe(1);
      expect(JSON.parse(resInvalidJson.stderr ?? "{}")).toMatchObject({ code: "invalid_input" });

      // 8. CLI revision_conflict surfaces machine-readable code
      const resConflict = await runHarnessCli(
        ["capacity", "pause", "--expected-revision", "99", "--json"],
        { service: service as never },
      );
      expect(resConflict.exitCode).toBe(1);
      expect(JSON.parse(resConflict.stderr ?? "{}")).toMatchObject({ code: "revision_conflict" });
    } finally {
      await rm(allowedDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
