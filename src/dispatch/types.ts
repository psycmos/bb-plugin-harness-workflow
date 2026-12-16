import { z } from "zod";
import { SafeThreadIdSchema } from "../attention/types";
import type { ReworkBudgetDecision } from "../auditor/types";
import {
  profileIdSchema,
  tierSchema,
  triageRecordSchema,
  type CatalogModel,
  type LocalizedText,
  type ProfileId,
  type ReasoningLevel,
  type RoleId,
  type ServiceTier,
  type TaskAssignment,
  type Tier,
  type ValidationResult,
  type WaveAssignmentResult,
} from "../engine/types";
import {
  SkillRefSchema,
  type ResolvedSkillV1,
  type SkillCatalogV1,
  type SkillPolicyV1,
  type SkillRoleV1,
} from "../engine/skill-policy";
import type { ProfileStoreV1 } from "../server/project-profiles";
import type { SkillCatalogResult } from "../server/skill-catalog";
import type { AssignmentCascades } from "../engine/wave-selector";

const unitIdPattern = /^[A-Za-z0-9._-]{1,64}$/;
const controlChars = /[\x00-\x1f]/;
const projectIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => !value.startsWith("-") && !controlChars.test(value), "projectId must be a safe identifier");

export const DispatchModeSchema = z.enum(["wave-graph", "draft-pr", "readonly-artifact", "t1-fast"]);
export const DispatchUnitKindSchema = z.enum(["code", "readonly", "artifact"]);
export const DispatchOperationKindSchema = z.enum(["new-wave", "review", "rework", "cleanup"]);
export const DispatchWorkspaceModeSchema = z.enum(["new-worktree", "existing-workspace", "personal-workspace"]);
export const DispatchTriageRecordSchema = triageRecordSchema;
export const DispatchBlockedReasonSchema = z.enum([
  "context-budget",
  "rework-churn",
  "budget-unavailable",
  "thread-probe-unavailable",
  "legacy-reconciliation",
  "triage-approval",
  "missing-task-key",
  "invalid-owned-paths",
  "skill-resolution",
  "skill-catalog-unavailable",
]);

export const DispatchUnitInputSchema = z.object({
  id: z.string().trim().regex(unitIdPattern, "Unit id must match ^[A-Za-z0-9._-]{1,64}$"),
  title: z.string().trim().min(1).max(160),
  kind: DispatchUnitKindSchema.default("code"),
  tier: tierSchema.default("T2"),
  domain: z.string().trim().min(1).default("general"),
  ownedPaths: z.array(z.string()).default([]),
  verifyCmd: z.string().default("npm test"),
  projectId: projectIdSchema.optional(),
  workspacePath: z
    .string()
    .max(512)
    .refine((value) => !controlChars.test(value), "workspacePath must not contain control characters")
    .optional(),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !value.startsWith("-") && !controlChars.test(value), "baseBranch must be a valid git ref")
    .optional(),
  prompt: z.string().max(32_000).optional(),
  promptFile: z
    .string()
    .max(512)
    .refine((value) => !controlChars.test(value), "promptFile must not contain control characters")
    .optional(),
  extraSkills: z
    .array(z.string().trim().pipe(SkillRefSchema))
    .default([]),
}).refine(
  (unit) => Boolean(unit.prompt?.trim() || unit.promptFile?.trim()),
  { message: "Unit must provide a non-empty prompt or promptFile", path: ["prompt"] },
);

export const DispatchManifestSchema = z.object({
  coordinator: z.object({
    enabled: z.boolean().default(true),
    title: z.string().trim().min(1).max(160).optional(),
    threadId: SafeThreadIdSchema.optional(),
  }).optional(),
  taskKey: z.string().trim().max(40).nullable().optional(),
  title: z.string().trim().max(160).optional(),
  request: z.string().trim().min(1).max(4000),
  mode: DispatchModeSchema.default("draft-pr"),
  operationKind: DispatchOperationKindSchema.default("new-wave"),
  profile: profileIdSchema.default("balanced"),
  projectId: projectIdSchema.optional(),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !value.startsWith("-") && !controlChars.test(value), "baseBranch must be a valid git ref")
    .default("origin/main"),
  excludeProviders: z.array(z.string()).default([]),
  approvedByOwner: z.boolean().default(false),
  overrideContextLimit: z.string().trim().max(240).nullable().optional(),
  approvalId: z.string().trim().min(1).max(120).optional(),
  overrideReworkLimit: z.string().trim().max(240).nullable().optional(),
  priorRoundsUsed: z.union([
    z.number().int().min(0).max(20),
    z.record(z.string(), z.number().int().min(0).max(20)),
  ]).optional(),
  units: z.array(DispatchUnitInputSchema).min(1).max(16),
}).superRefine((manifest, ctx) => {
  const seen = new Set<string>();
  for (const [index, unit] of manifest.units.entries()) {
    if (seen.has(unit.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["units", index, "id"],
        message: `Duplicate unit id: ${unit.id}`,
      });
    } else {
      seen.add(unit.id);
    }
  }
  if (typeof manifest.priorRoundsUsed === "number" && manifest.units.length > 1) {
    ctx.addIssue({
      code: "custom",
      path: ["priorRoundsUsed"],
      message: "priorRoundsUsed must be a per-unit map when a manifest has multiple units",
    });
  }
});

export type DispatchMode = z.infer<typeof DispatchModeSchema>;
export type DispatchUnitKind = z.infer<typeof DispatchUnitKindSchema>;
export type DispatchOperationKind = z.infer<typeof DispatchOperationKindSchema>;
export type DispatchWorkspaceMode = z.infer<typeof DispatchWorkspaceModeSchema>;
export type DispatchBlockedReason = z.infer<typeof DispatchBlockedReasonSchema>;
export type DispatchTriageRecord = z.infer<typeof DispatchTriageRecordSchema>;
export type DispatchUnitInput = z.input<typeof DispatchUnitInputSchema>;
export type DispatchUnit = z.output<typeof DispatchUnitInputSchema>;
export type DispatchManifestInput = z.input<typeof DispatchManifestSchema>;
export type DispatchManifest = z.output<typeof DispatchManifestSchema>;

export type ResolvedUnitWorkspace = {
  mode: DispatchWorkspaceMode;
  target: string | null;
  spawnArgs: string[];
};

export type DispatchProjectProfilesInput = SkillPolicyV1 | ProfileStoreV1;

export type DispatchSkillCatalogSnapshot = SkillCatalogV1 | SkillCatalogResult;

export type DispatchSkillResolutionDigestMeta = {
  version: 1;
  policyRevision: number;
  resolutionDigest: string;
};

export type ResolveUnitSkillsOptions = {
  projectId?: string;
  providerId?: string;
  role?: SkillRoleV1;
  projectProfiles?: DispatchProjectProfilesInput;
  skillCatalogByProject?: Readonly<Record<string, DispatchSkillCatalogSnapshot>>;
};

export type ResolvedUnitSkills = {
  skillIds: string[];
  skillNames: string[];
  skillPaths: string[];
  resolvedSkills: ResolvedSkillV1[];
  policyRevision: number;
  resolutionDigest: string;
  promptAppendix: string;
};

export type SpawnArgvSpec = {
  title: string;
  provider: string;
  model: string;
  reasoningLevel: ReasoningLevel;
  serviceTier?: ServiceTier | null;
  workspace: ResolvedUnitWorkspace;
  kind: DispatchUnitKind;
  projectId?: string | null;
  promptFilePath: string;
  parentThreadId?: string | null;
};

export type DispatchReceiptUnitPayload = {
  id: string;
  title: string;
  kind: DispatchUnitKind;
  tier: Tier;
  domain: string;
  ownedPaths: string[];
  verifyCmd: string;
  workspaceMode: DispatchWorkspaceMode;
  workspaceTarget: string | null;
  projectId?: string;
  provider: string;
  model: string;
  lab: string;
  reasoningLevel: ReasoningLevel;
  serviceTier?: ServiceTier | null;
  requiresBlindReview: boolean;
  skillNames: string[];
  skillPolicyRevision?: number;
  skillResolutionDigest?: string;
};

export type DispatchReceiptPayload = {
  idempotencyKey?: string;
  mode: DispatchMode;
  operationKind: DispatchOperationKind;
  taskKey: string | null;
  profile: ProfileId;
  excludedProviders: string[];
  skillResolutionVersion?: 1;
  skillPolicyRevision?: number;
  skillResolutionDigest?: string;
  units: DispatchReceiptUnitPayload[];
  executionScope?: {
    parentThreadId: string | null;
    projectId: string | null;
    promptHashes: string[];
    coordinator?: NonNullable<DispatchManifest["coordinator"]>;
  };
};

export type ContextCheckDecision = {
  action: "allow" | "warn" | "block" | "overridden";
  reason: LocalizedText;
  level: "ok" | "soft" | "hard";
};

export type ContextCheckFn = (args: {
  operationKind: DispatchOperationKind;
  overrideReason: string | null;
}) => ContextCheckDecision;

export type PrepareDispatchDeps = {
  models?: readonly CatalogModel[];
  poolUsage?: Record<string, number>;
  roleOverrides?: Partial<Record<RoleId, string>>;
  /** Strict ON/OFF owner cascades forwarded to assignWave; omitted keeps the catalog ranking. */
  cascades?: AssignmentCascades;
  /** Owner opt-in for a second T3 reviewer lab, forwarded to assignWave; omitted keeps the legacy count. */
  dualReview?: boolean;
  pluginDir: string;
  /** Preloaded skill policy or project profiles snapshot for synchronous resolution via resolveSkillsV1. */
  projectProfiles?: DispatchProjectProfilesInput;
  /** Preloaded verified skill catalog snapshots keyed by bbProjectId for synchronous resolution. */
  skillCatalogByProject?: Readonly<Record<string, DispatchSkillCatalogSnapshot>>;
  promptDir?: string;
  promptFileContents?: Readonly<Record<string, Buffer | string>>;
  parentThreadId?: string | null;
  now?: Date;
  customVetoKeywords?: readonly string[];
  contextCheck?: ContextCheckFn;
  reworkCheck?: (args: {
    taskKey: string | null;
    operationKind: DispatchOperationKind;
    units: Array<{ id: string; ownedPaths: string[] }>;
    overrideReason: string | null;
  }) => ReworkBudgetDecision;
};

export type PreparedDispatchUnit = {
  id: string;
  title: string;
  kind: DispatchUnitKind;
  tier: Tier;
  domain: string;
  ownedPaths: string[];
  verifyCmd: string;
  workspace: ResolvedUnitWorkspace;
  skills: ResolvedUnitSkills;
  author: TaskAssignment["author"];
  reviewers: TaskAssignment["reviewers"];
  serviceTier?: ServiceTier | null;
  requiresBlindReview: boolean;
  promptFilePath: string;
  promptText: string;
  spawnArgs: string[];
  warnings: string[];
};

export type PrepareDispatchBlocked = {
  ready: false;
  blockedBy: DispatchBlockedReason;
  reason: string;
  contextDecision: ContextCheckDecision | null;
  reworkDecision?: ReworkBudgetDecision;
  triage: DispatchTriageRecord | null;
  validation: ValidationResult | null;
  excludedProviders: string[];
  warnings: string[];
};

export type PrepareDispatchReady = {
  ready: true;
  blockedBy: null;
  receiptId: string;
  receiptHash: string;
  idempotencyKey: string;
  skillResolutionVersion: 1;
  skillPolicyRevision: number;
  skillResolutionDigest: string;
  mode: DispatchMode;
  operationKind: DispatchOperationKind;
  taskKey: string | null;
  profile: ProfileId;
  triage: DispatchTriageRecord;
  contextDecision: ContextCheckDecision | null;
  reworkDecision?: ReworkBudgetDecision;
  validation: ValidationResult | null;
  excludedProviders: string[];
  lotReview: WaveAssignmentResult["lotReview"];
  units: PreparedDispatchUnit[];
  warnings: string[];
};

export type PrepareDispatchResult = PrepareDispatchBlocked | PrepareDispatchReady;
