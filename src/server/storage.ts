import { z } from "zod";
import { AttentionItemSchema, HISTORY_LIMIT, SafeThreadIdSchema, sanitizeAttentionItem, type AttentionItem } from "../attention";
import { DEFAULT_TEAM_TEMPLATES, localeSchema, roleIdSchema, triageRecordSchema } from "../engine";
import {
  DEFAULT_GUARD_CONFIG, GuardAuditEventSchema, GuardConfigSchema,
  GuardRulePackIdSchema, sanitizeCommandPreview,
} from "../guard";

import {
  ContextOperationKindSchema, DEFAULT_WATCHDOG_CONFIG, ThreadContextSnapshotSchema, WatchdogConfigSchema,
  type ThreadContextSnapshot, type WatchdogConfig,
} from "../watchdog";
import { ComplianceFindingSchema, DispatchReceiptSchema, type ComplianceFinding, type DispatchReceipt } from "../auditor";

export interface KvLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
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
export const teamSchema = z.object({
  activeTemplateId: z.string().refine((id) => DEFAULT_TEAM_TEMPLATES.some((template) => template.id === id))
    .default("balanced").catch("balanced"),
  roleOverrides: storedOverridesSchema.default(() => ({})),
}).catch(() => ({ activeTemplateId: "balanced", roleOverrides: {} }));

export type HarnessTeam = z.infer<typeof teamSchema>;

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

export const DispatchIdempotencyUnitStatusSchema = z.enum(["pending", "confirmed", "uncertain"]);
export const DispatchIdempotencyUnitSchema = z.object({
  unitId: z.string().min(1),
  projectId: z.string().nullable().optional(),
  threadId: SafeThreadIdSchema.nullable().default(null),
  status: DispatchIdempotencyUnitStatusSchema,
  updatedAt: z.iso.datetime(),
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
  units: z.record(z.string(), DispatchIdempotencyUnitSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type DispatchIdempotencyUnit = z.infer<typeof DispatchIdempotencyUnitSchema>;
export type DispatchIdempotencyRecord = z.infer<typeof DispatchIdempotencyRecordSchema>;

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
}

export function createHarnessStore(kv: KvLike, onChanged?: (topic: string) => void) {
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
      return history(await kv.get("harness:dispatch:idempotency"), DispatchIdempotencyRecordSchema, HISTORY_LIMIT);
    },
    setDispatchIdempotencyRecords(records: DispatchIdempotencyRecord[]) {
      return write("harness:dispatch:idempotency", "dispatch", history(records, DispatchIdempotencyRecordSchema, HISTORY_LIMIT));
    },
    async getDispatchHarvests() {
      return history(await kv.get("harness:dispatch:harvests"), NativeHarvestReceiptSchema, HISTORY_LIMIT);
    },
    setDispatchHarvests(harvests: NativeHarvestReceipt[]) {
      return write("harness:dispatch:harvests", "dispatch", history(harvests, NativeHarvestReceiptSchema, HISTORY_LIMIT));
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
    setTeam(team: HarnessTeam) {
      return write("harness:team", "team", teamSchema.parse(team));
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
  };
}
