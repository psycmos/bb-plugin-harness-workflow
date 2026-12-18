import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHarnessCli } from "../src/cli/index";
import { createValidatedSendCrew } from "../src/release-train/integrator-resolver";
import { createDefaultRepoConfig } from "../src/release-train/schema";
import {
  buildCommitStatusContextsGraphQlQuery,
  buildOpenPrsGraphQlQuery,
  classifyRequiredStatusOnHead,
  collectPrLots,
  parseStatusCheckContextNode,
  type OpenPullRequest,
} from "../src/release-train/pr-source";
import { createReleaseTrainEngine, type AttentionProposalEvent } from "../src/release-train/queue";
import {
  ReleaseTrainRepoConfigSchema,
  resolveEffectiveRepoConfig,
  type ReleaseTrainRepoConfig,
  type ReleaseTrainStore,
} from "../src/release-train/schema";
import type { GitRunner } from "../src/release-train/git-ops";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createRepoWithRemote(): { bare: string; repo: string; baseSha: string } {
  const root = makeTempDir("bbp192-repo-");
  const bare = join(root, "origin.git");
  const repo = join(root, "work");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(bare, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repo, "README.md"), "base\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "base"]);
  git(repo, ["remote", "add", "origin", bare]);
  git(repo, ["push", "-u", "origin", "main"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  return { bare, repo, baseSha };
}

function makeCommitOnBranch(repo: string, branch: string, file: string, content: string): { sha: string; tree: string } {
  git(repo, ["checkout", "-B", branch, "main"]);
  writeFileSync(join(repo, file), content, "utf8");
  git(repo, ["add", file]);
  git(repo, ["commit", "-m", `add ${file}`]);
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
  git(repo, ["checkout", "main"]);
  return { sha, tree };
}

function makeStore(projectId: string, config: ReleaseTrainRepoConfig): ReleaseTrainStore {
  return {
    version: 1,
    configRevision: 1,
    projects: { [projectId]: config },
  };
}

function findStateFile(storageDir: string): string {
  const root = join(storageDir, "release-train");
  const entries = readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = join(root, entry.name, "state.json");
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`no state.json in ${root}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BBP-192 · avisos pós-fusão, reconciliação, fila, origem do check e BBP-188", () => {
  it("1. reconciliação no arranque: se git fetch falhar mantém pendingMergeIntent, cria Atenção única após N falhas, entrega quando recupera e limpa com prova negativa", async () => {
    const { bare, repo } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-reconcile-");
    const lot1 = makeCommitOnBranch(repo, "feat/lot-1", "a.txt", "hello\n");
    const abandoned = makeCommitOnBranch(repo, "feat/abandoned", "abandoned.txt", "never-pushed\n");
    // Empurra lot1 directamente para o bare (simula push antes do crash sem actualizar refs/remotes/origin/main)
    git(repo, ["push", bare, `${lot1.sha}:refs/heads/main`]);

    const attentions: AttentionProposalEvent[] = [];
    const sentNotices: Array<{ eventKey: string; compositeSha: string | null }> = [];
    let failFetch = true;

    const customGitRunner: GitRunner = (cwd, args) => {
      if (args[0] === "fetch" && failFetch) {
        return { status: 128, stdout: "", stderr: "fatal: unable to access remote: network unreachable" };
      }
      try {
        const stdout = execFileSync("git", [...args], { cwd, encoding: "utf8" });
        return { status: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return {
          status: typeof e.status === "number" ? e.status : 1,
          stdout: String(e.stdout ?? ""),
          stderr: String(e.stderr ?? ""),
        };
      }
    };

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      pendingMergeReconcileAlertAfterFailures: 2,
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-test", cfg),
      deps: { gitRunner: customGitRunner },
      attentionSink: {
        publish: (ev) => {
          attentions.push(ev);
        },
      },
      onPostMergeNotify: (ev) => {
        sentNotices.push({ eventKey: ev.eventKey, compositeSha: ev.compositeSha });
      },
    });

    await engine.ingestLot({
      projectId: "p-test",
      projectName: "Test",
      repo,
      targetBranch: "main",
      lot: {
        id: "lot-seed",
        taskKey: "T-1",
        headSha: lot1.sha,
        compositeTree: lot1.tree,
        ownedPaths: ["a.txt"],
        manifestDigest: "d".repeat(64),
        sealedAtMs: Date.now(),
        c1Count: 0,
        securityActive: [],
      },
    });

    const stateFile = findStateFile(storageDir);
    const rawState = JSON.parse(readFileSync(stateFile, "utf8"));
    rawState.pendingLots = [];
    rawState.pendingMergeIntent = {
      eventKey: `train-crash:${lot1.sha}`,
      projectId: "p-test",
      repo,
      targetBranch: "main",
      domain: "ecommerce",
      trainId: "train-crash",
      compositeSha: lot1.sha,
      deliveredLotIds: ["lot-seed"],
      manifestPath: join(storageDir, "m.json"),
      target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      recordedAtMs: Date.now() - 5000,
    };
    writeFileSync(stateFile, JSON.stringify(rawState, null, 2), "utf8");

    // 1.ª volta com fetch falhado → intenção MANTIDA, sem Atenção ainda (threshold=2)
    await engine.evaluateRepo({ projectId: "p-test", repo, targetBranch: "main" });
    const after1 = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(after1.pendingMergeIntent).not.toBeNull();
    expect(after1.pendingMergeIntent.reconcileFailures).toBe(1);
    expect(sentNotices).toHaveLength(0);
    expect(attentions).toHaveLength(0);

    // 2.ª volta com fetch falhado → intenção MANTIDA, cria Atenção única
    await engine.evaluateRepo({ projectId: "p-test", repo, targetBranch: "main" });
    const after2 = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(after2.pendingMergeIntent).not.toBeNull();
    expect(after2.pendingMergeIntent.reconcileFailures).toBe(2);
    expect(attentions).toHaveLength(1);

    // 3.ª volta com fetch ainda falhado → Atenção continua única (não duplica)
    await engine.evaluateRepo({ projectId: "p-test", repo, targetBranch: "main" });
    expect(attentions).toHaveLength(1);

    // 4.ª volta: rede recupera → fetch sucede, descobre composto no remoto, enfileira e envia o aviso, limpa intenção
    failFetch = false;
    await engine.evaluateRepo({ projectId: "p-test", repo, targetBranch: "main" });
    const after4 = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(after4.pendingMergeIntent).toBeNull();
    expect(sentNotices).toHaveLength(1);
    expect(sentNotices[0]!.eventKey).toBe(`train-crash:${lot1.sha}`);

    // Prova negativa: intenção de commit nunca empurrado + fetch bem-sucedido → limpa intenção sem enviar aviso
    const stateBeforeNeg = JSON.parse(readFileSync(stateFile, "utf8"));
    stateBeforeNeg.pendingMergeIntent = {
      eventKey: `train-abandoned:${abandoned.sha}`,
      projectId: "p-test",
      repo,
      targetBranch: "main",
      domain: "ecommerce",
      trainId: "train-abandoned",
      compositeSha: abandoned.sha,
      deliveredLotIds: ["lot-abandoned"],
      manifestPath: join(storageDir, "m2.json"),
      target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      recordedAtMs: Date.now() - 5000,
    };
    writeFileSync(stateFile, JSON.stringify(stateBeforeNeg, null, 2), "utf8");
    await engine.evaluateRepo({ projectId: "p-test", repo, targetBranch: "main" });
    const afterNeg = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(afterNeg.pendingMergeIntent).toBeNull();
    expect(sentNotices).toHaveLength(1);
  });

  it("2. destino do aviso só do dono: ficheiro do repositório a tentar redirigir é ignorado e sem destino no dono fica pendente com erro claro e Atenção", async () => {
    const merged = resolveEffectiveRepoConfig(
      {
        mode: "auto",
        integrationStrategy: "local-merge-push",
        postMergeIntegratorNotice: null,
      },
      {
        postMergeIntegratorNotice: {
          crew: "atacante",
          memberAddress: "desvio@atacante",
          projectId: "p-atacante",
        },
      },
    );
    expect(merged.config.postMergeIntegratorNotice).toBeNull();
    expect(merged.refusedOverrides.some((r) => r.includes("postMergeIntegratorNotice"))).toBe(true);

    // Sem destino no dono nem no harness-runtime-config.json → fica pendente com "destino por definir" e Atenção
    const { repo, baseSha } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-notarget-");
    const lot = makeCommitOnBranch(repo, "feat/no-target", "b.txt", "data\n");
    const emptyRuntimeCfg = join(storageDir, "empty-runtime-config.json");
    writeFileSync(emptyRuntimeCfg, JSON.stringify({ integratorsByDomain: {}, projectDomainMap: {} }), "utf8");

    const attentions: AttentionProposalEvent[] = [];
    const sendCrew = vi.fn(async () => ({ ok: true }));

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: null,
      verifyCommand: { program: "node", args: ["--version"] },
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-unmapped", cfg),
      runtimeConfigPath: emptyRuntimeCfg,
      deps: { sendCrew },
      attentionSink: {
        publish: (ev) => {
          attentions.push(ev);
        },
      },
    });

    await engine.ingestLot({
      projectId: "p-unmapped",
      projectName: "Unmapped",
      repo,
      targetBranch: "main",
      lot: {
        id: "lot-no-target",
        taskKey: "T-2",
        headSha: lot.sha,
        baseSha,
        compositeTree: lot.tree,
        ownedPaths: ["b.txt"],
        manifestDigest: "e".repeat(64),
        sealedAtMs: Date.now() - 60_000,
        c1Count: 0,
        securityActive: [],
      },
    });

    await engine.evaluateRepo({ projectId: "p-unmapped", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(sendCrew).not.toHaveBeenCalled();

    const status = await engine.getStatus("p-unmapped");
    expect(status.trains[0]!.pendingPostMergeNoticesCount).toBe(1);
    expect(status.trains[0]!.lastNoticeError).toMatch(/destino por definir/i);
    expect(attentions.length).toBeGreaterThanOrEqual(1);
  });

  it("3. fila de avisos: limite em parâmetro, excesso gera Atenção única e grava mais antigos em disco (0600)", async () => {
    const { repo } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-overflow-");

    const attentions: AttentionProposalEvent[] = [];
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      verifyCommand: { program: "node", args: ["--version"] },
      pendingPostMergeNoticesMaxQueue: 2,
      postMergeNoticeAlertAfterAttempts: 10,
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-ovf", cfg),
      attentionSink: {
        publish: (ev) => {
          attentions.push(ev);
        },
      },
      onPostMergeNotify: async () => {
        throw new Error("canal temporariamente indisponível");
      },
    });

    for (let idx = 1; idx <= 3; idx += 1) {
      const currentBase = git(repo, ["rev-parse", "main"]);
      const lot = makeCommitOnBranch(repo, `feat/q${idx}`, `q${idx}.txt`, `${idx}\n`);
      await engine.ingestLot({
        projectId: "p-ovf",
        projectName: "Overflow",
        repo,
        targetBranch: "main",
        lot: {
          id: `lot-ovf-${idx}`,
          taskKey: `T-OVF-${idx}`,
          headSha: lot.sha,
          baseSha: currentBase,
          compositeTree: lot.tree,
          ownedPaths: [`q${idx}.txt`],
          manifestDigest: String(idx).repeat(64),
          sealedAtMs: Date.now() - 60_000,
          c1Count: 0,
          securityActive: [],
        },
      });
      await engine.evaluateRepo({ projectId: "p-ovf", repo, targetBranch: "main", activeRepoRuns: 0 });
    }

    const status = await engine.getStatus("p-ovf");
    expect(status.trains[0]!.pendingPostMergeNoticesCount).toBe(2);

    const overflowPath = join(storageDir, "post-merge-notices-overflow.jsonl");
    expect(existsSync(overflowPath)).toBe(true);
    const mode = statSync(overflowPath).mode & 0o777;
    expect(mode).toBe(0o600);
    const lines = readFileSync(overflowPath, "utf8").trim().split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const archived = JSON.parse(lines[0]!);
    expect(archived.deliveredLotIds).toContain("lot-ovf-1");

    const overflowAttentions = attentions.filter((a) => a.dedupeKey.includes("overflow"));
    expect(overflowAttentions).toHaveLength(1);
  });

  it("4. C1+C3 origem do check obrigatório: [] recusado no esquema, envio directo sem lista falha fechado, prefixos app:/login: separados", async () => {
    const openQuery = buildOpenPrsGraphQlQuery();
    const ctxQuery = buildCommitStatusContextsGraphQlQuery();
    expect(openQuery).toContain("checkSuite");
    expect(openQuery).toContain("app");
    expect(openQuery).toContain("slug");
    expect(openQuery).toContain("creator");
    expect(ctxQuery).toContain("checkSuite");
    expect(ctxQuery).toContain("creator");

    // Esquema recusa [] explícito em qualquer estratégia e recusa entradas sem prefixo app:/login:
    expect(
      ReleaseTrainRepoConfigSchema.safeParse({
        mode: "auto",
        integrationStrategy: "streaming-train-pr",
        prSource: { enabled: true, requiredStatus: "pr-verde", requiredStatusSources: [] },
      }).success,
    ).toBe(false);
    expect(
      ReleaseTrainRepoConfigSchema.safeParse({
        mode: "auto",
        integrationStrategy: "local-merge-push",
        prSource: { enabled: true, requiredStatus: "pr-verde", requiredStatusSources: ["github-actions"] },
      }).success,
    ).toBe(false);
    expect(
      ReleaseTrainRepoConfigSchema.safeParse({
        mode: "auto",
        integrationStrategy: "local-merge-push",
        prSource: { enabled: true, requiredStatus: "pr-verde", requiredStatusSources: ["app:github-actions", "login:bot-ci"] },
      }).success,
    ).toBe(true);

    const parsedCheckRun = parseStatusCheckContextNode({
      __typename: "CheckRun",
      name: "pr-verde",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      completedAt: "2026-12-18T10:00:00Z",
      checkSuite: { app: { slug: "github-actions" } },
    });
    expect(parsedCheckRun.appSlug).toBe("github-actions");

    const parsedStatusCtx = parseStatusCheckContextNode({
      __typename: "StatusContext",
      context: "pr-verde",
      state: "SUCCESS",
      createdAt: "2026-12-18T10:00:00Z",
      creator: { login: "github-actions" },
    });
    expect(parsedStatusCtx.creatorLogin).toBe("github-actions");

    const headSha = "a".repeat(40);
    const prFromLoginSameName: OpenPullRequest = {
      number: 99,
      url: "https://example.com/pr/99",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: headSha,
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      headRefName: "feat/x",
      authorAssociation: "MEMBER",
      labels: ["pronto"],
      statusRollupHeadOid: headSha,
      statusChecks: [
        { name: "pr-verde", state: "SUCCESS", conclusion: null, createdAt: "2026-12-18T10:00:00Z", creatorLogin: "github-actions" },
      ],
    };
    const prFromApp: OpenPullRequest = {
      ...prFromLoginSameName,
      statusChecks: [
        { name: "pr-verde", state: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-18T10:01:00Z", appSlug: "github-actions" },
      ],
    };

    // Lista [] explícita em runtime falha SEMPRE fechado
    expect(classifyRequiredStatusOnHead(prFromApp, "pr-verde", [])).toBe("failed");
    // Envio directo (requireSources: true) com lista ausente FALHA FECHADO
    expect(classifyRequiredStatusOnHead(prFromApp, "pr-verde", undefined, { requireSources: true })).toBe("failed");
    // Estratégia não directa (requireSources: false/omissão) com lista ausente mantém comportamento instalado
    expect(classifyRequiredStatusOnHead(prFromLoginSameName, "pr-verde")).toBe("green");

    // C3: separação estrita app vs login — um login com o mesmo nome da app NÃO passa por app:github-actions e vice-versa
    expect(classifyRequiredStatusOnHead(prFromApp, "pr-verde", ["app:github-actions"], { requireSources: true })).toBe("green");
    expect(classifyRequiredStatusOnHead(prFromLoginSameName, "pr-verde", ["app:github-actions"], { requireSources: true })).toBe("failed");
    expect(classifyRequiredStatusOnHead(prFromLoginSameName, "pr-verde", ["login:github-actions"], { requireSources: true })).toBe("green");
    expect(classifyRequiredStatusOnHead(prFromApp, "pr-verde", ["login:github-actions"], { requireSources: true })).toBe("failed");

    // collectPrLots em local-merge-push sem requiredStatusSources falha fechado com motivo «origem do check por configurar»
    const directCfgWithoutSources = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      prSource: { enabled: true, label: "pronto", requiredStatus: "pr-verde" },
    });
    const collected = await collectPrLots({
      projectId: "p-direct",
      repo: "/tmp/fake-repo",
      config: directCfgWithoutSources,
      existingPendingLots: [],
      deps: {
        fetchOpenPrs: async () => ({ prs: [prFromApp], scanComplete: true }),
        getPrChangedFiles: async () => [{ filename: "src/a.ts", additions: 1, deletions: 0 }],
      },
    });
    expect(collected.lots).toHaveLength(0);
    expect(collected.evictions).toHaveLength(1);
    expect(collected.evictions[0]!.detail).toMatch(/origem do check por configurar/i);

    // Repositório não pode definir/alterar requiredStatusSources
    const merged = resolveEffectiveRepoConfig(
      { prSource: { enabled: true, requiredStatus: "pr-verde", requiredStatusSources: ["app:github-actions"] } },
      { prSource: { requiredStatusSources: ["login:qualquer-um"] } },
    );
    expect(merged.config.prSource.requiredStatusSources).toEqual(["app:github-actions"]);
    expect(merged.refusedOverrides.some((r) => r.includes("requiredStatusSources"))).toBe(true);

    // Em local-merge-push sem requiredStatusSources: getStatus expõe «origem do check por configurar»
    const { repo } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-status-warn-");
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-warn", directCfgWithoutSources),
    });
    await engine.evaluateRepo({ projectId: "p-warn", repo, targetBranch: "main" });
    const status = await engine.getStatus("p-warn");
    expect(status.trains[0]!.guardWarning).toMatch(/origem do check por configurar/i);
  });

  it("5. aviso repetido: createValidatedSendCrew inclui mergeKey e compositeSha no texto enviado", async () => {
    const sentArgs: string[][] = [];
    const sendCrew = createValidatedSendCrew({
      runBb: async (args) => {
        if (args[0] === "crew" && args[1] === "ps") {
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                name: "ecommerce",
                status: "running",
                members: [
                  {
                    key: "execucao-integrador",
                    address: "execucao-integrador@ecommerce",
                    thread: "present",
                    threadId: "thread-test-123",
                    shift: 1,
                    status: "idle",
                  },
                ],
              },
            ]),
            stderr: "",
          };
        }
        sentArgs.push([...args]);
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
    });

    const compositeSha = "c".repeat(40);
    const mergeKey = `train-42:${compositeSha}`;
    const res = await sendCrew({
      crew: "ecommerce",
      memberAddress: "execucao-integrador@ecommerce",
      projectId: "p-owner",
      manifestPath: "/tmp/manifest.json",
      trainId: "train-42",
      mergeKey,
      compositeSha,
    });

    expect(res.ok).toBe(true);
    expect(sentArgs).toHaveLength(1);
    const bodyArg = sentArgs[0]![3]!;
    expect(bodyArg).toContain(mergeKey);
    expect(bodyArg).toContain(compositeSha);
  });

  it("6. BBP-188: precedência dono primeiro para preMergeCommand/verifyCommand/publishCommand em local-merge-push e excludeMigrationPaths só acrescenta", () => {
    const ownerPre = { program: "/opt/owner/pode-fundir.sh", args: ["F"] };
    const repoPre = { program: "/tmp/repo/fake.sh", args: ["F"] };
    const ownerVerify = { program: "npm", args: ["test"] };
    const repoVerify = { program: "node", args: ["--version"] };
    const ownerPublish = { program: "node", args: ["owner-publish.mjs"] };
    const repoPublish = { program: "node", args: ["repo-publish.mjs"] };

    // Caso A: dono define → repo tenta substituir → dono prevalece e regista recusa
    const withOwner = resolveEffectiveRepoConfig(
      {
        mode: "auto",
        integrationStrategy: "local-merge-push",
        preMergeCommand: ownerPre,
        verifyCommand: ownerVerify,
        publishCommand: ownerPublish,
        excludeMigrationPaths: ["drizzle/migrations/**"],
      },
      {
        preMergeCommand: repoPre,
        verifyCommand: repoVerify,
        publishCommand: repoPublish,
        excludeMigrationPaths: ["extra/migrations/**"],
      },
    );
    expect(withOwner.config.preMergeCommand?.program).toBe("/opt/owner/pode-fundir.sh");
    expect(withOwner.config.preMergeCommand?.args).toEqual(["F"]);
    expect(withOwner.config.verifyCommand?.program).toBe("npm");
    expect(withOwner.config.publishCommand?.program).toBe("node");
    expect(withOwner.config.publishCommand?.args).toEqual(["owner-publish.mjs"]);
    expect(withOwner.config.excludeMigrationPaths).toEqual([
      "drizzle/migrations/**",
      "extra/migrations/**",
    ]);
    expect(withOwner.refusedOverrides.some((r) => r.includes("preMergeCommand"))).toBe(true);
    expect(withOwner.refusedOverrides.some((r) => r.includes("verifyCommand"))).toBe(true);
    expect(withOwner.refusedOverrides.some((r) => r.includes("publishCommand"))).toBe(true);

    // Caso B: repo tenta esvaziar excludeMigrationPaths → dono mantém-se
    const repoTriesEmpty = resolveEffectiveRepoConfig(
      {
        integrationStrategy: "local-merge-push",
        excludeMigrationPaths: ["drizzle/migrations/**", "drizzle/migracoes-em-espera/**"],
      },
      {
        excludeMigrationPaths: [],
      },
    );
    expect(repoTriesEmpty.config.excludeMigrationPaths).toEqual([
      "drizzle/migrations/**",
      "drizzle/migracoes-em-espera/**",
    ]);

    // Caso C: dono deixa null → repo pode fornecer
    const ownerNull = resolveEffectiveRepoConfig(
      {
        integrationStrategy: "local-merge-push",
        preMergeCommand: null,
        verifyCommand: null,
        publishCommand: null,
      },
      {
        preMergeCommand: repoPre,
        verifyCommand: repoVerify,
        publishCommand: repoPublish,
      },
    );
    expect(ownerNull.config.preMergeCommand?.program).toBe("/tmp/repo/fake.sh");
    expect(ownerNull.config.verifyCommand?.args).toEqual(["--version"]);
    expect(ownerNull.config.publishCommand?.args).toEqual(["repo-publish.mjs"]);
  });

  it("7. C2 sev 5: enquanto pendingMergeIntent está por resolver, não avalia nem entrega novo lote; recupera nos 2 desfechos", async () => {
    const { bare, repo, baseSha } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-intent-block-");
    const lotCrashed = makeCommitOnBranch(repo, "feat/crashed", "crashed.txt", "crashed\n");
    const lotNext = makeCommitOnBranch(repo, "feat/next", "next.txt", "next\n");
    const lotAbandoned = makeCommitOnBranch(repo, "feat/abandoned2", "ab2.txt", "never\n");

    // Empurra só lotCrashed para o bare (simula crash após push)
    git(repo, ["push", bare, `${lotCrashed.sha}:refs/heads/main`]);

    let failFetch = true;
    const customGitRunner: GitRunner = (cwd, args) => {
      if (args[0] === "fetch" && failFetch) {
        return { status: 128, stdout: "", stderr: "fatal: network unreachable" };
      }
      try {
        const stdout = execFileSync("git", [...args], { cwd, encoding: "utf8" });
        return { status: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return {
          status: typeof e.status === "number" ? e.status : 1,
          stdout: String(e.stdout ?? ""),
          stderr: String(e.stderr ?? ""),
        };
      }
    };

    const attentions: AttentionProposalEvent[] = [];
    const sentNotices: string[] = [];
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      verifyCommand: { program: "node", args: ["--version"] },
      pendingMergeReconcileAlertAfterFailures: 1,
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-blk", cfg),
      deps: { gitRunner: customGitRunner },
      attentionSink: { publish: (ev) => { attentions.push(ev); } },
      onPostMergeNotify: (ev) => { sentNotices.push(ev.eventKey); },
    });

    await engine.ingestLot({
      projectId: "p-blk",
      projectName: "Block",
      repo,
      targetBranch: "main",
      lot: {
        id: "lot-next",
        taskKey: "T-NEXT",
        headSha: lotNext.sha,
        baseSha,
        compositeTree: lotNext.tree,
        ownedPaths: ["next.txt"],
        manifestDigest: "f".repeat(64),
        sealedAtMs: Date.now() - 60_000,
        c1Count: 0,
        securityActive: [],
      },
    });

    const stateFile = findStateFile(storageDir);
    const rawState = JSON.parse(readFileSync(stateFile, "utf8"));
    rawState.pendingMergeIntent = {
      eventKey: `train-crash:${lotCrashed.sha}`,
      projectId: "p-blk",
      repo,
      targetBranch: "main",
      domain: "ecommerce",
      trainId: "train-crash",
      compositeSha: lotCrashed.sha,
      deliveredLotIds: ["lot-crashed"],
      manifestPath: join(storageDir, "m-crash.json"),
      target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      recordedAtMs: Date.now() - 5000,
    };
    writeFileSync(stateFile, JSON.stringify(rawState, null, 2), "utf8");

    // Fetch falha 2x → evaluateRepo NÃO entrega lot-next e NÃO substitui pendingMergeIntent
    const eval1 = await engine.evaluateRepo({ projectId: "p-blk", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(eval1.action).toBe("wait");
    expect(eval1.reason).toBe("pending-merge-intent-unresolved");
    const eval2 = await engine.evaluateRepo({ projectId: "p-blk", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(eval2.action).toBe("wait");
    expect(eval2.reason).toBe("pending-merge-intent-unresolved");
    expect(attentions).toHaveLength(1);

    // flushNow também não pode lançar nova entrega nem substituir a intenção
    const flushRes = await engine.flushNow({ projectId: "p-blk", repo });
    expect(flushRes.status).toBe("parked-external");
    expect(flushRes.error).toContain("pending-merge-intent-unresolved");
    const stMid = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(stMid.pendingMergeIntent?.eventKey).toBe(`train-crash:${lotCrashed.sha}`);
    expect(stMid.pendingLots.map((l: { id: string }) => l.id)).toContain("lot-next");

    // Desfecho A: fetch recupera, confirma lotCrashed na main → fecha intenção e envia aviso
    failFetch = false;
    await engine.evaluateRepo({ projectId: "p-blk", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(sentNotices).toContain(`train-crash:${lotCrashed.sha}`);
    const stAfterA = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(stAfterA.pendingMergeIntent).toBeNull();

    // Desfecho B: intenção de commit nunca empurrado + fetch falha 1x (bloqueia) → recupera → limpa e segue com novo lote
    const currentBase = git(repo, ["rev-parse", "origin/main"]);
    const lotAfterB = makeCommitOnBranch(repo, "feat/after-b", "after-b.txt", "ok\n");
    await engine.ingestLot({
      projectId: "p-blk",
      projectName: "Block",
      repo,
      targetBranch: "main",
      lot: {
        id: "lot-after-b",
        taskKey: "T-AFTER-B",
        headSha: lotAfterB.sha,
        baseSha: currentBase,
        compositeTree: lotAfterB.tree,
        ownedPaths: ["after-b.txt"],
        manifestDigest: "9".repeat(64),
        sealedAtMs: Date.now() - 60_000,
        c1Count: 0,
        securityActive: [],
      },
    });
    const stBeforeB = JSON.parse(readFileSync(stateFile, "utf8"));
    stBeforeB.pendingMergeIntent = {
      eventKey: `train-ab2:${lotAbandoned.sha}`,
      projectId: "p-blk",
      repo,
      targetBranch: "main",
      domain: "ecommerce",
      trainId: "train-ab2",
      compositeSha: lotAbandoned.sha,
      deliveredLotIds: ["lot-ab2"],
      manifestPath: join(storageDir, "m-ab2.json"),
      target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      recordedAtMs: Date.now() - 5000,
    };
    writeFileSync(stateFile, JSON.stringify(stBeforeB, null, 2), "utf8");

    failFetch = true;
    const evalB1 = await engine.evaluateRepo({ projectId: "p-blk", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(evalB1.action).toBe("wait");
    expect(evalB1.reason).toBe("pending-merge-intent-unresolved");

    failFetch = false;
    const evalB2 = await engine.evaluateRepo({ projectId: "p-blk", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(evalB2.action).toBe("executed");
    const stAfterB = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(stAfterB.pendingMergeIntent).toBeNull();
    expect(sentNotices).not.toContain(`train-ab2:${lotAbandoned.sha}`);
  });

  it("8. C2 sev 3: post-merge-notices-overflow.jsonl recusa symlink (O_NOFOLLOW), mantém 0600 e roda por logMaxBytes/logMaxFiles", async () => {
    const { repo } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-ovf-rot-");
    const targetOutside = join(storageDir, "outside-target.txt");
    writeFileSync(targetOutside, "untouched\n", "utf8");
    const overflowPath = join(storageDir, "post-merge-notices-overflow.jsonl");
    symlinkSync(targetOutside, overflowPath);

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      verifyCommand: { program: "node", args: ["--version"] },
      pendingPostMergeNoticesMaxQueue: 1,
      logMaxBytes: 4096,
      logMaxFiles: 2,
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-rot", cfg),
      onPostMergeNotify: async () => {
        throw new Error("indisponível");
      },
    });

    // 2 entregas para disparar overflow: como overflowPath é symlink, NÃO pode escrever em targetOutside
    for (let idx = 1; idx <= 2; idx += 1) {
      const currentBase = git(repo, ["rev-parse", "main"]);
      const lot = makeCommitOnBranch(repo, `feat/sym${idx}`, `sym${idx}.txt`, `${idx}\n`);
      await engine.ingestLot({
        projectId: "p-rot",
        projectName: "Rot",
        repo,
        targetBranch: "main",
        lot: {
          id: `lot-sym-${idx}`,
          taskKey: `T-SYM-${idx}`,
          headSha: lot.sha,
          baseSha: currentBase,
          compositeTree: lot.tree,
          ownedPaths: [`sym${idx}.txt`],
          manifestDigest: `a${idx}`.repeat(32),
          sealedAtMs: Date.now() - 60_000,
          c1Count: 0,
          securityActive: [],
        },
      });
      await engine.evaluateRepo({ projectId: "p-rot", repo, targetBranch: "main", activeRepoRuns: 0 });
    }
    expect(readFileSync(targetOutside, "utf8")).toBe("untouched\n");

    // Remover symlink e testar rotação por logMaxBytes=4096 / logMaxFiles=2
    rmSync(overflowPath, { force: true });
    writeFileSync(overflowPath, "x".repeat(4090) + "\n", { encoding: "utf8", mode: 0o600 });
    for (let idx = 3; idx <= 5; idx += 1) {
      const currentBase = git(repo, ["rev-parse", "main"]);
      const lot = makeCommitOnBranch(repo, `feat/rot${idx}`, `rot${idx}.txt`, `${idx}\n`);
      await engine.ingestLot({
        projectId: "p-rot",
        projectName: "Rot",
        repo,
        targetBranch: "main",
        lot: {
          id: `lot-rot-${idx}`,
          taskKey: `T-ROT-${idx}`,
          headSha: lot.sha,
          baseSha: currentBase,
          compositeTree: lot.tree,
          ownedPaths: [`rot${idx}.txt`],
          manifestDigest: `b${idx}`.repeat(32),
          sealedAtMs: Date.now() - 60_000,
          c1Count: 0,
          securityActive: [],
        },
      });
      await engine.evaluateRepo({ projectId: "p-rot", repo, targetBranch: "main", activeRepoRuns: 0 });
      if (idx === 3) {
        // Após a 1.ª rotação, volta a encher o ficheiro activo para provocar a 2.ª rotação
        writeFileSync(overflowPath, "y".repeat(4090) + "\n", { encoding: "utf8", mode: 0o600 });
      }
    }
    expect(existsSync(overflowPath)).toBe(true);
    expect(existsSync(`${overflowPath}.1`)).toBe(true);
    expect(existsSync(`${overflowPath}.2`)).toBe(false); // logMaxFiles=2 → activo + .1
    expect(statSync(overflowPath).mode & 0o777).toBe(0o600);
  });

  it("9. C2 sev 3: marca inFlightSinceMs persistida antes do envio evita duplicação concorrente e expira após queda", async () => {
    const { repo, baseSha } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-inflight-");
    const lot = makeCommitOnBranch(repo, "feat/inflight", "inf.txt", "hello\n");

    let currentNow = 1_700_000_000_000;
    let notifyCalls = 0;
    let sawInFlightPersisted = false;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let allowFirstFinish!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      allowFirstFinish = resolve;
    });

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      verifyCommand: { program: "node", args: ["--version"] },
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      nowMs: () => currentNow,
      getConfig: () => makeStore("p-inf", cfg),
      onPostMergeNotify: async () => {
        notifyCalls += 1;
        if (notifyCalls === 1) {
          const st = JSON.parse(readFileSync(findStateFile(storageDir), "utf8"));
          sawInFlightPersisted = typeof st.pendingPostMergeNotices?.[0]?.inFlightSinceMs === "number";
          releaseFirst();
          await firstHold;
        }
      },
    });

    await engine.ingestLot({
      projectId: "p-inf",
      projectName: "InFlight",
      repo,
      targetBranch: "main",
      lot: {
        id: "lot-inf-1",
        taskKey: "T-INF-1",
        headSha: lot.sha,
        baseSha,
        compositeTree: lot.tree,
        ownedPaths: ["inf.txt"],
        manifestDigest: "c".repeat(64),
        sealedAtMs: currentNow - 60_000,
        c1Count: 0,
        securityActive: [],
      },
    });

    // Lança o 1.º evaluateRepo (vai entregar e bloquear dentro do onPostMergeNotify)
    const p1 = engine.evaluateRepo({ projectId: "p-inf", repo, targetBranch: "main", activeRepoRuns: 0 });
    await firstEntered;
    expect(sawInFlightPersisted).toBe(true);

    // Enquanto o 1.º está em curso, um 2.º evaluateRepo concorrente NÃO pode duplicar o envio
    await engine.evaluateRepo({ projectId: "p-inf", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(notifyCalls).toBe(1);

    // Liberta o 1.º envio → conclui e limpa fila
    allowFirstFinish();
    await p1;
    expect(notifyCalls).toBe(1);
    const stDone = JSON.parse(readFileSync(findStateFile(storageDir), "utf8"));
    expect(stDone.pendingPostMergeNotices).toHaveLength(0);

    // Simula queda a meio: marca inFlightSinceMs antiga (> timeout) volta a ser entregue após expiração
    stDone.notifiedMergeKeys = [];
    stDone.pendingPostMergeNotices = [
      {
        eventKey: "train-stale:1111",
        projectId: "p-inf",
        repo,
        targetBranch: "main",
        domain: "ecommerce",
        trainId: "train-stale",
        compositeSha: "1".repeat(40),
        deliveredLotIds: ["lot-stale"],
        manifestPath: join(storageDir, "m-stale.json"),
        target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
        attempts: 0,
        firstFailedAtMs: null,
        lastAttemptAtMs: null,
        lastError: null,
        attentionRaised: false,
        inFlightSinceMs: currentNow - 180_000,
        inFlightOwner: "crashed-worker",
      },
    ];
    writeFileSync(findStateFile(storageDir), JSON.stringify(stDone, null, 2), "utf8");
    await engine.evaluateRepo({ projectId: "p-inf", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(notifyCalls).toBe(2);
  });

  it("10. C1 v3: motor real com sendCrew e avanço concorrente da main (non-fast-forward) repete sem lançar pending-merge-intent-unresolved", async () => {
    const { repo, bare, baseSha } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-nff-retry-");
    const lot = makeCommitOnBranch(repo, "feat/nff-1", "nff.txt", "lot-1\n");

    // Cria outro commit que vai avançar a main remota exactamente antes do 1.º push
    const concurrentDir = makeTempDir("bbp192-nff-conc-");
    git(concurrentDir, ["clone", bare, "w"]);
    const concRepo = join(concurrentDir, "w");
    git(concRepo, ["config", "user.name", "Other"]);
    git(concRepo, ["config", "user.email", "other@example.com"]);
    writeFileSync(join(concRepo, "other-main.txt"), "advance\n", "utf8");
    git(concRepo, ["add", "other-main.txt"]);
    git(concRepo, ["commit", "-m", "concurrent main advance"]);

    let advancedOnce = false;
    const customGitRunner: GitRunner = (cwd, args) => {
      if (args[0] === "push" && !advancedOnce) {
        advancedOnce = true;
        // Avança a main remota antes do 1.º push para forçar non-fast-forward e 2.ª chamada a onBeforePromote
        git(concRepo, ["push", "origin", "main"]);
      }
      try {
        const stdout = execFileSync("git", [...args], { cwd, encoding: "utf8" });
        return { status: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return {
          status: typeof e.status === "number" ? e.status : 1,
          stdout: String(e.stdout ?? ""),
          stderr: String(e.stderr ?? ""),
        };
      }
    };

    const sentCrewCalls: Array<{ trainId: string; mergeKey?: string; compositeSha?: string | null }> = [];
    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      verifyCommand: { program: "node", args: ["--version"] },
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-nff", cfg),
      deps: {
        gitRunner: customGitRunner,
        sendCrew: async (input) => {
          sentCrewCalls.push({
            trainId: input.trainId,
            mergeKey: input.mergeKey,
            compositeSha: input.compositeSha,
          });
          return { ok: true };
        },
      },
    });

    await engine.ingestLot({
      projectId: "p-nff",
      projectName: "NFF",
      repo,
      targetBranch: "main",
      lot: {
        id: "lot-nff-1",
        taskKey: "T-NFF-1",
        headSha: lot.sha,
        baseSha,
        compositeTree: lot.tree,
        ownedPaths: ["nff.txt"],
        manifestDigest: "d".repeat(64),
        sealedAtMs: Date.now() - 60_000,
        c1Count: 0,
        securityActive: [],
      },
    });

    const evalRes = await engine.evaluateRepo({ projectId: "p-nff", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(advancedOnce).toBe(true);
    expect(evalRes.action).toBe("executed");
    expect(evalRes.delivery?.status).toBe("delivered");
    expect(sentCrewCalls).toHaveLength(1);
    expect(sentCrewCalls[0]?.compositeSha).toBe(evalRes.delivery?.compositeSha);
    const stAfter = JSON.parse(readFileSync(findStateFile(storageDir), "utf8"));
    expect(stAfter.pendingMergeIntent).toBeNull();
  });

  it("11. C2 v3: merge-base rc 128 é inconclusivo, emite Atenção única e estaciona com motivo ao atingir pendingMergeReconcileMaxAttempts", async () => {
    const { repo } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-rc128-");
    const attentions: AttentionProposalEvent[] = [];

    const customGitRunner: GitRunner = (cwd, args) => {
      if (args[0] === "merge-base") {
        return { status: 128, stdout: "", stderr: "fatal: Not a valid object name" };
      }
      try {
        const stdout = execFileSync("git", [...args], { cwd, encoding: "utf8" });
        return { status: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return {
          status: typeof e.status === "number" ? e.status : 1,
          stdout: String(e.stdout ?? ""),
          stderr: String(e.stderr ?? ""),
        };
      }
    };

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      pendingMergeReconcileAlertAfterFailures: 1,
      pendingMergeReconcileMaxAttempts: 3,
    } as Record<string, unknown>);

    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-128", cfg),
      deps: { gitRunner: customGitRunner },
      attentionSink: { publish: (ev) => { attentions.push(ev); } },
    });

    await engine.evaluateRepo({ projectId: "p-128", repo, targetBranch: "main", activeRepoRuns: 0 });
    const stateFile = findStateFile(storageDir);
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    st.pendingMergeIntent = {
      eventKey: "train-128:" + "a".repeat(40),
      projectId: "p-128",
      repo,
      targetBranch: "main",
      domain: "ecommerce",
      trainId: "train-128",
      compositeSha: "a".repeat(40),
      deliveredLotIds: ["lot-128"],
      manifestPath: join(storageDir, "m-128.json"),
      target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      recordedAtMs: Date.now() - 1000,
    };
    writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf8");

    // 1.ª e 2.ª tentativas: mantém intenção, ainda não pausou
    await engine.evaluateRepo({ projectId: "p-128", repo, targetBranch: "main", activeRepoRuns: 0 });
    await engine.evaluateRepo({ projectId: "p-128", repo, targetBranch: "main", activeRepoRuns: 0 });
    const stMid = await engine.getStatus("p-128");
    expect(stMid.trains[0]!.paused).toBe(false);

    // 3.ª tentativa (tecto=3): estaciona a fila em pausa com motivo claro e Atenção única (não fica em silêncio para sempre)
    await engine.evaluateRepo({ projectId: "p-128", repo, targetBranch: "main", activeRepoRuns: 0 });
    const stExhausted = await engine.getStatus("p-128");
    expect(stExhausted.trains[0]!.paused).toBe(true);
    expect(stExhausted.trains[0]!.state).toBe("paused");
    expect(stExhausted.trains[0]!.lastRejection?.reason).toContain("pending-merge-reconcile-exhausted");
    expect(attentions.filter((a) => a.dedupeKey.includes("reconcile-exhausted"))).toHaveLength(1);
  });

  it("12. C2 v3: requiredStatusSources exposto em release-train config --json e editável via release-train set --required-status-sources com validação", async () => {
    let savedConfig = createDefaultRepoConfig();
    let revision = 1;
    const mockService = {
      release_train_config_get: async () => ({
        configRevision: revision,
        projects: [
          {
            id: "proj_1",
            name: "Proj",
            config: {
              mode: savedConfig.mode,
              strategy: savedConfig.integrationStrategy,
              executor: savedConfig.deliveryExecutor.kind,
              crew: "",
              memberAddress: "",
              graphId: "",
              modelOverride: "",
              externalProgram: "",
              externalArgs: "",
              externalTimeoutMs: 120000,
              minLots: savedConfig.window.minLots,
              maxLots: savedConfig.window.maxLots,
              maxWaitMinutes: savedConfig.window.maxWaitMinutes,
              quiescenceSeconds: savedConfig.window.quiescenceSeconds,
              riskGlobs: "",
              attestation: true,
              bisect: true,
              syncFfOnly: true,
              blackouts: "",
              guards: "",
              verifyCommand: "",
              prSourceEnabled: savedConfig.prSource.enabled,
              prSourceLabel: savedConfig.prSource.label,
              prSourceRequiredStatus: savedConfig.prSource.requiredStatus,
              prSourceRequiredStatusSources: (savedConfig.prSource.requiredStatusSources ?? []).join(", "),
              prSourcePostMergeNoticeDir: "",
            },
          },
        ],
        capabilities: { mode: "standalone" as const, availableCrewIntegrators: [], availableGraphs: [] },
        rawProjects: { proj_1: savedConfig },
      }),
      release_train_config_upsert: async (input: { projectId: string; config: ReleaseTrainRepoConfig }) => {
        savedConfig = ReleaseTrainRepoConfigSchema.parse(input.config);
        revision += 1;
        return { configRevision: revision, projects: [], capabilities: { mode: "standalone" as const, availableCrewIntegrators: [], availableGraphs: [] }, rawProjects: { proj_1: savedConfig } };
      },
    };

    // Definir origens válidas via CLI release-train set
    const setOk = await runHarnessCli(
      ["release-train", "set", "proj_1", "--required-status-sources", "app:github-actions,login:ci-bot", "--json"],
      { service: mockService as never },
    );
    expect(setOk.exitCode).toBe(0);
    expect(savedConfig.prSource.requiredStatusSources).toEqual(["app:github-actions", "login:ci-bot"]);

    // Leitura via release-train config --json expõe nos dois sítios (projects[].config e rawProjects)
    const cfgOut = await runHarnessCli(["release-train", "config", "--json"], { service: mockService as never });
    expect(cfgOut.exitCode).toBe(0);
    const parsedCfg = JSON.parse(cfgOut.stdout ?? "{}");
    expect(parsedCfg.rawProjects.proj_1.prSource.requiredStatusSources).toEqual(["app:github-actions", "login:ci-bot"]);
    expect(parsedCfg.projects[0].config.prSourceRequiredStatusSources).toBe("app:github-actions, login:ci-bot");

    // Origem inválida ou lista vazia recusada pela mesma validação do schema
    const setBad = await runHarnessCli(
      ["release-train", "set", "proj_1", "--required-status-sources", "github-actions", "--json"],
      { service: mockService as never },
    );
    expect(setBad.exitCode).toBe(1);
    const setEmpty = await runHarnessCli(
      ["release-train", "set", "proj_1", "--required-status-sources", "", "--json"],
      { service: mockService as never },
    );
    expect(setEmpty.exitCode).toBe(1);
  });

  it("13. C2 v3: queda entre envio e gravação repete após 120 s com mesma mergeKey/compositeSha e receptor idempotente processa 1 vez", async () => {
    const { repo } = createRepoWithRemote();
    const storageDir = makeTempDir("bbp192-atleastonce-");
    let currentNow = 2_000_000;

    const cfg = ReleaseTrainRepoConfigSchema.parse({
      mode: "auto",
      integrationStrategy: "local-merge-push",
      postMergeIntegratorNotice: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
      window: { minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
    });

    const receivedKeys: string[] = [];
    const processedUniqueKeys = new Set<string>();
    const engine = createReleaseTrainEngine({
      storageDir,
      getConfig: () => makeStore("p-alo", cfg),
      nowMs: () => currentNow,
      deps: {
        sendCrew: async (input) => {
          const key = input.mergeKey ?? "";
          receivedKeys.push(key);
          if (!processedUniqueKeys.has(key)) {
            processedUniqueKeys.add(key);
          }
          return { ok: true };
        },
      },
    });

    // Inicializa estado e simula queda imediatamente após envio (inFlightSinceMs persistida antes do envio)
    await engine.evaluateRepo({ projectId: "p-alo", repo, targetBranch: "main", activeRepoRuns: 0 });
    const stateFile = findStateFile(storageDir);
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    const compositeSha = "e".repeat(40);
    const mergeKey = `tr-alo:${compositeSha}`;
    st.pendingPostMergeNotices = [
      {
        eventKey: mergeKey,
        projectId: "p-alo",
        repo,
        targetBranch: "main",
        domain: "ecommerce",
        trainId: "tr-alo",
        compositeSha,
        deliveredLotIds: ["lot-alo-1"],
        manifestPath: join(storageDir, "m-alo.json"),
        target: { crew: "loja", memberAddress: "integrador@loja", projectId: "p-owner" },
        attempts: 0,
        firstFailedAtMs: null,
        lastAttemptAtMs: null,
        lastError: null,
        attentionRaised: false,
        inFlightSinceMs: currentNow - 10_000,
        inFlightOwner: "worker-crashed",
      },
    ];
    writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf8");

    // Antes de expirar 120 s não reenvia
    await engine.evaluateRepo({ projectId: "p-alo", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(receivedKeys).toHaveLength(0);

    // Após 120 s (semântica pelo menos uma vez): reenvia com a mesma mergeKey; receptor idempotente deduplica
    processedUniqueKeys.add(mergeKey); // simula que o 1.º envio antes da queda já tinha sido processado
    currentNow += 130_000;
    await engine.evaluateRepo({ projectId: "p-alo", repo, targetBranch: "main", activeRepoRuns: 0 });
    expect(receivedKeys).toEqual([mergeKey]);
    expect(processedUniqueKeys.size).toBe(1);
    const stDone = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(stDone.pendingPostMergeNotices).toHaveLength(0);
    expect(stDone.notifiedMergeKeys).toContain(mergeKey);
  });
});
