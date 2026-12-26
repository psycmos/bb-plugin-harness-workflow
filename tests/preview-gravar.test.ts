import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { rpcContract } from "../server";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const configPath = join(raiz, "preview/preview.config.json");

type Config = {
  cenarios: Record<string, unknown>;
  metodosLeitura: { metodo: string; input?: unknown; semInput?: boolean }[];
  metodosEscrita: string[];
  viewports: unknown[];
  porta: number;
  playwrightDir: string;
  chromiumPath: string;
  capturas: { dir: string };
  buildCssComando: string;
};

async function lerConfig(): Promise<Config> {
  return JSON.parse(await readFile(configPath, "utf8")) as Config;
}

function chave(input: unknown): string {
  const ordenar = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(ordenar)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, ordenar(x)]))
        : v;
  return JSON.stringify(ordenar(input ?? null));
}

describe("preview-gravar: gravador de dados da pré-visualização", () => {
  let dirA = "";
  let dirB = "";
  let cenarios: string[] = [];

  beforeAll(async () => {
    const { gravar } = (await import("../scripts/preview-gravar.mjs")) as {
      gravar: (o: { outDir: string; configPath?: string }) => Promise<{ ficheiros: string[] }>;
    };
    dirA = await mkdtemp(join(tmpdir(), "preview-a-"));
    dirB = await mkdtemp(join(tmpdir(), "preview-b-"));
    await gravar({ outDir: dirA });
    await gravar({ outDir: dirB });
    cenarios = Object.keys((await lerConfig()).cenarios);
  }, 120_000);

  afterAll(async () => {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });

  it("o config tem todos os parâmetros e os dois cenários exigidos", async () => {
    const c = await lerConfig();
    expect(Object.keys(c.cenarios)).toEqual(expect.arrayContaining(["normal", "reserva-80"]));
    expect(c.viewports.length).toBeGreaterThan(0);
    for (const campo of [c.porta, c.playwrightDir, c.chromiumPath, c.capturas.dir, c.buildCssComando]) {
      expect(campo).toBeTruthy();
    }
  });

  it("anti-deriva: cada rpc.call de src/ui está em metodosLeitura ou metodosEscrita", async () => {
    const c = await lerConfig();
    const conhecidos = new Set([...c.metodosLeitura.map((m) => m.metodo), ...c.metodosEscrita]);
    const dir = join(raiz, "src/ui");
    const usados = new Set<string>();
    for (const f of await readdir(dir)) {
      if (!f.endsWith(".tsx")) continue;
      const texto = await readFile(join(dir, f), "utf8");
      for (const m of texto.matchAll(/rpc\.call\(\s*"([a-z_]+)"/g)) usados.add(m[1]);
    }
    const ap = await readFile(join(raiz, "app.tsx"), "utf8");
    for (const m of ap.matchAll(/rpc\.call\(\s*"([a-z_]+)"/g)) usados.add(m[1]);
    expect(usados.size).toBeGreaterThan(10);
    expect([...usados].filter((m) => !conhecidos.has(m))).toEqual([]);
    for (const m of conhecidos) expect(Object.keys(rpcContract)).toContain(m);
  });

  it("grava um ficheiro por cenário, com resposta não-vazia por método de leitura", async () => {
    const c = await lerConfig();
    expect((await readdir(dirA)).sort()).toEqual(cenarios.map((n) => `${n}.json`).sort());
    for (const nome of cenarios) {
      const dados = JSON.parse(await readFile(join(dirA, `${nome}.json`), "utf8"));
      expect(dados.cenario).toBe(nome);
      for (const m of c.metodosLeitura) {
        const entrada = dados.metodos[m.metodo]?.[m.semInput ? chave(undefined) : chave(m.input)];
        expect(entrada, `${nome}/${m.metodo}`).toBeDefined();
        expect(entrada).not.toBeNull();
        expect(Object.keys(entrada).length).toBeGreaterThan(0);
      }
    }
  });

  it("cada resposta passa o contrato do servidor; um input recusado grava inputRecusado", async () => {
    const c = await lerConfig();
    const contrato = rpcContract as unknown as Record<string, { input: { safeParse(v: unknown): { success: boolean } }; output: { safeParse(v: unknown): { success: boolean } } }>;
    for (const nome of cenarios) {
      const dados = JSON.parse(await readFile(join(dirA, `${nome}.json`), "utf8"));
      for (const m of c.metodosLeitura) {
        const input = m.semInput ? null : m.input;
        const entrada = dados.metodos[m.metodo][chave(input)];
        if (contrato[m.metodo].input.safeParse(input).success) {
          expect(contrato[m.metodo].output.safeParse(entrada).success, `${nome}/${m.metodo}`).toBe(true);
        } else {
          expect(typeof entrada.inputRecusado, `${nome}/${m.metodo}`).toBe("string");
        }
      }
    }
  });

  it("as 5 leituras sem entrada gravam resposta válida, sem inputRecusado", async () => {
    const contrato = rpcContract as unknown as Record<string, { output: { safeParse(v: unknown): { success: boolean } } }>;
    let recusadas = 0;
    for (const nome of cenarios) {
      const dados = JSON.parse(await readFile(join(dirA, `${nome}.json`), "utf8"));
      for (const m of ["get_overview", "watchdog_get", "team_get", "decisor_list", "guard_get"]) {
        const entrada = dados.metodos[m][chave(null)];
        expect(contrato[m].output.safeParse(entrada).success, `${nome}/${m}`).toBe(true);
        if (entrada && "inputRecusado" in entrada) recusadas += 1;
      }
    }
    expect(recusadas).toBe(0);
  });

  it("gravarLeitura: tabela fechada com contrato sintético", async () => {
    const { gravarLeitura } = (await import("../scripts/preview-gravar.mjs")) as {
      gravarLeitura: (o: { contrato: unknown; servico: unknown; leitura: unknown }) => Promise<{ chave: string; resposta: any }>;
    };
    let chamadas = 0;
    const contrato = {
      sintetico: { input: z.object({ a: z.string() }), output: z.object({ ok: z.boolean() }) },
      nulo: { input: z.null(), output: z.object({ ok: z.boolean() }) },
      mau: { input: z.null(), output: z.object({ ok: z.boolean() }) },
    };
    const servico = {
      sintetico: async () => { chamadas += 1; return { ok: true }; },
      nulo: async () => { chamadas += 1; return { ok: true }; },
      mau: async () => ({ invalido: 1 }),
    };
    const recusa = await gravarLeitura({ contrato, servico, leitura: { metodo: "sintetico", input: {} } });
    expect(typeof recusa.resposta.inputRecusado).toBe("string");
    expect(chamadas).toBe(0);
    const ok = await gravarLeitura({ contrato, servico, leitura: { metodo: "sintetico", input: { a: "x" } } });
    expect(ok.resposta).toEqual({ ok: true });
    expect(chamadas).toBe(1);
    const semInput = await gravarLeitura({ contrato, servico, leitura: { metodo: "nulo", semInput: true } });
    expect(semInput).toEqual({ chave: "null", resposta: { ok: true } });
    const omitido = await gravarLeitura({ contrato, servico, leitura: { metodo: "nulo" } });
    expect(omitido.resposta).toEqual({ ok: true });
    await expect(gravarLeitura({ contrato, servico, leitura: { metodo: "mau", semInput: true } })).rejects.toThrow(/fora do contrato/);
  });

  it("lista real de rpc.call sem entrada ou com null: o contrato e a gravação cobrem cada método", async () => {
    const c = await lerConfig();
    const contrato = rpcContract as unknown as Record<string, { input: { safeParse(v: unknown): { success: boolean } }; output: { safeParse(v: unknown): { success: boolean } } }>;
    const ficheiros = [join(raiz, "app.tsx")];
    for (const f of await readdir(join(raiz, "src/ui"))) if (f.endsWith(".tsx")) ficheiros.push(join(raiz, "src/ui", f));
    const chamadasNulas = new Set<string>();
    const semEntrada = new Set<string>();
    const nullExplicito = new Set<string>();
    let ocorrencias = 0;
    for (const f of ficheiros) {
      const texto = await readFile(f, "utf8");
      for (const m of texto.matchAll(/rpc\.call\(\s*"([a-z_]+)"\s*(,\s*null\s*)?\)/g)) {
        chamadasNulas.add(m[1]);
        (m[2] ? nullExplicito : semEntrada).add(m[1]);
        ocorrencias += 1;
      }
    }
    expect(ocorrencias).toBeGreaterThanOrEqual(11);
    expect(nullExplicito.has("get_overview")).toBe(true);
    expect(nullExplicito.has("team_get")).toBe(true);
    const dados = JSON.parse(await readFile(join(dirA, "normal.json"), "utf8"));
    for (const m of chamadasNulas) {
      expect(contrato[m], m).toBeDefined();
      expect(contrato[m].input.safeParse(null).success, `${m} aceita null`).toBe(true);
      const leitura = c.metodosLeitura.find((l) => l.metodo === m);
      if (leitura) {
        if (semEntrada.has(m)) expect(leitura.semInput, `${m} semInput`).toBe(true);
        else expect(leitura.semInput === true || leitura.input === null, `${m} grava null`).toBe(true);
        expect(contrato[m].output.safeParse(dados.metodos[m][chave(null)]).success, `${m} saída`).toBe(true);
      } else {
        expect(c.metodosEscrita, `${m} em metodosEscrita`).toContain(m);
      }
    }
  });

  it("o cenário reserva-80 mostra a pool a 80 % e o normal não", async () => {
    const lerPct = async (n: string) => {
      const d = JSON.parse(await readFile(join(dirA, `${n}.json`), "utf8"));
      return JSON.stringify(d.metodos.capacity_status[chave(null)]);
    };
    expect(await lerPct("reserva-80")).toContain("80");
    expect(await lerPct("reserva-80")).not.toBe(await lerPct("normal"));
  });

  it("determinismo: gravar duas vezes dá bytes iguais", async () => {
    for (const nome of cenarios) {
      const a = await readFile(join(dirA, `${nome}.json`), "utf8");
      const b = await readFile(join(dirB, `${nome}.json`), "utf8");
      expect(a).toBe(b);
    }
  });
  it("a amostra de capacidade vem do config: alterar o limite muda o que é gravado", async () => {
    const { gravar } = (await import("../scripts/preview-gravar.mjs")) as {
      gravar: (o: { outDir: string; configPath?: string }) => Promise<{ ficheiros: string[] }>;
    };
    const c = JSON.parse(await readFile(configPath, "utf8"));
    expect(c.gravacao.amostraCapacidade.bb.globalLimit).toBeGreaterThan(0);
    c.gravacao.amostraCapacidade.bb.globalLimit = 7;
    c.gravacao.amostraCapacidade.bb.hostLimit = 5;
    const dir = await mkdtemp(join(tmpdir(), "preview-c-"));
    const cfg = join(dir, "config.json");
    await writeFile(cfg, JSON.stringify(c));
    try {
      await gravar({ outDir: dir, configPath: cfg });
      const alterado = await readFile(join(dir, "normal.json"), "utf8");
      const original = await readFile(join(dirA, "normal.json"), "utf8");
      expect(alterado).not.toBe(original);
      expect(alterado).toContain("7");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
