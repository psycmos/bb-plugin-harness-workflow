import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dadosDirPadrao } from "./preview-dados.mjs";

const raiz = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPadrao = join(raiz, "preview/preview.config.json");

/** Chave estável do input: chaves ordenadas; ausente conta como null. */
export function chaveDoInput(input) {
  const ordenar = (v) => {
    if (Array.isArray(v)) return v.map(ordenar);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordenar(v[k])]));
    }
    return v;
  };
  return JSON.stringify(ordenar(input ?? null));
}

/** Amostra = base comum (config.gravacao.amostraCapacidade) + sobreposições do cenário + pool do cenário. */
function amostraCapacidade(config, cenario, hostId, agoraMs) {
  const base = config.gravacao.amostraCapacidade;
  if (!base) throw new Error("preview-gravar: falta gravacao.amostraCapacidade no config.");
  const { readyCount, ...resto } = base;
  const sobrepor = cenario.amostra ?? {};
  const pool = cenario.capacidade;
  return {
    ...structuredClone(resto),
    ...structuredClone(sobrepor),
    sampleId: `smp_preview_${pool.poolKey}_${pool.usedPercent}`,
    hostId,
    observedAtMs: agoraMs,
    pools: [{
      poolKey: pool.poolKey,
      state: pool.state,
      usedPercent: pool.usedPercent,
      readyCount: pool.readyCount ?? readyCount,
      exhausted: pool.exhausted ?? false,
    }],
  };
}

async function carregarServidor() {
  let vite;
  try {
    vite = await import("vite");
  } catch {
    throw new Error("preview-gravar: o pacote 'vite' não está instalado (vem com o vitest); corre 'npm install'.");
  }
  const servidor = await vite.createServer({
    root: raiz,
    configFile: false,
    logLevel: "silent",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { "@": raiz } },
    optimizeDeps: { noDiscovery: true },
  });
  const [mod, armazem] = await Promise.all([
    servidor.ssrLoadModule("/server.ts"),
    servidor.ssrLoadModule("/src/server/storage.ts"),
  ]);
  return { servidor, mod, armazem };
}

function kvEmMemoria() {
  const valores = new Map();
  return {
    async get(chave) { return valores.get(chave); },
    async set(chave, valor) { valores.set(chave, structuredClone(valor)); },
  };
}

/** Grava uma leitura como o host a chamaria: entrada omitida/undefined vira null (`e.input ?? null`). */
export async function gravarLeitura({ contrato, servico, leitura }) {
  const def = contrato[leitura.metodo];
  if (!def) throw new Error(`preview-gravar: método fora do contrato: ${leitura.metodo}`);
  const input = leitura.semInput ? null : (leitura.input ?? null);
  const chave = chaveDoInput(input);
  const validacao = def.input.safeParse(input);
  if (!validacao.success) return { chave, resposta: { inputRecusado: validacao.error.message } };
  if (typeof servico[leitura.metodo] !== "function") {
    throw new Error(`preview-gravar: o serviço não implementa ${leitura.metodo}`);
  }
  const resposta = await servico[leitura.metodo](validacao.data);
  const saida = def.output.safeParse(resposta);
  if (!saida.success) {
    throw new Error(`preview-gravar: ${leitura.metodo} devolveu fora do contrato: ${saida.error.message}`);
  }
  return { chave, resposta };
}

async function gravarCenario({ mod, armazem, config, nome }) {
  const { agoraMs, gravadoEm, hostId } = config.gravacao;
  const cenario = config.cenarios[nome];
  const servico = mod.createHarnessService({
    store: armazem.createHarnessStore(kvEmMemoria()),
    localHostId: hostId,
    defaultLocale: config.gravacao.idioma ?? "en",
    now: () => agoraMs,
    capacityDeps: { readSample: async () => amostraCapacidade(config, cenario, hostId, agoraMs) },
  });
  const contrato = mod.rpcContract;
  const metodos = {};
  try {
    for (const leitura of config.metodosLeitura) {
      const { chave, resposta } = await gravarLeitura({ contrato, servico, leitura });
      (metodos[leitura.metodo] ??= {})[chave] = resposta;
    }
  } finally {
    await servico.disposeCapacityRuntime?.();
  }
  return { cenario: nome, gravadoEm, metodos };
}

/** Grava <cenario>.json em dadosDirPadrao (fora da árvore) ou em outDir a partir do serviço real em memória. */
export async function gravar({ outDir, configPath = configPadrao } = {}) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const destino = outDir ? resolve(raiz, outDir) : dadosDirPadrao(raiz, config);
  await mkdir(destino, { recursive: true });
  const { servidor, mod, armazem } = await carregarServidor();
  const ficheiros = [];
  try {
    for (const nome of Object.keys(config.cenarios)) {
      const dados = await gravarCenario({ mod, armazem, config, nome });
      const ficheiro = join(destino, `${nome}.json`);
      await writeFile(ficheiro, `${JSON.stringify(dados, null, 2)}\n`);
      ficheiros.push(ficheiro);
    }
  } finally {
    await servidor.close();
  }
  return { ficheiros };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  gravar().then(
    ({ ficheiros }) => { for (const f of ficheiros) console.log(f); },
    (erro) => { console.error(erro instanceof Error ? erro.message : erro); process.exit(1); },
  );
}
