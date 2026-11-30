import { execFile } from "node:child_process";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import plugin, { createBbRuntimeProbe, createHarnessService, rpcContract } from "../server";
import { runHarnessCli } from "../src/cli";
import { DEFAULT_GUARD_CONFIG } from "../src/guard";
import { DEFAULT_MODELS } from "../src/engine";
import { createHarnessStore, HARNESS_CHANGED_CHANNEL, type KvLike } from "../src/server/storage";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFile: vi.fn(original.execFile) };
});

function memoryKv(): KvLike {
  const values = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return values.get(key) as T | undefined; },
    async set(key, value) { values.set(key, structuredClone(value)); },
  };
}

it("starts in standalone advisory mode with no stored state", async () => {
  const service = createHarnessService({ store: createHarnessStore(memoryKv()) });
  expect(await service.get_overview(null)).toMatchObject({
    locale: "en", mode: "standalone", guardMode: "advisory", activeTemplateId: "balanced",
  });
});

const plan = `planContract:
  version: 1
  taskKey: EX-1
  profile: balanced
  maxParallelSlots: 2
  waves:
    - number: 1
      tasks:
        - id: core
          title: Add core
          tier: T1
          domain: core
          dependsOn: []
          ownedPaths: [src/core.ts]
          verifyCmd: npm test
`;
const warningCommand = "git push --force";
const suspendedRequest = "Rotate the API token";
const mockModel = { id: "sample/new-model", provider: "sample", model: "new-model", label: "New model" };

function setup(probe?: Parameters<typeof createHarnessService>[0]["probe"]) {
  const kv = memoryKv();
  const notify = vi.fn();
  const store = createHarnessStore(kv, notify);
  const service = createHarnessService({ store, probe });
  return { kv, notify, service };
}

it("stores locale and publishes the locale topic", async () => {
  const { kv, notify, service } = setup();
  expect(await service.set_locale({ locale: "pt" })).toEqual({ locale: "pt" });
  expect(await kv.get("harness:locale")).toBe("pt");
  expect((await service.get_overview(null)).locale).toBe("pt");
  expect(notify).toHaveBeenCalledExactlyOnceWith("locale");
});

it("normalizes partially corrupt KV values", async () => {
  const { kv, service } = setup();
  await kv.set("harness:locale", "invalid");
  await kv.set("harness:team", { activeTemplateId: "missing", roleOverrides: { worker: DEFAULT_MODELS[0].id, reviewer: 3, firstMate: "forbidden" } });
  await kv.set("harness:guard:config", { mode: "enforce", enabledPacks: false });
  await kv.set("harness:guard:audit", [null, { id: "bad" }]);
  await kv.set("harness:decisor:records", "invalid");
  const team = await service.team_get(null);
  expect(team).toMatchObject({ activeTemplateId: "balanced", roleOverrides: { worker: DEFAULT_MODELS[0].id } });
  expect(team.roleOverrides).toEqual({ worker: DEFAULT_MODELS[0].id });
  expect(await service.guard_get(null)).toMatchObject({ config: { mode: "advisory" }, events: [] });
  expect(await service.get_overview(null)).toMatchObject({ locale: "en", triageTelemetry: { total: 0 } });
});

it("is enhanced when an optional integration is connected", async () => {
  const { service } = setup({ listPlugins: async () => [{ id: "crew", status: "running" }] });
  expect(await service.get_overview(null)).toMatchObject({
    mode: "enhanced", integrations: expect.arrayContaining([expect.objectContaining({ id: "crew", status: "connected" })]),
  });
});

it("combines and caps guard, suspension and integration alerts in descending order", async () => {
  const { service } = setup({ listPlugins: async () => [{ id: "crew", status: "error" }] });
  await service.guard_dry_run({ command: warningCommand });
  await service.decisor_triage({ request: suspendedRequest });
  const overview = await service.get_overview(null);
  expect(overview.mode).toBe("standalone");
  expect(new Set(overview.alerts.map(({ source }) => source))).toEqual(new Set(["guard", "decisor", "integration"]));
  await Promise.all(Array.from({ length: 21 }, () => service.guard_dry_run({ command: warningCommand })));
  const { alerts } = await service.get_overview(null);
  expect(alerts).toHaveLength(20);
  expect(alerts.map(({ timestamp }) => timestamp)).toEqual(alerts.map(({ timestamp }) => timestamp).sort().reverse());
});

it("localizes overview alert titles and generated details in Portuguese", async () => {
  const { service } = setup({ listPlugins: async () => [{ id: "crew", status: "error" }] });
  await service.set_locale({ locale: "pt" });
  await service.guard_dry_run({ command: warningCommand });
  await service.guard_update_config({ mode: "enforce", confirmEnforce: true });
  await service.guard_dry_run({ command: warningCommand });
  await service.decisor_triage({ request: suspendedRequest });
  const { alerts } = await service.get_overview(null);
  expect(alerts).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "Comando bloqueado", detail: warningCommand }),
    expect.objectContaining({ title: "Aviso de comando", detail: warningCommand }),
    expect.objectContaining({ title: "Triagem sombra suspensa", detail: "Sensível à segurança" }),
    expect.objectContaining({ title: "Integração indisponível", detail: "crew: Não foi possível contactar o plugin." }),
  ]));
});

it("merges dynamic models and falls back only for unavailable overrides", async () => {
  let discovered = [mockModel];
  const { service } = setup({ listPlugins: async () => [], listProviderModels: async () => discovered });
  const base = await service.team_get(null);
  expect(base.templates).toHaveLength(4);
  expect(base.roleGuide).toHaveLength(7);
  expect(base.models).toContainEqual(expect.objectContaining({ id: mockModel.id, dynamic: true }));
  await service.team_set_override({ role: "worker", modelId: mockModel.id });
  await service.team_set_override({ role: "triager", modelId: DEFAULT_MODELS[0].id });
  discovered = [];
  const team = await service.team_get(null);
  expect(team.roleOverrides.worker).toBe(mockModel.id);
  expect(team.effectivePolicy.worker.id).toBe(base.effectivePolicy.worker.id);
  expect(team.effectivePolicy.triager.id).toBe(DEFAULT_MODELS[0].id);
});

it("applies templates, retaining overrides unless explicitly cleared", async () => {
  const { service, notify } = setup();
  await service.team_set_override({ role: "worker", modelId: DEFAULT_MODELS[0].id });
  expect(await service.team_apply_template({ templateId: "economy" })).toMatchObject({
    activeTemplateId: "economy", roleOverrides: { worker: DEFAULT_MODELS[0].id },
  });
  expect(await service.team_apply_template({ templateId: "quality", clearOverrides: true })).toMatchObject({
    activeTemplateId: "quality", roleOverrides: {},
  });
  await expect(service.team_apply_template({ templateId: "absent" })).rejects.toThrow("Unknown team template");
  expect(notify.mock.calls).toEqual([["team"], ["team"], ["team"]]);
});

it("sets and removes an override and rejects models outside the catalog", async () => {
  const { service } = setup();
  const modelId = DEFAULT_MODELS[0].id;
  expect(await service.team_set_override({ role: "reviewer", modelId })).toMatchObject({
    roleOverrides: { reviewer: modelId }, effectivePolicy: { reviewer: { id: modelId } },
  });
  expect((await service.team_set_override({ role: "reviewer", modelId: null })).roleOverrides).toEqual({});
  await expect(service.team_set_override({ role: "reviewer", modelId: "unknown/model" })).rejects.toThrow("Unknown model");
});

it("triages a trimmed request, lists telemetry and clears the history", async () => {
  const { service, notify } = setup();
  const added = await service.decisor_triage({ request: `  ${suspendedRequest}  ` });
  expect(added.record).toMatchObject({ request: suspendedRequest, mode: "shadow", variant: "suspended", tier: "T3" });
  expect(await service.decisor_list(null)).toEqual({ records: [added.record], telemetry: added.telemetry });
  await expect(service.decisor_triage({ request: "   " })).rejects.toThrow();
  expect(await service.decisor_clear(null)).toEqual({ cleared: true });
  expect(await service.decisor_list(null)).toMatchObject({ records: [], telemetry: { total: 0 } });
  expect(notify.mock.calls).toEqual([["decisor"], ["decisor"]]);
});

it("retains the newest 200 decisor records across concurrent writes", async () => {
  const { service } = setup();
  await Promise.all(Array.from({ length: 203 }, (_, i) => service.decisor_triage({ request: `Inspect item ${i}` })));
  const { records, telemetry } = await service.decisor_list(null);
  expect(telemetry.total).toBe(200);
  expect(records.map(({ request }) => request)).toEqual(Array.from({ length: 200 }, (_, i) => `Inspect item ${i + 3}`));
});

it("keeps long decisor records writable within the SDK KV value limit", async () => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    await Promise.all(Array.from({ length: 35 }, (_, i) =>
      harness.behavior.callRpc("decisor_triage", { request: `${i} ${"À".repeat(3900)}` }),
    ));
    const result = rpcContract.decisor_list.output.parse(await harness.behavior.callRpc("decisor_list", null));
    expect(result.records.length).toBeLessThan(35);
    expect(result.records.at(-1)?.request).toMatch(/^34 /);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("validates plans with strict paths and reports malformed YAML", async () => {
  const { service } = setup();
  expect(await service.plan_validate({ content: plan })).toMatchObject({ ok: true, validation: { valid: true } });
  expect(await service.plan_validate({ content: plan.replace("src/core.ts", "'src/*'"), strictOwnedPaths: true }))
    .toMatchObject({ ok: true, validation: { valid: false } });
  expect(await service.plan_validate({ content: "[" })).toMatchObject({ ok: false, error: expect.any(String) });
});

it.each(["plan_validate", "plan_assign"] as const)("%s bounds input and omits source text from parse errors", async (method) => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    await expect(harness.callRpc(method, { content: "a".repeat(256_001) })).rejects.toThrow("rpc input validation failed");
    const secret = "arbitrary-value-from-a-private-file";
    const malformed = `planContract: { key: ${secret}`;
    const invalidShape = `planContract: { "${secret}": true }`;
    for (const content of [malformed, invalidShape]) {
      const response = await harness.callRpc(method, { content });
      expect(response).toMatchObject({ ok: false, error: expect.any(String) });
      expect(JSON.stringify(response)).not.toContain(secret);
    }
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("assigns waves with the requested profile and reports invalid waves", async () => {
  const { service } = setup();
  expect(await service.plan_assign({ content: plan, wave: 1, profile: "economy" })).toMatchObject({
    ok: true, result: { wave: 1, profile: "economy", assignments: [{ taskId: "core" }] },
  });
  expect(await service.plan_assign({ content: plan, wave: 3 })).toEqual({ ok: false, error: "Wave 3 does not exist" });
  expect(await service.plan_assign({ content: "[" })).toMatchObject({ ok: false });
});

it("assigns a dynamic worker override unless its pool usage excludes the model", async () => {
  let usage = 0;
  const { service } = setup({
    listPlugins: async () => [{ id: "account-pool-balanced", status: "running" }],
    listProviderModels: async () => [mockModel],
    callPluginRpc: async <T>() => ({ pools: [], usageMap: { [mockModel.id]: usage } }) as T,
  });
  await service.team_set_override({ role: "worker", modelId: mockModel.id });
  const chosen = await service.plan_assign({ content: plan });
  expect(chosen).toMatchObject({ ok: true, result: { assignments: [{ author: { modelId: mockModel.id } }] } });
  usage = 100;
  const fallback = await service.plan_assign({ content: plan });
  expect(fallback).toMatchObject({ ok: true, result: { assignments: [{ warnings: [expect.stringContaining("ineligible")] }] } });
});

it("serves serializable rule metadata and applies pack updates", async () => {
  const { service } = setup();
  const before = await service.guard_get(null);
  expect(before.packs).toHaveLength(5);
  for (const pack of before.packs) {
    expect(pack.ruleCount).toBe(pack.rules.length);
    for (const rule of pack.rules) expect(Object.keys(rule).sort()).toEqual(["description", "id", "remediation", "severity", "title"]);
  }
  expect(JSON.parse(JSON.stringify(before))).toEqual(before);
  const packs = { ...DEFAULT_GUARD_CONFIG.enabledPacks, "git-safety": false };
  await service.guard_update_config({ enabledPacks: packs });
  expect(await service.guard_get(null)).toMatchObject({ config: { enabledPacks: packs } });
  expect((await service.guard_dry_run({ command: warningCommand })).decision.action).toBe("allow");
});

it("preserves disabled packs across partial updates at the SDK boundary", async () => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    await harness.callRpc("guard_update_config", { enabledPacks: { "git-safety": false } });
    await harness.callRpc("guard_update_config", { enabledPacks: { "destructive-fs": false } });
    expect(await harness.callRpc("guard_get", null)).toMatchObject({
      config: {
        enabledPacks: {
          "git-safety": false,
          "destructive-fs": false,
          "secrets-exfiltration": true,
          "database-irreversible": true,
          "plugin-runtime-safety": true,
        },
      },
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("requires explicit confirmation on every transition into enforce", async () => {
  const { service, notify } = setup();
  await expect(service.guard_update_config({ mode: "enforce" })).rejects.toThrow(
    "Explicit confirmation (confirmEnforce: true) is required to enable enforce mode",
  );
  expect(notify).not.toHaveBeenCalled();
  expect(await service.guard_update_config({ mode: "enforce", confirmEnforce: true }))
    .toMatchObject({ config: { mode: "enforce" } });
  await service.guard_update_config({ mode: "enforce" });
  await service.guard_update_config({ mode: "advisory" });
  await expect(service.guard_update_config({ mode: "enforce", confirmEnforce: false })).rejects.toThrow("Explicit confirmation");
});

it("sanitizes guard secrets before returning or persisting audit events", async () => {
  const { kv, service } = setup();
  const token = "example-credential-1234";
  const result = await service.guard_dry_run({ command: `TOKEN=${token} ${warningCommand}` });
  expect(result.decision).toMatchObject({ action: "warn", commandPreview: expect.stringContaining("***") });
  expect(result.events).toMatchObject([{ source: "ui-tester", action: "warn" }]);
  expect(JSON.stringify(result)).not.toContain(token);
  expect(JSON.stringify(await kv.get("harness:guard:audit"))).not.toContain(token);
});

it("does not audit allowed or explicitly unrecorded commands", async () => {
  const { service, notify } = setup();
  expect(await service.guard_dry_run({ command: "git status" })).toMatchObject({ decision: { action: "allow" }, events: [] });
  expect(await service.guard_dry_run({ command: warningCommand, recordAudit: false }))
    .toMatchObject({ decision: { action: "warn" }, events: [] });
  expect(notify).not.toHaveBeenCalled();
});

it("caps concurrent guard audit writes at 200 and clears with a signal", async () => {
  const { service, notify } = setup();
  await Promise.all(Array.from({ length: 203 }, (_, i) => service.guard_dry_run({ command: `${warningCommand} branch-${i}` })));
  const { events, summary } = await service.guard_get(null);
  expect(events.map(({ commandPreview }) => commandPreview))
    .toEqual(Array.from({ length: 200 }, (_, i) => `${warningCommand} branch-${i + 3}`));
  expect(summary).toMatchObject({ total: 200, warned: 200 });
  expect(await service.guard_clear_audit(null)).toEqual({ cleared: true });
  expect((await service.guard_get(null)).events).toEqual([]);
  expect(notify).toHaveBeenCalledTimes(204);
});

it.each(["account-pool-balanced", "example/account-pool-balanced", "account-pool"])("falls back to status.get for %s and reads provider models from the SDK", async (pluginId) => {
  const { bb, harness } = createFakePluginHost();
  const call = vi.fn((args: { pluginId: string; method: string }) => {
    if (args.pluginId !== pluginId || args.method !== "status.get") throw new Error("Unknown RPC");
    return { pools: [{ poolKey: "example", state: "green", usedPercent: 10, readyAccounts: 2 }], usageMap: { [mockModel.id]: 10 } };
  });
  harness.sdk.stub("plugins.list", () => ({ plugins: [{ id: pluginId, enabled: true, status: "running" }, null] }));
  harness.sdk.stub("plugins.callRpc", call);
  harness.sdk.stub("providers.models", ({ providerId }: { providerId?: string } = {}) => providerId
    ? { models: [{ id: "new-model", model: "new-model", displayName: "New model" }] }
    : { models: [], providers: [{ id: "sample", available: true }] });
  try {
    const { service } = setup(createBbRuntimeProbe(bb));
    expect(await service.get_overview(null)).toMatchObject({
      mode: "enhanced", poolCapacity: { available: true, usageMap: { [mockModel.id]: 10 } },
      modelsCount: DEFAULT_MODELS.length + 1,
    });
    expect(call.mock.calls.filter(([arg]) => arg.pluginId === pluginId).map(([arg]) => arg.method)).toEqual(["status", "status.get"]);
    expect((await service.team_get(null)).models.at(-1)).toMatchObject({ id: mockModel.id, label: "New model" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("uses the public BB command after a locked status.get and caches its result across refreshes", async () => {
  const { bb, harness } = createFakePluginHost();
  const command = "bb-test";
  const exec = vi.mocked(execFile);
  const pluginId = "account-pool";
  harness.sdk.stub("plugins.list", () => [{ id: pluginId, status: "running" }]);
  harness.sdk.stub("plugins.callRpc", ({ method }: { method: string }) => {
    if (method === "status.get") throw new Error("Pool management is locked.");
    throw new Error("Unknown RPC");
  });
  vi.stubEnv("BB_CLI", command);
  exec.mockClear();
  exec.mockImplementationOnce((_file, _args, _options, callback) => {
    queueMicrotask(() => callback?.(null, '{"providers":{"codex":{"readyCount":2,"minUsedPercent":0}}}', ""));
    return {} as ReturnType<typeof execFile>;
  });
  exec.mockImplementationOnce((_file, _args, _options, callback) => {
    queueMicrotask(() => callback?.(null, "invalid JSON", ""));
    return {} as ReturnType<typeof execFile>;
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    const { service } = setup(createBbRuntimeProbe(bb));
    const [overview, guard] = await Promise.all([service.get_overview(null), service.guard_get(null)]);
    expect(rpcContract.get_overview.output.parse(overview)).toMatchObject({
      integrations: expect.arrayContaining([expect.objectContaining({ detectedPluginId: pluginId })]),
      poolCapacity: { source: pluginId, available: true, usageMap: { codex: 0 } },
    });
    expect(rpcContract.guard_get.output.parse(guard).poolCapacity).toEqual(overview.poolCapacity);
    expect(exec).toHaveBeenCalledExactlyOnceWith(command, ["pool", "status", "--summary"], { timeout: 5000 }, expect.any(Function));

    now.mockReturnValue(30_000);
    expect((await service.get_overview(null)).poolCapacity.available).toBe(false);
    expect(exec).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    vi.unstubAllEnvs();
    await harness.lifecycle.dispose();
  }
});

it("tolerates a bind-gated SDK and accepts direct plugin lists", async () => {
  const gated = {
    get sdk() { throw new Error("SDK not bound"); },
  } as unknown as Parameters<typeof plugin>[0];
  expect(await setup(createBbRuntimeProbe(gated)).service.get_overview(null)).toMatchObject({
    mode: "standalone", modelsCount: DEFAULT_MODELS.length,
  });
  const { bb, harness } = createFakePluginHost();
  harness.sdk.stub("plugins.list", () => [{ id: "firstmate-crew", enabled: true }]);
  await expect(createBbRuntimeProbe(bb).listPlugins()).resolves.toEqual([{ id: "firstmate-crew", enabled: true }]);
  await harness.lifecycle.dispose();
});

it("registers 14 RPCs and one CLI with the SDK, honors defaults and broadcasts mutations", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { defaultLocale: "pt", defaultGuardMode: "enforce" } });
  const registerCli = vi.spyOn(bb.cli, "register");
  const onDispose = vi.spyOn(bb, "onDispose");
  await plugin(bb);
  try {
    expect(registerCli).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "harness" }));
    expect(harness.registrations.rpcMethods).toEqual(Object.keys(rpcContract));
    expect(harness.registrations.rpcMethods).toHaveLength(14);
    expect(harness.registrations.settingsDescriptors).toEqual({
      defaultLocale: { type: "string", label: "Default language (en or pt)", default: "en" },
    });
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(await harness.callRpc("get_overview", null)).toMatchObject({ locale: "pt", guardMode: "advisory" });
    await expect(harness.callRpc("team_set_override", { role: "firstMate", modelId: DEFAULT_MODELS[0].id })).rejects.toThrow();
    await expect(harness.callRpc("guard_update_config", { mode: "enforce" })).rejects.toThrow("Explicit confirmation");
    expect(await harness.callRpc("set_locale", { locale: "en" })).toEqual({ locale: "en" });
    expect(harness.realtimeSignals).toEqual([{ channel: HARNESS_CHANGED_CHANNEL, payload: { topic: "locale" } }]);
    expect(await harness.runCli(["guard", "check", warningCommand])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("warn") });
    expect(await harness.callRpc("guard_get", null)).toMatchObject({ events: [{ source: "cli" }] });
  } finally {
    await harness.lifecycle.dispose();
  }
});

function cliFixture() {
  const { service } = setup({ listPlugins: async () => [], listProviderModels: async () => [mockModel] });
  const files = new Map([
    ["/workspace/plan.yml", plan],
    ["/workspace/invalid.yml", plan.replace("src/core.ts", "'src/*'")],
    ["/bundled/package.json", '{"version":"1.2.3"}'],
    ["/bundled/skills/example/SKILL.md", "---\nname: example\ndescription: >\n  Example packaged skill\n---\nContents\n"],
  ]);
  const io = {
    async readFile(path: string, encoding: "utf8") {
      expect(encoding).toBe("utf8");
      const value = files.get(path);
      if (value === undefined) throw Object.assign(new Error("Missing test file"), { code: "ENOENT" });
      return value;
    },
    async readdir(path: string) {
      expect(path).toBe("/bundled/skills");
      return ["README.md", "example"];
    },
  };
  const run = (args: string[], json = false) =>
    runHarnessCli([...args, ...(json ? ["--json"] : [])], { service, fs: io, cwd: "/workspace", pluginDir: "/bundled" });
  return { run, service };
}

it.each([
  { args: [], text: "Usage:", fields: { help: expect.stringContaining("bb harness doctor") } },
  { args: ["help"], text: "bb harness plan validate", fields: { help: expect.stringContaining("bb harness skills list") } },
  { args: ["--help"], text: "bb harness plan assign", fields: { help: expect.stringContaining("bb harness guard check") } },
  { args: ["status"], text: "Mode: standalone", fields: { mode: "standalone", guardMode: "advisory" } },
  { args: ["triage", suspendedRequest], text: "Shadow triage: suspended (T3)", fields: { record: { variant: "suspended", mode: "shadow" } } },
  { args: ["plan", "validate", "plan.yml"], text: "Plan is valid.", fields: { ok: true, validation: { valid: true } } },
  { args: ["plan", "assign", "plan.yml", "--wave", "1", "--profile", "quality"], text: "Wave 1 (quality)", fields: { ok: true, result: { wave: 1, profile: "quality" } } },
  { args: ["templates"], text: "Active template: balanced", fields: { activeTemplateId: "balanced", templates: expect.arrayContaining([expect.objectContaining({ id: "solo-fast" })]) } },
  { args: ["guard", "status"], text: "Audit: 0 total", fields: { config: { mode: "advisory" }, summary: { total: 0 } } },
  { args: ["guard", "mode", "advisory"], text: "Guard mode: advisory", fields: { config: { mode: "advisory" } } },
  { args: ["guard", "mode", "enforce", "--confirm"], text: "Guard mode: enforce", fields: { config: { mode: "enforce" } } },
  { args: ["guard", "check", warningCommand], text: "warn (advisory)", fields: { decision: { action: "warn" }, events: [{ source: "cli" }] } },
  { args: ["skills", "list"], text: "example: Example packaged skill", fields: { skills: [{ name: "example", description: "Example packaged skill\n" }] } },
  { args: ["doctor"], text: "Harness Workflow v1.2.3", fields: { version: "1.2.3", guardMode: "advisory", skillsCount: 1, discoveredModels: [mockModel] } },
])("runs CLI $args in text and JSON", async ({ args, text, fields }) => {
  const plain = await cliFixture().run(args);
  expect(plain).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(text) });
  const json = await cliFixture().run(args, true);
  expect(json.exitCode).toBe(0);
  expect(JSON.parse(json.stdout!)).toMatchObject(fields);
});

it.each([false, true])("requires CLI confirmation, rejects unknown commands and reports a block (json=%s)", async (json) => {
  const { run, service } = cliFixture();
  const denied = await run(["guard", "mode", "enforce"], json);
  expect(denied.exitCode).toBe(1);
  expect(json ? JSON.parse(denied.stderr!).error : denied.stderr).toMatch(/requires --confirm/);
  const unknown = await run(["unexpected"], json);
  expect(unknown.exitCode).toBe(1);
  expect(json ? JSON.parse(unknown.stderr!).error : unknown.stderr).toMatch(/Unknown command/);
  await run(["guard", "mode", "enforce", "--confirm"], json);
  const blocked = await run(["guard", "check", warningCommand], json);
  expect(blocked.exitCode).toBe(2);
  if (json) expect(JSON.parse(blocked.stdout!)).toMatchObject({ decision: { action: "block" } });
  else expect(blocked.stdout).toContain("block (enforce)");
  expect(await service.guard_get(null)).toMatchObject({ events: [{ source: "cli", action: "block" }] });
});

it("forwards strict validation and reports file and option errors", async () => {
  const { run } = cliFixture();
  const strict = await run(["plan", "validate", "invalid.yml", "--strict-owned-paths"], true);
  expect(strict.exitCode).toBe(1);
  expect(JSON.parse(strict.stdout!)).toMatchObject({ ok: true, validation: { valid: false } });
  expect(await run(["plan", "validate", "missing.yml"])).toMatchObject({ exitCode: 1, stderr: "Missing test file" });
  expect(await run(["plan", "assign", "plan.yml", "--wave", "0"])).toMatchObject({ exitCode: 1 });
  expect(await run(["status", "--confirm"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Unexpected option") });
});

it.each(["validate", "assign"])("checks file metadata before reading a plan to %s", async (verb) => {
  const { service } = setup();
  const readFile = vi.fn(async () => plan);
  const stat = vi.fn(async () => ({ size: 256_001, isFile: () => true }));
  const run = (file: string) => runHarnessCli(["plan", verb, file], { service, fs: { readFile, stat } });
  for (const path of [".env", "config/.env.production", "config/tls.pem", "tls.key", "id_rsa", "id_ed25519", "/etc/shadow", "/proc/self/environ"]) {
    expect(await run(path)).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/sensitive/i) });
  }
  expect(stat).not.toHaveBeenCalled();
  expect(await run("large.yml")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("256000 bytes") });
  stat.mockResolvedValueOnce({ size: 0, isFile: () => false });
  expect(await run("directory")).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("regular file") });
  expect(readFile).not.toHaveBeenCalled();
});

it("rejects a directory via the default stat with or without an injected reader", async () => {
  const { service } = setup();
  const readFile = vi.fn(async () => plan);
  for (const fs of [undefined, { readFile }]) {
    expect(await runHarnessCli(["plan", "validate", "tests"], { service, fs }))
      .toMatchObject({ exitCode: 1, stderr: expect.stringContaining("regular file") });
  }
  expect(readFile).not.toHaveBeenCalled();
});

it("validates a regular plan file through the default filesystem", async () => {
  const { service } = setup();
  expect(await runHarnessCli(["plan", "validate", "docs/HOW-IT-WORKS.md"], { service }))
    .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Plan is valid.") });
});

it("smokes the packaged skill and version through the default filesystem", async () => {
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const { service } = setup();
  const result = await runHarnessCli(["doctor", "--json"], { service });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({ version: pkg.version, skillsCount: expect.any(Number) });
  expect(JSON.parse(result.stdout!).skillsCount).toBeGreaterThan(0);
});

it("isolates empty team defaults across stores and preserves a partially stored template", async () => {
  const first = setup();
  const second = setup();
  await first.service.team_set_override({ role: "worker", modelId: DEFAULT_MODELS[0].id });
  expect((await second.service.team_get(null)).roleOverrides).toEqual({});
  await second.kv.set("harness:team", { activeTemplateId: "quality" });
  expect(await second.service.team_get(null)).toMatchObject({ activeTemplateId: "quality", roleOverrides: {} });
});

it("recovers the write queue after a failed KV mutation", async () => {
  const kv = memoryKv();
  const originalSet = kv.set;
  kv.set = vi.fn(originalSet).mockRejectedValueOnce(new Error("KV unavailable"));
  const notify = vi.fn();
  const service = createHarnessService({ store: createHarnessStore(kv, notify) });
  await expect(service.set_locale({ locale: "pt" })).rejects.toThrow("KV unavailable");
  expect(notify).not.toHaveBeenCalled();
  await expect(service.set_locale({ locale: "pt" })).resolves.toEqual({ locale: "pt" });
  expect(notify).toHaveBeenCalledExactlyOnceWith("locale");
});

it("round-trips all 14 RPC outputs through the SDK's validation and JSON boundary", async () => {
  const { bb, harness } = createFakePluginHost();
  await plugin(bb);
  try {
    const calls = [
      ["get_overview", null],
      ["set_locale", { locale: "pt" }],
      ["team_get", null],
      ["team_apply_template", { templateId: "quality" }],
      ["team_set_override", { role: "worker", modelId: DEFAULT_MODELS[0].id }],
      ["decisor_triage", { request: suspendedRequest }],
      ["decisor_list", null],
      ["decisor_clear", null],
      ["plan_validate", { content: plan }],
      ["plan_assign", { content: plan }],
      ["guard_get", null],
      ["guard_update_config", { mode: "enforce", confirmEnforce: true }],
      ["guard_dry_run", { command: warningCommand }],
      ["guard_clear_audit", null],
    ] as const;
    expect([...harness.registrations.rpcMethods].sort()).toEqual(calls.map(([name]) => name).sort());
    for (const [method, args] of calls) {
      const result = await harness.callRpc(method, args);
      expect(rpcContract[method].output.safeParse(result).success, method).toBe(true);
    }
    expect(await harness.runCli(["skills", "list", "--json"])).toMatchObject({
      exitCode: 0, stdout: expect.stringContaining('"skills"'),
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("reads provider models from providers.list when models is missing", async () => {
  const bb = {
    sdk: { providers: { list: async () => [{ id: "sample", models: [{ id: "new-model", displayName: "New model" }, null] }] } },
  } as unknown as Parameters<typeof plugin>[0];
  await expect(createBbRuntimeProbe(bb).listProviderModels?.()).resolves.toEqual([mockModel]);
});
