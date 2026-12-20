import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

export interface SkillCatalogFs {
  /** Verified BB host ID bound to this filesystem reader. */
  hostId?: string;
  realpath(path: string): Promise<string>;
  readFile(path: string): Promise<Buffer>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isFile(): boolean }>;
  stat(path: string): Promise<{ isFile(): boolean }>;
}

export interface AuthorizedSkillRoots {
  userBbRoots?: readonly string[];
  userProviderRoots?: readonly string[];
  pluginRoots?: readonly string[];
}

export interface LoadSkillCatalogOptions {
  bbProjectId: string;
  environmentId: string;
  runBbJson: (args: string[]) => Promise<string>;
  fs?: SkillCatalogFs;
  localHostId?: string;
  homeDir?: string;
  /** Root of immutable harness releases; defaults to env HARNESS_RELEASES_ROOT or <home>/.bb-main/harness-releases. */
  releasesRoot?: string;
  /** Optional 40-hex release SHA whose skills directory is also authorized. */
  releaseSha?: string;
  pluginDir?: string;
  authorizedRoots?: AuthorizedSkillRoots;
  providerId?: string;
  expectedHashes?: Readonly<Record<string, string>>;
}

export type SkillRejectionReason =
  | "invalid_entry"
  | "duplicate_id"
  | "trashed_path"
  | "invalid_skill_file"
  | "incompatible_provider"
  | "unauthorized_scope"
  | "unauthorized_origin"
  | "symlink_escape"
  | "file_missing"
  | "file_unreadable"
  | "not_a_file"
  | "hash_mismatch";

export type SkillCatalogErrorCode =
  | "invalid_request"
  | "timeout"
  | "invalid_json"
  | "cli_error"
  | "environment_unavailable"
  | "environment_project_mismatch"
  | "environment_not_ready"
  | "environment_path_missing"
  | "remote_host_unavailable";

export interface VerifiedSkillEntry {
  id: string;
  name: string;
  description: string | null;
  scope: string;
  providers: readonly string[];
  pluginId: string | null;
  filePath: string;
  resolvedPath: string;
  path: string;
  sha256: string;
}

export interface PublicSkillEntry {
  id: string;
  name: string;
  description: string | null;
  scope: string;
  providers: readonly string[];
  pluginId: string | null;
  sha256: string;
}

export interface RejectedSkillEntry {
  id: string | null;
  name: string | null;
  scope: string | null;
  reason: SkillRejectionReason;
  detail: string;
}

export type SkillCatalogResult =
  | {
      ok: true;
      bbProjectId: string;
      environmentId: string;
      hostId: string;
      skills: readonly VerifiedSkillEntry[];
      rejected: readonly RejectedSkillEntry[];
    }
  | {
      ok: false;
      bbProjectId: string;
      environmentId: string;
      code: SkillCatalogErrorCode;
      message: string;
    };

export type PublicSkillCatalogResult =
  | {
      ok: true;
      bbProjectId: string;
      environmentId: string;
      hostId: string;
      skills: readonly PublicSkillEntry[];
      rejected: readonly RejectedSkillEntry[];
    }
  | {
      ok: false;
      bbProjectId: string;
      environmentId: string;
      code: SkillCatalogErrorCode;
      message: string;
    };

export type SkillIntegrityResult =
  | { ok: true; sha256: string; resolvedPath: string }
  | { ok: false; reason: SkillRejectionReason; detail: string };

const defaultFs: SkillCatalogFs = {
  realpath: (targetPath) => fsPromises.realpath(targetPath),
  readFile: (targetPath) => fsPromises.readFile(targetPath),
  lstat: (targetPath) => fsPromises.lstat(targetPath),
  stat: (targetPath) => fsPromises.stat(targetPath),
};

const nonEmptyIdSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !/[\r\n\0]/.test(value), "Identifier must not contain control characters");

const cliErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }),
});

const rawEnvironmentSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().nullable().optional(),
  hostId: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  additionalPaths: z.array(z.string()).optional(),
  status: z.string().nullable().optional(),
  remote: z.boolean().optional(),
  isRemote: z.boolean().optional(),
  workspaceProvisionType: z.string().nullable().optional(),
});

const rawSkillEntrySchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  description: z.string().nullable().optional(),
  scope: z.string().trim().min(1),
  providers: z.array(z.string().trim().min(1)),
  filePath: z.string().trim().min(1),
  pluginId: z.string().nullable().optional(),
});

const rawSkillListEnvelopeSchema = z.object({
  skills: z.array(z.unknown()),
});

const PROJECT_SCOPES = new Set(["provider-project", "bb-project", "project"]);
const USER_BB_SCOPES = new Set(["bb-user"]);
const USER_PROVIDER_SCOPES = new Set(["provider-user"]);
const PLUGIN_SCOPES = new Set(["plugin", "bundled", "package"]);

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; killed?: unknown; signal?: unknown; message?: unknown; name?: unknown };
  if (record.code === "ETIMEDOUT" || record.killed === true || record.name === "TimeoutError") {
    return true;
  }
  return typeof record.message === "string" && /\btimed?\s*out\b/i.test(record.message);
}

function getErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function hasTrashedSegment(filePath: string): boolean {
  const segments = filePath.split(/[\\/]+/);
  return segments.some((segment) => segment.toLowerCase() === ".trash");
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isPathInsideAnyRoot(candidatePath: string, roots: readonly string[]): boolean {
  return roots.some((root) => isPathInsideRoot(candidatePath, root));
}

async function resolveExistingRoots(roots: readonly string[], fs: SkillCatalogFs): Promise<string[]> {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue;
    const normalized = resolve(root);
    try {
      const real = await fs.realpath(normalized);
      if (!seen.has(real)) {
        seen.add(real);
        resolved.push(real);
      }
    } catch {
      // Root does not exist on this host; keep normalized fallback only for lexical checks?
      // Never accept nonexistent roots as verified realpath targets.
    }
  }
  return resolved;
}

export function resolveHarnessReleasesRoot(
  explicitRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  const candidate = explicitRoot ?? env.HARNESS_RELEASES_ROOT;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (trimmed.length > 0 && isAbsolute(trimmed)) {
      return resolve(trimmed);
    }
  }
  return resolve(homeDir, ".bb-main", "harness-releases");
}

function normalizeAbsoluteRoots(roots: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue;
    const normalized = resolve(root);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function computeSha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function isSkillCompatibleWithProvider(
  providers: readonly string[],
  providerId: string | undefined,
): boolean {
  if (!providerId) return true;
  if (providers.length === 0) return true;
  return providers.includes(providerId);
}

function extractOptionalField(raw: unknown, field: "id" | "name" | "scope"): string | null {
  if (!raw || typeof raw !== "object") return null;
  const value = (raw as Record<string, unknown>)[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

async function resolveEnvironmentContext(options: {
  bbProjectId: string;
  environmentId: string;
  localHostId?: string;
  runBbJson: (args: string[]) => Promise<string>;
  fs: SkillCatalogFs;
}): Promise<
  | { ok: true; hostId: string; envLexicalRoots: string[]; envRealRoots: string[] }
  | { ok: false; code: SkillCatalogErrorCode; message: string }
> {
  let rawStdout: string;
  try {
    rawStdout = await options.runBbJson(["environment", "show", options.environmentId, "--json"]);
  } catch (error) {
    if (isTimeoutError(error)) {
      return { ok: false, code: "timeout", message: "Timed out while reading target environment." };
    }
    return {
      ok: false,
      code: "environment_unavailable",
      message: "Failed to read target environment from BB CLI.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch {
    return { ok: false, code: "invalid_json", message: "BB environment show returned invalid JSON." };
  }

  const cliErr = cliErrorEnvelopeSchema.safeParse(parsed);
  if (cliErr.success) {
    return {
      ok: false,
      code: "environment_unavailable",
      message: cliErr.data.error.message ?? "Target environment is unavailable.",
    };
  }

  const envCandidate =
    parsed && typeof parsed === "object" && "environment" in parsed
      ? (parsed as { environment: unknown }).environment
      : parsed;

  const envParsed = rawEnvironmentSchema.safeParse(envCandidate);
  if (!envParsed.success) {
    return { ok: false, code: "invalid_json", message: "BB environment payload has unexpected shape." };
  }

  const env = envParsed.data;
  if (env.id && env.id !== options.environmentId) {
    return {
      ok: false,
      code: "environment_unavailable",
      message: "Returned environment ID does not match requested environment.",
    };
  }

  if (!env.projectId || env.projectId !== options.bbProjectId) {
    return {
      ok: false,
      code: "environment_project_mismatch",
      message: "Environment does not belong to the requested project.",
    };
  }

  if (env.status && env.status !== "ready") {
    return {
      ok: false,
      code: "environment_not_ready",
      message: `Target environment is not ready (status: ${env.status}).`,
    };
  }

  if (env.remote === true || env.isRemote === true || env.workspaceProvisionType === "remote") {
    return {
      ok: false,
      code: "remote_host_unavailable",
      message: "Remote environment cannot be verified locally.",
    };
  }

  const envHostParse = nonEmptyIdSchema.safeParse(env.hostId);
  if (!envHostParse.success) {
    return {
      ok: false,
      code: "remote_host_unavailable",
      message: "Target environment does not expose a verifiable host identity.",
    };
  }
  const hostId = envHostParse.data;

  const rawReaderHostId = options.fs.hostId !== undefined ? options.fs.hostId : options.localHostId;
  const readerHostParse = nonEmptyIdSchema.safeParse(rawReaderHostId);
  if (!readerHostParse.success) {
    return {
      ok: false,
      code: "remote_host_unavailable",
      message: "Filesystem reader host identity is missing or unverifiable.",
    };
  }
  if (readerHostParse.data !== hostId) {
    return {
      ok: false,
      code: "remote_host_unavailable",
      message: "Environment belongs to a host that cannot be confirmed by the filesystem reader.",
    };
  }

  if (!env.path || !isAbsolute(env.path)) {
    return {
      ok: false,
      code: "environment_path_missing",
      message: "Target environment does not expose a valid absolute folder path.",
    };
  }

  const rawPaths = [env.path, ...(env.additionalPaths ?? [])];
  const envLexicalRoots = normalizeAbsoluteRoots(rawPaths);

  let primaryRealPath: string;
  try {
    primaryRealPath = await options.fs.realpath(resolve(env.path));
  } catch {
    return {
      ok: false,
      code: "remote_host_unavailable",
      message: "Target environment folder is not readable on this host.",
    };
  }

  const envRealRoots = await resolveExistingRoots([primaryRealPath, ...(env.additionalPaths ?? [])], options.fs);
  if (envRealRoots.length === 0) {
    return {
      ok: false,
      code: "remote_host_unavailable",
      message: "Target environment folder could not be verified on this host.",
    };
  }

  return { ok: true, hostId, envLexicalRoots, envRealRoots };
}

export async function verifySkillEntryIntegrity(
  entry: Pick<VerifiedSkillEntry, "filePath" | "sha256">,
  authorizedRealRoots: readonly string[],
  fs: SkillCatalogFs = defaultFs,
): Promise<SkillIntegrityResult> {
  if (!isAbsolute(entry.filePath) || hasTrashedSegment(entry.filePath)) {
    return { ok: false, reason: "trashed_path", detail: "Skill path is not allowed." };
  }
  if (basename(entry.filePath) !== "SKILL.md") {
    return { ok: false, reason: "invalid_skill_file", detail: "Skill file must be named SKILL.md." };
  }

  let linkStat: { isSymbolicLink(): boolean; isFile(): boolean };
  try {
    linkStat = await fs.lstat(entry.filePath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "file_missing", detail: "Skill file is missing." };
    }
    return { ok: false, reason: "file_unreadable", detail: "Skill file could not be inspected." };
  }

  let resolvedPath: string;
  try {
    resolvedPath = await fs.realpath(entry.filePath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "file_missing", detail: "Skill target file is missing." };
    }
    return { ok: false, reason: "file_unreadable", detail: "Skill target file could not be resolved." };
  }

  if (hasTrashedSegment(resolvedPath)) {
    return { ok: false, reason: "trashed_path", detail: "Resolved skill path points into .trash." };
  }
  if (basename(resolvedPath) !== "SKILL.md") {
    return { ok: false, reason: "invalid_skill_file", detail: "Resolved skill target must be SKILL.md." };
  }
  const resolvedRoots = await resolveExistingRoots(authorizedRealRoots, fs);
  if (!isPathInsideAnyRoot(resolvedPath, resolvedRoots)) {
    return {
      ok: false,
      reason: linkStat.isSymbolicLink() || resolvedPath !== resolve(entry.filePath) ? "symlink_escape" : "unauthorized_origin",
      detail: "Resolved skill path escapes authorized roots.",
    };
  }

  let targetStat: { isFile(): boolean };
  try {
    targetStat = await fs.stat(resolvedPath);
  } catch {
    return { ok: false, reason: "file_unreadable", detail: "Resolved skill file could not be stat'd." };
  }
  if (!targetStat.isFile()) {
    return { ok: false, reason: "not_a_file", detail: "Resolved skill path is not a regular file." };
  }

  let bytes: Buffer;
  try {
    bytes = await fs.readFile(resolvedPath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === "ENOENT") {
      return { ok: false, reason: "file_missing", detail: "Skill file disappeared before reading." };
    }
    return { ok: false, reason: "file_unreadable", detail: "Skill file could not be read." };
  }

  const sha256 = computeSha256(bytes);
  if (sha256 !== entry.sha256) {
    return { ok: false, reason: "hash_mismatch", detail: "Skill SHA-256 digest changed since discovery." };
  }

  return { ok: true, sha256, resolvedPath };
}

export async function loadSkillCatalog(options: LoadSkillCatalogOptions): Promise<SkillCatalogResult> {
  const fs = options.fs ?? defaultFs;
  const projectParse = nonEmptyIdSchema.safeParse(options.bbProjectId);
  const envParse = nonEmptyIdSchema.safeParse(options.environmentId);

  if (!projectParse.success || !envParse.success) {
    return {
      ok: false,
      bbProjectId: options.bbProjectId,
      environmentId: options.environmentId,
      code: "invalid_request",
      message: "Both bbProjectId and environmentId are required.",
    };
  }

  const bbProjectId = projectParse.data;
  const environmentId = envParse.data;

  const envContext = await resolveEnvironmentContext({
    bbProjectId,
    environmentId,
    localHostId: options.localHostId,
    runBbJson: options.runBbJson,
    fs,
  });

  if (!envContext.ok) {
    return {
      ok: false,
      bbProjectId,
      environmentId,
      code: envContext.code,
      message: envContext.message,
    };
  }

  let rawSkillStdout: string;
  try {
    rawSkillStdout = await options.runBbJson([
      "skill",
      "list",
      "--project",
      bbProjectId,
      "--environment",
      environmentId,
      "--json",
    ]);
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        ok: false,
        bbProjectId,
        environmentId,
        code: "timeout",
        message: "Timed out while listing contextual skills.",
      };
    }
    return {
      ok: false,
      bbProjectId,
      environmentId,
      code: "cli_error",
      message: "Failed to list contextual skills from BB CLI.",
    };
  }

  let parsedSkills: unknown;
  try {
    parsedSkills = JSON.parse(rawSkillStdout);
  } catch {
    return {
      ok: false,
      bbProjectId,
      environmentId,
      code: "invalid_json",
      message: "BB skill list returned invalid JSON.",
    };
  }

  const cliErr = cliErrorEnvelopeSchema.safeParse(parsedSkills);
  if (cliErr.success) {
    return {
      ok: false,
      bbProjectId,
      environmentId,
      code: "cli_error",
      message: cliErr.data.error.message ?? "BB skill list returned an error.",
    };
  }

  const listEnvelope = rawSkillListEnvelopeSchema.safeParse(parsedSkills);
  if (!listEnvelope.success) {
    return {
      ok: false,
      bbProjectId,
      environmentId,
      code: "invalid_json",
      message: "BB skill list payload is missing a valid skills array.",
    };
  }

  const resolvedHome = options.homeDir ?? homedir();
  const userBbLexical = normalizeAbsoluteRoots(
    options.authorizedRoots?.userBbRoots ?? [join(resolvedHome, ".bb", "skills")],
  );
  const releasesRoot = resolveHarnessReleasesRoot(options.releasesRoot, process.env, resolvedHome);
  const releaseSkillRoots = [
    join(releasesRoot, "current", "skills"),
    ...(typeof options.releaseSha === "string" && /^[0-9a-f]{40}$/.test(options.releaseSha)
      ? [join(releasesRoot, options.releaseSha, "skills")]
      : []),
  ];
  const userProviderLexical = normalizeAbsoluteRoots(
    options.authorizedRoots?.userProviderRoots ?? [
      join(resolvedHome, ".claude", "skills"),
      join(resolvedHome, ".agents", "skills"),
      join(resolvedHome, ".codex", "skills"),
      ...releaseSkillRoots,
    ],
  );
  const pluginLexical = normalizeAbsoluteRoots([
    ...(options.authorizedRoots?.pluginRoots ?? []),
    ...(options.pluginDir ? [join(options.pluginDir, "skills")] : []),
    ...(!options.authorizedRoots?.pluginRoots && !options.pluginDir ? [join(resolvedHome, ".bb")] : []),
  ]);

  const releaseLexicalSet = new Set(normalizeAbsoluteRoots(releaseSkillRoots));
  const authorizedReleaseLexical = userProviderLexical.filter((r) => releaseLexicalSet.has(r));
  const providerOnlyLexical = userProviderLexical.filter((r) => !releaseLexicalSet.has(r));
  const [userBbReal, providerOnlyReal, pluginReal, releasesRootReal, releaseSkillsReal] = await Promise.all([
    resolveExistingRoots(userBbLexical, fs),
    resolveExistingRoots(providerOnlyLexical, fs),
    resolveExistingRoots(pluginLexical, fs),
    authorizedReleaseLexical.length > 0 ? resolveExistingRoots([releasesRoot], fs) : Promise.resolve([]),
    resolveExistingRoots(authorizedReleaseLexical, fs),
  ]);
  // A raiz real de cada release tem de ficar dentro da árvore canónica de releases
  // (current/ e skills/ podem ser symlinks, mas nunca para fora de releasesRoot).
  const releaseConfined = releaseSkillsReal.filter((r) => isPathInsideAnyRoot(r, releasesRootReal));
  const userProviderReal = [...new Set([...providerOnlyReal, ...releaseConfined])];

  const rootsForScope = (
    scope: string,
  ): { lexical: readonly string[]; real: readonly string[] } | null => {
    if (PROJECT_SCOPES.has(scope)) {
      return { lexical: envContext.envLexicalRoots, real: envContext.envRealRoots };
    }
    if (USER_BB_SCOPES.has(scope)) {
      return { lexical: userBbLexical, real: userBbReal };
    }
    if (USER_PROVIDER_SCOPES.has(scope)) {
      return { lexical: userProviderLexical, real: userProviderReal };
    }
    if (PLUGIN_SCOPES.has(scope)) {
      return { lexical: pluginLexical, real: pluginReal };
    }
    return null;
  };

  // Detect duplicate IDs up front so ambiguous duplicate entries are all withdrawn.
  const idCounts = new Map<string, number>();
  for (const item of listEnvelope.data.skills) {
    const id = extractOptionalField(item, "id");
    if (id) {
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }
  }

  const verified: VerifiedSkillEntry[] = [];
  const rejected: RejectedSkillEntry[] = [];

  for (const rawItem of listEnvelope.data.skills) {
    const parsedItem = rawSkillEntrySchema.safeParse(rawItem);
    if (!parsedItem.success) {
      rejected.push({
        id: extractOptionalField(rawItem, "id"),
        name: extractOptionalField(rawItem, "name"),
        scope: extractOptionalField(rawItem, "scope"),
        reason: "invalid_entry",
        detail: "Skill entry is missing required fields.",
      });
      continue;
    }

    const entry = parsedItem.data;
    if ((idCounts.get(entry.id) ?? 0) > 1) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "duplicate_id",
        detail: "Duplicate skill ID detected in catalog response.",
      });
      continue;
    }

    if (hasTrashedSegment(entry.filePath)) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "trashed_path",
        detail: "Skill entry resides in a .trash directory.",
      });
      continue;
    }

    if (!isAbsolute(entry.filePath) || basename(entry.filePath) !== "SKILL.md") {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "invalid_skill_file",
        detail: "Skill filePath must be an absolute path to SKILL.md.",
      });
      continue;
    }

    if (!isSkillCompatibleWithProvider(entry.providers, options.providerId)) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "incompatible_provider",
        detail: "Skill is not compatible with the requested provider.",
      });
      continue;
    }

    const scopeRoots = rootsForScope(entry.scope);
    if (!scopeRoots) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "unauthorized_scope",
        detail: "Skill scope is not authorized.",
      });
      continue;
    }

    const normalizedFilePath = resolve(entry.filePath);
    if (
      !isPathInsideAnyRoot(normalizedFilePath, scopeRoots.lexical) &&
      !isPathInsideAnyRoot(normalizedFilePath, scopeRoots.real)
    ) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "unauthorized_origin",
        detail: "Skill path is outside the authorized roots for its scope.",
      });
      continue;
    }

    let linkStat: { isSymbolicLink(): boolean; isFile(): boolean };
    try {
      linkStat = await fs.lstat(normalizedFilePath);
    } catch (error) {
      const code = getErrorCode(error);
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: code === "ENOENT" || code === "ENOTDIR" ? "file_missing" : "file_unreadable",
        detail: code === "ENOENT" || code === "ENOTDIR" ? "Skill file does not exist." : "Skill file is unreadable.",
      });
      continue;
    }

    let resolvedPath: string;
    try {
      resolvedPath = await fs.realpath(normalizedFilePath);
    } catch (error) {
      const code = getErrorCode(error);
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: code === "ENOENT" || code === "ENOTDIR" ? "file_missing" : "file_unreadable",
        detail: code === "ENOENT" || code === "ENOTDIR" ? "Skill target file does not exist." : "Skill target could not be resolved.",
      });
      continue;
    }

    if (hasTrashedSegment(resolvedPath)) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "trashed_path",
        detail: "Resolved skill target resides in a .trash directory.",
      });
      continue;
    }

    if (basename(resolvedPath) !== "SKILL.md") {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "invalid_skill_file",
        detail: "Resolved skill target must be named SKILL.md.",
      });
      continue;
    }

    if (!isPathInsideAnyRoot(resolvedPath, scopeRoots.real)) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: linkStat.isSymbolicLink() || resolvedPath !== normalizedFilePath ? "symlink_escape" : "unauthorized_origin",
        detail: "Resolved skill path escapes the authorized origin.",
      });
      continue;
    }

    let targetStat: { isFile(): boolean };
    try {
      targetStat = await fs.stat(resolvedPath);
    } catch {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "file_unreadable",
        detail: "Resolved skill file could not be stat'd.",
      });
      continue;
    }

    if (!targetStat.isFile()) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "not_a_file",
        detail: "Resolved skill path is not a regular file.",
      });
      continue;
    }

    let bytes: Buffer;
    try {
      bytes = await fs.readFile(resolvedPath);
    } catch (error) {
      const code = getErrorCode(error);
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: code === "ENOENT" ? "file_missing" : "file_unreadable",
        detail: code === "ENOENT" ? "Skill file disappeared during read." : "Skill file could not be read.",
      });
      continue;
    }

    const sha256 = computeSha256(bytes);
    const expectedHash = options.expectedHashes?.[entry.id];
    if (expectedHash && expectedHash !== sha256) {
      rejected.push({
        id: entry.id,
        name: entry.name,
        scope: entry.scope,
        reason: "hash_mismatch",
        detail: "Skill SHA-256 digest does not match expected hash.",
      });
      continue;
    }

    verified.push({
      id: entry.id,
      name: entry.name,
      description: entry.description ?? null,
      scope: entry.scope,
      providers: [...entry.providers],
      pluginId: entry.pluginId ?? null,
      filePath: normalizedFilePath,
      resolvedPath,
      path: resolvedPath,
      sha256,
    });
  }

  verified.sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    const byScope = a.scope.localeCompare(b.scope);
    if (byScope !== 0) return byScope;
    return a.id.localeCompare(b.id);
  });

  return {
    ok: true,
    bbProjectId,
    environmentId,
    hostId: envContext.hostId,
    skills: verified,
    rejected,
  };
}

/** Projects a verified catalog for public/UI channels without exposing internal host filesystem paths. */
export function toPublicSkillCatalog(result: SkillCatalogResult): PublicSkillCatalogResult {
  if (!result.ok) {
    return {
      ok: false,
      bbProjectId: result.bbProjectId,
      environmentId: result.environmentId,
      code: result.code,
      message: result.message,
    };
  }
  return {
    ok: true,
    bbProjectId: result.bbProjectId,
    environmentId: result.environmentId,
    hostId: result.hostId,
    skills: result.skills.map(({ id, name, description, scope, providers, pluginId, sha256 }) => ({
      id,
      name,
      description,
      scope,
      providers: [...providers],
      pluginId,
      sha256,
    })),
    rejected: result.rejected.map((item) => ({ ...item })),
  };
}
