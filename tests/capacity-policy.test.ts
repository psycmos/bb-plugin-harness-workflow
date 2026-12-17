import { describe, expect, it } from "vitest";
import { readCapacitySample } from "../src/server/capacity-sensors";
import {
  CAPACITY_GIB_BYTES,
  CAPACITY_PRESETS,
  DEFAULT_DISK_FLOOR_GIB,
  CapacityPolicyV1Schema,
  DEFAULT_CAPACITY_POLICY,
  applyCapacityPolicyPatch,
  applyCapacityProfile,
  computeRecoverBytes,
  computeReservedBytes,
  createDefaultCapacityPolicy,
  decideCapacity,
  migrateLegacyExecutionPolicy,
  resolveDeclaredDiskRoots,
  type CapacityPolicyV1,
  type CapacitySample,
} from "../src/engine/capacity-policy";

const GIB = CAPACITY_GIB_BYTES;

function healthySample(overrides: Partial<CapacitySample> = {}): CapacitySample {
  return {
    sampleId: "s-1",
    hostId: "host-a",
    observedAtMs: 1_000,
    cpu: { load1: 2, cores: 8, ratio: 0.25 },
    ram: { available: 24 * GIB, total: 32 * GIB },
    volumes: [{ id: "vol-main", free: 600 * GIB, total: 1000 * GIB }],
    pids: { current: 200, max: 4096 },
    bb: { globalLimit: 22, hostLimit: 22, globalUsed: 2, hostUsed: 2 },
    quality: { cpu: "ok", ram: "ok", disk: "ok", pids: "ok", bb: "ok" },
    ...overrides,
  };
}

describe("CapacityPolicyV1Schema and presets", () => {
  it("provides the exact default balanced policy with 40 GiB disk floor, empty declaredRoots, and switches OFF", () => {
    const policy = createDefaultCapacityPolicy();
    expect(DEFAULT_DISK_FLOOR_GIB).toBe(40);
    expect(CapacityPolicyV1Schema.parse(policy)).toEqual(DEFAULT_CAPACITY_POLICY);
    expect(policy).toEqual({
      version: 1,
      revision: 0,
      profile: "balanced",
      targetPct: 75,
      ramFloor: { pct: 25, gib: 0 },
      diskFloor: { pct: 25, gib: 40 },
      pidMaxPct: 75,
      maxRuns: 6,
      maxWorkers: 16,
      slotsPerReadyAccount: 2,
      hysteresis: { gapPct: 3, recoverSamples: 3 },
      pumpEnabled: false,
      autoPlanEnabled: false,
      mode: "ready",
      declaredRoots: [],
    });
  });

  it("defines eco/balanced/turbo presets as 50/75/90 with 100-target floors and 40 GiB disk floor", () => {
    expect(CAPACITY_PRESETS.eco).toEqual({
      targetPct: 50,
      pidMaxPct: 50,
      ramFloor: { pct: 50, gib: 0 },
      diskFloor: { pct: 50, gib: 40 },
    });
    expect(CAPACITY_PRESETS.balanced).toEqual({
      targetPct: 75,
      pidMaxPct: 75,
      ramFloor: { pct: 25, gib: 0 },
      diskFloor: { pct: 25, gib: 40 },
    });
    expect(CAPACITY_PRESETS.turbo).toEqual({
      targetPct: 90,
      pidMaxPct: 90,
      ramFloor: { pct: 10, gib: 0 },
      diskFloor: { pct: 10, gib: 40 },
    });
  });

  it("enforces strict schema keys, limit bounds, finite numbers, and recoverable combinations", () => {
    const base = createDefaultCapacityPolicy();

    // Unknown extra key rejected
    expect(CapacityPolicyV1Schema.safeParse({ ...base, extraKey: true }).success).toBe(false);
    // Wrong version or negative/fractional revision rejected
    expect(CapacityPolicyV1Schema.safeParse({ ...base, version: 2 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, revision: -1 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, revision: 1.5 }).success).toBe(false);

    // Concurrency bounds: maxRuns 1..12, maxWorkers 1..24, slotsPerReadyAccount 1..4
    expect(CapacityPolicyV1Schema.safeParse({ ...base, maxRuns: 0 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, maxRuns: 13 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, maxRuns: 12 }).success).toBe(true);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, maxWorkers: 0 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, maxWorkers: 25 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, maxWorkers: 24 }).success).toBe(true);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, slotsPerReadyAccount: 0 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, slotsPerReadyAccount: 5 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, slotsPerReadyAccount: 4 }).success).toBe(true);

    // Non-finite numbers rejected
    expect(CapacityPolicyV1Schema.safeParse({ ...base, targetPct: Number.NaN }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, targetPct: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(
      CapacityPolicyV1Schema.safeParse({ ...base, ramFloor: { pct: 25, gib: Number.POSITIVE_INFINITY } }).success,
    ).toBe(false);
    expect(
      CapacityPolicyV1Schema.safeParse({ ...base, diskFloor: { pct: Number.NaN, gib: 0 } }).success,
    ).toBe(false);

    // Impossible percentages and non-recoverable hysteresis combinations rejected
    expect(CapacityPolicyV1Schema.safeParse({ ...base, targetPct: 0 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, targetPct: 101 }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, ramFloor: { pct: 100, gib: 0 } }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, ramFloor: { pct: -1, gib: 0 } }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, hysteresis: { gapPct: 0, recoverSamples: 3 } }).success).toBe(
      false,
    );
    expect(CapacityPolicyV1Schema.safeParse({ ...base, hysteresis: { gapPct: 3, recoverSamples: 0 } }).success).toBe(
      false,
    );
    // targetPct - gapPct <= 0 -> cannot recover
    expect(
      CapacityPolicyV1Schema.safeParse({
        ...base,
        targetPct: 5,
        hysteresis: { gapPct: 5, recoverSamples: 3 },
      }).success,
    ).toBe(false);
    // pidMaxPct - gapPct <= 0 -> cannot recover
    expect(
      CapacityPolicyV1Schema.safeParse({
        ...base,
        pidMaxPct: 3,
        hysteresis: { gapPct: 3, recoverSamples: 3 },
      }).success,
    ).toBe(false);
    // ramFloor.pct + gapPct >= 100 -> cannot recover
    expect(
      CapacityPolicyV1Schema.safeParse({
        ...base,
        ramFloor: { pct: 97, gib: 0 },
        hysteresis: { gapPct: 3, recoverSamples: 3 },
      }).success,
    ).toBe(false);
    // diskFloor.pct + gapPct >= 100 -> cannot recover
    expect(
      CapacityPolicyV1Schema.safeParse({
        ...base,
        diskFloor: { pct: 98, gib: 0 },
        hysteresis: { gapPct: 3, recoverSamples: 3 },
      }).success,
    ).toBe(false);
  });

  it("switches to custom when modifying a threshold and preserves switches/mode/manual limits when applying a preset", () => {
    const start = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      maxRuns: 8,
      maxWorkers: 20,
      slotsPerReadyAccount: 3,
      pumpEnabled: true,
      autoPlanEnabled: true,
      mode: "paused",
      hysteresis: { gapPct: 4, recoverSamples: 5 },
    });
    expect(start.revision).toBe(1);
    expect(start.profile).toBe("balanced");

    // Changing any threshold turns profile into "custom"
    const custom = applyCapacityPolicyPatch(start, { targetPct: 82 });
    expect(custom.revision).toBe(2);
    expect(custom.profile).toBe("custom");
    expect(custom.targetPct).toBe(82);

    // Applying a preset updates thresholds only, preserving switches, mode, manual limits, and hysteresis
    const eco = applyCapacityProfile(custom, "eco");
    expect(eco.revision).toBe(3);
    expect(eco.profile).toBe("eco");
    expect(eco.targetPct).toBe(50);
    expect(eco.pidMaxPct).toBe(50);
    expect(eco.ramFloor).toEqual({ pct: 50, gib: 0 });
    expect(eco.diskFloor).toEqual({ pct: 50, gib: 40 });
    expect(eco.maxRuns).toBe(8);
    expect(eco.maxWorkers).toBe(20);
    expect(eco.slotsPerReadyAccount).toBe(3);
    expect(eco.pumpEnabled).toBe(true);
    expect(eco.autoPlanEnabled).toBe(true);
    expect(eco.mode).toBe("paused");
    expect(eco.hysteresis).toEqual({ gapPct: 4, recoverSamples: 5 });

    // Patching diskFloor.gib away from preset default (40) switches profile back to custom
    const customGib = applyCapacityPolicyPatch(eco, { diskFloor: { pct: 50, gib: 60 } });
    expect(customGib.revision).toBe(4);
    expect(customGib.profile).toBe("custom");
    expect(customGib.diskFloor).toEqual({ pct: 50, gib: 60 });
  });

  it("validates, normalizes, and preserves declaredRoots without altering preset profile", () => {
    const base = createDefaultCapacityPolicy();

    // Backwards compatibility: persisted policy without declaredRoots defaults to []
    const { declaredRoots: _omit, ...legacyStored } = base;
    expect(CapacityPolicyV1Schema.parse(legacyStored).declaredRoots).toEqual([]);

    // Valid absolute roots normalize trailing slashes and deduplicate while preserving preset profile
    const withRoots = applyCapacityPolicyPatch(base, {
      declaredRoots: ["/srv/work/", "/srv/cache", "/srv/work"],
    });
    expect(withRoots.profile).toBe("balanced");
    expect(withRoots.declaredRoots).toEqual(["/srv/work", "/srv/cache"]);

    // Applying a preset preserves declaredRoots
    const turbo = applyCapacityProfile(withRoots, "turbo");
    expect(turbo.profile).toBe("turbo");
    expect(turbo.diskFloor).toEqual({ pct: 10, gib: 40 });
    expect(turbo.declaredRoots).toEqual(["/srv/work", "/srv/cache"]);

    // Invalid roots rejected fail-closed (relative, traversal, empty, NUL, newline)
    expect(CapacityPolicyV1Schema.safeParse({ ...base, declaredRoots: ["relative/path"] }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, declaredRoots: ["/srv/../etc"] }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, declaredRoots: [""] }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, declaredRoots: ["/srv/bad\0root"] }).success).toBe(false);
    expect(CapacityPolicyV1Schema.safeParse({ ...base, declaredRoots: ["/srv/bad\nroot"] }).success).toBe(false);

    // Helper merges and deduplicates declaredRoots with extra roots and rejects invalid entries
    expect(resolveDeclaredDiskRoots(withRoots, ["/srv/cache/", "/srv/repos/"])).toEqual([
      "/srv/work",
      "/srv/cache",
      "/srv/repos",
    ]);
    expect(() => resolveDeclaredDiskRoots(withRoots, ["not-absolute"])).toThrow();
  });
});

describe("migrateLegacyExecutionPolicy", () => {
  it("migrates stored maxSlots to maxWorkers once with a revision receipt and never promotes intakeAutoLaunch", () => {
    const first = migrateLegacyExecutionPolicy({ maxSlots: 10, intakeAutoLaunch: true });
    expect(first.migrated).toBe(true);
    expect(first.policy.revision).toBe(1);
    expect(first.policy.maxWorkers).toBe(10);
    expect(first.policy.pumpEnabled).toBe(false);
    expect(first.policy.autoPlanEnabled).toBe(false);
    expect(first.receipt).toEqual({
      migratedAtRevision: 1,
      sourceField: "maxSlots",
      sourceValue: 10,
      targetField: "maxWorkers",
      targetValue: 10,
      ignoredLegacyAutoLaunch: true,
    });

    // Running migration again when policy already exists is a no-op
    const second = migrateLegacyExecutionPolicy(
      { maxSlots: 4, intakeAutoLaunch: true },
      { policy: first.policy, receipt: first.receipt },
    );
    expect(second.migrated).toBe(false);
    expect(second.policy).toEqual(first.policy);
    expect(second.receipt).toEqual(first.receipt);
  });

  it("uses default preset when no previous choice exists and ignores legacy intakeAutoLaunch", () => {
    const none = migrateLegacyExecutionPolicy(null);
    expect(none.migrated).toBe(false);
    expect(none.receipt).toBeNull();
    expect(none.policy).toEqual(DEFAULT_CAPACITY_POLICY);

    const onlyAutoLaunch = migrateLegacyExecutionPolicy({ intakeAutoLaunch: true });
    expect(onlyAutoLaunch.migrated).toBe(false);
    expect(onlyAutoLaunch.policy.maxWorkers).toBe(16);
    expect(onlyAutoLaunch.policy.pumpEnabled).toBe(false);
    expect(onlyAutoLaunch.policy.autoPlanEnabled).toBe(false);
  });
});

describe("decideCapacity — RED scenarios, reservation math, and hysteresis", () => {
  it("differentiates 59 GiB free on 100 GiB vs 2000 GiB volumes and never kills active work", () => {
    const policy = createDefaultCapacityPolicy(); // balanced: diskFloor 25%, gib 0

    const smallVol = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-small",
        volumes: [{ id: "vol-100", free: 59 * GIB, total: 100 * GIB }],
      }),
    );
    expect(smallVol.severity).toBe("normal");
    expect(smallVol.allowNewEntries).toBe(true);
    expect(smallVol.killActive).toBe(false);

    const largeVol = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-large",
        volumes: [{ id: "vol-2000", free: 59 * GIB, total: 2000 * GIB }],
      }),
    );
    expect(largeVol.severity).toBe("pressure");
    expect(largeVol.reason).toBe("disk_pressure");
    expect(largeVol.allowNewEntries).toBe(false);
    expect(largeVol.allowContinuations).toBe(true);
    expect(largeVol.killActive).toBe(false);
    expect(largeVol.budget).toEqual({ maxRuns: 0, maxWorkers: 0, slotsPerReadyAccount: 2 });
    expect(largeVol.limitingFactor).toMatchObject({
      resource: "disk",
      volumeId: "vol-2000",
      reason: "disk_pressure",
      observedValue: 59 * GIB,
      limitValue: 500 * GIB,
    });
  });

  it("reserves max(pct*total/100, gib*2^30) and recovers only after N distinct fresh safe samples", () => {
    const policy = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      diskFloor: { pct: 10, gib: 40 }, // on 100 GiB -> max(10 GiB, 40 GiB) = 40 GiB; recover = 43 GiB
      hysteresis: { gapPct: 3, recoverSamples: 3 },
    });

    expect(computeReservedBytes(policy.diskFloor, 100 * GIB)).toBe(40 * GIB);
    expect(computeRecoverBytes(policy.diskFloor, 100 * GIB, 3)).toBe(43 * GIB);

    // Trigger at exact equality: 40 GiB === 40 GiB
    const d1 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-1",
        observedAtMs: 1_000,
        volumes: [{ id: "vol-a", free: 40 * GIB, total: 100 * GIB }],
      }),
    );
    expect(d1.severity).toBe("pressure");
    expect(d1.reason).toBe("disk_pressure");
    expect(d1.state.volumes["vol-a"]).toEqual({ latched: true, safeStreak: 0, lastReason: "disk_pressure" });

    // Inside deadband (42.9 GiB < 43 GiB): remains latched with streak 0
    const d2 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-2",
        observedAtMs: 2_000,
        volumes: [{ id: "vol-a", free: Math.floor(42.9 * GIB), total: 100 * GIB }],
      }),
      d1.state,
    );
    expect(d2.severity).toBe("pressure");
    expect(d2.state.volumes["vol-a"].safeStreak).toBe(0);

    // Safe sample 1 at exact recovery equality (43 GiB === 43 GiB)
    const d3 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-3",
        observedAtMs: 3_000,
        volumes: [{ id: "vol-a", free: 43 * GIB, total: 100 * GIB }],
      }),
      d2.state,
    );
    expect(d3.severity).toBe("pressure");
    expect(d3.reason).toBe("hysteresis_recovering");
    expect(d3.allowNewEntries).toBe(false);
    expect(d3.state.volumes["vol-a"].safeStreak).toBe(1);

    // Duplicate sampleId or identical timestamp MUST NOT advance safeStreak
    const dDupId = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-3",
        observedAtMs: 3_500,
        volumes: [{ id: "vol-a", free: 50 * GIB, total: 100 * GIB }],
      }),
      d3.state,
    );
    expect(dDupId.state.volumes["vol-a"].safeStreak).toBe(1);

    const dDupTs = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-3b",
        observedAtMs: 3_000,
        volumes: [{ id: "vol-a", free: 50 * GIB, total: 100 * GIB }],
      }),
      d3.state,
    );
    expect(dDupTs.state.volumes["vol-a"].safeStreak).toBe(1);

    // Safe sample 2
    const d4 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-4",
        observedAtMs: 4_000,
        volumes: [{ id: "vol-a", free: 50 * GIB, total: 100 * GIB }],
      }),
      d3.state,
    );
    expect(d4.state.volumes["vol-a"].safeStreak).toBe(2);
    expect(d4.allowNewEntries).toBe(false);

    // Relapse into deadband (41 GiB) resets safeStreak back to 0!
    const dRelapse = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-5",
        observedAtMs: 5_000,
        volumes: [{ id: "vol-a", free: 41 * GIB, total: 100 * GIB }],
      }),
      d4.state,
    );
    expect(dRelapse.severity).toBe("pressure");
    expect(dRelapse.state.volumes["vol-a"].latched).toBe(true);
    expect(dRelapse.state.volumes["vol-a"].safeStreak).toBe(0);

    // Needs 3 fresh distinct safe samples again to recover
    const r1 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-6",
        observedAtMs: 6_000,
        volumes: [{ id: "vol-a", free: 43 * GIB, total: 100 * GIB }],
      }),
      dRelapse.state,
    );
    const r2 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-7",
        observedAtMs: 7_000,
        volumes: [{ id: "vol-a", free: 43 * GIB, total: 100 * GIB }],
      }),
      r1.state,
    );
    const r3 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-8",
        observedAtMs: 8_000,
        volumes: [{ id: "vol-a", free: 43 * GIB, total: 100 * GIB }],
      }),
      r2.state,
    );
    expect(r1.allowNewEntries).toBe(false);
    expect(r2.allowNewEntries).toBe(false);
    expect(r3.severity).toBe("normal");
    expect(r3.reason).toBe("ok");
    expect(r3.allowNewEntries).toBe(true);
    expect(r3.state.volumes["vol-a"].latched).toBe(false);
    expect(r3.state.volumes["vol-a"].safeStreak).toBe(0);
  });

  it("produces different decisions for the same reading depending on prior hysteresis state", () => {
    const policy = createDefaultCapacityPolicy(); // balanced: targetPct 75, gapPct 3 -> safe <= 72
    const deadbandReading = healthySample({
      sampleId: "s-deadband",
      observedAtMs: 2_000,
      cpu: { load1: 5.84, cores: 8, ratio: 0.73 }, // 73% is in [72%, 75%)
    });

    // Without prior pressure -> allowed
    const fromHealthy = decideCapacity(policy, deadbandReading);
    expect(fromHealthy.severity).toBe("normal");
    expect(fromHealthy.allowNewEntries).toBe(true);

    // After a prior spike -> same 73% reading is blocked!
    const spiked = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-spike",
        observedAtMs: 1_000,
        cpu: { load1: 6.0, cores: 8, ratio: 0.75 }, // exact equality triggers
      }),
    );
    expect(spiked.severity).toBe("pressure");

    const fromLatched = decideCapacity(policy, deadbandReading, spiked.state);
    expect(fromLatched.severity).toBe("pressure");
    expect(fromLatched.allowNewEntries).toBe(false);
  });

  it("handles floating-point rounding and exact boundary equality for CPU, RAM, and PIDs", () => {
    // IEEE-754 tricky numbers: 0.57 * 100 = 56.99999999999999, 0.14 * 100 = 14.000000000000002
    const policy = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      targetPct: 57,
      pidMaxPct: 57,
      hysteresis: { gapPct: 3, recoverSamples: 1 },
    });

    const cpuExactHit = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-cpu-57",
        observedAtMs: 1_000,
        cpu: { load1: 4.56, cores: 8, ratio: 0.57 },
      }),
    );
    expect(cpuExactHit.severity).toBe("pressure");
    expect(cpuExactHit.reason).toBe("cpu_pressure");

    // 54% (57 - 3) with recoverSamples=1 recovers cleanly even for tricky decimal 0.54
    const cpuExactRecover = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-cpu-54",
        observedAtMs: 2_000,
        cpu: { load1: 4.32, cores: 8, ratio: 0.54 },
      }),
      cpuExactHit.state,
    );
    expect(cpuExactRecover.severity).toBe("normal");

    // 0.14 boundary test (targetPct=17, gapPct=3 -> safe <= 14)
    const lowPolicy = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      targetPct: 17,
      hysteresis: { gapPct: 3, recoverSamples: 1 },
    });
    const lowHit = decideCapacity(
      lowPolicy,
      healthySample({
        sampleId: "s-17",
        observedAtMs: 1_000,
        cpu: { load1: 1.36, cores: 8, ratio: 0.17 },
      }),
    );
    expect(lowHit.severity).toBe("pressure");
    const lowRecover = decideCapacity(
      lowPolicy,
      healthySample({
        sampleId: "s-14",
        observedAtMs: 2_000,
        cpu: { load1: 1.12, cores: 8, ratio: 0.14 },
      }),
      lowHit.state,
    );
    expect(lowRecover.severity).toBe("normal");

    // PIDs exact equality: 75/100 triggers on balanced (75%), 72/100 recovers
    const bal = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      hysteresis: { gapPct: 3, recoverSamples: 1 },
    });
    const pidHit = decideCapacity(
      bal,
      healthySample({
        sampleId: "s-pid-75",
        observedAtMs: 1_000,
        pids: { current: 75, max: 100 },
      }),
    );
    expect(pidHit.severity).toBe("pressure");
    expect(pidHit.reason).toBe("pids_pressure");

    const pidRec = decideCapacity(
      bal,
      healthySample({
        sampleId: "s-pid-72",
        observedAtMs: 2_000,
        pids: { current: 72, max: 100 },
      }),
      pidHit.state,
    );
    expect(pidRec.severity).toBe("normal");
  });
});

describe("decideCapacity — multiple volumes, state isolation, critical failures, and modes", () => {
  it("tracks hysteresis independently per volume, per host, and resets on policy revision change", () => {
    const policy = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      hysteresis: { gapPct: 3, recoverSamples: 2 },
    });

    // Volume B breaches while volume A is healthy
    const s1 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-1",
        hostId: "host-a",
        observedAtMs: 1_000,
        volumes: [
          { id: "vol-a", free: 80 * GIB, total: 100 * GIB },
          { id: "vol-b", free: 20 * GIB, total: 100 * GIB },
        ],
      }),
    );
    expect(s1.severity).toBe("pressure");
    expect(s1.limitingFactor?.volumeId).toBe("vol-b");
    expect(s1.state.volumes["vol-a"].latched).toBe(false);
    expect(s1.state.volumes["vol-b"].latched).toBe(true);

    // Volume B gets 1 safe sample while volume A breaches
    const s2 = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-2",
        hostId: "host-a",
        observedAtMs: 2_000,
        volumes: [
          { id: "vol-a", free: 24 * GIB, total: 100 * GIB },
          { id: "vol-b", free: 50 * GIB, total: 100 * GIB },
        ],
      }),
      s1.state,
    );
    expect(s2.severity).toBe("pressure");
    expect(s2.limitingFactor?.volumeId).toBe("vol-a");
    expect(s2.state.volumes["vol-a"].latched).toBe(true);
    expect(s2.state.volumes["vol-b"].safeStreak).toBe(1);

    // Different host does NOT inherit host-a's latches
    const otherHost = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-other",
        hostId: "host-b",
        observedAtMs: 2_500,
        volumes: [
          { id: "vol-a", free: 80 * GIB, total: 100 * GIB },
          { id: "vol-b", free: 80 * GIB, total: 100 * GIB },
        ],
      }),
      s2.state,
    );
    expect(otherHost.severity).toBe("normal");
    expect(otherHost.state.hostId).toBe("host-b");
    expect(otherHost.revisionReset).toBe(false);

    // Revision bump resets hysteresis latches for host-a
    const bumpedPolicy: CapacityPolicyV1 = applyCapacityPolicyPatch(policy, { maxRuns: 7 });
    const afterRevReset = decideCapacity(
      bumpedPolicy,
      healthySample({
        sampleId: "s-3",
        hostId: "host-a",
        observedAtMs: 3_000,
        volumes: [
          { id: "vol-a", free: 41 * GIB, total: 100 * GIB }, // inside old deadband (40..43 GiB), but > 40 GiB floor
          { id: "vol-b", free: 41 * GIB, total: 100 * GIB },
        ],
      }),
      s2.state,
    );
    expect(afterRevReset.revisionReset).toBe(true);
    expect(afterRevReset.severity).toBe("normal");
    expect(afterRevReset.allowNewEntries).toBe(true);
    expect(afterRevReset.state.policyRevision).toBe(bumpedPolicy.revision);
  });

  it("separates critical failures (delayed/stale, NaN, zero, unknown, physical floor impossible) from temporary pressure", () => {
    const policy = createDefaultCapacityPolicy();

    // 1. Out-of-order delayed sample -> critical stale_sample, does not mutate prior state
    const first = decideCapacity(policy, healthySample({ sampleId: "s-10", observedAtMs: 10_000 }));
    const delayed = decideCapacity(
      policy,
      healthySample({ sampleId: "s-9", observedAtMs: 9_000 }),
      first.state,
    );
    expect(delayed.severity).toBe("critical");
    expect(delayed.reason).toBe("stale_sample");
    expect(delayed.allowNewEntries).toBe(false);
    expect(delayed.state.lastObservedAtMs).toBe(10_000);

    // 2. Expired sample (age > maxSampleAgeMs) -> critical stale_sample
    const expired = decideCapacity(
      policy,
      healthySample({ sampleId: "s-11", observedAtMs: 11_000 }),
      first.state,
      { nowMs: 100_000, maxSampleAgeMs: 30_000 },
    );
    expect(expired.severity).toBe("critical");
    expect(expired.reason).toBe("stale_sample");

    // 3. NaN and zero totals -> critical invalid_sample
    const nanCpu = decideCapacity(
      policy,
      healthySample({ cpu: { load1: Number.NaN, cores: 8, ratio: Number.NaN } }),
    );
    expect(nanCpu.severity).toBe("critical");
    expect(nanCpu.reason).toBe("invalid_sample");

    const zeroRam = decideCapacity(policy, healthySample({ ram: { available: 0, total: 0 } }));
    expect(zeroRam.severity).toBe("critical");
    expect(zeroRam.reason).toBe("invalid_sample");

    const zeroVol = decideCapacity(
      policy,
      healthySample({ volumes: [{ id: "vol-z", free: 0, total: 0 }] }),
    );
    expect(zeroVol.severity).toBe("critical");
    expect(zeroVol.reason).toBe("invalid_sample");

    // 4. Unknown critical sensors block; unsupported PIDs allowed
    const unknownRam = decideCapacity(
      policy,
      healthySample({
        ram: null,
        quality: { cpu: "ok", ram: "unknown", disk: "ok", pids: "ok", bb: "ok" },
      }),
    );
    expect(unknownRam.severity).toBe("critical");
    expect(unknownRam.reason).toBe("ram_unknown");

    const unknownBbUsed = decideCapacity(
      policy,
      healthySample({
        bb: { globalLimit: 22, hostLimit: 22, globalUsed: null, hostUsed: 2 },
      }),
    );
    expect(unknownBbUsed.severity).toBe("critical");
    expect(unknownBbUsed.reason).toBe("bb_unknown");

    const unsupportedPids = decideCapacity(
      policy,
      healthySample({
        pids: null,
        quality: { cpu: "ok", ram: "ok", disk: "ok", pids: "unsupported", bb: "ok" },
      }),
    );
    expect(unsupportedPids.severity).toBe("normal");
    expect(unsupportedPids.allowNewEntries).toBe(true);

    // 5. Physical lower limit: floor exceeds or leaves no recovery room on physical volume/RAM
    const impossibleFloorPolicy = applyCapacityPolicyPatch(policy, {
      diskFloor: { pct: 10, gib: 98 }, // on 100 GiB volume, recover = 101 GiB > 100 GiB!
    });
    const physicalDiskLimit = decideCapacity(
      impossibleFloorPolicy,
      healthySample({ volumes: [{ id: "vol-tiny", free: 99 * GIB, total: 100 * GIB }] }),
    );
    expect(physicalDiskLimit.severity).toBe("critical");
    expect(physicalDiskLimit.reason).toBe("disk_floor_unrecoverable");
    expect(physicalDiskLimit.limitingFactor?.volumeId).toBe("vol-tiny");

    const impossibleRamPolicy = applyCapacityPolicyPatch(policy, {
      ramFloor: { pct: 10, gib: 64 }, // on 32 GiB host -> reserved 64 GiB >= 32 GiB
    });
    const physicalRamLimit = decideCapacity(
      impossibleRamPolicy,
      healthySample({ ram: { available: 24 * GIB, total: 32 * GIB } }),
    );
    expect(physicalRamLimit.severity).toBe("critical");
    expect(physicalRamLimit.reason).toBe("ram_floor_unrecoverable");
  });

  it("enforces paused/draining maintenance modes and never treats turbo 90% as an occupancy guarantee", () => {
    const turboEnabled = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      profile: "turbo",
      pumpEnabled: true,
      maxWorkers: 16,
      maxRuns: 6,
    });

    // Turbo 90% is a ceiling, NOT a guarantee of 90% occupancy: BB free slots cap future budget
    const cappedByBb = decideCapacity(
      turboEnabled,
      healthySample({
        bb: { globalLimit: 22, hostLimit: 22, globalUsed: 20, hostUsed: 20 }, // only 2 free
      }),
    );
    expect(cappedByBb.severity).toBe("normal");
    expect(cappedByBb.allowNewEntries).toBe(true);
    expect(cappedByBb.allowAutomation).toBe(true);
    expect(cappedByBb.budget.maxWorkers).toBe(2);
    expect(cappedByBb.budget.maxRuns).toBe(2);

    // Paused suspends automation while keeping safe continuations
    const pausedPolicy = applyCapacityPolicyPatch(turboEnabled, { mode: "paused" });
    const pausedDecision = decideCapacity(pausedPolicy, healthySample());
    expect(pausedDecision.severity).toBe("normal");
    expect(pausedDecision.reason).toBe("mode_paused");
    expect(pausedDecision.allowAutomation).toBe(false);
    expect(pausedDecision.allowNewEntries).toBe(true);
    expect(pausedDecision.allowContinuations).toBe(true);
    expect(pausedDecision.killActive).toBe(false);

    // Draining blocks all new entries while keeping safe continuations
    const drainingPolicy = applyCapacityPolicyPatch(turboEnabled, { mode: "draining" });
    const drainingDecision = decideCapacity(drainingPolicy, healthySample());
    expect(drainingDecision.severity).toBe("normal");
    expect(drainingDecision.reason).toBe("mode_draining");
    expect(drainingDecision.allowNewEntries).toBe(false);
    expect(drainingDecision.allowAutomation).toBe(false);
    expect(drainingDecision.allowContinuations).toBe(true);
    expect(drainingDecision.killActive).toBe(false);
    expect(drainingDecision.budget).toEqual({ maxRuns: 0, maxWorkers: 0, slotsPerReadyAccount: 2 });
  });

  it("maps quality.volumes, honors sample.blocked / quality.overall==='blocked', and fails closed when readCapacitySample has 1 EACCES root + 1 valid volume (BBP-151)", async () => {
    const policy = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), { pumpEnabled: true });

    // 1. quality.volumes === "unknown" with non-empty volumes array must fail closed as disk_unknown
    const volumesUnknown = decideCapacity(
      policy,
      healthySample({
        quality: { cpu: "ok", ram: "ok", volumes: "unknown", pids: "ok", bb: "ok" },
      }),
    );
    expect(volumesUnknown.severity).toBe("critical");
    expect(volumesUnknown.reason).toBe("disk_unknown");
    expect(volumesUnknown.allowNewEntries).toBe(false);

    // 2. quality.disk === "ok" + quality.volumes === "unknown" must still fail closed as disk_unknown
    const mixedDiskVolumes = decideCapacity(
      policy,
      healthySample({
        quality: { cpu: "ok", ram: "ok", disk: "ok", volumes: "unknown", pids: "ok", bb: "ok" },
      }),
    );
    expect(mixedDiskVolumes.severity).toBe("critical");
    expect(mixedDiskVolumes.reason).toBe("disk_unknown");
    expect(mixedDiskVolumes.allowNewEntries).toBe(false);

    // 3. sample.blocked === true or quality.overall === "blocked" must fail closed even if individual resources look ok
    const overallBlocked = decideCapacity(
      policy,
      healthySample({
        quality: { cpu: "ok", ram: "ok", disk: "ok", volumes: "ok", pids: "ok", bb: "ok", overall: "blocked" },
      }),
    );
    expect(overallBlocked.severity).toBe("critical");
    expect(overallBlocked.reason).toBe("disk_unknown");
    expect(overallBlocked.allowNewEntries).toBe(false);

    const sampleBlockedFlag = decideCapacity(
      policy,
      {
        ...healthySample(),
        blocked: true,
      },
    );
    expect(sampleBlockedFlag.severity).toBe("critical");
    expect(sampleBlockedFlag.reason).toBe("disk_unknown");
    expect(sampleBlockedFlag.allowNewEntries).toBe(false);

    // 4. End-to-end integration: readCapacitySample -> decideCapacity with 1 EACCES root + 1 valid volume
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const sensorSample = await readCapacitySample(
      {
        hostId: "host-a",
        roots: ["/srv/restricted-root", "/srv/valid-root"],
        now: () => 50_000,
      },
      {
        localHostId: "host-a",
        platform: "linux",
        os: {
          loadavg: () => [0.8, 0.7, 0.6],
          cpus: () => [{}, {}, {}, {}],
          availableParallelism: () => 4,
          freemem: () => 24 * GIB,
          totalmem: () => 32 * GIB,
        },
        fs: {
          readFileSync: (p) => {
            if (p === "/proc/meminfo") {
              return `MemTotal:       ${32 * 1024 * 1024} kB\nMemAvailable:   ${24 * 1024 * 1024} kB\n`;
            }
            if (p === "/proc/self/cgroup") return "0::/\n";
            if (p === "/sys/fs/cgroup/pids.current") return "20\n";
            if (p === "/sys/fs/cgroup/pids.max") return "1000\n";
            if (p === "/sys/fs/cgroup/cpu.max") return "max 100000\n";
            if (p === "/sys/fs/cgroup/memory.max") return "max\n";
            throw Object.assign(new Error("not found"), { code: "ENOENT" });
          },
          realpathSync: (p) => {
            if (p === "/srv/restricted-root") throw eacces;
            return p;
          },
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 200n * 1024n * 256n, blocks: 500n * 1024n * 256n, bsize: 4096n }),
        },
        readConcurrencyLimitStatus: async () => ({
          globalLimit: 22,
          hosts: [{ id: "host-a", effectiveLimit: 12, status: "online" }],
        }),
        listThreadsPage: async () => ({ threads: [], nextCursor: null }),
        readPools: async () => [{ poolKey: "pool-a", state: "green", usedPercent: 10, readyCount: 2, exhausted: false }],
      },
    );

    expect(sensorSample.volumes).toHaveLength(1);
    expect(sensorSample.quality.volumes).toBe("unknown");
    expect(sensorSample.quality.overall).toBe("blocked");
    expect(sensorSample.blocked).toBe(true);
    expect(sensorSample.blockingReasons).toContain("eacces");

    const decision = decideCapacity(policy, sensorSample);
    expect(decision.severity).toBe("critical");
    expect(decision.reason).toBe("disk_unknown");
    expect(decision.allowNewEntries).toBe(false);
    expect(decision.allowAutomation).toBe(false);
  });

  it("fails closed as disk_unknown when a declaredRoot is missing from observedRoots (F12)", () => {
    const policy = applyCapacityPolicyPatch(createDefaultCapacityPolicy(), {
      declaredRoots: ["/srv/work", "/srv/repos"],
    });

    // Missing one declared root in observedRoots -> critical disk_unknown
    const missingRoot = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-missing-root",
        observedRoots: ["/srv/work"],
      }),
    );
    expect(missingRoot.severity).toBe("critical");
    expect(missingRoot.reason).toBe("disk_unknown");
    expect(missingRoot.allowNewEntries).toBe(false);

    // Empty observedRoots with declaredRoots configured -> critical disk_unknown
    const emptyObserved = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-empty-roots",
        observedRoots: [],
      }),
    );
    expect(emptyObserved.severity).toBe("critical");
    expect(emptyObserved.reason).toBe("disk_unknown");
    expect(emptyObserved.allowNewEntries).toBe(false);

    // All declared roots covered (even with trailing slash normalization) -> normal
    const covered = decideCapacity(
      policy,
      healthySample({
        sampleId: "s-all-roots",
        observedRoots: ["/srv/work/", "/srv/repos"],
      }),
    );
    expect(covered.severity).toBe("normal");
    expect(covered.allowNewEntries).toBe(true);
  });
});
