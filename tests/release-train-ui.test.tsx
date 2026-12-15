// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ReleaseTrainCard, type TrainView } from "../src/ui/ReleaseTrainCard";
import { ReleaseTrainSettings, type TrainProjectConfig, type TrainSettingsProject } from "../src/ui/ReleaseTrainSettings";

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
  mode: "off", executor: "deterministic-git", crewMember: "", graphId: "", strategy: "streaming-train-pr",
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
    fireEvent.change(screen.getByLabelText("Quick preset"), { target: { value: "fast" } });
    expect((screen.getByLabelText("Mode") as HTMLSelectElement).value).toBe("auto");
    expect((screen.getByLabelText("Maximum lots") as HTMLInputElement).value).toBe("4");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).toHaveBeenCalledWith("p1", expect.objectContaining({ mode: "auto", maxLots: 4, executor: "crew-member" }));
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
});
