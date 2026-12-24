import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const TEMPO = 120_000;

type Resultado = { ficheiro: string; consola: string[]; pedidosExternos: string[]; desvioPadrao: number };
type Opcoes = Record<string, unknown>;

describe("preview: variante A (lista à esquerda, ficha à direita, quota em barras)", () => {
  let tmp = "";
  let css = "";
  let dados = "";
  let capturar: (o: Opcoes) => Promise<Resultado>;

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "preview-variante-a-"));
    css = join(tmp, "app.css");
    await writeFile(css, ".x{color:red}\n");
    dados = join(tmp, "dados-gravados");
    const { gravar } = (await import("../scripts/preview-gravar.mjs")) as unknown as { gravar: (o: { outDir: string }) => Promise<unknown> };
    await gravar({ outDir: dados });
    ({ capturar } = (await import("../scripts/preview-capturar.mjs")) as unknown as { capturar: (o: Opcoes) => Promise<Resultado> });
  }, TEMPO);
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("os dois ficheiros da variante existem", () => {
    expect(existsSync(join(raiz, "preview/variantes/a/src/ui/CascadeEditor.tsx"))).toBe(true);
    expect(existsSync(join(raiz, "preview/variantes/a/src/ui/TeamTemplatesTab.tsx"))).toBe(true);
  });

  it.each(["cascata", "ficha"])("zona %s: 0 erros de consola, 0 pedidos externos, raiz e zonas visíveis", async (zona) => {
    const r = await capturar({
      variante: "a",
      separador: "team",
      zona,
      cenario: "normal",
      tema: "dark",
      locale: "pt",
      viewport: "desktop",
      outDir: join(tmp, "png"),
      cssPath: css,
      dadosDir: dados,
    });
    expect(r.consola).toEqual([]);
    expect(r.pedidosExternos).toEqual([]);
    expect(r.desvioPadrao).toBeGreaterThan(0);
    expect(r.ficheiro.endsWith(`a-${zona}-dark.png`)).toBe(true);
  }, TEMPO);

  it("zona ficha captura-se com a regra CSS de contents activa (a zona tem caixa própria)", async () => {
    const cssContents = join(tmp, "app-contents.css");
    await writeFile(cssContents, ".contents{display:contents}\n.grid{display:grid}\n");
    const r = await capturar({
      variante: "a",
      separador: "team",
      zona: "ficha",
      cenario: "normal",
      tema: "dark",
      locale: "pt",
      viewport: "desktop",
      outDir: join(tmp, "png-contents"),
      cssPath: cssContents,
      dadosDir: dados,
    });
    expect(r.consola).toEqual([]);
    expect(r.pedidosExternos).toEqual([]);
    expect(r.desvioPadrao).toBeGreaterThan(0);
    expect(r.ficheiro.endsWith("a-ficha-dark.png")).toBe(true);
    const src = await readFile(join(raiz, "preview/variantes/a/src/ui/TeamTemplatesTab.tsx"), "utf8");
    expect(src).not.toMatch(/data-zona="ficha"[^>]*\bcontents\b/);
  }, TEMPO);

  it("o elemento da variante e as duas zonas ficam visíveis", async () => {
    type Pagina = {
      goto: (u: string) => Promise<unknown>;
      locator: (s: string) => { first: () => { waitFor: (o: object) => Promise<void>; isVisible: () => Promise<boolean> } };
    };
    type Browser = { newPage: (o: object) => Promise<Pagina>; close: () => Promise<void> };
    const config = JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8")) as { playwrightDir: string; chromiumPath: string };
    const { chromium } = createRequire(import.meta.url)(config.playwrightDir) as { chromium: { launch: (o: object) => Promise<Browser> } };
    const preview = (await import("../scripts/preview.mjs")) as unknown as {
      construir: (o: Record<string, unknown>) => Promise<unknown>;
      servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
    };
    const site = join(tmp, "site-a");
    await preview.construir({ outDir: site, variante: "a", cssPath: css, dadosDir: dados });
    const { servidor, url } = await preview.servir({ dir: site, porta: 0 });
    const browser = await chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pagina.goto(`${url}?separador=team&locale=pt`);
      for (const sel of ['[data-testid="variante-a"]', '[data-zona="ficha"]', '[data-zona="cascata"]']) {
        const alvo = pagina.locator(sel).first();
        await alvo.waitFor({ state: "visible", timeout: 30_000 });
        expect(await alvo.isVisible()).toBe(true);
      }
    } finally {
      await browser.close();
      await new Promise<void>((ok) => servidor.close(() => ok()));
    }
  }, TEMPO);

  it("usa Panel e Badge reais do plugin (shared) nas duas zonas", async () => {
    for (const f of ["TeamTemplatesTab", "CascadeEditor"]) {
      const src = await readFile(join(raiz, `preview/variantes/a/src/ui/${f}.tsx`), "utf8");
      expect(src).toMatch(/import\s*\{[^}]*\bPanel\b[^}]*\}\s*from\s*"[./]+\/src\/ui\/shared"/);
      expect(src).toMatch(/\bBadge\b/);
      expect(src).toMatch(/<Panel\b/);
    }
  });

  it("a ficha do Triador mostra «Sem ordem» quando a versão é nula", async () => {
    type Pagina = {
      goto: (u: string) => Promise<unknown>;
      getByRole: (r: string, o: object) => { click: () => Promise<void> };
      locator: (s: string) => { first: () => { waitFor: (o: object) => Promise<void>; innerText: () => Promise<string> } };
    };
    type Browser = { newPage: (o: object) => Promise<Pagina>; close: () => Promise<void> };
    const config = JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8")) as { playwrightDir: string; chromiumPath: string };
    const { chromium } = createRequire(import.meta.url)(config.playwrightDir) as { chromium: { launch: (o: object) => Promise<Browser> } };
    const preview = (await import("../scripts/preview.mjs")) as unknown as {
      construir: (o: Record<string, unknown>) => Promise<unknown>;
      servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
    };
    const site = join(tmp, "site-a-ordem");
    await preview.construir({ outDir: site, variante: "a", cssPath: css, dadosDir: dados });
    const { servidor, url } = await preview.servir({ dir: site, porta: 0 });
    const browser = await chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pagina.goto(`${url}?separador=team&locale=pt`);
      await pagina.locator('[data-testid="ficha-cargo"]').first().waitFor({ state: "visible", timeout: 30_000 });
      await pagina.getByRole("button", { name: "Triador" }).click();
      const texto = await pagina.locator('[data-testid="ficha-cargo"]').first().innerText();
      expect(texto).toContain("Sem ordem");
      expect(texto).not.toContain("versão null");
    } finally {
      await browser.close();
      await new Promise<void>((ok) => servidor.close(() => ok()));
    }
  }, TEMPO);
});
