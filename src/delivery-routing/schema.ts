import { z } from "zod";
import { CommandSpecSchema, isSafeCommandArg, isSafeProgramName } from "../release-train/schema";

export const DELIVERY_ROUTING_KEY = "harness:delivery-routing" as const;

const nonBlank = z.string().trim().min(1);
const hasTraversal = (value: string) => /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value);

export const SafeIdentifierSchema = nonBlank
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Identifier must start with an alphanumeric character and use only [a-z0-9._-]");

export const ProjectIdKeySchema = nonBlank
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._:-]*$/i, "Project identifier contains unsupported characters");

export const MemberAddressSchema = nonBlank
  .max(160)
  .regex(/^[a-z0-9._-]+@[a-z0-9._-]+$/i, "Member address must be in the form <member>@<crew>");

export const SafeProgramSchema = nonBlank.max(256).refine(isSafeProgramName, {
  message: "Program name is forbidden or contains unsafe characters",
});

export const SafeArgSchema = z.string().max(1024).refine(isSafeCommandArg, {
  message: "Command argument contains forbidden shell metacharacters",
});

export const SafeRelativePathSchema = nonBlank
  .max(256)
  .refine(
    (path) => path.startsWith("/") && !path.startsWith("//") && !/[?#\\\s\x00-\x1f]/.test(path) && !hasTraversal(path),
    { message: "Path must be a clean relative HTTP path starting with /" },
  );

function refineCommandSpec(
  cmd: { program: string; args: readonly string[]; timeoutMs: number },
  ctx: z.RefinementCtx,
): void {
  const checked = CommandSpecSchema.safeParse({
    program: cmd.program,
    args: [...cmd.args],
    timeoutMs: cmd.timeoutMs,
  });
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      ctx.addIssue({
        code: "custom",
        path: issue.path,
        message: issue.message,
      });
    }
  }
}

export const CrewMemberTargetSchema = z.strictObject({
  kind: z.literal("crew-member"),
  crew: nonBlank.max(120),
  memberAddress: MemberAddressSchema,
  projectId: nonBlank.max(120).nullable().optional(),
});

export const EphemeralIntegratorTargetSchema = z.strictObject({
  kind: z.literal("ephemeral-integrator-thread"),
  modelOverride: nonBlank.max(160).nullable().optional(),
});

export const SealLocalTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("deterministic-seal") }),
  CrewMemberTargetSchema,
  EphemeralIntegratorTargetSchema,
]);

export const MergeMainTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("release-train") }),
  CrewMemberTargetSchema,
  EphemeralIntegratorTargetSchema,
]);

export const DEFAULT_READBACK_PATHS = ["/saude", "/metrics", "/ao-vivo"] as const;

export const PackageInstallPreconditionsSchema = z.strictObject({
  requireChecksumFile: z.boolean().default(true),
  requireDefesa: z.boolean().default(true),
  requireZeroActiveJobs: z.boolean().default(true),
  requireBackup: z.boolean().default(true),
  readbackPaths: z.array(SafeRelativePathSchema).min(1).max(16).default([...DEFAULT_READBACK_PATHS]),
  rollbackProgram: SafeProgramSchema.nullable().default(null),
});

export const DEFAULT_PACKAGE_INSTALL_PRECONDITIONS: z.infer<typeof PackageInstallPreconditionsSchema> = {
  requireChecksumFile: true,
  requireDefesa: true,
  requireZeroActiveJobs: true,
  requireBackup: true,
  readbackPaths: [...DEFAULT_READBACK_PATHS],
  rollbackProgram: null,
};

export const DeployProdTargetSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("graph-studio-flow"),
      graphId: nonBlank.max(120),
      projectId: nonBlank.max(120).nullable().optional(),
    }),
    CrewMemberTargetSchema,
    z.strictObject({
      kind: z.literal("external-command"),
      program: SafeProgramSchema,
      args: z.array(SafeArgSchema).default([]),
      timeoutMs: z.int().min(1_000).max(3_600_000).default(900_000),
    }),
    z.strictObject({
      kind: z.literal("package-install"),
      program: SafeProgramSchema,
      args: z.array(SafeArgSchema).default([]),
      timeoutMs: z.int().min(1_000).max(3_600_000).default(900_000),
      preconditions: PackageInstallPreconditionsSchema.default(() => ({
        ...DEFAULT_PACKAGE_INSTALL_PRECONDITIONS,
        readbackPaths: [...DEFAULT_READBACK_PATHS],
      })),
    }),
    z.strictObject({ kind: z.literal("disabled") }),
  ])
  .superRefine((target, ctx) => {
    if (target.kind === "external-command" || target.kind === "package-install") {
      refineCommandSpec(target, ctx);
    }
  });

export const HoldUntilSchema = z.strictObject({
  allOf: z.array(nonBlank.max(120)).min(1).max(32),
});

export const ProjectDeliveryRoutingSchema = z.strictObject({
  domain: SafeIdentifierSchema.nullable().default(null),
  preferredNode: SafeIdentifierSchema.nullable().default(null),
  capabilities: z.array(SafeIdentifierSchema).max(32).default([]),
  holdUntil: HoldUntilSchema.nullable().default(null),
  sealLocal: SealLocalTargetSchema.nullable().default(null),
  sealLocalSmokeFallback: CrewMemberTargetSchema.nullable().default(null),
  mergeMain: MergeMainTargetSchema.nullable().default(null),
  deployProd: DeployProdTargetSchema.nullable().default(null),
  legacyIntegrator: CrewMemberTargetSchema.nullable().default(null),
});

export const DeliveryRoutingStoreV1Schema = z.strictObject({
  version: z.literal(1),
  revision: z.int().min(0),
  projects: z.record(ProjectIdKeySchema, ProjectDeliveryRoutingSchema),
});

export const DeliveryModeSchema = z.enum([
  "local-only",
  "queued-train",
  "draft-pr",
  "pushed",
  "published",
]);

export const SmokeModeSchema = z.enum(["off", "optional", "required"]);

export const DeliveryProfileSchema = z.enum([
  "seal-local",
  "merge-main",
  "deploy-prod",
]);

export const RoutingProfileSlotSchema = z.enum([
  "seal-local",
  "seal-local-smoke-fallback",
  "merge-main",
  "deploy-prod",
  "legacy",
]);

export const RoutingResolveInputSchema = z.strictObject({
  bbProjectId: ProjectIdKeySchema,
  deliveryMode: DeliveryModeSchema,
  targetRef: nonBlank.max(256),
  smoke: SmokeModeSchema.default("off"),
  satisfiedMilestones: z.array(nonBlank.max(120)).max(64).optional(),
  hasReleaseTrainConfig: z.boolean().optional(),
});

export const DeployPreconditionsStateSchema = z.strictObject({
  checksumVerified: z.boolean(),
  defesaPresent: z.boolean(),
  activeJobsCount: z.int().min(0),
  backupVerified: z.boolean(),
  readbackOk: z.boolean(),
  runsActivosEmpty: z.boolean().default(true),
});

export type CrewMemberTarget = z.infer<typeof CrewMemberTargetSchema>;
export type EphemeralIntegratorTarget = z.infer<typeof EphemeralIntegratorTargetSchema>;
export type SealLocalTarget = z.infer<typeof SealLocalTargetSchema>;
export type MergeMainTarget = z.infer<typeof MergeMainTargetSchema>;
export type PackageInstallPreconditions = z.infer<typeof PackageInstallPreconditionsSchema>;
export type DeployProdTarget = z.infer<typeof DeployProdTargetSchema>;
export type HoldUntil = z.infer<typeof HoldUntilSchema>;
export type ProjectDeliveryRouting = z.infer<typeof ProjectDeliveryRoutingSchema>;
export type DeliveryRoutingStoreV1 = z.infer<typeof DeliveryRoutingStoreV1Schema>;
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;
export type SmokeMode = z.infer<typeof SmokeModeSchema>;
export type DeliveryProfile = z.infer<typeof DeliveryProfileSchema>;
export type RoutingProfileSlot = z.infer<typeof RoutingProfileSlotSchema>;
export type RoutingResolveInput = z.input<typeof RoutingResolveInputSchema>;
export type DeployPreconditionsState = z.input<typeof DeployPreconditionsStateSchema>;
export type ResolvedDeliveryExecutor = SealLocalTarget | MergeMainTarget | DeployProdTarget;

export function createEmptyProjectDeliveryRouting(): ProjectDeliveryRouting {
  return {
    domain: null,
    preferredNode: null,
    capabilities: [],
    holdUntil: null,
    sealLocal: null,
    sealLocalSmokeFallback: null,
    mergeMain: null,
    deployProd: null,
    legacyIntegrator: null,
  };
}

export function createDefaultDeliveryRoutingStore(): DeliveryRoutingStoreV1 {
  return {
    version: 1,
    revision: 0,
    projects: {},
  };
}
