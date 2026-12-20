import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultExecFile,
  executeTrainDelivery,
  type TrainLotInput,
} from "../src/release-train/executors.ts";
import { defaultGitRunner } from "../src/release-train/git-ops.ts";
import {
  buildOpenPrsGraphQlQuery,
  classifyRequiredStatusOnHead,
  type OpenPullRequest,
} from "../src/release-train/pr-source.ts";
import {
  createValidatedSendCrew,
  resolveIntegratorCrewTarget,
} from "../src/release-train/integrator-resolver.ts";
import { defaultFetchOpenPrsGraphQl } from "../server.ts";
import {
  createReleaseTrainEngine,
  type AttentionProposalEvent,
  type ReleaseTrainStore,
} from "../src/release-train/queue.ts";
import {
  ReleaseTrainRepoConfigSchema,
  type ReleaseTrainRepoConfig,
} from "../src/release-train/schema.ts";

const tempDirs: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepoWithRemote(): { repo: string; remote: string; baseSha: string } {
  const remote = tmp("rt-bbp193abc-remote-");
  git(remote, ["init", "--bare", "--initial-branch=main"]);
  const repo = tmp("rt-bbp193abc-repo-");
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test Bot"]);
  git(repo, ["config", "user.email", "bot@example.test"]);
  git(repo, ["remote", "add", "origin", remote]);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "chore: init"]);
  git(repo, ["push", "-u", "origin", "main"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  return { repo, remote, baseSha };
}

function commitOnBranch(
  repo: string,
  baseSha: string,
  branch: string,
  files: Record<string, string>,
): string {
  git(repo, ["checkout", "-B", branch, baseSha]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    const dir = abs.slice(0, abs.lastIndexOf("/"));
    if (dir !== repo) execFileSync("mkdir", ["-p", dir]);
    writeFileSync(abs, content, "utf8");
    git(repo, ["add", rel]);
  }
  git(repo, ["commit", "-m", `feat(${branch}): change`]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "main"]);
  return sha;
}

function makePrLot(
  repo: string,
  prNumber: number,
  baseSha: string,
  headSha: string,
  ownedPaths: string[],
): TrainLotInput {
  const treeSha = git(repo, ["rev-parse", `${headSha}^{tree}`]);
  return {
    id: `pr-${prNumber}`,
    taskKey: `PR-${prNumber}`,
    headSha,
    baseSha,
    compositeTree: treeSha,
    ownedPaths,
    risk: "tests-only",
    bundleDigest: `sha256:abc-${prNumber}`,
    source: {
      kind: "github-pr",
      prNumber,
      prUrl: `https://github.com/acme/store/pull/${prNumber}`,
      prAuthor: "dev-user",
      headRefName: `ld/pr-${prNumber}`,
    },
  };
}

function makePrSnapshot(
  prNumber: number,
  headSha: string,
  statusChecks: OpenPullRequest["statusChecks"],
): OpenPullRequest {
  return {
    number: prNumber,
    url: `https://github.com/acme/store/pull/${prNumber}`,
    title: `PR #${prNumber}`,
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    authorLogin: "dev-user",
    authorAssociation: "OWNER",
    baseRefName: "main",
    headRefName: `ld/pr-${prNumber}`,
    headRefOid: headSha,
    statusRollupHeadOid: headSha,
    mergeable: "MERGEABLE",
    labels: ["pronto"],
    statusChecks: (statusChecks ?? []).map((c) =>
      c.appSlug === undefined && c.creatorLogin === undefined ? { ...c, appSlug: "github-actions" } : c,
    ),
  };
}

function makeLocalMergeConfig(overrides: Record<string, unknown> = {}): ReleaseTrainRepoConfig {
  return ReleaseTrainRepoConfigSchema.parse({
    mode: "auto",
    configSource: "worktree",
    integrationStrategy: "local-merge-push",
    verifyCommand: { program: "node", args: ["--version"] },
    prSource: {
      enabled: true,
      label: "pronto",
      requiredStatus: "pr-verde",
      requiredStatusSources: ["app:github-actions"],
      requireUpToDateBranch: false,
      reuseRequiredStatusOnSingleLot: false,
    },
    ...overrides,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BBP-193 alargamento · A (guardas em recomposição), B (aviso pós-fusão), C (check mais recente)", () => {
  it("A1. retry por non-fast-forward repete auto-integration-switch: se passar a off entre composição e push, NÃO faz push", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-901", { "src/a.ts": "export const a = 1;\n" });
    const lot = makePrLot(repo, 901, baseSha, headSha, ["src/a.ts"]);

    // Outro commit entra na main remota entre a composição e o 1.º push
    const otherSha = commitOnBranch(repo, baseSha, "other-main", { "src/other.ts": "export const o = 1;\n" });

    const swDir = tmp("rt-bbp193-a1-");
    const switchFile = join(swDir, "integracao-automatica");
    writeFileSync(switchFile, "on\n", "utf8");

    let simulatedAdvance = false;
    const wrappedGitRunner: typeof defaultGitRunner = (cwd, args) => {
      // Interceptar o 1.º push para main para simular avanço concorrente de origin/main + interruptor a passar a off
      if (!simulatedAdvance && args[0] === "push" && args[2]?.endsWith(":refs/heads/main")) {
        simulatedAdvance = true;
        defaultGitRunner(repo, ["push", "origin", `${otherSha}:refs/heads/main`]);
        writeFileSync(switchFile, "off\n", "utf8");
      }
      return defaultGitRunner(cwd, args);
    };

    const cfg = makeLocalMergeConfig({
      autoIntegrationSwitchPath: switchFile,
      excludeMigrationPaths: ["drizzle/migrations/**"],
    });

    const res = await executeTrainDelivery({
      repo,
      baseSha,
      trainId: "tr-a1-switch",
      lots: [lot],
      config: cfg,
      deps: {
        execFile: defaultExecFile,
        gitRunner: wrappedGitRunner,
        revalidatePr: async () =>
          makePrSnapshot(901, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });

    expect(simulatedAdvance).toBe(true);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("auto-integration-switch");
    // A main remota manteve-se em otherSha (NÃO levou o nosso push!)
    expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(otherSha);
  });

  it("A2. retry por non-fast-forward repete pre-merge-command: se passar a rc!=0 na recomposição, NÃO faz push", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-902", { "src/b.ts": "export const b = 1;\n" });
    const lot = makePrLot(repo, 902, baseSha, headSha, ["src/b.ts"]);
    const otherSha = commitOnBranch(repo, baseSha, "other-main-2", { "src/other2.ts": "export const o2 = 1;\n" });

    const pmDir = tmp("rt-bbp193-a2-");
    const switchFile = join(pmDir, "integracao-automatica");
    writeFileSync(switchFile, "on\n", "utf8");
    const rcFile = join(pmDir, "pm-rc.txt");
    writeFileSync(rcFile, "0", "utf8");
    const countFile = join(pmDir, "pm-count.txt");
    writeFileSync(countFile, "0", "utf8");
    const pmScript = join(pmDir, "pode-fundir.cjs");
    writeFileSync(
      pmScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const count = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim() || "0") + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(count), "utf8");
const rc = Number(fs.readFileSync(${JSON.stringify(rcFile)}, "utf8").trim() || "0");
if (rc !== 0) process.stderr.write("janela-calma activa\\n");
process.exit(rc);
`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(pmScript, 0o755);

    let simulatedAdvance = false;
    const wrappedGitRunner: typeof defaultGitRunner = (cwd, args) => {
      if (!simulatedAdvance && args[0] === "push" && args[2]?.endsWith(":refs/heads/main")) {
        simulatedAdvance = true;
        defaultGitRunner(repo, ["push", "origin", `${otherSha}:refs/heads/main`]);
        writeFileSync(rcFile, "2", "utf8");
      }
      return defaultGitRunner(cwd, args);
    };

    const cfg = makeLocalMergeConfig({
      autoIntegrationSwitchPath: switchFile,
      excludeMigrationPaths: ["drizzle/migrations/**"],
      preMergeCommand: { program: pmScript, args: [] },
    });

    const res = await executeTrainDelivery({
      repo,
      baseSha,
      trainId: "tr-a2-pm",
      lots: [lot],
      config: cfg,
      deps: {
        execFile: defaultExecFile,
        gitRunner: wrappedGitRunner,
        revalidatePr: async () =>
          makePrSnapshot(902, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });

    expect(simulatedAdvance).toBe(true);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("pre-merge-command");
    expect(Number(execFileSync("cat", [countFile], { encoding: "utf8" }).trim())).toBeGreaterThanOrEqual(2);
    expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(otherSha);
  });

  it("B1. aviso pós-fusão: falha não marca avisado, expõe estado no status, repete e cria Atenção ao fim de N voltas; sucesso marca 1 vez (idempotente)", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-903", { "src/c.ts": "export const c = 1;\n" });
    const lot = makePrLot(repo, 903, baseSha, headSha, ["src/c.ts"]);
    const storageDir = tmp("rt-bbp193-b1-store-");
    const attentions: AttentionProposalEvent[] = [];
    const dismissedKeys: string[] = [];

    let sendCalls = 0;
    let shouldFail = true;

    const cfg = makeLocalMergeConfig({
      postMergeIntegratorNotice: {
        crew: "ecommerce",
        memberAddress: "execucao-integrador@ecommerce",
      },
      postMergeNoticeAlertAfterAttempts: 2,
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      attentionSink: {
        publish(ev) {
          attentions.push(ev);
        },
        dismiss(key) {
          dismissedKeys.push(key);
        },
      },
      deps: {
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        sendCrew: async () => {
          sendCalls += 1;
          if (shouldFail) {
            return { ok: false, error: "crew gateway unreachable" };
          }
          return { ok: true, messageId: "msg-903" };
        },
        revalidatePr: async () =>
          makePrSnapshot(903, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });

    await engine.ingestLot({
      projectId: "p1",
      projectName: "Store",
      repo,
      targetBranch: "main",
      lot: {
        id: lot.id,
        taskKey: lot.taskKey,
        headSha: lot.headSha,
        baseSha: lot.baseSha,
        compositeTree: lot.compositeTree,
        ownedPaths: lot.ownedPaths,
        risk: lot.risk,
        bundleDigest: lot.bundleDigest,
        c1Count: 0,
        securityActive: [],
        source: lot.source,
      },
    });

    // Volta 1: funde, mas envio do aviso falha (attempt 1 < 2)
    const eval1 = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
    expect(eval1.delivery?.status).toBe("delivered");
    expect(sendCalls).toBe(1);
    const st1 = await engine.getStatus("p1");
    expect(st1.trains[0]?.lastNoticeError).toContain("crew gateway unreachable");
    expect(st1.trains[0]?.statusSummary.toLowerCase()).toContain("aviso por entregar");
    expect(st1.trains[0]?.pendingPostMergeNoticesCount).toBe(1);
    expect(attentions.filter((a) => a.dedupeKey?.includes("post-merge-notice")).length).toBe(0);

    // Volta 2: repete automaticamente e falha (attempt 2 >= 2) → emite 1 Atenção única
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(sendCalls).toBe(2);
    expect(attentions.filter((a) => a.dedupeKey?.includes("post-merge-notice")).length).toBe(1);

    // Volta 3: envio passa → limpa erro, marca avisado 1 vez, dispensa Atenção
    shouldFail = false;
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(sendCalls).toBe(3);
    const st3 = await engine.getStatus("p1");
    expect(st3.trains[0]?.lastNoticeError).toBeNull();
    expect(st3.trains[0]?.pendingPostMergeNoticesCount).toBe(0);
    expect(dismissedKeys.some((k) => k.includes("post-merge-notice"))).toBe(true);

    // Volta 4: idempotente — não volta a enviar
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(sendCalls).toBe(3);
  });

  it("B2. sem onPostMergeNotify nem sendCrew ligados, postMergeIntegratorNotice NÃO silencia: regista erro e estado no status", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-904", { "src/d.ts": "export const d = 1;\n" });
    const lot = makePrLot(repo, 904, baseSha, headSha, ["src/d.ts"]);
    const storageDir = tmp("rt-bbp193-b2-store-");

    const cfg = makeLocalMergeConfig({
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
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        revalidatePr: async () =>
          makePrSnapshot(904, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });

    await engine.ingestLot({
      projectId: "p1",
      projectName: "Store",
      repo,
      targetBranch: "main",
      lot: {
        id: lot.id,
        taskKey: lot.taskKey,
        headSha: lot.headSha,
        baseSha: lot.baseSha,
        compositeTree: lot.compositeTree,
        ownedPaths: lot.ownedPaths,
        risk: lot.risk,
        bundleDigest: lot.bundleDigest,
        c1Count: 0,
        securityActive: [],
        source: lot.source,
      },
    });

    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
    const st = await engine.getStatus("p1");
    expect(st.trains[0]?.lastNoticeError).toBeTruthy();
    expect(st.trains[0]?.pendingPostMergeNoticesCount).toBe(1);
    expect(st.trains[0]?.statusSummary.toLowerCase()).toContain("aviso por entregar");
  });

  it("C. classifyRequiredStatusOnHead e reutilização usam a conclusão MAIS RECENTE na ponta", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-905", { "src/e.ts": "export const e = 1;\n" });
    const lot = makePrLot(repo, 905, baseSha, headSha, ["src/e.ts"]);

    // 1) SUCCESS antigo + FAILURE recente → failed (NÃO reutiliza; cai em verificar)
    const prSuccessThenFail = makePrSnapshot(905, headSha, [
      { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
      { name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-18T10:05:00Z" },
    ]);
    expect(classifyRequiredStatusOnHead(prSuccessThenFail, "pr-verde")).toBe("failed");

    // 2) FAILURE antigo + SUCCESS recente → green (reutiliza)
    const prFailThenSuccess = makePrSnapshot(905, headSha, [
      { name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-18T10:00:00Z" },
      { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:05:00Z" },
    ]);
    expect(classifyRequiredStatusOnHead(prFailThenSuccess, "pr-verde")).toBe("green");

    // 3) SUCCESS antigo + IN_PROGRESS recente → pending (NÃO reutiliza)
    const prSuccessThenRunning = makePrSnapshot(905, headSha, [
      { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
      { name: "pr-verde", state: "IN_PROGRESS", conclusion: null, startedAt: "2026-12-18T10:05:00Z" },
    ]);
    expect(classifyRequiredStatusOnHead(prSuccessThenRunning, "pr-verde")).toBe("pending");

    const cfgReuse = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      configSource: "worktree",
      integrationStrategy: "local-merge-push",
      verifyCommand: { program: "node", args: ["--version"] },
      prSource: {
        enabled: true,
        label: "pronto",
        requiredStatus: "pr-verde",
        requiredStatusSources: ["app:github-actions"],
        requireUpToDateBranch: true,
        reuseRequiredStatusOnSingleLot: true,
      },
    });

    // Com SUCCESS antigo + FAILURE recente, canReuse cai em verificar (verifyAttempts === 1)
    const resNoReuse = await executeTrainDelivery({
      repo,
      baseSha,
      trainId: "tr-c-noreuse",
      lots: [lot],
      config: cfgReuse,
      deps: {
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        revalidatePr: async () => prSuccessThenFail,
      },
    });
    expect(resNoReuse.verifyAttempts).toBe(1);

    // Com FAILURE antigo + SUCCESS recente, reutiliza (verifyAttempts === 0) e entrega
    const resReuse = await executeTrainDelivery({
      repo,
      baseSha,
      trainId: "tr-c-reuse",
      lots: [lot],
      config: cfgReuse,
      deps: {
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        revalidatePr: async () => prFailThenSuccess,
      },
    });
    expect(resReuse.status).toBe("delivered");
    expect(resReuse.verifyAttempts).toBe(0);
  });

  it("C1. múltiplos checks com o nome exigido falham fechado: empate, sem carimbo, pendente ou ordem do GitHub nunca dão green", () => {
    const headSha = "a".repeat(40);
    const makePr = (statusChecks: OpenPullRequest["statusChecks"]): OpenPullRequest => ({
      number: 910,
      url: "https://example.com/org/repo/pull/910",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: headSha,
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      headRefName: "pr-910",
      isCrossRepository: false,
      authorAssociation: "OWNER",
      authorLogin: "owner",
      labels: ["pronto"],
      statusRollupHeadOid: headSha,
      statusRollupState: "SUCCESS",
      statusChecks,
    });

    // (a) SUCCESS e FAILURE com o mesmo completedAt → empate → NÃO green
    expect(
      classifyRequiredStatusOnHead(
        makePr([
          { name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-18T10:00:00Z" },
          { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
        ]),
        "pr-verde",
      ),
    ).toBe("failed");

    // (b) SUCCESS com carimbo + repetição QUEUED sem carimbo → NÃO green (pending)
    expect(
      classifyRequiredStatusOnHead(
        makePr([
          { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          { name: "pr-verde", state: "QUEUED", conclusion: null },
        ]),
        "pr-verde",
      ),
    ).toBe("pending");

    // (c) SUCCESS com carimbo + FAILURE sem carimbo → NÃO green
    expect(
      classifyRequiredStatusOnHead(
        makePr([
          { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          { name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE" },
        ]),
        "pr-verde",
      ),
    ).toBe("failed");

    // (d) Sem carimbos nenhum: FAILURE seguido de SUCCESS → ordem do GitHub não pode dar green
    expect(
      classifyRequiredStatusOnHead(
        makePr([
          { name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE" },
          { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS" },
        ]),
        "pr-verde",
      ),
    ).toBe("failed");

    // Caso existente: 1 único check SUCCESS (mesmo sem carimbo) → green
    expect(
      classifyRequiredStatusOnHead(
        makePr([{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS" }]),
        "pr-verde",
      ),
    ).toBe("green");

    // Caso existente: todos com carimbo, máximo único é SUCCESS → green
    expect(
      classifyRequiredStatusOnHead(
        makePr([
          { name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-18T09:00:00Z" },
          { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
        ]),
        "pr-verde",
      ),
    ).toBe("green");
  });

  it("C2a. query GraphQL inclui pageInfo em contexts(first: 50) e statusChecksTruncated falha fechado", () => {
    const query = buildOpenPrsGraphQlQuery();
    expect(query).toMatch(/contexts\s*\(\s*first:\s*50\s*\)\s*\{\s*pageInfo\s*\{[\s\S]*hasNextPage[\s\S]*endCursor/);
    const headSha = "c".repeat(40);
    const truncatedPr = {
      number: 911,
      url: "https://example.com/org/repo/pull/911",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: headSha,
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      headRefName: "pr-911",
      isCrossRepository: false,
      authorAssociation: "OWNER",
      authorLogin: "owner",
      labels: ["pronto"],
      statusRollupHeadOid: headSha,
      statusRollupState: "SUCCESS",
      statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" }],
      statusChecksTruncated: true,
    } as OpenPullRequest;
    expect(classifyRequiredStatusOnHead(truncatedPr, "pr-verde")).toBe("failed");
  });

  it("C2c. envio do aviso pós-fusão corre FORA do bloqueio do repositório (não segura a porta)", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-912", { "src/pr-912.ts": "export const p912 = 1;\n" });
    const compositeTree = git(repo, ["rev-parse", `${headSha}^{tree}`]);
    const storageDir = tmp("rt-bbp193-c2c-storage-");

    const cfg = makeLocalMergeConfig({
      postMergeIntegratorNotice: {
        crew: "ecommerce",
        memberAddress: "execucao-integrador@ecommerce",
        projectId: "proj_shop",
      },
    });

    let notifyStarted!: () => void;
    const notifyStartedPromise = new Promise<void>((r) => { notifyStarted = r; });
    let releaseNotify!: () => void;
    const releaseNotifyPromise = new Promise<void>((r) => { releaseNotify = r; });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: async () => ({ version: 1, projects: { proj_shop: cfg } }),
      deps: { execFile: defaultExecFile, gitRunner: defaultGitRunner },
      onPostMergeNotify: async () => {
        notifyStarted();
        await releaseNotifyPromise;
      },
    });

    await engine.ingestLot({
      projectId: "proj_shop",
      projectName: "Shop",
      repo,
      targetBranch: "main",
      lot: {
        id: "pr-912",
        taskKey: "PR-912",
        baseSha,
        headSha,
        bundleDigest: "d".repeat(64),
        ownedPaths: ["src/pr-912.ts"],
        manifestDigest: "f".repeat(64),
        compositeTree,
        passedCount: 1,
        c1Count: 0,
        securityActive: [],
        files: 1,
        lines: 2,
        urgent: true,
      },
    });

    const evalPromise = engine.evaluateRepo({ projectId: "proj_shop", repo, targetBranch: "main", baseSha });
    await notifyStartedPromise;

    // Enquanto onPostMergeNotify está pendente, pauseRepo precisa adquirir o lock do repo e NÃO pode ficar bloqueado
    const pauseResult = await Promise.race([
      engine.pauseRepo("proj_shop", repo, "main").then(() => "acquired"),
      new Promise<string>((r) => setTimeout(() => r("lock-held-timeout"), 400)),
    ]);

    releaseNotify();
    await evalPromise;
    expect(pauseResult).toBe("acquired");
  });

  it("C3d. reinício entre git push para main e saveState reconcilia intenção no arranque e envia o aviso", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-913", { "src/pr-913.ts": "export const p913 = 1;\n" });
    const compositeTree = git(repo, ["rev-parse", `${headSha}^{tree}`]);
    const storageDir = tmp("rt-bbp193-c3d-storage-");

    const cfg = makeLocalMergeConfig({
      postMergeIntegratorNotice: {
        crew: "ecommerce",
        memberAddress: "execucao-integrador@ecommerce",
        projectId: "proj_shop",
      },
    });

    // 1.ª instância: simula morte abrupta exactamente DEPOIS de `git push origin <sha>:refs/heads/main`
    const crashingGitRunner: typeof defaultGitRunner = (cwd, args, opts) => {
      const res = defaultGitRunner(cwd, args, opts);
      if (args[0] === "push" && args.some((a) => a.includes(":refs/heads/main")) && res.status === 0) {
        throw new Error("SIMULATED_SIGKILL_AFTER_PUSH");
      }
      return res;
    };

    const engine1 = createReleaseTrainEngine({
      storageDir,
      getConfig: async () => ({ version: 1, projects: { proj_shop: cfg } }),
      deps: { execFile: defaultExecFile, gitRunner: crashingGitRunner },
      onPostMergeNotify: async () => {
        throw new Error("não devia correr antes do crash");
      },
    });

    await engine1.ingestLot({
      projectId: "proj_shop",
      projectName: "Shop",
      repo,
      targetBranch: "main",
      lot: {
        id: "pr-913",
        taskKey: "PR-913",
        baseSha,
        headSha,
        bundleDigest: "a".repeat(64),
        ownedPaths: ["src/pr-913.ts"],
        manifestDigest: "1".repeat(64),
        compositeTree,
        passedCount: 1,
        c1Count: 0,
        securityActive: [],
        files: 1,
        lines: 2,
        urgent: true,
      },
    });

    await expect(
      engine1.evaluateRepo({ projectId: "proj_shop", repo, targetBranch: "main", baseSha }),
    ).rejects.toThrow("SIMULATED_SIGKILL_AFTER_PUSH");

    // 2.ª instância (pós-reinício) sobre o mesmo storageDir:
    // o PR já fechou no GitHub após o push (removido da fila) e NÃO pode haver novo push;
    // a reconciliação da intenção gravada antes do push tem de enviar o aviso na mesma.
    const deliveredEvents: string[] = [];
    let pushCallsOnRestart = 0;
    const noPushGitRunner: typeof defaultGitRunner = (cwd, args, opts) => {
      if (args[0] === "push") {
        pushCallsOnRestart += 1;
        throw new Error("UNEXPECTED_SECOND_PUSH_ON_RESTART");
      }
      return defaultGitRunner(cwd, args, opts);
    };
    const engine2 = createReleaseTrainEngine({
      storageDir,
      getConfig: async () => ({ version: 1, projects: { proj_shop: cfg } }),
      deps: { execFile: defaultExecFile, gitRunner: noPushGitRunner },
      onPostMergeNotify: async (ev) => {
        deliveredEvents.push(ev.eventKey);
      },
    });

    await engine2.excludeLot("proj_shop", "pr-913", repo, "main");
    await engine2.evaluateRepo({ projectId: "proj_shop", repo, targetBranch: "main" });
    expect(pushCallsOnRestart).toBe(0);
    expect(deliveredEvents).toHaveLength(1);
    const statusAfter = await engine2.getStatus("proj_shop");
    expect(statusAfter.trains[0]?.pendingPostMergeNoticesCount).toBe(0);
    expect(statusAfter.trains[0]?.lastNoticeError).toBeNull();
  });

  it("C2a-2. defaultFetchOpenPrsGraphQl pagina 51+ contextos e lê o pr-verde mais recente na 2.ª página (e falha fechado se truncado)", async () => {
    const headSha = "e".repeat(40);
    const page1Nodes = Array.from({ length: 50 }, (_, idx) =>
      idx === 0
        ? {
            __typename: "CheckRun",
            name: "pr-verde",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            completedAt: "2026-12-18T09:00:00Z",
          }
        : {
            __typename: "CheckRun",
            name: `other-check-${idx}`,
            status: "COMPLETED",
            conclusion: "SUCCESS",
            completedAt: "2026-12-18T09:00:00Z",
          },
    );
    const page2Nodes = [
      {
        __typename: "CheckRun",
        name: "pr-verde",
        status: "COMPLETED",
        conclusion: "FAILURE",
        completedAt: "2026-12-18T10:05:00Z",
      },
    ];

    let ghCalls = 0;
    const fakeGitRunner: typeof defaultGitRunner = () => ({
      status: 0,
      stdout: "https://github.com/acme/store.git\n",
      stderr: "",
    });
    const res = await defaultFetchOpenPrsGraphQl({
      repo: "/tmp/fake-repo",
      targetBranch: "main",
      label: "pronto",
      timeoutMs: 5_000,
      gitRunner: fakeGitRunner,
      runGh: async (args) => {
        ghCalls += 1;
        if (ghCalls === 1) {
          return JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 920,
                      title: "PR 920",
                      url: "https://github.com/acme/store/pull/920",
                      state: "OPEN",
                      isDraft: false,
                      mergeable: "MERGEABLE",
                      headRefOid: headSha,
                      baseRefOid: "b".repeat(40),
                      baseRefName: "main",
                      headRefName: "pr-920",
                      isCrossRepository: false,
                      authorAssociation: "OWNER",
                      author: { login: "owner" },
                      labels: { nodes: [{ name: "pronto" }] },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              oid: headSha,
                              statusCheckRollup: {
                                state: "FAILURE",
                                contexts: {
                                  pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
                                  nodes: page1Nodes,
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        expect(args).toContain("after=cursor-page-2");
        return JSON.stringify({
          data: {
            repository: {
              object: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: page2Nodes,
                  },
                },
              },
            },
          },
        });
      },
    });

    expect(ghCalls).toBe(2);
    expect(res.prs).toHaveLength(1);
    expect(res.prs[0]!.statusChecks).toHaveLength(51);
    expect(res.prs[0]!.statusChecksTruncated).toBeUndefined();
    expect(classifyRequiredStatusOnHead(res.prs[0]!, "pr-verde")).toBe("failed");

    // Se exceder maxContextPages (hasNextPage continua true), marca statusChecksTruncated e falha fechado
    const truncatedRes = await defaultFetchOpenPrsGraphQl({
      repo: "/tmp/fake-repo",
      targetBranch: "main",
      label: "pronto",
      timeoutMs: 5_000,
      maxContextPages: 1,
      gitRunner: fakeGitRunner,
      runGh: async () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    number: 921,
                    title: "PR 921",
                    url: "https://github.com/acme/store/pull/921",
                    state: "OPEN",
                    isDraft: false,
                    mergeable: "MERGEABLE",
                    headRefOid: headSha,
                    baseRefOid: "b".repeat(40),
                    baseRefName: "main",
                    headRefName: "pr-921",
                    isCrossRepository: false,
                    authorAssociation: "OWNER",
                    author: { login: "owner" },
                    labels: { nodes: [{ name: "pronto" }] },
                    commits: {
                      nodes: [
                        {
                          commit: {
                            oid: headSha,
                            statusCheckRollup: {
                              state: "SUCCESS",
                              contexts: {
                                pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
                                nodes: page1Nodes,
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        }),
    });
    expect(truncatedRes.prs[0]!.statusChecksTruncated).toBe(true);
    expect(classifyRequiredStatusOnHead(truncatedRes.prs[0]!, "pr-verde")).toBe("failed");
  });

  it("C2b. resolvedor (crew ps --project) resolve integrador do domínio dinamicamente e createValidatedSendCrew valida JSON de resposta, sem bb real", async () => {
    const fixtureDir = tmp("bbp193-c2b-");
    const runtimeConfigPath = join(fixtureDir, "harness-runtime-config.json");
    const codeProjectId = "code-project-synth";
    const liveProjectId = "integrator-project-synth";
    const liveMemberAddress = "execucao-integrador@ecommerce";
    const liveCrew = "ecommerce";
    const manifestPath = join(fixtureDir, "manifest-sim.json");
    writeFileSync(
      runtimeConfigPath,
      JSON.stringify({
        projectDomainMap: { [codeProjectId]: "ecommerce" },
        integratorsByDomain: {
          ecommerce: { integratorProjectId: liveProjectId, memberAddress: liveMemberAddress },
        },
      }),
    );

    const psStdout = JSON.stringify([
      {
        name: liveCrew,
        status: "running",
        members: [
          {
            key: "execucao-integrador",
            address: liveMemberAddress,
            thread: "present",
            threadId: "thr_synth_c2b",
            shift: 1,
            status: "idle",
          },
        ],
      },
    ]);
    const expectedSendArgs = (trainId: string) => [
      "crew",
      "send",
      liveMemberAddress,
      `Fusão concluída no comboio ${trainId} [mergeKey: ${trainId}; compositeSha: n/a] (manifesto: ${manifestPath}). Avançar publicação/verificação segundo o mandato do domínio (idempotente se repetido).`,
      "--crew",
      liveCrew,
      "--subject",
      `Porta de fusão: ${trainId}`,
      "--project",
      liveProjectId,
      "--json",
    ];
    const expectedPsArgs = ["crew", "ps", liveCrew, "--project", liveProjectId, "--json"];
    let currentTrainId = "";
    const makeRunBb = (calls: string[][], sendResponse: { status: number; stdout: string; stderr: string }) =>
      async (args: readonly string[]) => {
        calls.push([...args]);
        if (args[0] === "crew" && args[1] === "ps") {
          expect([...args]).toEqual(expectedPsArgs);
          return { status: 0, stdout: psStdout, stderr: "" };
        }
        if (args[0] === "crew" && args[1] === "send") {
          expect([...args]).toEqual(expectedSendArgs(currentTrainId));
          return sendResponse;
        }
        throw new Error(`chamada bb inesperada: ${args.join(" ")}`);
      };

    // Resolução directa (projecto de código mapeado → projecto do integrador)
    const resolveCalls: string[][] = [];
    const resolved = await resolveIntegratorCrewTarget({
      crew: liveCrew,
      memberAddress: liveMemberAddress,
      projectId: codeProjectId,
      runBb: makeRunBb(resolveCalls, { status: 0, stdout: "{}", stderr: "" }),
      runtimeConfigPath,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error("resolução falhou");
    expect(resolved.projectId).toBe(liveProjectId);
    expect(resolved.crew).toBe(liveCrew);
    expect(resolved.memberAddress).toBe(liveMemberAddress);
    expect(resolved.threadId).toBe("thr_synth_c2b");
    expect(resolveCalls).toEqual([expectedPsArgs]);

    // Envio válido simulado
    currentTrainId = "tr-c2b-sim";
    const okCalls: string[][] = [];
    const sendOk = await createValidatedSendCrew({
      runBb: makeRunBb(okCalls, {
        status: 0,
        stdout: JSON.stringify({ ok: true, messageId: "msg_sim_920" }),
        stderr: "",
      }),
      runtimeConfigPath,
    })({
      crew: liveCrew,
      memberAddress: liveMemberAddress,
      projectId: codeProjectId,
      manifestPath,
      trainId: "tr-c2b-sim",
    });
    expect(sendOk).toEqual({ ok: true, messageId: "msg_sim_920" });
    expect(okCalls).toHaveLength(2);
    expect(okCalls[0]).toEqual(expectedPsArgs);
    expect(okCalls[1]).toEqual(expectedSendArgs("tr-c2b-sim"));

    // rc=0 com JSON inválido → falha fechado
    currentTrainId = "tr-c2b-bad";
    const badCalls: string[][] = [];
    const badRes = await createValidatedSendCrew({
      runBb: makeRunBb(badCalls, { status: 0, stdout: "not-json", stderr: "" }),
      runtimeConfigPath,
    })({
      crew: liveCrew,
      memberAddress: liveMemberAddress,
      projectId: codeProjectId,
      manifestPath,
      trainId: "tr-c2b-bad",
    });
    expect(badRes.ok).toBe(false);
    expect(badCalls).toHaveLength(2);
    expect(badCalls[1]).toEqual(expectedSendArgs("tr-c2b-bad"));

    // rc=0 com ok:false → falha fechado
    currentTrainId = "tr-c2b-notok";
    const notOkCalls: string[][] = [];
    const notOkRes = await createValidatedSendCrew({
      runBb: makeRunBb(notOkCalls, {
        status: 0,
        stdout: JSON.stringify({ ok: false, error: { message: "recusado" } }),
        stderr: "",
      }),
      runtimeConfigPath,
    })({
      crew: liveCrew,
      memberAddress: liveMemberAddress,
      projectId: codeProjectId,
      manifestPath,
      trainId: "tr-c2b-notok",
    });
    expect(notOkRes).toEqual({ ok: false, error: "recusado" });
    expect(notOkCalls).toHaveLength(2);
    expect(notOkCalls[1]).toEqual(expectedSendArgs("tr-c2b-notok"));

    // Se a crew não existir no projecto, falha fechado (nunca envia)
    let sendCalledWhenMissing = false;
    const sendCrewMissing = createValidatedSendCrew({
      runBb: async (args) => {
        if (args[0] === "crew" && args[1] === "ps") {
          return { status: 0, stdout: "[]", stderr: "" };
        }
        sendCalledWhenMissing = true;
        return { status: 0, stdout: JSON.stringify({ ok: true, messageId: "never" }), stderr: "" };
      },
      runtimeConfigPath,
    });
    const missingRes = await sendCrewMissing({
      crew: "inexistente",
      memberAddress: "execucao-integrador@inexistente",
      projectId: "missing-project",
      manifestPath,
      trainId: "tr-c2b-missing",
    });
    expect(missingRes.ok).toBe(false);
    expect(sendCalledWhenMissing).toBe(false);
  });
  it("BBP-204: em propose corre as 3 guardas de pré-fusão sem fundir nem fazer push e persiste lastGuardResults no status", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-950", { "src/p.ts": "export const p = 1;\n" });
    const lot = makePrLot(repo, 950, baseSha, headSha, ["src/p.ts"]);
    const storageDir = tmp("rt-bbp204-store-");
    const switchDir = tmp("rt-bbp204-switch-");
    const switchPath = join(switchDir, "integracao-automatica");
    writeFileSync(switchPath, "on\n", "utf8");
    const cfg = makeLocalMergeConfig({
      mode: "propose",
      autoIntegrationSwitchPath: switchPath,
      excludeMigrationPaths: ["drizzle/migrations/**"],
      preMergeCommand: { program: "/bin/true", args: [] },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const proposals: AttentionProposalEvent[] = [];
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      attentionSink: { publish: (ev) => void proposals.push(ev), dismiss() {} },
      deps: {
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        revalidatePr: async () =>
          makePrSnapshot(950, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });
    await engine.ingestLot({
      projectId: "p1",
      projectName: "Store",
      repo,
      targetBranch: "main",
      lot: {
        id: lot.id,
        taskKey: lot.taskKey,
        headSha: lot.headSha,
        baseSha: lot.baseSha,
        compositeTree: lot.compositeTree,
        ownedPaths: lot.ownedPaths,
        risk: lot.risk,
        bundleDigest: lot.bundleDigest,
        c1Count: 0,
        securityActive: [],
        source: lot.source,
      },
    });
    const remoteBefore = git(remote, ["rev-parse", "refs/heads/main"]);
    const res = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
    expect(res.action).toBe("proposed");
    expect(proposals.length).toBe(1);
    expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(remoteBefore);
    const st = await engine.getStatus("p1");
    const guards = st.trains[0]?.guards ?? [];
    for (const id of ["pre-merge-command", "auto-integration-switch", "migration-exclusion"]) {
      const g = guards.find((x: { id: string }) => x.id === id);
      expect(g?.status, id).toBe("ok");
      expect(g?.ok, id).toBe(true);
      expect(g?.lastRunAtMs, id).toBeGreaterThan(0);
    }
  });

  it("BBP-204: em propose, guarda falhada (interruptor off) regista a falha real, não funde e não destrói a fila", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-951", { "src/q.ts": "export const q = 1;\n" });
    const lot = makePrLot(repo, 951, baseSha, headSha, ["src/q.ts"]);
    const storageDir = tmp("rt-bbp204b-store-");
    const switchDir = tmp("rt-bbp204b-switch-");
    const switchPath = join(switchDir, "integracao-automatica");
    writeFileSync(switchPath, "off\n", "utf8");
    const cfg = makeLocalMergeConfig({ mode: "propose", autoIntegrationSwitchPath: switchPath });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      deps: {
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        revalidatePr: async () =>
          makePrSnapshot(951, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });
    await engine.ingestLot({
      projectId: "p1",
      projectName: "Store",
      repo,
      targetBranch: "main",
      lot: {
        id: lot.id,
        taskKey: lot.taskKey,
        headSha: lot.headSha,
        baseSha: lot.baseSha,
        compositeTree: lot.compositeTree,
        ownedPaths: lot.ownedPaths,
        risk: lot.risk,
        bundleDigest: lot.bundleDigest,
        c1Count: 0,
        securityActive: [],
        source: lot.source,
      },
    });
    const remoteBefore = git(remote, ["rev-parse", "refs/heads/main"]);
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
    expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(remoteBefore);
    const st = await engine.getStatus("p1");
    const g = (st.trains[0]?.guards ?? []).find((x: { id: string }) => x.id === "auto-integration-switch");
    expect(g?.status).toBe("failed");
    expect(g?.ok).toBe(false);
    expect(st.trains[0]?.pendingLotsCount ?? st.trains[0]?.pendingLots?.length ?? 1).toBeGreaterThan(0);
  });
  it("BBP-204: em propose, acrescentar uma guarda à configuração após um ensaio verde força novo ensaio das guardas", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const headSha = commitOnBranch(repo, baseSha, "pr-952", { "src/r.ts": "export const r = 1;\n" });
    const lot = makePrLot(repo, 952, baseSha, headSha, ["src/r.ts"]);
    const storageDir = tmp("rt-bbp204c-store-");
    const switchDir = tmp("rt-bbp204c-switch-");
    const switchPath = join(switchDir, "integracao-automatica");
    writeFileSync(switchPath, "on\n", "utf8");
    const markerPath = join(switchDir, "pre-merge-ran");
    let cfg = makeLocalMergeConfig({ mode: "propose", autoIntegrationSwitchPath: switchPath });
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => ({ version: 1, configRevision: 1, projects: { p1: cfg } }) as ReleaseTrainStore,
      attentionSink: { publish: () => {}, dismiss() {} },
      deps: {
        execFile: defaultExecFile,
        gitRunner: defaultGitRunner,
        revalidatePr: async () =>
          makePrSnapshot(952, headSha, [
            { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:00:00Z" },
          ]),
      },
    });
    await engine.ingestLot({
      projectId: "p1",
      projectName: "Store",
      repo,
      targetBranch: "main",
      lot: {
        id: lot.id,
        taskKey: lot.taskKey,
        headSha: lot.headSha,
        baseSha: lot.baseSha,
        compositeTree: lot.compositeTree,
        ownedPaths: lot.ownedPaths,
        risk: lot.risk,
        bundleDigest: lot.bundleDigest,
        c1Count: 0,
        securityActive: [],
        source: lot.source,
      },
    });
    const first = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
    expect(first.action).toBe("proposed");
    expect(existsSync(markerPath)).toBe(false);
    // Acrescenta guardas (comando de pré-fusão + exclusão de migrações) após o ensaio verde.
    cfg = {
      ...cfg,
      excludeMigrationPaths: ["drizzle/migrations/**"],
      preMergeCommand: { program: "/usr/bin/touch", args: [markerPath] },
    };
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
    expect(existsSync(markerPath)).toBe(true);
    const st = await engine.getStatus("p1");
    const guards = st.trains[0]?.guards ?? [];
    for (const id of ["pre-merge-command", "auto-integration-switch", "migration-exclusion"]) {
      expect(guards.find((x: { id: string }) => x.id === id)?.status, id).toBe("ok");
    }
  });
});
