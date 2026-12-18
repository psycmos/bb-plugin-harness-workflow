// HAR-630 · porta de fusão unitária: pré-fusão por argv (pode-fundir), revalidação pré-push,
// exclusão de migrações configurável e aviso único pós-fusão ao integrador do domínio.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReleaseTrainRepoConfigSchema,
  createReleaseTrainEngine,
  defaultGitRunner,
  executeTrainDelivery,
  resolveEffectiveRepoConfig,
  type AttentionProposalEvent,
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
  const root = tmp("rt-h630-");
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

function branchCommit(
  repo: string,
  from: string,
  name: string,
  files: Record<string, string>,
): { headSha: string; treeSha: string } {
  git(repo, ["checkout", "-B", name, from]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
    git(repo, ["add", rel]);
  }
  git(repo, ["commit", "-m", name]);
  const out = {
    headSha: git(repo, ["rev-parse", "HEAD"]),
    treeSha: git(repo, ["rev-parse", "HEAD^{tree}"]),
  };
  git(repo, ["checkout", "main"]);
  return out;
}

function remoteMain(repo: string): string {
  git(repo, ["fetch", "origin", "main"]);
  return git(repo, ["rev-parse", "origin/main"]);
}

function pushPr(repo: string, head: string, n: number) {
  git(repo, ["push", "origin", `+${head}:refs/pull/${n}/head`]);
}

function unitConfig(overrides: Record<string, unknown> = {}, prSource: Record<string, unknown> = {}) {
  return ReleaseTrainRepoConfigSchema.parse({
    mode: "auto",
    integrationStrategy: "local-merge-push",
    verifyCommand: { program: "/bin/false", args: ["nunca-deve-correr"], timeoutMs: 10_000 },
    publishCommand: null,
    window: { minLots: 1, maxLots: 6, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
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

function pr(n: number, baseSha: string, headSha: string, paths: string[]) {
  return {
    id: `pr-${n}`,
    taskKey: `PR-${n}`,
    baseSha,
    headSha,
    bundleDigest: `b-${n}`,
    ownedPaths: paths,
    trusted: false,
    source: {
      kind: "github-pr",
      prNumber: n,
      prUrl: `https://github.com/acme/demo/pull/${n}`,
      prAuthor: "alice",
      headRefName: `pr-${n}`,
    },
  } as never;
}

function prLot(repo: string, n: number, baseSha: string, c: { headSha: string; treeSha: string }, paths: string[]) {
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
      ownedPaths: paths,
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

describe("HAR-630 · schema e precedência dos novos campos", () => {
  it("campos novos são opcionais e omissões mantêm comportamento actual", () => {
    const cfg = ReleaseTrainRepoConfigSchema.parse({});
    expect(cfg.preMergeCommand).toBeNull();
    expect(cfg.autoIntegrationSwitchPath).toBeNull();
    expect(cfg.excludeMigrationPaths).toEqual([]);
    expect(cfg.postMergeIntegratorNotice).toBeNull();
  });

  it("valida preMergeCommand com substituição {pr}/{worktree} e recusa shells/metacaracteres", () => {
    const ok = ReleaseTrainRepoConfigSchema.parse({
      preMergeCommand: {
        program: "/opt/exemplo/pre-fusao.sh",
        args: ["F", "{pr}", "{worktree}"],
        timeoutMs: 120_000,
      },
      autoIntegrationSwitchPath: "/opt/exemplo/integracao-automatica",
      excludeMigrationPaths: ["drizzle/migrations/**", "drizzle/migracoes-em-espera/**"],
      postMergeIntegratorNotice: {
        crew: "ecommerce",
        memberAddress: "execucao-integrador@ecommerce",
      },
    });
    expect(ok.preMergeCommand?.program).toBe("/opt/exemplo/pre-fusao.sh");
    expect(ok.preMergeCommand?.args).toEqual(["F", "{pr}", "{worktree}"]);
    expect(ok.excludeMigrationPaths).toEqual(["drizzle/migrations/**", "drizzle/migracoes-em-espera/**"]);

    // Shell proibido
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({
        preMergeCommand: { program: "sh", args: ["/opt/exemplo/pre-fusao.sh", "F", "{pr}", "{worktree}"] },
      }),
    ).toThrow();

    // Path traversal em excludeMigrationPaths e autoIntegrationSwitchPath
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({ excludeMigrationPaths: ["../secret/**"] }),
    ).toThrow();
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({ autoIntegrationSwitchPath: "/tmp/../etc/passwd" }),
    ).toThrow();
  });

  it("repositório não pode remover preMergeCommand, switch nem excludeMigrationPaths do dono", () => {
    const owner = unitConfig({
      preMergeCommand: { program: "/opt/exemplo/pre-fusao.sh", args: ["F", "{pr}", "{worktree}"] },
      autoIntegrationSwitchPath: "/opt/exemplo/integracao-automatica",
      excludeMigrationPaths: ["drizzle/migrations/**"],
      postMergeIntegratorNotice: { crew: "ecommerce", memberAddress: "execucao-integrador@ecommerce" },
    });
    const eff = resolveEffectiveRepoConfig(owner, {
      preMergeCommand: null,
      autoIntegrationSwitchPath: null,
      excludeMigrationPaths: ["drizzle/migracoes-em-espera/**"],
      postMergeIntegratorNotice: null,
    });
    expect(eff.config.preMergeCommand?.program).toBe("/opt/exemplo/pre-fusao.sh");
    expect(eff.config.autoIntegrationSwitchPath).toBe("/opt/exemplo/integracao-automatica");
    expect(eff.config.excludeMigrationPaths).toEqual(["drizzle/migrations/**", "drizzle/migracoes-em-espera/**"]);
    expect(eff.config.postMergeIntegratorNotice?.memberAddress).toBe("execucao-integrador@ecommerce");
  });
});

describe("HAR-630 · ponto 1: comando de pré-fusão por argv em worktree limpa", () => {
  it("rc 0 na ponta exacta do PR e worktree limpa → funde e remove worktree temporária", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-101", { "src/ok.ts": "export const x = 1;\n" });
    let capturedProgram = "";
    let capturedArgs: readonly string[] = [];
    let observedHead = "";
    let observedPorcelain = "dirty";
    let observedWorktree = "";

    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-pm-ok",
      lots: [pr(101, baseSha, c.headSha, ["src/ok.ts"])],
      config: unitConfig({
        preMergeCommand: {
          program: "/opt/exemplo/pre-fusao.sh",
          args: ["F", "{pr}", "{worktree}"],
          timeoutMs: 30_000,
        },
      }),
      deps: {
        execFile: (program, args) => {
          capturedProgram = program;
          capturedArgs = args;
          const wt = args[2] ?? "";
          observedWorktree = wt;
          observedHead = git(wt, ["rev-parse", "HEAD"]);
          observedPorcelain = git(wt, ["status", "--porcelain"]);
          return { status: 0, stdout: "pode-fundir: PODE FUNDIR o #101 (letra F)\n", stderr: "" };
        },
      },
    });

    expect(res.status).toBe("delivered");
    expect(res.verifyAttempts).toBe(0);
    expect(capturedProgram).toBe("/opt/exemplo/pre-fusao.sh");
    expect(capturedArgs[0]).toBe("F");
    expect(capturedArgs[1]).toBe("101");
    expect(observedHead).toBe(c.headSha);
    expect(observedPorcelain).toBe("");
    expect(existsSync(observedWorktree)).toBe(false);
    expect(remoteMain(repo)).not.toBe(baseSha);
  });

  it("rc != 0 → não funde, PR sai da fila, motivo visível no status e Atenção, 2.º PR não fica bloqueado", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h630-store-");
    const c1 = branchCommit(repo, baseSha, "pr-201", { "src/a.ts": "a\n" });
    const c2 = branchCommit(repo, baseSha, "pr-202", { "src/b.ts": "b\n" });
    const cfg = unitConfig({
      preMergeCommand: {
        program: "/opt/exemplo/pre-fusao.sh",
        args: ["F", "{pr}", "{worktree}"],
        timeoutMs: 30_000,
      },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const alerts: AttentionProposalEvent[] = [];
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      attentionSink: { publish: (ev) => { alerts.push(ev); } },
      deps: {
        execFile: (_program, args) => {
          if (args[1] === "201") {
            return { status: 8, stdout: "linha 1\npode-fundir: RECUSADO (8): check-handles falhou\n", stderr: "" };
          }
          return { status: 0, stdout: "PODE FUNDIR\n", stderr: "" };
        },
      },
    });

    await engine.ingestLot(prLot(repo, 201, baseSha, c1, ["src/a.ts"]));
    await engine.ingestLot(prLot(repo, 202, baseSha, c2, ["src/b.ts"]));

    // 1.ª avaliação: PR 201 falha pré-fusão e sai da fila
    const first = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(first.delivery?.status).toBe("failed");
    expect(first.delivery?.evictedLotIds).toEqual(["pr-201"]);
    expect(first.delivery?.error).toContain("RECUSADO (8)");
    expect(remoteMain(repo)).toBe(baseSha);

    const statusAfterFirst = await engine.getStatus("p1");
    expect(statusAfterFirst.trains[0]?.lots.map((l) => l.id)).toEqual(["pr-202"]);
    expect(statusAfterFirst.trains[0]?.lastRejection?.lotId).toBe("pr-201");
    expect(statusAfterFirst.trains[0]?.lastRejection?.reason).toContain("RECUSADO (8)");
    expect(alerts.some((a) => a.summary.includes("RECUSADO (8)") && a.lotIds.includes("pr-201"))).toBe(true);

    // 2.ª avaliação: PR 202 não ficou bloqueado e funde normalmente
    const second = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(second.delivery?.status).toBe("delivered");
    expect(second.delivery?.includedLotIds).toEqual(["pr-202"]);
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c2.headSha, remoteMain(repo)]).status).toBe(0);
  });

  it("timeout no comando de pré-fusão → não funde, motivo regista timeout e PR sai da fila", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-203", { "src/t.ts": "t\n" });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-pm-timeout",
      lots: [pr(203, baseSha, c.headSha, ["src/t.ts"])],
      config: unitConfig({
        preMergeCommand: {
          program: "/opt/exemplo/pre-fusao.sh",
          args: ["F", "{pr}", "{worktree}"],
          timeoutMs: 5_000,
        },
      }),
      deps: {
        execFile: () => ({ status: 124, stdout: "", stderr: "timed out", timedOut: true, errorCode: "ETIMEDOUT" }),
      },
    });

    expect(res.status).toBe("failed");
    expect(res.evictedLotIds).toEqual(["pr-203"]);
    expect(res.error).toContain("pre-merge-command-timeout");
    expect(remoteMain(repo)).toBe(baseSha);
  });
});

describe("HAR-630 · ponto 2: revalidação imediatamente antes do push", () => {
  it("etiqueta retirada a meio → não funde e PR sai da fila", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-301", { "src/l.ts": "l\n" });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reval-label",
      lots: [pr(301, baseSha, c.headSha, ["src/l.ts"])],
      config: unitConfig(),
      deps: {
        revalidatePr: () => openPr(301, c.headSha, baseSha, { labels: [] }),
      },
    });
    expect(res.status).toBe("failed");
    expect(res.evictedLotIds).toEqual(["pr-301"]);
    expect(res.error).toContain("label-removed");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("estado pr-verde muda para FAILURE a meio → não funde e PR sai da fila", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-302", { "src/s.ts": "s\n" });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reval-status",
      lots: [pr(302, baseSha, c.headSha, ["src/s.ts"])],
      config: unitConfig(),
      deps: {
        revalidatePr: () =>
          openPr(302, c.headSha, baseSha, {
            statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE" }],
          }),
      },
    });
    expect(res.status).toBe("failed");
    expect(res.evictedLotIds).toEqual(["pr-302"]);
    expect(res.error).toContain("status-not-success");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("PR fechado antes do push → não funde e PR sai da fila", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-303", { "src/c.ts": "c\n" });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reval-closed",
      lots: [pr(303, baseSha, c.headSha, ["src/c.ts"])],
      config: unitConfig(),
      deps: {
        revalidatePr: () => openPr(303, c.headSha, baseSha, { state: "CLOSED" }),
      },
    });
    expect(res.status).toBe("failed");
    expect(res.evictedLotIds).toEqual(["pr-303"]);
    expect(res.error).toContain("pr-not-open");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("ramo desactualizado (main avançou antes do push) → não funde", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-304", { "src/u.ts": "u\n" });
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "ahead.txt"), "ahead\n");
    git(repo, ["add", "ahead.txt"]);
    git(repo, ["commit", "-m", "main ahead"]);
    git(repo, ["push", "origin", "main"]);
    const advanced = git(repo, ["rev-parse", "HEAD"]);

    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reval-behind",
      lots: [pr(304, baseSha, c.headSha, ["src/u.ts"])],
      config: unitConfig({}, { requireUpToDateBranch: true }),
      deps: {
        revalidatePr: () => openPr(304, c.headSha, baseSha),
      },
    });
    expect(res.status).toBe("failed");
    expect(res.error).toContain("unit-gate-pr-behind-target");
    expect(remoteMain(repo)).toBe(advanced);
  });

  it("interruptor de integração automática off ou em falta → não funde; com on\\n → funde", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-305", { "src/sw.ts": "sw\n" });
    const switchDir = tmp("rt-switch-");
    const switchFile = join(switchDir, "integracao-automatica");

    // Ausente
    const missing = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-sw-missing",
      lots: [pr(305, baseSha, c.headSha, ["src/sw.ts"])],
      config: unitConfig({ autoIntegrationSwitchPath: switchFile }),
    });
    expect(missing.status).toBe("failed");
    expect(missing.error).toContain("auto-integration-switch-off");
    expect(remoteMain(repo)).toBe(baseSha);

    // off\n
    writeFileSync(switchFile, "off\n", "utf8");
    const off = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-sw-off",
      lots: [pr(305, baseSha, c.headSha, ["src/sw.ts"])],
      config: unitConfig({ autoIntegrationSwitchPath: switchFile }),
    });
    expect(off.status).toBe("failed");
    expect(off.error).toContain("auto-integration-switch-off");
    expect(remoteMain(repo)).toBe(baseSha);

    // on\n
    writeFileSync(switchFile, "on\n", "utf8");
    const on = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-sw-on",
      lots: [pr(305, baseSha, c.headSha, ["src/sw.ts"])],
      config: unitConfig({ autoIntegrationSwitchPath: switchFile }),
    });
    expect(on.status).toBe("delivered");
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c.headSha, remoteMain(repo)]).status).toBe(0);
  });
});

describe("HAR-630 · ponto 3: exclusão de PRs com migração", () => {
  it("PR com diff em excludeMigrationPaths é excluído na recolha e antes do push com motivo migracao", async () => {
    const { repo, baseSha } = createRepo();
    const mig = branchCommit(repo, baseSha, "pr-401", { "drizzle/migracoes-em-espera/0099_test.ts": "export {};\n" });
    pushPr(repo, mig.headSha, 401);

    const cfg = unitConfig({
      excludeMigrationPaths: ["drizzle/migrations/**", "drizzle/migracoes-em-espera/**"],
    });

    // Na recolha (pr-source)
    const scan = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [openPr(401, mig.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "drizzle/migracoes-em-espera/0099_test.ts", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 1_000_000,
      },
    });
    expect(scan.lots).toHaveLength(0);
    expect(scan.evictions[0]?.reason).toBe("migration-path-excluded");
    expect(scan.evictions[0]?.detail).toContain("migracao");

    // Directamente no executor antes do push (fail-closed pelo git diff real)
    const delivery = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-mig-block",
      lots: [pr(401, baseSha, mig.headSha, ["drizzle/migracoes-em-espera/0099_test.ts"])],
      config: cfg,
    });
    expect(delivery.status).toBe("failed");
    expect(delivery.evictedLotIds).toEqual(["pr-401"]);
    expect(delivery.error).toContain("migracao");
    expect(remoteMain(repo)).toBe(baseSha);
  });
});

describe("HAR-630 · ponto 4: aviso único ao integrador do domínio após fusão", () => {
  it("emite exactamente 1 aviso ao integrador do domínio após fusão, sem publicar pelo plugin", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h630-notice-");
    const c = branchCommit(repo, baseSha, "pr-501", { "src/pub.ts": "export const p = 1;\n" });
    const cfg = unitConfig({
      domain: "ecommerce",
      postMergeIntegratorNotice: {
        crew: "ecommerce",
        memberAddress: "execucao-integrador@ecommerce",
      },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const sentCrew: Array<{ crew: string; memberAddress: string; trainId: string }> = [];
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      deps: {
        sendCrew: (input) => {
          sentCrew.push({ crew: input.crew, memberAddress: input.memberAddress, trainId: input.trainId });
          return { ok: true, messageId: "msg-1" };
        },
      },
    });

    await engine.ingestLot(prLot(repo, 501, baseSha, c, ["src/pub.ts"]));
    const res = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(res.delivery?.status).toBe("delivered");
    expect(sentCrew).toHaveLength(1);
    expect(sentCrew[0]?.crew).toBe("ecommerce");
    expect(sentCrew[0]?.memberAddress).toBe("execucao-integrador@ecommerce");
  });
});

describe("HAR-630 · acréscimo 1: guards no status nunca devolvem ok sem execução real", () => {
  it("antes de executar qualquer guarda, status devolve status 'pending' ('por correr') e ok: false", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-h630-guards-");
    const cfg = unitConfig({
      preMergeGuards: [{ id: "guarda-estatica", program: "/bin/true", args: [] }],
      preMergeCommand: {
        program: "/opt/exemplo/pre-fusao.sh",
        args: ["F", "{pr}", "{worktree}"],
        timeoutMs: 30_000,
      },
      autoIntegrationSwitchPath: "/opt/exemplo/integracao-automatica",
      excludeMigrationPaths: ["drizzle/migrations/**"],
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({ storageDir, getConfig: () => store });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });

    const status = await engine.getStatus("p1");
    const guards = status.trains[0]?.guards ?? [];
    expect(guards.length).toBeGreaterThanOrEqual(4);
    for (const g of guards) {
      expect(g.ok).toBe(false);
      expect(g.status).toBe("pending");
      expect(g.detail).toContain("por correr");
    }
  });

  it("após execução real: guarda falhada fica failed (ok: false); guarda verde fica ok (ok: true)", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h630-guards-run-");
    const c1 = branchCommit(repo, baseSha, "pr-601", { "src/g1.ts": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-602", { "src/g2.ts": "2\n" });
    const cfg = unitConfig({
      preMergeCommand: {
        program: "/opt/exemplo/pre-fusao.sh",
        args: ["F", "{pr}", "{worktree}"],
        timeoutMs: 30_000,
      },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      deps: {
        execFile: (_p, args) =>
          args[1] === "601"
            ? { status: 8, stdout: "RECUSADO (8)", stderr: "" }
            : { status: 0, stdout: "PODE FUNDIR", stderr: "" },
      },
    });

    await engine.ingestLot(prLot(repo, 601, baseSha, c1, ["src/g1.ts"]));
    await engine.ingestLot(prLot(repo, 602, baseSha, c2, ["src/g2.ts"]));

    // 1.ª execução falha pré-fusão
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    const st1 = await engine.getStatus("p1");
    const pm1 = st1.trains[0]?.guards.find((g) => g.id === "pre-merge-command");
    expect(pm1?.ok).toBe(false);
    expect(pm1?.status).toBe("failed");

    // 2.ª execução passa pré-fusão
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    const st2 = await engine.getStatus("p1");
    const pm2 = st2.trains[0]?.guards.find((g) => g.id === "pre-merge-command");
    expect(pm2?.ok).toBe(true);
    expect(pm2?.status).toBe("ok");
  });
});

describe("HAR-630 · acréscimo 2: diagnóstico só de leitura do actor do push sem fuga de segredos", () => {
  it("devolve exactamente { login, canPush, canAdmin, credentialHelper, remoteHasEmbeddedIdentity, overrides } e nunca vaza tokens", async () => {
    const { diagnosePushActor } = await import("../src/release-train");
    const secretEnvToken = ["syn", "env", randomUUID()].join("-");
    const secretUrlToken = ["syn", "url", randomUUID()].join("-");
    const secretHelperToken = ["syn", "hlp", randomUUID()].join("-");
    const secretHeaderToken = ["syn", "hdr", randomUUID()].join("-");
    const syntheticRemoteUrl = [
      "https://",
      "x-access-token",
      ":",
      secretUrlToken,
      "@",
      "github.com/acme/loja.git\n",
    ].join("");
    const syntheticHelperLine = ["!gh auth git-credential --key=", secretHelperToken, "\n"].join("");
    const syntheticAuthHeader = ["AUTHORIZATION: ", "bearer ", secretHeaderToken, "\n"].join("");

    const result = await diagnosePushActor({
      repo: "/tmp/fake-repo",
      remote: "origin",
      env: {
        GITHUB_TOKEN: secretEnvToken,
        GH_TOKEN: secretEnvToken,
      },
      deps: {
        gitRunner: (_repo, args) => {
          const key = args.join(" ");
          if (key === "remote get-url origin") {
            return {
              status: 0,
              stdout: syntheticRemoteUrl,
              stderr: "",
            };
          }
          if (key === "config --get-all credential.helper") {
            return {
              status: 0,
              stdout: syntheticHelperLine,
              stderr: "",
            };
          }
          if (key.includes("http.extraHeader")) {
            return {
              status: 0,
              stdout: syntheticAuthHeader,
              stderr: "",
            };
          }
          if (key.includes("insteadOf")) {
            return { status: 1, stdout: "", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
        runGh: (args) => {
          const key = args.join(" ");
          if (key.startsWith("api user")) {
            return { status: 0, stdout: JSON.stringify({ login: "bot-exemplo" }), stderr: "" };
          }
          if (key.startsWith("api repos/acme/loja")) {
            return {
              status: 0,
              stdout: JSON.stringify({ permissions: { push: true, admin: false } }),
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: `err ${secretEnvToken}` };
        },
      },
    });

    expect(Object.keys(result).sort()).toEqual([
      "canAdmin",
      "canPush",
      "credentialHelper",
      "login",
      "overrides",
      "remoteHasEmbeddedIdentity",
    ]);
    expect(result).toEqual({
      login: "bot-exemplo",
      canPush: true,
      canAdmin: false,
      credentialHelper: "gh",
      remoteHasEmbeddedIdentity: true,
      overrides: true,
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretEnvToken);
    expect(serialized).not.toContain(secretUrlToken);
    expect(serialized).not.toContain(secretHelperToken);
    expect(serialized).not.toContain(secretHeaderToken);
    expect(serialized).not.toContain("x-access-token");
  });

  it("expõe pushActor no status do motor quando configurado", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-h630-actor-status-");
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: unitConfig() } };
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      diagnosePushActor: () => ({
        login: "conta-exemplo",
        canPush: true,
        canAdmin: false,
        credentialHelper: "gh",
        remoteHasEmbeddedIdentity: false,
        overrides: false,
      }),
    });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    const status = await engine.getStatus("p1");
    expect(status.trains[0]?.pushActor).toEqual({
      login: "conta-exemplo",
      canPush: true,
      canAdmin: false,
      credentialHelper: "gh",
      remoteHasEmbeddedIdentity: false,
      overrides: false,
    });
  });
});

describe("HAR-630 · acréscimo 3: prSource.onOutdated = 'wait' (sem expulsar nem comentar PRs atrasados)", () => {
  it("avanço da main com 3 PRs prontos → 0 expulsões, 0 comentários, visível no status; 1 entra quando actualizado", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h630-wait-");
    const c1 = branchCommit(repo, baseSha, "pr-701", { "src/w1.ts": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-702", { "src/w2.ts": "2\n" });
    const c3 = branchCommit(repo, baseSha, "pr-703", { "src/w3.ts": "3\n" });
    pushPr(repo, c1.headSha, 701);
    pushPr(repo, c2.headSha, 702);
    pushPr(repo, c3.headSha, 703);

    // A main avança: todos os 3 PRs ficam atrasados
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "main-advance.txt"), "v2\n", "utf8");
    git(repo, ["add", "main-advance.txt"]);
    git(repo, ["commit", "-m", "main avança"]);
    git(repo, ["push", "origin", "main"]);
    const newMain = git(repo, ["rev-parse", "HEAD"]);

    const cfg = unitConfig({}, { requireUpToDateBranch: true, onOutdated: "wait" });
    expect(cfg.prSource.onOutdated).toBe("wait");
    // Por omissão (ausente) fica undefined e mantém comportamento "evict"
    expect(unitConfig().prSource.onOutdated).toBeUndefined();

    const scan1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [
          openPr(701, c1.headSha, baseSha),
          openPr(702, c2.headSha, baseSha),
          openPr(703, c3.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: `src/w${prNumber - 700}.ts`, status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 1_000_000,
      },
    });

    expect(scan1.lots).toHaveLength(0);
    expect(scan1.evictions).toHaveLength(0);
    expect(scan1.waitingOutdated.map((w) => w.prNumber)).toEqual([701, 702, 703]);
    expect(scan1.waitingOutdated[0]?.detail).toContain("à espera de actualização");

    // Visível no status do motor
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({ storageDir, getConfig: () => store });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.setWaitingOutdatedPrs("p1", scan1.waitingOutdated, repo);
    const st1 = await engine.getStatus("p1");
    expect(st1.trains[0]?.waitingOutdatedPrs?.map((w) => w.prNumber)).toEqual([701, 702, 703]);

    // PR 701 é actualizado com a nova main e volta a ter pr-verde SUCCESS
    git(repo, ["checkout", "-B", "pr-701", c1.headSha]);
    git(repo, ["merge", "--no-edit", newMain]);
    const c1Updated = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    pushPr(repo, c1Updated, 701);

    const scan2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [
          openPr(701, c1Updated, newMain),
          openPr(702, c2.headSha, baseSha),
          openPr(703, c3.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: `src/w${prNumber - 700}.ts`, status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 1_030_000,
      },
    });

    expect(scan2.lots.map((l) => l.lot.id)).toEqual(["pr-701"]);
    expect(scan2.evictions).toHaveLength(0);
    expect(scan2.waitingOutdated.map((w) => w.prNumber)).toEqual([702, 703]);

    await engine.setWaitingOutdatedPrs("p1", scan2.waitingOutdated, repo);
    const st2 = await engine.getStatus("p1");
    expect(st2.trains[0]?.waitingOutdatedPrs?.map((w) => w.prNumber)).toEqual([702, 703]);
  });
});

describe("HAR-630 · rework revisão cega (C1/C2/C3/C4 negativos)", () => {
  it("C1: multi-lote (2 PRs) com preMergeCommand recusa fusão (nunca salta guarda nem faz push)", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-801", { "src/m1.ts": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-802", { "src/m2.ts": "2\n" });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-c1-multi",
      lots: [pr(801, baseSha, c1.headSha, ["src/m1.ts"]), pr(802, baseSha, c2.headSha, ["src/m2.ts"])],
      config: unitConfig(
        {
          verifyCommand: { program: "/bin/true", args: [], timeoutMs: 5_000 },
          preMergeCommand: {
            program: "/opt/exemplo/pre-fusao.sh",
            args: ["F", "{pr}", "{worktree}"],
            timeoutMs: 30_000,
          },
        },
        { skipVerifyIfUpToDate: false },
      ),
      deps: { execFile: () => ({ status: 0, stdout: "ok", stderr: "" }) },
    });
    expect(res.status).toBe("failed");
    expect(res.error).toContain("pre-merge-guard-not-applicable");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("C1: lote não-PR com preMergeCommand recusa fusão com motivo explícito", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "lot-internal", { "src/int.ts": "1\n" });
    const internalLot = {
      id: "lot-int-1",
      taskKey: "HAR-999",
      baseSha,
      headSha: c.headSha,
      bundleDigest: "b-int-1",
      ownedPaths: ["src/int.ts"],
      trusted: true,
    } as never;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-c1-nonpr",
      lots: [internalLot],
      config: unitConfig(
        {
          verifyCommand: null,
          preMergeCommand: {
            program: "/opt/exemplo/pre-fusao.sh",
            args: ["F", "{pr}", "{worktree}"],
            timeoutMs: 30_000,
          },
        },
        { enabled: false, skipVerifyIfUpToDate: false },
      ),
      deps: { execFile: () => ({ status: 0, stdout: "ok", stderr: "" }) },
    });
    expect(res.status).toBe("failed");
    expect(res.error).toContain("pre-merge-guard-not-applicable");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("C2: estratégia direct-main também executa guardas (interruptor/migração/preMergeCommand) e bloqueia push", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-803", { "src/dm.ts": "1\n" });
    const switchDir = tmp("rt-dm-sw-");
    const switchFile = join(switchDir, "integracao-automatica");
    writeFileSync(switchFile, "off\n", "utf8");

    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-c2-direct-main",
      lots: [pr(803, baseSha, c.headSha, ["src/dm.ts"])],
      config: unitConfig({
        integrationStrategy: "direct-main",
        autoIntegrationSwitchPath: switchFile,
      }),
    });
    expect(res.status).toBe("failed");
    expect(res.error).toContain("auto-integration-switch-off");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("C2: excludeMigrationPaths falha fechado se git diff falhar, apanha nome acentuado, renomeação para fora e apagamento", async () => {
    const { repo, baseSha } = createRepo();
    // Seed um ficheiro em drizzle/migrations para testar renomeação e apagamento
    git(repo, ["checkout", "main"]);
    mkdirSync(join(repo, "drizzle", "migrations"), { recursive: true });
    writeFileSync(join(repo, "drizzle", "migrations", "0001_seed.sql"), "select 1;\n", "utf8");
    writeFileSync(join(repo, "drizzle", "migrations", "0002_del.sql"), "select 2;\n", "utf8");
    git(repo, ["add", "drizzle/migrations/0001_seed.sql", "drizzle/migrations/0002_del.sql"]);
    git(repo, ["commit", "-m", "seed migrations"]);
    git(repo, ["push", "origin", "main"]);
    const base2 = git(repo, ["rev-parse", "HEAD"]);

    const cfg = unitConfig({
      excludeMigrationPaths: ["drizzle/migrations/**"],
    });

    // (a) Nome não ASCII (acentuado)
    const accent = branchCommit(repo, base2, "pr-810", { "drizzle/migrations/migração-ç.sql": "select 1;\n" });
    const resAccent = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: base2,
      trainId: "tr-c2-accent",
      lots: [pr(810, base2, accent.headSha, ["drizzle/migrations/migração-ç.sql"])],
      config: cfg,
    });
    expect(resAccent.status).toBe("failed");
    expect(resAccent.error).toContain("migracao");

    // (b) Renomeação PARA FORA de drizzle/migrations/ → src/moved.sql
    git(repo, ["checkout", "-B", "pr-811", base2]);
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, ["mv", "drizzle/migrations/0001_seed.sql", "src/moved.sql"]);
    git(repo, ["commit", "-m", "rename out of migrations"]);
    const renameSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    const resRename = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: base2,
      trainId: "tr-c2-rename",
      lots: [pr(811, base2, renameSha, ["drizzle/migrations/0001_seed.sql", "src/moved.sql"])],
      config: cfg,
    });
    expect(resRename.status).toBe("failed");
    expect(resRename.error).toContain("migracao");

    // (c) Apagamento de ficheiro em drizzle/migrations/
    git(repo, ["checkout", "-B", "pr-812", base2]);
    git(repo, ["rm", "drizzle/migrations/0002_del.sql"]);
    git(repo, ["commit", "-m", "delete migration"]);
    const delSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    const resDel = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: base2,
      trainId: "tr-c2-delete",
      lots: [pr(812, base2, delSha, ["drizzle/migrations/0002_del.sql"])],
      config: cfg,
    });
    expect(resDel.status).toBe("failed");
    expect(resDel.error).toContain("migracao");

    // (d) git diff falha → falha fechado (nunca cai em ownedPaths)
    const okCommit = branchCommit(repo, base2, "pr-813", { "src/safe.ts": "export const ok = 1;\n" });
    const resDiffFail = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: base2,
      trainId: "tr-c2-diff-fail",
      lots: [pr(813, base2, okCommit.headSha, ["src/safe.ts"])],
      config: cfg,
      deps: {
        gitRunner: (r, args) => {
          if (args[0] === "diff" && args.includes("--name-status")) {
            return { status: 128, stdout: "", stderr: "fatal: diff failed" };
          }
          return defaultGitRunner(r, args);
        },
      },
    });
    expect(resDiffFail.status).toBe("failed");
    expect(resDiffFail.error).toContain("migracao-diff-failed");
    expect(remoteMain(repo)).toBe(base2);
  });

  it("C2: preMergeCommand.program relativo é recusado pelo schema", () => {
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({
        preMergeCommand: { program: "pode-fundir.sh", args: ["F", "{pr}", "{worktree}"] },
      }),
    ).toThrow();
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({
        preMergeCommand: { program: "node", args: ["scripts/check.mjs"] },
      }),
    ).toThrow();
  });

  it("C3: requirePreMergeGuards em modo auto bloqueia sem guardas e status mostra aviso", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-c3-req-");
    const c = branchCommit(repo, baseSha, "pr-820", { "src/req.ts": "1\n" });

    // requirePreMergeGuards: true sem preMergeCommand + autoIntegrationSwitchPath → bloqueia
    const cfgReq = unitConfig({ requirePreMergeGuards: true });
    const storeReq: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfgReq } };
    const engineReq = createReleaseTrainEngine({ storageDir, getConfig: () => storeReq });
    await engineReq.ingestLot(prLot(repo, 820, baseSha, c, ["src/req.ts"]));
    const evalRes = await engineReq.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalRes.action).toBe("noop");
    expect(evalRes.reason).toContain("missing-required-pre-merge-guards");
    expect(remoteMain(repo)).toBe(baseSha);

    const statusReq = await engineReq.getStatus("p1");
    expect(statusReq.trains[0]?.guardWarning).toContain("requirePreMergeGuards");

    // requirePreMergeGuards: false (omissão) em auto sem guardas → status mostra aviso visível
    const cfgWarn = unitConfig();
    const storeWarn: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfgWarn } };
    const engineWarn = createReleaseTrainEngine({ storageDir: tmp("rt-c3-warn-"), getConfig: () => storeWarn });
    await engineWarn.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    const statusWarn = await engineWarn.getStatus("p1");
    expect(statusWarn.trains[0]?.guardWarning).toContain("sem guardas");
  });

  it("C3: excepção no aviso pós-fusão (sendCrew) é apanhada e não aborta o fluxo pós-fusão", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-c3-throw-");
    const c = branchCommit(repo, baseSha, "pr-830", { "src/n.ts": "1\n" });
    const cfg = unitConfig({
      postMergeIntegratorNotice: {
        crew: "ecommerce",
        memberAddress: "execucao-integrador@ecommerce",
      },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      deps: {
        sendCrew: () => {
          throw new Error("crew offline boom");
        },
      },
    });
    await engine.ingestLot(prLot(repo, 830, baseSha, c, ["src/n.ts"]));
    const res = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(res.action).toBe("executed");
    expect(res.delivery?.status).toBe("delivered");
    expect(defaultGitRunner(repo, ["merge-base", "--is-ancestor", c.headSha, remoteMain(repo)]).status).toBe(0);
  });
});
