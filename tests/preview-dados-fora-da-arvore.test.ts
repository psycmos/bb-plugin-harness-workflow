import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const configPath = join(raiz, "preview/preview.config.json");

type Dados = { dir?: unknown; prefixoTmp?: unknown };
type Mod = { dadosDirPadrao: (raiz: string, config: { dados: Dados }) => string };

const validos = { dir: "dados", prefixoTmp: "meu-prefixo" };

describe("dadosDirPadrao: dados gravados fora da árvore verificada", () => {
  let mod: Mod;
  const tmpAntes = process.env.TMPDIR;
  const criados: string[] = [];

  beforeAll(async () => {
    mod = (await import("../scripts/preview-dados.mjs")) as Mod;
  });

  afterAll(async () => {
    if (tmpAntes === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpAntes;
    for (const d of criados) await rm(d, { recursive: true, force: true });
  });

  it("(1) caminho válido vive em tmpdir, sob prefixo e hash da raiz", () => {
    const p = mod.dadosDirPadrao("/a/arvore", { dados: validos });
    expect(p.startsWith(join(tmpdir(), "meu-prefixo-"))).toBe(true);
    expect(p).toMatch(/meu-prefixo-[0-9a-f]{12}[/\\]dados$/);
  });
  it("(2) mesma raiz dá o mesmo caminho", () => {
    expect(mod.dadosDirPadrao("/a/arvore", { dados: validos })).toBe(mod.dadosDirPadrao("/a/arvore", { dados: validos }));
  });
  it("(3) raiz diferente dá caminho diferente", () => {
    expect(mod.dadosDirPadrao("/a/arvore", { dados: validos })).not.toBe(mod.dadosDirPadrao("/b/arvore", { dados: validos }));
  });
  it("(4) TMPDIR acompanha os.tmpdir()", () => {
    process.env.TMPDIR = "/tmp/outro-tmp-xyz";
    try {
      expect(mod.dadosDirPadrao("/a/arvore", { dados: validos }).startsWith(join(tmpdir(), "meu-prefixo-"))).toBe(true);
      expect(mod.dadosDirPadrao("/a/arvore", { dados: validos })).toContain("outro-tmp-xyz");
    } finally {
      if (tmpAntes === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpAntes;
    }
  });
  it("(5) prefixoTmp ausente recusa", () => {
    expect(() => mod.dadosDirPadrao("/a", { dados: { dir: "dados" } })).toThrow();
  });
  it.each([[""], ["a/b"], ["a\\b"]])("(6) prefixoTmp %j recusa", (prefixoTmp) => {
    expect(() => mod.dadosDirPadrao("/a", { dados: { dir: "dados", prefixoTmp } })).toThrow();
  });
  it("(7) dir absoluto recusa", () => {
    expect(() => mod.dadosDirPadrao("/a", { dados: { dir: "/abs", prefixoTmp: "p" } })).toThrow();
  });
  it("(8) dir com .. recusa", () => {
    expect(() => mod.dadosDirPadrao("/a", { dados: { dir: "../x", prefixoTmp: "p" } })).toThrow();
    expect(() => mod.dadosDirPadrao("/a", { dados: { dir: "a/../x", prefixoTmp: "p" } })).toThrow();
  });

  it("ponta a ponta: gravar() sem outDir grava fora da árvore e o portão fica limpo", async () => {
    const tmpRaiz = await mkdtemp(join(tmpdir(), "preview-dados-e2e-"));
    criados.push(tmpRaiz);
    process.env.TMPDIR = tmpRaiz;
    const config = JSON.parse(await readFile(configPath, "utf8")) as { cenarios: Record<string, unknown>; dados: Dados };
    const antigo = join(raiz, "preview/dados");
    const antes = existsSync(antigo) ? await readdir(antigo) : [];
    const { gravar } = (await import("../scripts/preview-gravar.mjs")) as { gravar: () => Promise<{ ficheiros: string[] }> };
    await gravar();
    const destino = mod.dadosDirPadrao(resolve(raiz), config);
    expect(destino.startsWith(tmpRaiz)).toBe(true);
    for (const nome of Object.keys(config.cenarios)) {
      expect(existsSync(join(destino, `${nome}.json`))).toBe(true);
    }
    const depois = existsSync(antigo) ? await readdir(antigo) : [];
    expect(depois.filter((f) => f.endsWith(".json") && !antes.includes(f))).toEqual([]);
    expect(await scanRepositoryForLeaks(raiz)).toEqual([]);
    const bruto = await readFile(join(destino, "normal.json"), "utf8");
    expect(bruto).toContain("/root/.ssh");
    // capturar() sem dadosDir usa este directório: a página construída tem dados/normal.json
    const { construir } = (await import("../scripts/preview.mjs")) as {
      construir: (o: { outDir: string; dadosDir: string; cssPath: string }) => Promise<unknown>;
    };
    const site = join(tmpRaiz, "site");
    const cssPath = join(tmpRaiz, "app.css");
    await writeFile(cssPath, "body{}\n");
    await construir({ outDir: site, dadosDir: destino, cssPath });
    expect(existsSync(join(site, "dados/normal.json"))).toBe(true);
  }, 180_000);
});
