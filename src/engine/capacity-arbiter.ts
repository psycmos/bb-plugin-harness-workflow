import { pathInfo, pathsOverlap } from "./wave-selector";
import type { Tier } from "./types";

export type ArbiterPhase = "worker" | "review" | "continuation";
export type PesadoClass = "normal" | "light" | "none";
export type ArbiterHoldClassification = "transient" | "structural";
export type ArbiterProfile = "eco" | "balanced" | "turbo" | "custom";
export type ArbiterMode = "ready" | "paused" | "draining";

export type ArbiterReason =
  | "granted"
  | "partial_grant"
  | "review_priority_reserved"
  | "pool_capacity_exhausted"
  | "pool_no_ready_accounts"
  | "quota_blocked"
  | "quota_t3_reserved"
  | "bb_global_exhausted"
  | "bb_host_exhausted"
  | "max_workers_reached"
  | "max_runs_reached"
  | "pesado_limit_reached"
  | "path_conflict"
  | "no_structural_route"
  | "dual_review_pair_unavailable"
  | "policy_paused"
  | "policy_draining"
  | "capacity_unknown"
  | "host_pressure"
  | "no_units";

export type ArbiterReevaluationTrigger =
  | "on_lease_release"
  | "on_route_or_cascade_change"
  | "on_quota_recovery"
  | "on_pool_account_ready"
  | "on_policy_resume"
  | "on_sample_refresh"
  | "on_host_recovery";

export interface ArbiterRoute {
  modelId: string;
  poolKey: string;
  lab: string;
  provider?: string;
  pesadoClass?: PesadoClass;
}

export interface ArbiterQuotaGuard {
  throttlePct: number;
  t3ReservePct: number;
  blockPct: number;
}

export interface ArbiterPolicy {
  profile?: ArbiterProfile;
  mode: ArbiterMode;
  maxRuns: number;
  maxWorkers: number;
  slotsPerReadyAccount: number;
  quotaGuard?: Partial<ArbiterQuotaGuard>;
  pesadoLimits?: {
    normal?: number;
    light?: number;
  };
}

export interface ArbiterPoolSample {
  readyCount: number;
  usedPercent?: number | null;
  measuredCapacity?: number | null;
  available?: boolean;
  quality?: "ok" | "unknown" | "unsupported";
}

export interface ArbiterBbSample {
  globalLimit: number;
  hostLimit: number;
  globalUsed: number;
  hostUsed: number;
  quality?: "ok" | "unknown" | "unsupported";
}

export interface ArbiterPesadoSample {
  normal?: { limit: number; used: number };
  light?: { limit: number; used: number };
}

export interface ArbiterHostPressure {
  blocked?: boolean;
  reason?: string;
  maxWorkersOverride?: number;
  maxRunsOverride?: number;
}

export interface ArbiterSample {
  observedAtMs: number;
  bb: ArbiterBbSample;
  pools: Readonly<Record<string, ArbiterPoolSample>>;
  pesado?: ArbiterPesadoSample;
  hostPressure?: ArbiterHostPressure;
}

export interface ArbiterLease {
  id: string;
  runId: string;
  unitId: string;
  phase: ArbiterPhase;
  poolKey: string;
  lab: string;
  modelId: string;
  bbSlots?: number;
  pesadoClass?: PesadoClass;
  ownedPaths?: readonly string[];
  expiresAtMs?: number;
  cancelled?: boolean;
}

export interface ArbiterClaim {
  id: string;
  leaseId?: string;
  runId: string;
  unitId: string;
  phase: ArbiterPhase;
  poolKey: string;
  lab?: string;
  modelId?: string;
  bbSlots?: number;
  pesadoClass?: PesadoClass;
  ownedPaths?: readonly string[];
  expiresAtMs?: number;
  cancelled?: boolean;
  countedInSample?: boolean;
}

export interface ArbiterRequestUnit {
  id: string;
  runId?: string;
  tier?: Tier;
  ownedPaths?: readonly string[];
  pesadoClass?: PesadoClass;
  bbSlots?: number;
  routes?: readonly ArbiterRoute[];
  authorLabs?: readonly string[];
}

export interface ArbiterTicket {
  id: string;
  seq?: number;
  phase: ArbiterPhase;
  runId?: string;
  tier?: Tier;
  routes: readonly ArbiterRoute[];
  authorLabs: readonly string[];
  dualReview: boolean;
  units: readonly ArbiterRequestUnit[];
  status?: "waiting" | "parked" | "cancelled";
  enqueuedAtMs?: number;
  reworkRound?: number;
}

export interface ArbiterLedger {
  epoch: number;
  leases: readonly ArbiterLease[];
  tickets: readonly ArbiterTicket[];
  claims: readonly ArbiterClaim[];
}

export interface ArbiterRequest {
  id: string;
  seq?: number;
  phase: ArbiterPhase;
  runId?: string;
  tier?: Tier;
  routes: readonly ArbiterRoute[];
  authorLabs: readonly string[];
  dualReview: boolean;
  units: readonly ArbiterRequestUnit[];
  enqueuedAtMs?: number;
  reworkRound?: number;
}

export interface ArbiterGrant {
  requestId: string;
  unitId: string;
  runId?: string;
  slotIndex: number;
  phase: ArbiterPhase;
  modelId: string;
  poolKey: string;
  lab: string;
  bbSlots: number;
  pesadoClass: PesadoClass;
  ownedPaths: readonly string[];
}

export interface ArbiterHeldItem {
  id: string;
  unitId?: string;
  phase: ArbiterPhase;
  reason: ArbiterReason;
  classification: ArbiterHoldClassification;
  reevaluationTrigger: ArbiterReevaluationTrigger;
  preservedSeniority: boolean;
  blockedByTicketId?: string;
}

export interface ArbiterDecision {
  grants: ArbiterGrant[];
  held: ArbiterHeldItem[];
  reason: ArbiterReason;
  epoch: number;
}

export interface ArbitratePhaseInput {
  policy: ArbiterPolicy;
  sample: ArbiterSample;
  ledger: ArbiterLedger;
  request: ArbiterRequest;
}

const DEFAULT_QUOTA_GUARD: Readonly<ArbiterQuotaGuard> = {
  throttlePct: 60,
  t3ReservePct: 80,
  blockPct: 95,
};

function normalizeLab(lab: string): string {
  return lab.trim().toLowerCase();
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function normalizeQuotaGuard(raw?: Partial<ArbiterQuotaGuard>): ArbiterQuotaGuard {
  const throttlePct = isNonNegativeFinite(raw?.throttlePct) ? raw.throttlePct : DEFAULT_QUOTA_GUARD.throttlePct;
  const t3ReservePct = isNonNegativeFinite(raw?.t3ReservePct) ? raw.t3ReservePct : DEFAULT_QUOTA_GUARD.t3ReservePct;
  const blockPct = isNonNegativeFinite(raw?.blockPct) ? raw.blockPct : DEFAULT_QUOTA_GUARD.blockPct;
  return { throttlePct, t3ReservePct, blockPct };
}

interface PoolEvaluation {
  capacity: number;
  reason?: ArbiterReason;
  trigger?: ArbiterReevaluationTrigger;
}

function evaluatePoolCapacity(
  pool: ArbiterPoolSample | undefined,
  tier: Tier,
  slotsPerReadyAccount: number,
  quotaGuard: ArbiterQuotaGuard,
): PoolEvaluation {
  if (!pool || pool.available === false) {
    return { capacity: 0, reason: "pool_no_ready_accounts", trigger: "on_pool_account_ready" };
  }
  if (!Number.isFinite(pool.readyCount) || pool.readyCount <= 0) {
    return { capacity: 0, reason: "pool_no_ready_accounts", trigger: "on_pool_account_ready" };
  }

  const readyAccounts = Math.floor(pool.readyCount);
  const rawSlots = readyAccounts * slotsPerReadyAccount;

  // Unknown usage with proven readyCount -> readyCount * slotsPerReadyAccount
  if (pool.usedPercent === undefined || pool.usedPercent === null || pool.quality === "unknown") {
    return { capacity: rawSlots };
  }

  if (!Number.isFinite(pool.usedPercent) || pool.usedPercent < 0) {
    return { capacity: 0, reason: "capacity_unknown", trigger: "on_sample_refresh" };
  }

  const measuredBase =
    pool.measuredCapacity !== undefined &&
    pool.measuredCapacity !== null &&
    Number.isFinite(pool.measuredCapacity) &&
    pool.measuredCapacity >= 0
      ? Math.min(rawSlots, Math.floor(pool.measuredCapacity))
      : rawSlots;

  if (measuredBase <= 0) {
    return { capacity: 0, reason: "pool_capacity_exhausted", trigger: "on_lease_release" };
  }

  if (pool.usedPercent >= quotaGuard.blockPct) {
    return { capacity: 0, reason: "quota_blocked", trigger: "on_quota_recovery" };
  }

  if (pool.usedPercent >= quotaGuard.t3ReservePct) {
    if (tier !== "T3") {
      return { capacity: 0, reason: "quota_t3_reserved", trigger: "on_quota_recovery" };
    }
    return { capacity: Math.max(1, Math.floor(measuredBase / 2)) };
  }

  if (pool.usedPercent >= quotaGuard.throttlePct) {
    return { capacity: Math.max(1, Math.floor(measuredBase / 2)) };
  }

  return { capacity: measuredBase };
}

function normalizeOwnedPaths(paths?: readonly string[]): string[] {
  if (!paths || paths.length === 0) return [];
  const out: string[] = [];
  for (const raw of paths) {
    const info = pathInfo(raw);
    if (!info.invalid) out.push(info.normalized);
  }
  return out;
}

function hasPathConflict(
  candidatePaths: readonly string[],
  activePathEntries: readonly { unitId: string; paths: readonly string[] }[],
): boolean {
  if (candidatePaths.length === 0) return false;
  for (const entry of activePathEntries) {
    for (const activePath of entry.paths) {
      for (const candidate of candidatePaths) {
        if (pathsOverlap(candidate, activePath)) return true;
      }
    }
  }
  return false;
}

function computePesadoFree(
  sample: ArbiterSample,
  policy: ArbiterPolicy,
  uncountedClaims: readonly ArbiterClaim[],
): { normal: number; light: number } {
  const computeClass = (cls: "normal" | "light"): number => {
    const sampleEntry = sample.pesado?.[cls];
    const policyLimit = policy.pesadoLimits?.[cls];
    if (!sampleEntry && policyLimit === undefined) return Number.POSITIVE_INFINITY;

    const limits: number[] = [];
    if (sampleEntry && isNonNegativeFinite(sampleEntry.limit)) limits.push(Math.floor(sampleEntry.limit));
    if (isNonNegativeFinite(policyLimit)) limits.push(Math.floor(policyLimit));
    if (limits.length === 0) return Number.POSITIVE_INFINITY;

    const effectiveLimit = Math.min(...limits);
    const sampleUsed = sampleEntry && isNonNegativeFinite(sampleEntry.used) ? Math.floor(sampleEntry.used) : 0;
    const claimUsed = uncountedClaims.filter((c) => c.pesadoClass === cls).length;
    return Math.max(0, effectiveLimit - sampleUsed - claimUsed);
  };

  return {
    normal: computeClass("normal"),
    light: computeClass("light"),
  };
}

function resolvePesadoClass(unit: ArbiterRequestUnit, route?: ArbiterRoute): PesadoClass {
  return unit.pesadoClass ?? route?.pesadoClass ?? "none";
}

function holdAllUnits(
  request: ArbiterRequest,
  reason: ArbiterReason,
  classification: ArbiterHoldClassification,
  trigger: ArbiterReevaluationTrigger,
  preservedSeniority: boolean,
  blockedByTicketId?: string,
): ArbiterDecision {
  const held: ArbiterHeldItem[] =
    request.units.length > 0
      ? request.units.map((u) => ({
          id: request.id,
          unitId: u.id,
          phase: request.phase,
          reason,
          classification,
          reevaluationTrigger: trigger,
          preservedSeniority,
          ...(blockedByTicketId ? { blockedByTicketId } : {}),
        }))
      : [
          {
            id: request.id,
            phase: request.phase,
            reason,
            classification,
            reevaluationTrigger: trigger,
            preservedSeniority,
            ...(blockedByTicketId ? { blockedByTicketId } : {}),
          },
        ];
  return { grants: [], held, reason, epoch: 0 };
}

function pickSummaryReason(grants: readonly ArbiterGrant[], held: readonly ArbiterHeldItem[]): ArbiterReason {
  if (grants.length > 0 && held.length === 0) return "granted";
  if (grants.length > 0 && held.length > 0) return "partial_grant";
  return held[0]?.reason ?? "no_units";
}

function bbExhaustionReason(bbGlobalFree: number, bbHostFree: number): ArbiterReason {
  return bbGlobalFree <= bbHostFree ? "bb_global_exhausted" : "bb_host_exhausted";
}

export function arbitratePhase({
  policy,
  sample,
  ledger,
  request,
}: ArbitratePhaseInput): ArbiterDecision {
  const epoch = Number.isInteger(ledger.epoch) && ledger.epoch >= 0 ? ledger.epoch : 0;

  // Fail-closed on unknown/invalid critical telemetry or invalid policy limits
  if (
    !Number.isFinite(sample.observedAtMs) ||
    !isPositiveInteger(policy.slotsPerReadyAccount) ||
    !isPositiveInteger(policy.maxWorkers) ||
    !isPositiveInteger(policy.maxRuns) ||
    !sample.bb ||
    sample.bb.quality === "unknown" ||
    !isNonNegativeFinite(sample.bb.globalLimit) ||
    !isNonNegativeFinite(sample.bb.hostLimit) ||
    !isNonNegativeFinite(sample.bb.globalUsed) ||
    !isNonNegativeFinite(sample.bb.hostUsed)
  ) {
    const decision = holdAllUnits(
      request,
      "capacity_unknown",
      "transient",
      "on_sample_refresh",
      request.phase === "review",
    );
    return { ...decision, epoch };
  }

  if (request.units.length === 0) {
    return {
      grants: [],
      held: [
        {
          id: request.id,
          phase: request.phase,
          reason: "no_units",
          classification: "structural",
          reevaluationTrigger: "on_route_or_cascade_change",
          preservedSeniority: false,
        },
      ],
      reason: "no_units",
      epoch,
    };
  }

  const quotaGuard = normalizeQuotaGuard(policy.quotaGuard);
  const now = sample.observedAtMs;

  // 1. Active leases & deduplicated claims
  const activeLeases = ledger.leases.filter(
    (lease) => !lease.cancelled && (lease.expiresAtMs === undefined || lease.expiresAtMs > now),
  );
  const activeLeaseIds = new Set(activeLeases.map((l) => l.id));
  const activeClaims = ledger.claims.filter(
    (claim) =>
      !claim.cancelled &&
      (claim.expiresAtMs === undefined || claim.expiresAtMs > now) &&
      (!claim.leaseId || !activeLeaseIds.has(claim.leaseId)),
  );
  const uncountedClaims = activeClaims.filter((c) => c.countedInSample !== true);

  // Pool usage counted strictly by shared poolKey and per unit (lease or claim)
  const poolUsage = new Map<string, number>();
  const bumpPool = (poolKey: string, delta = 1) => {
    poolUsage.set(poolKey, (poolUsage.get(poolKey) ?? 0) + delta);
  };
  for (const lease of activeLeases) bumpPool(lease.poolKey, 1);
  for (const claim of activeClaims) bumpPool(claim.poolKey, 1);

  // Active workers, active runs, active ownedPaths
  let activeWorkers =
    activeLeases.filter((l) => l.phase === "worker").length +
    activeClaims.filter((c) => c.phase === "worker").length;

  const activeRuns = new Set<string>();
  for (const l of activeLeases) if (l.runId) activeRuns.add(l.runId);
  for (const c of activeClaims) if (c.runId) activeRuns.add(c.runId);

  const activePathEntries: { unitId: string; paths: string[] }[] = [];
  for (const l of activeLeases) {
    const normalized = normalizeOwnedPaths(l.ownedPaths);
    if (normalized.length > 0) activePathEntries.push({ unitId: l.unitId, paths: normalized });
  }
  for (const c of activeClaims) {
    const normalized = normalizeOwnedPaths(c.ownedPaths);
    if (normalized.length > 0) activePathEntries.push({ unitId: c.unitId, paths: normalized });
  }

  // BB & pesado budgets
  const uncountedBb = uncountedClaims.reduce((acc, c) => acc + (isPositiveInteger(c.bbSlots) ? c.bbSlots : 1), 0);
  let bbGlobalFree = Math.max(0, Math.floor(sample.bb.globalLimit) - Math.floor(sample.bb.globalUsed) - uncountedBb);
  let bbHostFree = Math.max(0, Math.floor(sample.bb.hostLimit) - Math.floor(sample.bb.hostUsed) - uncountedBb);
  const getBbFree = () => Math.min(bbGlobalFree, bbHostFree);
  const consumeBb = (slots: number) => {
    bbGlobalFree = Math.max(0, bbGlobalFree - slots);
    bbHostFree = Math.max(0, bbHostFree - slots);
  };

  const pesadoFree = computePesadoFree(sample, policy, uncountedClaims);
  const hasPesadoBudget = (cls: PesadoClass, reserved: { normal: number; light: number }, needed = 1): boolean => {
    if (cls === "none") return true;
    return pesadoFree[cls] - reserved[cls] >= needed;
  };
  const consumePesado = (cls: PesadoClass, count = 1) => {
    if (cls === "normal" || cls === "light") {
      pesadoFree[cls] = Math.max(0, pesadoFree[cls] - count);
    }
  };

  // Effective worker/run caps (respecting optional hostPressure overrides)
  const effectiveMaxWorkers =
    isPositiveInteger(sample.hostPressure?.maxWorkersOverride)
      ? Math.min(policy.maxWorkers, sample.hostPressure.maxWorkersOverride)
      : policy.maxWorkers;
  const effectiveMaxRuns =
    isPositiveInteger(sample.hostPressure?.maxRunsOverride)
      ? Math.min(policy.maxRuns, sample.hostPressure.maxRunsOverride)
      : policy.maxRuns;

  // 2. Build FIFO ordered review ticket queue (persisted seq asc, then id asc)
  const existingRequestTicket =
    request.phase === "review"
      ? ledger.tickets.find((t) => t.id === request.id && t.phase === "review" && t.status !== "cancelled")
      : undefined;

  const reviewTickets: ArbiterTicket[] = ledger.tickets
    .filter((t) => t.phase === "review" && t.status !== "cancelled" && t.id !== request.id)
    .map((t) => t);

  if (request.phase === "review") {
    reviewTickets.push({
      id: request.id,
      seq: existingRequestTicket?.seq ?? request.seq,
      phase: "review",
      runId: request.runId,
      tier: request.tier,
      routes: request.routes,
      authorLabs: request.authorLabs,
      dualReview: request.dualReview,
      units: request.units,
      enqueuedAtMs: request.enqueuedAtMs ?? existingRequestTicket?.enqueuedAtMs,
      reworkRound: request.reworkRound ?? existingRequestTicket?.reworkRound,
    });
  }

  reviewTickets.sort((a, b) => {
    const seqA = typeof a.seq === "number" && Number.isFinite(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER;
    const seqB = typeof b.seq === "number" && Number.isFinite(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;
    return asciiCompare(a.id, b.id);
  });

  // Logical reservations accumulated by waiting FIFO review tickets
  let reservedBb = 0;
  let reservedBbOwner: string | undefined;
  const reservedByPool = new Map<string, number>();
  const reservedPoolOwner = new Map<string, string>();
  const reservedPesado = { normal: 0, light: 0 };

  const getPoolFreeEffective = (poolKey: string, tier: Tier): number => {
    const evalResult = evaluatePoolCapacity(sample.pools[poolKey], tier, policy.slotsPerReadyAccount, quotaGuard);
    if (evalResult.capacity <= 0) return 0;
    const used = poolUsage.get(poolKey) ?? 0;
    const reserved = reservedByPool.get(poolKey) ?? 0;
    return Math.max(0, evalResult.capacity - used - reserved);
  };

  const reservePoolSlot = (poolKey: string, ticketId: string, count = 1) => {
    reservedByPool.set(poolKey, (reservedByPool.get(poolKey) ?? 0) + count);
    if (!reservedPoolOwner.has(poolKey)) reservedPoolOwner.set(poolKey, ticketId);
  };

  const reserveBbSlots = (slots: number, ticketId: string) => {
    reservedBb += slots;
    if (!reservedBbOwner) reservedBbOwner = ticketId;
  };

  const grants: ArbiterGrant[] = [];
  const held: ArbiterHeldItem[] = [];

  // Process all review tickets in strict FIFO order
  for (const ticket of reviewTickets) {
    const isTargetRequest = request.phase === "review" && ticket.id === request.id;
    const ticketAuthorLabs = new Set(ticket.authorLabs.map(normalizeLab));

    for (const unit of ticket.units) {
      const unitTier: Tier = unit.tier ?? ticket.tier ?? (ticket.dualReview ? "T3" : "T2");
      const unitAuthorLabs = new Set<string>([
        ...ticketAuthorLabs,
        ...(unit.authorLabs ?? []).map(normalizeLab),
      ]);
      const baseRoutes = unit.routes ?? ticket.routes;
      const structuralRoutes = baseRoutes.filter((r) => !unitAuthorLabs.has(normalizeLab(r.lab)));

      // Structural check: must have at least 1 route (or 2 distinct labs for dualReview) outside all authorLabs
      const structuralLabs = new Set(structuralRoutes.map((r) => normalizeLab(r.lab)));
      const hasStructuralRoute = ticket.dualReview ? structuralLabs.size >= 2 : structuralRoutes.length >= 1;

      if (!hasStructuralRoute) {
        if (isTargetRequest) {
          held.push({
            id: ticket.id,
            unitId: unit.id,
            phase: "review",
            reason: "no_structural_route",
            classification: "structural",
            reevaluationTrigger: "on_route_or_cascade_change",
            preservedSeniority: false,
          });
        }
        // Structural park: does NOT reserve BB or pools and does NOT block younger requests
        continue;
      }

      // Evaluate pool capacities for all structural routes
      const evaluatedRoutes = structuralRoutes.map((route) => ({
        route,
        lab: normalizeLab(route.lab),
        eval: evaluatePoolCapacity(sample.pools[route.poolKey], unitTier, policy.slotsPerReadyAccount, quotaGuard),
      }));
      const viableRoutes = evaluatedRoutes.filter((item) => item.eval.capacity > 0);

      // Check whether compatible capacity potentially exists right now (do NOT claim unavailable quota!)
      let hasPotentialCapacity = false;
      if (!ticket.dualReview) {
        hasPotentialCapacity = viableRoutes.length > 0;
      } else {
        // Need at least one pair (a, b) with distinct labs and sufficient pool capacity
        outer: for (let i = 0; i < viableRoutes.length; i++) {
          for (let j = i + 1; j < viableRoutes.length; j++) {
            const a = viableRoutes[i]!;
            const b = viableRoutes[j]!;
            if (a.lab === b.lab) continue;
            if (a.route.poolKey === b.route.poolKey && a.eval.capacity < 2) continue;
            hasPotentialCapacity = true;
            break outer;
          }
        }
      }

      if (!hasPotentialCapacity) {
        if (isTargetRequest) {
          const fallbackEval = evaluatedRoutes.find((e) => e.eval.reason)?.eval;
          const reason: ArbiterReason = ticket.dualReview
            ? viableRoutes.length > 0
              ? "dual_review_pair_unavailable"
              : (fallbackEval?.reason ?? "dual_review_pair_unavailable")
            : (fallbackEval?.reason ?? "pool_no_ready_accounts");
          const trigger: ArbiterReevaluationTrigger =
            reason === "quota_blocked" || reason === "quota_t3_reserved"
              ? "on_quota_recovery"
              : reason === "capacity_unknown"
                ? "on_sample_refresh"
                : "on_pool_account_ready";
          held.push({
            id: ticket.id,
            unitId: unit.id,
            phase: "review",
            reason,
            classification: "transient",
            reevaluationTrigger: trigger,
            preservedSeniority: true,
          });
        }
        // Transient unavailability with 0 potential capacity: preserve seniority, do NOT claim unavailable quota or block disjoint workers
        continue;
      }

      const unitPaths = normalizeOwnedPaths(unit.ownedPaths);
      const neededBb = ticket.dualReview
        ? Math.max(2, isPositiveInteger(unit.bbSlots) ? unit.bbSlots : 2)
        : isPositiveInteger(unit.bbSlots)
          ? unit.bbSlots
          : 1;

      if (isTargetRequest) {
        // Attempt to grant immediately for the target review request
        if (hasPathConflict(unitPaths, activePathEntries)) {
          held.push({
            id: ticket.id,
            unitId: unit.id,
            phase: "review",
            reason: "path_conflict",
            classification: "transient",
            reevaluationTrigger: "on_lease_release",
            preservedSeniority: true,
          });
          continue;
        }

        const bbRawFree = getBbFree();
        const bbEffective = Math.max(0, bbRawFree - reservedBb);

        if (bbEffective < neededBb) {
          const blockedByReview = bbRawFree >= neededBb && reservedBb > 0 && reservedBbOwner !== undefined;
          held.push({
            id: ticket.id,
            unitId: unit.id,
            phase: "review",
            reason: blockedByReview ? "review_priority_reserved" : bbExhaustionReason(bbGlobalFree, bbHostFree),
            classification: "transient",
            reevaluationTrigger: "on_lease_release",
            preservedSeniority: true,
            ...(blockedByReview ? { blockedByTicketId: reservedBbOwner } : {}),
          });
          continue;
        }

        if (!ticket.dualReview) {
          let grantedRoute: ArbiterRoute | undefined;
          let blockedByReviewTicket: string | undefined;
          let pesadoBlocked = false;

          for (const item of viableRoutes) {
            const cls = resolvePesadoClass(unit, item.route);
            if (!hasPesadoBudget(cls, reservedPesado, 1)) {
              pesadoBlocked = true;
              continue;
            }
            const rawPoolFree = Math.max(0, item.eval.capacity - (poolUsage.get(item.route.poolKey) ?? 0));
            const effPoolFree = getPoolFreeEffective(item.route.poolKey, unitTier);
            if (effPoolFree >= 1) {
              grantedRoute = item.route;
              break;
            }
            if (rawPoolFree >= 1 && (reservedByPool.get(item.route.poolKey) ?? 0) > 0) {
              blockedByReviewTicket ??= reservedPoolOwner.get(item.route.poolKey);
            }
          }

          if (grantedRoute) {
            const cls = resolvePesadoClass(unit, grantedRoute);
            bumpPool(grantedRoute.poolKey, 1);
            consumeBb(neededBb);
            consumePesado(cls, 1);
            if (unitPaths.length > 0) activePathEntries.push({ unitId: unit.id, paths: unitPaths });
            const runId = unit.runId ?? ticket.runId;
            if (runId) activeRuns.add(runId);

            grants.push({
              requestId: ticket.id,
              unitId: unit.id,
              ...(runId ? { runId } : {}),
              slotIndex: 0,
              phase: "review",
              modelId: grantedRoute.modelId,
              poolKey: grantedRoute.poolKey,
              lab: grantedRoute.lab,
              bbSlots: neededBb,
              pesadoClass: cls,
              ownedPaths: unitPaths,
            });
          } else {
            const reason: ArbiterReason = blockedByReviewTicket
              ? "review_priority_reserved"
              : pesadoBlocked
                ? "pesado_limit_reached"
                : "pool_capacity_exhausted";
            held.push({
              id: ticket.id,
              unitId: unit.id,
              phase: "review",
              reason,
              classification: "transient",
              reevaluationTrigger: "on_lease_release",
              preservedSeniority: true,
              ...(blockedByReviewTicket ? { blockedByTicketId: blockedByReviewTicket } : {}),
            });
            // Reserve logically so younger units in the same request cannot jump ahead
            reserveBbSlots(neededBb, ticket.id);
            reservePoolSlot(viableRoutes[0]!.route.poolKey, ticket.id, 1);
          }
        } else {
          // Atomic indivisible pair for dualReview (2 distinct labs outside all authorLabs)
          let chosenPair: [ArbiterRoute, ArbiterRoute] | undefined;
          let blockedByReviewTicket: string | undefined;
          let pesadoBlocked = false;

          outerPair: for (let i = 0; i < viableRoutes.length; i++) {
            for (let j = i + 1; j < viableRoutes.length; j++) {
              const a = viableRoutes[i]!;
              const b = viableRoutes[j]!;
              if (a.lab === b.lab) continue;

              const clsA = resolvePesadoClass(unit, a.route);
              const clsB = resolvePesadoClass(unit, b.route);
              const samePesado = clsA !== "none" && clsA === clsB;
              if (samePesado) {
                if (!hasPesadoBudget(clsA, reservedPesado, 2)) {
                  pesadoBlocked = true;
                  continue;
                }
              } else {
                if (!hasPesadoBudget(clsA, reservedPesado, 1) || !hasPesadoBudget(clsB, reservedPesado, 1)) {
                  pesadoBlocked = true;
                  continue;
                }
              }

              const samePool = a.route.poolKey === b.route.poolKey;
              if (samePool) {
                const eff = getPoolFreeEffective(a.route.poolKey, unitTier);
                const raw = Math.max(0, a.eval.capacity - (poolUsage.get(a.route.poolKey) ?? 0));
                if (eff >= 2) {
                  chosenPair = [a.route, b.route];
                  break outerPair;
                }
                if (raw >= 2 && (reservedByPool.get(a.route.poolKey) ?? 0) > 0) {
                  blockedByReviewTicket ??= reservedPoolOwner.get(a.route.poolKey);
                }
              } else {
                const effA = getPoolFreeEffective(a.route.poolKey, unitTier);
                const effB = getPoolFreeEffective(b.route.poolKey, unitTier);
                const rawA = Math.max(0, a.eval.capacity - (poolUsage.get(a.route.poolKey) ?? 0));
                const rawB = Math.max(0, b.eval.capacity - (poolUsage.get(b.route.poolKey) ?? 0));
                if (effA >= 1 && effB >= 1) {
                  chosenPair = [a.route, b.route];
                  break outerPair;
                }
                if (rawA >= 1 && effA < 1) {
                  blockedByReviewTicket ??= reservedPoolOwner.get(a.route.poolKey);
                }
                if (rawB >= 1 && effB < 1) {
                  blockedByReviewTicket ??= reservedPoolOwner.get(b.route.poolKey);
                }
              }
            }
          }

          if (chosenPair) {
            const [r1, r2] = chosenPair;
            const cls1 = resolvePesadoClass(unit, r1);
            const cls2 = resolvePesadoClass(unit, r2);
            bumpPool(r1.poolKey, 1);
            bumpPool(r2.poolKey, 1);
            consumeBb(neededBb);
            consumePesado(cls1, 1);
            consumePesado(cls2, 1);
            if (unitPaths.length > 0) activePathEntries.push({ unitId: unit.id, paths: unitPaths });
            const runId = unit.runId ?? ticket.runId;
            if (runId) activeRuns.add(runId);

            const perSlotBb = Math.max(1, Math.floor(neededBb / 2));
            grants.push(
              {
                requestId: ticket.id,
                unitId: unit.id,
                ...(runId ? { runId } : {}),
                slotIndex: 0,
                phase: "review",
                modelId: r1.modelId,
                poolKey: r1.poolKey,
                lab: r1.lab,
                bbSlots: perSlotBb,
                pesadoClass: cls1,
                ownedPaths: unitPaths,
              },
              {
                requestId: ticket.id,
                unitId: unit.id,
                ...(runId ? { runId } : {}),
                slotIndex: 1,
                phase: "review",
                modelId: r2.modelId,
                poolKey: r2.poolKey,
                lab: r2.lab,
                bbSlots: neededBb - perSlotBb,
                pesadoClass: cls2,
                ownedPaths: unitPaths,
              },
            );
          } else {
            const reason: ArbiterReason = blockedByReviewTicket
              ? "review_priority_reserved"
              : pesadoBlocked
                ? "pesado_limit_reached"
                : "dual_review_pair_unavailable";
            held.push({
              id: ticket.id,
              unitId: unit.id,
              phase: "review",
              reason,
              classification: "transient",
              reevaluationTrigger: "on_lease_release",
              preservedSeniority: true,
              ...(blockedByReviewTicket ? { blockedByTicketId: blockedByReviewTicket } : {}),
            });
            // Reserve logically the indivisible pair
            reserveBbSlots(neededBb, ticket.id);
            const firstLab = viableRoutes[0]!;
            const secondLab = viableRoutes.find((item) => item.lab !== firstLab.lab);
            reservePoolSlot(firstLab.route.poolKey, ticket.id, 1);
            if (secondLab) reservePoolSlot(secondLab.route.poolKey, ticket.id, 1);
          }
        }
      } else {
        // Older waiting review ticket in ledger: apply logical reservations
        reserveBbSlots(neededBb, ticket.id);

        if (!ticket.dualReview) {
          // Prefer reserving a pool that currently has free capacity so workers cannot steal it;
          // otherwise reserve the primary compatible pool.
          const withFree = viableRoutes.find((item) => getPoolFreeEffective(item.route.poolKey, unitTier) >= 1);
          const chosen = withFree ?? viableRoutes[0]!;
          reservePoolSlot(chosen.route.poolKey, ticket.id, 1);
          const cls = resolvePesadoClass(unit, chosen.route);
          if (cls === "normal" || cls === "light") reservedPesado[cls] += 1;
        } else {
          // Reserve an indivisible pair across 2 distinct labs (preferring currently free labs so they aren't stolen)
          const sortedByFree = [...viableRoutes].sort((a, b) => {
            const freeA = getPoolFreeEffective(a.route.poolKey, unitTier) >= 1 ? 1 : 0;
            const freeB = getPoolFreeEffective(b.route.poolKey, unitTier) >= 1 ? 1 : 0;
            return freeB - freeA;
          });
          const first = sortedByFree[0]!;
          const second = sortedByFree.find(
            (item) =>
              item.lab !== first.lab &&
              (item.route.poolKey !== first.route.poolKey || item.eval.capacity >= 2),
          );
          if (second) {
            reservePoolSlot(first.route.poolKey, ticket.id, 1);
            reservePoolSlot(second.route.poolKey, ticket.id, 1);
            const cls1 = resolvePesadoClass(unit, first.route);
            const cls2 = resolvePesadoClass(unit, second.route);
            if (cls1 === "normal" || cls1 === "light") reservedPesado[cls1] += 1;
            if (cls2 === "normal" || cls2 === "light") reservedPesado[cls2] += 1;
          }
        }
      }
    }
  }

  if (request.phase === "review") {
    return {
      grants,
      held,
      reason: pickSummaryReason(grants, held),
      epoch,
    };
  }

  // 3. Worker or continuation phase arbitration
  if (request.phase === "worker") {
    if (policy.mode === "paused") {
      const decision = holdAllUnits(request, "policy_paused", "transient", "on_policy_resume", false);
      return { ...decision, epoch };
    }
    if (policy.mode === "draining") {
      const decision = holdAllUnits(request, "policy_draining", "transient", "on_policy_resume", false);
      return { ...decision, epoch };
    }
    if (sample.hostPressure?.blocked) {
      const decision = holdAllUnits(request, "host_pressure", "transient", "on_host_recovery", false);
      return { ...decision, epoch };
    }
  }

  for (const unit of request.units) {
    const unitTier: Tier = unit.tier ?? request.tier ?? "T2";
    const unitRunId = unit.runId ?? request.runId;
    const unitPaths = normalizeOwnedPaths(unit.ownedPaths);
    const unitRoutes = unit.routes ?? request.routes;
    const neededBb = isPositiveInteger(unit.bbSlots) ? unit.bbSlots : 1;

    if (unitRoutes.length === 0) {
      held.push({
        id: request.id,
        unitId: unit.id,
        phase: request.phase,
        reason: "no_structural_route",
        classification: "structural",
        reevaluationTrigger: "on_route_or_cascade_change",
        preservedSeniority: false,
      });
      continue;
    }

    // Exclusive ownedPaths check
    if (hasPathConflict(unitPaths, activePathEntries)) {
      held.push({
        id: request.id,
        unitId: unit.id,
        phase: request.phase,
        reason: "path_conflict",
        classification: "transient",
        reevaluationTrigger: "on_lease_release",
        preservedSeniority: false,
      });
      continue;
    }

    // Policy maxRuns & maxWorkers checks (workers only; continuations of existing work stay unblocked)
    if (request.phase === "worker") {
      if (unitRunId && !activeRuns.has(unitRunId) && activeRuns.size >= effectiveMaxRuns) {
        held.push({
          id: request.id,
          unitId: unit.id,
          phase: request.phase,
          reason: "max_runs_reached",
          classification: "transient",
          reevaluationTrigger: "on_lease_release",
          preservedSeniority: false,
        });
        continue;
      }
      if (activeWorkers >= effectiveMaxWorkers) {
        held.push({
          id: request.id,
          unitId: unit.id,
          phase: request.phase,
          reason: "max_workers_reached",
          classification: "transient",
          reevaluationTrigger: "on_lease_release",
          preservedSeniority: false,
        });
        continue;
      }
    }

    // BB budget check (respecting FIFO review logical reservations)
    const bbRawFree = getBbFree();
    const bbEffective = Math.max(0, bbRawFree - reservedBb);
    if (bbEffective < neededBb) {
      const blockedByReview = bbRawFree >= neededBb && reservedBb > 0 && reservedBbOwner !== undefined;
      held.push({
        id: request.id,
        unitId: unit.id,
        phase: request.phase,
        reason: blockedByReview ? "review_priority_reserved" : bbExhaustionReason(bbGlobalFree, bbHostFree),
        classification: "transient",
        reevaluationTrigger: "on_lease_release",
        preservedSeniority: false,
        ...(blockedByReview ? { blockedByTicketId: reservedBbOwner } : {}),
      });
      continue;
    }

    // Select first eligible ON route respecting shared poolKey cap, quotaGuard, review reservations, and pesado
    let grantedRoute: ArbiterRoute | undefined;
    let firstFailureReason: ArbiterReason | undefined;
    let firstFailureTrigger: ArbiterReevaluationTrigger = "on_lease_release";
    let blockedByReviewTicket: string | undefined;

    for (const route of unitRoutes) {
      const evalResult = evaluatePoolCapacity(sample.pools[route.poolKey], unitTier, policy.slotsPerReadyAccount, quotaGuard);
      if (evalResult.capacity <= 0) {
        if (!firstFailureReason) {
          firstFailureReason = evalResult.reason ?? "pool_no_ready_accounts";
          firstFailureTrigger = evalResult.trigger ?? "on_pool_account_ready";
        }
        continue;
      }

      const cls = resolvePesadoClass(unit, route);
      if (!hasPesadoBudget(cls, reservedPesado, 1)) {
        const rawPesadoOk = cls === "none" || pesadoFree[cls] >= 1;
        if (rawPesadoOk && reservedBbOwner) {
          blockedByReviewTicket ??= reservedBbOwner;
          firstFailureReason ??= "review_priority_reserved";
          firstFailureTrigger = "on_lease_release";
        } else if (!firstFailureReason) {
          firstFailureReason = "pesado_limit_reached";
          firstFailureTrigger = "on_lease_release";
        }
        continue;
      }

      const usedInPool = poolUsage.get(route.poolKey) ?? 0;
      const rawPoolFree = Math.max(0, evalResult.capacity - usedInPool);
      const effPoolFree = getPoolFreeEffective(route.poolKey, unitTier);

      if (effPoolFree >= 1) {
        grantedRoute = route;
        break;
      }

      if (rawPoolFree >= 1 && (reservedByPool.get(route.poolKey) ?? 0) > 0) {
        blockedByReviewTicket ??= reservedPoolOwner.get(route.poolKey);
        firstFailureReason = "review_priority_reserved";
        firstFailureTrigger = "on_lease_release";
      } else if (!firstFailureReason) {
        firstFailureReason = "pool_capacity_exhausted";
        firstFailureTrigger = "on_lease_release";
      }
    }

    if (grantedRoute) {
      const cls = resolvePesadoClass(unit, grantedRoute);
      bumpPool(grantedRoute.poolKey, 1);
      consumeBb(neededBb);
      consumePesado(cls, 1);
      if (request.phase === "worker") activeWorkers += 1;
      if (unitRunId) activeRuns.add(unitRunId);
      if (unitPaths.length > 0) activePathEntries.push({ unitId: unit.id, paths: unitPaths });

      grants.push({
        requestId: request.id,
        unitId: unit.id,
        ...(unitRunId ? { runId: unitRunId } : {}),
        slotIndex: 0,
        phase: request.phase,
        modelId: grantedRoute.modelId,
        poolKey: grantedRoute.poolKey,
        lab: grantedRoute.lab,
        bbSlots: neededBb,
        pesadoClass: cls,
        ownedPaths: unitPaths,
      });
    } else {
      held.push({
        id: request.id,
        unitId: unit.id,
        phase: request.phase,
        reason: firstFailureReason ?? "pool_capacity_exhausted",
        classification: "transient",
        reevaluationTrigger: firstFailureTrigger,
        preservedSeniority: false,
        ...(blockedByReviewTicket ? { blockedByTicketId: blockedByReviewTicket } : {}),
      });
    }
  }

  return {
    grants,
    held,
    reason: pickSummaryReason(grants, held),
    epoch,
  };
}
