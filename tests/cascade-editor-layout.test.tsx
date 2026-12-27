// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, within } from "@testing-library/react";
import { CascadeEditor } from "../src/ui/CascadeEditor";
import { getMessages } from "../src/i18n/index";
import type { CatalogModelLike } from "../src/ui/shared";
import type { ViewCascades } from "../src/engine/cascade";

afterEach(cleanup);

const MODELS: CatalogModelLike[] = [
  {
    id: "claude-code/claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    provider: "claude-code",
    lab: "anthropic",
    supportedReasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
    supportedServiceTiers: [],
  },
  {
    id: "codex/gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    provider: "codex",
    lab: "openai",
    supportedReasoningEfforts: ["low", "medium", "high", "max"],
    defaultReasoningEffort: "medium",
    supportedServiceTiers: ["fast", "default"],
  },
  {
    id: "codex/gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    provider: "codex",
    lab: "openai",
    supportedReasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
    supportedServiceTiers: ["fast", "default"],
  },
];

const CASCADES: ViewCascades = {
  workerCascade: [
    { modelId: "claude-code/claude-sonnet-5-5", enabled: true, reasoningEffort: "medium" },
    { modelId: "codex/gpt-6.2-sol", enabled: true, reasoningEffort: "medium", serviceTier: "fast" },
  ],
  reserveCascade: [],
  reviewerCascade: [
    { modelId: "codex/gpt-6.3-astra", enabled: true, reasoningEffort: "medium", serviceTier: "fast" },
  ],
  director: [],
  planner: [],
  reviewerSubstitutes: [],
};

describe("CascadeEditor layout (BBP-247)", () => {
  it("stacks text block and controls row vertically so the speed selector never squeezes the model text", () => {
    const m = getMessages("pt");
    const view = render(
      <CascadeEditor
        cascades={CASCADES}
        source="stored"
        models={MODELS}
        labels={m.teamAndTemplates.cascade}
        locale="pt"
        quotaByModel={{
          "claude-code/claude-sonnet-5-5": { poolKey: "claude", reservePercent: 80 },
          "codex/gpt-6.2-sol": { poolKey: "codex", reservePercent: 80 },
          "codex/gpt-6.3-astra": { poolKey: "codex", reservePercent: 80 },
        }}
        poolCapacity={{
          available: true,
          pools: [{ poolKey: "codex", usedPercent: 32, readyAccounts: 2 }],
        }}
        busy={false}
        onSave={vi.fn()}
        onReset={vi.fn()}
      />,
    );

    const editor = view.getByTestId("cascade-editor");
    const rows = editor.querySelectorAll("ol > li");
    expect(rows.length).toBe(3);

    for (const row of Array.from(rows)) {
      expect(row.className).toContain("flex-col");
      const textBlock = within(row as HTMLElement).getByTestId("cascade-row-text");
      const controlsRow = within(row as HTMLElement).getByTestId("cascade-row-controls");
      expect(textBlock.parentElement).not.toBe(controlsRow);
      expect(controlsRow.contains(textBlock)).toBe(false);
    }

    // Verify both rows with and without speed selector preserve order and full text
    const workerSection = within(editor).getByRole("region", { name: m.teamAndTemplates.cascade.workerTitle });
    const workerRows = Array.from(workerSection.querySelectorAll("ol > li")) as HTMLElement[];
    expect(within(workerRows[0]).getByTestId("cascade-row-text").textContent).toContain("Claude Sonnet 5.5");
    expect(within(workerRows[0]).getByTestId("cascade-row-text").textContent).toContain("claude-code/claude-sonnet-5-5");
    expect(within(workerRows[0]).getByTestId("cascade-row-text").textContent).toContain("Quota sem leitura · Reserva 80%");
    expect(within(workerRows[0]).queryByLabelText(/Velocidade/i)).toBeNull();

    expect(within(workerRows[1]).getByTestId("cascade-row-text").textContent).toContain("GPT-6.2 Sol");
    expect(within(workerRows[1]).getByTestId("cascade-row-text").textContent).toContain("codex/gpt-6.2-sol");
    expect(within(workerRows[1]).getByTestId("cascade-row-text").textContent).toContain("codex · Quota 32% · Reserva 80%");
    expect(within(workerRows[1]).getByTestId("cascade-row-controls").querySelectorAll("select").length).toBe(2);
  });
});
