import { describe, expect, it, vi } from "vitest";
import { probeOptionalIntegrations } from "../src/adapters/index";
import { en, getMessages, pt, resolveLocale } from "../src/i18n/index";
import { localizeIntegrationDetail } from "../src/i18n/pt";
import { DEFAULT_EXECUTION_POLICY, executionPolicySchema } from "../src/engine/model-catalog";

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
      { id: "graph-studio", status: "optional", installed: false, running: false },
    ]);
    expect(result.capacity).toEqual({
      source: "standalone", available: false, pools: [], usageMap: {},
    });
    expect(result.models).toEqual([]);
    expect(result.errors).toEqual([]);
  });
});

describe("graph-studio integration", () => {
  const graphStudio = (result: Awaited<ReturnType<typeof probeOptionalIntegrations>>) =>
    result.integrations.find(({ id }) => id === "graph-studio");

  it.each([
    [["alpha", "beta"], "2 custom graphs available"],
    [["alpha"], "1 custom graph available"],
    [[], "Graph Studio available"],
  ])("reports connected for %j without enabling enhanced mode", async (graphs, detail) => {
    const result = await probeOptionalIntegrations({ listPlugins: async () => [] }, { listGraphStudioGraphs: async () => graphs });
    expect(graphStudio(result)).toMatchObject({ status: "connected", installed: true, running: true, detail });
    expect(result.mode).toBe("standalone");
    expect(result.errors).toEqual([]);
  });

  it.each([null, "boom"])("is optional, never fatal, when the reader returns or throws %j", async (outcome) => {
    const listGraphStudioGraphs = async () => { if (outcome) throw new Error(outcome); return null; };
    const result = await probeOptionalIntegrations({ listPlugins: async () => [] }, { listGraphStudioGraphs });
    expect(graphStudio(result)).toMatchObject({ status: "optional", installed: false, running: false });
    expect(result.errors).toEqual([]);
  });

  it("is still reported when installed plugins cannot be listed", async () => {
    const result = await probeOptionalIntegrations({ listPlugins: async () => { throw new Error("no"); } }, { listGraphStudioGraphs: async () => ["a"] });
    expect(graphStudio(result)).toMatchObject({ status: "connected" });
  });

  it("localizes the details", () => {
    expect(localizeIntegrationDetail("2 custom graphs available", "pt")).toBe("2 grafos próprios disponíveis");
    expect(localizeIntegrationDetail("1 custom graph available", "pt")).toBe("1 grafo próprio disponível");
    expect(localizeIntegrationDetail("Graph Studio available", "pt")).toBe("O Graph Studio está disponível.");
    expect(localizeIntegrationDetail("2 custom graphs available", "en")).toBe("2 custom graphs available");
  });
});

describe("enhanced mode", () => {
  it.each([
    ["account-pool", "running", [{ id: "account-pool", status: "running" }]],
    ["account-pool", "running", [
      { id: "account-pool-balanced", status: "disabled" },
      { id: "account-pool", status: "running" },
    ]],
    ["account-pool-balanced", "running", [
      { id: "account-pool", status: "disabled" },
      { id: "account-pool-balanced", status: "running" },
    ]],
    ["account-pool-balanced", "running", [
      { id: "account-pool", status: "running" },
      { id: "account-pool-balanced", status: "running" },
    ]],
    ["account-pool-balanced", "disabled", [
      { id: "account-pool", status: "stopped" },
      { id: "account-pool-balanced", status: "disabled" },
    ]],
    ["account-pool", "disabled", [{ id: "account-pool", status: "disabled" }]],
  ] as const)("detects %s (%s) from the installed pools", async (pluginId, status, plugins) => {
    const rpc = vi.fn(async (id: string, _method: string) => {
      if (id !== pluginId) throw new Error("Unknown endpoint");
      return { pools: [], usageMap: {} };
    });
    const running = status === "running";
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [...plugins],
      callPluginRpc: async <T>(id: string, method: string) => await rpc(id, method) as T,
    });

    expect(result.integrations[2]).toMatchObject({
      id: "account-pool-balanced",
      detectedPluginId: pluginId,
      installed: true,
      running,
      status: running ? "connected" : "disabled",
    });
    expect(result.capacity).toMatchObject({
      source: running ? pluginId : "standalone",
      available: running,
    });
    expect(rpc.mock.calls).toEqual(running ? [[pluginId, "status"]] : []);
  });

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
      "connected", "connected", "connected", "optional",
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
  it("reads the public CLI summary when pool management RPCs are locked", async () => {
    const pluginId = "account-pool-balanced";
    const rpc = vi.fn(async () => {
      throw new Error("Pool management is locked. An operator-issued access grant is required.");
    });
    const readPoolSummaryCli = vi.fn(async () => ({
      generatedAt: "2026-11-30T10:00:00Z",
      providers: {
        claude: { readyCount: 2, totalEnabled: 3, minUsedPercent: null, exhausted: false },
        codex: { readyCount: 2, totalEnabled: 2, minUsedPercent: 0, exhausted: false },
        kimi: { readyCount: 0, totalEnabled: 0, minUsedPercent: null, exhausted: false },
        approachingLimit: { readyCount: 1, minUsedPercent: 60 },
        atLimit: { readyCount: 1, minUsedPercent: 95 },
        exhausted: { readyCount: 1, minUsedPercent: 30, exhausted: true },
        noReadyAccounts: { readyCount: 0, totalEnabled: 1, minUsedPercent: 40 },
      },
    }));

    const result = await probeOptionalIntegrations({
      listPlugins: async () => [{ id: pluginId, status: "running" }],
      callPluginRpc: rpc,
      readPoolSummaryCli,
    });

    expect(rpc.mock.calls).toEqual([[pluginId, "status", null], [pluginId, "poolSummary", null]]);
    expect(readPoolSummaryCli).toHaveBeenCalledExactlyOnceWith(pluginId);
    expect(result.mode).toBe("enhanced");
    expect(result.errors).toEqual([]);
    expect(result.capacity).toEqual({
      source: pluginId,
      available: true,
      pools: [
        { poolKey: "claude", state: "yellow", usedPercent: null, readyAccounts: 2 },
        { poolKey: "codex", state: "green", usedPercent: 0, readyAccounts: 2 },
        { poolKey: "approachingLimit", state: "yellow", usedPercent: 60, readyAccounts: 1 },
        { poolKey: "atLimit", state: "red", usedPercent: 95, readyAccounts: 1 },
        { poolKey: "exhausted", state: "red", usedPercent: 30, readyAccounts: 1 },
        { poolKey: "noReadyAccounts", state: "red", usedPercent: 40, readyAccounts: 0 },
      ],
      usageMap: { codex: 0, approachingLimit: 60, atLimit: 95, exhausted: 30, noReadyAccounts: 40 },
    });
  });

  it("uses the CLI when the RPC lists providers without capacity data", async () => {
    const pluginId = "account-pool";
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [{ id: pluginId, status: "running" }],
      callPluginRpc: async <T>() => ({ providers: { codex: { id: "codex" } } }) as T,
      readPoolSummaryCli: async () => ({ providers: { codex: { readyCount: 1, minUsedPercent: 20 } } }),
    });

    expect(result.capacity).toEqual({
      source: pluginId,
      available: true,
      pools: [{ poolKey: "codex", state: "green", usedPercent: 20, readyAccounts: 1 }],
      usageMap: { codex: 20 },
    });
  });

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
        "connected", "disabled", "unavailable", "optional",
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
      "unavailable", "unavailable", "unavailable", "optional",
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
      "not_installed", "connected", "not_installed", "optional",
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
    expect(Object.values(en.tabs)).toEqual(["Overview", "Cockpit", "Team & Templates", "Shadow Decider", "Capacity & Guard", "Parameters & Contracts", "Projects"]);
    expect(Object.values(pt.tabs)).toEqual(["Resumo", "Cockpit", "Equipa & Templates", "Decisor Sombra", "Capacidade & Guarda", "Parâmetros & Contratos", "Projectos"]);
  });

  it.each([
    ["pt-PT", "pt"], ["en-US", "en"], [undefined, "en"],
    [" PT-br ", "pt"], ["pt_BR", "pt"], [null, "en"], ["fr-FR", "en"],
  ] as const)("resolves %s to %s and returns the corresponding dictionary", (input, locale) => {
    expect(resolveLocale(input)).toBe(locale);
    expect(getMessages(input)).toBe(locale === "pt" ? pt : en);
  });
});

it("provides complete localized H5.4 parameter help and security invariants", () => {
  for (const [locale, messages] of [["en", en], ["pt", pt]] as const) {
    const copy = messages.parametersAndContracts;
    expect(messages.tabs.parametersAndContracts).toBe(locale === "en" ? "Parameters & Contracts" : "Parâmetros & Contratos");
    expect(Object.keys(copy.sections)).toHaveLength(5);
    expect(Object.keys(copy.parameters).sort()).toEqual(Object.keys(DEFAULT_EXECUTION_POLICY).sort());
    for (const { label, unit, help } of Object.values(copy.parameters)) {
      expect(label).toBeTruthy();
      expect(unit).toBeTruthy();
      expect(help).toEqual({ contract: expect.any(String), raise: expect.any(String), lower: expect.any(String), alerts: expect.any(String) });
      expect(Object.values(help).every(Boolean)).toBe(true);
    }
    expect(Object.keys(copy.securityInvariants.items)).toHaveLength(5);
    expect(copy.findingsContract).toContain("findings[] → worker.json → lot_review workerFindings[] → harvest_exit → BB Tasks");
    expect(copy.pendingBlindReviewsHelp).toBeTruthy();
  }
});

describe("dynamic provider model capabilities discovery", () => {
  it("preserves supportedReasoningEfforts, defaultReasoningEffort and supportedServiceTiers from objects or strings", async () => {
    const result = await probeOptionalIntegrations({
      listPlugins: async () => [],
      listProviderModels: async () => [
        {
          id: "codex/gpt-6.2-sol",
          provider: "codex",
          model: "gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "max" }] as any,
          defaultReasoningEffort: "medium",
          supportedServiceTiers: [{ id: "fast", label: "Fast" }] as any,
        },
        {
          id: "claude-code/claude-sonnet-5-5",
          provider: "claude-code",
          model: "claude-sonnet-5-5",
          supportedReasoningEfforts: ["low", "medium", "high"],
          supportedServiceTiers: [],
        } as any,
      ],
    });
    expect(result.models).toEqual([
      {
        id: "codex/gpt-6.2-sol",
        provider: "codex",
        model: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        supportedReasoningEfforts: ["low", "medium", "max"],
        defaultReasoningEffort: "medium",
        supportedServiceTiers: ["fast"],
      },
      {
        id: "claude-code/claude-sonnet-5-5",
        provider: "claude-code",
        model: "claude-sonnet-5-5",
        supportedReasoningEfforts: ["low", "medium", "high"],
        supportedServiceTiers: [],
      },
    ]);
  });
});

describe("disk hygiene executionPolicy fields", () => {
  it("defaults to a 75 GB preventive clean and external worktree cleanup on idle", () => {
    expect(DEFAULT_EXECUTION_POLICY.diskPreemptiveCleanGb).toBe(75);
    expect(DEFAULT_EXECUTION_POLICY.cleanExternalWorktreesOnIdle).toBe(true);
  });

  it("enforces the 55..150 GB bounds and rejects non-boolean idle cleanup", () => {
    const accepts = (patch: Record<string, unknown>) => executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, ...patch }).success;
    expect(accepts({ diskPreemptiveCleanGb: 55 })).toBe(true);
    expect(accepts({ diskPreemptiveCleanGb: 150 })).toBe(true);
    expect(accepts({ diskPreemptiveCleanGb: 54 })).toBe(false);
    expect(accepts({ diskPreemptiveCleanGb: 151 })).toBe(false);
    expect(accepts({ diskPreemptiveCleanGb: 75.5 })).toBe(false);
    expect(accepts({ cleanExternalWorktreesOnIdle: "yes" })).toBe(false);
  });

  it.each([["en", en], ["pt", pt]] as const)("documents both fields in %s under diskWorktreeGc and never suggests --force", (_locale, messages) => {
    for (const key of ["diskPreemptiveCleanGb", "cleanExternalWorktreesOnIdle"] as const) {
      const entry = messages.parametersAndContracts.parameters[key];
      expect(entry.section).toBe("diskWorktreeGc");
      expect(entry.help.contract).toContain("--force");
    }
  });

  it("aligns diskPreemptiveCleanGb help in EN and PT with default threshold ordering (75 GB vs gcMinFreeGb 100 GB)", () => {
    expect(DEFAULT_EXECUTION_POLICY.diskPreemptiveCleanGb).toBeLessThan(DEFAULT_EXECUTION_POLICY.gcMinFreeGb);
    const enHelp = en.parametersAndContracts.parameters.diskPreemptiveCleanGb.help;
    const ptHelp = pt.parametersAndContracts.parameters.diskPreemptiveCleanGb.help;
    expect(Object.keys(enHelp).sort()).toEqual(Object.keys(ptHelp).sort());

    expect(enHelp.contract.toLowerCase()).not.toContain("before pressure mode");
    expect(enHelp.alerts.toLowerCase()).not.toContain("keep it above the pressure-mode threshold");
    expect(enHelp.contract.toLowerCase()).toContain("idle");
    expect(enHelp.contract).toContain("--force");
    expect(enHelp.alerts).toContain("gcMinFreeGb");

    expect(ptHelp.contract.toLowerCase()).not.toContain("antes do modo de pressão");
    expect(ptHelp.alerts.toLowerCase()).not.toContain("mantenha acima do limiar do modo de pressão");
    expect(ptHelp.contract.toLowerCase()).toContain("repouso");
    expect(ptHelp.contract).toContain("--force");
    expect(ptHelp.alerts).toContain("gcMinFreeGb");
  });
});

describe("coupled-test pinning executionPolicy field (HAR-526)", () => {
  it("defaults blockOnCoupledTestPin to true and enforces boolean validation", () => {
    expect((DEFAULT_EXECUTION_POLICY as Record<string, unknown>).blockOnCoupledTestPin).toBe(true);
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, blockOnCoupledTestPin: false }).success).toBe(true);
    expect(executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, blockOnCoupledTestPin: "yes" }).success).toBe(false);
  });

  it.each([["en", en], ["pt", pt]] as const)("documents blockOnCoupledTestPin in %s under findingsQuality", (_locale, messages) => {
    const entry = (messages.parametersAndContracts.parameters as Record<string, { section: string; label: string; unit: string; help: Record<string, string> }>).blockOnCoupledTestPin;
    expect(entry).toBeDefined();
    expect(entry.section).toBe("findingsQuality");
    expect(entry.label).toBeTruthy();
    expect(entry.unit).toBeTruthy();
    expect(Object.values(entry.help).every(Boolean)).toBe(true);
  });
});

describe("releaseTrain i18n namespace", () => {
  const rt = (messages: typeof en | typeof pt) => (messages as unknown as { releaseTrain: Record<string, any> }).releaseTrain;

  it("exists in both languages with the 4 presets, 3 modes, 5 executors and 4 git strategies", () => {
    for (const messages of [en, pt]) {
      const train = rt(messages);
      expect(train).toBeTruthy();
      expect(Object.keys(train.presets)).toHaveLength(4);
      expect(Object.keys(train.modes)).toHaveLength(3);
      expect(Object.keys(train.executors).sort()).toEqual(["crew-member", "deterministic-git", "ephemeral-integrator-thread", "external-command", "graph-studio-flow"]);
      expect(Object.keys(train.strategies)).toHaveLength(4);
      expect(train.sections.postReleaseSync).toContain("--ff-only");
    }
  });

  it("covers every policy preset and git strategy id in both languages", () => {
    for (const messages of [en, pt]) {
      const train = rt(messages);
      expect(Object.keys(train.presets).sort()).toEqual(["direct", "off", "propose-manual", "streaming-train"]);
      expect(Object.keys(train.strategies).sort()).toEqual(["direct-main", "local-merge-push", "streaming-train-burst-prs", "streaming-train-pr"]);
    }
  });

  it("stays generic: no local project or domain terms in either language", () => {
    const text = JSON.stringify([rt(en), rt(pt)]).toLowerCase();
    for (const term of ["sage", "ecommerce", "e-commerce", "loja", "d1", "astro"]) expect(text, term).not.toMatch(new RegExp(`\\b${term}\\b`));
  });
});

describe("hostCapacity i18n namespace", () => {
  it("keeps full EN/PT parity for profiles, modes, quality states, controls and revision conflict", () => {
    for (const messages of [en, pt]) {
      const hc = messages.hostCapacity;
      expect(hc).toBeTruthy();
      expect(Object.keys(hc.profiles).sort()).toEqual(["balanced", "custom", "eco", "turbo"]);
      expect(Object.keys(hc.modes).sort()).toEqual(["draining", "paused", "ready"]);
      expect(Object.keys(hc.quality).sort()).toEqual(["ok", "unknown", "unsupported"]);
      expect(hc.pauseIngestion.trim()).not.toBe("");
      expect(hc.resume.trim()).not.toBe("");
      expect(hc.drainTo.trim()).not.toBe("");
      expect(hc.reload.trim()).not.toBe("");
      expect(hc.revisionConflict.trim()).not.toBe("");
      expect(hc.unavailable.trim()).not.toBe("");
    }
    expect(Object.keys(en.hostCapacity).sort()).toEqual(Object.keys(pt.hostCapacity).sort());
  });

  it("stays portable with zero local host, product or domain literals in either language", () => {
    const text = JSON.stringify([en.hostCapacity, pt.hostCapacity]).toLowerCase();
    for (const term of ["sage", "ecommerce", "e-commerce", "loja", "d1", "astro"]) {
      expect(text, term).not.toMatch(new RegExp(`\\b${term}\\b`));
    }
  });
});
