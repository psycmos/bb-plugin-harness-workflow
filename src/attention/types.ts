import { z } from "zod";

export const AttentionKindSchema = z.enum(["decision", "finding", "blocker"]);
export const AttentionSeveritySchema = z.enum(["critical", "high", "medium", "info"]);
export const AttentionStatusSchema = z.enum(["open", "resolved", "dismissed"]);
export const ReplyThreadIdSchema = z.string().trim().max(120)
  .refine((value) => !value.startsWith("-") && !/[\x00-\x1f\s]/.test(value));

export const SafeThreadIdSchema = z.string().min(1).max(120)
  .refine((value) => !value.startsWith("-") && !/[\x00-\x1f\x7f-\x9f\s]/.test(value), "Invalid thread ID.");

export const AttentionOptionSchema = z.object({
  key: z.string().trim().min(1).max(24),
  label: z.string().trim().min(1).max(240),
  recommended: z.boolean().optional(),
});

export const AttentionItemSchema = z.object({
  id: z.string().min(1),
  kind: AttentionKindSchema,
  severity: AttentionSeveritySchema,
  status: AttentionStatusSchema,
  title: z.string().trim().min(1).max(160),
  detail: z.string().max(1500),
  taskKey: z.string().trim().max(40).nullable(),
  scope: z.string().trim().max(120).nullable(),
  evidence: z.string().trim().max(240).nullable(),
  blocksScope: z.string().trim().max(240).nullable(),
  options: z.array(AttentionOptionSchema).max(6),
  dedupeKey: z.string().trim().max(120).nullable(),
  source: z.enum(["cli", "ui", "agent", "wave"]),
  occurrences: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  selectedOption: z.string().trim().max(24).nullable(),
  resolutionNote: z.string().max(1000).nullable(),
  replyThreadId: ReplyThreadIdSchema.nullable().default(null),
  replyDeliveredAt: z.iso.datetime().nullable().default(null),
  replyDeliveryError: z.string().max(240).nullable().default(null),
});

export const CrewAttentionItemSchema = z.object({
  id: z.string().min(1),
  crew: z.string().min(1),
  member: z.string().min(1),
  projectId: z.string().min(1),
  kind: z.enum(["question", "escalated"]),
  title: z.string().min(1).max(240),
  detail: z.string().max(800),
  threadId: z.string().nullable(),
});

export const AttentionSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  dismissed: z.number().int().nonnegative(),
  openDecisions: z.number().int().nonnegative(),
  openFindings: z.number().int().nonnegative(),
  openBlockers: z.number().int().nonnegative(),
  crewPending: z.number().int().nonnegative(),
});

export type AttentionKind = z.infer<typeof AttentionKindSchema>;
export type AttentionSeverity = z.infer<typeof AttentionSeveritySchema>;
export type AttentionStatus = z.infer<typeof AttentionStatusSchema>;
export type AttentionOption = z.infer<typeof AttentionOptionSchema>;
export type AttentionItem = z.infer<typeof AttentionItemSchema>;
export type CrewAttentionItem = z.infer<typeof CrewAttentionItemSchema>;
export type AttentionSummary = z.infer<typeof AttentionSummarySchema>;

export type CreateAttentionInput = Pick<AttentionItem, "kind" | "severity" | "title" | "source">
  & Partial<Pick<AttentionItem, "detail" | "taskKey" | "scope" | "evidence" | "blocksScope" | "dedupeKey" | "replyThreadId">>
  & { options?: readonly AttentionOption[] };

export type ResolveAttentionInput = Pick<AttentionItem, "id" | "status">
  & Partial<Pick<AttentionItem, "selectedOption" | "resolutionNote">>;
