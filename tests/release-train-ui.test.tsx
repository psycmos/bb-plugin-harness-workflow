// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { en } from "../src/i18n/en";
import { pt } from "../src/i18n/pt";
import { ReleaseTrainCard, type TrainView } from "../src/ui/ReleaseTrainCard";
import { INTEGRATION_STRATEGIES, RELEASE_TRAIN_PRESETS, ReleaseTrainSettings, type TrainProjectConfig, type TrainSettingsProject } from "../src/ui/ReleaseTrainSettings";
import { composeProjectsById, ProjectsView, type DiscoveryController, type ProjectSkillsController, type ReleaseTrainController } from "../src/ui/ProjectsTab";
import type { DiscoveryProjectView } from "../src/ui/shared";

afterEach(cleanup);

const train = (over: Partial<TrainView> = {}): TrainView => ({
  projectId: "p1", projectName: "Alpha", mode: "auto", state: "collecting", collected: 2, maxLots: 6,
  paused: false, guards: [], localTruthMinutes: null,
  lots: [{ id: "l1", taskKey: "T-1", headSha: "abcdef1234567", risk: "code-only", ageMinutes: 3, mergeTreeOk: true }],
  ...over,
});
const handlers = () => ({ onFlush: vi.fn(), onTogglePause: vi.fn(), onExcludeLot: vi.fn(), onPromoteLot: vi.fn() });

describe("ReleaseTrainCard", () => {
  it("renders state, lot and fires the one-click actions", () => {
    const h = handlers();
    render(<ReleaseTrainCard trains={[train()]} {...h} />);
    expect(screen.getByText("Collecting 2/6")).toBeTruthy();
    expect(screen.getByText("abcdef1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Dispatch now/ }));
    fireEvent.click(screen.getByRole("button", { name: /Hold/ }));
    fireEvent.click(screen.getByRole("button", { name: /Exclude T-1/ }));
    fireEvent.click(screen.getByRole("button", { name: /Urgent T-1/ }));
    expect(h.onFlush).toHaveBeenCalledWith("p1");
    expect(h.onTogglePause).toHaveBeenCalledWith("p1", true);
    expect(h.onExcludeLot).toHaveBeenCalledWith("p1", "l1");
    expect(h.onPromoteLot).toHaveBeenCalledWith("p1", "l1");
  });

  it("shows guards only when configured and the local-only alert", () => {
    const h = handlers();
    const { rerender } = render(<ReleaseTrainCard trains={[train()]} {...h} />);
    expect(screen.queryAllByRole("listitem", { name: /ok|fail/ })).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<ReleaseTrainCard trains={[train({ guards: [{ id: "g", label: "CI", ok: false }], localTruthMinutes: 42, paused: true })]} {...h} />);
    expect(screen.getByLabelText("CI: fail")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("LOCAL ONLY for 42 min");
    expect(screen.getByRole("button", { name: /Resume/ })).toBeTruthy();
  });

  it("shows the empty state when every train is off", () => {
    render(<ReleaseTrainCard trains={[train({ mode: "off" })]} {...handlers()} />);
    expect(screen.getByRole("status")).toBeTruthy();
  });
});

const cfg: TrainProjectConfig = {
  mode: "off", executor: "deterministic-git", crew: "", memberAddress: "", graphId: "", modelOverride: "", externalProgram: "", externalArgs: "", externalTimeoutMs: 300000, strategy: "streaming-train-pr",
  minLots: 2, maxLots: 8, maxWaitMinutes: 15, quiescenceSeconds: 60, riskGlobs: "", attestation: true,
  bisect: true, syncFfOnly: true, blackouts: "", guards: "", verifyCommand: "",
};
const projects: TrainSettingsProject[] = [{ id: "p1", name: "Alpha", config: cfg }];

describe("ReleaseTrainSettings", () => {
  it("standalone offers no crew/graph executors", () => {
    render(<ReleaseTrainSettings projects={projects} capabilities={{ mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] }} onSaveProject={vi.fn()} onResetProject={vi.fn()} />);
    const options = Array.from(screen.getByLabelText("Delivery executor").querySelectorAll("option")).map((o) => o.textContent);
    expect(options).toContain("Deterministic Git/PR");
    expect(options).not.toContain("Crew member");
    expect(options).not.toContain("Graph");
  });

  it("enhanced lists discovered crews and saves applied presets", () => {
    const save = vi.fn();
    render(<ReleaseTrainSettings projects={projects} capabilities={{ mode: "enhanced", availableCrewIntegrators: ["crew-a"], availableGraphs: ["g1"] }} onSaveProject={save} onResetProject={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Delivery executor"), { target: { value: "crew-member" } });
    expect(screen.getByRole("option", { name: "crew-a" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Quick preset"), { target: { value: "streaming-train" } });
    expect((screen.getByLabelText("Mode") as HTMLSelectElement).value).toBe("auto");
    expect((screen.getByLabelText("Maximum lots") as HTMLInputElement).value).toBe("6");
    fireEvent.change(screen.getByLabelText("Crew"), { target: { value: "core" } });
    fireEvent.change(screen.getByLabelText("Crew integrator"), { target: { value: "crew-a" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).toHaveBeenCalledWith("p1", expect.objectContaining({ mode: "auto", maxLots: 6, executor: "crew-member", crew: "core", memberAddress: "crew-a" }));
  });

  it("warns on direct-main and supports reset", () => {
    const reset = vi.fn();
    render(<ReleaseTrainSettings projects={projects} capabilities={{ mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] }} onSaveProject={vi.fn()} onResetProject={reset} />);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("Git strategy"), { target: { value: "direct-main" } });
    expect(screen.getByRole("alert").textContent).toContain("skips review");
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(reset).toHaveBeenCalledWith("p1");
  });

  it("uses the validated policy ids for presets and strategies", () => {
    expect(Object.keys(RELEASE_TRAIN_PRESETS).sort()).toEqual(["direct", "off", "propose-manual", "streaming-train"]);
    expect(INTEGRATION_STRATEGIES).toEqual(["streaming-train-pr", "streaming-train-burst-prs", "local-merge-push", "direct-main"]);
    render(<ReleaseTrainSettings projects={projects} capabilities={{ mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] }} onSaveProject={vi.fn()} onResetProject={vi.fn()} />);
    const strategies = Array.from(screen.getByLabelText("Git strategy").querySelectorAll("option")).map((o) => (o as HTMLOptionElement).value);
    expect(strategies).toEqual([...INTEGRATION_STRATEGIES]);
  });

  it("applies the direct preset with the policy window", () => {
    render(<ReleaseTrainSettings projects={projects} capabilities={{ mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] }} onSaveProject={vi.fn()} onResetProject={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Quick preset"), { target: { value: "direct" } });
    expect((screen.getByLabelText("Git strategy") as HTMLSelectElement).value).toBe("local-merge-push");
    expect((screen.getByLabelText("Quiescence (s)") as HTMLInputElement).value).toBe("0");
  });

  it("requires the fields each executor needs and blocks invalid saves", () => {
    const save = vi.fn();
    render(<ReleaseTrainSettings projects={projects} capabilities={{ mode: "enhanced", availableCrewIntegrators: ["crew-a"], availableGraphs: ["g1"] }} onSaveProject={save} onResetProject={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Delivery executor"), { target: { value: "crew-member" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Crew");
    fireEvent.change(screen.getByLabelText("Delivery executor"), { target: { value: "external-command" } });
    fireEvent.change(screen.getByLabelText("Program"), { target: { value: "ship" } });
    fireEvent.change(screen.getByLabelText("Arguments (one per line)"), { target: { value: "--x" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).toHaveBeenCalledWith("p1", expect.objectContaining({ executor: "external-command", externalProgram: "ship", externalArgs: "--x" }));
    fireEvent.change(screen.getByLabelText("Maximum lots"), { target: { value: "13" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("auto-selects the single available graph when switching to graph-studio-flow and allows immediate save", () => {
    const save = vi.fn();
    render(
      <ReleaseTrainSettings
        projects={projects}
        capabilities={{ mode: "enhanced", availableCrewIntegrators: [], availableGraphs: ["flow-only"] }}
        onSaveProject={save}
        onResetProject={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Delivery executor"), { target: { value: "graph-studio-flow" } });
    const graphSelect = screen.getByLabelText("Graph") as HTMLSelectElement;
    expect(graphSelect.value).toBe("flow-only");
    expect(Array.from(graphSelect.options).map((option) => option.value)).toEqual(["", "flow-only"]);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).toHaveBeenCalledWith("p1", expect.objectContaining({ executor: "graph-studio-flow", graphId: "flow-only" }));
  });
});

function makeDiscovery(over: Partial<DiscoveryProjectView> & { prefix: string }): DiscoveryProjectView {
  return {
    name: null,
    discovered: true,
    stored: false,
    enabled: false,
    bbProjectId: null,
    repo: null,
    verifyCmdDefault: null,
    ...over,
  };
}

function makeDiscoveryController(projects: DiscoveryProjectView[]): DiscoveryController {
  return {
    projects,
    warnings: [],
    error: null,
    busy: false,
    refresh: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
    reset: vi.fn(),
  };
}

function makeTrainController(projects: TrainSettingsProject[]): ReleaseTrainController {
  return {
    projects,
    capabilities: { mode: "standalone", availableCrewIntegrators: [], availableGraphs: [] },
    busy: false,
    error: null,
    onSaveProject: vi.fn(),
    onResetProject: vi.fn(),
  };
}

function makeTenProjects() {
  const discoveryProjects: DiscoveryProjectView[] = Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1;
    return makeDiscovery({
      prefix: `P${n}`,
      name: `Project ${n}`,
      bbProjectId: `proj-${n}`,
      repo: `/work/proj-${n}`,
    });
  });
  const trainProjects: TrainSettingsProject[] = Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `proj-${n}`,
      name: `Project ${n}`,
      config: { ...cfg, minLots: (n % 3) + 1 },
    };
  });
  const skillsDataByProjectId = Object.fromEntries(
    Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 1;
      return [
        `proj-${n}`,
        { projectId: `proj-${n}`, revision: n, selected: n === 1 ? ["global:tdd"] : [], env: { program: `node-${n}`, args: [] } },
      ];
    }),
  );
  return { discoveryProjects, trainProjects, skillsDataByProjectId };
}

describe("ProjectsView (controlled)", () => {
  it("renders ten projects with a single editor per section for the selected project and supports search", () => {
    const { discoveryProjects, trainProjects, skillsDataByProjectId } = makeTenProjects();
    const projectSkills: ProjectSkillsController = {
      dataByProjectId: skillsDataByProjectId,
      available: [{ id: "global:tdd", name: "tdd", domain: "global" }],
      resolvedByProjectId: {},
      onSave: vi.fn(),
    };
    render(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={makeTrainController(trainProjects)}
        projectSkills={projectSkills}
      />,
    );

    const list = screen.getByRole("list", { name: "Projects" });
    expect(within(list).getAllByRole("button")).toHaveLength(10);

    // Only one editor per section for the selected project (proj-1)
    const detail = screen.getByTestId("project-detail");
    expect(within(detail).getAllByTestId(/^discovery-project-/)).toHaveLength(1);
    expect(within(detail).getByTestId("discovery-project-P1")).toBeTruthy();
    const rtSection = within(detail).getByTestId("release-train-settings-section");
    expect(rtSection.querySelectorAll("form")).toHaveLength(1);
    expect(within(rtSection).getByRole("form", { name: "Project 1" })).toBeTruthy();
    expect(within(detail).getAllByRole("region", { name: en.skillEditors.projectTitle })).toHaveLength(1);
    expect((within(detail).getByLabelText(en.skillEditors.program) as HTMLInputElement).value).toBe("node-1");

    // Search filters the 10 projects and selects matching project
    const search = screen.getByRole("searchbox", { name: "Search projects" });
    fireEvent.change(search, { target: { value: "Project 7" } });
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(list).getByRole("button", { name: /Project 7/ }));
    expect(within(screen.getByTestId("project-detail")).getByTestId("discovery-project-P7")).toBeTruthy();
    expect((within(screen.getByTestId("project-detail")).getByLabelText(en.skillEditors.program) as HTMLInputElement).value).toBe("node-7");
  });

  it("opens a single project directly without requiring a list selection click", () => {
    const discovery = makeDiscoveryController([
      makeDiscovery({ prefix: "SOLO", name: "Solo App", bbProjectId: "solo-1", repo: "/work/solo" }),
    ]);
    const releaseTrain = makeTrainController([{ id: "solo-1", name: "Solo App", config: cfg }]);
    render(<ProjectsView locale="en" m={en} discovery={discovery} releaseTrain={releaseTrain} />);
    const detail = screen.getByTestId("project-detail");
    expect(within(detail).getByTestId("discovery-project-SOLO")).toBeTruthy();
    expect(within(detail).getByRole("form", { name: "Solo App" })).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("attaches aliases to the same project id and keeps orphan prefixes out of the project-id list", () => {
    const composed = composeProjectsById(
      [
        makeDiscovery({ prefix: "AAA", name: "Alpha", bbProjectId: "p1", repo: "/work/alpha" }),
        makeDiscovery({ prefix: "BBB", name: "Alpha Alias", bbProjectId: "p1", repo: "/work/alpha" }),
        makeDiscovery({ prefix: "ORPH", name: "Unlinked", bbProjectId: null, repo: "/work/orph" }),
      ],
      [{ id: "p1", name: "Alpha", config: cfg }],
    );
    expect(composed.projects).toHaveLength(1);
    expect(composed.projects[0]!.id).toBe("p1");
    expect(composed.projects[0]!.prefixes).toEqual(["AAA", "BBB"]);
    expect(composed.unlinkedPrefixes.map((u) => u.prefix)).toEqual(["ORPH"]);

    const discovery = makeDiscoveryController([
      makeDiscovery({ prefix: "AAA", name: "Alpha", bbProjectId: "p1", repo: "/work/alpha" }),
      makeDiscovery({ prefix: "BBB", name: "Alpha Alias", bbProjectId: "p1", repo: "/work/alpha" }),
      makeDiscovery({ prefix: "ORPH", name: "Unlinked", bbProjectId: null, repo: "/work/orph" }),
    ]);
    render(
      <ProjectsView
        locale="en"
        m={en}
        discovery={discovery}
        releaseTrain={makeTrainController([{ id: "p1", name: "Alpha", config: cfg }])}
      />,
    );
    const unlinked = screen.getByTestId("unlinked-prefixes-section");
    expect(within(unlinked).getByTestId("discovery-project-ORPH")).toBeTruthy();
    // Explicitly associate ORPH with p1
    fireEvent.change(within(unlinked).getByLabelText("Link ORPH to project"), { target: { value: "p1" } });
    fireEvent.click(within(unlinked).getByRole("button", { name: "Save ORPH" }));
    expect(discovery.upsert).toHaveBeenCalledWith(expect.objectContaining({ prefix: "ORPH", bbProjectId: "p1" }));
  });

  it("saving or resetting Release Train does not alter discovery, and switching projects does not mix drafts", () => {
    const { discoveryProjects, trainProjects, skillsDataByProjectId } = makeTenProjects();
    const discovery = makeDiscoveryController(discoveryProjects.slice(0, 2));
    const releaseTrain = makeTrainController(trainProjects.slice(0, 2));
    const projectSkills: ProjectSkillsController = {
      dataByProjectId: skillsDataByProjectId,
      available: [{ id: "global:tdd", name: "tdd", domain: "global" }],
      resolvedByProjectId: {},
      onSave: vi.fn(),
    };
    render(
      <ProjectsView
        locale="en"
        m={en}
        discovery={discovery}
        releaseTrain={releaseTrain}
        projectSkills={projectSkills}
      />,
    );

    // Edit unsaved drafts in proj-1 (discovery repo, release train preset, skills program)
    const detail = screen.getByTestId("project-detail");
    fireEvent.change(within(detail).getByLabelText("P1 repository"), { target: { value: "/work/dirty-p1" } });
    fireEvent.change(within(detail).getByLabelText("Quick preset"), { target: { value: "streaming-train" } });
    fireEvent.change(within(detail).getByLabelText(en.skillEditors.program), { target: { value: "dirty-prog" } });

    // Save & reset Release Train -> must NOT call discovery handlers
    const rtSection = within(detail).getByTestId("release-train-settings-section");
    fireEvent.click(within(rtSection).getByRole("button", { name: "Save project" }));
    fireEvent.click(within(rtSection).getByRole("button", { name: "Reset project" }));
    expect(releaseTrain.onSaveProject).toHaveBeenCalledTimes(1);
    expect(releaseTrain.onResetProject).toHaveBeenCalledTimes(1);
    expect(discovery.upsert).not.toHaveBeenCalled();
    expect(discovery.remove).not.toHaveBeenCalled();
    expect(discovery.reset).not.toHaveBeenCalled();

    // Switch to proj-2 -> none of proj-1's unsaved drafts leak into proj-2
    fireEvent.click(screen.getByTestId("project-item-proj-2"));
    const detail2 = screen.getByTestId("project-detail");
    expect((within(detail2).getByLabelText("P2 repository") as HTMLInputElement).value).toBe("/work/proj-2");
    expect((within(detail2).getByLabelText("Mode") as HTMLSelectElement).value).toBe("off");
    expect((within(detail2).getByLabelText(en.skillEditors.program) as HTMLInputElement).value).toBe("node-2");
  });

  it("renders disabled ProjectSkillsEditor until wired and supports PT localization", () => {
    const discovery = makeDiscoveryController([
      makeDiscovery({ prefix: "P1", name: "Projecto 1", bbProjectId: "proj-1", repo: "/work/p1" }),
      makeDiscovery({ prefix: "P2", name: "Projecto 2", bbProjectId: "proj-2", repo: "/work/p2" }),
    ]);
    render(<ProjectsView locale="pt" m={pt} discovery={discovery} releaseTrain={null} />);
    expect(screen.getByRole("searchbox", { name: "Pesquisar projectos" })).toBeTruthy();
    const skillsSection = screen.getByTestId("project-skills-section");
    expect(within(skillsSection).getByRole("alert").textContent).toContain(pt.skillEditors.unavailable);
    expect((within(skillsSection).getByLabelText(pt.skillEditors.program) as HTMLInputElement).disabled).toBe(true);
  });
});
