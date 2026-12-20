// HAR-630 · Diagnóstico só de leitura do actor do push no mesmo contexto de processo do Git nativo.
// NUNCA devolve, regista ou propaga tokens, URLs com credenciais ou saída bruta de credential helpers.
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { defaultGitRunner, type GitRunner } from "./git-ops";

export interface PushActorDiagnostics {
  login: string | null;
  canPush: boolean;
  canAdmin: boolean;
  credentialHelper: string | null;
  remoteHasEmbeddedIdentity: boolean;
  overrides: boolean;
}

export interface GhCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type GhRunner = (args: readonly string[], cwd: string, timeoutMs?: number) => Promise<GhCommandResult> | GhCommandResult;

export interface DiagnosePushActorParams {
  repo: string;
  remote?: string;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  deps?: {
    gitRunner?: GitRunner;
    runGh?: GhRunner;
  };
}

const SAFE_LOGIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,62}[a-zA-Z0-9])?(?:\[bot\])?$/;
const SAFE_HELPER_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const OVERRIDE_ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GIT_ASKPASS",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_TERMINAL_PROMPT",
] as const;

function defaultGhRunner(args: readonly string[], cwd: string, timeoutMs = 5_000): GhCommandResult {
  try {
    const stdout = execFileSync("gh", [...args], {
      cwd,
      timeout: timeoutMs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 4 * 1024 * 1024,
      shell: false,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as { status?: unknown };
    // Never propagate raw stderr/stdout from gh failures in case they echo env/auth details.
    return {
      status: typeof err.status === "number" ? err.status : 1,
      stdout: "",
      stderr: "",
    };
  }
}

function parseGitHubOwnerRepo(remoteUrl: string): { owner: string; name: string } | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const https = trimmed.match(/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (https && https[1] && https[2]) {
    return { owner: https[1], name: https[2] };
  }
  const ssh = trimmed.match(/github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (ssh && ssh[1] && ssh[2]) {
    return { owner: ssh[1], name: ssh[2] };
  }
  return null;
}

function hasEmbeddedRemoteIdentity(remoteUrl: string): boolean {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return Boolean(parsed.username || parsed.password);
    } catch {
      return /^https?:\/\/[^/@\s]+@/i.test(trimmed);
    }
  }
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return Boolean(parsed.password);
    } catch {
      return false;
    }
  }
  return false;
}

function stripRemoteCredentials(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    } catch {
      return trimmed.replace(/^(https?:\/\/)[^/@\s]+@/i, "$1");
    }
  }
  return trimmed;
}

function credentialUrlPatternMatches(pattern: string, cleanRemoteUrl: string): boolean {
  const p = pattern.trim().replace(/\/+$/, "").toLowerCase();
  const u = cleanRemoteUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!p || !u) return false;
  if (u === p || u.startsWith(`${p}/`)) return true;
  try {
    const parsed = new URL(cleanRemoteUrl);
    const origin = `${parsed.protocol}//${parsed.host}`.toLowerCase();
    if (p === origin || p === parsed.host.toLowerCase()) return true;
  } catch {
    // Non-HTTP remote (e.g. scp-style ssh)
  }
  return false;
}

function resolvePerUrlCredentialHelper(rawRegexpStdout: string, cleanRemoteUrl: string): string | null {
  if (!cleanRemoteUrl) return null;
  let bestSpecificity = -1;
  let bestValue: string | null = null;
  for (const rawLine of rawRegexpStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const spaceIdx = line.search(/\s/);
    const key = spaceIdx >= 0 ? line.slice(0, spaceIdx) : line;
    const value = spaceIdx >= 0 ? line.slice(spaceIdx + 1).trim() : "";
    const match = /^credential\.(.+)\.helper$/i.exec(key);
    if (!match || !match[1]) continue;
    const pattern = match[1];
    if (!credentialUrlPatternMatches(pattern, cleanRemoteUrl)) continue;
    const specificity = pattern.length;
    if (specificity >= bestSpecificity) {
      bestSpecificity = specificity;
      bestValue = value;
    }
  }
  if (!bestValue) return null;
  return sanitizeCredentialHelperName(bestValue);
}

function sanitizeCredentialHelperName(rawConfigStdout: string): string | null {
  const lines = rawConfigStdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  // Git applies helpers sequentially; an empty entry resets earlier helpers, so the last non-empty entry is active.
  let entry = lines[lines.length - 1] ?? "";
  if (entry.startsWith("!")) {
    entry = entry.slice(1).trim();
  }
  // Strip everything after first whitespace (never include args/flags/paths/tokens).
  const firstToken = entry.split(/\s+/)[0] ?? "";
  if (!firstToken) return null;
  const strippedQuotes = firstToken.replace(/^['"]+|['"]+$/g, "");
  const name = basename(strippedQuotes).replace(/^git-credential-/, "");
  return SAFE_HELPER_NAME_RE.test(name) ? name : "custom";
}

function parseSafeLogin(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { login?: unknown };
    if (typeof parsed.login === "string" && SAFE_LOGIN_RE.test(parsed.login.trim())) {
      return parsed.login.trim();
    }
  } catch {
    // Plain text fallback if --jq was used
    if (SAFE_LOGIN_RE.test(trimmed)) return trimmed;
  }
  return null;
}

function parseRepoPermissions(stdout: string): { canPush: boolean; canAdmin: boolean } {
  try {
    const parsed = JSON.parse(stdout) as {
      permissions?: { push?: unknown; admin?: unknown } | null;
      push?: unknown;
      admin?: unknown;
    };
    const perms = parsed.permissions ?? parsed;
    return {
      canPush: perms?.push === true,
      canAdmin: perms?.admin === true,
    };
  } catch {
    return { canPush: false, canAdmin: false };
  }
}

export async function diagnosePushActor(params: DiagnosePushActorParams): Promise<PushActorDiagnostics> {
  const repo = params.repo;
  const remote = params.remote ?? "origin";
  const timeoutMs = params.timeoutMs ?? 5_000;
  const gitRunner = params.deps?.gitRunner ?? defaultGitRunner;
  const injectedRunGh = params.deps?.runGh;
  const runGh = injectedRunGh ?? defaultGhRunner;
  const env = params.env ?? process.env;

  // 1. Remote URL inspection (in-memory only; never returned or logged)
  const remoteRes = gitRunner(repo, ["remote", "get-url", remote]);
  const remoteUrl = remoteRes.status === 0 ? remoteRes.stdout.trim() : "";
  const remoteHasEmbeddedIdentity = hasEmbeddedRemoteIdentity(remoteUrl);
  const slug = parseGitHubOwnerRepo(remoteUrl);

  // 2. Credential helper name only (per-URL match first, then generic credential.helper; sanitized basename only)
  const cleanRemoteUrl = stripRemoteCredentials(remoteUrl);
  const perUrlRes = cleanRemoteUrl
    ? gitRunner(repo, ["config", "--get-regexp", "^credential\\..+\\.helper$"])
    : { status: 1, stdout: "", stderr: "" };
  const perUrlHelper =
    perUrlRes.status === 0 ? resolvePerUrlCredentialHelper(perUrlRes.stdout, cleanRemoteUrl) : null;
  const helperRes = perUrlHelper ? { status: 1, stdout: "", stderr: "" } : gitRunner(repo, ["config", "--get-all", "credential.helper"]);
  const credentialHelper = perUrlHelper ?? (helperRes.status === 0 ? sanitizeCredentialHelperName(helperRes.stdout) : null);

  // 3. Overrides detection (boolean only: url.*.insteadOf/pushInsteadOf, http.extraHeader, auth env vars)
  const extraHeaderRes = gitRunner(repo, ["config", "--get-all", "http.extraHeader"]);
  const insteadOfRes = gitRunner(repo, ["config", "--get-regexp", "^url\\..*\\.(insteadOf|pushInsteadOf)$"]);
  const hasGitConfigOverride =
    (extraHeaderRes.status === 0 && extraHeaderRes.stdout.trim().length > 0) ||
    (insteadOfRes.status === 0 && insteadOfRes.stdout.trim().length > 0);
  const hasEnvOverride = OVERRIDE_ENV_KEYS.some((key) => {
    const val = env[key];
    return typeof val === "string" && val.trim().length > 0;
  });
  const overrides = hasGitConfigOverride || hasEnvOverride;

  // 4. GitHub actor login & repository push/admin permissions (read-only gh api)
  // HAR-1054: remoto sem slug GitHub (caminho local/ausente) e sem runGh injectado → nunca chamar o `gh` real.
  const skipRealGh = slug === null && injectedRunGh === undefined;
  const userRes = skipRealGh ? { status: 1, stdout: "", stderr: "" } : await runGh(["api", "user"], repo, timeoutMs);
  const login = userRes.status === 0 ? parseSafeLogin(userRes.stdout) : null;

  let canPush = false;
  let canAdmin = false;
  if (slug) {
    const repoRes = await runGh(["api", `repos/${slug.owner}/${slug.name}`], repo, timeoutMs);
    if (repoRes.status === 0) {
      const perms = parseRepoPermissions(repoRes.stdout);
      canPush = perms.canPush;
      canAdmin = perms.canAdmin;
    }
  }

  return {
    login,
    canPush,
    canAdmin,
    credentialHelper,
    remoteHasEmbeddedIdentity,
    overrides,
  };
}
