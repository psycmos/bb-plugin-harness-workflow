import { cargoProvenanceContract, cargoProvenanceHandlers } from "./src/server/cargo-provenance";
import { readWaveDetails, waveDetailsSchema, waveRunIdSchema } from "./src/server/wave-details";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import * as nodeFs from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import * as nodeOs from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { YAMLParseError } from "yaml";
import { harnessCliCommands, MAX_PLAN_SIZE, runHarnessCli } from "./src/cli";
import { getMessages, reworkApprovalRequired } from "./src/i18n";
import { localizeIntegrationDetail } from "./src/i18n/pt";
import {
  probeOptionalIntegrations, type BbRuntimeProbe, type DiscoveredProviderModel, type GraphStudioGraphsReader,
} from "./src/adapters";
import { readActiveGraphRuns, type ActiveGraphRunsSnapshot } from "./src/adapters/integrations";
import {
  AttentionItemSchema, AttentionKindSchema, AttentionOptionSchema, AttentionSeveritySchema,
  AttentionStatusSchema, AttentionSummarySchema, CrewAttentionItemSchema, resolveAttentionItem, summarizeAttention,
  formatAttentionReplyMessage, ReplyThreadIdSchema, SafeThreadIdSchema, sanitizeAttentionReplyError, sanitizeAttentionText,
  upsertAttentionItem, type AttentionItem, type CreateAttentionInput, type CrewAttentionItem,
} from "./src/attention";
import {
  assignWave, catalogModelSchema, DEFAULT_MODELS, DEFAULT_ROLE_GUIDE, DEFAULT_TEAM_TEMPLATES,
  getEffectiveRolePolicy, H4_SCHEDULING_DEFAULTS, isCodingCatalogModel, localeSchema, matchesExcludedProvider, mergeDynamicModels, normalizeExcludedProviders,
  parsePlanContract, planContractSchema, selectCoordinatorFallback,
  profileIdSchema, resolveTeamTemplates, roleGuideEntrySchema, summarizeTriageTelemetry, schedulingTemplateSchema, withSchedulingPolicy,
  triageRecordSchema, triageRequest, triageVariantSchema, validatePlanContract,
  serviceTierSchema, taskAssignmentSchema, tierSchema, validationResultSchema, waveAssignmentResultSchema,
  type CatalogModel, type Tier,
} from "./src/engine";
import {
  DEFAULT_EXECUTION_POLICY, discoveryProjectInputSchema, discoveryProjectSchema, executionPolicyFields, executionPolicySchema, GENERIC_INTAKE_DENIED_HOME_SUBDIRS, GENERIC_INTAKE_DENIED_SYSTEM_ROOTS, isOrchestratorAliasModel, isUnversionedAliasModel, normalizeGenericIntakeRootPath, isDeniedGenericIntakePath, canonicalDeniedRoot, type ExecutionPolicy,
} from "./src/engine/model-catalog";
import {
  PromptTemplateIdSchema,
  PromptTemplateRecordV1Schema,
  PromptTemplateUpdatedBySchema,
} from "./src/engine/prompt-templates";
import { cascadeEntrySchema, CASCADE_ALTERNATIVES, CASCADE_LISTS, cascadesSchema, effectiveCascades, isConfigurableRoleCascade, keepCascadeList, requiresReviewTiers, MAX_CASCADE_ENTRIES, resolveCascadeEntries, seedCascades, type CascadeList, type Cascades } from "./src/engine/cascade";
import {
  appendAuditEvent, evaluateCommand, GuardAuditEventSchema, GuardConfigSchema, GuardModeSchema,
  GuardRulePackIdSchema, GuardSeveritySchema, GUARD_RULE_PACKS, summarizeGuardEvents,
  type GuardAuditSource,
} from "./src/guard";
import {
  createHarnessStore, HARNESS_CHANGED_CHANNEL, KV_VALUE_LIMIT, NativeHarvestReceiptSchema, NativeHarvestStatusSchema,
  overrideRoleSchema, roleOverridesSchema,
  type DispatchIdempotencyRecord, type HarnessTeam, type KvLike, type NativeHarvestReceipt, type PendingTaskVisit,
} from "./src/server/storage";
import { createNodesStore, type NodesStore } from "./src/server/nodes-store";
import { createNodesConnector, type NodeRealtimeEvent, type NodesConnector } from "./src/server/nodes-conector";
import { createNodesRpcHandlers, nodesRpcContract } from "./src/server/nodes-rpc";
import {
  createDeliveryRoutingService,
  createRoutingRpcHandlers,
  routingRpcContract,
  serializeRoutingService,
  type DeliveryRoutingService,
} from "./src/delivery-routing";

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
  BUNDLED_PACKAGE_SKILLS, computeDispatchIdempotencyKey, computeDispatchReceiptHash, DispatchBlockedReasonSchema, DispatchManifestSchema,
  DispatchModeSchema, DispatchUnitKindSchema, DispatchTriageRecordSchema, DispatchWorkspaceModeSchema, prepareDispatch,
  resolveUnitWorkspace, SkillCatalogUnavailableError,
  type DispatchManifest, type DispatchReceiptPayload, type DispatchSkillCatalogSnapshot, type PrepareDispatchReady,
} from "./src/dispatch";
import {
  buildPreviewSkillPolicy, DEFAULT_SKILL_POLICY_V1, ProjectDevServerV1Schema, ResolvedSkillV1Schema, SafeIdentifierSchema,
  SkillPolicyV1Schema, SkillsRequestV1Schema, SkillsResultV1Schema, resolveSkillsV1,
  type SkillCatalogV1, type SkillPolicyV1, type SkillsRequestV1,
} from "./src/engine/skill-policy";
import {
  loadSkillCatalog, resolveHarnessReleasesRoot, toPublicSkillCatalog,
  type AuthorizedSkillRoots, type PublicSkillEntry, type SkillCatalogFs,
} from "./src/server/skill-catalog";
import {
  ProfileRolesSchema,
  type ProfilePatch, type ProfileStoreV1,
} from "./src/server/project-profiles";
import {
  BlackoutWindowSchema,
  buildCommitStatusContextsGraphQlQuery,
  buildOpenPrsGraphQlQuery,
  buildUpdatePrBranchArgs,
  collectPrLots,
  CommandSpecSchema,
  composeTrainInObjectStore,
  computeAdaptiveScanDelayMs,
  computeRepoTargetHash,
  createDefaultBbCliRunner,
  createDefaultRepoConfig,
  createReleaseTrainEngine,
  createValidatedSendCrew,
  defaultGitRunner,
  diagnosePushActor,
  DeliveryExecutorSchema,
  IntegrationStrategySchema,
  isUpdateBranchConflictError,
  loadRepoReleaseTrainFile,
  parseStatusCheckContextNode,
  ReleaseTrainRepoConfigError,
  LotRiskClassSchema,
  planNextBisectionStep,
  buildPrFeedbackCommentBody,
  PreMergeGuardSchema,
  RATE_LIMIT_BACKOFF_MS,
  ReleaseTrainModeSchema,
  ReleaseTrainRepoConfigSchema,
  resolveEffectiveRepoConfig,
  type BisectLot,
  type DeliveryExecutor,
  type PrBranchUpdateResult,
  type ExecutorDeps,
  type FetchOpenPrsResult,
  type OpenPullRequest,
  type PrChangedFile,
  type QueuedLot,
  type ReleaseTrainRepoConfig,
  type ReleaseTrainStatusEntry,
  type ReleaseTrainTimerScheduler,
} from "./src/release-train";
import {
  CapacityPolicyV1Schema,
  type CapacitySample as PolicyCapacitySample,
} from "./src/engine/capacity-policy";
import {
  CapacityControlInputSchema,
  CapacityDecideInputSchema,
  CapacityStatusInputSchema,
  CapacityUpdateInputSchema,
  createCapacityService,
  type CapacityEngineLimits,
} from "./src/server/capacity-service";
import {
  createCapacityRuntime,
  createServerOneShotTimerScheduler,
  type CapacityCommandRunner,
  type CapacityCursorStore,
  type CapacityRuntimeDeps,
  type CapacityRuntimeStartOptions,
  type NativeEventBus,
  type RegisteredConsumerExecutor,
} from "./src/server/capacity-runtime";
import {
  readCapacitySample,
  type AuthorizedRootInput,
  type BbThreadsPage,
  type CapacitySample as SensorCapacitySample,
  type CapacitySensorsDeps,
  type ConcurrencyLimitStatus,
  type FsAdapter,
  type OsAdapter,
  type PoolsReadResult,
  type RawPoolEntry,
} from "./src/server/capacity-sensors";
import { SafeHostIdSchema, getHostGenericIntakeDeniedRoots, getHostDefaultExecutionPolicy } from "./src/server/storage";
import type { IntakeTimerScheduler, IntakeWakeReason } from "./src/server/intake-tick";
import type { CapacityStatusResponse } from "./src/ui/shared";

export { getHostGenericIntakeDeniedRoots, getHostDefaultExecutionPolicy };

function withHostExecutionPolicy(policy: ExecutionPolicy, homeDir: string = homedir()): ExecutionPolicy {
  const hostDeniedRoots = getHostGenericIntakeDeniedRoots(homeDir);
  return {
    ...policy,
    genericIntakeDeniedRoots: [...new Set([...hostDeniedRoots, ...(policy.genericIntakeDeniedRoots ?? [])])],
  };
}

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
const integrationsStateSchema = z.enum(["pending", "ready", "error"]);
const activeGraphRunSchema = z.object({
  runId: z.string(),
  graphId: z.string(),
  status: z.enum(["running", "waiting-human"]),
  startedAt: z.string().nullable(),
});
const MAX_ACTIVE_GRAPH_RUNS = 6;
const MAX_OVERVIEW_RELEASE_TRAINS_BYTES = 4096;
const MAX_RELEASE_TRAIN_MANIFEST_BYTES = 512 * 1024;
const trainStateSchema = z.enum(["idle", "collecting", "verifying", "bisecting", "paused", "guard-blocked"]);
const trainLotSourceSchema = z.object({
  kind: z.literal("github-pr"),
  prNumber: z.number().int().positive(),
  prUrl: z.string(),
  prAuthor: z.string().nullable(),
  headRefName: z.string(),
});
const trainLotSchema = z.object({
  id: z.string(),
  taskKey: z.string(),
  headSha: z.string(),
  risk: LotRiskClassSchema,
  ageMinutes: z.number(),
  mergeTreeOk: z.boolean().nullable(),
  source: trainLotSourceSchema.optional(),
});
const trainGuardSchema = z.object({
  id: z.string(),
  label: z.string(),
  ok: z.boolean(),
  status: z.enum(["pending", "ok", "failed"]).optional(),
  detail: z.string().nullable().optional(),
  lastRunAtMs: z.number().nullable().optional(),
});
const trainPushActorSchema = z.object({
  login: z.string().nullable(),
  canPush: z.boolean(),
  canAdmin: z.boolean(),
  credentialHelper: z.string().nullable(),
  remoteHasEmbeddedIdentity: z.boolean(),
  overrides: z.boolean(),
});
const trainLastRejectionSchema = z.object({
  lotId: z.string(),
  taskKey: z.string(),
  prNumber: z.number().nullable(),
  reason: z.string(),
  atMs: z.number(),
  command: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  rc: z.number().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  failureKind: z.enum(["timeout", "rc-nonzero", "error"]).nullable().optional(),
  stdoutTail: z.array(z.string()).optional(),
  stderrTail: z.array(z.string()).optional(),
  logPath: z.string().nullable().optional(),
  nodeVersion: z.string().nullable().optional(),
  effectivePath: z.string().nullable().optional(),
});
const trainWaitingOutdatedPrSchema = z.object({
  prNumber: z.number(),
  lotId: z.string(),
  headSha: z.string(),
  phase: z.enum(["outdated", "waiting-ci", "conflict", "attempts-exhausted"]).optional(),
  firstWaitingAtMs: z.number().optional(),
  ciExpired: z.boolean().optional(),
  detail: z.string(),
});
const trainConfigSourceInfoSchema = z.object({
  source: z.enum(["target-ref", "worktree"]),
  ref: z.string().nullable(),
  sha: z.string().nullable(),
  shortSha: z.string().nullable(),
  fileFound: z.boolean(),
  localHeadSha: z.string().nullable(),
  localBehindBy: z.number().nullable(),
  error: z.string().nullable(),
  summary: z.string(),
});
const trainViewSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  mode: ReleaseTrainModeSchema,
  state: trainStateSchema,
  collected: z.number(),
  maxLots: z.number(),
  paused: z.boolean(),
  guards: z.array(trainGuardSchema),
  localTruthMinutes: z.number().nullable(),
  lots: z.array(trainLotSchema),
  lastRejection: trainLastRejectionSchema.nullable().optional(),
  lastNoticeError: z.string().nullable().optional(),
  guardWarning: z.string().nullable().optional(),
  statusSummary: z.string().optional(),
  waitingOutdatedPrs: z.array(trainWaitingOutdatedPrSchema).optional(),
  pushActor: trainPushActorSchema.nullable().optional(),
  configSourceInfo: trainConfigSourceInfoSchema.nullable().optional(),
  lastScanError: z.string().nullable().optional(),
  lastScanAtMs: z.number().nullable().optional(),
});
const releaseTrainMetricsSchema = z.object({
  trainsCompleted: z.number(),
  trainsFailed: z.number(),
  lotsDelivered: z.number(),
  lotsEvictedByBisect: z.number(),
  lotsDeferredConflict: z.number(),
  prsSaved: z.number(),
  deploysSaved: z.number(),
  verifyRunsSaved: z.number(),
  totalLeadTimeMs: z.number(),
  avgLeadTimeMs: z.number(),
  totalComposeMs: z.number(),
  lastDeliveredAt: z.string().nullable(),
  lastLocalSyncStatus: z.enum(["synced", "already-up-to-date", "skipped"]).nullable(),
});
const deliveryExecutorIdSchema = z.enum([
  "deterministic-git",
  "ephemeral-integrator-thread",
  "crew-member",
  "graph-studio-flow",
  "external-command",
]);
const trainProjectConfigSchema = z.strictObject({
  mode: ReleaseTrainModeSchema,
  executor: deliveryExecutorIdSchema,
  crew: z.string(),
  memberAddress: z.string(),
  graphId: z.string(),
  modelOverride: z.string(),
  externalProgram: z.string(),
  externalArgs: z.string(),
  externalTimeoutMs: z.number().int().min(1000).max(3_600_000),
  strategy: IntegrationStrategySchema,
  minLots: z.number().int().min(1).max(12),
  maxLots: z.number().int().min(1).max(12),
  maxWaitMinutes: z.number().int().min(1).max(60),
  quiescenceSeconds: z.number().int().min(0).max(600),
  riskGlobs: z.string(),
  attestation: z.boolean(),
  bisect: z.boolean(),
  syncFfOnly: z.boolean(),
  blackouts: z.string(),
  guards: z.string(),
  verifyCommand: z.string(),
  prSourceEnabled: z.boolean().optional(),
  prSourceLabel: z.string().optional(),
  prSourceRequiredStatus: z.string().optional(),
  prSourceRequiredStatusSources: z.string().optional(),
  prSourcePostMergeNoticeDir: z.string().optional(),
});
type TrainProjectConfigShape = z.infer<typeof trainProjectConfigSchema>;
const trainSettingsProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string().optional(),
  repo: z.string().optional(),
  config: trainProjectConfigSchema,
});
const trainCapabilitiesSchema = z.object({
  mode: z.enum(["standalone", "enhanced"]),
  availableCrewIntegrators: z.array(z.string()),
  availableGraphs: z.array(z.string()),
});
const releaseTrainConfigResultSchema = z.object({
  configRevision: z.number().int().nonnegative(),
  projects: z.array(trainSettingsProjectSchema),
  capabilities: trainCapabilitiesSchema,
  rawProjects: z.record(z.string(), ReleaseTrainRepoConfigSchema),
});
const releaseTrainStatusResultSchema = z.object({
  trains: z.array(trainViewSchema),
  metrics: releaseTrainMetricsSchema,
  nextWakeAtMs: z.number().nullable().optional(),
});
const releaseTrainActionSchema = z.enum(["flush", "pause", "resume", "exclude", "promote"]);
const releaseTrainSyncResultSchema = z.object({
  status: z.enum(["synced", "already-up-to-date", "skipped"]),
  reason: z.enum(["wrong-branch", "dirty", "diverged", "fetch-failed"]).nullable(),
  headBefore: z.string().nullable(),
  headAfter: z.string().nullable(),
  originSha: z.string().nullable(),
});
const releaseTrainLotInputSchema = z.object({
  id: z.string().trim().min(1),
  taskKey: z.string().trim().min(1),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/i),
  headSha: z.string().regex(/^[0-9a-f]{40}$/i),
  bundleDigest: z.string().default(""),
  ownedPaths: z.array(z.string().trim().min(1)).min(1),
  manifestDigest: z.string().trim().min(1).optional(),
  compositeTree: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
  sealedAtMs: z.number().int().nonnegative().optional(),
  files: z.number().int().nonnegative().optional(),
  lines: z.number().int().nonnegative().optional(),
  urgent: z.boolean().optional(),
  tier: z.enum(["T1", "T2", "T3"]).optional(),
  passedCount: z.number().int().nonnegative().optional(),
  c1Count: z.number().int().nonnegative().default(0),
  securityActive: z.array(z.string()).default([]),
  pesado: z.record(z.string(), z.unknown()).optional(),
  attestation: z.record(z.string(), z.unknown()).optional(),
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
const catalogStatusSchema = z.object({
  state: z.string(),
  error: z.string().nullable(),
});
const pendingCatalogOverrideSchema = z.object({
  role: overrideRoleSchema,
  modelId: z.string().min(1),
});
const discoveryProjectViewSchema = z.object({
  prefix: z.string(), name: z.string().nullable(), discovered: z.boolean(), stored: z.boolean(), enabled: z.boolean(),
  bbProjectId: z.string().nullable(), repo: z.string().nullable(), verifyCmdDefault: z.string().nullable(),
  note: z.string().optional(),
});
const discoveryListSchema = z.object({ projects: z.array(discoveryProjectViewSchema), warnings: z.array(z.string()) });
const executionPolicySourcesSchema = z.record(executionPolicyFields.keyof(), z.enum(["default", "stored"]));
const teamStateSchema = z.object({
  activeTemplateId: z.string(),
  roleOverrides: roleOverridesSchema,
  dualReview: z.boolean(),
  executionPolicy: executionPolicySchema,
  executionPolicySources: executionPolicySourcesSchema.optional(),
  effectivePolicy: z.object({
    coordinator: catalogModelSchema, integrator: catalogModelSchema, reviewer: catalogModelSchema,
    worker: catalogModelSchema, triager: catalogModelSchema, arbiter: catalogModelSchema,
    director: catalogModelSchema.optional(), planner: catalogModelSchema.optional(),
  }).strict(),
  catalog: catalogStatusSchema.optional(),
  pendingCatalogOverrides: z.array(pendingCatalogOverrideSchema).optional(),
});
const cascadeQuotaByModelSchema = z.record(z.string(), z.object({
  poolKey: z.string().min(1),
  reservePercent: z.number().min(0).max(100).nullable(),
}));
const cascadeViewEntrySchema = cascadeEntrySchema.extend({ unknown: z.literal(true).optional() }).loose();
const cascadeViewSchema = z.object({
  workerCascade: z.array(cascadeViewEntrySchema),
  reserveCascade: z.array(cascadeViewEntrySchema),
  reviewerCascade: z.array(cascadeViewEntrySchema),
  director: z.array(cascadeViewEntrySchema).optional(),
  planner: z.array(cascadeViewEntrySchema).optional(),
  reviewerSubstitutes: z.array(cascadeViewEntrySchema).optional(),
});
const cascadeStateFields = {
  cascades: cascadeViewSchema.nullable(),
  cascadeVersion: z.literal(1),
  cascadeRevision: z.number().int().min(0),
  cascadeSource: z.enum(["stored", "seed", "invalid"]),
};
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
  environmentId: SafeIdentifierSchema.optional(),
  environmentByProject: z.record(SafeIdentifierSchema, SafeIdentifierSchema).optional(),
  cwd: z.string().min(1).max(512)
    .refine((path) => isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path),
      "cwd must be an absolute path without control characters.")
    .optional(),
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
    blockedBy: z.union([DispatchBlockedReasonSchema, z.literal("capacity-draining"), z.literal("capacity-unavailable")]),
    reason: z.string(),
    triage: DispatchTriageRecordSchema.nullable(),
  }),
  z.object({
    ...preparedFields,
    ready: z.literal(true),
    blockedBy: z.null(),
    receiptId: z.string(),
    receiptHash: z.string(),
    idempotencyKey: z.string(),
    skillResolutionVersion: z.literal(1).optional(),
    skillPolicyRevision: z.number().int().min(0).optional(),
    skillResolutionDigest: z.string().optional(),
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
      skills: z.object({
        skillIds: strings.optional(),
        skillNames: strings,
        skillPaths: strings,
        resolvedSkills: z.array(ResolvedSkillV1Schema).optional(),
        policyRevision: z.number().int().min(0).optional(),
        resolutionDigest: z.string().optional(),
        promptAppendix: z.string(),
      }),
      ...taskAssignmentSchema.pick({ author: true, reviewers: true, warnings: true }).shape,
      serviceTier: serviceTierSchema.nullable().optional(),
      requiresBlindReview: z.boolean(),
      promptFilePath: z.string(), promptText: z.string(), spawnArgs: strings,
    })),
  }),
]);
const profileSkillIdSchema = z.string().trim().min(1).max(128);
const profileSkillIdListSchema = z.array(profileSkillIdSchema).max(256);
const profileProjectTransportSchema = z.strictObject({
  skills: z.strictObject({
    always: profileSkillIdListSchema,
    byDomain: z.record(profileSkillIdSchema, profileSkillIdListSchema),
  }),
  devServer: ProjectDevServerV1Schema.optional(),
});
const profileStoreTransportSchema = z.strictObject({
  version: z.literal(1),
  revision: z.int().min(0),
  roles: ProfileRolesSchema,
  projects: z.record(profileSkillIdSchema, profileProjectTransportSchema),
});
const profilePatchTransportSchema = z.strictObject({
  roles: ProfileRolesSchema.partial().optional(),
  projects: z.record(profileSkillIdSchema, profileProjectTransportSchema.nullable()).optional(),
});
const publicSkillEntrySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  scope: z.string().min(1),
  providers: z.array(z.string()),
  pluginId: z.string().nullable(),
  sha256: z.string().min(1),
});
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

const capacitySignalQualitySchema = z.enum(["ok", "unsupported", "unknown"]);
const capacityPoolPhaseCapSchema = z.object({
  poolKey: z.string(),
  usedPercent: z.number().nullable(),
  readyAccounts: z.number(),
  workerCap: z.number().nullable().optional(),
  reviewCap: z.number().nullable().optional(),
  continuationCap: z.number().nullable().optional(),
  quality: capacitySignalQualitySchema.optional(),
});
const capacityVolumeSampleSchema = z.object({
  id: z.string(),
  free: z.number().nullable(),
  total: z.number().nullable(),
  quality: capacitySignalQualitySchema.optional(),
});
const capacitySampleViewSchema = z.object({
  sampleId: z.string().optional(),
  hostId: z.string().optional(),
  observedAtMs: z.number().nullable(),
  cpu: z.object({
    load1: z.number().nullable(),
    cores: z.number().nullable(),
    ratio: z.number().nullable(),
    quality: capacitySignalQualitySchema.optional(),
  }),
  ram: z.object({
    available: z.number().nullable(),
    total: z.number().nullable(),
    quality: capacitySignalQualitySchema.optional(),
  }),
  volumes: z.array(capacityVolumeSampleSchema),
  pids: z.object({
    current: z.number().nullable(),
    max: z.number().nullable(),
    quality: capacitySignalQualitySchema.optional(),
  }),
  bb: z.object({
    globalLimit: z.number().nullable(),
    hostLimit: z.number().nullable(),
    globalUsed: z.number().nullable(),
    hostUsed: z.number().nullable(),
    complete: z.boolean().optional(),
    quality: capacitySignalQualitySchema.optional(),
  }),
  pools: z.array(capacityPoolPhaseCapSchema),
  quality: z.union([
    capacitySignalQualitySchema,
    z.object({
      overall: capacitySignalQualitySchema,
      cpu: capacitySignalQualitySchema.optional(),
      ram: capacitySignalQualitySchema.optional(),
      disk: capacitySignalQualitySchema.optional(),
      pids: capacitySignalQualitySchema.optional(),
      bb: capacitySignalQualitySchema.optional(),
      pools: capacitySignalQualitySchema.optional(),
    }),
  ]),
});
const capacityQueueItemSchema = z.object({
  id: z.string(),
  phase: z.enum(["worker", "review", "continuation"]).optional(),
  reason: z.string().optional(),
  poolKey: z.string().optional(),
});
const capacityQueueSummarySchema = z.object({
  ready: z.number(),
  running: z.number(),
  held: z.number(),
  complete: z.boolean().optional(),
  heldByReason: z.record(z.string(), z.number()).optional(),
  items: z.object({
    ready: z.array(capacityQueueItemSchema).optional(),
    running: z.array(capacityQueueItemSchema).optional(),
    held: z.array(capacityQueueItemSchema).optional(),
  }).optional(),
});
const capacityDecisionViewSchema = z.object({
  epoch: z.number(),
  grants: z.union([z.number(), z.array(z.unknown()).readonly()]),
  held: z.union([z.number(), z.array(z.unknown()).readonly()]),
  reason: z.string().nullable(),
  expiresAtMs: z.number().nullable(),
});
const capacityDrainProgressSchema = z.object({
  activeCount: z.number().nullable(),
  targetCount: z.number(),
  complete: z.boolean(),
});
const capacityStatusResponseSchema = z.object({
  version: z.literal(1),
  hostId: z.string(),
  revision: z.number().int().min(0),
  policy: CapacityPolicyV1Schema,
  sample: capacitySampleViewSchema.nullable(),
  limits: z.object({
    maxRuns: z.number(),
    maxWorkers: z.number(),
    poolCaps: z.record(
      z.string(),
      z.union([
        z.number(),
        z.object({
          worker: z.number().optional(),
          review: z.number().optional(),
          continuation: z.number().optional(),
        }),
      ]),
    ),
  }),
  queue: capacityQueueSummarySchema,
  decision: capacityDecisionViewSchema.nullable(),
  drain: capacityDrainProgressSchema.optional(),
  sensorReasons: z.record(z.string(), z.string()).optional(),
});
const capacityDecideResultSchema = z.object({
  version: z.literal(1),
  hostId: z.string(),
  revision: z.number().int().min(0),
  epoch: z.number().int().min(0),
  grants: z.array(z.unknown()),
  held: z.array(z.unknown()),
  reason: z.string(),
  expiresAtMs: z.number().nullable(),
});

export const CAPACITY_SAMPLE_INTERVAL_MS = 5_000;
export const HARNESS_CAPACITY_CHANNEL = "harness-capacity";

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
      catalog: catalogStatusSchema.optional(),
      integrationsState: integrationsStateSchema,
      interactionEvents: z.enum(["subscribed", "polling", "unavailable"]),
      interactionEventsDetail: z.string().optional(),
      pendingQuestionPollTimeouts: z.number().int().nonnegative().optional(),
    }),
  },
  get_overview_runtime: {
    input: z.union([z.null(), z.object({ refresh: z.boolean().optional() })]),
    output: z.object({
      integrations: z.array(integrationSchema),
      mode: z.enum(["standalone", "enhanced"]),
      modelsCount: z.number(),
      poolCapacity: poolCapacitySchema,
      /** `null` when Graph Studio cannot be read; the card is hidden then. */
      activeGraphRuns: z.array(activeGraphRunSchema).max(MAX_ACTIVE_GRAPH_RUNS).nullable(),
      releaseTrains: z.array(trainViewSchema).nullable().optional(),
      integrationsState: z.enum(["ready", "error"]),
      detail: z.string().optional(),
    }),
  },
  waves_get: {
    input: z.union([z.null(), z.object({ runId: waveRunIdSchema })]),
    output: z.object({ available: z.boolean(), waves: z.array(waveDetailsSchema) }),
  },
  set_locale: {
    input: z.object({ locale: localeSchema }),
    output: z.object({ locale: localeSchema }),
  },
  team_get: {
    input: z.null(),
    output: teamStateSchema.extend({
      ...cascadeStateFields,
      triager: z.string(),
      models: z.array(catalogModelSchema),
      cascadeSelectableModels: z.array(catalogModelSchema).optional(),
      cascadeQuotaByModel: cascadeQuotaByModelSchema.optional(),
      templates: z.array(schedulingTemplateSchema),
      roleGuide: z.array(roleGuideEntrySchema),
      discoveryProjects: z.array(discoveryProjectViewSchema),
      discoveryProjectsByPrefix: z.record(z.string(), discoveryProjectViewSchema),
    }),
  },
  team_list_discovery_projects: {
    input: z.strictObject({ refresh: z.boolean().optional() }).nullable(),
    output: discoveryListSchema,
  },
  team_upsert_discovery_project: {
    input: discoveryProjectInputSchema,
    output: z.object({ project: discoveryProjectViewSchema, projects: z.array(discoveryProjectViewSchema) }),
  },
  team_delete_discovery_project: {
    input: z.strictObject({ prefix: discoveryProjectInputSchema.shape.prefix }),
    output: z.object({ deleted: z.boolean(), projects: z.array(discoveryProjectViewSchema) }),
  },
  team_reset_discovery_projects: {
    input: z.null(),
    output: z.object({ projects: z.array(discoveryProjectViewSchema) }),
  },
  team_apply_template: {
    input: z.object({ templateId: z.string().min(1), clearOverrides: z.boolean().optional() }),
    output: teamStateSchema,
  },
  team_set_override: {
    input: z.object({ role: overrideRoleSchema, modelId: z.string().nullable() }),
    output: teamStateSchema,
  },
  team_set_dual_review: {
    input: z.strictObject({ dualReview: z.boolean() }),
    output: z.object({ dualReview: z.boolean() }),
  },
  team_set_execution_policy: {
    input: z.union([executionPolicyFields.partial(), z.strictObject({ reset: z.literal(true) })]),
    output: z.object({
      executionPolicy: executionPolicySchema,
      executionPolicySources: executionPolicySourcesSchema.optional(),
    }),
  },
  team_set_cascade: {
    input: z.strictObject({
      list: z.enum(CASCADE_LISTS),
      entries: z.array(cascadeEntrySchema).max(MAX_CASCADE_ENTRIES),
      expectedRevision: z.int().min(0).optional(),
    }),
    output: z.object({ cascades: cascadesSchema, cascadeRevision: z.number().int().min(0), cascadeSource: z.enum(["stored", "seed"]) }),
  },
  team_reset_cascades: {
    input: z.null(),
    output: z.object({ cascades: cascadesSchema, cascadeRevision: z.number().int().min(0), cascadeSource: z.enum(["stored", "seed"]) }),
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
      idempotencyKey: z.string().optional(),
      duplicateDispatch: z.boolean().optional(),
      status: z.enum(["executed", "dry-run", "blocked", "duplicate-dispatch", "partial", "failed"]).optional(),
      unitThreads: z.record(z.string(), z.string()).optional(),
    }),
  },
  dispatch_list: { input: z.null(), output: complianceState },
  dispatch_harvest: {
    input: z.object({
      taskKey: z.string().trim().min(1).max(40),
      replayKey: z.string().trim().min(1).max(160),
      execId: z.string().trim().min(1).max(160).optional(),
      status: NativeHarvestStatusSchema.optional(),
      reason: z.string().trim().max(500).nullable().optional(),
      outDir: z.string().min(1).max(512)
        .refine((path) => isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path),
          "outDir must be an absolute path without control characters.")
        .optional(),
    }),
    output: z.object({
      receipt: NativeHarvestReceiptSchema,
      deduplicated: z.boolean(),
      receiptPath: z.string().nullable(),
    }),
  },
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
  release_train_config_get: {
    input: z.union([z.null(), z.object({ projectId: z.string().trim().min(1).optional() })]),
    output: releaseTrainConfigResultSchema,
  },
  release_train_config_upsert: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      config: z.union([ReleaseTrainRepoConfigSchema, trainProjectConfigSchema]),
      expectedRevision: z.number().int().nonnegative().optional(),
      repo: z.string().trim().min(1).optional(),
    }),
    output: releaseTrainConfigResultSchema,
  },
  release_train_config_reset: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      expectedRevision: z.number().int().nonnegative().optional(),
    }),
    output: releaseTrainConfigResultSchema,
  },
  release_train_status: {
    input: z.union([z.null(), z.object({ projectId: z.string().trim().min(1).optional() })]),
    output: releaseTrainStatusResultSchema,
  },
  release_train_metrics: {
    input: z.union([z.null(), z.object({ projectId: z.string().trim().min(1).optional() })]),
    output: releaseTrainMetricsSchema.extend({
      byProject: z.record(z.string(), releaseTrainMetricsSchema),
    }),
  },
  release_train_action: {
    input: z.object({
      action: releaseTrainActionSchema,
      projectId: z.string().trim().min(1).max(128),
      lotId: z.string().trim().min(1).optional(),
      repo: z.string().trim().min(1).optional(),
      baseSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    }),
    output: releaseTrainStatusResultSchema,
  },
  release_train_ingest: {
    input: z.object({
      manifestPath: z.string().trim().min(1).optional(),
      waveRoot: z.string().trim().min(1).optional(),
      projectId: z.string().trim().min(1).max(128).optional(),
      projectName: z.string().trim().min(1).max(128).optional(),
      repo: z.string().trim().min(1).optional(),
      targetBranch: z.string().trim().min(1).max(128).optional(),
      lot: releaseTrainLotInputSchema.optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      projectId: z.string(),
      repo: z.string(),
      ingested: z.boolean(),
      deduplicated: z.boolean(),
      pendingCount: z.number().int().nonnegative(),
      lot: z.object({
        id: z.string(),
        taskKey: z.string(),
        headSha: z.string(),
        manifestDigest: z.string(),
      }),
    }),
  },
  release_train_evaluate: {
    input: z.union([
      z.null(),
      z.object({
        projectId: z.string().trim().min(1).max(128).optional(),
        repo: z.string().trim().min(1).optional(),
        activeRepoRuns: z.number().int().nonnegative().optional(),
        baseSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
      }),
    ]),
    output: z.object({
      ok: z.literal(true),
      evaluated: z.array(z.object({
        projectId: z.string(),
        repo: z.string(),
        action: z.enum(["noop", "wait", "proposed", "executed"]),
        reason: z.string(),
        trainId: z.string().optional(),
        dedupeKey: z.string().optional(),
        nextWakeAtMs: z.number().nullable(),
        refusedOverrides: z.array(z.string()),
      })),
    }),
  },
  release_train_compose: {
    input: z.object({
      trainId: z.string().trim().min(1).max(128).optional(),
      projectId: z.string().trim().min(1).max(128).optional(),
      repo: z.string().trim().min(1).optional(),
      baseSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
    }),
    output: z.object({
      trainId: z.string(),
      trainBranch: z.string(),
      compositeSha: z.string(),
      compositeTree: z.string(),
      includedLots: z.array(z.object({
        id: z.string(),
        taskKey: z.string(),
        headSha: z.string(),
        mergeCommitSha: z.string(),
        changedPaths: z.array(z.string()),
      })),
      deferredConflicts: z.array(z.object({
        lotId: z.string(),
        kind: z.enum(["conflict-with-main", "conflict-with-batch-sibling"]),
        conflictedPaths: z.array(z.string()),
      })),
      mainConflicts: z.array(z.object({
        lotId: z.string(),
        kind: z.enum(["conflict-with-main", "conflict-with-batch-sibling"]),
        conflictedPaths: z.array(z.string()),
      })),
    }),
  },
  release_train_bisect: {
    input: z.object({
      trainId: z.string().trim().min(1).max(128),
      projectId: z.string().trim().min(1).max(128).optional(),
      failureKind: z.enum(["internal", "external"]),
      failingFiles: z.array(z.string()).default([]),
      activeLots: z.array(z.object({
        id: z.string().trim().min(1),
        ownedPaths: z.array(z.string()),
      })).optional(),
      history: z.object({
        attempts: z.number().int().nonnegative().default(0),
        depth: z.number().int().nonnegative().default(0),
        triedSuspects: z.array(z.string()).default([]),
        leftPassed: z.boolean().optional(),
        bothHalvesPassed: z.boolean().optional(),
      }).optional(),
    }),
    output: z.object({
      trainId: z.string(),
      action: z.enum([
        "park-external",
        "evict-culprit",
        "test-subset",
        "promote-and-recompose-remainder",
        "park-flaky-or-budget",
      ]),
      culpritLotIds: z.array(z.string()).optional(),
      culpritLotId: z.string().optional(),
      subset: z.array(z.object({ id: z.string(), ownedPaths: z.array(z.string()) })).optional(),
      suspectedCulprit: z.string().nullable().optional(),
      strategy: z.enum(["speculative-o1", "binary-split"]).optional(),
      promote: z.array(z.object({ id: z.string(), ownedPaths: z.array(z.string()) })).optional(),
      recompose: z.array(z.object({ id: z.string(), ownedPaths: z.array(z.string()) })).optional(),
      reason: z.string().optional(),
    }),
  },
  release_train_sync_local: {
    input: z.object({
      repo: z.string().trim().min(1),
      branch: z.string().trim().min(1).max(128),
      remote: z.string().trim().min(1).max(64).optional(),
    }),
    output: releaseTrainSyncResultSchema,
  },
  profiles_get: {
    input: z.union([
      z.null(),
      z.strictObject({
        bbProjectId: SafeIdentifierSchema.optional(),
        environmentId: SafeIdentifierSchema.optional(),
      }),
    ]),
    output: z.object({
      profiles: profileStoreTransportSchema,
      availableSkills: z.array(publicSkillEntrySchema),
      catalogStatus: z.object({
        ok: z.boolean(),
        code: z.string().optional(),
        message: z.string().optional(),
      }).optional(),
    }),
  },
  profiles_update: {
    input: z.strictObject({
      expectedRevision: z.int().min(0),
      patch: profilePatchTransportSchema,
    }),
    output: z.object({
      profiles: profileStoreTransportSchema,
    }),
  },
  skills_resolve: {
    input: SkillsRequestV1Schema,
    output: SkillsResultV1Schema,
  },
  skills_preview: {
    input: SkillsRequestV1Schema,
    output: SkillsResultV1Schema,
  },
  capacity_status: {
    input: CapacityStatusInputSchema,
    output: capacityStatusResponseSchema,
  },
  capacity_update: {
    input: CapacityUpdateInputSchema,
    output: capacityStatusResponseSchema,
  },
  capacity_control: {
    input: CapacityControlInputSchema,
    output: capacityStatusResponseSchema,
  },
  capacity_decide: {
    input: CapacityDecideInputSchema,
    output: capacityDecideResultSchema,
  },
  prompts_list: {
    input: z.null(),
    output: z.object({
      prompts: z.array(PromptTemplateRecordV1Schema),
    }),
  },
  prompts_get: {
    input: z.strictObject({
      id: PromptTemplateIdSchema,
    }),
    output: PromptTemplateRecordV1Schema,
  },
  prompts_set: {
    input: z.strictObject({
      id: PromptTemplateIdSchema,
      body: z.string().min(1),
      expectedVersion: z.number().int().min(0),
      updatedBy: PromptTemplateUpdatedBySchema.optional(),
    }),
    output: PromptTemplateRecordV1Schema,
  },
  prompts_reset: {
    input: z.strictObject({
      id: PromptTemplateIdSchema,
      expectedVersion: z.number().int().min(0).optional(),
      updatedBy: PromptTemplateUpdatedBySchema.optional(),
    }),
    output: PromptTemplateRecordV1Schema,
  },
  ...nodesRpcContract,
  ...routingRpcContract,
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
  supportedReasoningEfforts: z.array(z.unknown()).optional(),
  defaultReasoningEffort: z.string().optional(),
  supportedServiceTiers: z.array(z.unknown()).optional(),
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

function extractCapabilityValues(raw: unknown[] | undefined, key: "reasoningEffort" | "id"): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const value = typeof item === "string"
      ? item.trim()
      : (item !== null && typeof item === "object" && key in item
        && typeof (item as Record<string, unknown>)[key] === "string")
        ? ((item as Record<string, unknown>)[key] as string).trim()
        : "";
    if (value && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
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
    const supportedReasoningEfforts = extractCapabilityValues(data.supportedReasoningEfforts, "reasoningEffort");
    const defaultReasoningEffort = data.defaultReasoningEffort?.trim() || undefined;
    const supportedServiceTiers = extractCapabilityValues(data.supportedServiceTiers, "id");
    return [{
      id: `${provider}/${model}`,
      provider,
      model,
      ...(label ? { label } : {}),
      ...(supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(supportedServiceTiers !== undefined ? { supportedServiceTiers } : {}),
    }];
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
  try {
    const entryDir = new URL(".", import.meta.url);
    if (entryDir.protocol !== "file:") return process.cwd();
    return fileURLToPath(entryDir.pathname.endsWith("/dist/") ? new URL("..", entryDir) : entryDir);
  } catch {
    return process.cwd();
  }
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

export class SpawnUncertainError extends Error {
  readonly uncertain = true;
  readonly code = "ETIMEDOUT";
  constructor(message = "BB thread spawn timed out.") {
    super(message);
    this.name = "SpawnUncertainError";
  }
}

const PRE_SEND_ERRNO_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EINVAL", "ENOTDIR", "EISDIR"]);
const UNCERTAIN_ERRNO_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ESOCKETTIMEDOUT", "ABORT_ERR", "ERR_TIMEOUT"]);
const UNCERTAIN_MESSAGE_PATTERN = /\b(timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|ESOCKETTIMEDOUT|socket hang up|504|gateway timeout|unknown outcome|uncertain)\b/i;

function isUncertainSpawnError(error: unknown): boolean {
  if (error instanceof SpawnUncertainError) return true;
  if (error !== null && typeof error === "object") {
    const rec = error as { uncertain?: unknown; killed?: unknown; signal?: unknown; code?: unknown; name?: unknown };
    if (typeof rec.code === "string" && PRE_SEND_ERRNO_CODES.has(rec.code)) return false;
    if (rec.uncertain === true || rec.killed === true) return true;
    if (typeof rec.signal === "string" && rec.signal.length > 0) return true;
    if (typeof rec.code === "string" && UNCERTAIN_ERRNO_CODES.has(rec.code)) return true;
    if (rec.name === "TimeoutError" || rec.name === "AbortError") return true;
  }
  if (error instanceof Error && UNCERTAIN_MESSAGE_PATTERN.test(error.message)) return true;
  return false;
}

export function spawnBbThread(argv: string[]): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(resolveBbCli(), argv, { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) {
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        const preSend = typeof err.code === "string" && PRE_SEND_ERRNO_CODES.has(err.code);
        const uncertain = !preSend && (
          Boolean(err.killed) ||
          Boolean(err.signal) ||
          (typeof err.code === "string" && UNCERTAIN_ERRNO_CODES.has(err.code)) ||
          (typeof stderr === "string" && UNCERTAIN_MESSAGE_PATTERN.test(stderr))
        );
        reject(uncertain ? new SpawnUncertainError("BB thread spawn timed out.") : new Error("BB thread spawn failed."));
      } else {
        resolveOutput(stdout);
      }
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

export const UNCERTAIN_DISPATCH_WINDOW_MS = 15 * 60 * 1000;
export const ROUND_MARKER = "onda-rounds-v1: ";
const SAFE_TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export interface TaskRoundStore {
  readComments(taskKey: string): Promise<Array<{ body?: string | null }> | null>;
  addComment(taskKey: string, body: string): Promise<void>;
}

type TaskRoundRecord = {
  service: string;
  unitId: string;
  visitKey: string;
  phase?: "claimed" | "executed" | "released";
  roundsUsed: number;
};

export function createBbTaskRoundStore(): TaskRoundStore {
  return {
    async readComments(taskKey: string) {
      if (!SAFE_TASK_KEY.test(taskKey)) return null;
      try {
        const stdout = await new Promise<string>((resolveOutput, reject) => {
          execFile(resolveBbCli(), ["tasks", "show", taskKey, "--json"], { timeout: 10_000 }, (error, output) => {
            if (error) reject(error);
            else resolveOutput(output);
          });
        });
        const parsed = JSON.parse(stdout) as {
          comments?: Array<{ body?: string | null }>;
          task?: { comments?: Array<{ body?: string | null }> };
        };
        return Array.isArray(parsed.comments)
          ? parsed.comments
          : Array.isArray(parsed.task?.comments)
            ? parsed.task.comments
            : null;
      } catch {
        return null;
      }
    },
    async addComment(taskKey: string, body: string) {
      if (!SAFE_TASK_KEY.test(taskKey)) return;
      await new Promise<void>((resolveWrite, reject) => {
        execFile(resolveBbCli(), ["tasks", "comment", taskKey, "--body", body, "--json"], { timeout: 10_000 }, (error) => {
          if (error) reject(error);
          else resolveWrite();
        });
      });
    },
  };
}

function parseTaskRoundRecords(
  comments: readonly { body?: string | null }[] | null | undefined,
  service: string,
): TaskRoundRecord[] {
  if (!Array.isArray(comments)) return [];
  const out: TaskRoundRecord[] = [];
  for (const entry of comments) {
    const body = entry?.body;
    if (typeof body !== "string" || !body.startsWith(ROUND_MARKER)) continue;
    try {
      const parsed = JSON.parse(body.slice(ROUND_MARKER.length)) as Partial<TaskRoundRecord>;
      if (typeof parsed.service !== "string" || parsed.service !== service) continue;
      if (typeof parsed.unitId !== "string" || !parsed.unitId.trim()) continue;
      if (typeof parsed.visitKey !== "string" || !parsed.visitKey.trim()) continue;
      if (!Number.isSafeInteger(parsed.roundsUsed) || (parsed.roundsUsed as number) < 0) continue;
      if (parsed.phase !== undefined && !["claimed", "executed", "released"].includes(parsed.phase)) continue;
      out.push({
        service: parsed.service,
        unitId: parsed.unitId,
        visitKey: parsed.visitKey,
        phase: parsed.phase,
        roundsUsed: parsed.roundsUsed as number,
      });
    } catch {
      // Ignore malformed round comments.
    }
  }
  return out;
}

function manifestPriorRoundsForUnit(
  priorRoundsUsed: DispatchManifest["priorRoundsUsed"],
  unitId: string,
  unitCount: number,
): number {
  if (priorRoundsUsed === undefined) return 0;
  if (typeof priorRoundsUsed === "number") {
    if (unitCount !== 1) {
      throw new Error("priorRoundsUsed must be a per-unit map when a manifest has multiple units.");
    }
    return priorRoundsUsed;
  }
  return priorRoundsUsed[unitId] ?? 0;
}

type CombinedBudgetContext = {
  receipts: readonly DispatchReceipt[];
  idempRecords: readonly DispatchIdempotencyRecord[];
  pendingVisits: readonly PendingTaskVisit[];
  maxReworkRounds: number;
  manifestProjectId: string | undefined;
  unitProjectIds: ReadonlyMap<string, string>;
  manifestUnitCount: number;
  manifestPriorRoundsUsed: DispatchManifest["priorRoundsUsed"];
  taskComments: readonly { body?: string | null }[] | null;
  currentIdempotencyKey?: string;
  admittedRecordPriorVisits?: Readonly<Record<string, number>>;
};

function computeCombinedUnitPriorVisits(
  taskKey: string | null,
  unitId: string,
  unitCount: number,
  {
    idempRecords,
    pendingVisits,
    manifestProjectId,
    unitProjectIds,
    manifestPriorRoundsUsed,
    taskComments,
    currentIdempotencyKey,
    admittedRecordPriorVisits,
  }: Omit<CombinedBudgetContext, "receipts" | "maxReworkRounds">,
): { totalPriorVisits: number; matchedReceiptIds: string[] } {
  const normalizedTaskKey = taskKey?.trim().toLowerCase() ?? null;
  const service = unitProjectIds.get(unitId) ?? manifestProjectId ?? "default";
  const taskRecords = parseTaskRoundRecords(taskComments, service)
    .filter((record) => record.unitId === unitId && (record.phase === undefined || record.phase === "executed"));
  const recordedVisitKeys = new Set(taskRecords.map((record) => record.visitKey));
  const taskRoundsUsed = taskRecords.reduce((max, record) => Math.max(max, record.roundsUsed), 0);
  const declaredPrior = manifestPriorRoundsForUnit(manifestPriorRoundsUsed, unitId, unitCount);
  const previouslyAdmitted = admittedRecordPriorVisits?.[unitId] ?? 0;

  const unrecordedKeys = new Set<string>();
  let pendingMaxRoundsUsed = 0;
  for (const pending of pendingVisits) {
    if (pending.service !== service || pending.unitId !== unitId) continue;
    if (currentIdempotencyKey && pending.visitKey === `native:${currentIdempotencyKey}:${unitId}`) continue;
    if (recordedVisitKeys.has(pending.visitKey)) continue;
    unrecordedKeys.add(pending.visitKey);
    pendingMaxRoundsUsed = Math.max(pendingMaxRoundsUsed, pending.roundsUsed);
  }

  const matchedReceiptIds: string[] = [];
  for (const rec of idempRecords) {
    if (rec.idempotencyKey === currentIdempotencyKey) continue;
    if ((rec.taskKey?.trim().toLowerCase() ?? null) !== normalizedTaskKey) continue;
    if (rec.operationKind !== "new-wave" && rec.operationKind !== "rework") continue;
    const unitState = rec.units[unitId];
    if (!unitState || unitState.status !== "confirmed" || !unitState.threadId) continue;
    if ((unitState.projectId ?? rec.projectId ?? "default") !== service) continue;
    const visitKey = `native:${rec.idempotencyKey}:${unitId}`;
    if (!recordedVisitKeys.has(visitKey) && !unrecordedKeys.has(visitKey)) {
      unrecordedKeys.add(visitKey);
      matchedReceiptIds.push(rec.receiptId);
    }
  }

  const externalBase = Math.max(taskRoundsUsed, declaredPrior, previouslyAdmitted);
  const totalPriorVisits = Math.max(pendingMaxRoundsUsed, externalBase + unrecordedKeys.size);
  return { totalPriorVisits, matchedReceiptIds };
}

function evaluateCombinedReworkBudget(
  args: {
    taskKey: string | null;
    operationKind: z.infer<typeof ContextOperationKindSchema>;
    units: readonly { id: string; ownedPaths: readonly string[] }[];
    overrideReason?: string | null;
  },
  context: CombinedBudgetContext,
) {
  const { receipts, maxReworkRounds } = context;
  const baseDecision = evaluateReworkBudget(args, receipts, maxReworkRounds);
  if (args.operationKind !== "new-wave" && args.operationKind !== "rework") return baseDecision;

  const maxBusinessVisits = maxReworkRounds + 1;
  const exceededByUnit = new Map(baseDecision.exceededUnits.map((entry) => [entry.unitId, entry]));

  for (const unit of args.units) {
    const { totalPriorVisits, matchedReceiptIds } = computeCombinedUnitPriorVisits(
      args.taskKey,
      unit.id,
      context.manifestUnitCount,
      context,
    );
    if (totalPriorVisits >= maxBusinessVisits && !exceededByUnit.has(unit.id)) {
      exceededByUnit.set(unit.id, {
        unitId: unit.id,
        priorRounds: totalPriorVisits,
        matchedReceiptIds,
      });
    }
  }

  const exceededUnits = [...exceededByUnit.values()];
  if (exceededUnits.length === 0 || exceededUnits.length === baseDecision.exceededUnits.length) {
    return baseDecision;
  }

  const justification = args.overrideReason?.trim();
  const overrideReason = justification ? sanitizeAttentionText(justification, 240) || "[redacted]" : null;
  const unitsSummary = exceededUnits
    .map(({ unitId, priorRounds }) => `${unitId} (${priorRounds}/${maxBusinessVisits})`)
    .join(", ");
  return {
    action: overrideReason ? ("overridden" as const) : ("block" as const),
    maxReworkRounds,
    exceededUnits,
    overrideReason,
    reason: overrideReason ? {
      en: `Rework limit overridden. Prior visits / limit: ${unitsSummary}.`,
      pt: `Excepção ao limite de rework. Visitas anteriores / limite: ${unitsSummary}.`,
    } : {
      en: `Rework limit reached. Prior visits / limit: ${unitsSummary}.`,
      pt: `Limite de rework atingido. Visitas anteriores / limite: ${unitsSummary}.`,
    },
  };
}

function isSensitiveFilePath(path: string): boolean {
  const portable = path.replaceAll("\\", "/");
  return /^(?:\.env(?:\.|$)|(?:id_rsa|id_ed25519)$)/i.test(basename(portable))
    || /\.(?:pem|key)$/i.test(portable)
    || portable === "/etc/shadow"
    || /^\/proc\/(?:[^/]+\/)+environ$/.test(portable);
}

function isSensitivePromptPath(path: string): boolean {
  const portable = path.replaceAll("\\", "/");
  return isSensitiveFilePath(portable)
    || /(?:^|\/)(?:\.credentials\.json|auth\.json|hosts\.yml|id_(?:rsa|dsa|ecdsa|ed25519)(?:_[\w-]+)?)(?:\/|$)/i.test(portable)
    || /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.config\/gh)(?:\/|$)/i.test(portable);
}

function insidePromptRoot(path: string, root: string): boolean {
  const suffix = relative(root, path);
  return suffix !== "" && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

function withinOrEqualRoot(path: string, root: string): boolean {
  return path === root || insidePromptRoot(path, root);
}

function pathPrefixes(normalized: string): string[] {
  const prefixes: string[] = [];
  let current = normalized;
  while (true) {
    const parent = dirname(current);
    if (parent === current) break;
    prefixes.push(current);
    current = parent;
  }
  return prefixes.reverse();
}

async function resolveWithExistingAncestor(target: string): Promise<string> {
  const normalized = resolve(target);
  const trailing: string[] = [];
  let current = normalized;
  while (true) {
    try {
      const real = await realpath(current);
      return trailing.length === 0 ? real : join(real, ...trailing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) {
        return trailing.length === 0 ? current : join(current, ...trailing);
      }
      trailing.unshift(basename(current));
      current = parent;
    }
  }
}

async function resolveSafeHarvestOutDir(
  rawOutDir: string,
  configuredRoots: readonly string[],
): Promise<{ outDir: string; resolvedRoots: string[] }> {
  const sensitiveError = () => new Error("Refusing to write a harvest receipt to a sensitive path.");
  const symlinkError = () => new Error("Refusing to write a harvest receipt through an unauthorized symbolic link.");
  const unauthorizedError = () => new Error("Harvest outDir must be inside a server-authorized root.");

  const normalized = resolve(rawOutDir);
  if (isSensitivePromptPath(rawOutDir) || isSensitivePromptPath(normalized)) {
    throw sensitiveError();
  }

  const rawRoots = configuredRoots
    .filter((root): root is string => typeof root === "string" && isAbsolute(root))
    .map((root) => resolve(root));
  const resolvedRoots = await Promise.all(rawRoots.map((root) => resolveWithExistingAncestor(root)));
  if (
    resolvedRoots.length > 0 &&
    !rawRoots.some((root) => withinOrEqualRoot(normalized, root)) &&
    !resolvedRoots.some((root) => withinOrEqualRoot(normalized, root))
  ) {
    throw unauthorizedError();
  }
  const resolvedTmpDir = resolve(tmpdir());

  for (const segment of pathPrefixes(normalized)) {
    let segStat: Awaited<ReturnType<typeof lstat>>;
    try {
      segStat = await lstat(segment);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw error;
    }
    if (!segStat.isSymbolicLink()) continue;

    const linkTarget = await readlink(segment);
    const logicalTarget = resolve(dirname(segment), linkTarget);
    if (isSensitivePromptPath(linkTarget) || isSensitivePromptPath(logicalTarget)) {
      throw sensitiveError();
    }
    let segReal: string;
    try {
      segReal = await realpath(segment);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        const danglingResolved = await resolveWithExistingAncestor(logicalTarget).catch(() => logicalTarget);
        if (isSensitivePromptPath(danglingResolved)) throw sensitiveError();
        throw symlinkError();
      }
      throw error;
    }
    if (isSensitivePromptPath(segReal)) {
      throw sensitiveError();
    }
    if (resolvedRoots.length > 0) {
      const isRootOrAncestor = rawRoots.some((root) => withinOrEqualRoot(root, segment))
        && resolvedRoots.some((root) => withinOrEqualRoot(root, segReal));
      if (!isRootOrAncestor && !resolvedRoots.some((root) => withinOrEqualRoot(segReal, root))) {
        throw symlinkError();
      }
    } else {
      const isTmpAncestor = withinOrEqualRoot(resolvedTmpDir, segment);
      if (!isTmpAncestor) {
        throw symlinkError();
      }
    }
  }

  const resolvedOutDir = await resolveWithExistingAncestor(normalized);
  if (isSensitivePromptPath(resolvedOutDir)) {
    throw sensitiveError();
  }
  if (resolvedRoots.length > 0 && !resolvedRoots.some((root) => withinOrEqualRoot(resolvedOutDir, root))) {
    throw unauthorizedError();
  }
  return { outDir: resolvedOutDir, resolvedRoots };
}

async function assertSafeHarvestFilePath(
  targetPath: string,
  resolvedRoots: readonly string[],
  inspectPath: string = targetPath,
): Promise<void> {
  if (isSensitivePromptPath(targetPath)) {
    throw new Error("Refusing to write a harvest receipt to a sensitive path.");
  }
  let targetStat: Awaited<ReturnType<typeof lstat>>;
  try {
    targetStat = await lstat(inspectPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  if (targetStat.isSymbolicLink()) {
    const linkTarget = await readlink(inspectPath);
    const logicalTarget = resolve(dirname(targetPath), linkTarget);
    if (isSensitivePromptPath(linkTarget) || isSensitivePromptPath(logicalTarget)) {
      throw new Error("Refusing to write a harvest receipt to a sensitive path.");
    }
    throw new Error("Refusing to write a harvest receipt through an unauthorized symbolic link.");
  }
  if (!targetStat.isFile()) {
    throw new Error("Harvest receipt path must be a regular file.");
  }
  if (resolvedRoots.length > 0) {
    const realTarget = await realpath(inspectPath);
    if (isSensitivePromptPath(realTarget)) {
      throw new Error("Refusing to write a harvest receipt to a sensitive path.");
    }
    if (!resolvedRoots.some((root) => insidePromptRoot(realTarget, root))) {
      throw new Error("Harvest receipt path must stay inside a server-authorized root.");
    }
  }
}

export interface WriteSafeHarvestFileHooks {
  beforeTempOpen?: (context: { targetOutDir: string; targetPath: string; tmpPath: string }) => Promise<void> | void;
  beforeRename?: (context: { targetOutDir: string; targetPath: string; tmpPath: string }) => Promise<void> | void;
  beforeRenameCommit?: (context: { targetOutDir: string; targetPath: string; tmpPath: string }) => Promise<void> | void;
  afterRename?: (context: { targetOutDir: string; targetPath: string; tmpPath: string }) => Promise<void> | void;
}

function assertSafeHarvestEntryName(name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
    throw new Error("Harvest receipt path must stay inside its target directory.");
  }
  return name;
}

function assertHarvestAnchoringSupported(): void {
  // Directory-anchored operations rely on /proc/self/fd/<fd>/<name>; without a kernel-resolved anchor every
  // later operation would re-resolve a mutable path, so refuse instead of degrading to a path-based write.
  if (process.platform !== "linux") {
    throw new Error("Refusing to write a harvest receipt: directory-anchored writes are not supported on this platform.");
  }
}

function anchoredHarvestPath(
  dirHandle: Awaited<ReturnType<typeof open>>,
  entryName: string,
): string {
  assertHarvestAnchoringSupported();
  return `/proc/self/fd/${dirHandle.fd}/${assertSafeHarvestEntryName(entryName)}`;
}

async function openConfinedDirectory(targetOutDir: string): Promise<Awaited<ReturnType<typeof open>>> {
  const symlinkError = () => new Error("Refusing to write a harvest receipt through an unauthorized symbolic link.");
  const notDirError = () => new Error("Harvest outDir must be a directory.");
  const openDirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

  assertHarvestAnchoringSupported();

  const segments = targetOutDir.split("/").filter(Boolean);
  let current = await open("/", openDirFlags);
  try {
    for (const segment of segments) {
      const safeSegment = assertSafeHarvestEntryName(segment);
      const nextAnchored = `/proc/self/fd/${current.fd}/${safeSegment}`;
      let next: Awaited<ReturnType<typeof open>>;
      try {
        next = await open(nextAnchored, openDirFlags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          try {
            await mkdir(nextAnchored);
          } catch (mkdirError) {
            if ((mkdirError as NodeJS.ErrnoException)?.code !== "EEXIST") throw mkdirError;
          }
          try {
            next = await open(nextAnchored, openDirFlags);
          } catch (retryError) {
            const retryCode = (retryError as NodeJS.ErrnoException)?.code;
            if (retryCode === "ELOOP") throw symlinkError();
            if (retryCode === "ENOTDIR") throw notDirError();
            throw retryError;
          }
        } else if (code === "ELOOP") {
          throw symlinkError();
        } else if (code === "ENOTDIR") {
          throw notDirError();
        } else {
          throw error;
        }
      }
      await current.close();
      current = next;
    }
    return current;
  } catch (error) {
    await current.close().catch(() => undefined);
    throw error;
  }
}

async function assertAnchoredDirectoryIdentity(
  dirHandle: Awaited<ReturnType<typeof open>>,
  dirStat: Awaited<ReturnType<typeof stat>>,
  targetOutDir: string,
  resolvedHarvestRoots: readonly string[],
): Promise<void> {
  assertHarvestAnchoringSupported();
  const fdPath = await readlink(`/proc/self/fd/${dirHandle.fd}`);
  if (fdPath !== targetOutDir) {
    throw new Error("Refusing to rename harvest receipt: target directory identity changed.");
  }
  if (isSensitivePromptPath(fdPath)) {
    throw new Error("Refusing to write a harvest receipt to a sensitive path.");
  }
  if (resolvedHarvestRoots.length > 0 && !resolvedHarvestRoots.some((root) => withinOrEqualRoot(fdPath, root))) {
    throw new Error("Harvest outDir must be inside a server-authorized root.");
  }
  const currentDirStat = await lstat(targetOutDir);
  if (
    currentDirStat.isSymbolicLink() ||
    !currentDirStat.isDirectory() ||
    currentDirStat.dev !== dirStat.dev ||
    currentDirStat.ino !== dirStat.ino
  ) {
    throw new Error("Refusing to rename harvest receipt: target directory identity changed.");
  }
}

export async function writeSafeHarvestFile(
  targetOutDir: string,
  targetPath: string,
  resolvedHarvestRoots: readonly string[],
  content: string,
  hooks?: WriteSafeHarvestFileHooks,
): Promise<string> {
  assertHarvestAnchoringSupported();
  if (isSensitivePromptPath(targetOutDir) || isSensitivePromptPath(targetPath)) {
    throw new Error("Refusing to write a harvest receipt to a sensitive path.");
  }
  if (resolve(targetOutDir) !== targetOutDir) {
    throw new Error("Refusing to write a harvest receipt through an unauthorized symbolic link.");
  }
  if (dirname(targetPath) !== targetOutDir) {
    throw new Error("Harvest receipt path must stay inside its target directory.");
  }
  const targetName = assertSafeHarvestEntryName(basename(targetPath));
  if (join(targetOutDir, targetName) !== targetPath) {
    throw new Error("Harvest receipt path must stay inside its target directory.");
  }
  if (resolvedHarvestRoots.length > 0 && !resolvedHarvestRoots.some((root) => withinOrEqualRoot(targetOutDir, root))) {
    throw new Error("Harvest outDir must be inside a server-authorized root.");
  }
  for (const segment of pathPrefixes(targetOutDir)) {
    let segStat: Awaited<ReturnType<typeof lstat>>;
    try {
      segStat = await lstat(segment);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw error;
    }
    if (segStat.isSymbolicLink()) {
      throw new Error("Refusing to write a harvest receipt through an unauthorized symbolic link.");
    }
  }

  const dirHandle = await openConfinedDirectory(targetOutDir);

  try {
    const dirStat = await dirHandle.stat();
    if (!dirStat.isDirectory()) {
      throw new Error("Harvest outDir must be a directory.");
    }
    // Kernel-resolved path of the validated directory fd (not a re-resolution of the mutable path string).
    const realOutDir = await readlink(`/proc/self/fd/${dirHandle.fd}`);
    if (isSensitivePromptPath(realOutDir)) {
      throw new Error("Refusing to write a harvest receipt to a sensitive path.");
    }
    if (realOutDir !== targetOutDir) {
      throw new Error("Refusing to write a harvest receipt through an unauthorized symbolic link.");
    }
    if (resolvedHarvestRoots.length > 0 && !resolvedHarvestRoots.some((root) => withinOrEqualRoot(realOutDir, root))) {
      throw new Error("Harvest outDir must be inside a server-authorized root.");
    }
    await assertAnchoredDirectoryIdentity(dirHandle, dirStat, targetOutDir, resolvedHarvestRoots);

    const anchoredTargetPath = anchoredHarvestPath(dirHandle, targetName);
    await assertSafeHarvestFilePath(targetPath, resolvedHarvestRoots, anchoredTargetPath);

    const tmpName = assertSafeHarvestEntryName(`${targetName}.${randomUUID()}.tmp`);
    const tmpPath = join(targetOutDir, tmpName);
    let renamed = false;
    const anchoredTmpPath = anchoredHarvestPath(dirHandle, tmpName);
    try {
      if (hooks?.beforeTempOpen) {
        await hooks.beforeTempOpen({ targetOutDir, targetPath, tmpPath });
      }

      let tmpStat: Awaited<ReturnType<typeof stat>>;
      const tmpHandle = await open(
        anchoredTmpPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        tmpStat = await tmpHandle.stat();
        if (!tmpStat.isFile() || tmpStat.nlink !== 1) {
          throw new Error("Refusing to write a harvest receipt to an unexpected temporary file.");
        }
        await tmpHandle.writeFile(content, "utf8");
        await tmpHandle.chmod(0o600);
      } finally {
        await tmpHandle.close();
      }

      if (hooks?.beforeRename) {
        await hooks.beforeRename({ targetOutDir, targetPath, tmpPath });
      }

      await assertAnchoredDirectoryIdentity(dirHandle, dirStat, targetOutDir, resolvedHarvestRoots);
      await assertSafeHarvestFilePath(targetPath, resolvedHarvestRoots, anchoredTargetPath);

      if (hooks?.beforeRenameCommit) {
        await hooks.beforeRenameCommit({ targetOutDir, targetPath, tmpPath });
      }

      await rename(anchoredTmpPath, anchoredTargetPath);
      renamed = true;

      if (hooks?.afterRename) {
        await hooks.afterRename({ targetOutDir, targetPath, tmpPath });
      }

      await assertAnchoredDirectoryIdentity(dirHandle, dirStat, targetOutDir, resolvedHarvestRoots);
      const postAnchoredStat = await lstat(anchoredTargetPath);
      if (postAnchoredStat.isSymbolicLink() || !postAnchoredStat.isFile()) {
        throw new Error("Refusing to accept harvest receipt: destination is not a regular file after rename.");
      }
      if (postAnchoredStat.dev !== tmpStat.dev || postAnchoredStat.ino !== tmpStat.ino) {
        throw new Error("Refusing to accept harvest receipt: destination file identity diverged after rename.");
      }
      const realTargetPath = await realpath(anchoredTargetPath);
      if (realTargetPath !== join(realOutDir, targetName)) {
        throw new Error("Refusing to accept harvest receipt: resolved destination path diverged after rename.");
      }
      if (isSensitivePromptPath(realTargetPath)) {
        throw new Error("Refusing to write a harvest receipt to a sensitive path.");
      }
      if (resolvedHarvestRoots.length > 0 && !resolvedHarvestRoots.some((root) => insidePromptRoot(realTargetPath, root))) {
        throw new Error("Harvest receipt path must stay inside a server-authorized root.");
      }
    } catch (error) {
      await unlink(anchoredTmpPath).catch(() => undefined);
      // A failed post-rename identity check must not leave the receipt published: withdraw the entry through the
      // validated directory fd (unlink never follows a symlink and cannot remove a directory).
      if (renamed) await unlink(anchoredTargetPath).catch(() => undefined);
      throw error;
    }
    return targetPath;
  } finally {
    await dirHandle.close();
  }
}

async function loadPromptFileContents(
  manifest: Pick<DispatchManifest, "units">,
  promptRoots: readonly string[],
  baseDir: string | undefined,
): Promise<Record<string, Buffer>> {
  const contents: Record<string, Buffer> = Object.create(null);
  for (const unit of manifest.units) {
    const file = unit.promptFile?.trim();
    if (!file) continue;
    if (Object.hasOwn(contents, file)) {
      if (contents[file].toString("utf8").trim().length === 0 && !unit.prompt?.trim()) {
        throw new Error(`promptFile is empty for unit ${unit.id}.`);
      }
      continue;
    }
    const candidate = isAbsolute(file) ? file : (baseDir ? resolve(baseDir, file) : resolve(file));
    if (isSensitivePromptPath(file) || isSensitivePromptPath(candidate)) {
      throw new Error("Refusing to read a sensitive promptFile path.");
    }
    const candidateRoots = promptRoots.filter((root) => isAbsolute(root) && insidePromptRoot(candidate, root));
    const unauthorized = () => new Error("promptFile must be inside a server-authorized prompt root.");
    if (candidateRoots.length === 0) throw unauthorized();
    const realRoots = (await Promise.all(candidateRoots.map((root) => realpath(root).catch(() => null))))
      .filter((root): root is string => root !== null);
    if (realRoots.length === 0) throw unauthorized();
    let resolvedTarget: string;
    try {
      resolvedTarget = await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`promptFile does not exist for unit ${unit.id}.`);
      }
      throw error;
    }
    if (isSensitivePromptPath(resolvedTarget)) {
      throw new Error("Refusing to read a sensitive promptFile path.");
    }
    if (!realRoots.some((root) => insidePromptRoot(resolvedTarget, root))) throw unauthorized();
    const handle = await open(resolvedTarget, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const handleStat = await handle.stat();
      if (!handleStat.isFile()) throw new Error("promptFile must be a regular file.");
      if (handleStat.nlink !== 1) throw unauthorized();
      if (handleStat.size > MAX_PLAN_SIZE) throw new Error(`promptFile must be at most ${MAX_PLAN_SIZE} bytes.`);
      // Check the opened file before reading bytes, not only the path examined before open().
      if (process.platform === "linux") {
        if (await realpath(`/proc/self/fd/${handle.fd}`) !== resolvedTarget) throw unauthorized();
      } else {
        const current = await stat(resolvedTarget);
        if (current.dev !== handleStat.dev || current.ino !== handleStat.ino ||
            await realpath(resolvedTarget) !== resolvedTarget) throw unauthorized();
      }
      const bytes = Buffer.alloc(MAX_PLAN_SIZE + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > MAX_PLAN_SIZE) throw new Error(`promptFile must be at most ${MAX_PLAN_SIZE} bytes.`);
      const content = bytes.subarray(0, size);
      if (content.toString("utf8").trim().length === 0 && !unit.prompt?.trim()) {
        throw new Error(`promptFile is empty for unit ${unit.id}.`);
      }
      contents[file] = content;
    } finally {
      await handle.close();
    }
  }
  return contents;
}

export async function readBbThreadAlive(threadId: string): Promise<boolean | null> {
  if (!SafeThreadIdSchema.safeParse(threadId).success) return null;
  try {
    const { stdout, error, stderr } = await new Promise<{ stdout: string; error: Error | null; stderr: string }>((resolveOutput) => {
      execFile(resolveBbCli(), ["thread", "show", threadId, "--json"], { timeout: 10_000 }, (error, output, stderr) => {
        resolveOutput({ stdout: output, error, stderr });
      });
    });
    if (error && /^Error: HTTP 404: Thread not found\s*$/i.test(stderr)) return false;
    const parsed = JSON.parse(stdout) as {
      thread?: { status?: string | null; archivedAt?: string | null; deletedAt?: string | null };
      status?: string | null;
      archivedAt?: string | null;
      deletedAt?: string | null;
      error?: { code?: string };
    };
    if (parsed.error?.code === "thread_not_found") return false;
    if (error || parsed.error) return null;
    const record = parsed.thread ?? parsed;
    if (record.archivedAt != null || record.deletedAt != null) return false;
    const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
    if (status === "archived" || status === "deleted" || status === "dead") return false;
    return ["active", "error", "idle", "pending", "starting", "stopping"].includes(status) ? true : null;
  } catch {
    return null;
  }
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

export type DiscoveredProject = { prefix: string; name: string | null; bbProjectId: string | null; repo: string | null };
export type DiscoveredProjectsResult = { projects: DiscoveredProject[]; warnings: string[] };
export type DiscoveredProjectsReader = () => Promise<DiscoveredProjectsResult>;

function jsonItems(stdout: string): Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(stdout);
  const list = Array.isArray(parsed) ? parsed
    : z.object({ projects: z.array(z.unknown()) }).safeParse(parsed).data?.projects ?? [];
  return list.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object");
}
const optionalString = (value: unknown) => typeof value === "string" && value.trim() !== "" ? value : null;

function runBbJson(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(resolveBbCli(), args, { timeout: 10_000, signal }, (error, output) => {
      if (error) reject(error);
      else resolveOutput(output);
    });
  });
}

/** Reads BB Tasks projects and BB projects; any CLI failure becomes a warning, never an exception. */
export async function readBbDiscoveredProjects(): Promise<DiscoveredProjectsResult> {
  const warnings: string[] = [];
  const repoById = new Map<string, string>();
  try {
    for (const item of jsonItems(await runBbJson(["project", "list", "--json"]))) {
      const id = optionalString(item.id);
      const sources = Array.isArray(item.sources) ? item.sources : [];
      const first = sources[0] !== null && typeof sources[0] === "object" ? (sources[0] as Record<string, unknown>) : {};
      const path = optionalString(first.path);
      if (id && path) repoById.set(id, path);
    }
  } catch {
    warnings.push("bb project list unavailable; repositories were not auto-filled.");
  }
  const projects: DiscoveredProject[] = [];
  try {
    for (const item of jsonItems(await runBbJson(["tasks", "project", "list", "--json"]))) {
      const prefix = optionalString(item.prefix)?.trim().toUpperCase();
      if (!prefix || !discoveryProjectSchema.shape.prefix.safeParse(prefix).success) continue;
      const bbProjectId = optionalString(item.linkedBbProjectId);
      projects.push({
        prefix, name: optionalString(item.name), bbProjectId,
        repo: bbProjectId ? repoById.get(bbProjectId) ?? null : null,
      });
    }
  } catch {
    warnings.push("bb tasks project list unavailable; no projects were auto-discovered.");
  }
  return { projects, warnings };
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

const ROLE_POLICY_PAPEL_SET = new Set<string>(Object.values(ROLE_TO_CATALOG_PAPEL));
const DECISOR_CATALOG_PAPEIS = new Set<string>(["triador", "arbitro"]);
const REASONING_LADDER = new Set<string>(["low", "medium", "high", "xhigh", "max", "ultra"]);
const PROMPT_DIR_PREFIX = "locais/fluxo/prompts/";
const CLASSIFICATION_STATUSES = new Set<string>(["approved", "pending", "rejected"]);
const BB_TASK_KEY_RE = /^[A-Z][A-Z0-9]*-[0-9]+$/;

type OverrideRole = z.infer<typeof overrideRoleSchema>;
type RoleCatalogStatus = z.infer<typeof catalogStatusSchema>;
type RawCatalogModel = {
  poolKey?: unknown;
  id?: unknown;
  model?: unknown;
  lab?: unknown;
  roles?: unknown;
  tiers?: unknown;
  reviewerTiers?: unknown;
  disabled?: unknown;
  classificationStatus?: unknown;
  optInOnly?: unknown;
  optInPapeis?: unknown;
  optInDispensadoPapeis?: unknown;
  efficiency?: unknown;
};
type RoleCatalogModelEligibility = {
  tiers?: readonly Tier[];
  reviewerTiers?: readonly Tier[];
  canExecute: boolean;
  canReview: boolean;
};
type RoleCatalogReadResult =
  | {
    ok: true;
    status: { state: "ok"; error: null };
    overrides: Partial<Record<OverrideRole, string>>;
    approvedModelIds: ReadonlySet<string>;
    /** Every model id the role catalog lists, approved or not (disabled, unclassified, planner-only...). */
    listedModelIds: ReadonlySet<string>;
    modelEligibility: ReadonlyMap<string, RoleCatalogModelEligibility>;
    cascadeQuotaByModel: z.output<typeof cascadeQuotaByModelSchema>;
  }
  | { ok: false; status: RoleCatalogStatus; overrides: Partial<Record<OverrideRole, string>> };

export function resolveDefaultRoleCatalogPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
  if (env.BB_ROLE_CATALOG_PATH !== undefined) return env.BB_ROLE_CATALOG_PATH;
  if (env.VITEST) return null;
  const releasesRoot = resolveHarnessReleasesRoot(undefined, env, home);
  const current = join(releasesRoot, "current", "locais", "fluxo", "model-catalog.json");
  if (existsSync(current)) return current;
  return join(home, ".agents", "locais", "fluxo", "model-catalog.json");
}

function parseExplicitSkillRoots(value: string): string[] {
  return value
    .split(delimiter)
    .map((r) => r.trim())
    .filter((r) => r.length > 0 && isAbsolute(r))
    .map((r) => resolve(r));
}

/** HAR-734: raízes de skills sempre explícitas em produção; env definida restringe, fail-closed. */
export function resolveDefaultSkillCatalogAuthorizedRoots(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): AuthorizedSkillRoots {
  const releasesRoot = resolveHarnessReleasesRoot(undefined, env, homeDir);
  const provider = env.BB_HARNESS_SKILL_USER_PROVIDER_ROOTS;
  const bb = env.BB_HARNESS_SKILL_USER_BB_ROOTS;
  const plugin = env.BB_HARNESS_SKILL_PLUGIN_ROOTS;
  return {
    userProviderRoots: provider !== undefined
      ? parseExplicitSkillRoots(provider)
      : [
        resolve(homeDir, ".claude", "skills"),
        resolve(homeDir, ".agents", "skills"),
        resolve(homeDir, ".codex", "skills"),
        join(releasesRoot, "current", "skills"),
      ],
    ...(bb !== undefined ? { userBbRoots: parseExplicitSkillRoots(bb) } : {}),
    ...(plugin !== undefined ? { pluginRoots: parseExplicitSkillRoots(plugin) } : {}),
  };
}

function isValidPromptPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith(PROMPT_DIR_PREFIX) || !value.endsWith(".md")) return false;
  if (value.length <= PROMPT_DIR_PREFIX.length + ".md".length) return false;
  if (value.startsWith("/") || value.includes("\\") || value.split("/").includes("..")) return false;
  return true;
}

function isClaudeEntry(model: RawCatalogModel): boolean {
  const modelName = typeof model.model === "string" ? model.model.trim() : "";
  const idName = typeof model.id === "string" ? model.id.trim() : "";
  return /(?:^|\/)claude-/i.test(modelName) || /(?:^|\/)claude-/i.test(idName);
}

function isValidIsoDateYmd(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isModelPlannerReviewerOnly(model: RawCatalogModel | undefined): boolean {
  return Array.isArray(model?.roles) && model.roles.length > 0 && !model.roles.includes("executor");
}

function canActAsIntegrator(model: RawCatalogModel | undefined): boolean {
  if (!Array.isArray(model?.roles) || model.roles.length === 0) return true;
  return model.roles.includes("executor") || model.roles.includes("integrator");
}

function expandRolePermitidos(permitidos: unknown, models: readonly RawCatalogModel[]): string[] {
  if (permitidos === "@revisoresDoGrau") {
    return models
      .filter((model) =>
        typeof model.id === "string"
        && Array.isArray(model.reviewerTiers) && model.reviewerTiers.length > 0
        && (!Array.isArray(model.roles) || model.roles.includes("reviewer")),
      )
      .map((model) => model.id as string);
  }
  if (permitidos === "@executoresDoGrau") {
    return models
      .filter((model) =>
        typeof model.id === "string"
        && Array.isArray(model.tiers) && model.tiers.length > 0
        && !isModelPlannerReviewerOnly(model),
      )
      .map((model) => model.id as string);
  }
  if (Array.isArray(permitidos)) {
    return permitidos.filter((id): id is string => typeof id === "string");
  }
  return [];
}

function stripMappedRoleOverrides(
  overrides: Partial<Record<OverrideRole, string>>,
): Partial<Record<OverrideRole, string>> {
  const unmapped: Partial<Record<OverrideRole, string>> = {};
  for (const [role, modelId] of Object.entries(overrides)) {
    if (!Object.hasOwn(ROLE_TO_CATALOG_PAPEL, role) && typeof modelId === "string" && modelId.length > 0) {
      unmapped[role as OverrideRole] = modelId;
    }
  }
  return unmapped;
}

function catalogUnavailableError(status: RoleCatalogStatus): Error {
  const detail = status.error ? `${status.state} — ${status.error}` : status.state;
  return new Error(`CATALOG_UNAVAILABLE: ${detail}`);
}

async function readAndValidateRoleCatalog(roleCatalogPath: string | null): Promise<RoleCatalogReadResult> {
  if (roleCatalogPath === null || roleCatalogPath === undefined) {
    return { ok: false, status: { state: "unconfigured", error: "Role catalog path is not configured." }, overrides: {} };
  }
  if (typeof roleCatalogPath !== "string" || !isAbsolute(roleCatalogPath)) {
    return { ok: false, status: { state: "invalid_path", error: "Role catalog path must be an absolute path." }, overrides: {} };
  }
  let raw: string;
  try {
    raw = await readFile(roleCatalogPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { ok: false, status: { state: "missing", error: "Role catalog file does not exist." }, overrides: {} };
    }
    return { ok: false, status: { state: "unreadable", error: `Role catalog file could not be read (${code ?? "error"}).` }, overrides: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: { state: "invalid_json", error: "Role catalog contains invalid JSON." }, overrides: {} };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: { state: "invalid_policy", error: "Role catalog root must be a JSON object." }, overrides: {} };
  }
  const catalogObj = parsed as Record<string, unknown>;
  if (!Array.isArray(catalogObj.models)) {
    return { ok: false, status: { state: "invalid_policy", error: "Role catalog models array is missing or invalid." }, overrides: {} };
  }
  const rawModels: RawCatalogModel[] = [];
  const modelById = new Map<string, RawCatalogModel>();
  for (const entry of catalogObj.models) {
    if (entry === null || entry === undefined) {
      return { ok: false, status: { state: "invalid_policy", error: "Role catalog model entry cannot be null or undefined." }, overrides: {} };
    }
    if (typeof entry !== "object" || Array.isArray(entry)) continue;
    const model = entry as RawCatalogModel;
    rawModels.push(model);
    if (typeof model.id === "string") modelById.set(model.id, model);
    const modelLabel = String(model.id ?? model.model ?? "unknown");
    if (isClaudeEntry(model) && model.lab !== "anthropic") {
      return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: Claude model requires lab "anthropic".` }, overrides: {} };
    }
    if (model.classificationStatus !== undefined
      && (typeof model.classificationStatus !== "string" || !CLASSIFICATION_STATUSES.has(model.classificationStatus))) {
      return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid classificationStatus.` }, overrides: {} };
    }
    if (model.optInPapeis !== undefined) {
      if (!Array.isArray(model.optInPapeis) || model.optInPapeis.length === 0
        || model.optInPapeis.some((p) => typeof p !== "string" || !ROLE_POLICY_PAPEL_SET.has(p))) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid optInPapeis.` }, overrides: {} };
      }
      if (model.optInOnly !== true) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: optInPapeis requires optInOnly true.` }, overrides: {} };
      }
    }
    if (model.optInDispensadoPapeis !== undefined) {
      if (!Array.isArray(model.optInDispensadoPapeis) || model.optInDispensadoPapeis.length === 0
        || model.optInDispensadoPapeis.some((p) => typeof p !== "string" || !ROLE_POLICY_PAPEL_SET.has(p))) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid optInDispensadoPapeis.` }, overrides: {} };
      }
      if (model.optInOnly !== true) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: optInDispensadoPapeis requires optInOnly true.` }, overrides: {} };
      }
      if (Array.isArray(model.optInPapeis)
        && model.optInDispensadoPapeis.some((p) => !(model.optInPapeis as unknown[]).includes(p))) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: optInDispensadoPapeis must be a subset of optInPapeis.` }, overrides: {} };
      }
    }
    const efficiency = model.efficiency;
    if (efficiency != null) {
      if (typeof efficiency !== "object" || Array.isArray(efficiency)) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid efficiency.` }, overrides: {} };
      }
      const eff = efficiency as Record<string, unknown>;
      for (const key of ["family", "predecessor", "source", "approvedBy"] as const) {
        const val = eff[key];
        if (val != null && (typeof val !== "string" || !val.trim())) {
          return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid efficiency.${key}.` }, overrides: {} };
        }
      }
      if (!Array.isArray(eff.domains) || eff.domains.some((d) => typeof d !== "string" || !d.trim())) {
        return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid efficiency.domains.` }, overrides: {} };
      }
      if (eff.cost != null) {
        if (typeof eff.cost !== "object" || Array.isArray(eff.cost)) {
          return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid efficiency.cost.` }, overrides: {} };
        }
        const cost = eff.cost as Record<string, unknown>;
        for (const key of ["route", "currency", "unit", "conditions"] as const) {
          const val = cost[key];
          if (val != null && (typeof val !== "string" || !val.trim())) {
            return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid efficiency.cost.${key}.` }, overrides: {} };
          }
        }
        if (cost.amount != null && (typeof cost.amount !== "number" || !Number.isFinite(cost.amount) || cost.amount < 0)) {
          return { ok: false, status: { state: "invalid_policy", error: `${modelLabel}: invalid efficiency.cost.amount.` }, overrides: {} };
        }
      }
    }
  }
  const rp = catalogObj.rolePolicy;
  if (!rp || typeof rp !== "object" || Array.isArray(rp)) {
    return { ok: false, status: { state: "invalid_policy", error: "Role catalog rolePolicy is missing or invalid." }, overrides: {} };
  }
  const rpObj = rp as Record<string, unknown>;
  if (rpObj.version !== 1) {
    return { ok: false, status: { state: "invalid_policy", error: `Role catalog rolePolicy.version must be 1 (got ${String(rpObj.version)}).` }, overrides: {} };
  }
  for (const papel of Object.values(ROLE_TO_CATALOG_PAPEL)) {
    if (!Object.hasOwn(rpObj, papel)) {
      return { ok: false, status: { state: `role_missing:${papel}`, error: `Role catalog rolePolicy is missing required role "${papel}".` }, overrides: {} };
    }
  }
  for (const key of Object.keys(rpObj)) {
    if (key === "version") continue;
    if (!ROLE_POLICY_PAPEL_SET.has(key)) {
      return { ok: false, status: { state: "invalid_policy", error: `Role catalog rolePolicy has unknown role "${key}".` }, overrides: {} };
    }
  }
  const overrides: Partial<Record<OverrideRole, string>> = {};
  for (const [role, papel] of Object.entries(ROLE_TO_CATALOG_PAPEL)) {
    const cfgRaw = rpObj[papel];
    if (!cfgRaw || typeof cfgRaw !== "object" || Array.isArray(cfgRaw)) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel} must be an object.` }, overrides: {} };
    }
    const cfg = cfgRaw as Record<string, unknown>;
    if (!Object.hasOwn(cfg, "prompt")) {
      if (DECISOR_CATALOG_PAPEIS.has(papel)) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.prompt is required.` }, overrides: {} };
      }
    } else if (!isValidPromptPath(cfg.prompt)) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.prompt must be a valid relative prompt path.` }, overrides: {} };
    }
    const validPermitidosRef = cfg.permitidos === "@revisoresDoGrau" || cfg.permitidos === "@executoresDoGrau";
    if (!Object.hasOwn(cfg, "permitidos") || (!validPermitidosRef && !Array.isArray(cfg.permitidos))) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.permitidos is missing or invalid.` }, overrides: {} };
    }
    if (Array.isArray(cfg.permitidos)) {
      if (cfg.permitidos.length === 0) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.permitidos cannot be empty.` }, overrides: {} };
      }
      for (const pid of cfg.permitidos) {
        if (typeof pid !== "string" || !modelById.has(pid)) {
          return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.permitidos contains unknown model (${String(pid)}).` }, overrides: {} };
        }
      }
    }
    const permitidosSet = new Set(expandRolePermitidos(cfg.permitidos, rawModels));
    if (!Object.hasOwn(cfg, "template")) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.template is required (string or null).` }, overrides: {} };
    }
    if (cfg.template !== null) {
      if (typeof cfg.template !== "string" || !modelById.has(cfg.template)) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.template must exist in catalog models (${String(cfg.template)}).` }, overrides: {} };
      }
      if (!permitidosSet.has(cfg.template)) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.template is not in permitidos (${cfg.template}).` }, overrides: {} };
      }
    }
    if (!Object.hasOwn(cfg, "suplentes") || !Array.isArray(cfg.suplentes)) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.suplentes must be an array.` }, overrides: {} };
    }
    const seenSup = new Set<string>();
    for (const sid of cfg.suplentes) {
      if (typeof sid !== "string" || !modelById.has(sid)) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.suplentes contains unknown model (${String(sid)}).` }, overrides: {} };
      }
      if (seenSup.has(sid)) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.suplentes contains duplicate model (${sid}).` }, overrides: {} };
      }
      seenSup.add(sid);
      if (!permitidosSet.has(sid)) {
        return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.suplentes contains model outside permitidos (${sid}).` }, overrides: {} };
      }
    }
    if (!Object.hasOwn(cfg, "raciocinio") || typeof cfg.raciocinio !== "string"
      || (cfg.raciocinio !== "@perfil" && !REASONING_LADDER.has(cfg.raciocinio))) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.raciocinio is missing or invalid (${String(cfg.raciocinio)}).` }, overrides: {} };
    }
    if (!Object.hasOwn(cfg, "override")) {
      return { ok: false, status: { state: "invalid_policy", error: `rolePolicy.${papel}.override is required (object or null).` }, overrides: {} };
    }
    if (cfg.override === null) continue;
    if (typeof cfg.override !== "object" || Array.isArray(cfg.override)) {
      return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override must be an object or null.` }, overrides: {} };
    }
    const ov = cfg.override as Record<string, unknown>;
    if (ov.origem !== "dono") {
      return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override.origem must be "dono".` }, overrides: {} };
    }
    if (!isValidIsoDateYmd(ov.desde)) {
      return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override.desde must be a valid YYYY-MM-DD date.` }, overrides: {} };
    }
    const isDirectOwnerOverride = ov.task === null || ov.task === undefined;
    if (!isDirectOwnerOverride && (typeof ov.task !== "string" || !BB_TASK_KEY_RE.test(ov.task))) {
      return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override.task must be a valid task key (e.g. EX-250).` }, overrides: {} };
    }
    const ovModel = ov.modelo;
    if (isDirectOwnerOverride) {
      if (typeof ovModel !== "string" || !ovModel.trim() || !ovModel.includes("/")) {
        return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override.modelo must be a non-empty provider/model string.` }, overrides: {} };
      }
      if (modelById.has(ovModel)) {
        const modelObj = modelById.get(ovModel);
        if (papel === "peixe" && isModelPlannerReviewerOnly(modelObj)) {
          return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.peixe override cannot use planner/reviewer-only model (${ovModel}).` }, overrides: {} };
        }
        if (papel === "integrador" && !canActAsIntegrator(modelObj)) {
          return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.integrador override cannot use a model without integrator capability (${ovModel}).` }, overrides: {} };
        }
      }
      overrides[role as OverrideRole] = ovModel;
    } else {
      if (typeof ovModel !== "string" || !ovModel.trim() || !modelById.has(ovModel)) {
        return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override.modelo must exist in catalog models.` }, overrides: {} };
      }
      if (!permitidosSet.has(ovModel)) {
        return { ok: false, status: { state: "invalid_override_provenance", error: `rolePolicy.${papel}.override.modelo is not in rolePolicy.${papel}.permitidos (${ovModel}).` }, overrides: {} };
      }
      overrides[role as OverrideRole] = ovModel;
    }
  }
  const parseTierList = (value: unknown): readonly Tier[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    return value.filter((t): t is Tier => t === "T1" || t === "T2" || t === "T3");
  };
  const approvedModelIds = new Set<string>();
  const listedModelIds = new Set<string>();
  const modelEligibility = new Map<string, RoleCatalogModelEligibility>();
  for (const model of rawModels) {
    if (typeof model.id !== "string") continue;
    listedModelIds.add(model.id);
    if (model.classificationStatus !== undefined && model.classificationStatus !== "approved") continue;
    if (model.disabled === true) continue;
    if (isOrchestratorAliasModel(model.id) || (typeof model.model === "string" && isOrchestratorAliasModel(model.model))) continue;
    const tiers = parseTierList(model.tiers);
    const reviewerTiers = parseTierList(model.reviewerTiers);
    const canExecute = (tiers === undefined ? true : tiers.length > 0) && !isModelPlannerReviewerOnly(model);
    const canReview = (reviewerTiers === undefined ? true : reviewerTiers.length > 0)
      && (!Array.isArray(model.roles) || model.roles.length === 0 || model.roles.includes("reviewer"));
    if (!canExecute && !canReview) continue;
    approvedModelIds.add(model.id);
    modelEligibility.set(model.id, { tiers, reviewerTiers, canExecute, canReview });
  }
  const reservePercent = z.number().min(0).max(100).optional().catch(undefined);
  const quota = z.object({
    hardReservePercent: reservePercent,
    byProvider: z.record(z.string(), z.object({ hardReservePercent: reservePercent })).optional().catch(undefined),
  }).safeParse(catalogObj.quotaGuard);
  const cascadeQuotaByModel = Object.fromEntries(rawModels.flatMap(({ id, poolKey }) => {
    if (typeof id !== "string" || typeof poolKey !== "string" || !poolKey.trim()) return [];
    const byProvider = quota.data?.byProvider;
    const provider = byProvider && Object.hasOwn(byProvider, poolKey) ? byProvider[poolKey] : undefined;
    return [[id, { poolKey, reservePercent: provider?.hardReservePercent ?? quota.data?.hardReservePercent ?? null }]];
  }));
  return {
    ok: true, status: { state: "ok", error: null }, overrides, approvedModelIds, listedModelIds, modelEligibility,
    cascadeQuotaByModel,
  };
}

const RUNTIME_TTL_MS = 30_000;
const RUNTIME_TIMEOUT_MS = 12_000;
const GRAPH_RUNS_TTL_MS = 60_000;
const THREAD_STATE_TTL_MS = 60_000;
const THREAD_FILTER_BUDGET_MS = 4_000;
const THREAD_FILTER_CONCURRENCY = 6;

/** Memo with a TTL and in-flight dedupe. Failures are never cached; `invalidate` also detaches a flight in progress. */
export function createRuntimeCache<T>({ ttlMs = RUNTIME_TTL_MS, now = () => Date.now() }: {
  ttlMs?: number; now?: () => number;
} = {}) {
  let entry: { value: T; expiresAt: number } | undefined;
  let inflight: Promise<T> | undefined;
  let generation = 0;
  const peek = (): T | undefined => (entry !== undefined && now() < entry.expiresAt ? entry.value : undefined);
  return {
    peek,
    pending: () => inflight !== undefined,
    invalidate() {
      generation++;
      entry = undefined;
      inflight = undefined;
    },
    get(load: () => Promise<T>): Promise<T> {
      const fresh = peek();
      if (fresh !== undefined) return Promise.resolve(fresh);
      if (inflight) return inflight;
      const mine = generation;
      const flight: Promise<T> = load().then((value) => {
        if (mine === generation) entry = { value, expiresAt: now() + ttlMs };
        return value;
      }).finally(() => {
        if (inflight === flight) inflight = undefined;
      });
      inflight = flight;
      return flight;
    },
  };
}

export type InteractionLifecycle = {
  threadId: string; interactionId: string; status: "pending" | "resolving" | "resolved" | "interrupted"; question: string;
};
const interactionStatusSchema = z.enum(["pending", "resolving", "resolved", "interrupted"]);
const userQuestionPayloadSchema = z.object({
  kind: z.literal("user_question"),
  questions: z.array(z.object({ prompt: z.string() })).min(1),
});
const interactionEnvelopeSchema = z.object({
  threadId: z.string().min(1),
  interaction: z.object({
    id: z.string().min(1), status: interactionStatusSchema, payload: z.object({ kind: z.string() }).passthrough(),
  }).passthrough(),
});
const userQuestionEnvelopeSchema = z.object({
  threadId: z.string().min(1), interactionId: z.string().min(1), status: interactionStatusSchema, payload: userQuestionPayloadSchema,
});
const nativePendingInteractionEnvelopeSchema = z.object({
  thread: z.object({ id: z.string().min(1) }).passthrough(),
  interaction: z.object({
    id: z.string().min(1),
    threadId: z.string().min(1).optional(),
    status: interactionStatusSchema.optional(),
    payload: z.unknown(),
  }).passthrough(),
});

/**
 * Normalises `interaction.pending` (`{ thread, interaction }`), `system/interaction/lifecycle`, and
 * `system/userQuestion/lifecycle` payloads (bare, or wrapped in `{ payload }` / `{ params }`).
 * Only user questions count: any other interaction kind or malformed input is `null`.
 */
export function normalizeInteractionEvent(payload: unknown): InteractionLifecycle | null {
  const wrapper = z.object({ payload: z.unknown(), params: z.unknown() }).safeParse(payload).data;
  const body = wrapper?.payload ?? wrapper?.params ?? payload;
  const joinQuestion = (questions: { prompt: string }[]) => questions.map(({ prompt }) => prompt).join(" / ");
  const native = nativePendingInteractionEnvelopeSchema.safeParse(body);
  if (native.success) {
    const { thread, interaction } = native.data;
    const question = userQuestionPayloadSchema.safeParse(interaction.payload);
    if (!question.success) return null;
    return {
      threadId: interaction.threadId ?? thread.id,
      interactionId: interaction.id,
      status: interaction.status ?? "pending",
      question: joinQuestion(question.data.questions),
    };
  }
  const nested = interactionEnvelopeSchema.safeParse(body);
  if (nested.success) {
    const { threadId, interaction } = nested.data;
    const question = userQuestionPayloadSchema.safeParse(interaction.payload);
    if (!question.success) return null;
    return { threadId, interactionId: interaction.id, status: interaction.status, question: joinQuestion(question.data.questions) };
  }
  const flat = userQuestionEnvelopeSchema.safeParse(body);
  if (!flat.success) return null;
  const { threadId, interactionId, status, payload: question } = flat.data;
  return { threadId, interactionId, status, question: joinQuestion(question.questions) };
}

export const PR_SCAN_TIMEOUT_MS = 20_000;

const PR_RATE_LIMIT_RE = /(?:rate limit|secondary rate limit|too many requests|HTTP\s*(?:403|429))/i;

export interface PrSourceRuntimeDeps {
  fetchOpenPrs?: (params: {
    repo: string;
    targetBranch: string;
    label: string;
    signal?: AbortSignal;
  }) => Promise<FetchOpenPrsResult> | FetchOpenPrsResult;
  getPrChangedFiles?: (params: {
    repo: string;
    prNumber: number;
    headSha: string;
    signal?: AbortSignal;
  }) => Promise<readonly PrChangedFile[]> | readonly PrChangedFile[];
  updatePrBranch?: (params: {
    repo: string;
    prNumber: number;
    headSha: string;
    targetBranch: string;
    signal?: AbortSignal;
  }) => Promise<PrBranchUpdateResult> | PrBranchUpdateResult;
  removePrLabel?: (params: {
    repo: string;
    prNumber: number;
    label: string;
    signal?: AbortSignal;
  }) => Promise<void> | void;
  commentOnPr?: (params: {
    repo: string;
    prNumber: number;
    body: string;
    signal?: AbortSignal;
  }) => Promise<void> | void;
  getLocalTargetOid?: (repo: string, remote: string, targetBranch: string) => string | null;
  scanTimeoutMs?: number;
}

export interface PrSourceScanProjectOutcome {
  projectId: string;
  repo: string;
  scannedPrCount: number;
  ingestedCount: number;
  evictedCount: number;
  staleEvictedCount: number;
  shortCircuited: boolean;
  rateLimited: boolean;
  timedOut: boolean;
  aborted: boolean;
  nextDelayMs: number;
  error?: string;
}

function runGhCommand(args: readonly string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolveOut, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("AbortError: PR source command aborted"), { name: "AbortError" }));
      return;
    }
    const child = execFile(
      "gh",
      [...args],
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          const msg = stderr?.trim() || error.message || "gh command failed";
          reject(Object.assign(new Error(msg), { name: error.name, code: (error as NodeJS.ErrnoException).code }));
        } else {
          resolveOut(stdout);
        }
      },
    );
    void child;
  });
}

function parseGitHubOwnerRepo(remoteUrl: string): { owner: string; name: string } | null {
  const ssh = remoteUrl.match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?$/);
  if (!ssh) return null;
  return { owner: ssh[1], name: ssh[2] };
}

export async function defaultFetchOpenPrsGraphQl(params: {
  repo: string;
  targetBranch: string;
  label: string;
  signal?: AbortSignal;
  timeoutMs: number;
  gitRunner: typeof defaultGitRunner;
  runGh?: (args: string[], repo: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;
  maxContextPages?: number;
}): Promise<FetchOpenPrsResult> {
  const remoteRes = params.gitRunner(params.repo, ["remote", "get-url", "origin"]);
  if (remoteRes.status !== 0) {
    return { prs: [], scanComplete: false };
  }
  const slug = parseGitHubOwnerRepo(remoteRes.stdout.trim());
  if (!slug) return { prs: [], scanComplete: false };

  const execGh = params.runGh ?? runGhCommand;
  const maxContextPages = Math.max(1, params.maxContextPages ?? 10);
  const query = buildOpenPrsGraphQlQuery();
  const contextsQuery = buildCommitStatusContextsGraphQlQuery();
  const prs: OpenPullRequest[] = [];
  let cursor: string | null = null;
  let hasNextPage = true;
  let pages = 0;

  while (hasNextPage && pages < 10) {
    pages += 1;
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${slug.owner}`,
      "-F",
      `name=${slug.name}`,
      "-F",
      `baseRefName=${params.targetBranch}`,
      "-F",
      `labels[]=${params.label}`,
      "-F",
      "first=50",
    ];
    if (cursor) args.push("-F", `after=${cursor}`);
    const stdout = await execGh(args, params.repo, params.timeoutMs, params.signal);
    const parsed = JSON.parse(stdout) as {
      data?: {
        repository?: {
          pullRequests?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<Record<string, unknown>>;
          };
        };
      };
    };
    const conn = parsed.data?.repository?.pullRequests;
    const nodes = conn?.nodes ?? [];
    for (const node of nodes) {
      const commits = ((node.commits as {
        nodes?: Array<{
          commit?: {
            oid?: string;
            statusCheckRollup?: {
              state?: string;
              contexts?: {
                pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
                nodes?: Array<Record<string, unknown>>;
              };
            };
          };
        }>;
      })?.nodes ?? []);
      const lastCommit = commits[0]?.commit;
      const rollup = lastCommit?.statusCheckRollup;
      const contexts = (rollup?.contexts?.nodes ?? []).map((c) => parseStatusCheckContextNode(c));
      let ctxHasNextPage = Boolean(rollup?.contexts?.pageInfo?.hasNextPage);
      let ctxCursor = rollup?.contexts?.pageInfo?.endCursor ?? null;
      let ctxPages = 1;
      let statusChecksTruncated = false;

      while (ctxHasNextPage && ctxCursor && lastCommit?.oid && ctxPages < maxContextPages) {
        ctxPages += 1;
        try {
          const ctxStdout = await execGh(
            [
              "api",
              "graphql",
              "-f",
              `query=${contextsQuery}`,
              "-F",
              `owner=${slug.owner}`,
              "-F",
              `name=${slug.name}`,
              "-F",
              `oid=${lastCommit.oid}`,
              "-F",
              `after=${ctxCursor}`,
            ],
            params.repo,
            params.timeoutMs,
            params.signal,
          );
          const ctxParsed = JSON.parse(ctxStdout) as {
            data?: {
              repository?: {
                object?: {
                  statusCheckRollup?: {
                    contexts?: {
                      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
                      nodes?: Array<Record<string, unknown>>;
                    };
                  };
                };
              };
            };
          };
          const ctxConn = ctxParsed.data?.repository?.object?.statusCheckRollup?.contexts;
          for (const c of ctxConn?.nodes ?? []) {
            contexts.push(parseStatusCheckContextNode(c));
          }
          ctxHasNextPage = Boolean(ctxConn?.pageInfo?.hasNextPage);
          ctxCursor = ctxConn?.pageInfo?.endCursor ?? null;
        } catch {
          statusChecksTruncated = true;
          break;
        }
      }
      if (ctxHasNextPage) {
        statusChecksTruncated = true;
      }
      const labelNodes = ((node.labels as { nodes?: Array<{ name?: string }> })?.nodes ?? []);
      prs.push({
        number: Number(node.number),
        title: typeof node.title === "string" ? node.title : undefined,
        url: String(node.url ?? ""),
        state: String(node.state ?? "OPEN"),
        isDraft: Boolean(node.isDraft),
        mergeable: String(node.mergeable ?? "UNKNOWN"),
        headRefOid: String(node.headRefOid ?? ""),
        baseRefOid: String(node.baseRefOid ?? ""),
        baseRefName: String(node.baseRefName ?? ""),
        headRefName: String(node.headRefName ?? ""),
        isCrossRepository: Boolean(node.isCrossRepository),
        headRepositoryNameWithOwner:
          typeof (node.headRepository as { nameWithOwner?: unknown } | null)?.nameWithOwner === "string"
            ? String((node.headRepository as { nameWithOwner?: string }).nameWithOwner)
            : null,
        authorAssociation: String(node.authorAssociation ?? "NONE"),
        authorLogin: (node.author as { login?: string } | null)?.login ?? null,
        labels: labelNodes.map((l) => String(l.name ?? "")).filter(Boolean),
        statusRollupHeadOid: lastCommit?.oid ?? null,
        statusRollupState: rollup?.state ?? null,
        statusChecks: contexts,
        ...(statusChecksTruncated ? { statusChecksTruncated: true } : {}),
      });
    }
    hasNextPage = Boolean(conn?.pageInfo?.hasNextPage);
    cursor = conn?.pageInfo?.endCursor ?? null;
  }

  return { prs, scanComplete: !hasNextPage, hasNextPage };
}

export interface HarnessCapacityDeps {
  hostId?: string;
  authorizedHostIds?: readonly string[];
  engineLimits?: Partial<CapacityEngineLimits>;
  maxSampleAgeMs?: number;
  readSample?: (hostId: string) => Promise<SensorCapacitySample | null>;
  sensorsDeps?: CapacitySensorsDeps;
  authorizedRoots?: readonly AuthorizedRootInput[];
  executor?: RegisteredConsumerExecutor | null;
  resolveExecutor?: (hostId: string) => RegisteredConsumerExecutor | null | Promise<RegisteredConsumerExecutor | null>;
  commandRunner?: CapacityCommandRunner;
  timerScheduler?: IntakeTimerScheduler;
  events?: NativeEventBus | null;
  cursorStore?: CapacityCursorStore | null;
  decide?: CapacityRuntimeDeps["decide"];
  claimIntent?: CapacityRuntimeDeps["claimIntent"];
  ackIntent?: CapacityRuntimeDeps["ackIntent"];
  markClaimUncertain?: CapacityRuntimeDeps["markClaimUncertain"];
  reconcileClaims?: CapacityRuntimeDeps["reconcileClaims"];
  debounceMs?: number;
  maxDebounceMs?: number;
  pollIntervalMs?: number;
  minPollIntervalMs?: number;
  maxPollIntervalMs?: number;
  maxSnapshotAgeMs?: number;
  maxClockSkewMs?: number;
  maxPlanAgeMs?: number;
  commandTimeoutMs?: number;
  maxResponseBytes?: number;
  eligibleLabel?: string;
  onSecurityRejection?: (reason: string, detail: Record<string, unknown>) => void;
  onError?: (error: unknown, phase: string) => void;
  sampleIntervalMs?: number;
}

export interface HarnessNodesDeps {
  store?: NodesStore;
  connector?: NodesConnector;
  kv?: KvLike;
  fetchImpl?: typeof fetch;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  publish?: (channel: string, payload: NodeRealtimeEvent) => void;
}

function createEphemeralKv(): KvLike {
  const data = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return data.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      data.set(key, value);
    },
  };
}

function resolveSafeCapacityHostId(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (trimmed && SafeHostIdSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  return "local-host";
}

function toPolicyCapacitySample(sample: SensorCapacitySample): PolicyCapacitySample {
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
        (v) => v && typeof v.id === "string" && typeof v.free === "number" && typeof v.total === "number",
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

function normalizeCapacityDrainProgress(response: CapacityStatusResponse): CapacityStatusResponse {
  if (!response.drain) return response;
  const inventoryComplete = Boolean(
    response.sample !== null &&
    response.sample.bb.complete === true &&
    response.queue.complete !== false,
  );
  const observedHostUsed = typeof response.sample?.bb.hostUsed === "number"
    ? response.sample.bb.hostUsed
    : null;
  const activeCount = inventoryComplete
    ? Math.max(response.queue.running, observedHostUsed ?? 0)
    : null;
  const complete = inventoryComplete && activeCount !== null && activeCount <= response.drain.targetCount;
  return {
    ...response,
    drain: {
      activeCount,
      targetCount: response.drain.targetCount,
      complete,
    },
  };
}

export function createHarnessService({
  store, probe = { listPlugins: async () => [] }, defaultLocale = "en",
  spawnThread = spawnBbThread, tellThread = tellBbThread, pluginDir = resolvePluginDir(),
  readThreadContext = async () => null, archiveThread = async () => undefined,
  listGraphStudioGraphs = async () => null,
  listDiscoveredProjects = async () => ({ projects: [], warnings: [] }),
  roleCatalogPath = null,
  isThreadAlive,
  taskRoundStore = null,
  harvestDir = null,
  promptRoots = [],
  waveRoots = [],
  now = () => Date.now(),
  runtimeTtlMs = RUNTIME_TTL_MS,
  runtimeTimeoutMs = RUNTIME_TIMEOUT_MS,
  monitorThreadAlive,
  storageDir = null,
  releaseTrainDeps,
  diagnosePushActor: diagnosePushActorFn = diagnosePushActor,
  releaseTrainTimerScheduler,
  prSourceDeps,
  runBbJson: bbJsonRunner = runBbJson,
  skillCatalogFs,
  localHostId = process.env.BB_HOST_ID?.trim() || undefined,
  skillCatalogAuthorizedRoots,
  skillCatalogHomeDir,
  capacityDeps,
  kv,
  publishRealtime,
  nodesDeps,
  deliveryRouting,
  pendingQuestionAlertMinutes = 10,
  pendingQuestionPollIntervalMs = 60_000,
  pendingQuestionPollBudgetMs = 3_000,
  pendingQuestionPollMaxInFlightMs,
}: {
  store: ReturnType<typeof createHarnessStore>;
  probe?: BbRuntimeProbe;
  defaultLocale?: z.infer<typeof localeSchema>;
  spawnThread?: (argv: string[]) => Promise<string | { stdout: string }>;
  archiveThread?: (threadId: string) => Promise<void>;
  listGraphStudioGraphs?: GraphStudioGraphsReader;
  listDiscoveredProjects?: DiscoveredProjectsReader;
  tellThread?: (threadId: string, message: string) => Promise<void>;
  pluginDir?: string;
  readThreadContext?: (threadId: string) => Promise<LiveThreadContext | null>;
  roleCatalogPath?: string | null;
  isThreadAlive?: (threadId: string) => Promise<boolean | null>;
  taskRoundStore?: TaskRoundStore | null;
  harvestDir?: string | null;
  promptRoots?: readonly string[];
  waveRoots?: readonly string[];
  now?: () => number;
  runtimeTtlMs?: number;
  runtimeTimeoutMs?: number;
  /** Liveness reader for the Context Monitor filter (`false` = archived/deleted). Without it the filter is off (fail-open). */
  monitorThreadAlive?: (threadId: string) => Promise<boolean | null>;
  /** Optional directory for durable Release Train queue/lock state. Defaults to an isolated temp dir when omitted. */
  storageDir?: string | null;
  /** Optional executor dependencies for Release Train delivery (git/PR/crew/graph/exec). */
  releaseTrainDeps?: ExecutorDeps;
  /** Optional injectable push-actor diagnostics for `release_train_status` (HAR-1054; avoids real `gh`). */
  diagnosePushActor?: typeof diagnosePushActor;
  /** Optional one-shot timer scheduler for Release Train window wake-ups. */
  releaseTrainTimerScheduler?: ReleaseTrainTimerScheduler;
  /** Optional injectable runtime dependencies for PR source polling and feedback. */
  prSourceDeps?: PrSourceRuntimeDeps;
  /** Optional BB CLI JSON runner for contextual skill catalog discovery. */
  runBbJson?: (args: string[]) => Promise<string>;
  /** Optional filesystem reader for contextual skill catalog verification. */
  skillCatalogFs?: SkillCatalogFs;
  /** Verified local BB host ID for contextual skill catalog verification. */
  localHostId?: string;
  /** Optional authorized skill roots override for testing/sandboxing. */
  skillCatalogAuthorizedRoots?: AuthorizedSkillRoots;
  /** Optional home directory override for contextual skill catalog discovery. */
  skillCatalogHomeDir?: string;
  /** Optional host capacity service & runtime dependencies. */
  capacityDeps?: HarnessCapacityDeps;
  /** Optional raw KV handle shared with nodes store and delivery routing store. */
  kv?: KvLike;
  /** Optional realtime publisher for capacity and node snapshots. */
  publishRealtime?: (channel: string, payload: unknown) => void;
  /** Optional bb-deploy nodes store and SSE connector dependencies. */
  nodesDeps?: HarnessNodesDeps;
  /** Optional declarative delivery routing service (BBP-163). */
  deliveryRouting?: DeliveryRoutingService;
  /** Minutes a `waiting-human` graph question must remain unanswered before opening an Attention item (default: 10). */
  pendingQuestionAlertMinutes?: number;
  /** Interval between read-only `waiting-human` polling ticks in ms (default: 60 000). */
  pendingQuestionPollIntervalMs?: number;
  /** Per-tick time budget in ms for read-only `waiting-human` polling (default: 3 000). */
  pendingQuestionPollBudgetMs?: number;
  /** Absolute ceiling in ms for holding the poll in-flight lock on a hung read (default: max(10 x budget, 30 000)). */
  pendingQuestionPollMaxInFlightMs?: number;
}) {
  const releaseTrainStorageDir = storageDir?.trim() || join(tmpdir(), "bb-harness-release-train", randomUUID());
  const releaseTrainRepos = new Map<string, { repo: string; projectName?: string }>();
  const releaseTrainLotScopes = new Map<string, Map<string, string[]>>();
  const prScanAbortController = new AbortController();
  const prScanTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const prRateLimitedUntil = new Map<string, number>();
  const prLastScanState = new Map<
    string,
    { targetOid: string | null; scannedAtMs: number; pendingCount: number; lastScanError: string | null }
  >();
  const prFeedbackLedgerPath = join(releaseTrainStorageDir, "release-train", "pr-feedback-ledger.json");
  const prScanTimeoutMs = prSourceDeps?.scanTimeoutMs ?? PR_SCAN_TIMEOUT_MS;
  const rtGitRunner = releaseTrainDeps?.gitRunner ?? defaultGitRunner;
  const capacityHostId = resolveSafeCapacityHostId(capacityDeps?.hostId ?? localHostId);

  async function resolveCapacityAuthorizedRoots(): Promise<AuthorizedRootInput[]> {
    const roots: AuthorizedRootInput[] = [];
    const seen = new Set<string>();
    const addRoot = (entry: AuthorizedRootInput | null | undefined) => {
      if (!entry) return;
      const p = typeof entry === "string" ? entry.trim() : entry.path.trim();
      if (!p || !isAbsolute(p) || seen.has(p)) return;
      seen.add(p);
      roots.push(typeof entry === "string" ? p : { ...entry, path: p });
    };
    for (const root of capacityDeps?.authorizedRoots ?? []) {
      addRoot(root);
    }
    try {
      const legacy = await store.getStoredLegacyExecutionPolicy().catch(() => null);
      const { record } = await store.getCapacityConfig(capacityHostId, legacy);
      for (const declaredRoot of record.policy.declaredRoots ?? []) {
        addRoot(declaredRoot);
      }
    } catch {
      // Best-effort declaredRoots lookup
    }
    for (const info of releaseTrainRepos.values()) {
      addRoot(info.repo);
    }
    try {
      const team = await store.getTeam();
      for (const proj of Object.values(team.discoveryProjects ?? {})) {
        addRoot(proj.repo);
      }
    } catch {
      // Best-effort team root lookup
    }
    try {
      const discovered = await listDiscoveredProjects();
      for (const proj of discovered.projects ?? []) {
        addRoot(proj.repo);
      }
    } catch {
      // Best-effort BB project discovery lookup
    }
    return roots;
  }

  async function loadSkillsResolutionContext(request: SkillsRequestV1): Promise<{
    basePolicy: SkillPolicyV1;
    catalogV1: SkillCatalogV1;
  }> {
    const profiles = await store.readProfiles();
    const basePolicy = profileStoreToSkillPolicy(profiles);
    if (request.environmentId === "portable-package") {
      const catalogV1 = (await buildPortableBundledCatalog(pluginDir, request.bbProjectId, request.environmentId)).catalog;
      return { basePolicy, catalogV1 };
    }
    const catalogResult = await loadSkillCatalog({
      bbProjectId: request.bbProjectId,
      environmentId: request.environmentId,
      runBbJson: bbJsonRunner,
      fs: skillCatalogFs,
      localHostId,
      homeDir: skillCatalogHomeDir,
      pluginDir,
      authorizedRoots: skillCatalogAuthorizedRoots,
    });
    if (!catalogResult.ok) {
      throw new SkillCatalogUnavailableError(catalogResult.code, catalogResult.message);
    }
    const catalogV1: SkillCatalogV1 = {
      bbProjectId: catalogResult.bbProjectId,
      environmentId: catalogResult.environmentId,
      skills: catalogResult.skills.map((entry) => ({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        providers: [...entry.providers],
        path: entry.path,
        sha256: entry.sha256,
      })),
    };
    return { basePolicy, catalogV1 };
  }

  const readCapacitySampleForHost = capacityDeps?.readSample
    ? capacityDeps.readSample
    : capacityDeps?.sensorsDeps
      ? async (hostId: string) => {
          const roots = await resolveCapacityAuthorizedRoots();
          let bbHostId: string | null | undefined;
          let policyReadFailed = false;
          try {
            const legacy = await store.getStoredLegacyExecutionPolicy().catch(() => null);
            const { record } = await store.getCapacityConfig(hostId, legacy);
            bbHostId = record.policy.bbHostId;
          } catch {
            policyReadFailed = true;
          }
          return readCapacitySample({ hostId, bbHostId, policyReadFailed, roots, now }, capacityDeps.sensorsDeps!);
        }
      : undefined;

  const capacityService = createCapacityService({
    store,
    hostId: capacityHostId,
    authorizedHostIds: capacityDeps?.authorizedHostIds,
    engineLimits: capacityDeps?.engineLimits,
    maxSampleAgeMs: capacityDeps?.maxSampleAgeMs,
    now,
    readSample: readCapacitySampleForHost,
  });

  const sharedKv = kv ?? nodesDeps?.kv ?? createEphemeralKv();
  const nodesStore = nodesDeps?.store ?? createNodesStore(
    sharedKv,
    (topic) => {
      publishRealtime?.(HARNESS_CHANGED_CHANNEL, { topic });
    },
    now,
  );
  const nodesConnector = nodesDeps?.connector ?? createNodesConnector({
    publish: nodesDeps?.publish ?? ((channel, payload) => {
      publishRealtime?.(channel, payload);
    }),
    fetchImpl: nodesDeps?.fetchImpl,
    now,
    reconnectBaseMs: nodesDeps?.reconnectBaseMs,
    reconnectMaxMs: nodesDeps?.reconnectMaxMs,
  });
  const nodesRpcHandlers = createNodesRpcHandlers({
    store: nodesStore,
    connector: nodesConnector,
  });
  const deliveryRoutingService = serializeRoutingService(deliveryRouting ?? createDeliveryRoutingService(sharedKv));
  const routingRpcHandlers = createRoutingRpcHandlers(deliveryRoutingService);

  const capacityTimerScheduler: IntakeTimerScheduler =
    capacityDeps?.timerScheduler ?? createServerOneShotTimerScheduler();

  const capacityRuntime = createCapacityRuntime({
    hostId: capacityHostId,
    executor: capacityDeps?.executor,
    resolveExecutor: capacityDeps?.resolveExecutor,
    readPolicy: async (hostId) => {
      const legacy = await store.getStoredLegacyExecutionPolicy().catch(() => null);
      const { record } = await store.getCapacityConfig(hostId, legacy);
      return {
        version: 1 as const,
        revision: record.policy.revision,
        mode: record.policy.mode,
        pumpEnabled: record.policy.pumpEnabled,
        autoPlanEnabled: record.policy.autoPlanEnabled,
      };
    },
    readFullCapacityPolicy: async (hostId) => {
      const legacy = await store.getStoredLegacyExecutionPolicy().catch(() => null);
      const { record } = await store.getCapacityConfig(hostId, legacy);
      return record.policy;
    },
    readCapacitySample: async (hostId) => {
      const sensorSample = readCapacitySampleForHost
        ? await readCapacitySampleForHost(hostId)
        : (await store.getCapacityTelemetry(hostId))?.sample ?? null;
      if (!sensorSample || typeof sensorSample !== "object" || !("sampleId" in sensorSample)) {
        return null;
      }
      return toPolicyCapacitySample(sensorSample as SensorCapacitySample);
    },
    timerScheduler: capacityTimerScheduler,
    commandRunner: capacityDeps?.commandRunner,
    events: capacityDeps?.events,
    cursorStore: capacityDeps?.cursorStore,
    decide: capacityDeps?.decide,
    claimIntent: capacityDeps?.claimIntent,
    ackIntent: capacityDeps?.ackIntent,
    markClaimUncertain: capacityDeps?.markClaimUncertain,
    reconcileClaims: capacityDeps?.reconcileClaims,
    debounceMs: capacityDeps?.debounceMs,
    maxDebounceMs: capacityDeps?.maxDebounceMs,
    pollIntervalMs: capacityDeps?.pollIntervalMs,
    minPollIntervalMs: capacityDeps?.minPollIntervalMs,
    maxPollIntervalMs: capacityDeps?.maxPollIntervalMs,
    maxSnapshotAgeMs: capacityDeps?.maxSnapshotAgeMs,
    maxClockSkewMs: capacityDeps?.maxClockSkewMs,
    maxPlanAgeMs: capacityDeps?.maxPlanAgeMs,
    commandTimeoutMs: capacityDeps?.commandTimeoutMs,
    maxResponseBytes: capacityDeps?.maxResponseBytes,
    eligibleLabel: capacityDeps?.eligibleLabel,
    nowMs: now,
    onSecurityRejection: capacityDeps?.onSecurityRejection,
    onError: capacityDeps?.onError,
  });

  async function readPrFeedbackLedger(): Promise<Set<string>> {
    try {
      const raw = await readFile(prFeedbackLedgerPath, "utf8");
      const parsed = JSON.parse(raw) as { keys?: unknown };
      if (Array.isArray(parsed.keys)) {
        return new Set(parsed.keys.filter((k): k is string => typeof k === "string"));
      }
    } catch {
      // Ledger does not exist yet or is empty
    }
    return new Set();
  }

  async function writePrFeedbackLedger(keys: Set<string>): Promise<void> {
    await mkdir(dirname(prFeedbackLedgerPath), { recursive: true });
    const bounded = [...keys].slice(-2000);
    const tmp = `${prFeedbackLedgerPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, keys: bounded }, null, 2)}\n`, "utf8");
    await rename(tmp, prFeedbackLedgerPath);
  }

  async function applyPrFeedbackOnce(params: {
    projectId: string;
    repo: string;
    prNumber: number;
    headSha: string;
    reason: string;
    detail: string;
    label: string;
    removeLabel: boolean;
    comment: boolean;
    signal?: AbortSignal;
  }): Promise<boolean> {
    const dedupeKey = `${params.projectId}:${params.prNumber}:${params.headSha.toLowerCase()}:${params.reason}`;
    const ledger = await readPrFeedbackLedger();
    if (ledger.has(dedupeKey)) return false;

    const removeLabelFn = prSourceDeps?.removePrLabel ?? (async ({ repo, prNumber, label, signal }) => {
      await runGhCommand(["pr", "edit", String(prNumber), "--remove-label", label], repo, prScanTimeoutMs, signal);
    });
    const commentOnPrFn = prSourceDeps?.commentOnPr ?? (async ({ repo, prNumber, body, signal }) => {
      await runGhCommand(["pr", "comment", String(prNumber), "--body", body], repo, prScanTimeoutMs, signal);
    });

    if (params.removeLabel) {
      await removeLabelFn({ repo: params.repo, prNumber: params.prNumber, label: params.label, signal: params.signal });
    }
    if (params.comment) {
      const body = buildPrFeedbackCommentBody({
        prNumber: params.prNumber,
        headSha: params.headSha,
        reason: params.reason,
        detail: params.detail,
        removeLabel: params.removeLabel,
      });
      await commentOnPrFn({ repo: params.repo, prNumber: params.prNumber, body, signal: params.signal });
    }

    ledger.add(dedupeKey);
    await writePrFeedbackLedger(ledger);
    return true;
  }

  const defaultSendCrew: NonNullable<ExecutorDeps["sendCrew"]> = createValidatedSendCrew({
    runBb: createDefaultBbCliRunner(resolveBbCli),
  });

  const releaseTrainEngineDeps: ExecutorDeps = {
    ...releaseTrainDeps,
    sendCrew: releaseTrainDeps?.sendCrew ?? (process.env.VITEST ? undefined : defaultSendCrew),
    revalidatePr:
      releaseTrainDeps?.revalidatePr ??
      (async ({ repo, prNumber, targetBranch, label }) => {
        const fetchFn =
          prSourceDeps?.fetchOpenPrs ??
          ((p: { repo: string; targetBranch: string; label: string; signal?: AbortSignal }) =>
            defaultFetchOpenPrsGraphQl({ ...p, timeoutMs: prScanTimeoutMs, gitRunner: rtGitRunner }));
        const res = await fetchFn({
          repo,
          targetBranch,
          label,
          signal: prScanAbortController.signal,
        });
        const list = "prs" in res ? res.prs : res;
        return list.find((item) => item.number === prNumber) ?? null;
      }),
  };

  const releaseTrainEngine = createReleaseTrainEngine({
    storageDir: releaseTrainStorageDir,
    getConfig: () => store.getReleaseTrainConfig(),
    nowMs: now,
    deps: releaseTrainEngineDeps,
    timerScheduler: releaseTrainTimerScheduler,
    onLotsEvictedByBisect: async ({ projectId, repo, trainId, evictedLots, reason }) => {
      const rtStore = await store.getReleaseTrainConfig();
      const ownerCfg = rtStore.projects[projectId] ?? createDefaultRepoConfig();
      let effectiveCfg = ownerCfg;
      try {
        effectiveCfg = resolveEffectiveRepoConfig(
          ownerCfg,
          loadRepoReleaseTrainFile(repo, {
            configSource: ownerCfg.configSource,
            remote: ownerCfg.remote,
            targetBranch: ownerCfg.targetBranch,
            gitRunner: rtGitRunner,
          }),
        ).config;
      } catch (err) {
        if (err instanceof ReleaseTrainRepoConfigError) {
          return;
        }
        // Keep owner config if repo file cannot be read
      }
      for (const lot of evictedLots) {
        const prNumber = lot.source?.kind === "github-pr"
          ? lot.source.prNumber
          : (/^pr-(\d+)$/.test(lot.id) ? Number(lot.id.slice(3)) : null);
        if (prNumber === null) continue;
        await applyPrFeedbackOnce({
          projectId,
          repo,
          prNumber,
          headSha: lot.headSha,
          reason,
          detail: `Failed composite verification in release train ${trainId}.`,
          label: effectiveCfg.prSource.label,
          removeLabel: effectiveCfg.prSource.removeLabelOnEviction,
          comment: effectiveCfg.prSource.commentOnEviction,
          signal: prScanAbortController.signal,
        });
      }
    },
    attentionSink: {
      async publish(event) {
        await handlers.attention_add({
          kind: event.kind ?? "decision",
          severity: event.severity ?? "high",
          title: event.title,
          detail: event.summary,
          options: event.options,
          dedupeKey: event.dedupeKey,
          source: "wave",
        });
      },
      async dismiss(dedupeKey) {
        const items = await store.getAttentionItems();
        for (const item of items) {
          if (item.dedupeKey === dedupeKey && item.status === "open") {
            await handlers.attention_resolve({
              id: item.id,
              status: "dismissed",
              resolutionNote: "Causa resolvida automaticamente pela porta de fusão",
            });
          }
        }
      },
    },
  });

  let attentionReadInFlight: Promise<AttentionItem[]> | undefined;
  function readLiveAttentionItems(): Promise<AttentionItem[]> {
    attentionReadInFlight ??= reconcileAttentionItems().finally(() => { attentionReadInFlight = undefined; });
    return attentionReadInFlight;
  }

  async function reconcileAttentionItems(): Promise<AttentionItem[]> {
    const snapshot = await store.getAttentionItems();
    const keys = new Set(snapshot.flatMap(({ status, dedupeKey }) =>
      status === "open" && dedupeKey?.startsWith("release-train-") ? [dedupeKey] : []));
    if (keys.size === 0) return snapshot;
    await releaseTrainEngine.dismissInactiveAttention(keys, (dismissed, resolutionNote) => mutate(async () => {
      const items = await store.getAttentionItems();
      const resolvedAt = new Date(now()).toISOString();
      const next = items.map((item): AttentionItem => {
        if (item.status !== "open" || !item.dedupeKey || !dismissed.has(item.dedupeKey)) return item;
        return { ...item, status: "dismissed", resolvedAt, updatedAt: resolvedAt, resolutionNote };
      });
      if (next.some((item, index) => item !== items[index])) await store.setAttentionItems(next);
    }));
    return store.getAttentionItems();
  }

  function resolveLocalTargetOid(repo: string, remote: string, targetBranch: string): string | null {
    if (prSourceDeps?.getLocalTargetOid) {
      return prSourceDeps.getLocalTargetOid(repo, remote, targetBranch);
    }
    for (const ref of [`refs/remotes/${remote}/${targetBranch}`, `refs/heads/${targetBranch}`, "HEAD"]) {
      const res = rtGitRunner(repo, ["rev-parse", "--verify", "--quiet", ref]);
      const sha = res.stdout.trim();
      if (res.status === 0 && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
    }
    return null;
  }

  async function scanSingleProjectPrSource(
    projectId: string,
    repo: string,
    ownerCfg: ReleaseTrainRepoConfig,
    optsOrForce: boolean | { force?: boolean; evaluateAfterScan?: boolean } = false,
  ): Promise<PrSourceScanProjectOutcome> {
    const force = typeof optsOrForce === "boolean" ? optsOrForce : Boolean(optsOrForce.force);
    const evaluateAfterScan = typeof optsOrForce === "boolean" ? true : (optsOrForce.evaluateAfterScan ?? true);
    const currentNow = now();
    const effective = resolveEffectiveRepoConfig(
      ownerCfg,
      loadRepoReleaseTrainFile(repo, {
        configSource: ownerCfg.configSource,
        remote: ownerCfg.remote,
        targetBranch: ownerCfg.targetBranch,
        gitRunner: rtGitRunner,
      }),
    ).config;
    const statusBefore = await releaseTrainEngine.getStatus(projectId).catch(() => null);
    const existingPendingLots = (statusBefore?.trains[0]?.lots ?? []).map((lot) => ({
      id: lot.id,
      headSha: lot.headSha,
      taskKey: lot.taskKey,
    }));
    const existingWaitingCount = statusBefore?.trains[0]?.waitingOutdatedPrs?.length ?? 0;
    const activeQueueCount = existingPendingLots.length + existingWaitingCount;

    if (!effective.prSource.enabled || effective.mode === "off" || effective.paused) {
      return {
        projectId,
        repo,
        scannedPrCount: 0,
        ingestedCount: 0,
        evictedCount: 0,
        staleEvictedCount: 0,
        shortCircuited: false,
        rateLimited: false,
        timedOut: false,
        aborted: false,
        nextDelayMs: computeAdaptiveScanDelayMs({ activeQueueCount, nowMs: currentNow, config: effective.prSource }),
      };
    }

    const rateLimitedUntilMs = prRateLimitedUntil.get(projectId) ?? null;
    if (rateLimitedUntilMs !== null && rateLimitedUntilMs > currentNow) {
      return {
        projectId,
        repo,
        scannedPrCount: 0,
        ingestedCount: 0,
        evictedCount: 0,
        staleEvictedCount: 0,
        shortCircuited: false,
        rateLimited: true,
        timedOut: false,
        aborted: false,
        nextDelayMs: computeAdaptiveScanDelayMs({
          activeQueueCount,
          rateLimitedUntilMs,
          nowMs: currentNow,
          config: effective.prSource,
        }),
      };
    }

    const localOid = resolveLocalTargetOid(repo, effective.remote, effective.targetBranch);
    const prevScan = prLastScanState.get(projectId);
    const idleWindowMs = effective.prSource.idleScanIntervalSec * 1000;
    if (
      !force &&
      activeQueueCount === 0 &&
      prevScan &&
      prevScan.lastScanError === null &&
      prevScan.pendingCount === 0 &&
      prevScan.targetOid !== null &&
      localOid === prevScan.targetOid &&
      currentNow - prevScan.scannedAtMs < idleWindowMs
    ) {
      return {
        projectId,
        repo,
        scannedPrCount: 0,
        ingestedCount: 0,
        evictedCount: 0,
        staleEvictedCount: 0,
        shortCircuited: true,
        rateLimited: false,
        timedOut: false,
        aborted: false,
        nextDelayMs: computeAdaptiveScanDelayMs({ activeQueueCount: 0, nowMs: currentNow, config: effective.prSource }),
      };
    }

    if (prScanAbortController.signal.aborted) {
      return {
        projectId,
        repo,
        scannedPrCount: 0,
        ingestedCount: 0,
        evictedCount: 0,
        staleEvictedCount: 0,
        shortCircuited: false,
        rateLimited: false,
        timedOut: false,
        aborted: true,
        nextDelayMs: computeAdaptiveScanDelayMs({ activeQueueCount, nowMs: currentNow, config: effective.prSource }),
      };
    }

    const scanController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => scanController.abort(prScanAbortController.signal.reason);
    prScanAbortController.signal.addEventListener("abort", onParentAbort, { once: true });
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      scanController.abort(new Error("PR source scan timed out"));
    }, prScanTimeoutMs);
    timeoutHandle.unref?.();

    try {
      const fetchOpenPrs = prSourceDeps?.fetchOpenPrs ?? ((p) =>
        defaultFetchOpenPrsGraphQl({ ...p, timeoutMs: prScanTimeoutMs, gitRunner: rtGitRunner }));
      const getPrChangedFiles = prSourceDeps?.getPrChangedFiles ?? (async ({ repo: r, prNumber, signal }) => {
        const remoteRes = rtGitRunner(r, ["remote", "get-url", "origin"]);
        const slug = remoteRes.status === 0 ? parseGitHubOwnerRepo(remoteRes.stdout.trim()) : null;
        if (!slug) return [];
        const stdout = await runGhCommand(
          ["api", "--paginate", `repos/${slug.owner}/${slug.name}/pulls/${prNumber}/files`],
          r,
          prScanTimeoutMs,
          signal,
        );
        const files = JSON.parse(stdout) as Array<Record<string, unknown>>;
        return files.map((f) => ({
          filename: String(f.filename ?? ""),
          previousFilename: typeof f.previous_filename === "string" ? f.previous_filename : null,
          status: typeof f.status === "string" ? f.status : undefined,
          additions: typeof f.additions === "number" ? f.additions : 0,
          deletions: typeof f.deletions === "number" ? f.deletions : 0,
        }));
      });

      const updatePrBranch = prSourceDeps?.updatePrBranch ?? (async ({ repo: r, prNumber, signal }) => {
        try {
          await runGhCommand(buildUpdatePrBranchArgs(prNumber), r, prScanTimeoutMs, signal);
          return { ok: true as const };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false as const,
            conflict: isUpdateBranchConflictError(msg),
            error: msg,
          };
        }
      });

      const collected = await collectPrLots({
        projectId,
        projectName: releaseTrainRepos.get(projectId)?.projectName ?? projectId,
        repo,
        config: effective,
        existingPendingLots,
        existingWaitingOutdated: statusBefore?.trains[0]?.waitingOutdatedPrs ?? [],
        existingUpdateStates: statusBefore?.trains[0]?.prUpdateStates ?? [],
        deps: {
          fetchOpenPrs,
          getPrChangedFiles,
          updatePrBranch,
          gitRunner: rtGitRunner,
          nowMs: now,
          signal: scanController.signal,
        },
      });

      let ingestedCount = 0;
      for (const lotInput of collected.lots) {
        const res = await releaseTrainEngine.ingestLot(lotInput);
        if (res.ingested) ingestedCount += 1;
      }

      let staleEvictedCount = 0;
      if (collected.stalePendingLotIds.length > 0) {
        const staleRes = await releaseTrainEngine.evictStalePrLots(projectId, collected.stalePendingLotIds, repo);
        staleEvictedCount = staleRes.evictedIds.length;
      }

      if (
        collected.waitingOutdated.length > 0 ||
        collected.prUpdateStates.length > 0 ||
        (statusBefore?.trains[0]?.waitingOutdatedPrs?.length ?? 0) > 0 ||
        (statusBefore?.trains[0]?.prUpdateStates?.length ?? 0) > 0
      ) {
        await releaseTrainEngine.setWaitingOutdatedPrs(
          projectId,
          collected.waitingOutdated,
          repo,
          collected.prUpdateStates,
        );
      }

      for (const alert of collected.updateAlerts) {
        try {
          await handlers.attention_add({
            kind: alert.kind === "conflict" ? "blocker" : "finding",
            severity: alert.kind === "conflict" ? "high" : "medium",
            title: alert.title,
            detail: alert.summary,
            options: [],
            dedupeKey: alert.dedupeKey,
            source: "wave",
          });
        } catch {
          // Best-effort attention alert
        }
        if (alert.commentOnPr) {
          await applyPrFeedbackOnce({
            projectId,
            repo,
            prNumber: alert.prNumber,
            headSha: alert.headSha,
            reason: alert.kind,
            detail: alert.commentDetail,
            label: effective.prSource.label,
            removeLabel: false,
            comment: true,
            signal: scanController.signal,
          }).catch(() => undefined);
        }
        if (alert.notifyIntegrator && effective.postMergeIntegratorNotice && releaseTrainEngineDeps.sendCrew) {
          const crewDedupeKey = `crew-notice:${alert.dedupeKey}`;
          try {
            const ledger = await readPrFeedbackLedger();
            if (!ledger.has(crewDedupeKey)) {
              await releaseTrainEngineDeps.sendCrew({
                crew: effective.postMergeIntegratorNotice.crew,
                memberAddress: effective.postMergeIntegratorNotice.memberAddress,
                projectId: effective.postMergeIntegratorNotice.projectId ?? projectId,
                manifestPath: alert.dedupeKey,
                trainId: `pr-${alert.prNumber}`,
              });
              ledger.add(crewDedupeKey);
              await writePrFeedbackLedger(ledger);
            }
          } catch {
            // Best-effort integrator notice (retries on next scan if sendCrew failed)
          }
        }
      }

      for (const eviction of collected.evictions) {
        await applyPrFeedbackOnce({
          projectId,
          repo,
          prNumber: eviction.prNumber,
          headSha: eviction.headSha,
          reason: eviction.reason,
          detail: eviction.detail,
          label: eviction.label,
          removeLabel: eviction.removeLabel,
          comment: eviction.comment,
          signal: scanController.signal,
        });
        await releaseTrainEngine.recordExternalRejection(
          projectId,
          {
            lotId: eviction.lotId,
            taskKey: `PR-${eviction.prNumber}`,
            prNumber: eviction.prNumber,
            reason: `${eviction.reason}: ${eviction.detail}`,
            atMs: now(),
          },
          repo,
        ).catch(() => undefined);
      }

      const statusBeforeEval = await releaseTrainEngine.getStatus(projectId).catch(() => null);
      let nextPendingCount = statusBeforeEval?.trains[0]?.collected ?? activeQueueCount;
      if (
        evaluateAfterScan &&
        (ingestedCount > 0 ||
          staleEvictedCount > 0 ||
          nextPendingCount > 0 ||
          collected.waitingOutdated.length > 0 ||
          existingWaitingCount > 0)
      ) {
        try {
          await releaseTrainEngine.evaluateRepo({ projectId, repo, activeRepoRuns: 0 });
        } catch {
          // Fail-safe: evaluation failure must not crash the PR scanner.
        }
        const statusAfterEval = await releaseTrainEngine.getStatus(projectId).catch(() => null);
        nextPendingCount = statusAfterEval?.trains[0]?.collected ?? nextPendingCount;
      }
      prLastScanState.set(projectId, {
        targetOid: localOid,
        scannedAtMs: now(),
        pendingCount: nextPendingCount,
        lastScanError: null,
      });

      return {
        projectId,
        repo,
        scannedPrCount: collected.scannedPrCount,
        ingestedCount,
        evictedCount: collected.evictions.length,
        staleEvictedCount,
        shortCircuited: false,
        rateLimited: false,
        timedOut: false,
        aborted: false,
        nextDelayMs: computeAdaptiveScanDelayMs({
          activeQueueCount: nextPendingCount,
          nowMs: now(),
          config: effective.prSource,
        }),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const prev = prLastScanState.get(projectId);
      prLastScanState.set(projectId, {
        targetOid: prev?.targetOid ?? localOid,
        scannedAtMs: now(),
        pendingCount: prev?.pendingCount ?? activeQueueCount,
        lastScanError: message,
      });
      const isRateLimit = PR_RATE_LIMIT_RE.test(message);
      if (isRateLimit) {
        const until = now() + RATE_LIMIT_BACKOFF_MS;
        prRateLimitedUntil.set(projectId, until);
        return {
          projectId,
          repo,
          scannedPrCount: 0,
          ingestedCount: 0,
          evictedCount: 0,
          staleEvictedCount: 0,
          shortCircuited: false,
          rateLimited: true,
          timedOut: false,
          aborted: false,
          nextDelayMs: computeAdaptiveScanDelayMs({
            activeQueueCount,
            rateLimitedUntilMs: until,
            nowMs: now(),
            config: effective.prSource,
          }),
          error: message,
        };
      }
      const isAborted = prScanAbortController.signal.aborted && !timedOut;
      return {
        projectId,
        repo,
        scannedPrCount: 0,
        ingestedCount: 0,
        evictedCount: 0,
        staleEvictedCount: 0,
        shortCircuited: false,
        rateLimited: false,
        timedOut,
        aborted: isAborted,
        nextDelayMs: computeAdaptiveScanDelayMs({
          activeQueueCount,
          nowMs: now(),
          config: effective.prSource,
        }),
        error: message,
      };
    } finally {
      clearTimeout(timeoutHandle);
      prScanAbortController.signal.removeEventListener("abort", onParentAbort);
    }
  }

  async function scanPrSourcesOnce(opts?: { projectId?: string; force?: boolean }): Promise<{
    results: PrSourceScanProjectOutcome[];
  }> {
    const rtStore = await store.getReleaseTrainConfig();
    const projectIds = opts?.projectId ? [opts.projectId] : Object.keys(rtStore.projects);
    const results: PrSourceScanProjectOutcome[] = [];
    for (const pid of projectIds) {
      const ownerCfg = rtStore.projects[pid];
      if (!ownerCfg) continue;
      const repo = await resolveKnownRepoForProject(pid);
      if (!repo) continue;
      const outcome = await scanSingleProjectPrSource(pid, repo, ownerCfg, Boolean(opts?.force));
      results.push(outcome);
    }
    return { results };
  }

  function stopPrSourceScanner(): void {
    if (!prScanAbortController.signal.aborted) {
      prScanAbortController.abort(new Error("Release train PR scanner stopped"));
    }
    for (const timer of prScanTimers.values()) {
      clearTimeout(timer);
    }
    prScanTimers.clear();
  }

  function startPrSourceScanner(): void {
    if (prScanAbortController.signal.aborted) return;
    const scheduleNext = (delayMs: number) => {
      if (prScanAbortController.signal.aborted) return;
      const existing = prScanTimers.get("__all__");
      if (existing) clearTimeout(existing);
      const timer = setTimeout(async () => {
        prScanTimers.delete("__all__");
        if (prScanAbortController.signal.aborted) return;
        const { results } = await scanPrSourcesOnce().catch(() => ({ results: [] as PrSourceScanProjectOutcome[] }));
        const nextDelay = results.length > 0
          ? Math.min(...results.map((r) => r.nextDelayMs))
          : 300_000;
        scheduleNext(Math.max(1_000, nextDelay));
      }, Math.max(1_000, delayMs));
      timer.unref?.();
      prScanTimers.set("__all__", timer);
    };
    scheduleNext(30_000);
  }

  function repoConfigToUiConfig(cfg: ReleaseTrainRepoConfig): TrainProjectConfigShape {
    return {
      mode: cfg.mode,
      executor: cfg.deliveryExecutor.kind,
      crew: cfg.deliveryExecutor.kind === "crew-member" ? cfg.deliveryExecutor.crew : "",
      memberAddress: cfg.deliveryExecutor.kind === "crew-member" ? cfg.deliveryExecutor.memberAddress : "",
      graphId: cfg.deliveryExecutor.kind === "graph-studio-flow" ? cfg.deliveryExecutor.graphId : "",
      modelOverride: cfg.deliveryExecutor.kind === "ephemeral-integrator-thread" ? (cfg.deliveryExecutor.modelOverride ?? "") : "",
      externalProgram: cfg.deliveryExecutor.kind === "external-command" ? cfg.deliveryExecutor.program : "",
      externalArgs: cfg.deliveryExecutor.kind === "external-command" ? cfg.deliveryExecutor.args.join("\n") : "",
      externalTimeoutMs: cfg.deliveryExecutor.kind === "external-command" ? cfg.deliveryExecutor.timeoutMs : 300_000,
      strategy: cfg.integrationStrategy,
      minLots: cfg.window.minLots,
      maxLots: cfg.window.maxLots,
      maxWaitMinutes: cfg.window.maxWaitMinutes,
      quiescenceSeconds: cfg.window.quiescenceSeconds,
      riskGlobs: cfg.risk.pathClassifiers.criticalPaths.join("\n"),
      attestation: cfg.risk.trustAttestedDisjoint,
      bisect: cfg.bisection.enabled,
      syncFfOnly: cfg.postReleaseLocalSync.enabled,
      blackouts: cfg.blackoutWindows
        .map((b) => `${b.id}:${b.appliesToClasses.join(",")}:${b.minutesUtc.map(([s, e]) => `${s}-${e}`).join(",")}`)
        .join("\n"),
      guards: cfg.preMergeGuards.map((g) => [g.id, g.program, ...g.args].join(" ")).join("\n"),
      verifyCommand: cfg.verifyCommand ? [cfg.verifyCommand.program, ...cfg.verifyCommand.args].join(" ") : "",
      prSourceEnabled: cfg.prSource.enabled,
      prSourceLabel: cfg.prSource.label,
      prSourceRequiredStatus: cfg.prSource.requiredStatus,
      prSourceRequiredStatusSources: (cfg.prSource.requiredStatusSources ?? []).join(", "),
      prSourcePostMergeNoticeDir: cfg.prSource.postMergeNoticeDir ?? "",
    };
  }

  function uiConfigToRepoConfig(ui: TrainProjectConfigShape, existing?: ReleaseTrainRepoConfig): ReleaseTrainRepoConfig {
    const base = existing ?? createDefaultRepoConfig();
    let deliveryExecutor: DeliveryExecutor;
    if (ui.executor === "crew-member") {
      deliveryExecutor = DeliveryExecutorSchema.parse({
        kind: "crew-member",
        crew: ui.crew.trim(),
        memberAddress: ui.memberAddress.trim(),
      });
    } else if (ui.executor === "graph-studio-flow") {
      deliveryExecutor = DeliveryExecutorSchema.parse({
        kind: "graph-studio-flow",
        graphId: ui.graphId.trim(),
      });
    } else if (ui.executor === "ephemeral-integrator-thread") {
      deliveryExecutor = DeliveryExecutorSchema.parse({
        kind: "ephemeral-integrator-thread",
        modelOverride: ui.modelOverride.trim() || null,
      });
    } else if (ui.executor === "external-command") {
      deliveryExecutor = DeliveryExecutorSchema.parse({
        kind: "external-command",
        program: ui.externalProgram.trim(),
        args: ui.externalArgs.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        timeoutMs: ui.externalTimeoutMs,
      });
    } else {
      deliveryExecutor = { kind: "deterministic-git" };
    }

    const criticalPaths = ui.riskGlobs.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const verifyTokens = ui.verifyCommand.trim() ? ui.verifyCommand.trim().split(/\s+/) : [];
    const verifyCommand = verifyTokens.length > 0
      ? CommandSpecSchema.parse({ program: verifyTokens[0], args: verifyTokens.slice(1) })
      : null;

    const existingGuards = new Map(base.preMergeGuards.map((g) => [g.id, g]));
    const preMergeGuards = ui.guards.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line, idx) => {
      const tokens = line.split(/\s+/);
      const id = tokens.length >= 2 ? tokens[0] : `guard-${idx + 1}`;
      const program = tokens.length >= 2 ? tokens[1] : tokens[0];
      const args = tokens.length >= 2 ? tokens.slice(2) : [];
      const prev = existingGuards.get(id);
      return PreMergeGuardSchema.parse({
        id,
        program,
        args,
        retryExitCodes: prev?.retryExitCodes ?? [],
        nonOverridableExitCodes: prev?.nonOverridableExitCodes ?? [],
        timeoutMs: prev?.timeoutMs ?? 60_000,
      });
    });

    const blackoutWindows = ui.blackouts.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [id, classesRaw, rangesRaw] = line.split(":");
      const appliesToClasses = (classesRaw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const minutesUtc = (rangesRaw ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((pair) => {
        const [start, end] = pair.split("-").map((n) => Number(n.trim()));
        return [start, end] as [number, number];
      });
      return BlackoutWindowSchema.parse({ id: (id ?? "").trim(), appliesToClasses, minutesUtc });
    });

    return ReleaseTrainRepoConfigSchema.parse({
      ...base,
      mode: ui.mode,
      deliveryExecutor,
      integrationStrategy: ui.strategy,
      postReleaseLocalSync: {
        ...base.postReleaseLocalSync,
        enabled: ui.syncFfOnly,
      },
      window: {
        ...base.window,
        minLots: ui.minLots,
        maxLots: ui.maxLots,
        maxWaitMinutes: ui.maxWaitMinutes,
        quiescenceSeconds: ui.quiescenceSeconds,
      },
      risk: {
        ...base.risk,
        trustAttestedDisjoint: ui.attestation,
        pathClassifiers: {
          ...base.risk.pathClassifiers,
          criticalPaths,
        },
      },
      bisection: {
        ...base.bisection,
        enabled: ui.bisect,
      },
      preMergeGuards,
      blackoutWindows,
      verifyCommand,
      prSource: {
        ...base.prSource,
        ...(ui.prSourceEnabled !== undefined ? { enabled: ui.prSourceEnabled } : {}),
        ...(ui.prSourceLabel !== undefined && ui.prSourceLabel.trim() ? { label: ui.prSourceLabel.trim() } : {}),
        ...(ui.prSourceRequiredStatus !== undefined && ui.prSourceRequiredStatus.trim()
          ? { requiredStatus: ui.prSourceRequiredStatus.trim() }
          : {}),
        ...(ui.prSourceRequiredStatusSources !== undefined
          ? {
              requiredStatusSources: ui.prSourceRequiredStatusSources.trim()
                ? ui.prSourceRequiredStatusSources
                    .split(/[\r\n,]+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                : undefined,
            }
          : {}),
        ...(ui.prSourcePostMergeNoticeDir !== undefined
          ? { postMergeNoticeDir: ui.prSourcePostMergeNoticeDir.trim() || null }
          : {}),
      },
    });
  }

  async function evaluateReleaseTrainByRepoKey(repoKey: string): Promise<void> {
    const status = await releaseTrainEngine.getStatus().catch(() => null);
    if (!status) return;
    const match = status.trains.find(
      (t) => t.repo && computeRepoTargetHash(t.repo, t.targetBranch) === repoKey,
    );
    if (!match || !match.repo) return;
    await releaseTrainEngine.evaluateRepo({
      projectId: match.projectId,
      repo: match.repo,
      activeRepoRuns: 0,
    }).catch(() => undefined);
  }

  function toTrainView(entry: ReleaseTrainStatusEntry): z.output<typeof trainViewSchema> {
    const scanState = prLastScanState.get(entry.projectId);
    return {
      projectId: entry.projectId,
      projectName: entry.projectName,
      mode: entry.mode,
      state: entry.state,
      collected: entry.collected,
      maxLots: entry.maxLots,
      paused: entry.paused,
      guards: entry.guards,
      localTruthMinutes: entry.localTruthMinutes,
      lots: entry.lots,
      ...(entry.lastRejection !== undefined ? { lastRejection: entry.lastRejection } : {}),
      ...(entry.lastNoticeError !== undefined ? { lastNoticeError: entry.lastNoticeError } : {}),
      ...(entry.guardWarning !== undefined ? { guardWarning: entry.guardWarning } : {}),
      ...(entry.statusSummary !== undefined ? { statusSummary: entry.statusSummary } : {}),
      ...(entry.waitingOutdatedPrs !== undefined ? { waitingOutdatedPrs: entry.waitingOutdatedPrs } : {}),
      ...(entry.pushActor !== undefined ? { pushActor: entry.pushActor } : {}),
      ...(entry.configSourceInfo !== undefined ? { configSourceInfo: entry.configSourceInfo } : {}),
      ...(scanState
        ? {
            lastScanError: scanState.lastScanError,
            lastScanAtMs: scanState.scannedAtMs,
          }
        : {}),
    };
  }

  function compactOverviewReleaseTrains(entries: readonly ReleaseTrainStatusEntry[]): z.output<typeof trainViewSchema>[] {
    let views = entries.filter((entry) => entry.mode !== "off").slice(0, 12).map((entry) => ({
      ...toTrainView(entry),
      lots: entry.lots.slice(0, 8),
    }));
    while (views.length > 0 && Buffer.byteLength(JSON.stringify(views), "utf8") >= MAX_OVERVIEW_RELEASE_TRAINS_BYTES) {
      const hasLots = views.some((v) => v.lots.length > 0);
      if (hasLots) {
        views = views.map((v) => ({ ...v, lots: v.lots.slice(0, Math.max(0, v.lots.length - 2)) }));
      } else {
        views = views.slice(0, views.length - 1);
      }
    }
    return views;
  }

  async function discoverReleaseTrainCapabilities(): Promise<z.output<typeof trainCapabilitiesSchema>> {
    const crewIntegrators = new Set<string>();
    const graphs = new Set<string>();
    try {
      const plugins = await probe.listPlugins().catch(() => []);
      const hasPlugin = (target: string) => plugins.some((p) => {
        const short = p.id.split("/").at(-1) ?? p.id;
        return short === target && p.enabled !== false && p.status !== "disabled" && p.status !== "not_installed";
      });

      const callPluginRpc = typeof probe.callPluginRpc === "function" ? probe.callPluginRpc.bind(probe) : null;
      if (hasPlugin("crew") && callPluginRpc) {
        const team = await store.getTeam().catch(() => null);
        const discovered = team ? (await discoveryList(team).catch(() => ({ projects: [] }))).projects : [];
        const projectIds = new Set<string>();
        for (const proj of discovered) {
          if (proj.bbProjectId) projectIds.add(proj.bbProjectId);
        }
        const cfg = await store.getReleaseTrainConfig().catch(() => null);
        if (cfg) {
          for (const pid of Object.keys(cfg.projects)) projectIds.add(pid);
        }
        await Promise.all([...projectIds].slice(0, 20).map(async (pid) => {
          try {
            const overview = await callPluginRpc<unknown>("crew", "projectOverview", { projectId: pid });
            for (const row of rows(overview, "crews")) {
              if (!row || typeof row !== "object") continue;
              const rec = row as Record<string, unknown>;
              const crewName = typeof rec.name === "string" ? rec.name.trim() : "";
              if (!crewName || rec.status === "stopped") continue;
              const members = Array.isArray(rec.members) ? rec.members : [];
              for (const m of members) {
                if (!m || typeof m !== "object") continue;
                const member = m as Record<string, unknown>;
                const key = typeof member.key === "string" ? member.key.trim() : "";
                const role = typeof member.role === "string" ? member.role.trim().toLowerCase() : "";
                if (key && (role === "integrator" || role === "integrador" || /integrat/i.test(key))) {
                  crewIntegrators.add(`${crewName}/${key}`);
                }
              }
            }
          } catch {
            // Fail-open per project
          }
        }));
      }

      if (hasPlugin("graph-studio")) {
        const listed = await listGraphStudioGraphs().catch(() => null);
        if (Array.isArray(listed)) {
          for (const entry of listed) {
            if (typeof entry === "string" && entry.trim()) {
              graphs.add(entry.trim());
            } else if (entry && typeof entry === "object") {
              const rec = entry as Record<string, unknown>;
              const id = typeof rec.id === "string" ? rec.id.trim()
                : typeof rec.graphId === "string" ? rec.graphId.trim()
                  : typeof rec.name === "string" ? rec.name.trim() : "";
              if (id) graphs.add(id);
            }
          }
        }
      }
    } catch {
      // Fail-open: standalone mode
    }
    const availableCrewIntegrators = [...crewIntegrators].sort();
    const availableGraphs = [...graphs].sort();
    return {
      mode: availableCrewIntegrators.length > 0 || availableGraphs.length > 0 ? "enhanced" : "standalone",
      availableCrewIntegrators,
      availableGraphs,
    };
  }

  async function buildReleaseTrainConfigResult(filterProjectId?: string): Promise<z.output<typeof releaseTrainConfigResultSchema>> {
    const [rtStore, capabilities, team, statusSummary] = await Promise.all([
      store.getReleaseTrainConfig(),
      discoverReleaseTrainCapabilities(),
      store.getTeam().catch(() => null),
      releaseTrainEngine.getStatus().catch(() => ({ trains: [] as ReleaseTrainStatusEntry[] })),
    ]);
    const discovered = team ? (await discoveryList(team).catch(() => ({ projects: [] }))).projects : [];
    const projectMap = new Map<string, { id: string; name: string; prefix?: string; repo?: string; config: ReleaseTrainRepoConfig }>();

    for (const disc of discovered) {
      const id = disc.bbProjectId ?? disc.prefix;
      if (!id) continue;
      if (disc.repo && !releaseTrainRepos.has(id)) {
        releaseTrainRepos.set(id, { repo: disc.repo, projectName: disc.name ?? id });
      }
      projectMap.set(id, {
        id,
        name: disc.name ?? id,
        prefix: disc.prefix || undefined,
        repo: disc.repo || releaseTrainRepos.get(id)?.repo || undefined,
        config: rtStore.projects[id] ?? createDefaultRepoConfig(),
      });
    }
    for (const train of statusSummary.trains) {
      if (train.repo && !releaseTrainRepos.has(train.projectId)) {
        releaseTrainRepos.set(train.projectId, { repo: train.repo, projectName: train.projectName });
      }
      const existing = projectMap.get(train.projectId);
      if (!existing) {
        projectMap.set(train.projectId, {
          id: train.projectId,
          name: train.projectName || train.projectId,
          repo: train.repo || releaseTrainRepos.get(train.projectId)?.repo || undefined,
          config: rtStore.projects[train.projectId] ?? createDefaultRepoConfig(),
        });
      } else if (!existing.repo && train.repo) {
        existing.repo = train.repo;
      }
    }
    for (const [id, cfg] of Object.entries(rtStore.projects)) {
      const existing = projectMap.get(id);
      projectMap.set(id, {
        id,
        name: existing?.name ?? releaseTrainRepos.get(id)?.projectName ?? id,
        prefix: existing?.prefix,
        repo: existing?.repo ?? releaseTrainRepos.get(id)?.repo,
        config: cfg,
      });
    }

    const projects = [...projectMap.values()]
      .filter((entry) => !filterProjectId || entry.id === filterProjectId)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        ...(entry.prefix ? { prefix: entry.prefix } : {}),
        ...(entry.repo ? { repo: entry.repo } : {}),
        config: repoConfigToUiConfig(entry.config),
      }));

    return {
      configRevision: rtStore.configRevision,
      projects,
      capabilities,
      rawProjects: rtStore.projects,
    };
  }

  async function resolveKnownRepoForProject(projectId: string, explicitRepo?: string): Promise<string | null> {
    if (explicitRepo?.trim()) return explicitRepo.trim();
    const cached = releaseTrainRepos.get(projectId)?.repo;
    if (cached) return cached;
    const status = await releaseTrainEngine.getStatus(projectId).catch(() => null);
    const fromStatus = status?.trains.find((t) => t.projectId === projectId && t.repo)?.repo;
    if (fromStatus) return fromStatus;
    const team = await store.getTeam().catch(() => null);
    if (team) {
      const discovered = (await discoveryList(team).catch(() => ({ projects: [] }))).projects;
      const match = discovered.find((p) => p.bbProjectId === projectId || p.prefix === projectId);
      if (match?.repo) return match.repo;
    }
    return null;
  }

  async function readManifestFileSafe(manifestPath: string): Promise<{ rawBytes: Buffer; parsed: Record<string, unknown> }> {
    const portable = manifestPath.replaceAll("\\", "/");
    if (/^(?:\.env(?:\.|$)|(?:id_rsa|id_ed25519)$)/i.test(basename(portable))
      || /\.(?:pem|key)$/i.test(portable)
      || portable === "/etc/shadow" || /^\/proc\/(?:[^/]+\/)+environ$/.test(portable)) {
      throw new Error("Refusing to read a sensitive manifest path.");
    }
    const target = await realpath(manifestPath);
    const info = await stat(target);
    if (!info.isFile()) throw new Error("Manifest path must be a regular file.");
    if (info.size > MAX_RELEASE_TRAIN_MANIFEST_BYTES) {
      throw new Error(`Manifest file exceeds maximum size (${MAX_RELEASE_TRAIN_MANIFEST_BYTES} bytes).`);
    }
    const rawBytes = await readFile(target);
    const decoded = JSON.parse(rawBytes.toString("utf8"));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new Error("Manifest JSON must be an object.");
    }
    return { rawBytes, parsed: decoded as Record<string, unknown> };
  }
  let purgedMappedOverrides = 0;
  let initialPurgeDone = false;
  let initialPurgePromise: Promise<number> | null = null;

  const saveTeam = (next: HarnessTeam) =>
    store.setTeam({ ...next, executionPolicy: withHostExecutionPolicy(next.executionPolicy) });

  async function purgeMappedRoleOverridesLocked(): Promise<number> {
    const stored = await store.getTeam();
    const mappedCount = Object.keys(stored.roleOverrides)
      .filter((role) => Object.hasOwn(ROLE_TO_CATALOG_PAPEL, role)).length;
    if (mappedCount > 0) {
      await saveTeam({ ...stored, roleOverrides: stripMappedRoleOverrides(stored.roleOverrides) });
      purgedMappedOverrides += mappedCount;
    }
    initialPurgeDone = true;
    return mappedCount;
  }

  function purgeMappedRoleOverrides(): Promise<number> {
    return mutate(purgeMappedRoleOverridesLocked);
  }

  function ensureStartupPurge(): Promise<number> {
    if (initialPurgeDone) return Promise.resolve(0);
    initialPurgePromise ??= purgeMappedRoleOverrides().catch(() => {
      initialPurgePromise = null;
      return 0;
    });
    return initialPurgePromise;
  }

  async function readTeamWithCatalog({ inMutation = false }: { inMutation?: boolean } = {}) {
    if (inMutation) {
      if (!initialPurgeDone) await purgeMappedRoleOverridesLocked();
    } else {
      await ensureStartupPurge();
    }
    const [storedTeam, catalogResult] = await Promise.all([
      store.getTeam(),
      readAndValidateRoleCatalog(roleCatalogPath),
    ]);
    const unmappedKvOverrides = stripMappedRoleOverrides(storedTeam.roleOverrides);
    const roleOverrides: Partial<Record<OverrideRole, string>> = catalogResult.ok
      ? { ...unmappedKvOverrides, ...catalogResult.overrides }
      : unmappedKvOverrides;
    return {
      team: { ...storedTeam, roleOverrides },
      catalog: catalogResult,
      unmappedKvOverrides,
    };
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

  async function loadRuntime() {
    const state = await probeOptionalIntegrations(probe, { listGraphStudioGraphs });
    const catalog = mergeDynamicModels(DEFAULT_MODELS, state.models);
    const liveIds = new Set(state.models.map(({ id }) => id));
    const liveModels = catalog.filter(({ id }) => liveIds.has(id));
    const liveCodingModels = liveModels.filter(isCodingCatalogModel);
    return {
      ...state, catalog, liveModels, liveCodingModels,
      assignmentModels: liveCodingModels.length > 0 ? liveCodingModels : catalog,
    };
  }
  const runtimeCache = createRuntimeCache<Awaited<ReturnType<typeof loadRuntime>>>({ ttlMs: runtimeTtlMs, now });
  let runtimeFailed = false;
  function runtime() {
    return runtimeCache.get(loadRuntime).then((value) => {
      runtimeFailed = false;
      return value;
    }, (error: unknown) => {
      runtimeFailed = true;
      throw error;
    });
  }

  // Active `onda-limitada` runs: the card and the scope of native question events share one 60 s read.
  const graphRunsCache = createRuntimeCache<ActiveGraphRunsSnapshot | null>({ ttlMs: GRAPH_RUNS_TTL_MS, now });
  const readGraphRuns = () => graphRunsCache.get(() => readActiveGraphRuns(probe));
  async function isWaveChildThread(threadId: string): Promise<boolean> {
    try {
      return (await readGraphRuns())?.childThreadIds.includes(threadId) === true;
    } catch {
      return false;
    }
  }
  let interactionEvents: "subscribed" | "polling" | "unavailable" = "unavailable";
  let interactionEventsDetail: string | undefined;
  let pendingQuestionPollTimeouts = 0;
  const setInteractionEventsState = (state: "subscribed" | "polling" | "unavailable", detail?: string) => {
    interactionEvents = state;
    interactionEventsDetail = detail;
  };

  // Archived or deleted threads: best-effort, cached, fail-open (unknown, unreadable or no reader = alive).
  const threadStates = new Map<string, { alive: boolean | null; expiresAt: number }>();
  const threadLookups = new Map<string, Promise<void>>();
  function lookupThread(threadId: string): Promise<void> {
    const known = threadStates.get(threadId);
    if (known && now() < known.expiresAt) return Promise.resolve();
    let lookup = threadLookups.get(threadId);
    if (!lookup) {
      lookup = Promise.resolve().then(() => monitorThreadAlive!(threadId)).catch(() => null).then((alive) => {
        threadStates.set(threadId, { alive, expiresAt: now() + THREAD_STATE_TTL_MS });
      }).finally(() => threadLookups.delete(threadId));
      threadLookups.set(threadId, lookup);
    }
    return lookup;
  }
  async function archivedThreadIds(ids: readonly string[], { lookup = true } = {}): Promise<Set<string>> {
    const unique = [...new Set(ids)].filter((id) => SafeThreadIdSchema.safeParse(id).success);
    if (!monitorThreadAlive || unique.length === 0) return new Set();
    if (lookup) {
      const queue = unique.filter((id) => {
        const known = threadStates.get(id);
        return !known || now() >= known.expiresAt;
      });
      const workers = Array.from({ length: Math.min(THREAD_FILTER_CONCURRENCY, queue.length) }, async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) await lookupThread(id);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(workers),
        new Promise<void>((done) => { timer = setTimeout(done, THREAD_FILTER_BUDGET_MS); }),
      ]);
      clearTimeout(timer);
    }
    return new Set(unique.filter((id) => {
      const known = threadStates.get(id);
      return known !== undefined && known.alive === false && now() < known.expiresAt;
    }));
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

  function buildExecutionPolicySources(team: HarnessTeam): Record<keyof typeof DEFAULT_EXECUTION_POLICY, "default" | "stored"> {
    const stored = new Set<string>(team.executionPolicyStoredKeys ?? []);
    return Object.fromEntries(
      executionPolicyFields.keyof().options.map((key) => [key, stored.has(key) ? "stored" : "default"]),
    ) as Record<keyof typeof DEFAULT_EXECUTION_POLICY, "default" | "stored">;
  }

  function teamState(team: HarnessTeam, catalog: typeof DEFAULT_MODELS, liveCodingModels: typeof DEFAULT_MODELS) {
    const templates = resolveTeamTemplates(catalog, liveCodingModels);
    const executionPolicy = withHostExecutionPolicy(team.executionPolicy);
    return {
      templates,
      state: {
        ...team,
        executionPolicy,
        dualReview: executionPolicy.dualReview,
        executionPolicySources: buildExecutionPolicySources(team),
        effectivePolicy: getEffectiveRolePolicy(catalog, team.activeTemplateId, availableOverrides(team, catalog), templates),
      },
    };
  }

  function updateExecutionPolicy(input: RpcInput<"team_set_execution_policy">) {
    return mutate(async () => {
      const team = await store.getTeam();
      const hostHome = homedir();
      const hostDeniedRoots = getHostGenericIntakeDeniedRoots(hostHome);
      const hostDefaultPolicy = getHostDefaultExecutionPolicy(hostHome);
      const currentPolicy = withHostExecutionPolicy(team.executionPolicy, hostHome);
      let normalizedInput = input;
      let extraDeniedRoots: readonly string[] = currentPolicy.genericIntakeDeniedRoots;
      if (!("reset" in input) && input.genericIntakeDeniedRoots !== undefined) {
        const canonicalDenied: string[] = [];
        for (const root of input.genericIntakeDeniedRoots) {
          const canonical = typeof root === "string" ? canonicalDeniedRoot(root) : null;
          if (!canonical) {
            throw new Error(`genericIntakeDeniedRoots: caminho inválido "${String(root)}" (exige caminho POSIX absoluto sem ".", ".." nem raiz do sistema)`);
          }
          if (!canonicalDenied.includes(canonical)) canonicalDenied.push(canonical);
        }
        // União com a lista negra base do anfitrião: nunca remove raízes base (a pasta negada não precisa de existir no disco).
        const mergedDenied = [...new Set([...hostDeniedRoots, ...canonicalDenied])];
        normalizedInput = { ...input, genericIntakeDeniedRoots: mergedDenied };
        extraDeniedRoots = mergedDenied;
      }
      if (!("reset" in input) && input.genericIntakeAllowedRoots !== undefined) {
        const canonicalRoots: string[] = [];
        for (const root of input.genericIntakeAllowedRoots) {
          const preCanon = normalizeGenericIntakeRootPath(root);
          if (!preCanon) {
            throw new Error(
              `genericIntakeAllowedRoots: caminho inválido "${root}" (exige caminho POSIX absoluto com pelo menos 2 segmentos, sem ".", ".." nem raiz do sistema)`,
            );
          }
          const resolved = resolve(preCanon);
          const canonical = normalizeGenericIntakeRootPath(resolved);
          if (!canonical) {
            throw new Error(
              `genericIntakeAllowedRoots: caminho canonizado inválido "${resolved}"`,
            );
          }
          if (isDeniedGenericIntakePath(canonical, extraDeniedRoots, hostHome)) {
            throw new Error(`genericIntakeAllowedRoots: a pasta "${canonical}" está coberta pela lista negra (genericIntakeDeniedRoots ou segmento secreto)`);
          }
          let isDir = false;
          try {
            isDir = nodeFs.existsSync(canonical) && nodeFs.statSync(canonical).isDirectory();
          } catch {
            isDir = false;
          }
          if (!isDir) {
            throw new Error(`genericIntakeAllowedRoots: a pasta "${canonical}" não existe no disco ou não é um directório`);
          }
          if (!canonicalRoots.includes(canonical)) {
            canonicalRoots.push(canonical);
          }
        }
        normalizedInput = { ...normalizedInput, genericIntakeAllowedRoots: canonicalRoots };
      }
      const executionPolicy = withHostExecutionPolicy(
        executionPolicySchema.parse(
          "reset" in normalizedInput ? hostDefaultPolicy : { ...currentPolicy, ...normalizedInput },
        ),
        hostHome,
      );
      const executionPolicyStoredKeys = "reset" in input
        ? []
        : [...new Set([
          ...(team.executionPolicyStoredKeys ?? []),
          ...Object.keys(input).filter((k): k is keyof typeof DEFAULT_EXECUTION_POLICY =>
            Object.hasOwn(DEFAULT_EXECUTION_POLICY, k) && (input as Record<string, unknown>)[k] !== undefined,
          ),
        ])];
      const saved = await saveTeam({ ...team, executionPolicy, executionPolicyStoredKeys });
      return {
        executionPolicy: withHostExecutionPolicy(saved.executionPolicy, hostHome),
        executionPolicySources: buildExecutionPolicySources(saved),
      };
    });
  }

  const DISCOVERY_TTL_MS = 30_000;
  let discoveryCache: { expiresAt: number; result: DiscoveredProjectsResult } | null = null;
  async function readDiscovered(refresh = false): Promise<DiscoveredProjectsResult> {
    if (!refresh && discoveryCache && now() < discoveryCache.expiresAt) return discoveryCache.result;
    try {
      const result = await listDiscoveredProjects();
      discoveryCache = { expiresAt: now() + DISCOVERY_TTL_MS, result };
      return result;
    } catch {
      // Fail-open: stored projects stay usable and the caller sees a warning.
      return { projects: [], warnings: ["Project auto-discovery failed; showing stored projects only."] };
    }
  }

  function discoveryViews(team: HarnessTeam, discovered: DiscoveredProject[]) {
    const stored = team.discoveryProjects ?? {};
    const byPrefix = new Map(discovered.map((project) => [project.prefix, project]));
    const prefixes = [...new Set([...byPrefix.keys(), ...Object.keys(stored)])].sort();
    return prefixes.map((prefix) => {
      const found = byPrefix.get(prefix);
      const saved = stored[prefix];
      return {
        prefix,
        name: found?.name ?? null,
        discovered: found !== undefined,
        stored: saved !== undefined,
        enabled: saved?.enabled ?? false,
        bbProjectId: saved?.bbProjectId ?? found?.bbProjectId ?? null,
        repo: saved?.repo ?? found?.repo ?? null,
        verifyCmdDefault: saved?.verifyCmdDefault ?? null,
        ...(saved?.note !== undefined ? { note: saved.note } : {}),
      };
    });
  }

  async function discoveryList(team: HarnessTeam, refresh = false) {
    const { projects, warnings } = await readDiscovered(refresh);
    return { projects: discoveryViews(team, projects), warnings, discovered: projects };
  }

  function cascadeContext(team: HarnessTeam, catalog: typeof DEFAULT_MODELS, liveCodingModels: typeof DEFAULT_MODELS) {
    const templates = resolveTeamTemplates(catalog, liveCodingModels);
    const template = templates.find(({ id }) => id === team.activeTemplateId) ?? templates[0];
    const { scheduling } = withSchedulingPolicy(template);
    return { template, scheduling };
  }

  /** Projects roleCatalog approval and per-role tier eligibility onto the catalog models. */
  function selectableModelsFor(catalog: typeof DEFAULT_MODELS, roleCatalog: RoleCatalogReadResult): CatalogModel[] {
    const eligibleCatalog = catalog.filter(
      (model) =>
        !isOrchestratorAliasModel(model.id)
        && !isOrchestratorAliasModel(model.model)
        && !isUnversionedAliasModel(model.model),
    );
    if (!roleCatalog.ok) {
      return eligibleCatalog.filter(
        (model) => !(model.dynamic === true && (!isCodingCatalogModel(model) || model.lab === "unknown")),
      );
    }
    return eligibleCatalog.flatMap((model) => {
      if (roleCatalog.listedModelIds.has(model.id)) {
        if (!roleCatalog.approvedModelIds.has(model.id)) return [];
        const elig = roleCatalog.modelEligibility.get(model.id);
        if (!elig) return [];
        const tiers = !elig.canExecute ? [] : (elig.tiers ?? model.tiers);
        const reviewerTiers = !elig.canReview ? [] : (elig.reviewerTiers ?? model.reviewerTiers);
        if (tiers.length === 0 && reviewerTiers.length === 0) return [];
        return [{ ...model, tiers: [...tiers], reviewerTiers: [...reviewerTiers] }];
      }
      if (model.dynamic === true && isCodingCatalogModel(model) && model.lab !== "unknown") {
        return [model];
      }
      return [];
    });
  }

  /**
   * Route selection uses the tiers projected by the role catalog (a model that lost the executor role keeps no executor
   * tiers) and drops every model the catalog lists but does not approve for any role (disabled, unclassified,
   * orchestrator alias). Live models the catalog does not list keep their behaviour while the team has no stored
   * cascade; with a stored cascade, IDs absent from a valid catalog are excluded so a stored ON entry never revives them.
   */
  function approvedAssignmentModels(
    models: typeof DEFAULT_MODELS,
    roleCatalog: RoleCatalogReadResult,
    team?: Pick<HarnessTeam, "cascades">,
  ): typeof DEFAULT_MODELS {
    const nonOrchestrator = models.filter(
      (model) => !isOrchestratorAliasModel(model.id) && !isOrchestratorAliasModel(model.model),
    ) as typeof DEFAULT_MODELS;
    if (!roleCatalog.ok) return nonOrchestrator;
    const projected = new Map(selectableModelsFor(nonOrchestrator, roleCatalog).map((model) => [model.id, model]));
    const storedCascades = team?.cascades !== undefined;
    return nonOrchestrator.flatMap((model) => {
      const selectable = projected.get(model.id);
      if (selectable) return [selectable as (typeof DEFAULT_MODELS)[number]];
      return !storedCascades && !roleCatalog.listedModelIds.has(model.id) ? [model] : [];
    });
  }

  /** Discovered (dynamic) models only seed a cascade when the role catalog approves them; bundled models always do. */
  function seedModels(catalog: readonly CatalogModel[], roleCatalog: RoleCatalogReadResult) {
    const approved = roleCatalog.ok ? roleCatalog.approvedModelIds : new Set<string>();
    return catalog.filter((model) => !model.dynamic || approved.has(model.id));
  }

  /** Shared filtered seed generation across team_get, first setCascade write and resetCascades. */
  function buildSeedCascades(
    team: HarnessTeam,
    catalog: typeof DEFAULT_MODELS,
    liveCodingModels: typeof DEFAULT_MODELS,
    roleCatalog: RoleCatalogReadResult,
  ): Cascades {
    const selectable = selectableModelsFor(catalog, roleCatalog);
    const pool = seedModels(selectable, roleCatalog);
    const eligibleWorkers = new Set(pool.filter((m) => m.tiers.length > 0).map((m) => m.id));
    const eligibleReviewers = new Set(pool.filter((m) => m.reviewerTiers.length > 0).map((m) => m.id));
    const { template, scheduling } = cascadeContext(team, catalog, liveCodingModels);
    const filteredScheduling = {
      ...scheduling,
      executorReserveOnly: scheduling.executorReserveOnly.filter((id) => eligibleWorkers.has(id)),
    };
    const rawSeed = seedCascades(template, pool, filteredScheduling);
    return {
      workerCascade: rawSeed.workerCascade.filter(({ modelId }) => eligibleWorkers.has(modelId)),
      reserveCascade: rawSeed.reserveCascade.filter(({ modelId }) => eligibleWorkers.has(modelId)),
      reviewerCascade: rawSeed.reviewerCascade.filter(({ modelId }) => eligibleReviewers.has(modelId)),
    };
  }

  /** Strict ON/OFF cascades + dualReview from the team, forwarded to assignWave (plan_assign and dispatch_prepare). */
  function teamSelectionPolicy(team: HarnessTeam): { cascades?: Cascades; dualReview: boolean } {
    if (team.cascadesInvalid !== undefined) throw new Error("owner_cascades_invalid: stored cascades are invalid; reset them first");
    return { ...(team.cascades ? { cascades: team.cascades } : {}), dualReview: team.executionPolicy.dualReview };
  }

  /** Shared role-eligibility check across setCascade and team_set_override. */
  function createCascadeEligibilityCheck(
    catalog: readonly CatalogModel[],
    roleCatalog: RoleCatalogReadResult,
  ): (list: CascadeList, modelId: string) => string | null {
    const known = new Map(catalog.map((model) => [model.id, model]));
    const selectableById = new Map(selectableModelsFor(catalog, roleCatalog).map((model) => [model.id, model]));
    // Same eligibility used when selecting the route: known, not an orchestrator alias, executable in the role
    // catalog and with tiers for the list's role.
    return (list: CascadeList, modelId: string): string | null => {
      const knownModel = known.get(modelId);
      if (
        !knownModel
        || isOrchestratorAliasModel(modelId)
        || isOrchestratorAliasModel(knownModel.model)
        || isUnversionedAliasModel(knownModel.model)
      ) {
        return `Unknown model: ${modelId}`;
      }
      const eligibleModel = selectableById.get(modelId);
      if (!eligibleModel) {
        return roleCatalog.ok
          ? `Model is not executable in role catalog: ${modelId}`
          : `Model is not eligible for ${list}: ${modelId}`;
      }
      const eligibleForList = isConfigurableRoleCascade(list) || (requiresReviewTiers(list) ? eligibleModel.reviewerTiers.length > 0 : eligibleModel.tiers.length > 0);
      return eligibleForList ? null : `Model is not eligible for ${list}: ${modelId}`;
    };
  }

  function setCascade(input: z.infer<typeof rpcContract.team_set_cascade.input>) {
    return mutate(async () => {
      const { catalog, liveCodingModels } = await runtime();
      const team = await store.getTeam();
      const { catalog: roleCatalog } = await readTeamWithCatalog({ inMutation: true });
      // Only ON entries (and newly added entries) must satisfy eligibility; already-stored OFF entries may stay or go.
      const ineligibleReason = createCascadeEligibilityCheck(catalog, roleCatalog);
      if (input.expectedRevision !== undefined && input.expectedRevision !== team.cascadeRevision) {
        throw new Error("Cascade revision changed");
      }
      if (team.cascadesInvalid !== undefined) throw new Error("Stored cascades are invalid; reset them first");
      const base = team.cascades ?? buildSeedCascades(team, catalog, liveCodingModels, roleCatalog);
      const knownCatalogIds = new Set(catalog.map(({ id }) => id));
      if (input.list === "reviewerSubstitutes") {
        const primaryIds = new Set(resolveCascadeEntries(base.reviewerCascade, knownCatalogIds).map(({ modelId }) => modelId));
        const overlap = resolveCascadeEntries(input.entries, knownCatalogIds).find(({ modelId }) => primaryIds.has(modelId));
        if (overlap) {
          throw new Error(`O modelo ${overlap.modelId} já está na cascata do revisor. Retire-o dessa lista antes de o marcar como substituto.`);
        }
      }
      const opposite = CASCADE_ALTERNATIVES[input.list];
      const addedIds = new Set(input.entries.map(({ modelId }) => modelId));
      // New entries must always be eligible, even OFF; only entries already stored may be kept OFF while stale.
      const stored = new Set(CASCADE_LISTS.flatMap((list) => (base[list] ?? []).map(({ modelId }) => modelId)));
      for (const { modelId, enabled } of input.entries) {
        if (enabled || stored.has(modelId)) continue;
        const reason = ineligibleReason(input.list, modelId);
        if (reason !== null) throw new Error(reason);
      }
      const cascades = cascadesSchema.parse({
        ...base,
        [input.list]: input.entries,
        ...(opposite ? { [opposite]: (base[opposite] ?? []).filter(({ modelId }) => !addedIds.has(modelId)) } : {}),
      });
      // Reject ineligible ON entries in the list being written.
      for (const { modelId, enabled } of input.entries) {
        if (!enabled) continue;
        const reason = ineligibleReason(input.list, modelId);
        if (reason !== null) throw new Error(`${reason} (turn it off or remove it first)`);
      }
      // Fail-closed validation of per-position reasoningEffort and serviceTier against known model capabilities.
      const catalogById = new Map(catalog.map((model) => [model.id, model]));
      for (const entry of input.entries) {
        const model = catalogById.get(entry.modelId);
        if (!model) continue;
        if (entry.reasoningEffort && entry.reasoningEffort !== "auto" && model.supportedReasoningEfforts !== undefined) {
          if (!model.supportedReasoningEfforts.includes(entry.reasoningEffort)) {
            throw new Error(
              `Unsupported reasoningEffort "${entry.reasoningEffort}" for ${entry.modelId}; supported: ${model.supportedReasoningEfforts.join(", ") || "none"}`,
            );
          }
        }
        // A disabled position may still carry a stale "fast" so the owner can switch it off; it is never accepted as an active choice.
        // An unchanged stale ON fast already stored for the same position (same list, same model) is kept as-is,
        // so two stale positions never deadlock each other's correction; new or reactivated ones are still rejected.
        const unchangedStale = (base[input.list] ?? []).some((prev) =>
          prev.modelId === entry.modelId && prev.enabled && prev.serviceTier === "fast");
        if (entry.enabled && entry.serviceTier === "fast" && !unchangedStale) {
          // BBP-120: absent capabilities are not confirmation; new or reactivated fast needs explicit catalog support.
          if (!model.supportedServiceTiers?.includes("fast")) {
            throw new Error(
              `Unsupported serviceTier "fast" for ${entry.modelId}; supported: ${model.supportedServiceTiers?.join(", ") || "none"}`,
            );
          }
        }
      }
      // Normalise stale entries in other lists except when saving substitutes, which edits only its own list.
      const resulting = cascadesSchema.parse(Object.fromEntries(CASCADE_LISTS.flatMap((list) => {
        const savedEntries = cascades[list] ?? [];
        const entries = list === input.list || input.list === "reviewerSubstitutes" ? savedEntries : resolveCascadeEntries(savedEntries, knownCatalogIds).map((entry) =>
          entry.enabled && ineligibleReason(list, entry.modelId) !== null ? { ...entry, enabled: false } : entry);
        return keepCascadeList(list, entries) ? [[list, entries]] : [];
      })));
      const saved = await saveTeam({ ...team, cascades: resulting });
      return { cascades: saved.cascades!, cascadeRevision: saved.cascadeRevision, cascadeSource: "stored" as const };
    });
  }

  function resetCascades() {
    return mutate(async () => {
      const { catalog, liveCodingModels } = await runtime();
      const team = await store.getTeam();
      const { cascades: _dropped, cascadesInvalid: _invalid, ...rest } = team;
      const saved = await saveTeam(rest);
      const { catalog: roleCatalog } = await readTeamWithCatalog({ inMutation: true });
      return {
        cascades: buildSeedCascades(saved, catalog, liveCodingModels, roleCatalog),
        cascadeRevision: saved.cascadeRevision,
        cascadeSource: "seed" as const,
      };
    });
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

  // Context Monitor without archived/deleted threads. Called inside `mutate` with `prune: false`: no BB lookups, no nested write.
  async function loadWatchdog({ prune }: { prune: boolean }) {
    const [config, stored] = await Promise.all([store.getWatchdogConfig(), store.getWatchdogSnapshots()]);
    const dead = await archivedThreadIds(stored.map(({ threadId }) => threadId), { lookup: prune });
    const snapshots = dead.size === 0 ? stored : stored.filter(({ threadId }) => !dead.has(threadId));
    if (prune && dead.size > 0) {
      await mutate(async () => {
        const current = await store.getWatchdogSnapshots();
        const kept = current.filter(({ threadId }) => !dead.has(threadId));
        if (kept.length !== current.length) await store.setWatchdogSnapshots(kept);
      }).catch(() => undefined);
    }
    return { config, snapshots, summary: summarizeWatchdog(snapshots, config), dead };
  }
  async function watchdogStateForStore() {
    const { config, snapshots, summary } = await loadWatchdog({ prune: true });
    return { config, snapshots, summary };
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

  function withConfirmedUnits(receipt: DispatchReceipt, threads: ReadonlyMap<string, string>): DispatchReceipt {
    return {
      ...receipt, executed: true,
      units: receipt.units.map((unit) => {
        const spawnedThreadId = threads.get(unit.id);
        return spawnedThreadId ? { ...unit, spawnedThreadId } : unit;
      }),
    };
  }

  const isoNow = () => new Date(now()).toISOString();

  async function saveIdempotencyRecord(record: DispatchIdempotencyRecord) {
    return store.upsertDispatchIdempotencyRecord(record);
  }

  async function enqueuePendingTaskVisit(visit: PendingTaskVisit) {
    await mutate(async () => {
      const existing = await store.getPendingTaskVisits(visit.taskKey);
      if (existing.some((entry) => entry.visitKey === visit.visitKey)) return;
      await store.setPendingTaskVisits(visit.taskKey, [...existing, visit]);
    });
  }

  async function resolvePendingTaskVisit(entry: PendingTaskVisit) {
    if (!entry.confirmationKey) return { visit: entry, waiting: false };
    const record = await store.getDispatchIdempotencyRecord(entry.confirmationKey);
    const unit = record?.units[entry.unitId];
    const visit = unit?.taskVisit?.visitKey === entry.visitKey ? unit.taskVisit : undefined;
    return { visit, waiting: !visit && unit?.status === "uncertain" };
  }

  async function syncPendingTaskVisits(
    taskKey: string | null | undefined,
    prefetchedComments?: Array<{ body?: string | null }> | null,
  ): Promise<{ synced: number; remaining: number; comments: Array<{ body?: string | null }> | null }> {
    if (!taskRoundStore || !taskKey) {
      return { synced: 0, remaining: 0, comments: prefetchedComments ?? null };
    }
    const pendingVisits = await store.getPendingTaskVisits(taskKey);
    const baseComments = prefetchedComments !== undefined
      ? prefetchedComments
      : await taskRoundStore.readComments(taskKey).catch(() => null);
    if (pendingVisits.length === 0) {
      return { synced: 0, remaining: 0, comments: baseComments };
    }
    if (!Array.isArray(baseComments)) {
      return { synced: 0, remaining: pendingVisits.length, comments: null };
    }
    const liveComments = [...baseComments];
    const remaining: PendingTaskVisit[] = [];
    let synced = 0;
    let failed = false;
    for (const entry of pendingVisits) {
      const { visit, waiting } = await resolvePendingTaskVisit(entry);
      if (!visit) {
        if (waiting) remaining.push(entry);
        continue;
      }
      const existing = parseTaskRoundRecords(liveComments, visit.service)
        .filter((record) => record.unitId === visit.unitId && (record.phase === undefined || record.phase === "executed"));
      if (existing.some((record) => record.visitKey === visit.visitKey)) {
        synced += 1;
        continue;
      }
      if (failed) {
        remaining.push(entry);
        continue;
      }
      const currentMax = existing.reduce((max, record) => Math.max(max, record.roundsUsed), 0);
      const effectiveRoundsUsed = Math.min(
        visit.maxBusinessVisits,
        Math.max(visit.roundsUsed, currentMax + 1),
      );
      const body = `${ROUND_MARKER}${JSON.stringify({
        service: visit.service,
        unitId: visit.unitId,
        visitKey: visit.visitKey,
        phase: "executed",
        roundsUsed: effectiveRoundsUsed,
      })}`;
      try {
        await taskRoundStore.addComment(taskKey, body);
        liveComments.push({ body });
        synced += 1;
      } catch {
        failed = true;
        remaining.push(entry);
      }
    }
    if (remaining.length !== pendingVisits.length) {
      await mutate(() => store.setPendingTaskVisits(taskKey, remaining));
    }
    return { synced, remaining: remaining.length, comments: liveComments };
  }

  function receiptMatchesManifestStructure(receipt: DispatchReceipt, manifest: DispatchManifest): boolean {
    const normalizedTask = manifest.taskKey?.trim().toLowerCase() ?? null;
    if ((receipt.taskKey?.trim().toLowerCase() ?? null) !== normalizedTask) return false;
    if (receipt.mode !== manifest.mode || receipt.operationKind !== manifest.operationKind) return false;
    if (receipt.units.length !== manifest.units.length) return false;
    const receiptUnits = new Map(receipt.units.map((unit) => [unit.id, unit]));
    for (const unit of manifest.units) {
      const candidate = receiptUnits.get(unit.id);
      if (!candidate) return false;
      if (candidate.kind !== unit.kind || candidate.title !== unit.title || candidate.tier !== unit.tier || candidate.domain !== unit.domain) {
        return false;
      }
      if (candidate.requiresBlindReview !== (unit.kind === "code")) return false;
      const expectedPaths = [...unit.ownedPaths].sort();
      const candidatePaths = [...candidate.ownedPaths].sort();
      if (expectedPaths.length !== candidatePaths.length || expectedPaths.some((p, i) => p !== candidatePaths[i])) {
        return false;
      }
      const expectedWs = resolveUnitWorkspace(unit, manifest.baseBranch);
      if (candidate.workspaceMode !== expectedWs.mode || candidate.workspaceTarget !== expectedWs.target) {
        return false;
      }
    }
    return true;
  }

  function reasoningForLegacyUnit(
    tier: DispatchReceipt["units"][number]["tier"],
    profile: DispatchReceipt["profile"],
  ) {
    if (tier === "T3") return profile === "quality" ? "xhigh" as const : "high" as const;
    if (tier === "T2") return profile === "quality" ? "high" as const : "medium" as const;
    return profile === "economy" ? "low" as const : "medium" as const;
  }

  function legacyReceiptMatchesCryptographically(
    receipt: DispatchReceipt,
    manifest: DispatchManifest,
    promptFileContents: Readonly<Record<string, Buffer>>,
    requestThreadId: string | undefined,
  ): "verified" | "path-only" | "none" {
    const manifestUnitsById = new Map(manifest.units.map((unit) => [unit.id, unit]));
    const projectIds = [...new Set([manifest.projectId ?? null, null])];
    const parentThreadIds = [...new Set([requestThreadId ?? null, null])];
    const coordinatorVariants: Array<NonNullable<DispatchManifest["coordinator"]> | undefined> = [undefined];
    if (manifest.coordinator?.enabled) coordinatorVariants.push(manifest.coordinator);
    if (receipt.coordinatorThreadId) {
      coordinatorVariants.push({ enabled: true });
      coordinatorVariants.push({ enabled: true, threadId: receipt.coordinatorThreadId });
    }

    const legacyPromptHashes = receipt.units.map((ru) => {
      const mu = manifestUnitsById.get(ru.id)!;
      return createHash("sha256").update(JSON.stringify([mu.prompt?.trim() ?? "", mu.promptFile?.trim() ?? ""])).digest("hex");
    });
    const contentPromptHashes = receipt.units.map((ru) => {
      const mu = manifestUnitsById.get(ru.id)!;
      const file = mu.promptFile?.trim() ?? "";
      const bytes = file ? promptFileContents[file] : undefined;
      const parts = bytes
        ? [mu.prompt?.trim() ?? "", file, createHash("sha256").update(bytes).digest("hex")]
        : [mu.prompt?.trim() ?? "", file];
      return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    });
    const hasFilePrompt = manifest.units.some((unit) => Boolean(unit.promptFile));
    const promptHashVariants = [
      { hashes: contentPromptHashes, result: "verified" as const },
      ...(hasFilePrompt ? [{ hashes: legacyPromptHashes, result: "path-only" as const }] : []),
    ];

    for (const scopeProjectId of projectIds) {
      const units: DispatchReceiptPayload["units"] = [];
      let validModelIds = true;
      for (const ru of receipt.units) {
        const mu = manifestUnitsById.get(ru.id)!;
        const slash = ru.authorModelId.indexOf("/");
        if (slash <= 0 || slash >= ru.authorModelId.length - 1) {
          validModelIds = false;
          break;
        }
        const defaultProjectId = ru.workspaceMode === "personal-workspace" ? undefined : (scopeProjectId ?? undefined);
        const unitProjectId = mu.projectId ?? defaultProjectId;
        units.push({
          id: ru.id,
          title: ru.title,
          kind: ru.kind,
          tier: ru.tier,
          domain: ru.domain,
          ownedPaths: [...ru.ownedPaths],
          verifyCmd: mu.verifyCmd,
          workspaceMode: ru.workspaceMode,
          workspaceTarget: ru.workspaceTarget,
          ...(unitProjectId !== defaultProjectId ? { projectId: unitProjectId } : {}),
          provider: ru.authorModelId.slice(0, slash),
          model: ru.authorModelId.slice(slash + 1),
          lab: ru.authorLab,
          reasoningLevel: reasoningForLegacyUnit(ru.tier, receipt.profile),
          requiresBlindReview: ru.requiresBlindReview,
          skillNames: [...ru.injectedSkills],
        });
      }
      if (!validModelIds) continue;
      for (const parentThreadId of parentThreadIds) {
        for (const coordinator of coordinatorVariants) {
          for (const { hashes: promptHashes, result } of promptHashVariants) {
            const candidateHash = computeDispatchReceiptHash({
              mode: receipt.mode,
              operationKind: receipt.operationKind,
              taskKey: receipt.taskKey,
              profile: receipt.profile,
              excludedProviders: receipt.excludedProviders,
              units,
              executionScope: {
                parentThreadId,
                projectId: scopeProjectId,
                ...(coordinator ? { coordinator } : {}),
                promptHashes,
              },
            });
            if (candidateHash === receipt.receiptHash) return result;
          }
        }
      }
    }
    return "none";
  }

  async function findMatchingLegacyReceipt(
    manifest: DispatchManifest,
    existingReceipts: readonly DispatchReceipt[],
    promptFileContents: Readonly<Record<string, Buffer>>,
    requestThreadId: string | undefined,
    probeThread: typeof checkThreadAlive,
  ) {
    for (let i = existingReceipts.length - 1; i >= 0; i--) {
      const receipt = existingReceipts[i];
      const hasSpawned = receipt.executed || receipt.coordinatorThreadId !== null ||
        receipt.units.some((u) => u.spawnedThreadId !== null);
      if (!hasSpawned) continue;
      if (!receiptMatchesManifestStructure(receipt, manifest)) continue;
      // Only reconcile genuine pre-upgrade receipts that have no idempotency record bound to them.
      if (await store.getDispatchIdempotencyRecordByReceiptId(receipt.id)) continue;
      // Do not treat an already-superseded rework/churn receipt as an active replay target.
      if (receipt.units.some((u) => u.reviewVerdict === "REWORK" || u.reviewVerdict === "CHURN")) continue;
      const identity = legacyReceiptMatchesCryptographically(receipt, manifest, promptFileContents, requestThreadId);
      if (identity === "none") continue;
      const threadIds = [...receipt.units.map((unit) => unit.spawnedThreadId), receipt.coordinatorThreadId];
      let anyLive = false;
      for (const threadId of threadIds) {
        if (!threadId) continue;
        const alive = await probeThread(threadId, receipt);
        if (alive === null) return { blockedBy: "thread-probe-unavailable" as const };
        anyLive ||= alive;
      }
      if (anyLive) {
        return identity === "path-only"
          ? { blockedBy: "legacy-reconciliation" as const, receiptId: receipt.id }
          : { receipt };
      }
    }
    return undefined;
  }

  function isUncertainWithinWindow(updatedAt: string | null | undefined): boolean {
    if (!updatedAt) return false;
    const timestamp = Date.parse(updatedAt);
    return Number.isFinite(timestamp) && (now() - timestamp) < UNCERTAIN_DISPATCH_WINDOW_MS;
  }

  async function checkThreadAlive(threadId: string, receipt?: DispatchReceipt): Promise<boolean | null> {
    if (isThreadAlive) return isThreadAlive(threadId).catch(() => null);
    return !(receipt?.archivedThreadIds?.includes(threadId));
  }

  async function buildPortableBundledCatalog(
    targetPluginDir: string,
    bbProjectId = "portable-package",
    environmentId = "portable-package",
  ): Promise<{ catalog: SkillCatalogV1; publicSkills: PublicSkillEntry[] }> {
    const entries = await Promise.all(
      BUNDLED_PACKAGE_SKILLS.map(async (slug) => {
        const filePath = join(targetPluginDir, "skills", slug, "SKILL.md");
        let sha256: string;
        try {
          const bytes = await readFile(filePath);
          sha256 = createHash("sha256").update(bytes).digest("hex");
        } catch {
          sha256 = createHash("sha256").update(`portable-bundled-skill:${slug}`, "utf8").digest("hex");
        }
        return {
          catalogEntry: {
            id: slug,
            name: slug,
            scope: "plugin",
            providers: [] as string[],
            path: filePath,
            sha256,
          },
          publicEntry: {
            id: slug,
            name: slug,
            description: null,
            scope: "plugin",
            providers: [] as string[],
            pluginId: "harness-workflow",
            sha256,
          },
        };
      }),
    );
    return {
      catalog: {
        bbProjectId,
        environmentId,
        skills: entries.map((e) => e.catalogEntry),
      },
      publicSkills: entries.map((e) => e.publicEntry),
    };
  }

  function profileStoreToSkillPolicy(profileStore: ProfileStoreV1): SkillPolicyV1 {
    const roleNames = ["worker", "reviewer", "integrator", "planner"] as const;
    const roles = Object.fromEntries(
      roleNames.map((role) => {
        const defaults = DEFAULT_SKILL_POLICY_V1.roles[role];
        const configured = profileStore.roles[role];
        return [
          role,
          {
            always: configured.length > 0 ? [...configured] : [...defaults.always],
            onBug: [...defaults.onBug],
            onT3: [...defaults.onT3],
          },
        ];
      }),
    ) as SkillPolicyV1["roles"];
    const projects: SkillPolicyV1["projects"] = {};
    for (const [projectId, profile] of Object.entries(profileStore.projects)) {
      projects[projectId] = {
        skills: {
          always: [...profile.skills.always],
          byDomain: Object.fromEntries(
            Object.entries(profile.skills.byDomain).map(([domain, refs]) => [domain, [...refs]]),
          ),
        },
        ...(profile.devServer ? { devServer: profile.devServer } : {}),
      };
    }
    return SkillPolicyV1Schema.parse({
      version: profileStore.version,
      revision: profileStore.revision,
      roles,
      projects,
    });
  }

  type DispatchSkillContext = {
    configured: boolean;
    projectProfiles?: ProfileStoreV1;
    skillCatalogByProject?: Record<string, DispatchSkillCatalogSnapshot>;
  };

  async function loadDispatchSkillContext(
    manifest: DispatchManifest,
    options: {
      pluginDir?: string;
      environmentId?: string;
      environmentByProject?: Readonly<Record<string, string>>;
    },
  ): Promise<DispatchSkillContext> {
    const profiles = await store.readProfiles();
    const hasExplicitEnv = Boolean(
      options.environmentId || (options.environmentByProject && Object.keys(options.environmentByProject).length > 0),
    );
    const hasPersistedProfiles = profiles.revision > 0;
    if (!hasExplicitEnv && !hasPersistedProfiles) {
      return { configured: false };
    }
    const targetPluginDir = options.pluginDir ?? pluginDir;
    const skillCatalogByProject: Record<string, DispatchSkillCatalogSnapshot> = {};
    if (hasExplicitEnv) {
      const projectIds = new Set<string>();
      for (const unit of manifest.units) {
        const pid = (unit.projectId ?? manifest.projectId)?.trim();
        if (pid) projectIds.add(pid);
      }
      await Promise.all(
        [...projectIds].map(async (pid) => {
          const envId = options.environmentByProject?.[pid] ?? options.environmentId;
          if (!envId) return;
          skillCatalogByProject[pid] = await loadSkillCatalog({
            bbProjectId: pid,
            environmentId: envId,
            runBbJson: bbJsonRunner,
            fs: skillCatalogFs,
            localHostId,
            homeDir: skillCatalogHomeDir,
            pluginDir: targetPluginDir,
            authorizedRoots: skillCatalogAuthorizedRoots,
          });
        }),
      );
    }
    return {
      configured: true,
      projectProfiles: profiles,
      ...(Object.keys(skillCatalogByProject).length > 0 ? { skillCatalogByProject } : {}),
    };
  }

  async function prepare(
    input: RpcInput<"dispatch_prepare">,
    {
      auditDryStreak = true,
      promptFileContents,
      resumeReceiptId,
      confirmedLiveByUnitId,
      activeUncertainByUnitId,
      liveCoordinatorThreadId,
      deadCoordinatorThreadId,
      admittedRecordPriorVisits,
      prefetchedTaskComments,
      currentIdempotencyKey,
      skillContext: preloadedSkillContext,
    }: {
      auditDryStreak?: boolean;
      promptFileContents?: Record<string, Buffer>;
      resumeReceiptId?: string;
      confirmedLiveByUnitId?: ReadonlyMap<string, string>;
      activeUncertainByUnitId?: ReadonlyMap<string, string>;
      liveCoordinatorThreadId?: string | null;
      deadCoordinatorThreadId?: string | null;
      admittedRecordPriorVisits?: Readonly<Record<string, number>>;
      prefetchedTaskComments?: Array<{ body?: string | null }> | null;
      currentIdempotencyKey?: string;
      skillContext?: DispatchSkillContext;
    } = {},
  ) {
    const { manifest, pluginDir: skillsDir, cwd: requestCwd, environmentId, environmentByProject, ...metrics } = dispatchInput.parse(input);
    const resolvedPromptContents = promptFileContents ?? await loadPromptFileContents(manifest, promptRoots, requestCwd);
    const resolvedSkillContext = preloadedSkillContext ?? await loadDispatchSkillContext(manifest, {
      pluginDir: skillsDir,
      environmentId,
      environmentByProject,
    });
    const taskComments = prefetchedTaskComments !== undefined
      ? prefetchedTaskComments
      : (taskRoundStore && manifest.taskKey
          ? await taskRoundStore.readComments(manifest.taskKey).catch(() => null)
          : null);
    const unitProjectIds = new Map(
      manifest.units.flatMap((unit) => unit.projectId ? [[unit.id, unit.projectId] as const] : []),
    );
    const [{ assignmentModels: allModels, capacity, catalog, liveCodingModels }, { team, catalog: roleCatalog }] = await Promise.all([runtime(), readTeamWithCatalog()]);
    if (!roleCatalog.ok) throw catalogUnavailableError(roleCatalog.status);
    const models = approvedAssignmentModels(allModels, roleCatalog, team);
    return mutate(async () => {
      const [config, receipts, idempRecords, pendingEntries] = await Promise.all([
        store.getWatchdogConfig(),
        store.getDispatchReceipts(),
        store.getDispatchIdempotencyRecords(),
        manifest.taskKey ? store.getPendingTaskVisits(manifest.taskKey) : Promise.resolve([]),
      ]);
      const pendingVisits = (await Promise.all(pendingEntries.map(resolvePendingTaskVisit)))
        .flatMap(({ visit }) => visit ? [visit] : []);
      if (manifest.operationKind === "new-wave") {
        const legacyPolicy = await store.getStoredLegacyExecutionPolicy().catch(() => null);
        let capCfg: Awaited<ReturnType<typeof store.getCapacityConfig>>;
        try {
          capCfg = await store.getCapacityConfig(capacityHostId, legacyPolicy);
        } catch {
          const reason = "Host capacity configuration is unavailable: new-wave admissions are blocked fail-closed until capacity storage recovers.";
          return {
            prepared: {
              ready: false as const,
              blockedBy: "capacity-unavailable" as const,
              reason,
              contextDecision: null,
              triage: null,
              validation: null,
              excludedProviders: normalizeExcludedProviders(manifest.excludeProviders),
              warnings: [reason],
            },
            receipt: null,
            overrideApprovalId: null,
          };
        }
        if (capCfg.record.policy.mode === "draining") {
          const reason = "Host capacity is draining: new manual and automatic admissions are blocked until drain completes or mode is resumed.";
          return {
            prepared: {
              ready: false as const,
              blockedBy: "capacity-draining" as const,
              reason,
              contextDecision: null,
              triage: null,
              validation: null,
              excludedProviders: normalizeExcludedProviders(manifest.excludeProviders),
              warnings: [reason],
            },
            receipt: null,
            overrideApprovalId: null,
          };
        }
      }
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
      const needsSharedBudget = Boolean(
        taskRoundStore &&
        manifest.taskKey &&
        (manifest.operationKind === "new-wave" || manifest.operationKind === "rework"),
      );
      const unitsToAdmit = manifest.units.filter(({ id }) =>
        !confirmedLiveByUnitId?.has(id) && !activeUncertainByUnitId?.has(id));
      const hasReliableAdmittedBudget = unitsToAdmit.length === 0 || (
        admittedRecordPriorVisits !== undefined &&
        unitsToAdmit.every((unit) => typeof admittedRecordPriorVisits[unit.id] === "number")
      );
      if (needsSharedBudget && taskComments === null && !hasReliableAdmittedBudget) {
        const reason = "Shared task round budget could not be verified because Tasks is unavailable; retry once Tasks is reachable.";
        return {
          prepared: {
            ready: false as const,
            blockedBy: "budget-unavailable" as const,
            reason,
            contextDecision,
            triage: null,
            validation: null,
            excludedProviders: normalizeExcludedProviders(manifest.excludeProviders),
            warnings: [reason],
          },
          receipt: null,
          overrideApprovalId: null,
        };
      }
      const receiptsForBudget = resumeReceiptId
        ? receipts.filter((entry) => entry.id !== resumeReceiptId)
        : receipts;
      const reworkCheckContext: CombinedBudgetContext = {
        receipts: receiptsForBudget,
        idempRecords,
        pendingVisits,
        maxReworkRounds: config.maxReworkRounds,
        manifestProjectId: manifest.projectId,
        unitProjectIds,
        manifestUnitCount: manifest.units.length,
        manifestPriorRoundsUsed: manifest.priorRoundsUsed,
        taskComments,
        currentIdempotencyKey,
        admittedRecordPriorVisits,
      };
      const effectiveManifest: DispatchManifest =
        deadCoordinatorThreadId && manifest.coordinator?.threadId === deadCoordinatorThreadId
          ? { ...manifest, coordinator: { ...manifest.coordinator, threadId: undefined } }
          : manifest;
      const prepared = prepareDispatch(effectiveManifest, {
        pluginDir: skillsDir ?? pluginDir, models, poolUsage: capacity.usageMap,
        roleOverrides: availableOverrides(team, models),
        ...teamSelectionPolicy(team),
        ...(resolvedSkillContext.configured
          ? {
              projectProfiles: resolvedSkillContext.projectProfiles,
              ...(resolvedSkillContext.skillCatalogByProject ? { skillCatalogByProject: resolvedSkillContext.skillCatalogByProject } : {}),
            }
          : {}),
        promptFileContents: resolvedPromptContents,
        contextCheck: contextDecision ? () => contextDecision : undefined,
        reworkCheck: (args) => evaluateCombinedReworkBudget({ ...args, units: unitsToAdmit }, reworkCheckContext),
        parentThreadId: metrics.threadId ?? null,
      });
      const timestamp = isoNow();
      const effectiveReceiptId = prepared.ready ? (resumeReceiptId ?? prepared.receiptId) : null;
      const receiptId = effectiveReceiptId;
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
          const blockDecision = evaluateCombinedReworkBudget({
            taskKey, operationKind: manifest.operationKind, units: unitsToAdmit,
          }, reworkCheckContext);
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

      const previous = receipts.find(({ id }) => id === effectiveReceiptId);
      const finalPrepared: PrepareDispatchReady = effectiveReceiptId && effectiveReceiptId !== prepared.receiptId
        ? { ...prepared, receiptId: effectiveReceiptId, receiptHash: previous?.receiptHash ?? prepared.receiptHash }
        : prepared;
      const previousByUnitId = new Map((previous?.units ?? []).map((entry) => [entry.id, entry]));
      const explicitCoordinatorThreadId = manifest.coordinator?.enabled &&
        manifest.coordinator.threadId &&
        manifest.coordinator.threadId !== deadCoordinatorThreadId
        ? manifest.coordinator.threadId
        : null;
      const resolvedCoordinatorThreadId = liveCoordinatorThreadId !== undefined
        ? (liveCoordinatorThreadId ?? explicitCoordinatorThreadId)
        : (previous?.coordinatorThreadId ?? explicitCoordinatorThreadId);
      const receipt: DispatchReceipt = {
        id: finalPrepared.receiptId, receiptHash: finalPrepared.receiptHash, createdAt: previous?.createdAt ?? timestamp,
        mode: finalPrepared.mode, operationKind: finalPrepared.operationKind, taskKey, profile: finalPrepared.profile,
        excludedProviders: finalPrepared.excludedProviders,
        executed: Boolean(previous?.executed) || (confirmedLiveByUnitId?.size ?? 0) > 0,
        coordinatorThreadId: resolvedCoordinatorThreadId,
        archivedThreadIds: previous?.archivedThreadIds,
        overrideContextReason: overrideReason ?? previous?.overrideContextReason ?? null,
        overrideApprovalId: previous?.executed ? previous.overrideApprovalId : overrideApprovalId,
        overrideReworkReason: finalPrepared.reworkDecision?.overrideReason ?? previous?.overrideReworkReason ?? null,
        units: finalPrepared.units.map((unit) => {
          const prevUnit = previousByUnitId.get(unit.id);
          const confirmedThreadId = confirmedLiveByUnitId !== undefined
            ? (confirmedLiveByUnitId.get(unit.id) ?? null)
            : (prevUnit?.spawnedThreadId ?? null);
          if (prevUnit && confirmedThreadId !== null) {
            return { ...prevUnit, ownedPaths: unit.ownedPaths, spawnedThreadId: confirmedThreadId };
          }
          return {
            id: unit.id, kind: unit.kind, title: unit.title, tier: unit.tier, domain: unit.domain,
            authorModelId: unit.author.modelId, authorLab: unit.author.lab,
            ...(unit.serviceTier !== undefined && unit.serviceTier !== null ? { serviceTier: unit.serviceTier } : {}),
            reviewerModelIds: unit.reviewers.map(({ modelId }) => modelId),
            workspaceMode: unit.workspace.mode, workspaceTarget: unit.workspace.target,
            injectedSkills: unit.skills.skillNames, requiresBlindReview: unit.requiresBlindReview,
            spawnedThreadId: confirmedThreadId, reviewCompleted: false, reviewVerdict: null,
            reviewerLab: null, reviewerThreadId: null, reviewerThreadIds: [],
            ownedPaths: unit.ownedPaths,
          };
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
        // The default integrator is also planner-capable, even with no worker tiers.
        const plannerFallback = DEFAULT_TEAM_TEMPLATES[0].roles.integrator;
        const fallback = () => {
          const select = (models: typeof DEFAULT_MODELS) =>
            selectCoordinatorFallback(models, finalPrepared.profile, capacity.usageMap, finalPrepared.excludedProviders);
          return select(liveCodingModels.filter(({ id }) => id === plannerFallback)
            .map((model) => ({ ...model, tiers: ["T2"] })))
            ?? select(liveCodingModels);
        };
        const coord = matchesExcludedProvider(preferred, finalPrepared.excludedProviders) ? fallback() : preferred;
        const reasoning = coord && H4_SCHEDULING_DEFAULTS.reasoningByModel[coord.id];
        const title = manifest.coordinator.title ?? `[${taskKey ?? finalPrepared.receiptId}] Coordinator: ${manifest.request}`.slice(0, 160);
        const prompt = [
          `This thread coordinates dispatch receipt ${finalPrepared.receiptId}.`,
          `Request: ${manifest.request}`,
          "The dispatcher launches the units. Do not spawn threads or perform unit work. End this turn so child units can run.",
        ].join("\n");
        coordinatorArgs = coord ? [
          "thread", "spawn", "--provider", coord.provider, "--model", coord.model,
          ...(reasoning ? ["--reasoning-level", reasoning] : []), "--title", title,
          "--prompt", prompt, "--json", ...(metrics.threadId ? ["--parent-thread", metrics.threadId] : ["--parent-self"]),
        ] : null;
      }
      const admittedPriorVisits: Record<string, number> = {};
      if (manifest.operationKind === "new-wave" || manifest.operationKind === "rework") {
        for (const unit of unitsToAdmit) {
          admittedPriorVisits[unit.id] = computeCombinedUnitPriorVisits(
            taskKey,
            unit.id,
            finalPrepared.units.length,
            reworkCheckContext,
          ).totalPriorVisits;
        }
      }
      return {
        prepared: finalPrepared,
        receipt,
        overrideApprovalId,
        coordinatorArgs,
        maxReworkRounds: config.maxReworkRounds,
        admittedPriorVisits,
      };
    });
  }

  async function spawnPrepared(
    prepared: PrepareDispatchReady, initialReceipt: DispatchReceipt, overrideApprovalId: string | null,
    coordinatorArgs: string[] | null | undefined, attachCoordinatorParent: boolean,
    idempotency: {
      projectId: string | null;
      unitProjectIds: ReadonlyMap<string, string>;
      maxReworkRounds: number;
      admittedPriorVisits: Readonly<Record<string, number>>;
      existingRecord?: DispatchIdempotencyRecord;
      confirmedLiveByUnitId: ReadonlyMap<string, string>;
      activeUncertainByUnitId: ReadonlyMap<string, string>;
      expiredUncertainUnits: ReadonlySet<string>;
      coordinatorUncertainActive: boolean;
      coordinatorUncertainExpired: boolean;
      coordinatorDead: boolean;
    },
  ) {
    const spawned: z.infer<typeof spawnedUnitSchema>[] = [];
    const failures: z.infer<typeof spawnFailureSchema>[] = [];
    const previousFindings = await store.getComplianceFindings();
    let receipt = initialReceipt;
    let approvalToConsume = overrideApprovalId;
    let promptDir: string | undefined;
    const startedAt = isoNow();
    const mergedAdmittedPriorVisits: Record<string, number> = {
      ...(idempotency.existingRecord?.admittedPriorVisits ?? {}),
      ...idempotency.admittedPriorVisits,
    };

    const initialCoordinatorThreadId = receipt.coordinatorThreadId
      ?? (idempotency.coordinatorDead ? null : (idempotency.existingRecord?.coordinatorThreadId ?? null));
    const initialCoordinatorStatus = initialCoordinatorThreadId
      ? "confirmed" as const
      : (idempotency.coordinatorDead ? "pending" as const : (idempotency.existingRecord?.coordinatorStatus ?? "pending"));
    const initialCoordinatorUpdatedAt = initialCoordinatorThreadId
      ? (idempotency.existingRecord?.coordinatorUpdatedAt ?? startedAt)
      : (idempotency.coordinatorDead ? null : (idempotency.existingRecord?.coordinatorUpdatedAt ?? null));

    let idempRecord: DispatchIdempotencyRecord = idempotency.existingRecord ? {
      ...idempotency.existingRecord,
      receiptId: receipt.id,
      coordinatorThreadId: initialCoordinatorThreadId,
      coordinatorStatus: initialCoordinatorStatus,
      coordinatorUpdatedAt: initialCoordinatorUpdatedAt,
      admittedPriorVisits: mergedAdmittedPriorVisits,
      units: { ...idempotency.existingRecord.units },
      updatedAt: startedAt,
    } : {
      idempotencyKey: prepared.idempotencyKey,
      receiptId: receipt.id,
      projectId: idempotency.projectId,
      taskKey: receipt.taskKey,
      operationKind: receipt.operationKind,
      unitIds: [...prepared.units.map((u) => u.id)].sort(),
      coordinatorThreadId: initialCoordinatorThreadId,
      coordinatorStatus: initialCoordinatorStatus,
      coordinatorUpdatedAt: initialCoordinatorUpdatedAt,
      admittedPriorVisits: mergedAdmittedPriorVisits,
      units: Object.fromEntries(prepared.units.map((u) => {
        const liveThread = idempotency.confirmedLiveByUnitId.get(u.id) ?? null;
        return [u.id, {
          unitId: u.id,
          projectId: idempotency.unitProjectIds.get(u.id) ?? idempotency.projectId,
          threadId: liveThread,
          status: liveThread ? "confirmed" as const : "pending" as const,
          updatedAt: startedAt,
        }];
      })),
      createdAt: startedAt,
      updatedAt: startedAt,
    };

    async function persistIdemp(patch: Partial<DispatchIdempotencyRecord> = {}) {
      idempRecord = { ...idempRecord, ...patch, updatedAt: isoNow() };
      await mutate(() => saveIdempotencyRecord(idempRecord));
    }

    async function setUnitIdempState(
      unitId: string, status: "pending" | "confirmed" | "uncertain", threadId: string | null,
      taskVisit?: PendingTaskVisit,
    ) {
      const ts = isoNow();
      idempRecord = {
        ...idempRecord,
        units: {
          ...idempRecord.units,
          [unitId]: {
            unitId,
            projectId: idempotency.unitProjectIds.get(unitId) ?? idempotency.projectId,
            threadId,
            status,
            updatedAt: ts,
            taskVisit: idempRecord.units[unitId]?.taskVisit ?? taskVisit,
          },
        },
        updatedAt: ts,
      };
      await mutate(() => saveIdempotencyRecord(idempRecord));
    }

    function nativeTaskVisit(unitId: string): PendingTaskVisit | undefined {
      if (!taskRoundStore || !receipt.taskKey) return;
      if (receipt.operationKind !== "new-wave" && receipt.operationKind !== "rework") return;
      const service = idempotency.unitProjectIds.get(unitId) ?? idempotency.projectId ?? "default";
      const visitKey = `native:${prepared.idempotencyKey}:${unitId}`;
      const cap = Math.max(1, idempotency.maxReworkRounds + 1);
      const admittedPrior = mergedAdmittedPriorVisits[unitId] ?? 0;
      const roundsUsed = Math.min(cap, admittedPrior + 1);
      return {
        visitKey, taskKey: receipt.taskKey, service, unitId, roundsUsed,
        maxBusinessVisits: cap, createdAt: isoNow(), confirmationKey: prepared.idempotencyKey,
      };
    }

    async function reportUntrackedSpawn(
      dedupeKey: string,
      unitId: string,
      threadId: string | null,
      options: { timeout?: boolean } = {},
    ) {
      const detail = options.timeout ? {
        en: "BB thread spawn timed out; outcome is uncertain.",
        pt: "O lançamento da thread BB excedeu o tempo limite; o resultado é incerto.",
      } : threadId === null ? {
        en: "BB accepted the spawn but returned no valid thread ID.",
        pt: "O BB aceitou o lançamento mas não devolveu um ID de thread válido.",
      } : {
        en: "BB returned a thread ID but saving dispatch progress failed.",
        pt: "O BB devolveu um ID de thread mas falhou a gravação do progresso do despacho.",
      };
      let error = detail.en;
      try {
        await mutate(() => recordFinding({
          kind: "untracked-spawn", severity: "high", timestamp: isoNow(),
          threadId, taskKey: receipt.taskKey, receiptId: receipt.id, dedupeKey,
          title: { en: "Untracked dispatch spawn", pt: "Lançamento de despacho sem registo" },
          detail,
        }, `compliance:${dedupeKey}`));
      } catch {
        error += " The compliance finding or Attention item could not be saved.";
      }
      failures.push({ unitId, code: "untracked-spawn", error });
    }

    const result = () => {
      const unitThreads = Object.fromEntries(spawned.map(({ unitId, threadId }) => [unitId, threadId]));
      const status = failures.length === 0 ? "executed" as const : spawned.length > 0 ? "partial" as const : "failed" as const;
      return {
        prepared, executed: receipt.executed, spawned,
        idempotencyKey: prepared.idempotencyKey,
        duplicateDispatch: false,
        status,
        unitThreads,
        ...(receipt.coordinatorThreadId ? { coordinatorThreadId: receipt.coordinatorThreadId } : {}),
        ...(failures.length ? { failures } : {}),
      };
    };
    if (coordinatorArgs !== undefined) {
      const unitId = "Coordinator";
      const dedupeKey = `untracked-spawn:dispatch:coordinator:${receipt.receiptHash}`;
      if (coordinatorArgs === null) {
        failures.push({ unitId, error: "No eligible live Coordinator model remains after provider exclusions." });
        return result();
      }
      if (idempotency.coordinatorUncertainActive ||
          (!idempotency.coordinatorUncertainExpired && previousFindings.some((finding) => finding.dedupeKey === dedupeKey))) {
        failures.push({ unitId, code: "untracked-spawn", error: "Reconcile the earlier Coordinator spawn before retrying." });
        return result();
      }
      await persistIdemp({ coordinatorStatus: "uncertain", coordinatorUpdatedAt: isoNow() });
      let response: Awaited<ReturnType<typeof spawnThread>>;
      try {
        response = await spawnThread(coordinatorArgs);
      } catch (error) {
        if (isUncertainSpawnError(error)) {
          await reportUntrackedSpawn(dedupeKey, unitId, null, { timeout: true });
          return result();
        }
        await persistIdemp({ coordinatorStatus: "pending", coordinatorUpdatedAt: isoNow() });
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
        await persistIdemp({ coordinatorThreadId, coordinatorStatus: "confirmed", coordinatorUpdatedAt: isoNow() });
      } catch {
        await reportUntrackedSpawn(dedupeKey, unitId, coordinatorThreadId);
        return result();
      }
    }

    try {
      for (const [index, unit] of prepared.units.entries()) {
        let threadId = idempotency.confirmedLiveByUnitId.get(unit.id) ?? null;
        if (threadId === null) {
          const scope = createHash("sha256").update(JSON.stringify([receipt.receiptHash, unit.id])).digest("hex");
          const dedupeKey = `untracked-spawn:dispatch:${scope}`;
          if (idempotency.activeUncertainByUnitId.has(unit.id) ||
              (!idempotency.expiredUncertainUnits.has(unit.id) && previousFindings.some((finding) => finding.dedupeKey === dedupeKey))) {
            failures.push({
              unitId: unit.id, code: "untracked-spawn",
              error: "An earlier spawn is untracked. Reconcile it before retrying this unit.",
            });
            continue;
          }

          let file: string;
          let parent: string[];
          try {
            promptDir ??= await mkdtemp(join(tmpdir(), "harness-dispatch-"));
            file = join(promptDir, `${index}.md`);
            await writeFile(file, unit.promptText, { encoding: "utf8", flag: "wx", mode: 0o600 });
            parent = attachCoordinatorParent && receipt.coordinatorThreadId
              ? ["--parent-thread", receipt.coordinatorThreadId] : [];
          } catch {
            failures.push({ unitId: unit.id, error: "Could not prepare dispatch prompt file before spawn." });
            continue;
          }

          const taskVisit = nativeTaskVisit(unit.id);
          // Index the visit before spawning. Only the atomic confirmation makes it publishable.
          if (taskVisit) await enqueuePendingTaskVisit(taskVisit);
          await setUnitIdempState(unit.id, "uncertain", null);
          let response: Awaited<ReturnType<typeof spawnThread>>;
          try {
            response = await spawnThread([...unit.spawnArgs.slice(0, -2), ...parent, "--prompt-file", file]);
          } catch (error) {
            if (isUncertainSpawnError(error)) {
              await reportUntrackedSpawn(dedupeKey, unit.id, null, { timeout: true });
              continue;
            }
            await setUnitIdempState(unit.id, "pending", null);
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
            // Keep consumption after the bounded receipt history rotates.
            if (approvalToConsume !== null) {
              const approval = approvalToConsume;
              await mutate(() => store.markReworkApprovalConsumed(approval));
              approvalToConsume = null;
            }
            // Confirm the thread and its Task visit together before projecting it into the receipt.
            await setUnitIdempState(unit.id, "confirmed", confirmedId, taskVisit);
            receipt = await mutate(async () => {
              const latest = (await store.getDispatchReceipts()).find(({ id }) => id === receipt.id) ?? receipt;
              const updated = {
                ...withConfirmedUnits(latest, new Map([[unit.id, confirmedId]])),
                overrideApprovalId: overrideApprovalId ?? receipt.overrideApprovalId,
              };
              await saveReceipt(updated);
              return updated;
            });
          } catch {
            await reportUntrackedSpawn(dedupeKey, unit.id, confirmedId);
            continue;
          }
          if (taskVisit) await syncPendingTaskVisits(taskVisit.taskKey).catch(() => undefined);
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
      // Store data only: integrations come from the warm memo, or from `get_overview_runtime` when cold.
      const warm = runtimeCache.peek();
      const { mode, integrations: runtimeIntegrations, capacity, crewAttention } = warm ?? {
        mode: "standalone" as const, integrations: [],
        capacity: { source: "standalone" as const, available: false, pools: [], usageMap: {} },
        crewAttention: [] as CrewAttentionItem[],
      };
      const modelsCount = warm?.catalog.length ?? DEFAULT_MODELS.length;
      const integrationsState: z.infer<typeof integrationsStateSchema> = warm ? "ready" : runtimeFailed ? "error" : "pending";
      const [locale, { team, catalog: roleCatalog }, config, events, records, attentionItems, watchdog, receipts, storedFindings] =
        await Promise.all([store.getLocale(defaultLocale), readTeamWithCatalog(), store.getGuardConfig(),
          store.getGuardAudit(), store.getTriageRecords(), readLiveAttentionItems(), watchdogStateForStore(),
          store.getDispatchReceipts(), store.getComplianceFindings()]);
      const deadThreads = await archivedThreadIds(
        storedFindings.filter(({ kind, threadId }) => kind.startsWith("context-") && threadId !== null).map(({ threadId }) => threadId!),
      );
      const findings = deadThreads.size === 0 ? storedFindings : storedFindings.filter(({ kind, threadId }) =>
        !(kind.startsWith("context-") && threadId !== null && deadThreads.has(threadId)));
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
        locale, mode, integrations, poolCapacity: capacity, modelsCount, integrationsState, interactionEvents,
        ...(interactionEventsDetail ? { interactionEventsDetail } : {}),
        ...(pendingQuestionPollTimeouts > 0 ? { pendingQuestionPollTimeouts } : {}),
        activeTemplateId: team.activeTemplateId, guardMode: config.mode, guardSummary: summarizeGuardEvents(events),
        watchdogSummary: watchdog.summary, complianceSummary: summarizeCompliance(receipts, findings),
        triageTelemetry, attentionSummary: summarizeAttention(attentionItems, crewAttention),
        alerts: alerts.reverse().sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 20),
        catalog: roleCatalog.status,
      };
    },
    async get_overview_runtime(input: RpcInput<"get_overview_runtime">) {
      const request = rpcContract.get_overview_runtime.input.parse(input);
      if (request?.refresh === true) {
        runtimeCache.invalidate();
        graphRunsCache.invalidate();
      }
      const locale = await store.getLocale(defaultLocale);
      const work = Promise.all([
        runtime(),
        readGraphRuns().catch(() => null),
        releaseTrainEngine.getStatus().then((summary) => compactOverviewReleaseTrains(summary.trains)).catch(() => null),
      ]);
      work.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        work.then(([state, graphRuns, releaseTrains]) => ({ state, graphRuns, releaseTrains }), () => "failed" as const),
        new Promise<"timeout">((done) => { timer = setTimeout(() => done("timeout"), runtimeTimeoutMs); }),
      ]);
      clearTimeout(timer);
      if (typeof outcome === "string") {
        const pt = locale === "pt";
        return {
          integrations: [], mode: "standalone" as const, modelsCount: DEFAULT_MODELS.length,
          poolCapacity: { source: "standalone" as const, available: false, pools: [], usageMap: {} },
          activeGraphRuns: null, releaseTrains: null, integrationsState: "error" as const,
          detail: outcome === "timeout"
            ? (pt ? `As integrações não responderam em ${Math.round(runtimeTimeoutMs / 1000)} s.` : `Integrations did not answer within ${Math.round(runtimeTimeoutMs / 1000)} s.`)
            : (pt ? "Não foi possível ler as integrações." : "Could not read integrations."),
        };
      }
      const { state, graphRuns, releaseTrains } = outcome;
      return {
        integrations: state.integrations.map((integration) => ({
          ...integration, detail: localizeIntegrationDetail(integration.detail, locale),
        })),
        mode: state.mode, modelsCount: state.catalog.length, poolCapacity: state.capacity,
        activeGraphRuns: graphRuns === null
          ? null
          : graphRuns.runs.slice(0, MAX_ACTIVE_GRAPH_RUNS).map(({ runId, graphId, status, startedAt }) => ({
              runId, graphId, status, startedAt,
            })),
        releaseTrains,
        integrationsState: "ready" as const,
      };
    },
    async waves_get(input: RpcInput<"waves_get">) {
      const request = rpcContract.waves_get.input.parse(input);
      const active = request ? null : await readGraphRuns();
      const runIds = request ? [request.runId] : active?.runs.map(({ runId }) => runId);
      if (!runIds) return { available: false, waves: [] };
      const taskReads = new Map<string, Promise<string>>();
      const readTask = (key: string) => {
        const reading = taskReads.get(key) ?? bbJsonRunner(["tasks", "show", key, "--json"]);
        taskReads.set(key, reading);
        return reading;
      };
      const waves = [];
      for (let i = 0; i < runIds.length; i += MAX_ACTIVE_GRAPH_RUNS) {
        const batch = await Promise.all(runIds.slice(i, i + MAX_ACTIVE_GRAPH_RUNS).map(async (runId, j) => {
          if (!waveRunIdSchema.safeParse(runId).success) return null;
          const details = await readWaveDetails(runId, probe, readTask, waveRoots);
          return details ?? (active ? {
            runId, status: active.runs[i + j].status, taskKey: null, directorThreadId: null, reviewRoute: null,
          } : null);
        }));
        waves.push(...batch.filter((wave) => wave !== null));
      }
      return { available: !request || waves.length > 0, waves };
    },
    async set_locale(input: RpcInput<"set_locale">) {
      const { locale } = rpcContract.set_locale.input.parse(input);
      return mutate(async () => ({ locale: await store.setLocale(locale) }));
    },
    async team_get(_input: null) {
      const [{ catalog, liveCodingModels }, { team, catalog: roleCatalog }] = await Promise.all([runtime(), readTeamWithCatalog()]);
      const { state, templates } = teamState(team, catalog, liveCodingModels);
      const { template, scheduling } = cascadeContext(team, catalog, liveCodingModels);
      const selectableModels = selectableModelsFor(catalog, roleCatalog);
      const discoveryProjects = (await discoveryList(team)).projects;
      const effective = team.cascadesInvalid !== undefined
        ? { cascades: null, source: "invalid" as const, revision: team.cascadeRevision }
        : team.cascades
          ? effectiveCascades(team, template, selectableModels, scheduling)
          : {
            cascades: buildSeedCascades(team, catalog, liveCodingModels, roleCatalog),
            source: "seed" as const,
            revision: team.cascadeRevision,
          };
      return {
        ...state,
        cascades: effective.cascades, cascadeVersion: 1 as const, cascadeRevision: effective.revision,
        cascadeSource: effective.source, triager: state.effectivePolicy.triager.id,
        catalog: roleCatalog.status, models: catalog, cascadeSelectableModels: selectableModels,
        ...(roleCatalog.ok ? { cascadeQuotaByModel: roleCatalog.cascadeQuotaByModel } : {}),
        templates: templates.map(withSchedulingPolicy), roleGuide: [...DEFAULT_ROLE_GUIDE],
        discoveryProjects,
        discoveryProjectsByPrefix: Object.fromEntries(discoveryProjects.map((project) => [project.prefix, project])),
      };
    },
    async team_list_discovery_projects(input: RpcInput<"team_list_discovery_projects">) {
      const { refresh } = rpcContract.team_list_discovery_projects.input.parse(input) ?? {};
      const { projects, warnings } = await discoveryList(await store.getTeam(), refresh === true);
      return { projects, warnings };
    },
    async team_upsert_discovery_project(input: RpcInput<"team_upsert_discovery_project">) {
      const patch = rpcContract.team_upsert_discovery_project.input.parse(input);
      const { discovered } = await discoveryList(await store.getTeam());
      return mutate(async () => {
        const team = await store.getTeam();
        const stored = team.discoveryProjects?.[patch.prefix];
        const found = discovered.find(({ prefix }) => prefix === patch.prefix);
        const base = stored ?? {
          prefix: patch.prefix, enabled: false, bbProjectId: found?.bbProjectId ?? null, repo: found?.repo ?? null,
          verifyCmdDefault: null,
        };
        const { note, ...rest } = patch;
        const merged = { ...base, ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) };
        if (note !== undefined) Object.assign(merged, { note });
        const parsed = discoveryProjectSchema.safeParse(merged);
        if (!parsed.success) {
          throw new Error(parsed.error.issues.map(({ path, message }) => `${path.join(".") || "project"}: ${message}`).join("; "));
        }
        const { note: savedNote, ...config } = parsed.data;
        const entry = savedNote ? { ...config, note: savedNote } : config;
        const saved = await saveTeam({ ...team, discoveryProjects: { ...team.discoveryProjects, [entry.prefix]: entry } });
        const projects = discoveryViews(saved, discovered);
        return { project: projects.find(({ prefix }) => prefix === entry.prefix)!, projects };
      });
    },
    async team_delete_discovery_project(input: RpcInput<"team_delete_discovery_project">) {
      const { prefix } = rpcContract.team_delete_discovery_project.input.parse(input);
      const { discovered } = await discoveryList(await store.getTeam());
      return mutate(async () => {
        const team = await store.getTeam();
        const deleted = team.discoveryProjects !== undefined && Object.hasOwn(team.discoveryProjects, prefix);
        const { [prefix]: _removed, ...rest } = team.discoveryProjects ?? {};
        const saved = deleted ? await saveTeam({ ...team, discoveryProjects: rest }) : team;
        return { deleted, projects: discoveryViews(saved, discovered) };
      });
    },
    async team_reset_discovery_projects(input: RpcInput<"team_reset_discovery_projects">) {
      rpcContract.team_reset_discovery_projects.input.parse(input);
      const { discovered } = await discoveryList(await store.getTeam());
      return mutate(async () => {
        const saved = await saveTeam({ ...(await store.getTeam()), discoveryProjects: {} });
        return { projects: discoveryViews(saved, discovered) };
      });
    },
    async team_apply_template(input: RpcInput<"team_apply_template">) {
      const { templateId, clearOverrides } = rpcContract.team_apply_template.input.parse(input);
      if (!DEFAULT_TEAM_TEMPLATES.some(({ id }) => id === templateId)) throw new Error(`Unknown team template: ${templateId}`);
      const { catalog, liveCodingModels } = await runtime();
      return mutate(async () => {
        const { team, catalog: roleCatalog, unmappedKvOverrides } = await readTeamWithCatalog({ inMutation: true });
        const nextKvOverrides = clearOverrides ? {} : unmappedKvOverrides;
        const saved = await saveTeam({ ...team, activeTemplateId: templateId, roleOverrides: nextKvOverrides });
        const catalogOverrides = roleCatalog.ok ? roleCatalog.overrides : {};
        const merged: HarnessTeam = {
          ...saved,
          roleOverrides: { ...nextKvOverrides, ...catalogOverrides },
        };
        const pendingCatalogOverrides = clearOverrides
          ? Object.entries(catalogOverrides).map(([role, modelId]) => ({
              role: role as OverrideRole,
              modelId,
            }))
          : undefined;
        return {
          ...teamState(merged, catalog, liveCodingModels).state,
          catalog: roleCatalog.status,
          ...(pendingCatalogOverrides !== undefined ? { pendingCatalogOverrides } : {}),
        };
      });
    },
    async team_set_dual_review(input: RpcInput<"team_set_dual_review">) {
      const patch = rpcContract.team_set_dual_review.input.parse(input);
      const { executionPolicy } = await updateExecutionPolicy(patch);
      return { dualReview: executionPolicy.dualReview };
    },
    async team_set_execution_policy(input: RpcInput<"team_set_execution_policy">) {
      const patch = rpcContract.team_set_execution_policy.input.parse(input);
      return await updateExecutionPolicy(patch);
    },
    async team_set_cascade(input: RpcInput<"team_set_cascade">) {
      return setCascade(rpcContract.team_set_cascade.input.parse(input));
    },
    async team_reset_cascades(input: RpcInput<"team_reset_cascades">) {
      rpcContract.team_reset_cascades.input.parse(input);
      return resetCascades();
    },
    async team_set_override(input: RpcInput<"team_set_override">) {
      const { role, modelId } = rpcContract.team_set_override.input.parse(input);
      const promoteList = role === "worker" ? "workerCascade" : role === "reviewer" ? "reviewerCascade" : null;
      if (promoteList !== null && modelId !== null) {
        const promoted = await mutate(async () => {
          const { catalog, liveCodingModels } = await runtime();
          const { catalog: roleCatalog, unmappedKvOverrides } = await readTeamWithCatalog({ inMutation: true });
          const stored = await store.getTeam();
          const checkEligibility = createCascadeEligibilityCheck(catalog, roleCatalog);
          const targetModel = catalog.find(({ id }) => id === modelId);
          const canSeedPromoteDynamic =
            !stored.cascades
            && stored.cascadesInvalid === undefined
            && targetModel?.dynamic === true
            && checkEligibility(promoteList, modelId) === null;
          if (!stored.cascades && !canSeedPromoteDynamic) return null;
          const reason = checkEligibility(promoteList, modelId);
          if (reason !== null) throw new Error(reason);
          const cascades = stored.cascades ?? buildSeedCascades(stored, catalog, liveCodingModels, roleCatalog);
          const existingEntry = cascades[promoteList].find((entry) => entry.modelId === modelId)
            ?? (promoteList === "workerCascade" ? cascades.reserveCascade.find((entry) => entry.modelId === modelId) : undefined);
          const promotedEntry = existingEntry ? { ...existingEntry, enabled: true } : { modelId, enabled: true };
          const substitutes = promoteList === "reviewerCascade"
            ? cascades.reviewerSubstitutes?.filter((entry) => entry.modelId !== modelId)
            : cascades.reviewerSubstitutes;
          const { reviewerSubstitutes: _substitutes, ...otherCascades } = cascades;
          const next = cascadesSchema.parse({
            ...otherCascades,
            [promoteList]: [promotedEntry, ...cascades[promoteList].filter((entry) => entry.modelId !== modelId)],
            // A worker promoted from the reserve moves out of it: the lists cannot overlap.
            ...(promoteList === "workerCascade" ? { reserveCascade: cascades.reserveCascade.filter((entry) => entry.modelId !== modelId) } : {}),
            ...(substitutes?.length ? { reviewerSubstitutes: substitutes } : {}),
          });
          const saved = await saveTeam({ ...stored, cascades: next });
          const merged: HarnessTeam = { ...saved, roleOverrides: { ...unmappedKvOverrides, ...(roleCatalog.ok ? roleCatalog.overrides : {}) } };
          return { ...teamState(merged, catalog, liveCodingModels).state, catalog: roleCatalog.status };
        });
        if (promoted !== null) return promoted;
      }
      if (Object.hasOwn(ROLE_TO_CATALOG_PAPEL, role)) {
        throw new Error(
          `CATALOG_OVERRIDE_READONLY: Role "${role}" is managed by the read-only Git model catalog.`,
        );
      }
      const { catalog, liveCodingModels } = await runtime();
      if (modelId !== null && !catalog.some(({ id }) => id === modelId)) throw new Error(`Unknown model: ${modelId}`);
      return mutate(async () => {
        const { catalog: roleCatalog, unmappedKvOverrides } = await readTeamWithCatalog({ inMutation: true });
        if (modelId !== null && (role === "director" || role === "planner")) {
          const reason = createCascadeEligibilityCheck(catalog, roleCatalog)(role, modelId);
          if (reason !== null) throw new Error(reason);
        }
        const nextKvOverrides = { ...unmappedKvOverrides };
        if (modelId === null) delete nextKvOverrides[role];
        else nextKvOverrides[role] = modelId;
        const saved = await saveTeam({ ...(await store.getTeam()), roleOverrides: nextKvOverrides });
        const merged: HarnessTeam = {
          ...saved,
          roleOverrides: { ...nextKvOverrides, ...(roleCatalog.ok ? roleCatalog.overrides : {}) },
        };
        return {
          ...teamState(merged, catalog, liveCodingModels).state,
          catalog: roleCatalog.status,
        };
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
        const [{ assignmentModels: allModels, capacity }, { team, catalog: roleCatalog }] = await Promise.all([runtime(), readTeamWithCatalog()]);
        if (!roleCatalog.ok) throw catalogUnavailableError(roleCatalog.status);
        const models = approvedAssignmentModels(allModels, roleCatalog, team);
        const result = assignWave(plan, {
          wave, profile, excludeProviders, models, poolUsage: capacity.usageMap, roleOverrides: availableOverrides(team, models),
          ...teamSelectionPolicy(team),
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
        const { config, snapshots } = await loadWatchdog({ prune: false });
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
        const promptFileContents = await loadPromptFileContents(request.manifest, promptRoots, request.cwd);
        const skillContext = await loadDispatchSkillContext(request.manifest, {
          pluginDir: request.pluginDir,
          environmentId: request.environmentId,
          environmentByProject: request.environmentByProject,
        });
        let idempotencyKey: string;
        if (skillContext.configured) {
          const [{ assignmentModels: allModels, capacity }, { team, catalog: roleCatalog }] = await Promise.all([runtime(), readTeamWithCatalog()]);
          if (!roleCatalog.ok) throw catalogUnavailableError(roleCatalog.status);
          const models = approvedAssignmentModels(allModels, roleCatalog, team);
          const probe = prepareDispatch(request.manifest, {
            pluginDir: request.pluginDir ?? pluginDir, models, poolUsage: capacity.usageMap,
            roleOverrides: availableOverrides(team, models),
            ...teamSelectionPolicy(team),
            projectProfiles: skillContext.projectProfiles,
            ...(skillContext.skillCatalogByProject ? { skillCatalogByProject: skillContext.skillCatalogByProject } : {}),
            promptFileContents,
            parentThreadId: request.threadId ?? null,
          });
          if (!probe.ready) {
            return {
              prepared: probe, executed: false, spawned: [], duplicateDispatch: false,
              status: "blocked" as const,
            };
          }
          idempotencyKey = probe.idempotencyKey;
        } else {
          idempotencyKey = computeDispatchIdempotencyKey(request.manifest, { promptFileContents });
        }
        if (dryRun === true) {
          const { prepared } = await prepare(request, { auditDryStreak: true, promptFileContents, skillContext });
          return {
            prepared, executed: false, spawned: [], idempotencyKey, duplicateDispatch: false,
            status: prepared.ready ? "dry-run" as const : "blocked" as const,
          };
        }
        const [storedRecord, existingReceipts] = await Promise.all([
          store.getDispatchIdempotencyRecord(idempotencyKey), store.getDispatchReceipts(),
        ]);
        const probeCache = new Map<string, Promise<boolean | null>>();
        const probeThread: typeof checkThreadAlive = (threadId, receipt) => {
          const cached = probeCache.get(threadId) ?? checkThreadAlive(threadId, receipt);
          probeCache.set(threadId, cached);
          return cached;
        };
        function reconciliationBlocked(blockedBy: "thread-probe-unavailable" | "legacy-reconciliation", reason: string) {
          return {
            prepared: {
              ready: false as const, blockedBy, reason, triage: null, validation: null, contextDecision: null,
              excludedProviders: normalizeExcludedProviders(request.manifest.excludeProviders), warnings: [reason],
            },
            executed: false, spawned: [], idempotencyKey, duplicateDispatch: false, status: "blocked" as const,
          };
        }
        const probeUnavailable = () => reconciliationBlocked("thread-probe-unavailable",
          "BB could not verify an earlier dispatch thread. Retry when thread status is available.");
        let existingRecord = storedRecord;
        const legacy = !existingRecord
          ? await findMatchingLegacyReceipt(request.manifest, existingReceipts, promptFileContents, request.threadId, probeThread)
          : undefined;
        if (legacy?.blockedBy === "thread-probe-unavailable") return probeUnavailable();
        if (legacy?.blockedBy === "legacy-reconciliation") {
          return reconciliationBlocked(legacy.blockedBy,
            `Legacy dispatch ${legacy.receiptId} did not record the prompt file content. Reconcile its threads before retrying.`);
        }
        const legacyReceipt = legacy?.receipt;
        const previousReceipt = existingRecord
          ? existingReceipts.find((entry) => entry.id === existingRecord!.receiptId)
          : legacyReceipt;

        const confirmedLiveByUnitId = new Map<string, string>();
        const activeUncertainByUnitId = new Map<string, string>();
        const expiredUncertainUnits = new Set<string>();
        const unitProjectIds = new Map(
          request.manifest.units.flatMap((unit) => unit.projectId ? [[unit.id, unit.projectId] as const] : []),
        );

        if (existingRecord) {
          for (const unit of request.manifest.units) {
            const state = existingRecord.units[unit.id];
            if (!state) continue;
            if (state.status === "confirmed" && state.threadId) {
              const alive = await probeThread(state.threadId, previousReceipt);
              if (alive === null) return probeUnavailable();
              if (alive) {
                confirmedLiveByUnitId.set(unit.id, state.threadId);
              }
            } else if (state.status === "uncertain") {
              if (isUncertainWithinWindow(state.updatedAt)) {
                activeUncertainByUnitId.set(unit.id, state.updatedAt);
              } else {
                expiredUncertainUnits.add(unit.id);
              }
            }
          }
        } else if (legacyReceipt) {
          const legacyByUnitId = new Map(legacyReceipt.units.map((unit) => [unit.id, unit]));
          for (const unit of request.manifest.units) {
            const legacyUnit = legacyByUnitId.get(unit.id);
            if (legacyUnit?.spawnedThreadId && await probeThread(legacyUnit.spawnedThreadId, legacyReceipt) === true) {
              confirmedLiveByUnitId.set(unit.id, legacyUnit.spawnedThreadId);
            }
          }
        }

        const candidateCoordinatorThreadId = existingRecord?.coordinatorThreadId ?? legacyReceipt?.coordinatorThreadId ?? null;
        let liveCoordinatorThreadId: string | null | undefined = undefined;
        let deadCoordinatorThreadId: string | null = null;
        if (candidateCoordinatorThreadId !== null) {
          const alive = await probeThread(candidateCoordinatorThreadId, previousReceipt);
          if (alive === null) return probeUnavailable();
          if (alive) {
            liveCoordinatorThreadId = candidateCoordinatorThreadId;
          } else {
            liveCoordinatorThreadId = null;
            deadCoordinatorThreadId = candidateCoordinatorThreadId;
          }
        }
        const coordinatorDead = deadCoordinatorThreadId !== null && liveCoordinatorThreadId === null;
        const coordinatorUncertainActive = !coordinatorDead &&
          existingRecord?.coordinatorStatus === "uncertain" &&
          isUncertainWithinWindow(existingRecord.coordinatorUpdatedAt);
        const coordinatorUncertainExpired = !coordinatorDead &&
          existingRecord?.coordinatorStatus === "uncertain" &&
          !coordinatorUncertainActive;

        // Backfill a durable idempotency record when reconciling a pre-upgrade live receipt.
        if (!existingRecord && legacyReceipt && (confirmedLiveByUnitId.size > 0 || Boolean(liveCoordinatorThreadId))) {
          const ts = isoNow();
          existingRecord = {
            idempotencyKey,
            receiptId: legacyReceipt.id,
            projectId: request.manifest.projectId ?? null,
            taskKey: legacyReceipt.taskKey,
            operationKind: legacyReceipt.operationKind,
            unitIds: [...request.manifest.units.map((u) => u.id)].sort(),
            coordinatorThreadId: liveCoordinatorThreadId ?? null,
            coordinatorStatus: liveCoordinatorThreadId ? "confirmed" : "pending",
            coordinatorUpdatedAt: liveCoordinatorThreadId ? ts : null,
            units: Object.fromEntries(request.manifest.units.map((u) => {
              const liveThread = confirmedLiveByUnitId.get(u.id) ?? null;
              return [u.id, {
                unitId: u.id,
                projectId: unitProjectIds.get(u.id) ?? request.manifest.projectId ?? null,
                threadId: liveThread,
                status: liveThread ? "confirmed" as const : "pending" as const,
                updatedAt: ts,
              }];
            })),
            createdAt: legacyReceipt.createdAt,
            updatedAt: ts,
          };
          await mutate(() => saveIdempotencyRecord(existingRecord!));
        }

        if (existingRecord && request.manifest.units.every((unit) => confirmedLiveByUnitId.has(unit.id))) {
          if (taskRoundStore && request.manifest.taskKey) {
            await syncPendingTaskVisits(request.manifest.taskKey);
          }
          const [{ assignmentModels: allModels, capacity }, { team, catalog: roleCatalog }] = await Promise.all([runtime(), readTeamWithCatalog()]);
          if (!roleCatalog.ok) throw catalogUnavailableError(roleCatalog.status);
          const models = approvedAssignmentModels(allModels, roleCatalog, team);
          const duplicatePrepared = prepareDispatch(request.manifest, {
            pluginDir: request.pluginDir ?? pluginDir, models, poolUsage: capacity.usageMap,
            roleOverrides: availableOverrides(team, models),
            ...teamSelectionPolicy(team),
            ...(skillContext.configured
              ? {
                  projectProfiles: skillContext.projectProfiles,
                  ...(skillContext.skillCatalogByProject ? { skillCatalogByProject: skillContext.skillCatalogByProject } : {}),
                }
              : {}),
            promptFileContents,
            parentThreadId: request.threadId ?? null,
          });
          const preparedForReply = duplicatePrepared.ready
            ? { ...duplicatePrepared, receiptId: existingRecord.receiptId,
              receiptHash: previousReceipt?.receiptHash ?? duplicatePrepared.receiptHash, idempotencyKey }
            : duplicatePrepared;
          const unsavedUnits = previousReceipt?.units.filter((unit) =>
            confirmedLiveByUnitId.has(unit.id) &&
            (!previousReceipt.executed || confirmedLiveByUnitId.get(unit.id) !== unit.spawnedThreadId)) ?? [];
          if (previousReceipt && unsavedUnits.length > 0) {
            try {
              await mutate(() => saveReceipt(withConfirmedUnits(previousReceipt, confirmedLiveByUnitId)));
            } catch {
              return {
                prepared: preparedForReply, idempotencyKey, status: "failed" as const,
                executed: false, spawned: [], duplicateDispatch: false,
                failures: unsavedUnits.map(({ id }) => ({
                  unitId: id, code: "untracked-spawn" as const,
                  error: "The thread is confirmed but its dispatch receipt could not be repaired. Retry when storage is available.",
                })),
              };
            }
          }
          const unitThreads = Object.fromEntries(
            request.manifest.units.map((unit) => [unit.id, confirmedLiveByUnitId.get(unit.id)!]),
          );
          return {
            prepared: preparedForReply,
            executed: true,
            duplicateDispatch: true,
            status: "duplicate-dispatch" as const,
            idempotencyKey,
            unitThreads,
            spawned: request.manifest.units.map((unit) => ({ unitId: unit.id, threadId: unitThreads[unit.id] })),
            ...(liveCoordinatorThreadId ? { coordinatorThreadId: liveCoordinatorThreadId } : {}),
          };
        }

        const synced = taskRoundStore && request.manifest.taskKey
          ? await syncPendingTaskVisits(request.manifest.taskKey)
          : undefined;

        const {
          prepared, receipt, overrideApprovalId, coordinatorArgs, maxReworkRounds, admittedPriorVisits,
        } = await prepare(request, {
          auditDryStreak: false,
          promptFileContents,
          resumeReceiptId: existingRecord?.receiptId,
          confirmedLiveByUnitId,
          activeUncertainByUnitId,
          liveCoordinatorThreadId,
          deadCoordinatorThreadId,
          admittedRecordPriorVisits: existingRecord?.admittedPriorVisits,
          prefetchedTaskComments: synced ? synced.comments : undefined,
          currentIdempotencyKey: idempotencyKey,
          skillContext,
        });
        if (!prepared.ready || !receipt) {
          return {
            prepared, executed: false, spawned: [], idempotencyKey, duplicateDispatch: false,
            status: "blocked" as const,
          };
        }
        const attachCoordinatorParent = request.manifest.coordinator?.enabled === true &&
          (!request.manifest.coordinator.threadId || request.manifest.coordinator.threadId === deadCoordinatorThreadId);
        return spawnPrepared(
          prepared, receipt, overrideApprovalId, coordinatorArgs,
          attachCoordinatorParent,
          {
            projectId: request.manifest.projectId ?? null,
            unitProjectIds,
            maxReworkRounds: maxReworkRounds ?? 3,
            admittedPriorVisits: admittedPriorVisits ?? {},
            existingRecord,
            confirmedLiveByUnitId,
            activeUncertainByUnitId,
            expiredUncertainUnits,
            coordinatorUncertainActive,
            coordinatorUncertainExpired,
            coordinatorDead,
          },
        );
      });
    },
    async dispatch_list(_input: null) {
      const { receipts, summary } = await complianceStatus();
      return { receipts, summary };
    },
    async dispatch_harvest(input: RpcInput<"dispatch_harvest">) {
      const parsed = rpcContract.dispatch_harvest.input.parse(input);
      const rawTargetOutDir = parsed.outDir ?? harvestDir ?? null;
      const authorizedRoots = [harvestDir, ...promptRoots].filter(
        (root): root is string => typeof root === "string" && isAbsolute(root),
      );
      const safeHarvestTarget = rawTargetOutDir
        ? await resolveSafeHarvestOutDir(rawTargetOutDir, authorizedRoots)
        : null;
      const targetOutDir = safeHarvestTarget?.outDir ?? null;
      const resolvedHarvestRoots = safeHarvestTarget?.resolvedRoots ?? [];
      return executeDispatch(async () => {
        if (taskRoundStore) {
          await syncPendingTaskVisits(parsed.taskKey);
        }
        return mutate(async () => {
          const taskKey = parsed.taskKey;
          const replayKey = parsed.replayKey;
          const normalizedTask = taskKey.toLowerCase();
          const harvestId = `hrv-${createHash("sha256").update(JSON.stringify([normalizedTask, replayKey])).digest("hex").slice(0, 12)}`;

          function legacyHarvestDigest({ harvestId, execId, taskKey, replayKey, status, preBundle, receiptId,
            idempotencyKey, unitThreads, findings }: Omit<NativeHarvestReceipt, "cursor">) {
            return createHash("sha256").update(JSON.stringify({
              harvestId, execId, taskKey, replayKey, status, preBundle, receiptId, idempotencyKey,
              unitThreads: Object.fromEntries(Object.entries(unitThreads).sort(([a], [b]) => a.localeCompare(b))),
              findingIds: findings.map(({ id }) => id),
            })).digest("hex");
          }
          const harvestBodySchema = NativeHarvestReceiptSchema.omit({ cursor: true });
          function harvestDigest(input: Omit<NativeHarvestReceipt, "cursor">) {
            const body = harvestBodySchema.parse(input);
            const unitThreads = Object.fromEntries(Object.entries(body.unitThreads).sort(([a], [b]) => a.localeCompare(b)));
            return createHash("sha256").update(JSON.stringify({ ...body, unitThreads })).digest("hex");
          }

          const targetPath = targetOutDir ? join(targetOutDir, `${harvestId}.json`) : null;
          if (targetPath) {
            await assertSafeHarvestFilePath(targetPath, resolvedHarvestRoots);
          }
          async function readHarvestFile(path: string): Promise<NativeHarvestReceipt | null> {
            try {
              const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
              try {
                if (!(await handle.stat()).isFile()) return null;
                const raw: unknown = JSON.parse(await handle.readFile("utf8"));
                const receipt = NativeHarvestReceiptSchema.parse(raw);
                const total = Math.max(1, receipt.findings.length);
                return receipt.harvestId === harvestId && receipt.taskKey.toLowerCase() === normalizedTask &&
                  receipt.replayKey === replayKey && receipt.cursor.total === total && receipt.cursor.next === total &&
                  isDeepStrictEqual(raw, receipt) ? receipt : null;
              } finally {
                await handle.close();
              }
            } catch {
              return null;
            }
          }

          const fromDisk = targetPath ? await readHarvestFile(targetPath) : null;
          async function writeHarvestFile(receipt: NativeHarvestReceipt): Promise<string | null> {
            if (!targetPath || !targetOutDir) return null;
            if (isDeepStrictEqual(fromDisk, receipt)) return targetPath;
            return writeSafeHarvestFile(
              targetOutDir,
              targetPath,
              resolvedHarvestRoots,
              JSON.stringify(receipt, null, 2) + "\n",
            );
          }

          const existing = await store.getDispatchHarvest(harvestId);
          if (existing) {
            if (existing.harvestId !== harvestId || existing.taskKey.toLowerCase() !== normalizedTask || existing.replayKey !== replayKey) {
              throw new Error("Harvest receipt identity does not match the requested replay.");
            }
            const receiptPath = await writeHarvestFile(existing);
            return { receipt: existing, deduplicated: true, receiptPath };
          }
          const existingHarvests = await store.getDispatchHarvests();
          if (fromDisk && fromDisk.cursor.digest === harvestDigest(fromDisk)) {
            await store.setDispatchHarvests([...existingHarvests, fromDisk]);
            return { receipt: fromDisk, deduplicated: true, receiptPath: targetPath };
          }
          if (fromDisk && fromDisk.cursor.digest === legacyHarvestDigest(fromDisk)) {
            throw new Error("Legacy harvest receipt content cannot be verified without its stored record.");
          }

          const [receipts, idempRecords, findings] = await Promise.all([
            store.getDispatchReceipts(), store.getDispatchIdempotencyRecords(), store.getComplianceFindings(),
          ]);
          const matchingReceipts = receipts.filter((entry) => entry.taskKey?.trim().toLowerCase() === normalizedTask);
          const matchingIdemps = idempRecords.filter((entry) => entry.taskKey?.trim().toLowerCase() === normalizedTask);

          const isHex64 = (value: string) => /^[a-f0-9]{64}$/i.test(value);
          const eventRef = parsed.execId?.trim() || null;
          let matchedReceipt: DispatchReceipt | undefined;
          let matchedIdemp: DispatchIdempotencyRecord | undefined;

          async function resolveExecution(ref: string) {
            matchedReceipt = matchingReceipts.find((entry) => entry.id === ref);
            if (isHex64(ref)) {
              const direct = await store.getDispatchIdempotencyRecord(ref.toLowerCase());
              if (direct && (direct.taskKey?.trim().toLowerCase() ?? null) === normalizedTask) {
                matchedIdemp = direct;
                matchedReceipt ??= matchingReceipts.find((entry) => entry.id === direct.receiptId);
              }
            }
            if (!matchedIdemp && matchedReceipt) {
              const byReceipt = await store.getDispatchIdempotencyRecordByReceiptId(matchedReceipt.id);
              if (byReceipt && (byReceipt.taskKey?.trim().toLowerCase() ?? null) === normalizedTask) {
                matchedIdemp = byReceipt;
              } else {
                matchedIdemp = matchingIdemps.find((entry) => entry.receiptId === matchedReceipt!.id);
              }
            }
            if (!matchedIdemp && !matchedReceipt) {
              const byReceipt = await store.getDispatchIdempotencyRecordByReceiptId(ref);
              if (byReceipt && (byReceipt.taskKey?.trim().toLowerCase() ?? null) === normalizedTask) {
                matchedIdemp = byReceipt;
                matchedReceipt = matchingReceipts.find((entry) => entry.id === byReceipt.receiptId);
              }
            }
          }

          if (eventRef !== null) {
            await resolveExecution(eventRef);
          } else {
            // Only bind without --exec-id when replayKey explicitly equals a known execution identifier.
            await resolveExecution(replayKey);
          }

          const unitThreads: Record<string, string> = {};
          for (const unit of matchedReceipt?.units ?? []) {
            if (unit.spawnedThreadId && SafeThreadIdSchema.safeParse(unit.spawnedThreadId).success) {
              unitThreads[unit.id] = unit.spawnedThreadId;
            }
          }
          for (const entry of Object.values(matchedIdemp?.units ?? {})) {
            if (entry.status === "confirmed" && entry.threadId && SafeThreadIdSchema.safeParse(entry.threadId).success) {
              unitThreads[entry.unitId] = entry.threadId;
            }
          }

          const resolvedReceiptId = matchedReceipt?.id ?? matchedIdemp?.receiptId ?? null;
          const resolvedIdempotencyKey = matchedIdemp?.idempotencyKey ?? null;
          const hasConfirmedUnits = Object.keys(unitThreads).length > 0;
          const preBundle = !hasConfirmedUnits && !matchedReceipt?.executed;
          const execId = parsed.execId ?? resolvedReceiptId ?? replayKey;
          const executionFindings = findings.filter((entry) => {
            if (entry.taskKey?.trim().toLowerCase() !== normalizedTask) return false;
            return resolvedReceiptId !== null ? entry.receiptId === resolvedReceiptId : entry.receiptId === null;
          });

          const status = parsed.status ?? "failed";
          const reason = parsed.reason ? sanitizeAttentionText(parsed.reason, 500) : null;
          const total = Math.max(1, executionFindings.length);
          const body = {
            version: 2,
            via: "nativa",
            harvestId,
            execId,
            taskKey,
            replayKey,
            status,
            preBundle,
            receiptId: resolvedReceiptId,
            idempotencyKey: resolvedIdempotencyKey,
            harvestedAt: isoNow(),
            unitThreads,
            findings: executionFindings,
            reason,
          } as const;
          const receipt = NativeHarvestReceiptSchema.parse({
            ...body, cursor: { digest: harvestDigest(body), next: total, total },
          });
          await store.setDispatchHarvests([...existingHarvests, receipt]);
          const receiptPath = await writeHarvestFile(receipt);
          return { receipt, deduplicated: false, receiptPath };
        });
      });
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
      const [allItems, crewItems] = await Promise.all([readLiveAttentionItems(), readCrewItems()]);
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
    async release_train_config_get(input: RpcInput<"release_train_config_get">) {
      const parsed = rpcContract.release_train_config_get.input.parse(input);
      return buildReleaseTrainConfigResult(parsed?.projectId);
    },
    async release_train_config_upsert(input: RpcInput<"release_train_config_upsert">) {
      const parsed = rpcContract.release_train_config_upsert.input.parse(input);
      const current = await store.getReleaseTrainConfig();
      const repoConfig: ReleaseTrainRepoConfig = "deliveryExecutor" in parsed.config
        ? ReleaseTrainRepoConfigSchema.parse(parsed.config)
        : uiConfigToRepoConfig(parsed.config, current.projects[parsed.projectId]);
      if (repoConfig.prSource.enabled && repoConfig.verifyCommand === null && !repoConfig.prSource.skipVerifyIfUpToDate) {
        throw new Error("Cannot enable prSource without a configured verifyCommand (untrusted-lot-without-verify-command).");
      }
      await store.upsertReleaseTrainProjectConfig(parsed.projectId, repoConfig, parsed.expectedRevision);
      if (parsed.repo) {
        releaseTrainRepos.set(parsed.projectId, {
          repo: parsed.repo,
          projectName: releaseTrainRepos.get(parsed.projectId)?.projectName ?? parsed.projectId,
        });
      }
      return buildReleaseTrainConfigResult();
    },
    async release_train_config_reset(input: RpcInput<"release_train_config_reset">) {
      const parsed = rpcContract.release_train_config_reset.input.parse(input);
      await store.resetReleaseTrainProjectConfig(parsed.projectId, parsed.expectedRevision);
      return buildReleaseTrainConfigResult();
    },
    async release_train_status(input: RpcInput<"release_train_status">) {
      const parsed = rpcContract.release_train_status.input.parse(input);
      const summary = await releaseTrainEngine.getStatus(parsed?.projectId);
      const cfgStore = await store.getReleaseTrainConfig();
      const trains = await Promise.all(
        summary.trains.map(async (entry) => {
          const view = toTrainView(entry);
          if (entry.repo && view.pushActor === undefined) {
            const remote = cfgStore.projects[entry.projectId]?.remote ?? "origin";
            try {
              const actor = await diagnosePushActorFn({
                repo: entry.repo,
                remote,
                deps: { gitRunner: rtGitRunner },
              });
              return { ...view, pushActor: actor };
            } catch {
              return { ...view, pushActor: null };
            }
          }
          return view;
        }),
      );
      return {
        trains,
        metrics: summary.metrics,
        nextWakeAtMs: summary.nextWakeAtMs,
      };
    },
    async release_train_metrics(input: RpcInput<"release_train_metrics">) {
      const parsed = rpcContract.release_train_metrics.input.parse(input);
      const summary = await releaseTrainEngine.getStatus(parsed?.projectId);
      const byProject: Record<string, z.output<typeof releaseTrainMetricsSchema>> = {};
      for (const train of summary.trains) {
        byProject[train.projectId] = train.metrics;
      }
      return {
        ...summary.metrics,
        byProject,
      };
    },
    async release_train_action(input: RpcInput<"release_train_action">) {
      const parsed = rpcContract.release_train_action.input.parse(input);
      const knownRepo = await resolveKnownRepoForProject(parsed.projectId, parsed.repo);
      if (parsed.action === "flush") {
        await releaseTrainEngine.flushNow({
          projectId: parsed.projectId,
          repo: knownRepo ?? undefined,
          baseSha: parsed.baseSha,
          forceApproveProposal: true,
        });
      } else if (parsed.action === "pause") {
        if (knownRepo) {
          await releaseTrainEngine.pauseRepo(parsed.projectId, knownRepo);
        } else {
          const cfg = await store.getReleaseTrainConfig();
          const current = cfg.projects[parsed.projectId] ?? createDefaultRepoConfig();
          await store.upsertReleaseTrainProjectConfig(parsed.projectId, { ...current, paused: true });
        }
      } else if (parsed.action === "resume") {
        if (knownRepo) {
          await releaseTrainEngine.resumeRepo(parsed.projectId, knownRepo);
        } else {
          const cfg = await store.getReleaseTrainConfig();
          const current = cfg.projects[parsed.projectId] ?? createDefaultRepoConfig();
          await store.upsertReleaseTrainProjectConfig(parsed.projectId, { ...current, paused: false });
        }
      } else if (parsed.action === "exclude") {
        if (!parsed.lotId) throw new Error("Action 'exclude' requires lotId.");
        await releaseTrainEngine.excludeLot(parsed.projectId, parsed.lotId, knownRepo ?? undefined);
      } else if (parsed.action === "promote") {
        if (!parsed.lotId) throw new Error("Action 'promote' requires lotId.");
        await releaseTrainEngine.promoteLot(parsed.projectId, parsed.lotId, knownRepo ?? undefined);
      }
      const summary = await releaseTrainEngine.getStatus();
      return {
        trains: summary.trains.map(toTrainView),
        metrics: summary.metrics,
        nextWakeAtMs: summary.nextWakeAtMs,
      };
    },
    async release_train_ingest(input: RpcInput<"release_train_ingest">) {
      const parsed = rpcContract.release_train_ingest.input.parse(input);
      const nonEmpty = (value: unknown): string | undefined => {
        if (typeof value !== "string") return undefined;
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
      };
      let fileObj: Record<string, unknown> | null = null;
      let fileDigest: string | null = null;
      if (parsed.manifestPath) {
        const { rawBytes, parsed: decoded } = await readManifestFileSafe(parsed.manifestPath);
        fileObj = decoded;
        fileDigest = createHash("sha256").update(rawBytes).digest("hex");
      }
      const rawLot = parsed.lot ?? (fileObj?.lot && typeof fileObj.lot === "object" ? fileObj.lot : fileObj);
      if (!rawLot) {
        throw new Error("release_train_ingest requires either 'manifestPath' or 'lot'.");
      }

      let candidateLot: unknown = rawLot;
      let manifestTargetBranch: string | undefined;
      if (!parsed.lot && rawLot && typeof rawLot === "object" && !Array.isArray(rawLot)) {
        const rec = rawLot as Record<string, unknown>;
        const isAlreadyFlatLot = Boolean(nonEmpty(rec.id) && nonEmpty(rec.headSha) && Array.isArray(rec.ownedPaths));
        if (!isAlreadyFlatLot && Array.isArray(rec.items)) {
          if (rec.items.length === 0) {
            throw new Error("release_train_ingest multi-item manifest requires a non-empty 'items' array.");
          }
          const items = rec.items.filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object" && !Array.isArray(it)));
          if (items.length !== rec.items.length) {
            throw new Error("release_train_ingest multi-item manifest 'items' must contain objects.");
          }
          const firstTaskId = nonEmpty(items[0]?.taskId);
          const manifestDigestStr = nonEmpty(rec.manifestDigest);
          const bundleDigestStr = nonEmpty(rec.bundleDigest);
          const id = manifestDigestStr?.slice(0, 16) || bundleDigestStr?.slice(0, 16) || firstTaskId || "";
          const taskKey = firstTaskId || nonEmpty(rec.sourceId) || id;
          const baseSha = nonEmpty(rec.baseSha) || nonEmpty(rec.base) || "";
          let headSha = nonEmpty(rec.compositeSha) || nonEmpty(rec.integratedSha);

          if (!headSha && parsed.waveRoot) {
            const realWaveRoot = await realpath(parsed.waveRoot);
            const stateCandidate = join(realWaveRoot, "state.json");
            let realStatePath: string | null = null;
            try {
              realStatePath = await realpath(stateCandidate);
            } catch {
              realStatePath = null;
            }
            if (realStatePath) {
              if (!insidePromptRoot(realStatePath, realWaveRoot)) {
                throw new Error("Refusing to read waveRoot state.json outside waveRoot.");
              }
              const { parsed: stateObj } = await readManifestFileSafe(realStatePath);
              const compositeGate = stateObj.compositeGate && typeof stateObj.compositeGate === "object" && !Array.isArray(stateObj.compositeGate)
                ? stateObj.compositeGate as Record<string, unknown>
                : null;
              const gateBundle = nonEmpty(compositeGate?.bundleDigest);
              const gateSha = nonEmpty(compositeGate?.compositeSha);
              if (gateSha && bundleDigestStr && gateBundle === bundleDigestStr) {
                headSha = gateSha;
              } else {
                headSha = nonEmpty(stateObj.integratedSha);
              }
            }
          }
          if (!headSha) {
            if (items.length === 1) {
              headSha = nonEmpty(items[0]?.commit);
            } else {
              throw new Error(
                "Multi-item LOTE-MANIFEST requires 'compositeSha' or 'integratedSha' (or a waveRoot state.json with compositeGate.compositeSha).",
              );
            }
          }

          const pathSet = new Set<string>();
          let tierRank = 0;
          let passedSum = 0;
          let hasPassedCount = false;
          for (const item of items) {
            for (const list of [item.ownedPaths, item.changedFiles]) {
              if (!Array.isArray(list)) continue;
              for (const entry of list) {
                const p = nonEmpty(entry);
                if (p) pathSet.add(p);
              }
            }
            const t = nonEmpty(item.tier);
            if (t === "T3") tierRank = Math.max(tierRank, 3);
            else if (t === "T2") tierRank = Math.max(tierRank, 2);
            else if (t === "T1") tierRank = Math.max(tierRank, 1);
            const count = typeof item.verifyPassedCount === "number"
              ? item.verifyPassedCount
              : (typeof item.passedCount === "number" ? item.passedCount : undefined);
            if (typeof count === "number" && Number.isInteger(count) && count >= 0) {
              passedSum += count;
              hasPassedCount = true;
            }
          }
          const tier: "T1" | "T2" | "T3" = tierRank === 3 ? "T3" : tierRank === 1 ? "T1" : "T2";

          const securityActive: string[] = [];
          if (Array.isArray(rec.securityActive)) {
            for (const entry of rec.securityActive) {
              if (typeof entry === "string") {
                const s = nonEmpty(entry);
                if (s) securityActive.push(s);
              } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
                const e = entry as Record<string, unknown>;
                const s = nonEmpty(e.fingerprint) ?? nonEmpty(e.taskKey);
                if (s) securityActive.push(s);
              }
            }
          }

          const targetRef = nonEmpty(rec.targetRef);
          if (targetRef?.startsWith("refs/heads/")) {
            manifestTargetBranch = targetRef.slice("refs/heads/".length);
          }

          candidateLot = {
            id,
            taskKey,
            baseSha,
            headSha,
            bundleDigest: bundleDigestStr ?? "",
            ownedPaths: [...pathSet].sort(),
            ...(manifestDigestStr ? { manifestDigest: manifestDigestStr } : {}),
            ...(nonEmpty(rec.compositeTree) ? { compositeTree: nonEmpty(rec.compositeTree) } : {}),
            ...(typeof rec.sealedAtMs === "number" ? { sealedAtMs: rec.sealedAtMs } : {}),
            ...(typeof rec.files === "number" ? { files: rec.files } : {}),
            ...(typeof rec.lines === "number" ? { lines: rec.lines } : {}),
            ...(typeof rec.urgent === "boolean" ? { urgent: rec.urgent } : {}),
            tier,
            ...(hasPassedCount ? { passedCount: passedSum } : {}),
            c1Count: 0,
            securityActive,
            ...(rec.pesado && typeof rec.pesado === "object" && !Array.isArray(rec.pesado) ? { pesado: rec.pesado } : {}),
            ...(rec.attestation && typeof rec.attestation === "object" && !Array.isArray(rec.attestation) ? { attestation: rec.attestation } : {}),
          };
        }
      }

      const validatedLot = releaseTrainLotInputSchema.parse(candidateLot);
      const projectId = nonEmpty(parsed.projectId) ?? nonEmpty(fileObj?.projectId) ?? "";
      if (!projectId) throw new Error("release_train_ingest requires 'projectId'.");
      const repo = nonEmpty(parsed.repo)
        ?? nonEmpty(fileObj?.repo)
        ?? (await resolveKnownRepoForProject(projectId))
        ?? "";
      if (!repo) throw new Error(`release_train_ingest requires 'repo' for project "${projectId}".`);
      const manifestDigest = validatedLot.manifestDigest
        ?? fileDigest
        ?? createHash("sha256").update(JSON.stringify(validatedLot), "utf8").digest("hex");
      const compositeTree = validatedLot.compositeTree ?? "0".repeat(40);
      const result = await releaseTrainEngine.ingestLot({
        projectId,
        projectName: parsed.projectName ?? projectId,
        repo,
        targetBranch: parsed.targetBranch ?? manifestTargetBranch,
        lot: {
          ...validatedLot,
          manifestDigest,
          compositeTree,
        },
      });
      releaseTrainRepos.set(projectId, { repo, projectName: parsed.projectName ?? projectId });
      const scopes = releaseTrainLotScopes.get(projectId) ?? new Map<string, string[]>();
      scopes.set(validatedLot.id, [...validatedLot.ownedPaths]);
      releaseTrainLotScopes.set(projectId, scopes);
      return {
        ok: true as const,
        projectId,
        repo,
        ingested: result.ingested,
        deduplicated: result.deduplicated,
        pendingCount: result.pendingCount,
        lot: {
          id: result.lot.id,
          taskKey: result.lot.taskKey,
          headSha: result.lot.headSha,
          manifestDigest: result.lot.manifestDigest,
        },
      };
    },
    async release_train_evaluate(input: RpcInput<"release_train_evaluate">) {
      const parsed = rpcContract.release_train_evaluate.input.parse(input) ?? {};
      const activeRepoRuns = parsed.activeRepoRuns ?? 0;
      const targets: Array<{ projectId: string; repo: string }> = [];
      if (parsed.projectId) {
        const repo = await resolveKnownRepoForProject(parsed.projectId, parsed.repo);
        if (!repo) throw new Error(`No repository known for project "${parsed.projectId}".`);
        targets.push({ projectId: parsed.projectId, repo });
      } else {
        const cfg = await store.getReleaseTrainConfig();
        for (const [pid, projectCfg] of Object.entries(cfg.projects)) {
          if (projectCfg.mode === "off") continue;
          const repo = await resolveKnownRepoForProject(pid);
          if (repo) targets.push({ projectId: pid, repo });
        }
      }
      const evaluated = [];
      const rtCfg = await store.getReleaseTrainConfig().catch(() => null);
      for (const target of targets) {
        const ownerCfg = rtCfg?.projects[target.projectId];
        if (ownerCfg) {
          let prSourceEnabled = ownerCfg.prSource.enabled;
          try {
            prSourceEnabled = resolveEffectiveRepoConfig(
              ownerCfg,
              loadRepoReleaseTrainFile(target.repo, {
                configSource: ownerCfg.configSource,
                remote: ownerCfg.remote,
                targetBranch: ownerCfg.targetBranch,
                gitRunner: rtGitRunner,
              }),
            ).config.prSource.enabled;
          } catch (err) {
            if (err instanceof ReleaseTrainRepoConfigError) {
              prSourceEnabled = false;
            }
            // Keep owner config for non-config errors
          }
          if (prSourceEnabled) {
            await scanSingleProjectPrSource(target.projectId, target.repo, ownerCfg, {
              force: true,
              evaluateAfterScan: false,
            }).catch(() => null);
          }
        }
        const res = await releaseTrainEngine.evaluateRepo({
          projectId: target.projectId,
          repo: target.repo,
          activeRepoRuns,
          baseSha: parsed.baseSha,
        });
        evaluated.push({
          projectId: target.projectId,
          repo: target.repo,
          action: res.action,
          reason: res.reason,
          ...(res.trainId ? { trainId: res.trainId } : {}),
          ...(res.dedupeKey ? { dedupeKey: res.dedupeKey } : {}),
          nextWakeAtMs: res.nextWakeAtMs,
          refusedOverrides: res.refusedOverrides,
        });
      }
      return { ok: true as const, evaluated };
    },
    async release_train_compose(input: RpcInput<"release_train_compose">) {
      const parsed = rpcContract.release_train_compose.input.parse(input);
      const status = await releaseTrainEngine.getStatus();
      let projectId = parsed.projectId;
      if (!projectId && parsed.trainId) {
        projectId = status.trains.find((t) => t.pendingProposal?.trainId === parsed.trainId)?.projectId
          ?? status.trains.find((t) => t.lots.length > 0)?.projectId;
      }
      if (!projectId) throw new Error("release_train_compose requires 'projectId' or a known 'trainId'.");
      const repo = await resolveKnownRepoForProject(projectId, parsed.repo);
      if (!repo) throw new Error(`No repository known for project "${projectId}".`);
      const gitRunner = releaseTrainDeps?.gitRunner ?? defaultGitRunner;
      let baseSha = parsed.baseSha;
      if (!baseSha) {
        const cfg = (await store.getReleaseTrainConfig()).projects[projectId] ?? createDefaultRepoConfig();
        for (const ref of [`refs/remotes/${cfg.remote}/${cfg.targetBranch}`, `refs/heads/${cfg.targetBranch}`, "HEAD"]) {
          const rev = gitRunner(repo, ["rev-parse", "--verify", "--quiet", ref]);
          if (rev.status === 0 && /^[0-9a-f]{40}$/i.test(rev.stdout.trim())) {
            baseSha = rev.stdout.trim().toLowerCase();
            break;
          }
        }
      }
      if (!baseSha) throw new Error(`Unable to resolve baseSha for ${repo}.`);
      const composed = await releaseTrainEngine.composeDryRun({ projectId, repo, baseSha });
      const effectiveTrainId = parsed.trainId
        ?? status.trains.find((t) => t.projectId === projectId)?.pendingProposal?.trainId
        ?? `tr-${composed.compositeSha.slice(0, 12)}`;
      return {
        trainId: effectiveTrainId,
        trainBranch: `refs/heads/train/${effectiveTrainId}`,
        compositeSha: composed.compositeSha,
        compositeTree: composed.compositeTree,
        includedLots: composed.includedLots.map((lot) => ({
          id: lot.id,
          taskKey: lot.taskKey,
          headSha: lot.headSha,
          mergeCommitSha: lot.mergeCommitSha,
          changedPaths: lot.changedPaths,
        })),
        deferredConflicts: composed.deferredConflicts.map((c) => ({
          lotId: c.lot.id,
          kind: c.kind,
          conflictedPaths: c.conflictedPaths,
        })),
        mainConflicts: composed.mainConflicts.map((c) => ({
          lotId: c.lot.id,
          kind: c.kind,
          conflictedPaths: c.conflictedPaths,
        })),
      };
    },
    async release_train_bisect(input: RpcInput<"release_train_bisect">) {
      const parsed = rpcContract.release_train_bisect.input.parse(input);
      const status = await releaseTrainEngine.getStatus(parsed.projectId);
      const trainEntry = parsed.projectId
        ? status.trains.find((t) => t.projectId === parsed.projectId)
        : status.trains.find((t) => t.pendingProposal?.trainId === parsed.trainId)
          ?? status.trains.find((t) => t.lots.length > 0);
      const cfg = (await store.getReleaseTrainConfig()).projects[trainEntry?.projectId ?? parsed.projectId ?? ""]
        ?? createDefaultRepoConfig();
      let persistedScopes: Map<string, string[]> | null = null;
      if (!parsed.activeLots && trainEntry && trainEntry.repo) {
        const statePath = join(
          releaseTrainStorageDir,
          "release-train",
          computeRepoTargetHash(trainEntry.repo, trainEntry.targetBranch),
          "state.json",
        );
        try {
          const rawState = JSON.parse(await readFile(statePath, "utf8")) as {
            pendingLots?: Array<{ id?: string; ownedPaths?: string[] }>;
          };
          if (Array.isArray(rawState.pendingLots)) {
            persistedScopes = new Map(
              rawState.pendingLots
                .filter((l): l is { id: string; ownedPaths: string[] } => typeof l.id === "string" && Array.isArray(l.ownedPaths))
                .map((l) => [l.id, l.ownedPaths]),
            );
          }
        } catch {
          persistedScopes = null;
        }
      }
      const activeLots: BisectLot[] = parsed.activeLots ?? (trainEntry
        ? trainEntry.lots.map((lot) => ({
            id: lot.id,
            ownedPaths: releaseTrainLotScopes.get(trainEntry.projectId)?.get(lot.id)
              ?? persistedScopes?.get(lot.id)
              ?? [],
          }))
        : []);
      const step = planNextBisectionStep({
        activeLots,
        failureKind: parsed.failureKind,
        failingFiles: parsed.failingFiles,
        history: parsed.history ?? { attempts: 0, depth: 0, triedSuspects: [] },
        policy: {
          speculativeCulpritEviction: cfg.bisection.speculativeCulpritEviction,
          maxDepth: cfg.bisection.maxDepth,
          maxVerifyAttemptsPerTrain: cfg.bisection.maxVerifyAttemptsPerTrain,
        },
      });
      return { trainId: parsed.trainId, ...step };
    },
    async release_train_sync_local(input: RpcInput<"release_train_sync_local">) {
      const parsed = rpcContract.release_train_sync_local.input.parse(input);
      return releaseTrainEngine.runPostReleaseSync({
        repo: parsed.repo,
        targetBranch: parsed.branch,
        remote: parsed.remote,
      });
    },
    async profiles_get(input: RpcInput<"profiles_get">) {
      const parsed = rpcContract.profiles_get.input.parse(input);
      const profiles = await store.readProfiles();
      if (parsed?.bbProjectId && parsed?.environmentId) {
        const rawCatalog = await loadSkillCatalog({
          bbProjectId: parsed.bbProjectId,
          environmentId: parsed.environmentId,
          runBbJson: bbJsonRunner,
          fs: skillCatalogFs,
          localHostId,
          homeDir: skillCatalogHomeDir,
          pluginDir,
          authorizedRoots: skillCatalogAuthorizedRoots,
        });
        const pub = toPublicSkillCatalog(rawCatalog);
        return {
          profiles,
          availableSkills: pub.ok ? pub.skills.map((s) => ({ ...s, providers: [...s.providers] })) : [],
          catalogStatus: pub.ok ? { ok: true } : { ok: false, code: pub.code, message: pub.message },
        };
      }
      const bundled = await buildPortableBundledCatalog(pluginDir);
      return {
        profiles,
        availableSkills: bundled.publicSkills.map((s) => ({ ...s, providers: [...s.providers] })),
        catalogStatus: { ok: true },
      };
    },
    async profiles_update(input: RpcInput<"profiles_update">) {
      const parsed = rpcContract.profiles_update.input.parse(input);
      const profiles = await store.updateProfiles(parsed.expectedRevision, parsed.patch as ProfilePatch);
      return { profiles };
    },
    async skills_resolve(input: RpcInput<"skills_resolve">) {
      const request = SkillsRequestV1Schema.parse(input);
      const { basePolicy, catalogV1 } = await loadSkillsResolutionContext(request);
      return resolveSkillsV1(request, basePolicy, catalogV1);
    },
    async skills_preview(input: RpcInput<"skills_preview">) {
      const request = SkillsRequestV1Schema.parse(input);
      const { basePolicy, catalogV1 } = await loadSkillsResolutionContext(request);
      return resolveSkillsV1(request, buildPreviewSkillPolicy(basePolicy, catalogV1), catalogV1);
    },
    async capacity_status(input: RpcInput<"capacity_status">) {
      const response = await capacityService.capacity_status(input);
      return normalizeCapacityDrainProgress(response);
    },
    async capacity_update(input: RpcInput<"capacity_update">) {
      const response = await capacityService.capacity_update(input);
      return normalizeCapacityDrainProgress(response);
    },
    async capacity_control(input: RpcInput<"capacity_control">) {
      const response = await capacityService.capacity_control(input);
      return normalizeCapacityDrainProgress(response);
    },
    async capacity_decide(input: RpcInput<"capacity_decide">) {
      return capacityService.capacity_decide(input);
    },
    async prompts_list(_input: RpcInput<"prompts_list"> = null) {
      return { prompts: await store.listPromptTemplates() };
    },
    async prompts_get(input: RpcInput<"prompts_get">) {
      const parsed = rpcContract.prompts_get.input.parse(input);
      return store.getPromptTemplate(parsed.id);
    },
    async prompts_set(input: RpcInput<"prompts_set">) {
      const parsed = rpcContract.prompts_set.input.parse(input);
      const updated = await store.setPromptTemplate(parsed.id, parsed.body, parsed.expectedVersion, {
        updatedBy: parsed.updatedBy,
      });
      await handlers.attention_add({
        kind: "finding",
        severity: "info",
        source: parsed.updatedBy === "cli" ? "cli" : "ui",
        title: `Prompt template updated: ${updated.id} (v${updated.version})`,
        detail: `Prompt template ${updated.id} updated to version ${updated.version} (source=${updated.source}, sha256=${updated.sha256.slice(0, 12)}).`,
        scope: "prompts",
        dedupeKey: `prompt:${updated.id}@${updated.version}`,
      });
      return updated;
    },
    async prompts_reset(input: RpcInput<"prompts_reset">) {
      const parsed = rpcContract.prompts_reset.input.parse(input);
      const reset = await store.resetPromptTemplate(parsed.id, {
        expectedVersion: parsed.expectedVersion,
        updatedBy: parsed.updatedBy,
      });
      await handlers.attention_add({
        kind: "finding",
        severity: "info",
        source: parsed.updatedBy === "cli" ? "cli" : "ui",
        title: `Prompt template reset: ${reset.id} (v${reset.version})`,
        detail: `Prompt template ${reset.id} reset to default seed at version ${reset.version} (source=${reset.source}, sha256=${reset.sha256.slice(0, 12)}).`,
        scope: "prompts",
        dedupeKey: `prompt:${reset.id}@${reset.version}`,
      });
      return reset;
    },
    ...nodesRpcHandlers,
    ...routingRpcHandlers,
  };

  const capacitySampleIntervalMs = Math.max(
    100,
    Math.trunc(capacityDeps?.sampleIntervalMs ?? CAPACITY_SAMPLE_INTERVAL_MS),
  );
  let capacitySamplerTimer: ReturnType<typeof setInterval> | null = null;
  let capacitySampleInFlight = false;
  let capacitySamplerStopped = false;

  async function sampleCapacityOnce(): Promise<CapacityStatusResponse | null> {
    if (capacitySampleInFlight) return null;
    capacitySampleInFlight = true;
    try {
      const status = await handlers.capacity_status({ hostId: capacityHostId });
      if (!capacitySamplerStopped) {
        publishRealtime?.(HARNESS_CAPACITY_CHANNEL, status);
      }
      return status;
    } catch (error) {
      capacityDeps?.onError?.(error, "capacity-sampler");
      return null;
    } finally {
      capacitySampleInFlight = false;
    }
  }

  const GRAPH_WAITING_HUMAN_PREFIX = "graph-waiting-human:";
  const MAX_PENDING_QUESTION_POLL_RUNS = 20;
  let pendingQuestionPollTimer: ReturnType<typeof setInterval> | null = null;
  let pendingQuestionPollStopped = false;
  let pendingQuestionPollInFlight = false;
  let pendingQuestionPollEpoch = 0;
  let pendingQuestionMaxInFlightTimer: ReturnType<typeof setTimeout> | null = null;

  function clearPendingQuestionMaxInFlightTimer(): void {
    if (pendingQuestionMaxInFlightTimer !== null) {
      clearTimeout(pendingQuestionMaxInFlightTimer);
      pendingQuestionMaxInFlightTimer = null;
    }
  }

  function computePendingQuestionFingerprint(
    run: { pendingQuestion?: { nodeId: string; question: string } | null; updatedAt?: string | null; startedAt: string | null },
    questionText: string | null,
  ): string {
    const basis = questionText
      ? `${run.pendingQuestion?.nodeId ?? "human"}|${questionText}`
      : `no-question|${run.updatedAt ?? run.startedAt ?? ""}`;
    return createHash("sha256").update(basis).digest("hex").slice(0, 16);
  }

  async function pollPendingQuestionsOnce(): Promise<{
    checked: number;
    alerted: number;
    dismissed: number;
    timedOut: boolean;
    skipped: boolean;
  }> {
    if (pendingQuestionPollInFlight || !probe.callPluginRpc) {
      return { checked: 0, alerted: 0, dismissed: 0, timedOut: false, skipped: true };
    }
    pendingQuestionPollInFlight = true;
    pendingQuestionPollEpoch += 1;
    const epoch = pendingQuestionPollEpoch;
    let keepInFlightUntilReadSettles = false;
    const startedMs = Date.now();
    const budgetMs = Math.max(20, Math.floor(pendingQuestionPollBudgetMs));
    const thresholdMs = Math.max(0, pendingQuestionAlertMinutes) * 60_000;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readPromise = readActiveGraphRuns(probe).then(
        (snapshot) => ({ timedOut: false as const, snapshot }),
        () => ({ timedOut: false as const, snapshot: null }),
      );
      const snapshotResult = await Promise.race([
        readPromise,
        new Promise<{ timedOut: true; snapshot: null }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true, snapshot: null }), budgetMs);
        }),
      ]);
      clearTimeout(timer);
      if (pendingQuestionPollEpoch !== epoch) {
        return { checked: 0, alerted: 0, dismissed: 0, timedOut: false, skipped: true };
      }
      if (snapshotResult.timedOut) {
        keepInFlightUntilReadSettles = true;
        const maxInFlightMs = Math.max(
          budgetMs,
          Math.floor(pendingQuestionPollMaxInFlightMs ?? Math.max(budgetMs * 10, 30_000)),
        );
        clearPendingQuestionMaxInFlightTimer();
        const ceilingTimer = setTimeout(() => {
          if (pendingQuestionPollEpoch !== epoch || !pendingQuestionPollInFlight) return;
          pendingQuestionMaxInFlightTimer = null;
          pendingQuestionPollInFlight = false;
          pendingQuestionPollTimeouts += 1;
        }, maxInFlightMs - budgetMs);
        ceilingTimer.unref?.();
        pendingQuestionMaxInFlightTimer = ceilingTimer;
        void readPromise.finally(() => {
          if (pendingQuestionPollEpoch !== epoch) return;
          clearPendingQuestionMaxInFlightTimer();
          pendingQuestionPollInFlight = false;
        });
        return { checked: 0, alerted: 0, dismissed: 0, timedOut: true, skipped: false };
      }
      const snapshot = snapshotResult.snapshot;
      if (snapshot === null) {
        return { checked: 0, alerted: 0, dismissed: 0, timedOut: false, skipped: true };
      }

      const allWaitingRuns = snapshot.runs.filter((run) => run.status === "waiting-human");
      const waitingRunIds = new Set(allWaitingRuns.map((run) => run.runId));
      const waitingRuns = allWaitingRuns.slice(0, MAX_PENDING_QUESTION_POLL_RUNS);
      const notified = { ...(await store.getPendingQuestionNotified()) };
      if (pendingQuestionPollEpoch !== epoch) {
        return { checked: 0, alerted: 0, dismissed: 0, timedOut: false, skipped: true };
      }
      let notifiedDirty = false;
      const nowMs = now();
      let alerted = 0;

      for (const run of waitingRuns) {
        const sinceIso = run.updatedAt ?? run.startedAt;
        const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN;
        const ageMs = Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0;
        if (ageMs < thresholdMs) continue;

        let questionText = run.pendingQuestion?.question ?? null;
        if (questionText) {
          const preliminaryFingerprint = computePendingQuestionFingerprint(run, questionText);
          if (notified[run.runId] === preliminaryFingerprint) continue;
        } else {
          const remainingMs = budgetMs - (Date.now() - startedMs);
          if (remainingMs > 200) {
            let detailTimer: ReturnType<typeof setTimeout> | undefined;
            const runDetail = await Promise.race([
              probe.callPluginRpc("graph-studio", "getRun", { id: run.runId }).catch(() => null),
              new Promise<null>((resolve) => {
                detailTimer = setTimeout(() => resolve(null), remainingMs);
              }),
            ]);
            clearTimeout(detailTimer);
            if (pendingQuestionPollEpoch !== epoch) {
              return { checked: 0, alerted: 0, dismissed: 0, timedOut: false, skipped: true };
            }
            const pq = runDetail && typeof runDetail === "object"
              ? (runDetail as { pendingQuestion?: { question?: unknown } | null }).pendingQuestion
              : null;
            if (pq && typeof pq.question === "string" && pq.question.trim() !== "") {
              questionText = pq.question.trim();
            }
          }
        }

        // No known question yet: wait for a later round instead of alerting with a throw-away fingerprint.
        if (!questionText) continue;
        const fingerprint = computePendingQuestionFingerprint(run, questionText);
        if (notified[run.runId] === fingerprint) continue;

        const ageMinutes = Math.max(1, Math.floor(ageMs / 60_000));
        const detailBody = questionText
          ? `${run.runId} (${run.graphId}, ${ageMinutes} min): ${questionText}`
          : `${run.runId} (${run.graphId}) waiting for human decision for ${ageMinutes} min.`;

        await handlers.attention_add({
          kind: "blocker",
          severity: "high",
          source: "wave",
          title: `Pergunta pendente numa onda (${run.runId})`,
          detail: sanitizeAttentionText(detailBody, 600),
          dedupeKey: `${GRAPH_WAITING_HUMAN_PREFIX}${run.runId}`,
          replyThreadId: run.threadId ?? null,
        });
        notified[run.runId] = fingerprint;
        notifiedDirty = true;
        alerted += 1;
      }

      for (const runId of Object.keys(notified)) {
        if (!waitingRunIds.has(runId)) {
          delete notified[runId];
          notifiedDirty = true;
        }
      }
      if (notifiedDirty) {
        await store.setPendingQuestionNotified(notified);
      }

      let dismissed = 0;
      const { items } = await handlers.attention_list({ status: "open" });
      for (const item of items) {
        if (!item.dedupeKey?.startsWith(GRAPH_WAITING_HUMAN_PREFIX)) continue;
        const runId = item.dedupeKey.slice(GRAPH_WAITING_HUMAN_PREFIX.length);
        if (waitingRunIds.has(runId)) continue;
        await handlers.attention_resolve({ id: item.id, status: "dismissed" });
        dismissed += 1;
      }

      return { checked: waitingRuns.length, alerted, dismissed, timedOut: false, skipped: false };
    } catch {
      return { checked: 0, alerted: 0, dismissed: 0, timedOut: false, skipped: true };
    } finally {
      if (!keepInFlightUntilReadSettles && pendingQuestionPollEpoch === epoch) {
        pendingQuestionPollInFlight = false;
      }
    }
  }

  function startPendingQuestionPoller(): void {
    if (pendingQuestionPollTimer !== null) return;
    pendingQuestionPollStopped = false;
    const intervalMs = Math.max(5_000, Math.floor(pendingQuestionPollIntervalMs));
    const timer = setInterval(() => {
      if (pendingQuestionPollStopped) return;
      void pollPendingQuestionsOnce();
    }, intervalMs);
    timer.unref?.();
    pendingQuestionPollTimer = timer;
  }

  function stopPendingQuestionPoller(): void {
    pendingQuestionPollStopped = true;
    // Invalidate any poll in flight and release the lock so a restart is never blocked by a hung read.
    pendingQuestionPollEpoch += 1;
    pendingQuestionPollInFlight = false;
    clearPendingQuestionMaxInFlightTimer();
    if (pendingQuestionPollTimer !== null) {
      clearInterval(pendingQuestionPollTimer);
      pendingQuestionPollTimer = null;
    }
  }

  function startCapacitySampler(): void {
    if (capacitySamplerTimer !== null) return;
    capacitySamplerStopped = false;
    const timer = setInterval(() => {
      if (capacitySamplerStopped) return;
      void sampleCapacityOnce();
    }, capacitySampleIntervalMs);
    timer.unref?.();
    capacitySamplerTimer = timer;
  }

  function stopCapacitySampler(): void {
    capacitySamplerStopped = true;
    if (capacitySamplerTimer !== null) {
      clearInterval(capacitySamplerTimer);
      capacitySamplerTimer = null;
    }
  }

  async function startNodesConnector() {
    const config = await nodesStore.getConfig();
    nodesConnector.syncNodes(config.nodes);
    return config;
  }

  function stopNodesConnector(): void {
    nodesConnector.stop();
  }

  async function diagnostics() {
    await ensureStartupPurge();
    const [{ mode, integrations, models, errors }, config, roleCatalog] = await Promise.all([
      probeOptionalIntegrations(probe, { listGraphStudioGraphs }),
      store.getGuardConfig(),
      readAndValidateRoleCatalog(roleCatalogPath),
    ]);
    return {
      mode,
      integrations,
      discoveredModels: models,
      guardMode: config.mode,
      errors,
      catalog: {
        state: roleCatalog.status.state,
        error: roleCatalog.status.error,
        path: roleCatalogPath,
      },
      purgedMappedOverrides,
    };
  }

  return {
    ...handlers,
    checkGuard,
    diagnostics,
    purgeMappedRoleOverrides,
    isWaveChildThread,
    setInteractionEventsState,
    scanPrSourcesOnce,
    startPrSourceScanner,
    stopPrSourceScanner,
    evaluateReleaseTrainByRepoKey,
    startCapacityRuntime: (options?: CapacityRuntimeStartOptions) => capacityRuntime.start(options),
    disposeCapacityRuntime: () => capacityRuntime.dispose(),
    wakeCapacityRuntime: (reason?: IntakeWakeReason, options?: { readonly immediate?: boolean }) =>
      capacityRuntime.wake(reason, options),
    capacityHostId,
    deliveryRouting: deliveryRoutingService,
    startNodesConnector,
    stopNodesConnector,
    sampleCapacityOnce,
    startCapacitySampler,
    stopCapacitySampler,
    pollPendingQuestionsOnce,
    startPendingQuestionPoller,
    stopPendingQuestionPoller,
  };
}

export interface ProductionReleaseTrainTimerScheduler extends ReleaseTrainTimerScheduler {
  dispose(): void;
  pendingCount(): number;
}

export function createProductionReleaseTrainTimerScheduler(opts: {
  onWake: (repoKey: string) => Promise<void> | void;
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}): ProductionReleaseTrainTimerScheduler {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let disposed = false;
  const getNow = opts.now ?? (() => Date.now());
  const scheduleTimer = opts.setTimeoutFn ?? setTimeout;
  const cancelTimer = opts.clearTimeoutFn ?? clearTimeout;

  function cancelOneShot(repoKey: string): void {
    const existing = timers.get(repoKey);
    if (existing !== undefined) {
      cancelTimer(existing);
      timers.delete(repoKey);
    }
  }

  function scheduleOneShot(wakeAtMs: number, repoKey: string): void {
    if (disposed) return;
    cancelOneShot(repoKey);
    const rawDelay = Math.ceil(wakeAtMs - getNow());
    const delayMs = Math.max(0, Math.min(2_147_483_647, Number.isFinite(rawDelay) ? rawDelay : 0));
    const handle = scheduleTimer(() => {
      timers.delete(repoKey);
      if (disposed) return;
      void Promise.resolve(opts.onWake(repoKey)).catch(() => undefined);
    }, delayMs);
    handle.unref?.();
    timers.set(repoKey, handle);
  }

  function dispose(): void {
    disposed = true;
    for (const handle of timers.values()) {
      cancelTimer(handle);
    }
    timers.clear();
  }

  function pendingCount(): number {
    return timers.size;
  }

  return {
    scheduleOneShot,
    cancelOneShot,
    dispose,
    pendingCount,
  };
}

export function resolveDefaultReleaseTrainStorageDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.BB_HARNESS_STORAGE_DIR?.trim();
  if (explicit) return explicit;
  if (env.VITEST) return undefined;
  return join(homedir(), ".bb", "plugin-data", "harness-workflow", "release-train");
}

function parseBbConcurrencyLimitStatus(raw: unknown): ConcurrencyLimitStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as ConcurrencyLimitStatus;
}

function parseBbThreadsPage(raw: unknown): BbThreadsPage | null {
  if (Array.isArray(raw)) {
    return { threads: raw, nextCursor: null, hasMore: false };
  }
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const threads = Array.isArray(obj.threads) ? obj.threads : Array.isArray(obj.items) ? obj.items : null;
  if (!threads) return null;
  const nextCursor = typeof obj.nextCursor === "string" && obj.nextCursor.trim() !== "" ? obj.nextCursor.trim() : null;
  const hasMore = typeof obj.hasMore === "boolean" ? obj.hasMore : nextCursor !== null;
  return { threads, nextCursor, hasMore };
}

function hasRecognizedPoolEntryShape(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.state === "string" ||
    typeof entry.readyCount === "number" ||
    typeof entry.readyAccounts === "number" ||
    typeof entry.exhausted === "boolean"
  );
}

function parseBbPoolsSummary(raw: unknown): PoolsReadResult {
  const unknownShape: PoolsReadResult = {
    status: "unknown",
    reason: "pools_unknown",
    detail: "Formato desconhecido no resumo da pool de contas.",
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item) || !hasRecognizedPoolEntryShape(item as Record<string, unknown>)) {
        return unknownShape;
      }
    }
    return { status: "ok", pools: raw as RawPoolEntry[] };
  }
  if (!raw || typeof raw !== "object") return unknownShape;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.pools)) {
    for (const item of obj.pools) {
      if (!item || typeof item !== "object" || Array.isArray(item) || !hasRecognizedPoolEntryShape(item as Record<string, unknown>)) {
        return unknownShape;
      }
    }
    return { status: "ok", pools: obj.pools as RawPoolEntry[] };
  }
  const mapSource = obj.pools && typeof obj.pools === "object"
    ? (obj.pools as Record<string, unknown>)
    : obj.providers && typeof obj.providers === "object"
      ? (obj.providers as Record<string, unknown>)
      : null;
  if (!mapSource) return unknownShape;
  const pools: RawPoolEntry[] = [];
  for (const [poolKey, value] of Object.entries(mapSource)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return unknownShape;
    }
    const entry = value as Record<string, unknown>;
    if (!hasRecognizedPoolEntryShape(entry)) {
      return unknownShape;
    }
    const readyCount =
      typeof entry.readyCount === "number"
        ? entry.readyCount
        : typeof entry.readyAccounts === "number"
          ? entry.readyAccounts
          : 0;
    const exhausted = typeof entry.exhausted === "boolean" ? entry.exhausted : readyCount === 0;
    const usedPercent =
      typeof entry.usedPercent === "number"
        ? entry.usedPercent
        : typeof entry.minUsedPercent === "number"
          ? entry.minUsedPercent
          : null;
    const derivedState =
      typeof entry.state === "string"
        ? entry.state
        : exhausted || readyCount === 0
          ? "red"
          : usedPercent !== null && usedPercent >= 80
            ? "yellow"
            : "green";
    pools.push({ poolKey, ...entry, usedPercent, state: derivedState });
  }
  return { status: "ok", pools };
}

const defaultCapacityFsAdapter: FsAdapter = {
  readFileSync: (path, encoding) => nodeFs.readFileSync(path, encoding),
  realpathSync: (path) => nodeFs.realpathSync(path),
  lstatSync: (path) => nodeFs.lstatSync(path),
  statSync: (path, options) => (options?.bigint ? nodeFs.statSync(path, { bigint: true }) : nodeFs.statSync(path)),
  statfsSync: (path, options) => nodeFs.statfsSync(path, options),
};

export function createProductionCapacityDeps(options: {
  localHostId?: string;
  authorizedRoots?: readonly AuthorizedRootInput[];
  runBbJson?: (args: string[], signal?: AbortSignal) => Promise<string>;
  os?: OsAdapter;
  fs?: FsAdapter;
  enableBbCliProbes?: boolean;
} = {}): HarnessCapacityDeps {
  const hostId = resolveSafeCapacityHostId(options.localHostId);
  const runCli = options.runBbJson ?? runBbJson;
  const probeBb = options.enableBbCliProbes ?? (Boolean(options.runBbJson) || !process.env.VITEST);

  const sensorsDeps: CapacitySensorsDeps = {
    localHostId: hostId,
    os: options.os ?? nodeOs,
    fs: options.fs ?? defaultCapacityFsAdapter,
    readConcurrencyLimitStatus: async (signal) => {
      if (!probeBb) return null;
      try {
        const stdout = await runCli(["concurrency-limit", "status", "--json"], signal);
        return parseBbConcurrencyLimitStatus(JSON.parse(stdout));
      } catch {
        return null;
      }
    },
    listThreadsPage: async ({ cursor, limit, signal }) => {
      if (!probeBb) return null;
      try {
        const args = ["thread", "list", "--json", "--limit", String(limit)];
        if (cursor) args.push("--cursor", cursor);
        const stdout = await runCli(args, signal);
        return parseBbThreadsPage(JSON.parse(stdout));
      } catch {
        return null;
      }
    },
    readPools: async (signal) => {
      if (!probeBb) return null;
      try {
        const stdout = await runCli(["pool", "status", "--summary"], signal);
        return parseBbPoolsSummary(JSON.parse(stdout));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/locked|bloquead/i.test(msg)) {
          return {
            status: "unknown",
            reason: "pools_locked",
            detail: "Pool de contas bloqueada.",
          };
        }
        return {
          status: "unknown",
          reason: "pools_unknown",
          detail: "Não foi possível ler o estado da pool de contas.",
        };
      }
    },
  };

  return {
    hostId,
    authorizedRoots: options.authorizedRoots ? [...options.authorizedRoots] : [],
    sensorsDeps,
  };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    defaultLocale: { type: "string", label: "Default language (en or pt)", default: "en" },
    pendingQuestionAlertMinutes: {
      type: "number",
      label: "Minutes before an unanswered waiting-human question opens an Attention item",
      default: 10,
    },
    pendingQuestionPollIntervalMs: {
      type: "number",
      label: "Interval in milliseconds between read-only waiting-human polls",
      default: 60_000,
    },
    pendingQuestionPollBudgetMs: {
      type: "number",
      label: "Per-tick time budget in milliseconds for read-only waiting-human polling",
      default: 3_000,
    },
  });
  const {
    defaultLocale,
    pendingQuestionAlertMinutes,
    pendingQuestionPollIntervalMs,
    pendingQuestionPollBudgetMs,
  } = await settings.get();
  let active = true;
  const pluginDir = resolvePluginDir();
  const store = createHarnessStore(bb.storage.kv, (topic) => {
    if (active) bb.realtime.publish(HARNESS_CHANGED_CHANNEL, { topic });
  }, { pluginDir });
  const roleCatalogPath = resolveDefaultRoleCatalogPath(process.env);
  // Host configuration only. An RPC caller's cwd locates relative files but never authorizes them.
  const promptRoots = (process.env.BB_HARNESS_PROMPT_ROOTS ?? join(homedir(), "handoffs"))
    .split(delimiter).map((root) => root.trim()).filter(isAbsolute);
  let evaluateByRepoKey: ((repoKey: string) => Promise<void>) | null = null;
  const releaseTrainTimerScheduler = process.env.VITEST
    ? undefined
    : createProductionReleaseTrainTimerScheduler({
        onWake: async (repoKey) => {
          if (!active || !evaluateByRepoKey) return;
          await evaluateByRepoKey(repoKey);
        },
      });
  const {
    checkGuard, diagnostics, purgeMappedRoleOverrides, isWaveChildThread, setInteractionEventsState,
    scanPrSourcesOnce: _scanPrSourcesOnce, startPrSourceScanner, stopPrSourceScanner,
    evaluateReleaseTrainByRepoKey,
    startCapacityRuntime, disposeCapacityRuntime, wakeCapacityRuntime: _wakeCapacityRuntime,
    capacityHostId: _capacityHostId,
    deliveryRouting,
    startNodesConnector, stopNodesConnector,
    sampleCapacityOnce: _sampleCapacityOnce, startCapacitySampler, stopCapacitySampler,
    pollPendingQuestionsOnce: _pollPendingQuestionsOnce, startPendingQuestionPoller, stopPendingQuestionPoller,
    ...handlers
  } = createHarnessService({
    store, pluginDir, probe: createBbRuntimeProbe(bb), defaultLocale: localeSchema.safeParse(defaultLocale).data,
    pendingQuestionAlertMinutes: typeof pendingQuestionAlertMinutes === "number" && Number.isFinite(pendingQuestionAlertMinutes)
      ? Math.max(0, pendingQuestionAlertMinutes)
      : 10,
    pendingQuestionPollIntervalMs: typeof pendingQuestionPollIntervalMs === "number" && Number.isFinite(pendingQuestionPollIntervalMs)
      ? Math.max(5_000, Math.floor(pendingQuestionPollIntervalMs))
      : 60_000,
    pendingQuestionPollBudgetMs: typeof pendingQuestionPollBudgetMs === "number" && Number.isFinite(pendingQuestionPollBudgetMs)
      ? Math.max(20, Math.floor(pendingQuestionPollBudgetMs))
      : 3_000,
    kv: bb.storage.kv,
    publishRealtime: (channel, payload) => {
      if (active) bb.realtime.publish(channel, payload);
    },
    readThreadContext: readBbThreadContext, archiveThread: archiveBbThread,
    isThreadAlive: readBbThreadAlive,
    monitorThreadAlive: process.env.VITEST ? undefined : readBbThreadAlive,
    taskRoundStore: process.env.VITEST ? null : createBbTaskRoundStore(),
    harvestDir: process.env.BB_HARNESS_HARVEST_DIR ?? null,
    promptRoots, waveRoots: [join(homedir(), "handoffs")],
    listGraphStudioGraphs: cacheGraphStudioReader(readBbGraphStudioGraphs),
    listDiscoveredProjects: process.env.VITEST ? async () => ({ projects: [], warnings: [] }) : readBbDiscoveredProjects,
    roleCatalogPath,
    skillCatalogAuthorizedRoots: resolveDefaultSkillCatalogAuthorizedRoots(process.env),
    storageDir: resolveDefaultReleaseTrainStorageDir(process.env),
    releaseTrainTimerScheduler,
    capacityDeps: createProductionCapacityDeps({
      localHostId: process.env.BB_HOST_ID?.trim() || undefined,
      authorizedRoots: [pluginDir],
    }),
  });
  evaluateByRepoKey = evaluateReleaseTrainByRepoKey;
  await purgeMappedRoleOverrides();
  bb.rpc.register(cargoProvenanceContract, cargoProvenanceHandlers(pluginDir), { experimental_discoverable: true });
  bb.rpc.register(rpcContract, handlers);
  const service = {
    ...handlers, checkGuard, diagnostics, purgeMappedRoleOverrides, deliveryRouting,
    // The CLI prints the integrations, so it waits for the memoised probe; the RPC answers from the store at once.
    async get_overview(input: null) {
      await handlers.get_overview_runtime(null).catch(() => undefined);
      return handlers.get_overview(input);
    },
  };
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
  // Native pending-question wake-up. Items are opened only for threads that are children of an active
  // `onda-limitada` run (engine threads are reconciled by the engine under the same `interaction:<id>` key).
  const closedInteractions = new Set<string>();
  const rememberClosed = (id: string) => {
    closedInteractions.add(id);
    if (closedInteractions.size > 500) closedInteractions.delete(closedInteractions.values().next().value as string);
  };
  // Transitions are serialised per interaction id. A terminal state is recorded the moment it arrives, so a
  // `pending` still reading the graphs re-checks it (and `active`) right before writing, and `resolved` then
  // waits for any write already in flight before it dismisses the item.
  const interactionChains = new Map<string, Promise<void>>();
  const interactionEvent = async (payload: unknown) => {
    try {
      if (!active) return;
      const event = normalizeInteractionEvent(payload);
      if (!event || event.status === "resolving") return;
      const { interactionId, threadId, status } = event;
      const dedupeKey = `interaction:${interactionId}`;
      const terminal = status !== "pending";
      if (terminal) rememberClosed(interactionId);
      const step = async () => {
        try {
          if (!terminal) {
            if (closedInteractions.has(interactionId) || !active || !await isWaveChildThread(threadId)) return;
            if (closedInteractions.has(interactionId) || !active) return;
            await service.attention_add({
              kind: "blocker", severity: "high", source: "agent",
              title: "Pergunta pendente numa thread",
              detail: sanitizeAttentionText(event.question, 600),
              dedupeKey, replyThreadId: threadId,
            });
            return;
          }
          if (!active) return;
          const { items } = await service.attention_list({ status: "open" });
          const open = items.find((item) => item.dedupeKey === dedupeKey);
          if (open) await service.attention_resolve({ id: open.id, status: "dismissed" });
        } catch {
          // Provider telemetry is best effort; on-demand reconciliation still covers a missed event.
        }
      };
      const run = (interactionChains.get(interactionId) ?? Promise.resolve()).then(step);
      interactionChains.set(interactionId, run);
      await run;
      if (interactionChains.get(interactionId) === run) interactionChains.delete(interactionId);
    } catch {
      // Best effort.
    }
  };
  const stops: Array<() => unknown> = [];
  const unsubscribe = () => Promise.all(stops.map((stop) => stop()));
  let nativeSubscribed = false;
  let nativeError: string | null = null;
  let sdkSubscribeAttempted = false;
  let sdkError: string | null = null;

  const hostEvents = (bb as { events?: { on?: (event: string, handler: (payload: unknown) => unknown) => unknown } }).events;
  if (typeof hostEvents?.on === "function") {
    try {
      const stop = hostEvents.on("interaction.pending", (payload: unknown) => interactionEvent(payload));
      if (typeof stop === "function") stops.push(() => stop());
      nativeSubscribed = true;
    } catch (error) {
      nativeError = error instanceof Error ? error.message : String(error);
    }
  }

  try {
    const events = (bb.sdk as { events?: ContextSubscriber }).events;
    if (typeof events?.subscribe === "function") {
      sdkSubscribeAttempted = true;
      const track = (subscription: unknown) => Promise.resolve(subscription).then((stop) => {
        if (typeof stop !== "function") return false;
        if (!active) { void stop(); return false; }
        stops.push(() => stop());
        return true;
      }).catch(() => false);
      void track(events.subscribe("thread/contextWindowUsage/updated", watchEvent));
      void Promise.all(["system/interaction/lifecycle", "system/userQuestion/lifecycle"].map((name) => {
        try {
          return track(events.subscribe(name, interactionEvent));
        } catch {
          return Promise.resolve(false);
        }
      })).then((results) => {
        if (results.some(Boolean)) {
          setInteractionEventsState(
            "subscribed",
            nativeSubscribed
              ? "Subscribed to host interaction.pending and SDK lifecycle events; read-only waiting-human polling also active."
              : "Subscribed to SDK interaction lifecycle events; read-only waiting-human polling also active.",
          );
        } else if (!nativeSubscribed) {
          setInteractionEventsState(
            "polling",
            "SDK interaction event subscription returned no active listener; using budgeted read-only polling for unanswered waiting-human questions.",
          );
        }
      });
    }
  } catch (error) {
    sdkError = error instanceof Error ? error.message : String(error);
  }

  if (nativeSubscribed) {
    setInteractionEventsState(
      "subscribed",
      "Subscribed to host interaction.pending events; budgeted read-only polling also monitors unanswered waiting-human questions.",
    );
  } else if (!sdkSubscribeAttempted) {
    const reason = nativeError ?? sdkError ?? "host does not expose interaction event subscriptions in this BB version";
    setInteractionEventsState(
      "polling",
      `Event subscription unavailable (${reason}); using budgeted read-only polling for unanswered waiting-human questions.`,
    );
  }
  bb.cli.register({
    name: "harness",
    summary: "Plan and dispatch waves, track context and compliance, and manage workflow attention and guard rules",
    commands: harnessCliCommands,
    rendersHelp: true,
    run: (argv, context) => runHarnessCli(argv, { service, ...context, pluginDir }),
  });
  await startNodesConnector().catch(() => undefined);
  if (!process.env.VITEST) {
    startPrSourceScanner();
    startCapacitySampler();
    startPendingQuestionPoller();
    void startCapacityRuntime({ wakeImmediately: false }).catch(() => undefined);
  }
  bb.onDispose(async () => {
    active = false;
    stopPrSourceScanner();
    stopCapacitySampler();
    stopPendingQuestionPoller();
    stopNodesConnector();
    releaseTrainTimerScheduler?.dispose();
    await disposeCapacityRuntime();
    try { await unsubscribe(); } catch { /* Optional host subscription. */ }
  });
}
