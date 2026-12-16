import { z } from "zod";
import { CommandSpecSchema, isSafeCommandArg, isSafeProgramName, isSafeRegexPattern } from "../release-train/schema";

export const PROFILES_KEY = "harness:profiles";
export const PORT_PLACEHOLDER = "{{port}}";

/** Declarative argument slot in an owner-approved dev-server adapter grammar. */
export type DevServerArgSlot =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "port" }
  | { readonly kind: "pattern"; readonly pattern: RegExp; readonly description?: string };

/** One exact command form permitted by an owner-approved dev-server adapter. */
export interface DevServerCommandGrammar {
  readonly program: string;
  readonly args: readonly DevServerArgSlot[];
}

/**
 * Owner-approved dev-server command adapter contract.
 * Without a valid contract bound at runtime, devServer configuration stays unavailable (fail-closed).
 */
export interface DevServerCommandAdapter {
  readonly id: string;
  readonly approvedByOwner: true;
  readonly grammars: readonly DevServerCommandGrammar[];
}

const INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "--call", "--import", "--require", "-r"]);
const ARG_RE = /^[A-Za-z0-9_.:=@%+,/{}-]+$/;
const hasTraversal = (value: string) => /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value);
const isAbsoluteOrProtocolUrl = (value: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("//");

function isSafeAdapterArg(arg: string): boolean {
  return isSafeCommandArg(arg)
    && !INLINE_FLAGS.has(arg.toLowerCase())
    && ARG_RE.test(arg)
    && !hasTraversal(arg)
    && !isAbsoluteOrProtocolUrl(arg);
}

function isValidGrammar(grammar: DevServerCommandGrammar): boolean {
  if (!grammar || typeof grammar.program !== "string" || !Array.isArray(grammar.args) || grammar.args.length === 0) {
    return false;
  }
  if (/[\\/\s]/.test(grammar.program) || !isSafeProgramName(grammar.program)) return false;
  let portSlots = 0;
  for (const slot of grammar.args) {
    if (!slot || typeof slot !== "object") return false;
    if (slot.kind === "port") {
      portSlots += 1;
    } else if (slot.kind === "literal") {
      if (typeof slot.value !== "string" || slot.value.length === 0 || slot.value.includes(PORT_PLACEHOLDER) || !isSafeAdapterArg(slot.value)) {
        return false;
      }
    } else if (slot.kind === "pattern") {
      if (!(slot.pattern instanceof RegExp) || slot.pattern.global || slot.pattern.sticky || !isSafeRegexPattern(slot.pattern.source)) {
        return false;
      }
    } else {
      return false;
    }
  }
  return portSlots === 1;
}

export function isValidDevServerAdapter(adapter: DevServerCommandAdapter | undefined): adapter is DevServerCommandAdapter {
  if (!adapter || typeof adapter !== "object") return false;
  if (adapter.approvedByOwner !== true) return false;
  if (typeof adapter.id !== "string" || adapter.id.trim().length === 0 || adapter.id.length > 128) return false;
  if (!Array.isArray(adapter.grammars) || adapter.grammars.length === 0) return false;
  return adapter.grammars.every(isValidGrammar);
}

function matchesAdapterGrammar(grammar: DevServerCommandGrammar, program: string, args: readonly string[]): boolean {
  if (grammar.program !== program || grammar.args.length !== args.length) return false;
  return grammar.args.every((slot, i) => {
    if (slot.kind === "literal") return args[i] === slot.value;
    if (slot.kind === "port") return args[i] === PORT_PLACEHOLDER;
    return slot.pattern.test(args[i]);
  });
}

const idSchema = z.string().trim().min(1).max(128);
const idList = z.array(idSchema).max(256);

export const ProfileRolesSchema = z.strictObject({
  worker: idList, reviewer: idList, integrator: idList, planner: idList,
});

/** Structural devServer validation independent of runtime adapter authorization. */
export const StoredDevServerSchema = z.strictObject({
  mode: z.literal("shared-singleton"),
  start: CommandSpecSchema,
  healthPath: z.string().max(256),
  visualProof: z.literal("composite-gate"),
  domains: z.array(idSchema).max(64),
}).superRefine((server, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const { program, args } = server.start;
  if (/[\\/\s]/.test(program)) {
    issue(["start", "program"], "Program must be a bare executable name without path separators or whitespace");
  }
  const ports = args.filter((arg) => arg.includes(PORT_PLACEHOLDER));
  if (ports.length !== 1 || ports[0] !== PORT_PLACEHOLDER) {
    issue(["start", "args"], `Exactly one standalone ${PORT_PLACEHOLDER} argument is required`);
  }
  args.forEach((arg, index) => {
    if (!isSafeAdapterArg(arg)) {
      issue(["start", "args", index], "Argument is not allowed by the approved dev-server adapter");
    }
  });
  const path = server.healthPath;
  if (!path.startsWith("/") || path.startsWith("//") || /[?#\\\s\0-\x1f]/.test(path) || hasTraversal(path)) {
    issue(["healthPath"], "healthPath must be a relative path without authority, query or fragment");
  }
});

export const StoredProjectProfileSchema = z.strictObject({
  skills: z.strictObject({ always: idList, byDomain: z.record(idSchema, idList) }),
  devServer: StoredDevServerSchema.optional(),
});

export const StoredProfileStoreV1Schema = z.strictObject({
  version: z.literal(1),
  revision: z.int().min(0),
  roles: ProfileRolesSchema,
  projects: z.record(idSchema, StoredProjectProfileSchema),
});

export function createDevServerSchema(adapter?: DevServerCommandAdapter) {
  const validAdapter = isValidDevServerAdapter(adapter) ? adapter : undefined;
  return StoredDevServerSchema.superRefine((server, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const { program, args } = server.start;
    if (!validAdapter) {
      issue(["start"], "Dev server configuration is unavailable until an owner-approved command adapter contract is bound");
    } else if (/[\\/\s]/.test(program) || !validAdapter.grammars.some((g) => g.program === program)) {
      issue(["start", "program"], "Program is not part of the approved dev-server adapter");
    } else if (!validAdapter.grammars.some((g) => matchesAdapterGrammar(g, program, args))) {
      issue(["start", "args"], "Arguments do not match the approved dev-server adapter grammar");
    }
  });
}

export function createProfileStoreSchemas(adapter?: DevServerCommandAdapter) {
  const devServerSchema = createDevServerSchema(adapter);
  const projectProfileSchema = z.strictObject({
    skills: z.strictObject({ always: idList, byDomain: z.record(idSchema, idList) }),
    devServer: devServerSchema.optional(),
  });
  const profileStoreV1Schema = z.strictObject({
    version: z.literal(1),
    revision: z.int().min(0),
    roles: ProfileRolesSchema,
    projects: z.record(idSchema, projectProfileSchema),
  });
  /** `null` resets (removes) one project profile; absent keys stay untouched. */
  const profilePatchSchema = z.strictObject({
    roles: ProfileRolesSchema.partial().optional(),
    projects: z.record(idSchema, projectProfileSchema.nullable()).optional(),
  });
  return {
    DevServerSchema: devServerSchema,
    ProjectProfileSchema: projectProfileSchema,
    ProfileStoreV1Schema: profileStoreV1Schema,
    ProfilePatchSchema: profilePatchSchema,
  };
}

/** Default schemas keep devServer unavailable until an owner-approved adapter contract is bound. */
const defaultSchemas = createProfileStoreSchemas(undefined);
export const DevServerSchema = defaultSchemas.DevServerSchema;
export type DevServer = z.infer<typeof DevServerSchema>;

export const ProjectProfileSchema = defaultSchemas.ProjectProfileSchema;
export type ProjectProfile = z.infer<typeof ProjectProfileSchema>;

export const ProfileStoreV1Schema = defaultSchemas.ProfileStoreV1Schema;
export type ProfileStoreV1 = z.infer<typeof ProfileStoreV1Schema>;

export const ProfilePatchSchema = defaultSchemas.ProfilePatchSchema;
export type ProfilePatch = z.infer<typeof ProfilePatchSchema>;

export function createDefaultProfileStore(): ProfileStoreV1 {
  return { version: 1, revision: 0, roles: { worker: [], reviewer: [], integrator: [], planner: [] }, projects: {} };
}

export class ProfileRevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  constructor(readonly expectedRevision: number, readonly actualRevision: number) {
    super(`Profile store revision conflict: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = "ProfileRevisionConflictError";
  }
}

export class ProfileStoreInvalidError extends Error {
  readonly code = "STORE_INVALID" as const;
  constructor() {
    super("Stored profiles are invalid; refusing to overwrite them.");
    this.name = "ProfileStoreInvalidError";
  }
}

/**
 * Returns a runtime view of stored profiles preserving revision, roles and skills,
 * keeping devServer only when authorized by the currently bound adapter (fail-closed).
 */
export function sanitizeProfilesForRuntime(
  stored: ProfileStoreV1,
  adapter?: DevServerCommandAdapter,
): ProfileStoreV1 {
  const devServerSchema = createDevServerSchema(adapter);
  const projects: ProfileStoreV1["projects"] = {};
  for (const [id, profile] of Object.entries(stored.projects)) {
    const skills = { always: [...profile.skills.always], byDomain: structuredClone(profile.skills.byDomain) };
    if (profile.devServer !== undefined && devServerSchema.safeParse(profile.devServer).success) {
      projects[id] = { skills, devServer: structuredClone(profile.devServer) };
    } else {
      projects[id] = { skills };
    }
  }
  return {
    version: stored.version,
    revision: stored.revision,
    roles: {
      worker: [...stored.roles.worker],
      reviewer: [...stored.roles.reviewer],
      integrator: [...stored.roles.integrator],
      planner: [...stored.roles.planner],
    },
    projects,
  };
}

export function applyProfilePatch(
  current: ProfileStoreV1,
  patchInput: ProfilePatch,
  adapter?: DevServerCommandAdapter,
): ProfileStoreV1 {
  const schemas = createProfileStoreSchemas(adapter);
  const patch = schemas.ProfilePatchSchema.parse(patchInput);
  const projects = { ...current.projects };
  for (const [id, profile] of Object.entries(patch.projects ?? {})) {
    if (profile === null) {
      delete projects[id];
      continue;
    }
    const existingDevServer = current.projects[id]?.devServer;
    if (
      profile.devServer === undefined
      && existingDevServer !== undefined
      && !schemas.DevServerSchema.safeParse(existingDevServer).success
    ) {
      // Preserve structurally valid stored devServer while hidden from the caller (adapter absent or changed).
      projects[id] = { ...profile, devServer: existingDevServer };
    } else {
      projects[id] = profile;
    }
  }
  return {
    ...current,
    roles: { ...current.roles, ...Object.fromEntries(Object.entries(patch.roles ?? {}).filter(([, v]) => v !== undefined)) },
    projects,
  };
}
