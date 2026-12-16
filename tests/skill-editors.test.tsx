// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ProjectSkillsEditor, RoleSkillsEditor, type SkillOption } from "../src/ui/SkillEditors";
import { en } from "../src/i18n/en";
import { pt } from "../src/i18n/pt";

afterEach(cleanup);

const skills: SkillOption[] = [
  { id: "global:tdd", name: "tdd", domain: "global" },
  { id: "project:tdd", name: "tdd", domain: "project" },
  { id: "global:review", name: "review", domain: "global" },
];

const baseRole = () => ({
  role: "worker", revision: 3, available: skills, selected: ["global:tdd"], resolved: [], onSave: vi.fn(), onPreview: vi.fn(),
});

describe("RoleSkillsEditor", () => {
  it("selects by keyboard-reachable checkboxes and keeps same-name skills distinct", () => {
    const p = baseRole();
    render(<RoleSkillsEditor {...p} />);
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    boxes.forEach((b) => expect(b.tabIndex).toBeGreaterThanOrEqual(0));
    expect(boxes.map((b) => b.checked)).toEqual([true, false, false]);
    fireEvent.click(boxes[1]!);
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, true, false]);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));
    expect(p.onSave).toHaveBeenCalledWith(["global:tdd", "project:tdd"], 3);
  });

  it("cancel discards the draft and save is disabled when clean", () => {
    render(<RoleSkillsEditor {...baseRole()} />);
    const save = screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getAllByRole("checkbox")[2]!);
    expect(save.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.cancel }));
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, false, false]);
  });

  it("keeps the draft per profile when switching role", () => {
    const p = baseRole();
    const { rerender } = render(<RoleSkillsEditor {...p} />);
    fireEvent.click(screen.getAllByRole("checkbox")[2]!);
    rerender(<RoleSkillsEditor {...p} role="reviewer" selected={[]} />);
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([false, false, false]);
    rerender(<RoleSkillsEditor {...p} />);
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, false, true]);
  });

  it("flags a stale revision and blocks saving", () => {
    const p = baseRole();
    const { rerender } = render(<RoleSkillsEditor {...p} />);
    fireEvent.click(screen.getAllByRole("checkbox")[2]!);
    rerender(<RoleSkillsEditor {...p} revision={4} />);
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.stale);
    expect((screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.cancel }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("allows a second edit after a save was acknowledged with a new revision", () => {
    const p = baseRole();
    const { rerender } = render(<RoleSkillsEditor {...p} />);
    fireEvent.click(screen.getAllByRole("checkbox")[2]!);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));
    expect(p.onSave).toHaveBeenLastCalledWith(["global:tdd", "global:review"], 3);
    rerender(<RoleSkillsEditor {...p} revision={4} selected={["global:tdd", "global:review"]} />);
    fireEvent.click(screen.getAllByRole("checkbox")[1]!);
    expect(screen.queryByRole("alert")).toBeNull();
    const save = screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(p.onSave).toHaveBeenLastCalledWith(["global:tdd", "global:review", "project:tdd"], 4);
  });

  it("releases a saved role draft once persisted data matches so a later external update does not reappear as stale", () => {
    const p = baseRole();
    const { rerender } = render(<RoleSkillsEditor {...p} />);
    fireEvent.click(screen.getAllByRole("checkbox")[2]!);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));
    expect(p.onSave).toHaveBeenLastCalledWith(["global:tdd", "global:review"], 3);

    // Server confirms the save with incremented revision and matching selection
    rerender(<RoleSkillsEditor {...p} revision={4} selected={["global:tdd", "global:review"]} />);
    // Later external update changes data and increments revision again
    rerender(<RoleSkillsEditor {...p} revision={5} selected={["global:tdd", "project:tdd"]} />);

    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, true, false]);
    expect((screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("preserves an unsaved role draft and flags stale after an external update", () => {
    const p = baseRole();
    const { rerender } = render(<RoleSkillsEditor {...p} />);
    fireEvent.click(screen.getAllByRole("checkbox")[2]!);
    rerender(<RoleSkillsEditor {...p} revision={4} selected={["global:tdd", "project:tdd"]} />);
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.stale);
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, false, true]);
    expect((screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows empty and unavailable states", () => {
    const { rerender } = render(<RoleSkillsEditor {...baseRole()} available={[]} selected={[]} />);
    expect(screen.getByText(en.skillEditors.noSkills)).toBeTruthy();
    rerender(<RoleSkillsEditor {...baseRole()} unavailable />);
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.unavailable);
    (screen.queryAllByRole("checkbox") as HTMLInputElement[]).forEach((b) => expect(b.disabled).toBe(true));
  });

  it("preview calls only the local callback, never onSave, and renders origin/reason/conflict/missing/domain", () => {
    const p = baseRole();
    render(
      <RoleSkillsEditor
        {...p}
        resolved={[
          { name: "tdd", origin: "project", reason: "override", domain: "project", conflict: "global:tdd" },
          { name: "ghost", origin: "role", reason: "pinned", missing: true },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.preview }));
    expect(p.onPreview).toHaveBeenCalledWith(["global:tdd"]);
    expect(p.onSave).not.toHaveBeenCalled();
    const list = screen.getByRole("list", { name: en.skillEditors.effective });
    const text = list.textContent ?? "";
    for (const w of ["project", "override", "global:tdd", "ghost", "pinned", en.skillEditors.missing]) expect(text).toContain(w);
    expect(screen.getByText(en.skillEditors.previewLocal)).toBeTruthy();
  });
});

const proj = (over = {}) => ({
  projectId: "p1",
  data: { projectId: "p1", revision: 7, selected: [] as string[], env: { program: "node", args: ["a.js", "--x"] } },
  available: skills,
  resolved: [],
  onSave: vi.fn(),
  onPreview: vi.fn(),
  ...over,
});

describe("ProjectSkillsEditor", () => {
  it("keeps program and arguments as separate fields and saves them structurally", () => {
    const p = proj();
    render(<ProjectSkillsEditor {...p} />);
    const program = screen.getByLabelText(en.skillEditors.program) as HTMLInputElement;
    const args = screen.getByLabelText(en.skillEditors.args) as HTMLTextAreaElement;
    expect(program.value).toBe("node");
    expect(args.value).toBe("a.js\n--x");
    fireEvent.change(args, { target: { value: "b.js\n--y\n--z" } });
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));
    expect(p.onSave).toHaveBeenCalledWith({ selected: ["global:tdd"], env: { program: "node", args: ["b.js", "--y", "--z"] } }, 7);
  });

  it("allows a second project edit after a save was acknowledged with a new revision", () => {
    const p = proj();
    const { rerender } = render(<ProjectSkillsEditor {...p} />);
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "bun" } });
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));
    expect((p.onSave as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1]).toBe(7);
    rerender(<ProjectSkillsEditor {...p} data={{ projectId: "p1", revision: 8, selected: [], env: { program: "bun", args: ["a.js", "--x"] } }} />);
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "deno" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));
    expect((p.onSave as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1]).toBe(8);
  });

  it("releases a saved project draft once persisted data matches so a later external update does not reappear as stale", () => {
    const p = proj();
    const { rerender } = render(<ProjectSkillsEditor {...p} />);
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "bun" } });
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    fireEvent.click(screen.getByRole("button", { name: en.skillEditors.save }));

    // Server confirms save
    rerender(<ProjectSkillsEditor {...p} data={{ projectId: "p1", revision: 8, selected: ["global:tdd"], env: { program: "bun", args: ["a.js", "--x"] } }} />);
    // External update changes project data
    rerender(<ProjectSkillsEditor {...p} data={{ projectId: "p1", revision: 9, selected: ["global:review"], env: { program: "deno", args: ["c.js"] } }} />);

    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText(en.skillEditors.program) as HTMLInputElement).value).toBe("deno");
    expect((screen.getByLabelText(en.skillEditors.args) as HTMLTextAreaElement).value).toBe("c.js");
    expect((screen.getAllByRole("checkbox") as HTMLInputElement[]).map((b) => b.checked)).toEqual([false, false, true]);
    expect((screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("preserves an unsaved project draft and flags stale after an external update", () => {
    const p = proj();
    const { rerender } = render(<ProjectSkillsEditor {...p} />);
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "bun" } });
    rerender(<ProjectSkillsEditor {...p} data={{ projectId: "p1", revision: 8, selected: [], env: { program: "deno", args: ["c.js"] } }} />);
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.stale);
    expect((screen.getByLabelText(en.skillEditors.program) as HTMLInputElement).value).toBe("bun");
    expect((screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("ignores a slow read of the previous project", () => {
    const p = proj({ projectId: "p2" });
    render(<ProjectSkillsEditor {...p} />);
    expect(screen.getByText(en.skillEditors.loading)).toBeTruthy();
    expect(screen.queryByLabelText(en.skillEditors.program)).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("validates environment health and blocks saving when invalid", () => {
    render(<ProjectSkillsEditor {...proj()} />);
    const save = screen.getByRole("button", { name: en.skillEditors.save }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "node --inspect" } });
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.healthProgramSpaces);
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "" } });
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.healthProgramRequired);
    fireEvent.change(screen.getByLabelText(en.skillEditors.program), { target: { value: "node" } });
    fireEvent.change(screen.getByLabelText(en.skillEditors.args), { target: { value: "a\n\nb" } });
    expect(screen.getByRole("alert").textContent).toContain(en.skillEditors.healthArgsEmpty);
    fireEvent.change(screen.getByLabelText(en.skillEditors.args), { target: { value: "a\nb" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(screen.getByRole("status")).getByText(en.skillEditors.healthOk)).toBeTruthy();
  });

  it("supports labels in PT", () => {
    render(<ProjectSkillsEditor {...proj()} labels={pt.skillEditors} />);
    expect(screen.getByLabelText(pt.skillEditors.program)).toBeTruthy();
  });
});

describe("i18n", () => {
  it("has tabs.projects and matching skillEditors keys in PT/EN", () => {
    expect(en.tabs.projects).toBe("Projects");
    expect(pt.tabs.projects).toBe("Projectos");
    expect(Object.keys(pt.skillEditors).sort()).toEqual(Object.keys(en.skillEditors).sort());
    for (const k of Object.keys(en.skillEditors) as (keyof typeof en.skillEditors)[]) expect(pt.skillEditors[k].length).toBeGreaterThan(0);
  });
});
