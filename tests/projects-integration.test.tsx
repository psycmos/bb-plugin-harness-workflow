// @vitest-environment jsdom
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createHarnessService } from "../server";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import { HarnessProvider, useSkillProfiles } from "../src/ui/shared";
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
    rpc.skills_preview = vi.fn((input: SkillsRequestV1): SkillsResultV1 => {
      calls.push({ method: "skills_preview", input });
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
            ...unit.extraSkills
              .filter((skillId) => skillId !== "global-agent-guardrails" && skillId !== (unit.role === "planner" ? "plan-wave" : "tdd"))
              .map((skillId) => ({
                id: skillId,
                name: skillId,
                scope: "plugin",
                path: `/internal/should-never-appear-in-ui/extra/${skillId}/SKILL.md`,
                sha256: "f".repeat(64),
                reason: "extra" as const,
              })),
          ],
        })),
      };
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

    // Trigger 4-role preview via explicit skills_preview RPC (BBP-154)
    fireEvent.click(within(section).getByRole("button", { name: en.skillEditors.preview }));
    await waitFor(() => {
      expect(harness.rpc.skills_preview).toHaveBeenCalled();
    });
    expect(harness.rpc.skills_resolve).not.toHaveBeenCalled();
    const resolveArg = harness.rpc.skills_preview.mock.calls[0]![0] as SkillsRequestV1;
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

  it("passes unsaved draft skills as extraSkills in previewRoles and previewProject before saving (BBP-147)", async () => {
    const harness = makeIntegrationHarness();
    const view = await mountIntegration(harness.rpc);

    // 1. Role preview with unsaved draft
    fireEvent.click(view.getByTestId("tab-button-team"));
    const teamSection = await view.findByTestId("team-role-skills-section");
    await waitFor(() => {
      expect(within(teamSection).queryByText(en.skillEditors.unavailable)).toBeNull();
    });

    const sideFindingsBox = within(teamSection).getByLabelText(/side-findings/i) as HTMLInputElement;
    fireEvent.click(sideFindingsBox);
    fireEvent.click(within(teamSection).getByRole("button", { name: en.skillEditors.preview }));

    await waitFor(() => {
      expect(harness.rpc.skills_preview).toHaveBeenCalledTimes(1);
    });
    const roleResolveArg = harness.rpc.skills_preview.mock.calls[0]![0] as SkillsRequestV1;
    const workerUnit = roleResolveArg.units.find((u) => u.role === "worker");
    const reviewerUnit = roleResolveArg.units.find((u) => u.role === "reviewer");
    expect(workerUnit?.extraSkills).toEqual(["tdd", "side-findings"]);
    expect(reviewerUnit?.extraSkills).toEqual([]);
    const teamResolvedList = within(teamSection).getByRole("list", { name: en.skillEditors.effective });
    expect(teamResolvedList.textContent).toContain("side-findings");
    expect(harness.rpc.profiles_update).not.toHaveBeenCalled();

    // 2. Project preview with unsaved draft
    fireEvent.click(view.getByTestId("tab-button-projects"));
    const projectSection = await view.findByTestId("project-skills-section");
    await waitFor(() => {
      expect(within(projectSection).queryByText(en.skillEditors.unavailable)).toBeNull();
    });

    const tddBox = within(projectSection).getByLabelText(/^tdd/i) as HTMLInputElement;
    fireEvent.click(tddBox);
    fireEvent.click(within(projectSection).getByRole("button", { name: en.skillEditors.preview }));

    await waitFor(() => {
      expect(harness.rpc.skills_preview).toHaveBeenCalledTimes(2);
    });
    expect(harness.rpc.skills_resolve).not.toHaveBeenCalled();
    const projectResolveArg = harness.rpc.skills_preview.mock.calls[1]![0] as SkillsRequestV1;
    expect(projectResolveArg.bbProjectId).toBe("alpha-project");
    expect(projectResolveArg.environmentId).toBe("portable-package");
    expect(projectResolveArg.units[0]?.extraSkills).toEqual(["side-findings", "tdd"]);
    const projectResolvedList = within(projectSection).getByRole("list", { name: en.skillEditors.effective });
    expect(projectResolvedList.textContent).toContain("tdd");
    expect(harness.rpc.profiles_update).not.toHaveBeenCalled();
  });

  it("exposes previewProject RPC failures in projectSkills.error and forwards explicit environmentId (BBP-145/BBP-154)", async () => {
    const harness = makeIntegrationHarness();
    harness.rpc.skills_preview = vi.fn(() => Promise.reject(new Error("Catalog unavailable for preview")));

    let latestProjectSkills: ReturnType<typeof useSkillProfiles>["projectSkills"];
    function Probe() {
      const hook = useSkillProfiles();
      latestProjectSkills = hook.projectSkills;
      return <div data-testid="probe-error">{hook.projectSkills?.error ?? ""}</div>;
    }

    const view = renderSlot(
      {
        id: "probe-skills",
        title: "Probe",
        component: () => (
          <HarnessProvider>
            <Probe />
          </HarnessProvider>
        ),
      } as never,
      {} as never,
      { rpc: harness.rpc as never },
    );

    await waitFor(() => {
      expect(latestProjectSkills).toBeDefined();
    });

    latestProjectSkills!.onPreview(
      "proj_demo",
      { selected: ["tdd", "tdd", "../bad"], env: { program: "", args: [] } },
      "env_custom_1",
    );

    await waitFor(() => {
      expect(view.getByTestId("probe-error").textContent).toContain("Catalog unavailable for preview");
    });

    expect(harness.rpc.skills_preview).toHaveBeenCalledWith(
      expect.objectContaining({
        bbProjectId: "proj_demo",
        environmentId: "env_custom_1",
        units: [expect.objectContaining({ extraSkills: ["tdd"] })],
      }),
    );
    expect(harness.rpc.skills_resolve).not.toHaveBeenCalled();
  });

  it("renders projectSkills.error inside ProjectsTab project-skills-section when preview or save fails (BBP-153)", async () => {
    const harness = makeIntegrationHarness();
    harness.rpc.skills_preview = vi.fn(() => Promise.reject(new Error("Project preview catalog offline")));
    const view = await mountIntegration(harness.rpc);

    fireEvent.click(view.getByTestId("tab-button-projects"));
    const projectSection = await view.findByTestId("project-skills-section");
    await waitFor(() => {
      expect(within(projectSection).queryByText(en.skillEditors.unavailable)).toBeNull();
    });

    fireEvent.click(within(projectSection).getByRole("button", { name: en.skillEditors.preview }));

    await waitFor(() => {
      expect(within(projectSection).getByRole("alert").textContent).toContain("Project preview catalog offline");
    });
  });

  it("resolves real project portable preview end-to-end via createHarnessService without calling bb environment show (BBP-145)", async () => {
    const kvMap = new Map<string, unknown>();
    const kv: KvLike = {
      async get<T>(key: string) { return kvMap.get(key) as T | undefined; },
      async set(key, value) { kvMap.set(key, structuredClone(value)); },
    };
    const store = createHarnessStore(kv);
    const bbJsonSpy = vi.fn(() => Promise.reject(new Error("bb environment show should not be called for portable-package")));
    const service = createHarnessService({
      store,
      pluginDir: process.cwd(),
      runBbJson: bbJsonSpy,
    });

    await service.profiles_update({
      expectedRevision: 0,
      patch: {
        projects: {
          proj_demo: {
            skills: { always: ["side-findings"], byDomain: {} },
          },
        },
      },
    });

    const resolved = await service.skills_preview({
      version: 1,
      bbProjectId: "proj_demo",
      environmentId: "portable-package",
      units: [
        {
          unitKey: "preview:proj_demo",
          role: "worker",
          kind: "code",
          tier: "T2",
          domain: "general",
          providerId: "generic",
          isBug: false,
          extraSkills: ["tdd"],
        },
      ],
    });

    expect(bbJsonSpy).not.toHaveBeenCalled();
    expect(resolved.bbProjectId).toBe("proj_demo");
    const unit = resolved.units[0];
    expect(unit && "skills" in unit).toBe(true);
    if (unit && "skills" in unit) {
      const names = unit.skills.map((s) => s.name);
      expect(names).toContain("global-agent-guardrails");
      expect(names).toContain("side-findings");
      expect(names).toContain("tdd");
    }

    // Non-portable environmentId remains strict and fails closed via loadSkillCatalog / bbJsonRunner
    await expect(
      service.skills_resolve({
        version: 1,
        bbProjectId: "proj_demo",
        environmentId: "env_real_1",
        units: [
          {
            unitKey: "preview:proj_demo",
            role: "worker",
            kind: "code",
            tier: "T2",
            domain: "general",
            providerId: "generic",
            isBug: false,
            extraSkills: [],
          },
        ],
      }),
    ).rejects.toThrow();
    expect(bbJsonSpy).toHaveBeenCalled();
  });

  it("allows draft extraSkills from a valid real-environment catalog during preview while keeping normal resolution strict (BBP-145/BBP-147)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-real-env-preview-"));
    try {
      const envRoot = join(dir, "env-demo");
      const pluginRoot = join(dir, "plugin");
      await mkdir(envRoot, { recursive: true });
      const slugs = ["global-agent-guardrails", "side-findings", "tdd", "cross-review"] as const;
      for (const slug of slugs) {
        await mkdir(join(pluginRoot, "skills", slug), { recursive: true });
        await writeFile(
          join(pluginRoot, "skills", slug, "SKILL.md"),
          `---\nname: ${slug}\ndescription: Bundled ${slug}\n---\n# ${slug}\n`,
          "utf8",
        );
      }

      const runBbJson = vi.fn(async (args: string[]) => {
        if (args[0] === "environment" && args[1] === "show" && args[2] === "env_demo") {
          return JSON.stringify({
            id: "env_demo",
            projectId: "proj_demo",
            hostId: "host-local-1",
            path: envRoot,
            status: "ready",
          });
        }
        if (args[0] === "skill" && args[1] === "list") {
          return JSON.stringify({
            skills: slugs.map((slug) => ({
              id: `plugin:${slug}`,
              name: slug,
              scope: "plugin",
              providers: [],
              filePath: join(pluginRoot, "skills", slug, "SKILL.md"),
            })),
          });
        }
        throw new Error(`Unexpected bb call: ${args.join(" ")}`);
      });

      const kvMap = new Map<string, unknown>();
      const kv: KvLike = {
        async get<T>(key: string) { return kvMap.get(key) as T | undefined; },
        async set(key, value) { kvMap.set(key, structuredClone(value)); },
      };
      const store = createHarnessStore(kv);
      const service = createHarnessService({
        store,
        pluginDir: pluginRoot,
        runBbJson,
        localHostId: "host-local-1",
      });

      await service.profiles_update({
        expectedRevision: 0,
        patch: {
          projects: {
            proj_demo: {
              skills: { always: ["side-findings"], byDomain: {} },
            },
          },
        },
      });

      // Explicit skills_preview RPC accepts draft extra skill present in the loaded catalog
      const previewResult = await service.skills_preview({
        version: 1,
        bbProjectId: "proj_demo",
        environmentId: "env_demo",
        units: [
          {
            unitKey: "preview:proj_demo",
            role: "worker",
            kind: "code",
            tier: "T2",
            domain: "general",
            providerId: "generic",
            isBug: false,
            extraSkills: ["cross-review"],
          },
        ],
      });

      expect(runBbJson).toHaveBeenCalledWith(["environment", "show", "env_demo", "--json"]);
      const previewUnit = previewResult.units[0];
      expect(previewUnit && "skills" in previewUnit).toBe(true);
      if (previewUnit && "skills" in previewUnit) {
        const names = previewUnit.skills.map((s) => s.name);
        expect(names).toContain("global-agent-guardrails");
        expect(names).toContain("side-findings");
        expect(names).toContain("tdd");
        expect(names).toContain("cross-review");
      }

      // skills_resolve stays strict regardless of unitKey prefix ("preview:..." must NEVER widen policy)
      const strictPreviewKeyResult = await service.skills_resolve({
        version: 1,
        bbProjectId: "proj_demo",
        environmentId: "env_demo",
        units: [
          {
            unitKey: "preview:proj_demo",
            role: "worker",
            kind: "code",
            tier: "T2",
            domain: "general",
            providerId: "generic",
            isBug: false,
            extraSkills: ["cross-review"],
          },
        ],
      });

      const strictPreviewKeyUnit = strictPreviewKeyResult.units[0];
      expect(strictPreviewKeyUnit && "error" in strictPreviewKeyUnit).toBe(true);
      if (strictPreviewKeyUnit && "error" in strictPreviewKeyUnit) {
        expect(strictPreviewKeyUnit.error.code).toBe("skill_forbidden");
      }

      // Normal (non-preview) unit on the same real environment also keeps strict default-deny extraSkills policy
      const normalResult = await service.skills_resolve({
        version: 1,
        bbProjectId: "proj_demo",
        environmentId: "env_demo",
        units: [
          {
            unitKey: "u1",
            role: "worker",
            kind: "code",
            tier: "T2",
            domain: "general",
            providerId: "generic",
            isBug: false,
            extraSkills: ["cross-review"],
          },
        ],
      });

      const normalUnit = normalResult.units[0];
      expect(normalUnit && "error" in normalUnit).toBe(true);
      if (normalUnit && "error" in normalUnit) {
        expect(normalUnit.error.code).toBe("skill_forbidden");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
