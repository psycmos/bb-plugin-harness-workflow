import { z } from "zod";
import { DEFAULT_TEAM_TEMPLATES, localeSchema, roleIdSchema, triageRecordSchema } from "../engine";
import {
  DEFAULT_GUARD_CONFIG, GuardAuditEventSchema, GuardConfigSchema,
  GuardRulePackIdSchema, sanitizeCommandPreview,
} from "../guard";

export interface KvLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export const HARNESS_CHANGED_CHANNEL = "harness-changed";
export const HISTORY_LIMIT = 200;
// The SDK also caps each stored JSON value at 256 KiB.
const KV_VALUE_LIMIT = 256 * 1024;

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

function history<T>(value: unknown, schema: z.ZodType<T>, limit = HISTORY_LIMIT): T[] {
  if (!Array.isArray(value)) return [];
  const newest: T[] = [];
  let bytes = 2; // Array brackets
  for (let i = value.length - 1; i >= 0 && newest.length < limit; i--) {
    const parsed = schema.safeParse(value[i]);
    if (!parsed.success) continue;
    bytes += Buffer.byteLength(JSON.stringify(parsed.data)) + Number(newest.length > 0);
    if (bytes > KV_VALUE_LIMIT) break;
    newest.push(parsed.data);
  }
  return newest.reverse();
}

interface StoredValues {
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

  return {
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
