import { SafeThreadIdSchema } from "../attention/types.js";
import { canonicalLab } from "../lab-aliases.js";
import { pathInfo, pathsOverlap } from "../engine/wave-selector.js";
import { sanitizeAuditPreview } from "../guard/rules.js";
import { DEFAULT_WATCHDOG_CONFIG, type ContextOperationKind } from "../watchdog/index.js";
import {
  ComplianceFindingSchema,
  ReceiptUnitReviewSchema,
  type ComplianceFinding,
  type ComplianceFindingInput,
  type ComplianceSummary,
  type DispatchReceipt,
  type DispatchReceiptUnit,
  type ReceiptUnitReview,
  type ReworkBudgetDecision,
} from "./types.js";

export * from "./types.js";

type ReworkScope = {
  taskKey: string | null;
  unitId: string;
  ownedPaths: readonly string[];
};

function normalizedPaths(paths: readonly string[]): string[] {
  return paths.map(pathInfo).filter(({ invalid }) => !invalid).map(({ normalized }) => normalized);
}

export function countPriorReworkRounds(receipts: readonly DispatchReceipt[], scope: ReworkScope) {
  const taskKey = scope.taskKey?.trim().toLowerCase() ?? null;
  const unitId = scope.unitId.trim().toLowerCase();
  const paths = normalizedPaths(scope.ownedPaths);
  const matchedReceiptIds: string[] = [];
  for (const receipt of receipts) {
    if (receipt.executed !== true || receipt.operationKind !== "rework" ||
        (receipt.taskKey?.trim().toLowerCase() ?? null) !== taskKey) continue;

    if (receipt.units.some((unit) =>
      unit.id.trim().toLowerCase() === unitId ||
      normalizedPaths(unit.ownedPaths).some((other) => paths.some((path) => pathsOverlap(path, other))),
    )) matchedReceiptIds.push(receipt.id);
  }
  return { priorRounds: matchedReceiptIds.length, matchedReceiptIds };
}

export function evaluateReworkBudget(
  args: {
    taskKey: string | null;
    operationKind: ContextOperationKind;
    units: readonly { id: string; ownedPaths: readonly string[] }[];
    overrideReason?: string | null;
  },
  receipts: readonly DispatchReceipt[],
  maxReworkRounds = DEFAULT_WATCHDOG_CONFIG.maxReworkRounds,
): ReworkBudgetDecision {
  const exceededUnits: ReworkBudgetDecision["exceededUnits"] = [];
  if (args.operationKind === "rework") {
    for (const { id, ownedPaths } of args.units) {
      const count = countPriorReworkRounds(receipts, { taskKey: args.taskKey, unitId: id, ownedPaths });
      if (count.priorRounds >= maxReworkRounds) exceededUnits.push({ unitId: id, ...count });
    }
  }
  const decision = { maxReworkRounds, exceededUnits };
  if (exceededUnits.length === 0) return {
    ...decision, action: "allow", overrideReason: null,
    reason: { en: "Rework budget permits this operation.", pt: "O limite de rework permite esta operação." },
  };

  const justification = args.overrideReason?.trim();
  const overrideReason = justification
    ? sanitizeAuditPreview(justification.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "), 240) || "[redacted]"
    : null;
  const units = exceededUnits.map(({ unitId, priorRounds }) => `${unitId} (${priorRounds}/${maxReworkRounds})`).join(", ");
  return {
    ...decision, action: overrideReason ? "overridden" : "block", overrideReason,
    reason: overrideReason ? {
      en: `Rework limit overridden. Prior rounds / limit: ${units}.`,
      pt: `Excepção ao limite de rework. Rondas anteriores / limite: ${units}.`,
    } : {
      en: `Rework limit reached. Prior rounds / limit: ${units}.`,
      pt: `Limite de rework atingido. Rondas anteriores / limite: ${units}.`,
    },
  };
}

function finding(input: ComplianceFindingInput): ComplianceFinding {
  return ComplianceFindingSchema.parse({
    ...input,
    id: input.id ?? `finding:${input.dedupeKey}`,
  });
}

function needsBlindReview(unit: DispatchReceiptUnit): boolean {
  return unit.spawnedThreadId !== null && unit.requiresBlindReview && !unit.reviewCompleted;
}

export function auditPendingReviews(receipts: readonly DispatchReceipt[]): ComplianceFinding[] {
  const pending: ComplianceFinding[] = [];
  for (const receipt of receipts) {
    if (!receipt.executed) continue;
    for (const unit of receipt.units) {
      if (!needsBlindReview(unit)) continue;
      pending.push(finding({
        timestamp: receipt.createdAt,
        kind: "missing-blind-review",
        severity: "high",
        threadId: unit.spawnedThreadId,
        taskKey: receipt.taskKey,
        receiptId: receipt.id,
        dedupeKey: `missing-blind-review:${JSON.stringify([receipt.id, unit.id])}`,
        title: { en: "Blind review pending", pt: "Revisão cega pendente" },
        detail: {
          en: `Unit ${unit.id} requires a PASS from a reviewer in a different lab.`,
          pt: `A unidade ${unit.id} precisa de um PASS de um revisor de outro laboratório.`,
        },
      }));
    }
  }
  return pending;
}

function isSafeThreadId(id: string | null | undefined): id is string {
  return typeof id === "string" && SafeThreadIdSchema.safeParse(id).success;
}

/** Every distinct reviewer thread on a unit, oldest first, including the legacy single `reviewerThreadId`. */
export function reviewerThreadIdsOf(unit: DispatchReceiptUnit, extra?: string | null): string[] {
  return [...new Set([unit.reviewerThreadId, ...unit.reviewerThreadIds, extra].filter(isSafeThreadId))];
}

export function markReceiptUnitReviewed(
  receipts: readonly DispatchReceipt[],
  input: ReceiptUnitReview,
): DispatchReceipt[] {
  const { receiptId, unitId, verdict, reviewerLab, reviewerThreadId } = ReceiptUnitReviewSchema.parse(input);
  const receiptIndex = receipts.findIndex((receipt) => receipt.id === receiptId);
  if (receiptIndex === -1) throw new Error(`Dispatch receipt ${receiptId} was not found.`);
  const receipt = receipts[receiptIndex];
  const unitIndex = receipt.units.findIndex((unit) => unit.id === unitId);
  if (unitIndex === -1) throw new Error(`Dispatch receipt ${receiptId} does not contain unit ${unitId}.`);
  const unit = receipt.units[unitIndex];
  if (canonicalLab(reviewerLab) === canonicalLab(unit.authorLab)) {
    throw new Error("Blind review requires a reviewer from a different lab than the author.");
  }

  const units = [...receipt.units];
  units[unitIndex] = {
    ...unit, reviewCompleted: verdict === "PASS", reviewVerdict: verdict, reviewerLab,
    reviewerThreadId: reviewerThreadId ?? unit.reviewerThreadId,
    reviewerThreadIds: reviewerThreadIdsOf(unit, reviewerThreadId),
  };
  const updated = [...receipts];
  updated[receiptIndex] = { ...receipt, units };
  return updated;
}

const UNKNOWN_OBSERVATION_TIME = "1970-01-01T00:00:00.000Z";

export function auditDryBypassStreak(
  receipts: readonly DispatchReceipt[],
  taskKey: string | null | undefined,
  threshold = 3,
  timestamp = UNKNOWN_OBSERVATION_TIME,
): ComplianceFinding | null {
  const normalizedTaskKey = taskKey?.trim().toLowerCase();
  if (!normalizedTaskKey) return null;

  let count = 0;
  let latest: DispatchReceipt | undefined;
  for (const receipt of receipts) {
    if (receipt.taskKey?.trim().toLowerCase() !== normalizedTaskKey) continue;
    count = receipt.executed ? 0 : count + 1;
    latest = receipt;
  }
  if (!latest || latest.executed || count < threshold) return null;
  return finding({
    kind: "dry-bypass-suspect", severity: "high", timestamp,
    threadId: null, taskKey: normalizedTaskKey, receiptId: latest.id,
    dedupeKey: `dry-bypass-suspect:${normalizedTaskKey}`,
    title: { en: "Possible dry-run dispatch bypass", pt: "Possível contorno do despacho por simulação" },
    detail: {
      en: `${count} consecutive dry-run receipts for ${normalizedTaskKey}. Repeated dispatches without --execute can bypass execution and rework auditing if threads are spawned manually.`,
      pt: `${count} recibos consecutivos de simulação para ${normalizedTaskKey}. Despachos repetidos sem --execute podem contornar a execução e a auditoria de rework se as threads forem lançadas manualmente.`,
    },
  });
}

/** When the caller has no observation time, uses the Unix epoch to represent an unknown timestamp. */
export function auditUntrackedChild(
  child: { threadId: string; title?: string; parentThreadId?: string },
  receipts: readonly DispatchReceipt[],
  timestamp = UNKNOWN_OBSERVATION_TIME,
): ComplianceFinding | null {
  if (receipts.some(({ coordinatorThreadId, units }) => coordinatorThreadId === child.threadId ||
    units.some((unit) => unit.spawnedThreadId === child.threadId))) return null;

  const thread = child.title ? `${child.threadId} (${child.title})` : child.threadId;
  const parent = child.parentThreadId;
  return finding({
    timestamp,
    kind: "untracked-spawn",
    severity: "high",
    threadId: child.threadId,
    taskKey: null,
    receiptId: null,
    dedupeKey: `untracked-spawn:${child.threadId}`,
    title: { en: "Untracked child thread", pt: "Thread filha sem registo" },
    detail: {
      en: parent ? `Child thread ${thread} of ${parent} has no dispatch receipt.` : `Child thread ${thread} has no dispatch receipt.`,
      pt: parent ? `A thread ${thread}, filha de ${parent}, não tem recibo de despacho.` : `A thread filha ${thread} não tem recibo de despacho.`,
    },
  });
}

export function upsertComplianceFinding(
  findings: readonly ComplianceFinding[],
  input: ComplianceFindingInput,
  limit = 200,
): ComplianceFinding[] {
  const previous = findings.find(({ dedupeKey }) => dedupeKey === input.dedupeKey);
  const updated = finding({ ...input, id: previous?.id ?? input.id });
  return [updated, ...findings.filter(({ dedupeKey }) => dedupeKey !== updated.dedupeKey)]
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, Math.max(0, limit));
}

/** Counts audit findings and derives pending reviews from the current receipt state. */
export function summarizeCompliance(
  receipts: readonly DispatchReceipt[],
  findings: readonly ComplianceFinding[],
): ComplianceSummary {
  const summary = {
    totalReceipts: receipts.length,
    executedReceipts: 0,
    pendingBlindReviews: 0,
    driftFindings: 0,
    contextBreaches: 0,
    overrideCount: 0,
  };
  for (const receipt of receipts) {
    if (!receipt.executed) continue;
    summary.executedReceipts++;
    summary.pendingBlindReviews += receipt.units.filter(needsBlindReview).length;
  }
  for (const { kind } of findings) {
    if (kind === "context-soft" || kind === "context-hard") summary.contextBreaches++;
    else if (kind === "context-override" || kind === "rework-override") summary.overrideCount++;
    else summary.driftFindings++;
  }
  return summary;
}
