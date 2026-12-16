import { describe, expect, it } from "vitest";
import {
  arbitratePhase,
  type ArbiterLedger,
  type ArbiterLease,
  type ArbiterPolicy,
  type ArbiterRequest,
  type ArbiterRoute,
  type ArbiterSample,
  type ArbiterTicket,
} from "../src/engine/capacity-arbiter";

function makePolicy(overrides: Partial<ArbiterPolicy> = {}): ArbiterPolicy {
  return {
    profile: "balanced",
    mode: "ready",
    maxRuns: 6,
    maxWorkers: 16,
    slotsPerReadyAccount: 2,
    quotaGuard: { throttlePct: 60, t3ReservePct: 80, blockPct: 95 },
    ...overrides,
  };
}

function makeSample(overrides: Partial<ArbiterSample> = {}): ArbiterSample {
  return {
    observedAtMs: 1_000_000,
    bb: {
      globalLimit: 22,
      hostLimit: 22,
      globalUsed: 0,
      hostUsed: 0,
      quality: "ok",
    },
    pools: {
      "pool-alpha": { readyCount: 1, usedPercent: 10 },
      "pool-beta": { readyCount: 1, usedPercent: 10 },
      "pool-gamma": { readyCount: 1, usedPercent: 10 },
    },
    pesado: {
      normal: { limit: 9, used: 0 },
      light: { limit: 2, used: 0 },
    },
    ...overrides,
  };
}

function makeLedger(overrides: Partial<ArbiterLedger> = {}): ArbiterLedger {
  return {
    epoch: 1,
    leases: [],
    tickets: [],
    claims: [],
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

const ROUTE_ALPHA_1: ArbiterRoute = { modelId: "prov-a/model-one", poolKey: "pool-alpha", lab: "lab-a" };
const ROUTE_ALPHA_2: ArbiterRoute = { modelId: "prov-a/model-two", poolKey: "pool-alpha", lab: "lab-a" };
const ROUTE_BETA_1: ArbiterRoute = { modelId: "prov-b/model-one", poolKey: "pool-beta", lab: "lab-b" };
const ROUTE_GAMMA_1: ArbiterRoute = { modelId: "prov-c/model-one", poolKey: "pool-gamma", lab: "lab-c" };

describe("capacity-arbiter · poolKey & per-unit accounting", () => {
  it("counts slots by shared poolKey and per unit rather than per model or per run", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 2 });
    const sample = makeSample({
      pools: {
        "pool-alpha": { readyCount: 1, usedPercent: 10 }, // 1 * 2 = 2 slots total
      },
    });
    const ledger = makeLedger({
      leases: [
        {
          id: "lease-1",
          runId: "run-1",
          unitId: "u1",
          phase: "worker",
          poolKey: "pool-alpha",
          lab: "lab-a",
          modelId: ROUTE_ALPHA_1.modelId,
        },
      ],
    });

    const request: ArbiterRequest = {
      id: "req-w1",
      runId: "run-1",
      phase: "worker",
      routes: [ROUTE_ALPHA_1, ROUTE_ALPHA_2],
      authorLabs: [],
      dualReview: false,
      units: [
        { id: "u2", runId: "run-1", tier: "T2", ownedPaths: ["src/a.ts"] },
        { id: "u3", runId: "run-1", tier: "T2", ownedPaths: ["src/b.ts"] },
        { id: "u4", runId: "run-1", tier: "T2", ownedPaths: ["src/c.ts"] },
      ],
    };

    const result = arbitratePhase({ policy, sample, ledger, request });
    expect(result.epoch).toBe(1);
    expect(result.reason).toBe("partial_grant");
    expect(result.grants).toHaveLength(1);
    expect(result.grants[0]?.unitId).toBe("u2");
    expect(result.held).toHaveLength(2);
    expect(result.held.map((h) => h.unitId)).toEqual(["u3", "u4"]);
    expect(result.held.every((h) => h.reason === "pool_capacity_exhausted")).toBe(true);
  });

  it("handles 0, 1, and 2 ready accounts, unknown usage with proven readyCount, and measuredCapacity", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 2 });

    // 0 ready accounts -> 0 slots
    const zeroResult = arbitratePhase({
      policy,
      sample: makeSample({
        pools: { "pool-alpha": { readyCount: 0, usedPercent: null } },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-zero",
        runId: "run-z",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u1", ownedPaths: ["src/z.ts"] }],
      },
    });
    expect(zeroResult.grants).toHaveLength(0);
    expect(zeroResult.held[0]?.reason).toBe("pool_no_ready_accounts");

    // 1 account with unknown usage -> readyCount * slotsPerReadyAccount = 2
    const unknownOneResult = arbitratePhase({
      policy,
      sample: makeSample({
        pools: { "pool-alpha": { readyCount: 1, usedPercent: null, quality: "unknown" } },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-unk1",
        runId: "run-u1",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [
          { id: "u1", ownedPaths: ["src/1.ts"] },
          { id: "u2", ownedPaths: ["src/2.ts"] },
          { id: "u3", ownedPaths: ["src/3.ts"] },
        ],
      },
    });
    expect(unknownOneResult.grants).toHaveLength(2);
    expect(unknownOneResult.held).toHaveLength(1);
    expect(unknownOneResult.held[0]?.reason).toBe("pool_capacity_exhausted");

    // 2 accounts with unknown usage -> 2 * 2 = 4 slots
    const unknownTwoResult = arbitratePhase({
      policy,
      sample: makeSample({
        pools: { "pool-alpha": { readyCount: 2, usedPercent: undefined } },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-unk2",
        runId: "run-u2",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [
          { id: "u1", ownedPaths: ["src/1.ts"] },
          { id: "u2", ownedPaths: ["src/2.ts"] },
          { id: "u3", ownedPaths: ["src/3.ts"] },
          { id: "u4", ownedPaths: ["src/4.ts"] },
          { id: "u5", ownedPaths: ["src/5.ts"] },
        ],
      },
    });
    expect(unknownTwoResult.grants).toHaveLength(4);
    expect(unknownTwoResult.held).toHaveLength(1);

    // 2 accounts (raw 4) capped by known measuredCapacity = 3
    const measuredCapResult = arbitratePhase({
      policy,
      sample: makeSample({
        pools: { "pool-alpha": { readyCount: 2, usedPercent: 20, measuredCapacity: 3 } },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-meas",
        runId: "run-m",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [
          { id: "u1", ownedPaths: ["src/1.ts"] },
          { id: "u2", ownedPaths: ["src/2.ts"] },
          { id: "u3", ownedPaths: ["src/3.ts"] },
          { id: "u4", ownedPaths: ["src/4.ts"] },
        ],
      },
    });
    expect(measuredCapResult.grants).toHaveLength(3);
    expect(measuredCapResult.held).toHaveLength(1);
  });

  it("enforces quotaGuard thresholds 60% throttle, 80% T3 reserve, and 95% full block", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 2 });
    const makeUnits = (tier: "T1" | "T2" | "T3") => [
      { id: "u1", tier, ownedPaths: ["src/1.ts"] },
      { id: "u2", tier, ownedPaths: ["src/2.ts"] },
      { id: "u3", tier, ownedPaths: ["src/3.ts"] },
      { id: "u4", tier, ownedPaths: ["src/4.ts"] },
    ];

    // 60% throttle: 2 accounts * 2 slots = 4 -> throttled to 2
    const at60 = arbitratePhase({
      policy,
      sample: makeSample({ pools: { "pool-alpha": { readyCount: 2, usedPercent: 60 } } }),
      ledger: makeLedger(),
      request: {
        id: "req-60",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: makeUnits("T2"),
      },
    });
    expect(at60.grants).toHaveLength(2);
    expect(at60.held).toHaveLength(2);

    // 80% reserve: T2 blocked with quota_t3_reserved, T3 allowed (throttled to 2)
    const at80T2 = arbitratePhase({
      policy,
      sample: makeSample({ pools: { "pool-alpha": { readyCount: 2, usedPercent: 80 } } }),
      ledger: makeLedger(),
      request: {
        id: "req-80-t2",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: makeUnits("T2"),
      },
    });
    expect(at80T2.grants).toHaveLength(0);
    expect(at80T2.held[0]?.reason).toBe("quota_t3_reserved");

    const at80T3 = arbitratePhase({
      policy,
      sample: makeSample({ pools: { "pool-alpha": { readyCount: 2, usedPercent: 80 } } }),
      ledger: makeLedger(),
      request: {
        id: "req-80-t3",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: makeUnits("T3"),
      },
    });
    expect(at80T3.grants).toHaveLength(2);

    // 95% block: even T3 is blocked with quota_blocked
    const at95T3 = arbitratePhase({
      policy,
      sample: makeSample({ pools: { "pool-alpha": { readyCount: 2, usedPercent: 95 } } }),
      ledger: makeLedger(),
      request: {
        id: "req-95-t3",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: makeUnits("T3"),
      },
    });
    expect(at95T3.grants).toHaveLength(0);
    expect(at95T3.held[0]?.reason).toBe("quota_blocked");
    expect(at95T3.held[0]?.reevaluationTrigger).toBe("on_quota_recovery");
  });
});

describe("capacity-arbiter · FIFO review priority, logical reservation & disjoint admission", () => {
  it("prevents continuous new workers from stealing the last slot from a waiting reviewer", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 1 });
    const sample = makeSample({
      bb: { globalLimit: 2, hostLimit: 2, globalUsed: 1, hostUsed: 1, quality: "ok" },
      pools: {
        "pool-alpha": { readyCount: 1, usedPercent: 10 },
        "pool-beta": { readyCount: 1, usedPercent: 10 },
      },
    });
    const ledger = makeLedger({
      leases: [
        {
          id: "lease-w1",
          runId: "run-1",
          unitId: "u1",
          phase: "worker",
          poolKey: "pool-alpha",
          lab: "lab-a",
          modelId: ROUTE_ALPHA_1.modelId,
        },
      ],
      tickets: [
        {
          id: "rev-1",
          seq: 10,
          phase: "review",
          runId: "run-1",
          tier: "T2",
          routes: [ROUTE_ALPHA_1, ROUTE_BETA_1],
          authorLabs: ["lab-a"],
          dualReview: false,
          units: [{ id: "rev-u1", runId: "run-1", tier: "T2" }],
        },
      ],
    });

    const workerRequest: ArbiterRequest = {
      id: "req-worker-continuous",
      runId: "run-2",
      phase: "worker",
      routes: [ROUTE_BETA_1],
      authorLabs: [],
      dualReview: false,
      units: [{ id: "w-new", runId: "run-2", tier: "T2", ownedPaths: ["src/new.ts"] }],
    };

    const result = arbitratePhase({ policy, sample, ledger, request: workerRequest });
    expect(result.grants).toHaveLength(0);
    expect(result.held).toHaveLength(1);
    expect(result.held[0]?.reason).toBe("review_priority_reserved");
    expect(result.held[0]?.blockedByTicketId).toBe("rev-1");
  });

  it("orders review tickets by persisted seq and tie-breaks by id", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 1 });
    const sample = makeSample({
      bb: { globalLimit: 1, hostLimit: 1, globalUsed: 0, hostUsed: 0, quality: "ok" },
      pools: { "pool-beta": { readyCount: 1, usedPercent: 10 } },
    });
    const olderTicket: ArbiterTicket = {
      id: "rev-a",
      seq: 5,
      phase: "review",
      runId: "run-a",
      tier: "T2",
      routes: [ROUTE_BETA_1],
      authorLabs: ["lab-a"],
      dualReview: false,
      units: [{ id: "u-a", tier: "T2" }],
    };
    const youngerSameSeq: ArbiterRequest = {
      id: "rev-b",
      seq: 5,
      phase: "review",
      runId: "run-b",
      tier: "T2",
      routes: [ROUTE_BETA_1],
      authorLabs: ["lab-a"],
      dualReview: false,
      units: [{ id: "u-b", tier: "T2" }],
    };

    // rev-b (seq 5, id "rev-b") must yield to rev-a (seq 5, id "rev-a")
    const resB = arbitratePhase({
      policy,
      sample,
      ledger: makeLedger({ tickets: [olderTicket] }),
      request: youngerSameSeq,
    });
    expect(resB.grants).toHaveLength(0);
    expect(resB.held[0]?.reason).toBe("review_priority_reserved");
    expect(resB.held[0]?.blockedByTicketId).toBe("rev-a");
    expect(resB.held[0]?.preservedSeniority).toBe(true);

    // rev-a itself is granted immediately
    const resA = arbitratePhase({
      policy,
      sample,
      ledger: makeLedger({ tickets: [olderTicket, youngerSameSeq] }),
      request: olderTicket,
    });
    expect(resA.grants).toHaveLength(1);
    expect(resA.grants[0]?.requestId).toBe("rev-a");
  });

  it("admits disjoint worker requests when they do not delay the FIFO review head", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 1 });
    const sample = makeSample({
      bb: { globalLimit: 4, hostLimit: 4, globalUsed: 0, hostUsed: 0, quality: "ok" },
      pools: {
        "pool-beta": { readyCount: 1, usedPercent: 10 },
        "pool-gamma": { readyCount: 1, usedPercent: 10 },
      },
    });
    const ledger = makeLedger({
      tickets: [
        {
          id: "rev-head",
          seq: 1,
          phase: "review",
          runId: "run-1",
          tier: "T2",
          routes: [ROUTE_BETA_1],
          authorLabs: ["lab-a"],
          dualReview: false,
          units: [{ id: "rev-u1", tier: "T2" }],
        },
      ],
    });

    // Disjoint worker on pool-gamma with plenty of BB (4 - 1 reserved = 3 >= 1) is admitted
    const disjointWorker = arbitratePhase({
      policy,
      sample,
      ledger,
      request: {
        id: "req-disjoint",
        runId: "run-2",
        phase: "worker",
        routes: [ROUTE_GAMMA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "w-gamma", runId: "run-2", tier: "T2", ownedPaths: ["src/gamma.ts"] }],
      },
    });
    expect(disjointWorker.grants).toHaveLength(1);
    expect(disjointWorker.grants[0]?.poolKey).toBe("pool-gamma");
  });

  it("enforces indivisible dualReview T3 pairs in distinct labs outside all authorLabs", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 1 });
    const baseSample = makeSample({
      bb: { globalLimit: 4, hostLimit: 4, globalUsed: 1, hostUsed: 1, quality: "ok" },
      pools: {
        "pool-alpha": { readyCount: 1, usedPercent: 10 },
        "pool-beta": { readyCount: 1, usedPercent: 10 },
        "pool-gamma": { readyCount: 1, usedPercent: 10 },
      },
    });

    const dualReq: ArbiterRequest = {
      id: "rev-t3-dual",
      seq: 1,
      phase: "review",
      runId: "run-t3",
      tier: "T3",
      routes: [ROUTE_ALPHA_1, ROUTE_BETA_1, ROUTE_GAMMA_1],
      authorLabs: ["lab-a"],
      dualReview: true,
      units: [{ id: "lot-t3", runId: "run-t3", tier: "T3" }],
    };

    // pool-gamma is currently busy with an active lease -> cannot form pair -> 0 grants (no partial!)
    const partialBlocked = arbitratePhase({
      policy,
      sample: baseSample,
      ledger: makeLedger({
        leases: [
          {
            id: "lease-g",
            runId: "run-other",
            unitId: "u-g",
            phase: "worker",
            poolKey: "pool-gamma",
            lab: "lab-c",
            modelId: ROUTE_GAMMA_1.modelId,
          },
        ],
      }),
      request: dualReq,
    });
    expect(partialBlocked.grants).toHaveLength(0);
    expect(partialBlocked.held[0]?.reason).toBe("dual_review_pair_unavailable");
    expect(partialBlocked.held[0]?.preservedSeniority).toBe(true);

    // While rev-t3-dual waits in ledger, a worker trying to take pool-beta is held by logical reservation!
    const workerStealAttempt = arbitratePhase({
      policy,
      sample: baseSample,
      ledger: makeLedger({
        leases: [
          {
            id: "lease-g",
            runId: "run-other",
            unitId: "u-g",
            phase: "worker",
            poolKey: "pool-gamma",
            lab: "lab-c",
            modelId: ROUTE_GAMMA_1.modelId,
          },
        ],
        tickets: [dualReq],
      }),
      request: {
        id: "req-steal-beta",
        runId: "run-w",
        phase: "worker",
        routes: [ROUTE_BETA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "w-beta", runId: "run-w", ownedPaths: ["src/beta.ts"] }],
      },
    });
    expect(workerStealAttempt.grants).toHaveLength(0);
    expect(workerStealAttempt.held[0]?.reason).toBe("review_priority_reserved");
    expect(workerStealAttempt.held[0]?.blockedByTicketId).toBe("rev-t3-dual");

    // Once pool-gamma frees up, both labs (lab-b + lab-c, both outside lab-a) are granted atomically
    const grantedDual = arbitratePhase({
      policy,
      sample: makeSample({
        bb: { globalLimit: 4, hostLimit: 4, globalUsed: 0, hostUsed: 0, quality: "ok" },
        pools: {
          "pool-alpha": { readyCount: 1, usedPercent: 10 },
          "pool-beta": { readyCount: 1, usedPercent: 10 },
          "pool-gamma": { readyCount: 1, usedPercent: 10 },
        },
      }),
      ledger: makeLedger(),
      request: dualReq,
    });
    expect(grantedDual.grants).toHaveLength(2);
    expect(new Set(grantedDual.grants.map((g) => g.lab))).toEqual(new Set(["lab-b", "lab-c"]));
    expect(grantedDual.grants.every((g) => g.lab !== "lab-a")).toBe(true);
  });

  it("parks tickets with no structural route without blocking others and preserves seniority on transient lab loss without claiming unavailable quota", () => {
    const policy = makePolicy({ slotsPerReadyAccount: 1 });

    // Structural park: all routes belong to authorLabs
    const structuralTicket: ArbiterTicket = {
      id: "rev-structural",
      seq: 1,
      phase: "review",
      runId: "run-s",
      tier: "T2",
      routes: [ROUTE_ALPHA_1],
      authorLabs: ["lab-a"],
      dualReview: false,
      units: [{ id: "u-s", tier: "T2" }],
    };

    const structuralRes = arbitratePhase({
      policy,
      sample: makeSample(),
      ledger: makeLedger({ tickets: [structuralTicket] }),
      request: structuralTicket,
    });
    expect(structuralRes.grants).toHaveLength(0);
    expect(structuralRes.held[0]?.reason).toBe("no_structural_route");
    expect(structuralRes.held[0]?.classification).toBe("structural");
    expect(structuralRes.held[0]?.reevaluationTrigger).toBe("on_route_or_cascade_change");

    // Transient lab loss: pool-beta has 0 ready accounts -> rev-loss preserves seniority,
    // does NOT claim unavailable quota, and does NOT block a worker on pool-alpha even with 1 BB slot left.
    const lossTicket: ArbiterTicket = {
      id: "rev-loss",
      seq: 2,
      phase: "review",
      runId: "run-l",
      tier: "T2",
      routes: [ROUTE_BETA_1],
      authorLabs: ["lab-a"],
      dualReview: false,
      units: [{ id: "u-l", tier: "T2" }],
    };

    const lossSample = makeSample({
      bb: { globalLimit: 1, hostLimit: 1, globalUsed: 0, hostUsed: 0, quality: "ok" },
      pools: {
        "pool-alpha": { readyCount: 1, usedPercent: 10 },
        "pool-beta": { readyCount: 0, usedPercent: 10 },
      },
    });

    const revLossRes = arbitratePhase({
      policy,
      sample: lossSample,
      ledger: makeLedger({ tickets: [structuralTicket, lossTicket] }),
      request: lossTicket,
    });
    expect(revLossRes.grants).toHaveLength(0);
    expect(revLossRes.held[0]?.reason).toBe("pool_no_ready_accounts");
    expect(revLossRes.held[0]?.classification).toBe("transient");
    expect(revLossRes.held[0]?.preservedSeniority).toBe(true);

    // Worker on healthy pool-alpha is NOT blocked by either structuralTicket or unavailable lossTicket
    const workerRes = arbitratePhase({
      policy,
      sample: lossSample,
      ledger: makeLedger({ tickets: [structuralTicket, lossTicket] }),
      request: {
        id: "req-w-healthy",
        runId: "run-w",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "w-1", runId: "run-w", ownedPaths: ["src/ok.ts"] }],
      },
    });
    expect(workerRes.grants).toHaveLength(1);
    expect(workerRes.grants[0]?.poolKey).toBe("pool-alpha");
  });
});

describe("capacity-arbiter · constraints, rework, cancellation, modes & purity", () => {
  it("enforces BB global/host limits, maxWorkers, maxRuns, pesado by class, and exclusive ownedPaths", () => {
    const policy = makePolicy({ maxRuns: 1, maxWorkers: 2, slotsPerReadyAccount: 4 });

    // Host BB exhausted (hostLimit 1 < globalLimit 10)
    const bbHost = arbitratePhase({
      policy,
      sample: makeSample({
        bb: { globalLimit: 10, hostLimit: 1, globalUsed: 1, hostUsed: 1, quality: "ok" },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-bb",
        runId: "run-1",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u1", runId: "run-1", ownedPaths: ["src/a.ts"] }],
      },
    });
    expect(bbHost.grants).toHaveLength(0);
    expect(bbHost.held[0]?.reason).toBe("bb_host_exhausted");

    // maxRuns reached for a brand-new runId while run-1 is active
    const maxRunsRes = arbitratePhase({
      policy,
      sample: makeSample(),
      ledger: makeLedger({
        leases: [
          {
            id: "l1",
            runId: "run-1",
            unitId: "u-active",
            phase: "worker",
            poolKey: "pool-alpha",
            lab: "lab-a",
            modelId: ROUTE_ALPHA_1.modelId,
            ownedPaths: ["src/existing.ts"],
          },
        ],
      }),
      request: {
        id: "req-r2",
        runId: "run-2",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u-new-run", runId: "run-2", ownedPaths: ["src/other.ts"] }],
      },
    });
    expect(maxRunsRes.grants).toHaveLength(0);
    expect(maxRunsRes.held[0]?.reason).toBe("max_runs_reached");

    // Pesado by class (light exhausted, normal still available) + exclusive ownedPaths conflict
    const pesadoAndPath = arbitratePhase({
      policy: makePolicy({ maxRuns: 4, maxWorkers: 8, slotsPerReadyAccount: 4 }),
      sample: makeSample({
        pesado: {
          normal: { limit: 9, used: 0 },
          light: { limit: 2, used: 2 },
        },
      }),
      ledger: makeLedger({
        leases: [
          {
            id: "l-path",
            runId: "run-1",
            unitId: "u-path",
            phase: "worker",
            poolKey: "pool-alpha",
            lab: "lab-a",
            modelId: ROUTE_ALPHA_1.modelId,
            ownedPaths: ["src/shared/**"],
          },
        ],
      }),
      request: {
        id: "req-pp",
        runId: "run-2",
        phase: "worker",
        routes: [ROUTE_BETA_1],
        authorLabs: [],
        dualReview: false,
        units: [
          { id: "u-light", runId: "run-2", pesadoClass: "light", ownedPaths: ["src/ok1.ts"] },
          { id: "u-conflict", runId: "run-2", pesadoClass: "normal", ownedPaths: ["src/shared/file.ts"] },
          { id: "u-ok", runId: "run-2", pesadoClass: "normal", ownedPaths: ["src/ok2.ts"] },
          { id: "u-dup-in-req", runId: "run-2", pesadoClass: "normal", ownedPaths: ["src/ok2.ts"] },
        ],
      },
    });
    expect(pesadoAndPath.grants.map((g) => g.unitId)).toEqual(["u-ok"]);
    expect(pesadoAndPath.held.map((h) => [h.unitId, h.reason])).toEqual([
      ["u-light", "pesado_limit_reached"],
      ["u-conflict", "path_conflict"],
      ["u-dup-in-req", "path_conflict"],
    ]);
  });

  it("allows rework continuations and active reviews under paused/draining, blocks new workers, and honors cancellations", () => {
    const sample = makeSample();

    for (const mode of ["paused", "draining"] as const) {
      const policy = makePolicy({ mode });
      const expectedReason = mode === "paused" ? "policy_paused" : "policy_draining";

      const workerBlocked = arbitratePhase({
        policy,
        sample,
        ledger: makeLedger(),
        request: {
          id: "req-w",
          runId: "run-1",
          phase: "worker",
          routes: [ROUTE_ALPHA_1],
          authorLabs: [],
          dualReview: false,
          units: [{ id: "u1", ownedPaths: ["src/a.ts"] }],
        },
      });
      expect(workerBlocked.grants).toHaveLength(0);
      expect(workerBlocked.held[0]?.reason).toBe(expectedReason);

      // Rework continuation proceeds safely
      const reworkContinuation = arbitratePhase({
        policy,
        sample,
        ledger: makeLedger(),
        request: {
          id: "req-rework",
          runId: "run-1",
          phase: "continuation",
          reworkRound: 1,
          routes: [ROUTE_ALPHA_1],
          authorLabs: [],
          dualReview: false,
          units: [{ id: "u1-rw", ownedPaths: ["src/a.ts"] }],
        },
      });
      expect(reworkContinuation.grants).toHaveLength(1);

      // Post-rework review excludes ALL author labs (original + rework author)
      const postReworkReview = arbitratePhase({
        policy,
        sample,
        ledger: makeLedger(),
        request: {
          id: "rev-rework",
          runId: "run-1",
          phase: "review",
          reworkRound: 1,
          routes: [ROUTE_ALPHA_1, ROUTE_BETA_1, ROUTE_GAMMA_1],
          authorLabs: ["lab-a", "lab-b"],
          dualReview: false,
          units: [{ id: "lot-rw" }],
        },
      });
      expect(postReworkReview.grants).toHaveLength(1);
      expect(postReworkReview.grants[0]?.lab).toBe("lab-c");
    }

    // Cancelled ticket and expired/cancelled leases do not block
    const cancelledLedger = makeLedger({
      leases: [
        {
          id: "l-expired",
          runId: "run-old",
          unitId: "u-old",
          phase: "worker",
          poolKey: "pool-alpha",
          lab: "lab-a",
          modelId: ROUTE_ALPHA_1.modelId,
          expiresAtMs: 999_999,
          ownedPaths: ["src/a.ts"],
        },
        {
          id: "l-cancelled",
          runId: "run-old2",
          unitId: "u-old2",
          phase: "worker",
          poolKey: "pool-alpha",
          lab: "lab-a",
          modelId: ROUTE_ALPHA_1.modelId,
          cancelled: true,
          ownedPaths: ["src/a.ts"],
        },
      ],
      tickets: [
        {
          id: "rev-cancelled",
          seq: 1,
          phase: "review",
          status: "cancelled",
          routes: [ROUTE_ALPHA_1],
          authorLabs: [],
          dualReview: false,
          units: [{ id: "u-c" }],
        },
      ],
    });
    const afterCancel = arbitratePhase({
      policy: makePolicy({ slotsPerReadyAccount: 1 }),
      sample: makeSample({
        bb: { globalLimit: 1, hostLimit: 1, globalUsed: 0, hostUsed: 0, quality: "ok" },
        pools: { "pool-alpha": { readyCount: 1, usedPercent: 10 } },
      }),
      ledger: cancelledLedger,
      request: {
        id: "req-after-cancel",
        runId: "run-fresh",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u-fresh", ownedPaths: ["src/a.ts"] }],
      },
    });
    expect(afterCancel.grants).toHaveLength(1);
  });

  it("never holds a worker waiting for a future reviewer, fails closed on unknown critical BB telemetry, and is pure", () => {
    // Only lab-a exists (no cross-lab reviewer possible yet) -> worker MUST NOT be held waiting for a reviewer
    const singleLabInput = deepFreeze({
      policy: makePolicy({ slotsPerReadyAccount: 1 }),
      sample: makeSample({
        pools: { "pool-alpha": { readyCount: 1, usedPercent: 10 } },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-no-rev-wait",
        runId: "run-1",
        phase: "worker" as const,
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u1", ownedPaths: ["src/solo.ts"] }],
      },
    });
    const r1 = arbitratePhase(singleLabInput);
    const r2 = arbitratePhase(singleLabInput);
    expect(r1).toEqual(r2);
    expect(r1.grants).toHaveLength(1);

    // Unknown critical BB telemetry -> fail-closed
    const unknownBb = arbitratePhase({
      policy: makePolicy(),
      sample: makeSample({
        bb: { globalLimit: 22, hostLimit: 22, globalUsed: 0, hostUsed: 0, quality: "unknown" },
      }),
      ledger: makeLedger(),
      request: {
        id: "req-unk-bb",
        phase: "worker",
        routes: [ROUTE_ALPHA_1],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u1", ownedPaths: ["src/a.ts"] }],
      },
    });
    expect(unknownBb.grants).toHaveLength(0);
    expect(unknownBb.held[0]?.reason).toBe("capacity_unknown");
  });
});

describe("capacity-arbiter · 100-transition adversarial simulation (fake clock)", () => {
  it("guarantees zero starvation for simple and dual reviews under continuous worker pressure, lab loss, rework, and cancellation", () => {
    const policy = makePolicy({
      maxRuns: 8,
      maxWorkers: 8,
      slotsPerReadyAccount: 1,
      quotaGuard: { throttlePct: 60, t3ReservePct: 80, blockPct: 95 },
    });

    let clockMs = 10_000;
    let epoch = 1;
    let nextSeq = 1;
    let leases: ArbiterLease[] = [];
    let tickets: ArbiterTicket[] = [];

    const grantedReviews = new Map<string, number>(); // ticketId -> grantedTick
    const enqueuedReviews = new Map<string, number>(); // ticketId -> enqueuedTick
    const cancelledReviews = new Set<string>();
    let totalWorkerGrants = 0;
    let totalReworkContinuations = 0;

    const allRoutes = [ROUTE_ALPHA_1, ROUTE_BETA_1, ROUTE_GAMMA_1];

    for (let tick = 1; tick <= 100; tick++) {
      clockMs += 1_000;

      // 1. Expire completed leases on the fake clock
      leases = leases.filter((l) => (l.expiresAtMs ?? Number.POSITIVE_INFINITY) > clockMs && !l.cancelled);

      // 2. Simulate transient lab-c outage (ticks 20..29) and recovery at tick 30
      const labCReady = tick >= 20 && tick <= 29 ? 0 : 1;
      // Simulate transient quota spike on pool-beta (ticks 45..49 at 96%) and recovery at tick 50
      const betaUsedPct = tick >= 45 && tick <= 49 ? 96 : 20;

      const sample: ArbiterSample = {
        observedAtMs: clockMs,
        bb: {
          globalLimit: 3,
          hostLimit: 3,
          globalUsed: leases.reduce((sum, l) => sum + (l.bbSlots ?? 1), 0),
          hostUsed: leases.reduce((sum, l) => sum + (l.bbSlots ?? 1), 0),
          quality: "ok",
        },
        pools: {
          "pool-alpha": { readyCount: 1, usedPercent: 20 },
          "pool-beta": { readyCount: 1, usedPercent: betaUsedPct },
          "pool-gamma": { readyCount: labCReady, usedPercent: 20 },
        },
        pesado: {
          normal: { limit: 9, used: 0 },
          light: { limit: 2, used: 0 },
        },
      };

      // 3. Enqueue periodic review tickets (simple & dual T3), rework continuations, and cancellations
      if (tick === 5 || tick === 15 || tick === 35 || tick === 60 || tick === 75) {
        const id = `rev-simple-${tick}`;
        const ticket: ArbiterTicket = {
          id,
          seq: nextSeq++,
          phase: "review",
          runId: `run-rev-${tick}`,
          tier: "T2",
          routes: allRoutes,
          authorLabs: ["lab-a"],
          dualReview: false,
          units: [{ id: `u-${id}`, runId: `run-rev-${tick}`, tier: "T2" }],
        };
        tickets.push(ticket);
        enqueuedReviews.set(id, tick);
      }

      if (tick === 21 || tick === 31 || tick === 68) {
        const id = `rev-dual-${tick}`;
        const ticket: ArbiterTicket = {
          id,
          seq: nextSeq++,
          phase: "review",
          runId: `run-dual-${tick}`,
          tier: "T3",
          routes: allRoutes,
          authorLabs: ["lab-a"],
          dualReview: true,
          units: [{ id: `u-${id}`, runId: `run-dual-${tick}`, tier: "T3" }],
        };
        tickets.push(ticket);
        enqueuedReviews.set(id, tick);
      }

      // Cancel rev-simple-35 at tick 36 to verify cancellation handling
      if (tick === 36) {
        const target = tickets.find((t) => t.id === "rev-simple-35");
        if (target && !grantedReviews.has(target.id)) {
          target.status = "cancelled";
          cancelledReviews.add(target.id);
        }
      }

      // Rework continuation retries starting at tick 55 until granted
      if (tick >= 55 && totalReworkContinuations === 0) {
        const currentBbUsed = leases.reduce((sum, l) => sum + (l.bbSlots ?? 1), 0);
        const reworkDecision = arbitratePhase({
          policy,
          sample: {
            ...sample,
            bb: { ...sample.bb, globalUsed: currentBbUsed, hostUsed: currentBbUsed },
          },
          ledger: { epoch, leases, tickets, claims: [] },
          request: {
            id: "rework-55",
            runId: "run-rework-55",
            phase: "continuation",
            reworkRound: 1,
            routes: [ROUTE_ALPHA_1],
            authorLabs: [],
            dualReview: false,
            units: [{ id: "u-rw-55", runId: "run-rework-55", ownedPaths: ["src/rw-55.ts"] }],
          },
        });
        if (reworkDecision.grants.length > 0) {
          totalReworkContinuations += 1;
          for (const g of reworkDecision.grants) {
            leases.push({
              id: `lease-${tick}-${g.unitId}`,
              runId: g.runId ?? `run-${tick}`,
              unitId: g.unitId,
              phase: g.phase,
              poolKey: g.poolKey,
              lab: g.lab,
              modelId: g.modelId,
              bbSlots: g.bbSlots,
              ownedPaths: g.ownedPaths,
              expiresAtMs: clockMs + 2_000,
            });
          }
          epoch += 1;
        }
      }

      // 4. Try to advance pending review tickets in FIFO order
      const activeTickets = tickets
        .filter((t) => t.status !== "cancelled" && !grantedReviews.has(t.id))
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

      for (const ticket of activeTickets) {
        const currentBbUsed = leases.reduce((sum, l) => sum + (l.bbSlots ?? 1), 0);
        const revDecision = arbitratePhase({
          policy,
          sample: {
            ...sample,
            bb: { ...sample.bb, globalUsed: currentBbUsed, hostUsed: currentBbUsed },
          },
          ledger: { epoch, leases, tickets, claims: [] },
          request: ticket,
        });

        if (revDecision.grants.length > 0) {
          // Verify dualReview atomicity & cross-lab invariant
          if (ticket.dualReview) {
            expect(revDecision.grants).toHaveLength(2);
            expect(revDecision.grants[0]?.lab).not.toBe(revDecision.grants[1]?.lab);
          } else {
            expect(revDecision.grants).toHaveLength(1);
          }
          expect(revDecision.grants.every((g) => !ticket.authorLabs.includes(g.lab))).toBe(true);

          grantedReviews.set(ticket.id, tick);
          tickets = tickets.filter((t) => t.id !== ticket.id);
          for (const g of revDecision.grants) {
            leases.push({
              id: `lease-${tick}-${ticket.id}-${g.slotIndex}`,
              runId: g.runId ?? ticket.id,
              unitId: g.unitId,
              phase: "review",
              poolKey: g.poolKey,
              lab: g.lab,
              modelId: g.modelId,
              bbSlots: g.bbSlots,
              expiresAtMs: clockMs + 2_000,
            });
          }
          epoch += 1;
        }
      }

      // 5. Adversarial continuous worker arrival on EVERY tick trying to fill all slots
      const postReviewBbUsed = leases.reduce((sum, l) => sum + (l.bbSlots ?? 1), 0);
      const workerDecision = arbitratePhase({
        policy,
        sample: {
          ...sample,
          bb: { ...sample.bb, globalUsed: postReviewBbUsed, hostUsed: postReviewBbUsed },
        },
        ledger: { epoch, leases, tickets, claims: [] },
        request: {
          id: `req-adv-worker-${tick}`,
          runId: `run-w-${tick}`,
          phase: "worker",
          routes: allRoutes,
          authorLabs: [],
          dualReview: false,
          units: [
            { id: `w-${tick}-1`, runId: `run-w-${tick}`, tier: "T2", ownedPaths: [`src/w-${tick}-1.ts`] },
            { id: `w-${tick}-2`, runId: `run-w-${tick}`, tier: "T2", ownedPaths: [`src/w-${tick}-2.ts`] },
          ],
        },
      });

      for (const g of workerDecision.grants) {
        totalWorkerGrants += 1;
        leases.push({
          id: `lease-${tick}-${g.unitId}`,
          runId: g.runId ?? `run-w-${tick}`,
          unitId: g.unitId,
          phase: "worker",
          poolKey: g.poolKey,
          lab: g.lab,
          modelId: g.modelId,
          bbSlots: g.bbSlots,
          ownedPaths: g.ownedPaths,
          expiresAtMs: clockMs + 2_000,
        });
      }
      if (workerDecision.grants.length > 0) epoch += 1;

      // Global safety invariant at every single transition: never exceed BB limit (3) or per-pool limit (1)
      const totalBbActive = leases.reduce((sum, l) => sum + (l.bbSlots ?? 1), 0);
      expect(totalBbActive).toBeLessThanOrEqual(3);
      for (const poolKey of ["pool-alpha", "pool-beta", "pool-gamma"]) {
        const poolActive = leases.filter((l) => l.poolKey === poolKey).length;
        expect(poolActive).toBeLessThanOrEqual(1);
      }
    }

    // Every non-cancelled review (both simple and dual T3) MUST have been granted (zero starvation!)
    for (const [ticketId] of enqueuedReviews) {
      if (cancelledReviews.has(ticketId)) continue;
      expect(grantedReviews.has(ticketId)).toBe(true);
    }

    // rev-dual-21 waited through transient lab-c outage (ticks 20..29) and preserved seniority over rev-dual-31
    expect(grantedReviews.get("rev-dual-21")).toBeGreaterThanOrEqual(30);
    expect(grantedReviews.get("rev-dual-21")!).toBeLessThanOrEqual(grantedReviews.get("rev-dual-31")!);

    // Disjoint workers and rework continuations also made real progress
    expect(totalWorkerGrants).toBeGreaterThan(20);
    expect(totalReworkContinuations).toBe(1);
  });
});
