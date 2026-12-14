import { createHash } from "node:crypto";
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
  DispatchManifestSchema,
  type DispatchManifest,
  type DispatchManifestInput,
  type DispatchReceiptPayload,
  type DispatchReceiptUnitPayload,
  type DispatchTriageRecord,
  type DispatchUnit,
  type PrepareDispatchDeps,
  type PrepareDispatchResult,
  type PreparedDispatchUnit,
  type ResolvedUnitSkills,
  type ResolvedUnitWorkspace,
  type SpawnArgvSpec,
} from "./types";

export * from "./types";

const safeSkillSlug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const uiCodeDomain = /ui|frontend|design|layout/i;
const uiArtifactDomain = /ui|frontend|design|mockup|layout/i;
const debugDomain = /bug|debug|fix/i;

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

export function resolveUnitSkills(
  unit: Pick<DispatchUnit, "kind" | "tier" | "domain"> & { extraSkills?: readonly string[] },
  pluginDir: string,
): ResolvedUnitSkills {
  const names: string[] = [];
  const add = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || !safeSkillSlug.test(trimmed)) {
      throw new Error(`Invalid skill name: ${JSON.stringify(name)}`);
    }
    if (!names.includes(trimmed)) names.push(trimmed);
  };

  add("side-findings");
  if (unit.kind === "code") {
    add("tdd");
    add("global-agent-guardrails");
    if (unit.tier === "T3") add("risky-changes");
    if (uiCodeDomain.test(unit.domain)) add("designs");
    if (debugDomain.test(unit.domain)) add("systematic-debugging");
  } else if (unit.kind === "readonly") {
    add("occams-razor");
  } else if (unit.kind === "artifact") {
    if (uiArtifactDomain.test(unit.domain)) add("designs");
  }

  for (const extra of unit.extraSkills ?? []) {
    add(extra);
  }

  const skillPaths = names.map((name) => join(pluginDir, "skills", name, "SKILL.md"));
  const lines = [
    "## Mandatory Skills (auto-injected)",
    "Read and follow each skill before starting work:",
    ...names.map((name, index) => `- \`${name}\`: ${skillPaths[index]}`),
  ];

  return {
    skillNames: names,
    skillPaths,
    promptAppendix: lines.join("\n"),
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
  options: { promptFileContents?: Readonly<Record<string, Buffer | string>> } = {},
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
  const parts = [unit.prompt?.trim() ?? "", meta.promptFileText?.trim() ?? ""].filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Missing verified prompt content for unit ${unit.id}.`);
  }
  const basePrompt = parts.join("\n\n");
  const footer = [
    "## Dispatch Receipt",
    `- Receipt ID: ${meta.receiptId}`,
    `- Receipt Hash: ${meta.receiptHash}`,
    `- Mode: ${meta.mode}`,
    `- Operation: ${meta.operationKind}`,
    `- Task Key: ${meta.taskKey ?? "none"}`,
    `- Unit: ${unit.id} (${unit.kind}, ${unit.tier}, ${unit.domain})`,
    `- Workspace: ${meta.workspace.mode}${meta.workspace.target ? ` (${meta.workspace.target})` : ""}`,
    `- Blind Review Required: ${meta.requiresBlindReview ? "yes" : "no"}`,
  ].join("\n");

  return [basePrompt, skills.promptAppendix, footer].join("\n\n");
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
  const staged = manifest.units.map((unit) => {
    const assignment = assignmentById.get(unit.id);
    if (!assignment) {
      throw new Error(`Missing model assignment for unit ${unit.id}`);
    }
    const workspace = resolveUnitWorkspace(unit, manifest.baseBranch);
    const defaultProjectId = workspace.mode === "personal-workspace" ? undefined : manifest.projectId;
    const projectId = unit.projectId ?? defaultProjectId;
    const skills = resolveUnitSkills(unit, deps.pluginDir);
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
    };
    return { unit, assignment, workspace, projectId, skills, requiresBlindReview, receiptUnit };
  });

  const idempotencyKey = computeDispatchIdempotencyKey(manifest, {
    promptFileContents: deps.promptFileContents,
  });
  const receiptHash = computeDispatchReceiptHash({
    idempotencyKey,
    mode: manifest.mode,
    operationKind: manifest.operationKind,
    taskKey,
    profile: manifest.profile,
    excludedProviders,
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
