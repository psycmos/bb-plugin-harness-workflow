import { z } from "zod";

/** `advisory` evaluates, warns and audits; `enforce` also blocks critical/high matches. */
export type GuardMode = "advisory" | "enforce";
export type GuardSeverity = "critical" | "high" | "medium";
export type GuardRulePackId =
  | "destructive-fs"
  | "git-safety"
  | "secrets-exfiltration"
  | "database-irreversible"
  | "plugin-runtime-safety"
  | "harness-discipline";

export interface GuardLocalizedText {
  en: string;
  pt: string;
}

export interface GuardRule {
  id: string;
  pack: GuardRulePackId;
  severity: GuardSeverity;
  title: GuardLocalizedText;
  description: GuardLocalizedText;
  remediation: GuardLocalizedText;
  enabledByDefault: boolean;
  match: (command: string) => boolean;
}

/** Bilingual metadata of a rule pack plus the rules it contains. */
export interface GuardRulePack {
  id: GuardRulePackId;
  title: GuardLocalizedText;
  description: GuardLocalizedText;
  rules: readonly GuardRule[];
}

export interface GuardConfig {
  mode: GuardMode;
  enabledPacks: Record<GuardRulePackId, boolean>;
  disabledRuleIds: string[];
  maxAuditEvents: number;
}

export interface GuardMatch {
  ruleId: string;
  pack: GuardRulePackId;
  severity: GuardSeverity;
  title: GuardLocalizedText;
  remediation: GuardLocalizedText;
}

export interface GuardDecision {
  allowed: boolean;
  action: "allow" | "warn" | "block";
  mode: GuardMode;
  commandPreview: string;
  matches: GuardMatch[];
  evaluatedAt: string;
}

export type GuardAuditSource = "cli" | "ui-tester" | "hook" | "rpc";

export interface GuardAuditEvent {
  id: string;
  timestamp: string;
  action: "warn" | "block";
  mode: GuardMode;
  commandPreview: string;
  highestSeverity: GuardSeverity;
  ruleIds: string[];
  source: GuardAuditSource;
}

export const GuardModeSchema = z.enum(["advisory", "enforce"]);
export const GuardSeveritySchema = z.enum(["critical", "high", "medium"]);
export const GuardRulePackIdSchema = z.enum([
  "destructive-fs",
  "git-safety",
  "secrets-exfiltration",
  "database-irreversible",
  "plugin-runtime-safety",
  "harness-discipline",
]);

export const GuardConfigSchema = z.object({
  mode: GuardModeSchema,
  enabledPacks: z.record(GuardRulePackIdSchema, z.boolean()),
  disabledRuleIds: z.array(z.string()),
  maxAuditEvents: z.number().int().min(1).max(10_000),
}) satisfies z.ZodType<GuardConfig>;

export const GuardAuditEventSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().min(1),
  action: z.enum(["warn", "block"]),
  mode: GuardModeSchema,
  commandPreview: z.string(),
  highestSeverity: GuardSeveritySchema,
  ruleIds: z.array(z.string()),
  source: z.enum(["cli", "ui-tester", "hook", "rpc"]),
}) satisfies z.ZodType<GuardAuditEvent>;
