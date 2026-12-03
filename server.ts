import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { YAMLParseError } from "yaml";
import { harnessCliCommands, MAX_PLAN_SIZE, runHarnessCli } from "./src/cli";
import { getMessages, reworkApprovalRequired } from "./src/i18n";
import { localizeIntegrationDetail } from "./src/i18n/pt";
import {
  probeOptionalIntegrations, type BbRuntimeProbe, type DiscoveredProviderModel, type GraphStudioGraphsReader,
} from "./src/adapters";
import {
  AttentionItemSchema, AttentionKindSchema, AttentionOptionSchema, AttentionSeveritySchema,
  AttentionStatusSchema, AttentionSummarySchema, CrewAttentionItemSchema, resolveAttentionItem, summarizeAttention,
  formatAttentionReplyMessage, ReplyThreadIdSchema, SafeThreadIdSchema, sanitizeAttentionReplyError, sanitizeAttentionText,
  upsertAttentionItem, type AttentionItem, type CreateAttentionInput, type CrewAttentionItem,
} from "./src/attention";
import {
  assignWave, catalogModelSchema, DEFAULT_MODELS, DEFAULT_ROLE_GUIDE, DEFAULT_TEAM_TEMPLATES,
  getEffectiveRolePolicy, localeSchema, matchesExcludedProvider, mergeDynamicModels, parsePlanContract, planContractSchema,
  selectCoordinatorFallback,
  profileIdSchema, resolveTeamTemplates, roleGuideEntrySchema, summarizeTriageTelemetry, teamTemplateSchema,
  triageRecordSchema, triageRequest, triageVariantSchema, validatePlanContract,
  taskAssignmentSchema, tierSchema, validationResultSchema, waveAssignmentResultSchema,
} from "./src/engine";
import {
  appendAuditEvent, evaluateCommand, GuardAuditEventSchema, GuardConfigSchema, GuardModeSchema,
  GuardRulePackIdSchema, GuardSeveritySchema, GUARD_RULE_PACKS, summarizeGuardEvents,
  type GuardAuditSource,
} from "./src/guard";
import {
  createHarnessStore, HARNESS_CHANGED_CHANNEL, KV_VALUE_LIMIT, overrideRoleSchema, roleOverridesSchema, type HarnessTeam,
} from "./src/server/storage";

import {
  buildHandoverBriefing, ContextOperationKindSchema, evaluateContextBudget, summarizeWatchdog,
  ThreadContextSnapshotSchema, upsertContextSnapshot, WatchdogConfigSchema, WatchdogEvaluationSchema,
  type ThreadContextSnapshot, type WatchdogEvaluation,
} from "./src/watchdog";
import {
  auditDryBypassStreak, auditPendingReviews, auditUntrackedChild, ComplianceFindingSchema, ComplianceSummarySchema, DispatchReceiptSchema,
  evaluateReworkBudget, ReworkBudgetDecisionSchema,
  markReceiptUnitReviewed, ReceiptUnitReviewSchema, reviewerThreadIdsOf, summarizeCompliance, upsertComplianceFinding,
  type ComplianceFindingInput, type DispatchReceipt,
} from "./src/auditor";

import {
  DispatchBlockedReasonSchema, DispatchManifestSchema, DispatchModeSchema, DispatchUnitKindSchema,
  DispatchTriageRecordSchema, DispatchWorkspaceModeSchema, prepareDispatch, type PrepareDispatchReady,
} from "./src/dispatch";

const integrationSchema = z.object({
  id: z.enum(["crew", "firstmate-crew", "account-pool-balanced", "graph-studio"]),
  detectedPluginId: z.string().nullable().optional(),
  installed: z.boolean(),
  running: z.boolean(),
  status: z.enum(["connected", "not_installed", "disabled", "unavailable", "optional"]),
  version: z.string().nullable(),
  detail: z.string(),
  summary: z.record(z.string(), z.unknown()).optional(),
});
const poolCapacitySchema = z.object({
  source: z.enum(["account-pool-balanced", "account-pool", "standalone"]),
  available: z.boolean(),
  pools: z.array(z.object({
    poolKey: z.string(),
    state: z.enum(["green", "yellow", "red", "unknown"]),
    usedPercent: z.number().nullable(),
    readyAccounts: z.number(),
  })),
  usageMap: z.record(z.string(), z.number()),
});
const alertSchema = z.object({
  id: z.string(),
  severity: z.enum(["critical", "high", "medium", "info"]),
  source: z.enum(["guard", "decisor", "integration", "watchdog", "compliance"]),
  title: z.string(),
  detail: z.string(),
  timestamp: z.string(),
});
const telemetrySchema = z.object({
  total: z.number(),
  byVariant: z.record(triageVariantSchema, z.number()),
  suspensionRate: z.number(),
  averageLatencyMs: z.number(),
  recentAlerts: z.array(z.object({ id: z.string(), timestamp: z.string(), vetoReasons: z.array(z.string()) })),
});
const localizedText = z.object({ en: z.string(), pt: z.string() });
const ruleFields = {
  severity: GuardSeveritySchema,
  title: localizedText,
  remediation: localizedText,
};
const guardSummarySchema = z.object({
  total: z.number(),
  blocked: z.number(),
  warned: z.number(),
  byPack: z.record(GuardRulePackIdSchema, z.number()),
  bySeverity: z.record(GuardSeveritySchema, z.number()),
});
const guardHistoryFields = { events: z.array(GuardAuditEventSchema), summary: guardSummarySchema };
const teamStateSchema = z.object({
  activeTemplateId: z.string(),
  roleOverrides: roleOverridesSchema,
  effectivePolicy: z.record(overrideRoleSchema, catalogModelSchema),
});
const assignmentInput = z.object({
  content: z.string().min(1).max(MAX_PLAN_SIZE),
  wave: z.number().int().positive().optional(),
  profile: profileIdSchema.optional(),
  excludeProviders: z.array(z.string()).optional(),
});
const planError = z.object({ ok: z.literal(false), error: z.string() });
const cleared = z.object({ cleared: z.literal(true) });
const guardCommandSchema = z.string().min(1).max(4000);

const snapshotFields = ThreadContextSnapshotSchema.in.shape;
const contextMetrics = z.object({
  threadId: snapshotFields.threadId.optional(),
  usedTokens: snapshotFields.usedTokens.optional(),
  modelContextWindow: snapshotFields.modelContextWindow.optional(),
  activeChildren: snapshotFields.activeChildren.removeDefault().optional(),
});
const contextOperation = z.object({
  operationKind: ContextOperationKindSchema.optional(),
  overrideReason: z.string().trim().max(240).optional(),
});
const watchdogConfigPatch = z.object({
  policy: WatchdogConfigSchema.shape.policy.removeDefault(),
  softTokens: WatchdogConfigSchema.shape.softTokens.removeDefault(),
  softPercent: WatchdogConfigSchema.shape.softPercent.removeDefault(),
  hardTokens: WatchdogConfigSchema.shape.hardTokens.removeDefault(),
  hardPercent: WatchdogConfigSchema.shape.hardPercent.removeDefault(),
  maxTrackedThreads: WatchdogConfigSchema.shape.maxTrackedThreads.removeDefault(),
  maxReworkRounds: WatchdogConfigSchema.shape.maxReworkRounds.removeDefault(),
}).partial();
const watchdogSummarySchema = z.object({
  policy: WatchdogConfigSchema.shape.policy.removeDefault(),
  maxReworkRounds: WatchdogConfigSchema.shape.maxReworkRounds.removeDefault(),
  trackedThreads: z.number(),
  softAlerts: z.number(),
  hardAlerts: z.number(),
  highestUsedTokens: z.number(),
  highestPercent: z.number(),
});
const watchdogState = z.object({ config: WatchdogConfigSchema, summary: watchdogSummarySchema });

const dispatchInput = contextMetrics.extend({
  threadId: ReplyThreadIdSchema.min(1).optional(),
  manifest: DispatchManifestSchema,
  pluginDir: z.string().min(1).max(512)
    .refine((path) => isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path),
      "pluginDir must be an absolute path without control characters.")
    .optional(),
});
const strings = z.array(z.string());
const preparedFields = {
  contextDecision: WatchdogEvaluationSchema.pick({ action: true, level: true, reason: true }).nullable(),
  reworkDecision: ReworkBudgetDecisionSchema.optional(),
  validation: validationResultSchema.nullable(),
  excludedProviders: strings,
  warnings: strings,
};
const preparedDispatchSchema = z.discriminatedUnion("ready", [
  z.object({
    ...preparedFields,
    ready: z.literal(false),
    blockedBy: DispatchBlockedReasonSchema,
    reason: z.string(),
    triage: DispatchTriageRecordSchema.nullable(),
  }),
  z.object({
    ...preparedFields,
    ready: z.literal(true),
    blockedBy: z.null(),
    receiptId: z.string(),
    receiptHash: z.string(),
    mode: DispatchModeSchema,
    operationKind: ContextOperationKindSchema,
    taskKey: z.string().nullable(),
    profile: profileIdSchema,
    triage: DispatchTriageRecordSchema,
    lotReview: waveAssignmentResultSchema.shape.lotReview,
    units: z.array(z.object({
      id: z.string(), title: z.string(), kind: DispatchUnitKindSchema, tier: tierSchema,
      domain: z.string(), ownedPaths: strings, verifyCmd: z.string(),
      workspace: z.object({ mode: DispatchWorkspaceModeSchema, target: z.string().nullable(), spawnArgs: strings }),
      skills: z.object({ skillNames: strings, skillPaths: strings, promptAppendix: z.string() }),
      ...taskAssignmentSchema.pick({ author: true, reviewers: true, warnings: true }).shape,
      requiresBlindReview: z.boolean(),
      promptFilePath: z.string(), promptText: z.string(), spawnArgs: strings,
    })),
  }),
]);
const complianceState = z.object({ receipts: z.array(DispatchReceiptSchema), summary: ComplianceSummarySchema });
const archiveOutcome = z.object({ archivedThreadIds: strings, archiveWarnings: strings });
const archiveReceiptInput = z.object({ receiptId: z.string().trim().min(1) });
const recordReviewInput = ReceiptUnitReviewSchema;
const spawnResultSchema = z.object({ id: snapshotFields.threadId.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/) });
function parseSpawnedThreadId(response: string | { stdout: string }) {
  return spawnResultSchema.parse(JSON.parse(typeof response === "string" ? response : response.stdout)).id;
}
const spawnedUnitSchema = z.object({ unitId: z.string(), threadId: z.string() });
const spawnFailureSchema = z.object({
  unitId: z.string(), error: z.string(), code: z.literal("untracked-spawn").optional(),
});

export const rpcContract = defineRpcContract({
  get_overview: {
    input: z.null(),
    output: z.object({
      locale: localeSchema,
      mode: z.enum(["standalone", "enhanced"]),
      integrations: z.array(integrationSchema),
      poolCapacity: poolCapacitySchema,
      modelsCount: z.number(),
      activeTemplateId: z.string(),
      guardMode: GuardModeSchema,
      guardSummary: guardSummarySchema,
      triageTelemetry: telemetrySchema,
      attentionSummary: AttentionSummarySchema,
      watchdogSummary: watchdogSummarySchema,
      complianceSummary: ComplianceSummarySchema,
      alerts: z.array(alertSchema).max(20),
    }),
  },
  set_locale: {
    input: z.object({ locale: localeSchema }),
    output: z.object({ locale: localeSchema }),
  },
  team_get: {
    input: z.null(),
    output: teamStateSchema.extend({
      models: z.array(catalogModelSchema),
      templates: z.array(teamTemplateSchema),
      roleGuide: z.array(roleGuideEntrySchema),
    }),
  },
  team_apply_template: {
    input: z.object({ templateId: z.string().min(1), clearOverrides: z.boolean().optional() }),
    output: teamStateSchema,
  },
  team_set_override: {
    input: z.object({ role: overrideRoleSchema, modelId: z.string().nullable() }),
    output: teamStateSchema,
  },
  decisor_triage: {
    input: z.object({ request: z.string().trim().min(1).max(4000) }),
    output: z.object({ record: triageRecordSchema, telemetry: telemetrySchema }),
  },
  decisor_list: {
    input: z.null(),
    output: z.object({ records: z.array(triageRecordSchema), telemetry: telemetrySchema }),
  },
  decisor_clear: { input: z.null(), output: cleared },
  plan_validate: {
    input: z.object({ content: z.string().min(1).max(MAX_PLAN_SIZE), strictOwnedPaths: z.boolean().optional() }),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), validation: validationResultSchema, plan: planContractSchema }),
      planError,
    ]),
  },
  plan_assign: {
    input: assignmentInput,
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), result: waveAssignmentResultSchema }),
      planError,
    ]),
  },
  watchdog_get: {
    input: z.null(),
    output: watchdogState.extend({ snapshots: z.array(ThreadContextSnapshotSchema) }),
  },
  watchdog_update_config: { input: watchdogConfigPatch, output: watchdogState },
  watchdog_report_context: {
    input: contextOperation.extend({
      threadId: snapshotFields.threadId,
      title: snapshotFields.title,
      usedTokens: snapshotFields.usedTokens,
      modelContextWindow: snapshotFields.modelContextWindow,
      activeChildren: contextMetrics.shape.activeChildren,
      updatedAt: snapshotFields.updatedAt.optional(),
      taskKey: z.string().trim().max(40).optional(),
      nextStep: z.string().max(1500).optional(),
    }),
    output: z.object({
      snapshot: ThreadContextSnapshotSchema,
      evaluation: WatchdogEvaluationSchema,
      briefing: localizedText,
      summary: watchdogSummarySchema,
    }),
  },
  watchdog_check: {
    input: contextMetrics.merge(contextOperation),
    output: WatchdogEvaluationSchema,
  },
  dispatch_prepare: { input: dispatchInput, output: preparedDispatchSchema },
  dispatch_execute: {
    input: dispatchInput.extend({ dryRun: z.boolean().optional() }),
    output: z.object({
      prepared: preparedDispatchSchema, executed: z.boolean(), spawned: z.array(spawnedUnitSchema),
      failures: z.array(spawnFailureSchema).optional(), coordinatorThreadId: z.string().optional(),
    }),
  },
  dispatch_list: { input: z.null(), output: complianceState },
  dispatch_mark_reviewed: {
    input: ReceiptUnitReviewSchema,
    output: z.object({ receipt: DispatchReceiptSchema, summary: ComplianceSummarySchema }),
  },
  compliance_record_review: {
    input: recordReviewInput,
    output: complianceState.merge(archiveOutcome).extend({
      receipt: DispatchReceiptSchema, findings: z.array(ComplianceFindingSchema),
    }),
  },
  compliance_archive_receipt: {
    input: archiveReceiptInput,
    output: archiveOutcome.extend({ receiptId: z.string(), skippedThreadIds: strings }),
  },
  compliance_close_receipt: {
    input: archiveReceiptInput.extend({ archiveCompleted: z.boolean().optional() }),
    output: archiveOutcome.extend({ receiptId: z.string(), closed: z.literal(true), skippedThreadIds: strings }),
  },
  compliance_status: {
    input: z.null(),
    output: complianceState.extend({
      findings: z.array(ComplianceFindingSchema), pendingReviews: z.array(ComplianceFindingSchema),
    }),
  },
  compliance_audit_child: {
    input: z.object({
      threadId: snapshotFields.threadId, title: snapshotFields.title,
      parentThreadId: snapshotFields.threadId.optional(), timestamp: snapshotFields.updatedAt.optional(),
    }),
    output: z.object({ finding: ComplianceFindingSchema.nullable(), summary: ComplianceSummarySchema }),
  },
  compliance_clear: { input: z.null(), output: cleared },
  guard_get: {
    input: z.null(),
    output: z.object({
      config: GuardConfigSchema,
      packs: z.array(z.object({
        id: GuardRulePackIdSchema,
        title: localizedText,
        description: localizedText,
        enabled: z.boolean(),
        ruleCount: z.number(),
        rules: z.array(z.object({ ...ruleFields, id: z.string(), description: localizedText })),
      })),
      ...guardHistoryFields,
      poolCapacity: poolCapacitySchema,
    }),
  },
  guard_update_config: {
    input: z.object({
      mode: GuardModeSchema.optional(),
      enabledPacks: z.partialRecord(GuardRulePackIdSchema, z.boolean()).optional(),
      confirmEnforce: z.boolean().optional(),
    }),
    output: z.object({ config: GuardConfigSchema }),
  },
  guard_dry_run: {
    input: z.object({ command: guardCommandSchema, recordAudit: z.boolean().optional() }),
    output: z.object({
      ...guardHistoryFields,
      decision: z.object({
        allowed: z.boolean(),
        action: z.enum(["allow", "warn", "block"]),
        mode: GuardModeSchema,
        commandPreview: z.string(),
        evaluatedAt: z.string(),
        matches: z.array(z.object({ ...ruleFields, ruleId: z.string(), pack: GuardRulePackIdSchema })),
      }),
    }),
  },
  guard_clear_audit: { input: z.null(), output: cleared },
  attention_list: {
    input: z.object({ status: z.enum(["open", "resolved", "dismissed", "all"]).optional() }).nullable(),
    output: z.object({
      items: z.array(AttentionItemSchema), crewItems: z.array(CrewAttentionItemSchema), summary: AttentionSummarySchema,
    }),
  },
  attention_add: {
    input: z.object({
      kind: AttentionKindSchema,
      severity: AttentionSeveritySchema.optional(),
      title: z.string().trim().min(1).max(160),
      detail: z.string().max(1500).optional(),
      taskKey: z.string().trim().max(40).nullable().optional(),
      scope: z.string().trim().max(120).nullable().optional(),
      evidence: z.string().trim().max(240).nullable().optional(),
      blocksScope: z.string().trim().max(240).nullable().optional(),
      options: z.array(AttentionOptionSchema).max(6).optional(),
      dedupeKey: z.string().trim().max(120).nullable().optional(),
      replyThreadId: ReplyThreadIdSchema.nullable().optional(),
      source: z.enum(["cli", "ui", "agent", "wave"]).optional(),
    }),
    output: z.object({ item: AttentionItemSchema, deduplicated: z.boolean(), summary: AttentionSummarySchema }),
  },
  attention_resolve: {
    input: z.object({
      id: z.string().min(1), status: AttentionStatusSchema,
      selectedOption: z.string().trim().max(24).nullable().optional(),
      resolutionNote: z.string().max(1000).nullable().optional(),
    }),
    output: z.object({ item: AttentionItemSchema, summary: AttentionSummarySchema }),
  },
  attention_clear_resolved: {
    input: z.null(),
    output: z.object({ removed: z.number().int().nonnegative(), summary: AttentionSummarySchema }),
  },
});

type RpcInput<K extends keyof typeof rpcContract> = z.input<(typeof rpcContract)[K]["input"]>;

function compareAttention(a: AttentionItem, b: AttentionItem) {
  const severity = AttentionSeveritySchema.options;
  return Number(b.status === "open") - Number(a.status === "open")
    || severity.indexOf(a.severity) - severity.indexOf(b.severity)
    || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

function parsePlanInput(content: string) {
  try {
    return parsePlanContract(content);
  } catch (error) {
    // YAML excerpts and schema errors can contain input values or keys.
    if (error instanceof YAMLParseError) {
      const position = error.linePos?.[0];
      throw new Error(position
        ? `Invalid plan YAML at line ${position.line}, column ${position.col}.`
        : "Invalid plan YAML.");
    }
    throw new Error("Input does not contain a valid plan contract.");
  }
}

function rows(payload: unknown, field: string): unknown[] {
  if (Array.isArray(payload)) return payload;
  const parsed = z.object({ [field]: z.array(z.unknown()) }).safeParse(payload);
  return parsed.success ? parsed.data[field] : [];
}

const installedPluginSchema = z.object({
  id: z.string().min(1), status: z.string().optional(), enabled: z.boolean().optional(),
  version: z.string().optional(),
});
const modelRowSchema = z.object({
  id: z.string().optional(), provider: z.string().optional(), providerId: z.string().optional(),
  routeProviderId: z.string().optional(), model: z.string().optional(),
  label: z.string().optional(), displayName: z.string().optional(),
});
const providerRowSchema = z.object({
  id: z.string().min(1), available: z.boolean().optional(), models: z.array(z.unknown()).optional(),
});
const projectRowSchema = z.object({ id: z.string().min(1) });
const crewRowSchema = z.object({
  name: z.string().min(1), status: z.string().optional(), summary: z.string().catch(""),
  escalated: z.array(z.unknown()).catch([]), members: z.array(z.unknown()).catch([]),
});
const escalatedRowSchema = z.object({
  id: z.string().min(1), title: z.string().min(1), owner: z.string().catch(""),
});
const crewMemberRowSchema = z.object({
  key: z.string().min(1), activity: z.string().catch(""), needsYou: z.array(z.string()).min(1),
});

function* crewAttentionFromOverview(projectId: string, overview: unknown): Iterable<CrewAttentionItem> {
  for (const row of rows(overview, "crews")) {
    const { data: crew } = crewRowSchema.safeParse(row);
    if (!crew || crew.status === "stopped") continue;
    for (const entry of crew.escalated) {
      const { data: item } = escalatedRowSchema.safeParse(entry);
      if (!item) continue;
      yield {
        id: `crew-esc-${projectId}-${item.id}`, crew: crew.name, member: item.owner || crew.name,
        projectId, kind: "escalated", threadId: null,
        title: sanitizeAttentionText(item.title, 240),
        detail: sanitizeAttentionText(`Escalated item in crew ${crew.name}`, 800),
      };
    }
    for (const entry of crew.members) {
      const { data: member } = crewMemberRowSchema.safeParse(entry);
      if (!member) continue;
      yield {
        id: `crew-q-${projectId}-${crew.name}-${member.key}`, crew: crew.name, member: member.key,
        projectId, kind: "question", threadId: null,
        title: sanitizeAttentionText(`${member.key}@${crew.name}: ${member.needsYou.join(", ")}`, 240),
        detail: sanitizeAttentionText(crew.summary || member.activity || "Waiting for human input", 800),
      };
    }
  }
}

function normalizeModels(entries: unknown[], providerId?: string) {
  return entries.flatMap((entry) => {
    const { data } = modelRowSchema.safeParse(entry);
    if (!data) return [];
    const separator = data.id?.indexOf("/") ?? -1;
    const provider = providerId ?? data.providerId ?? data.routeProviderId ?? data.provider
      ?? (separator > 0 ? data.id?.slice(0, separator) : undefined);
    const modelId = data.model ?? data.id;
    if (!provider || !modelId || !/^[^/\s]+$/.test(provider)) return [];
    const model = modelId.startsWith(provider + "/") ? modelId.slice(provider.length + 1) : modelId;
    if (!/^[^/\s]+(?:\/[^/\s]+)*$/.test(model)) return [];
    const label = data.label ?? data.displayName;
    return [{ id: `${provider}/${model}`, provider, model, ...(label ? { label } : {}) }];
  });
}

function resolveBbCli() {
  if (process.env.BB_CLI) return process.env.BB_CLI;
  if (process.argv[1]) {
    const packagedCli = resolve(dirname(process.argv[1]), "..", "..", "host-daemon", "dist", "bb");
    if (existsSync(packagedCli)) return packagedCli;
  }
  return "bb";
}

export function createBbRuntimeProbe(bb: BbPluginApi): BbRuntimeProbe {
  let poolSummary: { expiresAt: number; result: Promise<unknown> } | undefined;
  function readSdk() {
    try {
      return bb.sdk;
    } catch {
      return undefined;
    }
  }

  return {
    async listPlugins() {
      const sdk = readSdk();
      if (!sdk) return [];
      return rows(await sdk.plugins.list(), "plugins")
        .flatMap((row) => {
          const parsed = installedPluginSchema.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        });
    },
    async readCrewAttention() {
      try {
        const sdk = readSdk();
        if (!sdk) return [];
        const projects = rows(await sdk.projects.list(), "projects").slice(0, 20);
        const overviews = await Promise.all(projects.map(async (row) => {
          const { data: project } = projectRowSchema.safeParse(row);
          if (!project) return [];
          try {
            const overview = await sdk.plugins.callRpc({
              pluginId: "crew", method: "projectOverview", input: { projectId: project.id }, outputSchema: z.unknown(),
            });
            return crewAttentionFromOverview(project.id, overview);
          } catch {
            return [];
          }
        }));
        const items = new Map<string, CrewAttentionItem>();
        for (const overview of overviews) {
          for (const item of overview) {
            if (items.has(item.id)) continue;
            items.set(item.id, item);
            if (items.size === 50) return [...items.values()];
          }
        }
        return [...items.values()];
      } catch {
        return [];
      }
    },
    async callPluginRpc<T>(pluginId: string, method: string, input: unknown = null): Promise<T> {
      const sdk = readSdk();
      if (!sdk) throw new Error("BB SDK is unavailable");
      const payload = z.json().parse(input);
      const call = (name: string) =>
        sdk.plugins.callRpc({ pluginId, method: name, input: payload, outputSchema: z.unknown() });
      try {
        return await call(method) as T;
      } catch (error) {
        const name = pluginId.split("/").at(-1);
        const isPool = name === "account-pool-balanced" || name === "account-pool";
        if (!isPool || method !== "status") throw error;
        return await call("status.get") as T;
      }
    },
    readPoolSummaryCli() {
      const now = Date.now();
      if (poolSummary && now < poolSummary.expiresAt) return poolSummary.result;

      const result = new Promise<string>((resolveOutput, reject) => {
        execFile(resolveBbCli(), ["pool", "status", "--summary"], { timeout: 5000 }, (error, stdout) => {
          if (error) reject(error);
          else resolveOutput(stdout);
        });
      }).then((stdout): unknown => JSON.parse(stdout)).catch(() => undefined);
      poolSummary = { expiresAt: now + 30_000, result };
      return result;
    },
    async listProviderModels() {
      try {
        const providers = readSdk()?.providers;
        if (!providers) return [];
        const result = typeof providers.models === "function" ? await providers.models() : await providers.list();
        const providerRows = rows(Array.isArray(result) ? [] : result, "providers");
        const models = normalizeModels(rows(result, "models"));
        const byProvider = await Promise.all(
          [...providerRows, ...(Array.isArray(result) ? result : [])].map(async (row) => {
            const { data } = providerRowSchema.safeParse(row);
            if (!data || data.available === false) return [];
            if (data.models) return normalizeModels(data.models, data.id);
            if (Array.isArray(result) || models.some(({ provider }) => provider === data.id)) return [];
            try {
              return normalizeModels(rows(await providers.models({ providerId: data.id }), "models"), data.id);
            } catch {
              return [];
            }
          }),
        );
        const unique = new Map<string, DiscoveredProviderModel>();
        for (const model of [...models, ...byProvider.flat()]) {
          if (!unique.has(model.id)) unique.set(model.id, model);
        }
        return [...unique.values()].filter(({ provider, model }) => {
          if (!provider.startsWith("acp-")) return true;
          const [prefix, ...nestedModel] = model.split("/");
          if (nestedModel.length < 2 || !provider.endsWith(`-${prefix}`)) return true;
          // Keep the advertised route when discovery provides no shorter equivalent.
          return !unique.has(`${provider}/${nestedModel.join("/")}`);
        });
      } catch {
        return [];
      }
    },
  };
}

function resolvePluginDir() {
  const entryDir = new URL(".", import.meta.url);
  return fileURLToPath(entryDir.pathname.endsWith("/dist/") ? new URL("..", entryDir) : entryDir);
}

const liveContextSchema = z.object({
  usedTokens: snapshotFields.usedTokens,
  modelContextWindow: snapshotFields.modelContextWindow,
});
type LiveThreadContext = z.infer<typeof liveContextSchema>;

export async function readBbThreadContext(threadId: string): Promise<LiveThreadContext | null> {
  if (!SafeThreadIdSchema.safeParse(threadId).success) return null;
  try {
    const stdout = await new Promise<string>((resolveOutput, reject) => {
      execFile(resolveBbCli(), ["thread", "context", threadId, "--json"], { timeout: 10_000 }, (error, output) => {
        if (error) reject(error);
        else resolveOutput(output);
      });
    });
    const output: unknown = JSON.parse(stdout);
    const nested = z.object({ usage: liveContextSchema }).safeParse(output);
    return nested.success ? nested.data.usage : liveContextSchema.safeParse(output).data ?? null;
  } catch {
    return null;
  }
}

function attentionDedupeKey(key: string) {
  if (key.length <= 120 && sanitizeAttentionText(key, 120) === key) return key;
  const prefix = key.startsWith("rework-churn:") ? "rework-churn" : "harness";
  return `${prefix}:${createHash("sha256").update(key).digest("hex")}`;
}

function reworkChurnKey(taskKey: string | null, decision: z.infer<typeof ReworkBudgetDecisionSchema>) {
  return `rework-churn:${taskKey ?? "untracked"}:${decision.exceededUnits.map(({ unitId }) => unitId).join(",")}`;
}

function spawnBbThread(argv: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(resolveBbCli(), argv, { timeout: 30_000 }, (error, stdout) => {
      if (error) reject(new Error("BB thread spawn failed."));
      else resolveOutput(stdout);
    });
  });
}

function tellBbThread(threadId: string, message: string): Promise<void> {
  return new Promise((resolveDelivery, reject) => {
    execFile(resolveBbCli(), ["thread", "tell", threadId, message], { timeout: 15_000 }, (error) => {
      if (error) reject(new Error(error.killed ? "BB thread tell timed out." : "BB thread tell failed."));
      else resolveDelivery();
    });
  });
}

export async function archiveBbThread(threadId: string): Promise<void> {
  const id = SafeThreadIdSchema.parse(threadId);
  await new Promise<void>((resolveArchive, reject) => {
    execFile(resolveBbCli(), ["thread", "archive", id], { timeout: 15_000 }, (error) => {
      if (error) reject(new Error(error.killed ? "BB thread archive timed out." : "BB thread archive failed."));
      else resolveArchive();
    });
  });
}

const GRAPH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Extracts graph IDs listed under "Your graphs"; other sections (patterns, shared flows) are ignored. */
export function parseGraphStudioGraphs(stdout: string): string[] {
  const ids: string[] = [];
  let inYourGraphs = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!/^\s/.test(line) && line.trim() !== "") {
      inYourGraphs = /^your graphs\b/i.test(line.trim());
      continue;
    }
    if (!inYourGraphs) continue;
    const id = line.trim().split(/\s+/)[0];
    if (id && GRAPH_ID_PATTERN.test(id) && id.length <= 120 && ids.length < 200) ids.push(id);
  }
  return ids;
}

/** `null` when Graph Studio is not installed or the CLI is unavailable; `[]` when it has no graphs of its own. */
export async function readBbGraphStudioGraphs(): Promise<string[] | null> {
  try {
    const stdout = await new Promise<string>((resolveOutput, reject) => {
      execFile(resolveBbCli(), ["graph-studio", "graphs"], { timeout: 10_000 }, (error, output) => {
        if (error) reject(error);
        else resolveOutput(output);
      });
    });
    return parseGraphStudioGraphs(stdout);
  } catch {
    return null;
  }
}

/** Overview refreshes can be frequent; share one CLI call between them for a short time. */
export function cacheGraphStudioReader(read: GraphStudioGraphsReader, ttlMs = 30_000): GraphStudioGraphsReader {
  let cached: { expiresAt: number; result: Promise<string[] | null> } | undefined;
  return () => {
    const now = Date.now();
    if (!cached || now >= cached.expiresAt) cached = { expiresAt: now + ttlMs, result: read().catch(() => null) };
    return cached.result;
  };
}

const ROLE_TO_CATALOG_PAPEL: Readonly<Record<string, string>> = {
  coordinator: "coordenador",
  integrator: "integrador",
  reviewer: "revisor",
  worker: "peixe",
  triager: "triador",
  arbiter: "arbitro",
};

function todayLisbonIso(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

export function createHarnessService({
  store, probe = { listPlugins: async () => [] }, defaultLocale = "en",
  spawnThread = spawnBbThread, tellThread = tellBbThread, pluginDir = resolvePluginDir(),
  readThreadContext = async () => null, archiveThread = async () => undefined,
  listGraphStudioGraphs = async () => null,
  roleCatalogPath = null,
}: {
  store: ReturnType<typeof createHarnessStore>;
  probe?: BbRuntimeProbe;
  defaultLocale?: z.infer<typeof localeSchema>;
  spawnThread?: (argv: string[]) => Promise<string | { stdout: string }>;
  archiveThread?: (threadId: string) => Promise<void>;
  listGraphStudioGraphs?: GraphStudioGraphsReader;
  tellThread?: (threadId: string, message: string) => Promise<void>;
  pluginDir?: string;
  readThreadContext?: (threadId: string) => Promise<LiveThreadContext | null>;
  roleCatalogPath?: string | null;
}) {
  async function readTeamSynced() {
    const team = await store.getTeam();
    if (!roleCatalogPath || !existsSync(roleCatalogPath)) return team;
    try {
      const parsed = JSON.parse(await readFile(roleCatalogPath, "utf8")) as {
        rolePolicy?: Record<string, { override?: { modelo?: unknown } | null }>;
      };
      if (!parsed.rolePolicy || typeof parsed.rolePolicy !== "object") return team;
      const roleOverrides = { ...team.roleOverrides };
      for (const [role, papel] of Object.entries(ROLE_TO_CATALOG_PAPEL)) {
        const policy = parsed.rolePolicy[papel];
        if (!policy || typeof policy !== "object") continue;
        const modelo = policy.override && typeof policy.override === "object" && typeof policy.override.modelo === "string"
          ? policy.override.modelo.trim()
          : null;
        if (modelo) roleOverrides[role as keyof typeof roleOverrides] = modelo;
        else delete roleOverrides[role as keyof typeof roleOverrides];
      }
      return { ...team, roleOverrides };
    } catch {
      return team;
    }
  }

  async function syncRoleOverridesToCatalog(patch: Partial<Record<string, string | null>>) {
    if (!roleCatalogPath || !existsSync(roleCatalogPath)) return;
    try {
      const parsed = JSON.parse(await readFile(roleCatalogPath, "utf8")) as {
        rolePolicy?: Record<string, { template?: string | null; override?: unknown }>;
      };
      if (!parsed.rolePolicy || typeof parsed.rolePolicy !== "object") return;
      const hoje = todayLisbonIso();
      let changed = false;
      for (const [role, modelId] of Object.entries(patch)) {
        const papel = ROLE_TO_CATALOG_PAPEL[role];
        if (!papel) continue;
        const policy = parsed.rolePolicy[papel];
        if (!policy || typeof policy !== "object") continue;
        if (modelId === null || modelId === undefined || modelId === policy.template) {
          policy.override = null;
        } else {
          policy.override = { modelo: modelId, origem: "dono", desde: hoje, task: null };
        }
        changed = true;
      }
      if (!changed) return;
      const tmp = `${roleCatalogPath}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(parsed, null, 2) + "\n", "utf8");
      try {
        await rename(tmp, roleCatalogPath);
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
    } catch {
      // Best-effort sync: never break harness storage if the external catalog file is unavailable.
    }
  }
  // Queue read-modify-write operations shared by CLI and RPC. A failed write
  // must not prevent subsequent operations from running.
  let pending: Promise<unknown> = Promise.resolve();
  function mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  }

  // Serialise spawns separately so context and inbox writes can continue between units.
  let dispatchPending: Promise<unknown> = Promise.resolve();
  function executeDispatch<T>(operation: () => Promise<T>): Promise<T> {
    const result = dispatchPending.then(operation);
    dispatchPending = result.catch(() => undefined);
    return result;
  }

  async function runtime() {
    const state = await probeOptionalIntegrations(probe, { listGraphStudioGraphs });
    const catalog = mergeDynamicModels(DEFAULT_MODELS, state.models);
    const liveIds = new Set(state.models.map(({ id }) => id));
    const liveModels = catalog.filter(({ id }) => liveIds.has(id));
    const liveCodingModels = liveModels.filter(({ tiers }) => tiers.length > 0);
    return {
      ...state, catalog, liveModels, liveCodingModels,
      assignmentModels: liveCodingModels.length > 0 ? liveCodingModels : catalog,
    };
  }

  async function readCrewItems() {
    if (!probe.readCrewAttention) return [];
    const { crewAttention } = await probeOptionalIntegrations({
      listPlugins: () => probe.listPlugins(), readCrewAttention: probe.readCrewAttention.bind(probe),
    });
    return crewAttention;
  }

  function availableOverrides(team: HarnessTeam, models: typeof DEFAULT_MODELS) {
    const ids = new Set(models.map(({ id }) => id));
    return roleOverridesSchema.parse(Object.fromEntries(
      Object.entries(team.roleOverrides).filter(([, id]) => ids.has(id)),
    ));
  }

  function teamState(team: HarnessTeam, catalog: typeof DEFAULT_MODELS, liveCodingModels: typeof DEFAULT_MODELS) {
    const templates = resolveTeamTemplates(catalog, liveCodingModels);
    return {
      templates,
      state: {
        ...team,
        effectivePolicy: getEffectiveRolePolicy(catalog, team.activeTemplateId, availableOverrides(team, catalog), templates),
      },
    };
  }

  const guardHistory = (events: z.infer<typeof GuardAuditEventSchema>[]) => ({ events, summary: summarizeGuardEvents(events) });
  const triageHistory = (records: z.infer<typeof triageRecordSchema>[]) => ({ records, telemetry: summarizeTriageTelemetry(records) });
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

  async function checkGuard(input: RpcInput<"guard_dry_run">, source: GuardAuditSource) {
    const { command, recordAudit } = rpcContract.guard_dry_run.input.parse(input);
    return mutate(async () => {
      const config = await store.getGuardConfig();
      const decision = evaluateCommand(command, config);
      let events = await store.getGuardAudit();
      if (recordAudit !== false && decision.action !== "allow") {
        events = await store.setGuardAudit(appendAuditEvent(events, decision, source, config.maxAuditEvents));
      }
      return { decision, ...guardHistory(events) };
    });
  }

  async function watchdogStateForStore() {
    const [config, snapshots] = await Promise.all([store.getWatchdogConfig(), store.getWatchdogSnapshots()]);
    return { config, snapshots, summary: summarizeWatchdog(snapshots, config) };
  }

  async function contextSnapshot(input: z.infer<typeof contextMetrics>, config: z.infer<typeof WatchdogConfigSchema>, allowIncomplete = false) {
    const snapshots = input.threadId ? await store.getWatchdogSnapshots() : [];
    const previous = snapshots.find(({ threadId }) => threadId === input.threadId);
    let live: LiveThreadContext | null = null;
    if (input.threadId && (input.usedTokens === undefined || input.modelContextWindow === undefined)) {
      try {
        live = liveContextSchema.safeParse(await readThreadContext(input.threadId)).data ?? null;
      } catch {
        // Keep the last known context when the live probe is unavailable.
      }
    }
    const usedTokens = input.usedTokens ?? live?.usedTokens ?? previous?.usedTokens;
    const modelContextWindow = input.modelContextWindow ?? live?.modelContextWindow ?? previous?.modelContextWindow;
    if (usedTokens === undefined || modelContextWindow === undefined) {
      if (!allowIncomplete && (input.usedTokens !== undefined || input.modelContextWindow !== undefined)) {
        throw new Error("Context checks require both usedTokens and modelContextWindow.");
      }
      return null;
    }
    const snapshot = ThreadContextSnapshotSchema.parse({
      ...previous,
      threadId: input.threadId ?? "current-context",
      usedTokens, modelContextWindow,
      activeChildren: input.activeChildren ?? previous?.activeChildren,
      updatedAt: new Date().toISOString(),
    });
    if (input.threadId && (live || input.usedTokens !== undefined || input.modelContextWindow !== undefined)) {
      await store.setWatchdogSnapshots(upsertContextSnapshot(snapshots, snapshot, config.maxTrackedThreads));
    }
    return snapshot;
  }

  // Called within mutate so the finding and inbox upserts share the service's write queue.
  async function recordFinding(
    input: ComplianceFindingInput,
    attentionKey: string,
    {
      kind = "finding", optionsByLocale, replyThreadId,
    }: Partial<Pick<CreateAttentionInput, "kind" | "replyThreadId">> & {
      optionsByLocale?: Record<"en" | "pt", NonNullable<CreateAttentionInput["options"]>>;
    } = {},
  ) {
    const findings = upsertComplianceFinding(await store.getComplianceFindings(), input);
    await store.setComplianceFindings(findings);
    const locale = await store.getLocale(defaultLocale);
    const options = optionsByLocale?.[locale];
    const dedupeKey = attentionDedupeKey(attentionKey);
    const { item, items } = upsertAttentionItem(await store.getAttentionItems(), {
      kind,
      severity: input.severity,
      title: input.title[locale],
      detail: input.detail[locale],
      taskKey: input.taskKey,
      dedupeKey,
      source: "agent",
      options,
      replyThreadId,
    });
    const updated = { ...item, kind, options: options ? [...options] : item.options };
    await store.setAttentionItems(items.map((entry) => entry.id === item.id ? updated : entry), item.id);
    return updated;
  }

  async function recordContextFinding(
    evaluation: Pick<WatchdogEvaluation, "action" | "level" | "reason" | "threadId" | "overrideReason">,
    briefing: z.infer<typeof localizedText>,
    { timestamp, taskKey = null, receiptId = null }: { timestamp: string; taskKey?: string | null; receiptId?: string | null },
  ) {
    if (evaluation.level === "ok" && evaluation.action !== "overridden") return;
    const { threadId, level, overrideReason } = evaluation;
    const override = evaluation.action === "overridden";
    const kind = override ? "context-override" : level === "hard" ? "context-hard" : "context-soft";
    const attentionKey = override && receiptId ? `watchdog:${threadId}:${level}:override:${receiptId}` : `watchdog:${threadId}:${level}`;
    await recordFinding({
      kind, timestamp, threadId, taskKey, receiptId, severity: level === "hard" ? "high" : "medium",
      dedupeKey: `${kind}:${JSON.stringify([threadId, receiptId])}`,
      title: override ? { en: "Context limit overridden", pt: "Excepção ao limite de contexto" } : evaluation.reason,
      detail: {
        en: override ? `${briefing.en}\nOverride reason: ${overrideReason}` : briefing.en,
        pt: override ? `${briefing.pt}\nJustificação da excepção: ${overrideReason}` : briefing.pt,
      },
    }, attentionKey, { kind: evaluation.action === "block" ? "blocker" : "finding" });
  }

  async function recordReworkFinding(
    decision: z.infer<typeof ReworkBudgetDecisionSchema>,
    { taskKey, threadId, receiptId, timestamp }: Pick<ComplianceFindingInput, "taskKey" | "threadId" | "receiptId" | "timestamp">,
  ) {
    const overridden = decision.action === "overridden";
    const kind = overridden ? "rework-override" : "rework-churn";
    const churnKey = reworkChurnKey(taskKey, decision);
    const dedupeKey = overridden
      ? churnKey.replace(/^rework-churn:/, "rework-override:") + (receiptId ? `:${receiptId}` : "")
      : churnKey;
    const detail = overridden ? {
      en: `${decision.reason.en}\nOverride reason: ${decision.overrideReason}`,
      pt: `${decision.reason.pt}\nJustificação da excepção: ${decision.overrideReason}`,
    } : decision.reason;
    const title = overridden
      ? { en: "Rework limit overridden", pt: "Excepção ao limite de rework" }
      : { en: "Rework limit reached", pt: "Limite de rework atingido" };
    return recordFinding({
      kind, timestamp, threadId, taskKey, receiptId, severity: "high", dedupeKey, title, detail,
    }, dedupeKey, overridden ? {} : {
      kind: "decision",
      replyThreadId: threadId,
      optionsByLocale: {
        en: [
          { key: "a", label: "Accept current verified state and stop the rework loop", recommended: true },
          { key: "b", label: "Simplify or redesign the failing check instead of another patch" },
          { key: "c", label: "Authorize one final rework round with --override-rework-limit" },
        ],
        pt: [
          { key: "a", label: "Aceitar o estado verificado e encerrar o ciclo de rework", recommended: true },
          { key: "b", label: "Simplificar ou redesenhar a verificação que falha em vez de aplicar outra correcção" },
          { key: "c", label: "Autorizar uma última ronda de rework com --override-rework-limit" },
        ],
      },
    });
  }

  async function complianceStatus() {
    const [receipts, findings] = await Promise.all([store.getDispatchReceipts(), store.getComplianceFindings()]);
    return { receipts, findings, summary: summarizeCompliance(receipts, findings) };
  }

  async function saveReceipt(receipt: DispatchReceipt) {
    const validated = DispatchReceiptSchema.parse(receipt);
    if (Buffer.byteLength(JSON.stringify([validated])) > KV_VALUE_LIMIT) {
      throw new Error("Dispatch receipt exceeds the storage limit.");
    }
    const receipts = (await store.getDispatchReceipts()).filter(({ id }) => id !== receipt.id);
    return store.setDispatchReceipts([...receipts, validated]);
  }

  async function prepare(input: RpcInput<"dispatch_prepare">, { auditDryStreak = true } = {}) {
    const { manifest, pluginDir: skillsDir, ...metrics } = dispatchInput.parse(input);
    const [{ assignmentModels: models, capacity, catalog, liveCodingModels }, team] = await Promise.all([runtime(), readTeamSynced()]);
    return mutate(async () => {
      const [config, receipts] = await Promise.all([store.getWatchdogConfig(), store.getDispatchReceipts()]);
      const snapshot = await contextSnapshot(metrics, config, true);
      const evaluation = snapshot && evaluateContextBudget(snapshot, config, {
        operationKind: manifest.operationKind, overrideReason: manifest.overrideContextLimit,
      });
      let contextDecision: z.infer<typeof preparedFields.contextDecision> = null;
      let overrideReason = evaluation?.overrideReason ?? null;
      if (evaluation) {
        const { action, level, reason } = evaluation;
        contextDecision = { action, level, reason };
      } else if (config.policy !== "strict" || manifest.operationKind === "new-wave") {
        const strict = config.policy === "strict";
        const justification = manifest.overrideContextLimit;
        if (strict && justification) {
          overrideReason = sanitizeAttentionText(justification, 240) || "[redacted]";
        }
        contextDecision = {
          action: strict ? (overrideReason ? "overridden" : "block") : "warn",
          level: "ok",
          reason: strict && !overrideReason ? {
            en: "The strict Watchdog policy requires known context. Use --thread to look up context, --used-tokens and --window, or --override-context-limit.",
            pt: "A política strict do Watchdog exige contexto conhecido. Usa --thread para consultar o contexto, --used-tokens e --window, ou --override-context-limit.",
          } : {
            en: "Dispatch context is unknown. Supply --thread to look up context or both --used-tokens and --window.",
            pt: "O contexto do despacho é desconhecido. Usa --thread para consultar o contexto ou indica --used-tokens e --window.",
          },
        };
      }
      const prepared = prepareDispatch(manifest, {
        pluginDir: skillsDir ?? pluginDir, models, poolUsage: capacity.usageMap,
        roleOverrides: availableOverrides(team, models),
        contextCheck: contextDecision ? () => contextDecision : undefined,
        reworkCheck: (args) => evaluateReworkBudget(args, receipts, config.maxReworkRounds),
        parentThreadId: metrics.threadId ?? null,
      });
      const timestamp = new Date().toISOString();
      const receiptId = prepared.ready ? prepared.receiptId : null;
      const taskKey = manifest.taskKey || null;
      // Audit an override even if a subsequent dispatch gate rejects the manifest.
      if (snapshot && evaluation && (evaluation.action === "overridden" || prepared.blockedBy === "context-budget")) {
        await recordContextFinding(evaluation, buildHandoverBriefing(snapshot, { taskKey: taskKey ?? undefined }), {
          timestamp, taskKey, receiptId,
        });
      }
      if (!snapshot && contextDecision?.action === "overridden") {
        await recordContextFinding({
          ...contextDecision, threadId: metrics.threadId ?? "current-context", overrideReason,
        }, contextDecision.reason, { timestamp, taskKey, receiptId });
      }
      let overrideApprovalId: string | null = null;
      const decision = prepared.reworkDecision;
      const findingContext = { timestamp, taskKey, receiptId, threadId: metrics.threadId ?? null };
      if (decision?.action === "overridden") {
        const key = attentionDedupeKey(reworkChurnKey(taskKey, decision));
        const items = await store.getAttentionItems();
        const inboxTaskKey = taskKey === null ? null : sanitizeAttentionText(taskKey, 40);
        const candidates = items.filter((item) => {
          if (item.kind !== "decision" || item.taskKey !== inboxTaskKey) return false;
          const matchesKey = item.dedupeKey === key;
          if (manifest.approvalId === undefined) return matchesKey;
          return item.id === manifest.approvalId &&
            (matchesKey || (taskKey !== null && item.dedupeKey?.startsWith("rework-churn:")));
        });
        for (const item of candidates.reverse()) {
          if (item.status === "resolved" && item.selectedOption === "c" &&
              !receipts.some((receipt) => receipt.executed && receipt.overrideApprovalId === item.id) &&
              !await store.isReworkApprovalConsumed(item.id)) {
            overrideApprovalId = item.id;
            break;
          }
        }
        if (overrideApprovalId === null) {
          const blockDecision = evaluateReworkBudget({
            taskKey, operationKind: manifest.operationKind, units: manifest.units,
          }, receipts, config.maxReworkRounds);
          const item = await recordReworkFinding(blockDecision, { ...findingContext, receiptId: null });
          const reason = reworkApprovalRequired(item.id);
          const locale = await store.getLocale(defaultLocale);
          return {
            prepared: {
              ready: false as const, blockedBy: "rework-churn" as const, reason: reason[locale],
              reworkDecision: { ...blockDecision, reason }, contextDecision: prepared.contextDecision,
              triage: null, validation: null, excludedProviders: prepared.excludedProviders,
              warnings: [reason[locale]],
            },
            receipt: null, overrideApprovalId: null,
          };
        }
        await recordReworkFinding(decision, findingContext);
      } else if (decision?.action === "block") {
        await recordReworkFinding(decision, findingContext);
      }
      if (!prepared.ready) {
        if (prepared.blockedBy === "triage-approval") {
          const scope = createHash("sha256").update(JSON.stringify([metrics.threadId, taskKey, manifest.request])).digest("hex");
          const dedupeKey = `compliance:triage-approval:${scope}`;
          await recordFinding({
            kind: "triage-approval", timestamp, severity: "high", dedupeKey,
            threadId: metrics.threadId ?? null, taskKey, receiptId: null,
            title: { en: "Owner approval required for dispatch", pt: "O despacho exige aprovação do responsável" },
            detail: {
              en: "Shadow triage suspended this request. Obtain owner approval before dispatch.",
              pt: "A triagem suspendeu este pedido. Obtenha aprovação do responsável antes do despacho.",
            },
          }, dedupeKey, { kind: "blocker" });
        }
        return { prepared, receipt: null, overrideApprovalId: null };
      }

      const previous = receipts.find(({ id }) => id === receiptId);
      const receipt: DispatchReceipt = {
        id: prepared.receiptId, receiptHash: prepared.receiptHash, createdAt: previous?.createdAt ?? timestamp,
        mode: prepared.mode, operationKind: prepared.operationKind, taskKey, profile: prepared.profile,
        excludedProviders: prepared.excludedProviders, executed: previous?.executed ?? false,
        coordinatorThreadId: previous?.coordinatorThreadId ??
          (manifest.coordinator?.enabled ? manifest.coordinator.threadId ?? null : null),
        archivedThreadIds: previous?.archivedThreadIds,
        overrideContextReason: overrideReason ?? previous?.overrideContextReason ?? null,
        overrideApprovalId: previous?.executed ? previous.overrideApprovalId : overrideApprovalId,
        overrideReworkReason: prepared.reworkDecision?.overrideReason ?? previous?.overrideReworkReason ?? null,
        units: prepared.units.map((unit, index) => previous ? {
          ...previous.units[index], ownedPaths: unit.ownedPaths,
        } : {
          id: unit.id, kind: unit.kind, title: unit.title, tier: unit.tier, domain: unit.domain,
          authorModelId: unit.author.modelId, authorLab: unit.author.lab,
          reviewerModelIds: unit.reviewers.map(({ modelId }) => modelId),
          workspaceMode: unit.workspace.mode, workspaceTarget: unit.workspace.target,
          injectedSkills: unit.skills.skillNames, requiresBlindReview: unit.requiresBlindReview,
          spawnedThreadId: null, reviewCompleted: false, reviewVerdict: null, reviewerLab: null, reviewerThreadId: null, reviewerThreadIds: [],
          ownedPaths: unit.ownedPaths,
        }),
      };
      // A unit can gain an ASCII thread ID and a JSON-escaped reviewer lab.
      const progressBytes = receipt.units.length * (240 + 6 * 120) +
        (manifest.coordinator?.enabled && !receipt.coordinatorThreadId ? 120 : 0);
      if (Buffer.byteLength(JSON.stringify([receipt])) + progressBytes > KV_VALUE_LIMIT) {
        throw new Error("Dispatch receipt exceeds the storage limit.");
      }
      const saved = await saveReceipt(receipt);
      if (auditDryStreak && !receipt.executed) {
        const finding = auditDryBypassStreak(saved, taskKey, undefined, timestamp);
        if (finding) await recordFinding(finding, finding.dedupeKey);
      }
      let coordinatorArgs: string[] | null | undefined;
      if (manifest.coordinator?.enabled && !receipt.coordinatorThreadId) {
        const { state: { effectivePolicy } } = teamState(team, catalog, liveCodingModels);
        const preferred = effectivePolicy.coordinator;
        const coord = matchesExcludedProvider(preferred, prepared.excludedProviders)
          ? selectCoordinatorFallback(liveCodingModels, prepared.profile, capacity.usageMap, prepared.excludedProviders)
          : preferred;
        const title = manifest.coordinator.title ?? `[${taskKey ?? prepared.receiptId}] Coordinator: ${manifest.request}`.slice(0, 160);
        const prompt = [
          `This thread coordinates dispatch receipt ${prepared.receiptId}.`,
          `Request: ${manifest.request}`,
          "The dispatcher launches the units. Do not spawn threads or perform unit work. End this turn so child units can run.",
        ].join("\n");
        coordinatorArgs = coord ? [
          "thread", "spawn", "--provider", coord.provider, "--model", coord.model, "--title", title,
          "--prompt", prompt, "--json", ...(metrics.threadId ? ["--parent-thread", metrics.threadId] : ["--parent-self"]),
        ] : null;
      }
      return { prepared, receipt, overrideApprovalId, coordinatorArgs };
    });
  }

  async function spawnPrepared(
    prepared: PrepareDispatchReady, initialReceipt: DispatchReceipt, overrideApprovalId: string | null,
    coordinatorArgs: string[] | null | undefined, attachCoordinatorParent: boolean,
  ) {
    const spawned: z.infer<typeof spawnedUnitSchema>[] = [];
    const failures: z.infer<typeof spawnFailureSchema>[] = [];
    const previousFindings = await store.getComplianceFindings();
    let receipt = initialReceipt;
    let approvalToConsume = overrideApprovalId;
    let promptDir: string | undefined;

    async function reportUntrackedSpawn(dedupeKey: string, unitId: string, threadId: string | null) {
      const detail = threadId === null ? {
        en: "BB accepted the spawn but returned no valid thread ID.",
        pt: "O BB aceitou o lançamento mas não devolveu um ID de thread válido.",
      } : {
        en: "BB returned a thread ID but saving dispatch progress failed.",
        pt: "O BB devolveu um ID de thread mas falhou a gravação do progresso do despacho.",
      };
      let error = detail.en;
      try {
        await mutate(() => recordFinding({
          kind: "untracked-spawn", severity: "high", timestamp: new Date().toISOString(),
          threadId, taskKey: receipt.taskKey, receiptId: receipt.id, dedupeKey,
          title: { en: "Untracked dispatch spawn", pt: "Lançamento de despacho sem registo" },
          detail,
        }, `compliance:${dedupeKey}`));
      } catch {
        error += " The compliance finding or Attention item could not be saved.";
      }
      failures.push({ unitId, code: "untracked-spawn", error });
    }

    const result = () => ({
      prepared, executed: receipt.executed, spawned,
      ...(receipt.coordinatorThreadId ? { coordinatorThreadId: receipt.coordinatorThreadId } : {}),
      ...(failures.length ? { failures } : {}),
    });
    if (coordinatorArgs !== undefined) {
      const unitId = "Coordinator";
      const dedupeKey = `untracked-spawn:dispatch:coordinator:${receipt.receiptHash}`;
      if (coordinatorArgs === null) {
        failures.push({ unitId, error: "No eligible live Coordinator model remains after provider exclusions." });
        return result();
      }
      if (previousFindings.some((finding) => finding.dedupeKey === dedupeKey)) {
        failures.push({ unitId, code: "untracked-spawn", error: "Reconcile the earlier Coordinator spawn before retrying." });
        return result();
      }
      let response: Awaited<ReturnType<typeof spawnThread>>;
      try {
        response = await spawnThread(coordinatorArgs);
      } catch {
        failures.push({ unitId, error: "BB did not confirm a Coordinator spawn." });
        return result();
      }
      let coordinatorThreadId: string;
      try {
        coordinatorThreadId = parseSpawnedThreadId(response);
      } catch {
        await reportUntrackedSpawn(dedupeKey, unitId, null);
        return result();
      }
      try {
        const updated = { ...receipt, coordinatorThreadId };
        await mutate(() => saveReceipt(updated));
        receipt = updated;
      } catch {
        await reportUntrackedSpawn(dedupeKey, unitId, coordinatorThreadId);
        return result();
      }
    }

    try {
      for (const [index, unit] of prepared.units.entries()) {
        let threadId = receipt.units[index].spawnedThreadId;
        if (threadId === null) {
          const scope = createHash("sha256").update(JSON.stringify([receipt.receiptHash, unit.id])).digest("hex");
          const dedupeKey = `untracked-spawn:dispatch:${scope}`;
          if (previousFindings.some((finding) => finding.dedupeKey === dedupeKey)) {
            failures.push({
              unitId: unit.id, code: "untracked-spawn",
              error: "An earlier spawn is untracked. Reconcile it before retrying this unit.",
            });
            continue;
          }

          let response: Awaited<ReturnType<typeof spawnThread>>;
          try {
            promptDir ??= await mkdtemp(join(tmpdir(), "harness-dispatch-"));
            const file = join(promptDir, `${index}.md`);
            await writeFile(file, unit.promptText, { encoding: "utf8", flag: "wx", mode: 0o600 });
            const parent = attachCoordinatorParent && receipt.coordinatorThreadId
              ? ["--parent-thread", receipt.coordinatorThreadId] : [];
            response = await spawnThread([...unit.spawnArgs.slice(0, -2), ...parent, "--prompt-file", file]);
          } catch {
            failures.push({ unitId: unit.id, error: "BB did not confirm a spawned thread ID." });
            continue;
          }
          try {
            threadId = parseSpawnedThreadId(response);
          } catch {
            await reportUntrackedSpawn(dedupeKey, unit.id, null);
            continue;
          }
          const confirmedId = threadId;
          try {
            receipt = await mutate(async () => {
              const latest = (await store.getDispatchReceipts()).find(({ id }) => id === receipt.id) ?? receipt;
              // Keep consumption after the bounded receipt history rotates.
              if (approvalToConsume !== null) {
                await store.markReworkApprovalConsumed(approvalToConsume);
                approvalToConsume = null;
              }
              const updated = {
                ...latest, executed: true, overrideApprovalId: overrideApprovalId ?? receipt.overrideApprovalId,
                units: latest.units.map((entry) => entry.id === unit.id ? { ...entry, spawnedThreadId: confirmedId } : entry),
              };
              await saveReceipt(updated);
              return updated;
            });
          } catch {
            await reportUntrackedSpawn(dedupeKey, unit.id, confirmedId);
            continue;
          }
        }
        spawned.push({ unitId: unit.id, threadId });
      }
    } finally {
      if (promptDir !== undefined) await rm(promptDir, { recursive: true, force: true });
    }
    return result();
  }

  function receiptThreadIds(receipt: DispatchReceipt): (string | null)[] {
    return [
      ...receipt.units.flatMap((unit) => [unit.spawnedThreadId, ...reviewerThreadIdsOf(unit)]),
      receipt.coordinatorThreadId,
    ];
  }

  async function archiveThreads(receipt: DispatchReceipt, ids: readonly (string | null)[], skipArchived = false) {
    const knownArchived = new Set(receipt.archivedThreadIds);
    const previousCount = knownArchived.size;
    const archivedThreadIds: string[] = [];
    const skippedThreadIds: string[] = [];
    const archiveWarnings: string[] = [];
    for (const id of new Set(ids)) {
      if (id === null) continue;
      if (skipArchived && knownArchived.has(id)) {
        skippedThreadIds.push(id);
        continue;
      }
      if (!SafeThreadIdSchema.safeParse(id).success) {
        skippedThreadIds.push(id);
        archiveWarnings.push("Skipped an invalid thread ID in the receipt.");
        continue;
      }
      try {
        await archiveThread(id);
        archivedThreadIds.push(id);
        knownArchived.add(id);
      } catch (error) {
        // Do not leak arbitrary subprocess output, arguments or injected error messages.
        archiveWarnings.push(error instanceof Error && error.message === "BB thread archive timed out."
          ? "BB thread archive timed out." : "BB thread archive failed.");
      }
    }
    let savedReceipt = receipt;
    if (knownArchived.size > previousCount) {
      try {
        savedReceipt = await mutate(async () => {
          const receipts = await store.getDispatchReceipts();
          const latest = receipts.find(({ id }) => id === receipt.id);
          if (!latest) throw new Error("Dispatch receipt is no longer retained.");
          const updated = {
            ...latest, archivedThreadIds: [...new Set([...(latest.archivedThreadIds ?? []), ...knownArchived])],
          };
          if (Buffer.byteLength(JSON.stringify([updated])) > KV_VALUE_LIMIT) {
            throw new Error("Dispatch receipt exceeds the storage limit.");
          }
          await store.setDispatchReceipts(receipts.map((entry) => entry.id === updated.id ? updated : entry));
          return updated;
        });
      } catch {
        archiveWarnings.push("Could not save archive progress.");
      }
    }
    return { archivedThreadIds, skippedThreadIds, archiveWarnings, savedReceipt };
  }

  async function recordReview(review: z.output<typeof recordReviewInput>) {
    return mutate(async () => {
      const { receipts, findings } = await complianceStatus();
      const unit = receipts.find(({ id }) => id === review.receiptId)?.units.find(({ id }) => id === review.unitId);
      if (unit && (!unit.spawnedThreadId || !unit.requiresBlindReview)) {
        throw new Error("Blind reviews require a spawned code unit.");
      }
      const updated = markReceiptUnitReviewed(receipts, review);
      const receipt = updated.find(({ id }) => id === review.receiptId)!;
      await saveReceipt(receipt);
      const stored = await store.getDispatchReceipts();
      return { receipt, receipts: stored, findings, summary: summarizeCompliance(stored, findings) };
    });
  }

  const handlers = {
    async get_overview(_input: null) {
      const [{ mode, integrations: runtimeIntegrations, capacity, catalog, crewAttention }, locale, team, config, events, records, attentionItems, watchdog, receipts, findings] =
        await Promise.all([runtime(), store.getLocale(defaultLocale), readTeamSynced(), store.getGuardConfig(),
          store.getGuardAudit(), store.getTriageRecords(), store.getAttentionItems(), watchdogStateForStore(),
          store.getDispatchReceipts(), store.getComplianceFindings()]);
      const { alertTitles, vetoReasons: vetoLabels } = getMessages(locale).overview;
      const integrations = runtimeIntegrations.map((integration) => ({
        ...integration, detail: localizeIntegrationDetail(integration.detail, locale),
      }));
      const triageTelemetry = summarizeTriageTelemetry(records);
      const now = new Date().toISOString();
      const alerts: z.infer<typeof alertSchema>[] = [
        ...findings.map(({ id, severity, kind, title, detail, timestamp }) => ({
          id, severity, source: kind.startsWith("context-") ? "watchdog" as const : "compliance" as const,
          title: title[locale], detail: detail[locale], timestamp,
        })),
        ...events.map((event) => ({
          id: event.id, severity: event.highestSeverity, source: "guard" as const,
          title: alertTitles[event.action],
          detail: event.commandPreview, timestamp: event.timestamp,
        })),
        ...triageTelemetry.recentAlerts.map(({ id, timestamp, vetoReasons }) => ({
          id, timestamp, severity: "high" as const, source: "decisor" as const,
          title: alertTitles.triageSuspended,
          detail: vetoReasons.map((reason) => Object.hasOwn(vetoLabels, reason)
            ? vetoLabels[reason as keyof typeof vetoLabels] : reason).join(", "),
        })),
        ...integrations.filter(({ status }) => status === "unavailable").map(({ id, detail }) => ({
          id, detail: `${id}: ${detail}`, severity: "info" as const, source: "integration" as const,
          title: alertTitles.integrationUnavailable, timestamp: now,
        })),
      ];
      return {
        locale, mode, integrations, poolCapacity: capacity, modelsCount: catalog.length,
        activeTemplateId: team.activeTemplateId, guardMode: config.mode, guardSummary: summarizeGuardEvents(events),
        watchdogSummary: watchdog.summary, complianceSummary: summarizeCompliance(receipts, findings),
        triageTelemetry, attentionSummary: summarizeAttention(attentionItems, crewAttention),
        alerts: alerts.reverse().sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 20),
      };
    },
    async set_locale(input: RpcInput<"set_locale">) {
      const { locale } = rpcContract.set_locale.input.parse(input);
      return mutate(async () => ({ locale: await store.setLocale(locale) }));
    },
    async team_get(_input: null) {
      const [{ catalog, liveCodingModels }, team] = await Promise.all([runtime(), readTeamSynced()]);
      const { state, templates } = teamState(team, catalog, liveCodingModels);
      return {
        ...state, models: catalog, templates, roleGuide: [...DEFAULT_ROLE_GUIDE],
      };
    },
    async team_apply_template(input: RpcInput<"team_apply_template">) {
      const { templateId, clearOverrides } = rpcContract.team_apply_template.input.parse(input);
      if (!DEFAULT_TEAM_TEMPLATES.some(({ id }) => id === templateId)) throw new Error(`Unknown team template: ${templateId}`);
      const { catalog, liveCodingModels } = await runtime();
      return mutate(async () => {
        const { roleOverrides } = await readTeamSynced();
        const nextOverrides = clearOverrides ? {} : roleOverrides;
        const team = await store.setTeam({ activeTemplateId: templateId, roleOverrides: nextOverrides });
        if (clearOverrides) {
          await syncRoleOverridesToCatalog(Object.fromEntries(Object.keys(ROLE_TO_CATALOG_PAPEL).map((r) => [r, null])));
        }
        return teamState(team, catalog, liveCodingModels).state;
      });
    },
    async team_set_override(input: RpcInput<"team_set_override">) {
      const { role, modelId } = rpcContract.team_set_override.input.parse(input);
      const { catalog, liveCodingModels } = await runtime();
      if (modelId !== null && !catalog.some(({ id }) => id === modelId)) throw new Error(`Unknown model: ${modelId}`);
      return mutate(async () => {
        const team = await readTeamSynced();
        const roleOverrides = { ...team.roleOverrides };
        if (modelId === null) delete roleOverrides[role];
        else roleOverrides[role] = modelId;
        await syncRoleOverridesToCatalog({ [role]: modelId });
        return teamState(await store.setTeam({ ...team, roleOverrides }), catalog, liveCodingModels).state;
      });
    },
    async decisor_triage(input: RpcInput<"decisor_triage">) {
      const { request } = rpcContract.decisor_triage.input.parse(input);
      return mutate(async () => {
        const record = triageRequest(request);
        const records = await store.setTriageRecords([...(await store.getTriageRecords()), record]);
        return { record, telemetry: summarizeTriageTelemetry(records) };
      });
    },
    async decisor_list(_input: null) {
      return triageHistory(await store.getTriageRecords());
    },
    async decisor_clear(_input: null) {
      return mutate(async () => {
        await store.setTriageRecords([]);
        return { cleared: true as const };
      });
    },
    async plan_validate(input: RpcInput<"plan_validate">) {
      try {
        const { content, strictOwnedPaths } = rpcContract.plan_validate.input.parse(input);
        const plan = parsePlanInput(content);
        return { ok: true as const, validation: validatePlanContract(plan, { strictOwnedPaths }), plan };
      } catch (error) {
        return { ok: false as const, error: errorMessage(error) };
      }
    },
    async plan_assign(input: RpcInput<"plan_assign">) {
      try {
        const { content, wave, profile, excludeProviders } = rpcContract.plan_assign.input.parse(input);
        const plan = parsePlanInput(content);
        const [{ assignmentModels: models, capacity }, team] = await Promise.all([runtime(), readTeamSynced()]);
        const result = assignWave(plan, {
          wave, profile, excludeProviders, models, poolUsage: capacity.usageMap, roleOverrides: availableOverrides(team, models),
        });
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, error: errorMessage(error) };
      }
    },
    watchdog_get: (_input: null) => watchdogStateForStore(),
    async watchdog_update_config(input: RpcInput<"watchdog_update_config">) {
      const patch = rpcContract.watchdog_update_config.input.parse(input);
      return mutate(async () => {
        const current = await store.getWatchdogConfig();
        const next = WatchdogConfigSchema.parse({
          ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
        });
        const config = await store.setWatchdogConfig(next);
        const snapshots = await store.getWatchdogSnapshots();
        if (next.maxTrackedThreads < current.maxTrackedThreads) await store.setWatchdogSnapshots(snapshots);
        return { config, summary: summarizeWatchdog(snapshots, config) };
      });
    },
    async watchdog_report_context(input: RpcInput<"watchdog_report_context">) {
      const report = rpcContract.watchdog_report_context.input.parse(input);
      return mutate(async () => {
        const { config, snapshots } = await watchdogStateForStore();
        const previous = snapshots.find(({ threadId }) => threadId === report.threadId);
        const title = report.title === undefined ? previous?.title : sanitizeAttentionText(report.title, 160);
        const observed = ThreadContextSnapshotSchema.parse({
          threadId: report.threadId, usedTokens: report.usedTokens, modelContextWindow: report.modelContextWindow,
          ...(title === undefined ? {} : { title }),
          activeChildren: report.activeChildren ?? previous?.activeChildren,
          updatedAt: report.updatedAt ?? new Date().toISOString(),
        });
        const stale = previous !== undefined && Date.parse(previous.updatedAt) > Date.parse(observed.updatedAt);
        const snapshot = stale ? previous : observed;
        const updated = stale ? snapshots
          : await store.setWatchdogSnapshots(upsertContextSnapshot(snapshots, snapshot, config.maxTrackedThreads));
        const evaluation = evaluateContextBudget(snapshot, config, report);
        const briefing = buildHandoverBriefing(snapshot, report);
        if (!stale) await recordContextFinding(evaluation, briefing, { timestamp: snapshot.updatedAt, taskKey: report.taskKey });
        return { snapshot, evaluation, briefing, summary: summarizeWatchdog(updated, config) };
      });
    },
    async watchdog_check(input: RpcInput<"watchdog_check">) {
      const request = rpcContract.watchdog_check.input.parse(input);
      const [config, snapshot] = await mutate(async () => {
        const config = await store.getWatchdogConfig();
        return [config, await contextSnapshot(request, config)] as const;
      });
      return evaluateContextBudget(snapshot ?? {
        threadId: request.threadId ?? "current-context", usedTokens: 0, modelContextWindow: 1,
        activeChildren: request.activeChildren, updatedAt: new Date().toISOString(),
      }, config, request);
    },
    async dispatch_prepare(input: RpcInput<"dispatch_prepare">) {
      return (await prepare(input)).prepared;
    },
    async dispatch_execute(input: RpcInput<"dispatch_execute">): Promise<z.output<typeof rpcContract.dispatch_execute.output>> {
      const { dryRun, ...request } = rpcContract.dispatch_execute.input.parse(input);
      return executeDispatch(async () => {
        const { prepared, receipt, overrideApprovalId, coordinatorArgs } = await prepare(request, { auditDryStreak: dryRun === true });
        if (!prepared.ready || !receipt || dryRun === true) return { prepared, executed: false, spawned: [] };
        return spawnPrepared(prepared, receipt, overrideApprovalId, coordinatorArgs,
          request.manifest.coordinator?.enabled === true && !request.manifest.coordinator.threadId);
      });
    },
    async dispatch_list(_input: null) {
      const { receipts, summary } = await complianceStatus();
      return { receipts, summary };
    },
    async dispatch_mark_reviewed(input: RpcInput<"dispatch_mark_reviewed">) {
      const review = ReceiptUnitReviewSchema.parse(input);
      // Same queue as compliance_record_review/close so a REWORK cannot land between a close's check and archive.
      return executeDispatch(async () => {
        const { receipt, summary } = await recordReview(review);
        return { receipt, summary };
      });
    },
    async compliance_record_review(input: RpcInput<"compliance_record_review">) {
      const review = recordReviewInput.parse(input);
      return executeDispatch(async () => {
        const result = await recordReview(review);
        const ids: (string | null)[] = [];
        if (review.archiveCompleted !== false) {
          const { units } = result.receipt;
          const unit = units.find(({ id }) => id === review.unitId)!;
          // The review has finished whatever the verdict, so its reviewer thread is done.
          ids.push(review.reviewerThreadId ?? unit.reviewerThreadId);
          if (review.verdict === "PASS") {
            // Also retry reviewer threads whose archive failed in an earlier round of this unit.
            ids.push(unit.spawnedThreadId, ...reviewerThreadIdsOf(unit));
            if (units.every((entry) => !entry.requiresBlindReview || entry.reviewCompleted)) {
              // Every receipt thread, so builds whose archive failed on an earlier PASS are retried too.
              ids.push(...receiptThreadIds(result.receipt));
            }
          } else if (review.archiveSuperseded !== false) {
            // REWORK/CHURN: this round's build thread is superseded by the next rework round.
            ids.push(unit.spawnedThreadId);
          }
        }
        const { archivedThreadIds, archiveWarnings, savedReceipt } = await archiveThreads(result.receipt, ids, true);
        return {
          ...result, receipt: savedReceipt, archivedThreadIds, archiveWarnings,
          receipts: result.receipts.map((entry) => entry.id === savedReceipt.id ? savedReceipt : entry),
        };
      });
    },
    async compliance_archive_receipt(input: RpcInput<"compliance_archive_receipt">) {
      const { receiptId } = archiveReceiptInput.parse(input);
      return executeDispatch(async () => {
        const receipt = (await store.getDispatchReceipts()).find(({ id }) => id === receiptId);
        if (!receipt) throw new Error("Dispatch receipt was not found.");
        const { archivedThreadIds, skippedThreadIds, archiveWarnings } =
          await archiveThreads(receipt, receiptThreadIds(receipt), true);
        return { receiptId, archivedThreadIds, skippedThreadIds, archiveWarnings };
      });
    },
    async compliance_close_receipt(input: RpcInput<"compliance_close_receipt">) {
      const { receiptId, archiveCompleted } = rpcContract.compliance_close_receipt.input.parse(input);
      // Same queue as compliance_record_review: the pending check and the archive cannot be split by a REWORK.
      return executeDispatch(async () => {
        const receipt = (await store.getDispatchReceipts()).find(({ id }) => id === receiptId);
        if (!receipt) throw new Error("Dispatch receipt was not found.");
        const pending = auditPendingReviews([receipt]);
        if (pending.length > 0) {
          throw new Error(`Receipt ${receiptId} still has ${pending.length} pending blind review(s). Record them with bb harness compliance review.`);
        }
        if (archiveCompleted === false) {
          return { receiptId, closed: true as const, archivedThreadIds: [], skippedThreadIds: [], archiveWarnings: [] };
        }
        const { archivedThreadIds, skippedThreadIds, archiveWarnings } =
          await archiveThreads(receipt, receiptThreadIds(receipt), true);
        return { receiptId, closed: true as const, archivedThreadIds, skippedThreadIds, archiveWarnings };
      });
    },
    async compliance_status(_input: null) {
      const status = await complianceStatus();
      return { ...status, pendingReviews: auditPendingReviews(status.receipts) };
    },
    async compliance_audit_child(input: RpcInput<"compliance_audit_child">) {
      const child = rpcContract.compliance_audit_child.input.parse(input);
      return mutate(async () => {
        const receipts = await store.getDispatchReceipts();
        const finding = auditUntrackedChild({
          ...child, title: child.title && sanitizeAttentionText(child.title, 160),
        }, receipts, child.timestamp ?? new Date().toISOString());
        if (finding) await recordFinding(finding, `compliance:${finding.dedupeKey}`);
        return { finding, summary: summarizeCompliance(receipts, await store.getComplianceFindings()) };
      });
    },
    async compliance_clear(_input: null) {
      return mutate(async () => {
        await store.setComplianceFindings([]);
        return { cleared: true as const };
      });
    },
    async guard_get(_input: null) {
      const [config, events, { capacity }] = await Promise.all([store.getGuardConfig(), store.getGuardAudit(), runtime()]);
      const packs = GUARD_RULE_PACKS.map(({ id, title, description, rules }) => ({
        id, title, description, enabled: config.enabledPacks[id], ruleCount: rules.length,
        rules: rules.map(({ id, severity, title, description, remediation }) => ({ id, severity, title, description, remediation })),
      }));
      return { config, packs, ...guardHistory(events), poolCapacity: capacity };
    },
    async guard_update_config(input: RpcInput<"guard_update_config">) {
      const { mode, enabledPacks, confirmEnforce } = rpcContract.guard_update_config.input.parse(input);
      return mutate(async () => {
        const current = await store.getGuardConfig();
        if (mode === "enforce" && current.mode !== "enforce" && confirmEnforce !== true) {
          throw new Error("Explicit confirmation (confirmEnforce: true) is required to enable enforce mode");
        }
        const nextPacks = { ...current.enabledPacks };
        for (const id of GuardRulePackIdSchema.options) {
          const enabled = enabledPacks?.[id];
          if (typeof enabled === "boolean") nextPacks[id] = enabled;
        }
        return { config: await store.setGuardConfig({
          ...current, mode: mode ?? current.mode, enabledPacks: nextPacks,
        }) };
      });
    },
    guard_dry_run: (input: RpcInput<"guard_dry_run">) => checkGuard(input, "ui-tester"),
    async guard_clear_audit(_input: null) {
      return mutate(async () => {
        await store.setGuardAudit([]);
        return { cleared: true as const };
      });
    },
    async attention_list(input: RpcInput<"attention_list">) {
      const status = rpcContract.attention_list.input.parse(input)?.status;
      const [allItems, crewItems] = await Promise.all([store.getAttentionItems(), readCrewItems()]);
      const items = status && status !== "all" ? allItems.filter((item) => item.status === status) : allItems;
      return { items: items.sort(compareAttention), crewItems, summary: summarizeAttention(allItems, crewItems) };
    },
    async attention_add(input: RpcInput<"attention_add">) {
      const { severity, source, ...fields } = rpcContract.attention_add.input.parse(input);
      const { item, deduplicated, items } = await mutate(async () => {
        const result = upsertAttentionItem(await store.getAttentionItems(), {
          ...fields, severity: severity ?? (fields.kind === "finding" ? "medium" : "high"), source: source ?? "ui",
        });
        return { ...result, items: await store.setAttentionItems(result.items) };
      });
      return { item, deduplicated, summary: summarizeAttention(items, await readCrewItems()) };
    },
    async attention_resolve(input: RpcInput<"attention_resolve">) {
      const resolution = rpcContract.attention_resolve.input.parse(input);
      const { id, selectedOption } = resolution;
      const { item, items } = await mutate(async () => {
        const existing = await store.getAttentionItems();
        const result = resolveAttentionItem(existing, resolution);
        const next = result.item;
        if (!next) throw new Error(`No attention item with id ${id}`);
        const { options, replyThreadId, status } = next;
        if (selectedOption != null && options.length && !options.some(({ key }) => key === selectedOption)) {
          throw new Error("Invalid selectedOption: choose one of the attention item's option keys.");
        }
        const shouldReply = status === "resolved"
          || (status === "dismissed" && (next.selectedOption || next.resolutionNote?.trim()));
        const previous = existing.find((item) => item.id === id);
        if (replyThreadId && shouldReply && previous?.replyDeliveredAt
          && previous.status === status && previous.selectedOption === next.selectedOption
          && previous.resolutionNote === next.resolutionNote) {
          return { item: previous, items: existing };
        }

        if (!replyThreadId || !shouldReply) {
          return { item: next, items: await store.setAttentionItems(result.items) };
        }

        const saved = await store.setAttentionItems(result.items, id);
        let item: AttentionItem;
        try {
          await tellThread(replyThreadId, formatAttentionReplyMessage(next));
          item = { ...next, replyDeliveredAt: new Date().toISOString(), replyDeliveryError: null };
        } catch (error) {
          item = { ...next, replyDeliveryError: sanitizeAttentionReplyError(errorMessage(error)) };
        }
        const withDelivery = saved.map((entry) => entry.id === id ? item : entry);
        return { item, items: await store.setAttentionItems(withDelivery, id) };
      });
      return { item, summary: summarizeAttention(items, await readCrewItems()) };
    },
    async attention_clear_resolved(_input: null) {
      const { removed, items } = await mutate(async () => {
        const existing = await store.getAttentionItems();
        const openItems = existing.filter(({ status }) => status === "open");
        return { removed: existing.length - openItems.length, items: await store.setAttentionItems(openItems) };
      });
      return { removed, summary: summarizeAttention(items, await readCrewItems()) };
    },
  };

  async function diagnostics() {
    const [{ mode, integrations, models, errors }, config] = await Promise.all([
      probeOptionalIntegrations(probe, { listGraphStudioGraphs }), store.getGuardConfig(),
    ]);
    return { mode, integrations, discoveredModels: models, guardMode: config.mode, errors };
  }

  return { ...handlers, checkGuard, diagnostics };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    defaultLocale: { type: "string", label: "Default language (en or pt)", default: "en" },
  });
  const { defaultLocale } = await settings.get();
  let active = true;
  const store = createHarnessStore(bb.storage.kv, (topic) => {
    if (active) bb.realtime.publish(HARNESS_CHANGED_CHANNEL, { topic });
  });
  const pluginDir = resolvePluginDir();
  const roleCatalogPath = process.env.BB_ROLE_CATALOG_PATH
    ?? (process.env.VITEST ? null : join(homedir(), ".agents", "locais", "fluxo", "model-catalog.json"));
  const { checkGuard, diagnostics, ...handlers } = createHarnessService({
    store, pluginDir, probe: createBbRuntimeProbe(bb), defaultLocale: localeSchema.safeParse(defaultLocale).data,
    readThreadContext: readBbThreadContext, archiveThread: archiveBbThread,
    listGraphStudioGraphs: cacheGraphStudioReader(readBbGraphStudioGraphs),
    roleCatalogPath,
  });
  bb.rpc.register(rpcContract, handlers);
  const service = { ...handlers, checkGuard, diagnostics };
  const eventShape = z.object({
    threadId: snapshotFields.threadId,
    title: snapshotFields.title,
    activeChildren: contextMetrics.shape.activeChildren,
    updatedAt: snapshotFields.updatedAt.optional(),
    usedTokens: snapshotFields.usedTokens.nullish(),
    modelContextWindow: snapshotFields.modelContextWindow.nullish(),
    contextWindowUsage: z.object({
      usedTokens: snapshotFields.usedTokens.nullish(),
      modelContextWindow: snapshotFields.modelContextWindow.nullish(),
      snapshot: z.object({
        usedTokens: snapshotFields.usedTokens,
        contextWindowTokens: snapshotFields.modelContextWindow,
        capturedAt: snapshotFields.updatedAt.optional(),
      }).optional(),
    }).optional(),
  });
  type ContextSubscriber = {
    subscribe(event: string, callback: (payload: unknown) => Promise<void>): unknown;
  };
  const watchEvent = async (payload: unknown) => {
    try {
      if (!active) return;
      const envelope = z.object({ payload: z.unknown(), params: z.unknown() }).safeParse(payload).data;
      const event = eventShape.safeParse(envelope?.payload ?? envelope?.params ?? payload).data;
      if (!event) return;
      const usage = event.contextWindowUsage;
      const usedTokens = usage?.usedTokens ?? usage?.snapshot?.usedTokens ?? event.usedTokens;
      const modelContextWindow = usage?.modelContextWindow ?? usage?.snapshot?.contextWindowTokens ?? event.modelContextWindow;
      if (usedTokens == null || modelContextWindow == null) return;
      await service.watchdog_report_context({
        threadId: event.threadId, title: event.title, activeChildren: event.activeChildren,
        usedTokens, modelContextWindow, updatedAt: event.updatedAt ?? usage?.snapshot?.capturedAt,
      });
    } catch {
      // Provider telemetry is best effort, including storage and malformed payloads.
    }
  };
  let unsubscribe: (() => unknown) | undefined;
  try {
    const events = (bb.sdk as { events?: ContextSubscriber }).events;
    if (typeof events?.subscribe === "function") {
      void Promise.resolve(events.subscribe("thread/contextWindowUsage/updated", watchEvent)).then((stop) => {
        if (typeof stop !== "function") return;
        if (!active) return stop();
        unsubscribe = () => stop();
      }).catch(() => undefined);
    }
  } catch {
    // Hosts can omit event subscriptions or the SDK can still be binding.
  }
  bb.cli.register({
    name: "harness",
    summary: "Plan and dispatch waves, track context and compliance, and manage workflow attention and guard rules",
    commands: harnessCliCommands,
    rendersHelp: true,
    run: (argv, context) => runHarnessCli(argv, { service, ...context, pluginDir }),
  });
  bb.onDispose(async () => {
    active = false;
    try { await unsubscribe?.(); } catch { /* Optional host subscription. */ }
  });
}
