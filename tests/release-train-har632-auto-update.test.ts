// HAR-632 + HAR-631 · porta de fusão unitária: actualização automática (1 de cada vez),
// espera de pr-verde, conflitos, limite de tentativas, Atenção idempotente por causa e status explicativo.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReleaseTrainRepoConfigSchema,
  buildUpdatePrBranchArgs,
  createReleaseTrainEngine,
  defaultGitRunner,
  type AttentionProposalEvent,
  type OpenPullRequest,
  type ReleaseTrainStore,
} from "../src/release-train";
import { collectPrLots } from "../src/release-train/pr-source";
import { createHarnessService } from "../server";
import { createHarnessStore } from "../src/server/storage";
import { ReleaseTrainCard } from "../src/ui/ReleaseTrainCard";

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
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepo(): { repo: string; remote: string; baseSha: string } {
  const remote = tmp("rt-h632-remote-");
  const repo = tmp("rt-h632-repo-");
  git(remote, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Conta Exemplo"]);
  git(repo, ["config", "user.email", "conta-exemplo@example.test"]);
  git(repo, ["remote", "add", "origin", remote]);
  writeFileSync(join(repo, "README.md"), "# exemplo\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "init"]);
  git(repo, ["push", "-u", "origin", "main"]);
  return { repo, remote, baseSha: git(repo, ["rev-parse", "HEAD"]) };
}

function branchCommit(
  repo: string,
  baseSha: string,
  branch: string,
  files: Record<string, string>,
): { headSha: string; tree: string } {
  git(repo, ["checkout", "-B", branch, baseSha]);
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(repo, rel), content, "utf8");
    git(repo, ["add", rel]);
  }
  git(repo, ["commit", "-m", `commit ${branch}`]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);
  const tree = git(repo, ["rev-parse", `${headSha}^{tree}`]);
  git(repo, ["checkout", "main"]);
  return { headSha, tree };
}

function pushPr(repo: string, headSha: string, prNumber: number): void {
  git(repo, ["push", "origin", `${headSha}:refs/pull/${prNumber}/head`]);
}

function openPr(
  n: number,
  head: string,
  base: string,
  extra: Partial<OpenPullRequest> = {},
): OpenPullRequest {
  return {
    number: n,
    title: `PR #${n}`,
    url: `https://github.com/exemplo/repo/pull/${n}`,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefOid: head,
    baseRefOid: base,
    baseRefName: "main",
    headRefName: `feat/pr-${n}`,
    authorAssociation: "OWNER",
    authorLogin: "conta-exemplo",
    labels: ["pronto"],
    statusRollupHeadOid: head,
    statusRollupState: "SUCCESS",
    statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", appSlug: "github-actions" }],
    ...extra,
  };
}

function unitConfig(
  overrides: Record<string, unknown> = {},
  prOverrides: Record<string, unknown> = {},
) {
  return ReleaseTrainRepoConfigSchema.parse({
    mode: "auto",
    integrationStrategy: "local-merge-push",
    window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    prSource: {
      enabled: true,
      label: "pronto",
      requiredStatus: "pr-verde",
      requiredStatusSources: ["app:github-actions"],
      requireUpToDateBranch: true,
      skipVerifyIfUpToDate: true,
      ...prOverrides,
    },
    ...overrides,
  });
}

describe("HAR-632 · schema de actualização automática e limites", () => {
  it("aceita onOutdated:'update', maxConcurrentUpdates, maxUpdateAttemptsPerPr e waitAlertAfterMinutes com omissão compatível", () => {
    const def = ReleaseTrainRepoConfigSchema.parse({});
    expect(def.prSource.onOutdated).toBeUndefined();
    expect(def.prSource.maxConcurrentUpdates).toBeUndefined();
    expect(def.prSource.maxUpdateAttemptsPerPr).toBeUndefined();
    expect(def.prSource.waitAlertAfterMinutes).toBeUndefined();

    const cfg = unitConfig(
      {},
      {
        onOutdated: "update",
        maxConcurrentUpdates: 1,
        maxUpdateAttemptsPerPr: 3,
        waitAlertAfterMinutes: 15,
      },
    );
    expect(cfg.prSource.onOutdated).toBe("update");
    expect(cfg.prSource.maxConcurrentUpdates).toBe(1);
    expect(cfg.prSource.maxUpdateAttemptsPerPr).toBe(3);
    expect(cfg.prSource.waitAlertAfterMinutes).toBe(15);

    expect(() => unitConfig({}, { maxConcurrentUpdates: 0 })).toThrow();
    expect(() => unitConfig({}, { maxUpdateAttemptsPerPr: 0 })).toThrow();
    expect(() => unitConfig({}, { waitAlertAfterMinutes: 0 })).toThrow();

    // Comando de actualização por argv sem --force nem --rebase
    const argv = buildUpdatePrBranchArgs(801);
    expect(argv).toEqual(["pr", "update-branch", "801"]);
    expect(argv).not.toContain("--force");
    expect(argv).not.toContain("--rebase");
  });
});

describe("HAR-632 · actualização automática do PR mais antigo (1 de cada vez) e espera pelo pr-verde", () => {
  it("2 PRs atrasados: só actualiza o mais antigo (sem --force nem --rebase), espera pr-verde e só depois avança para o 2.º", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-801", { "a.txt": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-802", { "b.txt": "2\n" });
    pushPr(repo, c1.headSha, 801);
    pushPr(repo, c2.headSha, 802);

    // Avança a main: ambos os PRs ficam atrasados
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "main-v2.txt"), "v2\n", "utf8");
    git(repo, ["add", "main-v2.txt"]);
    git(repo, ["commit", "-m", "main avança"]);
    git(repo, ["push", "origin", "main"]);
    const mainV2 = git(repo, ["rev-parse", "HEAD"]);

    const cfg = unitConfig(
      {},
      {
        onOutdated: "update",
        maxConcurrentUpdates: 1,
        maxUpdateAttemptsPerPr: 3,
      },
    );

    const updatedCalls: Array<{ prNumber: number; targetBranch: string }> = [];
    let c1UpdatedHead = "";

    // 1.ª ronda: 2 PRs atrasados → só actualiza #801
    const scan1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [
          openPr(801, c1.headSha, baseSha),
          openPr(802, c2.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 801 ? "a.txt" : "b.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 1_000_000,
        updatePrBranch: ({ prNumber, targetBranch }) => {
          updatedCalls.push({ prNumber, targetBranch });
          // Simula merge real da main no ramo do PR #801 (fast-forward sem force nem rebase)
          git(repo, ["checkout", `pr-${prNumber}`]);
          git(repo, ["merge", "--no-edit", "main"]);
          c1UpdatedHead = git(repo, ["rev-parse", "HEAD"]);
          git(repo, ["checkout", "main"]);
          pushPr(repo, c1UpdatedHead, prNumber);
          return { ok: true, newHeadSha: c1UpdatedHead };
        },
      },
    });
    const c1Updated = { headSha: c1UpdatedHead };

    expect(updatedCalls).toEqual([{ prNumber: 801, targetBranch: "main" }]);
    expect(scan1.evictions).toHaveLength(0);
    expect(scan1.lots).toHaveLength(0);
    const w801 = scan1.waitingOutdated.find((w) => w.prNumber === 801);
    expect(w801?.phase).toBe("waiting-ci");
    expect(w801?.detail).toContain("pr-verde");
    expect(w801?.detail).toContain("#801");

    // 2.ª ronda: #801 já está na ponta nova mas pr-verde ainda está PENDING → NÃO actualiza #802
    const scan2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan1.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [
          openPr(801, c1Updated.headSha, mainV2, {
            statusRollupHeadOid: c1Updated.headSha,
            statusRollupState: "PENDING",
            statusChecks: [{ name: "pr-verde", state: "IN_PROGRESS", conclusion: null }],
          }),
          openPr(802, c2.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 801 ? "a.txt" : "b.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 1_060_000,
        updatePrBranch: ({ prNumber, targetBranch }) => {
          updatedCalls.push({ prNumber, targetBranch });
          return { ok: true };
        },
      },
    });

    expect(updatedCalls).toHaveLength(1); // #802 NÃO foi actualizado
    expect(scan2.lots).toHaveLength(0);
    expect(scan2.waitingOutdated.find((w) => w.prNumber === 801)?.phase).toBe("waiting-ci");

    // 3.ª ronda: #801 fica verde na ponta nova → entra na fila!
    const scan3 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan2.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [
          openPr(801, c1Updated.headSha, mainV2),
          openPr(802, c2.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 801 ? "a.txt" : "b.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 1_120_000,
        updatePrBranch: ({ prNumber, targetBranch }) => {
          updatedCalls.push({ prNumber, targetBranch });
          return { ok: true };
        },
      },
    });

    expect(scan3.lots.map((l) => l.lot.id)).toEqual(["pr-801"]);
    expect(updatedCalls).toHaveLength(1); // não desperdiça CI em #802 enquanto #801 vai fundir
  });

  it("conflito ao actualizar: não actualiza, gera alerta de conflito, comentário único e texto claro no status", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-810", { "README.md": "conflito-pr\n" });
    pushPr(repo, c1.headSha, 810);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "README.md"), "conflito-main\n", "utf8");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "main conflito"]);
    git(repo, ["push", "origin", "main"]);

    const cfg = unitConfig(
      {
        postMergeIntegratorNotice: { crew: "equipa-a", memberAddress: "integrador@equipa-a" },
      },
      { onOutdated: "update", maxConcurrentUpdates: 1 },
    );

    const scan = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [openPr(810, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "README.md", status: "modified" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 2_000_000,
        updatePrBranch: () => ({ ok: false, conflict: true, error: "merge conflict in README.md" }),
      },
    });

    expect(scan.lots).toHaveLength(0);
    const conflictWait = scan.waitingOutdated.find((w) => w.prNumber === 810);
    expect(conflictWait?.phase).toBe("conflict");
    expect(conflictWait?.detail).toContain("PR #810 em conflito com a main");
    expect(scan.updateAlerts).toHaveLength(1);
    expect(scan.updateAlerts[0]?.kind).toBe("conflict");
    expect(scan.updateAlerts[0]?.dedupeKey).toContain("810");
    expect(scan.updateAlerts[0]?.commentOnPr).toBe(true);
    expect(scan.updateAlerts[0]?.notifyIntegrator).toBe(true);
  });

  it("CI vermelho na ponta nova após actualização: expulsa PR e liberta slot para o seguinte", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-820", { "x.txt": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-821", { "y.txt": "2\n" });
    pushPr(repo, c1.headSha, 820);
    pushPr(repo, c2.headSha, 821);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m.txt"), "m\n", "utf8");
    git(repo, ["add", "m.txt"]);
    git(repo, ["commit", "-m", "main m"]);
    git(repo, ["push", "origin", "main"]);
    const mainM = git(repo, ["rev-parse", "HEAD"]);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1 });
    let c1NewHead = "";

    // Ronda 1: actualiza #820
    const scan1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [openPr(820, c1.headSha, baseSha), openPr(821, c2.headSha, baseSha)],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 820 ? "x.txt" : "y.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 3_000_000,
        updatePrBranch: ({ prNumber }) => {
          git(repo, ["checkout", `pr-${prNumber}`]);
          git(repo, ["merge", "--no-edit", "main"]);
          c1NewHead = git(repo, ["rev-parse", "HEAD"]);
          git(repo, ["checkout", "main"]);
          pushPr(repo, c1NewHead, prNumber);
          return { ok: true, newHeadSha: c1NewHead };
        },
      },
    });
    const c1New = { headSha: c1NewHead };

    // Ronda 2: #820 falhou pr-verde na ponta nova → expulso com status-not-success e #821 é actualizado!
    const updatedInScan2: number[] = [];
    const scan2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan1.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [
          openPr(820, c1New.headSha, mainM, {
            statusRollupHeadOid: c1New.headSha,
            statusRollupState: "FAILURE",
            statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE", appSlug: "github-actions" }],
          }),
          openPr(821, c2.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 820 ? "x.txt" : "y.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 3_060_000,
        updatePrBranch: ({ prNumber }) => {
          updatedInScan2.push(prNumber);
          return { ok: true };
        },
      },
    });

    expect(scan2.evictions.some((e) => e.prNumber === 820 && e.reason === "status-not-success")).toBe(true);
    expect(updatedInScan2).toEqual([821]);
  });

  it("respeita maxUpdateAttemptsPerPr e gera 1 alerta quando esgota tentativas", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-830", { "z.txt": "1\n" });
    pushPr(repo, c1.headSha, 830);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m2.txt"), "m2\n", "utf8");
    git(repo, ["add", "m2.txt"]);
    git(repo, ["commit", "-m", "main m2"]);
    git(repo, ["push", "origin", "main"]);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, maxUpdateAttemptsPerPr: 2 });
    let calls = 0;

    const scan1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [openPr(830, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "z.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 4_000_000,
        updatePrBranch: () => {
          calls += 1;
          return { ok: false, conflict: false, error: "erro temporário" };
        },
      },
    });
    const scan2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan1.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [openPr(830, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "z.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 4_060_000,
        updatePrBranch: () => {
          calls += 1;
          return { ok: false, conflict: false, error: "erro temporário 2" };
        },
      },
    });
    // 3.ª ronda já atingiu maxUpdateAttemptsPerPr = 2 → não chama updatePrBranch
    const scan3 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan2.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [openPr(830, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "z.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 4_120_000,
        updatePrBranch: () => {
          calls += 1;
          return { ok: true };
        },
      },
    });

    expect(calls).toBe(2);
    expect(scan3.waitingOutdated[0]?.phase).toBe("attempts-exhausted");
    expect(scan3.updateAlerts.some((a) => a.kind === "attempts-exhausted")).toBe(true);
  });
});

describe("HAR-631 + HAR-632 · Atenção idempotente por causa, espera > N min, lastNoticeError, try/catch e cartão explicativo", () => {
  it("pre-merge-guard-not-applicable gera exactamente 1 Atenção por causa (NÃO por tick), popula lastRejection e aparece no status e no cartão", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h631-non-unit-");
    const c1 = branchCommit(repo, baseSha, "pr-901", { "f1.txt": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-902", { "f2.txt": "2\n" });

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      window: { minLots: 2, maxLots: 2, maxWaitMinutes: 1, quiescenceSeconds: 0 },
      verifyCommand: {
        program: "/opt/exemplo/verify.sh",
        args: [],
        timeoutMs: 30_000,
      },
      preMergeCommand: {
        program: "/opt/exemplo/pre-fusao.sh",
        args: ["F", "{pr}", "{worktree}"],
        timeoutMs: 30_000,
      },
      prSource: { enabled: true, label: "pronto", requiredStatus: "pr-verde" },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const attentions: AttentionProposalEvent[] = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      deps: {
        execFile: () => ({ status: 0, stdout: "ok", stderr: "" }),
      },
      attentionSink: { publish: (ev) => { attentions.push(ev); } },
    });

    for (const [n, c, f] of [[901, c1, "f1.txt"], [902, c2, "f2.txt"]] as const) {
      await engine.ingestLot({
        projectId: "p1",
        repo,
        lot: {
          id: `pr-${n}`,
          taskKey: `PR-${n}`,
          baseSha,
          headSha: c.headSha,
          ownedPaths: [f],
          compositeTree: c.tree,
          manifestDigest: `dig-${n}`,
          sealedAtMs: 1_000_000,
          files: 1,
          lines: 1,
          c1Count: 0,
          securityActive: [],
          trusted: true,
          source: { kind: "github-pr", prNumber: n, prUrl: `https://github.com/exemplo/repo/pull/${n}`, prAuthor: "conta-exemplo", headRefName: `pr-${n}` },
        },
      });
    }

    // 3 ticks consecutivos com a mesma causa
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });

    // Exactamente 1 item de Atenção por causa (não 3!)
    expect(attentions).toHaveLength(1);
    expect(attentions[0]?.summary).toContain("pre-merge-guard-not-applicable");

    const status = await engine.getStatus("p1");
    const train = status.trains[0]!;
    expect(train.lastRejection?.reason).toContain("pre-merge-guard-not-applicable");
    expect(train.statusSummary).toContain("pre-merge-guard-not-applicable");

    // Cartão mostra o motivo em texto simples
    const html = renderToStaticMarkup(
      createElement(ReleaseTrainCard, {
        trains: [train],
        onFlush: () => {},
        onTogglePause: () => {},
        onExcludeLot: () => {},
        onPromoteLot: () => {},
      }),
    );
    expect(html).toContain("pre-merge-guard-not-applicable");
  });

  it("espera acima de waitAlertAfterMinutes gera 1 Atenção por causa (não por tick)", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-h632-wait-alert-");
    const cfg = unitConfig({}, { onOutdated: "update", waitAlertAfterMinutes: 10 });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const attentions: AttentionProposalEvent[] = [];
    let currentNow = 10_000_000;

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => currentNow,
      attentionSink: { publish: (ev) => { attentions.push(ev); } },
    });

    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.setWaitingOutdatedPrs(
      "p1",
      [
        {
          prNumber: 910,
          lotId: "pr-910",
          headSha: "a".repeat(40),
          phase: "waiting-ci",
          detail: "à espera do pr-verde no PR #910 depois de actualizar o ramo",
        },
      ],
      repo,
    );

    // 5 min: ainda abaixo de 10 min → 0 Atenções
    currentNow += 5 * 60_000;
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(attentions).toHaveLength(0);

    // 11 min, 12 min, 15 min: acima de 10 min → exactamente 1 Atenção por causa
    currentNow += 6 * 60_000;
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    currentNow += 1 * 60_000;
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    currentNow += 3 * 60_000;
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });

    expect(attentions).toHaveLength(1);
    expect(attentions[0]?.summary).toContain("PR #910");

    const status = await engine.getStatus("p1");
    expect(status.trains[0]?.statusSummary).toContain("pr-verde");
    expect(status.trains[0]?.statusSummary).toContain("#910");
  });

  it("try/catch em attentionSink.publish e onLotsEvictedByBisect não parte o motor e expõe lastNoticeError no status", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h631-safe-hooks-");
    const c1 = branchCommit(repo, baseSha, "pr-920", { "h.txt": "1\n" });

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
        execFile: () => ({ status: 8, stdout: "RECUSADO (8)", stderr: "" }),
      },
      attentionSink: {
        publish: () => {
          throw new Error("attention-sink-falhou");
        },
      },
      onLotsEvictedByBisect: () => {
        throw new Error("bisect-callback-falhou");
      },
    });

    await engine.ingestLot({
      projectId: "p1",
      repo,
      lot: {
        id: "pr-920",
        taskKey: "PR-920",
        baseSha,
        headSha: c1.headSha,
        ownedPaths: ["h.txt"],
        compositeTree: c1.tree,
        manifestDigest: "dig-920",
        sealedAtMs: 1_000_000,
        files: 1,
        lines: 1,
        c1Count: 0,
        securityActive: [],
        trusted: true,
        source: { kind: "github-pr", prNumber: 920, prUrl: "https://github.com/exemplo/repo/pull/920", prAuthor: "conta-exemplo", headRefName: "pr-920" },
      },
    });

    // Não pode lançar excepção apesar das falhas em attentionSink e onLotsEvictedByBisect
    await expect(engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 })).resolves.toMatchObject({
      action: "executed",
    });

    const status = await engine.getStatus("p1");
    expect(status.trains[0]?.lastNoticeError).toBeTruthy();
    expect(status.trains[0]?.lastNoticeError).toContain("falhou");
  });

  it("diagnosePushActor lê credential.<url>.helper por URL do remoto (só nome do helper, nunca valores/segredos)", async () => {
    const { diagnosePushActor } = await import("../src/release-train");
    const runtimeSecret = ["syn", "helper", randomUUID()].join("-");

    const res = await diagnosePushActor({
      repo: "/tmp/exemplo-repo",
      remote: "origin",
      env: {},
      deps: {
        gitRunner: (_repo, args) => {
          const cmd = args.join(" ");
          if (cmd === "remote get-url origin") {
            return { status: 0, stdout: "https://github.com/exemplo/repo.git\n", stderr: "" };
          }
          if (cmd.includes("credential\\..+\\.helper")) {
            return {
              status: 0,
              stdout: [
                "credential.https://gitlab.example.test.helper store",
                `credential.https://github.com.helper !/usr/bin/gh auth git-credential --key=${runtimeSecret}`,
              ].join("\n"),
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
        runGh: (args) => {
          if (args.join(" ") === "api user") {
            return { status: 0, stdout: JSON.stringify({ login: "conta-exemplo" }), stderr: "" };
          }
          if (args.join(" ") === "api repos/exemplo/repo") {
            return { status: 0, stdout: JSON.stringify({ permissions: { push: true, admin: false } }), stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
      },
    });

    expect(res.credentialHelper).toBe("gh");
    expect(JSON.stringify(res)).not.toContain(runtimeSecret);
    expect(JSON.stringify(res)).not.toContain("git-credential");

    // Host diferente não faz match falso
    const resOtherHost = await diagnosePushActor({
      repo: "/tmp/exemplo-repo",
      remote: "origin",
      env: {},
      deps: {
        gitRunner: (_repo, args) => {
          const cmd = args.join(" ");
          if (cmd === "remote get-url origin") {
            return { status: 0, stdout: "https://github.com/exemplo/repo.git\n", stderr: "" };
          }
          if (cmd.includes("credential\\..+\\.helper")) {
            return {
              status: 0,
              stdout: "credential.https://gitlab.example.test.helper store\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
        runGh: () => ({ status: 1, stdout: "", stderr: "" }),
      },
    });
    expect(resOtherHost.credentialHelper).toBeNull();
  });
});

describe("HAR-632 · rework revisão cega (C1/C2/C3/C4 negativos obrigatórios)", () => {
  it("C1: sendCrew por conflito persistente em 3 ticks seguidos só envia 1 mensagem (dedupe persistida) e comentário não diz evicted nem expõe stderr", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h632-c1-dedupe-");
    const c1 = branchCommit(repo, baseSha, "pr-950", { "README.md": "conflito-pr\n" });
    pushPr(repo, c1.headSha, 950);

    const kvMap = new Map<string, unknown>();
    const store = createHarnessStore({
      async get<T>(k: string) { return kvMap.get(k) as T | undefined; },
      async set(k: string, v: unknown) { kvMap.set(k, v); },
    });

    const crewMessages: unknown[] = [];
    const prComments: string[] = [];
    const service = createHarnessService({
      store,
      releaseTrainStorageDir: storageDir,
      releaseTrainDeps: {
        sendCrew: (p) => {
          crewMessages.push(p);
          return { ok: true };
        },
      },
      prSourceDeps: {
        fetchOpenPrs: () => [
          openPr(950, c1.headSha, baseSha, { mergeable: "CONFLICTING" }),
        ],
        getPrChangedFiles: () => [{ filename: "README.md", status: "modified" }],
        commentOnPr: ({ body }) => { prComments.push(body); },
        removePrLabel: () => {},
        updatePrBranch: () => ({ ok: false, conflict: true, error: "stderr-interno-gh-secreto" }),
      },
    });

    await service.release_train_config_upsert({
      projectId: "p1",
      repo,
      projectName: "Projeto Exemplo",
      config: unitConfig(
        {
          postMergeIntegratorNotice: { crew: "equipa-a", memberAddress: "integrador@equipa-a" },
        },
        { onOutdated: "update", maxConcurrentUpdates: 1 },
      ),
    });
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });
    service.stopPrSourceScanner();

    // C1: exactamente 1 mensagem sendCrew apesar de 3 ticks com conflito persistente
    expect(crewMessages).toHaveLength(1);
    // C3: 1 comentário único, sem "evicted" e sem stderr bruto
    expect(prComments).toHaveLength(1);
    expect(prComments[0]).not.toMatch(/evicted/i);
    expect(prComments[0]).not.toContain("stderr-interno-gh-secreto");
  });

  it("C2: ponta nova acabada de actualizar com rollup vazio/ausente fica em waiting-ci (0 expulsões, 0 remoções, 0 comentários)", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-960", { "a.txt": "1\n" });
    pushPr(repo, c1.headSha, 960);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m960.txt"), "m\n", "utf8");
    git(repo, ["add", "m960.txt"]);
    git(repo, ["commit", "-m", "main m960"]);
    git(repo, ["push", "origin", "main"]);
    const mainNew = git(repo, ["rev-parse", "HEAD"]);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1 });
    let c1Upd = "";

    const scan1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [openPr(960, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "a.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 5_000_000,
        updatePrBranch: () => {
          git(repo, ["checkout", "pr-960"]);
          git(repo, ["merge", "--no-edit", "main"]);
          c1Upd = git(repo, ["rev-parse", "HEAD"]);
          git(repo, ["checkout", "main"]);
          pushPr(repo, c1Upd, 960);
          return { ok: true, newHeadSha: c1Upd };
        },
      },
    });

    // Ronda 2: ponta nova ainda sem rollup / statusChecks vazios → NÃO expulsa, fica waiting-ci!
    const scan2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan1.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [
          openPr(960, c1Upd, mainNew, {
            statusRollupHeadOid: null,
            statusRollupState: null,
            statusChecks: [],
          }),
        ],
        getPrChangedFiles: () => [{ filename: "a.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 5_030_000,
      },
    });

    expect(scan2.evictions).toHaveLength(0);
    expect(scan2.lots).toHaveLength(0);
    expect(scan2.waitingOutdated.find((w) => w.prNumber === 960)?.phase).toBe("waiting-ci");
  });

  it("C2: fork (isCrossRepository: true), PR sem etiqueta e autor não permitido nunca chamam updatePrBranch", async () => {
    const { repo, baseSha } = createRepo();
    const cFork = branchCommit(repo, baseSha, "pr-970", { "fk.txt": "1\n" });
    const cNoLabel = branchCommit(repo, baseSha, "pr-971", { "nl.txt": "1\n" });
    const cUntrusted = branchCommit(repo, baseSha, "pr-972", { "ut.txt": "1\n" });
    pushPr(repo, cFork.headSha, 970);
    pushPr(repo, cNoLabel.headSha, 971);
    pushPr(repo, cUntrusted.headSha, 972);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m970.txt"), "m\n", "utf8");
    git(repo, ["add", "m970.txt"]);
    git(repo, ["commit", "-m", "main m970"]);
    git(repo, ["push", "origin", "main"]);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 3 });
    const updatedPrs: number[] = [];

    const scan = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [
          openPr(970, cFork.headSha, baseSha, { isCrossRepository: true }),
          openPr(971, cNoLabel.headSha, baseSha, { labels: [] }),
          openPr(972, cUntrusted.headSha, baseSha, { authorAssociation: "FIRST_TIME_CONTRIBUTOR" }),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: `f-${prNumber}.txt`, status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 6_000_000,
        updatePrBranch: ({ prNumber }) => {
          updatedPrs.push(prNumber);
          return { ok: true };
        },
      },
    });

    expect(updatedPrs).toEqual([]);
    const forkWait = scan.waitingOutdated.find((w) => w.prNumber === 970);
    expect(forkWait).toBeTruthy();
    expect(forkWait?.detail.toLowerCase()).toContain("fork");
    expect(scan.evictions.some((e) => e.prNumber === 972 && e.reason === "untrusted-author")).toBe(true);
  });

  it("C2: cooldown em waiting-ci impede reactualizar no tick seguinte com ponta inalterada e não gasta tentativas", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-980", { "cd.txt": "1\n" });
    pushPr(repo, c1.headSha, 980);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m980.txt"), "m\n", "utf8");
    git(repo, ["add", "m980.txt"]);
    git(repo, ["commit", "-m", "main m980"]);
    git(repo, ["push", "origin", "main"]);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, maxUpdateAttemptsPerPr: 3, updateCooldownSec: 120 });
    let updateCalls = 0;

    const scan1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [openPr(980, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "cd.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 7_000_000,
        updatePrBranch: () => {
          updateCalls += 1;
          return { ok: true };
        },
      },
    });

    // Tick seguinte 30s depois com a mesma ponta ainda na API → cooldown impede nova chamada e mantém attempts = 1
    const scan2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scan1.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [openPr(980, c1.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "cd.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 7_030_000,
        updatePrBranch: () => {
          updateCalls += 1;
          return { ok: true };
        },
      },
    });

    expect(updateCalls).toBe(1);
    expect(scan2.prUpdateStates[0]?.attempts).toBe(1);
    expect(scan2.waitingOutdated[0]?.phase).toBe("waiting-ci");
  });

  it("C2: maxConcurrentUpdates > 1 actualiza até N PRs em paralelo e C3: excepção em updatePrBranch de 1 PR não derruba os restantes", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-985", { "u1.txt": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-986", { "u2.txt": "2\n" });
    const c3 = branchCommit(repo, baseSha, "pr-987", { "u3.txt": "3\n" });
    pushPr(repo, c1.headSha, 985);
    pushPr(repo, c2.headSha, 986);
    pushPr(repo, c3.headSha, 987);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m985.txt"), "m\n", "utf8");
    git(repo, ["add", "m985.txt"]);
    git(repo, ["commit", "-m", "main m985"]);
    git(repo, ["push", "origin", "main"]);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 2 });
    const attempted: number[] = [];

    const scan = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      deps: {
        fetchOpenPrs: () => [
          openPr(985, c1.headSha, baseSha),
          openPr(986, c2.headSha, baseSha),
          openPr(987, c3.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: `u-${prNumber}.txt`, status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => 8_000_000,
        updatePrBranch: ({ prNumber }) => {
          attempted.push(prNumber);
          if (prNumber === 985) throw new Error("falha-inesperada-rede");
          return { ok: true };
        },
      },
    });

    // #985 lançou excepção, mas #986 e #987 continuaram e preencheram os 2 slots (maxConcurrentUpdates = 2)
    expect(attempted).toEqual([985, 986, 987]);
    expect(scan.waitingOutdated.filter((w) => w.phase === "waiting-ci").map((w) => w.prNumber)).toEqual([986, 987]);
  });

  it("C2: Atenção só marca chave após publish com sucesso, dispensa quando a causa desaparece, waitAlertAfterMinutes tem omissão (30 min), persistência após reinício e lastNoticeError limitado", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-h632-c2-att-");
    // Sem waitAlertAfterMinutes explícito → usa omissão (30 min)
    const cfg = unitConfig({}, { onOutdated: "update" });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    let currentNow = 20_000_000;
    let shouldFailPublish = true;
    const published: AttentionProposalEvent[] = [];
    const dismissed: string[] = [];

    const engine1 = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => currentNow,
      attentionSink: {
        publish: (ev) => {
          if (shouldFailPublish) throw new Error("erro-longo-".repeat(40));
          published.push(ev);
        },
        dismiss: (key) => { dismissed.push(key); },
      },
    });

    await engine1.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine1.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 990, lotId: "pr-990", headSha: "b".repeat(40), phase: "waiting-ci", detail: "à espera do pr-verde no PR #990" }],
      repo,
      [{ prNumber: 990, attempts: 1, lastAttemptAtMs: currentNow, lastTargetSha: "c".repeat(40), baseHeadSha: "b".repeat(40), newHeadSha: null, status: "waiting-ci", detail: "à espera", firstWaitingAtMs: currentNow }],
    );

    // Reinício: nova instância sobre o mesmo storageDir preserva prUpdateStates
    const engine2 = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => currentNow,
      attentionSink: {
        publish: (ev) => {
          if (shouldFailPublish) throw new Error("erro-longo-".repeat(40));
          published.push(ev);
        },
        dismiss: (key) => { dismissed.push(key); },
      },
    });
    const stRestart = await engine2.getStatus("p1");
    expect(stRestart.trains[0]?.prUpdateStates?.[0]?.prNumber).toBe(990);

    // 31 min depois (omissão 30 min): 1.ª tentativa de publish falha → NÃO marca chave e limita lastNoticeError
    currentNow += 31 * 60_000;
    await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(0);
    const stErr = await engine2.getStatus("p1");
    expect((stErr.trains[0]?.lastNoticeError ?? "").length).toBeLessThanOrEqual(500);

    // Quando publish recupera → consegue emitir agora!
    shouldFailPublish = false;
    await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(1);

    // Quando a causa desaparece (PR saiu de espera) → dispensa a Atenção e limpa chave
    await engine2.setWaitingOutdatedPrs("p1", [], repo, []);
    await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(dismissed).toContain(published[0]!.dedupeKey);
  });

  it("C2: host parecido (github.com.evil.test) não faz match falso em credential.<url>.helper", async () => {
    const { diagnosePushActor } = await import("../src/release-train");
    const res = await diagnosePushActor({
      repo: "/tmp/exemplo-repo",
      remote: "origin",
      env: {},
      deps: {
        gitRunner: (_repo, args) => {
          const cmd = args.join(" ");
          if (cmd === "remote get-url origin") {
            return { status: 0, stdout: "https://github.com.evil.test/exemplo/repo.git\n", stderr: "" };
          }
          if (cmd.includes("credential\\..+\\.helper")) {
            return { status: 0, stdout: "credential.https://github.com.helper gh\n", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "" };
        },
        runGh: () => ({ status: 1, stdout: "", stderr: "" }),
      },
    });
    expect(res.credentialHelper).toBeNull();
  });
});

describe("HAR-633 · expiração fechada de waiting-ci e preservação em scans parciais", () => {
  it("RED/GREEN: após exceder waitCiTimeoutMinutes (omissão 2x waitAlertAfterMinutes = 60 min) com check ausente, NEUTRAL, SKIPPED ou STALE na mesma ponta, assinala ciExpired:true e liberta slot de actualização", async () => {
    const cases: Array<{
      label: string;
      statusChecks: OpenPullRequest["statusChecks"];
      statusRollupState: string | null;
    }> = [
      { label: "ausente", statusChecks: [], statusRollupState: null },
      {
        label: "NEUTRAL",
        statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "NEUTRAL", appSlug: "github-actions" }],
        statusRollupState: "SUCCESS",
      },
      {
        label: "SKIPPED",
        statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SKIPPED", appSlug: "github-actions" }],
        statusRollupState: "SUCCESS",
      },
      {
        label: "STALE",
        statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "STALE", appSlug: "github-actions" }],
        statusRollupState: "SUCCESS",
      },
    ];

    for (const [idx, tc] of cases.entries()) {
      const { repo, baseSha } = createRepo();
      const prA = 1001 + idx * 2;
      const prB = 1002 + idx * 2;
      const cA = branchCommit(repo, baseSha, `pr-${prA}`, { [`a-${idx}.txt`]: "1\n" });
      const cB = branchCommit(repo, baseSha, `pr-${prB}`, { [`b-${idx}.txt`]: "2\n" });
      pushPr(repo, cA.headSha, prA);
      pushPr(repo, cB.headSha, prB);

      git(repo, ["checkout", "main"]);
      writeFileSync(join(repo, `m-${idx}.txt`), "m\n", "utf8");
      git(repo, ["add", `m-${idx}.txt`]);
      git(repo, ["commit", "-m", `main m-${idx}`]);
      git(repo, ["push", "origin", "main"]);
      const mainNew = git(repo, ["rev-parse", "HEAD"]);

      const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1 });
      let updatedHeadA = "";
      const updatedPrs: number[] = [];

      const t0 = 50_000_000;
      const scan1 = await collectPrLots({
        projectId: "p1",
        repo,
        config: cfg,
        deps: {
          fetchOpenPrs: () => [openPr(prA, cA.headSha, baseSha), openPr(prB, cB.headSha, baseSha)],
          getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === prA ? `a-${idx}.txt` : `b-${idx}.txt`, status: "added" }],
          gitRunner: defaultGitRunner,
          nowMs: () => t0,
          updatePrBranch: ({ prNumber }) => {
            updatedPrs.push(prNumber);
            git(repo, ["checkout", `pr-${prNumber}`]);
            git(repo, ["merge", "--no-edit", "main"]);
            const newHead = git(repo, ["rev-parse", "HEAD"]);
            if (prNumber === prA) updatedHeadA = newHead;
            git(repo, ["checkout", "main"]);
            pushPr(repo, newHead, prNumber);
            return { ok: true, newHeadSha: newHead };
          },
        },
      });
      expect(updatedPrs).toEqual([prA]);

      // Avança 61 min (> 60 min por omissão = 2 * 30 min) na mesma ponta com check não-verde não-terminal
      const scanExpired = await collectPrLots({
        projectId: "p1",
        repo,
        config: cfg,
        existingWaitingOutdated: scan1.waitingOutdated,
        existingUpdateStates: scan1.prUpdateStates,
        deps: {
          fetchOpenPrs: () => [
            openPr(prA, updatedHeadA, mainNew, {
              statusRollupHeadOid: tc.statusRollupState ? updatedHeadA : null,
              statusRollupState: tc.statusRollupState,
              statusChecks: tc.statusChecks,
            }),
            openPr(prB, cB.headSha, baseSha),
          ],
          getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === prA ? `a-${idx}.txt` : `b-${idx}.txt`, status: "added" }],
          gitRunner: defaultGitRunner,
          nowMs: () => t0 + 61 * 60_000,
          updatePrBranch: ({ prNumber }) => {
            updatedPrs.push(prNumber);
            return { ok: true };
          },
        },
      });

      const waitA = scanExpired.waitingOutdated.find((w) => w.prNumber === prA);
      const stateA = scanExpired.prUpdateStates.find((s) => s.prNumber === prA);
      expect(waitA?.phase, `case ${tc.label}`).toBe("waiting-ci");
      expect(waitA?.ciExpired, `case ${tc.label}`).toBe(true);
      expect(stateA?.ciExpired, `case ${tc.label}`).toBe(true);
      expect(stateA?.attempts, `case ${tc.label}`).toBe(1);
      expect(scanExpired.evictions, `case ${tc.label}`).toHaveLength(0);
      // Slot libertado: PR B pode agora ser actualizado, PR A não dispara novo updatePrBranch
      expect(updatedPrs, `case ${tc.label}`).toEqual([prA, prB]);
    }
  });

  it("RED/GREEN: handler real de scan com hasNextPage:true preserva waitingOutdatedPrs, prUpdateStates (tentativas/cooldown) e não chama dismiss da Atenção activa", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h633-partial-scan-");
    const c1 = branchCommit(repo, baseSha, "pr-1101", { "p1.txt": "1\n" });
    pushPr(repo, c1.headSha, 1101);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m1101.txt"), "m\n", "utf8");
    git(repo, ["add", "m1101.txt"]);
    git(repo, ["commit", "-m", "main m1101"]);
    git(repo, ["push", "origin", "main"]);
    const mainNew = git(repo, ["rev-parse", "HEAD"]);

    const kvMap = new Map<string, unknown>();
    const store = createHarnessStore({
      async get<T>(k: string) { return kvMap.get(k) as T | undefined; },
      async set(k: string, v: unknown) { kvMap.set(k, v); },
    });

    let currentNow = 60_000_000;
    let c1Upd = "";
    let scanMode: "initial" | "waiting-open" | "partial-omit" | "complete-omit" = "initial";

    const service = createHarnessService({
      store,
      now: () => currentNow,
      releaseTrainStorageDir: storageDir,
      prSourceDeps: {
        fetchOpenPrs: () => {
          if (scanMode === "initial") {
            return { prs: [openPr(1101, c1.headSha, baseSha)], hasNextPage: false, scanComplete: true };
          }
          if (scanMode === "waiting-open") {
            return {
              prs: [
                openPr(1101, c1Upd, mainNew, {
                  statusRollupHeadOid: c1Upd,
                  statusRollupState: "PENDING",
                  statusChecks: [{ name: "pr-verde", state: "IN_PROGRESS", conclusion: null, appSlug: "github-actions" }],
                }),
              ],
              hasNextPage: false,
              scanComplete: true,
            };
          }
          if (scanMode === "partial-omit") {
            return { prs: [], hasNextPage: true, scanComplete: false };
          }
          return { prs: [], hasNextPage: false, scanComplete: true };
        },
        getPrChangedFiles: () => [{ filename: "p1.txt", status: "added" }],
        updatePrBranch: () => {
          git(repo, ["checkout", "pr-1101"]);
          git(repo, ["merge", "--no-edit", "main"]);
          c1Upd = git(repo, ["rev-parse", "HEAD"]);
          git(repo, ["checkout", "main"]);
          pushPr(repo, c1Upd, 1101);
          return { ok: true, newHeadSha: c1Upd };
        },
      },
    });

    await service.release_train_config_upsert({
      projectId: "p1",
      repo,
      projectName: "Projeto Exemplo",
      config: unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, waitAlertAfterMinutes: 10 }),
    });

    // Scan 1: actualiza PR #1101 → entra em waiting-ci com attempts=1
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    // Scan 2: 11 min depois → cria Atenção aberta de espera
    currentNow += 11 * 60_000;
    scanMode = "waiting-open";
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    const attentionBefore = (await store.getAttentionItems()).filter((i) => i.dedupeKey?.includes("pr-1101"));
    expect(attentionBefore).toHaveLength(1);
    expect(attentionBefore[0]?.status).toBe("open");

    // Scan 3: leitura parcial (hasNextPage: true) omite PR #1101 → DEVE preservar espera, tentativas e Atenção aberta (sem dismiss)
    currentNow += 60_000;
    scanMode = "partial-omit";
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    const statusPartial = await service.release_train_status({ projectId: "p1" });
    expect(statusPartial.trains[0]?.waitingOutdatedPrs?.some((w) => w.prNumber === 1101)).toBe(true);
    const attentionAfterPartial = (await store.getAttentionItems()).filter((i) => i.dedupeKey?.includes("pr-1101"));
    expect(attentionAfterPartial).toHaveLength(1);
    expect(attentionAfterPartial[0]?.status).toBe("open");

    // Scan 4: leitura completa (hasNextPage: false) omite PR #1101 → reconcilia por ausência e dispensa Atenção
    currentNow += 60_000;
    scanMode = "complete-omit";
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    const statusComplete = await service.release_train_status({ projectId: "p1" });
    expect(statusComplete.trains[0]?.waitingOutdatedPrs ?? []).toHaveLength(0);
    const attentionAfterComplete = (await store.getAttentionItems()).filter((i) => i.dedupeKey?.includes("pr-1101"));
    expect(attentionAfterComplete).toHaveLength(1);
    expect(attentionAfterComplete[0]?.status).toBe("dismissed");

    service.stopPrSourceScanner();
  });

  it("fronteira temporal exacta, deduplicação de Atenção após expiração, recuperação com SUCCESS exacto e leitura de estado legado sem ciExpired", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h633-boundary-");
    const c1 = branchCommit(repo, baseSha, "pr-1201", { "b1.txt": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-1202", { "b2.txt": "2\n" });
    pushPr(repo, c1.headSha, 1201);
    pushPr(repo, c2.headSha, 1202);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m1201.txt"), "m\n", "utf8");
    git(repo, ["add", "m1201.txt"]);
    git(repo, ["commit", "-m", "main m1201"]);
    git(repo, ["push", "origin", "main"]);
    const mainNew = git(repo, ["rev-parse", "HEAD"]);

    // Actualiza ramo de #1201 para simular ponta já actualizada
    git(repo, ["checkout", "pr-1201"]);
    git(repo, ["merge", "--no-edit", "main"]);
    const head1Upd = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    pushPr(repo, head1Upd, 1201);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, waitAlertAfterMinutes: 10, waitCiTimeoutMinutes: 20 });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const t0 = 70_000_000;
    let currentNow = t0;
    const published: AttentionProposalEvent[] = [];
    const dismissed: string[] = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => currentNow,
      attentionSink: {
        publish: (ev) => { published.push(ev); },
        dismiss: (key) => { dismissed.push(key); },
      },
    });

    // Estado legado sem campo ciExpired
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 1201, lotId: "pr-1201", headSha: head1Upd, phase: "waiting-ci", firstWaitingAtMs: t0, detail: "à espera do pr-verde no PR #1201" }],
      repo,
      [{
        prNumber: 1201,
        attempts: 1,
        lastAttemptAtMs: t0,
        lastTargetSha: mainNew,
        baseHeadSha: c1.headSha,
        newHeadSha: head1Upd,
        status: "waiting-ci",
        detail: "à espera",
        firstWaitingAtMs: t0,
      }],
    );

    const legacyStatus = await engine.getStatus("p1");
    expect(legacyStatus.trains[0]?.waitingOutdatedPrs?.[0]?.ciExpired).toBeUndefined();

    // Fronteira: timeoutMs - 1 ms (19 min 59.999 s) → NÃO expira e ocupa o slot (PR #1202 não actualiza)
    const updatedCalls: number[] = [];
    currentNow = t0 + 20 * 60_000 - 1;
    const scanBefore = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingWaitingOutdated: legacyStatus.trains[0]?.waitingOutdatedPrs,
      existingUpdateStates: legacyStatus.trains[0]?.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [
          openPr(1201, head1Upd, mainNew, { statusRollupHeadOid: head1Upd, statusRollupState: "PENDING", statusChecks: [] }),
          openPr(1202, c2.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 1201 ? "b1.txt" : "b2.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => currentNow,
        updatePrBranch: ({ prNumber }) => { updatedCalls.push(prNumber); return { ok: true }; },
      },
    });
    expect(scanBefore.waitingOutdated.find((w) => w.prNumber === 1201)?.ciExpired).toBeUndefined();
    expect(updatedCalls).toEqual([]);

    // Gera 1 Atenção de espera aos 19m59s (> waitAlertAfterMinutes=10)
    await engine.setWaitingOutdatedPrs("p1", scanBefore.waitingOutdated, repo, scanBefore.prUpdateStates);
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(1);
    const waitKey = published[0]!.dedupeKey;
    expect(waitKey).toBe("release-train-wait-timeout:p1:pr-1201:waiting-ci");
    expect(published[0]?.kind).toBe("finding");
    expect(published[0]?.severity).toBe("medium");

    // Fronteira exacta: t0 + 20 min → expira (ciExpired: true), liberta slot para #1202 e emite blocker/high numa chave distinta sem dispensar o aviso
    currentNow = t0 + 20 * 60_000;
    const scanAt = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingWaitingOutdated: scanBefore.waitingOutdated,
      existingUpdateStates: scanBefore.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [
          openPr(1201, head1Upd, mainNew, { statusRollupHeadOid: head1Upd, statusRollupState: "PENDING", statusChecks: [] }),
          openPr(1202, c2.headSha, baseSha),
        ],
        getPrChangedFiles: ({ prNumber }) => [{ filename: prNumber === 1201 ? "b1.txt" : "b2.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => currentNow,
        updatePrBranch: ({ prNumber }) => { updatedCalls.push(prNumber); return { ok: true }; },
      },
    });
    expect(scanAt.waitingOutdated.find((w) => w.prNumber === 1201)?.ciExpired).toBe(true);
    expect(scanAt.prUpdateStates.find((s) => s.prNumber === 1201)?.ciExpired).toBe(true);
    expect(updatedCalls).toEqual([1202]);

    await engine.setWaitingOutdatedPrs("p1", scanAt.waitingOutdated, repo, scanAt.prUpdateStates);
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(2);
    const expiredKey = published[1]!.dedupeKey;
    expect(expiredKey).not.toBe(waitKey);
    expect(expiredKey.startsWith(`${waitKey}:`)).toBe(true);
    expect(published[1]?.kind).toBe("blocker");
    expect(published[1]?.severity).toBe("high");
    expect(dismissed).toHaveLength(0);

    const expiredStatus = await engine.getStatus("p1");
    expect(expiredStatus.trains[0]?.statusSummary).toContain("pr-verde");
    expect(expiredStatus.trains[0]?.statusSummary).toContain("#1201");
    expect(expiredStatus.trains[0]?.waitingOutdatedPrs?.find((w) => w.prNumber === 1201)?.ciExpired).toBe(true);

    // Recuperação: check autorizado SUCCESS na ponta exacta volta a permitir avaliação pelas guardas normais e dispensa ambas as Atenções
    currentNow = t0 + 25 * 60_000;
    const scanRecovered = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingWaitingOutdated: scanAt.waitingOutdated,
      existingUpdateStates: scanAt.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [openPr(1201, head1Upd, mainNew)],
        getPrChangedFiles: () => [{ filename: "b1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => currentNow,
      },
    });
    expect(scanRecovered.lots.map((l) => l.lot.id)).toEqual(["pr-1201"]);
    expect(scanRecovered.waitingOutdated.some((w) => w.prNumber === 1201)).toBe(false);

    await engine.setWaitingOutdatedPrs("p1", scanRecovered.waitingOutdated, repo, scanRecovered.prUpdateStates);
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(dismissed).toContain(waitKey);
    expect(dismissed).toContain(expiredKey);
  });

  it("ponta nova após expiração revalida identidade e origem, rejeita sinais da ponta antiga e preserva attempts; falha terminal mantém expulsão", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-1301", { "n1.txt": "1\n" });
    pushPr(repo, c1.headSha, 1301);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m1301.txt"), "m\n", "utf8");
    git(repo, ["add", "m1301.txt"]);
    git(repo, ["commit", "-m", "main m1301"]);
    git(repo, ["push", "origin", "main"]);
    const mainNew = git(repo, ["rev-parse", "HEAD"]);

    // Ponta nova #2 ainda atrás da main (sem merge de mainNew)
    const c1NewPush = branchCommit(repo, c1.headSha, "pr-1301-new", { "n1.txt": "2\n" });
    pushPr(repo, c1NewPush.headSha, 1301);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, maxUpdateAttemptsPerPr: 2, waitCiTimeoutMinutes: 10 });
    const t0 = 80_000_000;
    const expiredState = [{
      prNumber: 1301,
      attempts: 1,
      lastAttemptAtMs: t0,
      lastTargetSha: mainNew,
      baseHeadSha: c1.headSha,
      newHeadSha: c1.headSha,
      status: "waiting-ci" as const,
      detail: "expirado",
      firstWaitingAtMs: t0,
      ciExpired: true,
    }];

    // 1. Ponta nova com rollup da ponta antiga → rejeitada (não aceita sinal da ponta antiga)
    const scanOldSignal = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: expiredState,
      deps: {
        fetchOpenPrs: () => [
          openPr(1301, c1NewPush.headSha, baseSha, {
            statusRollupHeadOid: c1.headSha, // ponta antiga!
            statusRollupState: "SUCCESS",
            statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", appSlug: "github-actions" }],
          }),
        ],
        getPrChangedFiles: () => [{ filename: "n1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 15 * 60_000,
      },
    });
    expect(scanOldSignal.lots).toHaveLength(0);
    expect(scanOldSignal.evictions.some((e) => e.prNumber === 1301 && e.reason === "status-not-success")).toBe(true);

    // 2. Ponta nova com origem não autorizada → rejeitada
    const scanBadOrigin = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: expiredState,
      deps: {
        fetchOpenPrs: () => [
          openPr(1301, c1NewPush.headSha, baseSha, {
            statusRollupHeadOid: c1NewPush.headSha,
            statusRollupState: "SUCCESS",
            statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", appSlug: "evil-app" }],
          }),
        ],
        getPrChangedFiles: () => [{ filename: "n1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 15 * 60_000,
      },
    });
    expect(scanBadOrigin.evictions.some((e) => e.prNumber === 1301 && e.reason === "status-not-success")).toBe(true);

    // 3. Ponta nova com PENDING preserva attempts sem herdar ciExpired, e quando fica GREEN atrás da main usa attempts=2 (não reinicia em 1)
    const scanPendingNew = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: expiredState,
      deps: {
        fetchOpenPrs: () => [
          openPr(1301, c1NewPush.headSha, baseSha, {
            statusRollupHeadOid: c1NewPush.headSha,
            statusRollupState: "PENDING",
            statusChecks: [{ name: "pr-verde", state: "IN_PROGRESS", conclusion: null, appSlug: "github-actions" }],
          }),
        ],
        getPrChangedFiles: () => [{ filename: "n1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 15 * 60_000,
      },
    });
    expect(scanPendingNew.evictions).toHaveLength(0);
    expect(scanPendingNew.prUpdateStates[0]?.attempts).toBe(1);
    expect(scanPendingNew.prUpdateStates[0]?.ciExpired).toBeUndefined();

    const scanGreenBehind = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: scanPendingNew.prUpdateStates,
      deps: {
        fetchOpenPrs: () => [openPr(1301, c1NewPush.headSha, baseSha)],
        getPrChangedFiles: () => [{ filename: "n1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 16 * 60_000,
        updatePrBranch: () => ({ ok: true }),
      },
    });
    expect(scanGreenBehind.prUpdateStates[0]?.attempts).toBe(2);

    // 4. Falha terminal reconhecida (FAILURE) na mesma ponta mantém expulsão existente
    const scanTerminalFail = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingUpdateStates: expiredState,
      deps: {
        fetchOpenPrs: () => [
          openPr(1301, c1.headSha, mainNew, {
            statusRollupHeadOid: c1.headSha,
            statusRollupState: "FAILURE",
            statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE", appSlug: "github-actions" }],
          }),
        ],
        getPrChangedFiles: () => [{ filename: "n1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 15 * 60_000,
      },
    });
    expect(scanTerminalFail.evictions.some((e) => e.prNumber === 1301 && e.reason === "status-not-success")).toBe(true);
  });

  it("leitura parcial preserva orçamento de slots, cooldown de PR invisível, repetição idempotente e reconcilia PR visto e resolvido", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-1401", { "s1.txt": "1\n" });
    const c2 = branchCommit(repo, baseSha, "pr-1402", { "s2.txt": "2\n" });
    const c3 = branchCommit(repo, baseSha, "pr-1403", { "s3.txt": "3\n" });
    pushPr(repo, c1.headSha, 1401);
    pushPr(repo, c2.headSha, 1402);
    pushPr(repo, c3.headSha, 1403);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m1401.txt"), "m\n", "utf8");
    git(repo, ["add", "m1401.txt"]);
    git(repo, ["commit", "-m", "main m1401"]);
    git(repo, ["push", "origin", "main"]);
    const mainNew = git(repo, ["rev-parse", "HEAD"]);

    // PR #1402 já actualizado e pronto para resolver numa leitura parcial
    git(repo, ["checkout", "pr-1402"]);
    git(repo, ["merge", "--no-edit", "main"]);
    const c2Upd = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    pushPr(repo, c2Upd, 1402);

    const cfg = unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, updateCooldownSec: 120 });
    const t0 = 90_000_000;

    // Estado inicial: #1401 em waiting-ci (ocupa 1 slot, com cooldown activo) e #1402 em waiting-ci
    const initialWaiting = [
      { prNumber: 1401, lotId: "pr-1401", headSha: c1.headSha, phase: "waiting-ci" as const, firstWaitingAtMs: t0, detail: "à espera #1401" },
      { prNumber: 1402, lotId: "pr-1402", headSha: c2Upd, phase: "waiting-ci" as const, firstWaitingAtMs: t0, detail: "à espera #1402" },
    ];
    const initialStates = [
      { prNumber: 1401, attempts: 1, lastAttemptAtMs: t0, lastTargetSha: mainNew, baseHeadSha: c1.headSha, newHeadSha: null, status: "waiting-ci" as const, detail: "à espera #1401", firstWaitingAtMs: t0 },
      { prNumber: 1402, attempts: 1, lastAttemptAtMs: t0, lastTargetSha: mainNew, baseHeadSha: c2.headSha, newHeadSha: c2Upd, status: "waiting-ci" as const, detail: "à espera #1402", firstWaitingAtMs: t0 },
    ];

    const updatedCalls: number[] = [];

    // Leitura parcial 1: vê #1402 resolvido (SUCCESS) e #1403 atrasado; #1401 invisível!
    // #1401 tem de continuar preservado E ocupar o único slot (maxConcurrentUpdates=1) → #1403 NÃO é actualizado!
    // #1402 foi visto e resolvido → entra em lots e sai de waitingOutdated/prUpdateStates!
    const partial1 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingWaitingOutdated: initialWaiting,
      existingUpdateStates: initialStates,
      deps: {
        fetchOpenPrs: () => ({
          prs: [openPr(1402, c2Upd, mainNew), openPr(1403, c3.headSha, baseSha)],
          hasNextPage: true,
          scanComplete: false,
        }),
        getPrChangedFiles: ({ prNumber }) => [{ filename: `s${prNumber - 1400}.txt`, status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 30_000,
        updatePrBranch: ({ prNumber }) => { updatedCalls.push(prNumber); return { ok: true }; },
      },
    });

    expect(partial1.lots.map((l) => l.lot.id)).toEqual(["pr-1402"]);
    expect(partial1.waitingOutdated.some((w) => w.prNumber === 1402)).toBe(false);
    expect(partial1.prUpdateStates.some((s) => s.prNumber === 1402)).toBe(false);
    expect(partial1.waitingOutdated.filter((w) => w.prNumber === 1401)).toHaveLength(1);
    expect(partial1.prUpdateStates.filter((s) => s.prNumber === 1401)).toHaveLength(1);
    expect(updatedCalls).toEqual([]); // slot ocupado por #1401 invisível

    // Repetição idempotente de leitura parcial sem #1401 nem #1402, só #1403
    const partial2 = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingWaitingOutdated: partial1.waitingOutdated,
      existingUpdateStates: partial1.prUpdateStates,
      deps: {
        fetchOpenPrs: () => ({
          prs: [openPr(1403, c3.headSha, baseSha)],
          hasNextPage: true,
          scanComplete: false,
        }),
        getPrChangedFiles: () => [{ filename: "s3.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 45_000,
        updatePrBranch: ({ prNumber }) => { updatedCalls.push(prNumber); return { ok: true }; },
      },
    });
    expect(partial2.waitingOutdated.filter((w) => w.prNumber === 1401)).toHaveLength(1);
    expect(partial2.prUpdateStates.filter((s) => s.prNumber === 1401)).toHaveLength(1);
    expect(updatedCalls).toEqual([]); // #1401 continua a ocupar o slot

    // Quando #1401 reaparece dentro do cooldown (60s < 120s), o cooldown preservado impede nova chamada e mantém attempts=1
    const scanReappear = await collectPrLots({
      projectId: "p1",
      repo,
      config: cfg,
      existingWaitingOutdated: partial2.waitingOutdated,
      existingUpdateStates: partial2.prUpdateStates,
      deps: {
        fetchOpenPrs: () => ({
          prs: [openPr(1401, c1.headSha, baseSha)],
          hasNextPage: false,
          scanComplete: true,
        }),
        getPrChangedFiles: () => [{ filename: "s1.txt", status: "added" }],
        gitRunner: defaultGitRunner,
        nowMs: () => t0 + 60_000,
        updatePrBranch: ({ prNumber }) => { updatedCalls.push(prNumber); return { ok: true }; },
      },
    });
    expect(updatedCalls).toEqual([]);
    expect(scanReappear.prUpdateStates.find((s) => s.prNumber === 1401)?.attempts).toBe(1);
  });
});

describe("HAR-1043 · escalação de Atenção de aviso (finding/medium) para blocker (blocker/high) quando CI expira", () => {
  it("transição 30→60 min: emite finding/medium aos 30 min, não duplica no tick seguinte, emite blocker/high aos 60 min com chave distinta, persiste após reinício e dispensa ambas após resolução", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-har1043-30-60-");
    const cfg = unitConfig({}, { onOutdated: "update" }); // omissão: 30 min aviso / 60 min timeout
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const t0 = 100_000_000;
    let currentNow = t0;
    const published: AttentionProposalEvent[] = [];
    const dismissed: string[] = [];

    const makeEngine = () =>
      createReleaseTrainEngine({
        storageDir,
        getConfig: () => store,
        nowMs: () => currentNow,
        attentionSink: {
          publish: (ev) => { published.push(ev); },
          dismiss: (key) => { dismissed.push(key); },
        },
      });

    const engine1 = makeEngine();
    await engine1.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine1.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 1501, lotId: "pr-1501", headSha: "d".repeat(40), phase: "waiting-ci", firstWaitingAtMs: t0, detail: "à espera do pr-verde no PR #1501" }],
      repo,
    );

    // 30 min: emite aviso finding/medium com chave legada
    currentNow = t0 + 30 * 60_000;
    await engine1.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(1);
    const warnKey = published[0]!.dedupeKey;
    expect(warnKey).toBe("release-train-wait-timeout:p1:pr-1501:waiting-ci");
    expect(published[0]?.kind).toBe("finding");
    expect(published[0]?.severity).toBe("medium");

    // Tick repetido antes da expiração → 0 novas publicações, 0 dispensas
    currentNow = t0 + 35 * 60_000;
    await engine1.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(1);
    expect(dismissed).toHaveLength(0);

    // 60 min: mesmo PR e fase passam a ciExpired: true → emite evento adicional blocker/high sob o mesmo prefixo
    currentNow = t0 + 60 * 60_000;
    await engine1.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 1501, lotId: "pr-1501", headSha: "d".repeat(40), phase: "waiting-ci", firstWaitingAtMs: t0, ciExpired: true, detail: "prazo de pr-verde expirado no PR #1501" }],
      repo,
    );
    await engine1.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(2);
    const expiredKey = published[1]!.dedupeKey;
    expect(expiredKey).not.toBe(warnKey);
    expect(expiredKey.startsWith(`${warnKey}:`)).toBe(true);
    expect(published[1]?.kind).toBe("blocker");
    expect(published[1]?.severity).toBe("high");
    expect(dismissed).toHaveLength(0);

    // Segunda avaliação na mesma instância e reinício sobre o mesmo storageDir → sem republicação nem dispensa
    currentNow = t0 + 61 * 60_000;
    await engine1.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    const engine2 = makeEngine();
    currentNow = t0 + 62 * 60_000;
    await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(2);
    expect(dismissed).toHaveLength(0);

    // Resolução confirmada → dispensa tanto a chave do aviso como a chave do blocker
    await engine2.setWaitingOutdatedPrs("p1", [], repo, []);
    await engine2.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(dismissed).toEqual(expect.arrayContaining([warnKey, expiredKey]));
    expect(dismissed).toHaveLength(2);
  });

  it("espera já expirada na primeira observação emite só blocker/high (sem aviso finding/medium) e dispensa só essa chave ao resolver", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-har1043-already-expired-");
    const cfg = unitConfig({}, { onOutdated: "update" });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const t0 = 110_000_000;
    let currentNow = t0 + 65 * 60_000;
    const published: AttentionProposalEvent[] = [];
    const dismissed: string[] = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => currentNow,
      attentionSink: {
        publish: (ev) => { published.push(ev); },
        dismiss: (key) => { dismissed.push(key); },
      },
    });

    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 1502, lotId: "pr-1502", headSha: "e".repeat(40), phase: "waiting-ci", firstWaitingAtMs: t0, ciExpired: true, detail: "prazo de pr-verde expirado no PR #1502" }],
      repo,
    );
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });

    expect(published).toHaveLength(1);
    expect(published[0]?.kind).toBe("blocker");
    expect(published[0]?.severity).toBe("high");
    expect(published[0]?.dedupeKey.startsWith("release-train-wait-timeout:p1:pr-1502:waiting-ci:")).toBe(true);
    expect(dismissed).toHaveLength(0);

    await engine.setWaitingOutdatedPrs("p1", [], repo, []);
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(dismissed).toEqual([published[0]!.dedupeKey]);
  });

  it("retry de blocker quando o primeiro publish falha: só marca chave após sucesso e não duplica depois", async () => {
    const { repo } = createRepo();
    const storageDir = tmp("rt-har1043-blocker-retry-");
    const cfg = unitConfig({}, { onOutdated: "update" });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const t0 = 120_000_000;
    let currentNow = t0 + 30 * 60_000;
    let failBlockerPublish = true;
    const published: AttentionProposalEvent[] = [];

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => currentNow,
      attentionSink: {
        publish: (ev) => {
          if (ev.kind === "blocker" && failBlockerPublish) {
            throw new Error("sink-blocker-indisponivel");
          }
          published.push(ev);
        },
      },
    });

    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 1503, lotId: "pr-1503", headSha: "f".repeat(40), phase: "waiting-ci", firstWaitingAtMs: t0, detail: "à espera do pr-verde no PR #1503" }],
      repo,
    );
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(1);
    expect(published[0]?.kind).toBe("finding");

    // Passa a expirado mas 1.º publish do blocker falha → não marca chave
    currentNow = t0 + 60 * 60_000;
    await engine.setWaitingOutdatedPrs(
      "p1",
      [{ prNumber: 1503, lotId: "pr-1503", headSha: "f".repeat(40), phase: "waiting-ci", firstWaitingAtMs: t0, ciExpired: true, detail: "prazo expirado no PR #1503" }],
      repo,
    );
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(1);
    const stErr = await engine.getStatus("p1");
    expect(stErr.trains[0]?.lastNoticeError).toContain("sink-blocker-indisponivel");

    // Sink recupera → retry emite o blocker 1 vez e não duplica na avaliação seguinte
    failBlockerPublish = false;
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(published).toHaveLength(2);
    expect(published[1]?.kind).toBe("blocker");
    expect(published[1]?.severity).toBe("high");
  });

  it("scan parcial (hasNextPage:true) retém aviso e blocker abertos; scan completo que confirma ausência dispensa ambos", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-har1043-partial-scan-");
    const c1 = branchCommit(repo, baseSha, "pr-1504", { "p1504.txt": "1\n" });
    pushPr(repo, c1.headSha, 1504);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "m1504.txt"), "m\n", "utf8");
    git(repo, ["add", "m1504.txt"]);
    git(repo, ["commit", "-m", "main m1504"]);
    git(repo, ["push", "origin", "main"]);
    const mainNew = git(repo, ["rev-parse", "HEAD"]);

    const kvMap = new Map<string, unknown>();
    const store = createHarnessStore({
      async get<T>(k: string) { return kvMap.get(k) as T | undefined; },
      async set(k: string, v: unknown) { kvMap.set(k, v); },
    });

    let currentNow = 130_000_000;
    let c1Upd = "";
    let scanMode: "initial" | "waiting-open" | "partial-omit" | "complete-omit" = "initial";

    const service = createHarnessService({
      store,
      now: () => currentNow,
      releaseTrainStorageDir: storageDir,
      prSourceDeps: {
        fetchOpenPrs: () => {
          if (scanMode === "initial") {
            return { prs: [openPr(1504, c1.headSha, baseSha)], hasNextPage: false, scanComplete: true };
          }
          if (scanMode === "waiting-open") {
            return {
              prs: [
                openPr(1504, c1Upd, mainNew, {
                  statusRollupHeadOid: c1Upd,
                  statusRollupState: "PENDING",
                  statusChecks: [{ name: "pr-verde", state: "IN_PROGRESS", conclusion: null, appSlug: "github-actions" }],
                }),
              ],
              hasNextPage: false,
              scanComplete: true,
            };
          }
          if (scanMode === "partial-omit") {
            return { prs: [], hasNextPage: true, scanComplete: false };
          }
          return { prs: [], hasNextPage: false, scanComplete: true };
        },
        getPrChangedFiles: () => [{ filename: "p1504.txt", status: "added" }],
        updatePrBranch: () => {
          git(repo, ["checkout", "pr-1504"]);
          git(repo, ["merge", "--no-edit", "main"]);
          c1Upd = git(repo, ["rev-parse", "HEAD"]);
          git(repo, ["checkout", "main"]);
          pushPr(repo, c1Upd, 1504);
          return { ok: true, newHeadSha: c1Upd };
        },
      },
    });

    await service.release_train_config_upsert({
      projectId: "p1",
      repo,
      projectName: "Projeto Exemplo",
      config: unitConfig({}, { onOutdated: "update", maxConcurrentUpdates: 1, waitAlertAfterMinutes: 10, waitCiTimeoutMinutes: 20 }),
    });

    // Scan 1: actualiza PR #1504 → entra em waiting-ci
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    // Scan 2: 11 min depois → cria aviso finding/medium
    currentNow += 11 * 60_000;
    scanMode = "waiting-open";
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    // Scan 3: 21 min depois → expira CI e cria blocker/high
    currentNow += 10 * 60_000;
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    const beforePartial = (await store.getAttentionItems()).filter((i) => i.dedupeKey?.includes("pr-1504"));
    expect(beforePartial).toHaveLength(2);
    expect(beforePartial.every((i) => i.status === "open")).toBe(true);
    expect(beforePartial.map((i) => i.kind).sort()).toEqual(["blocker", "finding"]);

    // Scan 4: leitura parcial omite #1504 → retém aviso e blocker abertos
    currentNow += 60_000;
    scanMode = "partial-omit";
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    const afterPartial = (await store.getAttentionItems()).filter((i) => i.dedupeKey?.includes("pr-1504"));
    expect(afterPartial).toHaveLength(2);
    expect(afterPartial.every((i) => i.status === "open")).toBe(true);

    // Scan 5: leitura completa omite #1504 → dispensa ambos
    currentNow += 60_000;
    scanMode = "complete-omit";
    await service.scanPrSourcesOnce({ projectId: "p1", force: true });

    const afterComplete = (await store.getAttentionItems()).filter((i) => i.dedupeKey?.includes("pr-1504"));
    expect(afterComplete).toHaveLength(2);
    expect(afterComplete.every((i) => i.status === "dismissed")).toBe(true);

    service.stopPrSourceScanner();
  });
});
