import { z } from "zod";
import { CommandSpecSchema } from "../release-train/schema";
import { tierSchema } from "./types";

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const PATH_LIKE_RE = /[\\/]|(?:^|[./\\])\.\.(?:$|[./\\])|^file:/i;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const UNIT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SKILL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const DOMAIN_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const PORT_PLACEHOLDER = "{{port}}";

const nonBlank = z.string().trim().min(1);

export const MANDATORY_PROVIDER_GUARD_SKILLS = Object.freeze(["global-agent-guardrails"] as const);
const MANDATORY_GUARD_SET = new Set<string>(MANDATORY_PROVIDER_GUARD_SKILLS);

function isSafeSkillRef(value: string): boolean {
  if (!value || value !== value.trim()) return false;
  if (CONTROL_CHARS_RE.test(value)) return false;
  if (WINDOWS_DRIVE_RE.test(value)) return false;
  if (PATH_LIKE_RE.test(value)) return false;
  if (value.includes("..")) return false;
  if (/\.md$/i.test(value)) return false;
  return SKILL_REF_RE.test(value);
}

function isSafeHealthPath(value: string): boolean {
  if (!value.startsWith("/")) return false;
  if (value.length > 256) return false;
  if (CONTROL_CHARS_RE.test(value) || /\s/.test(value)) return false;
  if (value.startsWith("//") || value.includes("\\") || value.includes("..")) return false;
  if (value.includes("?") || value.includes("#") || value.includes("://")) return false;
  return true;
}

export const SafeIdentifierSchema = z
  .string()
  .min(1, "Identifier must not be empty")
  .max(80)
  .refine(
    (value) => value === value.trim() && !CONTROL_CHARS_RE.test(value) && SAFE_ID_RE.test(value),
    "Identifier must be a safe non-empty identifier without paths or control characters",
  );

export const UnitKeySchema = z
  .string()
  .min(1, "unitKey must not be empty")
  .max(64)
  .refine(
    (value) => value === value.trim() && !CONTROL_CHARS_RE.test(value) && UNIT_KEY_RE.test(value),
    "unitKey must be a safe non-empty identifier",
  );

export const SkillRefSchema = z
  .string()
  .min(1, "Skill reference must not be empty")
  .max(128)
  .refine(isSafeSkillRef, "Skill reference must be a canonical id or short name (paths and empty IDs are forbidden)");

export const DomainKeySchema = z
  .string()
  .min(1, "Domain must not be empty")
  .max(80)
  .refine(
    (value) => value === value.trim() && !CONTROL_CHARS_RE.test(value) && DOMAIN_KEY_RE.test(value),
    "Domain must be a safe non-empty identifier",
  );

export const SkillRoleV1Schema = z.enum(["worker", "reserve", "reviewer", "planner", "integrator"]);
export const SkillPolicyRoleKeySchema = z.enum(["worker", "reviewer", "integrator", "planner"]);
export const SkillUnitKindV1Schema = z.enum(["code", "readonly", "artifact"]);
export const SkillErrorCodeSchema = z.enum(["skill_missing", "skill_ambiguous", "skill_forbidden"]);
export const SkillReasonV1Schema = z.enum([
  "provider:guard",
  "role:always",
  "role:onBug",
  "role:onT3",
  "project:always",
  "project:byDomain",
  "extra",
]);

export const ProjectDevServerV1Schema = z
  .strictObject({
    mode: z.literal("shared-singleton"),
    start: CommandSpecSchema,
    healthPath: z.string().refine(isSafeHealthPath, {
      message: "healthPath must be a local origin-relative path without authority, query, or fragment",
    }),
    visualProof: z.literal("composite-gate"),
    domains: z.array(DomainKeySchema).min(1),
  })
  .superRefine((devServer, ctx) => {
    let exactPortCount = 0;
    for (const [index, arg] of devServer.start.args.entries()) {
      if (arg === PORT_PLACEHOLDER) {
        exactPortCount += 1;
      } else if (arg.includes(PORT_PLACEHOLDER)) {
        ctx.addIssue({
          code: "custom",
          path: ["start", "args", index],
          message: "{{port}} must appear as a standalone argument",
        });
      }
    }
    if (exactPortCount !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["start", "args"],
        message: "devServer.start.args must contain {{port}} as a standalone argument exactly once",
      });
    }
  });

export const RoleSkillRulesV1Schema = z.strictObject({
  always: z.array(SkillRefSchema).default([]),
  onBug: z.array(SkillRefSchema).default([]),
  onT3: z.array(SkillRefSchema).default([]),
});

export const ProjectSkillProfileV1Schema = z
  .strictObject({
    referenceEnvironmentId: SafeIdentifierSchema.optional(),
    skills: z.strictObject({
      always: z.array(SkillRefSchema).default([]),
      byDomain: z.record(DomainKeySchema, z.array(SkillRefSchema)).default({}),
    }),
    devServer: ProjectDevServerV1Schema.nullable().optional(),
    /**
     * Project-level positive allow-list for unit `extraSkills`.
     * Composed additively (union) with `policy.allowedExtraSkills`; `forbiddenSkills` always wins.
     */
    allowedExtraSkills: z.array(SkillRefSchema).optional(),
    forbiddenSkills: z.array(SkillRefSchema).optional(),
  })
  .superRefine((project, ctx) => {
    for (const [index, ref] of (project.forbiddenSkills ?? []).entries()) {
      if (MANDATORY_GUARD_SET.has(ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["forbiddenSkills", index],
          message: `Project profile cannot forbid mandatory guard skill "${ref}"`,
        });
      }
    }
  });

const ProviderGuardKeySchema = z
  .string()
  .min(1)
  .max(80)
  .refine(
    (value) => value === "*" || SAFE_ID_RE.test(value),
    'Provider guard key must be "*" or a safe provider identifier',
  );

export const SkillPolicyV1Schema = z
  .strictObject({
    version: z.literal(1),
    revision: z.int().min(0),
    providerGuards: z.record(ProviderGuardKeySchema, z.array(SkillRefSchema)).optional(),
    /**
     * Global positive allow-list for unit `extraSkills` (default-deny when omitted or empty).
     * Composed additively (union) with `projects[bbProjectId].allowedExtraSkills`;
     * `forbiddenSkills` (global or project) always overrides authorization.
     */
    allowedExtraSkills: z.array(SkillRefSchema).optional(),
    forbiddenSkills: z.array(SkillRefSchema).optional(),
    roles: z.strictObject({
      worker: RoleSkillRulesV1Schema,
      reviewer: RoleSkillRulesV1Schema,
      integrator: RoleSkillRulesV1Schema,
      planner: RoleSkillRulesV1Schema,
    }),
    projects: z.record(SafeIdentifierSchema, ProjectSkillProfileV1Schema).default({}),
  })
  .superRefine((policy, ctx) => {
    for (const [index, ref] of (policy.forbiddenSkills ?? []).entries()) {
      if (MANDATORY_GUARD_SET.has(ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["forbiddenSkills", index],
          message: `Policy cannot forbid mandatory guard skill "${ref}"`,
        });
      }
    }
  });

export const SkillCatalogEntryV1Schema = z.strictObject({
  id: SkillRefSchema,
  name: SkillRefSchema,
  scope: nonBlank.max(64).refine((v) => !CONTROL_CHARS_RE.test(v), "scope must not contain control characters"),
  providers: z.array(SafeIdentifierSchema).default([]),
  path: nonBlank.max(1024).refine((v) => !CONTROL_CHARS_RE.test(v), "path must not contain control characters"),
  sha256: z.string().regex(SHA256_HEX_RE, "sha256 must be a 64-character hex digest"),
});

export const SkillCatalogV1Schema = z.strictObject({
  bbProjectId: SafeIdentifierSchema,
  environmentId: SafeIdentifierSchema,
  skills: z.array(SkillCatalogEntryV1Schema),
});

export const SkillsRequestUnitV1Schema = z.strictObject({
  unitKey: UnitKeySchema,
  role: SkillRoleV1Schema,
  kind: SkillUnitKindV1Schema,
  tier: tierSchema,
  domain: DomainKeySchema,
  providerId: SafeIdentifierSchema,
  isBug: z.boolean().default(false),
  extraSkills: z.array(SkillRefSchema).default([]),
});

export const SkillsRequestV1Schema = z
  .strictObject({
    version: z.literal(1),
    bbProjectId: SafeIdentifierSchema,
    environmentId: SafeIdentifierSchema,
    units: z.array(SkillsRequestUnitV1Schema).min(1),
  })
  .superRefine((request, ctx) => {
    const seen = new Set<string>();
    for (const [index, unit] of request.units.entries()) {
      if (seen.has(unit.unitKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["units", index, "unitKey"],
          message: `Duplicate unitKey: ${unit.unitKey}`,
        });
      } else {
        seen.add(unit.unitKey);
      }
    }
  });

export const ResolvedSkillV1Schema = z.strictObject({
  id: SkillRefSchema,
  name: SkillRefSchema,
  scope: nonBlank.max(64),
  path: nonBlank.max(1024),
  sha256: z.string().regex(SHA256_HEX_RE, "sha256 must be a 64-character hex digest"),
  reason: SkillReasonV1Schema,
});

export const SkillsResultUnitErrorV1Schema = z.strictObject({
  unitKey: UnitKeySchema,
  error: z.strictObject({
    code: SkillErrorCodeSchema,
    message: nonBlank.max(500),
  }),
});

export const SkillsResultUnitSuccessV1Schema = z.strictObject({
  unitKey: UnitKeySchema,
  skills: z.array(ResolvedSkillV1Schema),
});

export const SkillsResultUnitV1Schema = z.union([
  SkillsResultUnitSuccessV1Schema,
  SkillsResultUnitErrorV1Schema,
]);

export const SkillsResultV1Schema = z
  .strictObject({
    version: z.literal(1),
    bbProjectId: SafeIdentifierSchema,
    revision: z.int().min(0),
    units: z.array(SkillsResultUnitV1Schema).min(1),
    devServer: ProjectDevServerV1Schema.nullable(),
  })
  .superRefine((result, ctx) => {
    const seen = new Set<string>();
    for (const [index, unit] of result.units.entries()) {
      if (seen.has(unit.unitKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["units", index, "unitKey"],
          message: `Duplicate result unitKey: ${unit.unitKey}`,
        });
      } else {
        seen.add(unit.unitKey);
      }
    }
  });

export type SkillRoleV1 = z.infer<typeof SkillRoleV1Schema>;
export type SkillPolicyRoleKey = z.infer<typeof SkillPolicyRoleKeySchema>;
export type SkillUnitKindV1 = z.infer<typeof SkillUnitKindV1Schema>;
export type SkillErrorCode = z.infer<typeof SkillErrorCodeSchema>;
export type SkillReasonV1 = z.infer<typeof SkillReasonV1Schema>;
export type ProjectDevServerV1 = z.infer<typeof ProjectDevServerV1Schema>;
export type RoleSkillRulesV1 = z.infer<typeof RoleSkillRulesV1Schema>;
export type ProjectSkillProfileV1 = z.infer<typeof ProjectSkillProfileV1Schema>;
export type SkillPolicyV1 = z.infer<typeof SkillPolicyV1Schema>;
export type SkillCatalogEntryV1 = z.infer<typeof SkillCatalogEntryV1Schema>;
export type SkillCatalogV1 = z.infer<typeof SkillCatalogV1Schema>;
export type SkillsRequestUnitV1 = z.infer<typeof SkillsRequestUnitV1Schema>;
export type SkillsRequestV1 = z.infer<typeof SkillsRequestV1Schema>;
export type ResolvedSkillV1 = z.infer<typeof ResolvedSkillV1Schema>;
export type SkillsResultUnitV1 = z.infer<typeof SkillsResultUnitV1Schema>;
export type SkillsResultV1 = z.infer<typeof SkillsResultV1Schema>;

/** Portable generic default skill policy shipped with the plugin (no repo/tech heuristics). */
export const DEFAULT_SKILL_POLICY_V1: Readonly<SkillPolicyV1> = Object.freeze({
  version: 1,
  revision: 0,
  roles: Object.freeze({
    worker: Object.freeze({
      always: ["side-findings", "tdd"],
      onBug: ["systematic-debugging"],
      onT3: ["risky-changes"],
    }),
    reviewer: Object.freeze({
      always: ["cross-review", "side-findings"],
      onBug: [],
      onT3: ["risky-changes"],
    }),
    integrator: Object.freeze({
      always: ["side-findings"],
      onBug: [],
      onT3: ["risky-changes"],
    }),
    planner: Object.freeze({
      always: ["plan-wave", "before-building"],
      onBug: [],
      onT3: ["risky-changes"],
    }),
  }),
  projects: Object.freeze({}),
});

type SkillCandidate = {
  ref: string;
  reason: SkillReasonV1;
  isMandatoryGuard?: boolean;
};

type CatalogMatchResult =
  | { ok: true; entry: SkillCatalogEntryV1 }
  | { ok: false; code: SkillErrorCode; message: string };

function isProviderCompatible(entry: SkillCatalogEntryV1, providerId: string): boolean {
  return entry.providers.length === 0 || entry.providers.includes(providerId);
}

function originKey(entry: SkillCatalogEntryV1): string {
  return `${entry.scope}\0${entry.path}`;
}

function resolveCatalogEntry(
  ref: string,
  catalogEntries: readonly SkillCatalogEntryV1[],
  providerId: string,
): CatalogMatchResult {
  if (!isSafeSkillRef(ref)) {
    return {
      ok: false,
      code: "skill_forbidden",
      message: `Forbidden skill reference "${ref}"`,
    };
  }

  const byId = catalogEntries.filter((entry) => entry.id === ref);
  if (byId.length > 0) {
    const compatible = byId.filter((entry) => isProviderCompatible(entry, providerId));
    if (compatible.length === 0) {
      return {
        ok: false,
        code: "skill_missing",
        message: `Skill "${ref}" is not available for provider "${providerId}"`,
      };
    }
    const uniqueOrigins = new Map(compatible.map((entry) => [originKey(entry), entry]));
    if (uniqueOrigins.size > 1) {
      return {
        ok: false,
        code: "skill_ambiguous",
        message: `Skill id "${ref}" has conflicting catalog origins`,
      };
    }
    return { ok: true, entry: compatible[0] };
  }

  const byName = catalogEntries.filter((entry) => entry.name === ref);
  if (byName.length === 0) {
    return {
      ok: false,
      code: "skill_missing",
      message: `Skill "${ref}" not found in catalog`,
    };
  }

  const compatible = byName.filter((entry) => isProviderCompatible(entry, providerId));
  if (compatible.length === 0) {
    return {
      ok: false,
      code: "skill_missing",
      message: `Skill "${ref}" is not available for provider "${providerId}"`,
    };
  }

  const distinctById = new Map(compatible.map((entry) => [entry.id, entry]));
  if (distinctById.size > 1) {
    const ids = [...distinctById.keys()].sort().join(", ");
    return {
      ok: false,
      code: "skill_ambiguous",
      message: `Short skill name "${ref}" is ambiguous across catalog entries (${ids}); use a canonical skill id`,
    };
  }

  return { ok: true, entry: compatible[0] };
}

function matchesAnyRef(entry: SkillCatalogEntryV1, ref: string, list: readonly string[]): boolean {
  return list.includes(ref) || list.includes(entry.id) || list.includes(entry.name);
}

/**
 * Positive authorization check for unit `extraSkills` (default-deny).
 *
 * Contract:
 * - Effective allow-list is the additive union of `policy.allowedExtraSkills` and
 *   `projectProfile?.allowedExtraSkills` (empty when both are omitted).
 * - `forbiddenSkills` (global or project) is enforced before this check and always wins.
 * - An allow-list reference authorizes `entry` if it matches `entry.id` canonically, or if it
 *   matches `entry.name` and that short name resolves unambiguously to `entry.id` for `providerId`.
 */
function isExtraSkillAuthorized(
  entry: SkillCatalogEntryV1,
  catalogEntries: readonly SkillCatalogEntryV1[],
  providerId: string,
  allowedRefs: readonly string[],
): boolean {
  for (const allowedRef of allowedRefs) {
    if (allowedRef === entry.id) {
      return true;
    }
    if (allowedRef === entry.name) {
      const resolved = resolveCatalogEntry(allowedRef, catalogEntries, providerId);
      if (resolved.ok && resolved.entry.id === entry.id) {
        return true;
      }
    }
  }
  return false;
}

function cloneDevServer(devServer: ProjectDevServerV1 | null | undefined): ProjectDevServerV1 | null {
  if (!devServer) return null;
  return {
    mode: devServer.mode,
    start: {
      program: devServer.start.program,
      args: [...devServer.start.args],
      timeoutMs: devServer.start.timeoutMs,
    },
    healthPath: devServer.healthPath,
    visualProof: devServer.visualProof,
    domains: [...devServer.domains],
  };
}

function assertPolicyDoesNotForbidMandatoryGuards(
  policy: SkillPolicyV1,
  projectProfile: ProjectSkillProfileV1 | undefined,
  catalogEntries: readonly SkillCatalogEntryV1[],
): void {
  const mandatoryEntries = catalogEntries.filter((entry) => MANDATORY_GUARD_SET.has(entry.name));
  const mandatoryRefs = new Set<string>([
    ...MANDATORY_PROVIDER_GUARD_SKILLS,
    ...mandatoryEntries.map((entry) => entry.id),
  ]);
  const combinedForbidden = [
    ...(policy.forbiddenSkills ?? []),
    ...(projectProfile?.forbiddenSkills ?? []),
  ];
  for (const ref of combinedForbidden) {
    if (mandatoryRefs.has(ref)) {
      throw new Error(`Policy cannot forbid mandatory guard skill "${ref}"`);
    }
  }
}

function collectUnitCandidates(
  unit: SkillsRequestUnitV1,
  policy: SkillPolicyV1,
  projectProfile: ProjectSkillProfileV1 | undefined,
): SkillCandidate[] {
  const candidates: SkillCandidate[] = [];

  for (const guardRef of MANDATORY_PROVIDER_GUARD_SKILLS) {
    candidates.push({ ref: guardRef, reason: "provider:guard", isMandatoryGuard: true });
  }
  if (policy.providerGuards) {
    if (Object.hasOwn(policy.providerGuards, "*")) {
      for (const guardRef of policy.providerGuards["*"]) {
        candidates.push({ ref: guardRef, reason: "provider:guard", isMandatoryGuard: true });
      }
    }
    if (Object.hasOwn(policy.providerGuards, unit.providerId)) {
      for (const guardRef of policy.providerGuards[unit.providerId]) {
        candidates.push({ ref: guardRef, reason: "provider:guard", isMandatoryGuard: true });
      }
    }
  }

  const effectiveRole: SkillPolicyRoleKey = unit.role === "reserve" ? "worker" : unit.role;
  const roleRules = policy.roles[effectiveRole];

  for (const ref of roleRules.always) {
    candidates.push({ ref, reason: "role:always" });
  }
  if (unit.isBug) {
    for (const ref of roleRules.onBug) {
      candidates.push({ ref, reason: "role:onBug" });
    }
  }
  if (unit.tier === "T3") {
    for (const ref of roleRules.onT3) {
      candidates.push({ ref, reason: "role:onT3" });
    }
  }

  if (projectProfile) {
    for (const ref of projectProfile.skills.always) {
      candidates.push({ ref, reason: "project:always" });
    }
    const domainSkills = Object.hasOwn(projectProfile.skills.byDomain, unit.domain)
      ? projectProfile.skills.byDomain[unit.domain]
      : undefined;
    for (const ref of domainSkills ?? []) {
      candidates.push({ ref, reason: "project:byDomain" });
    }
  }

  for (const ref of unit.extraSkills) {
    candidates.push({ ref, reason: "extra" });
  }

  return candidates;
}

function isRoleLayer(reason: SkillReasonV1): boolean {
  return reason === "role:always" || reason === "role:onBug" || reason === "role:onT3";
}

function resolveUnit(
  unit: SkillsRequestUnitV1,
  policy: SkillPolicyV1,
  projectProfile: ProjectSkillProfileV1 | undefined,
  catalogEntries: readonly SkillCatalogEntryV1[],
): SkillsResultUnitV1 {
  const candidates = collectUnitCandidates(unit, policy, projectProfile);
  const resolved: ResolvedSkillV1[] = [];
  const seenIds = new Set<string>();
  const seenOrigins = new Set<string>();

  const forbiddenAll = [
    ...(policy.forbiddenSkills ?? []),
    ...(projectProfile?.forbiddenSkills ?? []),
  ];
  const allowedExtraAll = [
    ...(policy.allowedExtraSkills ?? []),
    ...(projectProfile?.allowedExtraSkills ?? []),
  ];

  for (const candidate of candidates) {
    if (unit.kind !== "code" && isRoleLayer(candidate.reason) && candidate.ref === "tdd") {
      continue;
    }

    const match = resolveCatalogEntry(candidate.ref, catalogEntries, unit.providerId);
    if (!match.ok) {
      return {
        unitKey: unit.unitKey,
        error: { code: match.code, message: match.message },
      };
    }

    const entry = match.entry;

    if (unit.kind !== "code" && isRoleLayer(candidate.reason) && entry.name === "tdd") {
      continue;
    }

    if (!candidate.isMandatoryGuard && forbiddenAll.length > 0 && matchesAnyRef(entry, candidate.ref, forbiddenAll)) {
      return {
        unitKey: unit.unitKey,
        error: {
          code: "skill_forbidden",
          message: `Skill "${candidate.ref}" (${entry.id}) is forbidden by policy`,
        },
      };
    }

    if (candidate.reason === "extra") {
      if (!isExtraSkillAuthorized(entry, catalogEntries, unit.providerId, allowedExtraAll)) {
        return {
          unitKey: unit.unitKey,
          error: {
            code: "skill_forbidden",
            message: `Extra skill "${candidate.ref}" (${entry.id}) is not authorized by global or project policy`,
          },
        };
      }
    }

    const origin = originKey(entry);
    if (seenIds.has(entry.id) || seenOrigins.has(origin)) {
      continue;
    }

    seenIds.add(entry.id);
    seenOrigins.add(origin);
    resolved.push({
      id: entry.id,
      name: entry.name,
      scope: entry.scope,
      path: entry.path,
      sha256: entry.sha256,
      reason: candidate.reason,
    });
  }

  return {
    unitKey: unit.unitKey,
    skills: resolved,
  };
}

export function buildPreviewSkillPolicy(
  basePolicyInput: z.input<typeof SkillPolicyV1Schema>,
  catalogInput: z.input<typeof SkillCatalogV1Schema>,
): SkillPolicyV1 {
  const basePolicy = SkillPolicyV1Schema.parse(basePolicyInput);
  const catalog = SkillCatalogV1Schema.parse(catalogInput);
  return {
    ...basePolicy,
    allowedExtraSkills: catalog.skills.map((entry) => entry.id),
  };
}

export function resolveSkillsV1(
  requestInput: z.input<typeof SkillsRequestV1Schema>,
  policyInput: z.input<typeof SkillPolicyV1Schema>,
  catalogInput: z.input<typeof SkillCatalogV1Schema>,
): SkillsResultV1 {
  const request = SkillsRequestV1Schema.parse(requestInput);
  const policy = SkillPolicyV1Schema.parse(policyInput);
  const catalog = SkillCatalogV1Schema.parse(catalogInput);

  if (catalog.bbProjectId !== request.bbProjectId) {
    throw new Error(
      `Catalog bbProjectId "${catalog.bbProjectId}" does not match request bbProjectId "${request.bbProjectId}"`,
    );
  }
  if (catalog.environmentId !== request.environmentId) {
    throw new Error(
      `Catalog environmentId "${catalog.environmentId}" does not match authorized project environmentId "${request.environmentId}"`,
    );
  }

  const projectProfile = Object.hasOwn(policy.projects, request.bbProjectId)
    ? policy.projects[request.bbProjectId]
    : undefined;

  if (
    projectProfile?.referenceEnvironmentId !== undefined
    && projectProfile.referenceEnvironmentId !== request.environmentId
  ) {
    throw new Error(
      `Request environmentId "${request.environmentId}" does not match project reference environmentId "${projectProfile.referenceEnvironmentId}"`,
    );
  }

  assertPolicyDoesNotForbidMandatoryGuards(policy, projectProfile, catalog.skills);

  const units = request.units.map((unit) => resolveUnit(unit, policy, projectProfile, catalog.skills));

  return SkillsResultV1Schema.parse({
    version: 1,
    bbProjectId: request.bbProjectId,
    revision: policy.revision,
    units,
    devServer: cloneDevServer(projectProfile?.devServer),
  });
}
