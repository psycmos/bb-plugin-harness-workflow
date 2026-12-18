// HAR-642 · expulsão explicada com log completo + rotação, ambiente do comando (pathPrepend/commandEnv),
// tempo limite explícito e dispensa opcional de repetição em 1 lote com prova por SHA de árvore e revalidação pré-push.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  const root = tmp("rt-h642-");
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

function baseConfig(overrides: Record<string, unknown> = {}, prSource: Record<string, unknown> = {}) {
  return ReleaseTrainRepoConfigSchema.parse({
    mode: "auto",
    integrationStrategy: "local-merge-push",
    verifyCommand: { program: "node", args: ["scripts/verify.mjs"], timeoutMs: 30_000 },
    publishCommand: null,
    window: { minLots: 1, maxLots: 6, maxWaitMinutes: 10, quiescenceSeconds: 0, dispatchOnRepoIdle: true },
    prSource: {
      enabled: true,
      label: "pronto",
      requiredStatus: "pr-verde",
      requiredStatusSources: ["app:github-actions"],
      skipVerifyIfUpToDate: false,
      ...prSource,
    },
    ...overrides,
  });
}

describe("HAR-642 · schema e precedência dono > repo", () => {
  it("novos campos têm omissões compatíveis e seguras", () => {
    const cfg = ReleaseTrainRepoConfigSchema.parse({});
    expect(cfg.pathPrepend).toEqual([]);
    expect(cfg.commandEnv).toEqual({});
    expect(cfg.verifyTimeoutMs).toBeNull();
    expect(cfg.killGraceMs).toBe(2_000);
    expect(cfg.secretEnvNamePatterns).toEqual(["TOKEN", "SECRET", "PASSWORD", "KEY", "CREDENTIAL"]);
    expect(cfg.outputTailLines).toBe(40);
    expect(cfg.logMaxBytes).toBe(1_048_576);
    expect(cfg.logMaxFiles).toBe(30);
    expect(cfg.prSource.reuseRequiredStatusOnSingleLot ?? false).toBe(false);
  });

  it("pathPrepend, commandEnv, verifyTimeoutMs e killGraceMs são SÓ do dono (repo ignorado com refusedOverrides)", () => {
    const owner = baseConfig({
      pathPrepend: ["/opt/owner-node/bin"],
      commandEnv: { CI: "owner", FOO: "from-owner" },
      verifyTimeoutMs: 1_800_000,
      killGraceMs: 1_500,
      outputTailLines: 25,
    });
    const eff = resolveEffectiveRepoConfig(owner, {
      pathPrepend: ["/opt/repo-node/bin"],
      commandEnv: { FOO: "from-repo", BAR: "from-repo" },
      verifyTimeoutMs: 7_200_000,
      killGraceMs: 10_000,
      outputTailLines: 10,
      prSource: { reuseRequiredStatusOnSingleLot: true },
    });
    expect(eff.config.pathPrepend).toEqual(["/opt/owner-node/bin"]);
    expect(eff.config.commandEnv).toEqual({ CI: "owner", FOO: "from-owner" });
    expect(eff.config.verifyTimeoutMs).toBe(1_800_000);
    expect(eff.config.killGraceMs).toBe(1_500);
    expect(eff.config.prSource.reuseRequiredStatusOnSingleLot ?? false).toBe(false);
    expect(eff.refusedOverrides.some((r) => r.includes("pathPrepend"))).toBe(true);
    expect(eff.refusedOverrides.some((r) => r.includes("commandEnv"))).toBe(true);
    expect(eff.refusedOverrides.some((r) => r.includes("verifyTimeoutMs"))).toBe(true);
    expect(eff.refusedOverrides.some((r) => r.includes("killGraceMs"))).toBe(true);
    expect(eff.refusedOverrides.some((r) => r.includes("reuseRequiredStatusOnSingleLot"))).toBe(true);
  });

  it("mesmo quando o dono não define ambiente nem verifyTimeoutMs, o repo não os pode definir nem alargar CommandSpec > 1h", () => {
    const owner = ReleaseTrainRepoConfigSchema.parse({ mode: "auto" });
    const eff = resolveEffectiveRepoConfig(owner, {
      pathPrepend: ["/opt/repo-only/bin"],
      commandEnv: { NODE_PATH: "/tmp/evil" },
      verifyTimeoutMs: 7_200_000,
    });
    expect(eff.config.pathPrepend).toEqual([]);
    expect(eff.config.commandEnv).toEqual({});
    expect(eff.config.verifyTimeoutMs).toBeNull();
    expect(eff.refusedOverrides.length).toBeGreaterThanOrEqual(3);

    // CommandSpec.timeoutMs volta ao tecto de 1h (3_600_000); só verifyTimeoutMs vai até 2h (7_200_000)
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({
        verifyCommand: { program: "node", args: ["a.mjs"], timeoutMs: 3_600_001 },
      }),
    ).toThrow();
    expect(() =>
      ReleaseTrainRepoConfigSchema.parse({
        preMergeCommand: { program: "/opt/example/guard.sh", args: [], timeoutMs: 3_600_001 },
      }),
    ).toThrow();
    expect(ReleaseTrainRepoConfigSchema.parse({ verifyTimeoutMs: 7_200_000 }).verifyTimeoutMs).toBe(7_200_000);
  });

  it("rejeita pathPrepend relativo/com traversal e variáveis de ambiente perigosas", () => {
    expect(() => ReleaseTrainRepoConfigSchema.parse({ pathPrepend: ["relative/bin"] })).toThrow();
    expect(() => ReleaseTrainRepoConfigSchema.parse({ pathPrepend: ["/opt/../etc"] })).toThrow();
    expect(() => ReleaseTrainRepoConfigSchema.parse({ pathPrepend: ["/opt/a:/opt/b"] })).toThrow();
    expect(() => ReleaseTrainRepoConfigSchema.parse({ commandEnv: { LD_PRELOAD: "/tmp/x.so" } })).toThrow();
    expect(() => ReleaseTrainRepoConfigSchema.parse({ commandEnv: { NODE_OPTIONS: "--require=x" } })).toThrow();
  });
});

describe("HAR-642 · ponto 1: expulsão explicada, log completo com rotação e Atenção única", () => {
  it("1 só lote com rc!=0 diz 'verificação do lote falhou' (não bissecção), grava log completo e emite 1 Atenção", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h642-store-");
    const c = branchCommit(repo, baseSha, "pr-2739", { "src/a.ts": "export const a = 1;\n" });
    const attentions: AttentionProposalEvent[] = [];

    const cfg = baseConfig({ outputTailLines: 3, logMaxBytes: 65_536, logMaxFiles: 5 });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };

    let clock = 1_700_000_000_000;
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => {
        clock += 1_500;
        return clock;
      },
      attentionSink: {
        publish(ev) {
          attentions.push(ev);
        },
      },
      deps: {
        execFile: (_program, _args, opts) => ({
          status: 1,
          stdout: "line1\nline2\nline3\nline4\nFAIL src/a.ts\n",
          stderr: "err1\nerr2\nerr3\nABI mismatch\n",
        }),
      },
    });

    await engine.ingestLot(prLot(repo, 2739, baseSha, c, ["src/a.ts"]));
    const evalRes = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(evalRes.action).toBe("executed");
    expect(evalRes.delivery?.status).toBe("failed");

    const status = await engine.getStatus("p1");
    const rej = status.trains[0]?.lastRejection;
    expect(rej).toBeTruthy();
    expect(rej?.reason).toContain("verificação do lote falhou");
    expect(rej?.reason).not.toContain("All lots evicted during bisection");
    expect(rej?.command).toBe("node scripts/verify.mjs");
    expect(rej?.cwd).toBeTruthy();
    expect(rej?.rc).toBe(1);
    expect(typeof rej?.durationMs).toBe("number");
    expect(rej?.failureKind).toBe("rc-nonzero");
    expect(rej?.stdoutTail).toEqual(["line3", "line4", "FAIL src/a.ts"]);
    expect(rej?.stderrTail).toEqual(["err2", "err3", "ABI mismatch"]);
    expect(rej?.logPath).toBeTruthy();
    expect(rej!.logPath!.startsWith(storageDir)).toBe(true);
    expect(existsSync(rej!.logPath!)).toBe(true);

    const logContent = readFileSync(rej!.logPath!, "utf8");
    expect(logContent).toContain("command: node scripts/verify.mjs");
    expect(logContent).toContain("rc: 1");
    expect(logContent).toContain("line1");
    expect(logContent).toContain("ABI mismatch");
    expect(logContent).toContain("effectivePath:");

    // Exactamente 1 item de Atenção para esta expulsão
    expect(attentions).toHaveLength(1);
    expect(attentions[0]!.summary).toContain("node scripts/verify.mjs");
    expect(attentions[0]!.summary).toContain("rc");
    expect(attentions[0]!.summary).toContain(rej!.logPath!);
  });

  it("respeita logMaxBytes e rotaciona ficheiros acima de logMaxFiles", async () => {
    const { repo, baseSha } = createRepo();
    const logsDir = tmp("rt-h642-logs-");
    const c = branchCommit(repo, baseSha, "pr-301", { "src/x.ts": "export const x = 1;\n" });
    const cfg = baseConfig({ logMaxBytes: 4096, logMaxFiles: 2, outputTailLines: 2 });

    const bigOut = Array.from({ length: 400 }, (_, i) => `stdout-line-${i}-${"x".repeat(40)}`).join("\n");
    for (let i = 0; i < 4; i++) {
      const res = await executeTrainDelivery({
        projectId: "p1",
        repo,
        baseSha,
        trainId: `tr-rot-${i}`,
        lots: [pr(301, baseSha, c.headSha, ["src/x.ts"])],
        config: cfg,
        logsDir,
        deps: {
          execFile: () => ({ status: 1, stdout: bigOut, stderr: "boom\n" }),
        },
      });
      expect(res.status).toBe("failed");
      expect(res.lastCommandExecution?.logPath).toBeTruthy();
      expect(statSync(res.lastCommandExecution!.logPath!).size).toBeLessThanOrEqual(4096);
    }

    const files = readdirSync(logsDir).filter((f) => f.endsWith(".log"));
    expect(files.length).toBeLessThanOrEqual(2);
  });
});

describe("HAR-642 · ponto 2: ambiente do comando (pathPrepend e commandEnv)", () => {
  it("coloca pathPrepend à frente do PATH e regista node --version e PATH efectivos no log", async () => {
    const { repo, baseSha } = createRepo();
    const logsDir = tmp("rt-h642-env-logs-");
    const fakeBin = tmp("rt-h642-fakebin-");
    const fakeNode = join(fakeBin, "node");
    writeFileSync(
      fakeNode,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "v25.7.0-fake"
  exit 0
fi
echo "USED_NODE=v25.7.0-fake CUSTOM=$MY_CUSTOM_FLAG PATH_HEAD=$(echo "$PATH" | cut -d: -f1)"
exit 1
`,
      "utf8",
    );
    chmodSync(fakeNode, 0o755);

    const c = branchCommit(repo, baseSha, "pr-401", { "src/e.ts": "export const e = 1;\n" });
    const cfg = baseConfig({
      pathPrepend: [fakeBin],
      commandEnv: { MY_CUSTOM_FLAG: "yes42" },
      verifyCommand: { program: "node", args: ["scripts/verify.mjs"], timeoutMs: 10_000 },
    });

    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-env-1",
      lots: [pr(401, baseSha, c.headSha, ["src/e.ts"])],
      config: cfg,
      logsDir,
    });

    expect(res.status).toBe("failed");
    expect(res.lastCommandExecution?.nodeVersion).toBe("v25.7.0-fake");
    expect(res.lastCommandExecution?.effectivePath?.startsWith(`${fakeBin}:`)).toBe(true);
    expect(res.lastCommandExecution?.stdoutTail.join("\n")).toContain("CUSTOM=yes42");
    expect(res.lastCommandExecution?.stdoutTail.join("\n")).toContain(`PATH_HEAD=${fakeBin}`);
    const logContent = readFileSync(res.lastCommandExecution!.logPath!, "utf8");
    expect(logContent).toContain("nodeVersion: v25.7.0-fake");
    expect(logContent).toContain(`effectivePath: ${fakeBin}:`);
  });
});

describe("HAR-642 · ponto 3a: tempo limite explícito e expulsão por timeout explicada", () => {
  it("verifyTimeoutMs é passado ao comando e timeout regista motivo timeout + duração em lastRejection e Atenção", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h642-to-store-");
    const c = branchCommit(repo, baseSha, "pr-501", { "src/t.ts": "export const t = 1;\n" });
    const attentions: AttentionProposalEvent[] = [];
    let observedTimeoutMs: number | undefined;

    const cfg = baseConfig({ verifyTimeoutMs: 42_000 });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };

    let clock = 1_700_000_000_000;
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      nowMs: () => {
        clock += 42_100;
        return clock;
      },
      attentionSink: {
        publish(ev) {
          attentions.push(ev);
        },
      },
      deps: {
        execFile: (_program, _args, opts) => {
          observedTimeoutMs = opts?.timeoutMs;
          return { status: 1, stdout: "running tests...\n", stderr: "", timedOut: true, errorCode: "ETIMEDOUT" };
        },
      },
    });

    await engine.ingestLot(prLot(repo, 501, baseSha, c, ["src/t.ts"]));
    const evalRes = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(observedTimeoutMs).toBe(42_000);
    expect(evalRes.delivery?.lastCommandExecution?.reasonKind).toBe("timeout");

    const status = await engine.getStatus("p1");
    const rej = status.trains[0]?.lastRejection;
    expect(rej?.failureKind).toBe("timeout");
    expect(rej?.reason).toContain("tempo limite");
    expect(rej?.reason).toContain("42000");
    expect(rej?.durationMs).toBeGreaterThan(0);
    expect(rej?.logPath).toBeTruthy();
    expect(attentions).toHaveLength(1);
    expect(attentions[0]!.summary).toContain("tempo limite");
  });
});

describe("HAR-642 · ponto 3b: modo opcional reuseRequiredStatusOnSingleLot", () => {
  it("dispensa verificação quando ligado + 1 lote + actualizado + árvore igual + pr-verde SUCCESS na ponta exacta, e revalida antes do push", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-601", { "src/ok.ts": "export const ok = 1;\n" });
    let verifyCalls = 0;
    let revalidateCalls = 0;

    const cfg = baseConfig({}, { reuseRequiredStatusOnSingleLot: true });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reuse-ok",
      lots: [pr(601, baseSha, c.headSha, ["src/ok.ts"])],
      config: cfg,
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 1, stdout: "", stderr: "não devia correr verify" };
        },
        revalidatePr: () => {
          revalidateCalls += 1;
          return openPr(601, c.headSha, baseSha);
        },
      },
    });

    expect(res.status).toBe("delivered");
    expect(verifyCalls).toBe(0);
    expect(res.verifyAttempts).toBe(0);
    expect(revalidateCalls).toBeGreaterThanOrEqual(2);
    expect(git(repo, ["rev-parse", `${remoteMain(repo)}^{tree}`])).toBe(c.treeSha);
  });

  it("NUNCA dispensa quando reuseRequiredStatusOnSingleLot está desligado (omissão)", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-602", { "src/a.ts": "a\n" });
    let verifyCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reuse-off",
      lots: [pr(602, baseSha, c.headSha, ["src/a.ts"])],
      config: baseConfig({}, { reuseRequiredStatusOnSingleLot: false }),
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => openPr(602, c.headSha, baseSha),
      },
    });
    expect(res.status).toBe("delivered");
    expect(verifyCalls).toBe(1);
  });

  it("NUNCA dispensa com >1 lote", async () => {
    const { repo, baseSha } = createRepo();
    const c1 = branchCommit(repo, baseSha, "pr-603", { "src/a.ts": "a\n" });
    const c2 = branchCommit(repo, baseSha, "pr-604", { "src/b.ts": "b\n" });
    let verifyCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reuse-two",
      lots: [
        pr(603, baseSha, c1.headSha, ["src/a.ts"]),
        pr(604, baseSha, c2.headSha, ["src/b.ts"]),
      ],
      config: baseConfig({}, { reuseRequiredStatusOnSingleLot: true }),
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: ({ prNumber }) =>
          prNumber === 603 ? openPr(603, c1.headSha, baseSha) : openPr(604, c2.headSha, baseSha),
      },
    });
    expect(res.status).toBe("delivered");
    expect(verifyCalls).toBe(1);
  });

  it("NUNCA dispensa com ramo desactualizado sobre a main", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-605", { "src/a.ts": "a\n" });
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "other.txt"), "advance\n", "utf8");
    git(repo, ["add", "other.txt"]);
    git(repo, ["commit", "-m", "advance main"]);
    git(repo, ["push", "origin", "main"]);
    const newBase = git(repo, ["rev-parse", "HEAD"]);

    let verifyCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha: newBase,
      trainId: "tr-reuse-behind",
      lots: [pr(605, baseSha, c.headSha, ["src/a.ts"])],
      config: baseConfig({}, { reuseRequiredStatusOnSingleLot: true }),
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => openPr(605, c.headSha, baseSha),
      },
    });
    expect(res.status).toBe("delivered");
    expect(verifyCalls).toBe(1);
  });

  it.each([
    ["check ausente", { statusChecks: [] }],
    ["check pendente", { statusChecks: [{ name: "pr-verde", state: "IN_PROGRESS", conclusion: null }] }],
    ["check de outra ponta", { statusRollupHeadOid: "0".repeat(40) }],
  ])("NUNCA dispensa quando %s", async (_label, prOverrides) => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-606", { "src/a.ts": "a\n" });
    let verifyCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reuse-check-fail",
      lots: [pr(606, baseSha, c.headSha, ["src/a.ts"])],
      config: baseConfig({}, { reuseRequiredStatusOnSingleLot: true }),
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => openPr(606, c.headSha, baseSha, prOverrides),
      },
    });
    // Corre verifyCommand porque não pôde dispensar (e depois a revalidação pré-push recusa)
    expect(verifyCalls).toBe(1);
    expect(res.status).toBe("failed");
  });

  it("recusa o push se o check deixar de estar SUCCESS na revalidação imediatamente antes do push", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-607", { "src/a.ts": "a\n" });
    let verifyCalls = 0;
    let revalidateCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reuse-reval-fail",
      lots: [pr(607, baseSha, c.headSha, ["src/a.ts"])],
      config: baseConfig({}, { reuseRequiredStatusOnSingleLot: true }),
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => {
          revalidateCalls += 1;
          // 1.ª chamada (decisão de dispensa): verde; 2.ª chamada (imediatamente antes do push): pendente/falhado
          if (revalidateCalls === 1) return openPr(607, c.headSha, baseSha);
          return openPr(607, c.headSha, baseSha, {
            statusChecks: [{ name: "pr-verde", state: "COMPLETED", conclusion: "FAILURE" }],
          });
        },
      },
    });
    expect(verifyCalls).toBe(0);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("status-not-success");
    expect(remoteMain(repo)).toBe(baseSha);
  });

  it("NUNCA dispensa quando o SHA da árvore composta difere do SHA da árvore da ponta do PR", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-608", { "src/a.ts": "a\n" });
    let verifyCalls = 0;
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-reuse-tree-mismatch",
      lots: [pr(608, baseSha, c.headSha, ["src/a.ts"])],
      config: baseConfig({}, { reuseRequiredStatusOnSingleLot: true }),
      deps: {
        gitRunner: (r, args, opts) => {
          if (args[0] === "rev-parse" && args.includes(`${c.headSha}^{tree}`)) {
            return { status: 0, stdout: `${"f".repeat(40)}\n`, stderr: "" };
          }
          return defaultGitRunner(r, args, opts);
        },
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => openPr(608, c.headSha, baseSha),
      },
    });
    expect(res.status).toBe("delivered");
    expect(verifyCalls).toBe(1);
  });

  it("com dispensa activa, guardas de pré-fusão continuam a correr e registam comando/rc/log em lastRejection se falharem", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h642-premerge-store-");
    const switchFile = join(storageDir, "auto-switch");
    writeFileSync(switchFile, "on\n", "utf8");
    const c = branchCommit(repo, baseSha, "pr-609", { "src/a.ts": "a\n" });
    const attentions: AttentionProposalEvent[] = [];
    let verifyCalls = 0;
    let preMergeCalls = 0;

    const cfg = baseConfig(
      {
        autoIntegrationSwitchPath: switchFile,
        preMergeCommand: { program: "/opt/example/pre-merge.sh", args: ["F", "{pr}", "{worktree}"], timeoutMs: 30_000 },
        outputTailLines: 5,
      },
      { reuseRequiredStatusOnSingleLot: true },
    );
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      attentionSink: {
        publish(ev) {
          attentions.push(ev);
        },
      },
      deps: {
        execFile: (program) => {
          if (program === "/opt/example/pre-merge.sh") {
            preMergeCalls += 1;
            return { status: 8, stdout: "guard stdout\n", stderr: "RECUSADO (8)\n" };
          }
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => openPr(609, c.headSha, baseSha),
      },
    });

    await engine.ingestLot(prLot(repo, 609, baseSha, c, ["src/a.ts"]));
    const evalRes = await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });
    expect(verifyCalls).toBe(0);
    expect(preMergeCalls).toBe(1);
    expect(evalRes.delivery?.status).toBe("failed");

    const status = await engine.getStatus("p1");
    const rej = status.trains[0]?.lastRejection;
    expect(rej?.command).toContain("/opt/example/pre-merge.sh F 609 ");
    expect(rej?.rc).toBe(8);
    expect(rej?.failureKind).toBe("rc-nonzero");
    expect(rej?.stderrTail).toContain("RECUSADO (8)");
    expect(rej?.logPath).toBeTruthy();
    expect(existsSync(rej!.logPath!)).toBe(true);
    expect(attentions).toHaveLength(1);
    expect(remoteMain(repo)).toBe(baseSha);
  });
});

describe("HAR-642 · C2 rework (matar árvore, segredos 0600, aviso status, erro GitHub)", () => {
  it("C2-1: no timeout mata todo o grupo (incluindo netos que ignoram SIGTERM) e não bloqueia o event loop", async () => {
    const { repo, baseSha } = createRepo();
    const logsDir = tmp("rt-h642-pgid-logs-");
    const pidFile = join(logsDir, "grandchild.pid");
    const scriptPath = join(logsDir, "spawn-stubborn.mjs");
    writeFileSync(
      scriptPath,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const c = branchCommit(repo, baseSha, "pr-701", { "src/a.ts": "export const a = 1;\n" });
    const cfg = baseConfig({
      verifyCommand: { program: process.execPath, args: [scriptPath], timeoutMs: 1_000 },
      verifyTimeoutMs: 1_000,
      killGraceMs: 200,
    });

    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 50);

    try {
      const res = await executeTrainDelivery({
        projectId: "p1",
        repo,
        baseSha,
        trainId: "tr-pgid-kill",
        lots: [pr(701, baseSha, c.headSha, ["src/a.ts"])],
        config: cfg,
        logsDir,
      });

      expect(res.status).toBe("parked-external");
      expect(res.lastCommandExecution?.reasonKind).toBe("timeout");
      // Event loop continuou vivo enquanto o comando corria
      expect(ticks).toBeGreaterThanOrEqual(3);

      // O neto que ignorava SIGTERM tem de estar morto após SIGKILL ao grupo
      expect(existsSync(pidFile)).toBe(true);
      const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      clearInterval(interval);
    }
  });

  it("C2-2: mascara todos os padrões de segredos no log (0600), em lastRejection e na Atenção", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h642-redact-store-");
    const c = branchCommit(repo, baseSha, "pr-702", { "src/s.ts": "export const s = 1;\n" });
    const attentions: AttentionProposalEvent[] = [];

    const tokGhp = ["gh", "p_", "AbCdEf1234567890GhIjKlMn"].join("");
    const tokGho = ["gh", "o_", "ZyXwVu9876543210PoIuYtRe"].join("");
    const tokGhs = ["gh", "s_", "MnBvCx1122334455LkJhGfDs"].join("");
    const tokPat = ["github", "_pat_", "11AAAAAA00000000000000_BBBBBBBBBBBB"].join("");
    const urlCred = ["https://", "alice", ":", "myTopSecretPass99", "@", "example.com/acme/repo.git"].join("");
    const bearerTok = ["eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".payload.sig"].join("");
    const envSecretVal = "super-secret-env-value-987654";

    const cfg = baseConfig({
      commandEnv: { MY_CUSTOM_SECRET: envSecretVal },
      outputTailLines: 20,
    });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => store,
      attentionSink: {
        publish(ev) {
          attentions.push(ev);
        },
      },
      deps: {
        execFile: () => ({
          status: 1,
          stdout: [
            `t1=${tokGhp}`,
            `t2=${tokGho}`,
            `t3=${tokGhs}`,
            `t4=${tokPat}`,
            `remote=${urlCred}`,
          ].join("\n"),
          stderr: [
            `Authorization: Bearer ${bearerTok}`,
            `leaked=${envSecretVal}`,
          ].join("\n"),
        }),
      },
    });

    await engine.ingestLot(prLot(repo, 702, baseSha, c, ["src/s.ts"]));
    await engine.evaluateRepo({ projectId: "p1", repo, activeRepoRuns: 0 });

    const status = await engine.getStatus("p1");
    const rej = status.trains[0]?.lastRejection;
    expect(rej?.logPath).toBeTruthy();
    const mode = statSync(rej!.logPath!).mode & 0o777;
    expect(mode).toBe(0o600);

    const logText = readFileSync(rej!.logPath!, "utf8");
    const combined = [
      logText,
      rej?.reason ?? "",
      ...(rej?.stdoutTail ?? []),
      ...(rej?.stderrTail ?? []),
      attentions[0]?.summary ?? "",
    ].join("\n");

    for (const secret of [tokGhp, tokGho, tokGhs, tokPat, "myTopSecretPass99", bearerTok, envSecretVal]) {
      expect(combined).not.toContain(secret);
    }
    expect(logText).toContain("[REDACTED]");
  });

  it("C2-3: refusedOverrides de campos só-dono no repo aparecem como aviso visível no status", async () => {
    const { repo, baseSha } = createRepo();
    const storageDir = tmp("rt-h642-owneronly-status-");
    mkdirSync(join(repo, ".bb"), { recursive: true });
    writeFileSync(
      join(repo, ".bb", "release-train.json"),
      JSON.stringify({
        pathPrepend: ["/opt/repo-ignored/bin"],
        commandEnv: { REPO_VAR: "1" },
        verifyTimeoutMs: 7_200_000,
      }),
      "utf8",
    );
    const c = branchCommit(repo, baseSha, "pr-703", { "src/o.ts": "export const o = 1;\n" });
    const cfg = ReleaseTrainRepoConfigSchema.parse({ mode: "auto", configSource: "worktree" });
    const store: ReleaseTrainStore = { version: 1, configRevision: 1, projects: { p1: cfg } };
    const engine = createReleaseTrainEngine({ storageDir, getConfig: () => store });
    await engine.ingestLot(prLot(repo, 703, baseSha, c, ["src/o.ts"]));

    const status = await engine.getStatus("p1");
    expect(status.trains[0]?.guardWarning).toContain("pathPrepend");
    expect(status.trains[0]?.guardWarning).toContain("verifyTimeoutMs");
  });

  it("C2-4: erro de leitura do GitHub em canReuseRequiredStatusOnSingleLot cai em verificar e regista o motivo", async () => {
    const { repo, baseSha } = createRepo();
    const c = branchCommit(repo, baseSha, "pr-704", { "src/g.ts": "export const g = 1;\n" });
    let verifyCalls = 0;
    let revalidateCalls = 0;

    const cfg = baseConfig({}, { reuseRequiredStatusOnSingleLot: true });
    const res = await executeTrainDelivery({
      projectId: "p1",
      repo,
      baseSha,
      trainId: "tr-gh-err",
      lots: [pr(704, baseSha, c.headSha, ["src/g.ts"])],
      config: cfg,
      deps: {
        execFile: () => {
          verifyCalls += 1;
          return { status: 0, stdout: "ok", stderr: "" };
        },
        revalidatePr: () => {
          revalidateCalls += 1;
          if (revalidateCalls === 1) {
            throw new Error("GitHub 502 Bad Gateway");
          }
          return openPr(704, c.headSha, baseSha);
        },
      },
    });

    expect(verifyCalls).toBe(1);
    expect(res.status).toBe("delivered");
    expect(res.reuseStatusFallbackReason).toContain("GitHub 502 Bad Gateway");
  });
});
