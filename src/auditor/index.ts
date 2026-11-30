import { canonicalLab } from "../lab-aliases.js";
import {
  ComplianceFindingSchema,
  ReceiptUnitReviewSchema,
  type ComplianceFinding,
  type ComplianceFindingInput,
  type ComplianceSummary,
  type DispatchReceipt,
  type DispatchReceiptUnit,
  type ReceiptUnitReview,
} from "./types.js";

export * from "./types.js";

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

export function markReceiptUnitReviewed(
  receipts: readonly DispatchReceipt[],
  input: ReceiptUnitReview,
): DispatchReceipt[] {
  const { receiptId, unitId, verdict, reviewerLab } = ReceiptUnitReviewSchema.parse(input);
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
  units[unitIndex] = { ...unit, reviewCompleted: verdict === "PASS", reviewVerdict: verdict, reviewerLab };
  const updated = [...receipts];
  updated[receiptIndex] = { ...receipt, units };
  return updated;
}

const UNKNOWN_OBSERVATION_TIME = "1970-01-01T00:00:00.000Z";

/** When the caller has no observation time, uses the Unix epoch to represent an unknown timestamp. */
export function auditUntrackedChild(
  child: { threadId: string; title?: string; parentThreadId?: string },
  receipts: readonly DispatchReceipt[],
  timestamp = UNKNOWN_OBSERVATION_TIME,
): ComplianceFinding | null {
  if (receipts.some(({ units }) => units.some((unit) => unit.spawnedThreadId === child.threadId))) return null;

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
    else if (kind === "context-override") summary.overrideCount++;
    else summary.driftFindings++;
  }
  return summary;
}
