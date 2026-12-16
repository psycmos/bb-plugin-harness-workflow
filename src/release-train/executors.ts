import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { planNextBisectionStep, type BisectHistory, type BisectLot } from "./bisect";
import {
  composeTrainInObjectStore,
  defaultGitRunner,
  syncLocalCheckoutFfOnly,
  updateTrainBranchRef,
  type GitRunner,
  type IncludedTrainLot,
  type SyncLocalCheckoutResult,
  type TrainLotInput,
} from "./git-ops";
import {
  CommandSpecSchema,
  DeliveryExecutorSchema,
  isSafeCommandArg,
  isSafeProgramName,
  type DeliveryExecutor,
  type ReleaseTrainRepoConfig,
} from "./schema";

export interface ExecFileOptions {
  cwd?: string;
  timeoutMs?: number;
  compositeSha?: string;
  includedLotIds?: readonly string[];
}

export interface ExecFileResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string;
}

export interface VerifyFailureClassification {
  failureKind: "external" | "internal";
  failingFiles: string[];
}

export interface TrainManifestPayload {
  version: 1;
  trainId: string;
  projectId: string;
  repo: string;
  targetBranch: string;
  remote: string;
  baseSha: string;
  integrationStrategy: ReleaseTrainRepoConfig["integrationStrategy"];
  lots: ReadonlyArray<{
    id: string;
    taskKey: string;
    baseSha: string;
    headSha: string;
    bundleDigest: string;
    ownedPaths: readonly string[];
  }>;
  createdAt: string;
}

export interface SpawnThreadInput {
  projectId: string;
  repo: string;
  trainId: string;
  manifestPath: string;
  manifest: TrainManifestPayload;
  modelOverride: string | null;
}

export interface SpawnThreadResult {
  ok: boolean;
  threadId?: string;
  error?: string;
}

export interface SendCrewInput {
  crew: string;
  memberAddress: string;
  projectId: string;
  manifestPath: string;
  trainId: string;
}

export interface SendCrewResult {
  ok: boolean;
  messageId?: string;
  error?: string;
}

export interface RunGraphInput {
  graphId: string;
  projectId: string;
  eventKey: string;
  manifestPath: string;
}

export interface RunGraphResult {
  ok: boolean;
  runId?: string;
  error?: string;
}

export interface EnsurePullRequestInput {
  repo: string;
  remote: string;
  baseBranch: string;
  headBranch: string;
  trainId: string;
  strategy: "streaming-train-pr" | "streaming-train-burst-prs";
  lotIds: readonly string[];
  title: string;
  body: string;
  mergeMethod?: "merge";
}

export interface EnsurePullRequestResult {
  ok: boolean;
  prNumber?: number;
  prUrl?: string;
  merged?: boolean;
  mergeCommitSha?: string;
  error?: string;
}

export interface PullRequestDeliveryRef {
  headBranch: string;
  lotIds: string[];
  prNumber?: number;
  prUrl?: string;
  merged: boolean;
  mergeCommitSha?: string;
}

export interface ExecutorDeps {
  execFile?: (
    program: string,
    args: readonly string[],
    options?: ExecFileOptions,
  ) => Promise<ExecFileResult> | ExecFileResult;
  gitRunner?: GitRunner;
  spawnThread?: (input: SpawnThreadInput) => Promise<SpawnThreadResult> | SpawnThreadResult;
  sendCrew?: (input: SendCrewInput) => Promise<SendCrewResult> | SendCrewResult;
  runGraph?: (input: RunGraphInput) => Promise<RunGraphResult> | RunGraphResult;
  ensurePullRequest?: (
    input: EnsurePullRequestInput,
  ) => Promise<EnsurePullRequestResult> | EnsurePullRequestResult;
  nowMs?: () => number;
  classifyVerifyFailure?: (
    result: ExecFileResult,
    activeLots: readonly TrainLotInput[],
  ) => VerifyFailureClassification;
}

export interface ExecuteTrainDeliveryParams {
  projectId: string;
  repo: string;
  baseSha: string;
  trainId: string;
  lots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  manifestPath?: string;
  deps?: ExecutorDeps;
  assertLockHeld?: () => void;
}

export type TrainDeliveryStatus =
  | "delivered"
  | "pending-pr"
  | "dispatched"
  | "parked-external"
  | "parked-flaky-or-budget"
  | "conflict"
  | "no-op"
  | "failed";

export interface TrainDeliveryResult {
  status: TrainDeliveryStatus;
  executorKind: DeliveryExecutor["kind"];
  trainId: string;
  includedLotIds: string[];
  evictedLotIds: string[];
  deferredLotIds: string[];
  mainConflictLotIds: string[];
  compositeSha: string | null;
  compositeTree: string | null;
  trainRef: string | null;
  localSync: SyncLocalCheckoutResult | null;
  verifyAttempts: number;
  bisectionSteps: number;
  durationMs: number;
  pullRequests?: PullRequestDeliveryRef[];
  externalRef?: string;
  error?: string;
}

const EXTERNAL_FAILURE_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|network error|rate limit|too many requests|service unavailable|bad gateway|gateway timeout|HTTP\s*50[234])\b/i;

const NON_FAST_FORWARD_RE =
  /(?:non-fast-forward|fetch first|\[rejected\]|failed to push some refs)/i;

export function isUntrustedTrainLot(lot: TrainLotInput): boolean {
  const candidate = lot as TrainLotInput & {
    trusted?: unknown;
    attestation?: { trusted?: unknown } | null;
    source?: { kind?: unknown } | null;
  };
  if (candidate.trusted === false) return true;
  if (candidate.attestation && candidate.attestation.trusted === false) return true;
  if (candidate.source?.kind === "github-pr" && candidate.attestation?.trusted !== true) return true;
  return false;
}

export function checkUntrustedLotsWithoutVerify(params: {
  repo: string;
  baseSha: string;
  lots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
}): { blocked: boolean; reason: string | null } {
  if (params.lots.length === 0 || params.config.verifyCommand !== null) {
    return { blocked: false, reason: null };
  }
  const hasUntrusted = params.lots.some(isUntrustedTrainLot);
  if (!hasUntrusted) {
    return { blocked: false, reason: null };
  }
  if (
    params.config.prSource.enabled &&
    params.config.prSource.skipVerifyIfUpToDate &&
    params.lots.length === 1
  ) {
    const singleLot = params.lots[0];
    if (singleLot) {
      const ancestorCheck = params.gitRunner(params.repo, [
        "merge-base",
        "--is-ancestor",
        params.baseSha,
        singleLot.headSha,
      ]);
      if (ancestorCheck.status === 0) {
        return { blocked: false, reason: null };
      }
    }
  }
  return { blocked: true, reason: "untrusted-lot-without-verify-command" };
}

export function defaultExecFile(
  program: string,
  args: readonly string[],
  options?: ExecFileOptions,
): ExecFileResult {
  if (!isSafeProgramName(program)) {
    return {
      status: 126,
      stdout: "",
      stderr: `Unsafe program rejected: ${program}`,
      errorCode: "UNSAFE_PROGRAM",
    };
  }
  for (const arg of args) {
    if (!isSafeCommandArg(arg)) {
      return {
        status: 126,
        stdout: "",
        stderr: "Unsafe command argument rejected",
        errorCode: "UNSAFE_ARG",
      };
    }
  }
  try {
    const stdout = execFileSync(program, [...args], {
      cwd: options?.cwd,
      timeout: options?.timeoutMs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      shell: false,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as {
      status?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      code?: unknown;
      signal?: unknown;
      killed?: unknown;
      message?: string;
    };
    const errorCode = typeof err.code === "string" ? err.code : undefined;
    const timedOut = errorCode === "ETIMEDOUT" || Boolean(err.killed && err.signal === "SIGTERM");
    return {
      status: typeof err.status === "number" ? err.status : 1,
      stdout:
        typeof err.stdout === "string"
          ? err.stdout
          : Buffer.isBuffer(err.stdout)
            ? err.stdout.toString("utf8")
            : "",
      stderr:
        typeof err.stderr === "string"
          ? err.stderr
          : Buffer.isBuffer(err.stderr)
            ? err.stderr.toString("utf8")
            : err.message ?? "command failed",
      timedOut,
      errorCode,
    };
  }
}

export function defaultClassifyVerifyFailure(
  result: ExecFileResult,
  activeLots: readonly TrainLotInput[],
): VerifyFailureClassification {
  const combined = `${result.stdout}\n${result.stderr}`;
  if (
    result.timedOut ||
    result.errorCode === "WORKTREE_MOUNT_FAILED" ||
    result.errorCode === "ETIMEDOUT" ||
    result.errorCode === "ECONNREFUSED" ||
    result.errorCode === "ENOTFOUND" ||
    EXTERNAL_FAILURE_RE.test(combined)
  ) {
    return { failureKind: "external", failingFiles: [] };
  }

  const failingFiles: string[] = [];
  const seen = new Set<string>();
  for (const lot of activeLots) {
    for (const owned of lot.ownedPaths) {
      if (owned.includes("*") || owned.includes("?")) continue;
      if (combined.includes(owned) && !seen.has(owned)) {
        seen.add(owned);
        failingFiles.push(owned);
      }
    }
  }
  return { failureKind: "internal", failingFiles };
}

export function buildGraphFlowEventKey(repo: string, lots: readonly TrainLotInput[]): string {
  const repoHash = createHash("sha256").update(repo, "utf8").digest("hex").slice(0, 16);
  const sortedDigests = [...lots]
    .map((lot) => lot.bundleDigest || `${lot.id}:${lot.headSha}`)
    .sort()
    .join(",");
  const digestsHash = createHash("sha256").update(sortedDigests, "utf8").digest("hex").slice(0, 16);
  return `train:${repoHash}:${digestsHash}`;
}

function buildManifestPayload(params: ExecuteTrainDeliveryParams, nowMs: number): TrainManifestPayload {
  return {
    version: 1,
    trainId: params.trainId,
    projectId: params.projectId,
    repo: params.repo,
    targetBranch: params.config.targetBranch,
    remote: params.config.remote,
    baseSha: params.baseSha,
    integrationStrategy: params.config.integrationStrategy,
    lots: params.lots.map((lot) => ({
      id: lot.id,
      taskKey: lot.taskKey,
      baseSha: lot.baseSha,
      headSha: lot.headSha,
      bundleDigest: lot.bundleDigest,
      ownedPaths: [...lot.ownedPaths],
    })),
    createdAt: new Date(nowMs).toISOString(),
  };
}

function ensureManifestFile(
  manifest: TrainManifestPayload,
  requestedPath?: string,
): { manifestPath: string; cleanupDir: string | null } {
  if (requestedPath) {
    mkdirSync(dirname(requestedPath), { recursive: true });
    writeFileSync(requestedPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return { manifestPath: requestedPath, cleanupDir: null };
  }
  const dir = mkdtempSync(join(tmpdir(), "rt-manifest-"));
  const manifestPath = join(dir, `${manifest.trainId}.json`);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifestPath, cleanupDir: dir };
}

function toBisectLots(lots: readonly TrainLotInput[]): BisectLot[] {
  return lots.map((lot) => ({ id: lot.id, ownedPaths: [...lot.ownedPaths] }));
}

function resolveRefSha(repo: string, ref: string, gitRunner: GitRunner): string | null {
  const res = gitRunner(repo, ["rev-parse", "--verify", "--quiet", ref]);
  const trimmed = res.stdout.trim();
  if (res.status === 0 && /^[0-9a-f]{40}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return null;
}

async function runVerifyOnComposite(params: {
  repo: string;
  compositeSha: string;
  includedLots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
  execFile: NonNullable<ExecutorDeps["execFile"]>;
}): Promise<ExecFileResult> {
  const cmd = CommandSpecSchema.parse(params.config.verifyCommand);
  let verifyDir: string | null = null;
  let worktreeAdded = false;
  try {
    verifyDir = mkdtempSync(join(tmpdir(), "rt-verify-"));
    const addRes = params.gitRunner(params.repo, [
      "worktree",
      "add",
      "--detach",
      verifyDir,
      params.compositeSha,
    ]);
    if (addRes.status !== 0) {
      const detail = addRes.stderr.trim() || addRes.stdout.trim() || `exit ${addRes.status}`;
      return {
        status: addRes.status || 1,
        stdout: "",
        stderr: `Failed to mount verification worktree for ${params.compositeSha}: ${detail}`,
        errorCode: "WORKTREE_MOUNT_FAILED",
      };
    }
    worktreeAdded = true;
    return await params.execFile(cmd.program, cmd.args, {
      cwd: verifyDir,
      timeoutMs: cmd.timeoutMs,
      compositeSha: params.compositeSha,
      includedLotIds: params.includedLots.map((lot) => lot.id),
    });
  } finally {
    if (worktreeAdded && verifyDir) {
      params.gitRunner(params.repo, ["worktree", "remove", "--force", verifyDir]);
    }
    if (verifyDir) {
      rmSync(verifyDir, { recursive: true, force: true });
    }
  }
}

async function defaultEnsurePullRequest(
  input: EnsurePullRequestInput,
  execFile: NonNullable<ExecutorDeps["execFile"]>,
): Promise<EnsurePullRequestResult> {
  const listRes = await execFile(
    "gh",
    [
      "pr",
      "list",
      "--head",
      input.headBranch,
      "--base",
      input.baseBranch,
      "--state",
      "all",
      "--json",
      "number,url,state,mergeCommit",
      "--limit",
      "5",
    ],
    { cwd: input.repo, timeoutMs: 30_000 },
  );

  if (listRes.status === 0) {
    try {
      const items = JSON.parse(listRes.stdout || "[]") as Array<{
        number?: number;
        url?: string;
        state?: string;
        mergeCommit?: { oid?: string } | null;
      }>;
      const openPr = items.find((item) => item.state === "OPEN" && typeof item.number === "number");
      if (openPr && typeof openPr.number === "number") {
        const editRes = await execFile(
          "gh",
          [
            "pr",
            "edit",
            String(openPr.number),
            "--title",
            input.title,
            "--body",
            input.body,
          ],
          { cwd: input.repo, timeoutMs: 30_000 },
        );
        if (editRes.status !== 0) {
          return {
            ok: false,
            prNumber: openPr.number,
            prUrl: openPr.url,
            error: `gh pr edit failed: ${editRes.stderr.trim() || editRes.stdout.trim()}`,
          };
        }
        return {
          ok: true,
          prNumber: openPr.number,
          prUrl: openPr.url,
          merged: false,
        };
      }
      const mergedPr = items.find((item) => item.state === "MERGED");
      if (mergedPr) {
        return {
          ok: true,
          prNumber: mergedPr.number,
          prUrl: mergedPr.url,
          merged: true,
          mergeCommitSha: mergedPr.mergeCommit?.oid,
        };
      }
    } catch {
      // Fall through to PR creation if JSON output could not be parsed.
    }
  }

  const createRes = await execFile(
    "gh",
    [
      "pr",
      "create",
      "--base",
      input.baseBranch,
      "--head",
      input.headBranch,
      "--title",
      input.title,
      "--body",
      input.body,
    ],
    { cwd: input.repo, timeoutMs: 30_000 },
  );

  if (createRes.status !== 0) {
    return {
      ok: false,
      error: `gh pr create failed: ${createRes.stderr.trim() || createRes.stdout.trim() || `exit ${createRes.status}`}`,
    };
  }

  const prUrl = createRes.stdout.trim() || undefined;
  const numMatch = prUrl?.match(/\/pull\/(\d+)/);
  return {
    ok: true,
    prNumber: numMatch ? Number(numMatch[1]) : undefined,
    prUrl,
    merged: false,
  };
}

async function promoteComposite(params: {
  repo: string;
  baseSha: string;
  compositeSha: string;
  trainId: string;
  trainRef: string;
  includedLots: readonly IncludedTrainLot[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
  ensurePullRequest: (input: EnsurePullRequestInput) => Promise<EnsurePullRequestResult> | EnsurePullRequestResult;
}): Promise<{
  ok: boolean;
  deliveryStatus?: "delivered" | "pending-pr";
  pullRequests?: PullRequestDeliveryRef[];
  nonFastForward?: boolean;
  error?: string;
}> {
  const { repo, baseSha, compositeSha, trainId, trainRef, includedLots, config, gitRunner, ensurePullRequest } = params;
  const strategy = config.integrationStrategy;

  if (strategy === "local-merge-push") {
    const pushRes = gitRunner(repo, [
      "push",
      config.remote,
      `${compositeSha}:refs/heads/${config.targetBranch}`,
    ]);
    if (pushRes.status !== 0) {
      const detail = pushRes.stderr.trim() || pushRes.stdout.trim();
      return {
        ok: false,
        nonFastForward: NON_FAST_FORWARD_RE.test(detail),
        error: `git push failed: ${detail}`,
      };
    }
    return { ok: true, deliveryStatus: "delivered" };
  }

  if (strategy === "direct-main") {
    const remoteCheck = gitRunner(repo, ["remote", "get-url", config.remote]);
    if (remoteCheck.status === 0) {
      const pushRes = gitRunner(repo, [
        "push",
        config.remote,
        `${compositeSha}:refs/heads/${config.targetBranch}`,
      ]);
      if (pushRes.status !== 0) {
        const detail = pushRes.stderr.trim() || pushRes.stdout.trim();
        return {
          ok: false,
          nonFastForward: NON_FAST_FORWARD_RE.test(detail),
          error: `git push failed: ${detail}`,
        };
      }
      return { ok: true, deliveryStatus: "delivered" };
    }

    // Pure local repository without remote: advance targetBranch safely without force.
    const headRef = gitRunner(repo, ["symbolic-ref", "-q", "HEAD"]);
    if (headRef.status === 0 && headRef.stdout.trim() === `refs/heads/${config.targetBranch}`) {
      const ffRes = gitRunner(repo, ["merge", "--ff-only", compositeSha]);
      if (ffRes.status !== 0) {
        return { ok: false, error: `git merge --ff-only failed: ${ffRes.stderr.trim()}` };
      }
      return { ok: true, deliveryStatus: "delivered" };
    }

    const refRes = gitRunner(repo, [
      "update-ref",
      `refs/heads/${config.targetBranch}`,
      compositeSha,
      baseSha,
    ]);
    if (refRes.status !== 0) {
      return { ok: false, error: `git update-ref failed: ${refRes.stderr.trim()}` };
    }
    return { ok: true, deliveryStatus: "delivered" };
  }

  if (strategy === "streaming-train-burst-prs") {
    const pullRequests: PullRequestDeliveryRef[] = [];
    for (const lot of includedLots) {
      const headBranch = `train/${trainId}/${lot.id}`;
      const lotRef = `refs/heads/${headBranch}`;
      const pushLotRes = gitRunner(repo, ["push", config.remote, `${lot.headSha}:${lotRef}`]);
      if (pushLotRes.status !== 0) {
        return {
          ok: false,
          error: `git push ${lotRef} failed: ${pushLotRes.stderr.trim() || pushLotRes.stdout.trim()}`,
        };
      }
      const prRes = await ensurePullRequest({
        repo,
        remote: config.remote,
        baseBranch: config.targetBranch,
        headBranch,
        trainId,
        strategy,
        lotIds: [lot.id],
        title: `Release train ${trainId}: ${lot.taskKey} (${lot.id})`,
        body: `Automated release train PR for lot ${lot.id} (${lot.taskKey}) targeting ${config.targetBranch}.`,
      });
      if (!prRes.ok) {
        return {
          ok: false,
          error: prRes.error ?? `Failed to ensure PR for ${headBranch}`,
        };
      }
      pullRequests.push({
        headBranch,
        lotIds: [lot.id],
        prNumber: prRes.prNumber,
        prUrl: prRes.prUrl,
        merged: Boolean(prRes.merged),
        mergeCommitSha: prRes.mergeCommitSha,
      });
    }
    const allMerged = pullRequests.length > 0 && pullRequests.every((pr) => pr.merged);
    return {
      ok: true,
      deliveryStatus: allMerged ? "delivered" : "pending-pr",
      pullRequests,
    };
  }

  // streaming-train-pr: push the composite train ref and idempotently create/update a single PR.
  // Always requires merge-commit semantics (never --squash) so constituent PR headShas are preserved.
  const pushTrainRes = gitRunner(repo, ["push", config.remote, `${trainRef}:${trainRef}`]);
  if (pushTrainRes.status !== 0) {
    return {
      ok: false,
      error: `git push ${trainRef} failed: ${pushTrainRes.stderr.trim() || pushTrainRes.stdout.trim()}`,
    };
  }
  const headBranch = trainRef.replace(/^refs\/heads\//, "");
  const lotIds = includedLots.map((lot) => lot.id);
  const prRes = await ensurePullRequest({
    repo,
    remote: config.remote,
    baseBranch: config.targetBranch,
    headBranch,
    trainId,
    strategy: "streaming-train-pr",
    lotIds,
    title: `Release train ${trainId} (${lotIds.length} lots)`,
    body: `Automated release train PR for ${trainId} targeting ${config.targetBranch} (merge-commit required; do not squash).\n\nLots: ${includedLots.map((lot) => `${lot.taskKey} (${lot.id})`).join(", ")}`,
    mergeMethod: "merge",
  });
  if (!prRes.ok) {
    return {
      ok: false,
      error: prRes.error ?? `Failed to ensure PR for ${headBranch}`,
    };
  }
  const prRef: PullRequestDeliveryRef = {
    headBranch,
    lotIds,
    prNumber: prRes.prNumber,
    prUrl: prRes.prUrl,
    merged: Boolean(prRes.merged),
    mergeCommitSha: prRes.mergeCommitSha,
  };
  return {
    ok: true,
    deliveryStatus: prRef.merged ? "delivered" : "pending-pr",
    pullRequests: [prRef],
  };
}

async function executeDeterministicGit(
  params: ExecuteTrainDeliveryParams,
  deps: Required<Pick<ExecutorDeps, "execFile" | "gitRunner" | "nowMs" | "classifyVerifyFailure" | "ensurePullRequest">>,
): Promise<TrainDeliveryResult> {
  const startedAt = deps.nowMs();
  const { repo, baseSha, trainId, config } = params;
  const trainRef = `refs/heads/train/${trainId}`;

  if (params.lots.length === 0) {
    return {
      status: "no-op",
      executorKind: "deterministic-git",
      trainId,
      includedLotIds: [],
      evictedLotIds: [],
      deferredLotIds: [],
      mainConflictLotIds: [],
      compositeSha: null,
      compositeTree: null,
      trainRef: null,
      localSync: null,
      verifyAttempts: 0,
      bisectionSteps: 0,
      durationMs: Math.max(0, deps.nowMs() - startedAt),
    };
  }

  const composed = composeTrainInObjectStore({
    repo,
    baseSha,
    lots: params.lots,
    trainId,
    gitRunner: deps.gitRunner,
  });

  const deferredLotIds = composed.deferredConflicts.map((c) => c.lot.id);
  const mainConflictLotIds = composed.mainConflicts.map((c) => c.lot.id);

  if (composed.includedLots.length === 0) {
    return {
      status: "conflict",
      executorKind: "deterministic-git",
      trainId,
      includedLotIds: [],
      evictedLotIds: [],
      deferredLotIds,
      mainConflictLotIds,
      compositeSha: null,
      compositeTree: null,
      trainRef: null,
      localSync: null,
      verifyAttempts: 0,
      bisectionSteps: 0,
      durationMs: Math.max(0, deps.nowMs() - startedAt),
      error: "All candidate lots conflicted during object-store composition",
    };
  }

  let activeLots: IncludedTrainLot[] = [...composed.includedLots];
  let compositeSha = composed.compositeSha;
  let compositeTree = composed.compositeTree;
  const evictedLotIds: string[] = [];
  let verifyAttempts = 0;
  let bisectionSteps = 0;

  const existingTrainSha = resolveRefSha(repo, trainRef, deps.gitRunner);
  const initialRefUpdate = updateTrainBranchRef({
    repo,
    trainRef,
    expectedOldSha: existingTrainSha,
    newSha: compositeSha,
    gitRunner: deps.gitRunner,
  });
  if (!initialRefUpdate.updated) {
    return {
      status: "failed",
      executorKind: "deterministic-git",
      trainId,
      includedLotIds: [],
      evictedLotIds,
      deferredLotIds,
      mainConflictLotIds,
      compositeSha,
      compositeTree,
      trainRef,
      localSync: null,
      verifyAttempts,
      bisectionSteps,
      durationMs: Math.max(0, deps.nowMs() - startedAt),
      error: `Failed to update ${trainRef}: ${initialRefUpdate.reason ?? initialRefUpdate.stderr}`,
    };
  }

  if (config.verifyCommand) {
    verifyAttempts += 1;
    const initialVerify = await runVerifyOnComposite({
      repo,
      compositeSha,
      includedLots: activeLots,
      config,
      gitRunner: deps.gitRunner,
      execFile: deps.execFile,
    });

    if (initialVerify.status !== 0) {
      let classification =
        initialVerify.errorCode === "WORKTREE_MOUNT_FAILED"
          ? { failureKind: "external" as const, failingFiles: [] }
          : deps.classifyVerifyFailure(initialVerify, activeLots);
      if (classification.failureKind === "external") {
        // Confirm via bisection planner that external failures never bisect.
        planNextBisectionStep({
          activeLots: toBisectLots(activeLots),
          failureKind: "external",
          failingFiles: [],
          history: { attempts: verifyAttempts, depth: 0, triedSuspects: [] },
          policy: config.bisection,
        });
        return {
          status: "parked-external",
          executorKind: "deterministic-git",
          trainId,
          includedLotIds: [],
          evictedLotIds: [],
          deferredLotIds,
          mainConflictLotIds,
          compositeSha,
          compositeTree,
          trainRef,
          localSync: null,
          verifyAttempts,
          bisectionSteps: 0,
          durationMs: Math.max(0, deps.nowMs() - startedAt),
          error: initialVerify.stderr.trim() || initialVerify.stdout.trim() || "External verification failure",
        };
      }

      if (!config.bisection.enabled) {
        return {
          status: "failed",
          executorKind: "deterministic-git",
          trainId,
          includedLotIds: [],
          evictedLotIds: [],
          deferredLotIds,
          mainConflictLotIds,
          compositeSha,
          compositeTree,
          trainRef,
          localSync: null,
          verifyAttempts,
          bisectionSteps: 0,
          durationMs: Math.max(0, deps.nowMs() - startedAt),
          error: initialVerify.stderr.trim() || initialVerify.stdout.trim() || "Verification failed",
        };
      }

      const promotedLots: TrainLotInput[] = [];
      let workingLots: TrainLotInput[] = [...activeLots];
      const history: BisectHistory = {
        attempts: verifyAttempts,
        depth: 0,
        triedSuspects: [],
      };
      let resolvedGreen = false;

      while (!resolvedGreen) {
        const step = planNextBisectionStep({
          activeLots: toBisectLots(workingLots),
          failureKind: classification.failureKind,
          failingFiles: classification.failingFiles,
          history,
          policy: config.bisection,
        });

        if (step.action === "park-external") {
          return {
            status: "parked-external",
            executorKind: "deterministic-git",
            trainId,
            includedLotIds: [],
            evictedLotIds,
            deferredLotIds,
            mainConflictLotIds,
            compositeSha,
            compositeTree,
            trainRef,
            localSync: null,
            verifyAttempts,
            bisectionSteps,
            durationMs: Math.max(0, deps.nowMs() - startedAt),
            error: "External verification failure during bisection",
          };
        }

        if (step.action === "park-flaky-or-budget") {
          return {
            status: "parked-flaky-or-budget",
            executorKind: "deterministic-git",
            trainId,
            includedLotIds: [],
            evictedLotIds,
            deferredLotIds,
            mainConflictLotIds,
            compositeSha,
            compositeTree,
            trainRef,
            localSync: null,
            verifyAttempts,
            bisectionSteps,
            durationMs: Math.max(0, deps.nowMs() - startedAt),
            error: `Bisection stopped: ${step.reason}`,
          };
        }

        if (step.action === "evict-culprit") {
          bisectionSteps += 1;
          evictedLotIds.push(step.culpritLotId);
          workingLots = workingLots.filter((lot) => lot.id !== step.culpritLotId);
          const candidateGood = [...promotedLots, ...workingLots];
          if (candidateGood.length === 0) {
            return {
              status: "failed",
              executorKind: "deterministic-git",
              trainId,
              includedLotIds: [],
              evictedLotIds,
              deferredLotIds,
              mainConflictLotIds,
              compositeSha,
              compositeTree,
              trainRef,
              localSync: null,
              verifyAttempts,
              bisectionSteps,
              durationMs: Math.max(0, deps.nowMs() - startedAt),
              error: "All lots evicted during bisection",
            };
          }

          const recomposed = composeTrainInObjectStore({
            repo,
            baseSha,
            lots: candidateGood,
            trainId,
            gitRunner: deps.gitRunner,
          });
          verifyAttempts += 1;
          history.attempts = verifyAttempts;
          const recheck = await runVerifyOnComposite({
            repo,
            compositeSha: recomposed.compositeSha,
            includedLots: recomposed.includedLots,
            config,
            gitRunner: deps.gitRunner,
            execFile: deps.execFile,
          });
          if (recheck.status === 0) {
            activeLots = recomposed.includedLots;
            compositeSha = recomposed.compositeSha;
            compositeTree = recomposed.compositeTree;
            resolvedGreen = true;
            break;
          }
          classification =
            recheck.errorCode === "WORKTREE_MOUNT_FAILED"
              ? { failureKind: "external", failingFiles: [] }
              : deps.classifyVerifyFailure(recheck, recomposed.includedLots);
          if (classification.failureKind === "external") {
            return {
              status: "parked-external",
              executorKind: "deterministic-git",
              trainId,
              includedLotIds: [],
              evictedLotIds,
              deferredLotIds,
              mainConflictLotIds,
              compositeSha,
              compositeTree,
              trainRef,
              localSync: null,
              verifyAttempts,
              bisectionSteps,
              durationMs: Math.max(0, deps.nowMs() - startedAt),
              error: "External failure while verifying recomposed lots",
            };
          }
          workingLots = [...recomposed.includedLots];
          promotedLots.length = 0;
          history.depth += 1;
          history.leftPassed = false;
          continue;
        }

        if (step.action === "promote-and-recompose-remainder") {
          bisectionSteps += 1;
          const promoteIds = new Set(step.promote.map((l) => l.id));
          for (const lot of workingLots) {
            if (promoteIds.has(lot.id)) promotedLots.push(lot);
          }
          const remainderIds = new Set(step.recompose.map((l) => l.id));
          workingLots = workingLots.filter((lot) => remainderIds.has(lot.id));
          history.leftPassed = false;
          history.depth += 1;
          continue;
        }

        // step.action === "test-subset"
        bisectionSteps += 1;
        if (step.suspectedCulprit) {
          history.triedSuspects.push(step.suspectedCulprit);
        }
        const subsetIds = new Set(step.subset.map((l) => l.id));
        const subsetLots = workingLots.filter((lot) => subsetIds.has(lot.id));
        const subsetWithPromoted =
          step.strategy === "speculative-o1" ? [...promotedLots, ...subsetLots] : subsetLots;

        const subsetComposed = composeTrainInObjectStore({
          repo,
          baseSha,
          lots: subsetWithPromoted,
          trainId,
          gitRunner: deps.gitRunner,
        });

        verifyAttempts += 1;
        history.attempts = verifyAttempts;
        const subsetVerify = await runVerifyOnComposite({
          repo,
          compositeSha: subsetComposed.compositeSha,
          includedLots: subsetComposed.includedLots,
          config,
          gitRunner: deps.gitRunner,
          execFile: deps.execFile,
        });

        if (subsetVerify.status === 0) {
          if (step.strategy === "speculative-o1" && step.suspectedCulprit) {
            evictedLotIds.push(step.suspectedCulprit);
            activeLots = subsetComposed.includedLots;
            compositeSha = subsetComposed.compositeSha;
            compositeTree = subsetComposed.compositeTree;
            resolvedGreen = true;
            break;
          }

          // Binary split: left half passed. Check right half to distinguish culprit vs semantic collision.
          const rightLots = workingLots.filter((lot) => !subsetIds.has(lot.id));
          if (rightLots.length === 0) {
            activeLots = subsetComposed.includedLots;
            compositeSha = subsetComposed.compositeSha;
            compositeTree = subsetComposed.compositeTree;
            resolvedGreen = true;
            break;
          }

          const rightComposed = composeTrainInObjectStore({
            repo,
            baseSha,
            lots: rightLots,
            trainId,
            gitRunner: deps.gitRunner,
          });
          verifyAttempts += 1;
          history.attempts = verifyAttempts;
          const rightVerify = await runVerifyOnComposite({
            repo,
            compositeSha: rightComposed.compositeSha,
            includedLots: rightComposed.includedLots,
            config,
            gitRunner: deps.gitRunner,
            execFile: deps.execFile,
          });

          if (rightVerify.status === 0) {
            history.bothHalvesPassed = true;
            continue;
          }

          const rightClass =
            rightVerify.errorCode === "WORKTREE_MOUNT_FAILED"
              ? { failureKind: "external" as const, failingFiles: [] }
              : deps.classifyVerifyFailure(rightVerify, rightLots);
          if (rightClass.failureKind === "external") {
            return {
              status: "parked-external",
              executorKind: "deterministic-git",
              trainId,
              includedLotIds: [],
              evictedLotIds,
              deferredLotIds,
              mainConflictLotIds,
              compositeSha,
              compositeTree,
              trainRef,
              localSync: null,
              verifyAttempts,
              bisectionSteps,
              durationMs: Math.max(0, deps.nowMs() - startedAt),
              error: "External failure while testing right bisection half",
            };
          }

          classification = rightClass;
          history.leftPassed = true;
          continue;
        }

        // Subset failed
        const subsetClass =
          subsetVerify.errorCode === "WORKTREE_MOUNT_FAILED"
            ? { failureKind: "external" as const, failingFiles: [] }
            : deps.classifyVerifyFailure(subsetVerify, subsetLots);
        if (subsetClass.failureKind === "external") {
          return {
            status: "parked-external",
            executorKind: "deterministic-git",
            trainId,
            includedLotIds: [],
            evictedLotIds,
            deferredLotIds,
            mainConflictLotIds,
            compositeSha,
            compositeTree,
            trainRef,
            localSync: null,
            verifyAttempts,
            bisectionSteps,
            durationMs: Math.max(0, deps.nowMs() - startedAt),
            error: "External failure while testing bisection subset",
          };
        }

        classification = subsetClass;
        if (step.strategy === "binary-split") {
          // Culprit is inside the left half; preserve the right half as un-blamed candidates.
          const rightLots = workingLots.filter((lot) => !subsetIds.has(lot.id));
          if (subsetLots.length === 1) {
            evictedLotIds.push(subsetLots[0].id);
            const remainingGood = [...promotedLots, ...rightLots];
            if (remainingGood.length === 0) {
              return {
                status: "failed",
                executorKind: "deterministic-git",
                trainId,
                includedLotIds: [],
                evictedLotIds,
                deferredLotIds,
                mainConflictLotIds,
                compositeSha,
                compositeTree,
                trainRef,
                localSync: null,
                verifyAttempts,
                bisectionSteps,
                durationMs: Math.max(0, deps.nowMs() - startedAt),
                error: "All lots evicted during binary split",
              };
            }
            const recomposed = composeTrainInObjectStore({
              repo,
              baseSha,
              lots: remainingGood,
              trainId,
              gitRunner: deps.gitRunner,
            });
            verifyAttempts += 1;
            history.attempts = verifyAttempts;
            const recheck = await runVerifyOnComposite({
              repo,
              compositeSha: recomposed.compositeSha,
              includedLots: recomposed.includedLots,
              config,
              gitRunner: deps.gitRunner,
              execFile: deps.execFile,
            });
            if (recheck.status === 0) {
              activeLots = recomposed.includedLots;
              compositeSha = recomposed.compositeSha;
              compositeTree = recomposed.compositeTree;
              resolvedGreen = true;
              break;
            }
            workingLots = [...recomposed.includedLots];
            promotedLots.length = 0;
            classification =
              recheck.errorCode === "WORKTREE_MOUNT_FAILED"
                ? { failureKind: "external", failingFiles: [] }
                : deps.classifyVerifyFailure(recheck, recomposed.includedLots);
            if (classification.failureKind === "external") {
              return {
                status: "parked-external",
                executorKind: "deterministic-git",
                trainId,
                includedLotIds: [],
                evictedLotIds,
                deferredLotIds,
                mainConflictLotIds,
                compositeSha,
                compositeTree,
                trainRef,
                localSync: null,
                verifyAttempts,
                bisectionSteps,
                durationMs: Math.max(0, deps.nowMs() - startedAt),
                error: "External failure while verifying recomposed lots",
              };
            }
            history.depth += 1;
          } else {
            for (const lot of rightLots) promotedLots.push(lot);
            workingLots = subsetLots;
            history.depth += 1;
          }
        } else {
          history.depth += 1;
        }
      }

      // Update trainRef to final verified compositeSha
      const currentRefSha = resolveRefSha(repo, trainRef, deps.gitRunner);
      updateTrainBranchRef({
        repo,
        trainRef,
        expectedOldSha: currentRefSha,
        newSha: compositeSha,
        gitRunner: deps.gitRunner,
      });
    }
  }

  params.assertLockHeld?.();
  let currentBaseSha = baseSha;
  let promoted = await promoteComposite({
    repo,
    baseSha: currentBaseSha,
    compositeSha,
    trainId,
    trainRef,
    includedLots: activeLots,
    config,
    gitRunner: deps.gitRunner,
    ensurePullRequest: deps.ensurePullRequest,
  });

  // CAS retry loop: if remote targetBranch advanced concurrently during verification,
  // fetch the new remote tip, recompose activeLots onto it, re-verify and retry push.
  let rebaseRetry = 0;
  while (
    !promoted.ok &&
    promoted.nonFastForward &&
    rebaseRetry < config.bisection.maxBaseRebaseRetries
  ) {
    rebaseRetry += 1;
    const fetchRes = deps.gitRunner(repo, ["fetch", "--no-tags", config.remote, config.targetBranch]);
    if (fetchRes.status !== 0) break;
    const newBaseSha =
      resolveRefSha(repo, `refs/remotes/${config.remote}/${config.targetBranch}`, deps.gitRunner) ??
      resolveRefSha(repo, "FETCH_HEAD", deps.gitRunner);
    if (!newBaseSha || newBaseSha === currentBaseSha) break;

    currentBaseSha = newBaseSha;
    const retryGuard = checkUntrustedLotsWithoutVerify({
      repo,
      baseSha: currentBaseSha,
      lots: activeLots,
      config,
      gitRunner: deps.gitRunner,
    });
    if (retryGuard.blocked) {
      return {
        status: "failed",
        executorKind: "deterministic-git",
        trainId,
        includedLotIds: [],
        evictedLotIds,
        deferredLotIds,
        mainConflictLotIds,
        compositeSha: null,
        compositeTree: null,
        trainRef,
        localSync: null,
        verifyAttempts,
        bisectionSteps,
        durationMs: Math.max(0, deps.nowMs() - startedAt),
        error: retryGuard.reason ?? "untrusted-lot-without-verify-command",
      };
    }

    const recomposedOnNewTip = composeTrainInObjectStore({
      repo,
      baseSha: currentBaseSha,
      lots: activeLots,
      trainId,
      gitRunner: deps.gitRunner,
    });
    if (recomposedOnNewTip.includedLots.length === 0) {
      return {
        status: "conflict",
        executorKind: "deterministic-git",
        trainId,
        includedLotIds: [],
        evictedLotIds,
        deferredLotIds: [...deferredLotIds, ...recomposedOnNewTip.deferredConflicts.map((c) => c.lot.id)],
        mainConflictLotIds: [...mainConflictLotIds, ...recomposedOnNewTip.mainConflicts.map((c) => c.lot.id)],
        compositeSha: null,
        compositeTree: null,
        trainRef,
        localSync: null,
        verifyAttempts,
        bisectionSteps,
        durationMs: Math.max(0, deps.nowMs() - startedAt),
        error: "All active lots conflicted after concurrent targetBranch advance",
      };
    }

    if (config.verifyCommand === null) {
      const postRecomposeGuard = checkUntrustedLotsWithoutVerify({
        repo,
        baseSha: currentBaseSha,
        lots: recomposedOnNewTip.includedLots,
        config,
        gitRunner: deps.gitRunner,
      });
      if (postRecomposeGuard.blocked) {
        return {
          status: "failed",
          executorKind: "deterministic-git",
          trainId,
          includedLotIds: [],
          evictedLotIds,
          deferredLotIds,
          mainConflictLotIds,
          compositeSha: null,
          compositeTree: null,
          trainRef,
          localSync: null,
          verifyAttempts,
          bisectionSteps,
          durationMs: Math.max(0, deps.nowMs() - startedAt),
          error: postRecomposeGuard.reason ?? "untrusted-lot-without-verify-command",
        };
      }
    }

    activeLots = recomposedOnNewTip.includedLots;
    compositeSha = recomposedOnNewTip.compositeSha;
    compositeTree = recomposedOnNewTip.compositeTree;

    if (config.verifyCommand) {
      verifyAttempts += 1;
      const reverify = await runVerifyOnComposite({
        repo,
        compositeSha,
        includedLots: activeLots,
        config,
        gitRunner: deps.gitRunner,
        execFile: deps.execFile,
      });
      if (reverify.status !== 0) {
        const reverifyClass =
          reverify.errorCode === "WORKTREE_MOUNT_FAILED"
            ? { failureKind: "external" as const, failingFiles: [] }
            : deps.classifyVerifyFailure(reverify, activeLots);
        return {
          status: reverifyClass.failureKind === "external" ? "parked-external" : "failed",
          executorKind: "deterministic-git",
          trainId,
          includedLotIds: [],
          evictedLotIds,
          deferredLotIds,
          mainConflictLotIds,
          compositeSha,
          compositeTree,
          trainRef,
          localSync: null,
          verifyAttempts,
          bisectionSteps,
          durationMs: Math.max(0, deps.nowMs() - startedAt),
          error: reverify.stderr.trim() || reverify.stdout.trim() || "Verification failed after concurrent base rebase",
        };
      }
    }

    const latestRefSha = resolveRefSha(repo, trainRef, deps.gitRunner);
    updateTrainBranchRef({
      repo,
      trainRef,
      expectedOldSha: latestRefSha,
      newSha: compositeSha,
      gitRunner: deps.gitRunner,
    });

    params.assertLockHeld?.();
    promoted = await promoteComposite({
      repo,
      baseSha: currentBaseSha,
      compositeSha,
      trainId,
      trainRef,
      includedLots: activeLots,
      config,
      gitRunner: deps.gitRunner,
      ensurePullRequest: deps.ensurePullRequest,
    });
  }

  if (!promoted.ok) {
    return {
      status: "failed",
      executorKind: "deterministic-git",
      trainId,
      includedLotIds: activeLots.map((l) => l.id),
      evictedLotIds,
      deferredLotIds,
      mainConflictLotIds,
      compositeSha,
      compositeTree,
      trainRef,
      localSync: null,
      verifyAttempts,
      bisectionSteps,
      durationMs: Math.max(0, deps.nowMs() - startedAt),
      error: promoted.error,
    };
  }

  const deliveryStatus = promoted.deliveryStatus ?? "delivered";
  let localSync: SyncLocalCheckoutResult | null = null;
  if (deliveryStatus === "delivered" && config.postReleaseLocalSync.enabled) {
    params.assertLockHeld?.();
    localSync = syncLocalCheckoutFfOnly({
      repo,
      targetBranch: config.targetBranch,
      remote: config.remote,
      gitRunner: deps.gitRunner,
    });
  }

  return {
    status: deliveryStatus,
    executorKind: "deterministic-git",
    trainId,
    includedLotIds: activeLots.map((l) => l.id),
    evictedLotIds,
    deferredLotIds,
    mainConflictLotIds,
    compositeSha,
    compositeTree,
    trainRef,
    localSync,
    verifyAttempts,
    bisectionSteps,
    durationMs: Math.max(0, deps.nowMs() - startedAt),
    pullRequests: promoted.pullRequests,
    externalRef: promoted.pullRequests?.[0]?.prUrl,
  };
}

export async function executeTrainDelivery(
  params: ExecuteTrainDeliveryParams,
): Promise<TrainDeliveryResult> {
  const executor = DeliveryExecutorSchema.parse(params.config.deliveryExecutor);
  const nowMs = params.deps?.nowMs ?? (() => Date.now());
  const gitRunner = params.deps?.gitRunner ?? defaultGitRunner;
  const execFile = params.deps?.execFile ?? defaultExecFile;
  const classifyVerifyFailure = params.deps?.classifyVerifyFailure ?? defaultClassifyVerifyFailure;
  const ensurePullRequest =
    params.deps?.ensurePullRequest ?? ((input: EnsurePullRequestInput) => defaultEnsurePullRequest(input, execFile));

  // Fail-closed guard (C1-4): untrusted lots (e.g. PR source) cannot be delivered without verifyCommand
  // unless skipVerifyIfUpToDate is enabled for a single PR already containing targetBranch tip.
  const untrustedGuard = checkUntrustedLotsWithoutVerify({
    repo: params.repo,
    baseSha: params.baseSha,
    lots: params.lots,
    config: params.config,
    gitRunner,
  });
  if (untrustedGuard.blocked) {
    return {
      status: "failed",
      executorKind: executor.kind,
      trainId: params.trainId,
      includedLotIds: [],
      evictedLotIds: [],
      deferredLotIds: [],
      mainConflictLotIds: [],
      compositeSha: null,
      compositeTree: null,
      trainRef: null,
      localSync: null,
      verifyAttempts: 0,
      bisectionSteps: 0,
      durationMs: 0,
      error: untrustedGuard.reason ?? "untrusted-lot-without-verify-command",
    };
  }

  if (executor.kind === "deterministic-git") {
    return executeDeterministicGit(params, {
      execFile,
      gitRunner,
      nowMs,
      classifyVerifyFailure,
      ensurePullRequest,
    });
  }

  const startedAt = nowMs();
  const manifest = buildManifestPayload(params, startedAt);
  const { manifestPath, cleanupDir } = ensureManifestFile(manifest, params.manifestPath);

  const baseResult = {
    executorKind: executor.kind,
    trainId: params.trainId,
    includedLotIds: params.lots.map((lot) => lot.id),
    evictedLotIds: [] as string[],
    deferredLotIds: [] as string[],
    mainConflictLotIds: [] as string[],
    compositeSha: null,
    compositeTree: null,
    trainRef: null,
    localSync: null as SyncLocalCheckoutResult | null,
    verifyAttempts: 0,
    bisectionSteps: 0,
  };

  try {
    if (executor.kind === "ephemeral-integrator-thread") {
      if (!params.deps?.spawnThread) {
        return {
          ...baseResult,
          status: "failed",
          includedLotIds: [],
          durationMs: Math.max(0, nowMs() - startedAt),
          error: "spawnThread dependency is not configured",
        };
      }
      params.assertLockHeld?.();
      const res = await params.deps.spawnThread({
        projectId: params.projectId,
        repo: params.repo,
        trainId: params.trainId,
        manifestPath,
        manifest,
        modelOverride: executor.modelOverride ?? null,
      });
      return {
        ...baseResult,
        status: res.ok ? "dispatched" : "failed",
        includedLotIds: res.ok ? baseResult.includedLotIds : [],
        externalRef: res.threadId,
        error: res.ok ? undefined : res.error ?? "spawnThread failed",
        durationMs: Math.max(0, nowMs() - startedAt),
      };
    }

    if (executor.kind === "crew-member") {
      if (!params.deps?.sendCrew) {
        return {
          ...baseResult,
          status: "failed",
          includedLotIds: [],
          durationMs: Math.max(0, nowMs() - startedAt),
          error: "sendCrew dependency is not configured",
        };
      }
      params.assertLockHeld?.();
      const res = await params.deps.sendCrew({
        crew: executor.crew,
        memberAddress: executor.memberAddress,
        projectId: executor.projectId ?? params.projectId,
        manifestPath,
        trainId: params.trainId,
      });
      return {
        ...baseResult,
        status: res.ok ? "dispatched" : "failed",
        includedLotIds: res.ok ? baseResult.includedLotIds : [],
        externalRef: res.messageId,
        error: res.ok ? undefined : res.error ?? "sendCrew failed",
        durationMs: Math.max(0, nowMs() - startedAt),
      };
    }

    if (executor.kind === "graph-studio-flow") {
      if (!params.deps?.runGraph) {
        return {
          ...baseResult,
          status: "failed",
          includedLotIds: [],
          durationMs: Math.max(0, nowMs() - startedAt),
          error: "runGraph dependency is not configured",
        };
      }
      params.assertLockHeld?.();
      const eventKey = buildGraphFlowEventKey(params.repo, params.lots);
      const res = await params.deps.runGraph({
        graphId: executor.graphId,
        projectId: executor.projectId ?? params.projectId,
        eventKey,
        manifestPath,
      });
      return {
        ...baseResult,
        status: res.ok ? "dispatched" : "failed",
        includedLotIds: res.ok ? baseResult.includedLotIds : [],
        externalRef: res.runId ?? eventKey,
        error: res.ok ? undefined : res.error ?? "runGraph failed",
        durationMs: Math.max(0, nowMs() - startedAt),
      };
    }

    // external-command
    if (!isSafeProgramName(executor.program) || !executor.args.every(isSafeCommandArg)) {
      return {
        ...baseResult,
        status: "failed",
        includedLotIds: [],
        durationMs: Math.max(0, nowMs() - startedAt),
        error: "Unsafe external command rejected",
      };
    }
    params.assertLockHeld?.();
    const execRes = await execFile(executor.program, [...executor.args, manifestPath], {
      cwd: params.repo,
      timeoutMs: executor.timeoutMs,
    });
    if (execRes.status !== 0) {
      return {
        ...baseResult,
        status: execRes.timedOut ? "parked-external" : "failed",
        includedLotIds: [],
        durationMs: Math.max(0, nowMs() - startedAt),
        error: execRes.stderr.trim() || execRes.stdout.trim() || `external command exited ${execRes.status}`,
      };
    }
    const localSync = params.config.postReleaseLocalSync.enabled
      ? syncLocalCheckoutFfOnly({
          repo: params.repo,
          targetBranch: params.config.targetBranch,
          remote: params.config.remote,
          gitRunner,
        })
      : null;
    return {
      ...baseResult,
      status: "delivered",
      localSync,
      durationMs: Math.max(0, nowMs() - startedAt),
    };
  } finally {
    if (cleanupDir) {
      rmSync(cleanupDir, { recursive: true, force: true });
    }
  }
}
