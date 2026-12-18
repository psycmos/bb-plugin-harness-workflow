import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBurstLotPrBody,
  buildBurstLotPrTitle,
  buildTrainPrBody,
  buildTrainPrTitle,
  defaultEnsurePullRequest,
  defaultExecFile,
  executeTrainDelivery,
  type TrainLotInput,
} from "../src/release-train/executors.ts";
import { buildTrainMergeCommitMessage, defaultGitRunner } from "../src/release-train/git-ops.ts";
import { buildPrFeedbackCommentBody } from "../src/release-train/pr-source.ts";
import {
  createReleaseTrainEngine,
  type ReleaseTrainStore,
} from "../src/release-train/queue.ts";
import {
  isSafeCommandArg,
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
  const remote = tmp("rt-bbp193-remote-");
  git(remote, ["init", "--bare", "--initial-branch=main"]);
  const repo = tmp("rt-bbp193-repo-");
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

function createPrBranchCommit(
  repo: string,
  baseSha: string,
  branch: string,
  files: Record<string, string>,
): string {
  git(repo, ["checkout", "-B", branch, baseSha]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    const dir = abs.slice(0, abs.lastIndexOf("/"));
    if (dir !== repo) {
      execFileSync("mkdir", ["-p", dir]);
    }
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
  headRefName = "ld/eco1964b-quatro-suites",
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
    bundleDigest: `sha256:bbp193-${prNumber}`,
    source: {
      kind: "github-pr",
      prNumber,
      prUrl: `https://github.com/acme/store/pull/${prNumber}`,
      prAuthor: "dev-user",
      headRefName,
    },
  };
}

function createFakeGhBin(options: {
  logFile: string;
  failCreateCountFile?: string;
  prNumber?: number;
  prUrl?: string;
}): string {
  const binDir = tmp("rt-bbp193-ghbin-");
  const ghPath = join(binDir, "gh");
  const prNumber = options.prNumber ?? 9001;
  const prUrl = options.prUrl ?? `https://github.com/acme/store/pull/${prNumber}`;
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(options.logFile)};
const failFile = ${JSON.stringify(options.failCreateCountFile ?? "")};
const entry = { args };
const bodyFileIdx = args.indexOf("--body-file");
if (bodyFileIdx >= 0 && args[bodyFileIdx + 1]) {
  const bf = args[bodyFileIdx + 1];
  entry.bodyFile = bf;
  entry.bodyFileMode = fs.statSync(bf).mode & 0o777;
  entry.bodyFileContent = fs.readFileSync(bf, "utf8");
}
fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");

if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write("[]");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  if (failFile && fs.existsSync(failFile)) {
    const remaining = Number(fs.readFileSync(failFile, "utf8").trim() || "0");
    if (remaining > 0) {
      fs.writeFileSync(failFile, String(remaining - 1), "utf8");
      process.stderr.write("simulated gh pr create transient failure\\n");
      process.exit(1);
    }
  }
  process.stdout.write(${JSON.stringify(prUrl)} + "\\n");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "edit") {
  process.stdout.write(${JSON.stringify(prUrl)} + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected gh command: " + args.join(" ") + "\\n");
process.exit(2);
`;
  writeFileSync(ghPath, script, { encoding: "utf8", mode: 0o755 });
  chmodSync(ghPath, 0o755);
  return binDir;
}

function makeOpenPrSnapshot(prNumber: number, headSha: string) {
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
    headRefName: "ld/eco1964b-quatro-suites",
    headRefOid: headSha,
    statusRollupHeadOid: headSha,
    mergeable: "MERGEABLE",
    labels: ["pronto"],
    statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS" }],
  };
}

function makeStreamingConfig(overrides: Record<string, unknown> = {}): ReleaseTrainRepoConfig {
  return ReleaseTrainRepoConfigSchema.parse({
    mode: "auto",
    integrationStrategy: "streaming-train-pr",
    verifyCommand: { program: "node", args: ["--version"] },
    prSource: {
      enabled: true,
      label: "pronto",
      requiredStatus: "pr-verde",
      requireUpToDateBranch: true,
      reuseRequiredStatusOnSingleLot: true,
    },
    ...overrides,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("BBP-193 · guarda de argumentos em gh pr create, retoma idempotente e caminho streaming-train-pr", () => {
  it("1. guarda SHELL_METACHAR_RE continua estrita e streaming-train-pr passa por defaultExecFile sem ser recusado", async () => {
    // A guarda NÃO pode ser relaxada
    for (const bad of [";", "|", "&", "`", "$", ">", "<", "\r", "\n", "\0", "$(id)"]) {
      expect(isSafeCommandArg(`prefix ${bad} suffix`)).toBe(false);
    }

    const { repo, baseSha } = createRepoWithRemote();
    const headSha = createPrBranchCommit(repo, baseSha, "ld/eco1964b-quatro-suites", {
      "tests/sample.test.ts": "export const ok = true;\n",
    });
    const lot = makePrLot(repo, 2741, baseSha, headSha, ["tests/sample.test.ts"]);
    const logFile = join(tmp("rt-bbp193-log-"), "gh.jsonl");
    const ghBin = createFakeGhBin({ logFile, prNumber: 2742 });

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${ghBin}:${origPath}`;
    try {
      const cfg = makeStreamingConfig();
      const res = await executeTrainDelivery({
        repo,
        baseSha,
        trainId: "tr-fccde68ecc20",
        lots: [lot],
        config: cfg,
        deps: {
          execFile: defaultExecFile,
          gitRunner: defaultGitRunner,
          revalidatePr: async () => makeOpenPrSnapshot(2741, headSha),
        },
      });

      expect(res.status).toBe("pending-pr");
      expect(res.verifyAttempts).toBe(0);
      expect(res.error).toBeUndefined();
      expect(res.pullRequests?.[0]?.prNumber).toBe(2742);
      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[] });
      const createCall = calls.find((c) => c.args[0] === "pr" && c.args[1] === "create");
      expect(createCall).toBeTruthy();
      for (const arg of createCall!.args) {
        expect(isSafeCommandArg(arg)).toBe(true);
      }
    } finally {
      process.env.PATH = origPath;
    }
  });

  it("2. nova tentativa após falha em gh pr create é idempotente e não embate em non-fast-forward no ramo train/* no remoto", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = createPrBranchCommit(repo, baseSha, "ld/eco1964b-quatro-suites", {
      "tests/retry.test.ts": "export const retry = 1;\n",
    });
    const lot = makePrLot(repo, 2741, baseSha, headSha, ["tests/retry.test.ts"]);
    const logDir = tmp("rt-bbp193-retry-");
    const logFile = join(logDir, "gh.jsonl");
    const failCountFile = join(logDir, "fail-count.txt");
    writeFileSync(failCountFile, "1", "utf8");
    const ghBin = createFakeGhBin({ logFile, failCreateCountFile: failCountFile, prNumber: 2743 });

    // Simular também o caso de ramo train/* órfão já existente no remoto (ex.: falha anterior/crash)
    const staleTrainSha = createPrBranchCommit(repo, baseSha, "stale-orphan", {
      "tests/stale.test.ts": "export const stale = true;\n",
    });
    git(repo, ["push", "origin", `${staleTrainSha}:refs/heads/train/tr-fccde68ecc20`]);
    const mainBefore = git(remote, ["rev-parse", "refs/heads/main"]);

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${ghBin}:${origPath}`;
    try {
      const cfg = makeStreamingConfig();
      const revalidatePr = async () => makeOpenPrSnapshot(2741, headSha);

      // Tentativa 1: falha simulada no gh pr create (com ramo órfão no remoto → usa sufixo -r2 sem push forçado e limpa -r2 ao falhar)
      const attempt1 = await executeTrainDelivery({
        repo,
        baseSha,
        trainId: "tr-fccde68ecc20",
        lots: [lot],
        config: cfg,
        deps: {
          execFile: defaultExecFile,
          gitRunner: defaultGitRunner,
          revalidatePr,
        },
      });
      expect(attempt1.status).toBe("failed");
      expect(attempt1.error).toContain("gh pr create failed");
      expect(attempt1.error).not.toContain("non-fast-forward");
      expect(attempt1.staleTrainRefs).toEqual(["refs/heads/train/tr-fccde68ecc20"]);
      // O ramo antigo no remoto fica intacto (nunca reescrito) e o -r2 criado nesta tentativa foi limpo
      expect(git(remote, ["rev-parse", "refs/heads/train/tr-fccde68ecc20"])).toBe(staleTrainSha);
      const refsAfter1 = git(remote, ["for-each-ref", "--format=%(refname)", "refs/heads/train/"]);
      expect(refsAfter1).toBe("refs/heads/train/tr-fccde68ecc20");

      // Tentativa 2: passa sem push forçado usando train/tr-fccde68ecc20-r2 e deixa o ramo antigo intacto
      const attempt2 = await executeTrainDelivery({
        repo,
        baseSha,
        trainId: "tr-fccde68ecc20",
        lots: [lot],
        config: cfg,
        deps: {
          execFile: defaultExecFile,
          gitRunner: defaultGitRunner,
          revalidatePr,
        },
      });
      expect(attempt2.status).toBe("pending-pr");
      expect(attempt2.error).toBeUndefined();
      expect(attempt2.pullRequests?.[0]?.prNumber).toBe(2743);
      expect(attempt2.trainRef).toBe("refs/heads/train/tr-fccde68ecc20-r2");
      expect(attempt2.pullRequests?.[0]?.headBranch).toBe("train/tr-fccde68ecc20-r2");
      expect(attempt2.staleTrainRefs).toEqual(["refs/heads/train/tr-fccde68ecc20"]);

      // A main e o ramo antigo no remoto não foram tocados nem reescritos
      expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(mainBefore);
      expect(git(remote, ["rev-parse", "refs/heads/train/tr-fccde68ecc20"])).toBe(staleTrainSha);
      // O novo ramo train/*-r2 no remoto aponta para o compositeSha da tentativa 2
      expect(git(remote, ["rev-parse", "refs/heads/train/tr-fccde68ecc20-r2"])).toBe(attempt2.compositeSha);
    } finally {
      process.env.PATH = origPath;
    }
  });

  it("2b. falha em gh pr create sem PR aberto limpa o ramo train/* efémero no remoto", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = createPrBranchCommit(repo, baseSha, "ld/eco1964b-quatro-suites", {
      "tests/cleanup.test.ts": "export const cleanup = 1;\n",
    });
    const lot = makePrLot(repo, 2745, baseSha, headSha, ["tests/cleanup.test.ts"]);
    const logDir = tmp("rt-bbp193-clean-");
    const logFile = join(logDir, "gh.jsonl");
    const failCountFile = join(logDir, "fail-count.txt");
    writeFileSync(failCountFile, "5", "utf8");
    const ghBin = createFakeGhBin({ logFile, failCreateCountFile: failCountFile, prNumber: 2746 });

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${ghBin}:${origPath}`;
    try {
      const cfg = makeStreamingConfig();
      const res = await executeTrainDelivery({
        repo,
        baseSha,
        trainId: "tr-clean0000001",
        lots: [lot],
        config: cfg,
        deps: {
          execFile: defaultExecFile,
          gitRunner: defaultGitRunner,
          revalidatePr: async () => makeOpenPrSnapshot(2745, headSha),
        },
      });
      expect(res.status).toBe("failed");
      expect(res.error).toContain("gh pr create failed");
      const remoteRefs = git(remote, ["for-each-ref", "--format=%(refname)", "refs/heads/train/"]);
      expect(remoteRefs).toBe("");
    } finally {
      process.env.PATH = origPath;
    }
  });

  it("4. inventário: todos os textos fixos/modelos que o plugin passa a gh/git passam por isSafeCommandArg", () => {
    const realisticLots = [
      { id: "pr-2741", taskKey: "PR-2741" },
      { id: "pr-2742", taskKey: "ECO-1964" },
    ];
    const texts: Array<{ label: string; value: string }> = [
      { label: "streaming-train-pr title", value: buildTrainPrTitle("tr-fccde68ecc20", realisticLots.length) },
      { label: "streaming-train-pr body", value: buildTrainPrBody("tr-fccde68ecc20", "main", realisticLots) },
      { label: "streaming-train-burst-prs title", value: buildBurstLotPrTitle("tr-fccde68ecc20", realisticLots[0]!) },
      { label: "streaming-train-burst-prs body", value: buildBurstLotPrBody("main", realisticLots[0]!) },
      { label: "confirmPendingDelivery title/body", value: "Release train tr-fccde68ecc20" },
      {
        label: "eviction comment (removeLabel=true)",
        value: buildPrFeedbackCommentBody({
          prNumber: 2741,
          headSha: "c53e8ed58e50fc16a21b334b0bab32c5c2ebcadb",
          reason: "bisect-culprit",
          detail: "falhou `vitest`; ver log\nsegunda linha | $HOME > /dev/null",
          removeLabel: true,
        }),
      },
      {
        label: "warning comment (removeLabel=false)",
        value: buildPrFeedbackCommentBody({
          prNumber: 2741,
          headSha: "c53e8ed58e50fc16a21b334b0bab32c5c2ebcadb",
          reason: "update-branch-conflict",
          detail: "conflito em ld/eco1964b-quatro-suites; rebases proibidos",
          removeLabel: false,
        }),
      },
      {
        label: "git merge commit message",
        value: buildTrainMergeCommitMessage("tr-fccde68ecc20", "PR-2741", "sha256:abc123;def"),
      },
    ];

    for (const item of texts) {
      expect(isSafeCommandArg(item.value), `${item.label} falhou isSafeCommandArg: ${item.value}`).toBe(true);
    }
  });

  it("5. corpo multi-linha em defaultEnsurePullRequest usa --body-file 0600 e apaga o ficheiro temporário em finally", async () => {
    const { repo } = createRepoWithRemote();
    const logDir = tmp("rt-bbp193-bf-");
    const logFile = join(logDir, "gh.jsonl");
    const failCountFile = join(logDir, "fail-count.txt");
    writeFileSync(failCountFile, "1", "utf8");
    const ghBin = createFakeGhBin({ logFile, failCreateCountFile: failCountFile, prNumber: 2749 });

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${ghBin}:${origPath}`;
    try {
      const multilineBody = "Linha 1 com ; ponto e vírgula\n\nLinha 2 com `crases` e $var";

      // Caso A: falha em gh pr create — ainda assim tem de apagar o ficheiro temporário em finally
      const failRes = await defaultEnsurePullRequest(
        {
          repo,
          remote: "origin",
          baseBranch: "main",
          headBranch: "train/tr-bf01",
          trainId: "tr-bf01",
          strategy: "streaming-train-pr",
          lotIds: ["pr-2741"],
          title: buildTrainPrTitle("tr-bf01", 1),
          body: multilineBody,
        },
        defaultExecFile,
      );
      expect(failRes.ok).toBe(false);

      // Caso B: sucesso em gh pr create — passa por --body-file com modo 0600 e apaga em finally
      const okRes = await defaultEnsurePullRequest(
        {
          repo,
          remote: "origin",
          baseBranch: "main",
          headBranch: "train/tr-bf01",
          trainId: "tr-bf01",
          strategy: "streaming-train-pr",
          lotIds: ["pr-2741"],
          title: buildTrainPrTitle("tr-bf01", 1),
          body: multilineBody,
        },
        defaultExecFile,
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.prNumber).toBe(2749);

      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; bodyFile?: string; bodyFileMode?: number; bodyFileContent?: string });
      const createCalls = calls.filter((c) => c.args[0] === "pr" && c.args[1] === "create");
      expect(createCalls.length).toBe(2);
      for (const call of createCalls) {
        expect(call.args).toContain("--body-file");
        expect(call.args).not.toContain("--body");
        expect(call.bodyFileMode).toBe(0o600);
        expect(call.bodyFileContent).toBe(multilineBody);
        expect(existsSync(call.bodyFile!)).toBe(false);
      }
    } finally {
      process.env.PATH = origPath;
    }
  });

  it("3. E2E streaming-train-pr com gh simulado e reutilização do check: prova que não funde sozinho, guardas ficam pending e PR original aguarda merge externo", async () => {
    const { repo, remote, baseSha } = createRepoWithRemote();
    const headSha = createPrBranchCommit(repo, baseSha, "ld/eco1964b-quatro-suites", {
      "tests/e2e.test.ts": "export const e2e = true;\n",
    });
    const lot = makePrLot(repo, 2741, baseSha, headSha, ["tests/e2e.test.ts"]);
    const storageDir = tmp("rt-bbp193-e2e-store-");
    const logFile = join(tmp("rt-bbp193-e2e-log-"), "gh.jsonl");
    const ghBin = createFakeGhBin({ logFile, prNumber: 2744 });
    const switchFile = join(tmp("rt-bbp193-switch-"), "integracao-automatica");
    writeFileSync(switchFile, "on\n", "utf8");

    const pmDir = tmp("rt-bbp193-pm-");
    const preMergeMarker = join(pmDir, "ran.txt");
    const preMergeScript = join(pmDir, "pre-merge.mjs");
    writeFileSync(
      preMergeScript,
      `#!/usr/bin/env node\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(preMergeMarker)}, "ran");\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(preMergeScript, 0o755);
    const cfg = makeStreamingConfig({
      configSource: "worktree",
      autoIntegrationSwitchPath: switchFile,
      excludeMigrationPaths: ["drizzle/migrations/**"],
      preMergeCommand: {
        program: preMergeScript,
        args: [],
      },
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 18, projects: { p1: cfg } };

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${ghBin}:${origPath}`;
    try {
      const engine = createReleaseTrainEngine({
        storageDir,
        getConfig: () => store,
        deps: {
          execFile: defaultExecFile,
          gitRunner: defaultGitRunner,
          revalidatePr: async () => makeOpenPrSnapshot(2741, headSha),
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

      const evalRes = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0, baseSha });
      expect(evalRes.action).toBe("executed");
      expect(evalRes.delivery?.status).toBe("pending-pr");
      expect(evalRes.delivery?.verifyAttempts).toBe(0);
      expect(evalRes.delivery?.pullRequests?.[0]?.prNumber).toBe(2744);

      // Em streaming-train-pr, o plugin NÃO correu preMergeCommand nem chamou gh pr merge
      expect(existsSync(preMergeMarker)).toBe(false);
      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[] });
      expect(calls.some((c) => c.args[0] === "pr" && c.args[1] === "merge")).toBe(false);

      // As 3 guardas ficam pending e o PR original permanece na fila (pendingLots) até merge externo
      const status = await engine.getStatus("p1");
      const train = status.trains[0]!;
      expect(train.state).toBe("verifying");
      expect(train.collected).toBe(1);
      expect(train.lots[0]?.id).toBe("pr-2741");
      for (const guardId of ["pre-merge-command", "auto-integration-switch", "migration-exclusion"]) {
        const g = train.guards.find((x) => x.id === guardId);
        expect(g?.status).toBe("pending");
        expect(g?.ok).toBe(false);
      }

      // A main no remoto ainda não avançou (ninguém fundiu o PR do comboio)
      expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(baseSha);
      expect(status.metrics.lotsDelivered).toBe(0);

      // Só quando um actor externo funde o PR do comboio em main (merge-commit) é que confirmPendingDelivery fecha o lote
      const trainSha = evalRes.delivery!.compositeSha!;
      git(repo, ["push", "origin", `${trainSha}:refs/heads/main`]);
      const confirmed = await engine.confirmPendingDelivery({ projectId: "p1", repo, mergedSha: trainSha });
      expect(confirmed.confirmed).toBe(true);
      expect(confirmed.deliveredLotIds).toEqual(["pr-2741"]);
      const statusAfter = await engine.getStatus("p1");
      expect(statusAfter.trains[0]?.collected).toBe(0);
      expect(statusAfter.metrics.lotsDelivered).toBe(1);
    } finally {
      process.env.PATH = origPath;
    }
  });
});
