import { z } from "zod";
import { SafeThreadIdSchema } from "../attention/types.js";
import { ContextOperationKindSchema } from "../watchdog/types.js";

const requiredText = z.string().min(1);
const reviewerLab = z.string().trim().min(1).max(120);
const ReviewVerdictSchema = z.enum(["PASS", "REWORK", "CHURN"]);

export const DispatchReceiptUnitSchema = z.object({
  id: requiredText,
  kind: z.enum(["code", "readonly", "artifact"]),
  title: requiredText,
  ownedPaths: z.array(z.string()).default([]),
  tier: z.enum(["T1", "T2", "T3"]),
  domain: requiredText,
  authorModelId: requiredText,
  authorLab: requiredText,
  serviceTier: z.enum(["default", "fast"]).nullable().optional(),
  reviewerModelIds: z.array(z.string()),
  workspaceMode: z.enum(["new-worktree", "existing-workspace", "personal-workspace"]),
  workspaceTarget: z.string().nullable(),
  injectedSkills: z.array(z.string()),
  requiresBlindReview: z.boolean(),
  spawnedThreadId: z.string().nullable(),
  reviewCompleted: z.boolean().default(false),
  reviewVerdict: ReviewVerdictSchema.nullable().default(null),
  reviewerLab: reviewerLab.nullable().default(null),
  reviewerThreadId: z.string().nullable().default(null),
  // Every distinct reviewer thread seen on this unit, so a failed archive is retried after later rounds.
  reviewerThreadIds: z.array(SafeThreadIdSchema).default([]),
});

export const DispatchReceiptSchema = z.object({
  id: requiredText,
  receiptHash: z.string().regex(/^[a-f0-9]{64}$/i),
  createdAt: z.iso.datetime(),
  mode: z.enum(["wave-graph", "draft-pr", "readonly-artifact", "t1-fast"]),
  operationKind: ContextOperationKindSchema,
  taskKey: z.string().nullable(),
  profile: z.enum(["economy", "balanced", "quality"]),
  excludedProviders: z.array(z.string()),
  executed: z.boolean(),
  coordinatorThreadId: z.string().nullable().default(null),
  archivedThreadIds: z.array(z.string()).optional(),
  overrideContextReason: z.string().nullable(),
  overrideApprovalId: z.string().nullable().default(null),
  overrideReworkReason: z.string().trim().max(240).nullable().default(null),
  units: z.array(DispatchReceiptUnitSchema),
});

export const ComplianceFindingKindSchema = z.enum([
  "context-soft", "context-hard", "context-override", "untracked-spawn", "missing-blind-review", "guard-bypass",
  "triage-approval", "rework-churn", "rework-override", "dry-bypass-suspect",
]);

const localizedText = z.object({ en: z.string(), pt: z.string() });
export const ReworkBudgetDecisionSchema = z.object({
  action: z.enum(["allow", "block", "overridden"]),
  maxReworkRounds: z.number().int().min(1).max(10),
  exceededUnits: z.array(z.object({
    unitId: requiredText,
    priorRounds: z.number().int().nonnegative(),
    matchedReceiptIds: z.array(z.string()),
  })),
  reason: localizedText,
  overrideReason: z.string().max(240).nullable(),
});
export type ReworkBudgetDecision = z.infer<typeof ReworkBudgetDecisionSchema>;

export const ComplianceFindingSchema = z.object({
  id: requiredText,
  timestamp: z.iso.datetime(),
  kind: ComplianceFindingKindSchema,
  severity: z.enum(["critical", "high", "medium", "info"]),
  threadId: z.string().nullable(),
  taskKey: z.string().nullable(),
  receiptId: z.string().nullable(),
  dedupeKey: requiredText,
  title: localizedText,
  detail: localizedText,
});

const count = z.number().int().nonnegative();
export const ComplianceSummarySchema = z.object({
  totalReceipts: count,
  executedReceipts: count,
  pendingBlindReviews: count,
  driftFindings: count,
  contextBreaches: count,
  overrideCount: count,
});

export const ReceiptUnitReviewSchema = z.object({
  receiptId: requiredText,
  unitId: requiredText,
  verdict: ReviewVerdictSchema,
  reviewerLab,
  reviewerThreadId: SafeThreadIdSchema.nullish(),
  archiveCompleted: z.boolean().optional(),
  archiveSuperseded: z.boolean().optional(),
});

export type DispatchReceiptUnit = z.infer<typeof DispatchReceiptUnitSchema>;
export type DispatchReceipt = z.infer<typeof DispatchReceiptSchema>;
export type ComplianceFindingKind = z.infer<typeof ComplianceFindingKindSchema>;
export type ComplianceFinding = z.infer<typeof ComplianceFindingSchema>;
export type ComplianceSummary = z.infer<typeof ComplianceSummarySchema>;
export type ReceiptUnitReview = z.infer<typeof ReceiptUnitReviewSchema>;
export type ComplianceFindingInput = Omit<ComplianceFinding, "id"> & { id?: string };
