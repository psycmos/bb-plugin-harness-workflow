import { describe, expect, it } from "vitest";
import { classifyLotRisk, evaluateWindowDecision, isInBlackoutWindow, type RiskPolicy, type WindowPolicy, type WindowLot } from "../src/release-train/window";
import { planNextBisectionStep, type BisectLot, type BisectPolicy } from "../src/release-train/bisect";

const risk: RiskPolicy = {
  testsOnlyFastTrack: true, migrationIsolation: "solo", t3Policy: "propose-solo", urgentBypass: true,
  pathClassifiers: { testsOnly: ["^tests/", "\\.test\\.ts$"], migrations: ["^db/migrations/"], criticalPaths: ["^core/security/"] },
};
const win: WindowPolicy = {
  minLots: 2, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 90, dispatchOnRepoIdle: false,
  maxFilesPerTrain: 100, maxDiffLinesPerTrain: 1000, alertAfterPendingLots: 2, alertAfterMinutes: 30,
};
const MIN = 60_000;
const lot = (id: string, paths: string[], sealedAtMs = 0, extra: Partial<WindowLot> = {}): WindowLot =>
  ({ id, ownedPaths: paths, sealedAtMs, files: 1, lines: 10, ...extra });
const decide = (pendingLots: WindowLot[], nowMs: number, activeRepoRuns = 1, policy = win, riskPolicy = risk) =>
  evaluateWindowDecision({ pendingLots, policy, riskPolicy, activeRepoRuns, nowMs });

describe("classifyLotRisk", () => {
  it("treats classifiers as regex, not glob (factory-style patterns)", () => {
    const f = { ...risk, pathClassifiers: { testsOnly: ["(^|/)tests?/", "\\.(test|spec)\\.[jt]sx?$"], migrations: ["(^|/)migrations?/.*\\.sql$"], criticalPaths: ["(^|/)(auth|security)/"] } };
    expect(classifyLotRisk(lot("a", ["pkg/tests/x.ts", "a.spec.tsx"]), f)).toEqual(["tests-only"]);
    expect(classifyLotRisk(lot("a", ["drizzle/migrations/001.sql"]), f)).toContain("migration");
    expect(classifyLotRisk(lot("a", ["src/auth/k.ts"]), f)).toContain("t3-critical");
    expect(classifyLotRisk(lot("a", ["src/x.ts"]), { ...f, pathClassifiers: { ...f.pathClassifiers, testsOnly: ["("] } })).toEqual(["code-only"]);
  });
  it("classifies by editable path classifiers", () => {
    expect(classifyLotRisk(lot("a", ["tests/x.test.ts"]), risk)).toEqual(["tests-only"]);
    expect(classifyLotRisk(lot("a", ["db/migrations/001.sql"]), risk)).toContain("migration");
    expect(classifyLotRisk(lot("a", ["core/security/k.ts"]), risk)).toContain("t3-critical");
    expect(classifyLotRisk(lot("a", ["src/a.ts", "tests/a.test.ts"]), risk)).toEqual(["code-only"]);
    expect(classifyLotRisk(lot("a", ["src/a.ts"], 0, { urgent: true }), risk)).toContain("urgent");
  });
  it("uses only the policy lists (no built-in patterns)", () => {
    const empty = { ...risk, pathClassifiers: { testsOnly: [], migrations: [], criticalPaths: [] } };
    expect(classifyLotRisk(lot("a", ["tests/x.test.ts"]), empty)).toEqual(["code-only"]);
  });
});

describe("isInBlackoutWindow", () => {
  const windows = [{ id: "night", appliesToClasses: ["migration"], minutesUtc: [[22 * 60, 2 * 60]] as Array<[number, number]> }];
  it("matches declarative windows per class, including wrap-around", () => {
    expect(isInBlackoutWindow(new Date("2026-01-01T23:00:00Z"), ["migration"], windows)).toBe(true);
    expect(isInBlackoutWindow(new Date("2026-01-01T01:59:00Z"), ["migration"], windows)).toBe(true);
    expect(isInBlackoutWindow(new Date("2026-01-01T02:00:00Z"), ["migration"], windows)).toBe(false);
    expect(isInBlackoutWindow(new Date("2026-01-01T23:00:00Z"), ["code-only"], windows)).toBe(false);
  });
});

describe("blackout boundaries (nocturnal)", () => {
  const w = (r: Array<[number, number]>) => [{ id: "n", appliesToClasses: ["migration"], minutesUtc: r }];
  const at = (hm: string, r: Array<[number, number]>) => isInBlackoutWindow(new Date(`2026-01-01T${hm}:00Z`), ["migration"], w(r));
  it("handles [1380,120], [1380,0] and [0,1440]", () => {
    expect(at("23:30", [[1380, 120]])).toBe(true);
    expect(at("00:30", [[1380, 120]])).toBe(true);
    expect(at("02:00", [[1380, 120]])).toBe(false);
    expect(at("23:30", [[1380, 0]])).toBe(true);
    expect(at("00:00", [[1380, 0]])).toBe(false);
    expect(at("13:17", [[0, 1440]])).toBe(true);
  });
});

describe("evaluateWindowDecision", () => {
  it("never returns a past wake time while collecting (quiescence already elapsed)", () => {
    const d = decide([lot("a", ["src/a.ts"], 0)], 120_000, 1);
    expect(d).toMatchObject({ action: "wait", reason: "collecting", nextWakeAtMs: 10 * MIN });
    expect(d.nextWakeAtMs as number).toBeGreaterThan(120_000);
  });
  it("urgent bypass dispatches the urgent lot alone", () => {
    const d = decide([lot("a", ["src/a.ts"]), lot("u", ["src/u.ts"], 5, { urgent: true })], 10);
    expect(d).toMatchObject({ action: "dispatch", reason: "urgent-bypass" });
    expect(d.batch.map((l) => l.id)).toEqual(["u"]);
  });
  it("tests-only lots fast-track without waiting for code lots", () => {
    const d = decide([lot("c", ["src/a.ts"]), lot("t", ["tests/a.test.ts"])], 1);
    expect(d.action).toBe("dispatch");
    expect(d.reason).toBe("tests-only-fast-track");
    expect(d.batch.map((l) => l.id)).toEqual(["t"]);
  });
  it("migrations and t3 lots are isolated with N=1, never mixed with code", () => {
    const d = decide([lot("c1", ["src/a.ts"], 0), lot("m", ["db/migrations/1.sql"], 1), lot("c2", ["src/b.ts"], 2)], 3);
    expect(d).toMatchObject({ action: "dispatch", reason: "risk-isolation" });
    expect(d.batch.map((l) => l.id)).toEqual(["m"]);
    const t = decide([lot("k", ["core/security/k.ts"]), lot("c", ["src/a.ts"])], 3);
    expect(t.batch.map((l) => l.id)).toEqual(["k"]);
  });
  it("groupable-with-approval t3 policy lets t3 lots batch as code", () => {
    const d = decide([lot("k", ["core/security/k.ts"]), lot("c", ["src/a.ts"])], 3, 1, win, { ...risk, t3Policy: "groupable-with-approval" });
    expect(d.action).toBe("wait");
  });
  it("closes the code window at maxLots", () => {
    const lots = [0, 1, 2, 3, 4].map((i) => lot(`l${i}`, [`src/${i}.ts`], i));
    const d = decide(lots, 10);
    expect(d).toMatchObject({ action: "dispatch", reason: "max-lots" });
    expect(d.batch.map((l) => l.id)).toEqual(["l0", "l1", "l2", "l3"]);
  });
  it("closes on file or line ceilings", () => {
    const d = decide([lot("a", ["src/a.ts"], 0, { lines: 600 }), lot("b", ["src/b.ts"], 1, { lines: 600 })], 2);
    expect(d).toMatchObject({ action: "dispatch", reason: "size-ceiling" });
  });
  it("closes when repo is idle and dispatchOnRepoIdle, or minLots reached", () => {
    const one = [lot("a", ["src/a.ts"], 0)];
    expect(decide(one, 1, 0, { ...win, dispatchOnRepoIdle: true }).reason).toBe("repo-idle");
    expect(decide(one, 1, 0).action).toBe("wait");
    const two = [...one, lot("b", ["src/b.ts"], 1)];
    expect(decide(two, 2, 0).reason).toBe("repo-idle");
    expect(decide(two, 2, 1).action).toBe("wait");
  });
  it("closes at maxWait; otherwise waits until quiescence/maxWait whichever is first", () => {
    const one = [lot("a", ["src/a.ts"], 0)];
    expect(decide(one, 10 * MIN).reason).toBe("max-wait");
    const w = decide(one, 1000);
    expect(w).toMatchObject({ action: "wait", nextWakeAtMs: 90_000 });
    const late = decide([lot("a", ["src/a.ts"], 0), lot("b", ["src/b.ts"], 9.9 * MIN)], 9.9 * MIN + 1);
    expect(late).toMatchObject({ action: "wait", nextWakeAtMs: 10 * MIN });
  });
  it("closes on quiescence once minLots are pending", () => {
    const two = [lot("a", ["src/a.ts"], 0), lot("b", ["src/b.ts"], 1000)];
    expect(decide(two, 1000 + 90_000).reason).toBe("quiescence");
    expect(decide(two, 1000 + 89_000).action).toBe("wait");
  });
  it("blackout postpones non-urgent batches", () => {
    const blackoutWindows = [{ id: "b", appliesToClasses: ["code-only"], minutesUtc: [[0, 24 * 60]] as Array<[number, number]> }];
    const lots = [0, 1, 2, 3].map((i) => lot(`l${i}`, [`src/${i}.ts`], i));
    const d = evaluateWindowDecision({ pendingLots: lots, policy: win, riskPolicy: risk, activeRepoRuns: 0, nowMs: Date.UTC(2026, 0, 1, 12), blackoutWindows });
    expect(d).toMatchObject({ action: "wait", reason: "blackout" });
  });
  it("raises local-truth alert by count or age", () => {
    expect(decide([lot("a", ["src/a.ts"]), lot("b", ["src/b.ts"])], 1).localTruthAlert).toBe(false);
    expect(decide([lot("a", ["src/a.ts"]), lot("b", ["src/b.ts"]), lot("c", ["src/c.ts"])], 1).localTruthAlert).toBe(true);
    expect(decide([lot("a", ["src/a.ts"])], 30 * MIN).localTruthAlert).toBe(true);
    expect(decide([], 5)).toMatchObject({ action: "wait", localTruthAlert: false });
  });
});

const bp: BisectPolicy = { speculativeCulpritEviction: true, maxDepth: 3, maxVerifyAttemptsPerTrain: 6 };
const lots8: BisectLot[] = Array.from({ length: 8 }, (_, i) => ({ id: `L${i}`, ownedPaths: [`src/m${i}/`, `src/f${i}.ts`] }));
const fresh = { attempts: 0, depth: 0, triedSuspects: [] as string[], bothHalvesPassed: false };

describe("planNextBisectionStep", () => {
  it("never bisects external failures", () => {
    expect(planNextBisectionStep({ activeLots: lots8, failureKind: "external", failingFiles: ["src/f1.ts"], history: fresh, policy: bp }))
      .toEqual({ action: "park-external", culpritLotIds: [] });
  });
  it("confirms a single remaining lot as culprit", () => {
    expect(planNextBisectionStep({ activeLots: [lots8[3]], failureKind: "internal", failingFiles: [], history: fresh, policy: bp }))
      .toMatchObject({ action: "evict-culprit", culpritLotId: "L3" });
  });
  it("O(1): single verification evicts the culprit located by failing files", () => {
    const step = planNextBisectionStep({ activeLots: lots8, failureKind: "internal", failingFiles: ["src/m5/x.ts", "src/f5.ts"], history: fresh, policy: bp });
    expect(step).toMatchObject({ action: "test-subset", suspectedCulprit: "L5", strategy: "speculative-o1" });
    if (step.action !== "test-subset") throw new Error("unreachable");
    expect(step.subset.map((l) => l.id)).toEqual(["L0", "L1", "L2", "L3", "L4", "L6", "L7"]);
  });
  it("falls back to binary split when files map to several lots or suspect already tried", () => {
    for (const [files, tried] of [[["src/f1.ts", "src/f2.ts"], []], [["src/f5.ts"], ["L5"]], [[], []]] as const) {
      const s = planNextBisectionStep({ activeLots: lots8, failureKind: "internal", failingFiles: [...files], history: { ...fresh, triedSuspects: [...tried] }, policy: bp });
      expect(s.action).toBe("test-subset");
      if (s.action !== "test-subset") throw new Error("unreachable");
      expect(s.strategy).toBe("binary-split");
      expect(s.subset.map((l) => l.id)).toEqual(["L0", "L1", "L2", "L3"]);
    }
  });
  it("disabling speculative eviction forces binary split", () => {
    const s = planNextBisectionStep({ activeLots: lots8, failureKind: "internal", failingFiles: ["src/f5.ts"], history: fresh, policy: { ...bp, speculativeCulpritEviction: false } });
    expect(s).toMatchObject({ action: "test-subset", strategy: "binary-split" });
  });
  it("after the left half passes, promotes it and recomposes the remainder", () => {
    const s = planNextBisectionStep({ activeLots: lots8, failureKind: "internal", failingFiles: [], history: { ...fresh, leftPassed: true }, policy: bp });
    expect(s.action).toBe("promote-and-recompose-remainder");
    if (s.action !== "promote-and-recompose-remainder") throw new Error("unreachable");
    expect(s.promote.map((l) => l.id)).toEqual(["L0", "L1", "L2", "L3"]);
    expect(s.recompose.map((l) => l.id)).toEqual(["L4", "L5", "L6", "L7"]);
  });
  it("parks on budget, depth or when both halves pass (semantic collision/flaky)", () => {
    const base = { activeLots: lots8, failureKind: "internal" as const, failingFiles: [], policy: bp };
    for (const history of [{ ...fresh, depth: 3 }, { ...fresh, attempts: 6 }, { ...fresh, bothHalvesPassed: true }]) {
      expect(planNextBisectionStep({ ...base, history }).action).toBe("park-flaky-or-budget");
    }
  });
  it("simulates 8 lots, culprit L6: O(1) path needs one subset run", () => {
    let active = lots8; let runs = 0; let step = planNextBisectionStep({ activeLots: active, failureKind: "internal", failingFiles: ["src/f6.ts"], history: fresh, policy: bp });
    while (step.action === "test-subset") {
      runs++; active = step.subset;
      step = planNextBisectionStep({ activeLots: active, failureKind: "internal", failingFiles: [], history: { ...fresh, attempts: runs }, policy: bp });
      if (step.action === "test-subset") break;
    }
    expect(runs).toBe(1);
    expect(active.map((l) => l.id)).not.toContain("L6");
  });
  it("simulates binary split with culprit L6 converging within the depth budget", () => {
    const culprit = "L6"; let active = lots8; let promoted: string[] = []; let depth = 0; let attempts = 0;
    const policy = { ...bp, speculativeCulpritEviction: false, maxDepth: 5, maxVerifyAttemptsPerTrain: 12 };
    for (let guard = 0; guard < 10; guard++) {
      const s = planNextBisectionStep({ activeLots: active, failureKind: "internal", failingFiles: [], history: { ...fresh, depth, attempts }, policy });
      if (s.action === "evict-culprit") { expect(s.culpritLotId).toBe(culprit); break; }
      if (s.action !== "test-subset") throw new Error(`unexpected ${s.action}`);
      attempts++;
      const leftHasCulprit = s.subset.some((l) => l.id === culprit);
      if (leftHasCulprit) { active = s.subset; depth++; continue; }
      const p = planNextBisectionStep({ activeLots: active, failureKind: "internal", failingFiles: [], history: { ...fresh, depth, attempts, leftPassed: true }, policy });
      if (p.action !== "promote-and-recompose-remainder") throw new Error("expected promote");
      promoted = promoted.concat(p.promote.map((l) => l.id)); active = p.recompose; depth++;
    }
    expect(promoted).toEqual(["L0", "L1", "L2", "L3", "L4", "L5"]);
    expect(active.map((l) => l.id)).toEqual(["L6"]);
  });
});
