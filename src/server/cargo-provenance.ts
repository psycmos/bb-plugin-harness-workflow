import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import limits from "./cargo-provenance.json";
import { correrHarnessCli } from "./harness-cli";
import { resolveHarnessReleasesRoot } from "./skill-catalog";
import { IntencoesSaidaSchema } from "../engine/intencoes";

const flux = "locais/fluxo/";
const catalogPath = flux + "model-catalog.json";
const runtimePath = flux + "harness-runtime-config.json";
const rolesPath = flux + "definicoes-cargos.json";
const suitePath = flux + "suite-composta.json";
const externalPolicy = "docs/defesas/2026-12-18-har-636-equipa-externa-so-planeia-um-caminho-main.md";
const manifestPath = "skills.txt";
const skillPath = (id: string) => "locais/" + id + "/SKILL.md";
const promptPath = (id: string) => flux + "prompts/" + id + ".md";
const isSha = /^[a-f0-9]{40}$/;
const run = promisify(execFile);
const record = z.record(z.string(), z.unknown());
const asRecord = (value: unknown) => record.parse(value ?? {});
const valueAt = (value: unknown, key: string) => asRecord(value)[key];
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const version = z.object({ path: z.string(), sha: z.string().regex(isSha), date: z.string() });
const order = version.extend({ title: z.string(), text: z.string() });
const detail = z.object({ label: z.string(), path: z.string(), value: z.unknown() });
const role = z.object({
  id: z.string(), name: z.string(), type: z.enum(["Papel", "Agente", "Código"]),
  models: z.array(detail), orders: z.array(version), skills: z.array(detail), settings: z.array(detail),
});
const skill = z.object({
  id: z.string(), harnessPath: z.string().nullable(), bundledPath: z.string().nullable(),
  harnessSha256: z.string().nullable(), bundledSha256: z.string().nullable(),
  status: z.enum(["igual", "difere", "só harness", "só plugin"]),
});
const gate = z.object({
  project: z.string(), composite: detail, entry: detail, suite: detail.nullable(),
});

export const cargoProvenanceContract = {
  cargos_fichas: { input: z.null(), output: z.object({ ref: z.string(), roles: z.array(role) }) },
  cargos_ordens: { input: z.null(), output: z.object({ ref: z.string(), orders: z.array(order) }) },
  cargos_intencoes: { input: z.null(), output: z.object({ release: z.string(), value: IntencoesSaidaSchema }) },
  cargos_skills: { input: z.null(), output: z.object({ release: z.string(), manifest: z.string(), skills: z.array(skill) }) },
  cargos_tectos: { input: z.null(), output: z.object({ ref: z.string(), projects: z.array(gate) }) },
};

type Detail = z.infer<typeof detail>;
type Role = z.infer<typeof role>;
const show = (label: string, path: string, value: unknown): Detail[] =>
  value === undefined ? [] : [{ label, path, value }];

async function snapshot(repo: string) {
  async function git(...args: string[]) {
    const { stdout } = await run("git", ["--literal-pathspecs", "-C", repo, ...args], {
      env: { PATH: process.env.PATH ?? "", GIT_OPTIONAL_LOCKS: "0" },
      timeout: limits.timeoutMs, maxBuffer: limits.maxBytes, encoding: "utf8",
    });
    return stdout;
  }

  const ref = (await git("rev-parse", "--verify", "refs/heads/main^{commit}")).trim();
  if (!isSha.test(ref)) throw new Error("Versão main do harness inválida.");
  const tree = await git("ls-tree", "-r", "-z", ref, "--", flux + "prompts", flux + "crews");
  const paths = tree.split("\0").flatMap((entry) => {
    const match = /^100(?:644|755) blob [a-f0-9]{40}\t(locais\/fluxo\/(?:prompts\/[\w.-]+\.md|crews\/[\w.-]+\.crew\.yaml))$/.exec(entry);
    return match ? [match[1]!] : [];
  });
  const read = (path: string) => git("show", ref + ":" + path);
  const versions = new Map<string, Promise<z.infer<typeof version>>>();
  function versionOf(path: string) {
    const previous = versions.get(path);
    if (previous) return previous;
    const pending = git("log", "-1", "--format=%H%n%cI", ref, "--", path).then((output) => {
      const [sha, date] = output.trim().split("\n");
      return version.parse({ path, sha, date });
    });
    versions.set(path, pending);
    return pending;
  }
  return { ref, paths, read, versionOf, json: async (path: string) => asRecord(JSON.parse(await read(path))) };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;
const crewSchema = z.object({
  name: z.string(), instructions: z.string().optional(),
  groups: z.array(z.object({ members: z.array(z.object({
    id: z.string(), integrator: z.boolean().optional(), provider: z.string().optional(),
    model: z.string().optional(), role: z.string().optional(), instructions: z.string().optional(),
    skills: z.array(z.string()).optional(),
  })) })),
});

async function crews(source: Snapshot) {
  return Promise.all(source.paths.filter((path) => path.endsWith(".crew.yaml")).map(async (path) => {
    const crew = crewSchema.parse(parseYaml(await source.read(path), { maxAliasCount: 0 }));
    const members = crew.groups.flatMap(({ members }) => members);
    return { path, crew, members };
  }));
}

async function orders(source: Snapshot) {
  const skillOrders = ["director-do-pedido", "pedido-para-task", "task-para-plano"].map(skillPath);
  const md = await Promise.all([...source.paths.filter((path) => path.endsWith(".md")), ...skillOrders]
    .map(async (path) => ({ ...await source.versionOf(path), title: basename(path) === "SKILL.md" ? basename(path.slice(0, -"/SKILL.md".length)) : basename(path), text: await source.read(path) })));
  const crewOrders = (await Promise.all((await crews(source)).map(async ({ path, crew, members }) => {
    const v = await source.versionOf(path);
    return [
      ...show("instructions", path, crew.instructions),
      ...members.flatMap((member) => [
        ...show(member.id + ".role", path, member.role),
        ...show(member.id + ".instructions", path, member.instructions),
      ]),
    ].map(({ label, value }) => ({ ...v, title: crew.name + " · " + label, text: z.string().parse(value) }));
  }))).flat();
  return [...md, ...crewOrders];
}

async function fichas(source: Snapshot): Promise<Role[]> {
  const [catalog, runtime, definitions, planner, vigia, teams, manifest] = await Promise.all([
    source.json(catalogPath), source.json(runtimePath), source.json(rolesPath),
    source.json(flux + "leitor-contexto-plano.json"), source.json(flux + "vigia.json"), crews(source), source.read(manifestPath),
  ]);
  const policy = (id: string) => show("Política de modelo · " + id, catalogPath, valueAt(catalog.rolePolicy, id));
  const guide = (id: string) => show("Guia", catalogPath, valueAt(catalog.roleGuide, id));
  const declared = new Map<string, string>();
  for (const [, kind, first, second] of manifest.matchAll(/^[ \t]*(local|skill|copia)[ \t]+(\S+)(?:[ \t]+(\S+))?/gm)) {
    const id = kind === "local" ? first : second && basename(second.replace(/\/+$/, ""));
    if (id) declared.set(id, kind === "local" ? skillPath(id) : [kind, first, second].join(" "));
  }
  const correspondingSkills = (ids: string[]) => ids.flatMap((id) => show(id, manifestPath, declared.get(id)));
  const [firstmate, plannerOrder] = await Promise.all([source.read(promptPath("firstmate")), source.read(skillPath("task-para-plano"))]);
  const mentioned = (orderText: string) => [...declared.keys()].filter((id) => orderText.includes("`" + id + "`"));
  const plannerRole = valueAt(planner.planear, "papel");
  const integrators = teams.flatMap(({ path, crew, members }) =>
    members.filter((member) => member.integrator === true).map((member) => ({ path, label: crew.name, member })));

  const ficha = async (
    id: string, name: string, type: Role["type"],
    { models = [], paths = [], skills = [], settings = [] }: {
      models?: Detail[]; paths?: string[]; skills?: Detail[]; settings?: Detail[];
    } = {},
  ): Promise<Role> => ({ id, name, type, models, orders: await Promise.all(paths.map(source.versionOf)), skills, settings });

  return Promise.all([
    ficha("dono", "Dono", "Papel", { settings: show("Fonte das intenções", runtimePath, valueAt(valueAt(runtime.intencoes, "sources"), "permanentPath")) }),
    ficha("director", "Director", "Papel", {
      models: policy("director"), paths: [skillPath("director-do-pedido"), skillPath("pedido-para-task")],
      skills: correspondingSkills(["director-do-pedido", "pedido-para-task"]), settings: show("Director", rolesPath, definitions.director),
    }),
    ficha("planner", "Planeador", "Agente", {
      models: typeof plannerRole === "string" ? policy(plannerRole) : [], paths: [skillPath("task-para-plano"), flux + "leitor-contexto-plano.mjs"],
      skills: correspondingSkills([...new Set(["task-para-plano", ...mentioned(plannerOrder)])]), settings: show("Planeamento", flux + "leitor-contexto-plano.json", planner.planear),
    }),
    ficha("firstmate", "FirstMate", "Agente", {
      models: show("Escolha do modelo", catalogPath, valueAt(valueAt(catalog.roleGuide, "firstMate"), "recomendacao")),
      paths: [promptPath("firstmate")], skills: correspondingSkills(mentioned(firstmate)),
      settings: [...guide("firstMate"), ...show("Thread", runtimePath, valueAt(runtime.identities, "firstmateThreadId"))],
    }),
    ficha("triagem", "Triador / Árbitro", "Agente", {
      models: [...policy("triador"), ...policy("arbitro")],
      paths: [promptPath("triador"), promptPath("arbitro")],
      settings: [...guide("triador"), ...guide("arbitro")],
    }),
    ficha("worker", "Executor", "Agente", {
      models: policy("peixe"), paths: [flux + "onda-impl.mjs"], settings: guide("peixe"),
      skills: show("Resolução por unidade na onda", flux + "onda-impl.mjs", "Política de skills do plugin"),
    }),
    ficha("reviewer", "Revisor", "Agente", {
      models: policy("revisor"), paths: [flux + "onda-impl.mjs", promptPath("rework-causa-raiz"), promptPath("arbitro-rework")],
      skills: [...correspondingSkills(["cross-review"]), ...show("Resolução por lote na onda", flux + "onda-impl.mjs", "Política de skills do plugin")],
      settings: [...guide("revisor"), ...show("Escada de revisão", catalogPath, catalog.reviewerLadder)],
    }),
    ficha("gate", "Portão", "Código", {
      paths: [flux + "verificar-portao-lote.mjs"],
      settings: show("Tectos por projecto", runtimePath, "Parâmetros & Contratos"),
    }),
    ficha("integrador", "Integrador", "Agente", {
      models: integrators.flatMap(({ path, label, member }) =>
        member.provider && member.model ? show(label, path, member.provider + "/" + member.model) : []),
      paths: [...new Set(integrators.map(({ path }) => path))],
      skills: integrators.flatMap(({ path, label, member }) => show(label, path, member.skills)),
      settings: show("Integradores por domínio", runtimePath, runtime.integratorsByDomain),
    }),
    ficha("vigia", "Vigia", "Código", {
      paths: [flux + "vigia-filtro.mjs"], settings: show("Vigia", flux + "vigia.json", only(vigia, ["limites", "pulsoMaximoSemAcordarMin", "reacordarMin", "ondaParadaMin", "perguntaParadaMin"])),
    }),
    ficha("orquestradora", "Orquestradora", "Papel", { paths: [externalPolicy] }),
  ]);
}

const only = (value: unknown, keys: string[]) =>
  Object.fromEntries(Object.entries(asRecord(value)).filter(([key]) => keys.includes(key)));

async function gateLimits(source: Snapshot) {
  const [runtime, suites] = await Promise.all([source.json(runtimePath), source.json(suitePath)]);
  const entry = asRecord(runtime.entryGate);
  const composite = asRecord(runtime.compositeGate);
  const entries = asRecord(entry.byProject);
  const overrides = asRecord(composite.byProject);
  const bySuite = asRecord(suites.byProject);
  const defaults = only(composite, ["defaultTimeoutMs", "defaultExtensionMs", "maxExtensions", "maxTimeoutMs"]);
  const entryDefaults = only(entry, ["maxCodeFilesPerUnit", "maxFicheirosPorUnidade", "maxFicheirosComExcecaoTecto", "maxUnidadesComExcecaoTecto", "minCaracteresExcecaoTecto"]);
  const ids = new Set([...Object.keys(asRecord(runtime.projectDomainMap)), ...Object.keys(entries), ...Object.keys(overrides), ...Object.keys(bySuite)]);
  return ["Omissão", ...[...ids].sort()].map((project) => ({
    project,
    composite: { label: "Portão composto", path: runtimePath + "#compositeGate", value: {
      ...defaults, ...only(overrides[project], ["timeoutMs", "extensionMs", "maxExtensions", "ciSentinelBudget"]),
    } },
    entry: { label: "Portão de entrada", path: runtimePath + "#entryGate", value: {
      ...entryDefaults, ...only(entries[project], Object.keys(entryDefaults)),
    } },
    suite: bySuite[project] === undefined ? null : {
      label: "Suite composta", path: suitePath + "#byProject",
      value: only(bySuite[project], ["ativa", "timeoutMs", "extensionMs", "maxExtensions"]),
    },
  }));
}

async function skillFiles(root: string) {
  const real = await realpath(root);
  const candidates = await readdir(real, { withFileTypes: true });
  const entries = await Promise.all(candidates.filter((entry) => entry.isDirectory() && /^[\w.-]+$/.test(entry.name)).map(async ({ name }) => {
    const path = join(real, name, "SKILL.md");
    const file = await realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (file !== path) return null;
    const info = await stat(file);
    if (!info.isFile() || info.size > limits.maxBytes) return null;
    return [name, { path, sha: hash(await readFile(file)) }] as const;
  }));
  return new Map(entries.filter((entry) => entry !== null));
}

export function cargoProvenanceHandlers(pluginDir: string, {
  repo = join(homedir(), ".agents"),
  releasesRoot = resolveHarnessReleasesRoot(),
} = {}) {
  return {
    async cargos_fichas() {
      const source = await snapshot(repo);
      return { ref: source.ref, roles: await fichas(source) };
    },
    async cargos_ordens() {
      const source = await snapshot(repo);
      return { ref: source.ref, orders: await orders(source) };
    },
    async cargos_intencoes() {
      const result = await correrHarnessCli({ comando: "intencoes_listar", releasesRoot, ...limits });
      if (!result.ok) throw new Error("Leitura de intenções indisponível (" + result.motivo + ").");
      return { release: result.release, value: result.valor };
    },
    async cargos_skills(): Promise<z.infer<typeof cargoProvenanceContract.cargos_skills.output>> {
      const root = await realpath(releasesRoot);
      const current = await realpath(join(root, "current"));
      const release = basename(current);
      if (current !== join(root, release) || !isSha.test(release)) throw new Error("Release de skills inválida.");
      const installedSkills = join(current, "skills");
      if (await realpath(installedSkills) !== installedSkills) throw new Error("Pasta de skills fora da release.");
      const bundledSkills = join(await realpath(pluginDir), "skills");
      if (await realpath(bundledSkills) !== bundledSkills) throw new Error("Pasta de skills fora do plugin.");
      const [installed, bundled] = await Promise.all([skillFiles(installedSkills), skillFiles(bundledSkills)]);
      const skills = [...new Set([...installed.keys(), ...bundled.keys()])].sort().map((id) => {
        const a = installed.get(id);
        const b = bundled.get(id);
        const status = a && b ? (a.sha === b.sha ? "igual" : "difere") : a ? "só harness" : "só plugin";
        return { id, harnessPath: a?.path ?? null, bundledPath: b?.path ?? null, harnessSha256: a?.sha ?? null, bundledSha256: b?.sha ?? null, status } as const;
      });
      return { release, manifest: join(current, manifestPath), skills };
    },
    async cargos_tectos() {
      const source = await snapshot(repo);
      return { ref: source.ref, projects: await gateLimits(source) };
    },
  };
}
