import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const TEMPO = 120_000;

type Resultado = { ficheiro: string; consola: string[]; pedidosExternos: string[]; desvioPadrao: number; zonasVisiveis?: Record<string, boolean> };
type Capturar = (o: Record<string, unknown>) => Promise<Resultado>;

describe("preview: opção B (cartões por cargo em grelha, quota em anel)", () => {
  let tmp = "";
  let css = "";
  let dados = "";
  let capturar: Capturar;

  beforeAll(async () => {
    const config = JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8"));
    const falta = [config.playwrightDir, config.chromiumPath].filter((p: string) => !existsSync(p));
    if (falta.length > 0) {
      throw new Error(`Playwright/Chromium em falta (${falta.join(", ")}): instala-os ou define PREVIEW_PLAYWRIGHT_DIR e PREVIEW_CHROMIUM; este teste não se salta.`);
    }
    tmp = await mkdtemp(join(tmpdir(), "preview-variante-b-"));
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

  const opcoes = (zona: string): Record<string, unknown> => ({
    cenario: "reserva-80",
    separador: "team",
    zona,
    variante: "b",
    tema: "dark",
    locale: "pt",
    viewport: "desktop",
    outDir: join(tmp, "png"),
    cssPath: css,
    dadosDir: dados,
  });

  it.each(["ficha", "cascata"])("zona %s: sem erros de consola, sem rede externa, PNG com conteúdo", async (zona) => {
    const r = await capturar(opcoes(zona));
    expect(r.consola).toEqual([]);
    expect(r.pedidosExternos).toEqual([]);
    expect(r.desvioPadrao).toBeGreaterThan(0);
    expect(r.ficheiro.endsWith(`b-${zona}-dark.png`)).toBe(true);
  }, TEMPO);

  it("raiz e as duas zonas da variante B estão visíveis, com os sete estados em palavras", async () => {
    const config = JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8"));
    const { chromium } = (await import("node:module")).createRequire(import.meta.url)(config.playwrightDir);
    const { construir, servir } = (await import("../scripts/preview.mjs")) as unknown as {
      construir: (o: Record<string, unknown>) => Promise<unknown>;
      servir: (o: { dir: string; porta: number }) => Promise<{ servidor: { close: (cb?: () => void) => void }; url: string }>;
    };
    const site = join(tmp, "site-b");
    await construir({ outDir: site, cssPath: css, dadosDir: dados, variante: "b" });
    const { servidor, url } = await servir({ dir: site, porta: 0 });
    const browser = await chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await pagina.goto(`${url}?cenario=reserva-80&separador=team&tema=dark&locale=pt`, { waitUntil: "load" });
      await pagina.waitForSelector('[data-testid="variante-b"]');
      for (const sel of ['[data-testid="variante-b"]', '[data-zona="ficha"]', '[data-zona="cascata"]']) {
        expect(await pagina.locator(sel).first().isVisible(), sel).toBe(true);
      }
      const texto = (await pagina.locator('[data-testid="variante-b"]').textContent()) ?? "";
      for (const palavra of ["Sem leitura", "Lista vazia", "Degrau 5", "Menos de 3 laboratórios", "Sem ordem", "Ordem editada, ainda não activa", "Sem sucessora", "Reposição"]) {
        expect(texto, palavra).toContain(palavra);
      }
      expect(await pagina.locator('[data-zona="ficha"] [data-cartao-cargo]').count()).toBeGreaterThanOrEqual(9);
      expect(await pagina.locator('[data-zona="ficha"] [data-anel]').count()).toBeGreaterThan(0);
      expect(texto).toContain("Quem revê?");
      // Fornecedor sem leitura de uso: o aviso aparece e a reserva configurada continua visível.
      const delta = (await pagina.locator('[data-zona="cascata"] [data-fornecedor="forn-delta"]').textContent()) ?? "";
      expect(delta, "aviso Sem leitura").toContain("Sem leitura");
      expect(delta, "reserva configurada").toMatch(/Reserva\s+60\s*%/);
    } finally {
      await browser.close();
      await new Promise((ok) => servidor.close(ok));
    }
  }, TEMPO);

  it("usa os componentes reais do plugin (Panel, Badge) e não etiquetas feitas à mão", async () => {
    for (const f of ["TeamTemplatesTab.tsx", "CascadeEditor.tsx"]) {
      const src = await readFile(join(raiz, "preview/variantes/b/src/ui", f), "utf8");
      expect(src, f).toMatch(/import \{[^}]*\b(Panel|Badge)\b[^}]*\} from "..\/..\/..\/..\/..\/src\/ui\/shared"/);
      expect(src, f).toMatch(/<Panel\b/);
      expect(src, f).toMatch(/<Badge\b/);
      expect(src, f).not.toMatch(/<span[^>]*rounded-md bg-(muted|amber-100)/);
    }
  });
});
