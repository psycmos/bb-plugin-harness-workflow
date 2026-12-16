import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assignWave,
  normalizeExcludedProviders,
  tierSchema,
  triageRequest,
  validatePlanContract,
  type PlanContract,
  type ValidationResult,
} from "../engine/index";
import {
  DEFAULT_SKILL_POLICY_V1,
  SkillCatalogV1Schema,
  SkillPolicyV1Schema,
  resolveSkillsV1,
  type ResolvedSkillV1,
  type SkillCatalogEntryV1,
  type SkillCatalogV1,
  type SkillErrorCode,
  type SkillPolicyV1,
} from "../engine/skill-policy";
import type { ProfileStoreV1 } from "../server/project-profiles";
import {
  DispatchManifestSchema,
  type DispatchManifest,
  type DispatchManifestInput,
  type DispatchProjectProfilesInput,
  type DispatchReceiptPayload,
  type DispatchReceiptUnitPayload,
  type DispatchSkillCatalogSnapshot,
  type DispatchSkillResolutionDigestMeta,
  type DispatchTriageRecord,
  type DispatchUnit,
  type PrepareDispatchDeps,
  type PrepareDispatchResult,
  type PreparedDispatchUnit,
  type ResolveUnitSkillsOptions,
  type ResolvedUnitSkills,
  type ResolvedUnitWorkspace,
  type SpawnArgvSpec,
} from "./types";

export * from "./types";

/** Fixed allow-list of skills shipped inside the portable plugin package (never built from free text). */
export const BUNDLED_PACKAGE_SKILLS = Object.freeze([
  "before-building",
  "cross-review",
  "designs",
  "dispatch-wave",
  "firstmate-intake",
  "global-agent-guardrails",
  "goal-loop",
  "harness-workflow",
  "occams-razor",
  "plan-wave",
  "retro",
  "risky-changes",
  "side-findings",
  "systematic-debugging",
  "tdd",
] as const);

const PORTABLE_PROJECT_ID = "portable-package";
const PORTABLE_ENVIRONMENT_ID = "portable-package";
const DEFAULT_PROVIDER_ID = "generic";
const uiCodeDomain = /ui|frontend|design|layout/i;
const uiArtifactDomain = /ui|frontend|design|mockup|layout/i;
const debugDomain = /bug|debug|fix/i;

export class SkillCatalogUnavailableError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SkillCatalogUnavailableError";
    this.code = code;
  }
}

export class SkillResolutionError extends Error {
  readonly code: SkillErrorCode;
  constructor(code: SkillErrorCode, message: string) {
    super(message);
    this.name = "SkillResolutionError";
    this.code = code;
  }
}

export function resolveUnitWorkspace(
  unit: Pick<DispatchUnit, "kind"> & Partial<Pick<DispatchUnit, "workspacePath" | "baseBranch">>,
  defaultBaseBranch = "origin/main",
): ResolvedUnitWorkspace {
  const existing = unit.workspacePath?.trim();
  if (existing) {
    return {
      mode: "existing-workspace",
      target: existing,
      spawnArgs: ["--environment", existing],
    };
  }
  if (unit.kind === "code") {
    const baseBranch = unit.baseBranch?.trim() || defaultBaseBranch;
    return {
      mode: "new-worktree",
      target: baseBranch,
      spawnArgs: ["--new-environment", "worktree", "--base-branch", baseBranch],
    };
  }
  return {
    mode: "personal-workspace",
    target: null,
    spawnArgs: ["--new-environment", "personal"],
  };
}

function buildPortablePackageCatalog(
  pluginDir: string,
  bbProjectId = PORTABLE_PROJECT_ID,
  environmentId = PORTABLE_ENVIRONMENT_ID,
): SkillCatalogV1 {
  const skills: SkillCatalogEntryV1[] = BUNDLED_PACKAGE_SKILLS.map((slug) => {
    const filePath = join(pluginDir, "skills", slug, "SKILL.md");
    let sha256: string;
    try {
      const bytes = readFileSync(filePath);
      sha256 = createHash("sha256").update(bytes).digest("hex");
    } catch {
      sha256 = createHash("sha256").update(`portable-bundled-skill:${slug}`, "utf8").digest("hex");
    }
    return {
      id: slug,
      name: slug,
      scope: "plugin",
      providers: [],
      path: filePath,
      sha256,
    };
  });
  return { bbProjectId, environmentId, skills };
}

function isProfileStoreV1(input: DispatchProjectProfilesInput): input is ProfileStoreV1 {
  return Array.isArray((input as ProfileStoreV1).roles?.worker);
}

function toSkillPolicyV1(input: DispatchProjectProfilesInput): SkillPolicyV1 {
  if (!isProfileStoreV1(input)) {
    return SkillPolicyV1Schema.parse(input);
  }
  const store = input;
  const roleNames = ["worker", "reviewer", "integrator", "planner"] as const;
  const roles = Object.fromEntries(
    roleNames.map((role) => {
      const defaults = DEFAULT_SKILL_POLICY_V1.roles[role];
      const configured = store.roles[role];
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
  for (const [projectId, profile] of Object.entries(store.projects)) {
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
    version: store.version,
    revision: store.revision,
    roles,
    projects,
  });
}

function toConfiguredCatalogV1(
  projectId: string | undefined,
  skillCatalogByProject: Readonly<Record<string, DispatchSkillCatalogSnapshot>>,
): SkillCatalogV1 {
  const normalizedProjectId = projectId?.trim();
  if (!normalizedProjectId) {
    throw new SkillCatalogUnavailableError(
      "skill_catalog_missing",
      "Configured skillCatalogByProject requires a projectId for every unit (no fallback to default catalog).",
    );
  }
  if (!Object.hasOwn(skillCatalogByProject, normalizedProjectId)) {
    throw new SkillCatalogUnavailableError(
      "skill_catalog_missing",
      `No skill catalog snapshot configured for project "${normalizedProjectId}".`,
    );
  }
  const snapshot = skillCatalogByProject[normalizedProjectId];
  if ("ok" in snapshot) {
    if (!snapshot.ok) {
      throw new SkillCatalogUnavailableError(
        snapshot.code,
        `Skill catalog unavailable for project "${normalizedProjectId}" (${snapshot.code}): ${snapshot.message}`,
      );
    }
    return SkillCatalogV1Schema.parse({
      bbProjectId: snapshot.bbProjectId,
      environmentId: snapshot.environmentId,
      skills: snapshot.skills.map((entry) => ({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        providers: [...entry.providers],
        path: entry.path,
        sha256: entry.sha256,
      })),
    });
  }
  return SkillCatalogV1Schema.parse(snapshot);
}

function buildPortableGenericPolicy(
  unit: Pick<DispatchUnit, "kind" | "domain">,
): SkillPolicyV1 {
  const always: string[] = unit.kind === "readonly" ? ["occams-razor"] : [];
  const byDomain: Record<string, string[]> = {};
  if (
    (unit.kind === "code" && uiCodeDomain.test(unit.domain))
    || (unit.kind === "artifact" && uiArtifactDomain.test(unit.domain))
  ) {
    byDomain[unit.domain] = ["designs"];
  }
  return SkillPolicyV1Schema.parse({
    ...DEFAULT_SKILL_POLICY_V1,
    allowedExtraSkills: [...BUNDLED_PACKAGE_SKILLS],
    projects: {
      [PORTABLE_PROJECT_ID]: {
        skills: { always, byDomain },
      },
    },
  });
}

function computeUnitSkillResolutionDigest(
  bbProjectId: string,
  policyRevision: number,
  resolvedSkills: readonly ResolvedSkillV1[],
): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize({
      version: 1,
      bbProjectId,
      policyRevision,
      skills: resolvedSkills.map(({ id, name, scope, path, sha256, reason }) => ({
        id,
        name,
        scope,
        path,
        sha256,
        reason,
      })),
    })))
    .digest("hex");
}

function computeAggregateSkillResolutionDigest(
  policyRevision: number,
  units: readonly { id: string; resolutionDigest: string }[],
): string {
  const sorted = [...units]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, resolutionDigest }) => ({ id, resolutionDigest }));
  return createHash("sha256")
    .update(JSON.stringify(canonicalize({
      version: 1,
      policyRevision,
      units: sorted,
    })))
    .digest("hex");
}

function formatSkillPromptAppendix(resolvedSkills: readonly ResolvedSkillV1[]): string {
  const lines = [
    "## Mandatory Skills (auto-injected)",
    "Read and follow each skill before starting work:",
    ...resolvedSkills.map(
      (skill) => `- \`${skill.name}\` (${skill.id}, sha256:${skill.sha256.slice(0, 12)}): ${skill.path}`,
    ),
  ];
  return lines.join("\n");
}

export function resolveUnitSkills(
  unit: Pick<DispatchUnit, "kind" | "tier" | "domain"> & {
    id?: string;
    projectId?: string;
    extraSkills?: readonly string[];
  },
  pluginDir: string,
  options: ResolveUnitSkillsOptions = {},
): ResolvedUnitSkills {
  const configured = options.projectProfiles !== undefined || options.skillCatalogByProject !== undefined;
  const effectiveProjectId = options.projectId?.trim() || unit.projectId?.trim() || undefined;
  const unitKey = unit.id?.trim() || "unit";
  const providerId = options.providerId?.trim() || DEFAULT_PROVIDER_ID;
  const role = options.role ?? "worker";
  const extraSkills = (unit.extraSkills ?? []).map((ref) => ref.trim());

  let policy: SkillPolicyV1;
  let catalog: SkillCatalogV1;
  let bbProjectId: string;

  if (configured) {
    policy = options.projectProfiles !== undefined
      ? toSkillPolicyV1(options.projectProfiles)
      : DEFAULT_SKILL_POLICY_V1;
    if (options.skillCatalogByProject !== undefined) {
      catalog = toConfiguredCatalogV1(effectiveProjectId, options.skillCatalogByProject);
      bbProjectId = effectiveProjectId!;
      if (catalog.bbProjectId !== bbProjectId) {
        throw new SkillCatalogUnavailableError(
          "environment_project_mismatch",
          `Catalog bbProjectId "${catalog.bbProjectId}" does not match requested projectId "${bbProjectId}".`,
        );
      }
    } else {
      bbProjectId = effectiveProjectId ?? PORTABLE_PROJECT_ID;
      catalog = buildPortablePackageCatalog(pluginDir, bbProjectId, PORTABLE_ENVIRONMENT_ID);
    }
  } else {
    bbProjectId = PORTABLE_PROJECT_ID;
    policy = buildPortableGenericPolicy(unit);
    catalog = buildPortablePackageCatalog(pluginDir, PORTABLE_PROJECT_ID, PORTABLE_ENVIRONMENT_ID);
  }

  const result = resolveSkillsV1(
    {
      version: 1,
      bbProjectId,
      environmentId: catalog.environmentId,
      units: [
        {
          unitKey,
          role,
          kind: unit.kind,
          tier: unit.tier,
          domain: unit.domain,
          providerId,
          isBug: debugDomain.test(unit.domain),
          extraSkills,
        },
      ],
    },
    policy,
    catalog,
  );

  const unitResult = result.units[0];
  if ("error" in unitResult) {
    throw new SkillResolutionError(unitResult.error.code, unitResult.error.message);
  }

  const resolvedSkills = unitResult.skills;
  const resolutionDigest = computeUnitSkillResolutionDigest(
    result.bbProjectId,
    result.revision,
    resolvedSkills,
  );

  return {
    skillIds: resolvedSkills.map((s) => s.id),
    skillNames: resolvedSkills.map((s) => s.name),
    skillPaths: resolvedSkills.map((s) => s.path),
    resolvedSkills,
    policyRevision: result.revision,
    resolutionDigest,
    promptAppendix: formatSkillPromptAppendix(resolvedSkills),
  };
}

export function buildSpawnArgv(spec: SpawnArgvSpec): string[] {
  const argv: string[] = [
    "thread",
    "spawn",
    "--title",
    spec.title,
    "--provider",
    spec.provider,
    "--model",
    spec.model,
    "--reasoning-level",
    spec.reasoningLevel,
  ];
  if (spec.serviceTier && spec.serviceTier !== "default") {
    argv.push("--service-tier", spec.serviceTier);
  }
  if (spec.parentThreadId === undefined) argv.push("--parent-self");
  else if (spec.parentThreadId !== null) argv.push("--parent-thread", spec.parentThreadId);
  argv.push("--json", ...spec.workspace.spawnArgs);
  if (spec.provider === "codex" && spec.kind === "code") {
    argv.push("--permission-mode", "full");
  }
  const projectId = spec.projectId?.trim();
  if (projectId) {
    argv.push("--project", projectId);
  }
  argv.push("--prompt-file", spec.promptFilePath);
  return argv;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

export function computeDispatchReceiptHash(payload: DispatchReceiptPayload): string {
  const normalized: DispatchReceiptPayload = {
    idempotencyKey: payload.idempotencyKey,
    mode: payload.mode,
    operationKind: payload.operationKind,
    taskKey: payload.taskKey,
    profile: payload.profile,
    excludedProviders: normalizeExcludedProviders(payload.excludedProviders),
    ...(payload.skillResolutionVersion !== undefined ? { skillResolutionVersion: payload.skillResolutionVersion } : {}),
    ...(payload.skillPolicyRevision !== undefined ? { skillPolicyRevision: payload.skillPolicyRevision } : {}),
    ...(payload.skillResolutionDigest !== undefined ? { skillResolutionDigest: payload.skillResolutionDigest } : {}),
    executionScope: payload.executionScope,
    units: payload.units.map((unit) => ({
      id: unit.id,
      title: unit.title,
      kind: unit.kind,
      tier: unit.tier,
      domain: unit.domain,
      ownedPaths: [...unit.ownedPaths],
      verifyCmd: unit.verifyCmd,
      workspaceMode: unit.workspaceMode,
      workspaceTarget: unit.workspaceTarget,
      projectId: unit.projectId,
      provider: unit.provider,
      model: unit.model,
      lab: unit.lab,
      reasoningLevel: unit.reasoningLevel,
      ...(unit.serviceTier !== undefined && unit.serviceTier !== null ? { serviceTier: unit.serviceTier } : {}),
      requiresBlindReview: unit.requiresBlindReview,
      skillNames: [...unit.skillNames],
      ...(unit.skillPolicyRevision !== undefined ? { skillPolicyRevision: unit.skillPolicyRevision } : {}),
      ...(unit.skillResolutionDigest !== undefined ? { skillResolutionDigest: unit.skillResolutionDigest } : {}),
    })),
  };
  return createHash("sha256").update(JSON.stringify(canonicalize(normalized))).digest("hex");
}

function resolvePromptFileBytes(
  unit: Pick<DispatchUnit, "id" | "promptFile">,
  promptFileContents?: Readonly<Record<string, Buffer | string>>,
): Buffer | null {
  const file = unit.promptFile?.trim();
  if (!file || !promptFileContents) return null;
  const content = promptFileContents[file] ?? promptFileContents[unit.id];
  if (content === undefined) return null;
  return typeof content === "string" ? Buffer.from(content, "utf8") : content;
}

function requirePromptFileBytes(
  unit: Pick<DispatchUnit, "id" | "promptFile">,
  promptFileContents?: Readonly<Record<string, Buffer | string>>,
): Buffer | null {
  const file = unit.promptFile?.trim();
  if (!file) return null;
  const bytes = resolvePromptFileBytes(unit, promptFileContents);
  if (bytes === null) {
    throw new Error(`Missing verified promptFile bytes for unit ${unit.id}.`);
  }
  return bytes;
}

export function computeDispatchIdempotencyKey(
  manifestInput: DispatchManifestInput | DispatchManifest,
  options: {
    promptFileContents?: Readonly<Record<string, Buffer | string>>;
    skillResolution?: DispatchSkillResolutionDigestMeta;
  } = {},
): string {
  const manifest = DispatchManifestSchema.parse(manifestInput);
  const sortedUnits = [...manifest.units].sort((a, b) => a.id.localeCompare(b.id));
  const sortedUnitIds = sortedUnits.map((unit) => unit.id);
  const contentUnits = sortedUnits.map((unit) => {
    const promptBytes = requirePromptFileBytes(unit, options.promptFileContents);
    const inlinePrompt = unit.prompt?.trim() ?? "";
    const promptDigest = createHash("sha256")
      .update(JSON.stringify({
        inline: inlinePrompt ? createHash("sha256").update(inlinePrompt, "utf8").digest("hex") : null,
        fileBytes: promptBytes !== null ? createHash("sha256").update(promptBytes).digest("hex") : null,
      }))
      .digest("hex");
    return {
      id: unit.id,
      title: unit.title,
      kind: unit.kind,
      tier: unit.tier,
      domain: unit.domain,
      ownedPaths: [...unit.ownedPaths].sort(),
      verifyCmd: unit.verifyCmd,
      projectId: unit.projectId ?? manifest.projectId ?? null,
      workspacePath: unit.workspacePath?.trim() || null,
      baseBranch: unit.baseBranch?.trim() || manifest.baseBranch,
      extraSkills: [...unit.extraSkills].sort(),
      promptDigest,
    };
  });
  const contentHash = createHash("sha256")
    .update(JSON.stringify(canonicalize({
      mode: manifest.mode,
      request: manifest.request,
      units: contentUnits,
    })))
    .digest("hex");
  return createHash("sha256")
    .update(JSON.stringify(canonicalize({
      projectId: manifest.projectId ?? null,
      taskKey: manifest.taskKey || null,
      sortedUnitIds,
      operationKind: manifest.operationKind,
      contentHash,
      ...(options.skillResolution !== undefined
        ? {
            skillResolutionVersion: options.skillResolution.version,
            skillPolicyRevision: options.skillResolution.policyRevision,
            skillResolutionDigest: options.skillResolution.resolutionDigest,
          }
        : {}),
    })))
    .digest("hex");
}

function buildUnitPromptText(
  unit: DispatchUnit,
  skills: ResolvedUnitSkills,
  meta: {
    receiptId: string;
    receiptHash: string;
    mode: string;
    operationKind: string;
    taskKey: string | null;
    workspace: ResolvedUnitWorkspace;
    requiresBlindReview: boolean;
    promptFileText?: string | null;
  },
): string {
  const inline = unit.prompt?.trim() ?? "";
  const fromFile = meta.promptFileText?.trim() ?? "";
  const parts = inline && fromFile && inline === fromFile
    ? [inline]
    : [inline, fromFile].filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Missing verified prompt content for unit ${unit.id}.`);
  }
  const basePrompt = parts.join("\n\n");
  const hasSkillsAppendix = basePrompt.includes(skills.promptAppendix);
  const footer = [
    "## Dispatch Receipt",
    `- Receipt ID: ${meta.receiptId}`,
    `- Receipt Hash: ${meta.receiptHash}`,
    `- Skill Policy Revision: ${skills.policyRevision}`,
    `- Skill Resolution Digest: ${skills.resolutionDigest}`,
    `- Mode: ${meta.mode}`,
    `- Operation: ${meta.operationKind}`,
    `- Task Key: ${meta.taskKey ?? "none"}`,
    `- Unit: ${unit.id} (${unit.kind}, ${unit.tier}, ${unit.domain})`,
    `- Workspace: ${meta.workspace.mode}${meta.workspace.target ? ` (${meta.workspace.target})` : ""}`,
    `- Blind Review Required: ${meta.requiresBlindReview ? "yes" : "no"}`,
  ].join("\n");

  const sections = hasSkillsAppendix ? [basePrompt, footer] : [basePrompt, skills.promptAppendix, footer];
  return sections.join("\n\n");
}

export function prepareDispatch(
  manifestInput: DispatchManifestInput | unknown,
  deps: PrepareDispatchDeps,
): PrepareDispatchResult {
  const manifest = DispatchManifestSchema.parse(manifestInput);
  for (const unit of manifest.units) {
    const promptBytes = requirePromptFileBytes(unit, deps.promptFileContents);
    if (promptBytes !== null && promptBytes.toString("utf8").trim().length === 0 && !unit.prompt?.trim()) {
      throw new Error(`Empty promptFile content for unit ${unit.id}.`);
    }
  }
  const excludedProviders = normalizeExcludedProviders(manifest.excludeProviders);
  const warnings: string[] = [];

  const contextDecision = deps.contextCheck
    ? deps.contextCheck({
        operationKind: manifest.operationKind,
        overrideReason: manifest.overrideContextLimit?.trim() || null,
      })
    : null;
  if (contextDecision?.action === "block") {
    return {
      ready: false,
      blockedBy: "context-budget",
      reason: contextDecision.reason.en,
      contextDecision,
      triage: null,
      validation: null,
      excludedProviders,
      warnings: [contextDecision.reason.en],
    };
  }
  if (contextDecision && (contextDecision.action === "warn" || contextDecision.action === "overridden")) {
    warnings.push(contextDecision.reason.en);
  }

  const taskKey = manifest.taskKey || null;
  const reworkDecision = deps.reworkCheck?.({
    taskKey,
    operationKind: manifest.operationKind,
    units: manifest.units.map(({ id, ownedPaths }) => ({ id, ownedPaths })),
    overrideReason: manifest.overrideReworkLimit || null,
  });
  if (reworkDecision?.action === "block") {
    return {
      ready: false,
      blockedBy: "rework-churn",
      reason: reworkDecision.reason.en,
      contextDecision,
      reworkDecision,
      triage: null,
      validation: null,
      excludedProviders,
      warnings: [...warnings, reworkDecision.reason.en],
    };
  }
  const reworkOverride = reworkDecision?.action === "overridden" ? { reworkDecision } : {};
  if (reworkOverride.reworkDecision) warnings.push(reworkOverride.reworkDecision.reason.en);

  const codeUnits = manifest.units.filter((unit) => unit.kind === "code");
  const hasCodeUnit = codeUnits.length > 0;
  let triage: DispatchTriageRecord = triageRequest(manifest.request, {
    now: deps.now,
    customVetoKeywords: deps.customVetoKeywords,
  });
  if (hasCodeUnit && (triage.variant === "read_only" || triage.flags.readOnly)) {
    const tiers = tierSchema.options;
    const maxCodeTier = tiers.reduce((highest, tier) =>
      codeUnits.some((unit) => unit.tier === tier) ? tier : highest,
    );
    const tier = tiers.indexOf(triage.tier) > tiers.indexOf(maxCodeTier) ? triage.tier : maxCodeTier;
    triage = { ...triage, flags: { ...triage.flags, readOnly: false }, tier };
    if (triage.variant === "read_only") {
      const variant = codeUnits.length === 1 && tier === "T1" ? "direct" : "wave_lot";
      const suggestedSkills = variant === "direct"
        ? ["tdd", "cross-review"]
        : ["plan-wave", "dispatch-wave", "tdd", "cross-review"];
      if (tier === "T3") suggestedSkills.push("risky-changes");
      const recommendedProfile = tier === "T3" ? "quality"
        : triage.recommendedProfile === "economy" ? "economy" : "balanced";
      triage = { ...triage, variant, recommendedProfile, suggestedSkills };
    }
  }
  if (triage.variant === "suspended" && !manifest.approvedByOwner) {
    return {
      ready: false,
      blockedBy: "triage-approval",
      reason: `Shadow triage suspended request (${triage.vetoReasons.join(", ")}); owner approval is required before dispatch`,
      contextDecision,
      ...reworkOverride,
      triage,
      validation: null,
      excludedProviders,
      warnings: [...warnings, `Triage veto: ${triage.vetoReasons.join(", ")}`],
    };
  }

  const requiresTaskKey = hasCodeUnit || manifest.mode !== "readonly-artifact";
  if (requiresTaskKey && !taskKey) {
    return {
      ready: false,
      blockedBy: "missing-task-key",
      reason: "taskKey is required for code units and non-readonly-artifact dispatch modes",
      contextDecision,
      ...reworkOverride,
      triage,
      validation: null,
      excludedProviders,
      warnings,
    };
  }

  let validation: ValidationResult | null = null;
  if (hasCodeUnit) {
    const codePlan: PlanContract = {
      version: 1,
      taskKey: taskKey ?? "UNTRACKED",
      ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
      profile: manifest.profile,
      maxParallelSlots: Math.max(1, codeUnits.length),
      waves: [
        {
          number: 1,
          tasks: codeUnits.map((unit) => ({
            id: unit.id,
            title: unit.title,
            tier: unit.tier,
            domain: unit.domain,
            dependsOn: [],
            ownedPaths: unit.ownedPaths,
            verifyCmd: unit.verifyCmd,
          })),
        },
      ],
    };
    validation = validatePlanContract(codePlan, { strictOwnedPaths: true });
    if (!validation.valid) {
      return {
        ready: false,
        blockedBy: "invalid-owned-paths",
        reason: `Code unit validation failed: ${validation.errors.join("; ")}`,
        contextDecision,
        ...reworkOverride,
        triage,
        validation,
        excludedProviders,
        warnings: [...warnings, ...validation.warnings],
      };
    }
    warnings.push(...validation.warnings);
  }

  const assignmentPlan: PlanContract = {
    version: 1,
    taskKey: taskKey ?? "READONLY-ARTIFACT",
    ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
    profile: manifest.profile,
    maxParallelSlots: Math.max(1, manifest.units.length),
    waves: [
      {
        number: 1,
        tasks: manifest.units.map((unit, index) => ({
          id: unit.id,
          title: unit.title,
          tier: unit.tier,
          domain: unit.domain,
          dependsOn: [],
          ownedPaths:
            unit.kind === "code"
              ? unit.ownedPaths
              : [`__virtual/${index}-${unit.id}.md`],
          verifyCmd: unit.kind === "code" ? unit.verifyCmd : "readonly",
        })),
      },
    ],
  };

  const waveAssignment = assignWave(assignmentPlan, {
    wave: 1,
    profile: manifest.profile,
    models: deps.models,
    poolUsage: deps.poolUsage,
    roleOverrides: deps.roleOverrides,
    excludeProviders: manifest.excludeProviders,
    ...(deps.cascades ? { cascades: deps.cascades } : {}),
    ...(deps.dualReview !== undefined ? { dualReview: deps.dualReview } : {}),
  });

  const assignmentById = new Map(waveAssignment.assignments.map((entry) => [entry.taskId, entry]));
  const configuredSkillResolution =
    deps.projectProfiles !== undefined || deps.skillCatalogByProject !== undefined;
  const staged: Array<{
    unit: DispatchUnit;
    assignment: NonNullable<ReturnType<typeof assignmentById.get>>;
    workspace: ResolvedUnitWorkspace;
    projectId: string | undefined;
    skills: ResolvedUnitSkills;
    requiresBlindReview: boolean;
    receiptUnit: DispatchReceiptUnitPayload;
  }> = [];

  for (const unit of manifest.units) {
    const assignment = assignmentById.get(unit.id);
    if (!assignment) {
      throw new Error(`Missing model assignment for unit ${unit.id}`);
    }
    const workspace = resolveUnitWorkspace(unit, manifest.baseBranch);
    const defaultProjectId = workspace.mode === "personal-workspace" ? undefined : manifest.projectId;
    const projectId = unit.projectId ?? defaultProjectId;
    const skillProjectId = unit.projectId ?? manifest.projectId;
    let skills: ResolvedUnitSkills;
    try {
      skills = resolveUnitSkills(unit, deps.pluginDir, {
        projectId: skillProjectId,
        providerId: assignment.author.provider,
        role: "worker",
        projectProfiles: deps.projectProfiles,
        skillCatalogByProject: deps.skillCatalogByProject,
      });
    } catch (error) {
      if (error instanceof SkillCatalogUnavailableError) {
        return {
          ready: false,
          blockedBy: "skill-catalog-unavailable",
          reason: error.message,
          contextDecision,
          ...reworkOverride,
          triage,
          validation,
          excludedProviders,
          warnings: [...warnings, error.message],
        };
      }
      if (error instanceof SkillResolutionError) {
        return {
          ready: false,
          blockedBy: "skill-resolution",
          reason: `Skill resolution failed for unit ${unit.id} (${error.code}): ${error.message}`,
          contextDecision,
          ...reworkOverride,
          triage,
          validation,
          excludedProviders,
          warnings: [...warnings, `Skill resolution failed for unit ${unit.id} (${error.code}): ${error.message}`],
        };
      }
      throw error;
    }
    const requiresBlindReview = unit.kind === "code";
    const receiptUnit: DispatchReceiptUnitPayload = {
      id: unit.id,
      title: unit.title,
      kind: unit.kind,
      tier: unit.tier,
      domain: unit.domain,
      ownedPaths: [...unit.ownedPaths],
      verifyCmd: unit.verifyCmd,
      workspaceMode: workspace.mode,
      workspaceTarget: workspace.target,
      ...(projectId !== defaultProjectId ? { projectId } : {}),
      provider: assignment.author.provider,
      model: assignment.author.model,
      lab: assignment.author.lab,
      reasoningLevel: assignment.author.reasoning,
      ...(assignment.author.serviceTier !== undefined && assignment.author.serviceTier !== null
        ? { serviceTier: assignment.author.serviceTier }
        : {}),
      requiresBlindReview,
      skillNames: skills.skillNames,
      skillPolicyRevision: skills.policyRevision,
      skillResolutionDigest: skills.resolutionDigest,
    };
    staged.push({ unit, assignment, workspace, projectId, skills, requiresBlindReview, receiptUnit });
  }

  const skillPolicyRevision = staged[0]?.skills.policyRevision ?? DEFAULT_SKILL_POLICY_V1.revision;
  const skillResolutionDigest = computeAggregateSkillResolutionDigest(
    skillPolicyRevision,
    staged.map(({ unit, skills }) => ({ id: unit.id, resolutionDigest: skills.resolutionDigest })),
  );

  const idempotencyKey = computeDispatchIdempotencyKey(manifest, {
    promptFileContents: deps.promptFileContents,
    ...(configuredSkillResolution
      ? {
          skillResolution: {
            version: 1 as const,
            policyRevision: skillPolicyRevision,
            resolutionDigest: skillResolutionDigest,
          },
        }
      : {}),
  });
  const receiptHash = computeDispatchReceiptHash({
    idempotencyKey,
    mode: manifest.mode,
    operationKind: manifest.operationKind,
    taskKey,
    profile: manifest.profile,
    excludedProviders,
    skillResolutionVersion: 1,
    skillPolicyRevision,
    skillResolutionDigest,
    units: staged.map((entry) => entry.receiptUnit),
    executionScope: {
      parentThreadId: deps.parentThreadId ?? null,
      projectId: manifest.projectId ?? null,
      ...(manifest.coordinator?.enabled ? { coordinator: manifest.coordinator } : {}),
      promptHashes: staged.map(({ unit }) => {
        const promptBytes = resolvePromptFileBytes(unit, deps.promptFileContents);
        const parts = promptBytes !== null
          ? [unit.prompt?.trim() ?? "", unit.promptFile?.trim() ?? "", createHash("sha256").update(promptBytes).digest("hex")]
          : [unit.prompt?.trim() ?? "", unit.promptFile?.trim() ?? ""];
        return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
      }),
    },
  });
  const receiptId = `dsp-${receiptHash.slice(0, 12)}`;

  const units: PreparedDispatchUnit[] = staged.map(({
    unit, assignment, workspace, projectId, skills, requiresBlindReview,
  }) => {
    const promptBytes = resolvePromptFileBytes(unit, deps.promptFileContents);
    const promptFilePath = unit.promptFile?.trim()
      || (deps.promptDir ? join(deps.promptDir, `${receiptId}-${unit.id}.md`) : `${receiptId}-${unit.id}.md`);
    const promptText = buildUnitPromptText(unit, skills, {
      receiptId,
      receiptHash,
      mode: manifest.mode,
      operationKind: manifest.operationKind,
      taskKey,
      workspace,
      requiresBlindReview,
      promptFileText: promptBytes !== null ? promptBytes.toString("utf8") : null,
    });
    const spawnTitle = taskKey ? `[${taskKey}] ${unit.id}: ${unit.title}` : `${unit.id}: ${unit.title}`;
    const spawnArgs = buildSpawnArgv({
      title: spawnTitle,
      provider: assignment.author.provider,
      model: assignment.author.model,
      reasoningLevel: assignment.author.reasoning,
      ...(assignment.author.serviceTier !== undefined ? { serviceTier: assignment.author.serviceTier } : {}),
      workspace,
      kind: unit.kind,
      projectId,
      promptFilePath,
      parentThreadId: manifest.coordinator?.enabled ? manifest.coordinator.threadId ?? null : deps.parentThreadId,
    });
    return {
      id: unit.id,
      title: unit.title,
      kind: unit.kind,
      tier: unit.tier,
      domain: unit.domain,
      ownedPaths: [...unit.ownedPaths],
      verifyCmd: unit.verifyCmd,
      workspace,
      skills,
      author: assignment.author,
      reviewers: assignment.reviewers,
      ...(assignment.author.serviceTier !== undefined ? { serviceTier: assignment.author.serviceTier } : {}),
      requiresBlindReview,
      promptFilePath,
      promptText,
      spawnArgs,
      warnings: [...assignment.warnings],
    };
  });

  for (const unit of units) {
    for (const warning of unit.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
  }
  for (const warning of waveAssignment.lotReview.warnings) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  return {
    ready: true,
    blockedBy: null,
    receiptId,
    receiptHash,
    idempotencyKey,
    skillResolutionVersion: 1,
    skillPolicyRevision,
    skillResolutionDigest,
    mode: manifest.mode,
    operationKind: manifest.operationKind,
    taskKey,
    profile: manifest.profile,
    triage,
    contextDecision,
    ...reworkOverride,
    validation,
    excludedProviders,
    lotReview: waveAssignment.lotReview,
    units,
    warnings,
  };
}
