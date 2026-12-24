import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const relativo = "preview/desenho/quota-cargos.json";
const caminho = join(root, relativo);

const pct = z.number().min(0).max(100);
const fornecedor = z
  .object({
    id: z.string().min(1),
    nome: z.string().min(1),
    origem: z.literal("simulado"),
    usadoPct: pct,
    reservaPct: pct,
    reposicaoEm: z.string().datetime({ offset: true }).nullable(),
    semLeitura: z.boolean(),
  })
  .strict();
const lista = z
  .object({
    id: z.enum(["autores", "revisores"]),
    nome: z.string().min(1),
    degrau: z.number().int().min(1).max(6),
    laboratorios: z.number().int().min(0),
    modelos: z.array(z.object({ id: z.string().min(1), fornecedor: z.string().min(1), usadoPct: pct }).strict()),
  })
  .strict();
const cargo = z
  .object({
    id: z.string().min(1),
    nome: z.string().min(1),
    tipo: z.enum(["agente", "codigo"]),
    atual: z.string().nullable(),
    modelo: z.string().nullable(),
    ordemVersao: z.string().nullable(),
    skills: z.array(z.string()),
    ultimosCasos: z.array(z.object({ quando: z.string(), resumo: z.string() }).strict()),
    ordemEditadaNaoActiva: z.boolean(),
    threadArquivadaSemSucessora: z.boolean(),
  })
  .strict();
const desenho = z
  .object({
    origem: z.literal("simulado"),
    fornecedores: z.array(fornecedor).length(4),
    listas: z.array(lista),
    cargos: z.array(cargo),
    ensaioRevisor: z
      .object({
        autor: z.string().min(1),
        tier: z.enum(["T1", "T2", "T3"]),
        revisor: z.string().nullable(),
        degrau: z.number().int().min(1).max(6),
      })
      .strict(),
  })
  .strict();

async function carregar() {
  return desenho.parse(JSON.parse(await readFile(caminho, "utf8")));
}

describe("dados simulados do desenho (preview/desenho)", () => {
  it("a pasta é versionada (não ignorada pelo git)", () => {
    const r = spawnSync("git", ["check-ignore", "-q", relativo], { cwd: root });
    expect(r.status).toBe(1);
  });

  it("respeita a forma exacta e marca tudo como simulado", async () => {
    const d = await carregar();
    expect(d.origem).toBe("simulado");
    expect(d.fornecedores.every((f) => f.origem === "simulado")).toBe(true);
    expect(d.fornecedores).toHaveLength(4);
    expect(d.listas.map((l) => l.id).sort()).toEqual(["autores", "revisores"]);
  });

  it("recusa chaves desconhecidas", async () => {
    const d = JSON.parse(await readFile(caminho, "utf8"));
    expect(desenho.safeParse({ ...d, extra: 1 }).success).toBe(false);
    expect(desenho.safeParse({ ...d, fornecedores: [{ ...d.fornecedores[0], extra: 1 }, ...d.fornecedores.slice(1)] }).success).toBe(false);
  });

  it("contém os sete estados, lidos por predicado", async () => {
    const d = await carregar();
    expect(d.fornecedores.some((f) => f.semLeitura)).toBe(true);
    expect(d.listas.some((l) => l.modelos.length === 0)).toBe(true);
    expect(d.listas.some((l) => l.degrau === 5)).toBe(true);
    expect(d.listas.some((l) => l.laboratorios < 3)).toBe(true);
    expect(d.cargos.some((c) => c.ordemVersao === null)).toBe(true);
    expect(d.cargos.some((c) => c.ordemEditadaNaoActiva)).toBe(true);
    expect(d.cargos.some((c) => c.threadArquivadaSemSucessora)).toBe(true);
  });

  it("inclui os cargos esperados, incluindo director e planeador", async () => {
    const d = await carregar();
    const ids = d.cargos.map((c) => c.id);
    for (const id of ["director", "planeador", "first-mate", "coordinator", "integrator", "reviewer", "worker", "triager", "arbiter"]) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("cada lista tem degrau escalar, revisores com 2 laboratórios e autores com 3 modelos", async () => {
    const d = await carregar();
    for (const l of d.listas) expect(typeof l.degrau).toBe("number");
    const revisores = d.listas.find((l) => l.id === "revisores")!;
    expect(revisores.laboratorios).toBe(2);
    expect(revisores.degrau).toBe(5);
    expect(d.listas.find((l) => l.id === "autores")!.modelos).toHaveLength(3);
  });

  it("o fornecedor de cada modelo existe e há um fornecedor perto da reserva com reposição", async () => {
    const d = await carregar();
    const ids = new Set(d.fornecedores.map((f) => f.id));
    for (const l of d.listas) for (const m of l.modelos) expect(ids.has(m.fornecedor)).toBe(true);
    expect(d.fornecedores.some((f) => f.usadoPct >= 80 && f.reposicaoEm !== null)).toBe(true);
  });

  it("ordemVersao tem o formato vNN e o ensaio do revisor é coerente", async () => {
    const d = await carregar();
    for (const c of d.cargos) if (c.ordemVersao !== null) expect(c.ordemVersao).toMatch(/^v\d+$/);
    expect(d.cargos.map((c) => c.id)).toContain(d.ensaioRevisor.autor);
  });

  it("não contém nenhum padrão de fuga do check-zero-leaks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "desenho-leaks-"));
    try {
      await mkdir(join(dir, "preview/desenho"), { recursive: true });
      await copyFile(caminho, join(dir, relativo));
      expect(await scanRepositoryForLeaks(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
