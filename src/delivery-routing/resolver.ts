import { createHash } from "node:crypto";
import {
  DEFAULT_PACKAGE_INSTALL_PRECONDITIONS,
  DeployPreconditionsStateSchema,
  PackageInstallPreconditionsSchema,
  RoutingResolveInputSchema,
  type DeliveryProfile,
  type DeliveryRoutingStoreV1,
  type DeployPreconditionsState,
  type PackageInstallPreconditions,
  type ProjectDeliveryRouting,
  type ResolvedDeliveryExecutor,
  type RoutingResolveInput,
} from "./schema";

const PROTECTED_LOCAL_REFS = new Set([
  "refs/heads/main",
  "refs/heads/master",
  "refs/heads/head",
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export type RoutingResolveErrorCode =
  | "invalid_input"
  | "project_routing_unconfigured"
  | "project_routing_held"
  | "invalid_local_main_target"
  | "invalid_target_ref"
  | "smoke_required_no_agent_sealer"
  | "release_train_unconfigured"
  | "deploy_prod_disabled";

export interface RoutingResolveSuccess {
  readonly version: 1;
  readonly ok: true;
  readonly bbProjectId: string;
  readonly revision: number;
  readonly profile: DeliveryProfile;
  readonly executor: ResolvedDeliveryExecutor;
  readonly fallbackMemberAddress: string | null;
  readonly domain: string | null;
  readonly preferredNode: string | null;
  readonly capabilities: string[];
  readonly routeDigest: string;
  readonly source: "plugin";
}

export interface RoutingResolveFailure {
  readonly version: 1;
  readonly ok: false;
  readonly code: RoutingResolveErrorCode;
  readonly reason: string;
  readonly bbProjectId: string;
  readonly revision: number;
  readonly profile: DeliveryProfile | null;
  readonly missingMilestones?: string[];
  readonly source: "plugin";
}

export type RoutingResolveResult = RoutingResolveSuccess | RoutingResolveFailure;

export type DeployPreconditionFailure =
  | "checksum_unverified"
  | "defesa_missing"
  | "active_jobs_running"
  | "backup_missing"
  | "readback_not_verified"
  | "active_runs_present";

export interface DeployPreconditionsResult {
  readonly ok: boolean;
  readonly missing: DeployPreconditionFailure[];
  readonly faltam: DeployPreconditionFailure[];
}

export function isProtectedMainRef(targetRef: string): boolean {
  return PROTECTED_LOCAL_REFS.has(targetRef.trim().toLowerCase());
}

export function isLocalNonMainRef(targetRef: string): boolean {
  const ref = targetRef.trim();
  if (!ref.startsWith("refs/heads/")) return false;
  if (isProtectedMainRef(ref)) return false;
  const branch = ref.slice("refs/heads/".length);
  if (!branch || branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/")) return false;
  if (branch.endsWith(".lock") || branch.includes("..") || branch.includes("//") || branch.includes("@{")) return false;
  if (CONTROL_CHAR_RE.test(branch) || /\s/.test(branch)) return false;
  return /^[A-Za-z0-9._/-]+$/.test(branch);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

export function computeRouteDigest(payload: {
  bbProjectId: string;
  revision: number;
  profile: DeliveryProfile;
  executor: ResolvedDeliveryExecutor;
  fallbackMemberAddress: string | null;
  domain: string | null;
  preferredNode: string | null;
  capabilities: readonly string[];
}): string {
  const canonical = JSON.stringify(canonicalize({ version: 1, ...payload }));
  return createHash("sha256").update(canonical).digest("hex");
}

function fail(
  bbProjectId: string,
  revision: number,
  profile: DeliveryProfile | null,
  code: RoutingResolveErrorCode,
  reason: string,
  extra?: { missingMilestones?: string[] },
): RoutingResolveFailure {
  return {
    version: 1,
    ok: false,
    code,
    reason,
    bbProjectId,
    revision,
    profile,
    ...(extra?.missingMilestones ? { missingMilestones: extra.missingMilestones } : {}),
    source: "plugin",
  };
}

export function resolveProjectDeliveryRoute(
  store: DeliveryRoutingStoreV1,
  rawInput: RoutingResolveInput,
): RoutingResolveResult {
  const parsed = RoutingResolveInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const projectId = typeof (rawInput as { bbProjectId?: unknown })?.bbProjectId === "string"
      ? (rawInput as { bbProjectId: string }).bbProjectId
      : "";
    return fail(
      projectId,
      store.revision,
      null,
      "invalid_input",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; "),
    );
  }

  const input = parsed.data;
  const project: ProjectDeliveryRouting | undefined = store.projects[input.bbProjectId];
  if (!project) {
    return fail(
      input.bbProjectId,
      store.revision,
      null,
      "project_routing_unconfigured",
      `No delivery routing configured for project "${input.bbProjectId}".`,
    );
  }

  if (project.holdUntil) {
    const satisfied = new Set(input.satisfiedMilestones ?? []);
    const missingMilestones = project.holdUntil.allOf.filter((milestone) => !satisfied.has(milestone));
    if (missingMilestones.length > 0) {
      return fail(
        input.bbProjectId,
        store.revision,
        null,
        "project_routing_held",
        `Project routing is held until milestones are live: ${missingMilestones.join(", ")}.`,
        { missingMilestones },
      );
    }
  }

  let profile: DeliveryProfile;
  if (input.deliveryMode === "local-only" || input.deliveryMode === "queued-train") {
    if (isProtectedMainRef(input.targetRef)) {
      return fail(
        input.bbProjectId,
        store.revision,
        "seal-local",
        "invalid_local_main_target",
        `Delivery mode "${input.deliveryMode}" must never target protected ref "${input.targetRef}".`,
      );
    }
    if (!isLocalNonMainRef(input.targetRef)) {
      return fail(
        input.bbProjectId,
        store.revision,
        "seal-local",
        "invalid_target_ref",
        `Target ref "${input.targetRef}" is not a valid non-main local branch ref.`,
      );
    }
    profile = "seal-local";
  } else if (input.deliveryMode === "draft-pr" || input.deliveryMode === "pushed") {
    profile = "merge-main";
  } else {
    profile = "deploy-prod";
  }

  let executor: ResolvedDeliveryExecutor | null = null;
  if (profile === "seal-local") {
    if (input.smoke === "required" && project.sealLocal?.kind === "deterministic-seal") {
      executor = project.sealLocalSmokeFallback ?? project.legacyIntegrator;
      if (!executor) {
        return fail(
          input.bbProjectId,
          store.revision,
          profile,
          "smoke_required_no_agent_sealer",
          "Smoke is required and sealLocal is deterministic-seal, but neither sealLocalSmokeFallback nor legacyIntegrator is configured.",
        );
      }
    } else {
      executor = project.sealLocal ?? project.legacyIntegrator;
    }
  } else if (profile === "merge-main") {
    executor = project.mergeMain ?? project.legacyIntegrator;
    if (executor?.kind === "release-train" && input.hasReleaseTrainConfig === false) {
      return fail(
        input.bbProjectId,
        store.revision,
        profile,
        "release_train_unconfigured",
        `Project "${input.bbProjectId}" routes merge-main to release-train, but no valid ReleaseTrainRepoConfig is configured.`,
      );
    }
  } else {
    executor = project.deployProd ?? project.legacyIntegrator;
    if (executor?.kind === "disabled") {
      return fail(
        input.bbProjectId,
        store.revision,
        profile,
        "deploy_prod_disabled",
        `Production deploy routing is explicitly disabled for project "${input.bbProjectId}".`,
      );
    }
  }

  if (!executor) {
    return fail(
      input.bbProjectId,
      store.revision,
      profile,
      "project_routing_unconfigured",
      `No executor or legacyIntegrator configured for profile "${profile}" on project "${input.bbProjectId}".`,
    );
  }

  const fallbackMemberAddress =
    project.legacyIntegrator?.memberAddress ??
    (executor.kind === "crew-member" ? executor.memberAddress : null);
  const capabilities = [...project.capabilities];
  const routeDigest = computeRouteDigest({
    bbProjectId: input.bbProjectId,
    revision: store.revision,
    profile,
    executor,
    fallbackMemberAddress,
    domain: project.domain,
    preferredNode: project.preferredNode,
    capabilities,
  });

  return {
    version: 1,
    ok: true,
    bbProjectId: input.bbProjectId,
    revision: store.revision,
    profile,
    executor: structuredClone(executor),
    fallbackMemberAddress,
    domain: project.domain,
    preferredNode: project.preferredNode,
    capabilities,
    routeDigest,
    source: "plugin",
  };
}

/**
 * Convenience alias matching the specification's `resolverPerfil(projecto, lote)` seam.
 */
export function resolverPerfil(
  projecto: { store: DeliveryRoutingStoreV1; bbProjectId: string },
  lote: Omit<RoutingResolveInput, "bbProjectId">,
): RoutingResolveResult {
  return resolveProjectDeliveryRoute(projecto.store, {
    ...lote,
    bbProjectId: projecto.bbProjectId,
  });
}

export function checkDeployPreconditions(
  rawState: DeployPreconditionsState,
  rawPolicy?: Partial<PackageInstallPreconditions>,
): DeployPreconditionsResult {
  const state = DeployPreconditionsStateSchema.parse(rawState);
  const policy = PackageInstallPreconditionsSchema.parse({
    ...DEFAULT_PACKAGE_INSTALL_PRECONDITIONS,
    ...(rawPolicy ?? {}),
  });

  const missing: DeployPreconditionFailure[] = [];
  if (policy.requireChecksumFile && !state.checksumVerified) {
    missing.push("checksum_unverified");
  }
  if (policy.requireDefesa && !state.defesaPresent) {
    missing.push("defesa_missing");
  }
  if (policy.requireZeroActiveJobs && state.activeJobsCount > 0) {
    missing.push("active_jobs_running");
  }
  if (policy.requireBackup && !state.backupVerified) {
    missing.push("backup_missing");
  }
  if (!state.readbackOk) {
    missing.push("readback_not_verified");
  }
  if (!state.runsActivosEmpty) {
    missing.push("active_runs_present");
  }

  return {
    ok: missing.length === 0,
    missing,
    faltam: [...missing],
  };
}

/**
 * Portuguese alias matching the specification's `preCondicoesDeploy(estado)` seam.
 */
export const preCondicoesDeploy = checkDeployPreconditions;
