import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultExecFile } from "../src/release-train/executors";
import { HARNESS_CLI_COMANDOS, correrHarnessCli, type HarnessCliComando } from "../src/server/harness-cli";

const FORMA_OK = {
  versao: 1,
  ok: true,
  ficheiro: "/x/INTENCOES-PERMANENTES.md",
  sha256: "b".repeat(64),
  bytes: 10,
  agora: "2026-12-26",
  entradas: [
    {
      id: "int-a", titulo: "T", autor: "dono", ambito: "global", inicio: "2026-12-10", fim: "ate-eu-dizer",
      texto: "t", naoFazer: "n", ponteiro: "p", estado: "activa",
    },
  ],
  contagens: { total: 1, activas: 1, expiradas: 0, futuras: 0 },
  erros: [],
};
const FORMA_KO = {
  ...FORMA_OK, ok: false, ficheiro: null, sha256: null, bytes: null, agora: null,
  entradas: [], contagens: { total: 0, activas: 0, expiradas: 0, futuras: 0 }, erros: ["falhou"],
};

let base: string;
let seq = 0;
beforeAll(async () => { base = await mkdtemp(join(tmpdir(), "harness-cli-test-")); });
afterAll(async () => { await rm(base, { recursive: true, force: true }); });

interface Opcoes {
  stdout?: string;
  stderr?: string;
  code?: number;
  sleepMs?: number;
  signal?: boolean;
  semScript?: boolean;
  nomeRaiz?: string;
}
interface Montada { root: string; dir: string; marca: string; argv: string; env: string; pid: string; sha: string }

async function montar(o: Opcoes = {}): Promise<Montada> {
  seq += 1;
  const dir = join(base, `c${seq}`);
  const root = join(dir, o.nomeRaiz ?? "releases");
  const sha = `sha${seq}`;
  const rel = join(root, sha);
  await mkdir(join(rel, "locais", "fluxo"), { recursive: true });
  const m: Montada = { root, dir, sha, marca: join(dir, "marca"), argv: join(dir, "argv.json"), env: join(dir, "env.json"), pid: join(dir, "pid") };
  if (!o.semScript) await writeFile(join(rel, "locais", "fluxo", "intencoes.mjs"), script(m, o));
  await symlink(sha, join(root, "current"));
  return m;
}

function script(m: Montada, o: Opcoes): string {
  return `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(m.marca)}, "correu");
writeFileSync(${JSON.stringify(m.argv)}, JSON.stringify(process.argv.slice(1)));
writeFileSync(${JSON.stringify(m.env)}, JSON.stringify(Object.keys(process.env)));
writeFileSync(${JSON.stringify(m.pid)}, String(process.pid));
${o.stderr ? `process.stderr.write(${JSON.stringify(o.stderr)});` : ""}
${o.stdout !== undefined ? `process.stdout.write(${JSON.stringify(o.stdout)});` : ""}
${o.signal ? `process.kill(process.pid, "SIGKILL");` : ""}
${o.sleepMs ? `setTimeout(() => {}, ${o.sleepMs});` : ""}
process.exitCode = ${o.code ?? 0};
`;
}

const T = { timeoutMs: 20_000, maxBytes: 1_000_000, killGraceMs: 100 };
const correr = (m: Montada, extra: Record<string, unknown> = {}) =>
  correrHarnessCli({ comando: "intencoes_listar", releasesRoot: m.root, ...T, ...extra } as never);
const json = (o: unknown) => JSON.stringify(o);

describe("correrHarnessCli (executor)", () => {
  it("HC-01 fixture válida devolve ok com release e valor, e o argv exacto", async () => {
    const m = await montar({ stdout: json(FORMA_OK) });
    const r = await correr(m);
    expect(r).toMatchObject({ ok: true, release: m.sha });
    if (r.ok) expect(r.valor.entradas[0]!.id).toBe("int-a");
    const argv = JSON.parse(await readFile(m.argv, "utf8")) as string[];
    expect(argv.slice(1)).toEqual(["--listar", "--json"]);
    expect(argv[0]!.endsWith(join(m.sha, "locais", "fluxo", "intencoes.mjs"))).toBe(true);
  });

  it("HC-02 raiz com ponto e vírgula é recusada sem correr", async () => {
    const m = await montar({ stdout: json(FORMA_OK), nomeRaiz: "a;b" });
    expect(await correr(m)).toMatchObject({ ok: false, motivo: "caminho-recusado" });
    expect(existsSync(m.marca)).toBe(false);
  });

  it("HC-03 o executor entrega só PATH antes da injecção e o filho real só vê a lista fechada", async () => {
    // Lista fechada: excesso = qualquer nome observado fora de `permitidos` (PWD só se a plataforma o puser).
    const excesso = (observados: readonly string[], permitidos: readonly string[]) =>
      observados.filter((k) => !permitidos.includes(k) && k !== "PWD");
    const FRONTEIRA = ["PATH"];
    const GUARDA_W0J = ["NODE_OPTIONS", "H5_BB_MAIN_ROOT", "H5_SEM_TRANSPORTE_REAL", "H5_GUARDA_REGISTO"];
    const comGuarda = typeof process.env.H5_GUARDA_REGISTO === "string";
    const filhoPermitidos = comGuarda ? [...FRONTEIRA, ...GUARDA_W0J] : FRONTEIRA;

    // HC-03c: controlo negativo da lista fechada (cada excesso é detectado separadamente).
    expect(excesso(["PATH", "H5_IMPOSTOR"], filhoPermitidos)).toEqual(["H5_IMPOSTOR"]);
    expect(excesso(["PATH", "_EXTRA"], filhoPermitidos)).toEqual(["_EXTRA"]);
    expect(excesso(["PATH", ...GUARDA_W0J, "H5_IMPOSTOR"], [...FRONTEIRA, ...GUARDA_W0J])).toEqual(["H5_IMPOSTOR"]);
    expect(excesso(["PATH", ...GUARDA_W0J, "_EXTRA"], [...FRONTEIRA, ...GUARDA_W0J])).toEqual(["_EXTRA"]);
    expect(excesso(["PATH", "NODE_OPTIONS"], FRONTEIRA)).toEqual(["NODE_OPTIONS"]);

    const pathPai = process.env.PATH;
    const sentinelaAntes = process.env.SEGREDO_PROVA;
    process.env.SEGREDO_PROVA = "valor-secreto";
    try {
      // HC-03a: fronteira antes da injecção — fotografia de nomes e booleano, nunca valores.
      const fotos: Array<{ chaves: string[]; pathIgual: boolean }> = [];
      const espiao: typeof defaultExecFile = (program, args, options) => {
        const env = options?.env ?? {};
        fotos.push({ chaves: Object.keys(env), pathIgual: env.PATH === pathPai });
        return defaultExecFile(program, args, options);
      };
      const m = await montar({ stdout: json(FORMA_OK) });
      expect((await correr(m, { execFile: espiao })).ok).toBe(true);
      expect(fotos).toHaveLength(1);
      expect(fotos[0]!.chaves).toEqual(["PATH"]);
      expect(fotos[0]!.pathIgual).toBe(true);

      // HC-03b: filho real — sem a sentinela e só com a lista fechada.
      const chaves = JSON.parse(await readFile(m.env, "utf8")) as string[];
      expect(chaves).toContain("PATH");
      expect(chaves).not.toContain("SEGREDO_PROVA");
      expect(excesso(chaves, filhoPermitidos)).toEqual([]);
      for (const k of filhoPermitidos) expect(chaves).toContain(k);
    } finally {
      if (sentinelaAntes === undefined) delete process.env.SEGREDO_PROVA;
      else process.env.SEGREDO_PROVA = sentinelaAntes;
    }
    expect(process.env.SEGREDO_PROVA).toBe(sentinelaAntes);
  });

  it("HC-04 sem current ou sem raiz dá sem-release", async () => {
    const m = await montar();
    await rm(join(m.root, "current"));
    expect(await correr(m)).toMatchObject({ ok: false, motivo: "sem-release" });
    expect(await correr(m, { releasesRoot: join(m.dir, "nao-existe") })).toMatchObject({ ok: false, motivo: "sem-release" });
  });

  it("HC-05 current sem o script dá script-em-falta", async () => {
    const m = await montar({ semScript: true });
    expect(await correr(m)).toMatchObject({ ok: false, motivo: "script-em-falta" });
  });

  it("HC-06 current para fora da raiz dá fora-da-release", async () => {
    const m = await montar({ stdout: json(FORMA_OK) });
    const fora = join(m.dir, "fora");
    await mkdir(join(fora, "locais", "fluxo"), { recursive: true });
    await writeFile(join(fora, "locais", "fluxo", "intencoes.mjs"), script(m, { stdout: json(FORMA_OK) }));
    await rm(join(m.root, "current"));
    await symlink(fora, join(m.root, "current"));
    expect(await correr(m)).toMatchObject({ ok: false, motivo: "fora-da-release" });
    expect(existsSync(m.marca)).toBe(false);
  });

  it("HC-07 passado o prazo mata o processo", async () => {
    const m = await montar({ sleepMs: 30_000, stdout: "" });
    const r = await correr(m, { timeoutMs: 400 });
    expect(r).toMatchObject({ ok: false, motivo: "prazo" });
    const pid = Number(await readFile(m.pid, "utf8"));
    const vivo = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && vivo(); i += 1) await new Promise((r2) => setTimeout(r2, 50));
    expect(vivo()).toBe(false);
  });

  it("HC-08 tecto de bytes: exacto passa, mais um recusa", async () => {
    const s = json(FORMA_OK);
    const exacto = Buffer.byteLength(s);
    const a = await montar({ stdout: s });
    expect((await correr(a, { maxBytes: exacto })).ok).toBe(true);
    const b = await montar({ stdout: `${s} ` });
    expect(await correr(b, { maxBytes: exacto })).toMatchObject({ ok: false, motivo: "saida-grande" });
  });

  it("HC-09 saída inválida", async () => {
    const sem = (k: string) => { const o: Record<string, unknown> = { ...FORMA_OK }; delete o[k]; return o; };
    const casos = [
      "isto não é json",
      json({ ...FORMA_OK, versao: 2 }),
      json({ ...FORMA_OK, extra: 1 }),
      json(sem("agora")),
      json({ ...FORMA_OK, entradas: [{ ...FORMA_OK.entradas[0], estado: "outro" }] }),
      json({ ...FORMA_OK, entradas: [{ ...FORMA_OK.entradas[0], inicio: "2026-1-1" }] }),
      json({ ...FORMA_OK, contagens: { total: 9, activas: 1, expiradas: 0, futuras: 0 } }),
    ];
    expect(casos).toHaveLength(7);
    for (const stdout of casos) {
      const m = await montar({ stdout });
      expect(await correr(m), stdout).toMatchObject({ ok: false, motivo: "saida-invalida" });
    }
  });

  it("HC-10 código e ok incoerentes", async () => {
    const a = await montar({ stdout: json(FORMA_KO), code: 0 });
    expect(await correr(a)).toMatchObject({ ok: false, motivo: "saida-incoerente" });
    const b = await montar({ stdout: json(FORMA_OK), code: 1 });
    expect(await correr(b)).toMatchObject({ ok: false, motivo: "saida-incoerente" });
  });

  it("HC-11 códigos 0, 1 e 2 coerentes devolvem o valor", async () => {
    for (const [stdout, code, okEsperado] of [[json(FORMA_OK), 0, true], [json(FORMA_KO), 1, false], [json(FORMA_KO), 2, false]] as const) {
      const m = await montar({ stdout, code });
      const r = await correr(m);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.valor.ok).toBe(okEsperado);
    }
  });

  it("HC-12 código inesperado ou sinal dá rc-inesperado", async () => {
    for (const o of [{ code: 3, stdout: json(FORMA_KO) }, { code: 126, stdout: "" }, { signal: true }] as Opcoes[]) {
      const m = await montar(o);
      expect(await correr(m), JSON.stringify(o)).toMatchObject({ ok: false, motivo: "rc-inesperado" });
    }
  });

  it("HC-13 PATH vazio dá nao-arrancou com ENOENT sem excepção", async () => {
    const m = await montar({ stdout: json(FORMA_OK) });
    expect(await correr(m, { env: { PATH: "" } })).toMatchObject({ ok: false, motivo: "nao-arrancou", codigo: "ENOENT" });
  });

  it("HC-14 o stderr nunca aparece no resultado", async () => {
    const marca = "TEXTO-RECONHECIVEL-STDERR";
    const a = await montar({ stdout: json(FORMA_OK), stderr: marca });
    expect(JSON.stringify(await correr(a))).not.toContain(marca);
    const b = await montar({ stdout: "", stderr: marca, code: 3 });
    expect(JSON.stringify(await correr(b))).not.toContain(marca);
  });

  it("HC-15 comando fora da lista é recusado sem correr", async () => {
    const m = await montar({ stdout: json(FORMA_OK) });
    expect(await correr(m, { comando: "outro" as unknown as HarnessCliComando })).toMatchObject({ ok: false, motivo: "comando-desconhecido" });
    expect(existsSync(m.marca)).toBe(false);
  });

  it("HC-16 a lista fechada tem 1 entrada com os argumentos fixos", () => {
    expect(Object.keys(HARNESS_CLI_COMANDOS)).toEqual(["intencoes_listar"]);
    expect(HARNESS_CLI_COMANDOS.intencoes_listar.args).toEqual(["--listar", "--json"]);
  });

  it("HC-17 duas chamadas em simultâneo funcionam", async () => {
    const m = await montar({ stdout: json(FORMA_OK) });
    const [a, b] = await Promise.all([correr(m), correr(m)]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
  });

  it("HC-18 prazo ou tecto inválidos não correm nada", async () => {
    const m = await montar({ stdout: json(FORMA_OK) });
    for (const param of ["timeoutMs", "maxBytes"]) {
      for (const valor of [undefined, 0, -1, 1.5, Number.NaN]) {
        const r = await correr(m, { [param]: valor });
        expect(r, `${param}=${String(valor)}`).toMatchObject({ ok: false, motivo: "parametros-invalidos" });
      }
    }
    expect(existsSync(m.marca)).toBe(false);
  });

  it("HC-99 cobertura: um it por id e sem simulacros", () => {
    const fonte = readFileSync(new URL(import.meta.url), "utf8");
    const ids = [...fonte.matchAll(/^\s*it\("(HC-\d\d)/gm)].map((x) => x[1]);
    const esperados = Array.from({ length: 18 }, (_, i) => `HC-${String(i + 1).padStart(2, "0")}`).concat("HC-99");
    expect(ids).toEqual(esperados);
    expect(fonte.includes("vi" + ".mock")).toBe(false);
    expect(fonte.includes("vi" + ".spyOn")).toBe(false);
    expect(basename(import.meta.url)).toBe("harness-cli.test.ts");
  });
});
