// HAR-638 · Porta de fusão lê .bb/release-train.json da ponta de origin/<targetBranch> (fail-closed)
// Repositório git real (bare remoto + clone atrasado); sem rede e sem literais privados.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReleaseTrainRepoConfigSchema,
  createReleaseTrainEngine,
  defaultGitRunner,
  loadRepoReleaseTrainConfig,
  loadRepoReleaseTrainFile,
  type GitRunner,
  type ReleaseTrainStore,
} from "../src/release-train";
import { createHarnessService } from "../server";
import { createHarnessStore, type KvLike } from "../src/server/storage";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeAndCommit(repo: string, files: Record<string, string>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    git(repo, ["add", rel]);
  }
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function createRepoWithBareOrigin(): {
  bare: string;
  repo: string;
  remoteUpdater: string;
  initialSha: string;
} {
  const root = tmp("rt-har638-");
  const bare = join(root, "origin.git");
  const repo = join(root, "work");
  const remoteUpdater = join(root, "updater");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });

  git(bare, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Exemplo Bot"]);
  git(repo, ["config", "user.email", "bot@exemplo.invalid"]);
  const initialSha = writeAndCommit(repo, { "README.md": "base\n" }, "initial");
  git(repo, ["remote", "add", "origin", bare]);
  git(repo, ["push", "-u", "origin", "main"]);

  git(root, ["clone", "--branch", "main", bare, remoteUpdater]);
  git(remoteUpdater, ["config", "user.name", "Exemplo Bot"]);
  git(remoteUpdater, ["config", "user.email", "bot@exemplo.invalid"]);

  return { bare, repo, remoteUpdater, initialSha };
}

describe("HAR-638 · configuração lida da ponta de origin/<targetBranch> (fail-closed)", () => {
  it("schema aceita configSource 'target-ref' | 'worktree' com omissão compatível", () => {
    const def = ReleaseTrainRepoConfigSchema.parse({});
    expect((def as Record<string, unknown>).configSource).toBe("worktree");
    const targetRef = ReleaseTrainRepoConfigSchema.parse({ configSource: "target-ref" });
    expect((targetRef as Record<string, unknown>).configSource).toBe("target-ref");
  });

  it("negativo 1: raiz local atrás com ficheiro diferente → lê de origin/main, ignora worktree e avisa no status", async () => {
    const { repo, remoteUpdater } = createRepoWithBareOrigin();

    // Commit antigo na raiz local: mode propose e requireUpToDateBranch false
    writeAndCommit(
      repo,
      {
        ".bb/release-train.json": JSON.stringify({
          mode: "propose",
          prSource: { enabled: true, requireUpToDateBranch: false },
        }),
      },
      "old local config",
    );
    git(repo, ["push", "origin", "main"]);

    // Remote avança 2 commits: actualiza .bb/release-train.json (sem mode fixo, requireUpToDateBranch true)
    git(remoteUpdater, ["pull", "--ff-only", "origin", "main"]);
    writeAndCommit(remoteUpdater, { "src/a.ts": "export const a = 1;\n" }, "advance 1");
    const remoteTipSha = writeAndCommit(
      remoteUpdater,
      {
        ".bb/release-train.json": JSON.stringify({
          prSource: { enabled: true, requireUpToDateBranch: true },
        }),
      },
      "advance 2: update release-train config",
    );
    git(remoteUpdater, ["push", "origin", "main"]);

    // Raiz local continua parada 2 commits atrás com mode: "propose"
    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
      prSource: { enabled: true, requireUpToDateBranch: false },
    });
    const store: ReleaseTrainStore = {
      version: 1,
      configRevision: 1,
      projects: { "demo-project": ownerCfg },
    };
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-store-1-"),
      getConfig: () => store,
    });

    const evalRes = await engine.evaluateRepo({
      projectId: "demo-project",
      repo,
      activeRepoRuns: 0,
    });
    expect(evalRes.reason).not.toBe("mode-off");

    const status = await engine.getStatus("demo-project");
    const train = status.trains[0];
    expect(train).toBeDefined();
    // Modo efectivo tem de ser "auto" (de origin/main), NÃO "propose" da raiz local parada!
    expect(train?.mode).toBe("auto");

    const info = (train as Record<string, unknown>).configSourceInfo as
      | {
          source: string;
          ref: string | null;
          shortSha: string | null;
          localBehindBy: number | null;
          summary: string;
        }
      | undefined;
    expect(info).toBeDefined();
    expect(info?.source).toBe("target-ref");
    expect(info?.ref).toBe("origin/main");
    expect(info?.shortSha).toBe(remoteTipSha.slice(0, 12));
    expect(info?.localBehindBy).toBe(2);
    expect(info?.summary).toContain("origin/main");
    expect(info?.summary).toContain(remoteTipSha.slice(0, 12));
    expect(info?.summary).toMatch(/2 commit|atrás/i);
  });

  it("negativo 2: ficheiro .bb/release-train.json ausente em origin/main (mesmo existindo na árvore local) → recusa fail-closed", async () => {
    const { repo } = createRepoWithBareOrigin();
    // Ficheiro existe APENAS na árvore local, NÃO em origin/main
    mkdirSync(join(repo, ".bb"), { recursive: true });
    writeFileSync(join(repo, ".bb", "release-train.json"), JSON.stringify({ mode: "auto" }), "utf8");

    expect(() =>
      (loadRepoReleaseTrainFile as (r: string, o?: unknown) => unknown)(repo, {
        configSource: "target-ref",
        remote: "origin",
        targetBranch: "main",
      }),
    ).toThrow(/ausente|missing|origin\/main/i);

    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
    });
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-store-2-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": ownerCfg } }),
    });

    await expect(
      engine.evaluateRepo({ projectId: "demo-project", repo, activeRepoRuns: 0 }),
    ).rejects.toThrow(/ausente|missing|origin\/main/i);
  });

  it("negativo 3: git fetch falha (sem rede / remoto inacessível) → recusa fail-closed e nunca cai na árvore local", async () => {
    const { repo } = createRepoWithBareOrigin();
    mkdirSync(join(repo, ".bb"), { recursive: true });
    writeFileSync(join(repo, ".bb", "release-train.json"), JSON.stringify({ mode: "auto" }), "utf8");

    const failingGit: GitRunner = (_r, args) => {
      if (args[0] === "fetch") {
        return { status: 128, stdout: "", stderr: "fatal: unable to access remote: network unreachable" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    expect(() =>
      (loadRepoReleaseTrainFile as (r: string, o?: unknown) => unknown)(repo, {
        configSource: "target-ref",
        remote: "origin",
        targetBranch: "main",
        gitRunner: failingGit,
        timeoutMs: 2_000,
      }),
    ).toThrow(/fetch|network unreachable/i);

    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
    });
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-store-3-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": ownerCfg } }),
      deps: { gitRunner: failingGit },
    });

    await expect(
      engine.evaluateRepo({ projectId: "demo-project", repo, activeRepoRuns: 0 }),
    ).rejects.toThrow(/fetch|network unreachable/i);
  });

  it("negativo 4: ficheiro .bb/release-train.json malformado em origin/main (mesmo válido na árvore local) → recusa fail-closed", async () => {
    const { repo, remoteUpdater } = createRepoWithBareOrigin();

    // Remoto tem ficheiro malformado
    writeAndCommit(remoteUpdater, { ".bb/release-train.json": "{ json partido" }, "broken config");
    git(remoteUpdater, ["push", "origin", "main"]);

    // Árvore local tem ficheiro válido — NÃO pode ser usado como fallback!
    mkdirSync(join(repo, ".bb"), { recursive: true });
    writeFileSync(join(repo, ".bb", "release-train.json"), JSON.stringify({ mode: "auto" }), "utf8");

    expect(() =>
      (loadRepoReleaseTrainFile as (r: string, o?: unknown) => unknown)(repo, {
        configSource: "target-ref",
        remote: "origin",
        targetBranch: "main",
      }),
    ).toThrow(/malformado|Invalid JSON/i);

    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
    });
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-store-4-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": ownerCfg } }),
    });

    await expect(
      engine.evaluateRepo({ projectId: "demo-project", repo, activeRepoRuns: 0 }),
    ).rejects.toThrow(/malformado|Invalid JSON/i);
  });

  it("status em target-ref mostra recusa clara quando ficheiro falta em origin/main (nunca cai no worktree)", async () => {
    const { repo } = createRepoWithBareOrigin();
    mkdirSync(join(repo, ".bb"), { recursive: true });
    writeFileSync(join(repo, ".bb", "release-train.json"), JSON.stringify({ mode: "propose" }), "utf8");

    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
    });
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-store-5-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": ownerCfg } }),
    });

    // Regista o repositório via worktree ou evaluate prévio não é necessário: força registo via ingest? Não,
    // primeiro regista em modo worktree e depois muda para target-ref para simular projecto já registado.
    let currentCfg = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", configSource: "worktree" });
    const engine2 = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-store-5b-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": currentCfg } }),
    });
    await engine2.evaluateRepo({ projectId: "demo-project", repo, activeRepoRuns: 0 });
    currentCfg = ownerCfg;

    const status = await engine2.getStatus("demo-project");
    const train = status.trains[0];
    expect(train?.configSourceInfo?.error).toMatch(/ausente|origin\/main/i);
    expect(train?.statusSummary).toMatch(/Erro ao ler config/i);
    expect(train?.guardWarning).toMatch(/Erro ao ler config/i);
    // Não caiu no worktree (que tinha mode: "propose")
    expect(train?.mode).toBe("auto");
    void engine;
  });

  it("C2-1: clone com refspec estreito lê a ponta real de origin/main (nunca ref local velha)", () => {
    const { repo, remoteUpdater } = createRepoWithBareOrigin();

    // Commit inicial com mode: propose
    writeAndCommit(
      repo,
      { ".bb/release-train.json": JSON.stringify({ mode: "propose" }) },
      "initial config propose",
    );
    git(repo, ["push", "origin", "main"]);

    // Estreita o refspec de origin no clone local para outro ramo (simula clone single-branch/narrow refspec)
    git(repo, ["config", "remote.origin.fetch", "+refs/heads/outro-ramo:refs/remotes/origin/outro-ramo"]);

    // Remoto avança em main com nova config (sem mode fixo, requireUpToDateBranch: true)
    git(remoteUpdater, ["pull", "--ff-only", "origin", "main"]);
    const newTipSha = writeAndCommit(
      remoteUpdater,
      { ".bb/release-train.json": JSON.stringify({ prSource: { enabled: true, requireUpToDateBranch: true } }) },
      "remote updates config",
    );
    git(remoteUpdater, ["push", "origin", "main"]);

    const loaded = loadRepoReleaseTrainConfig(repo, {
      configSource: "target-ref",
      remote: "origin",
      targetBranch: "main",
    });

    expect(loaded.info.sha).toBe(newTipSha);
    expect(loaded.config?.mode).toBeUndefined();
    expect(loaded.config?.prSource?.requireUpToDateBranch).toBe(true);
  });

  it("C2-2: recusa fusão se a ponta do ramo alvo mudou .bb/release-train.json entre a leitura da config e a fusão", async () => {
    const { repo, remoteUpdater } = createRepoWithBareOrigin();
    const baseShaA = writeAndCommit(
      repo,
      { ".bb/release-train.json": JSON.stringify({ prSource: { enabled: true } }) },
      "config A",
    );
    git(repo, ["push", "origin", "main"]);

    // Cria lote válido baseado em baseShaA
    git(repo, ["checkout", "-B", "lot-1", baseShaA]);
    const lotHeadSha = writeAndCommit(repo, { "src/feat.ts": "export const x = 1;\n" }, "lot 1");
    const lotTreeSha = git(repo, ["rev-parse", `${lotHeadSha}^{tree}`]);
    git(repo, ["checkout", "main"]);

    // Entretanto no remoto surge commit B que altera .bb/release-train.json para mode: propose
    git(remoteUpdater, ["pull", "--ff-only", "origin", "main"]);
    const shaB = writeAndCommit(
      remoteUpdater,
      { ".bb/release-train.json": JSON.stringify({ mode: "propose", prSource: { enabled: true } }) },
      "config B changed to propose",
    );
    git(remoteUpdater, ["push", "origin", "main"]);
    // Traz shaB para o object store local (sem avançar main) para simular a corrida entre leitura da config e baseSha
    git(repo, ["fetch", "origin", "main"]);

    // Runner que serve shaA no 1.º fetch (leitura da config) e shaB no baseSha da fusão
    let fetchCount = 0;
    const raceGit: GitRunner = (r, args, opts) => {
      if (args[0] === "fetch") {
        fetchCount += 1;
        if (fetchCount === 1) {
          // Simula que no instante da leitura da config a ponta ainda era baseShaA
          defaultGitRunner(r, ["update-ref", "refs/remotes/origin/main", baseShaA], opts);
          defaultGitRunner(r, ["update-ref", "FETCH_HEAD", baseShaA], opts);
          return { status: 0, stdout: "", stderr: "" };
        }
      }
      return defaultGitRunner(r, args, opts);
    };

    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
      integrationStrategy: "local-merge-push",
      verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      window: { minLots: 1, maxLots: 4, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
    });
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-c2-2-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": ownerCfg } }),
      deps: { gitRunner: raceGit },
    });

    await engine.ingestLot({
      projectId: "demo-project",
      repo,
      lot: {
        id: "lot-1",
        taskKey: "EX-1",
        baseSha: baseShaA,
        headSha: lotHeadSha,
        bundleDigest: "b-1",
        manifestDigest: "m-1",
        compositeTree: lotTreeSha,
        ownedPaths: ["src/feat.ts"],
        c1Count: 0,
        securityActive: [],
        trusted: true,
      },
    });

    const evalRes = await engine.evaluateRepo({
      projectId: "demo-project",
      repo,
      activeRepoRuns: 0,
      baseSha: shaB,
    });

    expect(evalRes.action).toBe("noop");
    expect(evalRes.reason).toBe("config-changed-before-merge");
  });

  it("C2-3: cache curta de leitura target-ref evita fetches repetidos dentro do TTL", () => {
    const { repo } = createRepoWithBareOrigin();
    writeAndCommit(repo, { ".bb/release-train.json": JSON.stringify({ prSource: { enabled: true } }) }, "cfg");
    git(repo, ["push", "origin", "main"]);

    let fetchCalls = 0;
    const countingGit: GitRunner = (r, args, opts) => {
      if (args[0] === "fetch") fetchCalls += 1;
      return defaultGitRunner(r, args, opts);
    };

    let nowVal = 1_700_000_000_000;
    const first = (loadRepoReleaseTrainConfig as (r: string, o?: unknown) => ReturnType<typeof loadRepoReleaseTrainConfig>)(repo, {
      configSource: "target-ref",
      remote: "origin",
      targetBranch: "main",
      gitRunner: countingGit,
      cacheTtlMs: 5_000,
      nowMs: () => nowVal,
    });
    const second = (loadRepoReleaseTrainConfig as (r: string, o?: unknown) => ReturnType<typeof loadRepoReleaseTrainConfig>)(repo, {
      configSource: "target-ref",
      remote: "origin",
      targetBranch: "main",
      gitRunner: countingGit,
      cacheTtlMs: 5_000,
      nowMs: () => nowVal + 1_000,
    });

    expect(first.info.sha).toBe(second.info.sha);
    expect(fetchCalls).toBe(1);

    // Depois do TTL expirar, volta a fazer fetch
    nowVal += 10_000;
    (loadRepoReleaseTrainConfig as (r: string, o?: unknown) => ReturnType<typeof loadRepoReleaseTrainConfig>)(repo, {
      configSource: "target-ref",
      remote: "origin",
      targetBranch: "main",
      gitRunner: countingGit,
      cacheTtlMs: 5_000,
      nowMs: () => nowVal,
    });
    expect(fetchCalls).toBe(2);
  });

  it("C2-4: release_train_evaluate salta o varrimento de PRs quando a config do ramo falha (ReleaseTrainRepoConfigError)", async () => {
    const { repo } = createRepoWithBareOrigin();
    // Sem .bb/release-train.json em origin/main → target-ref falha com ReleaseTrainRepoConfigError
    const kvData = new Map<string, unknown>();
    const kv: KvLike = {
      async get<T>(k: string) {
        return kvData.get(k) as T | undefined;
      },
      async set(k: string, v: unknown) {
        kvData.set(k, v);
      },
    };
    const store = createHarnessStore(kv);
    const ownerCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "target-ref",
      verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
      prSource: { enabled: true, label: "pronto" },
    });

    let listPrsCalled = 0;
    const svc = createHarnessService({
      store,
      pluginDir: tmp("rt-har638-plug-"),
      storageDir: tmp("rt-har638-svc-"),
      probe: {
        listPlugins: async () => [],
        readConcurrencyLimit: async () => ({ globalLimit: 4, hostLimit: 4 }),
        readPoolSummary: async () => null,
      } as never,
      prSourceDeps: {
        listOpenPrs: async () => {
          listPrsCalled += 1;
          return [];
        },
      },
    });
    await svc.release_train_config_upsert({ projectId: "demo-project", config: ownerCfg, expectedRevision: 0 });

    await expect(svc.release_train_evaluate({ projectId: "demo-project", repo })).rejects.toThrow(/ausente|origin\/main/i);
    expect(listPrsCalled).toBe(0);
  });

  it("C2-5: getStatus usa o mesmo targetBranch da config do dono que evaluateRepo (não ramo velho do registo)", async () => {
    const { repo } = createRepoWithBareOrigin();
    // Cria ramo antigo "legacy-main" com config propose, e "main" com config auto (sem mode fixo)
    git(repo, ["checkout", "-B", "legacy-main"]);
    writeAndCommit(repo, { ".bb/release-train.json": JSON.stringify({ mode: "propose" }) }, "legacy config");
    git(repo, ["push", "origin", "legacy-main"]);

    git(repo, ["checkout", "main"]);
    const mainSha = writeAndCommit(
      repo,
      { ".bb/release-train.json": JSON.stringify({ prSource: { enabled: true } }) },
      "main config",
    );
    git(repo, ["push", "origin", "main"]);

    let currentCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      targetBranch: "legacy-main",
      configSource: "target-ref",
    });
    const engine = createReleaseTrainEngine({
      storageDir: tmp("rt-har638-c2-5-"),
      getConfig: () => ({ version: 1, configRevision: 1, projects: { "demo-project": currentCfg } }),
    });
    // Regista o projecto inicialmente em legacy-main
    await engine.evaluateRepo({ projectId: "demo-project", repo, activeRepoRuns: 0 });

    // Dono muda targetBranch para "main" sem voltar a correr evaluateRepo
    currentCfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      targetBranch: "main",
      configSource: "target-ref",
    });

    const status = await engine.getStatus("demo-project");
    const train = status.trains[0];
    expect(train?.targetBranch).toBe("main");
    expect(train?.mode).toBe("auto");
    expect(train?.configSourceInfo?.ref).toBe("origin/main");
    expect(train?.configSourceInfo?.sha).toBe(mainSha);
  });

  it("C3: SafeRemoteNameSchema recusa remoto começado por '-' e fetch usa separador '--'", () => {
    expect(ReleaseTrainRepoConfigSchema.safeParse({ remote: "--upload-pack=evil" }).success).toBe(false);
    expect(ReleaseTrainRepoConfigSchema.safeParse({ remote: "-origin" }).success).toBe(false);

    const { repo } = createRepoWithBareOrigin();
    writeAndCommit(repo, { ".bb/release-train.json": JSON.stringify({ prSource: { enabled: true } }) }, "cfg");
    git(repo, ["push", "origin", "main"]);

    const fetchArgsList: string[][] = [];
    const spyGit: GitRunner = (r, args, opts) => {
      if (args[0] === "fetch") fetchArgsList.push([...args]);
      return defaultGitRunner(r, args, opts);
    };

    loadRepoReleaseTrainConfig(repo, {
      configSource: "target-ref",
      remote: "origin",
      targetBranch: "main",
      gitRunner: spyGit,
    });

    expect(fetchArgsList.length).toBe(1);
    const fetchArgs = fetchArgsList[0]!;
    const sepIdx = fetchArgs.indexOf("--");
    expect(sepIdx).toBeGreaterThan(0);
    expect(fetchArgs[sepIdx + 1]).toBe("origin");
  });
});
