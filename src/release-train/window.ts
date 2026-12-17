// Pure hybrid-window / quiescence decision machine. No I/O; clock is injected via `nowMs`.

export type RiskClass = "tests-only" | "migration" | "t3-critical" | "urgent" | "code-only";

export interface WindowLot {
  id: string;
  ownedPaths: string[];
  sealedAtMs: number;
  files?: number;
  lines?: number;
  urgent?: boolean;
  domain?: string | null;
}

export interface RiskPolicy {
  testsOnlyFastTrack: boolean;
  migrationIsolation: "solo" | "ordered-barrier";
  t3Policy: "propose-solo" | "auto-solo" | "groupable-with-approval";
  urgentBypass: boolean;
  pathClassifiers: { testsOnly: string[]; migrations: string[]; criticalPaths: string[] };
}

export interface WindowPolicy {
  minLots: number;
  maxLots: number;
  maxWaitMinutes: number;
  quiescenceSeconds: number;
  dispatchOnRepoIdle: boolean;
  maxFilesPerTrain: number;
  maxDiffLinesPerTrain: number;
  alertAfterPendingLots: number;
  alertAfterMinutes: number;
}

export interface BlackoutWindow {
  id: string;
  appliesToClasses: string[];
  /** [startMinute, endMinute) of the UTC day; start > end wraps past midnight. */
  minutesUtc: Array<[number, number]>;
}

export type WindowReason =
  | "urgent-bypass" | "tests-only-fast-track" | "risk-isolation" | "max-lots" | "size-ceiling"
  | "repo-idle" | "max-wait" | "quiescence" | "collecting" | "blackout" | "empty";

export interface WindowDecision {
  action: "dispatch" | "wait";
  reason: WindowReason;
  batch: WindowLot[];
  nextWakeAtMs: number | null;
  localTruthAlert: boolean;
}

/** Glob matcher: `*` within a segment, `**` across segments, trailing `/` = directory prefix. */
export function matchesGlob(pattern: string, path: string): boolean {
  if (pattern.endsWith("/")) return path.startsWith(pattern);
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`).test(path);
}

const regexCache = new Map<string, RegExp | null>();
function compileClassifier(source: string): RegExp | null {
  if (!regexCache.has(source)) {
    let re: RegExp | null = null;
    try { re = new RegExp(source); } catch { re = null; }
    regexCache.set(source, re);
  }
  return regexCache.get(source) ?? null;
}

/** Policy path classifiers are validated regex sources (RiskPolicySchema); glob semantics stay for ownedPaths only. */
const anyMatch = (patterns: string[], path: string) =>
  patterns.some((p) => compileClassifier(p)?.test(path) ?? false);

export function classifyLotRisk(lot: WindowLot, policy: RiskPolicy): RiskClass[] {
  const out: RiskClass[] = [];
  const { testsOnly, migrations, criticalPaths } = policy.pathClassifiers;
  if (lot.urgent) out.push("urgent");
  if (lot.ownedPaths.some((p) => anyMatch(migrations, p))) out.push("migration");
  if (lot.ownedPaths.some((p) => anyMatch(criticalPaths, p))) out.push("t3-critical");
  if (lot.ownedPaths.length > 0 && lot.ownedPaths.every((p) => anyMatch(testsOnly, p))) out.push("tests-only");
  return out.length > 0 ? out : ["code-only"];
}

export function isInBlackoutWindow(utcDate: Date, lotClasses: string[], windows: BlackoutWindow[]): boolean {
  return blackoutEndMinute(utcDate, lotClasses, windows) !== null;
}

/** Minutes remaining until the active blackout ends, or null when not in one. */
function blackoutEndMinute(utcDate: Date, lotClasses: string[], windows: BlackoutWindow[]): number | null {
  const m = utcDate.getUTCHours() * 60 + utcDate.getUTCMinutes();
  let remaining: number | null = null;
  for (const w of windows) {
    if (!w.appliesToClasses.some((c) => lotClasses.includes(c))) continue;
    for (const [s, e] of w.minutesUtc) {
      const inside = s <= e ? m >= s && m < e : m >= s || m < e;
      if (!inside) continue;
      const left = (e - m + 1440) % 1440 || 1440;
      remaining = remaining === null ? left : Math.max(remaining, left);
    }
  }
  return remaining;
}

const isolated = (classes: RiskClass[], r: RiskPolicy) =>
  classes.includes("migration") || (classes.includes("t3-critical") && r.t3Policy !== "groupable-with-approval");

function normalizeLotDomain(domain?: string | null): string | null {
  if (typeof domain !== "string") return null;
  const trimmed = domain.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function evaluateWindowDecision(input: {
  pendingLots: WindowLot[];
  policy: WindowPolicy;
  riskPolicy: RiskPolicy;
  activeRepoRuns: number;
  nowMs: number;
  blackoutWindows?: BlackoutWindow[];
}): WindowDecision {
  const { policy, riskPolicy, activeRepoRuns, nowMs } = input;
  const lots = [...input.pendingLots].sort((a, b) => a.sealedAtMs - b.sealedAtMs);
  const oldest = lots[0]?.sealedAtMs ?? nowMs;
  const localTruthAlert = lots.length > 0 &&
    (lots.length > policy.alertAfterPendingLots || nowMs - oldest >= policy.alertAfterMinutes * 60_000);
  if (lots.length === 0) return { action: "wait", reason: "empty", batch: [], nextWakeAtMs: null, localTruthAlert };

  const classes = new Map(lots.map((l) => [l.id, classifyLotRisk(l, riskPolicy)] as const));
  const cls = (l: WindowLot) => classes.get(l.id) as RiskClass[];
  const blackout = (batch: WindowLot[]) => {
    const all = [...new Set(batch.flatMap(cls))];
    const left = blackoutEndMinute(new Date(nowMs), all, input.blackoutWindows ?? []);
    return left === null ? null : (Math.floor(nowMs / 60_000) + left) * 60_000;
  };
  const dispatch = (batch: WindowLot[], reason: WindowReason, bypass = false): WindowDecision => {
    const until = bypass ? null : blackout(batch);
    if (until !== null) return { action: "wait", reason: "blackout", batch: [], nextWakeAtMs: until, localTruthAlert };
    return { action: "dispatch", reason, batch, nextWakeAtMs: null, localTruthAlert };
  };

  if (riskPolicy.urgentBypass) {
    const u = lots.find((l) => cls(l).includes("urgent"));
    if (u) return dispatch([u], "urgent-bypass", true);
  }
  if (riskPolicy.testsOnlyFastTrack) {
    const t = lots.filter((l) => cls(l).includes("tests-only") && !isolated(cls(l), riskPolicy));
    if (t.length > 0) {
      const targetDomain = normalizeLotDomain(t[0].domain);
      const sameDomain = t.filter((l) => normalizeLotDomain(l.domain) === targetDomain);
      return dispatch(sameDomain, "tests-only-fast-track");
    }
  }
  const solo = lots.find((l) => isolated(cls(l), riskPolicy));
  if (solo) return dispatch([solo], "risk-isolation");

  const code = lots.filter((l) => !cls(l).includes("tests-only") || !riskPolicy.testsOnlyFastTrack);
  if (code.length === 0) return { action: "wait", reason: "empty", batch: [], nextWakeAtMs: null, localTruthAlert };

  // Group by normalized domain (preserving FIFO order of oldest lot per domain) so lots from
  // different domains are never mixed in a single train and one domain cannot head-of-line block another.
  const domainGroups: WindowLot[][] = [];
  const groupIndex = new Map<string, number>();
  for (const l of code) {
    const key = normalizeLotDomain(l.domain) ?? "";
    let idx = groupIndex.get(key);
    if (idx === undefined) {
      idx = domainGroups.length;
      groupIndex.set(key, idx);
      domainGroups.push([]);
    }
    domainGroups[idx].push(l);
  }

  let earliestWake: number | null = null;
  let blackoutDecision: WindowDecision | null = null;

  for (const group of domainGroups) {
    const first = group[0].sealedAtMs;
    const last = group[group.length - 1].sealedAtMs;
    const batch: WindowLot[] = [];
    let files = 0, diff = 0, ceiling = false;
    for (const l of group) {
      if (batch.length >= policy.maxLots) break;
      const nf = files + (l.files ?? 0), nl = diff + (l.lines ?? 0);
      if (batch.length > 0 && (nf > policy.maxFilesPerTrain || nl > policy.maxDiffLinesPerTrain)) { ceiling = true; break; }
      batch.push(l); files = nf; diff = nl;
      if (files >= policy.maxFilesPerTrain || diff >= policy.maxDiffLinesPerTrain) { ceiling = true; break; }
    }
    const deadline = first + policy.maxWaitMinutes * 60_000;
    const quiescentAt = last + policy.quiescenceSeconds * 1000;
    let reason: WindowReason | null = null;
    if (group.length >= policy.maxLots) reason = "max-lots";
    else if (ceiling) reason = "size-ceiling";
    else if (activeRepoRuns === 0 && (policy.dispatchOnRepoIdle || group.length >= policy.minLots)) reason = "repo-idle";
    else if (nowMs >= deadline) reason = "max-wait";
    else if (group.length >= policy.minLots && nowMs >= quiescentAt) reason = "quiescence";

    if (reason) {
      const result = dispatch(batch, reason);
      if (result.action === "dispatch") return result;
      if (!blackoutDecision || (result.nextWakeAtMs !== null && (blackoutDecision.nextWakeAtMs === null || result.nextWakeAtMs < blackoutDecision.nextWakeAtMs))) {
        blackoutDecision = result;
      }
      continue;
    }

    // Only strictly-future wake candidates (never a wake time already in the past).
    const future = [quiescentAt, deadline].filter((t) => t > nowMs);
    const groupWake = future.length > 0 ? Math.min(...future) : nowMs + 1;
    earliestWake = earliestWake === null ? groupWake : Math.min(earliestWake, groupWake);
  }

  if (blackoutDecision) {
    return blackoutDecision;
  }
  return { action: "wait", reason: "collecting", batch: [], nextWakeAtMs: earliestWake ?? nowMs + 1, localTruthAlert };
}
