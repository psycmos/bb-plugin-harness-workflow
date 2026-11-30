// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { Matcher } from "vitest";

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    toBeInTheDocument(): R;
    toHaveTextContent(expected: string | RegExp): R;
    toHaveClass(...names: string[]): R;
    toHaveAttribute(name: string, value?: string): R;
  }
}
import { rpcContract } from "../server";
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
import type {
  DecisorListResult,
  GuardResult,
  HarnessAlert,
  OverviewResult,
  TeamResult,
} from "../src/ui/shared";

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
const models = mergeDynamicModels(baseModels, [{ provider: "acp", model: "local-agent", label: "Local agent" }]);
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

function createBackend(options: {
  integrated?: boolean;
  locale?: "en" | "pt";
  poolSource?: Exclude<OverviewResult["poolCapacity"]["source"], "standalone">;
} = {}) {
  let locale: "en" | "pt" = options.locale ?? "en";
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
  let activeTemplateId = templates[0].id;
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
    integrations: [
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
    triageTelemetry: summarizeTriageTelemetry(records),
    alerts: locale === "pt"
      ? alertsFixture().map((alert) => ({ ...alert, title: `${alert.title} (PT)` }))
      : alertsFixture(),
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
    team_get: vi.fn((): TeamResult => ({ ...teamView(), models, templates, roleGuide })),
    team_apply_template: vi.fn((input: { templateId: string; clearOverrides?: boolean }) => {
      activeTemplateId = input.templateId;
      if (input.clearOverrides === true) overrides = {};
      return teamView();
    }),
    team_set_override: vi.fn((input: { role: string; modelId: string | null }) => {
      if (input.modelId === null) delete overrides[input.role];
      else overrides[input.role] = input.modelId;
      return teamView();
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
  return { rpc, tracked: track, calls, state: () => ({ locale, guardConfig, events, overrides, activeTemplateId, records }) };
}

type Backend = ReturnType<typeof createBackend>;

async function mount(backend: Backend) {
  const app = await pluginApp;
  const registration = app.navPanels.find((panel) => panel.id === "harness-workflow");
  if (registration === undefined) throw new Error("navPanel harness-workflow not registered");
  const view = renderSlot(registration, {} as never, { rpc: backend.tracked });
  await waitFor(() => expect(view.getByText(/^[01] \/ 3$/)).toBeInTheDocument());
  return view;
}

const openTab = (view: Awaited<ReturnType<typeof mount>>, id: string) =>
  fireEvent.click(view.getByTestId(`tab-button-${id}`));

beforeEach(() => {
  cleanup();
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
    expect(selects).toHaveLength(6);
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

  it("renders the header, four accessible tabs and the standalone overview", async () => {
    const view = await mount(createBackend());
    const tablist = view.getByRole("tablist");
    expect(within(tablist).getAllByRole("tab")).toHaveLength(4);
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
    for (const label of ["Equipa & Templates", "Decisor Sombra", "Capacidade & Guarda", "Integrações opcionais"]) {
      expect(view.getByText(label)).toBeInTheDocument();
    }
    expect(view.getAllByText("Erros e alertas")).toHaveLength(2);
    await waitFor(() => expect(view.getByText("Blocked destructive command (PT)")).toBeInTheDocument());
    expect(view.queryByText("Blocked destructive command")).toBeNull();
    await waitFor(() => expect(view.getByText("Por instalar")).toBeInTheDocument());
    fireEvent.click(view.getByTestId("locale-en"));
    await waitFor(() => expect(view.getByRole("tab", { selected: true })).toHaveTextContent("Overview"));
  });

  it("uses the full-height root layout", async () => {
    const view = await mount(createBackend());
    const root = view.getByTestId("tab-overview").closest(".bg-background");
    expect(root).toHaveClass("flex", "h-full", "min-h-0", "flex-1", "flex-col", "overflow-hidden", "bg-background", "text-foreground");
    expect(view.getByRole("tabpanel").parentElement).toHaveClass("min-h-0", "flex-1", "overflow-hidden");
  });
});

describe("Team & Templates", () => {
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
    const selects = within(panel).getAllByRole("combobox");
    expect(selects).toHaveLength(6);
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
    expect(roleGuide).toHaveLength(7);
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
  it("uses a full-height layout and lists the five rule packs", async () => {
    const view = await mount(createBackend());
    openTab(view, "guard");
    const root = view.getByTestId("tab-guard");
    expect(root).toHaveClass("h-full", "min-h-0", "flex-1", "flex-col", "overflow-y-auto");
    const grid = root.querySelector(".lg\\:grid-cols-12");
    expect(grid).not.toBeNull();
    expect(grid).not.toHaveClass("content-start");
    const panel = view.getByRole("tabpanel");
    const checkboxes = await within(panel).findAllByRole("checkbox");
    expect(checkboxes).toHaveLength(5);
    for (const pack of GUARD_RULE_PACKS) expect(within(panel).getByRole("checkbox", { name: pack.title.en })).toBeInTheDocument();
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
    fireEvent.click(within(panel).getByRole("radio", { name: "Advisory" }));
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
    const advisory = within(panel).getByRole("radio", { name: "Advisory" });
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
    expect(within(panel).getAllByRole("checkbox")).toHaveLength(5);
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
});
