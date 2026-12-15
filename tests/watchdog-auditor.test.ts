import { describe, expect, it } from "vitest";
import {
  auditDryBypassStreak,
  auditPendingReviews,
  auditUntrackedChild,
  countPriorReworkRounds,
  ComplianceFindingSchema,
  ComplianceSummarySchema,
  DispatchReceiptSchema,
  evaluateReworkBudget,
  markReceiptUnitReviewed,
  summarizeCompliance,
  upsertComplianceFinding,
} from "../src/auditor/index.js";
import {
  buildHandoverBriefing,
  DEFAULT_WATCHDOG_CONFIG,
  evaluateContextBudget,
  summarizeWatchdog,
  upsertContextSnapshot,
  ThreadContextSnapshotSchema,
  WatchdogConfigSchema,
  WatchdogEvaluationSchema,
} from "../src/watchdog/index.js";

const UPDATED = "2026-01-02T03:04:05.000Z";
const baseSnapshot = { threadId: "thread-orchestrator", modelContextWindow: 1_000_000, updatedAt: UPDATED };

describe("context budget", () => {
  it("validates defaults, ordered limits and snapshot inputs", () => {
    expect(WatchdogConfigSchema.parse({})).toEqual({
      policy: "progressive", softTokens: 150_000, softPercent: 50,
      hardTokens: 300_000, hardPercent: 75, maxTrackedThreads: 50, maxReworkRounds: 3,
    });
    expect(WatchdogConfigSchema.safeParse({ softTokens: 300_001 }).success).toBe(false);
    expect(WatchdogConfigSchema.safeParse({ softPercent: 76 }).success).toBe(false);
    expect(WatchdogConfigSchema.safeParse({ hardPercent: 100 }).success).toBe(false);
    expect(WatchdogConfigSchema.safeParse({ maxTrackedThreads: 201 }).success).toBe(false);
    for (const maxReworkRounds of [0, 1.5, 11]) {
      expect(WatchdogConfigSchema.safeParse({ maxReworkRounds }).success).toBe(false);
    }

    const snapshot = { ...baseSnapshot, usedTokens: 1_334, modelContextWindow: 4_000 };
    expect(ThreadContextSnapshotSchema.parse(snapshot)).toMatchObject({ percent: 33.4, activeChildren: 0 });
    expect(ThreadContextSnapshotSchema.parse({ ...snapshot, usedTokens: 8_000 }).percent).toBe(100);
    expect(ThreadContextSnapshotSchema.safeParse({ ...snapshot, modelContextWindow: 0 }).success).toBe(false);
    expect(ThreadContextSnapshotSchema.safeParse({ ...snapshot, percent: -1 }).success).toBe(false);
    expect(ThreadContextSnapshotSchema.safeParse({ ...snapshot, updatedAt: "yesterday" }).success).toBe(false);
  });

  it.each([
    ["progressive", 149_999, undefined, "ok", "allow"],
    ["progressive", 150_000, undefined, "soft", "warn"],
    ["progressive", 150_000, "Finish the handover", "soft", "warn"],
    ["progressive", 300_000, undefined, "hard", "block"],
    ["progressive", 300_000, " \n  ", "hard", "block"],
    ["progressive", 300_000, "Finish the handover", "hard", "overridden"],
    ["advisory", 149_999, "Finish the handover", "ok", "allow"],
    ["advisory", 150_000, undefined, "soft", "warn"],
    ["advisory", 300_000, "Finish the handover", "hard", "warn"],
    ["strict", 149_999, undefined, "ok", "allow"],
    ["strict", 150_000, undefined, "soft", "block"],
    ["strict", 150_000, "Finish the handover", "soft", "overridden"],
    ["strict", 300_000, undefined, "hard", "block"],
    ["strict", 300_000, "Finish the handover", "hard", "overridden"],
  ] as const)("%s at %i tokens with override %s is %s/%s", (policy, usedTokens, overrideReason, level, action) => {
    const result = evaluateContextBudget(
      { ...baseSnapshot, usedTokens },
      { ...DEFAULT_WATCHDOG_CONFIG, policy },
      { overrideReason },
    );
    expect(WatchdogEvaluationSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      level, action, policy, operationKind: "new-wave", threadId: "thread-orchestrator",
      usedTokens, modelContextWindow: 1_000_000, cleanBoundary: true,
      overrideReason: action === "overridden" ? overrideReason : null,
    });
  });

  it.each(["review", "rework", "cleanup"] as const)("warns and permits %s at either threshold under all policies", (operationKind) => {
    for (const policy of ["progressive", "advisory", "strict"] as const) {
      for (const [usedTokens, level] of [[150_000, "soft"], [300_000, "hard"]] as const) {
        const result = evaluateContextBudget(
          { ...baseSnapshot, usedTokens, activeChildren: 1 },
          { ...DEFAULT_WATCHDOG_CONFIG, policy },
          { operationKind, overrideReason: "Unused justification" },
        );
        expect(result).toMatchObject({ operationKind, level, action: "warn", cleanBoundary: false, overrideReason: null });
      }
    }
  });

  it("uses rounded usage percentages and sanitizes the override preview", () => {
    const snapshot = { ...baseSnapshot, modelContextWindow: 100_000, percent: 0 };
    expect(evaluateContextBudget({ ...snapshot, usedTokens: 49_960 })).toMatchObject({
      percent: 50, level: "soft", action: "warn",
    });
    const result = evaluateContextBudget({ ...snapshot, usedTokens: 74_960 }, DEFAULT_WATCHDOG_CONFIG, {
      overrideReason: ` \n TOKEN=demo-secret  ${"x".repeat(260)}\t`,
    });
    expect(result).toMatchObject({ percent: 75, level: "hard", action: "overridden" });
    expect(result.overrideReason).toHaveLength(240);
    expect(result.overrideReason).toMatch(/^TOKEN=\*\*\* x+\.\.\.$/);
  });
});

describe("context tracking and handover", () => {
  it("keeps the latest snapshot for each thread and evicts the oldest without mutating input", () => {
    const oldest = { ...baseSnapshot, threadId: "thread-old", usedTokens: 1_000 };
    const previous = { ...baseSnapshot, usedTokens: 200_000, updatedAt: "2026-01-02T03:10:00Z" };
    const other = { ...baseSnapshot, threadId: "thread-other", usedTokens: 100_000, updatedAt: "2026-01-02T03:11:00Z" };
    const history = Object.freeze([oldest, other, previous, { ...baseSnapshot, usedTokens: 500 }]);
    const next = { ...previous, usedTokens: 320_000, updatedAt: "2026-01-02T03:12:00Z" };

    expect(upsertContextSnapshot(history, next, 2)).toMatchObject([
      { threadId: "thread-orchestrator", usedTokens: 320_000, percent: 32, updatedAt: next.updatedAt },
      { threadId: "thread-other", usedTokens: 100_000 },
    ]);
    expect(upsertContextSnapshot([next], previous, 2)).toMatchObject([{ usedTokens: 320_000, updatedAt: next.updatedAt }]);
    expect(history).toHaveLength(4);
  });

  it("summarizes exclusive alert levels, peak tokens and peak percentage independently of policy", () => {
    const snapshots = [
      { ...baseSnapshot, usedTokens: 90_000 },
      { ...baseSnapshot, threadId: "thread-review", usedTokens: 30_000, modelContextWindow: 50_000 },
      { ...baseSnapshot, threadId: "thread-cleanup", usedTokens: 320_000 },
    ];
    expect(summarizeWatchdog(snapshots, { policy: "advisory" })).toEqual({
      policy: "advisory", trackedThreads: 3, softAlerts: 1, hardAlerts: 1,
      highestUsedTokens: 320_000, highestPercent: 60, maxReworkRounds: 3,
    });
    expect(summarizeWatchdog([])).toMatchObject({
      trackedThreads: 0, softAlerts: 0, hardAlerts: 0, highestUsedTokens: 0, highestPercent: 0,
    });
  });

  it("builds a short, bilingual checklist with task context and the next step on one line", () => {
    const briefing = buildHandoverBriefing(
      { ...baseSnapshot, title: "Wave review", usedTokens: 150_000 },
      { taskKey: "DEMO-42", nextStep: "Record the verdict\nthen open the next wave" },
    );
    for (const text of [briefing.en, briefing.pt]) {
      expect(text.split("\n").length).toBeLessThanOrEqual(15);
      expect(text).toContain("thread-orchestrator");
      expect(text).toContain("15%");
      expect(text).toContain("DEMO-42");
      expect(text).toContain("Record the verdict then open the next wave");
    }
    expect(briefing.pt).not.toEqual(briefing.en);
  });
});

const reviewUnit = {
  id: "unit-a", kind: "code", title: "Update the workflow", tier: "T2", domain: "workflow",
  authorModelId: "model-author", authorLab: "Lab Alpha", reviewerModelIds: ["model-reviewer"],
  workspaceMode: "new-worktree", workspaceTarget: "workspace-alpha", injectedSkills: ["tdd"],
  requiresBlindReview: true, spawnedThreadId: "thread-worker",
} as const;

const receiptInput = {
  id: "receipt-a", receiptHash: "a".repeat(64), createdAt: UPDATED, mode: "wave-graph",
  operationKind: "new-wave", taskKey: "DEMO-42", profile: "balanced", excludedProviders: [],
  executed: true, overrideContextReason: null,
  units: [{ ...reviewUnit, reviewerModelIds: [...reviewUnit.reviewerModelIds], injectedSkills: [...reviewUnit.injectedSkills] }],
} as const;

it("counts normalized dry receipts after the last execution for the same task", () => {
  const receipt = DispatchReceiptSchema.parse(receiptInput);
  const dry = { ...receipt, executed: false, taskKey: " demo-42 " };
  const receipts = [dry, dry, receipt, dry, { ...receipt, taskKey: "other" }, dry];
  expect(auditDryBypassStreak(receipts, "demo-42")).toBeNull();
  expect(auditDryBypassStreak([...receipts, dry], " DEMO-42 ", 3, UPDATED)).toMatchObject({
    timestamp: UPDATED, severity: "high", kind: "dry-bypass-suspect", dedupeKey: "dry-bypass-suspect:demo-42",
    detail: { en: expect.stringContaining("--execute"), pt: expect.stringContaining("--execute") },
  });
  expect(auditDryBypassStreak([...receipts, dry], "  ")).toBeNull();
});

describe("rework budget", () => {
  const args = {
    taskKey: " TASK-42 ", operationKind: "rework" as const,
    units: [{ id: "r4", ownedPaths: ["src/parser/index.ts"] }, { id: "independent", ownedPaths: ["src/parse.ts"] }],
  };
  const receipt = (id: string, unitId: string, ownedPaths?: string[], extra = {}) => DispatchReceiptSchema.parse({
    ...receiptInput, id, operationKind: "rework", taskKey: "task-42",
    units: [{ ...receiptInput.units[0], id: unitId, ownedPaths }], ...extra,
  });
  const rounds = [
    receipt("receipt-1", "r1", [" ./src\\parser//index.ts "]),
    receipt("receipt-2", "r2", ["src/parser/"]),
    receipt("receipt-3", "r3", ["src/parser/index.ts"]),
  ];

  it("counts executed receipts by normalized task, ID or path and counts each receipt once", () => {
    const sameId = receipt("receipt-id", " R4 ");
    const duplicateMatch = { ...rounds[0], units: [...rounds[0].units, ...sameId.units] };
    const receipts = [
      duplicateMatch, ...rounds.slice(1), sameId,
      receipt("draft", "r4", [], { executed: false }),
      receipt("review", "r4", [], { operationKind: "review" }),
      receipt("other", "r4", [], { taskKey: "TASK-43" }),
      receipt("similar-path", "r5", ["src/parser/index.ts.bak"]),
    ];
    expect(countPriorReworkRounds(receipts, { taskKey: args.taskKey, unitId: "r4", ownedPaths: args.units[0].ownedPaths }))
      .toEqual({ priorRounds: 4, matchedReceiptIds: ["receipt-1", "receipt-2", "receipt-3", "receipt-id"] });
    expect(countPriorReworkRounds([sameId], { taskKey: null, unitId: "r4", ownedPaths: [] }).priorRounds).toBe(0);
    expect(sameId).toMatchObject({ overrideReworkReason: null, overrideApprovalId: null, units: [{ ownedPaths: [] }] });
  });

  it("blocks the fourth round after three renamed rounds and supports an audited exception", () => {
    for (let prior = 0; prior < 3; prior++) {
      expect(evaluateReworkBudget(args, rounds.slice(0, prior))).toMatchObject({ action: "allow", exceededUnits: [] });
    }
    const blocked = evaluateReworkBudget({ ...args, overrideReason: " \n " }, rounds);
    expect(blocked).toMatchObject({
      action: "block", maxReworkRounds: 3,
      exceededUnits: [{ unitId: "r4", priorRounds: 3, matchedReceiptIds: ["receipt-1", "receipt-2", "receipt-3"] }],
    });
    for (const reason of Object.values(blocked.reason)) expect(reason).toMatch(/r4.*3.*3/);
    expect(evaluateReworkBudget(args, rounds, 4).action).toBe("allow");
    const overridden = evaluateReworkBudget({ ...args, overrideReason: ` TOKEN=demo-secret \n ${"x".repeat(260)} ` }, rounds);
    expect(overridden).toMatchObject({ action: "overridden", exceededUnits: blocked.exceededUnits });
    expect(overridden.overrideReason).toHaveLength(240);
    expect(overridden.overrideReason).toMatch(/^TOKEN=\*\*\* x+\.\.\.$/);
    for (const operationKind of ["review", "cleanup", "new-wave"] as const) {
      expect(evaluateReworkBudget({ ...args, operationKind }, rounds)).toMatchObject({ action: "allow", exceededUnits: [] });
    }
  });
});

describe("blind review audit", () => {
  it("BBP-117: preserves optional serviceTier on receipt units and rejects unknown tiers", () => {
    const unit = receiptInput.units[0];
    const parsed = DispatchReceiptSchema.parse({ ...receiptInput, units: [{ ...unit, serviceTier: "fast" }] });
    expect(parsed.units[0]).toMatchObject({ serviceTier: "fast" });
    expect(DispatchReceiptSchema.parse(receiptInput).units[0]).not.toHaveProperty("serviceTier");
    expect(DispatchReceiptSchema.safeParse({ ...receiptInput, units: [{ ...unit, serviceTier: "turbo" }] }).success).toBe(false);
  });

  it("validates receipts and supplies defaults for review state", () => {
    expect(DispatchReceiptSchema.parse(receiptInput).units[0]).toMatchObject({
      reviewCompleted: false, reviewVerdict: null, reviewerLab: null,
    });
    expect(DispatchReceiptSchema.safeParse({ ...receiptInput, receiptHash: "x".repeat(64) }).success).toBe(false);
    expect(DispatchReceiptSchema.safeParse({ ...receiptInput, createdAt: "yesterday" }).success).toBe(false);
  });

  it.each([
    ["anthropic", "claude"],
    [" Claude-Code ", "Anthropic"],
    ["openai", "codex"],
    ["google", "gemini"],
    ["zai", "zhipu"],
  ])("rejects reviews from the same lab under aliases %s and %s", (authorLab, reviewerLab) => {
    const receipt = DispatchReceiptSchema.parse({
      ...receiptInput, units: [{ ...receiptInput.units[0], authorLab }],
    });
    expect(() => markReceiptUnitReviewed([receipt], {
      receiptId: receipt.id, unitId: "unit-a", verdict: "PASS", reviewerLab,
    })).toThrow(/different lab/i);
  });

  it("tracks review only for executed receipts and keeps REWORK and CHURN pending until an independent PASS", () => {
    const receipt = DispatchReceiptSchema.parse(receiptInput);
    const draft = DispatchReceiptSchema.parse({ ...receiptInput, id: "receipt-draft", executed: false });
    const optional = DispatchReceiptSchema.parse({
      ...receiptInput, id: "receipt-optional",
      units: [{ ...receiptInput.units[0], requiresBlindReview: false }],
    });
    const receipts = Object.freeze([receipt, draft, optional]);
    const pending = auditPendingReviews(receipts);
    expect(pending).toHaveLength(1);
    expect(ComplianceFindingSchema.safeParse(pending[0]).success).toBe(true);
    expect(pending[0]).toMatchObject({
      timestamp: UPDATED, kind: "missing-blind-review", receiptId: "receipt-a", taskKey: "DEMO-42", threadId: "thread-worker",
    });
    expect(auditPendingReviews(receipts)).toEqual(pending);
    const review = { receiptId: "receipt-a", unitId: "unit-a", reviewerLab: "Lab Beta" };
    for (const verdict of ["REWORK", "CHURN"] as const) {
      const updated = markReceiptUnitReviewed(receipts, { ...review, verdict });
      expect(updated[0].units[0]).toMatchObject({ reviewCompleted: false, reviewVerdict: verdict, reviewerLab: "Lab Beta" });
      expect(auditPendingReviews(updated)).toHaveLength(1);
    }
    expect(() => markReceiptUnitReviewed(receipts, { ...review, verdict: "PASS", reviewerLab: " lab alpha " })).toThrow(/different lab/i);
    const passed = markReceiptUnitReviewed(receipts, { ...review, verdict: "PASS" });
    expect(passed[0].units[0]).toMatchObject({ reviewCompleted: true, reviewVerdict: "PASS", reviewerLab: "Lab Beta" });
    expect(auditPendingReviews(passed)).toEqual([]);
    expect(receipt.units[0].reviewVerdict).toBeNull();
    expect(passed[1]).toBe(draft);
  });
});

describe("compliance findings", () => {
  const child = { threadId: "thread-untracked", title: "Unexpected task", parentThreadId: "thread-orchestrator" };

  it("finds child threads absent from all receipts, including when their parent is known", () => {
    const receipt = DispatchReceiptSchema.parse(receiptInput);
    expect(auditUntrackedChild({ ...child, threadId: "thread-worker" }, [receipt])).toBeNull();

    const finding = auditUntrackedChild(child, [receipt], UPDATED);
    expect(finding).toMatchObject({
      kind: "untracked-spawn", timestamp: UPDATED, threadId: "thread-untracked", taskKey: null, receiptId: null,
      detail: { en: expect.stringContaining("thread-orchestrator"), pt: expect.stringContaining("thread-orchestrator") },
    });
    expect(auditUntrackedChild(child, [receipt])).toEqual(auditUntrackedChild(child, [receipt]));
  });

  it("upserts repeated findings by key, preserves their IDs and retains the most recent findings", () => {
    const untracked = auditUntrackedChild(child, [], UPDATED)!;
    const pending = auditPendingReviews([DispatchReceiptSchema.parse(receiptInput)])[0];
    const findings = Object.freeze([pending, untracked]);
    const detail = { en: "Observed again.", pt: "Voltou a ser detectada." };
    const timestamp = "2026-01-03T03:04:05.000Z";
    const result = upsertComplianceFinding(findings, { ...untracked, id: "ignored-id", timestamp, detail }, 1);
    expect(result).toEqual([{ ...untracked, timestamp, detail }]);
    expect(upsertComplianceFinding(findings, untracked)).toHaveLength(2);
    expect(findings[1].timestamp).toBe(UPDATED);
  });

  it("counts executed receipts, pending review units and distinct types of audit findings", () => {
    const receipt = DispatchReceiptSchema.parse(receiptInput);
    const draft = DispatchReceiptSchema.parse({ ...receiptInput, id: "receipt-draft", executed: false });
    const untracked = auditUntrackedChild(child, [], UPDATED)!;
    const findings = [
      untracked,
      ...auditPendingReviews([receipt]),
      ...(["context-soft", "context-hard", "context-override", "guard-bypass", "rework-churn", "rework-override"] as const).map((kind) => ({
        ...untracked, id: kind, dedupeKey: kind, kind,
      })),
    ];

    expect(ComplianceSummarySchema.parse(summarizeCompliance([receipt, draft], findings))).toEqual({
      totalReceipts: 2, executedReceipts: 1, pendingBlindReviews: 1,
      driftFindings: 4, contextBreaches: 2, overrideCount: 2,
    });
  });
});
