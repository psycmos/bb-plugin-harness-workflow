import { createHash, randomUUID } from "node:crypto";
import type { GitRunner } from "./git-ops";
import type { IngestLotInput } from "./queue";
import type {
  PrAuthorAssociation,
  ReleaseTrainPrSourceConfig,
  ReleaseTrainRepoConfig,
} from "./schema";
import { classifyLotRisk, matchesGlob } from "./window";

export const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;

const HEX40_RE = /^[0-9a-f]{40}$/i;
const PR_LOT_ID_RE = /^pr-(\d+)$/;

export interface PrStatusCheck {
  name: string;
  state: string;
  conclusion?: string | null;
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
  statusRollupHeadOid?: string | null;
  statusRollupState?: string | null;
  statusChecks?: readonly PrStatusCheck[];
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
  deps: CollectPrLotsDeps;
}

export interface WaitingOutdatedPr {
  prNumber: number;
  lotId: string;
  headSha: string;
  detail: string;
}

export interface CollectPrLotsResult {
  lots: CollectedPrLotInput[];
  evictions: PrEvictionAction[];
  waitingOutdated: WaitingOutdatedPr[];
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
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                    }
                    ... on StatusContext {
                      context
                      state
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

export type RequiredStatusClassification = "green" | "pending" | "failed";

export function classifyRequiredStatusOnHead(
  pr: OpenPullRequest,
  requiredStatus: string,
): RequiredStatusClassification {
  if (!HEX40_RE.test(pr.headRefOid)) return "failed";
  if (!pr.statusRollupHeadOid || !HEX40_RE.test(pr.statusRollupHeadOid)) return "failed";
  if (pr.statusRollupHeadOid.toLowerCase() !== pr.headRefOid.toLowerCase()) {
    return "failed";
  }
  const checks = pr.statusChecks ?? [];
  if (checks.length === 0) return "failed";

  let hasPending = false;
  for (const check of checks) {
    if (check.name !== requiredStatus) continue;
    const state = check.state.trim().toUpperCase();
    const rawConclusion = typeof check.conclusion === "string" ? check.conclusion.trim() : "";
    const conclusion = rawConclusion.length > 0 ? rawConclusion.toUpperCase() : null;
    if (conclusion !== null) {
      if (state === "COMPLETED" && conclusion === "SUCCESS") {
        return "green";
      }
      continue;
    }
    if (state === "SUCCESS") {
      return "green";
    }
    if (PENDING_CHECK_STATES.has(state)) {
      hasPending = true;
    }
  }

  return hasPending ? "pending" : "failed";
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
  const supersedesLotIds: string[] = [];
  const stalePendingLotIds = new Set<string>();
  const seenPendingPrNumbers = new Set<number>();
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

  for (const pr of openPrs) {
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
      evictions.push(makeEviction(pr, "merge-conflict", `PR #${pr.number} has merge conflicts`, prSource));
      continue;
    }

    // 4. Exact-head required status check
    const requiredStatusState = classifyRequiredStatusOnHead(pr, prSource.requiredStatus);
    if (requiredStatusState === "pending") {
      markStaleIfPending(pr.number);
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
          waitingOutdated.push({
            prNumber: pr.number,
            lotId: `pr-${pr.number}`,
            headSha,
            detail: `PR #${pr.number} à espera de actualização com ${config.targetBranch} (${targetSha.slice(0, 12)})`,
          });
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
    supersedesLotIds,
    stalePendingLotIds: [...stalePendingLotIds],
    scannedPrCount: openPrs.length,
    scanComplete,
  };
}
