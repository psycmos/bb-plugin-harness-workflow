import { describe, expect, it } from "vitest";
import { resolveUnitSkills } from "../src/dispatch/index";
import {
  DEFAULT_SKILL_POLICY_V1,
  MANDATORY_PROVIDER_GUARD_SKILLS,
  ProjectDevServerV1Schema,
  SkillPolicyV1Schema,
  SkillsRequestV1Schema,
  SkillsResultV1Schema,
  resolveSkillsV1,
  type SkillCatalogEntryV1,
  type SkillCatalogV1,
  type SkillPolicyV1,
  type SkillsRequestV1,
} from "../src/engine/skill-policy";

function hexSha(ch: string): string {
  return ch.repeat(64);
}

const BASE_SKILLS: readonly SkillCatalogEntryV1[] = [
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000001",
    name: "global-agent-guardrails",
    scope: "plugin",
    providers: [],
    path: "/skills/global-agent-guardrails/SKILL.md",
    sha256: hexSha("1"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000002",
    name: "side-findings",
    scope: "plugin",
    providers: [],
    path: "/skills/side-findings/SKILL.md",
    sha256: hexSha("2"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000003",
    name: "tdd",
    scope: "plugin",
    providers: [],
    path: "/skills/tdd/SKILL.md",
    sha256: hexSha("3"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000004",
    name: "systematic-debugging",
    scope: "plugin",
    providers: [],
    path: "/skills/systematic-debugging/SKILL.md",
    sha256: hexSha("4"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000005",
    name: "risky-changes",
    scope: "plugin",
    providers: [],
    path: "/skills/risky-changes/SKILL.md",
    sha256: hexSha("5"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000006",
    name: "cross-review",
    scope: "plugin",
    providers: [],
    path: "/skills/cross-review/SKILL.md",
    sha256: hexSha("6"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000007",
    name: "plan-wave",
    scope: "plugin",
    providers: [],
    path: "/skills/plan-wave/SKILL.md",
    sha256: hexSha("7"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000008",
    name: "before-building",
    scope: "plugin",
    providers: [],
    path: "/skills/before-building/SKILL.md",
    sha256: hexSha("8"),
  },
  {
    id: "skill_0000000000000000000000000000000000000000000000000000000000000009",
    name: "designs",
    scope: "plugin",
    providers: [],
    path: "/skills/designs/SKILL.md",
    sha256: hexSha("9"),
  },
  {
    id: "skill_000000000000000000000000000000000000000000000000000000000000000a",
    name: "alpha-ui-kit",
    scope: "project",
    providers: [],
    path: "/workspace/alpha/skills/alpha-ui-kit/SKILL.md",
    sha256: hexSha("a"),
  },
  {
    id: "skill_000000000000000000000000000000000000000000000000000000000000000b",
    name: "beta-design-tokens",
    scope: "project",
    providers: [],
    path: "/workspace/beta/skills/beta-design-tokens/SKILL.md",
    sha256: hexSha("b"),
  },
  {
    id: "skill_000000000000000000000000000000000000000000000000000000000000000c",
    name: "acp-extra-guard",
    scope: "provider-user",
    providers: ["acp-grok"],
    path: "/skills/acp-extra-guard/SKILL.md",
    sha256: hexSha("c"),
  },
  {
    id: "skill_000000000000000000000000000000000000000000000000000000000000000d",
    name: "retro",
    scope: "bb-user",
    providers: [],
    path: "/skills/retro/SKILL.md",
    sha256: hexSha("d"),
  },
];

function makeCatalog(
  bbProjectId = "project-alpha",
  environmentId = "env-alpha-ref",
  skills: readonly SkillCatalogEntryV1[] = BASE_SKILLS,
): SkillCatalogV1 {
  return {
    bbProjectId,
    environmentId,
    skills: skills.map((entry) => ({ ...entry, providers: [...entry.providers] })),
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

describe("resolveSkillsV1 — project policy divergence", () => {
  it("resolves distinct UI skills for two projects with the same domain and different policies", () => {
    const legacy = resolveUnitSkills({ kind: "code", tier: "T2", domain: "ui", extraSkills: [] }, "/plugin");
    expect(legacy.skillNames).toContain("designs");

    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      revision: 3,
      projects: {
        "project-alpha": {
          skills: {
            always: [],
            byDomain: { ui: ["skill_000000000000000000000000000000000000000000000000000000000000000a"] },
          },
        },
        "project-beta": {
          skills: {
            always: ["beta-design-tokens"],
            byDomain: { ui: ["designs"] },
          },
        },
      },
    };

    const reqAlpha: SkillsRequestV1 = {
      version: 1,
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-ref",
      units: [
        {
          unitKey: "u1",
          role: "worker",
          kind: "code",
          tier: "T2",
          domain: "ui",
          providerId: "codex",
          isBug: false,
          extraSkills: [],
        },
      ],
    };

    const reqBeta: SkillsRequestV1 = {
      version: 1,
      bbProjectId: "project-beta",
      environmentId: "env-beta-ref",
      units: [
        {
          unitKey: "u1",
          role: "worker",
          kind: "code",
          tier: "T2",
          domain: "ui",
          providerId: "codex",
          isBug: false,
          extraSkills: [],
        },
      ],
    };

    const resAlpha = SkillsResultV1Schema.parse(
      resolveSkillsV1(reqAlpha, policy, makeCatalog("project-alpha", "env-alpha-ref")),
    );
    const resBeta = SkillsResultV1Schema.parse(
      resolveSkillsV1(reqBeta, policy, makeCatalog("project-beta", "env-beta-ref")),
    );

    const alphaUnit = resAlpha.units[0];
    const betaUnit = resBeta.units[0];
    expect("skills" in alphaUnit).toBe(true);
    expect("skills" in betaUnit).toBe(true);
    if (!("skills" in alphaUnit) || !("skills" in betaUnit)) return;

    // project-alpha must NOT receive hardcoded "designs" for domain "ui"
    expect(alphaUnit.skills.map((s) => s.name)).toEqual([
      "global-agent-guardrails",
      "side-findings",
      "tdd",
      "alpha-ui-kit",
    ]);
    expect(betaUnit.skills.map((s) => s.name)).toEqual([
      "global-agent-guardrails",
      "side-findings",
      "tdd",
      "beta-design-tokens",
      "designs",
    ]);
    expect(resAlpha.devServer).toBeNull();
    expect(resBeta.revision).toBe(3);
  });
});

describe("resolveSkillsV1 — roles, tiers, bugs, ACP, kinds and stable ordering", () => {
  it("resolves T3 + bug + ACP + project layers + extraSkills in exact stable order and deduplicates by origin", () => {
    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      revision: 7,
      providerGuards: {
        "acp-grok": ["acp-extra-guard"],
      },
      projects: {
        "project-alpha": {
          skills: {
            always: ["alpha-ui-kit", "tdd"],
            byDomain: { "frontend-web": ["designs"] },
          },
          allowedExtraSkills: [
            "retro",
            "skill_0000000000000000000000000000000000000000000000000000000000000001",
          ],
          devServer: {
            mode: "shared-singleton",
            start: { program: "npm", args: ["run", "dev", "--", "--port", "{{port}}"], timeoutMs: 30_000 },
            healthPath: "/healthz",
            visualProof: "composite-gate",
            domains: ["frontend-web"],
          },
        },
      },
    };

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-t3-bug-acp",
            role: "worker",
            kind: "code",
            tier: "T3",
            domain: "frontend-web",
            providerId: "acp-grok",
            isBug: true,
            extraSkills: [
              "retro",
              // Duplicate by canonical ID of already-resolved global-agent-guardrails
              "skill_0000000000000000000000000000000000000000000000000000000000000001",
            ],
          },
        ],
      },
      policy,
      makeCatalog("project-alpha", "env-alpha-ref"),
    );

    const u = res.units[0];
    expect("skills" in u).toBe(true);
    if (!("skills" in u)) return;

    expect(u.skills.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([
      { name: "global-agent-guardrails", reason: "provider:guard" },
      { name: "acp-extra-guard", reason: "provider:guard" },
      { name: "side-findings", reason: "role:always" },
      { name: "tdd", reason: "role:always" },
      { name: "systematic-debugging", reason: "role:onBug" },
      { name: "risky-changes", reason: "role:onT3" },
      { name: "alpha-ui-kit", reason: "project:always" },
      { name: "designs", reason: "project:byDomain" },
      { name: "retro", reason: "extra" },
    ]);
    expect(res.devServer).toEqual({
      mode: "shared-singleton",
      start: { program: "npm", args: ["run", "dev", "--", "--port", "{{port}}"], timeoutMs: 30_000 },
      healthPath: "/healthz",
      visualProof: "composite-gate",
      domains: ["frontend-web"],
    });
  });

  it("makes reserve inherit worker rules identically", () => {
    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-worker",
            role: "worker",
            kind: "code",
            tier: "T3",
            domain: "backend",
            providerId: "claude-code",
            isBug: true,
            extraSkills: [],
          },
          {
            unitKey: "u-reserve",
            role: "reserve",
            kind: "code",
            tier: "T3",
            domain: "backend",
            providerId: "claude-code",
            isBug: true,
            extraSkills: [],
          },
        ],
      },
      DEFAULT_SKILL_POLICY_V1,
      makeCatalog(),
    );

    const w = res.units[0];
    const r = res.units[1];
    expect("skills" in w && "skills" in r).toBe(true);
    if (!("skills" in w) || !("skills" in r)) return;
    expect(r.skills).toEqual(w.skills);
  });

  it("resolves reviewer, planner and integrator without TDD, and omits TDD for readonly and artifact", () => {
    const catalogWithoutTdd = makeCatalog(
      "project-alpha",
      "env-alpha-ref",
      BASE_SKILLS.filter((s) => s.name !== "tdd"),
    );

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-reviewer",
            role: "reviewer",
            kind: "readonly",
            tier: "T2",
            domain: "backend",
            providerId: "claude-code",
            isBug: false,
            extraSkills: [],
          },
          {
            unitKey: "u-planner",
            role: "planner",
            kind: "artifact",
            tier: "T3",
            domain: "architecture",
            providerId: "codex",
            isBug: false,
            extraSkills: [],
          },
          {
            unitKey: "u-integrator",
            role: "integrator",
            kind: "code",
            tier: "T2",
            domain: "release",
            providerId: "codex",
            isBug: false,
            extraSkills: [],
          },
          {
            unitKey: "u-worker-readonly",
            role: "worker",
            kind: "readonly",
            tier: "T1",
            domain: "audit",
            providerId: "codex",
            isBug: false,
            extraSkills: [],
          },
          {
            unitKey: "u-worker-artifact",
            role: "reserve",
            kind: "artifact",
            tier: "T2",
            domain: "docs",
            providerId: "acp",
            isBug: false,
            extraSkills: [],
          },
        ],
      },
      DEFAULT_SKILL_POLICY_V1,
      catalogWithoutTdd,
    );

    const byKey = new Map(res.units.map((u) => [u.unitKey, u]));

    const namesOf = (key: string) => {
      const unit = byKey.get(key);
      expect(unit && "skills" in unit).toBe(true);
      return unit && "skills" in unit ? unit.skills.map((s) => s.name) : [];
    };

    expect(namesOf("u-reviewer")).toEqual(["global-agent-guardrails", "cross-review", "side-findings"]);
    expect(namesOf("u-planner")).toEqual(["global-agent-guardrails", "plan-wave", "before-building", "risky-changes"]);
    expect(namesOf("u-integrator")).toEqual(["global-agent-guardrails", "side-findings"]);
    expect(namesOf("u-worker-readonly")).toEqual(["global-agent-guardrails", "side-findings"]);
    expect(namesOf("u-worker-artifact")).toEqual(["global-agent-guardrails", "side-findings"]);
  });

  it("handles missing domain in project byDomain gracefully without error", () => {
    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      projects: {
        "project-alpha": {
          skills: {
            always: ["alpha-ui-kit"],
            byDomain: { ui: ["designs"] },
          },
        },
      },
    };

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-missing-domain",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "unmapped-domain",
            providerId: "codex",
            isBug: false,
            extraSkills: [],
          },
        ],
      },
      policy,
      makeCatalog(),
    );

    const u = res.units[0];
    expect("skills" in u).toBe(true);
    if (!("skills" in u)) return;
    expect(u.skills.map((s) => s.name)).toEqual([
      "global-agent-guardrails",
      "side-findings",
      "tdd",
      "alpha-ui-kit",
    ]);
  });

  it("deduplicates entries sharing the same origin (scope + path)", () => {
    const catalog = makeCatalog("project-alpha", "env-alpha-ref", [
      ...BASE_SKILLS,
      {
        id: "skill_alias_same_origin_0001",
        name: "retro-alias",
        scope: "bb-user",
        providers: [],
        path: "/skills/retro/SKILL.md",
        sha256: hexSha("d"),
      },
    ]);

    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      allowedExtraSkills: ["retro", "retro-alias"],
    };

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-origin-dedupe",
            role: "integrator",
            kind: "code",
            tier: "T1",
            domain: "ops",
            providerId: "codex",
            isBug: false,
            extraSkills: ["retro", "retro-alias"],
          },
        ],
      },
      policy,
      catalog,
    );

    const u = res.units[0];
    expect("skills" in u).toBe(true);
    if (!("skills" in u)) return;
    expect(u.skills.map((s) => s.name)).toEqual(["global-agent-guardrails", "side-findings", "retro"]);
  });
});

describe("resolveSkillsV1 — error handling, collisions, prohibitions and per-unit isolation", () => {
  it("reports skill_missing, skill_ambiguous, skill_forbidden per unit without breaking valid sibling units", () => {
    const homonymousCatalog = makeCatalog("project-alpha", "env-alpha-ref", [
      ...BASE_SKILLS,
      {
        id: "skill_homonym_plugin_0001",
        name: "shared-guide",
        scope: "plugin",
        providers: [],
        path: "/skills/plugin/shared-guide/SKILL.md",
        sha256: hexSha("e"),
      },
      {
        id: "skill_homonym_project_0002",
        name: "shared-guide",
        scope: "project",
        providers: [],
        path: "/workspace/alpha/skills/shared-guide/SKILL.md",
        sha256: hexSha("f"),
      },
    ]);

    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      revision: 2,
      projects: {
        "project-alpha": {
          skills: { always: [], byDomain: {} },
          allowedExtraSkills: ["retro", "skill_homonym_project_0002"],
        },
      },
    };

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-missing",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: ["non-existent-skill"],
          },
          {
            unitKey: "u-ambiguous",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: ["shared-guide"],
          },
          {
            unitKey: "u-forbidden",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: ["designs"],
          },
          {
            unitKey: "u-valid-canonical",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: ["skill_homonym_project_0002"],
          },
        ],
      },
      policy,
      homonymousCatalog,
    );

    const byKey = new Map(res.units.map((u) => [u.unitKey, u]));

    const missing = byKey.get("u-missing");
    expect(missing && "error" in missing && !("skills" in missing)).toBe(true);
    if (missing && "error" in missing) expect(missing.error.code).toBe("skill_missing");

    const ambiguous = byKey.get("u-ambiguous");
    expect(ambiguous && "error" in ambiguous && !("skills" in ambiguous)).toBe(true);
    if (ambiguous && "error" in ambiguous) {
      expect(ambiguous.error.code).toBe("skill_ambiguous");
      expect(ambiguous.error.message).toContain("skill_homonym_plugin_0001");
      expect(ambiguous.error.message).toContain("skill_homonym_project_0002");
    }

    const forbidden = byKey.get("u-forbidden");
    expect(forbidden && "error" in forbidden && !("skills" in forbidden)).toBe(true);
    if (forbidden && "error" in forbidden) expect(forbidden.error.code).toBe("skill_forbidden");

    const valid = byKey.get("u-valid-canonical");
    expect(valid && "skills" in valid && !("error" in valid)).toBe(true);
    if (valid && "skills" in valid) {
      expect(valid.skills.map((s) => s.id)).toContain("skill_homonym_project_0002");
    }
  });

  it("fails the unit with skill_missing when a mandatory provider guard is unavailable or incompatible", () => {
    const missingGuardCatalog = makeCatalog(
      "project-alpha",
      "env-alpha-ref",
      BASE_SKILLS.filter((s) => s.name !== "global-agent-guardrails"),
    );

    const resMissing = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u1",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "acp-grok",
            isBug: false,
            extraSkills: [],
          },
        ],
      },
      DEFAULT_SKILL_POLICY_V1,
      missingGuardCatalog,
    );

    expect("error" in resMissing.units[0]).toBe(true);
    if ("error" in resMissing.units[0]) {
      expect(resMissing.units[0].error.code).toBe("skill_missing");
    }

    const incompatibleGuardCatalog = makeCatalog(
      "project-alpha",
      "env-alpha-ref",
      BASE_SKILLS.map((s) => (s.name === "global-agent-guardrails" ? { ...s, providers: ["codex"] } : s)),
    );

    const resIncompatible = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-acp",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "acp-grok",
            isBug: false,
            extraSkills: [],
          },
          {
            unitKey: "u-codex",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: [],
          },
        ],
      },
      DEFAULT_SKILL_POLICY_V1,
      incompatibleGuardCatalog,
    );

    expect("error" in resIncompatible.units[0]).toBe(true);
    if ("error" in resIncompatible.units[0]) {
      expect(resIncompatible.units[0].error.code).toBe("skill_missing");
    }
    expect("skills" in resIncompatible.units[1]).toBe(true);
  });

  it("forbids empty IDs, paths, profiles removing mandatory guards, and mismatched environmentId", () => {
    for (const badRef of ["", "  ", "../tdd", "/abs/path/SKILL.md", "./local", "C:\\skills\\tdd", "tdd.md"]) {
      const parsed = SkillsRequestV1Schema.safeParse({
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u1",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: [badRef],
          },
        ],
      });
      expect(parsed.success, `expected ref ${JSON.stringify(badRef)} to fail`).toBe(false);
    }

    // Forbidding mandatory guard by short name fails schema validation
    expect(
      SkillPolicyV1Schema.safeParse({
        ...DEFAULT_SKILL_POLICY_V1,
        forbiddenSkills: [MANDATORY_PROVIDER_GUARD_SKILLS[0]],
      }).success,
    ).toBe(false);

    // Forbidding mandatory guard by canonical catalog ID fails at resolution time
    expect(() =>
      resolveSkillsV1(
        {
          version: 1,
          bbProjectId: "project-alpha",
          environmentId: "env-alpha-ref",
          units: [
            {
              unitKey: "u1",
              role: "worker",
              kind: "code",
              tier: "T1",
              domain: "backend",
              providerId: "codex",
              isBug: false,
              extraSkills: [],
            },
          ],
        },
        {
          ...DEFAULT_SKILL_POLICY_V1,
          forbiddenSkills: ["skill_0000000000000000000000000000000000000000000000000000000000000001"],
        },
        makeCatalog("project-alpha", "env-alpha-ref"),
      ),
    ).toThrow(/mandatory guard/i);

    // Mismatched environmentId (e.g., personal workspace instead of project reference environment)
    expect(() =>
      resolveSkillsV1(
        {
          version: 1,
          bbProjectId: "project-alpha",
          environmentId: "env-alpha-ref",
          units: [
            {
              unitKey: "u1",
              role: "worker",
              kind: "code",
              tier: "T1",
              domain: "backend",
              providerId: "codex",
              isBug: false,
              extraSkills: [],
            },
          ],
        },
        DEFAULT_SKILL_POLICY_V1,
        makeCatalog("project-alpha", "env-operator-personal"),
      ),
    ).toThrow(/environmentId/i);
  });

  it("enforces discriminated unit result (never both skills and error, never neither)", () => {
    const both = SkillsResultV1Schema.safeParse({
      version: 1,
      bbProjectId: "project-alpha",
      revision: 0,
      devServer: null,
      units: [
        {
          unitKey: "u1",
          skills: [],
          error: { code: "skill_missing", message: "boom" },
        },
      ],
    });
    expect(both.success).toBe(false);

    const neither = SkillsResultV1Schema.safeParse({
      version: 1,
      bbProjectId: "project-alpha",
      revision: 0,
      devServer: null,
      units: [{ unitKey: "u1" }],
    });
    expect(neither.success).toBe(false);
  });

  it("validates devServer rules strictly (standalone {{port}}, local healthPath, no shell)", () => {
    expect(
      ProjectDevServerV1Schema.safeParse({
        mode: "shared-singleton",
        start: { program: "bash", args: ["-c", "npm run dev --port {{port}}"], timeoutMs: 30_000 },
        healthPath: "/health",
        visualProof: "composite-gate",
        domains: ["ui"],
      }).success,
    ).toBe(false);

    expect(
      ProjectDevServerV1Schema.safeParse({
        mode: "shared-singleton",
        start: { program: "npm", args: ["run", "dev", "--port={{port}}"], timeoutMs: 30_000 },
        healthPath: "/health",
        visualProof: "composite-gate",
        domains: ["ui"],
      }).success,
    ).toBe(false);

    expect(
      ProjectDevServerV1Schema.safeParse({
        mode: "shared-singleton",
        start: { program: "npm", args: ["run", "dev", "{{port}}", "{{port}}"], timeoutMs: 30_000 },
        healthPath: "/health",
        visualProof: "composite-gate",
        domains: ["ui"],
      }).success,
    ).toBe(false);

    for (const badHealth of ["http://localhost/health", "//evil/health", "/health?x=1", "/health#top", "health"]) {
      expect(
        ProjectDevServerV1Schema.safeParse({
          mode: "shared-singleton",
          start: { program: "npm", args: ["run", "dev", "--", "--port", "{{port}}"], timeoutMs: 30_000 },
          healthPath: badHealth,
          visualProof: "composite-gate",
          domains: ["ui"],
        }).success,
        `expected healthPath ${badHealth} to fail`,
      ).toBe(false);
    }
  });
});

describe("resolveSkillsV1 — permutations and immutability", () => {
  it("produces identical deterministic output under catalog and unit permutations without mutating frozen inputs", () => {
    const policy = deepFreeze<SkillPolicyV1>({
      ...DEFAULT_SKILL_POLICY_V1,
      revision: 11,
      projects: {
        "project-alpha": {
          skills: {
            always: ["alpha-ui-kit"],
            byDomain: { ui: ["designs"] },
          },
          allowedExtraSkills: ["retro"],
          devServer: {
            mode: "shared-singleton",
            start: { program: "npm", args: ["run", "dev", "--", "--port", "{{port}}"], timeoutMs: 20_000 },
            healthPath: "/api/health",
            visualProof: "composite-gate",
            domains: ["ui"],
          },
        },
      },
    });

    const homonyms: SkillCatalogEntryV1[] = [
      ...BASE_SKILLS,
      {
        id: "skill_dup_b",
        name: "dup-skill",
        scope: "project",
        providers: [],
        path: "/workspace/alpha/skills/dup-b/SKILL.md",
        sha256: hexSha("e"),
      },
      {
        id: "skill_dup_a",
        name: "dup-skill",
        scope: "plugin",
        providers: [],
        path: "/skills/dup-a/SKILL.md",
        sha256: hexSha("f"),
      },
    ];

    const unitA = {
      unitKey: "u-a",
      role: "worker" as const,
      kind: "code" as const,
      tier: "T3" as const,
      domain: "ui",
      providerId: "codex",
      isBug: true,
      extraSkills: ["retro"],
    };
    const unitB = {
      unitKey: "u-b",
      role: "reviewer" as const,
      kind: "readonly" as const,
      tier: "T2" as const,
      domain: "backend",
      providerId: "claude-code",
      isBug: false,
      extraSkills: ["dup-skill"],
    };

    const reqForward = deepFreeze<SkillsRequestV1>({
      version: 1,
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-ref",
      units: [unitA, unitB],
    });
    const reqReversed = deepFreeze<SkillsRequestV1>({
      version: 1,
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-ref",
      units: [unitB, unitA],
    });

    const catalogForward = deepFreeze(makeCatalog("project-alpha", "env-alpha-ref", homonyms));
    const catalogReversed = deepFreeze(makeCatalog("project-alpha", "env-alpha-ref", [...homonyms].reverse()));

    const res1 = resolveSkillsV1(reqForward, policy, catalogForward);
    const res2 = resolveSkillsV1(reqForward, policy, catalogReversed);
    const res3 = resolveSkillsV1(reqReversed, policy, catalogReversed);

    // Permuting catalog yields byte-identical output (including ambiguous error message ordering)
    expect(res2).toEqual(res1);

    // Permuting units yields identical per-unit results
    expect(res3.units[0]).toEqual(res1.units[1]);
    expect(res3.units[1]).toEqual(res1.units[0]);

    // Returned devServer is a fresh copy (mutating output does not affect frozen policy)
    expect(res1.devServer).not.toBe(policy.projects["project-alpha"].devServer);
  });
});

describe("resolveSkillsV1 — positive authorization and composition for extraSkills", () => {
  it("forbids extraSkills by default when neither global nor project policy authorizes them", () => {
    const catalog = makeCatalog("project-alpha", "env-alpha-ref", [
      ...BASE_SKILLS,
      {
        id: "skill_optional_0001",
        name: "optional",
        scope: "project",
        providers: [],
        path: "/workspace/alpha/skills/optional/SKILL.md",
        sha256: hexSha("9"),
      },
    ]);

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-extra-unauth",
            role: "worker",
            kind: "code",
            tier: "T1",
            domain: "backend",
            providerId: "codex",
            isBug: false,
            extraSkills: ["optional"],
          },
        ],
      },
      DEFAULT_SKILL_POLICY_V1,
      catalog,
    );

    const u = res.units[0];
    expect("error" in u && !("skills" in u)).toBe(true);
    if ("error" in u) {
      expect(u.error.code).toBe("skill_forbidden");
    }
  });

  it("composes global and project allowedExtraSkills additively (union) while forbiddenSkills still wins", () => {
    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      revision: 5,
      allowedExtraSkills: ["retro", "designs"],
      projects: {
        "project-alpha": {
          skills: { always: [], byDomain: {} },
          allowedExtraSkills: ["alpha-ui-kit"],
          forbiddenSkills: ["designs"],
        },
      },
    };

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-global-and-project",
            role: "integrator",
            kind: "code",
            tier: "T1",
            domain: "ops",
            providerId: "codex",
            isBug: false,
            extraSkills: ["retro", "alpha-ui-kit"],
          },
          {
            unitKey: "u-project-forbids-global",
            role: "integrator",
            kind: "code",
            tier: "T1",
            domain: "ops",
            providerId: "codex",
            isBug: false,
            extraSkills: ["designs"],
          },
          {
            unitKey: "u-outside-union",
            role: "integrator",
            kind: "code",
            tier: "T1",
            domain: "ops",
            providerId: "codex",
            isBug: false,
            extraSkills: ["beta-design-tokens"],
          },
        ],
      },
      policy,
      makeCatalog("project-alpha", "env-alpha-ref"),
    );

    const byKey = new Map(res.units.map((u) => [u.unitKey, u]));

    const allowed = byKey.get("u-global-and-project");
    expect(allowed && "skills" in allowed).toBe(true);
    if (allowed && "skills" in allowed) {
      expect(allowed.skills.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([
        { name: "global-agent-guardrails", reason: "provider:guard" },
        { name: "side-findings", reason: "role:always" },
        { name: "retro", reason: "extra" },
        { name: "alpha-ui-kit", reason: "extra" },
      ]);
    }

    const deniedByProject = byKey.get("u-project-forbids-global");
    expect(deniedByProject && "error" in deniedByProject).toBe(true);
    if (deniedByProject && "error" in deniedByProject) {
      expect(deniedByProject.error.code).toBe("skill_forbidden");
    }

    const deniedOutside = byKey.get("u-outside-union");
    expect(deniedOutside && "error" in deniedOutside).toBe(true);
    if (deniedOutside && "error" in deniedOutside) {
      expect(deniedOutside.error.code).toBe("skill_forbidden");
    }
  });

  it("does not let an ambiguous short name in allowedExtraSkills authorize homonymous skills by canonical id", () => {
    const homonymousCatalog = makeCatalog("project-alpha", "env-alpha-ref", [
      ...BASE_SKILLS,
      {
        id: "skill_homonym_plugin_0001",
        name: "shared-guide",
        scope: "plugin",
        providers: [],
        path: "/skills/plugin/shared-guide/SKILL.md",
        sha256: hexSha("e"),
      },
      {
        id: "skill_homonym_project_0002",
        name: "shared-guide",
        scope: "project",
        providers: [],
        path: "/workspace/alpha/skills/shared-guide/SKILL.md",
        sha256: hexSha("f"),
      },
    ]);

    const policy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      allowedExtraSkills: ["shared-guide"],
    };

    const res = resolveSkillsV1(
      {
        version: 1,
        bbProjectId: "project-alpha",
        environmentId: "env-alpha-ref",
        units: [
          {
            unitKey: "u-ambiguous-allow",
            role: "integrator",
            kind: "code",
            tier: "T1",
            domain: "ops",
            providerId: "codex",
            isBug: false,
            extraSkills: ["skill_homonym_plugin_0001"],
          },
        ],
      },
      policy,
      homonymousCatalog,
    );

    const u = res.units[0];
    expect("error" in u && !("skills" in u)).toBe(true);
    if ("error" in u) {
      expect(u.error.code).toBe("skill_forbidden");
    }
  });

  it("keeps resolveSkillsV1 strictly independent of preview: unitKey while buildPreviewSkillPolicy widens only for explicit preview (BBP-154)", async () => {
    const { buildPreviewSkillPolicy } = await import("../src/engine/skill-policy");
    const catalog = makeCatalog("project-alpha", "env-alpha-ref");
    const strictPolicy: SkillPolicyV1 = {
      ...DEFAULT_SKILL_POLICY_V1,
      forbiddenSkills: ["designs"],
    };

    const previewKeyRequest = {
      version: 1 as const,
      bbProjectId: "project-alpha",
      environmentId: "env-alpha-ref",
      units: [
        {
          unitKey: "preview:worker",
          role: "worker" as const,
          kind: "code" as const,
          tier: "T2" as const,
          domain: "backend",
          providerId: "codex",
          isBug: false,
          extraSkills: ["retro"],
        },
      ],
    };

    // Strict resolution ignores the "preview:" prefix and rejects unauthorized extraSkills
    const strictRes = resolveSkillsV1(previewKeyRequest, strictPolicy, catalog);
    const strictUnit = strictRes.units[0];
    expect("error" in strictUnit).toBe(true);
    if ("error" in strictUnit) {
      expect(strictUnit.error.code).toBe("skill_forbidden");
    }

    // Explicit preview policy allows catalog skills for draft preview...
    const previewPolicy = buildPreviewSkillPolicy(strictPolicy, catalog);
    const previewRes = resolveSkillsV1(previewKeyRequest, previewPolicy, catalog);
    const previewUnit = previewRes.units[0];
    expect("skills" in previewUnit).toBe(true);
    if ("skills" in previewUnit) {
      expect(previewUnit.skills.map((s) => s.name)).toContain("retro");
    }

    // ...while still honoring forbiddenSkills
    const forbiddenPreviewRes = resolveSkillsV1(
      {
        ...previewKeyRequest,
        units: [{ ...previewKeyRequest.units[0], extraSkills: ["designs"] }],
      },
      previewPolicy,
      catalog,
    );
    const forbiddenUnit = forbiddenPreviewRes.units[0];
    expect("error" in forbiddenUnit).toBe(true);
    if ("error" in forbiddenUnit) {
      expect(forbiddenUnit.error.code).toBe("skill_forbidden");
    }
  });
});
