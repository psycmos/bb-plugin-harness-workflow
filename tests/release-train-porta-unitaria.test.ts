// HAR-602 · porta de fusão unitária: 1 PR verde e actualizado funde sem segunda verificação.
// Repositório git real (bare remoto + clone de trabalho); nada toca na rede nem em PRs reais.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReleaseTrainRepoConfigSchema,
  createReleaseTrainEngine,
  defaultGitRunner,
  executeTrainDelivery,
  resolveEffectiveRepoConfig,
  type OpenPullRequest,
  type ReleaseTrainStore,
} from "../src/release-train";
import { collectPrLots } from "../src/release-train/pr-source";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createRepo(): { repo: string; baseSha: string } {
  const root = tmp("rt-unit-");
  const bare = join(root, "origin.git");
  const repo = join(root, "work");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(bare, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test Bot"]);
  git(repo, ["config", "user.email", "bot@example.com"]);
  writeFileSync(join(repo, "README.md"), "base\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "initial"]);
  git(repo, ["remote", "add", "origin", bare]);
  git(repo, ["push", "-u", "origin", "main"]);
  return { repo, baseSha: git(repo, ["rev-parse", "HEAD"]) };
}

function branchCommit(repo: string, from: string, name: string, files: Record<string, string>): { headSha: string; treeSha: string } {
  git(repo, ["checkout", "-B", name, from]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
    git(repo, ["add", rel]);
  }
  git(repo, ["commit", "-m", name]);
  const out = { headSha: git(repo, ["rev-parse", "HEAD"]), treeSha: git(repo, ["rev-parse", "HEAD^{tree}"]) };
  git(repo, ["checkout", "main"]);
  return out;
}

function remoteMain(repo: string): string {
  git(repo, ["fetch", "origin", "main"]);
  return git(repo, ["rev-parse", "origin/main"]);
}

function unitConfig(overrides: Record<string, unknown> = {}, prSource: Record<string, unknown> = {}) {
  return ReleaseTrainRepoConfigSchema.parse({
    mode: "auto",
    integrationStrategy: "local-merge-push",
    verifyCommand: { program: "/bin/false", args: ["nunca-deve-correr"], timeoutMs: 10_000 },
    publishCommand: null,
    window: { minLots: 2, maxLots: 6, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
    prSource: {
      enabled: true,
      label: "pronto",
      requiredStatus: "pr-verde",
      requiredStatusSources: ["app:github-actions"],
      skipVerifyIfUpToDate: true,
      ...prSource,
    },
    ...overrides,
  });
}

function pr(n: number, baseSha: string, headSha: string, path: string) {
  return {
    id: `pr-${n}`,
    taskKey: `PR-${n}`,
    baseSha,
    headSha,
    bundleDigest: `b-${n}`,
    ownedPaths: [path],
    trusted: false,
    source: { kind: "github-pr", prNumber: n, prUrl: `https://github.com/acme/demo/pull/${n}`, prAuthor: "alice", headRefName: `pr-${n}` },
  } as never;
}

function prLot(repo: string, n: number, baseSha: string, c: { headSha: string; treeSha: string }, path: string) {
  return {
    projectId: "p1",
    repo,
    lot: {
      id: `pr-${n}`,
      taskKey: `PR-${n}`,
      baseSha,
      headSha: c.headSha,
      bundleDigest: `b-${n}`,
      manifestDigest: `m-${n}-${c.headSha}`,
      compositeTree: c.treeSha,
      ownedPaths: [path],
      c1Count: 0,
      securityActive: [],
      trusted: false as const,
      source: {
        kind: "github-pr" as const,
        prNumber: n,
        prUrl: `https://github.com/acme/demo/pull/${n}`,
        prAuthor: "alice",
        headRefName: `pr-${n}`,
      },
    },
  };
}

describe("HAR-602 · porta unitária (executeTrainDelivery)", () => {
  it("1 PR cuja ponta contém a main funde SEM correr o verifyCommand", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-1", { "src/a.ts": "export const a = 1;\n" });
    let execCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-unit-ok",
      lots: [pr(1, baseSha, c.headSha, "src/a.ts")],
      config: unitConfig(),
      deps: { execFile: () => { execCalls += 1; return { status: 1, stdout: "", stderr: "não devia correr" }; } },
    });
    expect(res.status).toBe("delivered");
    expect(res.verifyAttempts).toBe(0);
    expect(execCalls).toBe(0);
    const main = remoteMain(repo);
    expect(git(repo, ["rev-parse", `${main}^{tree}`])).toBe(c.treeSha);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c.headSha, main]).status).toBe(0);
  });

  it("PR desactualizado (ponta não contém a main) não funde, não verifica e diz porquê", async () => {
    const { repo, baseSha } = createRepo();
    const stale = branchCommit(repo, baseSha, "pr-2", { "src/b.ts": "export const b = 1;\n" });
    // a main avança depois de o PR ter sido criado
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "other.txt"), "x\n");
    git(repo, ["add", "other.txt"]);
    git(repo, ["commit", "-m", "main avança"]);
    git(repo, ["push", "origin", "main"]);
    const newBase = git(repo, ["rev-parse", "HEAD"]);
    let execCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: newBase,
      trainId: "tr-unit-behind",
      lots: [pr(2, baseSha, stale.headSha, "src/b.ts")],
      config: unitConfig(),
      deps: { execFile: () => { execCalls += 1; return { status: 0, stdout: "", stderr: "" }; } },
    });
    expect(res.status).toBe("failed");
    expect(res.error).toContain("unit-gate-pr-behind-target");
    expect(execCalls).toBe(0);
    expect(remoteMain(repo)).toBe(newBase);
  });

  it("recusa agrupar: 2 PRs no mesmo comboio nunca passam pela porta", async () => {
    const { repo, baseSha } = createRepo();
    const a = branchCommit(repo, baseSha, "pr-3", { "src/c.ts": "c\n" });
    const b = branchCommit(repo, baseSha, "pr-4", { "src/d.ts": "d\n" });
    let execCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-unit-two",
      lots: [
        pr(3, baseSha, a.headSha, "src/c.ts"),
        pr(4, baseSha, b.headSha, "src/d.ts"),
      ],
      config: unitConfig(),
      deps: { execFile: () => { execCalls += 1; return { status: 0, stdout: "", stderr: "" }; } },
    });
    expect(res.status).toBe("failed");
    expect(res.error).toContain("unit-gate-single-pr-only");
    expect(execCalls).toBe(0);
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("sem skipVerifyIfUpToDate a verificação composta continua a correr (reserva intacta)", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-5", { "src/e.ts": "e\n" });
    let execCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reserva",
      lots: [pr(5, baseSha, c.headSha, "src/e.ts")],
      config: unitConfig({}, { skipVerifyIfUpToDate: false }),
      deps: { execFile: () => { execCalls += 1; return { status: 0, stdout: "ok", stderr: "" }; } },
    });
    expect(res.status).toBe("delivered");
    expect(execCalls).toBe(1);
    expect(res.verifyAttempts).toBe(1);
  });

  it("a main avança durante a entrega: não recompõe nem verifica, falha com razão clara", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-6", { "src/f.ts": "f\n" });
    // outra pessoa empurra para a main depois de o comboio ter lido a base (base antiga passada ao executor)
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "late.txt"), "x\n");
    git(repo, ["add", "late.txt"]);
    git(repo, ["commit", "-m", "late"]);
    git(repo, ["push", "origin", "main"]);
    const advanced = git(repo, ["rev-parse", "HEAD"]);
    let execCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-cas",
      lots: [pr(6, baseSha, c.headSha, "src/f.ts")],
      config: unitConfig(),
      deps: { execFile: () => { execCalls += 1; return { status: 0, stdout: "ok", stderr: "" }; } },
    });
    expect(res.status).toBe("failed");
    expect(execCalls).toBe(0);
    expect(res.error ?? "").toMatch(/unit-gate-pr-behind-target|non-fast-forward|rejected/);
    expect(remoteMain(repo)).toBe(advanced);
  });
});

describe("HAR-602 · porta unitária no motor (um de cada vez)", () => {
  it("2 PRs verdes ao mesmo tempo: funde 1; o 2.º só depois de actualizado", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-unit-store-");
    const c1 = branchCommit(repo, baseSha, "pr-11", { "src/x.ts": "x\n" });
    const c2 = branchCommit(repo, baseSha, "pr-12", { "src/y.ts": "y\n" });
    const cfg = unitConfig();
    let execCalls = 0;
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      deps: { execFile: () => { execCalls += 1; return { status: 1, stdout: "", stderr: "não devia correr" }; } },
    });
    await engine.ingestLot(prLot(repo, 11, baseSha, c1, "src/x.ts"));
    await engine.ingestLot(prLot(repo, 12, baseSha, c2, "src/y.ts"));

    const first = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(first.action).toBe("executed");
    expect(first.delivery?.status).toBe("delivered");
    expect(first.delivery?.includedLotIds).toEqual(["pr-11"]);
    const m1 = remoteMain(repo);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c1.headSha, m1]).status).toBe(0);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c2.headSha, m1]).status).not.toBe(0);

    // o 2.º já não contém a main: não funde e diz porquê
    const second = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(second.action).not.toBe("executed");
    expect(second.reason).toContain("unit-gate-pr-behind-target");
    expect(remoteMain(repo)).toBe(m1);

    // depois de actualizado (junta a main) funde, ainda sem verificação composta
    git(repo, ["checkout", "-B", "pr-12", c2.headSha]);
    git(repo, ["merge", "--no-edit", m1]);
    const upd = { headSha: git(repo, ["rev-parse", "HEAD"]), treeSha: git(repo, ["rev-parse", "HEAD^{tree}"]) };
    git(repo, ["checkout", "main"]);
    await engine.evictStalePrLots("p1", ["pr-12"], repo);
    await engine.ingestLot(prLot(repo, 12, m1, upd, "src/y.ts"));
    const third = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(third.action).toBe("executed");
    expect(third.delivery?.status).toBe("delivered");
    expect(execCalls).toBe(0);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", upd.headSha, remoteMain(repo)]).status).toBe(0);
  });
});

describe("HAR-602 · pr-source na porta unitária", () => {
  function openPr(n: number, head: string, base: string, extra: Partial<OpenPullRequest> = {}): OpenPullRequest {
    return {
      number: n,
      title: `PR ${n}`,
      url: `https://github.com/acme/demo/pull/${n}`,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: head,
      baseRefOid: base,
      baseRefName: "main",
      headRefName: `pr-${n}`,
      authorAssociation: "OWNER",
      authorLogin: "alice",
      labels: ["pronto"],
      statusRollupHeadOid: head,
      statusRollupState: "SUCCESS",
      statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", appSlug: "github-actions" }],
      ...extra,
    };
  }

  async function scan(repo: string, prs: OpenPullRequest[], files: Record<number, string[]>, prSource: Record<string, unknown> = {}) {
    const { execFileSync: run } = await import("node:child_process");
    void run;
    return collectPrLots({
      projectId: "p1",
      repo,
      config: unitConfig({}, prSource),
      deps: {
        fetchOpenPrs: () => prs,
        getPrChangedFiles: ({ prNumber }) =>
          (files[prNumber] ?? []).map((filename) => ({ filename, previousFilename: null, status: "modified", additions: 1, deletions: 0 })),
        gitRunner: defaultGitRunner,
        nowMs: () => 1_000_000,
      },
    });
  }

  function pushPr(repo: string, head: string, n: number) {
    git(repo, ["push", "origin", `+${head}:refs/pull/${n}/head`]);
  }

  it("PR verde e actualizado entra; desactualizado é devolvido com razão branch-behind-target mesmo com requireUpToDateBranch false", async () => {
    const { repo, baseSha } = createRepo();
    const ok = branchCommit(repo, baseSha, "pr-21", { "src/ok.ts": "ok\n" });
    const old = branchCommit(repo, baseSha, "pr-22", { "src/old.ts": "old\n" });
    pushPr(repo, ok.headSha, 21);
    pushPr(repo, old.headSha, 22);
    // a main avança: só o PR 21 é refeito sobre ela
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "n.txt"), "n\n");
    git(repo, ["add", "n.txt"]);
    git(repo, ["commit", "-m", "avança"]);
    git(repo, ["push", "origin", "main"]);
    const tip = git(repo, ["rev-parse", "HEAD"]);
    const fresh = branchCommit(repo, tip, "pr-21b", { "src/ok.ts": "ok\n" });
    pushPr(repo, fresh.headSha, 21);

    const res = await scan(repo, [openPr(21, fresh.headSha, tip), openPr(22, old.headSha, baseSha)], {
      21: ["src/ok.ts"],
      22: ["src/old.ts"],
    });
    expect(res.lots.map((l) => l.lot.id)).toEqual(["pr-21"]);
    const behind = res.evictions.find((e) => e.prNumber === 22);
    expect(behind?.reason).toBe("branch-behind-target");
    expect(behind?.detail).toContain("main");
  });

  it("PR com migração é excluído e PR com a ponta sem estado verde não entra", async () => {
    const { repo, baseSha } = createRepo();
    const mig = branchCommit(repo, baseSha, "pr-23", { "drizzle/0001.sql": "select 1;\n" });
    const red = branchCommit(repo, baseSha, "pr-24", { "src/r.ts": "r\n" });
    pushPr(repo, mig.headSha, 23);
    pushPr(repo, red.headSha, 24);
    const res = await scan(
      repo,
      [
        openPr(23, mig.headSha, baseSha),
        openPr(24, red.headSha, baseSha, { statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE" }] }),
      ],
      { 23: ["drizzle/0001.sql"], 24: ["src/r.ts"] },
      {},
    );
    expect(res.lots).toHaveLength(0);
    expect(res.evictions.find((e) => e.prNumber === 23)?.reason).toBe("migration-path-excluded");
    expect(res.evictions.find((e) => e.prNumber === 24)?.reason).toBe("status-not-success");
  });

  it("estado verde registado numa ponta antiga não vale para a ponta nova", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-25", { "src/s.ts": "s\n" });
    pushPr(repo, c.headSha, 25);
    const res = await scan(
      repo,
      [openPr(25, c.headSha, baseSha, { statusRollupHeadOid: "a".repeat(40) })],
      { 25: ["src/s.ts"] },
    );
    expect(res.lots).toHaveLength(0);
  });

  it("modo efectivo é o menor entre dono e repositório; o repositório nunca liga a porta sozinho", () => {
    const owner = unitConfig({ mode: "auto" }, { skipVerifyIfUpToDate: false });
    const eff = resolveEffectiveRepoConfig(owner, { mode: "propose", prSource: { skipVerifyIfUpToDate: true } });
    expect(eff.config.mode).toBe("propose");
    expect(eff.config.prSource.skipVerifyIfUpToDate).toBe(false);
    expect(eff.refusedOverrides.join(" ")).toContain("skipVerifyIfUpToDate");
  });
});

describe("HAR-602 · verificação composta de reserva recebe as dependências", () => {
  it("liga node_modules do repositório ao worktree de verificação quando os lockfiles coincidem", async () => {
    const { repo, baseSha } = createRepo();
    writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
    writeFileSync(join(repo, "package-lock.json"), "{}\n");
    git(repo, ["add", "package.json", "package-lock.json"]);
    git(repo, ["commit", "-m", "deps"]);
    git(repo, ["push", "origin", "main"]);
    const base2 = git(repo, ["rev-parse", "HEAD"]);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports=1;\n");
    const c = branchCommit(repo, base2, "pr-31", { "src/g.ts": "g\n" });
    let sawDeps: boolean | null = null;
    let sawLink = false;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: base2,
      trainId: "tr-deps",
      lots: [pr(31, base2, c.headSha, "src/g.ts")],
      config: unitConfig({}, { skipVerifyIfUpToDate: false }),
      deps: {
        execFile: (_p: string, _a: readonly string[], o?: { cwd?: string }) => {
          const nm = join(o?.cwd ?? "", "node_modules");
          sawDeps = existsSync(join(nm, "pkg", "index.js"));
          sawLink = existsSync(nm) && lstatSync(nm).isSymbolicLink();
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    expect(res.status).toBe("delivered");
    expect(sawDeps).toBe(true);
    expect(sawLink).toBe(true);
  });

  it("não liga node_modules quando o lockfile da composição difere do do repositório", async () => {
    const { repo, baseSha } = createRepo();
    writeFileSync(join(repo, "package-lock.json"), "{}\n");
    git(repo, ["add", "package-lock.json"]);
    git(repo, ["commit", "-m", "lock"]);
    git(repo, ["push", "origin", "main"]);
    const base2 = git(repo, ["rev-parse", "HEAD"]);
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    const c = branchCommit(repo, base2, "pr-32", { "package-lock.json": '{"mudou":true}\n' });
    let linked: boolean | null = null;
    await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: base2,
      trainId: "tr-deps-mismatch",
      lots: [pr(32, base2, c.headSha, "package-lock.json")],
      config: unitConfig({}, { skipVerifyIfUpToDate: false }),
      deps: {
        execFile: (_p: string, _a: readonly string[], o?: { cwd?: string }) => {
          linked = existsSync(join(o?.cwd ?? "", "node_modules"));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    expect(linked).toBe(false);
    void symlinkSync;
    void baseSha;
  });
});

describe("HAR-602 · status mostra o modo efectivo (menor entre dono e repositório)", () => {
  it("dono auto + ficheiro do repositório propose → status mostra propose", async () => {
    const { repo } = createRepo();
    mkdirSync(join(repo, ".bb"), { recursive: true });
    writeFileSync(join(repo, ".bb", "release-train.json"), JSON.stringify({ mode: "propose" }));
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: unitConfig() } };
    const engine = createReleaseTrainEngine({ storageDir: tmp("rt-unit-status-"), getConfig: () => store });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    const status = await engine.getStatus("p1");
    expect(status.trains[0]?.mode).toBe("propose");
  });
});
