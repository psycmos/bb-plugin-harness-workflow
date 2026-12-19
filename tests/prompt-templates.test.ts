import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computePromptTemplateSha256,
  isValidPromptTemplateId,
  PROMPT_TEMPLATE_HISTORY_LIMIT,
  PROMPT_TEMPLATE_MAX_BYTES,
  PROMPTS_KV_KEY,
  PromptTemplateInvalidStateError,
  PromptTemplateSeedUnavailableError,
  PromptTemplateV1Schema,
  PromptTemplateValidationError,
  PromptTemplateVersionConflictError,
  UnknownPromptTemplateError,
  validatePromptTemplateBody,
} from "../src/engine/prompt-templates";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";

function createMemoryKv(): KvLike {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      const value = map.get(key);
      return value === undefined ? undefined : structuredClone(value) as T;
    },
    async set(key: string, value: unknown) {
      map.set(key, structuredClone(value));
    },
  };
}

describe("prompt templates store (HAR-646 P2)", () => {
  it("returns the packaged triager.intake seed with version 0, source default, and file sha256", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);

    const tpl = await store.getPromptTemplate("triager.intake");
    const rawFile = await readFile(join(process.cwd(), "prompts/triager.intake.md"), "utf8");
    const expectedSha = createHash("sha256").update(rawFile, "utf8").digest("hex");

    expect(tpl.id).toBe("triager.intake");
    expect(tpl.role).toBe("triager");
    expect(tpl.version).toBe(0);
    expect(tpl.source).toBe("default");
    expect(tpl.body).toBe(rawFile);
    expect(tpl.sha256).toBe(expectedSha);
    expect(tpl.updatedAt).toBeNull();
    expect(tpl.updatedBy).toBeNull();
    expect(tpl.history).toEqual([]);
    expect(tpl.body).toContain("{{TASK}}");
    expect(PromptTemplateV1Schema.safeParse({
      id: tpl.id,
      role: tpl.role,
      title: tpl.title,
      body: tpl.body,
      version: tpl.version,
      sha256: tpl.sha256,
      source: tpl.source,
      updatedAt: tpl.updatedAt,
      updatedBy: tpl.updatedBy,
    }).success).toBe(true);

    const listed = await store.listPromptTemplates();
    expect(listed.map((item) => item.id)).toContain("triager.intake");
  });

  it("sets a new version with matching expectedVersion, recalculates sha256, emits prompts topic, and records history", async () => {
    const kv = createMemoryKv();
    const topics: string[] = [];
    const store = createHarnessStore(kv, (topic) => topics.push(topic));

    const initial = await store.getPromptTemplate("triager.intake");
    const nextBody = "Classify the task as data only.\n\n{{TASK}}\n";
    const updated = await store.setPromptTemplate("triager.intake", nextBody, 0, { updatedBy: "owner" });

    expect(updated.version).toBe(1);
    expect(updated.source).toBe("stored");
    expect(updated.body).toBe(nextBody);
    expect(updated.sha256).toBe(computePromptTemplateSha256(nextBody));
    expect(updated.updatedBy).toBe("owner");
    expect(typeof updated.updatedAt).toBe("string");
    expect(updated.history).toHaveLength(1);
    expect(updated.history[0]).toMatchObject({
      version: 0,
      source: "default",
      sha256: initial.sha256,
      body: initial.body,
    });
    expect(topics).toEqual(["prompts"]);

    const reloaded = await store.getPromptTemplate("triager.intake");
    expect(reloaded).toEqual(updated);
  });

  it("rejects version conflicts without mutating stored state", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);

    const v1 = await store.setPromptTemplate("triager.intake", "First edit\n{{TASK}}", 0);
    await expect(
      store.setPromptTemplate("triager.intake", "Stale edit\n{{TASK}}", 0),
    ).rejects.toThrow(PromptTemplateVersionConflictError);

    const current = await store.getPromptTemplate("triager.intake");
    expect(current.version).toBe(1);
    expect(current.body).toBe(v1.body);
  });

  it("rejects empty body, body exceeding 32 KiB, and body missing {{TASK}}", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);

    expect(validatePromptTemplateBody("   \n\t  ")).toMatchObject({ valid: false, code: "empty_body" });
    expect(validatePromptTemplateBody("No placeholder here")).toMatchObject({ valid: false, code: "missing_placeholder" });
    const oversized = `{{TASK}}\n${"a".repeat(PROMPT_TEMPLATE_MAX_BYTES)}`;
    expect(validatePromptTemplateBody(oversized)).toMatchObject({ valid: false, code: "body_too_large" });

    await expect(store.setPromptTemplate("triager.intake", "", 0)).rejects.toThrow(PromptTemplateValidationError);
    await expect(store.setPromptTemplate("triager.intake", "Missing placeholder", 0)).rejects.toThrow(PromptTemplateValidationError);
    await expect(store.setPromptTemplate("triager.intake", oversized, 0)).rejects.toThrow(PromptTemplateValidationError);
  });

  it("resets back to the packaged seed with a new monotonic version and preserves history", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);

    const seed = await store.getPromptTemplate("triager.intake");
    const edited = await store.setPromptTemplate("triager.intake", "Custom prompt\n{{TASK}}", 0);
    const reset = await store.resetPromptTemplate("triager.intake", { updatedBy: "owner" });

    expect(reset.version).toBe(2);
    expect(reset.source).toBe("default");
    expect(reset.body).toBe(seed.body);
    expect(reset.sha256).toBe(seed.sha256);
    expect(reset.history).toHaveLength(2);
    expect(reset.history[1]).toMatchObject({
      version: 1,
      source: "stored",
      sha256: edited.sha256,
      body: edited.body,
    });
  });

  it("caps stored history to at most 10 entries", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);

    let currentVersion = 0;
    for (let i = 1; i <= 14; i++) {
      const updated = await store.setPromptTemplate("triager.intake", `Revision ${i}\n{{TASK}}`, currentVersion);
      currentVersion = updated.version;
    }

    const latest = await store.getPromptTemplate("triager.intake");
    expect(latest.version).toBe(14);
    expect(latest.history).toHaveLength(PROMPT_TEMPLATE_HISTORY_LIMIT);
    expect(latest.history[0]?.version).toBe(4);
    expect(latest.history[latest.history.length - 1]?.version).toBe(13);
  });

  it("never evicts the immediate predecessor when the KV byte limit is hit", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);
    // Control chars serialise as 6 bytes each in JSON: ~192KB per body, two bodies exceed the KV limit.
    const heavy = (tag: string) => `{{TASK}}${tag}${"\u0001".repeat(31 * 1024)}`;
    const first = await store.setPromptTemplate("triager.intake", heavy("a"), 0);
    expect(first.version).toBe(1);
    await expect(store.setPromptTemplate("triager.intake", heavy("b"), 1)).rejects.toThrow(/KV value limit/);
    const after = await store.getPromptTemplate("triager.intake");
    expect(after.version).toBe(1);

    // Moderate bodies: oldest entries are trimmed but the predecessor always survives.
    const kv2 = createMemoryKv();
    const store2 = createHarnessStore(kv2);
    const mid = (n: number) => `{{TASK}}${n}${"\"".repeat(30 * 1024)}`;
    let version = 0;
    for (let n = 1; n <= 8; n += 1) {
      const rec = await store2.setPromptTemplate("triager.intake", mid(n), version);
      version = rec.version;
      expect(rec.history.length).toBeGreaterThanOrEqual(1);
      expect(rec.history[rec.history.length - 1]?.version).toBe(version - 1);
    }
  });

  it("rejects unknown template ids on get, set, and reset", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);

    await expect(store.getPromptTemplate("unknown.prompt")).rejects.toThrow(UnknownPromptTemplateError);
    await expect(store.setPromptTemplate("unknown.prompt", "{{TASK}}", 0)).rejects.toThrow(UnknownPromptTemplateError);
    await expect(store.resetPromptTemplate("unknown.prompt")).rejects.toThrow(UnknownPromptTemplateError);
    await expect(store.getPromptTemplate("../etc/passwd")).rejects.toThrow(UnknownPromptTemplateError);
  });

  it("supports custom pluginDir for seed loading and keeps prompts/ leak-free", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "harness-prompts-seed-"));
    try {
      await mkdir(join(tempDir, "prompts"), { recursive: true });
      const customSeed = "Custom seed for test\n{{TASK}}\n";
      await writeFile(join(tempDir, "prompts", "triager.intake.md"), customSeed, "utf8");

      const store = createHarnessStore(createMemoryKv(), undefined, { pluginDir: tempDir });
      const tpl = await store.getPromptTemplate("triager.intake");
      expect(tpl.body).toBe(customSeed);
      expect(tpl.version).toBe(0);
      expect(tpl.source).toBe("default");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }

    const leaks = await scanRepositoryForLeaks(join(process.cwd(), "prompts"));
    expect(leaks).toEqual([]);
  });

  it("validates id format, handles concurrent writes safely, and fails closed on missing seed or tampered KV state", async () => {
    expect(isValidPromptTemplateId("triager.intake")).toBe(true);
    expect(isValidPromptTemplateId("triager.intake-v2")).toBe(true);
    expect(isValidPromptTemplateId("triager")).toBe(false);
    expect(isValidPromptTemplateId("Triager.intake")).toBe(false);
    expect(isValidPromptTemplateId("triager..intake")).toBe(false);

    // Concurrent writes at the same expectedVersion: exactly one succeeds, one gets version conflict
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);
    const results = await Promise.allSettled([
      store.setPromptTemplate("triager.intake", "Concurrent A\n{{TASK}}", 0),
      store.setPromptTemplate("triager.intake", "Concurrent B\n{{TASK}}", 0),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(PromptTemplateVersionConflictError);

    // Missing seed fails closed
    const emptyDir = await mkdtemp(join(tmpdir(), "harness-prompts-empty-"));
    try {
      const brokenStore = createHarnessStore(createMemoryKv(), undefined, { pluginDir: emptyDir });
      await expect(brokenStore.getPromptTemplate("triager.intake")).rejects.toThrow(PromptTemplateSeedUnavailableError);
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }

    // Tampered KV sha256 fails closed
    const tamperedKv = createMemoryKv();
    const tamperedStore = createHarnessStore(tamperedKv);
    await tamperedStore.setPromptTemplate("triager.intake", "Valid body\n{{TASK}}", 0);
    const stored = await tamperedKv.get<{ version: 1; entries: Record<string, { sha256: string }> }>(PROMPTS_KV_KEY);
    if (stored) {
      stored.entries["triager.intake"].sha256 = "0".repeat(64);
      await tamperedKv.set(PROMPTS_KV_KEY, stored);
    }
    await expect(tamperedStore.getPromptTemplate("triager.intake")).rejects.toThrow(PromptTemplateInvalidStateError);
  });
});
