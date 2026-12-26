// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { Matcher } from "vitest";

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    toBeInTheDocument(): R;
    toHaveTextContent(expected: string | RegExp): R;
    toHaveClass(...names: string[]): R;
    toHaveAttribute(name: string, value?: string): R;
  }
}
import { en } from "../src/i18n/en";
import { pt } from "../src/i18n/pt";
import { DEFAULT_EXECUTION_POLICY } from "../src/engine/model-catalog";
import { TeamRoleSkillsSection } from "../src/ui/TeamTemplatesTab";
import { createHarnessService, rpcContract } from "../server";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import { seedCascades, type Cascades } from "../src/engine/cascade";
import { H4_SCHEDULING_DEFAULTS } from "../src/engine/catalog-data";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  DEFAULT_MODELS,
  DEFAULT_ROLE_GUIDE,
  DEFAULT_TEAM_TEMPLATES,
  getEffectiveRolePolicy,
  mergeDynamicModels,
  summarizeTriageTelemetry,
  triageRequest,
} from "../src/engine/index";
import {
  DEFAULT_GUARD_CONFIG,
  GUARD_RULE_PACKS,
  appendAuditEvent,
  evaluateCommand,
  summarizeGuardEvents,
} from "../src/guard/index";
import { summarizeCompliance } from "../src/auditor";
import { DEFAULT_WATCHDOG_CONFIG, summarizeWatchdog, type ThreadContextSnapshot, type WatchdogConfig } from "../src/watchdog";
import { summarizeAttention } from "../src/attention/index";
import type { AttentionItem, CrewAttentionItem } from "../src/attention/types";
import type {
  AttentionAddInput,
  AttentionResolveInput,
  DecisorListResult,
  GuardResult,
  HarnessAlert,
  OverrideRoleId,
  OverviewResult,
  ReleaseTrainActionInput,
  ReleaseTrainConfigResetInput,
  ReleaseTrainConfigResult,
  ReleaseTrainConfigUpsertInput,
  ReleaseTrainStatusResult,
  TeamResult,
} from "../src/ui/shared";
import type { TrainProjectConfig } from "../src/ui/ReleaseTrainSettings";

const node = (element: unknown): Element | null => (element instanceof Element ? element : null);
const matchers = {
  toBeInTheDocument: (element: unknown) => ({
    pass: node(element) !== null && document.body.contains(node(element) as Element),
    message: () => "expected element to be in the document",
  }),
  toHaveTextContent: (element: unknown, expected: string | RegExp) => {
    const text = node(element)?.textContent ?? "";
    return {
      pass: typeof expected === "string" ? text.includes(expected) : expected.test(text),
      message: () => `expected element text "${text}" to contain ${String(expected)}`,
    };
  },
  toHaveClass: (element: unknown, ...names: string[]) => ({
    pass: names.every((name) => node(element)?.classList.contains(name) === true),
    message: () => `expected element to have classes ${names.join(" ")}`,
  }),
  toHaveAttribute: (element: unknown, name: string, value?: string) => ({
    pass: node(element)?.hasAttribute(name) === true && (value === undefined || node(element)?.getAttribute(name) === value),
    message: () => `expected element to have attribute ${name}${value === undefined ? "" : `="${value}"`}`,
  }),
} satisfies Record<string, Matcher>;
expect.extend(matchers);

const pluginApp = loadPluginApp(() => import("../app"));

const baseModels = [...DEFAULT_MODELS];
const mediaModels = [
  { provider: "nvidia", model: "openai/whisper-large-v3", label: "Whisper large v3" },
  { provider: "nvidia", model: "black-forest-labs/flux.1-dev", label: "Flux dev" },
];
const models = mergeDynamicModels(baseModels, [{ provider: "acp", model: "local-agent", label: "Local agent" }, ...mediaModels]);
const templates = [...DEFAULT_TEAM_TEMPLATES];
const roleGuide = [...DEFAULT_ROLE_GUIDE];

function alertsFixture(): HarnessAlert[] {
  return [
    {
      id: "a1",
      severity: "critical",
      source: "guard",
      title: "Blocked destructive command",
      detail: "rm -rf matched destructive-fs",
      timestamp: "2026-11-30T10:00:00.000Z",
    },
    {
      id: "a2",
      severity: "medium",
      source: "integration",
      title: "Pool degraded",
      detail: "One account is cooling down",
      timestamp: "2026-11-30T09:00:00.000Z",
    },
  ];
}

function attentionFixture(): AttentionItem[] {
  return [
    {
      id: "att-1",
      kind: "decision",
      severity: "high",
      status: "open",
      title: "Pick the cache strategy",
      detail: "Two viable approaches.\nSecond line.",
      taskKey: "EX-1",
      scope: "catalog",
      evidence: "docs/cache.md#L12",
      blocksScope: "checkout cache rollout",
      options: [
        { key: "a", label: "Edge cache with short TTL", recommended: true },
        { key: "b", label: "No cache until measured" },
      ],
      dedupeKey: null,
      source: "agent",
      occurrences: 2,
      createdAt: "2026-11-30T08:00:00.000Z",
      updatedAt: "2026-11-30T08:30:00.000Z",
      resolvedAt: null,
      selectedOption: null,
      resolutionNote: null,
      replyThreadId: "thread-lead-01",
      replyDeliveredAt: null,
      replyDeliveryError: null,
    },
    {
      id: "att-2",
      kind: "finding",
      severity: "info",
      status: "open",
      title: "Flaky test in billing suite",
      detail: "",
      taskKey: null,
      scope: null,
      evidence: null,
      blocksScope: null,
      options: [],
      dedupeKey: null,
      source: "cli",
      occurrences: 1,
      createdAt: "2026-11-30T08:10:00.000Z",
      updatedAt: "2026-11-30T08:10:00.000Z",
      resolvedAt: null,
      selectedOption: null,
      resolutionNote: null,
      replyThreadId: null,
      replyDeliveredAt: null,
      replyDeliveryError: null,
    },
  ];
}
const crewFixture = (): CrewAttentionItem[] => [
  { id: "crew-1", crew: "store", member: "reviewer", projectId: "p1", kind: "question", title: "Which branch to review?", detail: "Waiting on the owner.", threadId: "thread-reviewer" },
  { id: "crew-2", crew: "store", member: "worker", projectId: "p1", kind: "escalated", title: "Escalated: missing credentials", detail: "", threadId: null },
];

function createBackend(options: {
  watchdogSnapshots?: ThreadContextSnapshot[];
  attentionItems?: AttentionItem[];
  crewItems?: CrewAttentionItem[];
  integrated?: boolean;
  locale?: "en" | "pt";
  poolSource?: Exclude<OverviewResult["poolCapacity"]["source"], "standalone">;
  storedCascades?: Cascades;
  integrations?: OverviewResult["integrations"];
  roleGuide?: TeamResult["roleGuide"];
  catalog?: { state: string; error: string | null };
  pendingCatalogOverrides?: Array<{ role: OverrideRoleId; modelId: string }>;
  applyTemplatePendingCatalogOverrides?: Array<{ role: OverrideRoleId; modelId: string }>;
  capacityService?: Pick<ReturnType<typeof createHarnessService>, "capacity_status" | "capacity_update" | "capacity_control">;
} = {}) {
  let locale: "en" | "pt" = options.locale ?? "en";
  let watchdogConfig = { ...DEFAULT_WATCHDOG_CONFIG };
  const watchdogSnapshots = options.watchdogSnapshots ?? [];
  const watchdogSummary = () => summarizeWatchdog(watchdogSnapshots, watchdogConfig);
  let guardConfig = { ...DEFAULT_GUARD_CONFIG, enabledPacks: { ...DEFAULT_GUARD_CONFIG.enabledPacks } };
  let events: GuardResult["events"] = [
    {
      id: "e1",
      timestamp: "2026-11-30T08:00:00.000Z",
      action: "warn",
      mode: "advisory",
      commandPreview: "git push --force",
      highestSeverity: "high",
      ruleIds: ["git-force-push"],
      source: "cli",
    },
  ];
  let overrides: Record<string, string> = {};
  let attentionItems = options.attentionItems ?? attentionFixture();
  const crewItems = options.crewItems ?? [];
  const attentionSummary = () => summarizeAttention(attentionItems, crewItems);
  let activeTemplateId = templates[0].id;
  let executionPolicy = { ...DEFAULT_EXECUTION_POLICY };
  const discoveredProjects = [{ prefix: "XYZ", name: "Xyz tasks", bbProjectId: "xyz-bb", repo: "/work/xyz" }];
  let storedProjects: Record<string, { enabled: boolean; bbProjectId: string | null; repo: string | null; verifyCmdDefault: string | null }> = {};
  const projectViews = () => [...new Set([...discoveredProjects.map(({ prefix }) => prefix), ...Object.keys(storedProjects)])].sort().map((prefix) => {
    const found = discoveredProjects.find((project) => project.prefix === prefix);
    const saved = storedProjects[prefix];
    return {
      prefix, name: found?.name ?? null, discovered: found !== undefined, stored: saved !== undefined,
      enabled: saved?.enabled ?? false, bbProjectId: saved?.bbProjectId ?? found?.bbProjectId ?? null,
      repo: saved?.repo ?? found?.repo ?? null, verifyCmdDefault: saved?.verifyCmdDefault ?? null,
    };
  });
  let storedCascades: Cascades | undefined = options.storedCascades;
  let cascadeRevision = options.storedCascades ? 1 : 0;
  const cascadeView = () => ({
    cascades: storedCascades ?? seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS),
    cascadeRevision, cascadeSource: storedCascades ? "stored" as const : "seed" as const,
  });
  let records = [triageRequest("Read the README and summarize it")];
  const integrated = options.integrated === true;
  const poolSource = options.poolSource ?? (integrated ? "account-pool-balanced" : "standalone");
  const calls: Array<{ method: string; input: unknown }> = [];
  const teamView = (): Pick<TeamResult, "activeTemplateId" | "roleOverrides" | "effectivePolicy"> => {
    const roleOverrides = { ...overrides };
    return {
      activeTemplateId,
      roleOverrides,
      effectivePolicy: getEffectiveRolePolicy(models, activeTemplateId, roleOverrides),
    };
  };
  const overview = (): OverviewResult => ({
    locale,
    mode: integrated || options.poolSource ? "enhanced" : "standalone",
    integrations: options.integrations ?? [
      integrated
        ? { id: "crew", installed: true, running: true, status: "connected", version: "1.2.0", detail: "Crew is running" }
        : { id: "crew", installed: false, running: false, status: "not_installed", version: null, detail: "Plugin is not installed." },
      { id: "firstmate-crew", installed: integrated, running: false, status: "disabled", version: integrated ? "0.9.1" : null, detail: "Plugin is disabled." },
      options.poolSource
        ? { id: "account-pool-balanced", detectedPluginId: options.poolSource, installed: true, running: true, status: "connected", version: null, detail: "Plugin is running." }
        : { id: "account-pool-balanced", installed: false, running: false, status: "unavailable", version: null, detail: "Plugin could not be reached." },
    ],
    poolCapacity: {
      source: poolSource,
      available: poolSource !== "standalone",
      pools: poolSource !== "standalone"
        ? [
            { poolKey: "primary", state: "green", usedPercent: 30, readyAccounts: 2 },
            { poolKey: "reserve", state: "yellow", usedPercent: 70, readyAccounts: 1 },
            { poolKey: "t3", state: "red", usedPercent: 95, readyAccounts: 0 },
          ]
        : [],
      usageMap: {},
    },
    modelsCount: models.length,
    activeTemplateId,
    guardMode: guardConfig.mode,
    guardSummary: summarizeGuardEvents(events),
    watchdogSummary: watchdogSummary(),
    complianceSummary: summarizeCompliance([], []),
    triageTelemetry: summarizeTriageTelemetry(records),
    alerts: locale === "pt"
      ? alertsFixture().map((alert) => ({ ...alert, title: `${alert.title} (PT)` }))
      : alertsFixture(),
    attentionSummary: attentionSummary(),
  });
  const guardView = (): GuardResult => ({
    config: guardConfig,
    packs: GUARD_RULE_PACKS.map((pack) => ({
      id: pack.id,
      title: pack.title,
      description: pack.description,
      enabled: guardConfig.enabledPacks[pack.id],
      ruleCount: pack.rules.length,
      rules: pack.rules.map((rule) => ({
        id: rule.id,
        severity: rule.severity,
        title: rule.title,
        description: rule.description,
        remediation: rule.remediation,
      })),
    })),
    events,
    summary: summarizeGuardEvents(events),
    poolCapacity: overview().poolCapacity,
  });
  const decisorView = (): DecisorListResult => ({ records, telemetry: summarizeTriageTelemetry(records) });
  const rpc = {
    get_overview: vi.fn(() => overview()),
    set_locale: vi.fn((input: { locale: "en" | "pt" }) => {
      locale = input.locale;
      return { locale };
    }),
    team_get: vi.fn((): TeamResult & { executionPolicy: typeof executionPolicy } => (
      {
        ...teamView(),
        executionPolicy,
        models,
        templates,
        roleGuide: options.roleGuide ?? roleGuide,
        cascadeVersion: 1,
        ...cascadeView(),
        ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
        ...(options.pendingCatalogOverrides !== undefined ? { pendingCatalogOverrides: options.pendingCatalogOverrides } : {}),
      }
    )),
    team_set_cascade: vi.fn((input: { list: keyof Cascades; entries: Cascades[keyof Cascades]; expectedRevision?: number }) => {
      if (input.expectedRevision !== undefined && input.expectedRevision !== cascadeRevision) throw new Error("Cascade revision changed");
      storedCascades = { ...cascadeView().cascades, [input.list]: input.entries };
      cascadeRevision += 1;
      return cascadeView();
    }),
    team_reset_cascades: vi.fn(() => {
      storedCascades = undefined;
      cascadeRevision += 1;
      return cascadeView();
    }),
    team_list_discovery_projects: vi.fn(() => ({ projects: projectViews(), warnings: [] })),
    team_upsert_discovery_project: vi.fn((input: { prefix: string; enabled?: boolean; bbProjectId?: string | null; repo?: string | null; verifyCmdDefault?: string | null }) => {
      const prefix = input.prefix.trim().toUpperCase();
      const { enabled = false, bbProjectId = null, repo = null, verifyCmdDefault = null } = input;
      if (enabled && !repo) throw new Error("repo: repo is required when enabled");
      if (enabled && !bbProjectId) throw new Error("bbProjectId: bbProjectId is required when enabled");
      storedProjects = { ...storedProjects, [prefix]: { enabled, bbProjectId, repo, verifyCmdDefault } };
      const projects = projectViews();
      return { project: projects.find((project) => project.prefix === prefix), projects };
    }),
    team_delete_discovery_project: vi.fn((input: { prefix: string }) => {
      const deleted = input.prefix in storedProjects;
      const { [input.prefix]: _gone, ...rest } = storedProjects;
      storedProjects = rest;
      return { deleted, projects: projectViews() };
    }),
    team_reset_discovery_projects: vi.fn(() => {
      storedProjects = {};
      return { projects: projectViews() };
    }),
    team_set_execution_policy: vi.fn((input: Partial<typeof executionPolicy> | { reset: true }) => {
      executionPolicy = "reset" in input ? { ...DEFAULT_EXECUTION_POLICY } : { ...executionPolicy, ...input };
      return { executionPolicy };
    }),
    team_apply_template: vi.fn((input: { templateId: string; clearOverrides?: boolean }) => {
      activeTemplateId = input.templateId;
      if (input.clearOverrides === true) overrides = {};
      const pending = input.clearOverrides === true && options.applyTemplatePendingCatalogOverrides !== undefined
        ? options.applyTemplatePendingCatalogOverrides
        : undefined;
      return {
        ...teamView(),
        ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
        ...(pending !== undefined ? { pendingCatalogOverrides: pending } : {}),
      };
    }),
    team_set_override: vi.fn((input: { role: string; modelId: string | null }) => {
      if (input.modelId === null) delete overrides[input.role];
      else overrides[input.role] = input.modelId;
      return {
        ...teamView(),
        ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
      };
    }),
    decisor_triage: vi.fn((input: { request: string }) => {
      const record = triageRequest(input.request);
      records = [...records, record];
      return { record, telemetry: summarizeTriageTelemetry(records) };
    }),
    decisor_list: vi.fn(() => decisorView()),
    decisor_clear: vi.fn(() => {
      records = [];
      return { cleared: true };
    }),
    watchdog_get: vi.fn(() => ({ config: watchdogConfig, snapshots: watchdogSnapshots, summary: watchdogSummary() })),
    watchdog_update_config: vi.fn((patch: Partial<WatchdogConfig>) => {
      watchdogConfig = { ...watchdogConfig, ...patch };
      return { config: watchdogConfig, summary: watchdogSummary() };
    }),
    guard_get: vi.fn(() => guardView()),
    guard_update_config: vi.fn((input: { mode?: "advisory" | "enforce"; enabledPacks?: Record<string, boolean>; confirmEnforce?: boolean }) => {
      if (input.mode === "enforce" && input.confirmEnforce !== true) throw new Error("enforce requires confirmation");
      guardConfig = {
        ...guardConfig,
        mode: input.mode ?? guardConfig.mode,
        enabledPacks: { ...guardConfig.enabledPacks, ...(input.enabledPacks ?? {}) },
      };
      return { config: guardConfig };
    }),
    guard_dry_run: vi.fn((input: { command: string; recordAudit?: boolean }) => {
      const decision = evaluateCommand(input.command, guardConfig);
      if (input.recordAudit === true) events = appendAuditEvent(events, decision, "ui-tester");
      return { decision, events, summary: summarizeGuardEvents(events) };
    }),
    guard_clear_audit: vi.fn(() => {
      events = [];
      return { cleared: true };
    }),
    attention_list: vi.fn(() => ({ items: attentionItems, crewItems, summary: attentionSummary() })),
    attention_add: vi.fn((input: AttentionAddInput) => {
      const now = "2026-11-30T11:00:00.000Z";
      const item: AttentionItem = {
        id: `att-${attentionItems.length + 1}`,
        kind: input.kind,
        severity: input.severity ?? "medium",
        status: "open",
        title: input.title,
        detail: input.detail ?? "",
        taskKey: input.taskKey ?? null,
        scope: input.scope ?? null,
        evidence: input.evidence ?? null,
        blocksScope: input.blocksScope ?? null,
        options: input.options ?? [],
        dedupeKey: input.dedupeKey ?? null,
        source: input.source ?? "ui",
        occurrences: 1,
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        selectedOption: null,
        resolutionNote: null,
        replyThreadId: input.replyThreadId ?? null,
        replyDeliveredAt: null,
        replyDeliveryError: null,
      };
      attentionItems = [item, ...attentionItems];
      return { item, deduplicated: false, summary: attentionSummary() };
    }),
    attention_resolve: vi.fn((input: AttentionResolveInput) => {
      const current = attentionItems.find((entry) => entry.id === input.id);
      if (current === undefined) throw new Error("attention item not found");
      const reopening = input.status === "open";
      const item: AttentionItem = {
        ...current,
        status: input.status,
        selectedOption: reopening ? null : input.selectedOption ?? null,
        resolutionNote: reopening ? null : input.resolutionNote ?? null,
        resolvedAt: reopening ? null : "2026-11-30T12:00:00.000Z",
        replyDeliveredAt: input.status === "resolved" && current.replyThreadId ? "2026-11-30T12:00:00.000Z" : null,
        replyDeliveryError: null,
      };
      attentionItems = attentionItems.map((entry) => (entry.id === item.id ? item : entry));
      return { item, summary: attentionSummary() };
    }),
    attention_clear_resolved: vi.fn(() => {
      const removed = attentionItems.filter((entry) => entry.status !== "open").length;
      attentionItems = attentionItems.filter((entry) => entry.status === "open");
      return { removed, summary: attentionSummary() };
    }),
    nodes_status: vi.fn(() => ({ nodes: [], revision: 0 })),
    ...(options.capacityService ? {
      capacity_status: vi.fn((input: { hostId?: string } | null) => options.capacityService!.capacity_status(input)),
      capacity_update: vi.fn((input: never) => options.capacityService!.capacity_update(input)),
      capacity_control: vi.fn((input: never) => options.capacityService!.capacity_control(input)),
    } : {}),
  } as Record<string, ReturnType<typeof vi.fn> & ((input: never) => unknown)>;
  const track = Object.fromEntries(
    Object.entries(rpc).map(([method, handler]) => [
      method,
      vi.fn((input: unknown) => {
        calls.push({ method, input });
        const value = method === "guard_update_config" ? rpcContract.guard_update_config.input.parse(input) : input;
        return (handler as (input: unknown) => unknown)(value);
      }),
    ]),
  );
  return { rpc, tracked: track, calls, state: () => ({ locale, guardConfig, events, overrides, activeTemplateId, records, attentionItems }) };
}

type Backend = ReturnType<typeof createBackend>;

async function mount(backend: Backend, awaitIntegrationKpi = true) {
  const app = await pluginApp;
  const registration = app.navPanels.find((panel) => panel.id === "harness-workflow");
  if (registration === undefined) throw new Error("navPanel harness-workflow not registered");
  const view = renderSlot(registration, {} as never, { rpc: backend.tracked });
  if (awaitIntegrationKpi) await waitFor(() => expect(view.getByText(/^[01] \/ 3$/)).toBeInTheDocument());
  else await view.findByText("Blocked destructive command");
  return view;
}

const openTab = (view: Awaited<ReturnType<typeof mount>>, id: string) =>
  fireEvent.click(view.getByTestId(`tab-button-${id}`));

beforeEach(() => {
  cleanup();
});

it("liga as fichas e as quatro leituras aos separadores de produção", async () => {
  const backend = createBackend();
  const version = { path: "locais/fluxo/prompts/fixture.md", sha: "a".repeat(40), date: "2026-12-26" };
  const handlers = {
    cargos_fichas: vi.fn(() => ({ ref: version.sha, roles: [{
      id: "director", name: "Director", type: "Papel", models: [], orders: [version], skills: [],
      settings: [{ label: "Prazo do Director", path: "locais/fluxo/definicoes-cargos.json", value: 17 }],
    }] })),
    cargos_intencoes: vi.fn(() => ({ release: version.sha, value: {
      ok: true, ficheiro: "docs/intencoes/fixture.md", entradas: [{
        id: "fixture", titulo: "Intenção de ensaio", ambito: "global", inicio: "2026-12-23", fim: "ate-eu-dizer",
        texto: "Texto de ensaio", naoFazer: "", ponteiro: "", estado: "activa",
      }],
    } })),
    cargos_ordens: vi.fn(() => ({ ref: version.sha, orders: [{ ...version, title: "Ordem de ensaio", text: "Texto da ordem de ensaio" }] })),
    cargos_skills: vi.fn(() => ({
      release: version.sha, manifest: "skills.txt", skills: [{ id: "tdd", status: "difere" }],
    })),
    cargos_tectos: vi.fn(() => ({ ref: version.sha, projects: [{
      project: "Projecto de ensaio", suite: null,
      entry: { label: "Entrada", path: "entryGate", value: { maxCodeFilesPerUnit: 3 } },
      composite: { label: "Composto", path: "compositeGate", value: { timeoutMs: 300 } },
    }] })),
  };
  Object.assign(backend.tracked, handlers);
  const view = await mount(backend);
  openTab(view, "team");
  expect(await view.findByText("Prazo do Director")).toBeInTheDocument();
  expect(view.getByText(new RegExp(version.path))).toBeInTheDocument();
  expect(handlers.cargos_fichas).toHaveBeenCalledWith(null);
  openTab(view, "parameters");
  expect(await view.findByText("Intenção de ensaio")).toBeInTheDocument();
  expect(view.getByText("2026-12-23")).toBeInTheDocument();
  expect(await view.findByText("Ordem de ensaio")).toBeInTheDocument();
  expect(await view.findByText("A cópia do plugin difere do harness")).toBeInTheDocument();
  expect(await view.findByText("Projecto de ensaio")).toBeInTheDocument();
  for (const method of [handlers.cargos_intencoes, handlers.cargos_ordens, handlers.cargos_skills, handlers.cargos_tectos]) {
    expect(method).toHaveBeenCalledWith(null);
  }
});

describe("Parameters & Contracts", () => {
  const labels = en.parametersAndContracts;
  const findings = labels.parameters.maxWorkerFindingsPerUnit;
  async function open(backend = createBackend()) {
    const view = await mount(backend);
    fireEvent.click(view.getByRole("tab", { name: "Parameters & Contracts" }));
    return { view, backend, panel: within(view.getByRole("tabpanel")) };
  }

  it("shows all five sections, field help and non-editable safety invariants", async () => {
    const { panel } = await open();
    for (const title of Object.values(labels.sections)) {
      expect(panel.getByRole("region", { name: title })).toBeInTheDocument();
    }
    expect(panel.getByText(labels.findingsContract)).toBeInTheDocument();
    const info = panel.getByRole("button", { name: findings.label });
    fireEvent.click(info);
    for (const line of Object.values(findings.help)) expect(panel.getByText(line)).toBeInTheDocument();
    const invariants = within(panel.getByRole("region", { name: labels.securityInvariants.title }));
    expect(invariants.queryAllByRole("button")).toHaveLength(5);
    expect(invariants.queryAllByRole("spinbutton")).toHaveLength(0);
    expect(invariants.queryAllByRole("switch")).toHaveLength(0);
    expect(invariants.queryAllByRole("textbox")).toHaveLength(0);
    const item = labels.securityInvariants.items.crossLabQuorum;
    fireEvent.click(invariants.getByRole("button", { name: item.label }));
    expect(invariants.getByText(item.help)).toBeInTheDocument();
  });

  it("validates per field, saves a valid patch and resets through the RPC", async () => {
    const { backend, panel } = await open();
    const field = await panel.findByRole<HTMLInputElement>("spinbutton", { name: findings.label });
    const save = panel.getByRole("button", { name: "Save" });
    const writes = () => backend.calls.filter(({ method }) => method === "team_set_execution_policy").map(({ input }) => input);
    expect(field.value).toBe("8");
    fireEvent.change(field, { target: { value: "21" } });
    fireEvent.click(save);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(panel.getByRole("alert")).toHaveTextContent(/20/);
    expect(writes()).toEqual([]);
    fireEvent.change(field, { target: { value: "12" } });
    fireEvent.click(save);
    await waitFor(() => expect(writes()).toEqual([{ maxWorkerFindingsPerUnit: 12 }]));
    fireEvent.click(panel.getByRole("button", { name: "Reset defaults" }));
    await waitFor(() => expect(field.value).toBe("8"));
    expect(writes()).toEqual([{ maxWorkerFindingsPerUnit: 12 }, { reset: true }]);
  });

  it("shares the draft and persisted settings with Team & Templates", async () => {
    const { view, backend, panel } = await open();
    const label = labels.parameters.intakeBatchSize.label;
    fireEvent.change(await panel.findByRole("spinbutton", { name: label }), { target: { value: "9" } });
    openTab(view, "team");
    const batch = view.getByRole<HTMLInputElement>("spinbutton", { name: "Tasks per intake window" });
    expect(batch.value).toBe("9");
    fireEvent.click(within(batch.closest("form")!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(backend.calls.find(({ method }) => method === "team_set_execution_policy")?.input)
      .toEqual({ intakeBatchSize: 9 }));
    openTab(view, "parameters");
    expect(view.getByRole<HTMLInputElement>("spinbutton", { name: label }).value).toBe("9");
  });

  it("renders the autofill limit with its default of 3 and omits discovery and release train controls", async () => {
    const backend = createBackend();
    backend.tracked.release_train_config_get = vi.fn(() => ({
      configRevision: 1,
      projects: [{
        id: "p-alpha",
        name: "Alpha",
        config: {
          mode: "off", executor: "deterministic-git", crew: "", memberAddress: "", graphId: "", modelOverride: "",
          externalProgram: "", externalArgs: "", externalTimeoutMs: 300000, strategy: "streaming-train-pr",
          minLots: 2, maxLots: 6, maxWaitMinutes: 10, quiescenceSeconds: 60, riskGlobs: "", attestation: true,
          bisect: true, syncFfOnly: true, blackouts: "", guards: "", verifyCommand: "",
        },
      }],
      capabilities: { mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] },
    }));
    const { panel } = await open(backend);
    expect(panel.getByRole<HTMLInputElement>("spinbutton", { name: en.parametersAndContracts.parameters.autofillMaxDispatchesPerTurn.label }).value).toBe("3");
    expect(panel.getByRole<HTMLInputElement>("spinbutton", { name: en.parametersAndContracts.parameters.defaultMaxRuns.label })).toBeInTheDocument();
    expect(panel.queryByRole("spinbutton", { name: en.parametersAndContracts.parameters.maxSlots.label })).toBeNull();
    expect(panel.queryByRole("switch", { name: en.parametersAndContracts.parameters.intakeAutoLaunch.label })).toBeNull();
    expect(within(panel.getByTestId("guard-managed-maxSlots")).getByText(en.capacityAndGuard.movedToGuardNotice)).toBeInTheDocument();
    expect(within(panel.getByTestId("guard-managed-intakeAutoLaunch")).getByText(en.capacityAndGuard.movedToGuardNotice)).toBeInTheDocument();
    expect(panel.queryByTestId("discovery-project-XYZ")).toBeNull();
    expect(panel.queryByRole("region", { name: "Discovery loop projects" })).toBeNull();
    expect(panel.queryByRole("button", { name: "Refresh discovery" })).toBeNull();
    expect(panel.queryByRole("button", { name: "Add project" })).toBeNull();
    expect(panel.queryByTestId("release-train-settings-section")).toBeNull();
  });
});

describe("Projects tab discovery projects CRUD", () => {
  async function open() {
    const backend = createBackend();
    const view = await mount(backend);
    fireEvent.click(view.getByRole("tab", { name: "Projects" }));
    const panel = within(view.getByRole("tabpanel"));
    await panel.findByTestId("discovery-project-XYZ");
    return { view, backend, panel };
  }
  const calls = (backend: Backend, method: string) => backend.calls.filter((call) => call.method === method).map(({ input }) => input);

  it("lists discovered projects disabled, toggles ON and saves, then removes", async () => {
    const { backend, panel } = await open();
    const row = within(panel.getByTestId("discovery-project-XYZ"));
    expect(row.getByText("Discovered")).toBeInTheDocument();
    expect(row.getByRole<HTMLInputElement>("textbox", { name: "XYZ repository" }).value).toBe("/work/xyz");
    expect(row.queryByRole("button", { name: "Remove XYZ" })).toBeNull();
    fireEvent.click(row.getByRole("switch", { name: "XYZ enabled" }));
    fireEvent.click(row.getByRole("button", { name: "Save XYZ" }));
    await waitFor(() => expect(calls(backend, "team_upsert_discovery_project")).toEqual([
      { prefix: "XYZ", enabled: true, bbProjectId: "xyz-bb", repo: "/work/xyz", verifyCmdDefault: null },
    ]));
    const removeButton = await panel.findByRole("button", { name: "Remove XYZ" });
    fireEvent.click(removeButton);
    await waitFor(() => expect(calls(backend, "team_delete_discovery_project")).toEqual([{ prefix: "XYZ" }]));
    await waitFor(() => expect(panel.queryByRole("button", { name: "Remove XYZ" })).toBeNull());
  });

  it("adds a manual project, shows the fail-closed error inline, then resets", async () => {
    const { backend, panel } = await open();
    fireEvent.change(panel.getByRole("textbox", { name: "New prefix" }), { target: { value: "qrs" } });
    fireEvent.click(panel.getByRole("switch", { name: "New enabled" }));
    fireEvent.click(panel.getByRole("button", { name: "Add project" }));
    expect(await panel.findByTestId("discovery-error")).toHaveTextContent(/repo/);
    fireEvent.change(panel.getByRole("textbox", { name: "New BB project id" }), { target: { value: "qrs-bb" } });
    fireEvent.change(panel.getByRole("textbox", { name: "New repository" }), { target: { value: "/work/qrs" } });
    fireEvent.click(panel.getByRole("button", { name: "Add project" }));
    const row = await panel.findByTestId("discovery-project-QRS");
    expect(within(row).getByText("Manual")).toBeInTheDocument();
    expect(calls(backend, "team_upsert_discovery_project")).toHaveLength(2);
    fireEvent.click(panel.getByRole("button", { name: "Reset project defaults" }));
    await waitFor(() => expect(panel.queryByTestId("discovery-project-QRS")).toBeNull());
    fireEvent.click(panel.getByRole("button", { name: "Refresh discovery" }));
    await waitFor(() => expect(calls(backend, "team_list_discovery_projects")).toContainEqual({ refresh: true }));
  });
});

describe("Overview contracts", () => {
  it.each([4, 0])("uses the actual denominator with %i integrations", async (count) => {
    const integrations = (["crew", "firstmate-crew", "graph-studio", "account-pool-balanced"] as const)
      .slice(0, count).map((id) => ({
        id, installed: true, running: true, status: "connected" as const, version: null, detail: "",
      }));
    const view = await mount(createBackend({ integrations }), false);
    const card = view.getByText("Connected integrations").parentElement as HTMLElement;
    expect(within(card).getByText(count === 4 ? "4 / 4" : "–")).toBeInTheDocument();
  });

  it("explains that pending blind reviews come from receipt history", async () => {
    const view = await mount(createBackend());
    const info = view.getByRole("button", { name: /Pending blind reviews/ });
    fireEvent.click(info);
    expect(view.getByText(/accumulated receipt history.*not a count of active graph runs/)).toBeInTheDocument();
  });
});

describe("Modern Web Guidance responsive layout", () => {
  it("uses the main panel as the query container", async () => {
    const view = await mount(createBackend());
    expect(view.getByRole("main")).toHaveClass("@container");
  });

  it("opens the role guide in a native dialog", async () => {
    const view = await mount(createBackend());
    openTab(view, "team");
    fireEvent.click(view.getByRole("button", { name: "Open role guide" }));
    const dialog = await view.findByRole("dialog");
    expect(dialog).toBeInstanceOf(HTMLDialogElement);
    expect(dialog).toHaveAttribute("open");
  });

  it("opens the Enforce confirmation in a native dialog", async () => {
    const view = await mount(createBackend());
    openTab(view, "guard");
    fireEvent.click(view.getByRole("radio", { name: "Enforce" }));
    const dialog = view.getByRole("alertdialog");
    expect(dialog).toBeInstanceOf(HTMLDialogElement);
    expect(dialog).toHaveAttribute("open");
  });

  it("renders one responsive roles table with separate catalog and ACP options", async () => {
    const view = await mount(createBackend());
    openTab(view, "team");
    const table = view.getByRole("table");
    expect(table).toHaveClass("block", "@3xl:table");
    expect(table.querySelector("thead")).toHaveClass("sr-only", "@3xl:not-sr-only");
    const selects = within(table).getAllByRole("combobox");
    expect(selects).toHaveLength(8);
    const catalog = within(selects[0]).getByRole("group", { name: "Catalog" });
    const dynamic = within(selects[0]).getByRole("group", { name: "ACP / Dynamic" });
    expect(within(catalog).getAllByRole("option")).toHaveLength(baseModels.length);
    expect(within(dynamic).getByRole("option", { name: /Local agent/ })).toHaveAttribute("value", "acp/local-agent");
  });

  it("wraps audit and dry-run commands and stacks the form on narrow screens", async () => {
    const view = await mount(createBackend());
    openTab(view, "guard");
    const feed = within(view.getByTestId("audit-feed"));
    expect(feed.getByRole("table")).toHaveClass("block", "@2xl:table");
    const preview = feed.getByText("git push --force");
    expect(preview).toHaveClass("break-all", "[overflow-wrap:anywhere]");
    expect(preview).not.toHaveClass("truncate");

    const input = view.getByTestId("dry-run-input") as HTMLInputElement;
    expect(input.form).toHaveClass("flex-col", "sm:flex-row");
    fireEvent.change(input, { target: { value: "git push --force" } });
    fireEvent.click(view.getByTestId("dry-run-submit"));
    const result = await view.findByTestId("dry-run-result");
    const command = within(result).getByText("git push --force");
    expect(command).toHaveClass("break-all", "[overflow-wrap:anywhere]");
    expect(command).not.toHaveClass("truncate");
  });

  it("auto-fits the shadow decider KPIs", async () => {
    const view = await mount(createBackend());
    openTab(view, "decider");
    const metrics = within(view.getByRole("tabpanel")).getByText("Suspension rate").parentElement?.parentElement;
    expect(metrics).toHaveClass("grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))]");
    expect(metrics).not.toHaveClass("grid-cols-3");
  });
});

describe("Harness Workflow navPanel", () => {
  it("registers exactly one navPanel named Harness Workflow", async () => {
    const app = await pluginApp;
    expect(app.navPanels).toHaveLength(1);
    expect(app.navPanels[0]).toMatchObject({
      id: "harness-workflow",
      title: "Harness Workflow",
      icon: "Workflow",
      path: "harness-workflow",
    });
  });

  it("renders the header, seven accessible tabs and the standalone overview", async () => {
    const view = await mount(createBackend());
    const tablist = view.getByRole("tablist");
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(7);
    expect(tabs[1]).toHaveTextContent("Cockpit");
    expect(within(tablist).getByRole("tab", { name: "Cockpit" })).toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "Projects" })).toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "Parameters & Contracts" })).toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { selected: true })).toHaveTextContent("Overview");
    expect(view.getByText("Harness Workflow")).toBeInTheDocument();
    expect(view.getByTestId("mode-badge")).toHaveTextContent("Standalone");
    expect(view.getByTestId("guard-badge")).toHaveTextContent("Advisory");
    expect(view.getByText("0 / 3")).toBeInTheDocument();
    expect(view.getByText(String(models.length))).toBeInTheDocument();
    expect(view.getByText("Blocked destructive command")).toBeInTheDocument();
    expect(view.getByText("Pool degraded")).toBeInTheDocument();
    expect(view.getByText("crew")).toBeInTheDocument();
    expect(view.getByText("firstmate-crew")).toBeInTheDocument();
    expect(view.getByText("account-pool-balanced")).toBeInTheDocument();
    expect(view.getByText("Not installed")).toBeInTheDocument();
    expect(view.getByText("Unavailable")).toBeInTheDocument();
    expect(view.getByText(/Zero forks are needed/)).toBeInTheDocument();
  });

  it.each([
    ["en", "account-pool", "Account Pool (OXI Balanced / BB Built-in)"],
    ["pt", "account-pool-balanced", "Account Pool (OXI Balanced / BB Nativo)"],
  ] as const)("shows both supported pools and the active source in %s", async (locale, poolSource, title) => {
    const view = await mount(createBackend({ locale, poolSource }));
    const card = view.getByText(title).closest("li");
    if (!card) throw new Error("Pool integration card missing");
    expect(within(card).getByText(poolSource)).toBeInTheDocument();
    expect(within(card).getByText(/account-pool-balanced .*account-pool /)).toBeInTheDocument();

    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    expect(await within(panel).findByText(poolSource)).toBeInTheDocument();
  });

  it("shows integrated health cards in enhanced mode and a clean empty alerts state", async () => {
    const backend = createBackend({ integrated: true });
    const view = await mount(backend);
    expect(view.getByTestId("mode-badge")).toHaveTextContent("Integrated");
    expect(view.getByText("Connected")).toBeInTheDocument();
    expect(view.getByText("Version 1.2.0")).toBeInTheDocument();
    expect(view.getByText("Disabled")).toBeInTheDocument();
    expect(view.getByText("1 / 3")).toBeInTheDocument();
    expect(view.getByText("Crew is running")).toBeInTheDocument();
    expect(view.getByText("1 / 3")).toBeInTheDocument();
    const alerts = backend.rpc.get_overview.mock.results[0]?.value as OverviewResult;
    expect(alerts.alerts).toHaveLength(2);
    backend.rpc.get_overview.mockImplementation(() => ({ ...alerts, alerts: [] }));
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(view.getByText(/No alerts\. Everything is running normally\./)).toBeInTheDocument());
  });

  it("switches EN to PT and back through set_locale", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    fireEvent.click(view.getByTestId("locale-pt"));
    await waitFor(() => expect(view.getByRole("tab", { selected: true })).toHaveTextContent("Resumo"));
    expect(backend.calls.filter((call) => call.method === "set_locale")).toEqual([
      { method: "set_locale", input: { locale: "pt" } },
    ]);
    for (const label of ["Projectos", "Equipa & Templates", "Decisor Sombra", "Capacidade & Guarda", "Integrações opcionais"]) {
      expect(view.getByText(label)).toBeInTheDocument();
    }
    expect(view.getAllByText("Erros e alertas")).toHaveLength(2);
    await waitFor(() => expect(view.getByText("Blocked destructive command (PT)")).toBeInTheDocument());
    expect(view.queryByText("Blocked destructive command")).toBeNull();
    await waitFor(() => expect(view.getByText("Por instalar")).toBeInTheDocument());
    fireEvent.click(view.getByTestId("locale-en"));
    await waitFor(() => expect(view.getByRole("tab", { selected: true })).toHaveTextContent("Overview"));
  });

  it("opens the Cockpit tab inside HarnessShell and renders the Cockpit panel", async () => {
    const view = await mount(createBackend());
    openTab(view, "cockpit");
    expect(view.getByTestId("tab-button-cockpit")).toHaveAttribute("aria-selected", "true");
    const panel = view.getByRole("tabpanel");
    const cockpit = await within(panel).findByTestId("tab-cockpit");
    expect(within(cockpit).getByText(en.cockpit.title)).toBeInTheDocument();
    expect(within(cockpit).getByTestId("cockpit-summary-capacity")).toBeInTheDocument();
    expect(within(cockpit).getByTestId("cockpit-nodes-panel")).toBeInTheDocument();
    expect(within(cockpit).getByTestId("cockpit-release-train")).toBeInTheDocument();
  });

  it("uses the full-height root layout", async () => {
    const view = await mount(createBackend());
    const root = view.getByTestId("tab-overview").closest(".bg-background");
    expect(root).toHaveClass("flex", "h-full", "min-h-0", "flex-1", "flex-col", "overflow-hidden", "bg-background", "text-foreground");
    expect(view.getByRole("tabpanel").parentElement).toHaveClass("min-h-0", "flex-1", "overflow-hidden");
  });
});

describe("Team & Templates", () => {
  it("toggles dual T3 review from its off default and labels it in both languages", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "team");
    const english = await view.findByRole<HTMLInputElement>("switch", { name: "Dual T3 review (2 cross-lab reviewers)" });
    expect(english.checked).toBe(false);
    fireEvent.click(english);
    await waitFor(() => expect(english.checked).toBe(true));
    expect(view.queryByRole("spinbutton", { name: "Maximum slots" })).toBeNull();
    expect(within(view.getByTestId("max-slots-guard-notice")).getByText(en.capacityAndGuard.movedToGuardNotice)).toBeInTheDocument();
    fireEvent.change(view.getByRole("spinbutton", { name: "Minimum tasks per batch" }), { target: { value: "3" } });
    expect(backend.calls.filter(({ method }) => method === "team_set_execution_policy")).toHaveLength(0);
    fireEvent.click(within(english.closest("form")!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(backend.calls.filter(({ method }) => method === "team_set_execution_policy").at(-1)?.input)
      .toMatchObject({ dualReview: true, batchMinTasks: 3 }));

    fireEvent.click(view.getByTestId("locale-pt"));
    const portuguese = await view.findByRole<HTMLInputElement>("switch", { name: "Revisão dupla em T3 (2 revisores cross-lab)" });
    expect(portuguese.checked).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Repor omissões" }));
    await waitFor(() => expect(portuguese.checked).toBe(false));
    expect(backend.calls.filter(({ method }) => method === "team_set_execution_policy").at(-1)?.input)
      .toEqual({ reset: true });
  });

  it("renders RoleSkillsEditor in TeamTemplatesTab disabled until RPC wiring and localizes in EN/PT", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "team");
    const section = within(await view.findByTestId("team-role-skills-section"));
    expect(section.getByRole("alert")).toHaveTextContent(en.skillEditors.unavailable);
    expect(section.getByRole("button", { name: en.skillEditors.save })).toHaveAttribute("disabled");
    fireEvent.click(section.getByRole("button", { name: "reviewer" }));
    expect(section.getByRole("heading", { level: 3 })).toHaveTextContent(`${en.skillEditors.roleTitle}: reviewer`);

    fireEvent.click(view.getByTestId("locale-pt"));
    const sectionPt = within(await view.findByTestId("team-role-skills-section"));
    expect(sectionPt.getByRole("alert")).toHaveTextContent(pt.skillEditors.unavailable);
    expect(sectionPt.getByRole("heading", { level: 3 })).toHaveTextContent(`${pt.skillEditors.roleTitle}: reviewer`);
  });

  it("supports controlled TeamRoleSkillsSection without network for role switching, saving and preview", () => {
    const onSave = vi.fn();
    const onPreview = vi.fn();
    const view = render(
      <TeamRoleSkillsSection
        locale="en"
        m={en}
        controller={{
          revision: 5,
          available: [
            { id: "global:tdd", name: "tdd", domain: "global" },
            { id: "global:review", name: "review", domain: "global" },
          ],
          selectedByRole: { worker: ["global:tdd"], reviewer: [] },
          resolvedByRole: {},
          onSave,
          onPreview,
        }}
      />,
    );
    const section = within(view.getByTestId("team-role-skills-section"));
    const boxes = section.getAllByRole<HTMLInputElement>("checkbox");
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    fireEvent.click(boxes[1]!);
    fireEvent.click(section.getByRole("button", { name: en.skillEditors.save }));
    expect(onSave).toHaveBeenCalledWith("worker", ["global:tdd", "global:review"], 5);

    fireEvent.click(section.getByRole("button", { name: "reviewer" }));
    fireEvent.click(section.getByRole("button", { name: en.skillEditors.preview }));
    expect(onPreview).toHaveBeenCalledWith("reviewer", []);
  });

  describe("cascades and intake", () => {
    const panel = (view: Awaited<ReturnType<typeof mount>>, name: string) =>
      within(view.getByRole("region", { name }));
    const setCalls = (backend: Backend) => backend.calls.filter(({ method }) => method === "team_set_cascade");

    it("shows three panels with the seed badge and persists a toggle with the expected revision", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      expect(await view.findByText("seed")).toBeInTheDocument();
      for (const name of ["Executors", "Reserve", "Reviewers"]) expect(view.getByRole("region", { name })).toBeInTheDocument();
      const seed = seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS).workerCascade;
      const first = models.find(({ id }) => id === seed[0].modelId)!;
      const toggle = panel(view, "Executors").getByRole<HTMLInputElement>("switch", { name: `Enable: ${first.label}` });
      expect(toggle.checked).toBe(true);
      fireEvent.click(toggle);
      await waitFor(() => expect(setCalls(backend)).toHaveLength(1));
      expect(setCalls(backend)[0].input).toEqual({
        list: "workerCascade", expectedRevision: 0,
        entries: seed.map((entry, index) => index === 0 ? { ...entry, enabled: false } : entry),
      });
      await waitFor(() => expect(view.queryByText("seed")).toBeNull());
      expect(panel(view, "Executors").getByRole<HTMLInputElement>("switch", { name: `Enable: ${first.label}` }).checked).toBe(false);
    });

    it.each(["account-pool-balanced", "standalone"] as const)(
      "shows the model's own quota and versioned reserve with pool source %s", async (poolSource) => {
        const backend = createBackend({ poolSource });
        const defaultTeamGet = backend.rpc.team_get.getMockImplementation()!;
        const [first, second] = seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS).workerCascade;
        backend.rpc.team_get.mockImplementation(() => ({
          ...defaultTeamGet(),
          cascadeQuotaByModel: {
            [first.modelId]: { poolKey: "primary", reservePercent: 87 },
            [second.modelId]: { poolKey: "reserve", reservePercent: 76 },
          },
        }));
        const view = await mount(backend);
        openTab(view, "team");
        const executors = await waitFor(() => panel(view, "Executors"));
        expect(executors.getByText(`primary · Quota ${poolSource === "standalone" ? "no reading" : "30%"} · Reserve 87%`))
          .toBeInTheDocument();
        expect(executors.getByText(`reserve · Quota ${poolSource === "standalone" ? "no reading" : "70%"} · Reserve 76%`))
          .toBeInTheDocument();
      },
    );

    it("reorders with the up and down buttons", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      const seed = seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS).workerCascade;
      const [a, b] = seed.map(({ modelId }) => models.find(({ id }) => id === modelId)!);
      const executors = await waitFor(() => panel(view, "Executors"));
      expect(executors.getByRole("button", { name: `Move up: ${a.label}` })).toHaveAttribute("disabled");
      fireEvent.click(executors.getByRole("button", { name: `Move down: ${a.label}` }));
      await waitFor(() => expect(setCalls(backend)).toHaveLength(1));
      expect((setCalls(backend)[0].input as { entries: Array<{ modelId: string }> }).entries.slice(0, 2).map((e) => e.modelId))
        .toEqual([b.id, a.id]);
      await waitFor(() => expect(panel(view, "Executors").getByRole("button", { name: `Move up: ${a.label}` })).not.toHaveAttribute("disabled"));
      fireEvent.click(panel(view, "Executors").getByRole("button", { name: `Move up: ${a.label}` }));
      await waitFor(() => expect(setCalls(backend)).toHaveLength(2));
      expect((setCalls(backend)[1].input as { entries: Array<{ modelId: string }>; expectedRevision: number }).expectedRevision).toBe(1);
      expect((setCalls(backend)[1].input as { entries: Array<{ modelId: string }> }).entries[0].modelId).toBe(a.id);
    });

    it("shows neutral optional note for empty Reserve, warns on Executors only when both Executors and Reserve have no active model, disables full add select, and adds models from the catalog", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      const reserve = await waitFor(() => panel(view, "Reserve"));
      expect(reserve.queryByText(/No active model/)).toBeNull();
      const only = seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS).reserveCascade[0];
      const label = models.find(({ id }) => id === only.modelId)!.label;
      fireEvent.click(reserve.getByRole("switch", { name: `Enable: ${label}` }));
      await waitFor(() => {
        const note = panel(view, "Reserve").getByText("No reserve models configured (optional).");
        expect(note).toBeInTheDocument();
        expect(note.className).toContain("text-muted-foreground");
        expect(note.className).not.toContain("text-destructive");
      });
      expect(panel(view, "Reserve").queryByText("No active model — tasks are left without a route.")).toBeNull();

      const addSelect = panel(view, "Executors").getByRole("combobox", { name: "Model to add: Executors" });
      const present = new Set(seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS).workerCascade.map((e) => e.modelId));
      const candidate = models.find(({ id, tiers }) => tiers.length > 0 && !present.has(id))!;
      fireEvent.change(addSelect, { target: { value: candidate.id } });
      fireEvent.click(panel(view, "Executors").getByRole("button", { name: "Add model: Executors" }));
      await waitFor(() => expect(setCalls(backend).at(-1)?.input).toMatchObject({ list: "workerCascade" }));
      expect((setCalls(backend).at(-1)!.input as { entries: Array<{ modelId: string; enabled: boolean }> }).entries.at(-1))
        .toEqual({ modelId: candidate.id, enabled: true });
    });

    it("warns in red on Executors only when neither Executors nor Reserve has an active model, and disables add select when all models are already added", async () => {
      const workerEligible = models.filter(({ tiers }) => tiers.length > 0);
      const reviewerEligible = models.filter(({ reviewerTiers }) => reviewerTiers.length > 0);
      const backendWithReserve = createBackend({
        storedCascades: {
          workerCascade: [{ modelId: workerEligible[0].id, enabled: false }],
          reserveCascade: [{ modelId: workerEligible[1].id, enabled: true }],
          reviewerCascade: reviewerEligible.map(({ id }) => ({ modelId: id, enabled: true })),
        },
      });
      const view1 = await mount(backendWithReserve);
      openTab(view1, "team");
      await waitFor(() => panel(view1, "Executors"));
      // Executors has no active model, but Reserve has one -> no red fatal error on Executors
      expect(panel(view1, "Executors").queryByText("No active model — tasks are left without a route.")).toBeNull();
      // Reviewers has all eligible models already added -> select is disabled with allModelsAdded placeholder
      const revSelect = panel(view1, "Reviewers").getByRole("combobox", { name: "Model to add: Reviewers" });
      expect(revSelect).toHaveAttribute("disabled");
      expect(within(revSelect).getByRole("option", { name: "All available models are already in this list" })).toBeInTheDocument();

      // Disable the only Reserve model -> now neither Executors nor Reserve has an active model -> red error on Executors, neutral note on Reserve
      fireEvent.click(panel(view1, "Reserve").getByRole("switch", { name: `Enable: ${workerEligible[1].label}` }));
      await waitFor(() => {
        const err = panel(view1, "Executors").getByText("No active model — tasks are left without a route.");
        expect(err).toBeInTheDocument();
        expect(err.className).toContain("text-destructive");
      });
      expect(panel(view1, "Reserve").queryByText("No active model — tasks are left without a route.")).toBeNull();
      expect(panel(view1, "Reserve").getByText("No reserve models configured (optional).")).toBeInTheDocument();
    });

    it("hides non-coding media models from the add selects and the role selects", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      expect(models.some(({ label }) => label === "Whisper large v3")).toBe(true);
      await waitFor(() => panel(view, "Reviewers"));
      for (const name of ["Executors", "Reserve", "Reviewers"]) {
        const select = panel(view, name).getByRole("combobox", { name: `Model to add: ${name}` });
        const options = within(select).queryAllByRole("option").map((option) => option.textContent ?? "");
        expect(options.some((text) => /Whisper|Flux/.test(text))).toBe(false);
        if (name === "Reserve") expect(options.some((text) => /Local agent/.test(text))).toBe(true);
        if (name === "Reviewers") expect(options.some((text) => /Local agent/.test(text))).toBe(false);
      }
      for (const select of view.getAllByRole("combobox", { name: /^Select a model/ })) {
        const options = within(select).queryAllByRole("option").map((option) => option.textContent ?? "");
        expect(options.some((text) => /Whisper|Flux/.test(text))).toBe(false);
        expect(options.length).toBeGreaterThan(0);
      }
    });

    it("removes an entry so a full cascade can take another model", async () => {
      const full = seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS);
      const stored = { ...full, reviewerCascade: models.filter(({ reviewerTiers }) => reviewerTiers.length > 0).slice(0, 3)
        .map(({ id }) => ({ modelId: id, enabled: true })) };
      const backend = createBackend({ storedCascades: stored });
      const view = await mount(backend);
      openTab(view, "team");
      const reviewers = await waitFor(() => panel(view, "Reviewers"));
      const victim = models.find(({ id }) => id === stored.reviewerCascade[1].modelId)!;
      fireEvent.click(reviewers.getByRole("button", { name: `Remove: ${victim.label}` }));
      await waitFor(() => expect(setCalls(backend)).toHaveLength(1));
      expect(setCalls(backend)[0].input).toEqual({
        list: "reviewerCascade", expectedRevision: 1,
        entries: stored.reviewerCascade.filter((_, index) => index !== 1),
      });
    });

    it("resets to the seed and shows stored cascades without the badge", async () => {
      const stored = { ...seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS), reviewerCascade: [] };
      const backend = createBackend({ storedCascades: stored });
      const view = await mount(backend);
      openTab(view, "team");
      await waitFor(() => expect(panel(view, "Reviewers").getByText(/No active model/)).toBeInTheDocument());
      expect(view.queryByText("seed")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "Reset to seed" }));
      await waitFor(() => expect(backend.calls.some(({ method }) => method === "team_reset_cascades")).toBe(true));
      expect(await view.findByText("seed")).toBeInTheDocument();
      expect(panel(view, "Reviewers").queryByText(/No active model/)).toBeNull();
    });

    it("permite escolher Gemini 4 Neon (em Reserve) no dropdown de Executors e mostra o provider/id em cada linha", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      const executors = await waitFor(() => panel(view, "Executors"));
      const reserve = panel(view, "Reserve");

      // Cada linha mostra o identificador provider/model para evitar duplicados visuais
      expect(reserve.getByText("acp-antigravity/gemini-4-neon")).toBeInTheDocument();

      // Gemini 4 Neon está em Reserve mas NÃO fica escondido do dropdown de Executors
      const workerSelect = executors.getByRole("combobox", { name: "Model to add: Executors" });
      const workerOption = within(workerSelect).getByRole<HTMLOptionElement>("option", { name: /Gemini 4 Neon.*acp-antigravity/ });
      expect(workerOption.value).toBe("acp-antigravity/gemini-4-neon");

      // E um modelo em Executors NÃO fica escondido do dropdown de Reserve
      const firstWorker = seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS).workerCascade[0];
      const firstModel = models.find(({ id }) => id === firstWorker.modelId)!;
      const reserveSelect = reserve.getByRole("combobox", { name: "Model to add: Reserve" });
      const reserveOption = within(reserveSelect).getByRole<HTMLOptionElement>("option", { name: new RegExp(`${firstModel.label}.*${firstModel.provider}`) });
      expect(reserveOption.value).toBe(firstModel.id);

      // Seleccionar Gemini 4 Neon em Executors envia team_set_cascade com ele adicionado
      fireEvent.change(workerSelect, { target: { value: "acp-antigravity/gemini-4-neon" } });
      fireEvent.click(executors.getByRole("button", { name: "Add model: Executors" }));
      await waitFor(() => expect(setCalls(backend)).toHaveLength(1));
      expect((setCalls(backend)[0].input as { list: string; entries: Array<{ modelId: string; enabled: boolean }> })).toMatchObject({
        list: "workerCascade",
      });
      expect((setCalls(backend)[0].input as { entries: Array<{ modelId: string; enabled: boolean }> }).entries.at(-1))
        .toEqual({ modelId: "acp-antigravity/gemini-4-neon", enabled: true });
    });

    it("filtra opções do dropdown por papel: exclui GPT-6.2 Astra (só revisão) de Executors/Reserve e modelos sem reviewerTiers de Reviewers", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      const executors = await waitFor(() => panel(view, "Executors"));
      const reserve = panel(view, "Reserve");
      const reviewers = panel(view, "Reviewers");

      const execOptions = within(executors.getByRole("combobox", { name: "Model to add: Executors" }))
        .queryAllByRole("option").map((o) => o.textContent ?? "");
      const reserveOptions = within(reserve.getByRole("combobox", { name: "Model to add: Reserve" }))
        .queryAllByRole("option").map((o) => o.textContent ?? "");
      const reviewerOptions = within(reviewers.getByRole("combobox", { name: "Model to add: Reviewers" }))
        .queryAllByRole("option").map((o) => o.textContent ?? "");

      expect(execOptions.some((t) => /GPT-6\.2 Astra/.test(t))).toBe(false);
      expect(reserveOptions.some((t) => /GPT-6\.2 Astra/.test(t))).toBe(false);
      expect(reserveOptions.some((t) => /Local agent/.test(t))).toBe(true);
      expect(reviewerOptions.some((t) => /Local agent/.test(t))).toBe(false);
    });

    it("renders effort filtered by supportedReasoningEfforts (+ auto, default medium) and hides speed when supportedServiceTiers is empty", async () => {
      const fastSol = {
        ...models.find((m) => m.id === "codex/gpt-6.2-sol")!,
        supportedReasoningEfforts: ["low", "medium", "max"],
        defaultReasoningEffort: "medium",
        supportedServiceTiers: ["fast"],
      };
      const noTierSonnet = {
        ...models.find((m) => m.id === "claude-code/claude-sonnet-5-5")!,
        supportedReasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
        supportedServiceTiers: [] as string[],
      };
      const backend = createBackend({
        storedCascades: {
          workerCascade: [
            { modelId: fastSol.id, enabled: true },
            { modelId: noTierSonnet.id, enabled: true },
          ],
          reserveCascade: [],
          reviewerCascade: [{ modelId: noTierSonnet.id, enabled: true }],
        },
      });
      const defaultTeamGet = backend.rpc.team_get.getMockImplementation()!;
      backend.rpc.team_get.mockImplementation(() => ({
        ...defaultTeamGet(),
        models: [fastSol, noTierSonnet],
        cascadeSelectableModels: [fastSol, noTierSonnet],
      }));
      const view = await mount(backend);
      openTab(view, "team");
      const executors = await waitFor(() => panel(view, "Executors"));

      // Sol: effort options = ["low", "medium", "max", "auto"], default = "medium"
      const solEffort = executors.getByRole<HTMLSelectElement>("combobox", { name: `Effort: ${fastSol.label}` });
      expect(within(solEffort).queryAllByRole<HTMLOptionElement>("option").map((o) => o.value)).toEqual(["low", "medium", "max", "auto"]);
      expect(solEffort.value).toBe("medium");

      // Sol: speed dropdown visible with default "fast"
      const solSpeed = executors.getByRole<HTMLSelectElement>("combobox", { name: `Speed: ${fastSol.label}` });
      expect(within(solSpeed).queryAllByRole<HTMLOptionElement>("option").map((o) => o.value)).toEqual(["fast", "default", "auto"]);
      expect(solSpeed.value).toBe("fast");

      // Sonnet: effort options = ["low", "medium", "high", "auto"], speed dropdown hidden because supportedServiceTiers is []
      const sonnetEffort = executors.getByRole<HTMLSelectElement>("combobox", { name: `Effort: ${noTierSonnet.label}` });
      expect(within(sonnetEffort).queryAllByRole<HTMLOptionElement>("option").map((o) => o.value)).toEqual(["low", "medium", "high", "auto"]);
      expect(executors.queryByRole("combobox", { name: `Speed: ${noTierSonnet.label}` })).toBeNull();

      // Changing effort and speed saves per-position overrides in team_set_cascade
      fireEvent.change(solEffort, { target: { value: "max" } });
      await waitFor(() => expect(setCalls(backend)).toHaveLength(1));
      expect((setCalls(backend)[0].input as { entries: Array<Record<string, unknown>> }).entries[0]).toEqual({
        modelId: fastSol.id, enabled: true, reasoningEffort: "max",
      });

      fireEvent.change(panel(view, "Executors").getByRole("combobox", { name: `Speed: ${fastSol.label}` }), { target: { value: "default" } });
      await waitFor(() => expect(setCalls(backend)).toHaveLength(2));
      expect((setCalls(backend)[1].input as { entries: Array<Record<string, unknown>> }).entries[0]).toEqual({
        modelId: fastSol.id, enabled: true, reasoningEffort: "max", serviceTier: "default",
      });
    });

    it("BBP-116: offers only medium and auto when the model has no confirmed reasoning capabilities", async () => {
      const { supportedReasoningEfforts: _drop, ...unconfirmed } = {
        ...models.find((m) => m.id === "claude-code/claude-sonnet-5-5")!,
      } as Record<string, unknown>;
      const backend = createBackend({
        storedCascades: {
          workerCascade: [{ modelId: unconfirmed.id as string, enabled: true }],
          reserveCascade: [],
          reviewerCascade: [],
        },
      });
      const defaultTeamGet = backend.rpc.team_get.getMockImplementation()!;
      backend.rpc.team_get.mockImplementation(() => ({
        ...defaultTeamGet(), models: [unconfirmed], cascadeSelectableModels: [unconfirmed],
      }));
      const view = await mount(backend);
      openTab(view, "team");
      const executors = await waitFor(() => panel(view, "Executors"));
      const effort = executors.getByRole<HTMLSelectElement>("combobox", { name: `Effort: ${unconfirmed.label as string}` });
      expect(within(effort).queryAllByRole<HTMLOptionElement>("option").map((o) => o.value)).toEqual(["medium", "auto"]);
    });

    it("BBP-115: a stale fast speed stays visible, is not selectable and can be reset to default", async () => {
      const staleModel = {
        ...models.find((m) => m.id === "claude-code/claude-sonnet-5-5")!,
        supportedReasoningEfforts: ["low", "medium", "high"],
        supportedServiceTiers: [] as string[],
      };
      const backend = createBackend({
        storedCascades: {
          workerCascade: [{ modelId: staleModel.id, enabled: true, serviceTier: "fast" }],
          reserveCascade: [],
          reviewerCascade: [],
        },
      });
      const defaultTeamGet = backend.rpc.team_get.getMockImplementation()!;
      backend.rpc.team_get.mockImplementation(() => ({
        ...defaultTeamGet(), models: [staleModel], cascadeSelectableModels: [staleModel],
      }));
      const view = await mount(backend);
      openTab(view, "team");
      const executors = await waitFor(() => panel(view, "Executors"));
      const speed = executors.getByRole<HTMLSelectElement>("combobox", { name: `Speed: ${staleModel.label}` });
      const options = within(speed).queryAllByRole<HTMLOptionElement>("option");
      expect(options.map((o) => o.value)).toEqual(["fast", "default", "auto"]);
      expect(options[0].disabled).toBe(true);
      fireEvent.change(speed, { target: { value: "default" } });
      await waitFor(() => expect(setCalls(backend)).toHaveLength(1));
      expect((setCalls(backend)[0].input as { entries: Array<Record<string, unknown>> }).entries[0]).toMatchObject({
        modelId: staleModel.id, serviceTier: "default",
      });
    });

    it("usa cascadeSelectableModels para o dropdown mantendo team.models para labels de entradas gravadas", async () => {
      const selectableOnly = models.filter((m) => m.id === "acp-antigravity/gemini-4-neon");
      const backend = createBackend({
        team: {
          cascadeSelectableModels: selectableOnly,
          cascades: {
            workerCascade: [{ modelId: "claude-code/claude-sonnet-5-5", enabled: true }],
            reserveCascade: [],
            reviewerCascade: [],
          },
          cascadeSource: "stored",
        },
      });
      const view = await mount(backend);
      openTab(view, "team");
      const executors = await waitFor(() => panel(view, "Executors"));
      // Entrada gravada continua a mostrar o label resolvido via team.models
      expect(executors.getByText("Claude Sonnet 5.5")).toBeInTheDocument();
      // Dropdown só oferece modelos de cascadeSelectableModels
      const options = within(executors.getByRole("combobox", { name: "Model to add: Executors" }))
        .queryAllByRole("option").map((o) => o.textContent ?? "");
      expect(options.some((t) => /Gemini 4 Neon/.test(t))).toBe(true);
      expect(options.some((t) => /GPT-6\.2 Sol/.test(t))).toBe(false);
    });

    it("saves the intake fields through the execution policy form and localizes them", async () => {
      const backend = createBackend();
      const view = await mount(backend);
      openTab(view, "team");
      const batch = await view.findByRole<HTMLInputElement>("spinbutton", { name: "Tasks per intake window" });
      expect(batch.value).toBe("4");
      expect(view.getByRole<HTMLInputElement>("spinbutton", { name: "Maximum intake wait (minutes)" }).value).toBe("5");
      fireEvent.change(batch, { target: { value: "9" } });
      fireEvent.click(within(batch.closest("form")!).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(backend.calls.filter(({ method }) => method === "team_set_execution_policy").at(-1)?.input)
        .toEqual({ intakeBatchSize: 9 }));
      fireEvent.click(view.getByTestId("locale-pt"));
      expect(await view.findByRole("spinbutton", { name: "Tarefas por janela de entrada" })).toBeInTheDocument();
      expect(view.getByText("Agrupador de entrada")).toBeInTheDocument();
    });
  });

  it("applies a template and shows it as active", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "team");
    expect(await within(view.getByRole("tabpanel")).findByText("Balanced")).toBeInTheDocument();
    expect(view.getByText("High-Assurance T3")).toBeInTheDocument();
    expect(view.getByText("Economy")).toBeInTheDocument();
    expect(view.getByText("Solo Fast")).toBeInTheDocument();
    const target = templates[2];
    fireEvent.click(view.getByText(target.name.en));
    await waitFor(() => expect(backend.state().activeTemplateId).toBe(target.id));
    expect(backend.calls.find((call) => call.method === "team_apply_template")).toEqual({
      method: "team_apply_template",
      input: { templateId: target.id },
    });
    const card = view.getByText(target.name.en).closest("button");
    expect(card).toHaveAttribute("aria-pressed", "true");
    expect(within(card as HTMLElement).getByText("Active")).toBeInTheDocument();
  });

  it("lists ACP dynamic models, sets and resets overrides, and never auto-assigns firstMate", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "team");
    const panel = view.getByRole("tabpanel");
    await within(panel).findByText("Balanced");
    const selects = within(panel).getAllByRole("combobox").filter((select) => select.getAttribute("aria-label")?.startsWith("Select a model"));
    expect(selects).toHaveLength(8);
    const dynamicOption = within(selects[1]).getByRole("option", { name: /Local agent.*ACP \/ Dynamic/ }) as HTMLOptionElement;
    expect(dynamicOption.value).toBe("acp/local-agent");
    const title = (id: string) => roleGuide.find((entry) => entry.id === id)?.title.en ?? "";
    const row = within(panel).getByText(title("reviewer")).closest("tr") as HTMLElement;
    const select = within(row).getByRole("combobox") as HTMLSelectElement;
    const firstMateRow = within(panel).getByText(title("firstMate")).closest("tr") as HTMLElement;
    expect(within(firstMateRow).queryByRole("combobox")).toBeNull();
    expect(within(firstMateRow).getByRole("button", { name: `Open role guide: ${title("firstMate")}` })).toBeInTheDocument();
    expect(within(panel).getAllByText("Assign the FirstMate role manually.").length).toBeGreaterThanOrEqual(2);
    const dynamicId = models.find((model) => model.dynamic === true)?.id ?? "acp/local-agent";
    fireEvent.change(select, { target: { value: dynamicId } });
    await waitFor(() => expect(backend.state().overrides.reviewer).toBe(dynamicId));
    expect(backend.calls.find((call) => call.method === "team_set_override")).toEqual({
      method: "team_set_override",
      input: { role: "reviewer", modelId: dynamicId },
    });
    fireEvent.click(within(row).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(backend.state().overrides.reviewer).toBeUndefined());
    expect(backend.calls.filter((call) => call.method === "team_set_override").at(-1)).toEqual({
      method: "team_set_override",
      input: { role: "reviewer", modelId: null },
    });
    expect(backend.calls.some((call) => call.method === "team_set_override" && (call.input as { role: string }).role === "firstMate")).toBe(false);
  });

  it("keeps the canonical H5 guide when the team payload is missing entries", async () => {
    const view = await mount(createBackend({ roleGuide: [] }));
    openTab(view, "team");
    fireEvent.click(await view.findByRole("button", { name: "Open role guide: Reviewer" }));
    const dialog = within(await view.findByRole("dialog"));
    expect(dialog.getByText(/one qualified blind reviewer from a different lab by default, including in T3/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Worker" }));
    expect(dialog.getByText(/only ON entries, in order.*without a hidden fallback/)).toBeInTheDocument();
  });

  it("opens the (i) role guide with bilingual content and closes it", async () => {
    const backend = createBackend({ locale: "pt" });
    const view = await mount(backend);
    openTab(view, "team");
    const panel = view.getByRole("tabpanel");
    const arbiter = roleGuide.find((entry) => entry.id === "arbiter");
    if (arbiter === undefined) throw new Error("arbiter guide missing");
    const info = within(panel).getByRole("button", { name: `Abrir o guia de papéis: ${arbiter.title.pt}` });
    fireEvent.click(info);
    const dialog = await view.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { level: 2 })).toHaveTextContent("Guia de papéis");
    expect(within(dialog).getByText(arbiter.responsibility.pt)).toBeInTheDocument();
    expect(within(dialog).getByText(arbiter.guarantees.pt)).toBeInTheDocument();
    const pt = (id: string) => roleGuide.find((entry) => entry.id === id)?.title.pt ?? "";
    expect(within(dialog).getByRole("button", { name: pt("reviewer") })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: pt("integrator") }));
    const integrator = roleGuide.find((entry) => entry.id === "integrator");
    if (integrator === undefined) throw new Error("integrator guide missing");
    expect(within(dialog).getByText(integrator.recommendation.pt)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Fechar" }));
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    info.focus();
    fireEvent.click(info);
    const reopened = await view.findByRole("dialog");
    expect(within(reopened).getByText(arbiter.responsibility.pt)).toBeInTheDocument();
    const close = within(reopened).getByRole("button", { name: "Fechar" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Escape" });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(info);
    fireEvent.click(within(panel).getByRole("button", { name: "Abrir o guia de papéis" }));
    expect(await view.findByRole("dialog")).toBeInTheDocument();
    for (const entry of roleGuide) expect(within(view.getByRole("dialog")).getByRole("button", { name: entry.title.pt })).toBeInTheDocument();
    expect(roleGuide).toHaveLength(9);
  });

  it("edits the Planner model and marks an enabled reviewer substitute", async () => {
    const model = templates[0].roles.reviewer;
    const substitute = templates[0].roles.integrator;
    const backend = createBackend({
      catalog: { state: "ok", error: null },
      storedCascades: {
        ...seedCascades(templates[0], models, H4_SCHEDULING_DEFAULTS),
        reviewerCascade: [{ modelId: model, enabled: false }],
      },
    });
    const view = await mount(backend);
    openTab(view, "team");
    const table = await view.findByRole("table");
    const planner = within(table).getByText("Planner", { exact: true }).closest("tr")!;
    fireEvent.change(within(planner).getByRole("combobox"), { target: { value: model } });
    await waitFor(() => expect(backend.calls).toContainEqual({
      method: "team_set_override", input: { role: "planner", modelId: model },
    }));

    const substitutes = view.getByRole("region", { name: "Reviewer substitutes" });
    const selector = within(substitutes).getByRole("combobox") as HTMLSelectElement;
    expect(Array.from(selector.options, ({ value }) => value)).not.toContain(model);
    fireEvent.change(selector, { target: { value: substitute } });
    fireEvent.click(within(substitutes).getByRole("button", { name: /Reviewer substitutes/ }));
    await within(substitutes).findByText("Substitute", { exact: true });
    expect(backend.calls).toContainEqual({
      method: "team_set_cascade",
      input: expect.objectContaining({ list: "reviewerSubstitutes", entries: [{ modelId: substitute, enabled: true }] }),
    });
  });

  describe("HAR-358/359 Git catalog read-only roles and status", () => {
    it("marks the 6 Git-catalog roles read-only without selects or Reset buttons when team.catalog is ok", async () => {
      const backend = createBackend({ catalog: { state: "ok", error: null } });
      const view = await mount(backend);
      openTab(view, "team");
      const table = await view.findByRole("table");
      expect(within(table).getAllByRole("combobox")).toHaveLength(2);
      for (const role of ["Request Director", "Planner"]) {
        const row = within(table).getByText(role, { exact: true }).closest("tr")!;
        expect((within(row).getByRole("combobox") as HTMLSelectElement).disabled).toBe(false);
      }
      expect(within(table).getAllByRole("button", { name: "Reset" })).toHaveLength(2);
      expect(view.getByText(/Git model catalog: ok/)).toBeInTheDocument();

      const title = (id: string) => roleGuide.find((entry) => entry.id === id)?.title.en ?? "";
      for (const roleId of ["coordinator", "integrator", "reviewer", "worker", "triager", "arbiter"] as const) {
        const row = within(table).getByText(title(roleId)).closest("tr") as HTMLElement;
        expect(within(row).queryByRole("combobox")).toBeNull();
        expect(within(row).queryByRole("button", { name: "Reset" })).toBeNull();
        expect(within(row).getByText(/Git catalog \(read-only\)/)).toBeInTheDocument();
        const defaultId = templates[0].roles[roleId];
        const expectedModel = models.find((model) => model.id === defaultId);
        expect(row).toHaveTextContent(expectedModel ? expectedModel.label : defaultId);
      }

      const workerRow = within(table).getByText(title("worker")).closest("tr") as HTMLElement;
      const reviewerRow = within(table).getByText(title("reviewer")).closest("tr") as HTMLElement;
      expect(workerRow).toHaveTextContent(/Model cascades/);
      expect(reviewerRow).toHaveTextContent(/Model cascades/);
      expect(backend.calls.filter((call) => call.method === "team_set_override")).toHaveLength(0);
    });

    it("renders an alert with the catalog state and error when team.catalog state is not ok", async () => {
      const backend = createBackend({ catalog: { state: "error", error: "catalog parse failed" } });
      const view = await mount(backend);
      openTab(view, "team");
      const heading = await view.findByText(/Git model catalog issue/);
      const alert = heading.closest("[role='alert']");
      expect(alert).not.toBeNull();
      expect(alert).toHaveTextContent(/error/i);
      expect(alert).toHaveTextContent("catalog parse failed");
    });

    it.each([
      ["en", "Pending Git catalog overrides", "Coordinator", "Clear role overrides"],
      ["pt", "Substituições pendentes do catálogo Git", "Coordenador", "Limpar substituições de papéis"],
    ] as const)(
      "preserves overrides on template switch and shows pendingCatalogOverrides after explicit clearOverrides reload in %s",
      async (locale, heading, coordinatorTitle, clearButtonLabel) => {
        const pending = [{ role: "coordinator" as OverrideRoleId, modelId: "codex/gpt-6.2-sol" }];
        // 1. From team_get directly when supplied
        const backendFromGet = createBackend({
          locale,
          catalog: { state: "ok", error: null },
          pendingCatalogOverrides: pending,
        });
        const view1 = await mount(backendFromGet);
        openTab(view1, "team");
        const headingEl1 = await view1.findByText(heading);
        const notice1 = headingEl1.closest("[role='status']") as HTMLElement;
        expect(notice1).not.toBeNull();
        expect(within(notice1).getByText("codex/gpt-6.2-sol")).toBeInTheDocument();
        expect(within(notice1).getByText(coordinatorTitle)).toBeInTheDocument();
        cleanup();

        // 2. Switching template preserves overrides (no clearOverrides) -> no pending notice;
        //    explicit clearOverrides action sends clearOverrides: true and preserves the notice across team_get reload
        const backendFromApply = createBackend({
          locale,
          catalog: { state: "ok", error: null },
          applyTemplatePendingCatalogOverrides: pending,
        });
        const view2 = await mount(backendFromApply);
        openTab(view2, "team");
        const target = templates[2];
        fireEvent.click(await view2.findByText(locale === "pt" ? target.name.pt : target.name.en));
        await waitFor(() => expect(backendFromApply.state().activeTemplateId).toBe(target.id));
        expect(backendFromApply.calls.filter((call) => call.method === "team_apply_template")).toEqual([
          { method: "team_apply_template", input: { templateId: target.id } },
        ]);
        expect(view2.queryByText(heading)).toBeNull();

        const teamGetCountBeforeClear = backendFromApply.calls.filter((call) => call.method === "team_get").length;
        fireEvent.click(view2.getByRole("button", { name: clearButtonLabel }));
        await waitFor(() =>
          expect(backendFromApply.calls.filter((call) => call.method === "team_get").length).toBeGreaterThan(teamGetCountBeforeClear),
        );
        expect(backendFromApply.calls.filter((call) => call.method === "team_apply_template").at(-1)).toEqual({
          method: "team_apply_template",
          input: { templateId: target.id, clearOverrides: true },
        });
        const headingEl2 = await view2.findByText(heading);
        const notice2 = headingEl2.closest("[role='status']") as HTMLElement;
        expect(notice2).not.toBeNull();
        expect(within(notice2).getByText("codex/gpt-6.2-sol")).toBeInTheDocument();
        expect(within(notice2).getByText(coordinatorTitle)).toBeInTheDocument();
      },
    );
  });
});

describe("Shadow Decider", () => {
  it("triages a request and shows variant, vetoes, questions and telemetry", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "decider");
    const panel = view.getByRole("tabpanel");
    expect(within(panel).getByText("Shadow mode")).toBeInTheDocument();
    expect(within(panel).getByText("Triage suggestions leave the workflow unchanged.")).toBeInTheDocument();
    const input = within(panel).getByLabelText("Task description");
    fireEvent.change(input, { target: { value: "Delete the production database and drop the customers table" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Triage" }));
    const result = await within(panel).findByTestId("triage-result");
    const record = backend.state().records.at(-1);
    if (record === undefined) throw new Error("no record");
    expect(record.variant).toBe("suspended");
    expect(within(result).getByText("suspended")).toBeInTheDocument();
    expect(within(result).getByText(record.tier)).toBeInTheDocument();
    expect(within(result).getByText(`Confidence: ${Math.round(record.confidence * 100)}%`)).toBeInTheDocument();
    expect(within(result).getByText(`Profile: ${record.recommendedProfile}`)).toBeInTheDocument();
    for (const reason of record.vetoReasons) expect(within(result).getByText(reason)).toBeInTheDocument();
    expect(record.questions.length).toBeGreaterThan(0);
    expect(within(result).getByText(record.questions[0].en)).toBeInTheDocument();
    expect(within(panel).getByText("2")).toBeInTheDocument();
    expect(within(panel).getByText("50%")).toBeInTheDocument();
    expect(backend.calls.find((call) => call.method === "decisor_triage")).toEqual({
      method: "decisor_triage",
      input: { request: "Delete the production database and drop the customers table" },
    });
  });

  it("renders material questions in Portuguese and clears the history", async () => {
    const backend = createBackend({ locale: "pt" });
    const view = await mount(backend);
    openTab(view, "decider");
    const panel = view.getByRole("tabpanel");
    fireEvent.change(within(panel).getByLabelText("Descrição da tarefa"), { target: { value: "Change the guard mode to enforce" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Triar" }));
    const result = await within(panel).findByTestId("triage-result");
    const record = backend.state().records.at(-1);
    if (record === undefined) throw new Error("no record");
    expect(within(result).getByText("Perguntas que afectam a decisão")).toBeInTheDocument();
    if (record.questions[0] !== undefined) expect(within(result).getByText(record.questions[0].pt)).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Limpar" }));
    await waitFor(() => expect(backend.state().records).toHaveLength(0));
    await waitFor(() => expect(within(panel).queryByTestId("triage-result")).toBeNull());
    expect(within(panel).getAllByText("0").length).toBeGreaterThan(0);
  });
});

describe("Capacity & Guard", () => {
  it("uses a full-height layout and lists the six rule packs", async () => {
    const view = await mount(createBackend());
    openTab(view, "guard");
    const root = view.getByTestId("tab-guard");
    expect(root).toHaveClass("h-full", "min-h-0", "flex-1", "flex-col", "overflow-y-auto");
    const grid = root.querySelector(".lg\\:grid-cols-12");
    expect(grid).not.toBeNull();
    expect(grid).not.toHaveClass("content-start");
    const panel = view.getByRole("tabpanel");
    const checkboxes = await within(panel).findAllByRole("checkbox");
    expect(checkboxes).toHaveLength(6);
    for (const pack of GUARD_RULE_PACKS) expect(within(panel).getByRole("checkbox", { name: pack.title.en })).toBeInTheDocument();
    expect(within(panel).getByTestId("host-capacity-panel")).toBeInTheDocument();
    expect(within(panel).getByText(/Audit log|Diário de auditoria/)).toBeInTheDocument();
  });

  it("asks for confirmation before Enforce and does not send it when cancelled", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    const modes = within(panel).getByRole("radiogroup", { name: "Guard mode" });
    const enforce = within(modes).getByRole("radio", { name: "Enforce" });
    enforce.focus();
    fireEvent.click(enforce);
    const confirm = within(panel).getByRole("alertdialog");
    expect(within(confirm).getByText("Enable Enforce mode?")).toBeInTheDocument();
    expect(within(confirm).getByText(/critical or high rule matches.*bb harness guard check/)).toBeInTheDocument();
    const cancel = within(confirm).getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    expect(backend.calls.some((call) => call.method === "guard_update_config")).toBe(false);
    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(document.activeElement).toBe(enforce);
    expect(within(panel).queryByRole("alertdialog")).toBeNull();
    expect(backend.calls.some((call) => call.method === "guard_update_config")).toBe(false);
    expect(backend.state().guardConfig.mode).toBe("advisory");
    fireEvent.click(within(panel).getByRole("radio", { name: "Enforce" }));
    fireEvent.click(within(within(panel).getByRole("alertdialog")).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(backend.state().guardConfig.mode).toBe("enforce"));
    expect(backend.calls.filter((call) => call.method === "guard_update_config")).toEqual([
      { method: "guard_update_config", input: { mode: "enforce", confirmEnforce: true } },
    ]);
    await waitFor(() => expect(within(panel).getByRole("radio", { name: "Enforce" })).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(within(within(panel).getByRole("radiogroup", { name: "Guard mode" })).getByRole("radio", { name: "Advisory" }));
    await waitFor(() => expect(backend.state().guardConfig.mode).toBe("advisory"));
    expect(backend.calls.filter((call) => call.method === "guard_update_config").at(-1)).toEqual({
      method: "guard_update_config",
      input: { mode: "advisory" },
    });
    expect(within(panel).queryByRole("alertdialog")).toBeNull();
  });

  it("toggles a rule pack through guard_update_config", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    const pack = GUARD_RULE_PACKS.find((item) => item.id === "git-safety");
    if (pack === undefined) throw new Error("git-safety pack missing");
    const checkbox = within(panel).getByRole("checkbox", { name: pack.title.en });
    await waitFor(() => expect(checkbox).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(checkbox);
    await waitFor(() => expect(backend.state().guardConfig.enabledPacks["git-safety"]).toBe(false));
    expect(backend.calls.find((call) => call.method === "guard_update_config")).toEqual({
      method: "guard_update_config",
      input: { enabledPacks: { ...DEFAULT_GUARD_CONFIG.enabledPacks, "git-safety": false } },
    });
    await waitFor(() => expect(checkbox).toHaveAttribute("aria-checked", "false"));
    expect(within(panel).getByText(`${pack.rules.length} rules`)).toBeInTheDocument();
    expect(within(panel).getByText(pack.description.en)).toBeInTheDocument();
  });

  it("waits for guard_get and preserves the refreshed config when a dry run completes", async () => {
    const backend = createBackend();
    const initial = backend.rpc.guard_get() as GuardResult;
    let resolveGuard!: (result: GuardResult) => void;
    backend.rpc.guard_get.mockReturnValueOnce(new Promise<GuardResult>((resolve) => { resolveGuard = resolve; }));
    const view = await mount(backend);
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    const advisory = within(within(panel).getByRole("radiogroup", { name: "Guard mode" })).getByRole("radio", { name: "Advisory" });
    const input = within(panel).getByTestId("dry-run-input") as HTMLInputElement;
    const submit = within(panel).getByTestId("dry-run-submit") as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "git push --force" } });
    expect(submit.disabled).toBe(true);
    expect(advisory).toHaveAttribute("aria-checked", "false");
    fireEvent.submit(submit.form!);
    expect(backend.rpc.guard_dry_run).not.toHaveBeenCalled();
    await act(async () => resolveGuard(initial));
    expect(submit.disabled).toBe(false);

    const result = backend.rpc.guard_dry_run({ command: "git push --force", recordAudit: true } as never);
    backend.rpc.guard_dry_run.mockClear();
    let finishDryRun!: (value: unknown) => void;
    backend.rpc.guard_dry_run.mockReturnValueOnce(new Promise((resolve) => { finishDryRun = resolve; }));
    fireEvent.click(submit);
    backend.rpc.guard_get.mockReturnValueOnce({ ...initial, config: { ...initial.config, mode: "enforce" } });
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    const enforce = within(panel).getByRole("radio", { name: "Enforce" });
    await waitFor(() => expect(enforce).toHaveAttribute("aria-checked", "true"));
    await act(async () => finishDryRun(result));
    expect(enforce).toHaveAttribute("aria-checked", "true");
    expect(within(panel).getAllByRole("checkbox")).toHaveLength(6);
    expect(within(panel).getByTestId("dry-run-result")).toBeInTheDocument();
  });

  it("localizes the guard load error, retry, and severity in Portuguese", async () => {
    const backend = createBackend({ locale: "pt" });
    backend.rpc.guard_get.mockRejectedValueOnce(new Error("Guard RPC failed"));
    backend.rpc.decisor_list.mockRejectedValueOnce(new Error("Falha de triagem"));
    const view = await mount(backend);
    const alert = await view.findByRole("alert");
    expect(view.queryByRole("button", { name: "Dismiss" })).toBeNull();
    expect(within(alert).getByRole("button", { name: "Fechar" })).toBeInTheDocument();
    expect(await view.findByText("Crítico")).toBeInTheDocument();
    expect(view.getByText("Médio")).toBeInTheDocument();
    expect(view.getByText("O plugin não está instalado.")).toBeInTheDocument();
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    fireEvent.click(within(panel).getByRole("button", { name: "Tentar novamente" }));
    expect(await within(panel).findByText("Alto")).toBeInTheDocument();
    expect(within(panel).queryByText("high")).toBeNull();
  });

  it("runs a dry run, renders the decision and feeds the audit log", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    const feed = within(panel).getByTestId("audit-feed");
    expect(within(feed).getByText("git push --force")).toBeInTheDocument();
    expect(within(feed).getByText("git-force-push")).toBeInTheDocument();
    expect(within(feed).getByText("cli")).toBeInTheDocument();
    const input = within(panel).getByTestId("dry-run-input");
    fireEvent.change(input, { target: { value: "rm -rf /" } });
    fireEvent.click(within(panel).getByTestId("dry-run-submit"));
    const result = await within(panel).findByTestId("dry-run-result");
    const decision = backend.calls.find((call) => call.method === "guard_dry_run");
    expect(decision).toEqual({ method: "guard_dry_run", input: { command: "rm -rf /", recordAudit: true } });
    expect(within(result).getByText("Warn")).toBeInTheDocument();
    expect(within(result).getByText("rm -rf /")).toBeInTheDocument();
    const last = backend.state().events.at(-1);
    if (last === undefined) throw new Error("no audit event");
    expect(last.source).toBe("ui-tester");
    expect(last.ruleIds.length).toBeGreaterThan(0);
    const rule = GUARD_RULE_PACKS.flatMap((item) => item.rules).find((item) => item.id === last.ruleIds[0]);
    if (rule === undefined) throw new Error("rule missing");
    expect(within(result).getByText(rule.title.en)).toBeInTheDocument();
    expect(within(result).getByText(rule.remediation.en)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "ls -la" } });
    fireEvent.click(within(panel).getByTestId("dry-run-submit"));
    await waitFor(() => expect(within(result).getByText("Allow")).toBeInTheDocument());
    expect(within(result).getByText("No rule matched.")).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(backend.state().events).toHaveLength(0));
    await waitFor(() => expect(within(panel).queryByTestId("audit-feed")).toBeNull());
  });

  it("shows pool capacity in green, yellow and red when the pool is available", async () => {
    const view = await mount(createBackend({ integrated: true }));
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    expect(within(panel).getByText("Pool capacity")).toBeInTheDocument();
    expect(within(panel).getByText("primary")).toBeInTheDocument();
    expect(within(panel).getByText("Green")).toBeInTheDocument();
    expect(within(panel).getByText("Yellow")).toBeInTheDocument();
    expect(within(panel).getByText("Red")).toBeInTheDocument();
    expect(within(panel).getByText("Usage (%): 95%")).toBeInTheDocument();
    expect(within(panel).getByText("Ready accounts: 2")).toBeInTheDocument();
    expect(within(panel).queryByTestId("pool-standalone")).toBeNull();
  });

  it("explains standalone mode when the pool is unavailable", async () => {
    const view = await mount(createBackend());
    openTab(view, "guard");
    const panel = view.getByRole("tabpanel");
    const card = within(panel).getByTestId("pool-standalone");
    expect(within(card).getByText("Standalone")).toBeInTheDocument();
    expect(within(card).getByText(/works without account-pool-balanced/)).toBeInTheDocument();
  });

  it("wires HostCapacityPanel inside CapacityGuardTab to server RPCs with 7 tabs, partial telemetry, ready/paused/draining modes and revision conflict on drain", async () => {
    const values = new Map<string, unknown>();
    const kv: KvLike = {
      async get<T>(key: string) { return values.get(key) as T | undefined; },
      async set(key, value) { values.set(key, structuredClone(value)); },
    };
    const nowMs = 1_760_000_200_000;
    const capacityService = createHarnessService({
      store: createHarnessStore(kv),
      localHostId: "host-ui-wire",
      now: () => nowMs,
      capacityDeps: {
        readSample: async () => ({
          sampleId: "smp_ui_wire_1",
          hostId: "host-ui-wire",
          observedAtMs: nowMs,
          cpu: { load1: 1.2, cores: 8, ratio: 0.15 },
          ram: { available: 10 * 1024 ** 3, total: 16 * 1024 ** 3 },
          volumes: [{ id: "vol_ui", free: 120 * 1024 ** 3, total: 256 * 1024 ** 3 }],
          pids: { current: null, max: null },
          bb: { globalLimit: 22, hostLimit: 12, globalUsed: 2, hostUsed: 1 },
          pools: [{ poolKey: "pool-main", state: "green", usedPercent: 30, readyCount: 2, exhausted: false }],
          quality: {
            host: "ok",
            cpu: "ok",
            ram: "ok",
            volumes: "ok",
            pids: "unsupported",
            bb: "ok",
            pools: "ok",
            cgroup: "unsupported",
            overall: "degraded",
          },
          blocked: false,
          blockingReasons: [],
        }),
      },
    });

    const backend = createBackend({ capacityService });
    const view = await mount(backend);

    // HostCapacityPanel remains inside Capacity & Guard alongside the 7 top-level tabs
    expect(view.getAllByRole("tab")).toHaveLength(7);

    openTab(view, "guard");
    const tabPanel = view.getByRole("tabpanel");
    const capPanel = within(tabPanel).getByTestId("host-capacity-panel");

    // Loads from server RPC with hostId, r0, Ready mode and partial telemetry (Unsupported badge for PIDs)
    const pauseButton = await within(capPanel).findByRole("button", { name: en.hostCapacity.pauseIngestion });
    expect(within(capPanel).getByText("host-ui-wire")).toBeInTheDocument();
    expect(within(capPanel).getByText("r0")).toBeInTheDocument();
    expect(within(capPanel).getAllByText(en.hostCapacity.modes.ready).length).toBeGreaterThan(0);
    expect(within(capPanel).getAllByText(en.hostCapacity.quality.unsupported).length).toBeGreaterThan(0);

    // Pause via UI control button -> r1 + Paused mode
    fireEvent.click(pauseButton);
    await waitFor(() => expect(within(capPanel).getByText("r1")).toBeInTheDocument());
    expect(within(capPanel).getByText(en.hostCapacity.modes.paused)).toBeInTheDocument();

    // Concurrent drain happens on the server behind the UI's back (r1 -> r2, mode=draining)
    await capacityService.capacity_control({ expectedRevision: 1, action: "drain", targetCount: 0 });

    // UI still holds r1 and tries to save a profile patch -> triggers revision_conflict alert, then reload fetches r2 (Draining)
    fireEvent.click(within(capPanel).getByRole("radio", { name: en.hostCapacity.profiles.eco }));
    fireEvent.click(within(capPanel).getByRole("button", { name: en.common.save }));
    await waitFor(() => expect(within(capPanel).getByRole("alert")).toHaveTextContent(en.hostCapacity.revisionConflict));
    fireEvent.click(within(capPanel).getByRole("button", { name: en.hostCapacity.reload }));
    await waitFor(() => expect(within(capPanel).getByText("r2")).toBeInTheDocument());
    expect(within(capPanel).getByText(en.hostCapacity.modes.draining)).toBeInTheDocument();

    await capacityService.disposeCapacityRuntime();
  });
});

describe("Attention & Decisions inbox", () => {
  it("shows the header badge, the KPI and the open decision with scope, task, evidence and options", async () => {
    const view = await mount(createBackend());
    expect(view.getByTestId("attention-badge")).toHaveTextContent("1 pending");
    expect(view.getByRole("tab", { selected: true })).toHaveTextContent("Overview (1)");
    const kpi = view.getByText("Pending attention").parentElement as HTMLElement;
    expect(kpi).toHaveTextContent("Your decision · 1 information");
    const decision = await view.findByTestId("attention-item-att-1");
    expect(decision).toHaveTextContent("Pick the cache strategy");
    expect(decision).toHaveTextContent("EX-1");
    expect(decision).toHaveTextContent("catalog");
    expect(decision).toHaveTextContent("×2");
    expect(decision).toHaveTextContent("docs/cache.md#L12");
    expect(within(decision).getByTestId("attention-blocks-scope")).toHaveTextContent("checkout cache rollout");
    expect(within(decision).getByText("Recommended")).toBeInTheDocument();
    expect(within(decision).getByTestId("attention-option-att-1-a")).toHaveAttribute("aria-pressed", "true");
    expect(within(decision).getByTestId("attention-option-att-1-b")).toHaveAttribute("aria-pressed", "false");
    expect(view.getByTestId("attention-parallel-note")).toHaveTextContent("Parallel work continues");
    expect(within(view.getByRole("region", { name: "Your decision" })).getByTestId("attention-item-att-1")).toBe(decision);
    expect(view.getByRole("region", { name: "Information" })).toBeInTheDocument();
    expect(view.queryByTestId("attention-crew")).toBeNull();
  });

  it("hides the badge and shows the clean state when nothing is pending", async () => {
    const view = await mount(createBackend({ attentionItems: [] }));
    expect(view.queryByTestId("attention-badge")).toBeNull();
    expect(view.getByRole("tab", { selected: true }).textContent).toBe("Overview");
    expect(await view.findByText("No open items needing your attention.")).toBeInTheDocument();
    expect(view.getByText("All clear")).toBeInTheDocument();
    expect(view.queryByTestId("attention-parallel-note")).toBeNull();
  });

  it("resolves with the selected option and note, then updates the counters", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    const decision = await view.findByTestId("attention-item-att-1");
    expect(decision).toHaveTextContent("Replies to thread");
    fireEvent.click(within(decision).getByTestId("attention-option-att-1-b"));
    expect(within(decision).getByTestId("attention-option-att-1-b")).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(within(decision).getByLabelText(/Resolution note/), { target: { value: "Measure first" } });
    fireEvent.click(within(decision).getByRole("button", { name: /^Resolve/ }));
    await waitFor(() => expect(view.queryByTestId("attention-badge")).toBeNull());
    expect(backend.calls.filter((call) => call.method === "attention_resolve")).toEqual([
      { method: "attention_resolve", input: { id: "att-1", status: "resolved", selectedOption: "b", resolutionNote: "Measure first" } },
    ]);
    expect(view.queryByTestId("attention-item-att-1")).toBeNull();
    fireEvent.click(view.getByTestId("attention-filter-resolved"));
    const closed = view.getByTestId("attention-item-att-1");
    expect(closed).toHaveTextContent("Reply sent");
    expect(closed).toHaveTextContent("Selected option");
    expect(closed).toHaveTextContent("(b) No cache until measured");
    expect(closed).toHaveTextContent("Measure first");
  });

  it.each([
    ["en", "Reply failed", "all"], ["pt", "Falha ao enviar resposta", "all"],
  ] as const)("shows a sanitized persisted delivery error in %s", async (locale, label, filter) => {
    const [item] = attentionFixture();
    const view = await mount(createBackend({ locale, attentionItems: [{
      ...item, status: "resolved", replyDeliveryError: "Failed at /workspace/bin/bb TOKEN=sample-credential",
    }] }));
    fireEvent.click(view.getByTestId(`attention-filter-${filter}`));
    const failed = await view.findByTestId("attention-item-att-1");
    expect(failed).toHaveTextContent(label);
    expect(failed).toHaveTextContent("Failed at [path] TOKEN=***");
    expect(failed).not.toHaveTextContent(/sample-credential|workspace/);
  });

  it("preselects the recommended option when the user does not click another", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    const decision = await view.findByTestId("attention-item-att-1");
    fireEvent.click(within(decision).getByRole("button", { name: /^Resolve/ }));
    await waitFor(() => expect(backend.calls.some((call) => call.method === "attention_resolve")).toBe(true));
    expect(backend.calls.find((call) => call.method === "attention_resolve")?.input).toEqual({ id: "att-1", status: "resolved", selectedOption: "a" });
  });

  it("dismisses, reopens and clears resolved items", async () => {
    const backend = createBackend();
    const view = await mount(backend);
    const finding = await view.findByTestId("attention-item-att-2");
    expect(view.getByRole("button", { name: "Clear resolved" })).toHaveAttribute("disabled");
    fireEvent.click(within(finding).getByRole("button", { name: /^Dismiss/ }));
    await waitFor(() => expect(view.queryByTestId("attention-item-att-2")).toBeNull());
    expect(backend.calls.find((call) => call.method === "attention_resolve")?.input).toEqual({ id: "att-2", status: "dismissed" });
    fireEvent.click(view.getByTestId("attention-filter-dismissed"));
    fireEvent.click(within(view.getByTestId("attention-item-att-2")).getByRole("button", { name: /^Reopen/ }));
    await waitFor(() => expect(view.queryByTestId("attention-item-att-2")).toBeNull());
    expect(backend.calls.filter((call) => call.method === "attention_resolve")[1]?.input).toEqual({ id: "att-2", status: "open" });
    fireEvent.click(view.getByTestId("attention-filter-open"));
    fireEvent.click(within(await view.findByTestId("attention-item-att-2")).getByRole("button", { name: /^Dismiss/ }));
    await waitFor(() => expect(view.queryByTestId("attention-item-att-2")).toBeNull());
    const clear = view.getByRole("button", { name: "Clear resolved" });
    expect(clear).not.toHaveAttribute("disabled");
    fireEvent.click(clear);
    await waitFor(() => expect(backend.calls.some((call) => call.method === "attention_clear_resolved")).toBe(true));
    await waitFor(() => expect(backend.state().attentionItems.map((item) => item.id)).toEqual(["att-1"]));
    await waitFor(() => expect(view.getByRole("button", { name: "Clear resolved" })).toHaveAttribute("disabled"));
  });

  it("adds an item through the native dialog with parsed options", async () => {
    const backend = createBackend({ attentionItems: [] });
    const view = await mount(backend);
    fireEvent.click(view.getByRole("button", { name: "Add item" }));
    const dialog = await view.findByRole("dialog");
    expect(dialog.tagName).toBe("DIALOG");
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Choose the queue" } });
    fireEvent.change(within(dialog).getByLabelText("Task"), { target: { value: "EX-9" } });
    fireEvent.change(within(dialog).getByLabelText("Reply thread ID"), { target: { value: " thread-lead-01 " } });
    fireEvent.change(within(dialog).getByLabelText("Waiting scope"), { target: { value: "queue migration" } });
    fireEvent.change(within(dialog).getByLabelText("Options"), { target: { value: "a*:First\nb:Second" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(backend.calls.some((call) => call.method === "attention_add")).toBe(true));
    expect(backend.calls.find((call) => call.method === "attention_add")?.input).toEqual({
      kind: "decision",
      severity: "medium",
      title: "Choose the queue",
      source: "ui",
      taskKey: "EX-9",
      replyThreadId: "thread-lead-01",
      blocksScope: "queue migration",
      options: [{ key: "a", label: "First", recommended: true }, { key: "b", label: "Second" }],
    });
    expect(await view.findByText("Choose the queue")).toBeInTheDocument();
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  });

  it("renders the read-only crew mirror without mutation buttons", async () => {
    const view = await mount(createBackend({ attentionItems: [], crewItems: crewFixture() }));
    const section = await view.findByTestId("attention-crew");
    expect(section).toHaveTextContent("Crew mirrored (read-only)");
    expect(section).toHaveTextContent("Crew question");
    expect(section).toHaveTextContent("Crew escalated");
    expect(section).toHaveTextContent("reviewer@store");
    expect(section).toHaveTextContent("Which branch to review?");
    expect(within(section).queryAllByRole("button")).toHaveLength(0);
    expect(view.queryByTestId("attention-badge")).toBeNull();
  });

  it("is fully translated in Portuguese", async () => {
    const view = await mount(createBackend({ locale: "pt", crewItems: crewFixture() }));
    expect(view.getByTestId("attention-badge")).toHaveTextContent("1 pendente");
    expect(view.getByRole("tab", { selected: true })).toHaveTextContent("Resumo (1)");
    const decision = await view.findByTestId("attention-item-att-1");
    expect(decision).toHaveTextContent("Decisão");
    expect(decision).toHaveTextContent("Recomendada");
    expect(decision).toHaveTextContent("Responde à thread");
    expect(decision).toHaveTextContent("Em espera");
    expect(within(decision).getByRole("button", { name: /^Resolver/ })).toBeInTheDocument();
    expect(within(decision).getByRole("button", { name: /^Dispensar/ })).toBeInTheDocument();
    expect(view.getByText("Atenção pendente")).toBeInTheDocument();
    expect(view.getByTestId("attention-parallel-note")).toHaveTextContent("continuam a trabalhar");
    expect(view.getByTestId("attention-crew")).toHaveTextContent("só de leitura");
    expect(view.getByRole("button", { name: "Limpar resolvidos" })).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Novo registo" })).toBeInTheDocument();
    for (const english of ["Recommended", "Resolve", "Dismiss", "Waiting scope", "Pending attention", "Clear resolved", "Add item"]) {
      expect(view.queryByText(english)).toBeNull();
    }
  });

  it("shows a localized error with Retry when attention_list fails and keeps other tabs working", async () => {
    const backend = createBackend();
    backend.rpc.attention_list.mockRejectedValueOnce(new Error("Attention RPC failed"));
    const view = await mount(backend);
    const error = await view.findByTestId("attention-error");
    expect(error).toHaveTextContent("Could not load attention items.");
    expect(error).toHaveTextContent("Attention RPC failed");
    expect(view.getByText("Blocked destructive command")).toBeInTheDocument();
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
    expect(await view.findByTestId("attention-item-att-1")).toBeInTheDocument();
    expect(view.queryByTestId("attention-error")).toBeNull();
  });
});

it.each([
  ["en", "Context Watchdog", "Context policy", "Progressive (Recommended)", "Strict", "Soft tokens", "Save", "Hard limit", "Max rework rounds"],
  ["pt", "Monitor de contexto", "Política de contexto", "Progressiva (Recomendada)", "Estrita", "Tokens de aviso", "Guardar", "Limite crítico", "Máx. rondas de rework"],
] as const)("edits Watchdog settings and shows live usage in %s", async (locale, title, policy, progressive, strict, soft, save, hard, rework) => {
  const backend = createBackend({ locale, watchdogSnapshots: [
    { threadId: "thread-orchestrator", title: "Release coordination", usedTokens: 310_000,
      modelContextWindow: 400_000, percent: 77.5, activeChildren: 0, updatedAt: "2026-11-30T12:00:00Z" },
  ] });
  const view = await mount(backend);
  expect(within(view.getByTestId("tab-overview")).getByText(locale === "pt" ? "Revisões cegas pendentes 0" : "Pending blind reviews 0"))
    .toBeInTheDocument();
  openTab(view, "guard");
  const panel = within(await view.findByRole("region", { name: title }));
  const select = within(panel.getByRole("radiogroup", { name: policy }));
  expect((select.getByRole("radio", { name: progressive }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(select.getByRole("radio", { name: strict }));
  fireEvent.change(panel.getByRole("spinbutton", { name: soft }), { target: { value: "140000" } });
  const reworkLimit = panel.getByRole("spinbutton", { name: rework }) as HTMLInputElement;
  expect(reworkLimit.valueAsNumber).toBe(3);
  expect(reworkLimit).toHaveAttribute("min", "1");
  expect(reworkLimit).toHaveAttribute("max", "10");
  fireEvent.change(reworkLimit, { target: { value: "4" } });
  fireEvent.click(panel.getByRole("button", { name: save }));
  await waitFor(() => expect(backend.rpc.watchdog_update_config).toHaveBeenCalledWith({
    policy: "strict", softTokens: 140_000, maxReworkRounds: 4,
  }));
  await waitFor(() => expect((panel.getByRole("button", { name: save }) as HTMLButtonElement).disabled).toBe(true));
  expect(reworkLimit.valueAsNumber).toBe(4);
  expect(panel.getByText("thread-orchestrator")).toBeInTheDocument();
  expect(panel.getByText("Release coordination")).toBeInTheDocument();
  expect(panel.getByText(new RegExp(hard))).toHaveTextContent(locale === "en" ? "77.5%" : "77,5%");
});

describe("Release Train UI wiring", () => {
  const sampleConfig = (over: Partial<TrainProjectConfig> = {}): TrainProjectConfig => ({
    mode: "off",
    executor: "deterministic-git",
    crew: "",
    memberAddress: "",
    graphId: "",
    modelOverride: "",
    externalProgram: "",
    externalArgs: "",
    externalTimeoutMs: 300000,
    strategy: "streaming-train-pr",
    minLots: 2,
    maxLots: 6,
    maxWaitMinutes: 10,
    quiescenceSeconds: 60,
    riskGlobs: "",
    attestation: true,
    bisect: true,
    syncFfOnly: true,
    blackouts: "",
    guards: "",
    verifyCommand: "",
    ...over,
  });

  it("renders ReleaseTrainCard in OverviewTab and dispatches release_train_action for flush and pause", async () => {
    const backend = createBackend();
    let status: ReleaseTrainStatusResult = {
      trains: [
        {
          projectId: "p-alpha",
          projectName: "Alpha",
          mode: "auto",
          state: "collecting",
          collected: 2,
          maxLots: 6,
          paused: false,
          guards: [],
          localTruthMinutes: null,
          lots: [
            { id: "lot-1", taskKey: "T-10", headSha: "abcdef1234567", risk: "code-only", ageMinutes: 4, mergeTreeOk: true },
          ],
        },
      ],
    };
    backend.tracked.release_train_status = vi.fn(() => {
      backend.calls.push({ method: "release_train_status", input: null });
      return status;
    });
    backend.tracked.release_train_action = vi.fn((input: ReleaseTrainActionInput) => {
      backend.calls.push({ method: "release_train_action", input });
      if (input.action === "pause") {
        status = { trains: status.trains.map((t) => ({ ...t, paused: true, state: "paused" })) };
      }
      return status;
    });

    const view = await mount(backend);
    const card = await view.findByTestId("release-train-overview");
    expect(within(card).getByText("Alpha")).toBeInTheDocument();
    expect(within(card).getByText("Collecting 2/6")).toBeInTheDocument();
    expect(within(card).getByText("T-10")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: /Release now — Alpha/ }));
    await waitFor(() =>
      expect(backend.calls.filter((c) => c.method === "release_train_action").map((c) => c.input)).toContainEqual({
        action: "flush",
        projectId: "p-alpha",
      }),
    );

    fireEvent.click(within(card).getByRole("button", { name: /Hold — Alpha/ }));
    await waitFor(() =>
      expect(backend.calls.filter((c) => c.method === "release_train_action").map((c) => c.input)).toContainEqual({
        action: "pause",
        projectId: "p-alpha",
      }),
    );
    expect(await within(card).findByRole("button", { name: /Resume — Alpha/ })).toBeInTheDocument();
  });

  it("stays green in fail-open mode when release_train_status rejects", async () => {
    const backend = createBackend();
    backend.tracked.release_train_status = vi.fn(() => Promise.reject(new Error("method not implemented")));

    const view = await mount(backend);
    expect(view.getByText("Blocked destructive command")).toBeInTheDocument();
    expect(view.queryByTestId("release-train-overview")).toBeNull();
    expect(view.queryByText(/method not implemented/)).toBeNull();
  });

  it("renders ReleaseTrainSettings in ProjectsTab standalone mode and saves with expectedRevision", async () => {
    const backend = createBackend();
    let configState: ReleaseTrainConfigResult = {
      configRevision: 3,
      projects: [{ id: "p-alpha", name: "Alpha", config: sampleConfig() }],
      capabilities: { mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] },
    };
    backend.tracked.release_train_config_get = vi.fn(() => {
      backend.calls.push({ method: "release_train_config_get", input: null });
      return configState;
    });
    backend.tracked.release_train_config_upsert = vi.fn((input: ReleaseTrainConfigUpsertInput) => {
      backend.calls.push({ method: "release_train_config_upsert", input });
      if (input.expectedRevision !== configState.configRevision) {
        const err = new Error("Revision conflict") as Error & { code?: string };
        err.code = "REVISION_CONFLICT";
        throw err;
      }
      configState = {
        ...configState,
        configRevision: configState.configRevision + 1,
        projects: configState.projects.map((p) => (p.id === input.projectId ? { ...p, config: input.config } : p)),
      };
      return configState;
    });
    backend.tracked.release_train_config_reset = vi.fn((input: ReleaseTrainConfigResetInput) => {
      backend.calls.push({ method: "release_train_config_reset", input });
      return configState;
    });

    const view = await mount(backend);
    fireEvent.click(view.getByRole("tab", { name: "Projects" }));
    fireEvent.click(await view.findByTestId("project-item-p-alpha"));
    const section = within(await view.findByTestId("release-train-settings-section"));
    const executorOptions = Array.from(section.getByLabelText("Delivery executor").querySelectorAll("option")).map((o) => o.textContent);
    expect(executorOptions).toContain("Deterministic Git/PR");
    expect(executorOptions).not.toContain("Crew member");
    expect(executorOptions).not.toContain("Graph flow");

    fireEvent.change(section.getByLabelText("Quick preset"), { target: { value: "streaming-train" } });
    fireEvent.click(section.getByRole("button", { name: "Save project" }));
    await waitFor(() =>
      expect(backend.calls.filter((c) => c.method === "release_train_config_upsert")).toEqual([
        {
          method: "release_train_config_upsert",
          input: expect.objectContaining({
            projectId: "p-alpha",
            expectedRevision: 3,
            config: expect.objectContaining({ mode: "auto", strategy: "streaming-train-pr", maxLots: 6 }),
          }),
        },
      ]),
    );

    // Simulate concurrent server bump to verify revision conflict error handling
    configState = { ...configState, configRevision: 9 };
    fireEvent.click(section.getByRole("button", { name: "Save project" }));
    expect(await section.findByRole("alert")).toHaveTextContent(/Revision conflict/i);
  });
});
