import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEMPO = 120_000;
type Opcoes = Record<string, unknown>;
type Resultado = { consola: string[]; pedidosExternos: string[]; desvioPadrao: number; ficheiro: string };

describe("preview: variante D (ficha em gaveta, cascata em colunas)", () => {
  let tmp = "";
  let css = "";
  let dados = "";
  let capturar: (o: Opcoes) => Promise<Resultado>;

  const base = (zona: "cascata" | "ficha"): Opcoes => ({
    variante: "d",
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

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "preview-variante-d-"));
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

  it("a pasta da variante existe", () => {
    expect(existsSync(join(process.cwd(), "preview/variantes/d/src/ui/TeamTemplatesTab.tsx"))).toBe(true);
  });

  it.each(["cascata", "ficha"] as const)("zona %s: 0 erros de consola, 0 pedidos externos, raiz e zonas visíveis", async (zona) => {
    const r = await capturar(base(zona));
    expect(r.consola).toEqual([]);
    expect(r.pedidosExternos).toEqual([]);
    expect(r.desvioPadrao).toBeGreaterThan(0);
  }, TEMPO);

  it("a raiz e as duas zonas ficam visíveis no separador team", async () => {
    const config = JSON.parse(await readFile(join(process.cwd(), "preview/preview.config.json"), "utf8"));
    const preview = (await import("../scripts/preview.mjs")) as unknown as {
      construir: (o: Opcoes) => Promise<unknown>;
      servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
    };
    const site = join(tmp, "site");
    await preview.construir({ outDir: site, variante: "d", cssPath: css, dadosDir: dados });
    const { servidor, url } = await preview.servir({ dir: site, porta: 0 });
    const req = createRequire(join(config.playwrightDir, "package.json"));
    const browser = await req(config.playwrightDir).chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pagina.goto(`${url}?cenario=normal&separador=team&locale=pt`, { waitUntil: "load" });
      for (const sel of ['[data-testid="variante-d"]', '[data-zona="ficha"]', '[data-zona="cascata"]']) {
        await pagina.locator(sel).first().waitFor({ state: "visible" });
        expect(await pagina.locator(sel).first().isVisible()).toBe(true);
      }
    } finally {
      await browser.close();
      servidor.close();
    }
  }, TEMPO);

  it("o fornecedor sem modelos (Delta) aparece na cascata com o aviso de sem leitura", async () => {
    const config = JSON.parse(await readFile(join(process.cwd(), "preview/preview.config.json"), "utf8"));
    const preview = (await import("../scripts/preview.mjs")) as unknown as {
      construir: (o: Opcoes) => Promise<unknown>;
      servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
    };
    const site = join(tmp, "site-delta");
    await preview.construir({ outDir: site, variante: "d", cssPath: css, dadosDir: dados });
    const { servidor, url } = await preview.servir({ dir: site, porta: 0 });
    const req = createRequire(join(config.playwrightDir, "package.json"));
    const browser = await req(config.playwrightDir).chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pagina.goto(`${url}?cenario=normal&separador=team&locale=pt`, { waitUntil: "load" });
      const texto = await pagina.locator('[data-zona="cascata"]').first().innerText();
      expect(texto).toContain("Fornecedor Delta");
      expect(texto).toContain("sem leitura de quota");
    } finally {
      await browser.close();
      servidor.close();
    }
  }, TEMPO);
});
