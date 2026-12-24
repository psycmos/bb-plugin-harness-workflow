import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { construir, servir } from "./preview.mjs";
import { dadosDirPadrao } from "./preview-dados.mjs";

const raizPadrao = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEPARADORES = ["overview", "cockpit", "projects", "team", "decider", "guard", "parameters"];
const ZONAS = ["ficha", "cascata", "pagina"];
const TEMAS = ["dark", "light"];
const LOCALES = ["pt", "en"];
const MARCA = ".preview-build";

class ErroEntrada extends Error {}

async function lerConfig(raiz) {
  return JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8"));
}

function dentro(pai, alvo) {
  const rel = relative(pai, alvo);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** realpath do ancestral existente mais próximo + o resto (o destino pode ainda não existir). */
async function realpathFuturo(caminho) {
  const resto = [];
  let atual = resolve(caminho);
  while (!existsSync(atual)) {
    resto.unshift(atual.slice(dirname(atual).length + 1));
    atual = dirname(atual);
  }
  return join(await realpath(atual), ...resto);
}

/** Tabela fechada das entradas: qualquer outro valor falha (rc 2) antes de abrir o browser. */
export async function validarEntradas(o, { raiz = raizPadrao, config } = {}) {
  config ??= await lerConfig(raiz);
  const falha = (campo, validos) => {
    throw new ErroEntrada(`preview-capturar: ${campo} inválido ('${o[campo] ?? ""}'). Valores válidos: ${validos}.`);
  };
  const v = {
    cenario: o.cenario ?? Object.keys(config.cenarios)[0],
    separador: o.separador ?? "overview",
    zona: o.zona ?? "pagina",
    tema: o.tema ?? "dark",
    locale: o.locale ?? "pt",
    viewport: o.viewport ?? config.viewports[0].nome,
    variante: o.variante,
  };
  const cenarios = Object.keys(config.cenarios);
  if (!cenarios.includes(v.cenario)) falha("cenario", cenarios.join(", "));
  if (!SEPARADORES.includes(v.separador)) falha("separador", SEPARADORES.join(", "));
  if (!ZONAS.includes(v.zona)) falha("zona", ZONAS.join(", "));
  if (!TEMAS.includes(v.tema)) falha("tema", TEMAS.join(", "));
  if (!LOCALES.includes(v.locale)) falha("locale", LOCALES.join(", "));
  const viewport = config.viewports.find((x) => x.nome === v.viewport);
  if (!viewport) falha("viewport", config.viewports.map((x) => x.nome).join(", "));
  if (v.variante !== undefined) {
    if (!/^[a-z0-9-]{1,16}$/.test(v.variante) || !existsSync(join(raiz, "preview/variantes", v.variante))) {
      falha("variante", "nome ^[a-z0-9-]{1,16}$ com a pasta preview/variantes/<nome> existente");
    }
  }
  if (o.comparar !== undefined && v.zona !== "pagina") {
    throw new ErroEntrada("preview-capturar: --comparar só é válido com --zona pagina.");
  }
  const permitidos = [config.capturas.dir, ...(config.capturas.destinosPermitidos ?? [])].map((d) => resolve(raiz, d));
  permitidos.push(tmpdir());
  const out = await realpathFuturo(resolve(raiz, o.outDir ?? config.capturas.dir));
  const reais = await Promise.all(permitidos.map(realpathFuturo));
  if (!reais.some((p) => dentro(p, out))) {
    throw new ErroEntrada(`preview-capturar: --out fora das pastas permitidas. Válidas: ${permitidos.join(", ")}.`);
  }
  return { ...v, viewport, out, config };
}

function carregarPlaywright(config) {
  const env = config.variaveisAmbiente ?? {};
  const dir = process.env[env.playwrightDir] || config.playwrightDir;
  const exe = process.env[env.chromiumPath] || config.chromiumPath;
  if (!dir || !existsSync(dir)) {
    throw new Error(`preview-capturar: Playwright não encontrado em '${dir}' (parâmetro playwrightDir ou ${env.playwrightDir}).`);
  }
  if (!exe || !existsSync(exe)) {
    throw new Error(`preview-capturar: Chromium não encontrado em '${exe}' (parâmetro chromiumPath ou ${env.chromiumPath}).`);
  }
  const req = createRequire(join(dir, "package.json"));
  return { chromium: req(dir).chromium, exe };
}

function dimensoes(png) {
  return { largura: png.readUInt32BE(16), altura: png.readUInt32BE(20) };
}

/** Desvio-padrão (luminância) e fracção de pixéis diferentes, calculados no Chromium sem dependências. */
export async function pixeis(browser, { png, outro, faixaAltura }) {
  const pagina = await browser.newPage();
  try {
    await pagina.goto("about:blank");
    return await pagina.evaluate(
      async ({ a, b, faixa }) => {
        const ler = async (b64) => {
          const bin = atob(b64);
          const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
          const img = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
          const cv = new OffscreenCanvas(img.width, img.height);
          const cx = cv.getContext("2d");
          cx.drawImage(img, 0, 0);
          return { w: img.width, h: img.height, d: cx.getImageData(0, 0, img.width, img.height).data };
        };
        const A = await ler(a);
        let soma = 0;
        let soma2 = 0;
        const n = A.w * A.h;
        for (let i = 0; i < n; i++) {
          const l = 0.299 * A.d[i * 4] + 0.587 * A.d[i * 4 + 1] + 0.114 * A.d[i * 4 + 2];
          soma += l;
          soma2 += l * l;
        }
        const media = soma / n;
        const desvioPadrao = Math.sqrt(Math.max(0, soma2 / n - media * media));
        if (b === null) return { desvioPadrao };
        const B = await ler(b);
        if (B.w !== A.w || B.h < faixa) return { desvioPadrao, diferenca: 1 };
        const alt = Math.min(faixa, A.h);
        let difer = 0;
        for (let y = 0; y < alt; y++) {
          for (let x = 0; x < A.w; x++) {
            const i = (y * A.w + x) * 4;
            const j = (y * B.w + x) * 4;
            if (A.d[i] !== B.d[j] || A.d[i + 1] !== B.d[j + 1] || A.d[i + 2] !== B.d[j + 2]) difer++;
          }
        }
        return { desvioPadrao, diferenca: difer / (A.w * alt) };
      },
      { a: png.toString("base64"), b: outro ? outro.toString("base64") : null, faixa: faixaAltura ?? 0 },
    );
  } finally {
    await pagina.close();
  }
}

/**
 * Captura um PNG limpo da página (ou de uma zona). Opções: cenario, separador, zona, variante, tema, locale,
 * viewport, outDir, cssPath, dadosDir, comparar; `paginaDir` (opcional) reutiliza uma página já construída.
 */
export async function capturar(opcoes = {}) {
  const raiz = opcoes.raiz ?? raizPadrao;
  const v = await validarEntradas(opcoes, { raiz });
  const { config } = v;
  const { chromium, exe } = carregarPlaywright(config);
  let temp = null;
  let dir = opcoes.paginaDir;
  if (!dir || !existsSync(join(dir, MARCA))) {
    temp = await mkdtemp(join(tmpdir(), "preview-capturar-"));
    dir = join(temp, "site");
    await construir({
      outDir: dir,
      variante: v.variante,
      cssPath: opcoes.cssPath,
      dadosDir: opcoes.dadosDir ?? dadosDirPadrao(raiz, config),
      raiz,
    });
  }
  const { servidor, url } = await servir({ dir, porta: 0 });
  const origem = new URL(url).origin;
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  const consola = [];
  const pedidosExternos = [];
  try {
    const pagina = await browser.newPage({ viewport: { width: v.viewport.largura, height: v.viewport.altura } });
    pagina.on("console", (m) => {
      if (m.type() === "error") consola.push(m.text());
    });
    pagina.on("pageerror", (e) => consola.push(String(e.message ?? e)));
    await pagina.route("**/*", (rota) => {
      const u = rota.request().url();
      if (u.startsWith(origem + "/") || /^(data|blob|about):/.test(u)) return rota.continue();
      pedidosExternos.push(u);
      return rota.abort();
    });
    const q = new URLSearchParams({ cenario: v.cenario, separador: v.separador, tema: v.tema, locale: v.locale });
    await pagina.goto(`${url}?${q}`, { waitUntil: "load" });
    await pagina.waitForSelector(`#tab-${v.separador}[aria-selected="true"]`);
    await pagina.waitForLoadState("networkidle");
    await pagina.evaluate(() => document.fonts?.ready);
    const separadores = await pagina.locator('[role="tablist"] [role="tab"]').count();
    const textoSeparadorTeam = (await pagina.locator("#tab-team").textContent())?.trim() ?? "";
    const htmlDark = await pagina.evaluate(() => document.documentElement.classList.contains("dark"));
    const fundoTablist = await pagina.evaluate(() => Math.ceil(document.querySelector('[role="tablist"]').getBoundingClientRect().bottom));
    const outro = opcoes.comparar ? await readFile(resolve(opcoes.comparar)) : null;
    await mkdir(v.out, { recursive: true });
    const ficheiro = join(v.out, `${v.variante ?? "base"}-${v.zona}-${v.tema}.png`);
    let png;
    if (v.zona === "pagina") {
      png = await pagina.screenshot();
    } else {
      const sel = config.capturas.zonas[v.zona][v.variante ? "variante" : "base"];
      const alvo = pagina.locator(sel).first();
      await alvo.waitFor({ state: "attached" });
      await alvo.scrollIntoViewIfNeeded();
      png = await alvo.screenshot();
    }
    if (!opcoes.comparar || resolve(opcoes.comparar) !== resolve(ficheiro)) await writeFile(ficheiro, png);
    const medidas = await pixeis(browser, { png, outro, faixaAltura: fundoTablist });
    const { largura, altura } = dimensoes(png);
    return { ficheiro, largura, altura, consola, pedidosExternos, desvioPadrao: medidas.desvioPadrao, ...(outro ? { diferenca: medidas.diferenca } : {}), separadores, textoSeparadorTeam, htmlDark };
  } finally {
    await browser.close();
    await new Promise((ok) => servidor.close(ok));
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

const FLAGS = { "--cenario": "cenario", "--separador": "separador", "--zona": "zona", "--variante": "variante", "--tema": "tema", "--locale": "locale", "--viewport": "viewport", "--out": "outDir", "--comparar": "comparar" };

function lerArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const chave = FLAGS[argv[i]];
    if (!chave || argv[i + 1] === undefined) throw new ErroEntrada(`preview-capturar: argumento inválido '${argv[i]}'. Válidos: ${Object.keys(FLAGS).join(" ")}.`);
    o[chave] = argv[++i];
  }
  return o;
}

async function principal() {
  const o = lerArgs(process.argv.slice(2));
  await validarEntradas(o);
  const config = await lerConfig(raizPadrao);
  const r = await capturar(o);
  console.log(r.ficheiro);
  if (r.diferenca !== undefined) {
    console.log(`diferenca ${r.diferenca}`);
    if (r.diferenca > config.capturas.limiteDiferencaPixeis) process.exitCode = 1;
  }
  if (r.consola.length || r.pedidosExternos.length) {
    console.error(`consola: ${r.consola.length} erro(s); pedidos externos: ${r.pedidosExternos.length}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  principal().catch((e) => {
    console.error(e.message);
    process.exit(e instanceof ErroEntrada ? 2 : 1);
  });
}
