// Pure, deterministic bisection planner: speculative O(1) culprit eviction + Bors-style binary split.
import { matchesGlob } from "./window";

export interface BisectLot { id: string; ownedPaths: string[] }

export interface BisectPolicy {
  speculativeCulpritEviction: boolean;
  maxDepth: number;
  maxVerifyAttemptsPerTrain: number;
}

export interface BisectHistory {
  attempts: number;
  depth: number;
  triedSuspects: string[];
  /** The left half verified green in isolation: promote it and recompose the remainder. */
  leftPassed?: boolean;
  /** Both halves passed in isolation (semantic collision or flaky): stop bisecting. */
  bothHalvesPassed?: boolean;
}

export type BisectStep =
  | { action: "park-external"; culpritLotIds: [] }
  | { action: "evict-culprit"; culpritLotId: string }
  | { action: "test-subset"; subset: BisectLot[]; suspectedCulprit: string | null; strategy: "speculative-o1" | "binary-split" }
  | { action: "promote-and-recompose-remainder"; promote: BisectLot[]; recompose: BisectLot[] }
  | { action: "park-flaky-or-budget"; reason: string };

const owns = (lot: BisectLot, file: string) => lot.ownedPaths.some((p) => p === file || matchesGlob(p, file));

export function planNextBisectionStep(input: {
  activeLots: BisectLot[];
  failureKind: "external" | "internal";
  failingFiles: string[];
  history: BisectHistory;
  policy: BisectPolicy;
}): BisectStep {
  const { activeLots, failureKind, failingFiles, history, policy } = input;
  if (failureKind === "external") return { action: "park-external", culpritLotIds: [] };
  if (activeLots.length === 0) return { action: "park-flaky-or-budget", reason: "no-active-lots" };
  if (activeLots.length === 1) return { action: "evict-culprit", culpritLotId: activeLots[0].id };
  if (history.bothHalvesPassed) return { action: "park-flaky-or-budget", reason: "halves-pass-in-isolation" };
  if (history.depth >= policy.maxDepth) return { action: "park-flaky-or-budget", reason: "max-depth" };
  if (history.attempts >= policy.maxVerifyAttemptsPerTrain) return { action: "park-flaky-or-budget", reason: "verify-budget" };

  const mid = Math.ceil(activeLots.length / 2);
  const left = activeLots.slice(0, mid);
  const right = activeLots.slice(mid);
  if (history.leftPassed) return { action: "promote-and-recompose-remainder", promote: left, recompose: right };

  if (policy.speculativeCulpritEviction && failingFiles.length > 0) {
    const owners = new Set<BisectLot>();
    let unique = true;
    for (const f of failingFiles) {
      const m = activeLots.filter((l) => owns(l, f));
      if (m.length !== 1) { unique = false; break; }
      owners.add(m[0]);
    }
    if (unique && owners.size === 1) {
      const [suspect] = [...owners];
      if (!history.triedSuspects.includes(suspect.id)) {
        return {
          action: "test-subset", subset: activeLots.filter((l) => l.id !== suspect.id),
          suspectedCulprit: suspect.id, strategy: "speculative-o1",
        };
      }
    }
  }
  return { action: "test-subset", subset: left, suspectedCulprit: null, strategy: "binary-split" };
}
