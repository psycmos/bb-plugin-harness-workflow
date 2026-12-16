// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { DEFAULT_EXECUTION_POLICY } from "../src/engine/model-catalog";
import {
  DEFAULT_MODELS,
  DEFAULT_ROLE_GUIDE,
  DEFAULT_TEAM_TEMPLATES,
  getEffectiveRolePolicy,
  summarizeTriageTelemetry,
} from "../src/engine/index";
import { DEFAULT_GUARD_CONFIG, GUARD_RULE_PACKS, summarizeGuardEvents } from "../src/guard/index";
import { summarizeCompliance } from "../src/auditor";
import { DEFAULT_WATCHDOG_CONFIG, summarizeWatchdog } from "../src/watchdog";
import { summarizeAttention } from "../src/attention/index";
import { en } from "../src/i18n/en";
import type { ProfileStoreV1 } from "../src/server/project-profiles";
import type { SkillsRequestV1, SkillsResultV1 } from "../src/engine/skill-policy";

afterEach(cleanup);

const pluginApp = loadPluginApp(() => import("../app"));

function makeIntegrationHarness(options: {
  profiles?: ProfileStoreV1;
  onUpdateConflict?: boolean;
  failProfiles?: boolean;
} = {}) {
  let profiles: ProfileStoreV1 = options.profiles ?? {
    version: 1,
    revision: 0,
    roles: { worker: ["tdd"], reviewer: ["cross-review"], integrator: ["side-findings"], planner: ["plan-wave"] },
    projects: {
      "alpha-project": {
        skills: { always: ["side-findings"], byDomain: {} },
      },
    },
  };
  const availableSkills = [
    { id: "global-agent-guardrails", name: "global-agent-guardrails", description: "Guard", scope: "plugin", providers: [], pluginId: "harness-workflow", sha256: "a".repeat(64) },
    { id: "tdd", name: "tdd", description: "TDD", scope: "plugin", providers: [], pluginId: "harness-workflow", sha256: "b".repeat(64) },
    { id: "side-findings", name: "side-findings", description: "Side findings", scope: "plugin", providers: [], pluginId: "harness-workflow", sha256: "c".repeat(64) },
    { id: "cross-review", name: "cross-review", description: "Cross review", scope: "plugin", providers: [], pluginId: "harness-workflow", sha256: "d".repeat(64) },
    { id: "plan-wave", name: "plan-wave", description: "Plan wave", scope: "plugin", providers: [], pluginId: "harness-workflow", sha256: "e".repeat(64) },
  ];
  const models = [...DEFAULT_MODELS];
  const templates = [...DEFAULT_TEAM_TEMPLATES];
  const roleGuide = [...DEFAULT_ROLE_GUIDE];
  const calls: Array<{ method: string; input: unknown }> = [];

  const rpc: Record<string, ReturnType<typeof vi.fn>> = {
    get_overview: vi.fn(() => ({
      locale: "en",
      mode: "standalone",
      integrations: [],
      poolCapacity: { source: "standalone", available: false, pools: [], usageMap: {} },
      modelsCount: models.length,
      activeTemplateId: templates[0]!.id,
      guardMode: DEFAULT_GUARD_CONFIG.mode,
      guardSummary: summarizeGuardEvents([]),
      watchdogSummary: summarizeWatchdog([], DEFAULT_WATCHDOG_CONFIG),
      complianceSummary: summarizeCompliance([], []),
      triageTelemetry: summarizeTriageTelemetry([]),
      alerts: [],
      attentionSummary: summarizeAttention([], []),
    })),
    get_overview_runtime: vi.fn(() => ({
      integrations: [],
      mode: "standalone",
      modelsCount: models.length,
      poolCapacity: { source: "standalone", available: false, pools: [], usageMap: {} },
      activeGraphRuns: null,
      releaseTrains: null,
      integrationsState: "ready",
    })),
    set_locale: vi.fn(({ locale }: { locale: "en" | "pt" }) => ({ locale })),
    team_get: vi.fn(() => ({
      activeTemplateId: templates[0]!.id,
      roleOverrides: {},
      effectivePolicy: getEffectiveRolePolicy(models, templates[0]!.id, {}),
      executionPolicy: { ...DEFAULT_EXECUTION_POLICY },
      models,
      templates,
      roleGuide,
    })),
    team_list_discovery_projects: vi.fn(() => ({
      projects: [
        {
          prefix: "ALP",
          name: "Alpha Project",
          discovered: true,
          stored: false,
          enabled: true,
          bbProjectId: "alpha-project",
          repo: "/work/alpha",
          verifyCmdDefault: "npm test",
        },
        {
          prefix: "ORP",
          name: "Orphan Prefix",
          discovered: true,
          stored: false,
          enabled: false,
          bbProjectId: null,
          repo: null,
          verifyCmdDefault: null,
        },
      ],
      warnings: [],
    })),
    decisor_list: vi.fn(() => ({ records: [], telemetry: summarizeTriageTelemetry([]) })),
    guard_get: vi.fn(() => ({
      config: DEFAULT_GUARD_CONFIG,
      packs: GUARD_RULE_PACKS.map((pack) => ({
        id: pack.id,
        title: pack.title,
        description: pack.description,
        enabled: DEFAULT_GUARD_CONFIG.enabledPacks[pack.id],
        ruleCount: pack.rules.length,
        rules: pack.rules,
      })),
      events: [],
      summary: summarizeGuardEvents([]),
      poolCapacity: { source: "standalone", available: false, pools: [], usageMap: {} },
    })),
    watchdog_get: vi.fn(() => ({
      config: DEFAULT_WATCHDOG_CONFIG,
      summary: summarizeWatchdog([], DEFAULT_WATCHDOG_CONFIG),
      snapshots: [],
    })),
    attention_list: vi.fn(() => ({ items: [], crewItems: [], summary: summarizeAttention([], []) })),
    release_train_config_get: vi.fn(() => ({
      configRevision: 1,
      projects: [],
      capabilities: { mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] },
    })),
  };

  if (!options.failProfiles) {
    rpc.profiles_get = vi.fn((input: unknown) => {
      calls.push({ method: "profiles_get", input });
      return { profiles: structuredClone(profiles), availableSkills };
    });
    rpc.profiles_update = vi.fn((input: { expectedRevision: number; patch: { roles?: Partial<ProfileStoreV1["roles"]>; projects?: Record<string, ProfileStoreV1["projects"][string] | null> } }) => {
      calls.push({ method: "profiles_update", input });
      if (options.onUpdateConflict || input.expectedRevision !== profiles.revision) {
        const err = Object.assign(new Error(`Profile store revision conflict: expected ${input.expectedRevision}, actual ${profiles.revision}`), {
          code: "REVISION_CONFLICT",
        });
        return Promise.reject(err);
      }
      const nextProjects = { ...profiles.projects };
      for (const [id, value] of Object.entries(input.patch.projects ?? {})) {
        if (value === null) delete nextProjects[id];
        else nextProjects[id] = value;
      }
      profiles = {
        ...profiles,
        revision: profiles.revision + 1,
        roles: { ...profiles.roles, ...(input.patch.roles ?? {}) },
        projects: nextProjects,
      };
      return { profiles: structuredClone(profiles) };
    });
    rpc.skills_resolve = vi.fn((input: SkillsRequestV1): SkillsResultV1 => {
      calls.push({ method: "skills_resolve", input });
      return {
        version: 1,
        bbProjectId: input.bbProjectId,
        revision: profiles.revision,
        devServer: null,
        units: input.units.map((unit) => ({
          unitKey: unit.unitKey,
          skills: [
            {
              id: "global-agent-guardrails",
              name: "global-agent-guardrails",
              scope: "plugin",
              path: "/internal/should-never-appear-in-ui/SKILL.md",
              sha256: "a".repeat(64),
              reason: "provider:guard",
            },
            {
              id: unit.role === "planner" ? "plan-wave" : "tdd",
              name: unit.role === "planner" ? "plan-wave" : "tdd",
              scope: "plugin",
              path: "/internal/should-never-appear-in-ui/role/SKILL.md",
              sha256: "b".repeat(64),
              reason: "role:always",
            },
          ],
        })),
      };
    });
  }

  return { rpc, calls, getProfiles: () => profiles };
}

async function mountIntegration(rpc: Record<string, ReturnType<typeof vi.fn>>) {
  const app = await pluginApp;
  const registration = app.navPanels.find((panel) => panel.id === "harness-workflow");
  if (!registration) throw new Error("navPanel harness-workflow not registered");
  return renderSlot(registration, {} as never, { rpc: rpc as never });
}

describe("PR-RPC UI integration (ProjectsTab + TeamTemplatesTab + fail-open)", () => {
  it("wires TeamTemplatesTab role skills editor to profiles_get, profiles_update and 4-role skills_resolve preview without leaking paths", async () => {
    const harness = makeIntegrationHarness();
    const view = await mountIntegration(harness.rpc);

    fireEvent.click(view.getByTestId("tab-button-team"));

    const section = await view.findByTestId("team-role-skills-section");
    await waitFor(() => {
      expect(harness.rpc.profiles_get).toHaveBeenCalled();
      expect(within(section).queryByText(en.skillEditors.unavailable)).toBeNull();
    });

    // Save role skills change via profiles_update
    const sideFindingsBox = within(section).getByLabelText(/side-findings/i) as HTMLInputElement;
    fireEvent.click(sideFindingsBox);
    fireEvent.click(within(section).getByRole("button", { name: en.skillEditors.save }));

    await waitFor(() => {
      expect(harness.rpc.profiles_update).toHaveBeenCalledWith({
        expectedRevision: 0,
        patch: { roles: { worker: ["tdd", "side-findings"] } },
      });
    });

    // Trigger 4-role preview via skills_resolve RPC
    fireEvent.click(within(section).getByRole("button", { name: en.skillEditors.preview }));
    await waitFor(() => {
      expect(harness.rpc.skills_resolve).toHaveBeenCalled();
    });
    const resolveArg = harness.rpc.skills_resolve.mock.calls[0]![0] as SkillsRequestV1;
    expect(resolveArg.units.map((u) => u.role)).toEqual(["worker", "reviewer", "integrator", "planner"]);

    // Resolved list renders without leaking internal filesystem paths
    const list = within(section).getByRole("list", { name: en.skillEditors.effective });
    expect(list.textContent).toContain("global-agent-guardrails");
    expect(list.textContent).not.toContain("/internal/should-never-appear-in-ui");
    expect(section.textContent).not.toContain("/internal/should-never-appear-in-ui");
  });

  it("wires ProjectsTab project skills editor to profiles_get, profiles_update and skills_resolve while keeping orphan prefix isolated", async () => {
    const harness = makeIntegrationHarness();
    const view = await mountIntegration(harness.rpc);

    fireEvent.click(view.getByTestId("tab-button-projects"));

    const skillsSection = await view.findByTestId("project-skills-section");
    await waitFor(() => {
      expect(within(skillsSection).queryByText(en.skillEditors.unavailable)).toBeNull();
    });

    // Orphan prefix is shown only in unlinked-prefixes-section, never gets a ProjectSkillsEditor
    const unlinked = view.getByTestId("unlinked-prefixes-section");
    expect(unlinked.textContent).toContain("ORP");
    expect(within(unlinked).queryByText(en.skillEditors.projectTitle)).toBeNull();

    // Edit and save linked project skills
    const tddBox = within(skillsSection).getByLabelText(/^tdd/i) as HTMLInputElement;
    fireEvent.click(tddBox);
    fireEvent.click(within(skillsSection).getByRole("button", { name: en.skillEditors.save }));

    await waitFor(() => {
      expect(harness.rpc.profiles_update).toHaveBeenCalledWith({
        expectedRevision: 0,
        patch: {
          projects: {
            "alpha-project": {
              skills: { always: ["side-findings", "tdd"], byDomain: {} },
            },
          },
        },
      });
    });
  });

  it("stays fail-open without global errors when profiles RPCs are unavailable", async () => {
    const harness = makeIntegrationHarness({ failProfiles: true });
    const view = await mountIntegration(harness.rpc);

    fireEvent.click(view.getByTestId("tab-button-team"));
    const section = await view.findByTestId("team-role-skills-section");
    await waitFor(() => {
      expect(within(section).getByText(en.skillEditors.unavailable)).toBeTruthy();
    });

    // Global error banner must not appear
    expect(view.queryByText(/profiles_get/i)).toBeNull();
  });

  it("shows a localized revision conflict alert when profiles_update rejects with REVISION_CONFLICT", async () => {
    const harness = makeIntegrationHarness({ onUpdateConflict: true });
    const view = await mountIntegration(harness.rpc);

    fireEvent.click(view.getByTestId("tab-button-team"));
    const section = await view.findByTestId("team-role-skills-section");
    await waitFor(() => {
      expect(within(section).queryByText(en.skillEditors.unavailable)).toBeNull();
    });

    const sideFindingsBox = within(section).getByLabelText(/side-findings/i) as HTMLInputElement;
    fireEvent.click(sideFindingsBox);
    fireEvent.click(within(section).getByRole("button", { name: en.skillEditors.save }));

    await waitFor(() => {
      expect(within(section).getByRole("alert").textContent).toMatch(/revision conflict/i);
    });
  });
});
