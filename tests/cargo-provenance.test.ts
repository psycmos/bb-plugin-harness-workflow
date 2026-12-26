import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cargoProvenanceContract as contract, cargoProvenanceHandlers } from "../src/server/cargo-provenance";

const flux = "locais/fluxo/";
const release = "a".repeat(40);
const fixtureDate = "2026-12-26T14:00:00+00:00";
let base: string;
let repo: string;
let install: string;
let plugin: string;
let releasesRoot: string;
let handlers: ReturnType<typeof cargoProvenanceHandlers>;

async function put(root: string, file: string, contents: string | object) {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof contents === "string" ? contents : JSON.stringify(contents));
}

function git(...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8", env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_DATE: fixtureDate, GIT_COMMITTER_DATE: fixtureDate,
    },
  }).trim();
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "cargo-provenance-"));
  repo = join(base, "repo");
  plugin = join(base, "plugin");
  releasesRoot = join(base, "releases");
  install = join(releasesRoot, release);
  await mkdir(repo);
  git("init", "--initial-branch=main");
  await Promise.all(Object.entries({
    [flux + "model-catalog.json"]: { rolePolicy: { revisor: { template: "fixture/model" } } },
    [flux + "harness-runtime-config.json"]: {
      intencoes: { sources: { permanentPath: "docs/intencoes/fixture.md" } },
      identities: { firstmateThreadId: "fixture-thread" },
      projectDomainMap: { "example-project": "harness" },
      compositeGate: { defaultTimeoutMs: 300, maxTimeoutMs: 900, byProject: { "example-project": { timeoutMs: 500 } } },
      entryGate: { maxCodeFilesPerUnit: 3 },
    },
    [flux + "suite-composta.json"]: { byProject: { "example-project": { ativa: false, timeoutMs: 700 } } },
    [flux + "definicoes-cargos.json"]: { director: { prazoRespostaMin: 17 } },
    [flux + "leitor-contexto-plano.json"]: { planear: { papel: "revisor" } },
    [flux + "vigia.json"]: { limites: { a: 2 } },
    [flux + "prompts/firstmate.md"]: "Usa `firstmate-intake` e `before-building`.",
    [flux + "prompts/triador.md"]: "Triador",
    [flux + "prompts/arbitro.md"]: "Árbitro",
    [flux + "prompts/rework-causa-raiz.md"]: "Causa",
    [flux + "prompts/arbitro-rework.md"]: "Correcção",
    [flux + "onda-impl.mjs"]: "// código",
    [flux + "leitor-contexto-plano.mjs"]: "// código",
    [flux + "vigia-filtro.mjs"]: "// código",
    [flux + "verificar-portao-lote.mjs"]: "// código",
    "docs/defesas/2026-12-18-har-636-equipa-externa-so-planeia-um-caminho-main.md": "Contrato externo",
    "locais/director-do-pedido/SKILL.md": "Ordem do Director",
    "locais/pedido-para-task/SKILL.md": "Ordem de pedido",
    "locais/task-para-plano/SKILL.md": "Ordem de planeamento",
    "skills.txt": "local firstmate-intake\nlocal director-do-pedido\nlocal pedido-para-task\nlocal task-para-plano\nskill fonte skills/before-building\n",
    [flux + "crews/harness.crew.yaml"]: [
      "name: harness", "instructions: Ordem da crew", "groups:", "  - members:",
      "      - id: integrador", "        integrator: true", "        provider: codex",
      "        model: fixture", "        role: Ordem do cargo", "        skills: [firstmate-intake]",
    ].join("\n"),
  }).map(([file, value]) => put(repo, file, value)));
  await symlink("firstmate.md", join(repo, flux + "prompts/alias.md"));
  git("add", "locais", "skills.txt", "docs");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Versão instalada");
  await put(repo, flux + "prompts/firstmate.md", "Rascunho local");
  await put(install, "skills.txt", "local tdd\n");
  await put(install, "skills/tdd/SKILL.md", "texto do harness");
  await put(plugin, "skills/tdd/SKILL.md", "texto do plugin");
  await put(plugin, "skills/plugin-only/SKILL.md", "só do plugin");
  const intentionOutput = {
    versao: 1, ok: true, ficheiro: "docs/intencoes/fixture.md", sha256: "b".repeat(64), bytes: 42, agora: "2026-12-26",
    entradas: [{
      id: "fixture", titulo: "Intenção", autor: "dono", ambito: "global", inicio: "2026-12-23",
      fim: "ate-eu-dizer", texto: "texto", naoFazer: "", ponteiro: "", estado: "activa",
    }],
    contagens: { total: 1, activas: 1, expiradas: 0, futuras: 0 }, erros: [],
  };
  await put(install, flux + "intencoes.mjs", `
    if (JSON.stringify(process.argv.slice(2)) !== '["--listar","--json"]') process.exit(1);
    console.log(${JSON.stringify(JSON.stringify(intentionOutput))});
  `);
  await symlink(release, join(releasesRoot, "current"));
  handlers = cargoProvenanceHandlers(plugin, { repo, releasesRoot });
});

afterAll(async () => { if (base) await rm(base, { recursive: true, force: true }); });

it("liga as onze fichas ao Git, incluindo a rota que o planeador realmente pede", async () => {
  const result = contract.cargos_fichas.output.parse(await handlers.cargos_fichas());
  expect(result.roles.map(({ id }) => id)).toEqual([
    "dono", "director", "planner", "firstmate", "triagem", "worker",
    "reviewer", "gate", "integrador", "vigia", "orquestradora",
  ]);
  expect(result.roles.find(({ id }) => id === "director")?.settings[0]?.value).toEqual({ prazoRespostaMin: 17 });
  expect(result.roles.find(({ id }) => id === "planner")?.models[0]?.value).toEqual({ template: "fixture/model" });
  expect(result.roles.find(({ id }) => id === "integrador")?.models[0]?.value).toBe("codex/fixture");
  expect(result.roles.find(({ id }) => id === "firstmate")?.skills).toMatchObject([
    { label: "firstmate-intake", path: "skills.txt", value: "locais/firstmate-intake/SKILL.md" },
    { label: "before-building", path: "skills.txt", value: "skill fonte skills/before-building" },
  ]);
});

it("publica texto, commit e data da ordem, ignorando o rascunho e as ligações simbólicas", async () => {
  const result = contract.cargos_ordens.output.parse(await handlers.cargos_ordens());
  expect(result.orders).toContainEqual({
    path: flux + "prompts/firstmate.md", title: "firstmate.md", sha: result.ref,
    date: fixtureDate, text: "Usa `firstmate-intake` e `before-building`.",
  });
  expect(result.orders.map(({ title }) => title)).toContain("task-para-plano");
  expect(result.orders.map(({ title }) => title)).not.toContain("alias.md");
  expect(result.orders).toContainEqual(expect.objectContaining({ title: "harness · integrador.role", text: "Ordem do cargo" }));
});

it("expõe as intenções da release pelo leitor oficial em modo só leitura", async () => {
  const result = contract.cargos_intencoes.output.parse(await handlers.cargos_intencoes());
  expect(result.release).toBe(release);
  expect(result.value.entradas[0]).toMatchObject({ ambito: "global", inicio: "2026-12-23", fim: "ate-eu-dizer" });
  expect(Object.keys(contract)).toHaveLength(5);
  for (const method of Object.values(contract)) expect(method.input.safeParse({ texto: "escrita" }).success).toBe(false);
});

it("identifica a release e compara os bytes da skill com a cópia empacotada", async () => {
  const result = contract.cargos_skills.output.parse(await handlers.cargos_skills());
  expect(result.release).toBe(release);
  expect(result.manifest).toBe(join(install, "skills.txt"));
  expect(result.skills).toEqual([
    expect.objectContaining({ id: "plugin-only", status: "só plugin", harnessSha256: null }),
    expect.objectContaining({ id: "tdd", status: "difere", harnessPath: join(install, "skills/tdd/SKILL.md") }),
  ]);
});

it("mostra tectos explícitos, omissões e uma suite desligada por projecto", async () => {
  const { projects } = contract.cargos_tectos.output.parse(await handlers.cargos_tectos());
  expect(projects).toMatchObject([
    { project: "Omissão", composite: { value: { defaultTimeoutMs: 300, maxTimeoutMs: 900 } }, suite: null },
    { project: "example-project", composite: { value: { timeoutMs: 500 } }, suite: { value: { ativa: false, timeoutMs: 700 } } },
  ]);
});
