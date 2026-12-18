import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultHarnessRuntimeConfigPath } from "../src/release-train/integrator-resolver.js";
import { loadSkillCatalog } from "../src/server/skill-catalog.js";
import { resolveDefaultRoleCatalogPath } from "../server.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const tempDirs: string[] = [];

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "har732-"));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function catalogFor(opts: { home: string; filePath: string; releaseSha?: string; releasesRoot?: string }) {
  const runBbJson = async (args: string[]) => {
    if (args[0] === "environment") {
      return JSON.stringify({ id: "e1", projectId: "p1", hostId: "h", path: opts.home, additionalPaths: [], status: "ready" });
    }
    return JSON.stringify({
      skills: [{ id: "s1", name: "x", description: null, scope: "provider-user", providers: ["claude-code"], filePath: opts.filePath, pluginId: null }],
    });
  };
  return loadSkillCatalog({
    bbProjectId: "p1",
    environmentId: "e1",
    localHostId: "h",
    homeDir: opts.home,
    releaseSha: opts.releaseSha,
    releasesRoot: opts.releasesRoot,
    runBbJson,
  });
}

async function writeSkill(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const f = join(dir, "SKILL.md");
  await writeFile(f, "---\nname: x\ndescription: d\n---\n# x\n");
  return f;
}

describe("HAR-732 L2 · skill-catalog releases", () => {
  it("autoriza <releasesRoot>/current/skills por omissão (homeDir)", async () => {
    const home = await tmp();
    const f = await writeSkill(join(home, ".bb-main", "harness-releases", "current", "skills", "x"));
    const r = await catalogFor({ home, filePath: f });
    expect(r.ok && r.skills.map((s) => s.id)).toEqual(["s1"]);
  });

  it("pré-bootstrap: sem current/ não falha e skills fora das raízes continuam rejeitadas", async () => {
    const home = await tmp();
    const f = await writeSkill(join(home, ".claude", "skills", "x"));
    const ok = await catalogFor({ home, filePath: f });
    expect(ok.ok && ok.skills).toHaveLength(1);
    const outside = await writeSkill(join(home, "outro", "x"));
    const bad = await catalogFor({ home, filePath: outside });
    expect(bad.ok && bad.skills).toHaveLength(0);
  });

  it("autoriza <releasesRoot>/<sha40>/skills com releaseSha válido", async () => {
    const home = await tmp();
    const root = join(await tmp(), "rel");
    const f = await writeSkill(join(root, SHA, "skills", "x"));
    const r = await catalogFor({ home, filePath: f, releasesRoot: root, releaseSha: SHA });
    expect(r.ok && r.skills).toHaveLength(1);
  });

  it("current legítimo (symlink para <sha>) dentro da árvore de releases é autorizado", async () => {
    const home = await tmp();
    const root = join(await tmp(), "rel");
    await writeSkill(join(root, SHA, "skills", "x"));
    await symlink(join(root, SHA), join(root, "current"));
    const r = await catalogFor({ home, filePath: join(root, "current", "skills", "x", "SKILL.md"), releasesRoot: root });
    expect(r.ok && r.skills).toHaveLength(1);
  });

  it("current/skills a apontar para fora da árvore de releases é rejeitado", async () => {
    const home = await tmp();
    const root = join(await tmp(), "rel");
    const outside = join(await tmp(), "fora");
    await writeSkill(join(outside, "x"));
    await mkdir(join(root, "current"), { recursive: true });
    await symlink(outside, join(root, "current", "skills"));
    const r = await catalogFor({ home, filePath: join(root, "current", "skills", "x", "SKILL.md"), releasesRoot: root });
    expect(r.ok && r.skills).toHaveLength(0);
  });

  it("current inteiro a apontar para fora da árvore de releases é rejeitado", async () => {
    const home = await tmp();
    const root = join(await tmp(), "rel");
    const outside = join(await tmp(), "fora");
    await writeSkill(join(outside, "skills", "x"));
    await mkdir(root, { recursive: true });
    await symlink(outside, join(root, "current"));
    const r = await catalogFor({ home, filePath: join(root, "current", "skills", "x", "SKILL.md"), releasesRoot: root });
    expect(r.ok && r.skills).toHaveLength(0);
  });

  it("sem releaseSha a release por sha não é autorizada", async () => {
    const home = await tmp();
    const root = join(await tmp(), "rel");
    const f = await writeSkill(join(root, SHA, "skills", "x"));
    const r = await catalogFor({ home, filePath: f, releasesRoot: root });
    expect(r.ok && r.skills).toHaveLength(0);
  });

  it.each(["../escape", "abc123", SHA.toUpperCase(), `${SHA}/..`, ""])("rejeita releaseSha inválido %s", async (bad) => {
    const home = await tmp();
    const root = join(await tmp(), "rel");
    const f = await writeSkill(join(root, "x", "skills", "x"));
    const r = await catalogFor({ home, filePath: f, releasesRoot: root, releaseSha: bad });
    expect(r.ok && r.skills).toHaveLength(0);
  });

  it("o sha256 é informativo: devolvido sem bloquear", async () => {
    const home = await tmp();
    const f = await writeSkill(join(home, ".bb-main", "harness-releases", "current", "skills", "x"));
    const r = await catalogFor({ home, filePath: f });
    expect(r.ok && r.skills[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("HAR-732 L2 · caminhos current/locais/fluxo", () => {
  it("pré-bootstrap: fallback para <home>/.agents", async () => {
    const home = await tmp();
    expect(resolveDefaultRoleCatalogPath({}, home)).toBe(join(home, ".agents", "locais", "fluxo", "model-catalog.json"));
    expect(defaultHarnessRuntimeConfigPath({}, home)).toBe(join(home, ".agents", "locais", "fluxo", "harness-runtime-config.json"));
  });

  it("pós-bootstrap: prefere current/", async () => {
    const home = await tmp();
    const dir = join(home, ".bb-main", "harness-releases", "current", "locais", "fluxo");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "model-catalog.json"), "{}");
    await writeFile(join(dir, "harness-runtime-config.json"), "{}");
    expect(resolveDefaultRoleCatalogPath({}, home)).toBe(join(dir, "model-catalog.json"));
    expect(defaultHarnessRuntimeConfigPath({}, home)).toBe(join(dir, "harness-runtime-config.json"));
  });

  it("HARNESS_RELEASES_ROOT faz override; BB_ROLE_CATALOG_PATH e VITEST mantêm precedência", async () => {
    const home = await tmp();
    const root = await tmp();
    await mkdir(join(root, "current", "locais", "fluxo"), { recursive: true });
    await writeFile(join(root, "current", "locais", "fluxo", "model-catalog.json"), "{}");
    expect(resolveDefaultRoleCatalogPath({ HARNESS_RELEASES_ROOT: root }, home)).toBe(join(root, "current", "locais", "fluxo", "model-catalog.json"));
    expect(resolveDefaultRoleCatalogPath({ BB_ROLE_CATALOG_PATH: "/x", HARNESS_RELEASES_ROOT: root }, home)).toBe("/x");
    expect(resolveDefaultRoleCatalogPath({ VITEST: "1" }, home)).toBeNull();
  });
});
