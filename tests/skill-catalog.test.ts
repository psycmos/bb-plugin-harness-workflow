import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadSkillCatalog,
  resolveHarnessReleasesRoot,
  toPublicSkillCatalog,
  verifySkillEntryIntegrity,
  type SkillCatalogFs,
} from "../src/server/skill-catalog.js";
import { resolveDefaultSkillCatalogAuthorizedRoots } from "../server.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeBbStub(config: {
  environments: Record<string, Record<string, unknown>>;
  skillsByEnv: Record<string, unknown>;
  calls?: string[][];
}): (args: string[]) => Promise<string> {
  return async (args: string[]) => {
    config.calls?.push(args);
    if (args[0] === "environment" && args[1] === "show") {
      const envId = args[2] ?? "";
      const env = config.environments[envId];
      if (!env) {
        return JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "Environment not found" } });
      }
      return JSON.stringify(env);
    }
    if (args[0] === "skill" && args[1] === "list") {
      const envIdx = args.indexOf("--environment");
      const envId = envIdx >= 0 ? (args[envIdx + 1] ?? "") : "";
      const payload = config.skillsByEnv[envId];
      return typeof payload === "string" ? payload : JSON.stringify(payload ?? { skills: [] });
    }
    throw new Error(`Unexpected bb CLI invocation: ${args.join(" ")}`);
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("PR-CAT · loadSkillCatalog", () => {
  it("filters .trash entries and preserves distinct homonymous package and repository skills with verified SHA-256", async () => {
    const root = await makeTempDir("pr-cat-red-");
    const homeDir = join(root, "home");
    const repoDir = join(root, "repo-alpha");
    const pluginRoot = join(root, "plugins");

    const trashedFile = join(homeDir, ".claude", "skills", ".trash", "12345", "deploy", "SKILL.md");
    const packageFile = join(pluginRoot, "harness", "skills", "deploy", "SKILL.md");
    const repoFile = join(repoDir, ".agents", "skills", "deploy", "SKILL.md");

    await mkdir(join(homeDir, ".claude", "skills", ".trash", "12345", "deploy"), { recursive: true });
    await mkdir(join(pluginRoot, "harness", "skills", "deploy"), { recursive: true });
    await mkdir(join(repoDir, ".agents", "skills", "deploy"), { recursive: true });

    const trashedBytes = Buffer.from("# Trashed deploy skill\n", "utf8");
    const packageBytes = Buffer.from("# Package deploy skill\r\n", "utf8");
    const repoBytes = Buffer.from("# Repository deploy skill\n", "utf8");

    await writeFile(trashedFile, trashedBytes);
    await writeFile(packageFile, packageBytes);
    await writeFile(repoFile, repoBytes);

    const rawListPayload = {
      skills: [
        {
          id: "skill_trashed_01",
          name: "deploy",
          description: "Deleted skill lingering in .trash",
          scope: "provider-user",
          providers: ["claude-code"],
          filePath: trashedFile,
          pluginId: null,
        },
        {
          id: "skill_pkg_01",
          name: "deploy",
          description: "Packaged deploy skill",
          scope: "plugin",
          providers: [],
          filePath: packageFile,
          pluginId: "harness-workflow",
        },
        {
          id: "skill_repo_01",
          name: "deploy",
          description: "Repository deploy skill",
          scope: "provider-project",
          providers: ["codex", "claude-code"],
          filePath: repoFile,
          pluginId: null,
        },
      ],
    };

    // Raw listing is insufficient: it includes the .trash entry and has no SHA-256 provenance.
    expect(rawListPayload.skills).toHaveLength(3);
    expect(rawListPayload.skills.some((s) => s.filePath.includes("/.trash/"))).toBe(true);

    const calls: string[][] = [];
    const runBbJson = makeBbStub({
      calls,
      environments: {
        "env-alpha-1": {
          id: "env-alpha-1",
          projectId: "project-alpha",
          hostId: "host-local",
          path: repoDir,
          additionalPaths: [],
          status: "ready",
        },
      },
      skillsByEnv: { "env-alpha-1": rawListPayload },
    });

    const result = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-1",
      localHostId: "host-local",
      homeDir,
      authorizedRoots: { pluginRoots: [pluginRoot] },
      runBbJson,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(calls).toContainEqual([
      "skill",
      "list",
      "--project",
      "project-alpha",
      "--environment",
      "env-alpha-1",
      "--json",
    ]);

    expect(result.skills).toHaveLength(2);
    expect(result.skills.map((s) => s.id).sort()).toEqual(["skill_pkg_01", "skill_repo_01"]);
    expect(result.skills.every((s) => s.name === "deploy")).toBe(true);

    const pkg = result.skills.find((s) => s.id === "skill_pkg_01");
    const repo = result.skills.find((s) => s.id === "skill_repo_01");
    expect(pkg?.sha256).toBe(sha256Hex(packageBytes));
    expect(repo?.sha256).toBe(sha256Hex(repoBytes));

    expect(result.rejected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "skill_trashed_01", reason: "trashed_path" }),
      ]),
    );
  });

  it("withdraws duplicate IDs, incompatible providers, missing files, other project roots, and hash mismatches", async () => {
    const root = await makeTempDir("pr-cat-filters-");
    const repoAlpha = join(root, "repo-alpha");
    const repoBeta = join(root, "repo-beta");

    const validFile = join(repoAlpha, ".agents", "skills", "valid", "SKILL.md");
    const dupA = join(repoAlpha, ".agents", "skills", "dup-a", "SKILL.md");
    const dupB = join(repoAlpha, ".claude", "skills", "dup-b", "SKILL.md");
    const wrongProviderFile = join(repoAlpha, ".agents", "skills", "codex-only", "SKILL.md");
    const otherProjectFile = join(repoBeta, ".agents", "skills", "beta-skill", "SKILL.md");
    const missingFile = join(repoAlpha, ".agents", "skills", "gone", "SKILL.md");
    const tamperedFile = join(repoAlpha, ".agents", "skills", "tampered", "SKILL.md");

    for (const file of [validFile, dupA, dupB, wrongProviderFile, otherProjectFile, tamperedFile]) {
      await mkdir(join(file, ".."), { recursive: true });
    }
    const validBytes = Buffer.from("# Valid skill\n", "utf8");
    await writeFile(validFile, validBytes);
    await writeFile(dupA, "# Dup A\n");
    await writeFile(dupB, "# Dup B\n");
    await writeFile(wrongProviderFile, "# Codex only\n");
    await writeFile(otherProjectFile, "# Beta project skill\n");
    await writeFile(tamperedFile, "# Tampered content\n");

    const runBbJson = makeBbStub({
      environments: {
        "env-alpha-1": {
          id: "env-alpha-1",
          projectId: "project-alpha",
          hostId: "host-local",
          path: repoAlpha,
          additionalPaths: [],
          status: "ready",
        },
      },
      skillsByEnv: {
        "env-alpha-1": {
          skills: [
            {
              id: "skill_valid",
              name: "valid",
              scope: "provider-project",
              providers: [],
              filePath: validFile,
            },
            {
              id: "skill_dup",
              name: "dup-a",
              scope: "provider-project",
              providers: [],
              filePath: dupA,
            },
            {
              id: "skill_dup",
              name: "dup-b",
              scope: "provider-project",
              providers: [],
              filePath: dupB,
            },
            {
              id: "skill_codex_only",
              name: "codex-only",
              scope: "provider-project",
              providers: ["codex"],
              filePath: wrongProviderFile,
            },
            {
              id: "skill_other_project",
              name: "beta-skill",
              scope: "provider-project",
              providers: [],
              filePath: otherProjectFile,
            },
            {
              id: "skill_missing",
              name: "gone",
              scope: "provider-project",
              providers: [],
              filePath: missingFile,
            },
            {
              id: "skill_tampered",
              name: "tampered",
              scope: "provider-project",
              providers: [],
              filePath: tamperedFile,
            },
          ],
        },
      },
    });

    const result = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-1",
      localHostId: "host-local",
      providerId: "claude-code",
      expectedHashes: {
        skill_tampered: sha256Hex("# Original untampered content\n"),
      },
      runBbJson,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.skills.map((s) => s.id)).toEqual(["skill_valid"]);
    expect(result.skills[0]?.sha256).toBe(sha256Hex(validBytes));

    const reasonsById = result.rejected.map((r) => [r.id, r.reason]);
    expect(reasonsById).toContainEqual(["skill_dup", "duplicate_id"]);
    expect(reasonsById.filter(([id]) => id === "skill_dup")).toHaveLength(2);
    expect(reasonsById).toContainEqual(["skill_codex_only", "incompatible_provider"]);
    expect(reasonsById).toContainEqual(["skill_other_project", "unauthorized_origin"]);
    expect(reasonsById).toContainEqual(["skill_missing", "file_missing"]);
    expect(reasonsById).toContainEqual(["skill_tampered", "hash_mismatch"]);
  });

  it("accepts internal symlinks within authorized origin and rejects external symlinks or symlinks into .trash", async () => {
    const root = await makeTempDir("pr-cat-symlinks-");
    const repoDir = join(root, "repo-alpha");
    const outsideDir = join(root, "outside");

    const targetInside = join(repoDir, ".agents", "skills", "shared", "SKILL.md");
    const internalLinkDir = join(repoDir, ".claude", "skills", "shared-link");
    const internalLink = join(internalLinkDir, "SKILL.md");

    const outsideTarget = join(outsideDir, "SKILL.md");
    const externalLinkDir = join(repoDir, ".claude", "skills", "escape-link");
    const externalLink = join(externalLinkDir, "SKILL.md");

    const trashTarget = join(repoDir, ".claude", "skills", ".trash", "old", "SKILL.md");
    const trashLinkDir = join(repoDir, ".claude", "skills", "trash-link");
    const trashLink = join(trashLinkDir, "SKILL.md");

    await mkdir(join(targetInside, ".."), { recursive: true });
    await mkdir(internalLinkDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(externalLinkDir, { recursive: true });
    await mkdir(join(trashTarget, ".."), { recursive: true });
    await mkdir(trashLinkDir, { recursive: true });

    const insideBytes = Buffer.from("# Shared internal skill\n", "utf8");
    await writeFile(targetInside, insideBytes);
    await writeFile(outsideTarget, "# Secret outside file\n");
    await writeFile(trashTarget, "# Trashed target\n");

    await symlink(targetInside, internalLink);
    await symlink(outsideTarget, externalLink);
    await symlink(trashTarget, trashLink);

    const runBbJson = makeBbStub({
      environments: {
        "env-alpha-1": {
          id: "env-alpha-1",
          projectId: "project-alpha",
          hostId: "host-local",
          path: repoDir,
          additionalPaths: [],
          status: "ready",
        },
      },
      skillsByEnv: {
        "env-alpha-1": {
          skills: [
            {
              id: "skill_internal_link",
              name: "shared-link",
              scope: "provider-project",
              providers: [],
              filePath: internalLink,
            },
            {
              id: "skill_external_link",
              name: "escape-link",
              scope: "provider-project",
              providers: [],
              filePath: externalLink,
            },
            {
              id: "skill_trash_link",
              name: "trash-link",
              scope: "provider-project",
              providers: [],
              filePath: trashLink,
            },
          ],
        },
      },
    });

    const result = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-1",
      localHostId: "host-local",
      runBbJson,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]?.id).toBe("skill_internal_link");
    expect(result.skills[0]?.sha256).toBe(sha256Hex(insideBytes));
    expect(result.skills[0]?.resolvedPath.endsWith(".agents/skills/shared/SKILL.md")).toBe(true);

    expect(result.rejected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "skill_external_link", reason: "symlink_escape" }),
        expect.objectContaining({ id: "skill_trash_link", reason: "trashed_path" }),
      ]),
    );
  });

  it("fails explicitly on environment/project mismatch, remote host without local readability, timeout, and invalid JSON", async () => {
    const root = await makeTempDir("pr-cat-errors-");
    const repoDir = join(root, "repo-alpha");
    await mkdir(repoDir, { recursive: true });

    // 1. Environment belongs to another project
    const mismatch = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-beta-1",
      localHostId: "host-local",
      runBbJson: makeBbStub({
        environments: {
          "env-beta-1": {
            id: "env-beta-1",
            projectId: "project-beta",
            hostId: "host-local",
            path: repoDir,
            status: "ready",
          },
        },
        skillsByEnv: {},
      }),
    });
    expect(mismatch).toMatchObject({ ok: false, code: "environment_project_mismatch" });

    // 2. Remote host mismatch
    const remoteHost = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-remote-1",
      localHostId: "host-local",
      runBbJson: makeBbStub({
        environments: {
          "env-remote-1": {
            id: "env-remote-1",
            projectId: "project-alpha",
            hostId: "host-remote-9",
            path: repoDir,
            status: "ready",
          },
        },
        skillsByEnv: {},
      }),
    });
    expect(remoteHost).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 3. Unreadable environment path on target host
    const unreadableEnv = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-unreadable",
      localHostId: "host-local",
      runBbJson: makeBbStub({
        environments: {
          "env-unreadable": {
            id: "env-unreadable",
            projectId: "project-alpha",
            hostId: "host-local",
            path: join(root, "does-not-exist"),
            status: "ready",
          },
        },
        skillsByEnv: {},
      }),
    });
    expect(unreadableEnv).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 4. Timeout during skill list
    const timedOut = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-1",
      localHostId: "host-local",
      runBbJson: async (args) => {
        if (args[0] === "environment") {
          return JSON.stringify({
            id: "env-alpha-1",
            projectId: "project-alpha",
            hostId: "host-local",
            path: repoDir,
            status: "ready",
          });
        }
        const err = Object.assign(new Error("Command timed out"), { code: "ETIMEDOUT", killed: true });
        throw err;
      },
    });
    expect(timedOut).toMatchObject({ ok: false, code: "timeout" });

    // 5. Invalid JSON from skill list
    const badJson = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-1",
      localHostId: "host-local",
      runBbJson: makeBbStub({
        environments: {
          "env-alpha-1": {
            id: "env-alpha-1",
            projectId: "project-alpha",
            hostId: "host-local",
            path: repoDir,
            status: "ready",
          },
        },
        skillsByEnv: { "env-alpha-1": "{not valid json" },
      }),
    });
    expect(badJson).toMatchObject({ ok: false, code: "invalid_json" });

    // 6. Structured CLI error envelope
    const cliErr = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-1",
      localHostId: "host-local",
      runBbJson: makeBbStub({
        environments: {
          "env-alpha-1": {
            id: "env-alpha-1",
            projectId: "project-alpha",
            hostId: "host-local",
            path: repoDir,
            status: "ready",
          },
        },
        skillsByEnv: {
          "env-alpha-1": { ok: false, error: { code: "ENV_UNAVAILABLE", message: "Skill index offline" } },
        },
      }),
    });
    expect(cliErr).toMatchObject({ ok: false, code: "cli_error" });
  });

  it("rejects environments whose host cannot be verified by the filesystem reader (skill-catalog-unverified-host)", async () => {
    const root = await makeTempDir("pr-cat-unverified-host-");
    const repoDir = join(root, "repo-remote-shadow");
    const localShadowSkill = join(repoDir, ".agents", "skills", "deploy", "SKILL.md");
    await mkdir(join(localShadowSkill, ".."), { recursive: true });
    const skillBytes = Buffer.from("# Local shadow skill\n", "utf8");
    await writeFile(localShadowSkill, skillBytes);

    const documentedRemoteEnv = {
      id: "env-remote-shadow",
      name: "remote-worktree",
      projectId: "project-alpha",
      hostId: "host_remote",
      path: repoDir,
      branchName: "main",
      baseBranch: "main",
      status: "ready",
      lifecycle: { phase: "active" },
    };

    const runBbJson = makeBbStub({
      environments: {
        "env-remote-shadow": documentedRemoteEnv,
        "env-missing-host": {
          ...documentedRemoteEnv,
          id: "env-missing-host",
          hostId: null,
        },
        "env-blank-host": {
          ...documentedRemoteEnv,
          id: "env-blank-host",
          hostId: "   ",
        },
      },
      skillsByEnv: {
        "env-remote-shadow": {
          skills: [
            {
              id: "skill_shadow",
              name: "deploy",
              scope: "provider-project",
              providers: [],
              filePath: localShadowSkill,
            },
          ],
        },
        "env-missing-host": {
          skills: [
            {
              id: "skill_shadow",
              name: "deploy",
              scope: "provider-project",
              providers: [],
              filePath: localShadowSkill,
            },
          ],
        },
        "env-blank-host": {
          skills: [
            {
              id: "skill_shadow",
              name: "deploy",
              scope: "provider-project",
              providers: [],
              filePath: localShadowSkill,
            },
          ],
        },
      },
    });

    // 1. Omitting localHostId with default local fs must NOT read local shadow files for host_remote
    const withoutLocalHostId = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-remote-shadow",
      runBbJson,
    });
    expect(withoutLocalHostId).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 2. Blank localHostId must also be rejected
    const withBlankLocalHostId = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-remote-shadow",
      localHostId: "   ",
      runBbJson,
    });
    expect(withBlankLocalHostId).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 3. Environment missing hostId or having blank hostId must be rejected even when localHostId is set
    const withMissingEnvHost = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-missing-host",
      localHostId: "host_local",
      runBbJson,
    });
    expect(withMissingEnvHost).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    const withBlankEnvHost = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-blank-host",
      localHostId: "host_local",
      runBbJson,
    });
    expect(withBlankEnvHost).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 4. Injected fs without hostId and without localHostId must be rejected
    const unverifiedFs: SkillCatalogFs = {
      realpath: async (p) => p,
      lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      stat: async () => ({ isFile: () => true }),
      readFile: async () => skillBytes,
    };
    const withUnverifiedFs = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-remote-shadow",
      fs: unverifiedFs,
      runBbJson,
    });
    expect(withUnverifiedFs).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 5. Injected fs with mismatched hostId must be rejected even if localHostId matches env.hostId
    const mismatchedFs: SkillCatalogFs = {
      ...unverifiedFs,
      hostId: "host_other",
    };
    const withMismatchedFs = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-remote-shadow",
      localHostId: "host_remote",
      fs: mismatchedFs,
      runBbJson,
    });
    expect(withMismatchedFs).toMatchObject({ ok: false, code: "remote_host_unavailable" });

    // 6. Injected fs confirming host_remote succeeds even when localHostId is omitted
    const verifiedRemoteFs: SkillCatalogFs = {
      ...unverifiedFs,
      hostId: "host_remote",
    };
    const withVerifiedFs = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-remote-shadow",
      fs: verifiedRemoteFs,
      runBbJson,
    });
    expect(withVerifiedFs.ok).toBe(true);
    if (!withVerifiedFs.ok) return;
    expect(withVerifiedFs.hostId).toBe("host_remote");
    expect(withVerifiedFs.skills).toHaveLength(1);
    expect(withVerifiedFs.skills[0]?.sha256).toBe(sha256Hex(skillBytes));
  });

  it("reads per environment without reusing cached results after refresh and detects post-load hash drift", async () => {
    const root = await makeTempDir("pr-cat-refresh-");
    const envDirA = join(root, "env-a");
    const envDirB = join(root, "env-b");
    const skillA = join(envDirA, ".agents", "skills", "alpha-only", "SKILL.md");
    const skillB = join(envDirB, ".agents", "skills", "beta-only", "SKILL.md");

    await mkdir(join(skillA, ".."), { recursive: true });
    await mkdir(join(skillB, ".."), { recursive: true });
    await writeFile(skillA, "# Alpha v1\n");
    await writeFile(skillB, "# Beta v1\n");

    let failSkillList = false;
    const runBbJson = async (args: string[]): Promise<string> => {
      if (args[0] === "environment" && args[1] === "show") {
        const envId = args[2];
        return JSON.stringify({
          id: envId,
          projectId: "project-alpha",
          hostId: "host-local",
          path: envId === "env-a" ? envDirA : envDirB,
          status: "ready",
        });
      }
      if (failSkillList) {
        throw Object.assign(new Error("Command timed out"), { code: "ETIMEDOUT" });
      }
      const envId = args[args.indexOf("--environment") + 1];
      if (envId === "env-a") {
        return JSON.stringify({
          skills: [{ id: "skill_a", name: "alpha-only", scope: "provider-project", providers: [], filePath: skillA }],
        });
      }
      return JSON.stringify({
        skills: [{ id: "skill_b", name: "beta-only", scope: "provider-project", providers: [], filePath: skillB }],
      });
    };

    const firstA = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-a",
      localHostId: "host-local",
      runBbJson,
    });
    const firstB = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-b",
      localHostId: "host-local",
      runBbJson,
    });

    expect(firstA.ok).toBe(true);
    expect(firstB.ok).toBe(true);
    if (!firstA.ok || !firstB.ok) return;

    expect(firstA.skills.map((s) => s.id)).toEqual(["skill_a"]);
    expect(firstB.skills.map((s) => s.id)).toEqual(["skill_b"]);

    // Modify skillA on disk and verify integrity check catches drift
    await writeFile(skillA, "# Alpha v2 mutated\n");
    const integrity = await verifySkillEntryIntegrity(firstA.skills[0]!, [envDirA]);
    expect(integrity).toMatchObject({ ok: false, reason: "hash_mismatch" });

    // Refresh reads fresh bytes and updates sha256
    const refreshedA = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-a",
      localHostId: "host-local",
      runBbJson,
    });
    expect(refreshedA.ok).toBe(true);
    if (!refreshedA.ok) return;
    expect(refreshedA.skills[0]?.sha256).toBe(sha256Hex("# Alpha v2 mutated\n"));
    expect(refreshedA.skills[0]?.sha256).not.toBe(firstA.skills[0]?.sha256);

    // No last-good cache reuse when refresh fails
    failSkillList = true;
    const failedRefresh = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-a",
      localHostId: "host-local",
      runBbJson,
    });
    expect(failedRefresh).toMatchObject({ ok: false, code: "timeout" });
  });

  it("strips internal filesystem paths in public catalog projection and supports injected fs", async () => {
    const virtualRepo = "/virtual-workspace/project-alpha";
    const virtualSkill = `${virtualRepo}/.agents/skills/clean/SKILL.md`;
    const virtualBytes = Buffer.from("# Clean virtual skill\n", "utf8");

    const injectedFs: SkillCatalogFs = {
      realpath: async (p) => {
        if (p === virtualRepo || p === virtualSkill) return p;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      lstat: async (p) => {
        if (p === virtualSkill) return { isSymbolicLink: () => false, isFile: () => true };
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      stat: async (p) => {
        if (p === virtualSkill) return { isFile: () => true };
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      readFile: async (p) => {
        if (p === virtualSkill) return virtualBytes;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    };

    const result = await loadSkillCatalog({
      bbProjectId: "project-alpha",
      environmentId: "env-virtual",
      localHostId: "host-local",
      fs: injectedFs,
      runBbJson: makeBbStub({
        environments: {
          "env-virtual": {
            id: "env-virtual",
            projectId: "project-alpha",
            hostId: "host-local",
            path: virtualRepo,
            status: "ready",
          },
        },
        skillsByEnv: {
          "env-virtual": {
            skills: [
              {
                id: "skill_virtual",
                name: "clean",
                description: "Virtual skill",
                scope: "provider-project",
                providers: ["codex"],
                filePath: virtualSkill,
              },
            ],
          },
        },
      }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Execution channel has verified path
    expect(result.skills[0]?.resolvedPath).toBe(virtualSkill);
    expect(result.skills[0]?.path).toBe(virtualSkill);
    expect(result.skills[0]?.sha256).toBe(sha256Hex(virtualBytes));

    // Public projection never exposes internal paths
    const publicCatalog = toPublicSkillCatalog(result);
    expect(publicCatalog.ok).toBe(true);
    if (!publicCatalog.ok) return;

    const serialized = JSON.stringify(publicCatalog);
    expect(serialized).not.toContain(virtualRepo);
    expect(serialized).not.toContain("filePath");
    expect(serialized).not.toContain("resolvedPath");
    expect(publicCatalog.skills[0]).toEqual({
      id: "skill_virtual",
      name: "clean",
      description: "Virtual skill",
      scope: "provider-project",
      providers: ["codex"],
      pluginId: null,
      sha256: sha256Hex(virtualBytes),
    });
  });

  describe("HAR-734 · explicit userProviderRoots allowlist with release roots", () => {
    const RELEASE_SHA = "0123456789abcdef0123456789abcdef01234567";

    async function writeTestSkill(dir: string, body: string): Promise<string> {
      await mkdir(dir, { recursive: true });
      const file = join(dir, "SKILL.md");
      await writeFile(file, body, "utf8");
      return file;
    }

    it("rejects current and SHA release skills when authorizedRoots.userProviderRoots is explicitly empty", async () => {
      const root = await makeTempDir("har734-empty-");
      const homeDir = join(root, "home");
      const repoDir = join(root, "repo");
      const releasesRoot = join(root, "releases");
      await mkdir(repoDir, { recursive: true });

      const currentSkill = await writeTestSkill(join(releasesRoot, "current", "skills", "rel-current"), "# Current release skill\n");
      const shaSkill = await writeTestSkill(join(releasesRoot, RELEASE_SHA, "skills", "rel-sha"), "# SHA release skill\n");

      const runBbJson = makeBbStub({
        environments: {
          "env-1": { id: "env-1", projectId: "proj-1", hostId: "host-local", path: repoDir, status: "ready" },
        },
        skillsByEnv: {
          "env-1": {
            skills: [
              { id: "skill_rel_current", name: "rel-current", scope: "provider-user", providers: ["claude-code"], filePath: currentSkill },
              { id: "skill_rel_sha", name: "rel-sha", scope: "provider-user", providers: ["claude-code"], filePath: shaSkill },
            ],
          },
        },
      });

      const result = await loadSkillCatalog({
        bbProjectId: "proj-1",
        environmentId: "env-1",
        localHostId: "host-local",
        homeDir,
        releasesRoot,
        releaseSha: RELEASE_SHA,
        authorizedRoots: { userProviderRoots: [] },
        runBbJson,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.skills).toEqual([]);
      expect(result.rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "skill_rel_current", reason: "unauthorized_origin" }),
          expect.objectContaining({ id: "skill_rel_sha", reason: "unauthorized_origin" }),
        ]),
      );
    });

    it("accepts only explicitly allowlisted provider root and rejects release roots not listed", async () => {
      const root = await makeTempDir("har734-custom-");
      const homeDir = join(root, "home");
      const repoDir = join(root, "repo");
      const customRoot = join(root, "custom-provider-skills");
      const releasesRoot = join(root, "releases");
      await mkdir(repoDir, { recursive: true });

      const customSkill = await writeTestSkill(join(customRoot, "allowed"), "# Allowed custom skill\n");
      const currentSkill = await writeTestSkill(join(releasesRoot, "current", "skills", "rel-current"), "# Current release skill\n");
      const shaSkill = await writeTestSkill(join(releasesRoot, RELEASE_SHA, "skills", "rel-sha"), "# SHA release skill\n");

      const runBbJson = makeBbStub({
        environments: {
          "env-1": { id: "env-1", projectId: "proj-1", hostId: "host-local", path: repoDir, status: "ready" },
        },
        skillsByEnv: {
          "env-1": {
            skills: [
              { id: "skill_custom", name: "allowed", scope: "provider-user", providers: ["claude-code"], filePath: customSkill },
              { id: "skill_rel_current", name: "rel-current", scope: "provider-user", providers: ["claude-code"], filePath: currentSkill },
              { id: "skill_rel_sha", name: "rel-sha", scope: "provider-user", providers: ["claude-code"], filePath: shaSkill },
            ],
          },
        },
      });

      const result = await loadSkillCatalog({
        bbProjectId: "proj-1",
        environmentId: "env-1",
        localHostId: "host-local",
        homeDir,
        releasesRoot,
        releaseSha: RELEASE_SHA,
        authorizedRoots: { userProviderRoots: [customRoot] },
        runBbJson,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.skills.map((s) => s.id)).toEqual(["skill_custom"]);
      expect(result.rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "skill_rel_current", reason: "unauthorized_origin" }),
          expect.objectContaining({ id: "skill_rel_sha", reason: "unauthorized_origin" }),
        ]),
      );
    });

    it("authorizes release roots by default when userProviderRoots is omitted", async () => {
      const root = await makeTempDir("har734-default-");
      const homeDir = join(root, "home");
      const repoDir = join(root, "repo");
      const releasesRoot = join(root, "releases");
      await mkdir(repoDir, { recursive: true });

      const claudeSkill = await writeTestSkill(join(homeDir, ".claude", "skills", "local"), "# Local skill\n");
      const shaSkill = await writeTestSkill(join(releasesRoot, RELEASE_SHA, "skills", "rel-sha"), "# SHA release skill\n");
      await symlink(join(releasesRoot, RELEASE_SHA), join(releasesRoot, "current"));
      const currentAliasSkill = join(releasesRoot, "current", "skills", "rel-sha", "SKILL.md");

      const runBbJson = makeBbStub({
        environments: {
          "env-1": { id: "env-1", projectId: "proj-1", hostId: "host-local", path: repoDir, status: "ready" },
        },
        skillsByEnv: {
          "env-1": {
            skills: [
              { id: "skill_claude", name: "local", scope: "provider-user", providers: ["claude-code"], filePath: claudeSkill },
              { id: "skill_rel_current", name: "rel-current", scope: "provider-user", providers: ["claude-code"], filePath: currentAliasSkill },
              { id: "skill_rel_sha", name: "rel-sha", scope: "provider-user", providers: ["claude-code"], filePath: shaSkill },
            ],
          },
        },
      });

      const result = await loadSkillCatalog({
        bbProjectId: "proj-1",
        environmentId: "env-1",
        localHostId: "host-local",
        homeDir,
        releasesRoot,
        releaseSha: RELEASE_SHA,
        runBbJson,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.skills.map((s) => s.id).sort()).toEqual(["skill_claude", "skill_rel_current", "skill_rel_sha"]);
    });

    it("allows an explicitly allowlisted release root with legitimate symlink and rejects other unlisted release roots", async () => {
      const root = await makeTempDir("har734-explicit-release-");
      const homeDir = join(root, "home");
      const repoDir = join(root, "repo");
      const releasesRoot = join(root, "releases");
      const currentTargetSha = "fedcba9876543210fedcba9876543210fedcba98";
      await mkdir(repoDir, { recursive: true });

      await writeTestSkill(join(releasesRoot, currentTargetSha, "skills", "rel-current"), "# Current release skill\n");
      const shaSkill = await writeTestSkill(join(releasesRoot, RELEASE_SHA, "skills", "rel-sha"), "# SHA release skill\n");
      await symlink(join(releasesRoot, currentTargetSha), join(releasesRoot, "current"));
      const currentAliasSkill = join(releasesRoot, "current", "skills", "rel-current", "SKILL.md");

      const runBbJson = makeBbStub({
        environments: {
          "env-1": { id: "env-1", projectId: "proj-1", hostId: "host-local", path: repoDir, status: "ready" },
        },
        skillsByEnv: {
          "env-1": {
            skills: [
              { id: "skill_rel_current", name: "rel-current", scope: "provider-user", providers: ["claude-code"], filePath: currentAliasSkill },
              { id: "skill_rel_sha", name: "rel-sha", scope: "provider-user", providers: ["claude-code"], filePath: shaSkill },
            ],
          },
        },
      });

      const onlyCurrent = await loadSkillCatalog({
        bbProjectId: "proj-1",
        environmentId: "env-1",
        localHostId: "host-local",
        homeDir,
        releasesRoot,
        releaseSha: RELEASE_SHA,
        authorizedRoots: { userProviderRoots: [join(releasesRoot, "current", "skills")] },
        runBbJson,
      });

      expect(onlyCurrent.ok).toBe(true);
      if (!onlyCurrent.ok) return;
      expect(onlyCurrent.skills.map((s) => s.id)).toEqual(["skill_rel_current"]);
      expect(onlyCurrent.rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "skill_rel_sha", reason: "unauthorized_origin" }),
        ]),
      );

      const onlySha = await loadSkillCatalog({
        bbProjectId: "proj-1",
        environmentId: "env-1",
        localHostId: "host-local",
        homeDir,
        releasesRoot,
        releaseSha: RELEASE_SHA,
        authorizedRoots: { userProviderRoots: [join(releasesRoot, RELEASE_SHA, "skills")] },
        runBbJson,
      });

      expect(onlySha.ok).toBe(true);
      if (!onlySha.ok) return;
      expect(onlySha.skills.map((s) => s.id)).toEqual(["skill_rel_sha"]);
      expect(onlySha.rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "skill_rel_current", reason: "unauthorized_origin" }),
        ]),
      );
    });

    it("enforces realpath confinement on an explicitly allowlisted release root when symlinks escape releasesRoot", async () => {
      const root = await makeTempDir("har734-escape-");
      const homeDir = join(root, "home");
      const repoDir = join(root, "repo");
      const releasesRoot = join(root, "releases");
      const outsideRoot = join(root, "outside");
      await mkdir(repoDir, { recursive: true });

      const outsideSkill = await writeTestSkill(join(outsideRoot, "escaped"), "# Escaped skill\n");
      await mkdir(join(releasesRoot, "current"), { recursive: true });
      await symlink(outsideRoot, join(releasesRoot, "current", "skills"));

      const validShaRoot = join(releasesRoot, RELEASE_SHA, "skills");
      const validShaSkill = await writeTestSkill(join(validShaRoot, "legit"), "# Legit skill\n");
      const escapingFileDir = join(validShaRoot, "file-escape");
      await mkdir(escapingFileDir, { recursive: true });
      const escapingFileLink = join(escapingFileDir, "SKILL.md");
      await symlink(outsideSkill, escapingFileLink);

      const runBbJson = makeBbStub({
        environments: {
          "env-1": { id: "env-1", projectId: "proj-1", hostId: "host-local", path: repoDir, status: "ready" },
        },
        skillsByEnv: {
          "env-1": {
            skills: [
              {
                id: "skill_current_escape",
                name: "escaped",
                scope: "provider-user",
                providers: ["claude-code"],
                filePath: join(releasesRoot, "current", "skills", "escaped", "SKILL.md"),
              },
              {
                id: "skill_sha_legit",
                name: "legit",
                scope: "provider-user",
                providers: ["claude-code"],
                filePath: validShaSkill,
              },
              {
                id: "skill_sha_file_escape",
                name: "file-escape",
                scope: "provider-user",
                providers: ["claude-code"],
                filePath: escapingFileLink,
              },
            ],
          },
        },
      });

      const result = await loadSkillCatalog({
        bbProjectId: "proj-1",
        environmentId: "env-1",
        localHostId: "host-local",
        homeDir,
        releasesRoot,
        releaseSha: RELEASE_SHA,
        authorizedRoots: {
          userProviderRoots: [join(releasesRoot, "current", "skills"), validShaRoot],
        },
        runBbJson,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.skills.map((s) => s.id)).toEqual(["skill_sha_legit"]);
      expect(result.rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "skill_current_escape", reason: "symlink_escape" }),
          expect.objectContaining({ id: "skill_sha_file_escape", reason: "symlink_escape" }),
        ]),
      );
    });

    it("normalizes HARNESS_RELEASES_ROOT identically in resolveHarnessReleasesRoot and resolveDefaultSkillCatalogAuthorizedRoots (HAR-1111)", () => {
      const home = "/fixture/home";
      const defaultRoot = join(home, ".bb-main", "harness-releases");

      const cases: Array<{ envVal: string | undefined; expectedRoot: string }> = [
        { envVal: undefined, expectedRoot: defaultRoot },
        { envVal: "/rel", expectedRoot: "/rel" },
        { envVal: " /rel ", expectedRoot: "/rel" },
        { envVal: "", expectedRoot: defaultRoot },
        { envVal: "   ", expectedRoot: defaultRoot },
        { envVal: "rel/path", expectedRoot: defaultRoot },
      ];

      for (const { envVal, expectedRoot } of cases) {
        const env: NodeJS.ProcessEnv = envVal === undefined ? {} : { HARNESS_RELEASES_ROOT: envVal };
        const resolved = resolveHarnessReleasesRoot(undefined, env, home);
        expect(resolved).toBe(expectedRoot);
        const authorized = resolveDefaultSkillCatalogAuthorizedRoots(env, home);
        expect(authorized.userProviderRoots?.at(-1)).toBe(join(expectedRoot, "current", "skills"));
      }

      expect(resolveHarnessReleasesRoot(" /explicit/rel ", { HARNESS_RELEASES_ROOT: "/ignored" }, home)).toBe("/explicit/rel");
      expect(resolveHarnessReleasesRoot("rel/explicit", { HARNESS_RELEASES_ROOT: "/ignored" }, home)).toBe(defaultRoot);
      expect(resolveHarnessReleasesRoot("   ", { HARNESS_RELEASES_ROOT: "/ignored" }, home)).toBe(defaultRoot);
    });

    it("preserves release confinement in loadSkillCatalog when HARNESS_RELEASES_ROOT has surrounding whitespace (HAR-1111)", async () => {
      const root = await makeTempDir("har1111-padded-release-");
      const homeDir = join(root, "home");
      const repoDir = join(root, "repo");
      const releasesRoot = join(root, "releases");
      const outsideRoot = join(root, "outside");
      await mkdir(repoDir, { recursive: true });
      await mkdir(join(releasesRoot, "current"), { recursive: true });

      await writeTestSkill(join(outsideRoot, "escaped"), "# Escaped skill\n");
      await symlink(outsideRoot, join(releasesRoot, "current", "skills"));

      const paddedEnv = ` ${releasesRoot} `;
      const previousEnv = process.env.HARNESS_RELEASES_ROOT;
      process.env.HARNESS_RELEASES_ROOT = paddedEnv;
      try {
        const authorizedRoots = resolveDefaultSkillCatalogAuthorizedRoots(
          { HARNESS_RELEASES_ROOT: paddedEnv },
          homeDir,
        );
        expect(authorizedRoots.userProviderRoots?.at(-1)).toBe(join(releasesRoot, "current", "skills"));

        const runBbJson = makeBbStub({
          environments: {
            "env-1": { id: "env-1", projectId: "proj-1", hostId: "host-local", path: repoDir, status: "ready" },
          },
          skillsByEnv: {
            "env-1": {
              skills: [
                {
                  id: "skill_padded_escape",
                  name: "escaped",
                  scope: "provider-user",
                  providers: ["claude-code"],
                  filePath: join(releasesRoot, "current", "skills", "escaped", "SKILL.md"),
                },
              ],
            },
          },
        });

        const result = await loadSkillCatalog({
          bbProjectId: "proj-1",
          environmentId: "env-1",
          localHostId: "host-local",
          homeDir,
          authorizedRoots,
          runBbJson,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.skills).toEqual([]);
        expect(result.rejected).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "skill_padded_escape", reason: "symlink_escape" }),
          ]),
        );
      } finally {
        if (previousEnv === undefined) delete process.env.HARNESS_RELEASES_ROOT;
        else process.env.HARNESS_RELEASES_ROOT = previousEnv;
      }
    });
  });
});
