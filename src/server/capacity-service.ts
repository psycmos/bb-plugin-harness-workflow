import { z } from "zod";
import {
  arbitratePhase,
  type ArbiterDecision,
  type ArbiterLedger,
  type ArbiterPolicy,
  type ArbiterPoolSample,
  type ArbiterRequest,
  type ArbiterSample,
} from "../engine/capacity-arbiter";
import {
  CAPACITY_LIMIT_BOUNDS,
  CapacityFloorSchema,
  CapacityHysteresisConfigSchema,
  CapacityProfileSchema,
  DeclaredRootsSchema,
  SafeBbHostIdSchema,
  applyCapacityPolicyPatch,
  decideCapacity,
  type CapacityPolicyV1,
  type CapacitySample as PolicyCapacitySample,
  type LegacyExecutionPolicyInput,
} from "../engine/capacity-policy";
import type {
  CapacityControlAction,
  CapacityControlInput,
  CapacityDecisionView,
  CapacityDrainProgress,
  CapacityPoolPhaseCap,
  CapacityQueueSummary,
  CapacitySampleView,
  CapacitySignalQuality,
  CapacityStatusResponse,
  CapacityUpdateInput,
} from "../ui/shared";
import type { CapacityPoolSnapshot, CapacitySample as SensorCapacitySample } from "./capacity-sensors";
import {
  CapacityHostMismatchError,
  SafeHostIdSchema,
  type CapacityConfigRecordV1,
  type CapacityTelemetryRecordV1,
  type createHarnessStore,
} from "./storage";

export type CapacityServiceErrorCode =
  | "invalid_input"
  | "legacy_field_rejected"
  | "engine_limit_exceeded"
  | "unsupported_version"
  | "host_mismatch"
  | "revision_conflict"
  | "invalid_state";

export class CapacityValidationError extends Error {
  readonly code: CapacityServiceErrorCode;

  constructor(code: CapacityServiceErrorCode, message: string) {
    super(message);
    this.name = "CapacityValidationError";
    this.code = code;
  }
}

export interface CapacityEngineLimits {
  maxRuns: number;
  maxWorkers: number;
  slotsPerReadyAccount: number;
}

export const DEFAULT_CAPACITY_ENGINE_LIMITS: Readonly<CapacityEngineLimits> = Object.freeze({
  maxRuns: CAPACITY_LIMIT_BOUNDS.maxRuns.max,
  maxWorkers: CAPACITY_LIMIT_BOUNDS.maxWorkers.max,
  slotsPerReadyAccount: CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.max,
});

export const DEFAULT_MAX_SAMPLE_AGE_MS = 30_000;

const LEGACY_FORBIDDEN_PATCH_KEYS = new Set(["maxSlots", "intakeAutoLaunch"]);

export const CapacityUpdatePatchStrictSchema = z.strictObject({
  profile: CapacityProfileSchema.optional(),
  targetPct: z.number().finite().gt(0).lte(100).optional(),
  ramFloor: CapacityFloorSchema.optional(),
  diskFloor: CapacityFloorSchema.optional(),
  pidMaxPct: z.number().finite().gt(0).lte(100).optional(),
  maxRuns: z
    .number()
    .int()
    .min(CAPACITY_LIMIT_BOUNDS.maxRuns.min)
    .max(CAPACITY_LIMIT_BOUNDS.maxRuns.max)
    .optional(),
  maxWorkers: z
    .number()
    .int()
    .min(CAPACITY_LIMIT_BOUNDS.maxWorkers.min)
    .max(CAPACITY_LIMIT_BOUNDS.maxWorkers.max)
    .optional(),
  slotsPerReadyAccount: z
    .number()
    .int()
    .min(CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.min)
    .max(CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.max)
    .optional(),
  hysteresis: CapacityHysteresisConfigSchema.optional(),
  declaredRoots: DeclaredRootsSchema.optional(),
  bbHostId: SafeBbHostIdSchema.nullable().optional(),
  pumpEnabled: z.boolean().optional(),
  autoPlanEnabled: z.boolean().optional(),
});

export const CapacityStatusInputSchema = z
  .strictObject({
    hostId: SafeHostIdSchema.optional(),
  })
  .nullable()
  .optional();

export const CapacityUpdateInputSchema = z.strictObject({
  hostId: SafeHostIdSchema.optional(),
  expectedRevision: z.number().int().min(0),
  patch: CapacityUpdatePatchStrictSchema,
});

export const CapacityControlInputSchema = z.strictObject({
  hostId: SafeHostIdSchema.optional(),
  expectedRevision: z.number().int().min(0),
  action: z.enum(["pause", "resume", "drain"]),
  targetCount: z.number().int().min(0).optional(),
});

const ArbiterRouteSchema = z.strictObject({
  modelId: z.string().trim().min(1).max(160),
  poolKey: z.string().trim().min(1).max(64),
  lab: z.string().trim().min(1).max(64),
  provider: z.string().trim().min(1).max(64).optional(),
  pesadoClass: z.enum(["normal", "light", "none"]).optional(),
});

const ArbiterLeaseSchema = z.strictObject({
  id: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
  unitId: z.string().min(1).max(128),
  phase: z.enum(["worker", "review", "continuation"]),
  poolKey: z.string().min(1).max(64),
  lab: z.string().min(1).max(64),
  modelId: z.string().min(1).max(160),
  bbSlots: z.number().int().min(1).optional(),
  pesadoClass: z.enum(["normal", "light", "none"]).optional(),
  ownedPaths: z.array(z.string().min(1).max(512)).max(256).optional(),
  expiresAtMs: z.number().finite().optional(),
  cancelled: z.boolean().optional(),
});

const ArbiterClaimSchema = z.strictObject({
  id: z.string().min(1).max(128),
  leaseId: z.string().min(1).max(128).optional(),
  runId: z.string().min(1).max(128),
  unitId: z.string().min(1).max(128),
  phase: z.enum(["worker", "review", "continuation"]),
  poolKey: z.string().min(1).max(64),
  lab: z.string().min(1).max(64).optional(),
  modelId: z.string().min(1).max(160).optional(),
  bbSlots: z.number().int().min(1).optional(),
  pesadoClass: z.enum(["normal", "light", "none"]).optional(),
  ownedPaths: z.array(z.string().min(1).max(512)).max(256).optional(),
  expiresAtMs: z.number().finite().optional(),
  cancelled: z.boolean().optional(),
  countedInSample: z.boolean().optional(),
});

const ArbiterRequestUnitSchema = z.strictObject({
  id: z.string().min(1).max(128),
  runId: z.string().min(1).max(128).optional(),
  tier: z.enum(["T1", "T2", "T3"]).optional(),
  ownedPaths: z.array(z.string().min(1).max(512)).max(256).optional(),
  pesadoClass: z.enum(["normal", "light", "none"]).optional(),
  bbSlots: z.number().int().min(1).optional(),
  routes: z.array(ArbiterRouteSchema).max(64).optional(),
  authorLabs: z.array(z.string().min(1).max(64)).max(16).optional(),
});

const ArbiterTicketSchema = z.strictObject({
  id: z.string().min(1).max(128),
  seq: z.number().int().min(0).optional(),
  phase: z.enum(["worker", "review", "continuation"]),
  runId: z.string().min(1).max(128).optional(),
  tier: z.enum(["T1", "T2", "T3"]).optional(),
  routes: z.array(ArbiterRouteSchema).max(64),
  authorLabs: z.array(z.string().min(1).max(64)).max(16),
  dualReview: z.boolean(),
  units: z.array(ArbiterRequestUnitSchema).max(64),
  status: z.enum(["waiting", "parked", "cancelled"]).optional(),
  enqueuedAtMs: z.number().finite().optional(),
  reworkRound: z.number().int().min(0).optional(),
});

const ArbiterLedgerSchema = z.strictObject({
  epoch: z.number().int().min(0),
  leases: z.array(ArbiterLeaseSchema).max(256),
  tickets: z.array(ArbiterTicketSchema).max(256),
  claims: z.array(ArbiterClaimSchema).max(256),
});

const ArbiterRequestSchema = z.strictObject({
  id: z.string().min(1).max(128),
  seq: z.number().int().min(0).optional(),
  phase: z.enum(["worker", "review", "continuation"]),
  runId: z.string().min(1).max(128).optional(),
  tier: z.enum(["T1", "T2", "T3"]).optional(),
  routes: z.array(ArbiterRouteSchema).max(64),
  authorLabs: z.array(z.string().min(1).max(64)).max(16),
  dualReview: z.boolean(),
  units: z.array(ArbiterRequestUnitSchema).max(64),
  enqueuedAtMs: z.number().finite().optional(),
  reworkRound: z.number().int().min(0).optional(),
});

export const CapacityDecideInputSchema = z.strictObject({
  version: z.literal(1),
  hostId: SafeHostIdSchema.optional(),
  sample: z.unknown().nullable().optional(),
  ledger: ArbiterLedgerSchema,
  request: ArbiterRequestSchema,
});

export type CapacityDecideInput = z.infer<typeof CapacityDecideInputSchema>;

export interface CapacityDecideResult {
  version: 1;
  hostId: string;
  revision: number;
  epoch: number;
  grants: ArbiterDecision["grants"];
  held: ArbiterDecision["held"];
  reason: string;
  expiresAtMs: number | null;
}

export interface CapacityServiceDeps {
  store: Pick<
    ReturnType<typeof createHarnessStore>,
    "getCapacityConfig" | "updateCapacityConfig" | "getCapacityTelemetry" | "getStoredLegacyExecutionPolicy"
  >;
  hostId: string;
  authorizedHostIds?: readonly string[];
  engineLimits?: Partial<CapacityEngineLimits>;
  maxSampleAgeMs?: number;
  now?: () => number;
  readSample?: (hostId: string) => Promise<SensorCapacitySample | null>;
}

export interface CapacityService {
  capacity_status: (input?: { hostId?: string } | null) => Promise<CapacityStatusResponse>;
  capacity_update: (input: CapacityUpdateInput) => Promise<CapacityStatusResponse>;
  capacity_control: (input: CapacityControlInput) => Promise<CapacityStatusResponse>;
  capacity_decide: (input: CapacityDecideInput) => Promise<CapacityDecideResult>;
}

function clampEngineLimits(raw?: Partial<CapacityEngineLimits>): CapacityEngineLimits {
  const clamp = (val: number | undefined, min: number, max: number) => {
    if (typeof val !== "number" || !Number.isInteger(val)) return max;
    return Math.min(max, Math.max(min, val));
  };
  return {
    maxRuns: clamp(raw?.maxRuns, CAPACITY_LIMIT_BOUNDS.maxRuns.min, CAPACITY_LIMIT_BOUNDS.maxRuns.max),
    maxWorkers: clamp(raw?.maxWorkers, CAPACITY_LIMIT_BOUNDS.maxWorkers.min, CAPACITY_LIMIT_BOUNDS.maxWorkers.max),
    slotsPerReadyAccount: clamp(
      raw?.slotsPerReadyAccount,
      CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.min,
      CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.max,
    ),
  };
}

function assertWithinEngineLimits(
  values: { maxRuns?: number; maxWorkers?: number; slotsPerReadyAccount?: number },
  engineLimits: CapacityEngineLimits,
): void {
  if (values.maxRuns !== undefined && values.maxRuns > engineLimits.maxRuns) {
    throw new CapacityValidationError(
      "engine_limit_exceeded",
      `Requested maxRuns (${values.maxRuns}) exceeds installed engine limit (${engineLimits.maxRuns}).`,
    );
  }
  if (values.maxWorkers !== undefined && values.maxWorkers > engineLimits.maxWorkers) {
    throw new CapacityValidationError(
      "engine_limit_exceeded",
      `Requested maxWorkers (${values.maxWorkers}) exceeds installed engine limit (${engineLimits.maxWorkers}).`,
    );
  }
  if (
    values.slotsPerReadyAccount !== undefined &&
    values.slotsPerReadyAccount > engineLimits.slotsPerReadyAccount
  ) {
    throw new CapacityValidationError(
      "engine_limit_exceeded",
      `Requested slotsPerReadyAccount (${values.slotsPerReadyAccount}) exceeds installed engine limit (${engineLimits.slotsPerReadyAccount}).`,
    );
  }
}

function isSensorSampleLike(value: unknown): value is SensorCapacitySample {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.sampleId === "string" &&
    typeof obj.hostId === "string" &&
    typeof obj.observedAtMs === "number"
  );
}

function toSignalQuality(q: unknown): CapacitySignalQuality {
  if (q === "ok" || q === "unsupported" || q === "unknown") {
    return q;
  }
  if (q === "degraded") {
    return "unsupported";
  }
  return "unknown";
}

function toPolicySample(sample: SensorCapacitySample): PolicyCapacitySample {
  const cpu =
    sample.cpu &&
    typeof sample.cpu.load1 === "number" &&
    typeof sample.cpu.cores === "number" &&
    typeof sample.cpu.ratio === "number"
      ? { load1: sample.cpu.load1, cores: sample.cpu.cores, ratio: sample.cpu.ratio }
      : null;

  const ram =
    sample.ram &&
    typeof sample.ram.available === "number" &&
    typeof sample.ram.total === "number"
      ? { available: sample.ram.available, total: sample.ram.total }
      : null;

  const pids =
    sample.pids &&
    typeof sample.pids.current === "number" &&
    typeof sample.pids.max === "number"
      ? { current: sample.pids.current, max: sample.pids.max }
      : null;

  const volumes = Array.isArray(sample.volumes)
    ? sample.volumes.filter(
        (v) =>
          v &&
          typeof v.id === "string" &&
          typeof v.free === "number" &&
          typeof v.total === "number",
      )
    : [];

  return {
    sampleId: sample.sampleId,
    hostId: sample.hostId,
    observedAtMs: sample.observedAtMs,
    cpu,
    ram,
    volumes,
    pids,
    bb: sample.bb ?? null,
    pools: sample.pools,
    quality: sample.quality
      ? {
          cpu: sample.quality.cpu,
          ram: sample.quality.ram,
          disk: sample.quality.volumes,
          pids: sample.quality.pids,
          bb: sample.quality.bb,
        }
      : undefined,
  };
}

function computePoolCaps(
  pools: readonly CapacityPoolSnapshot[] | null | undefined,
  policy: CapacityPolicyV1,
  blocked: boolean,
): {
  poolCaps: Record<string, { worker?: number; review?: number; continuation?: number }>;
  poolViews: CapacityPoolPhaseCap[];
} {
  const poolCaps: Record<string, { worker?: number; review?: number; continuation?: number }> = {};
  const poolViews: CapacityPoolPhaseCap[] = [];

  if (!Array.isArray(pools)) {
    return { poolCaps, poolViews };
  }

  for (const pool of pools) {
    if (!pool || typeof pool.poolKey !== "string" || !pool.poolKey.trim()) continue;
    const rawSlots = Math.max(0, Math.floor(pool.readyCount)) * policy.slotsPerReadyAccount;
    const usedPct = typeof pool.usedPercent === "number" && Number.isFinite(pool.usedPercent)
      ? pool.usedPercent
      : null;

    let baseCap = 0;
    let workerCap = 0;
    let reviewCap = 0;
    let continuationCap = 0;

    if (!blocked && !pool.exhausted && rawSlots > 0) {
      if (usedPct === null) {
        baseCap = rawSlots;
        workerCap = baseCap;
        reviewCap = baseCap;
        continuationCap = baseCap;
      } else if (usedPct >= 95) {
        baseCap = 0;
      } else if (usedPct >= 80) {
        baseCap = Math.max(1, Math.floor(rawSlots / 2));
        workerCap = 0;
        reviewCap = baseCap;
        continuationCap = baseCap;
      } else if (usedPct >= 60) {
        baseCap = Math.max(1, Math.floor(rawSlots / 2));
        workerCap = baseCap;
        reviewCap = baseCap;
        continuationCap = baseCap;
      } else {
        baseCap = rawSlots;
        workerCap = baseCap;
        reviewCap = baseCap;
        continuationCap = baseCap;
      }

      if (policy.mode === "paused" || policy.mode === "draining") {
        workerCap = 0;
      }
    }

    poolCaps[pool.poolKey] = {
      worker: workerCap,
      review: reviewCap,
      continuation: continuationCap,
    };
    poolViews.push({
      poolKey: pool.poolKey,
      usedPercent: usedPct,
      readyAccounts: Math.max(0, Math.floor(pool.readyCount)),
      workerCap,
      reviewCap,
      continuationCap,
      quality: pool.state === "unknown" ? "unknown" : "ok",
    });
  }

  return { poolCaps, poolViews };
}

function isBbInventoryComplete(sample: SensorCapacitySample | null): boolean {
  if (!sample || !sample.bb) return false;
  const explicitComplete = (sample.bb as { complete?: unknown }).complete;
  if (explicitComplete === false) return false;
  if (sample.quality?.bb !== "ok") return false;
  return typeof sample.bb.hostUsed === "number" && Number.isFinite(sample.bb.hostUsed);
}

function toSampleView(
  sample: SensorCapacitySample,
  poolViews: CapacityPoolPhaseCap[],
): CapacitySampleView {
  const volumes = Array.isArray(sample.volumes)
    ? sample.volumes.map((v) => ({
        id: v.id,
        free: typeof v.free === "number" ? v.free : null,
        total: typeof v.total === "number" ? v.total : null,
        quality: sample.quality ? toSignalQuality(sample.quality.volumes) : undefined,
      }))
    : [];

  return {
    sampleId: sample.sampleId,
    hostId: sample.hostId,
    observedAtMs: Number.isFinite(sample.observedAtMs) ? sample.observedAtMs : null,
    cpu: {
      load1: sample.cpu?.load1 ?? null,
      cores: sample.cpu?.cores ?? null,
      ratio: sample.cpu?.ratio ?? null,
      quality: sample.quality ? toSignalQuality(sample.quality.cpu) : undefined,
    },
    ram: {
      available: sample.ram?.available ?? null,
      total: sample.ram?.total ?? null,
      quality: sample.quality ? toSignalQuality(sample.quality.ram) : undefined,
    },
    volumes,
    pids: {
      current: sample.pids?.current ?? null,
      max: sample.pids?.max ?? null,
      quality: sample.quality ? toSignalQuality(sample.quality.pids) : undefined,
    },
    bb: {
      globalLimit: sample.bb?.globalLimit ?? null,
      hostLimit: sample.bb?.hostLimit ?? null,
      globalUsed: sample.bb?.globalUsed ?? null,
      hostUsed: sample.bb?.hostUsed ?? null,
      complete: isBbInventoryComplete(sample),
      quality: sample.quality ? toSignalQuality(sample.quality.bb) : undefined,
    },
    pools: poolViews,
    quality: {
      overall: sample.quality ? toSignalQuality(sample.quality.overall) : "unknown",
      cpu: sample.quality ? toSignalQuality(sample.quality.cpu) : "unknown",
      ram: sample.quality ? toSignalQuality(sample.quality.ram) : "unknown",
      disk: sample.quality ? toSignalQuality(sample.quality.volumes) : "unknown",
      pids: sample.quality ? toSignalQuality(sample.quality.pids) : "unknown",
      bb: sample.quality ? toSignalQuality(sample.quality.bb) : "unknown",
      pools: sample.quality ? toSignalQuality(sample.quality.pools) : "unknown",
    },
  };
}

function isUnknownPolicyReason(reason: string): boolean {
  return (
    reason === "cpu_unknown" ||
    reason === "ram_unknown" ||
    reason === "disk_unknown" ||
    reason === "pids_unknown" ||
    reason === "bb_unknown" ||
    reason === "invalid_sample"
  );
}

function toArbiterSample(
  sample: SensorCapacitySample,
  hostBlocked: boolean,
  hostReason?: string,
  maxWorkersOverride?: number,
  maxRunsOverride?: number,
): ArbiterSample {
  const pools: Record<string, ArbiterPoolSample> = {};
  if (Array.isArray(sample.pools)) {
    for (const p of sample.pools) {
      if (!p || typeof p.poolKey !== "string" || !p.poolKey.trim()) continue;
      pools[p.poolKey] = {
        readyCount: p.readyCount,
        usedPercent: p.usedPercent,
        available: !p.exhausted && p.readyCount > 0,
        quality: sample.quality?.pools === "unknown" || p.state === "unknown" ? "unknown" : "ok",
      };
    }
  }
  const bbOk =
    sample.quality?.bb !== "unknown" &&
    typeof sample.bb?.globalLimit === "number" &&
    typeof sample.bb?.hostLimit === "number" &&
    typeof sample.bb?.globalUsed === "number" &&
    typeof sample.bb?.hostUsed === "number";

  return {
    observedAtMs: sample.observedAtMs,
    bb: bbOk
      ? {
          globalLimit: sample.bb.globalLimit!,
          hostLimit: sample.bb.hostLimit!,
          globalUsed: sample.bb.globalUsed!,
          hostUsed: sample.bb.hostUsed!,
          quality: "ok",
        }
      : {
          globalLimit: Number.NaN,
          hostLimit: Number.NaN,
          globalUsed: Number.NaN,
          hostUsed: Number.NaN,
          quality: "unknown",
        },
    pools,
    hostPressure: {
      blocked: hostBlocked,
      ...(hostReason ? { reason: hostReason } : {}),
      ...(maxWorkersOverride !== undefined ? { maxWorkersOverride } : {}),
      ...(maxRunsOverride !== undefined ? { maxRunsOverride } : {}),
    },
  };
}

export function createCapacityService(deps: CapacityServiceDeps): CapacityService {
  const defaultHostId = SafeHostIdSchema.parse(deps.hostId);
  const authorizedHosts = new Set<string>([
    defaultHostId,
    ...(deps.authorizedHostIds ?? []).map((id) => SafeHostIdSchema.parse(id)),
  ]);
  const engineLimits = clampEngineLimits(deps.engineLimits);
  const maxSampleAgeMs = deps.maxSampleAgeMs ?? DEFAULT_MAX_SAMPLE_AGE_MS;
  const nowFn = deps.now ?? (() => Date.now());

  function authorizeHost(requested?: string): string {
    if (requested === undefined) return defaultHostId;
    const parsed = SafeHostIdSchema.safeParse(requested);
    if (!parsed.success || !authorizedHosts.has(parsed.data)) {
      throw new CapacityHostMismatchError(defaultHostId, requested);
    }
    return parsed.data;
  }

  async function readLegacyExecutionPolicy(): Promise<LegacyExecutionPolicyInput | null> {
    try {
      const legacy = await deps.store.getStoredLegacyExecutionPolicy();
      if (!legacy) return null;
      const rawMaxSlots = legacy.maxSlots;
      const clampedMaxSlots =
        typeof rawMaxSlots === "number" && Number.isInteger(rawMaxSlots)
          ? Math.min(rawMaxSlots, engineLimits.maxWorkers)
          : rawMaxSlots;
      return {
        maxSlots: clampedMaxSlots,
        intakeAutoLaunch: legacy.intakeAutoLaunch,
      };
    } catch {
      return null;
    }
  }

  function buildStatusResponse(
    hostId: string,
    config: CapacityConfigRecordV1,
    telemetry: CapacityTelemetryRecordV1 | undefined,
    sampleOverride?: SensorCapacitySample | null,
  ): CapacityStatusResponse {
    const policy = config.policy;
    const queue: CapacityQueueSummary = telemetry?.queue
      ? structuredClone(telemetry.queue)
      : { ready: 0, running: 0, held: 0 };

    const rawSample = sampleOverride !== undefined ? sampleOverride : telemetry?.sample;
    const sensorSample = isSensorSampleLike(rawSample) ? rawSample : null;

    if (sensorSample && sensorSample.hostId !== hostId) {
      throw new CapacityHostMismatchError(hostId, sensorSample.hostId);
    }

    const drainTargetCount = config.drain?.targetCount ?? 0;
    const drainInventoryComplete = isBbInventoryComplete(sensorSample) && queue.complete !== false;
    const drainActiveCount = drainInventoryComplete
      ? Math.max(queue.running, sensorSample!.bb.hostUsed!)
      : null;
    const drain: CapacityDrainProgress | undefined =
      policy.mode === "draining" || config.drain
        ? {
            activeCount: drainActiveCount,
            targetCount: drainTargetCount,
            complete: drainInventoryComplete && drainActiveCount !== null && drainActiveCount <= drainTargetCount,
          }
        : undefined;

    if (!sensorSample) {
      const decision: CapacityDecisionView = {
        epoch: telemetry?.lastDecision?.epoch ?? 0,
        grants: [],
        held: [],
        reason: "capacity_unknown",
        expiresAtMs: null,
      };
      return {
        version: 1,
        hostId,
        revision: policy.revision,
        policy: structuredClone(policy),
        sample: null,
        limits: {
          maxRuns: 0,
          maxWorkers: 0,
          poolCaps: {},
        },
        queue,
        decision,
        ...(drain ? { drain } : {}),
        sensorReasons: { host: "Sem amostra de capacidade disponível." },
      };
    }

    const nowMs = nowFn();
    const policySample = toPolicySample(sensorSample);
    const policyDecision = decideCapacity(
      policy,
      policySample,
      telemetry?.hysteresis ?? null,
      { nowMs, maxSampleAgeMs },
    );

    const isStale = policyDecision.reason === "stale_sample";
    const isUnknown =
      !isStale &&
      (sensorSample.blocked ||
        sensorSample.quality?.overall === "blocked" ||
        sensorSample.quality?.pools === "unknown" ||
        sensorSample.pools === null ||
        isUnknownPolicyReason(policyDecision.reason));

    const blocked = isStale || isUnknown || !policyDecision.allowNewEntries;
    const { poolCaps, poolViews } = computePoolCaps(
      sensorSample.pools,
      policy,
      isStale || isUnknown,
    );
    const sampleView = toSampleView(sensorSample, poolViews);

    let effectiveMaxRuns = 0;
    let effectiveMaxWorkers = 0;
    if (!isStale && !isUnknown) {
      effectiveMaxRuns = Math.min(policyDecision.budget.maxRuns, engineLimits.maxRuns);
      effectiveMaxWorkers = Math.min(policyDecision.budget.maxWorkers, engineLimits.maxWorkers);
      if (typeof sensorSample.bb?.hostLimit === "number" && Number.isFinite(sensorSample.bb.hostLimit)) {
        effectiveMaxWorkers = Math.min(effectiveMaxWorkers, Math.max(0, Math.floor(sensorSample.bb.hostLimit)));
      }
      if (typeof sensorSample.bb?.globalLimit === "number" && Number.isFinite(sensorSample.bb.globalLimit)) {
        effectiveMaxWorkers = Math.min(effectiveMaxWorkers, Math.max(0, Math.floor(sensorSample.bb.globalLimit)));
      }
    }

    const decisionReason = isStale
      ? "stale_sample"
      : isUnknown
        ? "capacity_unknown"
        : telemetry?.lastDecision?.reason && !blocked
          ? telemetry.lastDecision.reason
          : policyDecision.reason;

    const decision: CapacityDecisionView =
      !isStale && !isUnknown && telemetry?.lastDecision
        ? {
            ...structuredClone(telemetry.lastDecision),
            reason: decisionReason,
          }
        : {
            epoch: telemetry?.lastDecision?.epoch ?? 0,
            grants: [],
            held: [],
            reason: decisionReason,
            expiresAtMs: isStale || isUnknown ? null : sensorSample.observedAtMs + maxSampleAgeMs,
          };

    const sensorReasons =
      sensorSample.sensorReasons && Object.keys(sensorSample.sensorReasons).length > 0
        ? { ...sensorSample.sensorReasons }
        : undefined;

    return {
      version: 1,
      hostId,
      revision: policy.revision,
      policy: structuredClone(policy),
      sample: sampleView,
      limits: {
        maxRuns: effectiveMaxRuns,
        maxWorkers: effectiveMaxWorkers,
        poolCaps,
      },
      queue,
      decision,
      ...(drain ? { drain } : {}),
      ...(sensorReasons ? { sensorReasons } : {}),
    };
  }

  return {
    async capacity_status(input?: { hostId?: string } | null): Promise<CapacityStatusResponse> {
      const parsedInput = CapacityStatusInputSchema.parse(input);
      const hostId = authorizeHost(parsedInput?.hostId);
      const legacy = await readLegacyExecutionPolicy();
      const { record } = await deps.store.getCapacityConfig(hostId, legacy);
      const telemetry = await deps.store.getCapacityTelemetry(hostId);
      const sampleOverride = deps.readSample ? await deps.readSample(hostId) : undefined;
      return buildStatusResponse(hostId, record, telemetry, sampleOverride);
    },

    async capacity_update(input: CapacityUpdateInput): Promise<CapacityStatusResponse> {
      if (input && typeof input === "object" && "patch" in input && input.patch && typeof input.patch === "object") {
        for (const key of Object.keys(input.patch as Record<string, unknown>)) {
          if (LEGACY_FORBIDDEN_PATCH_KEYS.has(key)) {
            throw new CapacityValidationError(
              "legacy_field_rejected",
              `Legacy executionPolicy field "${key}" is not allowed in capacity_update and cannot activate the pump.`,
            );
          }
        }
      }
      const parsed = CapacityUpdateInputSchema.parse(input);
      assertWithinEngineLimits(parsed.patch, engineLimits);
      const hostId = authorizeHost(parsed.hostId);
      const legacy = await readLegacyExecutionPolicy();
      const nowMs = nowFn();

      const updated = await deps.store.updateCapacityConfig(
        hostId,
        parsed.expectedRevision,
        (current) => {
          const nextPolicy = applyCapacityPolicyPatch(current.policy, parsed.patch);
          assertWithinEngineLimits(nextPolicy, engineLimits);
          return {
            ...current,
            policy: nextPolicy,
            updatedAtMs: nowMs,
          };
        },
        { legacyExecutionPolicy: legacy },
      );

      const telemetry = await deps.store.getCapacityTelemetry(hostId);
      const sampleOverride = deps.readSample ? await deps.readSample(hostId) : undefined;
      return buildStatusResponse(hostId, updated, telemetry, sampleOverride);
    },

    async capacity_control(input: CapacityControlInput): Promise<CapacityStatusResponse> {
      const parsed = CapacityControlInputSchema.parse(input);
      const hostId = authorizeHost(parsed.hostId);
      const legacy = await readLegacyExecutionPolicy();
      const nowMs = nowFn();

      const nextMode: Record<CapacityControlAction, CapacityPolicyV1["mode"]> = {
        pause: "paused",
        resume: "ready",
        drain: "draining",
      };

      const updated = await deps.store.updateCapacityConfig(
        hostId,
        parsed.expectedRevision,
        (current) => {
          const nextPolicy = applyCapacityPolicyPatch(current.policy, {
            mode: nextMode[parsed.action],
          });
          return {
            ...current,
            policy: nextPolicy,
            drain:
              parsed.action === "drain"
                ? { targetCount: parsed.targetCount ?? 0, requestedAtMs: nowMs }
                : null,
            updatedAtMs: nowMs,
          };
        },
        { legacyExecutionPolicy: legacy },
      );

      const telemetry = await deps.store.getCapacityTelemetry(hostId);
      const sampleOverride = deps.readSample ? await deps.readSample(hostId) : undefined;
      return buildStatusResponse(hostId, updated, telemetry, sampleOverride);
    },

    async capacity_decide(input: CapacityDecideInput): Promise<CapacityDecideResult> {
      const parsed = CapacityDecideInputSchema.parse(input);
      const hostId = authorizeHost(parsed.hostId);
      const legacy = await readLegacyExecutionPolicy();
      const { record } = await deps.store.getCapacityConfig(hostId, legacy);
      const telemetry = await deps.store.getCapacityTelemetry(hostId);

      const rawSample = parsed.sample !== undefined ? parsed.sample : telemetry?.sample;
      const sensorSample = isSensorSampleLike(rawSample) ? rawSample : null;

      if (sensorSample && sensorSample.hostId !== hostId) {
        throw new CapacityHostMismatchError(hostId, sensorSample.hostId);
      }

      const ledger: ArbiterLedger = parsed.ledger;
      const request: ArbiterRequest = parsed.request;

      if (!sensorSample) {
        return {
          version: 1,
          hostId,
          revision: record.policy.revision,
          epoch: ledger.epoch,
          grants: [],
          held: request.units.map((u) => ({
            id: request.id,
            unitId: u.id,
            phase: request.phase,
            reason: "capacity_unknown",
            classification: "transient",
            reevaluationTrigger: "on_sample_refresh",
            preservedSeniority: request.phase === "review",
          })),
          reason: "capacity_unknown",
          expiresAtMs: null,
        };
      }

      const nowMs = nowFn();
      const policySample = toPolicySample(sensorSample);
      const policyDecision = decideCapacity(
        record.policy,
        policySample,
        telemetry?.hysteresis ?? null,
        { nowMs, maxSampleAgeMs },
      );

      if (policyDecision.reason === "stale_sample") {
        return {
          version: 1,
          hostId,
          revision: record.policy.revision,
          epoch: ledger.epoch,
          grants: [],
          held: request.units.map((u) => ({
            id: request.id,
            unitId: u.id,
            phase: request.phase,
            reason: "capacity_unknown",
            classification: "transient",
            reevaluationTrigger: "on_sample_refresh",
            preservedSeniority: request.phase === "review",
          })),
          reason: "stale_sample",
          expiresAtMs: null,
        };
      }

      const isUnknown =
        sensorSample.blocked ||
        sensorSample.quality?.overall === "blocked" ||
        sensorSample.quality?.pools === "unknown" ||
        sensorSample.pools === null ||
        isUnknownPolicyReason(policyDecision.reason);

      if (isUnknown) {
        return {
          version: 1,
          hostId,
          revision: record.policy.revision,
          epoch: ledger.epoch,
          grants: [],
          held: request.units.map((u) => ({
            id: request.id,
            unitId: u.id,
            phase: request.phase,
            reason: "capacity_unknown",
            classification: "transient",
            reevaluationTrigger: "on_sample_refresh",
            preservedSeniority: request.phase === "review",
          })),
          reason: "capacity_unknown",
          expiresAtMs: null,
        };
      }

      const effectiveMaxRuns = Math.min(record.policy.maxRuns, engineLimits.maxRuns);
      const effectiveMaxWorkers = Math.min(record.policy.maxWorkers, engineLimits.maxWorkers);
      const arbiterPolicy: ArbiterPolicy = {
        profile: record.policy.profile,
        mode: record.policy.mode,
        maxRuns: effectiveMaxRuns,
        maxWorkers: effectiveMaxWorkers,
        slotsPerReadyAccount: Math.min(
          record.policy.slotsPerReadyAccount,
          engineLimits.slotsPerReadyAccount,
        ),
      };

      const hostBlocked = !policyDecision.allowNewEntries && policyDecision.severity !== "normal";
      const arbiterSample = toArbiterSample(
        sensorSample,
        hostBlocked,
        hostBlocked ? policyDecision.reason : undefined,
        policyDecision.budget.maxWorkers > 0
          ? Math.min(policyDecision.budget.maxWorkers, effectiveMaxWorkers)
          : undefined,
        policyDecision.budget.maxRuns > 0
          ? Math.min(policyDecision.budget.maxRuns, effectiveMaxRuns)
          : undefined,
      );

      const decision = arbitratePhase({
        policy: arbiterPolicy,
        sample: arbiterSample,
        ledger,
        request,
      });

      return {
        version: 1,
        hostId,
        revision: record.policy.revision,
        epoch: decision.epoch,
        grants: decision.grants,
        held: decision.held,
        reason: decision.reason,
        expiresAtMs: sensorSample.observedAtMs + maxSampleAgeMs,
      };
    },
  };
}
