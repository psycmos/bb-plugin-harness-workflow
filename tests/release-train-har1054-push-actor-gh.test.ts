// HAR-1054 · diagnosePushActor não chama `gh` real para remotos locais; createHarnessService aceita dublê.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnosePushActor } from "../src/release-train/push-actor";
import { createHarnessService } from "../server";
import { createHarnessStore } from "../src/server/storage";
import { ReleaseTrainRepoConfigSchema } from "../src/release-train";

function makeKv() {
  const data = new Map<string, string>();
  return {
    async get(key: string) { return data.get(key) ?? null; },
    async set(key: string, value: string) { data.set(key, value); },
    async delete(key: string) { data.delete(key); },
    async list() { return [...data.keys()]; },
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function localRepo(remoteUrl: string): string {
  const dir = mkdtempSync(join(tmpdir(), "har1054-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  return dir;
}

describe("HAR-1054 push-actor sem gh real", () => {
  it("remoto local sem runGh injectado: não executa gh e devolve login null", async () => {
    const repo = localRepo("/tmp/some/local/remote.git");
    const bin = mkdtempSync(join(tmpdir(), "har1054-bin-"));
    dirs.push(bin);
    const marker = join(bin, "called");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch "${marker}"\necho '{"login":"real"}'\n`, { mode: 0o755 });
    const prev = process.env.PATH;
    process.env.PATH = `${bin}:${prev}`;
    try {
      const res = await diagnosePushActor({ repo });
      expect(res.login).toBeNull();
      expect(res.canPush).toBe(false);
    } finally {
      process.env.PATH = prev;
    }
    expect(existsSync(marker)).toBe(false);
  });

  it("remoto local com runGh injectado continua a usar o dublê", async () => {
    const repo = localRepo("/tmp/some/local/remote.git");
    const runGh = vi.fn(async () => ({ status: 0, stdout: JSON.stringify({ login: "octo" }), stderr: "" }));
    const res = await diagnosePushActor({ repo, deps: { runGh } });
    expect(res.login).toBe("octo");
    expect(runGh).toHaveBeenCalledTimes(1);
  });

  it("remoto GitHub com runGh injectado consulta user e repo", async () => {
    const repo = localRepo("https://github.com/acme/widget.git");
    const runGh = vi.fn(async (args: readonly string[]) =>
      args[1] === "user"
        ? { status: 0, stdout: JSON.stringify({ login: "octo" }), stderr: "" }
        : { status: 0, stdout: JSON.stringify({ permissions: { push: true, admin: false } }), stderr: "" },
    );
    const res = await diagnosePushActor({ repo, deps: { runGh } });
    expect(res).toMatchObject({ login: "octo", canPush: true, canAdmin: false });
  });

  it("createHarnessService.release_train_status usa o diagnosePushActor injectado", async () => {
    const root = mkdtempSync(join(tmpdir(), "har1054-svc-"));
    dirs.push(root);
    const bare = join(root, "origin.git");
    const repo = join(root, "work");
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    mkdirSync(bare);
    mkdirSync(repo);
    git(bare, ["init", "--bare", "--initial-branch=main"]);
    git(repo, ["init", "--initial-branch=main"]);
    git(repo, ["config", "user.name", "T"]);
    git(repo, ["config", "user.email", "t@example.com"]);
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["remote", "add", "origin", bare]);
    git(repo, ["push", "-u", "origin", "main"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-B", "pr-1", baseSha]);
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, ["add", "a.ts"]);
    git(repo, ["commit", "-m", "pr"]);
    const headSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    git(repo, ["push", "origin", `${headSha}:refs/pull/1/head`]);

    const stub = vi.fn(async () => ({
      login: "stub",
      canPush: true,
      canAdmin: false,
      credentialHelper: null,
      remoteHasEmbeddedIdentity: false,
      overrides: false,
    }));
    const svc = createHarnessService({
      store: createHarnessStore(makeKv()),
      storageDir: mkdtempSync(join(tmpdir(), "har1054-rt-")),
      diagnosePushActor: stub,
      prSourceDeps: {
        fetchOpenPrs: async () => ({
          prs: [
            {
              number: 1,
              title: "PR #1",
              url: "https://github.com/acme/demo/pull/1",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              headRefOid: headSha,
              baseRefOid: baseSha,
              headRefName: "pr-1",
              baseRefName: "main",
              authorAssociation: "OWNER",
              authorLogin: "alice",
              labels: ["ready"],
              statusRollupHeadOid: headSha,
              statusRollupState: "SUCCESS",
              statusChecks: [{ name: "ci-green", state: "COMPLETED", conclusion: "SUCCESS", appSlug: "github-actions" }],
            } as never,
          ],
          scanComplete: true,
        }),
        getPrChangedFiles: async () => [{ filename: "a.ts", additions: 1, deletions: 0 }],
        removePrLabel: async () => undefined,
        commentOnPr: async () => undefined,
      },
    });
    await svc.release_train_config_upsert({
      projectId: "p1",
      repo,
      config: ReleaseTrainRepoConfigSchema.parse({
        mode: "propose",
        verifyCommand: { program: "node", args: ["-v"], timeoutMs: 10_000 },
        prSource: { enabled: true },
      }),
    });
    await svc.scanPrSourcesOnce({ projectId: "p1" });
    const status = await svc.release_train_status({ projectId: "p1" });
    expect(stub).toHaveBeenCalled();
    expect(status.trains[0]?.pushActor?.login).toBe("stub");
    svc.stopPrSourceScanner();
  });
});
