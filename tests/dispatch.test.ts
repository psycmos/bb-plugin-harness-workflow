import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MODELS } from "../src/engine/index";
import { resolveSkillsV1, type SkillPolicyV1 } from "../src/engine/skill-policy";
import { createDefaultProfileStore } from "../src/server/project-profiles";
import {
  BUNDLED_PACKAGE_SKILLS,
  DispatchManifestSchema,
  DispatchModeSchema,
  DispatchOperationKindSchema,
  DispatchUnitInputSchema,
  DispatchUnitKindSchema,
  DispatchWorkspaceModeSchema,
  SkillCatalogUnavailableError,
  SkillResolutionError,
  buildSpawnArgv,
  computeDispatchIdempotencyKey,
  computeDispatchReceiptHash,
  prepareDispatch,
  resolveUnitSkills,
  resolveUnitWorkspace,
} from "../src/dispatch/index";

const pluginDir = join("plugins", "harness-workflow");

describe("dispatch schemas", () => {
  it("parses valid enums and applies unit and manifest defaults", () => {
    expect(DispatchModeSchema.options).toEqual(["wave-graph", "draft-pr", "readonly-artifact", "t1-fast"]);
    expect(DispatchUnitKindSchema.options).toEqual(["code", "readonly", "artifact"]);
    expect(DispatchOperationKindSchema.options).toEqual(["new-wave", "review", "rework", "cleanup"]);
    expect(DispatchWorkspaceModeSchema.options).toEqual(["new-worktree", "existing-workspace", "personal-workspace"]);

    const manifest = DispatchManifestSchema.parse({
      taskKey: "EX-10",
      request: "Implement search helper",
      units: [{ id: "u1", title: "Search helper", prompt: "Implement src/search.ts" }],
    });
    expect(manifest).toMatchObject({
      taskKey: "EX-10",
      mode: "draft-pr",
      operationKind: "new-wave",
      profile: "balanced",
      baseBranch: "origin/main",
      excludeProviders: [],
      approvedByOwner: false,
    });
    expect(manifest.units[0]).toMatchObject({
      id: "u1",
      kind: "code",
      tier: "T2",
      domain: "general",
      ownedPaths: [],
      verifyCmd: "npm test",
      extraSkills: [],
    });
  });

  it("requires prompt or promptFile, valid unit IDs, unique IDs and safe extraSkills", () => {
    expect(DispatchUnitInputSchema.safeParse({ id: "u1", title: "No instructions" }).success).toBe(false);
    expect(DispatchUnitInputSchema.safeParse({ id: "u1", title: "Blank", prompt: "   " }).success).toBe(false);
    expect(DispatchUnitInputSchema.safeParse({ id: "u1", title: "Via file", promptFile: "prompts/u1.md" }).success).toBe(true);
    expect(DispatchUnitInputSchema.safeParse({ id: "bad id!", title: "Bad", prompt: "go" }).success).toBe(false);
    expect(DispatchUnitInputSchema.safeParse({ id: "u1", title: "Traversal", prompt: "go", extraSkills: ["../secret"] }).success).toBe(false);

    const dup = DispatchManifestSchema.safeParse({
      taskKey: "EX-10",
      request: "Implement helpers",
      units: [
        { id: "dup", title: "First", prompt: "one" },
        { id: "dup", title: "Second", prompt: "two" },
      ],
    });
    expect(dup.success).toBe(false);
  });

  it("validates unit project IDs like manifest project IDs", () => {
    const unit = { id: "audit", title: "Audit", prompt: "Check the docs" };
    const parse = (projectId: string) => DispatchUnitInputSchema.safeParse({ ...unit, projectId });
    expect(parse(" personal-demo ").data?.projectId).toBe("personal-demo");
    for (const invalid of ["", "-option", "sample\nproject", "a".repeat(81)]) {
      expect(parse(invalid).success).toBe(false);
    }
  });

  it("rejects scalar priorRoundsUsed on multi-unit manifests while allowing per-unit maps and single-unit scalars", () => {
    const unit1 = { id: "u1", title: "First", prompt: "Implement u1" };
    const unit2 = { id: "u2", title: "Second", prompt: "Implement u2" };

    const multiScalar = DispatchManifestSchema.safeParse({
      taskKey: "EX-70",
      request: "Run two units",
      priorRoundsUsed: 2,
      units: [unit1, unit2],
    });
    expect(multiScalar.success).toBe(false);
    if (!multiScalar.success) {
      expect(multiScalar.error.issues.some((issue) => issue.path.join(".") === "priorRoundsUsed")).toBe(true);
    }

    const multiZeroScalar = DispatchManifestSchema.safeParse({
      taskKey: "EX-70",
      request: "Run two units with zero scalar",
      priorRoundsUsed: 0,
      units: [unit1, unit2],
    });
    expect(multiZeroScalar.success).toBe(false);

    const multiMap = DispatchManifestSchema.safeParse({
      taskKey: "EX-70",
      request: "Run two units with map",
      priorRoundsUsed: { u1: 2, u2: 1 },
      units: [unit1, unit2],
    });
    expect(multiMap.success).toBe(true);
    if (multiMap.success) {
      expect(multiMap.data.priorRoundsUsed).toEqual({ u1: 2, u2: 1 });
    }

    const singleScalar = DispatchManifestSchema.safeParse({
      taskKey: "EX-70",
      request: "Run single unit with scalar",
      priorRoundsUsed: 2,
      units: [unit1],
    });
    expect(singleScalar.success).toBe(true);
    if (singleScalar.success) {
      expect(singleScalar.data.priorRoundsUsed).toBe(2);
    }
  });
});

describe("resolveUnitWorkspace", () => {
  it("reuses an explicit workspacePath without creating a new worktree", () => {
    expect(resolveUnitWorkspace({ kind: "code", workspacePath: "  /workspaces/workspace-alpha  " })).toEqual({
      mode: "existing-workspace",
      target: "/workspaces/workspace-alpha",
      spawnArgs: ["--environment", "/workspaces/workspace-alpha"],
    });
  });

  it("allocates a new Git worktree for code units without workspacePath", () => {
    expect(resolveUnitWorkspace({ kind: "code" })).toEqual({
      mode: "new-worktree",
      target: "origin/main",
      spawnArgs: ["--new-environment", "worktree", "--base-branch", "origin/main"],
    });
    expect(resolveUnitWorkspace({ kind: "code", baseBranch: "feat/demo", workspacePath: "   " }, "origin/dev")).toEqual({
      mode: "new-worktree",
      target: "feat/demo",
      spawnArgs: ["--new-environment", "worktree", "--base-branch", "feat/demo"],
    });
  });

  it("uses personal workspace with zero Git worktrees for readonly and artifact units", () => {
    for (const kind of ["readonly", "artifact"] as const) {
      expect(resolveUnitWorkspace({ kind })).toEqual({
        mode: "personal-workspace",
        target: null,
        spawnArgs: ["--new-environment", "personal"],
      });
    }
  });
});

describe("resolveUnitSkills", () => {
  it("resolves mandatory skills deterministically by kind, tier, domain and extraSkills", () => {
    const codeT3UiBug = resolveUnitSkills(
      { kind: "code", tier: "T3", domain: "frontend-bugfix", extraSkills: ["retro", "tdd"] },
      pluginDir,
    );
    expect(codeT3UiBug.skillNames).toEqual([
      "global-agent-guardrails",
      "side-findings",
      "tdd",
      "systematic-debugging",
      "risky-changes",
      "designs",
      "retro",
    ]);
    expect(codeT3UiBug.skillPaths).toEqual(
      codeT3UiBug.skillNames.map((name) => join(pluginDir, "skills", name, "SKILL.md")),
    );
    for (const path of codeT3UiBug.skillPaths) {
      expect(codeT3UiBug.promptAppendix).toContain(path);
    }

    const readonlyUnit = resolveUnitSkills({ kind: "readonly", tier: "T1", domain: "audit", extraSkills: [] }, pluginDir);
    expect(readonlyUnit.skillNames).toEqual(["global-agent-guardrails", "side-findings", "occams-razor"]);

    const uiArtifact = resolveUnitSkills({ kind: "artifact", tier: "T1", domain: "mockup-layout", extraSkills: [] }, pluginDir);
    expect(uiArtifact.skillNames).toEqual(["global-agent-guardrails", "side-findings", "designs"]);

    const docsArtifact = resolveUnitSkills({ kind: "artifact", tier: "T1", domain: "docs", extraSkills: [] }, pluginDir);
    expect(docsArtifact.skillNames).toEqual(["global-agent-guardrails", "side-findings"]);
  });
});

describe("buildSpawnArgv", () => {
  it("builds safe argv arrays and only enables codex full permission mode for code units", () => {
    const worktree = resolveUnitWorkspace({ kind: "code", baseBranch: "origin/main" });
    const codexCode = buildSpawnArgv({
      title: "[EX-1] u1: Build parser; $(echo safe)",
      provider: "codex",
      model: "gpt-5.4",
      reasoningLevel: "high",
      workspace: worktree,
      kind: "code",
      projectId: "project-demo",
      promptFilePath: "prompts/u1.md",
    });
    expect(codexCode).toEqual([
      "thread", "spawn",
      "--title", "[EX-1] u1: Build parser; $(echo safe)",
      "--provider", "codex",
      "--model", "gpt-5.4",
      "--reasoning-level", "high",
      "--parent-self",
      "--json",
      "--new-environment", "worktree", "--base-branch", "origin/main",
      "--permission-mode", "full",
      "--project", "project-demo",
      "--prompt-file", "prompts/u1.md",
    ]);

    const codexReadonly = buildSpawnArgv({
      title: "audit",
      provider: "codex",
      model: "gpt-5.4-mini",
      reasoningLevel: "medium",
      workspace: resolveUnitWorkspace({ kind: "readonly" }),
      kind: "readonly",
      promptFilePath: "prompts/audit.md",
    });
    expect(codexReadonly).not.toContain("--permission-mode");
    expect(codexReadonly).not.toContain("--project");

    const claudeCode = buildSpawnArgv({
      title: "impl",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      reasoningLevel: "medium",
      workspace: worktree,
      kind: "code",
      promptFilePath: "prompts/impl.md",
    });
    expect(claudeCode).not.toContain("--permission-mode");
  });
});

describe("computeDispatchReceiptHash", () => {
  it("produces a canonical SHA-256 hex digest insensitive to key and excludedProvider order", () => {
    const unitA = {
      id: "u1", title: "Core", kind: "code" as const, tier: "T2" as const, domain: "core",
      ownedPaths: ["src/core.ts"], verifyCmd: "npm test",
      workspaceMode: "new-worktree" as const, workspaceTarget: "origin/main",
      provider: "codex", model: "gpt-5.4", lab: "openai", reasoningLevel: "medium" as const,
      requiresBlindReview: true, skillNames: ["side-findings", "tdd", "global-agent-guardrails"],
    };
    const h1 = computeDispatchReceiptHash({
      mode: "draft-pr", operationKind: "new-wave", taskKey: "EX-1", profile: "balanced",
      excludedProviders: ["openai", "claude"], units: [unitA],
    });
    const h2 = computeDispatchReceiptHash({
      units: [{ ...unitA }], excludedProviders: ["claude", "openai"],
      profile: "balanced", taskKey: "EX-1", operationKind: "new-wave", mode: "draft-pr",
    });
    const h3 = computeDispatchReceiptHash({
      mode: "wave-graph", operationKind: "new-wave", taskKey: "EX-1", profile: "balanced",
      excludedProviders: ["claude", "openai"], units: [unitA],
    });
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe("computeDispatchIdempotencyKey", () => {
  const unitA = {
    id: "unit-a",
    title: "Parser",
    kind: "code" as const,
    tier: "T2" as const,
    domain: "backend",
    ownedPaths: ["src/b.ts", "src/a.ts"],
    verifyCmd: "npm test",
    prompt: "Implement parser",
  };
  const unitB = {
    id: "unit-b",
    title: "Formatter",
    kind: "code" as const,
    tier: "T2" as const,
    domain: "backend",
    ownedPaths: ["src/format.ts"],
    verifyCmd: "npm test",
    prompt: "Implement formatter",
  };

  it("is invariant to provider exclusions, profile, parent/coordinator and unit or path order", () => {
    const manifest1 = DispatchManifestSchema.parse({
      projectId: "project-demo",
      taskKey: "EX-100",
      request: "Build parser and formatter",
      mode: "draft-pr",
      operationKind: "new-wave",
      profile: "balanced",
      excludeProviders: [],
      units: [unitA, unitB],
    });
    const manifest2 = DispatchManifestSchema.parse({
      projectId: "project-demo",
      taskKey: "EX-100",
      request: "Build parser and formatter",
      mode: "draft-pr",
      operationKind: "new-wave",
      profile: "quality",
      excludeProviders: ["openai", "codex"],
      coordinator: { enabled: true, threadId: "thread-coord-99" },
      overrideContextLimit: "Emergency",
      approvalId: "att-123",
      overrideReworkLimit: "Final try",
      units: [
        unitB,
        { ...unitA, ownedPaths: ["src/a.ts", "src/b.ts"] },
      ],
    });

    const key1 = computeDispatchIdempotencyKey(manifest1);
    const key2 = computeDispatchIdempotencyKey(manifest2);
    expect(key1).toMatch(/^[a-f0-9]{64}$/);
    expect(key1).toBe(key2);

    const prepared1 = prepareDispatch(manifest1, { pluginDir, models: DEFAULT_MODELS, parentThreadId: "thread-p1" });
    const prepared2 = prepareDispatch(manifest2, { pluginDir, models: DEFAULT_MODELS, parentThreadId: "thread-p2" });
    expect(prepared1.ready && prepared2.ready).toBe(true);
    if (!prepared1.ready || !prepared2.ready) return;
    expect(prepared1.receiptHash).not.toBe(prepared2.receiptHash);
    expect(prepared1.idempotencyKey).toBe(key1);
    expect(prepared2.idempotencyKey).toBe(key1);
  });

  it("changes when projectId, taskKey, operationKind, unitIds, or promptFile bytes change", () => {
    const base = DispatchManifestSchema.parse({
      projectId: "project-demo",
      taskKey: "EX-101",
      request: "Run from file",
      operationKind: "new-wave",
      units: [{ id: "u1", title: "Task", ownedPaths: ["src/x.ts"], promptFile: "prompts/u1.md" }],
    });
    const v1 = computeDispatchIdempotencyKey(base, {
      promptFileContents: { "prompts/u1.md": Buffer.from("version 1 bytes", "utf8") },
    });
    const v1OtherPathSameBytes = computeDispatchIdempotencyKey(
      DispatchManifestSchema.parse({
        ...base,
        units: [{ id: "u1", title: "Task", ownedPaths: ["src/x.ts"], promptFile: "other/dir/same.md" }],
      }),
      { promptFileContents: { "other/dir/same.md": Buffer.from("version 1 bytes", "utf8") } },
    );
    const v2SamePathDifferentBytes = computeDispatchIdempotencyKey(base, {
      promptFileContents: { "prompts/u1.md": Buffer.from("version 2 bytes", "utf8") },
    });
    const diffProject = computeDispatchIdempotencyKey(DispatchManifestSchema.parse({ ...base, projectId: "project-other" }), {
      promptFileContents: { "prompts/u1.md": Buffer.from("version 1 bytes", "utf8") },
    });
    const diffTask = computeDispatchIdempotencyKey(DispatchManifestSchema.parse({ ...base, taskKey: "EX-102" }), {
      promptFileContents: { "prompts/u1.md": Buffer.from("version 1 bytes", "utf8") },
    });
    const diffOp = computeDispatchIdempotencyKey(DispatchManifestSchema.parse({ ...base, operationKind: "rework" }), {
      promptFileContents: { "prompts/u1.md": Buffer.from("version 1 bytes", "utf8") },
    });
    const diffUnitId = computeDispatchIdempotencyKey(
      DispatchManifestSchema.parse({
        ...base,
        units: [{ id: "u2", title: "Task", ownedPaths: ["src/x.ts"], promptFile: "prompts/u1.md" }],
      }),
      { promptFileContents: { "prompts/u1.md": Buffer.from("version 1 bytes", "utf8") } },
    );

    expect(v1).toBe(v1OtherPathSameBytes);
    expect(v1).not.toBe(v2SamePathDifferentBytes);
    expect(v1).not.toBe(diffProject);
    expect(v1).not.toBe(diffTask);
    expect(v1).not.toBe(diffOp);
    expect(v1).not.toBe(diffUnitId);
  });

  it("rejects promptFile units when verified file bytes are missing instead of hashing the path", () => {
    const manifest = DispatchManifestSchema.parse({
      projectId: "project-demo",
      taskKey: "EX-109",
      request: "Run from prompt file",
      operationKind: "new-wave",
      units: [{ id: "u1", title: "Task", ownedPaths: ["src/x.ts"], promptFile: "prompts/missing.md" }],
    });
    expect(() => computeDispatchIdempotencyKey(manifest)).toThrow(/promptFile|bytes/i);
    expect(() => prepareDispatch(manifest, { pluginDir, models: DEFAULT_MODELS })).toThrow(/promptFile|bytes/i);
  });

  it("delivers verified promptFile content into prepared unit promptText", () => {
    const manifest = DispatchManifestSchema.parse({
      projectId: "project-demo",
      taskKey: "EX-110",
      request: "Run from verified prompt file",
      operationKind: "new-wave",
      units: [{ id: "u1", title: "Task", ownedPaths: ["src/x.ts"], promptFile: "prompts/u1.md" }],
    });
    const prepared = prepareDispatch(manifest, {
      pluginDir,
      models: DEFAULT_MODELS,
      promptFileContents: { "prompts/u1.md": Buffer.from("Exact verified unit instructions v1", "utf8") },
    });
    expect(prepared.ready).toBe(true);
    if (!prepared.ready) return;
    expect(prepared.units[0].promptText).toContain("Exact verified unit instructions v1");
    expect(prepared.units[0].promptText).not.toContain("Follow the instructions in prompt file:");
  });
});

describe("prepareDispatch", () => {
  const now = new Date("2026-06-01T12:00:00.000Z");

  it("honors explicit project overrides for both worktrees and personal workspaces", () => {
    const manifest = {
      taskKey: "EX-51",
      request: "Implement the parser and check the docs",
      projectId: "git-demo",
      units: [
        { id: "parser", title: "Parser", ownedPaths: ["src/parser.ts"], prompt: "Build parser" },
        { id: "audit", title: "Audit", kind: "readonly" as const, prompt: "Check the docs" },
      ],
    };
    const deps = { pluginDir, models: DEFAULT_MODELS, now };
    const defaultProjects = prepareDispatch(manifest, deps);
    const overrides = prepareDispatch({
      ...manifest,
      units: [
        { ...manifest.units[0], projectId: " other-git-demo " },
        { ...manifest.units[1], projectId: " personal-demo " },
      ],
    }, deps);
    expect(defaultProjects.ready).toBe(true);
    expect(overrides.ready).toBe(true);
    if (!defaultProjects.ready || !overrides.ready) return;
    expect(overrides.units.map(({ spawnArgs }) => spawnArgs[spawnArgs.indexOf("--project") + 1]))
      .toEqual(["other-git-demo", "personal-demo"]);
    expect(overrides.receiptHash).not.toBe(defaultProjects.receiptHash);
  });

  it.each([
    { codeTiers: ["T1"] as const, variant: "direct", tier: "T1", profile: "economy", skills: ["tdd", "cross-review"] },
    { codeTiers: ["T1", "T1"] as const, variant: "wave_lot", tier: "T1", profile: "economy", skills: ["tdd", "cross-review"] },
    { codeTiers: ["T2"] as const, variant: "wave_lot", tier: "T2", profile: "economy", skills: ["tdd", "cross-review"] },
    { codeTiers: ["T3", "T2"] as const, variant: "wave_lot", tier: "T3", profile: "quality", skills: ["tdd", "cross-review", "risky-changes"] },
  ])("triages a read-only audit with code units $codeTiers as $variant at $tier", ({ codeTiers, variant, tier, profile, skills }) => {
    const result = prepareDispatch({
      taskKey: "EX-52",
      request: "Read-only audit of the docs alongside parser work using economy",
      units: [
        ...codeTiers.map((tier, index) => ({
          id: `parser-${index}`, title: "Parser", tier, ownedPaths: [`src/parser-${index}.ts`], prompt: "Build parser",
        })),
        { id: "audit", title: "Audit", kind: "readonly", tier: "T3", prompt: "Check the docs" },
      ],
    }, { pluginDir, models: DEFAULT_MODELS, now });
    expect(result).toMatchObject({ ready: true, triage: {
      variant, tier, flags: { readOnly: false }, recommendedProfile: profile, suggestedSkills: expect.arrayContaining(skills),
    } });
  });

  it("blocks when contextCheck returns block and forwards operationKind and overrideReason", () => {
    const reworkCheck = vi.fn();
    const contextCheck = vi.fn(() => ({
      action: "block" as const,
      level: "hard" as const,
      reason: { en: "Context budget exhausted", pt: "Orçamento de contexto esgotado" },
    }));
    const result = prepareDispatch(
      {
        taskKey: "EX-20",
        request: "Implement parser helper",
        operationKind: "new-wave",
        overrideContextLimit: null,
        units: [{ id: "u1", title: "Parser", ownedPaths: ["src/parser.ts"], prompt: "Build parser" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now, contextCheck, reworkCheck },
    );
    expect(contextCheck).toHaveBeenCalledWith({ operationKind: "new-wave", overrideReason: null });
    expect(reworkCheck).not.toHaveBeenCalled();
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.blockedBy).toBe("context-budget");
      expect(result.contextDecision?.action).toBe("block");
    }
  });

  it("blocks exhausted rework or returns the override decision and warning", () => {
    const manifest = {
      taskKey: " TASK-42 ", request: "Fix parser", operationKind: "rework",
      units: [{ id: "r4", title: "Parser", ownedPaths: ["src/parser.ts"], prompt: "Fix parser" }],
    } as const;
    const decision = {
      action: "block" as const, maxReworkRounds: 3, overrideReason: null,
      exceededUnits: [{ unitId: "r4", priorRounds: 3, matchedReceiptIds: ["receipt-1", "receipt-2", "receipt-3"] }],
      reason: { en: "Rework limit reached", pt: "Limite de rework atingido" },
    };
    const contextDecision = {
      action: "warn" as const, level: "soft" as const,
      reason: { en: "Context warning", pt: "Aviso de contexto" },
    };
    const reworkCheck = vi.fn().mockReturnValueOnce(decision);
    const deps = { pluginDir, models: DEFAULT_MODELS, now, contextCheck: () => contextDecision, reworkCheck };
    expect(prepareDispatch(manifest, deps)).toMatchObject({
      ready: false, blockedBy: "rework-churn", reason: decision.reason.en, reworkDecision: decision,
      warnings: [contextDecision.reason.en, decision.reason.en],
    });
    const override = {
      ...decision, action: "overridden" as const, overrideReason: "Final round",
      reason: { en: "Rework limit overridden", pt: "Excepção ao limite de rework" },
    };
    reworkCheck.mockReturnValueOnce(override);
    expect(prepareDispatch({ ...manifest, overrideReworkLimit: " Final round " }, deps)).toMatchObject({
      ready: true, reworkDecision: override, warnings: expect.arrayContaining([override.reason.en]),
    });
    expect(reworkCheck.mock.calls).toEqual([
      [{ taskKey: "TASK-42", operationKind: "rework", units: [{ id: "r4", ownedPaths: ["src/parser.ts"] }], overrideReason: null }],
      [{ taskKey: "TASK-42", operationKind: "rework", units: [{ id: "r4", ownedPaths: ["src/parser.ts"] }], overrideReason: "Final round" }],
    ]);
  });

  it("blocks suspended shadow triage requests unless approvedByOwner is true", () => {
    const manifest = {
      taskKey: "EX-21",
      request: "Deploy to production right now",
      units: [{ id: "u1", title: "Release", ownedPaths: ["src/release.ts"], prompt: "Prepare release" }],
    };
    const blocked = prepareDispatch(manifest, { pluginDir, models: DEFAULT_MODELS, now });
    expect(blocked.ready).toBe(false);
    if (!blocked.ready) {
      expect(blocked.blockedBy).toBe("triage-approval");
      expect(blocked.triage?.variant).toBe("suspended");
    }

    const approved = prepareDispatch({ ...manifest, approvedByOwner: true }, { pluginDir, models: DEFAULT_MODELS, now });
    expect(approved.ready).toBe(true);
    if (approved.ready) {
      expect(approved.triage.variant).toBe("suspended");
    }
  });

  it("enforces taskKey for code units and non-readonly-artifact modes, while allowing untracked readonly-artifact runs", () => {
    const missingForDraftPr = prepareDispatch(
      {
        mode: "draft-pr",
        request: "Audit authentication flow read-only",
        units: [{ id: "audit", title: "Audit", kind: "readonly", prompt: "Inspect auth" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now },
    );
    expect(missingForDraftPr.ready).toBe(false);
    if (!missingForDraftPr.ready) expect(missingForDraftPr.blockedBy).toBe("missing-task-key");

    const missingForCodeInReadonlyMode = prepareDispatch(
      {
        mode: "readonly-artifact",
        request: "Fix typo in README",
        units: [{ id: "code1", title: "Fix", kind: "code", ownedPaths: ["README.md"], prompt: "Fix typo" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now },
    );
    expect(missingForCodeInReadonlyMode.ready).toBe(false);
    if (!missingForCodeInReadonlyMode.ready) expect(missingForCodeInReadonlyMode.blockedBy).toBe("missing-task-key");

    const allowedReadonly = prepareDispatch(
      {
        mode: "readonly-artifact",
        request: "Audit the module structure read-only",
        units: [
          { id: "audit", title: "Audit", kind: "readonly", domain: "architecture", prompt: "Inspect architecture" },
          { id: "mockup", title: "Mockup", kind: "artifact", domain: "ui-mockup", prompt: "Draw wireframe" },
        ],
      },
      { pluginDir, models: DEFAULT_MODELS, now },
    );
    expect(allowedReadonly.ready).toBe(true);
    if (allowedReadonly.ready) {
      expect(allowedReadonly.taskKey).toBeNull();
      expect(allowedReadonly.units).toHaveLength(2);
      expect(allowedReadonly.units[0].ownedPaths).toEqual([]);
      expect(allowedReadonly.units[0].workspace.mode).toBe("personal-workspace");
      expect(allowedReadonly.units[0].requiresBlindReview).toBe(false);
      expect(allowedReadonly.units[1].ownedPaths).toEqual([]);
      expect(allowedReadonly.units[1].skills.skillNames).toEqual(["global-agent-guardrails", "side-findings", "designs"]);
      expect(allowedReadonly.units[1].requiresBlindReview).toBe(false);
    }
  });

  it("blocks overlapping, empty, non-relative ownedPaths or destructive verifyCmd on code units", () => {
    const overlapping = prepareDispatch(
      {
        taskKey: "EX-30",
        request: "Implement UI and parser",
        units: [
          { id: "u1", title: "UI dir", ownedPaths: ["src/ui/"], prompt: "Edit UI" },
          { id: "u2", title: "UI button", ownedPaths: ["src/ui/Button.tsx"], prompt: "Edit button" },
        ],
      },
      { pluginDir, models: DEFAULT_MODELS, now },
    );
    expect(overlapping.ready).toBe(false);
    if (!overlapping.ready) {
      expect(overlapping.blockedBy).toBe("invalid-owned-paths");
      expect(overlapping.validation?.valid).toBe(false);
    }

    const emptyOwned = prepareDispatch(
      {
        taskKey: "EX-31",
        request: "Implement parser",
        units: [{ id: "u1", title: "Parser", ownedPaths: [], prompt: "Edit parser" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now },
    );
    expect(emptyOwned.ready).toBe(false);
    if (!emptyOwned.ready) expect(emptyOwned.blockedBy).toBe("invalid-owned-paths");

    const destructiveCmd = prepareDispatch(
      {
        taskKey: "EX-32",
        request: "Implement parser",
        units: [{ id: "u1", title: "Parser", ownedPaths: ["src/p.ts"], verifyCmd: "rm -rf ./dist", prompt: "Edit parser" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now },
    );
    expect(destructiveCmd.ready).toBe(false);
    if (!destructiveCmd.ready) expect(destructiveCmd.blockedBy).toBe("invalid-owned-paths");
  });

  it("prepares a full multi-unit dispatch with provider exclusions, blind review for draft-pr code, injected skills and receipt hash", () => {
    const contextCheck = () => ({
      action: "overridden" as const,
      level: "soft" as const,
      reason: { en: "Soft threshold overridden by owner", pt: "Limiar suave ultrapassado pelo dono" },
    });
    const result = prepareDispatch(
      {
        taskKey: "EX-50",
        request: "Implement frontend widget and audit docs",
        mode: "draft-pr",
        operationKind: "new-wave",
        profile: "balanced",
        projectId: "project-demo",
        baseBranch: "origin/main",
        excludeProviders: ["Claude", " claude "],
        overrideContextLimit: "Finishing active sprint",
        units: [
          {
            id: "ui-widget",
            title: "Build filter widget",
            kind: "code",
            tier: "T2",
            domain: "frontend-ui",
            ownedPaths: ["src/ui/Filter.tsx"],
            verifyCmd: "npm test",
            prompt: "Build the Filter widget with TDD.",
          },
          {
            id: "reuse-wt",
            title: "Fix backend bug",
            kind: "code",
            tier: "T3",
            domain: "backend-bug",
            ownedPaths: ["src/api/filter.ts"],
            workspacePath: "/workspaces/workspace-alpha",
            verifyCmd: "npm test",
            prompt: "Fix the filter query bug.",
          },
          {
            id: "doc-audit",
            title: "Audit docs",
            kind: "readonly",
            tier: "T1",
            domain: "docs",
            prompt: "Check documentation consistency.",
          },
        ],
      },
      { pluginDir, models: DEFAULT_MODELS, now, contextCheck },
    );

    expect(result.ready).toBe(true);
    if (!result.ready) return;

    expect(result.blockedBy).toBeNull();
    expect(result.excludedProviders).toEqual(["claude"]);
    expect(result.receiptId).toMatch(/^dsp-[a-f0-9]{12}$/);
    expect(result.receiptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.warnings).toContain("Soft threshold overridden by owner");

    for (const unit of result.units) {
      expect(unit.author.lab).not.toBe("anthropic");
      expect(unit.author.provider).not.toBe("claude-code");
      expect(unit.reviewers.every((r) => r.lab !== "anthropic")).toBe(true);
      expect(unit.promptText).toContain(result.receiptId);
      expect(unit.promptText).toContain(result.receiptHash);
    }
    expect(result.lotReview.reviewers.every((r) => r.lab !== "anthropic")).toBe(true);

    const [uiUnit, bugUnit, auditUnit] = result.units;
    for (const codeUnit of [uiUnit, bugUnit]) {
      expect(codeUnit.spawnArgs).toContain("--project");
      expect(codeUnit.spawnArgs[codeUnit.spawnArgs.indexOf("--project") + 1]).toBe("project-demo");
    }
    expect(uiUnit.requiresBlindReview).toBe(true);
    expect(uiUnit.workspace.mode).toBe("new-worktree");
    expect(uiUnit.skills.skillNames).toEqual(["global-agent-guardrails", "side-findings", "tdd", "designs"]);
    expect(uiUnit.promptText).toContain("Build the Filter widget with TDD.");
    expect(uiUnit.promptText).toContain(join(pluginDir, "skills", "designs", "SKILL.md"));

    expect(bugUnit.requiresBlindReview).toBe(true);
    expect(bugUnit.workspace.mode).toBe("existing-workspace");
    expect(bugUnit.spawnArgs).toContain("--environment");
    expect(bugUnit.spawnArgs).toContain("/workspaces/workspace-alpha");
    expect(bugUnit.skills.skillNames).toEqual([
      "global-agent-guardrails", "side-findings", "tdd", "systematic-debugging", "risky-changes",
    ]);

    expect(auditUnit.requiresBlindReview).toBe(false);
    expect(auditUnit.ownedPaths).toEqual([]);
    expect(auditUnit.workspace.mode).toBe("personal-workspace");
    expect(auditUnit.spawnArgs).toContain("--new-environment");
    expect(auditUnit.spawnArgs).toContain("personal");
    expect(auditUnit.spawnArgs).not.toContain("--project");
    expect(auditUnit.spawnArgs).not.toContain("--permission-mode");
  });
});

// --- F9-P02 (HAR-424/HAR-426): cascades and dualReview reach assignWave through prepareDispatch ---
describe("prepareDispatch forwards cascades and dualReview", () => {
  const now = new Date("2026-06-01T12:00:00.000Z");
  const t3Manifest = {
    taskKey: "EX-424",
    request: "Harden the parser",
    approvedByOwner: true,
    units: [{ id: "u1", title: "Parser", tier: "T3" as const, ownedPaths: ["src/parser.ts"], prompt: "Harden parser" }],
  };
  const t2Manifest = { ...t3Manifest, units: [{ ...t3Manifest.units[0], tier: "T2" as const }] };

  it("uses 1 T3 reviewer with dualReview false, 2 with true and the legacy 2 when omitted", () => {
    const reviewersFor = (dualReview?: boolean) => {
      const prepared = prepareDispatch(t3Manifest, {
        pluginDir, models: DEFAULT_MODELS, now, ...(dualReview === undefined ? {} : { dualReview }),
      });
      expect(prepared.ready).toBe(true);
      return prepared.ready ? prepared.units[0].reviewers.length : -1;
    };
    expect(reviewersFor(false)).toBe(1);
    expect(reviewersFor(true)).toBe(2);
    expect(reviewersFor(undefined)).toBe(2);
  });

  it("only assigns authors and reviewers that are ON in the cascades", () => {
    const baseline = prepareDispatch(t2Manifest, { pluginDir, models: DEFAULT_MODELS, now });
    expect(baseline.ready).toBe(true);
    if (!baseline.ready) return;
    const usual = baseline.units[0].author.modelId;
    const usualLab = baseline.units[0].author.lab;
    const author = DEFAULT_MODELS.find((model) => model.tiers.includes("T2") && model.id !== usual && model.lab !== usualLab)!;
    const reviewer = DEFAULT_MODELS.find((model) => model.reviewerTiers.includes("T2") && model.lab !== author.lab
      && model.id !== baseline.units[0].reviewers[0]?.modelId)!;
    const prepared = prepareDispatch(t2Manifest, {
      pluginDir, models: DEFAULT_MODELS, now,
      cascades: {
        workerCascade: [{ modelId: usual, enabled: false }, { modelId: author.id, enabled: true }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: reviewer.id, enabled: true }],
      },
    });
    expect(prepared.ready).toBe(true);
    if (!prepared.ready) return;
    expect(prepared.units[0].author.modelId).toBe(author.id);
    expect(prepared.units[0].reviewers.map(({ modelId }) => modelId)).toEqual([reviewer.id]);
  });

  it("refuses an empty ON worker cascade instead of falling back to the catalog", () => {
    expect(() => prepareDispatch(t2Manifest, {
      pluginDir, models: DEFAULT_MODELS, now,
      cascades: {
        workerCascade: [{ modelId: DEFAULT_MODELS[0].id, enabled: false }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: DEFAULT_MODELS[0].id, enabled: true }],
      },
    })).toThrow(/owner_cascade_empty/);
  });

  it("propagates serviceTier into receiptHash and emits --service-tier fast in buildSpawnArgv only when supported/active", () => {
    const fastModel = {
      ...DEFAULT_MODELS.find((m) => m.id === "codex/gpt-6.2-sol")!,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
      supportedServiceTiers: ["fast"],
    };
    const noTierModel = {
      ...DEFAULT_MODELS.find((m) => m.id === "claude-code/claude-sonnet-5-5")!,
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
      supportedServiceTiers: [] as string[],
    };
    const models = [fastModel, noTierModel];

    // 1. Default serviceTier on fast-capable model -> "fast" propagated to author, receiptHash and --service-tier fast
    const fastPrepared = prepareDispatch(t2Manifest, {
      pluginDir, models, now,
      cascades: {
        workerCascade: [{ modelId: fastModel.id, enabled: true }],
        reserveCascade: [],
        reviewerCascade: [{ modelId: noTierModel.id, enabled: true }],
      },
    });
    expect(fastPrepared.ready).toBe(true);
    if (!fastPrepared.ready) return;
    expect(fastPrepared.units[0].author.reasoning).toBe("medium");
    expect((fastPrepared.units[0].author as { serviceTier?: string | null }).serviceTier).toBe("fast");
    expect(fastPrepared.units[0].spawnArgs).toContain("--service-tier");
    const tierIdx = fastPrepared.units[0].spawnArgs.indexOf("--service-tier");
    expect(fastPrepared.units[0].spawnArgs[tierIdx + 1]).toBe("fast");

    // 2. Explicit serviceTier "default" omits --service-tier and changes receiptHash/receiptId
    const defaultTierPrepared = prepareDispatch(t2Manifest, {
      pluginDir, models, now,
      cascades: {
        workerCascade: [{ modelId: fastModel.id, enabled: true, serviceTier: "default" } as any],
        reserveCascade: [],
        reviewerCascade: [{ modelId: noTierModel.id, enabled: true }],
      },
    });
    expect(defaultTierPrepared.ready).toBe(true);
    if (!defaultTierPrepared.ready) return;
    expect((defaultTierPrepared.units[0].author as { serviceTier?: string | null }).serviceTier).toBe("default");
    expect(defaultTierPrepared.units[0].spawnArgs).not.toContain("--service-tier");
    expect(defaultTierPrepared.receiptHash).not.toBe(fastPrepared.receiptHash);
    expect(defaultTierPrepared.receiptId).not.toBe(fastPrepared.receiptId);

    // 3. Model with supportedServiceTiers: [] never emits --service-tier even if cascade requests "fast"
    const unsupportedPrepared = prepareDispatch(t2Manifest, {
      pluginDir, models, now,
      cascades: {
        workerCascade: [{ modelId: noTierModel.id, enabled: true, serviceTier: "fast" } as any],
        reserveCascade: [],
        reviewerCascade: [{ modelId: fastModel.id, enabled: true }],
      },
    });
    expect(unsupportedPrepared.ready).toBe(true);
    if (!unsupportedPrepared.ready) return;
    expect((unsupportedPrepared.units[0].author as { serviceTier?: string | null }).serviceTier).toBeUndefined();
    expect(unsupportedPrepared.units[0].spawnArgs).not.toContain("--service-tier");
    expect((unsupportedPrepared.units[0].reviewers[0] as { serviceTier?: string | null }).serviceTier).toBe("fast");

    // 4. Model with omitted supportedServiceTiers (undefined metadata) never emits --service-tier even if cascade requests "fast"
    const unknownTierModel = {
      ...DEFAULT_MODELS.find((m) => m.id === "claude-code/claude-sonnet-5-5")!,
    };
    delete unknownTierModel.supportedServiceTiers;
    const unknownTierPrepared = prepareDispatch(t2Manifest, {
      pluginDir, models: [fastModel, unknownTierModel], now,
      cascades: {
        workerCascade: [{ modelId: unknownTierModel.id, enabled: true, serviceTier: "fast" } as any],
        reserveCascade: [],
        reviewerCascade: [{ modelId: fastModel.id, enabled: true }],
      },
    });
    expect(unknownTierPrepared.ready).toBe(true);
    if (!unknownTierPrepared.ready) return;
    expect((unknownTierPrepared.units[0].author as { serviceTier?: string | null }).serviceTier).toBeUndefined();
    expect(unknownTierPrepared.units[0].spawnArgs).not.toContain("--service-tier");
    expect((unknownTierPrepared.units[0].reviewers[0] as { serviceTier?: string | null }).serviceTier).toBe("fast");
  });
});

describe("PR-DIS: resolveSkillsV1 integration, per-project profiles, catalog fail-closed and receipt/idempotency digests", () => {
  const now = new Date("2026-06-01T12:00:00.000Z");
  const hexSha = (ch: string) => ch.repeat(64);

  it("resolves distinct skills for two units in the same manifest with different projectIds", () => {
    const policy = {
      version: 1 as const,
      revision: 4,
      roles: {
        worker: { always: ["side-findings", "tdd"], onBug: ["systematic-debugging"], onT3: ["risky-changes"] },
        reviewer: { always: ["cross-review", "side-findings"], onBug: [], onT3: ["risky-changes"] },
        integrator: { always: ["side-findings"], onBug: [], onT3: ["risky-changes"] },
        planner: { always: ["plan-wave", "before-building"], onBug: [], onT3: ["risky-changes"] },
      },
      projects: {
        "proj-alpha": {
          skills: { always: ["alpha-always"], byDomain: { ui: ["alpha-ui"] } },
        },
        "proj-beta": {
          skills: { always: ["beta-always"], byDomain: { ui: ["beta-ui"] } },
        },
      },
    };
    const baseEntries = [
      { id: "sk-guard", name: "global-agent-guardrails", scope: "bb-user", providers: [], path: "/skills/guard/SKILL.md", sha256: hexSha("1") },
      { id: "sk-sf", name: "side-findings", scope: "bb-user", providers: [], path: "/skills/sf/SKILL.md", sha256: hexSha("2") },
      { id: "sk-tdd", name: "tdd", scope: "bb-user", providers: [], path: "/skills/tdd/SKILL.md", sha256: hexSha("3") },
    ];
    const skillCatalogByProject = {
      "proj-alpha": {
        bbProjectId: "proj-alpha",
        environmentId: "env-alpha",
        skills: [
          ...baseEntries,
          { id: "sk-alpha-always", name: "alpha-always", scope: "bb-project", providers: [], path: "/alpha/always/SKILL.md", sha256: hexSha("a") },
          { id: "sk-alpha-ui", name: "alpha-ui", scope: "bb-project", providers: [], path: "/alpha/ui/SKILL.md", sha256: hexSha("b") },
        ],
      },
      "proj-beta": {
        bbProjectId: "proj-beta",
        environmentId: "env-beta",
        skills: [
          ...baseEntries,
          { id: "sk-beta-always", name: "beta-always", scope: "bb-project", providers: [], path: "/beta/always/SKILL.md", sha256: hexSha("c") },
          { id: "sk-beta-ui", name: "beta-ui", scope: "bb-project", providers: [], path: "/beta/ui/SKILL.md", sha256: hexSha("d") },
        ],
      },
    };

    const prepared = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Implement UI widgets across two projects",
        projectId: "proj-alpha",
        units: [
          { id: "u-alpha", title: "Alpha UI", domain: "ui", projectId: "proj-alpha", ownedPaths: ["src/alpha.tsx"], prompt: "Build alpha UI" },
          { id: "u-beta", title: "Beta UI", domain: "ui", projectId: "proj-beta", ownedPaths: ["src/beta.tsx"], prompt: "Build beta UI" },
        ],
      },
      {
        pluginDir,
        models: DEFAULT_MODELS,
        now,
        projectProfiles: policy,
        skillCatalogByProject,
      },
    );

    expect(prepared.ready).toBe(true);
    if (!prepared.ready) return;
    expect(prepared.units[0].skills.skillNames).toEqual([
      "global-agent-guardrails",
      "side-findings",
      "tdd",
      "alpha-always",
      "alpha-ui",
    ]);
    expect(prepared.units[1].skills.skillNames).toEqual([
      "global-agent-guardrails",
      "side-findings",
      "tdd",
      "beta-always",
      "beta-ui",
    ]);

    // Exact parity of IDs, order, paths, scopes, reasons, and SHA-256 hashes with resolveSkillsV1 (PR-POL)
    const directAlpha = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "proj-alpha",
        environmentId: "env-alpha",
        units: [{
          unitKey: "u-alpha",
          role: "worker",
          kind: "code",
          tier: "T2",
          domain: "ui",
          providerId: prepared.units[0].author.provider,
          isBug: false,
          extraSkills: [],
        }],
      },
      policy,
      skillCatalogByProject["proj-alpha"],
    );
    const directBeta = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "proj-beta",
        environmentId: "env-beta",
        units: [{
          unitKey: "u-beta",
          role: "worker",
          kind: "code",
          tier: "T2",
          domain: "ui",
          providerId: prepared.units[1].author.provider,
          isBug: false,
          extraSkills: [],
        }],
      },
      policy,
      skillCatalogByProject["proj-beta"],
    );
    expect("skills" in directAlpha.units[0] && "skills" in directBeta.units[0]).toBe(true);
    if (!("skills" in directAlpha.units[0]) || !("skills" in directBeta.units[0])) return;
    expect(prepared.units[0].skills.resolvedSkills).toEqual(directAlpha.units[0].skills);
    expect(prepared.units[1].skills.resolvedSkills).toEqual(directBeta.units[0].skills);
    expect(prepared.units[0].skills.skillIds).toEqual(directAlpha.units[0].skills.map((s) => s.id));
    expect(prepared.units[0].skills.skillPaths).toEqual(directAlpha.units[0].skills.map((s) => s.path));
    expect(prepared.skillPolicyRevision).toBe(4);
    expect(prepared.skillResolutionVersion).toBe(1);
    expect(prepared.skillResolutionDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes resolutionDigest, receiptHash and idempotencyKey on skill content or policy revision change, and stays identical on replay", () => {
    const makePolicy = (revision: number): SkillPolicyV1 => ({
      version: 1,
      revision,
      roles: {
        worker: { always: ["side-findings", "tdd"], onBug: ["systematic-debugging"], onT3: ["risky-changes"] },
        reviewer: { always: ["cross-review", "side-findings"], onBug: [], onT3: ["risky-changes"] },
        integrator: { always: ["side-findings"], onBug: [], onT3: ["risky-changes"] },
        planner: { always: ["plan-wave", "before-building"], onBug: [], onT3: ["risky-changes"] },
      },
      projects: {
        "proj-alpha": { skills: { always: ["alpha-always"], byDomain: {} } },
      },
    });
    const makeCatalog = (alphaSha: string) => ({
      "proj-alpha": {
        ok: true as const,
        bbProjectId: "proj-alpha",
        environmentId: "env-alpha",
        hostId: "host-local",
        skills: [
          { id: "sk-guard", name: "global-agent-guardrails", description: null, scope: "bb-user", providers: [], pluginId: null, filePath: "/s/g/SKILL.md", resolvedPath: "/s/g/SKILL.md", path: "/s/g/SKILL.md", sha256: hexSha("1") },
          { id: "sk-sf", name: "side-findings", description: null, scope: "bb-user", providers: [], pluginId: null, filePath: "/s/sf/SKILL.md", resolvedPath: "/s/sf/SKILL.md", path: "/s/sf/SKILL.md", sha256: hexSha("2") },
          { id: "sk-tdd", name: "tdd", description: null, scope: "bb-user", providers: [], pluginId: null, filePath: "/s/tdd/SKILL.md", resolvedPath: "/s/tdd/SKILL.md", path: "/s/tdd/SKILL.md", sha256: hexSha("3") },
          { id: "sk-alpha", name: "alpha-always", description: null, scope: "bb-project", providers: [], pluginId: null, filePath: "/s/a/SKILL.md", resolvedPath: "/s/a/SKILL.md", path: "/s/a/SKILL.md", sha256: alphaSha },
        ],
        rejected: [],
      },
    });

    const manifest = {
      taskKey: "BBP-136",
      request: "Build alpha helper",
      projectId: "proj-alpha",
      units: [
        { id: "u1", title: "Helper A", ownedPaths: ["src/a.ts"], prompt: "Build A" },
        { id: "u2", title: "Helper B", ownedPaths: ["src/b.ts"], prompt: "Build B" },
      ],
    };

    const run1 = prepareDispatch(manifest, {
      pluginDir, models: DEFAULT_MODELS, now,
      projectProfiles: makePolicy(2),
      skillCatalogByProject: makeCatalog(hexSha("a")),
    });
    const replayDifferentOrderAndProfile = prepareDispatch(
      { ...manifest, profile: "quality", units: [manifest.units[1], manifest.units[0]] },
      {
        pluginDir, models: DEFAULT_MODELS, now, parentThreadId: "thread-other",
        projectProfiles: makePolicy(2),
        skillCatalogByProject: makeCatalog(hexSha("a")),
      },
    );
    const contentChanged = prepareDispatch(manifest, {
      pluginDir, models: DEFAULT_MODELS, now,
      projectProfiles: makePolicy(2),
      skillCatalogByProject: makeCatalog(hexSha("f")),
    });
    const revisionChanged = prepareDispatch(manifest, {
      pluginDir, models: DEFAULT_MODELS, now,
      projectProfiles: makePolicy(3),
      skillCatalogByProject: makeCatalog(hexSha("a")),
    });

    expect(run1.ready && replayDifferentOrderAndProfile.ready && contentChanged.ready && revisionChanged.ready).toBe(true);
    if (!run1.ready || !replayDifferentOrderAndProfile.ready || !contentChanged.ready || !revisionChanged.ready) return;

    // Replay without extra spawn: identical idempotencyKey & skillResolutionDigest
    expect(replayDifferentOrderAndProfile.skillResolutionDigest).toBe(run1.skillResolutionDigest);
    expect(replayDifferentOrderAndProfile.idempotencyKey).toBe(run1.idempotencyKey);

    // Content change invalidates digest, receiptHash, and idempotencyKey
    expect(contentChanged.skillResolutionDigest).not.toBe(run1.skillResolutionDigest);
    expect(contentChanged.receiptHash).not.toBe(run1.receiptHash);
    expect(contentChanged.idempotencyKey).not.toBe(run1.idempotencyKey);

    // Policy revision change invalidates digest, receiptHash, and idempotencyKey
    expect(revisionChanged.skillPolicyRevision).toBe(3);
    expect(revisionChanged.skillResolutionDigest).not.toBe(run1.skillResolutionDigest);
    expect(revisionChanged.receiptHash).not.toBe(run1.receiptHash);
    expect(revisionChanged.idempotencyKey).not.toBe(run1.idempotencyKey);

    // Legacy v0 idempotencyKey (no skillResolution) differs cleanly from v1
    const legacyKey = computeDispatchIdempotencyKey(manifest);
    const v1Key = computeDispatchIdempotencyKey(manifest, {
      skillResolution: {
        version: 1,
        policyRevision: run1.skillPolicyRevision,
        resolutionDigest: run1.skillResolutionDigest,
      },
    });
    expect(legacyKey).not.toBe(run1.idempotencyKey);
    expect(v1Key).toBe(run1.idempotencyKey);
  });

  it("refuses invalid or unauthorized extraSkills fail-closed and never composes paths from free text", () => {
    // Unknown extra skill in portable mode must NOT compose a path from free text
    expect(() => resolveUnitSkills(
      { kind: "code", tier: "T2", domain: "general", extraSkills: ["nonexistent-free-text-skill"] },
      pluginDir,
    )).toThrow(SkillResolutionError);

    // Unauthorized extraSkill in configured mode blocks cleanly while preserving audit decisions
    const contextDecision = {
      action: "overridden" as const,
      level: "soft" as const,
      reason: { en: "Context override kept for audit", pt: "Excepção de contexto mantida para auditoria" },
    };
    const reworkDecision = {
      action: "overridden" as const,
      maxReworkRounds: 3,
      overrideReason: "Owner approved rework",
      exceededUnits: [{ unitId: "u1", priorRounds: 3, matchedReceiptIds: ["r1", "r2", "r3"] }],
      reason: { en: "Rework override kept for audit", pt: "Excepção de rework mantida para auditoria" },
    };
    const policy: SkillPolicyV1 = {
      version: 1,
      revision: 1,
      roles: {
        worker: { always: ["side-findings", "tdd"], onBug: [], onT3: [] },
        reviewer: { always: ["cross-review", "side-findings"], onBug: [], onT3: [] },
        integrator: { always: ["side-findings"], onBug: [], onT3: [] },
        planner: { always: ["plan-wave"], onBug: [], onT3: [] },
      },
      projects: {},
    };
    const catalog = {
      "proj-alpha": {
        bbProjectId: "proj-alpha",
        environmentId: "env-alpha",
        skills: [
          { id: "sk-guard", name: "global-agent-guardrails", scope: "bb-user", providers: [], path: "/s/g/SKILL.md", sha256: hexSha("1") },
          { id: "sk-sf", name: "side-findings", scope: "bb-user", providers: [], path: "/s/sf/SKILL.md", sha256: hexSha("2") },
          { id: "sk-tdd", name: "tdd", scope: "bb-user", providers: [], path: "/s/tdd/SKILL.md", sha256: hexSha("3") },
          { id: "sk-extra", name: "unapproved-extra", scope: "bb-user", providers: [], path: "/s/e/SKILL.md", sha256: hexSha("4") },
        ],
      },
    };

    const blocked = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Run with unauthorized extra skill",
        projectId: "proj-alpha",
        overrideContextLimit: "audit",
        overrideReworkLimit: "Owner approved rework",
        units: [{
          id: "u1",
          title: "Task",
          ownedPaths: ["src/x.ts"],
          prompt: "Do work",
          extraSkills: ["unapproved-extra"],
        }],
      },
      {
        pluginDir,
        models: DEFAULT_MODELS,
        now,
        projectProfiles: policy,
        skillCatalogByProject: catalog,
        contextCheck: () => contextDecision,
        reworkCheck: () => reworkDecision,
      },
    );

    expect(blocked.ready).toBe(false);
    if (blocked.ready) return;
    expect(blocked.blockedBy).toBe("skill-resolution");
    expect(blocked.reason).toContain("skill_forbidden");
    // Audit flow preserved
    expect(blocked.contextDecision).toEqual(contextDecision);
    expect(blocked.reworkDecision).toEqual(reworkDecision);
    expect(blocked.triage).not.toBeNull();
    expect(blocked.validation?.valid).toBe(true);
    expect(blocked.warnings).toContain(contextDecision.reason.en);
    expect(blocked.warnings).toContain(reworkDecision.reason.en);
  });

  it("never falls back to default policy or portable catalog after configured catalog failure or missing project catalog", () => {
    const failedCatalog = {
      "proj-alpha": {
        ok: false as const,
        bbProjectId: "proj-alpha",
        environmentId: "env-alpha",
        code: "environment_unavailable" as const,
        message: "Target environment is offline",
      },
    };

    expect(() => resolveUnitSkills(
      { kind: "code", tier: "T2", domain: "ui", projectId: "proj-alpha", extraSkills: [] },
      pluginDir,
      { skillCatalogByProject: failedCatalog },
    )).toThrow(SkillCatalogUnavailableError);

    const blockedFailed = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Build UI",
        projectId: "proj-alpha",
        units: [{ id: "u1", title: "UI", domain: "ui", ownedPaths: ["src/ui.tsx"], prompt: "Build UI" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now, skillCatalogByProject: failedCatalog },
    );
    expect(blockedFailed.ready).toBe(false);
    if (!blockedFailed.ready) {
      expect(blockedFailed.blockedBy).toBe("skill-catalog-unavailable");
      expect(blockedFailed.reason).toContain("environment_unavailable");
    }

    const blockedMissing = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Build UI",
        projectId: "proj-missing",
        units: [{ id: "u1", title: "UI", domain: "ui", ownedPaths: ["src/ui.tsx"], prompt: "Build UI" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now, skillCatalogByProject: {} },
    );
    expect(blockedMissing.ready).toBe(false);
    if (!blockedMissing.ready) {
      expect(blockedMissing.blockedBy).toBe("skill-catalog-unavailable");
      expect(blockedMissing.reason).toContain("proj-missing");
    }

    const blockedMismatch = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Build UI",
        projectId: "proj-alpha",
        units: [{ id: "u1", title: "UI", domain: "ui", ownedPaths: ["src/ui.tsx"], prompt: "Build UI" }],
      },
      {
        pluginDir,
        models: DEFAULT_MODELS,
        now,
        skillCatalogByProject: {
          "proj-alpha": {
            bbProjectId: "proj-beta",
            environmentId: "env-beta",
            skills: [],
          },
        },
      },
    );
    expect(blockedMismatch.ready).toBe(false);
    if (!blockedMismatch.ready) {
      expect(blockedMismatch.blockedBy).toBe("skill-catalog-unavailable");
      expect(blockedMismatch.reason).toContain("proj-beta");
    }
  });

  it("avoids repeating skills or the skills appendix in promptText and adapts ProfileStoreV1 snapshots", () => {
    const profileStore = {
      ...createDefaultProfileStore(),
      revision: 5,
      projects: {
        "proj-alpha": {
          skills: { always: ["tdd", "designs"], byDomain: { ui: ["designs"] } },
        },
      },
    };

    const first = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Build UI",
        projectId: "proj-alpha",
        units: [{ id: "u1", title: "UI", domain: "ui", ownedPaths: ["src/ui.tsx"], prompt: "Build UI component" }],
      },
      { pluginDir, models: DEFAULT_MODELS, now, projectProfiles: profileStore },
    );
    expect(first.ready).toBe(true);
    if (!first.ready) return;
    expect(first.skillPolicyRevision).toBe(5);
    // "tdd" and "designs" appear only once despite overlap between role, project:always, and project:byDomain
    expect(first.units[0].skills.skillNames).toEqual(["global-agent-guardrails", "side-findings", "tdd", "designs"]);
    const headerMatches = first.units[0].promptText.match(/## Mandatory Skills \(auto-injected\)/g) ?? [];
    expect(headerMatches).toHaveLength(1);

    // Passing a prompt that already contains the appendix must not duplicate it
    const replayPrompt = prepareDispatch(
      {
        taskKey: "BBP-136",
        request: "Build UI",
        projectId: "proj-alpha",
        units: [{
          id: "u1",
          title: "UI",
          domain: "ui",
          ownedPaths: ["src/ui.tsx"],
          prompt: `Build UI component\n\n${first.units[0].skills.promptAppendix}`,
        }],
      },
      { pluginDir, models: DEFAULT_MODELS, now, projectProfiles: profileStore },
    );
    expect(replayPrompt.ready).toBe(true);
    if (!replayPrompt.ready) return;
    const replayMatches = replayPrompt.units[0].promptText.match(/## Mandatory Skills \(auto-injected\)/g) ?? [];
    expect(replayMatches).toHaveLength(1);
    expect(BUNDLED_PACKAGE_SKILLS).toContain("global-agent-guardrails");
  });
});
