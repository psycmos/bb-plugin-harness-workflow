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
