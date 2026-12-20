import { createHash, randomUUID } from "node:crypto";
import type { GitRunner } from "./git-ops";
import type { IngestLotInput } from "./queue";
import {
  isDirectPushIntegrationStrategy,
  resolveWaitCiTimeoutMinutes,
  type PrAuthorAssociation,
  type ReleaseTrainPrSourceConfig,
  type ReleaseTrainRepoConfig,
} from "./schema";
import { classifyLotRisk, matchesGlob } from "./window";

export const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;

const HEX40_RE = /^[0-9a-f]{40}$/i;
const PR_LOT_ID_RE = /^pr-(\d+)$/;

export interface PrStatusCheck {
  name: string;
  state: string;
  conclusion?: string | null;
  completedAt?: string | null;
  startedAt?: string | null;
  createdAt?: string | null;
  appSlug?: string | null;
  creatorLogin?: string | null;
}

export interface OpenPullRequest {
  number: number;
  title?: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED" | string;
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | string;
  headRefOid: string;
  baseRefOid: string;
  baseRefName: string;
  headRefName: string;
  authorAssociation: string;
  authorLogin?: string | null;
  labels: readonly string[];
  createdAt?: string | null;
  isCrossRepository?: boolean;
  headRepositoryNameWithOwner?: string | null;
  statusRollupHeadOid?: string | null;
  statusRollupState?: string | null;
  statusChecks?: readonly PrStatusCheck[];
  statusChecksTruncated?: boolean;
}

export interface PrChangedFile {
  filename: string;
  previousFilename?: string | null;
  status?: string;
  additions?: number;
  deletions?: number;
}

export type PrEvictionReason =
  | "draft-pr"
  | "untrusted-author"
  | "merge-conflict"
  | "status-not-success"
  | "empty-diff"
  | "migration-path-excluded"
  | "critical-path-requires-propose"
  | "branch-behind-target"
  | "head-not-fetchable"
  | "label-removed"
  | "pr-not-open";

export interface PrEvictionAction {
  prNumber: number;
  lotId: string;
  headSha: string;
  reason: PrEvictionReason;
  detail: string;
  removeLabel: boolean;
  comment: boolean;
  label: string;
}

export interface PrLotSourceMetadata {
  kind: "github-pr";
  prNumber: number;
  prUrl: string;
  prAuthor: string | null;
  headRefName: string;
}

export interface CollectedPrLotInput extends IngestLotInput {
  lot: IngestLotInput["lot"] & {
    trusted: false;
    source: PrLotSourceMetadata;
  };
}

export interface ExistingPendingPrLot {
  id: string;
  headSha: string;
  taskKey?: string;
}

export type FetchOpenPrsResult =
  | readonly OpenPullRequest[]
  | {
      readonly prs: readonly OpenPullRequest[];
      readonly scanComplete?: boolean;
      readonly hasNextPage?: boolean;
    };

export type PrBranchUpdateResult =
  | { ok: true; newHeadSha?: string | null }
  | { ok: false; conflict: boolean; error: string };

export type PrUpdateStatus = "updating" | "waiting-ci" | "conflict" | "attempts-exhausted" | "error";

export interface PrUpdateState {
  prNumber: number;
  attempts: number;
  lastAttemptAtMs: number;
  lastTargetSha: string;
  baseHeadSha: string;
  newHeadSha: string | null;
  status: PrUpdateStatus;
  detail: string;
  firstWaitingAtMs: number;
  ciExpired?: boolean;
}

export interface PrUpdateAlert {
  kind: "conflict" | "attempts-exhausted" | "update-error";
  prNumber: number;
  headSha: string;
  dedupeKey: string;
  title: string;
  summary: string;
  commentDetail: string;
  commentOnPr: boolean;
  notifyIntegrator: boolean;
}

/**
 * Builds the argv for updating a PR branch by merging the base branch (no --force, no --rebase).
 */
export function buildUpdatePrBranchArgs(prNumber: number): string[] {
  return ["pr", "update-branch", String(prNumber)];
}

export function isUpdateBranchConflictError(stderrOrMsg: string): boolean {
  return /merge conflict|\bconflicts?\b|not mergeable|cannot be cleanly created/i.test(stderrOrMsg);
}

function sanitizeShortUpdateError(raw: string, maxLen = 200): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/https?:\/\/[^/\s@]+@/gi, "https://***@")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{8,}/g, "***")
    .trim();
  if (!cleaned) return "erro ao actualizar ramo";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function sanitizeGhTextArg(raw: string, maxLen = 900): string {
  const cleaned = raw
    .replace(/\$\(/g, " ")
    .replace(/[\x00-\x1f\x7f;|&`$><]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function buildPrFeedbackCommentBody(params: {
  prNumber: number;
  headSha: string;
  reason: string;
  detail: string;
  removeLabel: boolean;
}): string {
  const shortSha = sanitizeGhTextArg(params.headSha.slice(0, 12), 40);
  const safeReason = sanitizeGhTextArg(params.reason, 80);
  const safeDetail = sanitizeGhTextArg(params.detail, 700);
  const prefix = params.removeLabel
    ? `Release train evicted PR #${params.prNumber} at ${shortSha} (${safeReason}):`
    : `Release train aviso para PR #${params.prNumber} em ${shortSha} (${safeReason}):`;
  const combined = safeDetail ? `${prefix} ${safeDetail}` : prefix;
  return combined.length > 1000 ? combined.slice(0, 1000) : combined;
}

export interface CollectPrLotsDeps {
  fetchOpenPrs: (params: {
    repo: string;
    targetBranch: string;
    label: string;
    signal?: AbortSignal;
  }) => Promise<FetchOpenPrsResult> | FetchOpenPrsResult;
  getPrChangedFiles: (params: {
    repo: string;
    prNumber: number;
    headSha: string;
    signal?: AbortSignal;
  }) => Promise<readonly PrChangedFile[]> | readonly PrChangedFile[];
  updatePrBranch?: (params: {
    repo: string;
    prNumber: number;
    headSha: string;
    targetBranch: string;
    signal?: AbortSignal;
  }) => Promise<PrBranchUpdateResult> | PrBranchUpdateResult;
  gitRunner: GitRunner;
  nowMs?: () => number;
  randomId?: () => string;
  signal?: AbortSignal;
}

export interface CollectPrLotsParams {
  projectId: string;
  projectName?: string;
  repo: string;
  config: ReleaseTrainRepoConfig;
  existingPendingLots?: readonly ExistingPendingPrLot[];
  existingWaitingOutdated?: readonly WaitingOutdatedPr[];
  existingUpdateStates?: readonly PrUpdateState[];
  deps: CollectPrLotsDeps;
}

export interface WaitingOutdatedPr {
  prNumber: number;
  lotId: string;
  headSha: string;
  phase?: "outdated" | "waiting-ci" | "conflict" | "attempts-exhausted";
  firstWaitingAtMs?: number;
  ciExpired?: boolean;
  detail: string;
}

export interface CollectPrLotsResult {
  lots: CollectedPrLotInput[];
  evictions: PrEvictionAction[];
  waitingOutdated: WaitingOutdatedPr[];
  prUpdateStates: PrUpdateState[];
  updateAlerts: PrUpdateAlert[];
  supersedesLotIds: string[];
  stalePendingLotIds: string[];
  scannedPrCount: number;
  scanComplete: boolean;
}

export interface AdaptiveScanDelayParams {
  activeQueueCount: number;
  rateLimitedUntilMs?: number | null;
  nowMs?: number;
  config: Pick<ReleaseTrainPrSourceConfig, "scanIntervalSec" | "idleScanIntervalSec">;
}

/**
 * Returns a single batch GitHub GraphQL query that fetches open PR metadata,
 * labels, authorAssociation, mergeable state, and the exact head commit
 * statusCheckRollup in one round-trip.
 */
export function buildOpenPrsGraphQlQuery(): string {
  return `query ReleaseTrainOpenPrs($owner: String!, $name: String!, $baseRefName: String!, $labels: [String!], $first: Int = 50, $after: String = null) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      states: [OPEN]
      baseRefName: $baseRefName
      labels: $labels
      first: $first
      after: $after
      orderBy: { field: UPDATED_AT, direction: ASC }
    ) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        title
        url
        state
        isDraft
        mergeable
        headRefOid
        baseRefOid
        baseRefName
        headRefName
        isCrossRepository
        headRepository {
          nameWithOwner
        }
        authorAssociation
        author {
          login
        }
        labels(first: 20) {
          nodes {
            name
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 50) {
                  pageInfo {
                    hasNextPage
                    endCursor
                  }
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      startedAt
                      completedAt
                      checkSuite {
                        app {
                          slug
                        }
                      }
                    }
                    ... on StatusContext {
                      context
                      state
                      createdAt
                      creator {
                        login
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;
}

export function buildCommitStatusContextsGraphQlQuery(): string {
  return `query ReleaseTrainCommitStatusContexts($owner: String!, $name: String!, $oid: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 50, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                startedAt
                completedAt
                checkSuite {
                  app {
                    slug
                  }
                }
              }
              ... on StatusContext {
                context
                state
                createdAt
                creator {
                  login
                }
              }
            }
          }
        }
      }
    }
  }
}`;
}

export function parseStatusCheckContextNode(c: Record<string, unknown>): PrStatusCheck {
  if (c.__typename === "StatusContext") {
    const creator = c.creator as { login?: unknown } | null | undefined;
    return {
      name: String(c.context ?? ""),
      state: String(c.state ?? ""),
      conclusion: null,
      createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
      creatorLogin: typeof creator?.login === "string" ? creator.login : null,
    };
  }
  const checkSuite = c.checkSuite as { app?: { slug?: unknown } | null } | null | undefined;
  return {
    name: String(c.name ?? ""),
    state: String(c.status ?? ""),
    conclusion: c.conclusion != null ? String(c.conclusion) : null,
    startedAt: typeof c.startedAt === "string" ? c.startedAt : null,
    completedAt: typeof c.completedAt === "string" ? c.completedAt : null,
    appSlug: typeof checkSuite?.app?.slug === "string" ? checkSuite.app.slug : null,
  };
}

/**
 * Computes the adaptive PR scan delay in milliseconds:
 * - activeQueueCount > 0 -> config.scanIntervalSec (default 30s)
 * - activeQueueCount === 0 -> config.idleScanIntervalSec (default 300s)
 * - active rate-limit window -> remaining backoff (default 15m = 900_000ms)
 */
export function computeAdaptiveScanDelayMs(params: AdaptiveScanDelayParams): number {
  const now = params.nowMs ?? Date.now();
  const baseDelayMs =
    params.activeQueueCount > 0
      ? params.config.scanIntervalSec * 1000
      : params.config.idleScanIntervalSec * 1000;

  if (params.rateLimitedUntilMs !== undefined && params.rateLimitedUntilMs !== null && params.rateLimitedUntilMs > now) {
    return Math.max(baseDelayMs, params.rateLimitedUntilMs - now);
  }
  return baseDelayMs;
}

const regexCache = new Map<string, RegExp | null>();

function compileRegex(pattern: string): RegExp | null {
  if (!regexCache.has(pattern)) {
    let compiled: RegExp | null = null;
    try {
      compiled = new RegExp(pattern);
    } catch {
      compiled = null;
    }
    regexCache.set(pattern, compiled);
  }
  return regexCache.get(pattern) ?? null;
}

/**
 * Matches repo-relative paths against validated regular expression patterns
 * (same regex semantics as window.ts; never glob matching).
 */
export function matchesAnyRegex(paths: readonly string[], patterns: readonly string[]): boolean {
  if (paths.length === 0 || patterns.length === 0) return false;
  for (const path of paths) {
    for (const pattern of patterns) {
      const re = compileRegex(pattern);
      if (re && re.test(path)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeChangedPath(raw: string): string | null {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+/g, "/");
  return normalized.length > 0 ? normalized : null;
}

const PENDING_CHECK_STATES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "PENDING",
  "WAITING",
  "EXPECTED",
  "REQUESTED",
]);

const TERMINAL_FAILURE_STATES = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

function parseCheckTimestampMs(check: PrStatusCheck): number | null {
  const candidates = [check.completedAt, check.startedAt, check.createdAt];
  let latest: number | null = null;
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest;
}

function isPendingCheck(check: PrStatusCheck): boolean {
  const state = check.state.trim().toUpperCase();
  const rawConclusion = typeof check.conclusion === "string" ? check.conclusion.trim() : "";
  if (rawConclusion.length > 0) return false;
  return PENDING_CHECK_STATES.has(state);
}

function isTerminalFailureCheck(check: PrStatusCheck): boolean {
  const state = check.state.trim().toUpperCase();
  const conclusion = typeof check.conclusion === "string" ? check.conclusion.trim().toUpperCase() : "";
  return TERMINAL_FAILURE_STATES.has(state) || TERMINAL_FAILURE_STATES.has(conclusion);
}

function classifySingleCheck(check: PrStatusCheck): RequiredStatusClassification {
  const state = check.state.trim().toUpperCase();
  const rawConclusion = typeof check.conclusion === "string" ? check.conclusion.trim() : "";
  const conclusion = rawConclusion.length > 0 ? rawConclusion.toUpperCase() : null;
  if (conclusion !== null) {
    if (state === "COMPLETED" && conclusion === "SUCCESS") {
      return "green";
    }
    return "failed";
  }
  if (state === "SUCCESS") {
    return "green";
  }
  if (PENDING_CHECK_STATES.has(state)) {
    return "pending";
  }
  return "failed";
}

export function parseAllowedRequiredStatusSources(
  allowedSources: readonly string[] | undefined,
): { apps: Set<string>; logins: Set<string>; hasAny: boolean } {
  const apps = new Set<string>();
  const logins = new Set<string>();
  if (!allowedSources) return { apps, logins, hasAny: false };
  for (const raw of allowedSources) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("app:")) {
      const slug = lower.slice(4).trim();
      if (slug) apps.add(slug);
    } else if (lower.startsWith("login:")) {
      const login = lower.slice(6).trim();
      if (login) logins.add(login);
    }
  }
  return { apps, logins, hasAny: apps.size > 0 || logins.size > 0 };
}

export function hasValidRequiredStatusSources(
  allowedSources: readonly string[] | undefined,
): boolean {
  return parseAllowedRequiredStatusSources(allowedSources).hasAny;
}

function matchesRequiredStatusSource(
  check: PrStatusCheck,
  allowedSources: readonly string[] | undefined,
  requireSources = false,
): boolean {
  if (allowedSources === undefined) {
    return !requireSources;
  }
  // Lista explícita vazia ou sem entradas válidas falha SEMPRE fechado.
  const parsed = parseAllowedRequiredStatusSources(allowedSources);
  if (!parsed.hasAny) return false;
  const appSlug = typeof check.appSlug === "string" ? check.appSlug.trim().toLowerCase() : "";
  const creatorLogin = typeof check.creatorLogin === "string" ? check.creatorLogin.trim().toLowerCase() : "";
  if (appSlug && parsed.apps.has(appSlug)) return true;
  if (creatorLogin && parsed.logins.has(creatorLogin)) return true;
  return false;
}

function selectUniqueLatestRequiredStatusCheck(
  checks: readonly PrStatusCheck[],
  requiredStatus: string,
  requiredStatusSources?: readonly string[],
  requireSources = false,
): {
  kind: "none" | "single" | "unique-latest" | "pending" | "ambiguous";
  check: PrStatusCheck | null;
  matching: PrStatusCheck[];
} {
  const matching = checks.filter(
    (check) =>
      check.name === requiredStatus &&
      matchesRequiredStatusSource(check, requiredStatusSources, requireSources),
  );
  if (matching.length === 0) {
    return { kind: "none", check: null, matching };
  }
  if (matching.length === 1) {
    return { kind: "single", check: matching[0]!, matching };
  }
  // Com >1 checks do nome obrigatório na ponta: falha FECHADO.
  // Se algum estiver em curso/pendente/queued → nunca é green.
  if (matching.some((check) => isPendingCheck(check))) {
    return { kind: "pending", check: null, matching };
  }
  // Todos têm de ter carimbo de tempo válido.
  const timed = matching.map((check) => ({ check, ts: parseCheckTimestampMs(check) }));
  if (timed.some((item) => item.ts === null)) {
    return { kind: "ambiguous", check: null, matching };
  }
  let maxTs = -Infinity;
  for (const item of timed) {
    if ((item.ts as number) > maxTs) {
      maxTs = item.ts as number;
    }
  }
  const top = timed.filter((item) => item.ts === maxTs);
  if (top.length !== 1) {
    // Empate no carimbo máximo → ambíguo → falha fechado.
    return { kind: "ambiguous", check: null, matching };
  }
  return { kind: "unique-latest", check: top[0]!.check, matching };
}

function hasExplicitTerminalFailureOnHead(
  pr: OpenPullRequest,
  requiredStatus: string,
  requiredStatusSources?: readonly string[],
  options?: { requireSources?: boolean },
): boolean {
  if (!HEX40_RE.test(pr.headRefOid)) return false;
  if (!pr.statusRollupHeadOid || !HEX40_RE.test(pr.statusRollupHeadOid)) return false;
  if (pr.statusRollupHeadOid.toLowerCase() !== pr.headRefOid.toLowerCase()) return false;
  const selection = selectUniqueLatestRequiredStatusCheck(
    pr.statusChecks ?? [],
    requiredStatus,
    requiredStatusSources,
    options?.requireSources === true,
  );
  if (selection.kind === "none" || selection.kind === "pending") return false;
  if (selection.check) {
    return isTerminalFailureCheck(selection.check);
  }
  // Ambíguo (empate ou falta de carimbo): se algum dos checks com o nome exigido falhou, reporta falha.
  return selection.matching.some((check) => isTerminalFailureCheck(check));
}

export type RequiredStatusClassification = "green" | "pending" | "failed";

export function classifyRequiredStatusOnHead(
  pr: OpenPullRequest,
  requiredStatus: string,
  requiredStatusSources?: readonly string[],
  options?: { requireSources?: boolean },
): RequiredStatusClassification {
  if (!HEX40_RE.test(pr.headRefOid)) return "failed";
  if (!pr.statusRollupHeadOid || !HEX40_RE.test(pr.statusRollupHeadOid)) return "failed";
  if (pr.statusRollupHeadOid.toLowerCase() !== pr.headRefOid.toLowerCase()) {
    return "failed";
  }
  if (pr.statusChecksTruncated === true) {
    return "failed";
  }
  const requireSources = options?.requireSources === true;
  if (requiredStatusSources !== undefined && !hasValidRequiredStatusSources(requiredStatusSources)) {
    return "failed";
  }
  if (requireSources && !hasValidRequiredStatusSources(requiredStatusSources)) {
    return "failed";
  }
  const selection = selectUniqueLatestRequiredStatusCheck(
    pr.statusChecks ?? [],
    requiredStatus,
    requiredStatusSources,
    requireSources,
  );
  if (selection.kind === "none" || selection.kind === "ambiguous") return "failed";
  if (selection.kind === "pending") return "pending";
  return classifySingleCheck(selection.check!);
}

function computePrManifestDigest(payload: {
  prNumber: number;
  headSha: string;
  compositeTree: string;
  ownedPaths: readonly string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        source: "github-pr",
        prNumber: payload.prNumber,
        headSha: payload.headSha,
        compositeTree: payload.compositeTree,
        ownedPaths: payload.ownedPaths,
      }),
    )
    .digest("hex");
}

function makeEviction(
  pr: OpenPullRequest,
  reason: PrEvictionReason,
  detail: string,
  prSource: ReleaseTrainPrSourceConfig,
  overrides?: { removeLabel?: boolean; comment?: boolean },
): PrEvictionAction {
  return {
    prNumber: pr.number,
    lotId: `pr-${pr.number}`,
    headSha: pr.headRefOid,
    reason,
    detail,
    removeLabel: overrides?.removeLabel ?? prSource.removeLabelOnEviction,
    comment: overrides?.comment ?? prSource.commentOnEviction,
    label: prSource.label,
  };
}

/**
 * Pure PR ingestion collector with injected dependencies (zero network in tests).
 * Evaluates open labeled PRs deterministically, fetches `pull/<n>/head` into the
 * local git object store before resolving tree SHAs, includes `previousFilename`
 * on renames, classifies migrations/critical paths via regex, and computes
 * exact-SHA pinning (`supersedesLotIds`, `stalePendingLotIds`, `evictions`).
 */
export async function collectPrLots(params: CollectPrLotsParams): Promise<CollectPrLotsResult> {
  const { projectId, projectName, repo, config, deps } = params;
  const prSource = config.prSource;
  const nowMs = (deps.nowMs ?? Date.now)();

  const pendingByPrNumber = new Map<number, ExistingPendingPrLot>();
  for (const existing of params.existingPendingLots ?? []) {
    const match = PR_LOT_ID_RE.exec(existing.id);
    if (match) {
      pendingByPrNumber.set(Number(match[1]), existing);
    }
  }

  if (!prSource.enabled) {
    return {
      lots: [],
      evictions: [],
      waitingOutdated: [],
      prUpdateStates: [],
      updateAlerts: [],
      supersedesLotIds: [],
      stalePendingLotIds: [...pendingByPrNumber.values()].map((pending) => pending.id),
      scannedPrCount: 0,
      scanComplete: true,
    };
  }

  const fetchOpenPrsRes = await deps.fetchOpenPrs({
    repo,
    targetBranch: config.targetBranch,
    label: prSource.label,
    signal: deps.signal,
  });
  let openPrs: readonly OpenPullRequest[];
  let scanComplete: boolean;
  if ("prs" in fetchOpenPrsRes) {
    openPrs = fetchOpenPrsRes.prs;
    scanComplete = fetchOpenPrsRes.hasNextPage === true ? false : (fetchOpenPrsRes.scanComplete ?? true);
  } else {
    openPrs = fetchOpenPrsRes;
    scanComplete = true;
  }

  const lots: CollectedPrLotInput[] = [];
  const evictions: PrEvictionAction[] = [];
  const waitingOutdated: WaitingOutdatedPr[] = [];
  const updateAlerts: PrUpdateAlert[] = [];
  const prevUpdateByPr = new Map<number, PrUpdateState>();
  for (const existing of params.existingUpdateStates ?? []) {
    prevUpdateByPr.set(existing.prNumber, existing);
  }
  const nextUpdateByPr = new Map<number, PrUpdateState>();
  const outdatedCandidates: Array<{ pr: OpenPullRequest; headSha: string; targetSha: string }> = [];
  const supersedesLotIds: string[] = [];
  const stalePendingLotIds = new Set<string>();
  const seenPrNumbers = new Set<number>();
  const seenPendingPrNumbers = new Set<number>();
  const supersededWaitingPrNumbers = new Set<number>();
  const waitCiTimeoutMinutes = resolveWaitCiTimeoutMinutes(prSource);
  const waitCiTimeoutMs = waitCiTimeoutMinutes * 60_000;
  let remoteTargetFetched = false;
  let remoteTargetSha: string | null = null;

  const resolveFreshRemoteTargetSha = (): string | null => {
    if (remoteTargetFetched) {
      return remoteTargetSha;
    }
    remoteTargetFetched = true;

    // Pin the remote target in an exclusive per-operation temporary ref, read it back,
    // and always delete the temporary ref in finally. No FETCH_HEAD / local fallback: fail closed.
    const sanitizedId = (deps.randomId?.() ?? randomUUID())
      .replace(/[^A-Za-z0-9._-]/g, "")
      .replace(/\.{2,}/g, "_");
    const suffix = sanitizedId.length > 0 ? sanitizedId : randomUUID();
    const tmpRef = `refs/bb-release-train/tmp/target-${suffix}`;
    try {
      const fetchTargetRes = deps.gitRunner(repo, [
        "fetch",
        "--no-tags",
        config.remote,
        `+refs/heads/${config.targetBranch}:${tmpRef}`,
      ]);
      if (fetchTargetRes.status !== 0) {
        remoteTargetSha = null;
        return null;
      }

      const pinnedRes = deps.gitRunner(repo, ["rev-parse", "--verify", "--quiet", tmpRef]);
      const pinnedCandidate = pinnedRes.status === 0 ? pinnedRes.stdout.trim().toLowerCase() : "";
      remoteTargetSha = HEX40_RE.test(pinnedCandidate) ? pinnedCandidate : null;
      return remoteTargetSha;
    } finally {
      deps.gitRunner(repo, ["update-ref", "-d", tmpRef]);
    }
  };

  const markStaleIfPending = (prNumber: number) => {
    const pending = pendingByPrNumber.get(prNumber);
    if (pending) {
      stalePendingLotIds.add(pending.id);
    }
  };

  const recordPrWaitState = (entry: {
    prNumber: number;
    headSha: string;
    targetSha: string;
    baseHeadSha: string;
    newHeadSha: string | null;
    attempts: number;
    lastAttemptAtMs: number;
    firstWaitingAtMs: number;
    status: PrUpdateStatus;
    phase: NonNullable<WaitingOutdatedPr["phase"]>;
    detail: string;
    ciExpired?: boolean;
  }) => {
    nextUpdateByPr.set(entry.prNumber, {
      prNumber: entry.prNumber,
      attempts: entry.attempts,
      lastAttemptAtMs: entry.lastAttemptAtMs,
      lastTargetSha: entry.targetSha,
      baseHeadSha: entry.baseHeadSha,
      newHeadSha: entry.newHeadSha,
      status: entry.status,
      detail: entry.detail,
      firstWaitingAtMs: entry.firstWaitingAtMs,
      ...(entry.ciExpired === true ? { ciExpired: true } : {}),
    });
    waitingOutdated.push({
      prNumber: entry.prNumber,
      lotId: `pr-${entry.prNumber}`,
      headSha: entry.headSha,
      phase: entry.phase,
      firstWaitingAtMs: entry.firstWaitingAtMs,
      ...(entry.ciExpired === true ? { ciExpired: true } : {}),
      detail: entry.detail,
    });
  };

  for (const pr of openPrs) {
    seenPrNumbers.add(pr.number);
    if (pendingByPrNumber.has(pr.number)) {
      seenPendingPrNumbers.add(pr.number);
    }

    if (pr.baseRefName !== config.targetBranch) {
      markStaleIfPending(pr.number);
      continue;
    }

    if (pr.state.toUpperCase() !== "OPEN") {
      markStaleIfPending(pr.number);
      if (pendingByPrNumber.has(pr.number)) {
        evictions.push(
          makeEviction(pr, "pr-not-open", `PR #${pr.number} is no longer OPEN (${pr.state})`, prSource, {
            removeLabel: false,
          }),
        );
      }
      continue;
    }

    if (!pr.labels.includes(prSource.label)) {
      markStaleIfPending(pr.number);
      if (pendingByPrNumber.has(pr.number)) {
        evictions.push(
          makeEviction(pr, "label-removed", `PR #${pr.number} no longer carries label "${prSource.label}"`, prSource, {
            removeLabel: false,
          }),
        );
      }
      continue;
    }

    // 1. Draft PR
    if (pr.isDraft) {
      markStaleIfPending(pr.number);
      evictions.push(makeEviction(pr, "draft-pr", `PR #${pr.number} is in draft state`, prSource));
      continue;
    }

    // 2. Author association check
    if (!prSource.allowedAuthorAssociations.includes(pr.authorAssociation as PrAuthorAssociation)) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "untrusted-author",
          `PR #${pr.number} authorAssociation "${pr.authorAssociation}" is not in allowedAuthorAssociations`,
          prSource,
        ),
      );
      continue;
    }

    // 3. Merge conflict
    if (pr.mergeable.toUpperCase() === "CONFLICTING") {
      markStaleIfPending(pr.number);
      if (prSource.onOutdated === "update") {
        const prev = prevUpdateByPr.get(pr.number);
        const firstWaitingAtMs = prev?.firstWaitingAtMs ?? nowMs;
        const detail = `PR #${pr.number} em conflito com a ${config.targetBranch} — precisa de mão`;
        recordPrWaitState({
          prNumber: pr.number,
          headSha: pr.headRefOid,
          targetSha: pr.baseRefOid,
          baseHeadSha: pr.headRefOid,
          newHeadSha: null,
          attempts: prev?.attempts ?? 0,
          lastAttemptAtMs: nowMs,
          firstWaitingAtMs,
          status: "conflict",
          phase: "conflict",
          detail,
        });
        updateAlerts.push({
          kind: "conflict",
          prNumber: pr.number,
          headSha: pr.headRefOid,
          dedupeKey: `release-train-pr-conflict:${projectId}:pr-${pr.number}:${pr.headRefOid}`,
          title: `PR #${pr.number} em conflito com a ${config.targetBranch}`,
          summary: detail,
          commentDetail: detail,
          commentOnPr: true,
          notifyIntegrator: true,
        });
        continue;
      }
      evictions.push(makeEviction(pr, "merge-conflict", `PR #${pr.number} has merge conflicts`, prSource));
      continue;
    }

    // 4. Exact-head required status check
    const requireSources = isDirectPushIntegrationStrategy(config.integrationStrategy);
    const missingSources =
      requireSources &&
      Boolean(prSource.requiredStatus?.trim()) &&
      !hasValidRequiredStatusSources(prSource.requiredStatusSources);
    if (missingSources) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "status-not-success",
          `origem do check por configurar: define prSource.requiredStatusSources (app:<slug> ou login:<user>) no dono para ${config.integrationStrategy}`,
          prSource,
        ),
      );
      continue;
    }
    const requiredStatusState = classifyRequiredStatusOnHead(
      pr,
      prSource.requiredStatus,
      prSource.requiredStatusSources,
      { requireSources },
    );
    const prevUpdate = prevUpdateByPr.get(pr.number);
    const isSameTrackedHead =
      prevUpdate !== undefined &&
      (prevUpdate.newHeadSha === null || prevUpdate.newHeadSha.toLowerCase() === pr.headRefOid.toLowerCase());
    const isRecentlyUpdatedWaitingCi =
      prSource.onOutdated === "update" &&
      prevUpdate !== undefined &&
      (prevUpdate.status === "waiting-ci" || prevUpdate.status === "updating") &&
      isSameTrackedHead;
    if (
      requiredStatusState === "pending" ||
      (requiredStatusState !== "green" &&
        isRecentlyUpdatedWaitingCi &&
        !hasExplicitTerminalFailureOnHead(pr, prSource.requiredStatus, prSource.requiredStatusSources, {
          requireSources,
        }))
    ) {
      markStaleIfPending(pr.number);
      if (isRecentlyUpdatedWaitingCi && prevUpdate) {
        const isCiExpired =
          prevUpdate.ciExpired === true || nowMs - prevUpdate.lastAttemptAtMs >= waitCiTimeoutMs;
        const detail = isCiExpired
          ? `PR #${pr.number} excedeu o prazo de espera (${waitCiTimeoutMinutes} min) pelo check obrigatório "${prSource.requiredStatus}" sem sucesso na ponta exacta ${pr.headRefOid.slice(0, 12)}`
          : `à espera do ${prSource.requiredStatus} no PR #${pr.number} depois de actualizar o ramo`;
        recordPrWaitState({
          prNumber: pr.number,
          headSha: pr.headRefOid,
          targetSha: prevUpdate.lastTargetSha,
          baseHeadSha: prevUpdate.baseHeadSha,
          newHeadSha:
            pr.headRefOid.toLowerCase() === prevUpdate.baseHeadSha.toLowerCase()
              ? prevUpdate.newHeadSha
              : pr.headRefOid,
          attempts: prevUpdate.attempts,
          lastAttemptAtMs: prevUpdate.lastAttemptAtMs,
          firstWaitingAtMs: prevUpdate.firstWaitingAtMs,
          status: "waiting-ci",
          phase: "waiting-ci",
          detail,
          ciExpired: isCiExpired,
        });
      } else if (prevUpdate && !isSameTrackedHead && requiredStatusState === "pending") {
        // Ponta nova em execução de CI: preserva contagem de tentativas sem herdar ciExpired nem ocupar slot da ponta antiga.
        supersededWaitingPrNumbers.add(pr.number);
        const preserved: PrUpdateState = { ...prevUpdate };
        delete preserved.ciExpired;
        nextUpdateByPr.set(pr.number, preserved);
      }
      continue;
    }
    if (requiredStatusState !== "green") {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "status-not-success",
          `Required status "${prSource.requiredStatus}" is not SUCCESS on exact head ${pr.headRefOid}`,
          prSource,
        ),
      );
      continue;
    }

    // 5. Changed files & empty-diff check (+ previousFilename inclusion for renames)
    const changedFiles = await deps.getPrChangedFiles({
      repo,
      prNumber: pr.number,
      headSha: pr.headRefOid,
      signal: deps.signal,
    });
    const pathSet = new Set<string>();
    let totalLines = 0;
    for (const entry of changedFiles) {
      const normalized = normalizeChangedPath(entry.filename);
      if (normalized) pathSet.add(normalized);
      if (entry.previousFilename) {
        const normalizedPrev = normalizeChangedPath(entry.previousFilename);
        if (normalizedPrev) pathSet.add(normalizedPrev);
      }
      totalLines += (entry.additions ?? 0) + (entry.deletions ?? 0);
    }
    const ownedPaths = [...pathSet].sort();
    if (changedFiles.length === 0 || ownedPaths.length === 0) {
      markStaleIfPending(pr.number);
      evictions.push(makeEviction(pr, "empty-diff", `PR #${pr.number} has an empty diff`, prSource));
      continue;
    }

    // 6. Migration path exclusion (regex via window.ts classifyLotRisk & matchesAnyRegex)
    const lotId = `pr-${pr.number}`;
    const riskClasses = classifyLotRisk(
      {
        id: lotId,
        ownedPaths,
        sealedAtMs: nowMs,
        files: changedFiles.length,
        lines: totalLines,
      },
      config.risk,
    );
    const matchesExcludedMigrationGlob =
      config.excludeMigrationPaths.length > 0 &&
      ownedPaths.some((p) => config.excludeMigrationPaths.some((glob) => matchesGlob(glob, p)));
    if (
      matchesExcludedMigrationGlob ||
      riskClasses.includes("migration") ||
      matchesAnyRegex(ownedPaths, config.risk.pathClassifiers.migrations)
    ) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "migration-path-excluded",
          `PR #${pr.number} excluído (migracao): toca caminhos de migração excluídos da porta automática`,
          prSource,
        ),
      );
      continue;
    }

    // 7. Critical paths in auto mode require propose mode
    if (config.mode === "auto" && riskClasses.includes("t3-critical")) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "critical-path-requires-propose",
          `PR #${pr.number} touches critical paths and cannot auto-merge without propose approval`,
          prSource,
        ),
      );
      continue;
    }

    // 8. Fetch PR head commit into local git object store (fail-closed)
    if (!HEX40_RE.test(pr.headRefOid) || !HEX40_RE.test(pr.baseRefOid)) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "head-not-fetchable",
          `PR #${pr.number} has invalid commit SHA metadata`,
          prSource,
        ),
      );
      continue;
    }

    const headSha = pr.headRefOid.toLowerCase();
    const baseSha = pr.baseRefOid.toLowerCase();

    const fetchRes = deps.gitRunner(repo, ["fetch", "--no-tags", config.remote, `pull/${pr.number}/head`]);
    if (fetchRes.status !== 0) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "head-not-fetchable",
          `git fetch --no-tags ${config.remote} pull/${pr.number}/head failed: ${fetchRes.stderr.trim() || `exit ${fetchRes.status}`}`,
          prSource,
        ),
      );
      continue;
    }

    const verifyCommitRes = deps.gitRunner(repo, ["rev-parse", "--verify", "--quiet", `${headSha}^{commit}`]);
    if (verifyCommitRes.status !== 0 || verifyCommitRes.stdout.trim().toLowerCase() !== headSha) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "head-not-fetchable",
          `Commit ${headSha} for PR #${pr.number} could not be verified in local object store`,
          prSource,
        ),
      );
      continue;
    }

    const fetchHeadRes = deps.gitRunner(repo, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD"]);
    if (fetchHeadRes.status === 0) {
      const fetchedSha = fetchHeadRes.stdout.trim().toLowerCase();
      if (HEX40_RE.test(fetchedSha) && fetchedSha !== headSha) {
        markStaleIfPending(pr.number);
        evictions.push(
          makeEviction(
            pr,
            "head-not-fetchable",
            `FETCH_HEAD (${fetchedSha}) does not match expected PR #${pr.number} headSha (${headSha})`,
            prSource,
          ),
        );
        continue;
      }
    }

    // 9. Optional up-to-date branch check (disabled by default, Bors style)
    // HAR-602: na porta unitária (skipVerifyIfUpToDate) um PR desactualizado nunca entra: sem composição nem verificação composta.
    if (prSource.requireUpToDateBranch || prSource.skipVerifyIfUpToDate) {
      const targetSha = resolveFreshRemoteTargetSha();
      if (!targetSha) {
        markStaleIfPending(pr.number);
        evictions.push(
          makeEviction(
            pr,
            "branch-behind-target",
            `Unable to fetch and confirm remote target branch "${config.remote}/${config.targetBranch}" to verify up-to-date ancestry`,
            prSource,
          ),
        );
        continue;
      }
      const ancestorRes = deps.gitRunner(repo, ["merge-base", "--is-ancestor", targetSha, headSha]);
      if (ancestorRes.status !== 0) {
        markStaleIfPending(pr.number);
        if (prSource.onOutdated === "wait") {
          const prev = prevUpdateByPr.get(pr.number);
          waitingOutdated.push({
            prNumber: pr.number,
            lotId: `pr-${pr.number}`,
            headSha,
            phase: "outdated",
            firstWaitingAtMs: prev?.firstWaitingAtMs ?? nowMs,
            detail: `PR #${pr.number} à espera de actualização com ${config.targetBranch} (${targetSha.slice(0, 12)})`,
          });
          continue;
        }
        if (prSource.onOutdated === "update") {
          outdatedCandidates.push({ pr, headSha, targetSha });
          continue;
        }
        evictions.push(
          makeEviction(
            pr,
            "branch-behind-target",
            `PR #${pr.number} head ${headSha} is behind ${config.targetBranch} (${targetSha}); merge ${config.targetBranch} into the branch, wait for "${prSource.requiredStatus}" on the new head and re-apply the label "${prSource.label}"`,
            prSource,
          ),
        );
        continue;
      }
    }

    // 10. Resolve compositeTree after fetch
    const treeRes = deps.gitRunner(repo, ["rev-parse", "--verify", "--quiet", `${headSha}^{tree}`]);
    const compositeTree = treeRes.status === 0 ? treeRes.stdout.trim().toLowerCase() : "";
    if (!HEX40_RE.test(compositeTree)) {
      markStaleIfPending(pr.number);
      evictions.push(
        makeEviction(
          pr,
          "head-not-fetchable",
          `Unable to resolve tree SHA for PR #${pr.number} head ${headSha}`,
          prSource,
        ),
      );
      continue;
    }

    // 11. Exact-SHA pinning: supersede obsolete pending lot when headSha changed
    const existingPending = pendingByPrNumber.get(pr.number);
    if (existingPending && existingPending.headSha.toLowerCase() !== headSha) {
      supersedesLotIds.push(existingPending.id);
    }

    const manifestDigest = computePrManifestDigest({
      prNumber: pr.number,
      headSha,
      compositeTree,
      ownedPaths,
    });

    lots.push({
      projectId,
      projectName,
      repo,
      targetBranch: config.targetBranch,
      lot: {
        id: lotId,
        taskKey: `PR-${pr.number}`,
        baseSha,
        headSha,
        ownedPaths,
        compositeTree,
        manifestDigest,
        bundleDigest: manifestDigest,
        sealedAtMs: nowMs,
        files: changedFiles.length,
        lines: totalLines,
        c1Count: 0,
        securityActive: [],
        trusted: false,
        source: {
          kind: "github-pr",
          prNumber: pr.number,
          prUrl: pr.url,
          prAuthor: pr.authorLogin ?? null,
          headRefName: pr.headRefName,
        },
      },
    });
  }

  // HAR-633: numa leitura parcial (scanComplete === false), preservar integralmente
  // prUpdateStates e waitingOutdated dos PRs não vistos ANTES de calcular o orçamento
  // de slots de actualização (activeUpdates).
  if (!scanComplete) {
    for (const prev of params.existingUpdateStates ?? []) {
      if (!seenPrNumbers.has(prev.prNumber) && !nextUpdateByPr.has(prev.prNumber)) {
        nextUpdateByPr.set(prev.prNumber, { ...prev });
      }
    }
    const recordedWaitingPrNumbers = new Set(waitingOutdated.map((w) => w.prNumber));
    for (const prevWait of params.existingWaitingOutdated ?? []) {
      if (!seenPrNumbers.has(prevWait.prNumber) && !recordedWaitingPrNumbers.has(prevWait.prNumber)) {
        waitingOutdated.push({ ...prevWait });
        recordedWaitingPrNumbers.add(prevWait.prNumber);
      }
    }
  }

  // HAR-632: onOutdated === "update" — actualiza apenas os PRs atrasados mais antigos,
  // respeitando maxConcurrentUpdates (omissão 1) e maxUpdateAttemptsPerPr (omissão 3),
  // sem desperdiçar CI quando já há um lote actualizado pronto a fundir.
  if (prSource.onOutdated === "update" && outdatedCandidates.length > 0) {
    outdatedCandidates.sort((a, b) => {
      const ca = a.pr.createdAt ?? "";
      const cb = b.pr.createdAt ?? "";
      if (ca && cb && ca !== cb) return ca.localeCompare(cb);
      return a.pr.number - b.pr.number;
    });

    const maxConcurrent = prSource.maxConcurrentUpdates ?? 1;
    const maxAttempts = prSource.maxUpdateAttemptsPerPr ?? 3;
    const cooldownMs = (prSource.updateCooldownSec ?? 120) * 1000;
    let activeUpdates = 0;
    for (const st of nextUpdateByPr.values()) {
      if (
        (st.status === "waiting-ci" || st.status === "updating") &&
        st.ciExpired !== true &&
        !supersededWaitingPrNumbers.has(st.prNumber)
      ) {
        activeUpdates += 1;
      }
    }

    for (const { pr, headSha, targetSha } of outdatedCandidates) {
      const prev = prevUpdateByPr.get(pr.number);
      const firstWaitingAtMs = prev?.firstWaitingAtMs ?? nowMs;

      // C2: forks nunca são actualizados automaticamente
      if (pr.isCrossRepository === true) {
        const detail = `PR #${pr.number} de fork — actualização automática desactivada; precisa de actualização manual`;
        waitingOutdated.push({
          prNumber: pr.number,
          lotId: `pr-${pr.number}`,
          headSha,
          phase: "outdated",
          firstWaitingAtMs,
          detail,
        });
        continue;
      }

      if (prev?.status === "conflict" && prev.baseHeadSha === headSha) {
        const detail = `PR #${pr.number} em conflito com a ${config.targetBranch} — precisa de mão`;
        recordPrWaitState({
          prNumber: pr.number,
          headSha,
          targetSha,
          baseHeadSha: headSha,
          newHeadSha: null,
          attempts: prev.attempts,
          lastAttemptAtMs: prev.lastAttemptAtMs,
          firstWaitingAtMs,
          status: "conflict",
          phase: "conflict",
          detail,
        });
        continue;
      }

      // C2: cooldown em waiting-ci enquanto a ponta/target não mudou → não reactualiza nem gasta tentativas
      if (
        prev &&
        (prev.status === "waiting-ci" || prev.status === "updating") &&
        (prev.baseHeadSha === headSha || prev.lastTargetSha === targetSha) &&
        nowMs - prev.lastAttemptAtMs < cooldownMs
      ) {
        const isCiExpired = prev.ciExpired === true || nowMs - prev.lastAttemptAtMs >= waitCiTimeoutMs;
        if (!isCiExpired) {
          activeUpdates += 1;
        }
        const detail = isCiExpired
          ? `PR #${pr.number} excedeu o prazo de espera (${waitCiTimeoutMinutes} min) pelo check obrigatório "${prSource.requiredStatus}" sem sucesso na ponta exacta ${headSha.slice(0, 12)}`
          : `à espera do ${prSource.requiredStatus} no PR #${pr.number} depois de actualizar o ramo`;
        recordPrWaitState({
          prNumber: pr.number,
          headSha,
          targetSha,
          baseHeadSha: prev.baseHeadSha,
          newHeadSha: prev.newHeadSha,
          attempts: prev.attempts,
          lastAttemptAtMs: prev.lastAttemptAtMs,
          firstWaitingAtMs,
          status: "waiting-ci",
          phase: "waiting-ci",
          detail,
          ciExpired: isCiExpired,
        });
        continue;
      }

      if ((prev?.attempts ?? 0) >= maxAttempts) {
        const attempts = prev?.attempts ?? maxAttempts;
        const detail = `PR #${pr.number} atingiu o limite de tentativas de actualização (${attempts}/${maxAttempts}) — precisa de mão`;
        recordPrWaitState({
          prNumber: pr.number,
          headSha,
          targetSha,
          baseHeadSha: headSha,
          newHeadSha: null,
          attempts,
          lastAttemptAtMs: prev?.lastAttemptAtMs ?? nowMs,
          firstWaitingAtMs,
          status: "attempts-exhausted",
          phase: "attempts-exhausted",
          detail,
        });
        updateAlerts.push({
          kind: "attempts-exhausted",
          prNumber: pr.number,
          headSha,
          dedupeKey: `release-train-pr-attempts:${projectId}:pr-${pr.number}:${headSha}`,
          title: `PR #${pr.number} atingiu o limite de tentativas de actualização`,
          summary: detail,
          commentDetail: detail,
          commentOnPr: true,
          notifyIntegrator: true,
        });
        continue;
      }

      if (lots.length > 0) {
        const detail = `PR #${pr.number} atrasado — aguarda fusão do PR em curso`;
        if (prev) nextUpdateByPr.set(pr.number, prev);
        waitingOutdated.push({
          prNumber: pr.number,
          lotId: `pr-${pr.number}`,
          headSha,
          phase: "outdated",
          firstWaitingAtMs,
          detail,
        });
        continue;
      }

      if (activeUpdates < maxConcurrent && deps.updatePrBranch) {
        let updateRes: PrBranchUpdateResult;
        try {
          updateRes = await deps.updatePrBranch({
            repo,
            prNumber: pr.number,
            headSha,
            targetBranch: config.targetBranch,
            signal: deps.signal,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          updateRes = {
            ok: false,
            conflict: isUpdateBranchConflictError(msg),
            error: msg,
          };
        }
        const attempts = (prev?.attempts ?? 0) + 1;
        if (updateRes.ok) {
          activeUpdates += 1;
          const detail = `à espera do ${prSource.requiredStatus} no PR #${pr.number} depois de actualizar o ramo`;
          recordPrWaitState({
            prNumber: pr.number,
            headSha: updateRes.newHeadSha ?? headSha,
            targetSha,
            baseHeadSha: headSha,
            newHeadSha: updateRes.newHeadSha ?? null,
            attempts,
            lastAttemptAtMs: nowMs,
            firstWaitingAtMs,
            status: "waiting-ci",
            phase: "waiting-ci",
            detail,
          });
        } else if (updateRes.conflict) {
          const detail = `PR #${pr.number} em conflito com a ${config.targetBranch} — precisa de mão`;
          const safeErr = sanitizeShortUpdateError(updateRes.error);
          recordPrWaitState({
            prNumber: pr.number,
            headSha,
            targetSha,
            baseHeadSha: headSha,
            newHeadSha: null,
            attempts,
            lastAttemptAtMs: nowMs,
            firstWaitingAtMs,
            status: "conflict",
            phase: "conflict",
            detail,
          });
          updateAlerts.push({
            kind: "conflict",
            prNumber: pr.number,
            headSha,
            dedupeKey: `release-train-pr-conflict:${projectId}:pr-${pr.number}:${headSha}`,
            title: `PR #${pr.number} em conflito com a ${config.targetBranch}`,
            summary: `${detail} (${safeErr})`,
            commentDetail: detail,
            commentOnPr: true,
            notifyIntegrator: true,
          });
        } else if (attempts >= maxAttempts) {
          const detail = `PR #${pr.number} atingiu o limite de tentativas de actualização (${attempts}/${maxAttempts}) — precisa de mão`;
          const safeErr = sanitizeShortUpdateError(updateRes.error);
          recordPrWaitState({
            prNumber: pr.number,
            headSha,
            targetSha,
            baseHeadSha: headSha,
            newHeadSha: null,
            attempts,
            lastAttemptAtMs: nowMs,
            firstWaitingAtMs,
            status: "attempts-exhausted",
            phase: "attempts-exhausted",
            detail,
          });
          updateAlerts.push({
            kind: "attempts-exhausted",
            prNumber: pr.number,
            headSha,
            dedupeKey: `release-train-pr-attempts:${projectId}:pr-${pr.number}:${headSha}`,
            title: `PR #${pr.number} atingiu o limite de tentativas de actualização`,
            summary: `${detail} (${safeErr})`,
            commentDetail: detail,
            commentOnPr: true,
            notifyIntegrator: true,
          });
        } else {
          const safeErr = sanitizeShortUpdateError(updateRes.error);
          const detail = `PR #${pr.number} à espera de nova tentativa de actualização (${attempts}/${maxAttempts}): ${safeErr}`;
          recordPrWaitState({
            prNumber: pr.number,
            headSha,
            targetSha,
            baseHeadSha: headSha,
            newHeadSha: null,
            attempts,
            lastAttemptAtMs: nowMs,
            firstWaitingAtMs,
            status: "error",
            phase: "outdated",
            detail,
          });
        }
        continue;
      }

      const detail = `PR #${pr.number} atrasado — aguarda vez de actualização`;
      if (prev) nextUpdateByPr.set(pr.number, prev);
      waitingOutdated.push({
        prNumber: pr.number,
        lotId: `pr-${pr.number}`,
        headSha,
        phase: "outdated",
        firstWaitingAtMs,
        detail,
      });
    }
  }

  // Any pending PR lot that disappeared from the open+labeled set is stale,
  // but only when the scan covered all pages (scanComplete === true).
  if (scanComplete) {
    for (const [prNumber, pending] of pendingByPrNumber.entries()) {
      if (!seenPendingPrNumbers.has(prNumber)) {
        stalePendingLotIds.add(pending.id);
      }
    }
  }

  return {
    lots,
    evictions,
    waitingOutdated,
    prUpdateStates: [...nextUpdateByPr.values()],
    updateAlerts,
    supersedesLotIds,
    stalePendingLotIds: [...stalePendingLotIds],
    scannedPrCount: openPrs.length,
    scanComplete,
  };
}
