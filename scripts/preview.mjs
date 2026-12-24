import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dadosDirPadrao } from "./preview-dados.mjs";

const raizPadrao = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MARCA = ".preview-build";
const MSG_CSS = "preview: falta dist/app.css; corre 'preview --css' (node scripts/preview.mjs --css) para o gerar no worktree.";

async function lerConfig(raiz) {
  return JSON.parse(await readFile(join(raiz, "preview/preview.config.json"), "utf8"));
}

async function listar(dir) {
  const saida = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) saida.push(...(await listar(p)));
    else saida.push(p);
  }
  return saida;
}

/** Mapa «módulo de produto → ficheiro da variante». Falha se a variante ou um dos ficheiros não corresponder. */
async function lerVariante(raiz, variantesDir, nome) {
  const dir = join(variantesDir, nome);
  if (!existsSync(dir)) throw new Error(`preview: variante '${nome}' inexistente (${dir}).`);
  const mapa = new Map();
  for (const ficheiro of await listar(dir)) {
    const rel = relative(dir, ficheiro);
    const produto = join(raiz, rel);
    if (!existsSync(produto)) {
      throw new Error(`preview: o ficheiro '${rel}' da variante '${nome}' não corresponde a nenhum módulo de produto.`);
    }
    mapa.set(produto, ficheiro);
  }
  return mapa;
}

function pluginVariantes(mapa) {
  return {
    name: "preview-variantes",
    enforce: "pre",
    async resolveId(origem, importador, opcoes) {
      if (!importador || mapa.size === 0) return null;
      const resolvido = await this.resolve(origem, importador, { ...opcoes, skipSelf: true });
      if (!resolvido) return null;
      const alvo = mapa.get(resolvido.id.split("?")[0]);
      // A variante pode reexportar o original por @orig/...: o próprio ficheiro da variante não se substitui.
      if (alvo && importador.split("?")[0] !== alvo) return alvo;
      return null;
    },
  };
}

const MARCADOR_APP = "<!--preview-folha-app-->";
const LIGACAO_APP = /<link\b[^>]*\bhref=["']\.\.\/dist\/app\.css["'][^>]*>/;

/** Tira a folha da app do alcance do Vite (senão empacota o dist/app.css da raiz e ignora o cssPath): deixa só um marcador. */
function pluginFolhaApp() {
  return {
    name: "preview-folha-app",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        if (!LIGACAO_APP.test(html)) throw new Error("preview: o index.html de origem não liga ../dist/app.css.");
        return html.replace(LIGACAO_APP, MARCADOR_APP);
      },
    },
  };
}

export async function construir({ outDir, variante, cssPath, hostBaseCssPath, hostBaseFontesDir, variantesDir, dadosDir, raiz = raizPadrao } = {}) {
  if (!outDir) throw new Error("preview: falta outDir.");
  const config = await lerConfig(raiz);
  const hostCss = hostBaseCssPath ?? (config.folhaBaseHost?.css ? resolve(raiz, config.folhaBaseHost.css) : "");
  if (!hostCss || !existsSync(hostCss)) {
    throw new Error("preview: falta a folha de base do host (folhaBaseHost.css em preview/preview.config.json ou hostBaseCssPath inexistente).");
  }
  const fontesDir = hostBaseFontesDir ?? (config.folhaBaseHost?.fontesDir ? resolve(raiz, config.folhaBaseHost.fontesDir) : "");
  if (fontesDir && !existsSync(fontesDir)) {
    throw new Error(`preview: folhaBaseHost.fontesDir inexistente (${fontesDir}).`);
  }
  const css = cssPath ?? join(raiz, "dist/app.css");
  if (!existsSync(css)) throw new Error(MSG_CSS);
  const mapa = variante ? await lerVariante(raiz, variantesDir ?? join(raiz, "preview/variantes"), variante) : new Map();
  let vite;
  try {
    vite = await import("vite");
  } catch {
    throw new Error("preview: o pacote 'vite' não está instalado (vem com o vitest); corre 'npm install'.");
  }
  const saida = resolve(outDir);
  // Só se limpa uma pasta que não existe, está vazia ou foi criada por esta ferramenta (marca).
  if (existsSync(saida) && (await readdir(saida)).length > 0 && !existsSync(join(saida, MARCA))) {
    throw new Error(`preview: recusado, o destino '${saida}' não está vazio e não é uma pasta de pré-visualização; usa uma pasta nova ou vazia.`);
  }
  await vite.build({
    root: join(raiz, "preview"),
    configFile: false,
    logLevel: "silent",
    base: "./",
    plugins: [pluginVariantes(mapa), pluginFolhaApp()],
    resolve: {
      alias: [
        { find: /^@get-bb\/plugin-sdk\/app$/, replacement: join(raiz, "preview/sdk-shim.tsx") },
        { find: /^@orig(?=\/|$)/, replacement: raiz },
        { find: /^@(?=\/)/, replacement: raiz },
      ],
    },
    build: { outDir: saida, emptyOutDir: true, minify: false, sourcemap: false, rollupOptions: { input: join(raiz, "preview/index.html") } },
  });
  await copyFile(css, join(saida, "app.css"));
  // O index.html de origem aponta a ../dist/app.css; na página construída o CSS (cssPath) fica ao lado (senão: 404 na consola).
  const indice = join(saida, "index.html");
  await copyFile(hostCss, join(saida, "host-base.css"));
  if (fontesDir) {
    await mkdir(join(saida, "fonts"), { recursive: true });
    for (const nome of await readdir(fontesDir)) {
      if (nome.endsWith(".woff2")) await copyFile(join(fontesDir, nome), join(saida, "fonts", nome));
    }
  }
  const html = await readFile(indice, "utf8");
  const posicao = html.indexOf(MARCADOR_APP);
  if (posicao < 0) throw new Error("preview: o index.html construído não liga ./app.css.");
  const ligacoes = '<link rel="stylesheet" href="./host-base.css" />\n    <link rel="stylesheet" href="./app.css" />';
  await writeFile(indice, html.slice(0, posicao) + ligacoes + html.slice(posicao + MARCADOR_APP.length));
  await copyFile(join(raiz, "preview/preview.config.json"), join(saida, "preview.config.json"));
  if (dadosDir && existsSync(dadosDir)) {
    await mkdir(join(saida, "dados"), { recursive: true });
    for (const nome of await readdir(dadosDir)) {
      if (nome.endsWith(".json")) await copyFile(join(dadosDir, nome), join(saida, "dados", nome));
    }
  }
  await writeFile(join(saida, MARCA), "gerado por scripts/preview.mjs\n");
  return { ficheiros: (await listar(saida)).map((f) => relative(saida, f)) };
}

function correr(cmd, args, opcoes) {
  return new Promise((ok, falha) => {
    const filho = spawn(cmd, args, { ...opcoes, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    filho.stdout.on("data", (d) => (out += d));
    filho.stderr.on("data", (d) => (err += d));
    filho.on("error", falha);
    filho.on("close", (code) => (code === 0 ? ok(out) : falha(new Error(`preview: '${cmd} ${args.join(" ")}' saiu com ${code}: ${err.trim()}`))));
  });
}

/** Gera dist/app.css com `bb plugin build .` só se a pasta não for a do plugin instalado (fail-closed). Nunca chama reload/install. */
export async function gerarCss({ raiz = raizPadrao, env = process.env } = {}) {
  const pkg = JSON.parse(await readFile(join(raiz, "package.json"), "utf8"));
  const id = String(pkg.name).replace(/^bb-plugin-/, "");
  let origem;
  try {
    const lista = JSON.parse(await correr("bb", ["plugin", "list", "--json"], { cwd: raiz, env }));
    const entrada = (lista.plugins ?? []).find((p) => p.id === id || p.id === pkg.name);
    const fonte = entrada?.source;
    if (typeof fonte !== "string" || !fonte.startsWith("path:")) throw new Error("origem sem caminho");
    origem = await realpath(fonte.slice("path:".length));
  } catch (e) {
    throw new Error(`preview --css: recusado, não consegui ler a origem do plugin instalado (${e.message}).`);
  }
  if (origem === (await realpath(raiz))) {
    throw new Error("preview --css: recusado, esta pasta é a do plugin instalado; corre num worktree separado.");
  }
  await correr("bb", ["plugin", "build", "."], { cwd: raiz, env });
}

const TIPOS = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

export async function servir({ dir, porta }) {
  const base = resolve(dir);
  const servidor = createServer(async (req, res) => {
    try {
      const caminho = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (caminho === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      let alvo = resolve(base, "." + (caminho.endsWith("/") ? caminho + "index.html" : caminho));
      if (alvo !== base && !alvo.startsWith(base + sep)) throw Object.assign(new Error("fora"), { code: "ENOENT" });
      if ((await stat(alvo)).isDirectory()) alvo = join(alvo, "index.html");
      res.writeHead(200, { "content-type": TIPOS[extname(alvo)] ?? "application/octet-stream" });
      res.end(await readFile(alvo));
    } catch {
      res.writeHead(404).end("não encontrado");
    }
  });
  await new Promise((ok, falha) => {
    servidor.once("error", falha);
    servidor.listen(porta, "127.0.0.1", ok);
  });
  return { servidor, url: `http://127.0.0.1:${servidor.address().port}/` };
}

function lerArgs(argv) {
  const o = { serve: false, css: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--serve") o.serve = true;
    else if (a === "--css") o.css = true;
    else if (a === "--variante") o.variante = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else throw new Error(`preview: argumento desconhecido '${a}'.`);
  }
  return o;
}

async function principal() {
  const args = lerArgs(process.argv.slice(2));
  if (args.css) {
    await gerarCss({});
    if (!args.serve && !args.out && !args.variante) return;
  }
  const config = await lerConfig(raizPadrao);
  const outDir = resolve(raizPadrao, args.out ?? "preview/dist");
  await construir({ outDir, variante: args.variante, dadosDir: dadosDirPadrao(raizPadrao, config) });
  if (args.serve) {
    const { url } = await servir({ dir: outDir, porta: config.porta });
    console.log(`Pré-visualização em ${url}`);
  } else {
    console.log(`Pré-visualização construída em ${outDir}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  principal().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
