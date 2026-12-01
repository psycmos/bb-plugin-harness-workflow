import {
  AttentionItemSchema,
  ReplyThreadIdSchema,
  type AttentionItem,
  type AttentionSeverity,
  type AttentionSummary,
  type CreateAttentionInput,
  type CrewAttentionItem,
  type ResolveAttentionInput,
} from "./types.js";

export * from "./types.js";

export const HISTORY_LIMIT = 200;

const secretName = "[a-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|private[-_]?key|auth|credentials?)[a-z0-9_-]*";
const colonSecretName = "(?:authorization|x-api-key|x-auth-token|api[-_]?key|access[-_]?key|private[-_]?key|password|passwd|secret|token|cookie|set-cookie|credentials?)";
const quotedValue = String.raw`"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)`;
const shellToken = String.raw`(?:\\[^\r\n]|[^\s;|&"'\\]|${quotedValue})+`;
const mysqlInvocation = new RegExp(String.raw`\b(?:mysql|mysqldump|mysqladmin|mariadb)(?:[ \t]+${shellToken})+`, "g");
const mysqlPassword = new RegExp(String.raw`(^|\s)(-p)(?=[^\s-])${shellToken}`, "g");

const secretFields: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE[ ]KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE[ ]KEY-----|$)/g, "***"],
  [/("(?:\s*)(?:x-api-key|x-auth-token|api-key|authorization|cookie|set-cookie)[ \t]*:[ \t]*)(?:\\.|[^"\\])*(?:"|$)/gi, '$1***"'],
  [/('(?:\s*)(?:x-api-key|x-auth-token|api-key|authorization|cookie|set-cookie)[ \t]*:[ \t]*)[^']*(?:'|$)/gi, "$1***'"],
  [new RegExp(String.raw`((?:"(?:${secretName}|cookie|set-cookie)"|'(?:${secretName}|cookie|set-cookie)')\s*:\s*)(?:${quotedValue}|[^\s,}\]]+)`, "gi"), '$1"***"'],
  [new RegExp(String.raw`(\bBearer\s+)(?:${quotedValue}|[^\s"'\\,;]+)`, "gi"), "$1***"],
  [/(\bBasic\s+)[a-z0-9+/=]{2,}/gi, "$1***"],
  [new RegExp(String.raw`((?<![\w"'@-])${colonSecretName}\s*:\s*)(?:${quotedValue}|[^\r\n]+)`, "gi"), "$1***"],
  [new RegExp(String.raw`((?:"${secretName}"|'${secretName}'|(?<![\w-])${secretName})\s*=\s*)${shellToken}`, "gi"), "$1***"],
  [new RegExp(String.raw`(--?(?:password|passwd|token|secret|api-?key|access-?key))(=|\s+)${shellToken}`, "gi"), "$1$2***"],
  [/(:\/\/[^\s:/@]+):[^\s@/]+@/g, "$1:***@"],
  [/\b(?:sk-[a-z0-9_-]{16,}|sk_(?:live|test)_[a-z0-9]{12,}|AIza[a-z0-9_-]{30,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]*)/gi, "***"],
];
const userFlag = new RegExp(String.raw`((?:--user|--proxy-user)(?:=|[ \t]+)|(?<![\w-])-[uU][ \t]*)(${shellToken})`, "g");

/** Redact the whole input before truncating, keeping the layout of non-secret text. */
export function sanitizeAttentionText(text: string, maxLen: number): string {
  let safeText = text;
  for (const [pattern, replacement] of secretFields) safeText = safeText.replace(pattern, replacement);
  safeText = safeText.replace(userFlag, (match, flag: string, value: string) =>
    value.includes(":") ? `${flag}***` : match);
  safeText = safeText.replace(mysqlInvocation, (invocation) => invocation.replace(mysqlPassword, "$1$2***"));
  return safeText.slice(0, maxLen);
}

function sanitizeOptional(text: string | null, maxLen: number, trim = true): string | null {
  return text === null ? null : sanitizeAttentionText(trim ? text.trim() : text, maxLen);
}

export function sanitizeAttentionReplyError(message: string): string {
  const safe = sanitizeAttentionText(message, message.length)
    // Handle quoted paths first so spaces in a path do not leave partial names.
    .replace(/(["'\x60])(?:[a-z]:)?(?:[~.]?[\\/]|[^\s"'\x60\\/]+[\\/])[^\r\n]*?\1/gi, "[path]")
    .replace(/(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^\s"'<>()[\]{}:,;]+:)?[^\s"'<>()[\]{}:,;]*[\\/][^\s"'<>()[\]{}:,;]*/gi, "[path]")
    .replace(/[\x00-\x20\x7f\s]+/g, " ")
    .trim();
  return safe.slice(0, 240) || "Thread delivery failed.";
}

export function sanitizeAttentionItem(item: AttentionItem): AttentionItem {
  const replyThreadId = item.replyThreadId?.trim() || null;
  return {
    ...item,
    id: sanitizeAttentionText(item.id, item.id.length),
    title: sanitizeAttentionText(item.title.trim(), 160),
    detail: sanitizeAttentionText(item.detail, 1500),
    taskKey: sanitizeOptional(item.taskKey, 40),
    scope: sanitizeOptional(item.scope, 120),
    evidence: sanitizeOptional(item.evidence, 240),
    blocksScope: sanitizeOptional(item.blocksScope, 240),
    options: item.options.map((option) => ({
      ...option,
      key: sanitizeAttentionText(option.key.trim(), 24),
      label: sanitizeAttentionText(option.label.trim(), 240),
    })),
    dedupeKey: sanitizeOptional(item.dedupeKey, 120),
    selectedOption: sanitizeOptional(item.selectedOption, 24),
    resolutionNote: sanitizeOptional(item.resolutionNote, 1000, false),
    replyThreadId: replyThreadId === sanitizeOptional(replyThreadId, 120) ? replyThreadId : null,
    replyDeliveryError: item.replyDeliveryError === null ? null : sanitizeAttentionReplyError(item.replyDeliveryError),
  };
}

export function formatAttentionReplyMessage(item: AttentionItem): string {
  const { id, title, status, taskKey, selectedOption, options, resolutionNote } = sanitizeAttentionItem(item);
  const label = options.find((option) => option.key === selectedOption)?.label;
  return [
    `Attention ${id} — ${title} (${sanitizeAttentionText(status, 9)})`,
    taskKey && `Task: ${taskKey}`,
    selectedOption && `Option: ${selectedOption}${label ? ` — ${label}` : ""}`,
    resolutionNote?.trim() && `Note: ${resolutionNote.trim()}`,
  ].filter(Boolean).join("\n");
}

const severityRank: Record<AttentionSeverity, number> = { info: 0, medium: 1, high: 2, critical: 3 };

function nextId(existing: readonly AttentionItem[], now: Date): string {
  let sequence = BigInt(Math.max(0, now.getTime()));
  const ids = new Set(existing.map(({ id }) => id));
  for (const id of ids) {
    if (!/^att-[0-9a-z]+$/.test(id)) continue;
    const prior = Number.parseInt(id.slice(4), 36);
    if (Number.isSafeInteger(prior) && prior >= sequence) sequence = BigInt(prior) + 1n;
  }
  while (ids.has(`att-${sequence.toString(36)}`)) sequence++;
  return `att-${sequence.toString(36)}`;
}

function retainHistory(items: AttentionItem[]): AttentionItem[] {
  const excess = items.length - HISTORY_LIMIT;
  if (excess <= 0) return items;

  const closed = items.filter(({ status }) => status !== "open").length;
  let dropClosed = Math.min(excess, closed);
  let dropOpen = excess - dropClosed;
  return items.filter(({ status }) => {
    if (status === "open" && dropOpen > 0) {
      dropOpen--;
      return false;
    }
    if (status !== "open" && dropClosed > 0) {
      dropClosed--;
      return false;
    }
    return true;
  });
}

export function upsertAttentionItem(
  existing: readonly AttentionItem[], input: CreateAttentionInput, now = new Date(),
): { items: AttentionItem[]; item: AttentionItem; deduplicated: boolean } {
  const updatedAt = now.toISOString();
  const dedupeKey = sanitizeOptional(input.dedupeKey ?? null, 120)?.trim() || null;
  const replyThreadId = ReplyThreadIdSchema.nullable().optional().parse(input.replyThreadId);
  const index = dedupeKey === null ? -1 : existing.findIndex(
    (item) => item.status === "open" && item.dedupeKey === dedupeKey,
  );
  if (index !== -1) {
    const previous = existing[index];
    const item = AttentionItemSchema.parse(sanitizeAttentionItem({
      ...previous,
      detail: input.detail ?? previous.detail,
      evidence: input.evidence === undefined ? previous.evidence : input.evidence,
      replyThreadId: replyThreadId === undefined ? previous.replyThreadId : replyThreadId,
      severity: severityRank[input.severity] < severityRank[previous.severity] ? previous.severity : input.severity,
      updatedAt,
      occurrences: previous.occurrences + 1,
    }));
    const items = [...existing];
    items[index] = item;
    return { items: retainHistory(items), item, deduplicated: true };
  }

  const item = AttentionItemSchema.parse(sanitizeAttentionItem({
    ...input,
    id: nextId(existing, now),
    status: "open",
    detail: input.detail ?? "",
    taskKey: input.taskKey ?? null,
    scope: input.scope ?? null,
    evidence: input.evidence ?? null,
    blocksScope: input.blocksScope ?? null,
    options: [...(input.options ?? [])],
    dedupeKey,
    occurrences: 1,
    createdAt: updatedAt,
    updatedAt,
    resolvedAt: null,
    selectedOption: null,
    resolutionNote: null,
    replyThreadId: replyThreadId ?? null,
    replyDeliveredAt: null,
    replyDeliveryError: null,
  }));
  return { items: retainHistory([...existing, item]), item, deduplicated: false };
}

export function resolveAttentionItem(
  existing: readonly AttentionItem[], input: ResolveAttentionInput, now = new Date(),
): { items: AttentionItem[]; item: AttentionItem | null } {
  const items = [...existing];
  const index = items.findIndex(({ id }) => id === input.id);
  if (index === -1) return { items, item: null };

  const updatedAt = now.toISOString();
  const reopening = input.status === "open";
  const item = AttentionItemSchema.parse(sanitizeAttentionItem({
    ...items[index],
    status: input.status,
    updatedAt,
    resolvedAt: reopening ? null : updatedAt,
    selectedOption: reopening ? null : (input.selectedOption?.trim() || null),
    resolutionNote: reopening ? null : input.resolutionNote ?? null,
    replyDeliveredAt: null,
    replyDeliveryError: null,
  }));
  items[index] = item;
  return { items, item };
}

const openCountKey = {
  decision: "openDecisions", finding: "openFindings", blocker: "openBlockers",
} as const;

export function summarizeAttention(
  items: readonly AttentionItem[], crewItems: readonly CrewAttentionItem[] = [],
): AttentionSummary {
  const summary: AttentionSummary = {
    total: items.length, open: 0, resolved: 0, dismissed: 0,
    openDecisions: 0, openFindings: 0, openBlockers: 0, crewPending: crewItems.length,
  };
  for (const { kind, status } of items) {
    summary[status]++;
    if (status === "open") summary[openCountKey[kind]]++;
  }
  return summary;
}
