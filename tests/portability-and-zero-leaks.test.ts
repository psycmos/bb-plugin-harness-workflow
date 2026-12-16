import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";
import { createHarnessService, rpcContract } from "../server";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import { harnessCliCommands } from "../src/cli";
import { parsePlanContract, validatePlanContract } from "../src/engine/wave-selector";

const root = process.cwd();
const read = (path: string) => readFile(join(root, path), "utf8");
const readJson = async (path: string) => JSON.parse(await read(path));
const screenshotFiles = [
  "overview-attention.png", "team-templates.png", "capacity-watchdog-guard.png", "shadow-decider.png",
];
const screenshotBase = "https://raw.githubusercontent.com/psycmos/bb-plugin-harness-workflow/main/assets/screenshots/";
const skillNames = [
  "harness-workflow", "firstmate-intake", "before-building", "plan-wave",
  "dispatch-wave", "tdd", "cross-review", "risky-changes", "goal-loop",
  "designs", "global-agent-guardrails", "retro", "systematic-debugging", "occams-razor",
  "side-findings",
];

async function assertDistLeakFreeIfPresent(dir: string): Promise<void> {
  const hasDist = await access(join(dir, "dist")).then(() => true, () => false);
  if (hasDist) {
    expect(await scanRepositoryForLeaks(dir, { includeDist: true })).toEqual([]);
  }
}

describe("zero-leak gate", () => {
  it("finds zero forbidden references in the repository", async () => {
    expect(await scanRepositoryForLeaks(root)).toEqual([]);
  });

  it("exposes release-train CLI command group and keeps src/release-train leak-free", async () => {
    expect(harnessCliCommands.map((cmd) => cmd.name)).toContain("release-train");
    expect(await scanRepositoryForLeaks(join(root, "src/release-train"))).toEqual([]);
  });

  it("exposes skills resolve CLI and keeps skill policy/catalog/profiles and dist artifacts leak-free with redacted positive control", async () => {
    const skillsCmd = harnessCliCommands.find((cmd) => cmd.name === "skills");
    expect(skillsCmd?.usage).toContain("bb harness skills resolve --request-json <json> [--json]");
    expect(await scanRepositoryForLeaks(join(root, "src/engine"))).toEqual([]);
    expect(await scanRepositoryForLeaks(join(root, "src/server"))).toEqual([]);

    const fixtureDir = await mkdtemp(join(tmpdir(), "harness-dist-fixture-"));
    try {
      await mkdir(join(fixtureDir, "dist"), { recursive: true });
      await writeFile(join(fixtureDir, "dist", "server.js"), "export const plugin = { version: 1 };\n", "utf8");
      await writeFile(join(fixtureDir, "dist", "app.js"), "export default function App() { return null; }\n", "utf8");
      expect(await scanRepositoryForLeaks(fixtureDir, { includeDist: true })).toEqual([]);

      // Positive control: inject private path & token into dist/server.js and confirm detection with redaction
      const secretPath = ["/root/", ".agents", "/private.json"].join("");
      const secretKey = ["sk", "-", "q".repeat(24)].join("");
      await writeFile(join(fixtureDir, "dist", "server.js"), `const p = ${JSON.stringify(secretPath)};\nconst k = ${JSON.stringify(secretKey)};\n`, "utf8");
      const distLeaks = await scanRepositoryForLeaks(fixtureDir, { includeDist: true });
      expect(distLeaks).toHaveLength(2);
      expect(distLeaks).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: join("dist", "server.js"), location: "content", kind: "private-path", line: 1 }),
        expect.objectContaining({ path: join("dist", "server.js"), location: "content", kind: "api-key", line: 2 }),
      ]));
      expect(JSON.stringify(distLeaks)).not.toContain(secretPath);
      expect(JSON.stringify(distLeaks)).not.toContain(secretKey);
      // Negative control: assertion outside try/catch must NOT swallow AssertionError when dist/ has a leak
      await expect(assertDistLeakFreeIfPresent(fixtureDir)).rejects.toThrow();
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }

    // If dist/ is present in the workspace, it must also be 100% leak-free
    await assertDistLeakFreeIfPresent(root);
  });

  it("exposes capacity CLI/RPC without free-payload admission and keeps capacity modules, dist and public responses leak-free", async () => {
    const capacityCmd = harnessCliCommands.find((cmd) => cmd.name === "capacity");
    expect(capacityCmd?.usage).toContain("bb harness capacity status");
    expect(capacityCmd?.usage).toContain("bb harness capacity update");
    expect(capacityCmd?.usage).toContain("bb harness capacity drain");

    const rpcNames = Object.keys(rpcContract);
    expect(rpcNames).toEqual(expect.arrayContaining([
      "capacity_status", "capacity_update", "capacity_control", "capacity_decide",
    ]));
    expect(rpcNames).not.toContain("capacity_admit");
    expect(rpcNames).not.toContain("capacity_exec");

    expect(await scanRepositoryForLeaks(join(root, "src/ui"))).toEqual([]);
    await assertDistLeakFreeIfPresent(root);

    // Scan serialized public responses from all 4 capacity RPCs for private/local leaks
    const values = new Map<string, unknown>();
    const kv: KvLike = {
      async get<T>(key: string) { return values.get(key) as T | undefined; },
      async set(key, value) { values.set(key, structuredClone(value)); },
    };
    const nowMs = 1_760_000_300_000;
    const service = createHarnessService({
      store: createHarnessStore(kv),
      localHostId: "host-portable-1",
      now: () => nowMs,
      capacityDeps: {
        readSample: async () => ({
          sampleId: "smp_portable_1",
          hostId: "host-portable-1",
          observedAtMs: nowMs,
          cpu: { load1: 1.0, cores: 8, ratio: 0.125 },
          ram: { available: 12 * 1024 ** 3, total: 16 * 1024 ** 3 },
          volumes: [{ id: "vol_portable", free: 200 * 1024 ** 3, total: 256 * 1024 ** 3 }],
          pids: { current: 100, max: 4096 },
          bb: { globalLimit: 22, hostLimit: 12, globalUsed: 1, hostUsed: 0 },
          pools: [{ poolKey: "pool-generic", state: "green", usedPercent: 20, readyCount: 2, exhausted: false }],
          quality: {
            host: "ok", cpu: "ok", ram: "ok", volumes: "ok", pids: "ok",
            bb: "ok", pools: "ok", cgroup: "ok", overall: "ok",
          },
          blocked: false,
          blockingReasons: [],
        }),
      },
    });
    const statusRes = await service.capacity_status(null);
    const updateRes = await service.capacity_update({ expectedRevision: 0, patch: { profile: "eco" } });
    const controlRes = await service.capacity_control({ expectedRevision: 1, action: "pause" });
    const decideRes = await service.capacity_decide({
      version: 1,
      hostId: "host-portable-1",
      ledger: { epoch: 1, leases: [], tickets: [], claims: [] },
      request: {
        id: "req-1",
        phase: "worker",
        routes: [{ modelId: "provider-a/model-1", poolKey: "pool-generic", lab: "lab-a" }],
        authorLabs: [],
        dualReview: false,
        units: [{ id: "u1", tier: "T2" }],
      },
    });
    await service.disposeCapacityRuntime();

    const responseFixtureDir = await mkdtemp(join(tmpdir(), "harness-capacity-resp-"));
    try {
      await writeFile(
        join(responseFixtureDir, "responses.json"),
        JSON.stringify({ statusRes, updateRes, controlRes, decideRes }, null, 2),
        "utf8",
      );
      expect(await scanRepositoryForLeaks(responseFixtureDir)).toEqual([]);
    } finally {
      await rm(responseFixtureDir, { recursive: true, force: true });
    }
  });

  it("skips cleanly when dist/ is absent and fails loudly when dist/ exists with a leak", async () => {
    const fixtureDir = await mkdtemp(join(tmpdir(), "harness-dist-guard-"));
    try {
      await expect(assertDistLeakFreeIfPresent(fixtureDir)).resolves.toBeUndefined();

      await mkdir(join(fixtureDir, "dist"), { recursive: true });
      await writeFile(join(fixtureDir, "dist", "clean.js"), "export const ok = true;\n", "utf8");
      await expect(assertDistLeakFreeIfPresent(fixtureDir)).resolves.toBeUndefined();

      const secretPath = ["/root/", ".agents", "/leak.json"].join("");
      await writeFile(join(fixtureDir, "dist", "leak.js"), `export const p = ${JSON.stringify(secretPath)};\n`, "utf8");
      await expect(assertDistLeakFreeIfPresent(fixtureDir)).rejects.toThrow();
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it("detects every forbidden pattern and reports locations with redaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-leaks-"));
    try {
      const samples = [
        ["HIGI", "MAX"], ["elo", "run"], ["krin", "do"], ["un", "raid"],
        ["/opt/", "bb-main"], ["/root/", ".agents"], ["/root/", ".bb"],
        ["/projects/", "higi", "max"], ["192", ".168.0.1"], ["10", ".0.0.1"],
        ["10", ".123.45.67"], ["172", ".16.0.1"], ["172", ".31.255.254"], ["/root/", "handoffs"],
        ["github", "_pat_", "d".repeat(20)], ["AK", "IA", "E".repeat(16)], ["xox", "b-", "f".repeat(10)],
        ["BEGIN", " RSA ", "PRIVATE KEY"], ["BEGIN", " OPENSSH ", "PRIVATE KEY"],
        ["BEGIN", " EC ", "PRIVATE KEY"], ["BEGIN", " ", "PRIVATE KEY"],
        ["thr", "_", "abc123"], ["proj", "_", "abc123"],
        ["sk", "-", "a".repeat(20)], ["ghp", "_", "b".repeat(20)],
        ["AI", "za", "c".repeat(30)],
      ];
      for (const [index, parts] of samples.entries()) {
        await writeFile(join(dir, `sample-${index}.txt`), `safe\n${parts.join("")}\n`);
      }
      const leaks = await scanRepositoryForLeaks(dir);
      expect(leaks).toHaveLength(samples.length + 1);
      for (const [index, parts] of samples.entries()) {
        const path = `sample-${index}.txt`;
        expect(leaks).toContainEqual(expect.objectContaining({ path, location: "content", line: 2 }));
        expect(JSON.stringify(leaks)).not.toContain(parts.join(""));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scans untracked names, symlink targets and nested files while skipping excluded entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-layout-"));
    const forbidden = ["proj", "_", "abc123"].join("");
    try {
      for (const excluded of ["node_modules", ".git", "dist"]) {
        await mkdir(join(dir, excluded));
        await writeFile(join(dir, excluded, forbidden), forbidden);
      }
      await mkdir(join(dir, forbidden));
      await writeFile(join(dir, forbidden, "note.txt"), Buffer.from(`\uFEFF${forbidden}`, "utf16le"));
      await symlink(forbidden, join(dir, "alias"));
      expect(await scanRepositoryForLeaks(dir)).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: "[redacted]", location: "name" }),
        expect.objectContaining({ path: join("[redacted]", "note.txt"), location: "content" }),
        expect.objectContaining({ path: "alias", location: "link" }),
      ]));
      expect(await scanRepositoryForLeaks(dir)).toHaveLength(3);
      const withDist = await scanRepositoryForLeaks(dir, { includeDist: true });
      expect(withDist).toHaveLength(5);
      expect(withDist.filter(({ path }) => path.startsWith("dist/"))).toEqual([
        expect.objectContaining({ path: join("dist", "[redacted]"), location: "name" }),
        expect.objectContaining({ path: join("dist", "[redacted]"), location: "content" }),
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("portable distribution", () => {
  it("declares the MIT license, skill directory and BB entry points", async () => {
    const pkg = await readJson("package.json");
    expect(pkg.license).toBe("MIT");
    expect(pkg.bb.skills).toContain("skills");
    expect(pkg.bb.branding.icon).toBe("./assets/icon.svg");
    expect(pkg.bb.server).toBe("./server.ts");
    expect(pkg.bb.app).toBe("./app.tsx");
    await Promise.all([access(join(root, pkg.bb.server)), access(join(root, pkg.bb.app))]);
  });

  it("includes the requested version 2 marketplace listing and bbMarketplace metadata", async () => {
    const manifest = await readJson("marketplace.json");
    const pkg = await readJson("package.json");
    const lock = await readJson("package-lock.json");
    expect(pkg.bbMarketplace).toStrictEqual({
      category: "tasks-and-workflows",
      secondaryCategories: ["agents-and-providers", "code-and-reviews", "security"],
    });
    expect(pkg.version).toBe("0.3.9");
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(pkg.description).toContain("15 curated MIT skills");
    expect(pkg.description).toContain("Context Watchdog");
    expect(pkg.description).toContain("Unified Dispatch (bb harness dispatch)");
    expect(pkg.description).toContain("Compliance Auditor");
    expect(pkg.description).toContain("6 Guard Rule Packs");
    expect(Date.parse(manifest.plugins[0].updatedAt)).toBeGreaterThan(Date.parse(manifest.plugins[0].publishedAt));
    expect(pkg.bb.description).toContain("Attention & Decisions inbox");
    expect(manifest.schemaVersion).toBe(2);
    expect(manifest.name).toMatch(/^[a-z0-9-]+$/);
    expect(manifest.displayName.trim()).not.toBe("");
    expect(manifest.description.trim()).not.toBe("");
    expect(manifest.collections).toEqual(expect.any(Array));
    expect(manifest.categories).toContainEqual(expect.objectContaining({ id: "tasks-and-workflows" }));
    expect(manifest.plugins).toStrictEqual([{
      id: "harness-workflow", displayName: pkg.bb.name, description: pkg.bb.description,
      icon: { url: "./assets/icon.svg" }, tags: ["workflow", "multi-agent", "guardrails", "tdd", "cross-review"],
      author: { name: "BB Harness Workflow Contributors" },
      source: { git: { url: pkg.repository.url, range: "^0.3.9" } },
      category: "tasks-and-workflows",
      secondaryCategories: ["agents-and-providers", "code-and-reviews", "security"],
      screenshots: screenshotFiles.map((name) => screenshotBase + name),
      publishedAt: "2026-11-30T00:00:00Z", updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    }]);

    // Official bb-community PLUGIN_OVERVIEW.md rules: <= 4000 chars, no tables, no raw HTML, only https:// links.
    const overview = await read("PLUGIN_OVERVIEW.md");
    expect(overview.length).toBeLessThanOrEqual(4000);
    expect(overview).toContain("three executed rework rounds");
    expect(overview).not.toMatch(/^\|.*\|$/m);
    expect(overview).not.toMatch(/<[a-z][^>]*>/i);
    for (const match of overview.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      expect(match[1]).toMatch(/^https:\/\//);
    }
  });

  it("ships four marketplace screenshots with valid PNG headers and a 1280 × 800 viewport", async () => {
    expect((await readdir(join(root, "assets/screenshots"))).sort()).toEqual([...screenshotFiles].sort());
    for (const name of screenshotFiles) {
      const png = await readFile(join(root, "assets/screenshots", name));
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(png.length).toBeGreaterThan(15_000);
      expect(png.length).toBeLessThan(500_000);
      expect([[1280, 800], [2560, 1600]]).toContainEqual([png.readUInt32BE(16), png.readUInt32BE(20)]);
    }
  });

  it("documents the Attention inbox, 33 RPC methods and 15 skills in the crawler overview", async () => {
    const overview = await read("PLUGIN_OVERVIEW.md");
    expect(overview).toContain("33 typed RPC methods");
    expect(await read("README.md")).toContain("33 typed RPC methods");
    expect(overview).toContain("--coordinator");
    expect(overview).toContain("bb harness compliance review");
    expect(overview).toContain("bb harness compliance archive");
    expect(overview).toContain("Attention & Decisions inbox");
    expect(overview).toContain("15 curated MIT skills");
    expect(overview).toContain("side-findings");
  });

  it("makes side-findings actionable with the attention inbox and visible delegation", async () => {
    const skill = await read("skills/side-findings/SKILL.md");
    expect(skill).toContain("bb harness attention");
    expect(skill).toContain("bb thread spawn --parent-self");
    expect(skill).toContain("Disable provider subagents");
    expect(skill).toContain("--dedupe");
    for (const other of ["harness-workflow", "dispatch-wave", "cross-review"]) {
      expect(await read(`skills/${other}/SKILL.md`)).toContain("side-findings");
    }
  });

  it("ships exactly the curated skill directories and removes the scaffold", async () => {
    expect((await readdir(join(root, "skills"))).sort()).toEqual([...skillNames].sort());
  });

  it.each(skillNames)("%s has valid frontmatter and no forbidden references", async (name) => {
    const directory = `skills/${name}`;
    const file = await read(`${directory}/SKILL.md`);
    const frontmatter = file.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/);
    expect(frontmatter).not.toBeNull();
    const metadata = parse(frontmatter![1]);
    expect(metadata.name).toBe(name);
    expect(typeof metadata.description).toBe("string");
    expect(metadata.description.trim()).not.toBe("");
    expect(await scanRepositoryForLeaks(join(root, directory))).toEqual([]);
  });

  it.each([
    "LICENSE", "THIRD_PARTY_NOTICES.md", "README.md", "PLUGIN_OVERVIEW.md",
    "docs/HOW-IT-WORKS.md", "docs/HOW-IT-WORKS.pt.md", "docs/DEFESA.md",
  ])("includes non-empty %s", async (path) => {
    expect((await read(path)).trim()).not.toBe("");
  });

  it.each(["docs/HOW-IT-WORKS.md", "docs/HOW-IT-WORKS.pt.md", "skills/plan-wave/SKILL.md"])(
    "%s contains a valid plan contract",
    async (path) => {
      expect(validatePlanContract(parsePlanContract(await read(path))).valid).toBe(true);
    },
  );
});

// Frozen on the base README (9302da7): every command and flag below must survive the move.
const frozenCommandsAndFlags = [
  "bb harness status", "bb harness triage", "bb harness plan validate", "bb harness plan assign",
  "bb harness watchdog status\\|config\\|check", "bb harness watchdog status", "bb harness watchdog config --max-rework-rounds N",
  "bb harness dispatch dispatch.json --json", "bb harness dispatch dispatch.json --execute --coordinator",
  "bb harness compliance status\\|review\\|close\\|archive", "bb harness compliance status",
  "bb harness compliance review", "bb harness compliance archive",
  "bb harness templates", "bb harness attention list\\|add\\|resolve\\|clear", "bb harness attention list",
  "bb harness attention add --kind decision --severity high", "bb harness attention resolve <id> --option a",
  "bb harness guard check", "bb harness doctor", "bb harness --help",
  "bb plugin install harness-workflow@bb-community", "bb plugin config harness-workflow", "bb plugin build .",
  "bb plugin install .", "bb plugin install git:https://github.com/psycmos/bb-plugin-harness-workflow.git@semver:^0.3.0",
  "--approval-id", "--approved-by-owner", "--blocks", "--coordinator", "--coordinator-thread", "--dedupe",
  "--exclude-provider", "--execute", "--help", "--include-dist", "--json", "--keep-superseded", "--kind", "--lab",
  "--max-rework-rounds", "--no-archive", "--option", "--override-context-limit", "--override-rework-limit",
  "--reply-self", "--reply-thread", "--reviewer-thread", "--scope", "--severity", "--task", "--thread", "--title",
  "--unit", "--verdict",
];

describe("first screen, glossary and zero-deletion move", () => {
  it("opens in plain language with the four failure modes, 60-second install, working signals and glossary link", async () => {
    const text = await read("README.md");
    for (const sentence of [
      "The agent drifts off the task.",
      "It gets stuck in a loop.",
      "It burns the wrong account's quota.",
      "It hides work inside subagents you cannot see.",
    ]) {
      expect(text).toContain(sentence);
    }
    expect(text).toContain("In 60 seconds");
    expect(text).toContain("It's working if");
    expect(text).toContain("](GLOSSARY.md)");
    expect(text).toContain("docs/HOW-IT-WORKS.md");
    expect(text).toContain("docs/HOW-IT-WORKS.pt.md");
  });

  it("moves the technical sections to the guides instead of the first screen", async () => {
    const text = await read("README.md");
    expect(text).not.toContain("## CLI Quick Reference");
    expect(text).not.toContain("## Development & Verification");
    expect(text).not.toContain('"taskKey": "EX-42"');
    expect(text).not.toContain("| `bb harness status` | Runtime and integration status |");
    expect(text).toContain("](docs/HOW-IT-WORKS.md#dispatch-and-review)");
    const en = await read("docs/HOW-IT-WORKS.md");
    const pt = await read("docs/HOW-IT-WORKS.pt.md");
    for (const heading of ["## Dispatch and review", "## CLI Quick Reference", "## Development & Verification"]) {
      expect(en).toContain(heading);
    }
    for (const heading of ["## Despacho e revisão", "## Referência rápida da CLI", "## Desenvolvimento e verificação"]) {
      expect(pt).toContain(heading);
    }
  });

  it("ships a glossary with at least ten plain-language terms mapped to internal names", async () => {
    const glossary = await read("GLOSSARY.md");
    const entries = glossary.split("\n").filter((line) => line.startsWith("- **"));
    expect(entries.length).toBeGreaterThanOrEqual(10);
    for (const internal of ["Peixe", "Elefante", "ownedPaths", "verifyCmd", "CHURN", "receipt", "shadow triage", "Attention"]) {
      expect(glossary).toContain(internal);
    }
  });

  it.each(frozenCommandsAndFlags)("keeps %s in the README or a guide", async (entry) => {
    const combined = [await read("README.md"), await read("docs/HOW-IT-WORKS.md"), await read("docs/HOW-IT-WORKS.pt.md")].join("\n");
    expect(combined).toContain(entry);
  });

  it("keeps the overview within budget and links the glossary over https", async () => {
    const overview = await read("PLUGIN_OVERVIEW.md");
    expect(overview.length).toBeLessThanOrEqual(4000);
    expect(overview).toContain("https://github.com/psycmos/bb-plugin-harness-workflow/blob/main/GLOSSARY.md");
  });
});
