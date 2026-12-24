import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { en } from "../src/i18n/en";
import { pt } from "../src/i18n/pt";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const TEMPO = 120_000;
const SEPARADORES = ["overview", "cockpit", "projects", "team", "decider", "guard", "parameters"];

type Resultado = {
  ficheiro: string;
  largura: number;
  altura: number;
  consola: string[];
  pedidosExternos: string[];
  desvioPadrao: number;
  diferenca?: number;
};
type Opcoes = Record<string, unknown>;
type Capturar = { capturar: (o: Opcoes) => Promise<Resultado> };
type Preview = {
  construir: (o: Opcoes) => Promise<unknown>;
  servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
};

function ihdr(png: Buffer): { largura: number; altura: number } {
  return { largura: png.readUInt32BE(16), altura: png.readUInt32BE(20) };
}

describe("preview: página completa e capturas headless", () => {
  let tmp = "";
  let css = "";
  let dados = "";
  let site = "";
  let capturar: Capturar["capturar"];
  let preview: Preview;
  let config: { playwrightDir: string; chromiumPath: string };

  const base = (extra: Opcoes = {}): Opcoes => ({
    cenario: "normal",
    separador: "overview",
    zona: "pagina",
    tema: "dark",
    locale: "pt",
    viewport: "desktop",
    outDir: join(tmp, "png"),
    cssPath: css,
    dadosDir: dados,
    paginaDir: site,
    ...extra,
  });

  beforeAll(async () => {
    config = JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8"));
    const falta = [config.playwrightDir, config.chromiumPath].filter((p) => !existsSync(p));
    if (falta.length > 0) {
      throw new Error(
        `Playwright/Chromium em falta (${falta.join(", ")}): instala-os ou define PREVIEW_PLAYWRIGHT_DIR e PREVIEW_CHROMIUM; este teste não se salta.`,
      );
    }
    tmp = await mkdtemp(join(tmpdir(), "preview-capturas-"));
    css = join(tmp, "app.css");
    await writeFile(css, ".x{color:red}\n");
    dados = join(tmp, "dados-gravados");
    const { gravar } = (await import("../scripts/preview-gravar.mjs")) as unknown as { gravar: (o: { outDir: string }) => Promise<unknown> };
    await gravar({ outDir: dados });
    site = join(tmp, "site");
    preview = (await import("../scripts/preview.mjs")) as unknown as Preview;
    await preview.construir({ outDir: site, cssPath: css, dadosDir: dados });
    ({ capturar } = (await import("../scripts/preview-capturar.mjs")) as unknown as Capturar);
  }, TEMPO);
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("construir copia o config e os dados; favicon dá 204", async () => {
    expect(existsSync(join(site, "preview.config.json"))).toBe(true);
    expect(existsSync(join(site, "dados/normal.json"))).toBe(true);
    const { servidor, url } = await preview.servir({ dir: site, porta: 0 });
    try {
      expect((await fetch(`${url}favicon.ico`)).status).toBe(204);
      expect((await fetch(`${url}preview.config.json`)).status).toBe(200);
      expect((await fetch(`${url}dados/normal.json`)).status).toBe(200);
    } finally {
      servidor.close();
    }
  }, TEMPO);

  it("construir sem dadosDir inexistente não falha", async () => {
    await preview.construir({ outDir: join(tmp, "sem-dados"), cssPath: css, dadosDir: join(tmp, "nao-existe") });
    expect(existsSync(join(tmp, "sem-dados/index.html"))).toBe(true);
  }, TEMPO);

  it.each(SEPARADORES)("separador %s em normal: sem erros, sem rede externa, 7 abas, PNG com conteúdo", async (separador) => {
    const r = await capturar(base({ separador }));
    expect(r.consola).toEqual([]);
    expect(r.pedidosExternos).toEqual([]);
    expect(r.desvioPadrao).toBeGreaterThan(0);
    const png = await readFile(r.ficheiro);
    expect(ihdr(png).largura).toBe(r.largura);
    expect(r.ficheiro.endsWith("base-pagina-dark.png")).toBe(true);
  }, TEMPO);

  it("team em reserva-80: sem erros e com 7 role=tab", async () => {
    const r = await capturar(base({ cenario: "reserva-80", separador: "team" }));
    expect(r.consola).toEqual([]);
    expect(r.pedidosExternos).toEqual([]);
    expect(r.desvioPadrao).toBeGreaterThan(0);
    expect((r as Resultado & { separadores?: number }).separadores).toBe(7);
  }, TEMPO);

  it("?locale=pt|en muda o texto do separador team", async () => {
    const a = await capturar(base({ separador: "team", locale: "pt" }));
    const b = await capturar(base({ separador: "team", locale: "en" }));
    const textos = (r: Resultado) => (r as Resultado & { textoSeparadorTeam?: string }).textoSeparadorTeam;
    expect(textos(a)).toBe(pt.tabs.teamAndTemplates);
    expect(textos(b)).toBe(en.tabs.teamAndTemplates);
  }, TEMPO);

  it("--tema controla a classe dark de <html>", async () => {
    const d = await capturar(base({ tema: "dark" }));
    const l = await capturar(base({ tema: "light" }));
    expect((d as Resultado & { htmlDark?: boolean }).htmlDark).toBe(true);
    expect((l as Resultado & { htmlDark?: boolean }).htmlDark).toBe(false);
    expect(l.ficheiro.endsWith("base-pagina-light.png")).toBe(true);
  }, TEMPO);

  it("viewport grande dá PNG 1920x1080", async () => {
    const r = await capturar(base({ viewport: "grande" }));
    expect(ihdr(await readFile(r.ficheiro))).toEqual({ largura: 1920, altura: 1080 });
  }, TEMPO);

  it("--zona cascata devolve PNG com altura diferente da página", async () => {
    const pagina = await capturar(base({ cenario: "reserva-80", separador: "team", viewport: "grande" }));
    const zona = await capturar(base({ cenario: "reserva-80", separador: "team", viewport: "grande", zona: "cascata" }));
    expect(zona.ficheiro.endsWith("base-cascata-dark.png")).toBe(true);
    expect(zona.altura).not.toBe(pagina.altura);
  }, TEMPO);

  it("--comparar: mesmo PNG dá 0 e PNG diferente dá > 0", async () => {
    const dark = await capturar(base({ outDir: join(tmp, "ref") }));
    const igual = await capturar(base({ comparar: dark.ficheiro }));
    expect(igual.diferenca).toBe(0);
    const light = await capturar(base({ tema: "light", outDir: join(tmp, "ref-light") }));
    const diferente = await capturar(base({ comparar: light.ficheiro }));
    expect(diferente.diferenca).toBeGreaterThan(0);
  }, TEMPO);

  describe("entradas inválidas: rc 2 sem abrir o Chromium", () => {
    const linhas: [string, string[]][] = [
      ["cenario", ["--cenario", "inexistente"]],
      ["separador", ["--separador", "xx"]],
      ["zona", ["--zona", "xx"]],
      ["variante (formato)", ["--variante", "../x"]],
      ["variante (inexistente)", ["--variante", "zz9"]],
      ["viewport", ["--viewport", "xx"]],
      ["tema", ["--tema", "sepia"]],
      ["locale", ["--locale", "fr"]],
      ["out fora das pastas permitidas", ["--out", "/etc"]],
      ["comparar com zona", ["--zona", "ficha", "--comparar", "x.png"]],
    ];
    it.each(linhas)("%s", (_nome, args) => {
      const r = spawnSync("node", [join(raiz, "scripts/preview-capturar.mjs"), ...args], {
        encoding: "utf8",
        env: { ...process.env, PREVIEW_CHROMIUM: "/nao/existe/chromium", PREVIEW_PLAYWRIGHT_DIR: "/nao/existe/playwright" },
        timeout: 30_000,
      });
      expect(r.status).toBe(2);
      expect(r.stderr).not.toMatch(/chromium|playwright/i);
    });
  });
});
