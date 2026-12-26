import { realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { defaultExecFile } from "../release-train/executors";
import { isSafeCommandArg } from "../release-train/schema";
import { IntencoesSaidaSchema, type IntencoesSaida } from "../engine/intencoes";
import { resolveHarnessReleasesRoot } from "./skill-catalog";

/**
 * Executor de leitura da CLI do harness. Lista FECHADA de comandos (HC-16): acrescentar um
 * comando exige mudar este ficheiro e o teste. Sem shell, env só com PATH, nunca lança e
 * nunca devolve stderr. Prazo e tecto são obrigatórios do chamador (sem valor por omissão).
 */
export const HARNESS_CLI_COMANDOS = {
  intencoes_listar: { script: join("locais", "fluxo", "intencoes.mjs"), args: ["--listar", "--json"] },
} as const;

export type HarnessCliComando = keyof typeof HARNESS_CLI_COMANDOS;

export type HarnessCliMotivo =
  | "parametros-invalidos" | "comando-desconhecido" | "caminho-recusado" | "sem-release"
  | "script-em-falta" | "fora-da-release" | "prazo" | "nao-arrancou" | "rc-inesperado"
  | "saida-grande" | "saida-invalida" | "saida-incoerente";

export type HarnessCliResultado =
  | { ok: true; release: string; valor: IntencoesSaida }
  | { ok: false; motivo: HarnessCliMotivo; codigo?: string };

export interface HarnessCliPedido {
  comando: HarnessCliComando;
  /** Prazo em milissegundos (inteiro > 0), obrigatório. */
  timeoutMs: number;
  /** Tecto da saída em bytes (inteiro > 0), obrigatório. */
  maxBytes: number;
  releasesRoot?: string;
  /** Ambiente do chamador: só o PATH passa ao filho. */
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  execFile?: typeof defaultExecFile;
}

const RC_VALIDOS = new Set([0, 1, 2]);
const falha = (motivo: HarnessCliMotivo, codigo?: string): HarnessCliResultado =>
  codigo === undefined ? { ok: false, motivo } : { ok: false, motivo, codigo };
const inteiroPositivo = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

export async function correrHarnessCli(pedido: HarnessCliPedido): Promise<HarnessCliResultado> {
  try {
    return await executar(pedido);
  } catch {
    return falha("nao-arrancou");
  }
}

async function executar(p: HarnessCliPedido): Promise<HarnessCliResultado> {
  if (!inteiroPositivo(p.timeoutMs) || !inteiroPositivo(p.maxBytes)) return falha("parametros-invalidos");
  if (!Object.prototype.hasOwnProperty.call(HARNESS_CLI_COMANDOS, p.comando)) return falha("comando-desconhecido");
  const def = HARNESS_CLI_COMANDOS[p.comando];

  const raiz = resolveHarnessReleasesRoot(p.releasesRoot);
  if (!isSafeCommandArg(raiz)) return falha("caminho-recusado");

  let raizReal: string;
  let release: string;
  try {
    raizReal = await realpath(raiz);
    release = await realpath(join(raiz, "current"));
  } catch {
    return falha("sem-release");
  }
  let script: string;
  try {
    script = await realpath(join(release, def.script));
  } catch {
    return falha("script-em-falta");
  }
  if (!script.startsWith(raizReal + sep) || !release.startsWith(raizReal + sep)) {
    return falha("fora-da-release");
  }
  if (!isSafeCommandArg(script) || !isSafeCommandArg(release)) return falha("caminho-recusado");

  const exec = p.execFile ?? defaultExecFile;
  const r = await exec("node", [script, ...def.args], {
    cwd: release,
    env: { PATH: (p.env ?? process.env).PATH ?? "" },
    timeoutMs: p.timeoutMs,
    ...(p.killGraceMs === undefined ? {} : { killGraceMs: p.killGraceMs }),
  });

  if (r.timedOut) return falha("prazo");
  if (r.errorCode === "UNSAFE_PROGRAM" || r.errorCode === "UNSAFE_ARG") return falha("caminho-recusado");
  if (r.errorCode) return falha("nao-arrancou", r.errorCode);
  // Código 1 sem qualquer saída: a peça A imprime sempre a forma; sem ela é morte por sinal.
  if (!RC_VALIDOS.has(r.status) || (r.status === 1 && r.stdout.trim() === "")) return falha("rc-inesperado");
  if (Buffer.byteLength(r.stdout, "utf8") > p.maxBytes) return falha("saida-grande");

  let bruto: unknown;
  try {
    bruto = JSON.parse(r.stdout);
  } catch {
    return falha("saida-invalida");
  }
  const parsed = IntencoesSaidaSchema.safeParse(bruto);
  if (!parsed.success) return falha("saida-invalida");
  if (parsed.data.ok !== (r.status === 0)) return falha("saida-incoerente");
  return { ok: true, release: basename(release), valor: parsed.data };
}
