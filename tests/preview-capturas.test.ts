import { spawnSync } from "node:child_process";
import { crc32, deflateSync } from "node:zlib";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

  it("--comparar no mesmo destino: a referência é lida antes de ser substituída", async () => {
    const dest = join(tmp, "colisao");
    const ref = await capturar(base({ outDir: dest, tema: "light" }));
    const antes = await readFile(ref.ficheiro);
    const r = await capturar(base({ outDir: dest, tema: "light", viewport: "grande", comparar: ref.ficheiro }));
    expect(r.ficheiro).toBe(ref.ficheiro);
    expect(r.diferenca).toBeGreaterThan(0);
    const d = await capturar(base({ outDir: dest, tema: "dark" }));
    const mesmo = await capturar(base({ outDir: dest, tema: "dark", comparar: d.ficheiro }));
    expect(mesmo.diferenca).toBe(0);
    expect((await readFile(ref.ficheiro)).equals(antes)).toBe(true);
  }, TEMPO);

  it("pixeis: uma diferença de um nível em toda a faixa é contada", async () => {
    const png = (v: number) => {
      const w = 8;
      const h = 8;
      const raw = Buffer.alloc((w * 4 + 1) * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([v, v, v, 255], y * (w * 4 + 1) + 1 + x * 4);
      const chunk = (t: string, d: Buffer) => {
        const b = Buffer.concat([Buffer.from(t), d]);
        const c = Buffer.alloc(4);
        c.writeUInt32BE(crc32(b));
        const l = Buffer.alloc(4);
        l.writeUInt32BE(d.length);
        return Buffer.concat([l, b, c]);
      };
      const ih = Buffer.alloc(13);
      ih.writeUInt32BE(w, 0);
      ih.writeUInt32BE(h, 4);
      ih.set([8, 6, 0, 0, 0], 8);
      return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
    };
    const { pixeis } = (await import("../scripts/preview-capturar.mjs")) as unknown as {
      pixeis: (b: unknown, o: { png: Buffer; outro: Buffer; faixaAltura: number }) => Promise<{ diferenca: number }>;
    };
    const req = createRequire(join(config.playwrightDir, "package.json"));
    const browser = await req(config.playwrightDir).chromium.launch({ executablePath: config.chromiumPath, headless: true });
    try {
      for (const d of [1, 2]) {
        const r = await pixeis(browser, { png: png(100), outro: png(100 + d), faixaAltura: 8 });
        expect(r.diferenca).toBe(1);
      }
      expect((await pixeis(browser, { png: png(100), outro: png(100), faixaAltura: 8 })).diferenca).toBe(0);
    } finally {
      await browser.close();
    }
  }, TEMPO);

  describe("folha de base do host (folhaBaseHost) no separador team", () => {
    type Folha = { css: string; fontesDir: string; fontFamilyEsperada: string };
    type Medidas = {
      ulLista: string[];
      botoesFundo: string[];
      listDisc: string[];
      fontFamily: string;
      fontesCarregadas: string[];
      ordemLinks: string[];
    };
    const folha = (): Folha => (config as unknown as { folhaBaseHost: Folha }).folhaBaseHost;

    const medir = async (dir: string): Promise<{ m: Medidas; consola: string[]; externos: string[] }> => {
      const req = createRequire(join(config.playwrightDir, "package.json"));
      const browser = await req(config.playwrightDir).chromium.launch({ executablePath: config.chromiumPath, headless: true });
      const { servidor, url } = await preview.servir({ dir, porta: 0 });
      const origem = new URL(url).origin;
      const consola: string[] = [];
      const externos: string[] = [];
      try {
        const pagina = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        pagina.on("console", (x: { type: () => string; text: () => string }) => {
          if (x.type() === "error") consola.push(x.text());
        });
        pagina.on("pageerror", (e: Error) => consola.push(String(e.message)));
        await pagina.route("**/*", (rota: { request: () => { url: () => string }; continue: () => unknown; abort: () => unknown }) => {
          const u = rota.request().url();
          if (u.startsWith(origem + "/") || /^(data|blob|about):/.test(u)) return rota.continue();
          externos.push(u);
          return rota.abort();
        });
        await pagina.goto(`${url}?cenario=reserva-80&separador=team&tema=dark&locale=pt`, { waitUntil: "load" });
        await pagina.waitForSelector('#tab-team[aria-selected="true"]');
        await pagina.waitForLoadState("networkidle");
        await pagina.evaluate(() => document.fonts.ready);
        const m = (await pagina.evaluate(() => {
          const painel = document.querySelector('[role="tabpanel"]') ?? document.body;
          const sem = (el: Element) => !/(^|\s)(bg-|list-)/.test(el.getAttribute("class") ?? "");
          return {
            ulLista: Array.from(painel.querySelectorAll("ul")).filter(sem).map((u) => getComputedStyle(u).listStyleType),
            botoesFundo: Array.from(painel.querySelectorAll("button")).filter(sem).map((b) => getComputedStyle(b).backgroundColor),
            listDisc: Array.from(painel.querySelectorAll("ul.list-disc")).map((u) => getComputedStyle(u).listStyleType),
            fontFamily: getComputedStyle(document.body).fontFamily,
            fontesCarregadas: Array.from(document.fonts).filter((f) => f.status === "loaded").map((f) => f.family),
            ordemLinks: Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((l) => l.getAttribute("href") ?? ""),
          };
        })) as Medidas;
        return { m, consola, externos };
      } finally {
        await browser.close();
        servidor.close();
      }
    };

    it.each([["base", undefined], ["variante a", "a"]] as [string, string | undefined][])("%s: ul sem marca, botão transparente e Inter Variable", async (_n, variante) => {
      const dir = join(tmp, `folha-${variante ?? "base"}`);
      await preview.construir({ outDir: dir, cssPath: css, dadosDir: dados, ...(variante ? { variante } : {}) });
      const { m, consola, externos } = await medir(dir);
      expect(m.ulLista.length).toBeGreaterThan(0);
      expect(m.ulLista.every((x) => x === "none")).toBe(true);
      expect(m.botoesFundo.length).toBeGreaterThan(0);
      expect(m.botoesFundo.every((x) => x === "rgba(0, 0, 0, 0)")).toBe(true);
      expect(m.fontFamily).toContain(folha().fontFamilyEsperada);
      expect(m.fontesCarregadas).toContain(folha().fontFamilyEsperada);
      expect(m.ordemLinks.indexOf("./host-base.css")).toBeGreaterThanOrEqual(0);
      expect(m.ordemLinks.indexOf("./host-base.css")).toBeLessThan(m.ordemLinks.indexOf("./app.css"));
      expect(consola).toEqual([]);
      expect(externos).toEqual([]);
    }, TEMPO);

    it("host-base.css e a fonte woff2 são servidos com 200 e font/woff2", async () => {
      const { servidor, url } = await preview.servir({ dir: join(tmp, "folha-base"), porta: 0 });
      try {
        expect((await fetch(`${url}host-base.css`)).status).toBe(200);
        const f = await fetch(`${url}fonts/inter-latin-wght-normal.woff2`);
        expect(f.status).toBe(200);
        expect(f.headers.get("content-type")).toBe("font/woff2");
      } finally {
        servidor.close();
      }
    }, TEMPO);

    it("construir com hostBaseCssPath inexistente falha citando folhaBaseHost.css", async () => {
      await expect(
        preview.construir({ outDir: join(tmp, "sem-folha"), cssPath: css, dadosDir: dados, hostBaseCssPath: join(tmp, "nao-existe.css") }),
      ).rejects.toThrow(/folhaBaseHost\.css/);
    }, TEMPO);
  });

  describe("contrato único ./host-base.css + ./app.css com ou sem dist/app.css na raiz", () => {
    const SENT_RAIZ = "--sentinela:raiz";
    const SENT_CSS = "--sentinela:cssPath";

    // Raiz temporária: preview/ copiado (o index.html aponta a ../dist/app.css, relativo a ela) e o resto ligado por symlink.
    const raizTemporaria = async (nome: string, distCss: string | null): Promise<string> => {
      const r = join(tmp, nome);
      await mkdir(r, { recursive: true });
      await cp(join(raiz, "preview"), join(r, "preview"), { recursive: true });
      for (const n of ["app.tsx", "src", "components", "hooks", "lib", "assets", "node_modules", "package.json", "tsconfig.json"]) {
        if (existsSync(join(raiz, n))) await symlink(join(raiz, n), join(r, n));
      }
      if (distCss !== null) {
        await mkdir(join(r, "dist"), { recursive: true });
        await writeFile(join(r, "dist/app.css"), distCss);
      }
      return r;
    };

    const medir = async (dir: string): Promise<{ sentinela: string; links: string[]; consola: string[]; externos: string[] }> => {
      const req = createRequire(join(config.playwrightDir, "package.json"));
      const browser = await req(config.playwrightDir).chromium.launch({ executablePath: config.chromiumPath, headless: true });
      const { servidor, url } = await preview.servir({ dir, porta: 0 });
      const origem = new URL(url).origin;
      const consola: string[] = [];
      const externos: string[] = [];
      try {
        const pagina = await browser.newPage();
        pagina.on("console", (x: { type: () => string; text: () => string }) => {
          if (x.type() === "error") consola.push(x.text());
        });
        pagina.on("pageerror", (e: Error) => consola.push(String(e.message)));
        await pagina.route("**/*", (rota: { request: () => { url: () => string }; continue: () => unknown; abort: () => unknown }) => {
          const u = rota.request().url();
          if (u.startsWith(origem + "/") || /^(data|blob|about):/.test(u)) return rota.continue();
          externos.push(u);
          return rota.abort();
        });
        await pagina.goto(`${url}?cenario=normal&separador=overview&tema=dark&locale=pt`, { waitUntil: "load" });
        await pagina.waitForLoadState("networkidle");
        const r = (await pagina.evaluate(() => ({
          sentinela: getComputedStyle(document.documentElement).getPropertyValue("--sentinela").trim(),
          links: Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((l) => l.getAttribute("href") ?? ""),
        }))) as { sentinela: string; links: string[] };
        return { ...r, consola, externos };
      } finally {
        await browser.close();
        servidor.close();
      }
    };

    const casos: [string, boolean, boolean][] = [
      ["dist presente + cssPath explícito", true, true],
      ["dist presente + cssPath por omissão", true, false],
      ["dist ausente + cssPath explícito", false, true],
    ];
    it.each(casos)("%s", async (nome, presente, explicito) => {
      const r = await raizTemporaria(`contrato-${nome.replace(/\W+/g, "-")}`, presente ? `:root{${SENT_RAIZ}}\n` : null);
      const cssExplicito = join(r, "explicito.css");
      await writeFile(cssExplicito, `:root{${SENT_CSS}}\n`);
      const out = join(r, "site");
      await preview.construir({ outDir: out, raiz: r, dadosDir: dados, ...(explicito ? { cssPath: cssExplicito } : {}) });
      const esperado = explicito ? await readFile(cssExplicito, "utf8") : await readFile(join(r, "dist/app.css"), "utf8");
      expect(await readFile(join(out, "app.css"), "utf8")).toBe(esperado);
      const html = await readFile(join(out, "index.html"), "utf8");
      expect(html).not.toMatch(/<link[^>]*rel="stylesheet"[^>]*href="\.\/assets\//);
      const m = await medir(out);
      expect(m.links.indexOf("./host-base.css")).toBeGreaterThanOrEqual(0);
      expect(m.links.indexOf("./host-base.css")).toBeLessThan(m.links.indexOf("./app.css"));
      expect(m.links.some((h) => h.startsWith("./assets/") && h.endsWith(".css"))).toBe(false);
      expect(m.sentinela).toBe(explicito ? "cssPath" : "raiz");
      expect(m.consola).toEqual([]);
      expect(m.externos).toEqual([]);
    }, TEMPO);

    it("dist ausente + cssPath por omissão: falha fechada a pedir 'preview --css'", async () => {
      const r = await raizTemporaria("contrato-sem-nada", null);
      await expect(preview.construir({ outDir: join(r, "site"), raiz: r, dadosDir: dados })).rejects.toThrow(/dist\/app\.css/);
    }, TEMPO);

    it("sem o ponto de inserção da folha da app no index.html: falha fechada", async () => {
      const r = await raizTemporaria("contrato-sem-link", `:root{${SENT_RAIZ}}\n`);
      const idx = join(r, "preview/index.html");
      await writeFile(idx, (await readFile(idx, "utf8")).replace(/<link[^>]*dist\/app\.css[^>]*>/, ""));
      await expect(preview.construir({ outDir: join(r, "site"), raiz: r, dadosDir: dados })).rejects.toThrow(/app\.css/);
    }, TEMPO);
  });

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
