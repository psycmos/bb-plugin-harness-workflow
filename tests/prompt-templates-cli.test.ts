import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin, { createHarnessService, rpcContract } from "../server";
import { harnessCliCommands, runHarnessCli } from "../src/cli";
import { createHarnessStore, HARNESS_CHANGED_CHANNEL, type KvLike } from "../src/server/storage";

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

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function setupMemoryService() {
  const kv = createMemoryKv();
  const changedTopics: string[] = [];
  const store = createHarnessStore(kv, (topic) => changedTopics.push(topic), {
    pluginDir: process.cwd(),
  });
  const service = createHarnessService({
    store,
    pluginDir: process.cwd(),
    probe: { listPlugins: async () => [] },
  });
  return { kv, store, service, changedTopics };
}

describe("prompt templates RPC & CLI (HAR-646 P3)", () => {
  it("lists prompts and shows triager.intake with matching sha256 and default source", async () => {
    const { service } = setupMemoryService();

    const listRes = await runHarnessCli(["prompts", "--json"], { service });
    expect(listRes.exitCode).toBe(0);
    const listPayload = JSON.parse(listRes.stdout!) as {
      prompts: Array<{ id: string; version: number; source: string; sha256: string }>;
    };
    expect(listPayload.prompts.map((item) => item.id)).toContain("triager.intake");

    const listAliasRes = await runHarnessCli(["prompts", "list", "--json"], { service });
    expect(listAliasRes.exitCode).toBe(0);
    expect(JSON.parse(listAliasRes.stdout!)).toEqual(listPayload);

    const showRes = await runHarnessCli(["prompts", "show", "triager.intake", "--json"], { service });
    expect(showRes.exitCode).toBe(0);
    const shown = JSON.parse(showRes.stdout!) as {
      id: string;
      body: string;
      version: number;
      sha256: string;
      source: string;
      updatedAt: string | null;
    };
    expect(shown.id).toBe("triager.intake");
    expect(shown.version).toBe(0);
    expect(shown.source).toBe("default");
    expect(shown.updatedAt).toBeNull();
    expect(shown.body).toContain("{{TASK}}");
    expect(shown.sha256).toBe(sha256(shown.body));

    const helpRes = await runHarnessCli(["help"], { service });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("bb harness prompts");
    expect(helpRes.stdout).toContain("bb harness prompts show <id>");
    expect(helpRes.stdout).toContain("bb harness prompts set <id> --file <path> --expected-version <n>");
    expect(helpRes.stdout).toContain("bb harness prompts reset <id>");
    expect(harnessCliCommands.map((cmd) => cmd.name)).toContain("prompts");
  });

  it("rejects prompts set without --expected-version and on stale version conflict", async () => {
    const { service } = setupMemoryService();
    const dir = await mkdtemp(join(tmpdir(), "harness-prompts-cli-"));
    try {
      const filePath = join(dir, "triager.md");
      await writeFile(filePath, "Classify carefully.\n\n{{TASK}}\n", "utf8");

      const missingVersion = await runHarnessCli(
        ["prompts", "set", "triager.intake", "--file", filePath, "--json"],
        { service },
      );
      expect(missingVersion.exitCode).toBe(1);
      expect(missingVersion.stderr).toContain("--expected-version");

      const staleVersion = await runHarnessCli(
        ["prompts", "set", "triager.intake", "--file", filePath, "--expected-version", "5", "--json"],
        { service },
      );
      expect(staleVersion.exitCode).toBe(1);

      const unchanged = await runHarnessCli(["prompts", "show", "triager.intake", "--json"], { service });
      expect(unchanged.exitCode).toBe(0);
      expect(JSON.parse(unchanged.stdout!)).toMatchObject({ version: 0, source: "default" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("updates a prompt via CLI, emits prompts change topic, creates unique info Attention item, and resets to seed", async () => {
    const { service, changedTopics } = setupMemoryService();
    const dir = await mkdtemp(join(tmpdir(), "harness-prompts-cli-"));
    try {
      const seedBefore = JSON.parse(
        (await runHarnessCli(["prompts", "show", "triager.intake", "--json"], { service })).stdout!,
      ) as { body: string; sha256: string };

      const nextBody = "Route each task deterministically.\n\n{{TASK}}\n";
      const filePath = join(dir, "next.md");
      await writeFile(filePath, nextBody, "utf8");

      const setRes = await runHarnessCli(
        ["prompts", "set", "triager.intake", "--file", filePath, "--expected-version", "0", "--json"],
        { service },
      );
      expect(setRes.exitCode).toBe(0);
      const updated = JSON.parse(setRes.stdout!) as {
        id: string;
        body: string;
        version: number;
        sha256: string;
        source: string;
        updatedAt: string | null;
      };
      expect(updated.id).toBe("triager.intake");
      expect(updated.version).toBe(1);
      expect(updated.source).toBe("stored");
      expect(updated.body).toBe(nextBody);
      expect(updated.sha256).toBe(sha256(nextBody));
      expect(typeof updated.updatedAt).toBe("string");
      expect(changedTopics).toContain("prompts");

      const attentionAfterSet = await service.attention_list({ status: "open" });
      const v1Items = attentionAfterSet.items.filter(
        (item) => item.dedupeKey === "prompt:triager.intake@1",
      );
      expect(v1Items).toHaveLength(1);
      expect(v1Items[0]).toMatchObject({
        severity: "info",
        dedupeKey: "prompt:triager.intake@1",
      });

      const resetRes = await runHarnessCli(
        ["prompts", "reset", "triager.intake", "--json"],
        { service },
      );
      expect(resetRes.exitCode).toBe(0);
      const reset = JSON.parse(resetRes.stdout!) as {
        id: string;
        body: string;
        version: number;
        sha256: string;
        source: string;
      };
      expect(reset.version).toBe(2);
      expect(reset.source).toBe("default");
      expect(reset.body).toBe(seedBefore.body);
      expect(reset.sha256).toBe(seedBefore.sha256);

      const attentionAfterReset = await service.attention_list({ status: "open" });
      const v2Items = attentionAfterReset.items.filter(
        (item) => item.dedupeKey === "prompt:triager.intake@2",
      );
      expect(v2Items).toHaveLength(1);
      expect(v2Items[0]).toMatchObject({
        severity: "info",
        dedupeKey: "prompt:triager.intake@2",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exposes prompts_* RPCs via plugin host, enforces expectedVersion with zod, and broadcasts harness-changed prompts topic", async () => {
    const { bb, harness } = createFakePluginHost();
    await plugin(bb);
    try {
      expect(Object.keys(rpcContract)).toEqual(expect.arrayContaining([
        "prompts_list",
        "prompts_get",
        "prompts_set",
        "prompts_reset",
      ]));

      const listed = await harness.callRpc("prompts_list", null) as {
        prompts: Array<{ id: string; version: number; source: string }>;
      };
      expect(listed.prompts.map((item) => item.id)).toContain("triager.intake");

      const got = await harness.callRpc("prompts_get", { id: "triager.intake" }) as {
        id: string;
        body: string;
        version: number;
        sha256: string;
        source: string;
      };
      expect(got.source).toBe("default");
      expect(got.sha256).toBe(sha256(got.body));

      await expect(
        harness.callRpc("prompts_set", { id: "triager.intake", body: "No expected version\n{{TASK}}" }),
      ).rejects.toThrow();

      const updated = await harness.callRpc("prompts_set", {
        id: "triager.intake",
        body: "RPC updated prompt\n\n{{TASK}}\n",
        expectedVersion: 0,
      }) as { version: number; source: string; sha256: string; body: string };
      expect(updated.version).toBe(1);
      expect(updated.source).toBe("stored");
      expect(updated.sha256).toBe(sha256(updated.body));

      expect(harness.realtimeSignals).toContainEqual({
        channel: HARNESS_CHANGED_CHANNEL,
        payload: { topic: "prompts" },
      });

      const reset = await harness.callRpc("prompts_reset", { id: "triager.intake" }) as {
        version: number;
        source: string;
        sha256: string;
      };
      expect(reset.version).toBe(2);
      expect(reset.source).toBe("default");
      expect(reset.sha256).toBe(got.sha256);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
