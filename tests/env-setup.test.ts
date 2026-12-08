import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";

const repoRoot = process.cwd();
const hookPath = join(repoRoot, ".bb-env-setup.sh");
const zeroLeaksScriptPath = join(repoRoot, "scripts", "check-zero-leaks.mjs");

const fixturePackageJson = JSON.stringify({ name: "fixture-pkg", version: "1.0.0" }, null, 2) + "\n";
const fixtureLockJson = JSON.stringify({ name: "fixture-pkg", lockfileVersion: 3 }, null, 2) + "\n";

interface RecordedCall {
  cwd: string;
  args: string[];
  nodeEnv: string | null;
  npmConfigOmit: string | null;
  npmConfigOnly: string | null;
  npmConfigProduction: string | null;
  npmConfigCache: string | null;
}

async function createInstrumentedBin(dir: string): Promise<{
  binDir: string;
  npmLogPath: string;
  pnpmLogPath: string;
}> {
  const binDir = join(dir, "bin");
  const npmLogPath = join(dir, "npm-calls.jsonl");
  const pnpmLogPath = join(dir, "pnpm-calls.log");
  await mkdir(binDir, { recursive: true });

  const fakeNpm = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const record = {
  cwd: process.cwd(),
  args: process.argv.slice(2),
  nodeEnv: process.env.NODE_ENV ?? null,
  npmConfigOmit: process.env.NPM_CONFIG_OMIT ?? process.env.npm_config_omit ?? null,
  npmConfigOnly: process.env.NPM_CONFIG_ONLY ?? process.env.npm_config_only ?? null,
  npmConfigProduction: process.env.NPM_CONFIG_PRODUCTION ?? process.env.npm_config_production ?? null,
  npmConfigCache: process.env.npm_config_cache ?? null,
};
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(record) + "\\n");
const exitCode = Number(process.env.FAKE_NPM_EXIT ?? "0");
if (exitCode === 0) {
  const nm = path.join(process.cwd(), "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(nm, ".installed-marker"), process.cwd() + "\\n");
}
process.exit(exitCode);
`;

  const fakePnpm = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.FAKE_PNPM_LOG, process.argv.slice(2).join(" ") + "\\n");
process.stderr.write("unexpected pnpm invocation\\n");
process.exit(99);
`;

  await writeFile(join(binDir, "npm"), fakeNpm, "utf8");
  await writeFile(join(binDir, "pnpm"), fakePnpm, "utf8");
  await chmod(join(binDir, "npm"), 0o755);
  await chmod(join(binDir, "pnpm"), 0o755);

  return { binDir, npmLogPath, pnpmLogPath };
}

async function seedValidProject(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(join(dir, "package.json"), fixturePackageJson, "utf8"),
    writeFile(join(dir, "package-lock.json"), fixtureLockJson, "utf8"),
  ]);
}

function runHook(
  cwd: string,
  opts: {
    binDir: string | null;
    npmLogPath: string;
    pnpmLogPath: string;
    fakeNpmExit?: number;
    extraEnv?: Record<string, string>;
    bashExecutable?: string;
    pathOverride?: string;
  },
) {
  const pathValue =
    opts.pathOverride !== undefined
      ? opts.pathOverride
      : opts.binDir
        ? `${opts.binDir}:${process.env.PATH ?? ""}`
        : "";
  const env: NodeJS.ProcessEnv = {
    HOME: cwd,
    PATH: pathValue,
    FAKE_NPM_LOG: opts.npmLogPath,
    FAKE_PNPM_LOG: opts.pnpmLogPath,
    FAKE_NPM_EXIT: String(opts.fakeNpmExit ?? 0),
    ...opts.extraEnv,
  };
  return spawnSync(opts.bashExecutable ?? "bash", [hookPath], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
}

async function readNpmCalls(logPath: string): Promise<RecordedCall[]> {
  try {
    const raw = await readFile(logPath, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as RecordedCall);
  } catch {
    return [];
  }
}

async function readPnpmLog(logPath: string): Promise<string> {
  try {
    return await readFile(logPath, "utf8");
  } catch {
    return "";
  }
}

describe(".bb-env-setup.sh contract", () => {
  it("runs npm ci with expected flags independently in two private directories without invoking pnpm", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-setup-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const dirA = join(sandbox, "worktree-a");
      const dirB = join(sandbox, "worktree-b");
      await Promise.all([seedValidProject(dirA), seedValidProject(dirB)]);

      const resA = runHook(dirA, { binDir, npmLogPath, pnpmLogPath });
      const resB = runHook(dirB, { binDir, npmLogPath, pnpmLogPath });

      expect(resA.status).toBe(0);
      expect(resB.status).toBe(0);

      const calls = await readNpmCalls(npmLogPath);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual({
        cwd: await realpath(dirA),
        args: ["ci", "--prefer-offline", "--no-audit", "--no-fund", "--include=dev"],
        nodeEnv: null,
        npmConfigOmit: null,
        npmConfigOnly: null,
        npmConfigProduction: null,
        npmConfigCache: null,
      });
      expect(calls[1]).toEqual({
        cwd: await realpath(dirB),
        args: ["ci", "--prefer-offline", "--no-audit", "--no-fund", "--include=dev"],
        nodeEnv: null,
        npmConfigOmit: null,
        npmConfigOnly: null,
        npmConfigProduction: null,
        npmConfigCache: null,
      });

      expect(await readPnpmLog(pnpmLogPath)).toBe("");
      expect(await readFile(join(dirA, "package-lock.json"), "utf8")).toBe(fixtureLockJson);
      expect(await readFile(join(dirB, "package-lock.json"), "utf8")).toBe(fixtureLockJson);

      const markerA = join(dirA, "node_modules", ".installed-marker");
      const markerB = join(dirB, "node_modules", ".installed-marker");
      await writeFile(markerA, "mutated-a\n");
      expect(await readFile(markerB, "utf8")).toBe(`${await realpath(dirB)}\n`);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("propagates non-zero exit codes from npm ci without swallowing failures", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-exit-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const workDir = join(sandbox, "worktree");
      await seedValidProject(workDir);

      const res = runHook(workDir, { binDir, npmLogPath, pnpmLogPath, fakeNpmExit: 42 });

      expect(res.status).toBe(42);
      expect(await readNpmCalls(npmLogPath)).toHaveLength(1);
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("clears production env overrides while preserving shared package cache configuration", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-cache-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const workDir = join(sandbox, "worktree");
      const sharedCache = join(sandbox, "shared-npm-cache");
      await Promise.all([seedValidProject(workDir), mkdir(sharedCache)]);

      const res = runHook(workDir, {
        binDir,
        npmLogPath,
        pnpmLogPath,
        extraEnv: {
          NODE_ENV: "production",
          npm_config_omit: "dev",
          NPM_CONFIG_ONLY: "prod",
          NPM_CONFIG_PRODUCTION: "true",
          npm_config_cache: sharedCache,
        },
      });

      expect(res.status).toBe(0);
      const calls = await readNpmCalls(npmLogPath);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        args: ["ci", "--prefer-offline", "--no-audit", "--no-fund", "--include=dev"],
        nodeEnv: null,
        npmConfigOmit: null,
        npmConfigOnly: null,
        npmConfigProduction: null,
        npmConfigCache: sharedCache,
      });
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it.each([
    ["omit=dev", "omit=dev\n"],
    ["only=prod and production=true", "only=prod\nproduction=true\n"],
  ])(
    "installs local devDependencies via real npm even when user npmrc sets %s",
    async (_label, npmrcContent) => {
      const sandbox = await mkdtemp(join(tmpdir(), "harness-env-omit-dev-"));
      try {
        const devToolDir = join(sandbox, "dev-tool");
        const workDir = join(sandbox, "worktree");
        const npmCacheDir = join(sandbox, "npm-cache");
        const userNpmrcPath = join(sandbox, "user.npmrc");
        const globalNpmrcPath = join(sandbox, "global.npmrc");
        const pnpmGuardBin = join(sandbox, "pnpm-guard-bin");
        const pnpmLogPath = join(sandbox, "pnpm-calls.log");

        await Promise.all([
          mkdir(devToolDir, { recursive: true }),
          mkdir(workDir, { recursive: true }),
          mkdir(npmCacheDir, { recursive: true }),
          mkdir(pnpmGuardBin, { recursive: true }),
        ]);

        const devToolPkg = JSON.stringify({ name: "dev-tool", version: "1.0.0" }, null, 2) + "\n";
        const projectPkg =
          JSON.stringify(
            {
              name: "fixture-omit-dev",
              version: "1.0.0",
              devDependencies: { "dev-tool": "file:../dev-tool" },
            },
            null,
            2,
          ) + "\n";
        const projectLock =
          JSON.stringify(
            {
              name: "fixture-omit-dev",
              version: "1.0.0",
              lockfileVersion: 3,
              requires: true,
              packages: {
                "": {
                  name: "fixture-omit-dev",
                  version: "1.0.0",
                  devDependencies: { "dev-tool": "file:../dev-tool" },
                },
                "../dev-tool": {
                  version: "1.0.0",
                  dev: true,
                },
                "node_modules/dev-tool": {
                  resolved: "../dev-tool",
                  link: true,
                },
              },
            },
            null,
            2,
          ) + "\n";

        const fakePnpm = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.FAKE_PNPM_LOG, process.argv.slice(2).join(" ") + "\\n");
process.stderr.write("unexpected pnpm invocation\\n");
process.exit(99);
`;

        await Promise.all([
          writeFile(join(devToolDir, "package.json"), devToolPkg, "utf8"),
          writeFile(join(workDir, "package.json"), projectPkg, "utf8"),
          writeFile(join(workDir, "package-lock.json"), projectLock, "utf8"),
          writeFile(userNpmrcPath, npmrcContent, "utf8"),
          writeFile(globalNpmrcPath, "", "utf8"),
          writeFile(join(pnpmGuardBin, "pnpm"), fakePnpm, "utf8"),
        ]);
        await chmod(join(pnpmGuardBin, "pnpm"), 0o755);

        const res = runHook(workDir, {
          binDir: pnpmGuardBin,
          npmLogPath: join(sandbox, "unused-npm.jsonl"),
          pnpmLogPath,
          extraEnv: {
            NPM_CONFIG_USERCONFIG: userNpmrcPath,
            NPM_CONFIG_GLOBALCONFIG: globalNpmrcPath,
            NPM_CONFIG_CACHE: npmCacheDir,
            npm_config_offline: "true",
          },
        });

        expect(res.status).toBe(0);
        expect(await readPnpmLog(pnpmLogPath)).toBe("");

        const devToolInstalledPkgPath = join(workDir, "node_modules", "dev-tool", "package.json");
        expect(existsSync(devToolInstalledPkgPath)).toBe(true);
        const installedDevPkg = JSON.parse(await readFile(devToolInstalledPkgPath, "utf8")) as {
          name: string;
          version: string;
        };
        expect(installedDevPkg).toEqual({ name: "dev-tool", version: "1.0.0" });
        expect(await readFile(join(workDir, "package-lock.json"), "utf8")).toBe(projectLock);
      } finally {
        await rm(sandbox, { recursive: true, force: true });
      }
    },
  );

  it("rejects missing package.json before invoking npm", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-no-pkg-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const workDir = join(sandbox, "worktree");
      await mkdir(workDir, { recursive: true });
      await writeFile(join(workDir, "package-lock.json"), fixtureLockJson, "utf8");

      const res = runHook(workDir, { binDir, npmLogPath, pnpmLogPath });

      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("package.json");
      expect(await readNpmCalls(npmLogPath)).toEqual([]);
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects missing package-lock.json before invoking npm", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-no-lock-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const workDir = join(sandbox, "worktree");
      await mkdir(workDir, { recursive: true });
      await writeFile(join(workDir, "package.json"), fixturePackageJson, "utf8");

      const res = runHook(workDir, { binDir, npmLogPath, pnpmLogPath });

      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("package-lock.json");
      expect(await readNpmCalls(npmLogPath)).toEqual([]);
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it.each(["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"])(
    "rejects ambiguous lockfile %s before invoking npm",
    async (competingLock) => {
      const sandbox = await mkdtemp(join(tmpdir(), "harness-env-ambiguous-"));
      try {
        const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
        const workDir = join(sandbox, "worktree");
        await seedValidProject(workDir);
        await writeFile(join(workDir, competingLock), "competing-lock\n", "utf8");

        const res = runHook(workDir, { binDir, npmLogPath, pnpmLogPath });

        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain(competingLock);
        expect(await readNpmCalls(npmLogPath)).toEqual([]);
        expect(await readPnpmLog(pnpmLogPath)).toBe("");
      } finally {
        await rm(sandbox, { recursive: true, force: true });
      }
    },
  );

  it("rejects symlinked node_modules pointing to a sentinel directory before any write", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-symlink-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const sentinelDir = join(sandbox, "sentinel-node-modules");
      const sentinelFile = join(sentinelDir, "sentinel.txt");
      const workDir = join(sandbox, "worktree");

      await mkdir(sentinelDir, { recursive: true });
      await writeFile(sentinelFile, "untouched-sentinel\n", "utf8");
      await seedValidProject(workDir);
      await symlink(sentinelDir, join(workDir, "node_modules"));

      const res = runHook(workDir, { binDir, npmLogPath, pnpmLogPath });

      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/symlink/i);
      expect(await readNpmCalls(npmLogPath)).toEqual([]);
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
      expect(await readdir(sentinelDir)).toEqual(["sentinel.txt"]);
      expect(await readFile(sentinelFile, "utf8")).toBe("untouched-sentinel\n");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects broken symlink and non-directory node_modules destinations before invoking npm", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-bad-nm-"));
    try {
      const { binDir, npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const brokenDir = join(sandbox, "broken-link");
      const regularFileDir = join(sandbox, "regular-file");
      await Promise.all([seedValidProject(brokenDir), seedValidProject(regularFileDir)]);

      await symlink(join(sandbox, "does-not-exist"), join(brokenDir, "node_modules"));
      await writeFile(join(regularFileDir, "node_modules"), "not-a-directory\n", "utf8");

      const resBroken = runHook(brokenDir, { binDir, npmLogPath, pnpmLogPath });
      const resFile = runHook(regularFileDir, { binDir, npmLogPath, pnpmLogPath });

      expect(resBroken.status).not.toBe(0);
      expect(resBroken.stderr).toMatch(/symlink/i);
      expect(resFile.status).not.toBe(0);
      expect(resFile.stderr).toMatch(/non-directory/i);
      expect(await readNpmCalls(npmLogPath)).toEqual([]);
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("fails cleanly when npm is missing from PATH", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-no-npm-"));
    try {
      const { npmLogPath, pnpmLogPath } = await createInstrumentedBin(sandbox);
      const workDir = join(sandbox, "worktree");
      await seedValidProject(workDir);

      const bashLookup = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" });
      expect(bashLookup.status).toBe(0);
      const bashExecutable = bashLookup.stdout.trim();

      const res = runHook(workDir, {
        binDir: null,
        npmLogPath,
        pnpmLogPath,
        bashExecutable,
        pathOverride: "",
      });

      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("npm");
      expect(await readNpmCalls(npmLogPath)).toEqual([]);
      expect(await readPnpmLog(pnpmLogPath)).toBe("");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("ships a leak-free hook, exposes the canonical verification script without pnpm, and rejects synthetic leak fixtures", async () => {
    const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.["verify:env-setup:check-zero-leaks"]).toBe(
      "vitest run tests/env-setup.test.ts tests/portability-and-zero-leaks.test.ts && node scripts/check-zero-leaks.mjs",
    );
    expect(pkg.scripts?.["verify:env-setup:check-zero-leaks"]).not.toMatch(/\bpnpm\b/);

    const hookSource = await readFile(hookPath, "utf8");
    expect(hookSource).not.toMatch(/(^|\s)pnpm(\s|$)/m);

    const sandbox = await mkdtemp(join(tmpdir(), "harness-env-leaks-"));
    try {
      await mkdir(join(sandbox, "scripts"), { recursive: true });
      await copyFile(zeroLeaksScriptPath, join(sandbox, "scripts", "check-zero-leaks.mjs"));
      await copyFile(hookPath, join(sandbox, ".bb-env-setup.sh"));

      expect(await scanRepositoryForLeaks(sandbox)).toEqual([]);

      const cleanRun = spawnSync(process.execPath, [join(sandbox, "scripts", "check-zero-leaks.mjs")], {
        cwd: sandbox,
        encoding: "utf8",
      });
      expect(cleanRun.status).toBe(0);
      expect(cleanRun.stdout).toContain("Zero-leak scan: 0 leak(s).");

      // Synthetic API-key-shaped fixture with zero real internal identifiers.
      const syntheticLeak = ["sk", "-", "9".repeat(24)].join("");
      await writeFile(join(sandbox, "synthetic-fixture.txt"), `probe=${syntheticLeak}\n`, "utf8");

      const leakyRun = spawnSync(process.execPath, [join(sandbox, "scripts", "check-zero-leaks.mjs")], {
        cwd: sandbox,
        encoding: "utf8",
      });
      expect(leakyRun.status).toBe(1);
      expect(leakyRun.stderr).toContain("Zero-leak scan: 1 leak(s).");
      expect(leakyRun.stderr).not.toContain(syntheticLeak);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
