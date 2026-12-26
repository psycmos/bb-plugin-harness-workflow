import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createHarnessService } from "../server";
import { DEFAULT_EXECUTION_POLICY, executionPolicySchema } from "../src/engine/model-catalog";
import { en } from "../src/i18n/en";
import { pt } from "../src/i18n/pt";
import { createHarnessStore } from "../src/server/storage";

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> { return map.get(key) as T | undefined; },
    async set(key: string, value: unknown): Promise<void> { map.set(key, value); },
    async delete(key: string): Promise<void> { map.delete(key); },
  };
}

const accepts = (key: string, value: number) =>
  executionPolicySchema.safeParse({ ...DEFAULT_EXECUTION_POLICY, [key]: value }).success;

describe("BBP-212 X0 · prazo e tecto da CLI do harness na configuração", () => {
  it("PO-01 política por omissão: 10 s e 1024 KB", () => {
    expect(DEFAULT_EXECUTION_POLICY.harnessCliTimeoutSeconds).toBe(10);
    expect(DEFAULT_EXECUTION_POLICY.harnessCliMaxKb).toBe(1024);
  });

  it("PO-02 limites inteiros 1–60 s e 64–8192 KB", () => {
    for (const ok of [1, 60]) expect(accepts("harnessCliTimeoutSeconds", ok)).toBe(true);
    for (const bad of [0, 61, 1.5]) expect(accepts("harnessCliTimeoutSeconds", bad)).toBe(false);
    for (const ok of [64, 8192]) expect(accepts("harnessCliMaxKb", ok)).toBe(true);
    for (const bad of [63, 8193, 64.5]) expect(accepts("harnessCliMaxKb", bad)).toBe(false);
  });

  it("PO-03 política guardada antes da mudança carrega com as 2 chaves por omissão e origem default", async () => {
    const kv = memoryKv();
    await kv.set("harness:team", { activeTemplateId: "quality", executionPolicy: { maxSlots: 12 } });
    const service = createHarnessService({ store: createHarnessStore(kv) });
    const team = await service.team_get(null);
    expect(team.executionPolicy.harnessCliTimeoutSeconds).toBe(10);
    expect(team.executionPolicy.harnessCliMaxKb).toBe(1024);
    expect(team.executionPolicySources.harnessCliTimeoutSeconds).toBe("default");
    expect(team.executionPolicySources.harnessCliMaxKb).toBe("default");
    expect(team.executionPolicySources.maxSlots).toBe("stored");
  });

  it("PO-04 guardar 20 dá origem stored e o reset volta a 10 e default", async () => {
    const service = createHarnessService({ store: createHarnessStore(memoryKv()) });
    const saved = await service.team_set_execution_policy({ harnessCliTimeoutSeconds: 20 });
    expect(saved.executionPolicy.harnessCliTimeoutSeconds).toBe(20);
    expect(saved.executionPolicySources.harnessCliTimeoutSeconds).toBe("stored");
    const reset = await service.team_set_execution_policy({ reset: true });
    expect(reset.executionPolicy.harnessCliTimeoutSeconds).toBe(10);
    expect(reset.executionPolicySources.harnessCliTimeoutSeconds).toBe("default");
  });

  it("PO-05 texto en/pt das 2 chaves na secção parallelGraphs", () => {
    const units = { harnessCliTimeoutSeconds: "s", harnessCliMaxKb: "KB" } as const;
    for (const key of Object.keys(units) as Array<keyof typeof units>) {
      const e = en.parametersAndContracts.parameters[key];
      const p = pt.parametersAndContracts.parameters[key];
      for (const t of [e, p]) {
        expect(t.section).toBe("parallelGraphs");
        expect(t.label).toBeTruthy();
        expect(t.unit).toBe(units[key]);
        for (const phrase of Object.values(t.help)) expect(phrase.trim()).not.toBe("");
        expect(Object.keys(t.help)).toHaveLength(4);
      }
      expect(e.label).not.toBe(p.label);
      expect(e.help.contract).not.toBe(p.help.contract);
    }
  });

  it("PO-06 valores por omissão por extenso em server-cli.test.ts incluem as 2 chaves", () => {
    const source = readFileSync(new URL("./server-cli.test.ts", import.meta.url), "utf8");
    const literal = source.slice(source.indexOf("const executionPolicyDefaults = {"));
    expect(literal.slice(0, literal.indexOf("\n};"))).toContain("harnessCliTimeoutSeconds: 10, harnessCliMaxKb: 1024");
  });

  it("PO-99 cobertura: ids com caso = ids da tabela e sem vi.mock", () => {
    const source = readFileSync(new URL("./harness-cli-policy.test.ts", import.meta.url), "utf8");
    const ids = [...source.matchAll(/it\("(PO-\d\d)/g)].map((m) => m[1]);
    expect(ids).toEqual(["PO-01", "PO-02", "PO-03", "PO-04", "PO-05", "PO-06", "PO-99"]);
    expect(source).not.toMatch(/vi\.(mock|spyOn)\(/);
  });
});
