// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHarnessCli } from "../src/cli/index";
import { DEFAULT_EXECUTION_POLICY, executionPolicyFields } from "../src/engine/model-catalog";
import { getMessages } from "../src/i18n";
import { createHarnessStore } from "../src/server/storage";
import { createHarnessService } from "../server";
import { ParametersTab } from "../src/ui/ParametersTab";
import { HarnessProvider, type TeamResult } from "../src/ui/shared";

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

function makeService() {
  const kv = memoryKv();
  const store = createHarnessStore(kv, vi.fn());
  const service = createHarnessService({ store });
  return { service, store };
}

function makeFakeTeam(overrides: Record<string, unknown> = {}): TeamResult {
  return {
    activeTemplateId: "balanced",
    roleOverrides: {},
    models: [],
    templates: [],
    roleGuide: [],
    executionPolicy: { ...DEFAULT_EXECUTION_POLICY, ...overrides } as TeamResult["executionPolicy"],
    effectivePolicy: {
      triager: { id: "m1", label: "M1" },
      coordinator: { id: "m1", label: "M1" },
      reviewer: { id: "m1", label: "M1" },
      integrator: { id: "m1", label: "M1" },
      worker: { id: "m1", label: "M1" },
      arbiter: { id: "m1", label: "M1" },
    } as unknown as TeamResult["effectivePolicy"],
  };
}

afterEach(() => {
  cleanup();
});

describe("HAR-646 P1 · campos do posto de classificação à entrada", () => {
  it("A-646-P1-1: os 4 campos existem com omissões off/0.6/2/3 e source default sem alterar nenhum outro campo da política", async () => {
    const policy = DEFAULT_EXECUTION_POLICY as Record<string, unknown>;
    expect(policy.intakeTriageMode).toBe("off");
    expect(policy.intakeTriageConfidenceMin).toBe(0.6);
    expect(policy.intakeTriageMaxPerCycle).toBe(2);
    expect(policy.intakeUrgentMaxPerDayPerProject).toBe(3);

    // Outros campos da política mantêm as suas omissões intactas
    expect(policy.dualReview).toBe(false);
    expect(policy.intakeConfidenceMin).toBe(0.6);
    expect(policy.intakeAutoLaunch).toBe(false);
    expect(policy.genericIntakeEnabled).toBe(false);
    expect(policy.genericIntakeMaxPerCycle).toBe(2);

    const { service } = makeService();
    const res = await runHarnessCli(["templates", "--json"], { service, pluginDir: process.cwd() });
    expect(res.exitCode).toBe(0);
    const json = JSON.parse(res.stdout!) as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources: Record<string, string>;
    };
    expect(json.executionPolicy.intakeTriageMode).toBe("off");
    expect(json.executionPolicy.intakeTriageConfidenceMin).toBe(0.6);
    expect(json.executionPolicy.intakeTriageMaxPerCycle).toBe(2);
    expect(json.executionPolicy.intakeUrgentMaxPerDayPerProject).toBe(3);

    expect(json.executionPolicySources.intakeTriageMode).toBe("default");
    expect(json.executionPolicySources.intakeTriageConfidenceMin).toBe("default");
    expect(json.executionPolicySources.intakeTriageMaxPerCycle).toBe("default");
    expect(json.executionPolicySources.intakeUrgentMaxPerDayPerProject).toBe("default");

    const options = executionPolicyFields.keyof().options;
    expect(options).toContain("intakeTriageMode");
    expect(options).toContain("intakeTriageConfidenceMin");
    expect(options).toContain("intakeTriageMaxPerCycle");
    expect(options).toContain("intakeUrgentMaxPerDayPerProject");
  });

  it("A-646-P1-2 (CLI): recusa 0.2, 0.96, 11, 51 e modo fora da lista; aceita shadow, apply e limites válidos", async () => {
    const { service } = makeService();
    const cliOpts = { service, pluginDir: process.cwd() };

    // Valores inválidos recusados
    expect((await runHarnessCli(["templates", "set", "intakeTriageConfidenceMin", "0.2", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeTriageConfidenceMin", "0.96", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeTriageConfidenceMin", "abc", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeTriageMaxPerCycle", "0", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeTriageMaxPerCycle", "11", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeTriageMaxPerCycle", "2.5", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeUrgentMaxPerDayPerProject", "51", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeUrgentMaxPerDayPerProject", "-1", "--json"], cliOpts)).exitCode).toBe(1);
    expect((await runHarnessCli(["templates", "set", "intakeTriageMode", "auto", "--json"], cliOpts)).exitCode).toBe(1);

    // Nada foi alterado após entradas inválidas
    const afterBad = JSON.parse((await runHarnessCli(["templates", "--json"], cliOpts)).stdout!) as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources: Record<string, string>;
    };
    expect(afterBad.executionPolicy.intakeTriageMode).toBe("off");
    expect(afterBad.executionPolicy.intakeTriageConfidenceMin).toBe(0.6);
    expect(afterBad.executionPolicy.intakeTriageMaxPerCycle).toBe(2);
    expect(afterBad.executionPolicy.intakeUrgentMaxPerDayPerProject).toBe(3);
    expect(afterBad.executionPolicySources.intakeTriageMode).toBe("default");

    // Valores válidos aceites: shadow, apply, decimais e 0 urgentes
    expect((await runHarnessCli(["templates", "set", "intakeTriageMode", "shadow", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "intakeTriageConfidenceMin", "0.75", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "intakeTriageMaxPerCycle", "5", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "intakeUrgentMaxPerDayPerProject", "0", "--json"], cliOpts)).exitCode).toBe(0);

    const afterShadow = JSON.parse((await runHarnessCli(["templates", "--json"], cliOpts)).stdout!) as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources: Record<string, string>;
    };
    expect(afterShadow.executionPolicy.intakeTriageMode).toBe("shadow");
    expect(afterShadow.executionPolicy.intakeTriageConfidenceMin).toBe(0.75);
    expect(afterShadow.executionPolicy.intakeTriageMaxPerCycle).toBe(5);
    expect(afterShadow.executionPolicy.intakeUrgentMaxPerDayPerProject).toBe(0);
    expect(afterShadow.executionPolicySources.intakeTriageMode).toBe("stored");
    expect(afterShadow.executionPolicySources.intakeTriageConfidenceMin).toBe("stored");
    expect(afterShadow.executionPolicySources.intakeTriageMaxPerCycle).toBe("stored");
    expect(afterShadow.executionPolicySources.intakeUrgentMaxPerDayPerProject).toBe("stored");

    expect((await runHarnessCli(["templates", "set", "intakeTriageMode", "apply", "--json"], cliOpts)).exitCode).toBe(0);
    const afterApply = JSON.parse((await runHarnessCli(["templates", "--json"], cliOpts)).stdout!) as {
      executionPolicy: Record<string, unknown>;
    };
    expect(afterApply.executionPolicy.intakeTriageMode).toBe("apply");
  });

  it("A-646-P1-2 (UI & i18n): ParametersTab mostra secção intakeReview em PT/EN, selector fechado para modo e valida 0.2, 0.96, 11 e 51", async () => {
    for (const locale of ["pt", "en"] as const) {
      const messages = getMessages(locale);
      const params = messages.parametersAndContracts.parameters as Record<
        string,
        { section: string; label: string; help: { contract: string; raise: string; lower: string; alerts: string } }
      >;
      for (const key of [
        "intakeTriageMode",
        "intakeTriageConfidenceMin",
        "intakeTriageMaxPerCycle",
        "intakeUrgentMaxPerDayPerProject",
      ]) {
        expect(params[key], `falta tradução ${locale} para ${key}`).toBeDefined();
        expect(params[key]!.section).toBe("intakeReview");
        expect(params[key]!.label.length).toBeGreaterThan(3);
        expect(params[key]!.help.contract.length).toBeGreaterThan(10);
        expect(params[key]!.help.raise.length).toBeGreaterThan(5);
        expect(params[key]!.help.lower.length).toBeGreaterThan(5);
        expect(params[key]!.help.alerts.length).toBeGreaterThan(5);
      }
    }

    const ptParams = getMessages("pt").parametersAndContracts.parameters as Record<
      string,
      { label: string }
    >;
    const savedCalls: Array<Record<string, unknown>> = [];
    const fakeTeam = makeFakeTeam();

    const registration = {
      id: "har646-p1-parameters-test",
      component: () => (
        <HarnessProvider>
          <ParametersTab />
        </HarnessProvider>
      ),
    };
    const view = renderSlot(registration as never, {} as never, {
      rpc: {
        get_overview: async () => ({ locale: "pt" }),
        team_get: async () => fakeTeam,
        team_set_execution_policy: async (patch: Record<string, unknown>) => {
          savedCalls.push(patch);
          return { executionPolicy: { ...fakeTeam.executionPolicy, ...patch } };
        },
      },
    });

    const tab = await view.findByTestId("tab-parameters");
    const modeSelect = (await within(tab).findByLabelText(ptParams.intakeTriageMode!.label, { selector: "select" })) as HTMLSelectElement;
    expect(modeSelect.tagName).toBe("SELECT");
    expect([...modeSelect.options].map((o) => o.value)).toEqual(["off", "shadow", "apply"]);

    const confInput = within(tab).getByLabelText(ptParams.intakeTriageConfidenceMin!.label, { selector: "input" }) as HTMLInputElement;
    const maxCycleInput = within(tab).getByLabelText(ptParams.intakeTriageMaxPerCycle!.label, { selector: "input" }) as HTMLInputElement;
    const maxUrgentInput = within(tab).getByLabelText(ptParams.intakeUrgentMaxPerDayPerProject!.label, { selector: "input" }) as HTMLInputElement;
    const saveBtn = within(tab).getByRole("button", { name: getMessages("pt").common.save }) as HTMLButtonElement;

    // 0.2 e 0.96 -> erro decimal (não inteiro) + botão Guardar desactivado
    fireEvent.change(confInput, { target: { value: "0.2" } });
    expect(within(tab).getByRole("alert").textContent).toBe("Introduza um número no intervalo 0.3–0.95.");
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(confInput, { target: { value: "0.96" } });
    expect(within(tab).getByRole("alert").textContent).toBe("Introduza um número no intervalo 0.3–0.95.");
    expect(saveBtn.disabled).toBe(true);

    // Repor confiança válida
    fireEvent.change(confInput, { target: { value: "0.7" } });

    // 11 em maxPerCycle -> erro inteiro + Guardar desactivado
    fireEvent.change(maxCycleInput, { target: { value: "11" } });
    expect(within(tab).getByRole("alert").textContent).toBe("Introduza um número inteiro no intervalo 1–10.");
    expect(saveBtn.disabled).toBe(true);
    fireEvent.change(maxCycleInput, { target: { value: "3" } });

    // 51 em urgentMaxPerDayPerProject -> erro inteiro + Guardar desactivado
    fireEvent.change(maxUrgentInput, { target: { value: "51" } });
    expect(within(tab).getByRole("alert").textContent).toBe("Introduza um número inteiro no intervalo 0–50.");
    expect(saveBtn.disabled).toBe(true);
    fireEvent.change(maxUrgentInput, { target: { value: "4" } });

    // Modo shadow e apply aceites e gravados
    fireEvent.change(modeSelect, { target: { value: "shadow" } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(savedCalls.length).toBe(1));
    expect(savedCalls[0]).toMatchObject({
      intakeTriageMode: "shadow",
      intakeTriageConfidenceMin: 0.7,
      intakeTriageMaxPerCycle: 3,
      intakeUrgentMaxPerDayPerProject: 4,
    });

    fireEvent.change(modeSelect, { target: { value: "apply" } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(savedCalls.length).toBe(2));
    expect(savedCalls[1]).toMatchObject({ intakeTriageMode: "apply" });
  });
});
