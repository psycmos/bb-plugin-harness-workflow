import { z } from "zod";

export const CAPACITY_GIB_BYTES = 1024 ** 3;
export const DEFAULT_DISK_FLOOR_GIB = 40;
export const MAX_DECLARED_ROOTS = 32;
export const MAX_DECLARED_ROOT_LENGTH = 512;

const WINDOWS_ABS_ROOT_RE = /^[A-Za-z]:[\\/]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export function isValidDeclaredRoot(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DECLARED_ROOT_LENGTH) return false;
  if (CONTROL_CHAR_RE.test(trimmed)) return false;
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) return false;
  return trimmed.startsWith("/") || WINDOWS_ABS_ROOT_RE.test(trimmed);
}

export function normalizeDeclaredRoot(raw: string): string {
  const trimmed = raw.trim();
  if (!isValidDeclaredRoot(trimmed)) {
    throw new Error(`Invalid declared root path: ${raw}`);
  }
  if (trimmed === "/") return "/";
  if (WINDOWS_ABS_ROOT_RE.test(trimmed)) {
    const normalized = trimmed.replace(/[\\/]+$/, "");
    return normalized.length === 2 ? `${normalized}\\` : normalized;
  }
  return trimmed.replace(/\/+$/, "") || "/";
}

export const DeclaredRootSchema = z
  .string()
  .refine((value) => isValidDeclaredRoot(value), {
    message: "Declared root must be a safe absolute path without traversal or control characters.",
  })
  .transform((value) => normalizeDeclaredRoot(value));

export const DeclaredRootsSchema = z
  .array(DeclaredRootSchema)
  .max(MAX_DECLARED_ROOTS)
  .transform((roots) => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
      if (!seen.has(root)) {
        seen.add(root);
        unique.push(root);
      }
    }
    return unique;
  });

export const CAPACITY_LIMIT_BOUNDS = {
  maxRuns: { min: 1, max: 12 },
  maxWorkers: { min: 1, max: 24 },
  slotsPerReadyAccount: { min: 1, max: 4 },
} as const;

export const CapacityProfileSchema = z.enum(["eco", "balanced", "turbo", "custom"]);
export type CapacityProfile = z.infer<typeof CapacityProfileSchema>;

export const CapacityPresetProfileSchema = z.enum(["eco", "balanced", "turbo"]);
export type CapacityPresetProfile = z.infer<typeof CapacityPresetProfileSchema>;

export const CapacityModeSchema = z.enum(["ready", "paused", "draining"]);
export type CapacityMode = z.infer<typeof CapacityModeSchema>;

export const CapacitySensorQualitySchema = z.enum(["ok", "unsupported", "unknown"]);
export type CapacitySensorQuality = z.infer<typeof CapacitySensorQualitySchema>;

export const CapacityFloorSchema = z.strictObject({
  pct: z.number().finite().min(0).lt(100),
  gib: z.number().finite().min(0),
});
export type CapacityFloor = z.infer<typeof CapacityFloorSchema>;

export const CapacityHysteresisConfigSchema = z.strictObject({
  gapPct: z.number().finite().gt(0).lt(100),
  recoverSamples: z.number().int().min(1),
});
export type CapacityHysteresisConfig = z.infer<typeof CapacityHysteresisConfigSchema>;

export interface CapacityPresetThresholds {
  readonly targetPct: number;
  readonly pidMaxPct: number;
  readonly ramFloor: Readonly<CapacityFloor>;
  readonly diskFloor: Readonly<CapacityFloor>;
}

export const CAPACITY_PRESETS: Readonly<Record<CapacityPresetProfile, CapacityPresetThresholds>> = {
  eco: {
    targetPct: 50,
    pidMaxPct: 50,
    ramFloor: { pct: 50, gib: 0 },
    diskFloor: { pct: 50, gib: DEFAULT_DISK_FLOOR_GIB },
  },
  balanced: {
    targetPct: 75,
    pidMaxPct: 75,
    ramFloor: { pct: 25, gib: 0 },
    diskFloor: { pct: 25, gib: DEFAULT_DISK_FLOOR_GIB },
  },
  turbo: {
    targetPct: 90,
    pidMaxPct: 90,
    ramFloor: { pct: 10, gib: 0 },
    diskFloor: { pct: 10, gib: DEFAULT_DISK_FLOOR_GIB },
  },
};

export const SafeBbHostIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:-]+$/, "BB host identifier must contain only [a-zA-Z0-9._:-]");

export const CapacityPolicyV1FieldsSchema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().min(0),
  profile: CapacityProfileSchema,
  targetPct: z.number().finite().gt(0).lte(100),
  ramFloor: CapacityFloorSchema,
  diskFloor: CapacityFloorSchema,
  pidMaxPct: z.number().finite().gt(0).lte(100),
  maxRuns: z.number().int().min(CAPACITY_LIMIT_BOUNDS.maxRuns.min).max(CAPACITY_LIMIT_BOUNDS.maxRuns.max),
  maxWorkers: z.number().int().min(CAPACITY_LIMIT_BOUNDS.maxWorkers.min).max(CAPACITY_LIMIT_BOUNDS.maxWorkers.max),
  slotsPerReadyAccount: z
    .number()
    .int()
    .min(CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.min)
    .max(CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.max),
  hysteresis: CapacityHysteresisConfigSchema,
  pumpEnabled: z.boolean(),
  autoPlanEnabled: z.boolean(),
  mode: CapacityModeSchema,
  declaredRoots: DeclaredRootsSchema.default([]),
  bbHostId: SafeBbHostIdSchema.nullable().optional(),
});

export const CapacityPolicyV1Schema = CapacityPolicyV1FieldsSchema.superRefine((policy, ctx) => {
  const { gapPct } = policy.hysteresis;

  if (policy.targetPct - gapPct <= 0) {
    ctx.addIssue({
      code: "custom",
      path: ["hysteresis", "gapPct"],
      message: "CPU targetPct minus hysteresis.gapPct must be > 0 for recovery to be possible.",
    });
  }
  if (policy.pidMaxPct - gapPct <= 0) {
    ctx.addIssue({
      code: "custom",
      path: ["pidMaxPct"],
      message: "pidMaxPct minus hysteresis.gapPct must be > 0 for recovery to be possible.",
    });
  }
  if (policy.ramFloor.pct + gapPct >= 100) {
    ctx.addIssue({
      code: "custom",
      path: ["ramFloor", "pct"],
      message: "ramFloor.pct plus hysteresis.gapPct must be < 100 for recovery to be possible.",
    });
  }
  if (policy.diskFloor.pct + gapPct >= 100) {
    ctx.addIssue({
      code: "custom",
      path: ["diskFloor", "pct"],
      message: "diskFloor.pct plus hysteresis.gapPct must be < 100 for recovery to be possible.",
    });
  }
});

export type CapacityPolicyV1 = z.infer<typeof CapacityPolicyV1Schema>;

export const CapacityPolicyPatchSchema = z.strictObject({
  profile: CapacityProfileSchema.optional(),
  targetPct: z.number().finite().gt(0).lte(100).optional(),
  ramFloor: CapacityFloorSchema.optional(),
  diskFloor: CapacityFloorSchema.optional(),
  pidMaxPct: z.number().finite().gt(0).lte(100).optional(),
  maxRuns: z.number().int().min(CAPACITY_LIMIT_BOUNDS.maxRuns.min).max(CAPACITY_LIMIT_BOUNDS.maxRuns.max).optional(),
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
  pumpEnabled: z.boolean().optional(),
  autoPlanEnabled: z.boolean().optional(),
  mode: CapacityModeSchema.optional(),
  declaredRoots: DeclaredRootsSchema.optional(),
  bbHostId: SafeBbHostIdSchema.nullable().optional(),
});

export type CapacityPolicyPatch = z.infer<typeof CapacityPolicyPatchSchema>;

export const DEFAULT_CAPACITY_POLICY: Readonly<CapacityPolicyV1> = Object.freeze({
  version: 1,
  revision: 0,
  profile: "balanced",
  targetPct: CAPACITY_PRESETS.balanced.targetPct,
  ramFloor: { ...CAPACITY_PRESETS.balanced.ramFloor },
  diskFloor: { ...CAPACITY_PRESETS.balanced.diskFloor },
  pidMaxPct: CAPACITY_PRESETS.balanced.pidMaxPct,
  maxRuns: 6,
  maxWorkers: 16,
  slotsPerReadyAccount: 2,
  hysteresis: {
    gapPct: 3,
    recoverSamples: 3,
  },
  pumpEnabled: false,
  autoPlanEnabled: false,
  mode: "ready",
  declaredRoots: [],
});

export function resolveDeclaredDiskRoots(
  policy: Pick<CapacityPolicyV1, "declaredRoots">,
  extraRoots: readonly string[] = [],
): string[] {
  return DeclaredRootsSchema.parse([...(policy.declaredRoots ?? []), ...extraRoots]);
}

export function createDefaultCapacityPolicy(): CapacityPolicyV1 {
  return structuredClone(DEFAULT_CAPACITY_POLICY);
}

function thresholdsMatchPreset(
  policy: Pick<CapacityPolicyV1, "targetPct" | "pidMaxPct" | "ramFloor" | "diskFloor">,
  presetName: CapacityPresetProfile,
): boolean {
  const preset = CAPACITY_PRESETS[presetName];
  return (
    policy.targetPct === preset.targetPct &&
    policy.pidMaxPct === preset.pidMaxPct &&
    policy.ramFloor.pct === preset.ramFloor.pct &&
    policy.ramFloor.gib === preset.ramFloor.gib &&
    policy.diskFloor.pct === preset.diskFloor.pct &&
    policy.diskFloor.gib === preset.diskFloor.gib
  );
}

/**
 * Applies a preset profile's thresholds without altering switches, maintenance mode,
 * manual concurrency limits, or hysteresis parameters.
 */
export function applyCapacityProfile(
  current: CapacityPolicyV1,
  profile: CapacityPresetProfile,
): CapacityPolicyV1 {
  const validCurrent = CapacityPolicyV1Schema.parse(current);
  const validProfile = CapacityPresetProfileSchema.parse(profile);
  const preset = CAPACITY_PRESETS[validProfile];

  return CapacityPolicyV1Schema.parse({
    ...validCurrent,
    revision: validCurrent.revision + 1,
    profile: validProfile,
    targetPct: preset.targetPct,
    pidMaxPct: preset.pidMaxPct,
    ramFloor: { ...preset.ramFloor },
    diskFloor: { ...preset.diskFloor },
  });
}

/**
 * Applies a strict partial patch with monotonic revision bump.
 * - Selecting a preset applies only preset thresholds (preserving switches, mode, manual limits).
 * - Modifying any threshold away from the active preset transitions `profile` to `"custom"`.
 */
export function applyCapacityPolicyPatch(
  current: CapacityPolicyV1,
  rawPatch: CapacityPolicyPatch,
): CapacityPolicyV1 {
  const validCurrent = CapacityPolicyV1Schema.parse(current);
  const patch = CapacityPolicyPatchSchema.parse(rawPatch);

  let next: CapacityPolicyV1 = structuredClone(validCurrent);

  const requestedPreset =
    patch.profile !== undefined && patch.profile !== "custom" ? patch.profile : undefined;
  if (requestedPreset) {
    const preset = CAPACITY_PRESETS[requestedPreset];
    next.profile = requestedPreset;
    next.targetPct = preset.targetPct;
    next.pidMaxPct = preset.pidMaxPct;
    next.ramFloor = { ...preset.ramFloor };
    next.diskFloor = { ...preset.diskFloor };
  } else if (patch.profile === "custom") {
    next.profile = "custom";
  }

  let thresholdPatched = false;
  if (patch.targetPct !== undefined) {
    next.targetPct = patch.targetPct;
    thresholdPatched = true;
  }
  if (patch.pidMaxPct !== undefined) {
    next.pidMaxPct = patch.pidMaxPct;
    thresholdPatched = true;
  }
  if (patch.ramFloor !== undefined) {
    next.ramFloor = { ...patch.ramFloor };
    thresholdPatched = true;
  }
  if (patch.diskFloor !== undefined) {
    next.diskFloor = { ...patch.diskFloor };
    thresholdPatched = true;
  }

  if (thresholdPatched) {
    if (next.profile === "custom" || !thresholdsMatchPreset(next, next.profile)) {
      next.profile = "custom";
    }
  }

  if (patch.maxRuns !== undefined) next.maxRuns = patch.maxRuns;
  if (patch.maxWorkers !== undefined) next.maxWorkers = patch.maxWorkers;
  if (patch.slotsPerReadyAccount !== undefined) next.slotsPerReadyAccount = patch.slotsPerReadyAccount;
  if (patch.hysteresis !== undefined) next.hysteresis = { ...patch.hysteresis };
  if (patch.pumpEnabled !== undefined) next.pumpEnabled = patch.pumpEnabled;
  if (patch.autoPlanEnabled !== undefined) next.autoPlanEnabled = patch.autoPlanEnabled;
  if (patch.mode !== undefined) next.mode = patch.mode;
  if (patch.declaredRoots !== undefined) next.declaredRoots = [...patch.declaredRoots];
  if (patch.bbHostId !== undefined) next.bbHostId = patch.bbHostId;

  next.revision = validCurrent.revision + 1;
  return CapacityPolicyV1Schema.parse(next);
}

export interface LegacyExecutionPolicyInput {
  maxSlots?: unknown;
  intakeAutoLaunch?: unknown;
}

export interface CapacityMigrationReceipt {
  migratedAtRevision: number;
  sourceField: "maxSlots";
  sourceValue: number;
  targetField: "maxWorkers";
  targetValue: number;
  ignoredLegacyAutoLaunch: boolean;
}

export interface CapacityMigrationResult {
  policy: CapacityPolicyV1;
  migrated: boolean;
  receipt: CapacityMigrationReceipt | null;
}

/**
 * One-time migration of legacy `ExecutionPolicy.maxSlots` to `CapacityPolicyV1.maxWorkers`.
 * - Never re-applies once a policy or migration receipt already exists.
 * - Falls back to the default preset when no prior valid choice exists.
 * - Never promotes legacy `intakeAutoLaunch` to `pumpEnabled` or `autoPlanEnabled`.
 */
export function migrateLegacyExecutionPolicy(
  legacy?: LegacyExecutionPolicyInput | null,
  existing?: { policy?: CapacityPolicyV1; receipt?: CapacityMigrationReceipt | null } | null,
): CapacityMigrationResult {
  if (existing?.policy) {
    return {
      policy: CapacityPolicyV1Schema.parse(existing.policy),
      migrated: false,
      receipt: existing.receipt ?? null,
    };
  }
  if (existing?.receipt) {
    return {
      policy: createDefaultCapacityPolicy(),
      migrated: false,
      receipt: existing.receipt,
    };
  }

  const base = createDefaultCapacityPolicy();
  const rawMaxSlots = legacy?.maxSlots;
  const ignoredLegacyAutoLaunch = legacy?.intakeAutoLaunch === true;

  if (
    typeof rawMaxSlots === "number" &&
    Number.isInteger(rawMaxSlots) &&
    rawMaxSlots >= CAPACITY_LIMIT_BOUNDS.maxWorkers.min &&
    rawMaxSlots <= CAPACITY_LIMIT_BOUNDS.maxWorkers.max
  ) {
    const migratedPolicy = CapacityPolicyV1Schema.parse({
      ...base,
      revision: base.revision + 1,
      maxWorkers: rawMaxSlots,
      pumpEnabled: false,
      autoPlanEnabled: false,
    });
    return {
      policy: migratedPolicy,
      migrated: true,
      receipt: {
        migratedAtRevision: migratedPolicy.revision,
        sourceField: "maxSlots",
        sourceValue: rawMaxSlots,
        targetField: "maxWorkers",
        targetValue: rawMaxSlots,
        ignoredLegacyAutoLaunch,
      },
    };
  }

  return {
    policy: base,
    migrated: false,
    receipt: null,
  };
}

export type CapacityReasonCode =
  | "ok"
  | "cpu_pressure"
  | "ram_pressure"
  | "disk_pressure"
  | "pids_pressure"
  | "hysteresis_recovering"
  | "cpu_unknown"
  | "ram_unknown"
  | "disk_unknown"
  | "pids_unknown"
  | "bb_unknown"
  | "bb_limit"
  | "invalid_sample"
  | "stale_sample"
  | "ram_floor_unrecoverable"
  | "disk_floor_unrecoverable"
  | "mode_paused"
  | "mode_draining";

export type CapacitySeverity = "normal" | "pressure" | "critical";

export interface CapacitySampleCpu {
  load1: number | null;
  cores: number | null;
  ratio: number | null;
}

export interface CapacitySampleRam {
  available: number | null;
  total: number | null;
}

export interface CapacitySampleVolume {
  id: string;
  free: number;
  total: number;
  roots?: readonly string[];
}

export interface CapacitySamplePids {
  current: number | null;
  max: number | null;
}

export interface CapacitySampleBb {
  globalLimit?: number | null;
  hostLimit?: number | null;
  globalUsed?: number | null;
  hostUsed?: number | null;
}

export interface CapacitySampleQuality {
  host?: CapacitySensorQuality;
  cpu?: CapacitySensorQuality;
  ram?: CapacitySensorQuality;
  disk?: CapacitySensorQuality;
  volumes?: CapacitySensorQuality;
  pids?: CapacitySensorQuality;
  bb?: CapacitySensorQuality;
  pools?: CapacitySensorQuality;
  cgroup?: CapacitySensorQuality;
  overall?: "ok" | "degraded" | "blocked";
}

export interface CapacitySample {
  sampleId: string;
  hostId: string;
  observedAtMs: number;
  cpu?: CapacitySampleCpu | null;
  ram?: CapacitySampleRam | null;
  volumes?: ReadonlyArray<CapacitySampleVolume>;
  observedRoots?: readonly string[];
  pids?: CapacitySamplePids | null;
  bb?: CapacitySampleBb | null;
  pools?: unknown;
  quality?: CapacitySampleQuality;
  blocked?: boolean;
  blockingReasons?: readonly string[];
}

export const ResourceHysteresisStateSchema = z.strictObject({
  latched: z.boolean(),
  safeStreak: z.number().int().min(0),
  lastReason: z.string().nullable(),
});
export type ResourceHysteresisState = z.infer<typeof ResourceHysteresisStateSchema>;

export const CapacityHysteresisStateSchema = z.strictObject({
  version: z.literal(1),
  hostId: z.string().min(1),
  policyRevision: z.number().int().min(0),
  lastSampleId: z.string().nullable(),
  lastObservedAtMs: z.number().finite().nullable(),
  cpu: ResourceHysteresisStateSchema,
  ram: ResourceHysteresisStateSchema,
  pids: ResourceHysteresisStateSchema,
  volumes: z.record(z.string(), ResourceHysteresisStateSchema),
});
export type CapacityHysteresisState = z.infer<typeof CapacityHysteresisStateSchema>;

export interface CapacitySignalEvaluation {
  resource: "cpu" | "ram" | "disk" | "pids" | "bb" | "sample" | "mode";
  volumeId?: string;
  severity: CapacitySeverity;
  reason: CapacityReasonCode;
  observedValue: number | null;
  limitValue: number | null;
  recoverValue: number | null;
  unit: "pct" | "bytes" | "count" | "ms";
}

export interface CapacityDecisionBudget {
  maxRuns: number;
  maxWorkers: number;
  slotsPerReadyAccount: number;
}

export interface CapacityDecision {
  severity: CapacitySeverity;
  reason: CapacityReasonCode;
  allowNewEntries: boolean;
  allowAutomation: boolean;
  allowContinuations: boolean;
  killActive: false;
  budget: CapacityDecisionBudget;
  limitingFactor: CapacitySignalEvaluation | null;
  signals: CapacitySignalEvaluation[];
  state: CapacityHysteresisState;
  revisionReset: boolean;
}

export interface DecideCapacityOptions {
  nowMs?: number;
  maxSampleAgeMs?: number;
}

function emptyResourceState(): ResourceHysteresisState {
  return { latched: false, safeStreak: 0, lastReason: null };
}

export function createInitialHysteresisState(
  hostId: string,
  policyRevision: number,
): CapacityHysteresisState {
  return {
    version: 1,
    hostId,
    policyRevision,
    lastSampleId: null,
    lastObservedAtMs: null,
    cpu: emptyResourceState(),
    ram: emptyResourceState(),
    pids: emptyResourceState(),
    volumes: {},
  };
}

/**
 * Computes reserved floor bytes: `max(pct * total / 100, gib * 2^30)`.
 */
export function computeReservedBytes(floor: CapacityFloor, totalBytes: number): number {
  const byPct = (floor.pct * totalBytes) / 100;
  const byGib = floor.gib * CAPACITY_GIB_BYTES;
  return Math.max(byPct, byGib);
}

/**
 * Computes recovery threshold bytes with `gapPct` percentage points on the safe side.
 * When `pct` dominates, adds `pct + gapPct` before multiplying to avoid 1-ULP sum drift.
 */
export function computeRecoverBytes(
  floor: CapacityFloor,
  totalBytes: number,
  gapPct: number,
): number {
  const byPct = (floor.pct * totalBytes) / 100;
  const byGib = floor.gib * CAPACITY_GIB_BYTES;
  if (byPct >= byGib) {
    return ((floor.pct + gapPct) * totalBytes) / 100;
  }
  return byGib + (gapPct * totalBytes) / 100;
}

function normalizePct(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

interface HysteresisStepResult {
  next: ResourceHysteresisState;
  severity: "normal" | "pressure";
  reason: CapacityReasonCode;
}

function stepResourceHysteresis(
  prev: ResourceHysteresisState,
  breaching: boolean,
  safe: boolean,
  isFreshDistinct: boolean,
  recoverSamples: number,
  pressureReason: CapacityReasonCode,
): HysteresisStepResult {
  if (breaching) {
    return {
      next: { latched: true, safeStreak: 0, lastReason: pressureReason },
      severity: "pressure",
      reason: pressureReason,
    };
  }

  if (!prev.latched) {
    return {
      next: emptyResourceState(),
      severity: "normal",
      reason: "ok",
    };
  }

  // Currently latched: any dip into the hysteresis deadband resets the safe streak.
  if (!safe) {
    return {
      next: { latched: true, safeStreak: 0, lastReason: prev.lastReason ?? pressureReason },
      severity: "pressure",
      reason: (prev.lastReason as CapacityReasonCode | null) ?? pressureReason,
    };
  }

  // On the safe side while latched: advance streak only on fresh distinct samples.
  const nextStreak = isFreshDistinct ? prev.safeStreak + 1 : prev.safeStreak;
  if (nextStreak >= recoverSamples) {
    return {
      next: emptyResourceState(),
      severity: "normal",
      reason: "ok",
    };
  }

  return {
    next: { latched: true, safeStreak: nextStreak, lastReason: prev.lastReason ?? pressureReason },
    severity: "pressure",
    reason: "hysteresis_recovering",
  };
}

function cloneState(state: CapacityHysteresisState): CapacityHysteresisState {
  return structuredClone(state);
}

const SEVERITY_RANK: Record<CapacitySeverity, number> = {
  normal: 0,
  pressure: 1,
  critical: 2,
};

const RESOURCE_ORDER: Record<CapacitySignalEvaluation["resource"], number> = {
  sample: 0,
  disk: 1,
  ram: 2,
  cpu: 3,
  pids: 4,
  bb: 5,
  mode: 6,
};

function selectLimitingFactor(signals: readonly CapacitySignalEvaluation[]): CapacitySignalEvaluation | null {
  const nonNormal = signals.filter((signal) => signal.severity !== "normal");
  if (nonNormal.length === 0) return null;

  return [...nonNormal].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;

    const aRecovering = a.reason === "hysteresis_recovering" ? 1 : 0;
    const bRecovering = b.reason === "hysteresis_recovering" ? 1 : 0;
    if (aRecovering !== bRecovering) return aRecovering - bRecovering;

    const resDiff = RESOURCE_ORDER[a.resource] - RESOURCE_ORDER[b.resource];
    if (resDiff !== 0) return resDiff;

    return (a.volumeId ?? "").localeCompare(b.volumeId ?? "");
  })[0];
}

export function decideCapacity(
  policy: CapacityPolicyV1,
  sample: CapacitySample,
  previous?: CapacityHysteresisState | null,
  options?: DecideCapacityOptions,
): CapacityDecision {
  const validPolicy = CapacityPolicyV1Schema.parse(policy);

  const validHostId =
    typeof sample?.hostId === "string" && sample.hostId.trim().length > 0 ? sample.hostId.trim() : null;
  const validSampleId =
    typeof sample?.sampleId === "string" && sample.sampleId.trim().length > 0 ? sample.sampleId.trim() : null;
  const validObservedAt = isNonNegativeFinite(sample?.observedAtMs);

  const sameHostPrevious =
    previous && validHostId && previous.hostId === validHostId ? cloneState(previous) : null;
  const revisionReset = Boolean(
    sameHostPrevious && sameHostPrevious.policyRevision !== validPolicy.revision,
  );

  const baseState =
    sameHostPrevious && !revisionReset
      ? sameHostPrevious
      : createInitialHysteresisState(validHostId ?? "unknown-host", validPolicy.revision);

  if (!validHostId || !validSampleId || !validObservedAt) {
    const signal: CapacitySignalEvaluation = {
      resource: "sample",
      severity: "critical",
      reason: "invalid_sample",
      observedValue: typeof sample?.observedAtMs === "number" ? sample.observedAtMs : null,
      limitValue: null,
      recoverValue: null,
      unit: "ms",
    };
    return {
      severity: "critical",
      reason: "invalid_sample",
      allowNewEntries: false,
      allowAutomation: false,
      allowContinuations: true,
      killActive: false,
      budget: {
        maxRuns: 0,
        maxWorkers: 0,
        slotsPerReadyAccount: validPolicy.slotsPerReadyAccount,
      },
      limitingFactor: signal,
      signals: [signal],
      state: baseState,
      revisionReset,
    };
  }

  const observedAtMs = sample.observedAtMs;
  const isOutOfOrder = baseState.lastObservedAtMs !== null && observedAtMs < baseState.lastObservedAtMs;
  const isExpired =
    options?.nowMs !== undefined &&
    options?.maxSampleAgeMs !== undefined &&
    Number.isFinite(options.nowMs) &&
    Number.isFinite(options.maxSampleAgeMs) &&
    options.maxSampleAgeMs >= 0 &&
    options.nowMs - observedAtMs > options.maxSampleAgeMs;

  if (isOutOfOrder || isExpired) {
    const ageOrDelta = isExpired
      ? (options?.nowMs ?? observedAtMs) - observedAtMs
      : observedAtMs - (baseState.lastObservedAtMs ?? observedAtMs);
    const signal: CapacitySignalEvaluation = {
      resource: "sample",
      severity: "critical",
      reason: "stale_sample",
      observedValue: ageOrDelta,
      limitValue: isExpired ? (options?.maxSampleAgeMs ?? null) : baseState.lastObservedAtMs,
      recoverValue: null,
      unit: "ms",
    };
    return {
      severity: "critical",
      reason: "stale_sample",
      allowNewEntries: false,
      allowAutomation: false,
      allowContinuations: true,
      killActive: false,
      budget: {
        maxRuns: 0,
        maxWorkers: 0,
        slotsPerReadyAccount: validPolicy.slotsPerReadyAccount,
      },
      limitingFactor: signal,
      signals: [signal],
      state: baseState,
      revisionReset,
    };
  }

  const isDuplicateSample =
    baseState.lastSampleId !== null &&
    (validSampleId === baseState.lastSampleId ||
      (baseState.lastObservedAtMs !== null && observedAtMs === baseState.lastObservedAtMs));
  const isFreshDistinct = !isDuplicateSample;

  const quality = sample.quality ?? {};
  const { gapPct, recoverSamples } = validPolicy.hysteresis;
  const signals: CapacitySignalEvaluation[] = [];
  const nextState: CapacityHysteresisState = {
    version: 1,
    hostId: validHostId,
    policyRevision: validPolicy.revision,
    lastSampleId: isFreshDistinct || baseState.lastSampleId === null ? validSampleId : baseState.lastSampleId,
    lastObservedAtMs:
      isFreshDistinct || baseState.lastObservedAtMs === null ? observedAtMs : baseState.lastObservedAtMs,
    cpu: { ...baseState.cpu },
    ram: { ...baseState.ram },
    pids: { ...baseState.pids },
    volumes: {},
  };

  // 1. CPU evaluation
  const cpuQuality = quality.cpu ?? (sample.cpu ? "ok" : "unknown");
  const cpuRecoverPct = normalizePct(validPolicy.targetPct - gapPct);
  if (cpuQuality !== "ok" || !sample.cpu) {
    signals.push({
      resource: "cpu",
      severity: "critical",
      reason: "cpu_unknown",
      observedValue: null,
      limitValue: validPolicy.targetPct,
      recoverValue: cpuRecoverPct,
      unit: "pct",
    });
  } else if (
    !isNonNegativeFinite(sample.cpu.load1) ||
    !isPositiveFinite(sample.cpu.cores) ||
    !isNonNegativeFinite(sample.cpu.ratio)
  ) {
    signals.push({
      resource: "cpu",
      severity: "critical",
      reason: "invalid_sample",
      observedValue:
        typeof sample.cpu.ratio === "number" && Number.isFinite(sample.cpu.ratio)
          ? normalizePct(sample.cpu.ratio * 100)
          : null,
      limitValue: validPolicy.targetPct,
      recoverValue: cpuRecoverPct,
      unit: "pct",
    });
  } else {
    const cpuPct = normalizePct(sample.cpu.ratio * 100);
    const breaching = cpuPct >= validPolicy.targetPct;
    const safe = cpuPct <= cpuRecoverPct;
    const step = stepResourceHysteresis(
      baseState.cpu,
      breaching,
      safe,
      isFreshDistinct,
      recoverSamples,
      "cpu_pressure",
    );
    nextState.cpu = step.next;
    signals.push({
      resource: "cpu",
      severity: step.severity,
      reason: step.reason,
      observedValue: cpuPct,
      limitValue: validPolicy.targetPct,
      recoverValue: cpuRecoverPct,
      unit: "pct",
    });
  }

  // 2. RAM evaluation
  const ramQuality = quality.ram ?? (sample.ram ? "ok" : "unknown");
  if (ramQuality !== "ok" || !sample.ram) {
    signals.push({
      resource: "ram",
      severity: "critical",
      reason: "ram_unknown",
      observedValue: null,
      limitValue: null,
      recoverValue: null,
      unit: "bytes",
    });
  } else if (
    !isNonNegativeFinite(sample.ram.available) ||
    !isPositiveFinite(sample.ram.total) ||
    sample.ram.available > sample.ram.total
  ) {
    signals.push({
      resource: "ram",
      severity: "critical",
      reason: "invalid_sample",
      observedValue: Number.isFinite(sample.ram.available) ? sample.ram.available : null,
      limitValue: null,
      recoverValue: null,
      unit: "bytes",
    });
  } else {
    const reservedBytes = computeReservedBytes(validPolicy.ramFloor, sample.ram.total);
    const recoverBytes = computeRecoverBytes(validPolicy.ramFloor, sample.ram.total, gapPct);
    if (reservedBytes >= sample.ram.total || recoverBytes >= sample.ram.total) {
      signals.push({
        resource: "ram",
        severity: "critical",
        reason: "ram_floor_unrecoverable",
        observedValue: sample.ram.available,
        limitValue: reservedBytes,
        recoverValue: recoverBytes,
        unit: "bytes",
      });
    } else {
      const breaching = sample.ram.available <= reservedBytes;
      const safe = sample.ram.available >= recoverBytes;
      const step = stepResourceHysteresis(
        baseState.ram,
        breaching,
        safe,
        isFreshDistinct,
        recoverSamples,
        "ram_pressure",
      );
      nextState.ram = step.next;
      signals.push({
        resource: "ram",
        severity: step.severity,
        reason: step.reason,
        observedValue: sample.ram.available,
        limitValue: reservedBytes,
        recoverValue: recoverBytes,
        unit: "bytes",
      });
    }
  }

  // 3. Disk volumes evaluation (independent state per volume)
  // Accept both quality.disk and quality.volumes; fail closed to disk_unknown if either is not "ok".
  const hasVolumes = Array.isArray(sample.volumes) && sample.volumes.length > 0;
  const rawDiskQuality = quality.disk;
  const rawVolumesQuality = quality.volumes;
  const diskQuality: CapacitySensorQuality =
    rawDiskQuality !== undefined && rawDiskQuality !== "ok"
      ? rawDiskQuality
      : rawVolumesQuality !== undefined && rawVolumesQuality !== "ok"
        ? rawVolumesQuality
        : rawDiskQuality ?? rawVolumesQuality ?? (hasVolumes ? "ok" : "unknown");
  if (diskQuality !== "ok" || !Array.isArray(sample.volumes) || sample.volumes.length === 0) {
    signals.push({
      resource: "disk",
      severity: "critical",
      reason: "disk_unknown",
      observedValue: null,
      limitValue: null,
      recoverValue: null,
      unit: "bytes",
    });
  } else {
    // Fail closed if declaredRoots are configured and observedRoots/volume roots omit any declared root.
    const hasObservedRoots =
      Array.isArray(sample.observedRoots) ||
      sample.volumes.some((vol) => Array.isArray(vol?.roots));
    if (validPolicy.declaredRoots.length > 0 && hasObservedRoots) {
      const observedSet = new Set<string>();
      const addObserved = (raw: string) => {
        if (isValidDeclaredRoot(raw)) {
          observedSet.add(normalizeDeclaredRoot(raw));
        }
      };
      if (Array.isArray(sample.observedRoots)) {
        for (const r of sample.observedRoots) addObserved(r);
      }
      for (const vol of sample.volumes) {
        if (Array.isArray(vol?.roots)) {
          for (const r of vol.roots) addObserved(r);
        }
      }
      const missingDeclaredRoot = validPolicy.declaredRoots.some((root) => !observedSet.has(root));
      if (missingDeclaredRoot) {
        signals.push({
          resource: "disk",
          severity: "critical",
          reason: "disk_unknown",
          observedValue: null,
          limitValue: null,
          recoverValue: null,
          unit: "bytes",
        });
      }
    }

    // Deduplicate duplicate volume IDs conservatively (lowest free ratio / bytes).
    const volumesById = new Map<string, CapacitySampleVolume>();
    let invalidVolume = false;
    for (const vol of sample.volumes) {
      const volId = typeof vol?.id === "string" && vol.id.trim().length > 0 ? vol.id.trim() : null;
      if (
        !volId ||
        !isNonNegativeFinite(vol.free) ||
        !isPositiveFinite(vol.total) ||
        vol.free > vol.total
      ) {
        invalidVolume = true;
        signals.push({
          resource: "disk",
          volumeId: volId ?? undefined,
          severity: "critical",
          reason: "invalid_sample",
          observedValue: typeof vol?.free === "number" && Number.isFinite(vol.free) ? vol.free : null,
          limitValue: null,
          recoverValue: null,
          unit: "bytes",
        });
        continue;
      }
      const existingVol = volumesById.get(volId);
      if (!existingVol || vol.free < existingVol.free) {
        volumesById.set(volId, { id: volId, free: vol.free, total: vol.total });
      }
    }

    if (!invalidVolume || volumesById.size > 0) {
      for (const vol of volumesById.values()) {
        const reservedBytes = computeReservedBytes(validPolicy.diskFloor, vol.total);
        const recoverBytes = computeRecoverBytes(validPolicy.diskFloor, vol.total, gapPct);
        const prevVolState = baseState.volumes[vol.id] ?? emptyResourceState();

        if (reservedBytes >= vol.total || recoverBytes >= vol.total) {
          nextState.volumes[vol.id] = { ...prevVolState };
          signals.push({
            resource: "disk",
            volumeId: vol.id,
            severity: "critical",
            reason: "disk_floor_unrecoverable",
            observedValue: vol.free,
            limitValue: reservedBytes,
            recoverValue: recoverBytes,
            unit: "bytes",
          });
          continue;
        }

        const breaching = vol.free <= reservedBytes;
        const safe = vol.free >= recoverBytes;
        const step = stepResourceHysteresis(
          prevVolState,
          breaching,
          safe,
          isFreshDistinct,
          recoverSamples,
          "disk_pressure",
        );
        nextState.volumes[vol.id] = step.next;
        signals.push({
          resource: "disk",
          volumeId: vol.id,
          severity: step.severity,
          reason: step.reason,
          observedValue: vol.free,
          limitValue: reservedBytes,
          recoverValue: recoverBytes,
          unit: "bytes",
        });
      }
    }
  }

  // 4. PIDs evaluation (unsupported is allowed; unknown blocks)
  const pidsQuality = quality.pids ?? (sample.pids ? "ok" : "unknown");
  const pidRecoverPct = normalizePct(validPolicy.pidMaxPct - gapPct);
  if (pidsQuality === "unsupported") {
    nextState.pids = emptyResourceState();
  } else if (pidsQuality !== "ok" || !sample.pids) {
    signals.push({
      resource: "pids",
      severity: "critical",
      reason: "pids_unknown",
      observedValue: null,
      limitValue: validPolicy.pidMaxPct,
      recoverValue: pidRecoverPct,
      unit: "pct",
    });
  } else if (!isNonNegativeFinite(sample.pids.current) || !isPositiveFinite(sample.pids.max)) {
    signals.push({
      resource: "pids",
      severity: "critical",
      reason: "invalid_sample",
      observedValue: Number.isFinite(sample.pids.current) ? sample.pids.current : null,
      limitValue: validPolicy.pidMaxPct,
      recoverValue: pidRecoverPct,
      unit: "pct",
    });
  } else {
    const pidPct = normalizePct((sample.pids.current / sample.pids.max) * 100);
    // Exact integer comparison when possible avoids decimal rounding noise.
    const breaching = sample.pids.current * 100 >= validPolicy.pidMaxPct * sample.pids.max;
    const safe = sample.pids.current * 100 <= pidRecoverPct * sample.pids.max;
    const step = stepResourceHysteresis(
      baseState.pids,
      breaching,
      safe,
      isFreshDistinct,
      recoverSamples,
      "pids_pressure",
    );
    nextState.pids = step.next;
    signals.push({
      resource: "pids",
      severity: step.severity,
      reason: step.reason,
      observedValue: pidPct,
      limitValue: validPolicy.pidMaxPct,
      recoverValue: pidRecoverPct,
      unit: "pct",
    });
  }

  // 5. BB concurrency limits (optional physical ceiling; unknown blocks)
  let bbFreeSlots: number | null = null;
  if (quality.bb === "unknown") {
    signals.push({
      resource: "bb",
      severity: "critical",
      reason: "bb_unknown",
      observedValue: null,
      limitValue: null,
      recoverValue: null,
      unit: "count",
    });
  } else if (sample.bb && quality.bb !== "unsupported") {
    const { globalLimit, hostLimit, globalUsed, hostUsed } = sample.bb;
    const limits: number[] = [];
    let invalidBb = false;
    let unknownBb = false;

    if (globalLimit !== undefined && globalLimit !== null) {
      if (globalUsed === undefined || globalUsed === null) {
        unknownBb = true;
      } else if (!isPositiveFinite(globalLimit) || !isNonNegativeFinite(globalUsed)) {
        invalidBb = true;
      } else {
        limits.push(Math.max(0, Math.floor(globalLimit - globalUsed)));
      }
    }
    if (hostLimit !== undefined && hostLimit !== null) {
      if (hostUsed === undefined || hostUsed === null) {
        unknownBb = true;
      } else if (!isPositiveFinite(hostLimit) || !isNonNegativeFinite(hostUsed)) {
        invalidBb = true;
      } else {
        limits.push(Math.max(0, Math.floor(hostLimit - hostUsed)));
      }
    }

    if (invalidBb) {
      signals.push({
        resource: "bb",
        severity: "critical",
        reason: "invalid_sample",
        observedValue: null,
        limitValue: null,
        recoverValue: null,
        unit: "count",
      });
    } else if (unknownBb) {
      signals.push({
        resource: "bb",
        severity: "critical",
        reason: "bb_unknown",
        observedValue: null,
        limitValue: null,
        recoverValue: null,
        unit: "count",
      });
    } else if (limits.length > 0) {
      bbFreeSlots = Math.min(...limits);
      if (bbFreeSlots === 0) {
        signals.push({
          resource: "bb",
          severity: "pressure",
          reason: "bb_limit",
          observedValue: 0,
          limitValue: 1,
          recoverValue: 1,
          unit: "count",
        });
      }
    }
  }

  // 6. Honor sample-level blocked status fail-closed when no critical signal was already raised.
  if (
    (sample.blocked === true || quality.overall === "blocked") &&
    !signals.some((signal) => signal.severity === "critical")
  ) {
    signals.push({
      resource: "disk",
      severity: "critical",
      reason: "disk_unknown",
      observedValue: null,
      limitValue: null,
      recoverValue: null,
      unit: "bytes",
    });
  }

  const limitingFactor = selectLimitingFactor(signals);
  const severity: CapacitySeverity = limitingFactor ? limitingFactor.severity : "normal";

  // Maintenance mode & final admission budget (never kills active work).
  if (validPolicy.mode === "draining") {
    const modeSignal: CapacitySignalEvaluation = {
      resource: "mode",
      severity: "normal",
      reason: "mode_draining",
      observedValue: null,
      limitValue: 0,
      recoverValue: null,
      unit: "count",
    };
    return {
      severity,
      reason: limitingFactor ? limitingFactor.reason : "mode_draining",
      allowNewEntries: false,
      allowAutomation: false,
      allowContinuations: true,
      killActive: false,
      budget: {
        maxRuns: 0,
        maxWorkers: 0,
        slotsPerReadyAccount: validPolicy.slotsPerReadyAccount,
      },
      limitingFactor: limitingFactor ?? modeSignal,
      signals: [...signals, modeSignal],
      state: nextState,
      revisionReset,
    };
  }

  if (severity !== "normal") {
    return {
      severity,
      reason: limitingFactor!.reason,
      allowNewEntries: false,
      allowAutomation: false,
      allowContinuations: true,
      killActive: false,
      budget: {
        maxRuns: 0,
        maxWorkers: 0,
        slotsPerReadyAccount: validPolicy.slotsPerReadyAccount,
      },
      limitingFactor,
      signals,
      state: nextState,
      revisionReset,
    };
  }

  const effectiveMaxWorkers =
    bbFreeSlots !== null ? Math.min(validPolicy.maxWorkers, bbFreeSlots) : validPolicy.maxWorkers;
  const effectiveMaxRuns =
    bbFreeSlots !== null ? Math.min(validPolicy.maxRuns, bbFreeSlots) : validPolicy.maxRuns;

  if (validPolicy.mode === "paused") {
    const modeSignal: CapacitySignalEvaluation = {
      resource: "mode",
      severity: "normal",
      reason: "mode_paused",
      observedValue: null,
      limitValue: null,
      recoverValue: null,
      unit: "count",
    };
    return {
      severity: "normal",
      reason: "mode_paused",
      allowNewEntries: true,
      allowAutomation: false,
      allowContinuations: true,
      killActive: false,
      budget: {
        maxRuns: effectiveMaxRuns,
        maxWorkers: effectiveMaxWorkers,
        slotsPerReadyAccount: validPolicy.slotsPerReadyAccount,
      },
      limitingFactor: null,
      signals: [...signals, modeSignal],
      state: nextState,
      revisionReset,
    };
  }

  return {
    severity: "normal",
    reason: "ok",
    allowNewEntries: true,
    allowAutomation: validPolicy.pumpEnabled,
    allowContinuations: true,
    killActive: false,
    budget: {
      maxRuns: effectiveMaxRuns,
      maxWorkers: effectiveMaxWorkers,
      slotsPerReadyAccount: validPolicy.slotsPerReadyAccount,
    },
    limitingFactor: null,
    signals,
    state: nextState,
    revisionReset,
  };
}
