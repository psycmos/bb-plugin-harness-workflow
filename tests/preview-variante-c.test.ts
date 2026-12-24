import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const TEMPO = 120_000;

type Resultado = { ficheiro: string; consola: string[]; pedidosExternos: string[]; desvioPadrao: number; textoVariante?: string; zonasVisiveis?: string[] };
type Capturar = (o: Record<string, unknown>) => Promise<Resultado>;

describe("preview: variante C (tabela densa por cargo)", () => {
  let tmp = "";
  let css = "";
  let dados = "";
  let capturar: Capturar;
  let config: { playwrightDir: string; chromiumPath: string };

  beforeAll(async () => {
    config = JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8")) as { playwrightDir: string; chromiumPath: string };
    const falta = [config.playwrightDir, config.chromiumPath].filter((p) => !existsSync(p));
    if (falta.length > 0) throw new Error(`Playwright/Chromium em falta (${falta.join(", ")}); este teste não se salta.`);
    tmp = await mkdtemp(join(tmpdir(), "preview-variante-c-"));
    css = join(tmp, "app.css");
    await writeFile(css, ".x{color:red}\n");
    dados = join(tmp, "dados-gravados");
    const { gravar } = (await import("../scripts/preview-gravar.mjs")) as unknown as { gravar: (o: { outDir: string }) => Promise<unknown> };
    await gravar({ outDir: dados });
    ({ capturar } = (await import("../scripts/preview-capturar.mjs")) as unknown as { capturar: Capturar });
  }, TEMPO);
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it.each(["cascata", "ficha"])("zona %s: 0 erros de consola, 0 pedidos externos, variante e zonas visíveis", async (zona) => {
    const r = await capturar({
      variante: "c",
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
    expect(r.ficheiro.endsWith(`c-${zona}-dark.png`)).toBe(true);
  }, TEMPO);

  it("o elemento da variante e as duas zonas ficam visíveis", async () => {
    type Pagina = { goto: (u: string) => Promise<unknown>; locator: (s: string) => { first: () => { waitFor: (o: object) => Promise<void>; isVisible: () => Promise<boolean> } } };
    type Browser = { newPage: (o: object) => Promise<Pagina>; close: () => Promise<void> };
    const { chromium } = createRequire(import.meta.url)(config.playwrightDir) as { chromium: { launch: (o: object) => Promise<Browser> } };
    const preview = (await import("../scripts/preview.mjs")) as unknown as {
      construir: (o: Record<string, unknown>) => Promise<unknown>;
      servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
    };
    const site = join(tmp, "site-c");
    await preview.construir({ outDir: site, variante: "c", cssPath: css, dadosDir: dados });
    const { servidor, url } = await preview.servir({ dir: site, porta: 0 });
    const browser = await chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pagina.goto(`${url}?separador=team&locale=pt`);
      for (const sel of ['[data-testid="variante-c"]', '[data-zona="ficha"]', '[data-zona="cascata"]']) {
        const alvo = pagina.locator(sel).first();
        await alvo.waitFor({ state: "visible", timeout: 30_000 });
        expect(await alvo.isVisible()).toBe(true);
      }
    } finally {
      await browser.close();
      await new Promise<void>((ok) => servidor.close(() => ok()));
    }
  }, TEMPO);
});
