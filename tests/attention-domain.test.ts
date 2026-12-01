import { expect, it, vi } from "vitest";
import {
  AttentionItemSchema, AttentionSummarySchema, formatAttentionReplyMessage, resolveAttentionItem, sanitizeAttentionText,
  summarizeAttention, upsertAttentionItem, type AttentionItem, type CreateAttentionInput,
} from "../src/attention";
import { probeOptionalIntegrations } from "../src/adapters";
import type { CrewAttentionItem } from "../src/adapters/types";
import { getMessages } from "../src/i18n";
import { createHarnessStore } from "../src/server/storage";

const now = new Date("2026-11-30T10:00:00.000Z");
const creation: CreateAttentionInput = {
  kind: "finding",
  severity: "medium",
  title: "  Check a tax edge case  ",
  source: "agent",
};

it("creates a serializable open item with normalized fields and a generated ID", () => {
  const result = upsertAttentionItem([], creation, now);

  expect(result.deduplicated).toBe(false);
  expect(result.items).toEqual([result.item]);
  expect(result.item).toMatchObject({
    id: expect.stringMatching(/^att-[0-9a-z]+$/),
    title: "Check a tax edge case",
    status: "open",
    occurrences: 1,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    taskKey: null,
    options: [],
    resolvedAt: null,
  });
  expect(AttentionItemSchema.parse(JSON.parse(JSON.stringify(result.item)))).toEqual(result.item);
});

function memoryKv() {
  const values = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return values.get(key) as T | undefined; },
    async set(key: string, value: unknown) { values.set(key, structuredClone(value)); },
  };
}

it("round-trips attention through KV and publishes the attention topic", async () => {
  const kv = memoryKv();
  const changed = vi.fn();
  const store = createHarnessStore(kv, changed);
  const { item } = upsertAttentionItem([], creation, now);

  expect(await store.getAttentionItems()).toEqual([]);
  expect(await store.setAttentionItems([item])).toEqual([item]);
  expect(await kv.get("harness:attention")).toEqual([item]);
  expect(await store.getAttentionItems()).toEqual([item]);
  expect(changed).toHaveBeenCalledExactlyOnceWith("attention");
});

const crewItem: CrewAttentionItem = {
  id: "question-1",
  crew: "checkout",
  member: "reviewer",
  projectId: "project-test",
  kind: "question",
  title: "Which rate applies?",
  detail: "The regional rate needs confirmation.",
  threadId: null,
};
const listCrew = async () => [{ id: "crew", status: "running" }];

it("mirrors attention when Crew is connected and a read hook exists", async () => {
  const readCrewAttention = vi.fn(async () => [crewItem]);
  const result = await probeOptionalIntegrations({ listPlugins: listCrew, readCrewAttention });

  expect(result.mode).toBe("enhanced");
  expect(result.crewAttention).toEqual([crewItem]);
  expect(readCrewAttention).toHaveBeenCalledExactlyOnceWith();
});

const later = new Date("2026-11-30T10:01:00.000Z");

function entries(count: number, detail = ""): AttentionItem[] {
  const { item } = upsertAttentionItem([], { ...creation, detail }, now);
  return Array.from({ length: count }, (_, i) => ({ ...item, id: `att-${i.toString(36)}` }));
}

it("uses distinct IDs even with the same time and after the clock moves backwards", () => {
  const first = upsertAttentionItem([], creation, later);
  const second = upsertAttentionItem(first.items, creation, later);
  const third = upsertAttentionItem(second.items, creation, now);

  expect(new Set(third.items.map(({ id }) => id)).size).toBe(3);
});

it.each([
  { title: "   " }, { severity: "low" }, { createdAt: "yesterday" }, { occurrences: 0 },
  { options: Array.from({ length: 7 }, (_, i) => ({ key: String(i), label: "Choice" })) },
  { options: [{ key: " ", label: "Choice" }] }, { detail: "a".repeat(1501) },
])("rejects invalid item fields via the schema (%o)", (invalid) => {
  const { item } = upsertAttentionItem([], creation, now);
  expect(AttentionItemSchema.safeParse({ ...item, ...invalid }).success).toBe(false);
});

it("limits caller text while preserving trim and option normalization", () => {
  const { item } = upsertAttentionItem([], {
    ...creation, title: `  ${"x".repeat(200)}  `, detail: "d".repeat(1800),
    scope: " billing/tax.ts ", blocksScope: " Only U2 waits ",
    options: [{ key: " approve ", label: " Approve ", recommended: true }],
  }, now);

  expect(item.title).toHaveLength(160);
  expect(item.detail).toHaveLength(1500);
  expect(item).toMatchObject({
    scope: "billing/tax.ts",
    blocksScope: "Only U2 waits",
    options: [{ key: "approve", label: "Approve", recommended: true }],
  });
});

it("strips secrets from detail and evidence while retaining multiline context", () => {
  const token = ["ghp", "_", "X".repeat(32)].join("");
  const password = ["phrase", "with spaces"].join(" ");
  const { item } = upsertAttentionItem([], {
    ...creation,
    detail: `First line\n  PASSWORD='${password}'\n${"x".repeat(200)}\nLast line`,
    evidence: `src/tax.ts:42\nAuthorization: Bearer ${token}`,
  }, now);

  expect(item.detail).toBe(`First line\n  PASSWORD=***\n${"x".repeat(200)}\nLast line`);
  expect(item.evidence).toBe("src/tax.ts:42\nAuthorization: ***");
  expect(JSON.stringify(item)).not.toContain(password);
  expect(JSON.stringify(item)).not.toContain(token);
});

it("redacts credentials before cutting text even if the limit falls inside the secret", () => {
  const fragment = "x".repeat(230);
  const secret = ["sk", "-", "Y".repeat(25)].join("");
  expect(sanitizeAttentionText(`${fragment} ${secret}`, 234)).toBe(`${fragment} ***`);
  expect(sanitizeAttentionText(`TOKEN=\n${secret}\ncontext`, 100)).toBe("TOKEN=\n***\ncontext");
});

it("redacts structured and shell credentials and is stable on repeated reads", () => {
  const secret = ["synthetic", "credential"].join("-");
  const text = [
    `curl -H "x-api-key: ${secret} value" https://example.test`,
    `{"password":"${secret}","context":"keep me"}`,
    `mysql -p"${secret} "${secret} db`,
    `curl -u "name:${secret}" https://example.test`,
    ["-----BEGIN", " PRIVATE", " KEY-----"].join("") + `\n${secret}\n`
      + ["-----END", " PRIVATE", " KEY-----"].join(""),
  ].join("\n");
  const sanitized = sanitizeAttentionText(text, 1500);

  expect(sanitized).not.toContain(secret);
  expect(sanitized).toContain('"x-api-key: ***" https://example.test');
  expect(sanitized).toContain('{"password":"***","context":"keep me"}');
  expect(sanitizeAttentionText(sanitized, 1500)).toBe(sanitized);
});

it("deduplicates an open key, refreshing evidence and raising severity", () => {
  const first = upsertAttentionItem([], { ...creation, dedupeKey: "tax", evidence: "old.ts:1" }, now);
  const result = upsertAttentionItem(Object.freeze(first.items), {
    ...creation, dedupeKey: " tax ", severity: "critical", detail: "More transactions affected", evidence: "new.ts:2",
  }, later);

  expect(result.deduplicated).toBe(true);
  expect(result.items).toEqual([result.item]);
  expect(result.item).toMatchObject({
    id: first.item.id, occurrences: 2, severity: "critical", detail: "More transactions affected",
    evidence: "new.ts:2", createdAt: now.toISOString(), updatedAt: later.toISOString(),
  });
  expect(first.item).toMatchObject({ severity: "medium", occurrences: 1, evidence: "old.ts:1" });
});

it("loads legacy KV items and preserves, replaces or clears the reply thread on dedupe", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const { item } = upsertAttentionItem([], { ...creation, dedupeKey: "rollout" }, now);
  const legacy = { ...item };
  for (const field of ["replyThreadId", "replyDeliveredAt", "replyDeliveryError"]) {
    Reflect.deleteProperty(legacy, field);
  }
  await kv.set("harness:attention", [legacy]);
  const items = await store.getAttentionItems();
  expect(items[0]).toMatchObject({ replyThreadId: null, replyDeliveredAt: null, replyDeliveryError: null });
  const input = { ...creation, dedupeKey: "rollout" };
  const first = upsertAttentionItem(items, { ...input, replyThreadId: " thread-lead-01 " }, later);
  expect(first).toMatchObject({ deduplicated: true, item: { id: item.id, replyThreadId: "thread-lead-01" } });
  const retained = upsertAttentionItem(first.items, input, later);
  expect(retained.item.replyThreadId).toBe("thread-lead-01");
  const updated = upsertAttentionItem(retained.items, { ...input, replyThreadId: "thread-review-01" }, later);
  expect(updated.item.replyThreadId).toBe("thread-review-01");
  expect(upsertAttentionItem(updated.items, { ...input, replyThreadId: null }, later).item.replyThreadId).toBeNull();
});

it.each(["--flag", "thread lead", "thread\u0000lead", "a".repeat(121)])(
  "rejects an unsafe or overlong reply destination (%j)", (replyThreadId) => {
    const { item } = upsertAttentionItem([], creation, now);
    expect(AttentionItemSchema.safeParse({ ...item, replyThreadId }).success).toBe(false);
    expect(() => upsertAttentionItem([], { ...creation, replyThreadId }, now)).toThrow();
  },
);

it("keeps the highest severity and clears evidence when explicitly given null", () => {
  const first = upsertAttentionItem([], { ...creation, dedupeKey: "tax", severity: "high", evidence: "tax.ts:2" }, now);
  const result = upsertAttentionItem(first.items, {
    ...creation, dedupeKey: "tax", severity: "info", evidence: null,
  }, later);

  expect(result.item).toMatchObject({ severity: "high", evidence: null, occurrences: 2 });
});

it.each(["resolved", "dismissed"] as const)("opens a new occurrence when the previous item is %s", (status) => {
  const input = { ...creation, dedupeKey: "tax" };
  const first = upsertAttentionItem([], input, now);
  const closed = resolveAttentionItem(first.items, { id: first.item.id, status }, later);
  const result = upsertAttentionItem(closed.items, input, later);

  expect(result.deduplicated).toBe(false);
  expect(result.items).toEqual([closed.item, result.item]);
  expect(result.item.id).not.toBe(first.item.id);
  expect(result.item).toMatchObject({ status: "open", occurrences: 1 });
});

it("discards the oldest closed item before an older open item at the history limit", () => {
  const history = entries(200);
  history[1].status = "resolved";
  history[2].status = "dismissed";
  const result = upsertAttentionItem(history, creation, later);

  expect(result.items).toEqual([history[0], ...history.slice(2), result.item]);
  expect(history).toHaveLength(200);
});

it("discards the oldest item if the history is full of open items", () => {
  const history = entries(200);
  const result = upsertAttentionItem(history, creation, later);
  expect(result.items).toEqual([...history.slice(1), result.item]);
});

it("resolves a decision with an option, a redacted note, and a timestamp", () => {
  const first = upsertAttentionItem([], {
    ...creation, kind: "decision", options: [{ key: "accept", label: "Accept" }],
  }, now);
  const secret = ["secret", "note-value"].join("-");
  const result = resolveAttentionItem(first.items, {
    id: first.item.id, status: "resolved", selectedOption: " accept ",
    resolutionNote: `Approved\nTOKEN=${secret}`,
  }, later);

  expect(result.item).toMatchObject({
    status: "resolved", selectedOption: "accept", resolutionNote: "Approved\nTOKEN=***",
    resolvedAt: later.toISOString(), updatedAt: later.toISOString(),
  });
  expect(first.item.status).toBe("open");
});

it("formats all reply fields safely and keeps unrelated item details out of the reply", () => {
  const [item] = entries(1);
  const secret = "sample-credential";
  const raw = {
    ...item, id: "att-test", title: `Rollout TOKEN=${secret}`, status: "resolved" as const,
    taskKey: "EX-1", selectedOption: "pilot", options: [{ key: "pilot", label: `Pilot with Bearer ${secret}` }],
    resolutionNote: `Start Monday\nPASSWORD=${secret}`, detail: "Internal context",
  };
  expect(formatAttentionReplyMessage(raw)).toBe(
    "Attention att-test — Rollout TOKEN=*** (resolved)\nTask: EX-1\nOption: pilot — Pilot with Bearer ***\nNote: Start Monday\nPASSWORD=***",
  );
  expect(formatAttentionReplyMessage(item)).toBe("Attention att-0 — Check a tax edge case (open)");
});

it("dismisses an open item", () => {
  const first = upsertAttentionItem([], creation, now);
  expect(resolveAttentionItem(first.items, { id: first.item.id, status: "dismissed" }, later).item)
    .toMatchObject({ status: "dismissed", resolvedAt: later.toISOString(), selectedOption: null });
});

it("reopens an item and clears all disposition fields", () => {
  const first = upsertAttentionItem([], creation, now);
  const closed = resolveAttentionItem(first.items, {
    id: first.item.id, status: "resolved", selectedOption: "accept", resolutionNote: "Approved",
  }, now);
  const reopened = resolveAttentionItem(closed.items, { id: first.item.id, status: "open" }, later);

  expect(reopened.item).toMatchObject({
    status: "open", resolvedAt: null, selectedOption: null, resolutionNote: null,
    updatedAt: later.toISOString(),
  });
});

it("leaves history intact when asked to resolve an unknown ID", () => {
  const history = entries(2);
  expect(resolveAttentionItem(history, { id: "att-missing", status: "resolved" }, later))
    .toEqual({ items: history, item: null });
});

it("counts local status and open kinds, with a separate Crew pending count", () => {
  const history = entries(5);
  history[0].kind = "decision";
  history[1].kind = "blocker";
  history[3].status = "resolved";
  history[4].status = "dismissed";

  const summary = summarizeAttention(history, [crewItem, { ...crewItem, id: "question-2", kind: "escalated" }]);
  expect(AttentionSummarySchema.parse(summary)).toEqual({
    total: 5, open: 3, resolved: 1, dismissed: 1, openDecisions: 1,
    openFindings: 1, openBlockers: 1, crewPending: 2,
  });
  expect(summarizeAttention([])).toEqual({
    total: 0, open: 0, resolved: 0, dismissed: 0, openDecisions: 0,
    openFindings: 0, openBlockers: 0, crewPending: 0,
  });
});

it("accepts valid KV entries alongside malformed entries and tolerates a corrupt value", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  await kv.set("harness:attention", "bad");
  expect(await store.getAttentionItems()).toEqual([]);
  const [valid] = entries(1);
  await kv.set("harness:attention", [null, { ...valid, severity: "low" }, valid, { status: "open" }]);
  expect(await store.getAttentionItems()).toEqual([valid]);
});

it("redacts credentials on KV reads and writes even when callers bypass domain functions", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const [item] = entries(1);
  const secret = ["sk", "-", "Z".repeat(32)].join("");
  const raw = {
    ...item, id: secret, title: secret, detail: `TOKEN=${secret}`, taskKey: secret,
    scope: secret, evidence: secret, blocksScope: secret, dedupeKey: secret,
    options: [{ key: "choice", label: secret }], resolutionNote: secret,
  };
  await kv.set("harness:attention", [raw]);
  const [safe] = await store.getAttentionItems();
  expect(JSON.stringify(safe)).not.toContain(secret);
  expect(await store.setAttentionItems([raw])).toEqual([safe]);
  expect(JSON.stringify(await kv.get("harness:attention"))).not.toContain(secret);
});

it("enforces 200 items in KV and retains open items before closed ones", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const history = entries(205);
  history[10].status = "dismissed";
  const expected = [...history.slice(4, 10), ...history.slice(11)];

  await kv.set("harness:attention", history);
  expect(await store.getAttentionItems()).toEqual(expected);
  expect(await store.setAttentionItems(history)).toEqual(expected);
  expect(expected).toHaveLength(200);
});

it("caps serialized UTF-8 size while keeping old open items ahead of newer closed ones", async () => {
  const kv = memoryKv();
  const store = createHarnessStore(kv);
  const history = entries(100, "é".repeat(1500));
  for (const item of history.slice(1)) item.status = "resolved";

  const saved = await store.setAttentionItems(history);
  expect(saved.length).toBeLessThan(history.length);
  expect(saved[0]).toEqual(history[0]);
  expect(saved.at(-1)).toEqual(history.at(-1));
  expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThanOrEqual(256 * 1024);
  expect(await store.getAttentionItems()).toEqual(saved);
});

it("ignores malformed Crew entries, drops extra fields and returns at most 50", async () => {
  const mirrored = Array.from({ length: 60 }, (_, i) => ({
    ...crewItem, id: `question-${i}`, extra: "ignored",
  }));
  const result = await probeOptionalIntegrations({
    listPlugins: listCrew,
    readCrewAttention: async () => [null, { ...crewItem, kind: "finding" }, ...mirrored] as CrewAttentionItem[],
  });

  expect(result.crewAttention).toHaveLength(50);
  expect(result.crewAttention[0]).toEqual({ ...crewItem, id: "question-0" });
  expect(result.crewAttention.at(-1)?.id).toBe("question-49");
});

it("contains a Crew read error without losing connected integrations or models", async () => {
  const model = { id: "acp/local", provider: "acp", model: "local" };
  const result = await probeOptionalIntegrations({
    listPlugins: listCrew,
    readCrewAttention: async () => { throw new Error("Crew unavailable"); },
    listProviderModels: async () => [model],
  });

  expect(result).toMatchObject({ mode: "enhanced", crewAttention: [], models: [model] });
  expect(result.integrations[0].status).toBe("connected");
});

it.each([
  { plugins: [], mode: "standalone" },
  { plugins: [{ id: "crew", status: "disabled" }], mode: "standalone" },
  { plugins: [{ id: "firstmate-crew", status: "running" }], mode: "enhanced" },
])("skips the Crew read hook when Crew is disconnected (%o)", async ({ plugins, mode }) => {
  const readCrewAttention = vi.fn(async () => [crewItem]);
  const result = await probeOptionalIntegrations({ listPlugins: async () => plugins, readCrewAttention });

  expect(result).toMatchObject({ mode, crewAttention: [] });
  expect(readCrewAttention).not.toHaveBeenCalled();
});

it("supports a connected Crew without an attention read hook", async () => {
  expect(await probeOptionalIntegrations({ listPlugins: listCrew }))
    .toMatchObject({ mode: "enhanced", crewAttention: [] });
});

it("exposes attention messages in English and Portuguese", () => {
  expect(getMessages("en").overview.pendingAttention).toBe("Pending attention");
  expect(getMessages("pt").overview.pendingAttention).toBe("Atenção pendente");
  expect(getMessages("en").attention.crewMirrored).toBe("Crew mirrored (read-only)");
  expect(getMessages("pt").attention.crewMirrored).toBe("Espelho Crew (só leitura)");
});

it("trims bounded references before truncating them", () => {
  const { item } = upsertAttentionItem([], {
    ...creation, evidence: `${" ".repeat(240)}src/tax.ts:42`,
    options: [{ key: `${" ".repeat(24)}approve`, label: "Approve" }],
  }, now);

  expect(item.evidence).toBe("src/tax.ts:42");
  expect(item.options[0].key).toBe("approve");
});

it("redacts a folded authorization header with a short opaque token", () => {
  const token = ["opaque", "credential"].join("-");
  const result = sanitizeAttentionText(`Authorization: Bearer\r\n  ${token}\nFollow-up`, 240);
  expect(result).not.toContain(token);
  expect(result).toContain("\nFollow-up");
});

it("preserves normal prose with auth/author/authority prefixes and crew @auth labels", () => {
  for (const text of [
    "Auth: switch login flow",
    "Author: Alice",
    "Authority: owner must approve",
    "Authentication: OAuth2 vs passkey",
    "worker@auth: approval, review",
  ]) {
    expect(sanitizeAttentionText(text, 240)).toBe(text);
  }
});

it("normalizes whitespace-only selectedOption to null on resolve", () => {
  const { items, item } = upsertAttentionItem([], {
    kind: "finding", severity: "medium", title: "Trim option", source: "cli",
  }, now);
  const resolved = resolveAttentionItem(items, { id: item.id, status: "resolved", selectedOption: "   " }, now);
  expect(resolved.item?.selectedOption).toBeNull();
});
