import { z } from "zod";
import { AttentionItemSchema, HISTORY_LIMIT, SafeThreadIdSchema, sanitizeAttentionItem, type AttentionItem } from "../attention";
import { DEFAULT_TEAM_TEMPLATES, localeSchema, roleIdSchema, triageRecordSchema } from "../engine";
import { cascadesSchema } from "../engine/cascade";
import { DEFAULT_EXECUTION_POLICY, discoveryProjectSchema, executionPolicyFields, executionPolicySchema, type DiscoveryProjectsConfig } from "../engine/model-catalog";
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
  applyProfilePatch, createDefaultProfileStore, createProfileStoreSchemas,
  ProfileRevisionConflictError, ProfileStoreInvalidError, PROFILES_KEY,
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

function hydrateExecutionPolicy(raw: unknown, legacyDualReview: boolean | undefined, storedTeam: boolean) {
  const values = z.record(z.string(), z.unknown()).safeParse(raw).data ?? {};
  const policy = { ...DEFAULT_EXECUTION_POLICY, dualReview: legacyDualReview ?? DEFAULT_EXECUTION_POLICY.dualReview };
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const key of executionPolicyFields.keyof().options) {
    if (!Object.hasOwn(values, key)) {
      if (key !== "dualReview" || legacyDualReview === undefined) missing.push(key);
      continue;
    }
    const parsed = executionPolicyFields.shape[key].safeParse(values[key]);
    if (parsed.success) Object.assign(policy, { [key]: parsed.data });
    else {
      invalid.push(key);
      Object.assign(policy, { [key]: DEFAULT_EXECUTION_POLICY[key] });
    }
  }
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
  return policy;
}

export const teamSchema = teamSelectionSchema.extend({
  dualReview: z.boolean().optional().catch(undefined),
  executionPolicy: z.unknown().optional(),
  cascades: z.unknown().optional(),
  discoveryProjects: z.unknown().optional(),
  cascadeRevision: z.int().min(0).catch(0).default(0),
}).optional().catch(undefined).transform((stored) => {
  const { dualReview, executionPolicy, cascades, cascadeRevision, discoveryProjects, ...team } = stored ?? {
    activeTemplateId: "balanced", roleOverrides: {}, cascadeRevision: 0,
    dualReview: undefined, executionPolicy: undefined, cascades: undefined,
  };
  return {
    ...team,
    executionPolicy: hydrateExecutionPolicy(executionPolicy, dualReview, stored !== undefined),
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
}

const profileWriteQueues = new WeakMap<KvLike, Promise<unknown>>();

export interface HarnessStoreOptions {
  devServerAdapter?: DevServerCommandAdapter;
}

export function createHarnessStore(kv: KvLike, onChanged?: (topic: string) => void, options?: HarnessStoreOptions) {
  const profileSchemas = createProfileStoreSchemas(options?.devServerAdapter);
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
    async getLocale(fallback: z.infer<typeof localeSchema> = "en") {
      return localeSchema.safeParse(await kv.get("harness:locale")).data ?? fallback;
    },
    setLocale(locale: z.infer<typeof localeSchema>) {
      return write("harness:locale", "locale", localeSchema.parse(locale));
    },
    async getTeam() {
      return teamSchema.parse(await kv.get("harness:team"));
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
      const parsed = profileSchemas.ProfileStoreV1Schema.safeParse(await kv.get(PROFILES_KEY));
      return parsed.success ? parsed.data : createDefaultProfileStore();
    },
    updateProfiles(expectedRevision: number, patch: ProfilePatch): Promise<ProfileStoreV1> {
      const prev = profileWriteQueues.get(kv) ?? Promise.resolve();
      const run = prev.then(async () => {
        const raw = await kv.get(PROFILES_KEY);
        const parsed = profileSchemas.ProfileStoreV1Schema.safeParse(raw);
        if (raw !== undefined && !parsed.success) throw new ProfileStoreInvalidError();
        const current = parsed.success ? parsed.data : createDefaultProfileStore();
        if (current.revision !== expectedRevision) throw new ProfileRevisionConflictError(expectedRevision, current.revision);
        const next = profileSchemas.ProfileStoreV1Schema.parse({
          ...applyProfilePatch(current, patch, options?.devServerAdapter),
          revision: current.revision + 1,
        });
        const bytes = Buffer.byteLength(JSON.stringify(next), "utf8");
        if (bytes > KV_VALUE_LIMIT) throw new Error(`Profile store exceeds KV value limit (${bytes} > ${KV_VALUE_LIMIT} bytes).`);
        return write(PROFILES_KEY, "profiles", next);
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
  };
}
