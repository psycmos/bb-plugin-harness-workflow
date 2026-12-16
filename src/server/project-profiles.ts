import { z } from "zod";
import { CommandSpecSchema } from "../release-train/schema";

export const PROFILES_KEY = "harness:profiles";
export const PORT_PLACEHOLDER = "{{port}}";

/** Programs the owner-approved dev-server adapter may launch: bare names only, never paths. */
export const APPROVED_DEV_SERVER_PROGRAMS = ["npm", "pnpm", "yarn", "bun"] as const;
/** Script names the adapter may run: plain package.json script identifiers, never option-like. */
const SCRIPT_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;
/**
 * Complete argument shapes of the approved adapter, per program. Anything else
 * (node/npx/exec/dlx/x/install, extra flags, reordering) is outside the contract.
 * `S` = script name slot, `P` = standalone port placeholder.
 */
const ADAPTER_SHAPES: Record<(typeof APPROVED_DEV_SERVER_PROGRAMS)[number], readonly string[]> = {
  npm: ["run", "S", "--", "--port", "P"],
  pnpm: ["run", "S", "--", "--port", "P"],
  yarn: ["run", "S", "--port", "P"],
  bun: ["run", "S", "--port", "P"],
};
function matchesAdapterShape(program: string, args: readonly string[]): boolean {
  const shape = (ADAPTER_SHAPES as Record<string, readonly string[] | undefined>)[program];
  if (!shape || shape.length !== args.length) return false;
  return shape.every((slot, i) =>
    slot === "S" ? SCRIPT_RE.test(args[i]) : slot === "P" ? args[i] === PORT_PLACEHOLDER : args[i] === slot);
}
const INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "--call", "--import", "--require", "-r"]);
const ARG_RE = /^[A-Za-z0-9_.:=@%+,/{}-]+$/;
const hasTraversal = (value: string) => /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value);

const idSchema = z.string().trim().min(1).max(128);
const idList = z.array(idSchema).max(256);

export const DevServerSchema = z.strictObject({
  mode: z.literal("shared-singleton"),
  start: CommandSpecSchema,
  healthPath: z.string().max(256),
  visualProof: z.literal("composite-gate"),
  domains: z.array(idSchema).max(64),
}).superRefine((server, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const { program, args } = server.start;
  if (!(APPROVED_DEV_SERVER_PROGRAMS as readonly string[]).includes(program)) {
    issue(["start", "program"], "Program is not part of the approved dev-server adapter");
  }
  else if (!matchesAdapterShape(program, args)) {
    issue(["start", "args"], "Arguments do not match the approved dev-server adapter contract");
  }
  const ports = args.filter((arg) => arg.includes(PORT_PLACEHOLDER));
  if (ports.length !== 1 || ports[0] !== PORT_PLACEHOLDER) {
    issue(["start", "args"], `Exactly one standalone ${PORT_PLACEHOLDER} argument is required`);
  }
  args.forEach((arg, index) => {
    if (INLINE_FLAGS.has(arg.toLowerCase()) || !ARG_RE.test(arg) || hasTraversal(arg) || /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) || arg.startsWith("//")) {
      issue(["start", "args", index], "Argument is not allowed by the approved dev-server adapter");
    }
  });
  const path = server.healthPath;
  if (!path.startsWith("/") || path.startsWith("//") || /[?#\\\s\0-\x1f]/.test(path) || hasTraversal(path)) {
    issue(["healthPath"], "healthPath must be a relative path without authority, query or fragment");
  }
});
export type DevServer = z.infer<typeof DevServerSchema>;

export const ProjectProfileSchema = z.strictObject({
  skills: z.strictObject({ always: idList, byDomain: z.record(idSchema, idList) }),
  devServer: DevServerSchema.optional(),
});
export type ProjectProfile = z.infer<typeof ProjectProfileSchema>;

export const ProfileRolesSchema = z.strictObject({
  worker: idList, reviewer: idList, integrator: idList, planner: idList,
});

export const ProfileStoreV1Schema = z.strictObject({
  version: z.literal(1),
  revision: z.int().min(0),
  roles: ProfileRolesSchema,
  projects: z.record(idSchema, ProjectProfileSchema),
});
export type ProfileStoreV1 = z.infer<typeof ProfileStoreV1Schema>;

/** `null` resets (removes) one project profile; absent keys stay untouched. */
export const ProfilePatchSchema = z.strictObject({
  roles: ProfileRolesSchema.partial().optional(),
  projects: z.record(idSchema, ProjectProfileSchema.nullable()).optional(),
});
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

export function applyProfilePatch(current: ProfileStoreV1, patchInput: ProfilePatch): ProfileStoreV1 {
  const patch = ProfilePatchSchema.parse(patchInput);
  const projects = { ...current.projects };
  for (const [id, profile] of Object.entries(patch.projects ?? {})) {
    if (profile === null) delete projects[id];
    else projects[id] = profile;
  }
  return {
    ...current,
    roles: { ...current.roles, ...Object.fromEntries(Object.entries(patch.roles ?? {}).filter(([, v]) => v !== undefined)) },
    projects,
  };
}
