import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  agruparIntencoes,
  IntencoesSaidaSchema,
  type IntencaoEntrada,
  type IntencoesSaida,
} from "../src/engine/intencoes";

function entrada(sobre: Partial<IntencaoEntrada> = {}): IntencaoEntrada {
  return {
    id: "int-a",
    titulo: "Titulo",
    autor: "dono",
    ambito: "global",
    inicio: "2026-12-10",
    fim: "ate-eu-dizer",
    texto: "Texto",
    naoFazer: "Nao fazer",
    ponteiro: "D-1",
    estado: "activa",
    ...sobre,
  };
}

function saida(entradas: IntencaoEntrada[]): IntencoesSaida {
  const conta = (e: string) => entradas.filter((x) => x.estado === e).length;
  return {
    versao: 1,
    ok: true,
    ficheiro: "/x/INTENCOES-PERMANENTES.md",
    sha256: "a".repeat(64),
    bytes: entradas.length + 1,
    agora: "2026-12-26",
    entradas,
    contagens: { total: entradas.length, activas: conta("activa"), expiradas: conta("expirada"), futuras: conta("futura") },
    erros: [],
  };
}

function falhada(sobre: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    versao: 1,
    ok: false,
    ficheiro: null,
    sha256: null,
    bytes: null,
    agora: null,
    entradas: [],
    contagens: { total: 0, activas: 0, expiradas: 0, futuras: 0 },
    erros: ["falhou"],
    ...sobre,
  };
}

function tres(): IntencoesSaida {
  return saida([
    entrada({ id: "p2", ambito: "proj_zzz" }),
    entrada({ id: "g1", ambito: "global" }),
    entrada({ id: "p1", ambito: "proj_aaa", estado: "futura", inicio: "2027-01-01" }),
    entrada({ id: "ex", ambito: "proj_aaa", estado: "expirada", fim: "2026-12-01" }),
  ]);
}

const aceita = (v: unknown) => IntencoesSaidaSchema.safeParse(v).success;

describe("intencoes (módulo puro)", () => {
  it("IN-01 aceita saída válida de 3 âmbitos com expirada e futura", () => {
    const v = tres();
    expect(aceita(v)).toBe(true);
    expect(v.contagens).toEqual({ total: 4, activas: 2, expiradas: 1, futuras: 1 });
  });

  it("IN-02 recusa chave a mais, a menos e do tipo errado em cada nível", () => {
    const raiz = tres() as unknown as Record<string, unknown>;
    for (const k of Object.keys(raiz)) {
      const menos = { ...raiz };
      delete menos[k];
      expect(aceita(menos), `menos ${k}`).toBe(false);
      expect(aceita({ ...raiz, [k]: { errado: true } }), `tipo ${k}`).toBe(false);
    }
    expect(aceita({ ...raiz, extra: 1 })).toBe(false);
    const ent = entrada() as unknown as Record<string, unknown>;
    for (const k of Object.keys(ent)) {
      const menos = { ...ent };
      delete menos[k];
      expect(aceita({ ...saida([]), entradas: [menos], contagens: { total: 1, activas: 1, expiradas: 0, futuras: 0 } }), `ent menos ${k}`).toBe(false);
      expect(aceita({ ...saida([]), entradas: [{ ...ent, [k]: 7 }], contagens: { total: 1, activas: 1, expiradas: 0, futuras: 0 } }), `ent tipo ${k}`).toBe(false);
    }
    expect(aceita({ ...saida([]), entradas: [{ ...ent, extra: 1 }], contagens: { total: 1, activas: 1, expiradas: 0, futuras: 0 } })).toBe(false);
  });

  it("IN-03 recusa incoerências", () => {
    const base = tres() as unknown as Record<string, unknown>;
    expect(aceita({ ...falhada(), entradas: [entrada()], contagens: { total: 1, activas: 1, expiradas: 0, futuras: 0 } })).toBe(false);
    expect(aceita(falhada({ erros: [] }))).toBe(false);
    expect(aceita({ ...base, erros: ["x"] })).toBe(false);
    expect(aceita({ ...base, contagens: { total: 5, activas: 2, expiradas: 1, futuras: 1 } })).toBe(false);
    for (const k of ["sha256", "bytes", "ficheiro", "agora"]) {
      expect(aceita({ ...base, [k]: null }), `nulo ${k}`).toBe(false);
    }
  });

  it("IN-04 aceita ok:false com leitura em falta", () => {
    expect(aceita(falhada())).toBe(true);
    expect(aceita(falhada({ ficheiro: "/x/f.md", sha256: null, bytes: null, agora: "2026-12-26" }))).toBe(true);
  });

  it("IN-05 agrupa global primeiro, proj por ordem e expirada à parte", () => {
    const g = agruparIntencoes(tres());
    expect(g.ambitos.map((a) => a.ambito)).toEqual(["global", "proj_aaa", "proj_zzz"]);
    expect(g.ambitos[1]!.entradas.map((e) => e.id)).toEqual(["p1"]);
    expect(g.reconfirmar.map((e) => e.id)).toEqual(["ex"]);
  });

  it("IN-06 âmbito só com expiradas não aparece", () => {
    const g = agruparIntencoes(saida([entrada({ id: "e1", ambito: "proj_solo", estado: "expirada" })]));
    expect(g.ambitos).toEqual([]);
    expect(g.reconfirmar.map((e) => e.id)).toEqual(["e1"]);
  });

  it("IN-07 sem entradas dá grupos vazios", () => {
    const g = agruparIntencoes(saida([]));
    expect(g.ambitos).toEqual([]);
    expect(g.reconfirmar).toEqual([]);
  });

  it("IN-08 mesmo id em 2 âmbitos aparece em ambos", () => {
    const g = agruparIntencoes(saida([entrada({ id: "igual", ambito: "global" }), entrada({ id: "igual", ambito: "proj_b" })]));
    expect(g.ambitos.map((a) => [a.ambito, a.entradas.map((e) => e.id)])).toEqual([["global", ["igual"]], ["proj_b", ["igual"]]]);
  });

  it("IN-09 é determinístico e não altera a entrada", () => {
    const v = tres();
    const copia = structuredClone(v);
    expect(agruparIntencoes(v)).toEqual(agruparIntencoes(v));
    expect(v).toEqual(copia);
  });

  it("IN-99 cobertura: um it por id e sem simulacros", () => {
    const fonte = readFileSync(new URL(import.meta.url), "utf8");
    const ids = [...fonte.matchAll(/^\s*it\("(IN-\d\d)/gm)].map((m) => m[1]);
    const esperados = ["IN-01", "IN-02", "IN-03", "IN-04", "IN-05", "IN-06", "IN-07", "IN-08", "IN-09", "IN-99"];
    expect(ids).toEqual(esperados);
    expect(fonte.includes("vi" + ".mock")).toBe(false);
    expect(fonte.includes("vi" + ".spyOn")).toBe(false);
  });
});
