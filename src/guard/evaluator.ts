import { DEFAULT_GUARD_CONFIG, GUARD_RULES, sanitizeCommandPreview, withAnalysisScope } from "./rules.js";
import type {
  GuardAuditEvent,
  GuardConfig,
  GuardDecision,
  GuardMatch,
  GuardRulePackId,
  GuardSeverity,
} from "./types.js";

const SEVERITY_RANK: Record<GuardSeverity, number> = { medium: 1, high: 2, critical: 3 };

function resolveConfig(config?: Partial<GuardConfig>): GuardConfig {
  return {
    mode: config?.mode === "enforce" ? "enforce" : DEFAULT_GUARD_CONFIG.mode,
    enabledPacks: { ...DEFAULT_GUARD_CONFIG.enabledPacks, ...(config?.enabledPacks ?? {}) },
    disabledRuleIds: Array.isArray(config?.disabledRuleIds) ? config.disabledRuleIds : [],
    maxAuditEvents: config?.maxAuditEvents ?? DEFAULT_GUARD_CONFIG.maxAuditEvents,
  };
}

/** Evaluates a shell/SQL command against the enabled rules. Never throws. */
export function evaluateCommand(
  command: string,
  config?: Partial<GuardConfig>,
  options?: { now?: Date },
): GuardDecision {
  const cfg = resolveConfig(config);
  const text = typeof command === "string" ? command : "";
  const disabled = new Set(cfg.disabledRuleIds);
  const matches: GuardMatch[] = [];

  // One shared parse for all rules; the scope empties the clear-text cache even if a rule throws.
  withAnalysisScope(() => {
    for (const rule of GUARD_RULES) {
      if (!rule.enabledByDefault || cfg.enabledPacks[rule.pack] === false || disabled.has(rule.id)) continue;
      let hit = false;
      try {
        hit = rule.match(text);
      } catch {
        hit = false;
      }
      if (hit) {
        matches.push({
          ruleId: rule.id,
          pack: rule.pack,
          severity: rule.severity,
          title: rule.title,
          remediation: rule.remediation,
        });
      }
    }
  });

  const base = {
    mode: cfg.mode,
    commandPreview: sanitizeCommandPreview(text),
    matches,
    evaluatedAt: (options?.now ?? new Date()).toISOString(),
  };
  if (matches.length === 0) return { ...base, allowed: true, action: "allow" };
  const blocking = cfg.mode === "enforce" && matches.some((m) => m.severity !== "medium");
  return blocking ? { ...base, allowed: false, action: "block" } : { ...base, allowed: true, action: "warn" };
}

let auditCounter = 0;

function newEventId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  auditCounter += 1;
  return `guard-${Date.now().toString(36)}-${auditCounter}`;
}

function highestSeverity(matches: readonly GuardMatch[]): GuardSeverity {
  return matches.reduce<GuardSeverity>(
    (best, m) => (SEVERITY_RANK[m.severity] > SEVERITY_RANK[best] ? m.severity : best),
    "medium",
  );
}

/** Appends an audit event for warn/block decisions, keeping at most `maxEvents` (ring buffer). */
export function appendAuditEvent(
  events: readonly GuardAuditEvent[],
  decision: GuardDecision,
  source: GuardAuditEvent["source"],
  maxEvents: number = DEFAULT_GUARD_CONFIG.maxAuditEvents,
): GuardAuditEvent[] {
  if (decision.action === "allow") return [...events];
  const limit = Number.isFinite(maxEvents) ? Math.max(1, Math.floor(maxEvents)) : DEFAULT_GUARD_CONFIG.maxAuditEvents;
  const event: GuardAuditEvent = {
    id: newEventId(),
    timestamp: decision.evaluatedAt,
    action: decision.action,
    mode: decision.mode,
    commandPreview: sanitizeCommandPreview(decision.commandPreview),
    highestSeverity: highestSeverity(decision.matches),
    ruleIds: decision.matches.map((m) => m.ruleId),
    source,
  };
  return [...events, event].slice(-limit);
}

export interface GuardEventSummary {
  total: number;
  blocked: number;
  warned: number;
  byPack: Record<GuardRulePackId, number>;
  bySeverity: Record<GuardSeverity, number>;
}

/** Aggregates audit events. `byPack` counts each event once per pack it touched. */
export function summarizeGuardEvents(events: readonly GuardAuditEvent[]): GuardEventSummary {
  const packOf = new Map(GUARD_RULES.map((r) => [r.id, r.pack] as const));
  const summary: GuardEventSummary = {
    total: events.length,
    blocked: 0,
    warned: 0,
    byPack: {
      "destructive-fs": 0,
      "git-safety": 0,
      "secrets-exfiltration": 0,
      "database-irreversible": 0,
      "plugin-runtime-safety": 0,
      "harness-discipline": 0,
    },
    bySeverity: { critical: 0, high: 0, medium: 0 },
  };
  for (const event of events) {
    if (event.action === "block") summary.blocked += 1;
    else summary.warned += 1;
    summary.bySeverity[event.highestSeverity] += 1;
    const packs = new Set<GuardRulePackId>();
    for (const id of event.ruleIds) {
      const pack = packOf.get(id);
      if (pack) packs.add(pack);
    }
    for (const pack of packs) summary.byPack[pack] += 1;
  }
  return summary;
}
