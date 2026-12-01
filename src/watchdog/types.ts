import { z } from "zod";

export const ContextPolicySchema = z.enum(["progressive", "advisory", "strict"]);
export const ContextOperationKindSchema = z.enum(["new-wave", "review", "rework", "cleanup"]);

export const WatchdogConfigSchema = z.object({
  policy: ContextPolicySchema.default("progressive"),
  softTokens: z.number().int().min(10_000).default(150_000),
  softPercent: z.number().min(10).max(95).default(50),
  hardTokens: z.number().int().min(10_000).default(300_000),
  hardPercent: z.number().min(10).max(99).default(75),
  maxTrackedThreads: z.number().int().min(1).max(200).default(50),
  maxReworkRounds: z.number().int().min(1).max(10).default(3),
}).refine((config) => config.hardTokens >= config.softTokens, {
  path: ["hardTokens"],
  message: "The hard token limit must be at least the soft token limit.",
}).refine((config) => config.hardPercent >= config.softPercent, {
  path: ["hardPercent"],
  message: "The hard percentage limit must be at least the soft percentage limit.",
});

const contextUsage = {
  threadId: z.string().min(1).max(120),
  usedTokens: z.number().int().nonnegative(),
  modelContextWindow: z.number().int().positive(),
  percent: z.number().min(0).max(100),
};

export const ThreadContextSnapshotSchema = z.object({
  ...contextUsage,
  title: z.string().max(160).optional(),
  percent: contextUsage.percent.optional(),
  activeChildren: z.number().int().nonnegative().default(0),
  updatedAt: z.iso.datetime(),
}).transform((snapshot) => ({
  ...snapshot,
  percent: Math.min(100, Math.round((snapshot.usedTokens / snapshot.modelContextWindow) * 1000) / 10),
}));

const localizedText = z.object({ en: z.string(), pt: z.string() });

export const WatchdogEvaluationSchema = z.object({
  ...contextUsage,
  action: z.enum(["allow", "warn", "block", "overridden"]),
  level: z.enum(["ok", "soft", "hard"]),
  policy: ContextPolicySchema,
  operationKind: ContextOperationKindSchema,
  cleanBoundary: z.boolean(),
  overrideReason: z.string().max(240).nullable(),
  reason: localizedText,
  recommendation: localizedText,
});

export type ContextPolicy = z.infer<typeof ContextPolicySchema>;
export type ContextOperationKind = z.infer<typeof ContextOperationKindSchema>;
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;
export type WatchdogConfigInput = z.input<typeof WatchdogConfigSchema>;
export type ThreadContextSnapshot = z.infer<typeof ThreadContextSnapshotSchema>;
export type ThreadContextSnapshotInput = z.input<typeof ThreadContextSnapshotSchema>;
export type WatchdogEvaluation = z.infer<typeof WatchdogEvaluationSchema>;

export interface WatchdogEvaluationOptions {
  operationKind?: ContextOperationKind;
  overrideReason?: string | null;
}
