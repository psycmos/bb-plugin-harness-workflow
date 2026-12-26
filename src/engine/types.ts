import { z } from "zod";

const nonBlank = z.string().trim().min(1);
const positiveInteger = z.number().int().positive();

export const localeSchema = z.enum(["en", "pt"]);
export const tierSchema = z.enum(["T1", "T2", "T3"]);
export const profileIdSchema = z.enum(["balanced", "economy", "quality"]);
export const roleIdSchema = z.enum([
  "firstMate", "coordinator", "integrator", "reviewer", "worker", "triager", "arbiter", "director", "planner",
]);
export const reasoningLevelSchema = z.string().trim().min(1).max(40).regex(/^[a-z0-9][a-z0-9._-]*$/i);
export const serviceTierSchema = z.enum(["default", "fast"]);
export const modelClassSchema = z.enum(["fast", "balanced", "frontier"]);
export const localizedTextSchema = z.strictObject({ en: nonBlank, pt: nonBlank });

export const catalogModelSchema = z.strictObject({
  id: nonBlank,
  provider: nonBlank,
  model: nonBlank,
  lab: nonBlank,
  modelClass: modelClassSchema,
  tiers: z.array(tierSchema),
  reviewerTiers: z.array(tierSchema),
  quotaBurn: z.number().nonnegative(),
  qualityScore: z.number().nonnegative(),
  label: nonBlank,
  usageNote: localizedTextSchema,
  whenToUse: localizedTextSchema,
  whenNotToUse: localizedTextSchema,
  dynamic: z.boolean().optional(),
  supportedReasoningEfforts: z.array(nonBlank).optional(),
  defaultReasoningEffort: nonBlank.optional(),
  supportedServiceTiers: z.array(nonBlank).optional(),
});

export const roleGuideEntrySchema = z.strictObject({
  id: roleIdSchema,
  order: z.number().int().nonnegative(),
  title: localizedTextSchema,
  subtitle: localizedTextSchema,
  responsibility: localizedTextSchema,
  recommendation: localizedTextSchema,
  guarantees: localizedTextSchema,
  manualOnly: z.boolean().optional(),
});

export const teamTemplateSchema = z.strictObject({
  id: nonBlank,
  name: localizedTextSchema,
  badge: localizedTextSchema,
  description: localizedTextSchema,
  profile: profileIdSchema,
  roles: z.object({
    coordinator: nonBlank, integrator: nonBlank, reviewer: nonBlank,
    worker: nonBlank, triager: nonBlank, arbiter: nonBlank,
    director: nonBlank.optional(), planner: nonBlank.optional(),
  }).strict(),
});

export const planTaskSchema = z.strictObject({
  id: nonBlank,
  title: nonBlank,
  tier: tierSchema,
  domain: nonBlank,
  dependsOn: z.array(nonBlank),
  ownedPaths: z.array(z.string()),
  verifyCmd: z.string(),
});

export const planWaveSchema = z.strictObject({
  number: positiveInteger,
  tasks: z.array(planTaskSchema).min(1),
});

export const planContractSchema = z.strictObject({
  version: z.literal(1),
  taskKey: nonBlank,
  projectId: nonBlank.optional(),
  profile: profileIdSchema,
  maxParallelSlots: positiveInteger,
  waves: z.array(planWaveSchema).min(1),
});

export const validationResultSchema = z.strictObject({
  valid: z.boolean(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  stats: z.strictObject({
    waveCount: z.number().int().nonnegative(),
    taskCount: z.number().int().nonnegative(),
    t3Count: z.number().int().nonnegative(),
    uniqueOwnedPaths: z.number().int().nonnegative(),
  }),
});

const reviewIdentitySchema = z.strictObject({
  modelId: nonBlank,
  lab: nonBlank,
  reasoning: reasoningLevelSchema,
  serviceTier: serviceTierSchema.nullable().optional(),
});

const assignedReviewerSchema = reviewIdentitySchema.extend({ provider: nonBlank, model: nonBlank });

export const taskAssignmentSchema = z.strictObject({
  taskId: nonBlank,
  title: nonBlank,
  tier: tierSchema,
  domain: nonBlank,
  ownedPaths: z.array(z.string()),
  verifyCmd: nonBlank,
  author: assignedReviewerSchema.extend({ score: z.number() }),
  reviewers: z.array(assignedReviewerSchema),
  warnings: z.array(z.string()),
});

export const waveAssignmentResultSchema = z.strictObject({
  taskKey: nonBlank,
  wave: positiveInteger,
  profile: profileIdSchema,
  excludedProviders: z.array(nonBlank).optional(),
  assignments: z.array(taskAssignmentSchema),
  lotReview: z.strictObject({
    maxTier: tierSchema,
    neededReviewers: positiveInteger,
    authorLabs: z.array(nonBlank),
    reviewers: z.array(reviewIdentitySchema),
    warnings: z.array(z.string()),
  }),
});

export const triageVariantSchema = z.enum(["direct", "short_sequence", "wave_lot", "read_only", "suspended"]);

export const triageRecordSchema = z.strictObject({
  id: nonBlank,
  timestamp: z.iso.datetime(),
  request: z.string(),
  variant: triageVariantSchema,
  tier: tierSchema,
  confidence: z.number().min(0).max(1),
  flags: z.strictObject({
    readOnly: z.boolean(),
    reservedEffect: z.boolean(),
    configuration: z.boolean(),
    securitySensitive: z.boolean(),
  }),
  vetoReasons: z.array(nonBlank),
  questions: z.array(localizedTextSchema),
  recommendedProfile: profileIdSchema,
  suggestedSkills: z.array(nonBlank),
  latencyMs: z.number().nonnegative(),
  mode: z.literal("shadow"),
});

export type Locale = z.infer<typeof localeSchema>;
export type Tier = z.infer<typeof tierSchema>;
export type ProfileId = z.infer<typeof profileIdSchema>;
export type RoleId = z.infer<typeof roleIdSchema>;
export type ReasoningLevel = z.infer<typeof reasoningLevelSchema>;
export type ServiceTier = z.infer<typeof serviceTierSchema>;
export type LocalizedText = z.infer<typeof localizedTextSchema>;
export type ModelClass = z.infer<typeof modelClassSchema>;
export type CatalogModel = z.infer<typeof catalogModelSchema>;
export type RoleGuideEntry = z.infer<typeof roleGuideEntrySchema>;
export type TeamTemplate = z.infer<typeof teamTemplateSchema>;
export type PlanTask = z.infer<typeof planTaskSchema>;
export type PlanWave = z.infer<typeof planWaveSchema>;
export type PlanContract = z.infer<typeof planContractSchema>;
export type ValidationResult = z.infer<typeof validationResultSchema>;
export type TaskAssignment = z.infer<typeof taskAssignmentSchema>;
export type WaveAssignmentResult = z.infer<typeof waveAssignmentResultSchema>;
export type TriageVariant = z.infer<typeof triageVariantSchema>;
export type TriageRecord = z.infer<typeof triageRecordSchema>;
