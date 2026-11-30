import { describe, expect, it, vi } from "vitest";
import { probeOptionalIntegrations } from "../src/adapters/index";
import { en, getMessages, pt, resolveLocale } from "../src/i18n/index";

describe("optional integrations", () => {
  it("runs standalone with no optional plugins", async () => {
    const result = await probeOptionalIntegrations({ listPlugins: async () => [] });

    expect(result.mode).toBe("standalone");
    expect(result.integrations.map(({ id, status, installed, running }) => (
      { id, status, installed, running }
    ))).toEqual([
      { id: "crew", status: "not_installed", installed: false, running: false },
      { id: "firstmate-crew", status: "not_installed", installed: false, running: false },
      { id: "account-pool-balanced", status: "not_installed", installed: false, running: false },
    ]);
    expect(result.capacity).toEqual({
      source: "standalone", available: false, pools: [], usageMap: {},
    });
    expect(result.models).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});

describe("enhanced mode", () => {
  it("discovers active plugins and normalizes pool capacity and dynamic models", async () => {
    const pool = { poolKey: "primary", state: "green", usedPercent: 30, readyAccounts: 2 };
    const model = { id: "acp/local-agent", provider: "acp", model: "local-agent", label: "Local agent" };
    const rpc = vi.fn(async (_id: string, _method: string, _input?: unknown) =>
      ({ pools: [pool], usageMap: { primary: 30 } }));
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [
        { id: "crew", status: "running" },
        { id: "@example/bb-plugin-firstmate-crew", status: "running", version: "1.2.3" },
        { id: "account-pool-balanced", enabled: true },
      ],
      callPluginRpc: async <T>(id: string, method: string, input?: unknown) =>
        await rpc(id, method, input) as T,
      listProviderModels: async () => [
        model,
        { ...model, label: "Duplicate" },
        { id: "acp/wrong", provider: "acp", model: "different" },
        { id: "codex/native", provider: "codex", model: "native" },
      ],
    });

    expect(result.mode).toBe("enhanced");
    expect(result.integrations.map(({ status }) => status)).toEqual([
      "connected", "connected", "connected",
    ]);
    expect(result.integrations[1].version).toBe("1.2.3");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("account-pool-balanced", "status", null);
    expect(result.capacity).toEqual({
      source: "account-pool-balanced", available: true, pools: [pool], usageMap: { primary: 30 },
    });
    expect(result.models).toEqual([model, { id: "codex/native", provider: "codex", model: "native" }]);
    expect(result.errors).toEqual([]);
  });
});

describe("probe failures", () => {
  it.each(["rejected", "unexpected", "missing"] as const)(
    "keeps other integrations operational when the pool RPC is %s",
    async (failure) => {
      const result = await probeOptionalIntegrations({
        listPlugins: async () => [
          { id: "crew", enabled: true },
          { id: "firstmate-crew", status: "running", enabled: false },
          { id: "account-pool-balanced", status: "running" },
        ],
        callPluginRpc: failure === "missing" ? undefined : async <T>() => {
          if (failure === "rejected") throw new Error("RPC unavailable");
          return { pools: [null, 5] } as T;
        },
      });

      expect(result.mode).toBe("enhanced");
      expect(result.integrations.map(({ status }) => status)).toEqual([
        "connected", "disabled", "unavailable",
      ]);
      expect(result.integrations[2]).toMatchObject({ installed: true, running: true });
      expect(result.capacity).toMatchObject({ source: "standalone", available: false });
      expect(result.errors).toEqual([expect.stringContaining("pool capacity summary")]);
    },
  );

  it("falls back to the scoped pool summary and normalizes partial rows", async () => {
    const pluginId = "@example/account-pool-balanced";
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [{ id: pluginId, status: "running" }],
      callPluginRpc: async <T>(id: string, method: string) => {
        if (id !== pluginId || method !== "poolSummary") throw new Error("Unknown endpoint");
        return { summary: {
          pools: { primary: { state: "new", usedPercent: Infinity, readyAccounts: -1 } },
          usageMap: { primary: 42, malformed: "42" },
        } } as T;
      },
    });

    expect(result.mode).toBe("enhanced");
    expect(result.capacity).toEqual({
      source: "account-pool-balanced",
      available: true,
      pools: [{ poolKey: "primary", state: "unknown", usedPercent: null, readyAccounts: 0 }],
      usageMap: { primary: 42 },
    });
    expect(result.errors).toEqual([]);
  });

  it("continues model discovery if listing plugins fails", async () => {
    const model = { id: "acp/owner/model", provider: "acp", model: "owner/model" };
    const result = await probeOptionalIntegrations({
      listPlugins: async () => { throw new Error("Registry unavailable"); },
      listProviderModels: async () => [model],
    });

    expect(result.mode).toBe("standalone");
    expect(result.integrations.map(({ status }) => status)).toEqual([
      "unavailable", "unavailable", "unavailable",
    ]);
    expect(result.models).toEqual([model]);
    expect(result.errors).toEqual([expect.stringContaining("installed plugins")]);
  });

  it("reports model discovery failures and does not confuse FirstMate with Crew", async () => {
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [{ id: "@example/firstmate-crew", status: "running" }],
      listProviderModels: async () => { throw new Error("Discovery unavailable"); },
    });

    expect(result.mode).toBe("enhanced");
    expect(result.integrations.map(({ status }) => status)).toEqual([
      "not_installed", "connected", "not_installed",
    ]);
    expect(result.models).toEqual([]);
    expect(result.errors).toEqual([expect.stringContaining("provider models")]);
  });

  it("contains synchronous failures at the probe boundary", async () => {
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [{ id: "account-pool-balanced", status: "running" }],
      get callPluginRpc(): never { throw new Error("RPC unavailable"); },
    });

    expect(result.integrations[2].status).toBe("unavailable");
    expect(result.errors).toEqual([expect.stringContaining("pool capacity summary")]);
  });
});


describe("bilingual messages", () => {
  function messagePaths(value: unknown, prefix = ""): string[] {
    if (typeof value === "string") {
      expect(value.trim(), prefix).not.toBe("");
      return [prefix];
    }
    expect(value, prefix).toBeTypeOf("object");
    const entries = Object.entries(value as Record<string, unknown>);
    expect(entries.length, prefix).toBeGreaterThan(0);
    return entries.flatMap(([key, child]) => messagePaths(child, prefix ? `${prefix}.${key}` : key));
  }

  it("has identical recursive keys and nonempty messages in both languages", () => {
    expect(messagePaths(en).sort()).toEqual(messagePaths(pt).sort());
    expect(Object.values(en.tabs)).toEqual(["Overview", "Team & Templates", "Shadow Decider", "Capacity & Guard"]);
    expect(Object.values(pt.tabs)).toEqual(["Resumo", "Equipa & Templates", "Decisor Sombra", "Capacidade & Guarda"]);
  });

  it.each([
    ["pt-PT", "pt"], ["en-US", "en"], [undefined, "en"],
    [" PT-br ", "pt"], ["pt_BR", "pt"], [null, "en"], ["fr-FR", "en"],
  ] as const)("resolves %s to %s and returns the corresponding dictionary", (input, locale) => {
    expect(resolveLocale(input)).toBe(locale);
    expect(getMessages(input)).toBe(locale === "pt" ? pt : en);
  });
});
