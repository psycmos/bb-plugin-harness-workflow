import { sanitizeAuditPreview } from "../guard/rules.js";
import {
  ContextOperationKindSchema,
  ThreadContextSnapshotSchema,
  WatchdogConfigSchema,
  WatchdogEvaluationSchema,
  type ThreadContextSnapshot,
  type ThreadContextSnapshotInput,
  type WatchdogConfig,
  type WatchdogConfigInput,
  type WatchdogEvaluation,
  type WatchdogEvaluationOptions,
} from "./types.js";

export * from "./types.js";

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = WatchdogConfigSchema.parse({});

function getLevel({ usedTokens, percent }: ThreadContextSnapshot, config: WatchdogConfig): WatchdogEvaluation["level"] {
  if (usedTokens >= config.hardTokens || percent >= config.hardPercent) return "hard";
  if (usedTokens >= config.softTokens || percent >= config.softPercent) return "soft";
  return "ok";
}

function auditPreview(value: string, maxLength: number): string {
  return sanitizeAuditPreview(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "), maxLength);
}

const reasons = {
  ok: { en: "Context usage is below both limits.", pt: "A utilização de contexto está abaixo dos dois limites." },
  soft: { en: "Context usage reached the soft limit.", pt: "A utilização de contexto atingiu o limite de aviso." },
  hard: { en: "Context usage reached the hard limit.", pt: "A utilização de contexto atingiu o limite crítico." },
};

export function evaluateContextBudget(
  input: ThreadContextSnapshotInput,
  config: WatchdogConfigInput = DEFAULT_WATCHDOG_CONFIG,
  options: WatchdogEvaluationOptions = {},
): WatchdogEvaluation {
  const snapshot = ThreadContextSnapshotSchema.parse(input);
  const { threadId, usedTokens, modelContextWindow, percent, activeChildren } = snapshot;
  const parsedConfig = WatchdogConfigSchema.parse(config);
  const { policy } = parsedConfig;
  const operationKind = ContextOperationKindSchema.parse(options.operationKind ?? "new-wave");
  const level = getLevel(snapshot, parsedConfig);
  const cleanBoundary = activeChildren === 0;

  let action: WatchdogEvaluation["action"] = level === "ok" ? "allow" : "warn";
  let overrideReason: WatchdogEvaluation["overrideReason"] = null;
  if (operationKind === "new-wave" && policy !== "advisory" && (level === "hard" || (policy === "strict" && level === "soft"))) {
    const justification = options.overrideReason?.trim();
    action = justification ? "overridden" : "block";
    if (justification) overrideReason = auditPreview(justification, 240) || "[redacted]";
  }

  const handover = cleanBoundary
    ? { en: "Record a handover at this clean boundary.", pt: "Registe a passagem de contexto neste ponto sem threads filhas activas." }
    : { en: "Finish active work, then record a handover.", pt: "Conclua o trabalho activo e registe a passagem de contexto." };
  const recommendation = action === "allow"
    ? { en: "Proceed with the operation.", pt: "Prossiga com a operação." }
    : handover;

  return WatchdogEvaluationSchema.parse({
    action, level, policy, operationKind, threadId, usedTokens, modelContextWindow,
    percent, cleanBoundary, overrideReason, reason: reasons[level], recommendation,
  });
}

/** Retains the newest observation per thread, using the caller's observation time. */
export function upsertContextSnapshot(
  snapshots: readonly ThreadContextSnapshotInput[],
  next: ThreadContextSnapshotInput,
  maxTracked = DEFAULT_WATCHDOG_CONFIG.maxTrackedThreads,
): ThreadContextSnapshot[] {
  const limit = WatchdogConfigSchema.shape.maxTrackedThreads.parse(maxTracked);
  const ordered = [next, ...snapshots].map((input) => ThreadContextSnapshotSchema.parse(input))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const latest = new Map<string, ThreadContextSnapshot>();
  for (const snapshot of ordered) {
    if (!latest.has(snapshot.threadId)) latest.set(snapshot.threadId, snapshot);
    if (latest.size === limit) break;
  }
  return [...latest.values()];
}

export function buildHandoverBriefing(
  input: ThreadContextSnapshotInput,
  { taskKey = "", nextStep = "" }: { taskKey?: string; nextStep?: string } = {},
): { en: string; pt: string } {
  const { threadId, title, usedTokens, modelContextWindow, percent, activeChildren, updatedAt } =
    ThreadContextSnapshotSchema.parse(input);
  const threadTitle = auditPreview(title ?? "", 160);
  const thread = [auditPreview(threadId, 120), threadTitle].filter(Boolean).join(" / ");
  const task = auditPreview(taskKey, 120);
  const step = auditPreview(nextStep, 240);
  const usage = `${usedTokens} / ${modelContextWindow} tokens (${percent}%)`;

  return {
    en: [
      "Context handover",
      `- Record thread ${thread} and context usage of ${usage} at ${updatedAt}.`,
      activeChildren === 0
        ? "- Clean boundary confirmed. Start the next wave in a fresh thread."
        : `- Finish the ${activeChildren} active child threads before handing over.`,
      task ? `- Link task ${task} and record the latest decisions and evidence there.` : "- Record the latest decisions and evidence in the associated task.",
      step ? `- Next step: ${step}` : "- Record the next step and its owner.",
    ].join("\n"),
    pt: [
      "Passagem de contexto",
      `- Registe a thread ${thread} e a utilização de contexto de ${usage} às ${updatedAt}.`,
      activeChildren === 0
        ? "- Ponto de passagem confirmado. Inicie a próxima onda numa nova thread."
        : `- Conclua as threads filhas activas (${activeChildren}) antes de passar o contexto.`,
      task ? `- Associe a tarefa ${task} e registe nela as últimas decisões e provas.` : "- Registe as últimas decisões e provas na tarefa associada.",
      step ? `- Próximo passo: ${step}` : "- Registe o próximo passo e o responsável.",
    ].join("\n"),
  };
}

export function summarizeWatchdog(
  snapshots: readonly ThreadContextSnapshotInput[],
  config: WatchdogConfigInput = DEFAULT_WATCHDOG_CONFIG,
) {
  const parsedConfig = WatchdogConfigSchema.parse(config);
  const summary = {
    policy: parsedConfig.policy,
    maxReworkRounds: parsedConfig.maxReworkRounds,
    trackedThreads: snapshots.length,
    softAlerts: 0,
    hardAlerts: 0,
    highestUsedTokens: 0,
    highestPercent: 0,
  };
  for (const input of snapshots) {
    const snapshot = ThreadContextSnapshotSchema.parse(input);
    const level = getLevel(snapshot, parsedConfig);
    if (level === "soft") summary.softAlerts++;
    if (level === "hard") summary.hardAlerts++;
    summary.highestUsedTokens = Math.max(summary.highestUsedTokens, snapshot.usedTokens);
    summary.highestPercent = Math.max(summary.highestPercent, snapshot.percent);
  }
  return summary;
}
