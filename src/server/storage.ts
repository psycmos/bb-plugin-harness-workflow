import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AttentionItemSchema, HISTORY_LIMIT, SafeThreadIdSchema, sanitizeAttentionItem, type AttentionItem } from "../attention";
import { DEFAULT_TEAM_TEMPLATES, localeSchema, roleIdSchema, triageRecordSchema } from "../engine";
import { cascadesSchema } from "../engine/cascade";
import {
  CapacityHysteresisStateSchema,
  CapacityPolicyV1Schema,
  migrateLegacyExecutionPolicy,
  type CapacityHysteresisState,
  type CapacityMigrationReceipt,
  type CapacityPolicyV1,
  type LegacyExecutionPolicyInput,
} from "../engine/capacity-policy";
import { DEFAULT_EXECUTION_POLICY, GENERIC_INTAKE_DENIED_HOME_SUBDIRS, GENERIC_INTAKE_DENIED_SYSTEM_ROOTS, discoveryProjectSchema, executionPolicyFields, executionPolicySchema, type DiscoveryProjectsConfig } from "../engine/model-catalog";
import {
  assertValidPromptTemplateBody,
  computePromptTemplateSha256,
  createEmptyStoredPromptTemplates,
  defaultPromptTemplatesPluginDir,
  getPromptTemplateSpec,
  KNOWN_PROMPT_TEMPLATE_IDS,
  loadPromptTemplateSeed,
  PROMPT_TEMPLATE_HISTORY_LIMIT,
  PROMPTS_KV_KEY,
  PromptTemplateInvalidStateError,
  PromptTemplateRecordV1Schema,
  PromptTemplateValidationError,
  PromptTemplateVersionConflictError,
  StoredPromptTemplatesV1Schema,
  UnknownPromptTemplateError,
  validatePromptTemplateBody,
  type PromptTemplateHistoryEntryV1,
  type PromptTemplateRecordV1,
  type StoredPromptEntryV1,
  type StoredPromptTemplatesV1,
} from "../engine/prompt-templates";
import {
  DEFAULT_GUARD_CONFIG, GuardAuditEventSchema, GuardConfigSchema,
  GuardRulePackIdSchema, sanitizeCommandPreview,
} from "../guard";

import {
  ContextOperationKindSchema, DEFAULT_WATCHDOG_CONFIG, ThreadContextSnapshotSchema, WatchdogConfigSchema,
  type ThreadContextSnapshot, type WatchdogConfig,
} from "../watchdog";
import { ComplianceFindingSchema, DispatchReceiptSchema, type ComplianceFinding, type DispatchReceipt } from "../auditor";
import {
  createDefaultReleaseTrainStore,
  ReleaseTrainRepoConfigSchema,
  ReleaseTrainStoreSchema,
  type ReleaseTrainRepoConfig,
  type ReleaseTrainStore,
} from "../release-train/schema";
import {
  applyProfilePatch, createDefaultProfileStore,
  ProfileRevisionConflictError, ProfileStoreInvalidError, PROFILES_KEY,
  sanitizeProfilesForRuntime, StoredProfileStoreV1Schema,
  type DevServerCommandAdapter, type ProfilePatch, type ProfileStoreV1,
} from "./project-profiles";

export class ReleaseTrainRevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(expectedRevision: number, actualRevision: number) {
    super(
      `Release train config revision conflict: expected ${expectedRevision}, actual ${actualRevision}`,
    );
    this.name = "ReleaseTrainRevisionConflictError";
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class CapacityRevisionConflictError extends Error {
  readonly code = "revision_conflict" as const;
  readonly hostId: string;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(hostId: string, expectedRevision: number, actualRevision: number) {
    super(
      `Capacity config revision conflict for host ${hostId}: expected ${expectedRevision}, actual ${actualRevision}`,
    );
    this.name = "CapacityRevisionConflictError";
    this.hostId = hostId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class CapacityHostMismatchError extends Error {
  readonly code = "host_mismatch" as const;
  readonly expectedHostId: string;
  readonly actualHostId: string;

  constructor(expectedHostId: string, actualHostId: string) {
    super(`Capacity host mismatch: expected ${expectedHostId}, received ${actualHostId}`);
    this.name = "CapacityHostMismatchError";
    this.expectedHostId = expectedHostId;
    this.actualHostId = actualHostId;
  }
}

export class CapacityUnsupportedVersionError extends Error {
  readonly code = "unsupported_version" as const;
  readonly version: unknown;

  constructor(version: unknown) {
    super(`Unsupported capacity state version: ${String(version)}`);
    this.name = "CapacityUnsupportedVersionError";
    this.version = version;
  }
}

export class CapacityInvalidStateError extends Error {
  readonly code = "invalid_state" as const;

  constructor(detail: string) {
    super(`Invalid stored capacity state: ${detail}`);
    this.name = "CapacityInvalidStateError";
  }
}

export class CapacityLockTimeoutError extends Error {
  readonly code = "lock_timeout" as const;
  readonly hostId: string;

  constructor(hostId: string) {
    super(`Timed out waiting for capacity interprocess lock for host ${hostId}`);
    this.name = "CapacityLockTimeoutError";
    this.hostId = hostId;
  }
}

export const SafeHostIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "hostId must contain only safe identifier characters");

export const CapacityMigrationReceiptSchema = z.strictObject({
  migratedAtRevision: z.number().int().min(0),
  sourceField: z.literal("maxSlots"),
  sourceValue: z.number().int().min(1),
  targetField: z.literal("maxWorkers"),
  targetValue: z.number().int().min(1),
  ignoredLegacyAutoLaunch: z.boolean(),
});

export const CapacityDrainConfigSchema = z.strictObject({
  targetCount: z.number().int().min(0),
  requestedAtMs: z.number().finite().min(0),
});

export const CapacityConfigRecordV1Schema = z.strictObject({
  version: z.literal(1),
  hostId: SafeHostIdSchema,
  policy: CapacityPolicyV1Schema,
  drain: CapacityDrainConfigSchema.nullable().optional(),
  migrationReceipt: CapacityMigrationReceiptSchema.nullable().optional(),
  updatedAtMs: z.number().finite().min(0),
});
export type CapacityConfigRecordV1 = z.infer<typeof CapacityConfigRecordV1Schema>;

const CapacityQueueItemStoredSchema = z.object({
  id: z.string().min(1),
  phase: z.enum(["worker", "review", "continuation"]).optional(),
  reason: z.string().optional(),
  poolKey: z.string().optional(),
});

export const CapacityTelemetryRecordV1Schema = z.object({
  version: z.literal(1),
  hostId: SafeHostIdSchema,
  sample: z.unknown().nullable().optional(),
  hysteresis: CapacityHysteresisStateSchema.nullable().optional(),
  queue: z.object({
    ready: z.number().int().min(0),
    running: z.number().int().min(0),
    held: z.number().int().min(0),
    complete: z.boolean().optional(),
    heldByReason: z.record(z.string(), z.number().int().min(0)).optional(),
    items: z.object({
      ready: z.array(CapacityQueueItemStoredSchema).optional(),
      running: z.array(CapacityQueueItemStoredSchema).optional(),
      held: z.array(CapacityQueueItemStoredSchema).optional(),
    }).optional(),
  }).nullable().optional(),
  lastDecision: z.object({
    epoch: z.number().int().min(0),
    grants: z.union([z.number().int().min(0), z.array(z.unknown())]),
    held: z.union([z.number().int().min(0), z.array(z.unknown())]),
    reason: z.string().nullable(),
    expiresAtMs: z.number().finite().nullable(),
  }).nullable().optional(),
  updatedAtMs: z.number().finite().min(0),
});
export type CapacityTelemetryRecordV1 = z.infer<typeof CapacityTelemetryRecordV1Schema>;

export const capacityConfigKey = (hostId: string) => `harness:capacity:v1:config:${hostId}`;
export const capacityTelemetryKey = (hostId: string) => `harness:capacity:v1:telemetry:${hostId}`;

export interface CapacityLockAdapter {
  acquire(hostId: string): Promise<() => Promise<void>>;
}

export function createFileInterprocessLock(
  lockDir: string,
  opts?: { timeoutMs?: number; staleMs?: number; retryMs?: number },
): CapacityLockAdapter {
  const timeoutMs = opts?.timeoutMs ?? 5_000;
  const staleMs = opts?.staleMs ?? 30_000;
  const retryMs = opts?.retryMs ?? 15;

  return {
    async acquire(hostId: string): Promise<() => Promise<void>> {
      const hash = createHash("sha256").update(hostId).digest("hex").slice(0, 24);
      const lockPath = join(lockDir, `capacity-${hash}.lock`);
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
      const deadline = Date.now() + timeoutMs;

      while (true) {
        try {
          const token = randomUUID();
          const handle = await open(
            lockPath,
            fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
            0o600,
          );
          try {
            await handle.writeFile(
              JSON.stringify({ token, pid: process.pid, hostId, acquiredAtMs: Date.now() }),
              "utf8",
            );
          } finally {
            await handle.close();
          }
          let released = false;
          return async () => {
            if (released) return;
            released = true;
            try {
              const raw = await readFile(lockPath, "utf8");
              const parsed = JSON.parse(raw) as { token?: unknown } | null;
              if (!parsed || typeof parsed !== "object" || parsed.token !== token) {
                return;
              }
              await unlink(lockPath).catch(() => undefined);
            } catch {
              // Lock file already missing, unreadable, or invalid: never unlink another holder's lock.
            }
          };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== "EEXIST") throw error;
          try {
            const info = await stat(lockPath);
            if (Date.now() - info.mtimeMs > staleMs) {
              await unlink(lockPath).catch(() => undefined);
              continue;
            }
          } catch (statError) {
            if ((statError as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
              continue;
            }
          }
          if (Date.now() >= deadline) {
            throw new CapacityLockTimeoutError(hostId);
          }
          await new Promise((resolveDelay) => setTimeout(resolveDelay, retryMs));
        }
      }
    },
  };
}

function parseStoredCapacityConfig(raw: unknown, expectedHostId: string): CapacityConfigRecordV1 | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CapacityInvalidStateError("Stored capacity config must be an object.");
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== 1) {
    throw new CapacityUnsupportedVersionError(candidate.version);
  }
  if (typeof candidate.hostId !== "string" || candidate.hostId !== expectedHostId) {
    throw new CapacityHostMismatchError(expectedHostId, String(candidate.hostId ?? ""));
  }
  const parsed = CapacityConfigRecordV1Schema.safeParse(raw);
  if (!parsed.success) {
    throw new CapacityInvalidStateError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

function parseStoredCapacityTelemetry(raw: unknown, expectedHostId: string): CapacityTelemetryRecordV1 | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CapacityInvalidStateError("Stored capacity telemetry must be an object.");
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== 1) {
    throw new CapacityUnsupportedVersionError(candidate.version);
  }
  if (typeof candidate.hostId !== "string" || candidate.hostId !== expectedHostId) {
    throw new CapacityHostMismatchError(expectedHostId, String(candidate.hostId ?? ""));
  }
  const parsed = CapacityTelemetryRecordV1Schema.safeParse(raw);
  if (!parsed.success) {
    throw new CapacityInvalidStateError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

const capacityWriteQueues = new WeakMap<KvLike, Map<string, Promise<unknown>>>();

function serializeCapacityWrite<T>(kv: KvLike, hostId: string, op: () => Promise<T>): Promise<T> {
  let hostMap = capacityWriteQueues.get(kv);
  if (!hostMap) {
    hostMap = new Map();
    capacityWriteQueues.set(kv, hostMap);
  }
  const prev = hostMap.get(hostId) ?? Promise.resolve();
  const run = prev.then(op, op);
  hostMap.set(
    hostId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export interface KvLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

const releaseTrainWriteQueues = new WeakMap<KvLike, Promise<unknown>>();

function serializeReleaseTrainWrite<T>(kv: KvLike, op: () => Promise<T>): Promise<T> {
  const prev = releaseTrainWriteQueues.get(kv) ?? Promise.resolve();
  const run = prev.then(op, op);
  releaseTrainWriteQueues.set(
    kv,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export const HARNESS_CHANGED_CHANNEL = "harness-changed";
export { HISTORY_LIMIT };
// The SDK also caps each stored JSON value at 256 KiB.
export const KV_VALUE_LIMIT = 256 * 1024;

export const overrideRoleSchema = roleIdSchema.exclude(["firstMate"]);
export const roleOverridesSchema = z.partialRecord(overrideRoleSchema, z.string().min(1));
const storedOverridesSchema = z.unknown().transform((input) => {
  const overrides: z.infer<typeof roleOverridesSchema> = {};
  const fields = z.record(z.string(), z.unknown()).safeParse(input).data ?? {};
  for (const role of overrideRoleSchema.options) {
    const model = roleOverridesSchema.valueType.safeParse(fields[role]);
    if (model.success) overrides[role] = model.data;
  }
  return overrides;
});
const teamSelectionSchema = z.object({
  activeTemplateId: z.string().refine((id) => DEFAULT_TEAM_TEMPLATES.some((template) => template.id === id))
    .default("balanced").catch("balanced"),
  roleOverrides: storedOverridesSchema.default(() => ({})),
});
const persistedTeamSchema = teamSelectionSchema.extend({
  executionPolicy: executionPolicySchema,
  executionPolicyStoredKeys: z.array(executionPolicyFields.keyof()).optional(),
  cascades: cascadesSchema.optional(),
  // Raw stored value that failed validation; written back untouched so other saves never launder it.
  cascadesInvalid: z.unknown().optional(),
  cascadeRevision: z.int().min(0).default(0),
  discoveryProjects: z.record(z.string(), discoveryProjectSchema).optional(),
});

/** Keeps only valid stored entries keyed by their own prefix; anything else is dropped (fail-closed). */
function hydrateDiscoveryProjects(raw: unknown): DiscoveryProjectsConfig {
  const result: DiscoveryProjectsConfig = {};
  for (const value of Object.values(z.record(z.string(), z.unknown()).safeParse(raw).data ?? {})) {
    const parsed = discoveryProjectSchema.safeParse(value);
    if (parsed.success) result[parsed.data.prefix] = parsed.data;
  }
  return result;
}

/** Lista negra base de genericIntakeDeniedRoots construída no servidor com node:os.homedir() e node:path.join()
 * (inclui a home POSIX "/"). Os valores do anfitrião seguem pelo estado devolvido à UI sem módulos Node no browser. */
export function getHostGenericIntakeDeniedRoots(homeDir: string = homedir()): string[] {
  const normalizedHome =
    typeof homeDir === "string" && homeDir.startsWith("/") && !homeDir.includes("\\") && !/[\x00-\x1f\x7f]/.test(homeDir)
      ? (homeDir.replace(/\/+$/, "") || "/")
      : null;
  const homeRoots = normalizedHome
    ? GENERIC_INTAKE_DENIED_HOME_SUBDIRS.map((dir) => join(normalizedHome, dir))
    : [];
  return [...homeRoots, ...GENERIC_INTAKE_DENIED_SYSTEM_ROOTS];
}

export function getHostDefaultExecutionPolicy(homeDir: string = homedir()): typeof DEFAULT_EXECUTION_POLICY {
  return {
    ...DEFAULT_EXECUTION_POLICY,
    genericIntakeDeniedRoots: getHostGenericIntakeDeniedRoots(homeDir),
  };
}

function hydrateExecutionPolicy(
  raw: unknown,
  legacyDualReview: boolean | undefined,
  storedTeam: boolean,
  explicitStoredKeys?: unknown,
): { policy: typeof DEFAULT_EXECUTION_POLICY; storedKeys: Array<keyof typeof DEFAULT_EXECUTION_POLICY> } {
  const values = z.record(z.string(), z.unknown()).safeParse(raw).data ?? {};
  const hostDefaults = getHostDefaultExecutionPolicy();
  const policy = { ...hostDefaults, dualReview: legacyDualReview ?? hostDefaults.dualReview };
  const missing: string[] = [];
  const invalid: string[] = [];
  const validStoredFromRaw: Array<keyof typeof DEFAULT_EXECUTION_POLICY> = [];
  for (const key of executionPolicyFields.keyof().options) {
    if (!Object.hasOwn(values, key)) {
      if (key !== "dualReview" || legacyDualReview === undefined) missing.push(key);
      else validStoredFromRaw.push(key);
      continue;
    }
    const parsed = executionPolicyFields.shape[key].safeParse(values[key]);
    if (parsed.success) {
      Object.assign(policy, { [key]: parsed.data });
      validStoredFromRaw.push(key);
    } else {
      invalid.push(key);
      Object.assign(policy, { [key]: hostDefaults[key] });
    }
  }
  policy.genericIntakeDeniedRoots = [...new Set([...hostDefaults.genericIntakeDeniedRoots, ...policy.genericIntakeDeniedRoots])];
  if (!executionPolicySchema.safeParse(policy).success) {
    // The pair is jointly invalid. Do not lose the unrelated valid settings.
    invalid.push("batchMinTasks/batchMaxTasks");
    policy.batchMinTasks = DEFAULT_EXECUTION_POLICY.batchMinTasks;
    policy.batchMaxTasks = DEFAULT_EXECUTION_POLICY.batchMaxTasks;
  }
  if (storedTeam && (missing.length || invalid.length)) {
    const details = [
      missing.length ? `missing: ${missing.join(", ")}` : "",
      invalid.length ? `invalid: ${invalid.join(", ")}` : "",
    ].filter(Boolean).join("; ");
    console.warn(`[harness] Stored execution policy uses defaults (${details}).`);
  }
  const explicitParsed = z.array(executionPolicyFields.keyof()).safeParse(explicitStoredKeys);
  const validSet = new Set(validStoredFromRaw);
  const storedKeys = explicitParsed.success
    ? [...new Set(explicitParsed.data.filter((k) => validSet.has(k)))]
    : validStoredFromRaw;
  return { policy, storedKeys };
}

export const teamSchema = teamSelectionSchema.extend({
  dualReview: z.boolean().optional().catch(undefined),
  executionPolicy: z.unknown().optional(),
  executionPolicyStoredKeys: z.unknown().optional(),
  cascades: z.unknown().optional(),
  discoveryProjects: z.unknown().optional(),
  cascadeRevision: z.int().min(0).catch(0).default(0),
}).optional().catch(undefined).transform((stored) => {
  const { dualReview, executionPolicy, executionPolicyStoredKeys, cascades, cascadeRevision, discoveryProjects, ...team } = stored ?? {
    activeTemplateId: "balanced", roleOverrides: {}, cascadeRevision: 0,
    dualReview: undefined, executionPolicy: undefined, executionPolicyStoredKeys: undefined, cascades: undefined,
  };
  const hydrated = hydrateExecutionPolicy(executionPolicy, dualReview, stored !== undefined, executionPolicyStoredKeys);
  return {
    ...team,
    executionPolicy: hydrated.policy,
    executionPolicyStoredKeys: hydrated.storedKeys,
    ...cascadesState(cascades),
    cascadeRevision,
    discoveryProjects: hydrateDiscoveryProjects(discoveryProjects),
  };
});

function cascadesState(raw: unknown): { cascades?: z.infer<typeof cascadesSchema>; cascadesInvalid?: unknown } {
  // Only a missing property means "no stored cascades"; null or any non-cascade value is invalid.
  if (raw === undefined) return {};
  const parsed = cascadesSchema.safeParse(raw);
  return parsed.success ? { cascades: parsed.data } : { cascadesInvalid: raw };
}

export type HarnessTeam = z.infer<typeof persistedTeamSchema>;

const guardConfigSchema = GuardConfigSchema.extend({
  enabledPacks: z.partialRecord(GuardRulePackIdSchema, z.boolean()).default({})
    .transform((packs) => ({ ...DEFAULT_GUARD_CONFIG.enabledPacks, ...packs })),
  disabledRuleIds: GuardConfigSchema.shape.disabledRuleIds.default([]),
  maxAuditEvents: GuardConfigSchema.shape.maxAuditEvents.default(HISTORY_LIMIT).transform((limit) => Math.min(limit, HISTORY_LIMIT)),
}).catch(() => structuredClone(DEFAULT_GUARD_CONFIG));

const auditEventSchema = GuardAuditEventSchema.extend({
  timestamp: z.iso.datetime(),
  commandPreview: z.string().transform(sanitizeCommandPreview),
});

const storedAttentionItemSchema = AttentionItemSchema.transform(sanitizeAttentionItem);
const attentionPriority = (value: unknown) =>
  Number(value !== null && typeof value === "object" && "status" in value && value.status === "open");

export const PendingTaskVisitSchema = z.object({
  visitKey: z.string().min(1),
  taskKey: z.string().trim().min(1).max(40),
  service: z.string().min(1),
  unitId: z.string().min(1),
  roundsUsed: z.number().int().min(1).max(20),
  maxBusinessVisits: z.number().int().min(1).max(20),
  createdAt: z.iso.datetime(),
  confirmationKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type PendingTaskVisit = z.infer<typeof PendingTaskVisitSchema>;

export const DispatchIdempotencyUnitStatusSchema = z.enum(["pending", "confirmed", "uncertain"]);
export const DispatchIdempotencyUnitSchema = z.object({
  unitId: z.string().min(1),
  projectId: z.string().nullable().optional(),
  threadId: SafeThreadIdSchema.nullable().default(null),
  status: DispatchIdempotencyUnitStatusSchema,
  updatedAt: z.iso.datetime(),
  taskVisit: PendingTaskVisitSchema.optional(),
});
export const DispatchIdempotencyRecordSchema = z.object({
  idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/),
  receiptId: z.string().min(1),
  projectId: z.string().nullable(),
  taskKey: z.string().nullable(),
  operationKind: ContextOperationKindSchema,
  unitIds: z.array(z.string().min(1)).min(1),
  coordinatorThreadId: SafeThreadIdSchema.nullable().default(null),
  coordinatorStatus: DispatchIdempotencyUnitStatusSchema.default("pending"),
  coordinatorUpdatedAt: z.iso.datetime().nullable().default(null),
  admittedPriorVisits: z.record(z.string(), z.number().int().min(0).max(20)).optional(),
  units: z.record(z.string(), DispatchIdempotencyUnitSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type DispatchIdempotencyUnit = z.infer<typeof DispatchIdempotencyUnitSchema>;
export type DispatchIdempotencyRecord = z.infer<typeof DispatchIdempotencyRecordSchema>;

const IDEMPOTENCY_KEY_HEX = /^[a-f0-9]{64}$/;
const idempotencyKeySlot = (key: string) => `harness:dispatch:idempotency:key:${key}`;
const idempotencyReceiptSlot = (receiptId: string) => `harness:dispatch:idempotency:receipt:${receiptId}`;
const harvestKeySlot = (harvestId: string) => `harness:dispatch:harvest:key:${harvestId}`;
const pendingVisitsSlot = (taskKey: string) => `harness:dispatch:pending-visits:${taskKey.trim().toLowerCase()}`;

function idempotencyPriority(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const record = value as Partial<DispatchIdempotencyRecord>;
  if (record.coordinatorStatus === "uncertain" || (record.coordinatorStatus === "confirmed" && Boolean(record.coordinatorThreadId))) {
    return 1;
  }
  if (record.units && typeof record.units === "object") {
    for (const unit of Object.values(record.units)) {
      if (unit && (unit.status === "uncertain" || (unit.status === "confirmed" && Boolean(unit.threadId)))) {
        return 1;
      }
    }
  }
  return 0;
}

export const NativeHarvestStatusSchema = z.enum(["failed", "stopped", "done", "terminal", "cancelled"]);
export const NativeHarvestCursorSchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  next: z.number().int().min(1),
  total: z.number().int().min(1),
});
export const NativeHarvestReceiptSchema = z.object({
  version: z.literal(2),
  via: z.literal("nativa"),
  harvestId: z.string().min(1),
  execId: z.string().min(1),
  taskKey: z.string().trim().min(1).max(40),
  replayKey: z.string().trim().min(1).max(160),
  status: NativeHarvestStatusSchema,
  preBundle: z.boolean(),
  receiptId: z.string().nullable(),
  idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  harvestedAt: z.iso.datetime(),
  unitThreads: z.record(z.string(), SafeThreadIdSchema),
  findings: z.array(ComplianceFindingSchema),
  cursor: NativeHarvestCursorSchema,
  reason: z.string().max(500).nullable(),
});
export type NativeHarvestReceipt = z.infer<typeof NativeHarvestReceiptSchema>;

function history<T>(
  value: unknown, schema: z.ZodType<T>, limit = HISTORY_LIMIT, priority?: (value: unknown) => number,
): T[] {
  if (!Array.isArray(value)) return [];
  // Pack preferred records first, newest first within each group.
  const order = priority && [...value.keys()].reverse().sort(
    (a, b) => priority(value[b]) - priority(value[a]),
  );
  const selected: Array<{ index: number; data: T }> = [];
  let bytes = 2; // Array brackets
  for (let i = 0; i < value.length && selected.length < limit; i++) {
    const index = order ? order[i] : value.length - 1 - i;
    const parsed = schema.safeParse(value[index]);
    if (!parsed.success) continue;
    const itemBytes = Buffer.byteLength(JSON.stringify(parsed.data)) + Number(selected.length > 0);
    if (bytes + itemBytes > KV_VALUE_LIMIT) {
      if (priority) continue;
      break;
    }
    bytes += itemBytes;
    selected.push({ index, data: parsed.data });
  }
  if (order) selected.sort((a, b) => a.index - b.index);
  else selected.reverse();
  return selected.map(({ data }) => data);
}

interface StoredValues {
  "harness:watchdog:config": WatchdogConfig;
  "harness:watchdog:snapshots": ThreadContextSnapshot[];
  "harness:dispatch:receipts": DispatchReceipt[];
  "harness:dispatch:idempotency": DispatchIdempotencyRecord[];
  "harness:dispatch:harvests": NativeHarvestReceipt[];
  "harness:compliance:findings": ComplianceFinding[];
  "harness:attention": AttentionItem[];
  "harness:locale": z.infer<typeof localeSchema>;
  "harness:team": HarnessTeam;
  "harness:guard:config": z.infer<typeof guardConfigSchema>;
  "harness:guard:audit": z.infer<typeof auditEventSchema>[];
  "harness:decisor:records": z.infer<typeof triageRecordSchema>[];
  "harness:release-train:config": ReleaseTrainStore;
  "harness:profiles": ProfileStoreV1;
  "harness:pending-questions:notified": Record<string, string>;
  [PROMPTS_KV_KEY]: StoredPromptTemplatesV1;
}

const profileWriteQueues = new WeakMap<KvLike, Promise<unknown>>();
const promptWriteQueues = new WeakMap<KvLike, Promise<unknown>>();

function serializePromptWrite<T>(kv: KvLike, op: () => Promise<T>): Promise<T> {
  const prev = promptWriteQueues.get(kv) ?? Promise.resolve();
  const run = prev.then(op, op);
  promptWriteQueues.set(
    kv,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export interface HarnessStoreOptions {
  devServerAdapter?: DevServerCommandAdapter;
  capacityLockDir?: string;
  capacityLockTimeoutMs?: number;
  capacityLockStaleMs?: number;
  capacityLock?: CapacityLockAdapter;
  pluginDir?: string;
  now?: () => string;
}

export function createHarnessStore(kv: KvLike, onChanged?: (topic: string) => void, options?: HarnessStoreOptions) {
  const capacityLock: CapacityLockAdapter | undefined = options?.capacityLock
    ?? (options?.capacityLockDir
      ? createFileInterprocessLock(options.capacityLockDir, {
          timeoutMs: options.capacityLockTimeoutMs,
          staleMs: options.capacityLockStaleMs,
        })
      : undefined);
  const pluginDir = options?.pluginDir ?? defaultPromptTemplatesPluginDir();
  const nowIso = options?.now ?? (() => new Date().toISOString());

  async function readStoredPrompts(): Promise<StoredPromptTemplatesV1> {
    const raw = await kv.get(PROMPTS_KV_KEY);
    if (raw === undefined) return createEmptyStoredPromptTemplates();
    const parsed = StoredPromptTemplatesV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new PromptTemplateInvalidStateError(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
    return parsed.data;
  }

  async function resolvePromptTemplateUnlocked(id: string, stored?: StoredPromptTemplatesV1): Promise<PromptTemplateRecordV1> {
    const spec = getPromptTemplateSpec(id);
    if (!spec) {
      throw new UnknownPromptTemplateError(id);
    }
    const storeState = stored ?? await readStoredPrompts();
    const entry = storeState.entries[id];
    if (!entry) {
      const seed = await loadPromptTemplateSeed(pluginDir, id);
      return PromptTemplateRecordV1Schema.parse({
        ...seed,
        history: [],
      });
    }
    if (entry.id !== id) {
      throw new PromptTemplateInvalidStateError(`Stored prompt template key mismatch for ${id}`);
    }
    const validation = validatePromptTemplateBody(entry.body, spec.requiredPlaceholders);
    if (!validation.valid) {
      throw new PromptTemplateInvalidStateError(`Stored prompt template ${id} is invalid: ${validation.message}`);
    }
    const expectedSha = computePromptTemplateSha256(entry.body);
    if (entry.sha256 !== expectedSha) {
      throw new PromptTemplateInvalidStateError(`Stored prompt template ${id} sha256 mismatch`);
    }
    return PromptTemplateRecordV1Schema.parse({
      id: spec.id,
      role: spec.role,
      title: spec.title,
      body: entry.body,
      version: entry.version,
      sha256: entry.sha256,
      source: entry.source,
      updatedAt: entry.updatedAt,
      updatedBy: entry.updatedBy,
      history: entry.history,
    });
  }

  function fitPromptStoreWithinKvLimit(
    storeState: StoredPromptTemplatesV1,
    targetId: string,
  ): StoredPromptTemplatesV1 {
    const candidate = structuredClone(storeState);
    while (Buffer.byteLength(JSON.stringify(candidate), "utf8") > KV_VALUE_LIMIT) {
      const target = candidate.entries[targetId];
      // Nunca expulsar a versão imediatamente anterior (último elemento do histórico).
      if (!target || target.history.length <= 1) {
        const bytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
        throw new Error(`Prompt templates store exceeds KV value limit (${bytes} > ${KV_VALUE_LIMIT} bytes).`);
      }
      target.history.shift();
    }
    return candidate;
  }
  async function write<Key extends keyof StoredValues>(
    key: Key, topic: string, value: StoredValues[Key],
  ): Promise<StoredValues[Key]> {
    await kv.set(key, value);
    onChanged?.(topic);
    return value;
  }

  async function getWatchdogConfig() {
    return WatchdogConfigSchema.safeParse(await kv.get("harness:watchdog:config")).data
      ?? { ...DEFAULT_WATCHDOG_CONFIG };
  }

  async function getReleaseTrainConfig(): Promise<ReleaseTrainStore> {
    const parsed = ReleaseTrainStoreSchema.safeParse(await kv.get("harness:release-train:config"));
    return parsed.success ? parsed.data : createDefaultReleaseTrainStore();
  }

  async function setReleaseTrainConfigUnlocked(
    next: ReleaseTrainStore,
    expectedRevision?: number,
  ): Promise<ReleaseTrainStore> {
    const current = await getReleaseTrainConfig();
    if (expectedRevision !== undefined && current.configRevision !== expectedRevision) {
      throw new ReleaseTrainRevisionConflictError(expectedRevision, current.configRevision);
    }
    const validated = ReleaseTrainStoreSchema.parse({
      ...next,
      version: 1,
      configRevision: current.configRevision + 1,
    });
    const bytes = Buffer.byteLength(JSON.stringify(validated), "utf8");
    if (bytes > KV_VALUE_LIMIT) {
      throw new Error(`Release train config exceeds KV value limit (${bytes} > ${KV_VALUE_LIMIT} bytes).`);
    }
    return write("harness:release-train:config", "release-train", validated);
  }

  async function setReleaseTrainConfig(
    next: ReleaseTrainStore,
    expectedRevision?: number,
  ): Promise<ReleaseTrainStore> {
    return serializeReleaseTrainWrite(kv, () =>
      setReleaseTrainConfigUnlocked(next, expectedRevision),
    );
  }

  return {
    getWatchdogConfig,
    setWatchdogConfig(config: WatchdogConfig) {
      return write("harness:watchdog:config", "watchdog", WatchdogConfigSchema.parse(config));
    },
    async getWatchdogSnapshots() {
      const limit = (await getWatchdogConfig()).maxTrackedThreads;
      return history(await kv.get("harness:watchdog:snapshots"), ThreadContextSnapshotSchema, limit);
    },
    async setWatchdogSnapshots(snapshots: ThreadContextSnapshot[]) {
      const limit = (await getWatchdogConfig()).maxTrackedThreads;
      const chronological = [...snapshots].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      return write("harness:watchdog:snapshots", "watchdog", history(chronological, ThreadContextSnapshotSchema, limit));
    },
    async getDispatchReceipts() {
      return history(await kv.get("harness:dispatch:receipts"), DispatchReceiptSchema, 100);
    },
    setDispatchReceipts(receipts: DispatchReceipt[]) {
      return write("harness:dispatch:receipts", "dispatch", history(receipts, DispatchReceiptSchema, 100));
    },
    async getDispatchIdempotencyRecords() {
      return history(await kv.get("harness:dispatch:idempotency"), DispatchIdempotencyRecordSchema, HISTORY_LIMIT, idempotencyPriority);
    },
    async getDispatchIdempotencyRecord(idempotencyKey: string): Promise<DispatchIdempotencyRecord | undefined> {
      if (IDEMPOTENCY_KEY_HEX.test(idempotencyKey)) {
        const direct = DispatchIdempotencyRecordSchema.safeParse(await kv.get(idempotencyKeySlot(idempotencyKey)));
        if (direct.success) return direct.data;
      }
      const list = history(await kv.get("harness:dispatch:idempotency"), DispatchIdempotencyRecordSchema, HISTORY_LIMIT, idempotencyPriority);
      return list.find((entry) => entry.idempotencyKey === idempotencyKey);
    },
    async getDispatchIdempotencyRecordByReceiptId(receiptId: string): Promise<DispatchIdempotencyRecord | undefined> {
      if (receiptId.trim()) {
        const mappedKey = await kv.get<string>(idempotencyReceiptSlot(receiptId));
        if (typeof mappedKey === "string" && IDEMPOTENCY_KEY_HEX.test(mappedKey)) {
          const direct = DispatchIdempotencyRecordSchema.safeParse(await kv.get(idempotencyKeySlot(mappedKey)));
          if (direct.success) return direct.data;
        }
      }
      const list = history(await kv.get("harness:dispatch:idempotency"), DispatchIdempotencyRecordSchema, HISTORY_LIMIT, idempotencyPriority);
      return list.find((entry) => entry.receiptId === receiptId);
    },
    async upsertDispatchIdempotencyRecord(record: DispatchIdempotencyRecord) {
      const validated = DispatchIdempotencyRecordSchema.parse(record);
      await kv.set(idempotencyKeySlot(validated.idempotencyKey), validated);
      await kv.set(idempotencyReceiptSlot(validated.receiptId), validated.idempotencyKey);
      const current = history(await kv.get("harness:dispatch:idempotency"), DispatchIdempotencyRecordSchema, HISTORY_LIMIT, idempotencyPriority)
        .filter(({ idempotencyKey }) => idempotencyKey !== validated.idempotencyKey);
      await write("harness:dispatch:idempotency", "dispatch", history([...current, validated], DispatchIdempotencyRecordSchema, HISTORY_LIMIT, idempotencyPriority));
      return validated;
    },
    async setDispatchIdempotencyRecords(records: DispatchIdempotencyRecord[]) {
      const validRecords: DispatchIdempotencyRecord[] = [];
      for (const entry of records) {
        const parsed = DispatchIdempotencyRecordSchema.safeParse(entry);
        if (!parsed.success) continue;
        validRecords.push(parsed.data);
        await kv.set(idempotencyKeySlot(parsed.data.idempotencyKey), parsed.data);
        await kv.set(idempotencyReceiptSlot(parsed.data.receiptId), parsed.data.idempotencyKey);
      }
      return write("harness:dispatch:idempotency", "dispatch", history(validRecords, DispatchIdempotencyRecordSchema, HISTORY_LIMIT, idempotencyPriority));
    },
    async getDispatchHarvests() {
      return history(await kv.get("harness:dispatch:harvests"), NativeHarvestReceiptSchema, HISTORY_LIMIT);
    },
    async getDispatchHarvest(harvestId: string): Promise<NativeHarvestReceipt | undefined> {
      if (harvestId.trim()) {
        const direct = NativeHarvestReceiptSchema.safeParse(await kv.get(harvestKeySlot(harvestId)));
        if (direct.success) return direct.data;
      }
      const list = history(await kv.get("harness:dispatch:harvests"), NativeHarvestReceiptSchema, HISTORY_LIMIT);
      return list.find((entry) => entry.harvestId === harvestId);
    },
    async setDispatchHarvests(harvests: NativeHarvestReceipt[]) {
      const valid: NativeHarvestReceipt[] = [];
      for (const entry of harvests) {
        const parsed = NativeHarvestReceiptSchema.safeParse(entry);
        if (!parsed.success) continue;
        valid.push(parsed.data);
        await kv.set(harvestKeySlot(parsed.data.harvestId), parsed.data);
      }
      return write("harness:dispatch:harvests", "dispatch", history(valid, NativeHarvestReceiptSchema, HISTORY_LIMIT));
    },
    async getPendingTaskVisits(taskKey: string): Promise<PendingTaskVisit[]> {
      if (!taskKey.trim()) return [];
      return history(await kv.get(pendingVisitsSlot(taskKey)), PendingTaskVisitSchema, HISTORY_LIMIT);
    },
    async setPendingTaskVisits(taskKey: string, visits: PendingTaskVisit[]): Promise<PendingTaskVisit[]> {
      if (!taskKey.trim()) return [];
      const bounded = history(visits, PendingTaskVisitSchema, HISTORY_LIMIT);
      if (bounded.length !== visits.length) throw new Error("Pending Task visits exceed storage limits or are invalid.");
      await kv.set(pendingVisitsSlot(taskKey), bounded);
      return bounded;
    },
    async isReworkApprovalConsumed(id: string) {
      return (await kv.get(`harness:dispatch:consumed-approval:${id}`)) === true;
    },
    markReworkApprovalConsumed(id: string) {
      return kv.set(`harness:dispatch:consumed-approval:${id}`, true);
    },
    async getComplianceFindings() {
      return history(await kv.get("harness:compliance:findings"), ComplianceFindingSchema);
    },
    setComplianceFindings(findings: ComplianceFinding[]) {
      const chronological = [...findings].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      return write("harness:compliance:findings", "compliance", history(chronological, ComplianceFindingSchema));
    },
    async getAttentionItems() {
      return history(await kv.get("harness:attention"), storedAttentionItemSchema, HISTORY_LIMIT, attentionPriority);
    },
    setAttentionItems(items: AttentionItem[], keepId?: string) {
      // Keep the item whose reply is being saved even if the answer exceeds the remaining KV budget.
      const priority = (value: unknown) =>
        value !== null && typeof value === "object" && "id" in value && value.id === keepId
          ? 2 : attentionPriority(value);
      return write("harness:attention", "attention", history(items, storedAttentionItemSchema, HISTORY_LIMIT, priority));
    },
    async getPendingQuestionNotified(): Promise<Record<string, string>> {
      const raw = await kv.get("harness:pending-questions:notified");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0) {
          out[k] = v;
          if (Object.keys(out).length >= 500) break;
        }
      }
      return out;
    },
    async setPendingQuestionNotified(entries: Record<string, string>): Promise<Record<string, string>> {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(entries)) {
        if (typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0) {
          cleaned[k] = v;
          if (Object.keys(cleaned).length >= 500) break;
        }
      }
      await kv.set("harness:pending-questions:notified", cleaned);
      return cleaned;
    },
    async getLocale(fallback: z.infer<typeof localeSchema> = "en") {
      return localeSchema.safeParse(await kv.get("harness:locale")).data ?? fallback;
    },
    setLocale(locale: z.infer<typeof localeSchema>) {
      return write("harness:locale", "locale", localeSchema.parse(locale));
    },
    async getTeam() {
      return teamSchema.parse(await kv.get("harness:team"));
    },
    async getStoredLegacyExecutionPolicy(): Promise<LegacyExecutionPolicyInput | null> {
      const raw = await kv.get("harness:team");
      if (raw === undefined || raw === null || typeof raw !== "object") return null;
      const parsed = teamSchema.parse(raw);
      return {
        maxSlots: parsed.executionPolicy.maxSlots,
        intakeAutoLaunch: parsed.executionPolicy.intakeAutoLaunch,
      };
    },
    async setTeam(team: HarnessTeam) {
      // Every harness:team write bumps the revision so edits based on an older view are rejected.
      const current = teamSchema.parse(await kv.get("harness:team"));
      const { cascadesInvalid, ...parsed } = persistedTeamSchema.parse({ ...team, cascadeRevision: current.cascadeRevision + 1 });
      if (!parsed.cascades) delete parsed.cascades;
      if (!parsed.discoveryProjects || Object.keys(parsed.discoveryProjects).length === 0) delete parsed.discoveryProjects;
      const stored = cascadesInvalid !== undefined && !parsed.cascades ? { ...parsed, cascades: cascadesInvalid } : parsed;
      await write("harness:team", "team", stored as never);
      return { ...parsed, discoveryProjects: parsed.discoveryProjects ?? {}, ...(cascadesInvalid !== undefined && !parsed.cascades ? { cascadesInvalid } : {}) } as HarnessTeam;
    },
    async getGuardConfig() {
      return guardConfigSchema.parse(await kv.get("harness:guard:config"));
    },
    setGuardConfig(config: z.infer<typeof GuardConfigSchema>) {
      return write("harness:guard:config", "guard", guardConfigSchema.parse(config));
    },
    async getGuardAudit() {
      return history(await kv.get("harness:guard:audit"), auditEventSchema);
    },
    setGuardAudit(events: z.infer<typeof GuardAuditEventSchema>[]) {
      return write("harness:guard:audit", "guard", history(events, auditEventSchema));
    },
    async getTriageRecords() {
      return history(await kv.get("harness:decisor:records"), triageRecordSchema);
    },
    setTriageRecords(records: z.infer<typeof triageRecordSchema>[]) {
      return write("harness:decisor:records", "decisor", history(records, triageRecordSchema));
    },
    getReleaseTrainConfig,
    setReleaseTrainConfig,
    async readProfiles(): Promise<ProfileStoreV1> {
      const parsed = StoredProfileStoreV1Schema.safeParse(await kv.get(PROFILES_KEY));
      return parsed.success
        ? sanitizeProfilesForRuntime(parsed.data, options?.devServerAdapter)
        : createDefaultProfileStore();
    },
    updateProfiles(expectedRevision: number, patch: ProfilePatch): Promise<ProfileStoreV1> {
      const prev = profileWriteQueues.get(kv) ?? Promise.resolve();
      const run = prev.then(async () => {
        const raw = await kv.get(PROFILES_KEY);
        const parsed = StoredProfileStoreV1Schema.safeParse(raw);
        if (raw !== undefined && !parsed.success) throw new ProfileStoreInvalidError();
        const current = parsed.success ? parsed.data : createDefaultProfileStore();
        if (current.revision !== expectedRevision) throw new ProfileRevisionConflictError(expectedRevision, current.revision);
        const next = StoredProfileStoreV1Schema.parse({
          ...applyProfilePatch(current, patch, options?.devServerAdapter),
          revision: current.revision + 1,
        });
        const bytes = Buffer.byteLength(JSON.stringify(next), "utf8");
        if (bytes > KV_VALUE_LIMIT) throw new Error(`Profile store exceeds KV value limit (${bytes} > ${KV_VALUE_LIMIT} bytes).`);
        await write(PROFILES_KEY, "profiles", next);
        return sanitizeProfilesForRuntime(next, options?.devServerAdapter);
      });
      profileWriteQueues.set(kv, run.then(() => undefined, () => undefined));
      return run;
    },
    async upsertReleaseTrainProjectConfig(
      projectId: string,
      config: ReleaseTrainRepoConfig,
      expectedRevision?: number,
    ): Promise<ReleaseTrainStore> {
      const normalizedId = projectId.trim();
      if (!normalizedId || normalizedId.length > 128) {
        throw new Error("Invalid release train projectId");
      }
      const parsedConfig = ReleaseTrainRepoConfigSchema.parse(config);
      return serializeReleaseTrainWrite(kv, async () => {
        const current = await getReleaseTrainConfig();
        return setReleaseTrainConfigUnlocked(
          {
            ...current,
            projects: {
              ...current.projects,
              [normalizedId]: parsedConfig,
            },
          },
          expectedRevision,
        );
      });
    },
    async resetReleaseTrainProjectConfig(
      projectId: string,
      expectedRevision?: number,
    ): Promise<ReleaseTrainStore> {
      const normalizedId = projectId.trim();
      return serializeReleaseTrainWrite(kv, async () => {
        const current = await getReleaseTrainConfig();
        const nextProjects = { ...current.projects };
        delete nextProjects[normalizedId];
        return setReleaseTrainConfigUnlocked(
          {
            ...current,
            projects: nextProjects,
          },
          expectedRevision,
        );
      });
    },
    async getCapacityConfig(
      hostId: string,
      legacyExecutionPolicy?: LegacyExecutionPolicyInput | null,
    ): Promise<{ record: CapacityConfigRecordV1; persisted: boolean }> {
      const validHostId = SafeHostIdSchema.parse(hostId);
      const raw = await kv.get(capacityConfigKey(validHostId));
      const stored = parseStoredCapacityConfig(raw, validHostId);
      if (stored) {
        return { record: stored, persisted: true };
      }
      const migrated = migrateLegacyExecutionPolicy(legacyExecutionPolicy, null);
      const record: CapacityConfigRecordV1 = {
        version: 1,
        hostId: validHostId,
        policy: migrated.policy,
        drain: null,
        migrationReceipt: migrated.receipt,
        updatedAtMs: 0,
      };
      return { record, persisted: false };
    },
    async updateCapacityConfig(
      hostId: string,
      expectedRevision: number,
      updater: (current: CapacityConfigRecordV1) => CapacityConfigRecordV1 | Promise<CapacityConfigRecordV1>,
      opts?: { legacyExecutionPolicy?: LegacyExecutionPolicyInput | null },
    ): Promise<CapacityConfigRecordV1> {
      const validHostId = SafeHostIdSchema.parse(hostId);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw new CapacityInvalidStateError(`expectedRevision must be a non-negative integer, got ${String(expectedRevision)}`);
      }
      return serializeCapacityWrite(kv, validHostId, async () => {
        const release = capacityLock ? await capacityLock.acquire(validHostId) : undefined;
        try {
          const raw = await kv.get(capacityConfigKey(validHostId));
          const stored = parseStoredCapacityConfig(raw, validHostId);
          const current: CapacityConfigRecordV1 = stored ?? (() => {
            const migrated = migrateLegacyExecutionPolicy(opts?.legacyExecutionPolicy, null);
            return {
              version: 1 as const,
              hostId: validHostId,
              policy: migrated.policy,
              drain: null,
              migrationReceipt: migrated.receipt,
              updatedAtMs: 0,
            };
          })();
          if (current.policy.revision !== expectedRevision) {
            throw new CapacityRevisionConflictError(validHostId, expectedRevision, current.policy.revision);
          }
          const nextRaw = await updater(structuredClone(current));
          const next = CapacityConfigRecordV1Schema.parse(nextRaw);
          if (next.hostId !== validHostId) {
            throw new CapacityHostMismatchError(validHostId, next.hostId);
          }
          if (next.policy.revision !== current.policy.revision + 1) {
            throw new CapacityInvalidStateError(
              `Capacity revision must advance monotonically from ${current.policy.revision} to ${current.policy.revision + 1}, got ${next.policy.revision}`,
            );
          }
          const bytes = Buffer.byteLength(JSON.stringify(next), "utf8");
          if (bytes > KV_VALUE_LIMIT) {
            throw new Error(`Capacity config exceeds KV value limit (${bytes} > ${KV_VALUE_LIMIT} bytes).`);
          }
          await kv.set(capacityConfigKey(validHostId), next);
          onChanged?.("capacity");
          return next;
        } finally {
          if (release) await release();
        }
      });
    },
    async getCapacityTelemetry(hostId: string): Promise<CapacityTelemetryRecordV1 | undefined> {
      const validHostId = SafeHostIdSchema.parse(hostId);
      const raw = await kv.get(capacityTelemetryKey(validHostId));
      return parseStoredCapacityTelemetry(raw, validHostId);
    },
    async setCapacityTelemetry(
      hostId: string,
      telemetry: Omit<CapacityTelemetryRecordV1, "version" | "hostId">,
    ): Promise<CapacityTelemetryRecordV1> {
      const validHostId = SafeHostIdSchema.parse(hostId);
      const record = CapacityTelemetryRecordV1Schema.parse({
        ...telemetry,
        version: 1,
        hostId: validHostId,
      });
      const bytes = Buffer.byteLength(JSON.stringify(record), "utf8");
      if (bytes > KV_VALUE_LIMIT) {
        throw new Error(`Capacity telemetry exceeds KV value limit (${bytes} > ${KV_VALUE_LIMIT} bytes).`);
      }
      await kv.set(capacityTelemetryKey(validHostId), record);
      onChanged?.("capacity-telemetry");
      return record;
    },
    async getPromptTemplate(id: string): Promise<PromptTemplateRecordV1> {
      return resolvePromptTemplateUnlocked(id);
    },
    async listPromptTemplates(): Promise<PromptTemplateRecordV1[]> {
      const stored = await readStoredPrompts();
      const results: PromptTemplateRecordV1[] = [];
      for (const id of KNOWN_PROMPT_TEMPLATE_IDS) {
        results.push(await resolvePromptTemplateUnlocked(id, stored));
      }
      return results;
    },
    async setPromptTemplate(
      id: string,
      body: string,
      expectedVersion: number,
      opts?: { updatedBy?: string },
    ): Promise<PromptTemplateRecordV1> {
      const spec = getPromptTemplateSpec(id);
      if (!spec) {
        throw new UnknownPromptTemplateError(id);
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
        throw new PromptTemplateValidationError(
          "invalid_version",
          `expectedVersion must be a non-negative integer, got ${String(expectedVersion)}`,
        );
      }
      assertValidPromptTemplateBody(body, spec.requiredPlaceholders);
      const updatedBy = opts?.updatedBy?.trim() || "owner";

      return serializePromptWrite(kv, async () => {
        const stored = await readStoredPrompts();
        const current = await resolvePromptTemplateUnlocked(id, stored);
        if (current.version !== expectedVersion) {
          throw new PromptTemplateVersionConflictError(id, expectedVersion, current.version);
        }
        const prevSnapshot: PromptTemplateHistoryEntryV1 = {
          version: current.version,
          sha256: current.sha256,
          source: current.source,
          body: current.body,
          updatedAt: current.updatedAt,
          updatedBy: current.updatedBy,
        };
        const nextHistory = [...current.history, prevSnapshot].slice(-PROMPT_TEMPLATE_HISTORY_LIMIT);
        const nextEntry: StoredPromptEntryV1 = {
          id: spec.id,
          body,
          version: current.version + 1,
          sha256: computePromptTemplateSha256(body),
          source: "stored",
          updatedAt: nowIso(),
          updatedBy,
          history: nextHistory,
        };
        const nextStore = fitPromptStoreWithinKvLimit(
          StoredPromptTemplatesV1Schema.parse({
            version: 1,
            entries: {
              ...stored.entries,
              [spec.id]: nextEntry,
            },
          }),
          spec.id,
        );
        await write(PROMPTS_KV_KEY, "prompts", nextStore);
        const persisted = nextStore.entries[spec.id];
        return PromptTemplateRecordV1Schema.parse({
          id: spec.id,
          role: spec.role,
          title: spec.title,
          body: persisted.body,
          version: persisted.version,
          sha256: persisted.sha256,
          source: persisted.source,
          updatedAt: persisted.updatedAt,
          updatedBy: persisted.updatedBy,
          history: persisted.history,
        });
      });
    },
    async resetPromptTemplate(
      id: string,
      opts?: { expectedVersion?: number; updatedBy?: string },
    ): Promise<PromptTemplateRecordV1> {
      const spec = getPromptTemplateSpec(id);
      if (!spec) {
        throw new UnknownPromptTemplateError(id);
      }
      if (opts?.expectedVersion !== undefined && (!Number.isInteger(opts.expectedVersion) || opts.expectedVersion < 0)) {
        throw new PromptTemplateValidationError(
          "invalid_version",
          `expectedVersion must be a non-negative integer, got ${String(opts.expectedVersion)}`,
        );
      }
      const updatedBy = opts?.updatedBy?.trim() || "owner";

      return serializePromptWrite(kv, async () => {
        const seed = await loadPromptTemplateSeed(pluginDir, id);
        const stored = await readStoredPrompts();
        const current = await resolvePromptTemplateUnlocked(id, stored);
        if (opts?.expectedVersion !== undefined && current.version !== opts.expectedVersion) {
          throw new PromptTemplateVersionConflictError(id, opts.expectedVersion, current.version);
        }
        const prevSnapshot: PromptTemplateHistoryEntryV1 = {
          version: current.version,
          sha256: current.sha256,
          source: current.source,
          body: current.body,
          updatedAt: current.updatedAt,
          updatedBy: current.updatedBy,
        };
        const nextHistory = [...current.history, prevSnapshot].slice(-PROMPT_TEMPLATE_HISTORY_LIMIT);
        const nextEntry: StoredPromptEntryV1 = {
          id: spec.id,
          body: seed.body,
          version: current.version + 1,
          sha256: seed.sha256,
          source: "default",
          updatedAt: nowIso(),
          updatedBy,
          history: nextHistory,
        };
        const nextStore = fitPromptStoreWithinKvLimit(
          StoredPromptTemplatesV1Schema.parse({
            version: 1,
            entries: {
              ...stored.entries,
              [spec.id]: nextEntry,
            },
          }),
          spec.id,
        );
        await write(PROMPTS_KV_KEY, "prompts", nextStore);
        const persisted = nextStore.entries[spec.id];
        return PromptTemplateRecordV1Schema.parse({
          id: spec.id,
          role: spec.role,
          title: spec.title,
          body: persisted.body,
          version: persisted.version,
          sha256: persisted.sha256,
          source: persisted.source,
          updatedAt: persisted.updatedAt,
          updatedBy: persisted.updatedBy,
          history: persisted.history,
        });
      });
    },
  };
}
