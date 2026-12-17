import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
  DEFAULT_PACKAGE_INSTALL_READBACK_PATHS,
  DeliveryExecutorSchema,
  PackageInstallDeployStageSchema,
  PackageInstallPreconditionsSchema,
  isSafeCommandArg,
  isSafeProgramName,
  type DeliveryExecutor,
  type PackageInstallDeployStage,
  type PackageInstallPreconditions,
  type ReleaseTrainRepoConfig,
} from "./schema";
import type { DeployProdTarget } from "../delivery-routing/schema";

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
  domain: string | null;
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

export type PackageInstallPreconditionFailure =
  | "checksum_unverified"
  | "defesa_missing"
  | "active_jobs_running"
  | "backup_missing"
  | "readback_not_verified"
  | "active_runs_present";

export interface PackageInstallPreconditionsContext {
  projectId: string;
  repo: string;
  trainId: string;
  manifestPath: string;
  domain: string | null;
  preconditions: PackageInstallPreconditions;
}

export interface PackageInstallPreconditionsSnapshot {
  checksumVerified: boolean;
  defesaPresent: boolean;
  activeJobsCount: number;
  backupVerified: boolean;
  runsActivosEmpty: boolean;
}

export interface PackageInstallPreconditionsEvaluation {
  readonly ok: boolean;
  readonly missing: PackageInstallPreconditionFailure[];
  readonly transientOnly: boolean;
}

export interface PackageInstallReadbackContext {
  projectId: string;
  repo: string;
  trainId: string;
  readbackPaths: readonly string[];
  domain: string | null;
}

export interface PackageInstallReadbackResult {
  ok: boolean;
  failedPaths?: string[];
  error?: string;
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
  checkPackageInstallPreconditions?: (
    ctx: PackageInstallPreconditionsContext,
  ) => Promise<PackageInstallPreconditionsSnapshot> | PackageInstallPreconditionsSnapshot;
  verifyPackageInstallReadback?: (
    ctx: PackageInstallReadbackContext,
  ) => Promise<PackageInstallReadbackResult> | PackageInstallReadbackResult;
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
  domain?: string | null;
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
  preconditionFailures?: PackageInstallPreconditionFailure[];
  rollbackAttempted?: boolean;
  rollbackSucceeded?: boolean;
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

/**
 * HAR-602 · porta de fusão unitária. Activa só com `prSource.enabled` + `prSource.skipVerifyIfUpToDate`.
 * Neste modo o comboio não agrupa, não verifica o composto e não bissecta: 1 PR de GitHub cujo
 * `pr-verde` já foi confirmado na ponta exacta (pr-source) funde se, e só se, a ponta contém a base.
 */
export function isUnitGateMode(config: ReleaseTrainRepoConfig): boolean {
  return config.prSource.enabled && config.prSource.skipVerifyIfUpToDate;
}

function isGithubPrLot(lot: TrainLotInput): boolean {
  const candidate = lot as TrainLotInput & { source?: { kind?: unknown } | null };
  return candidate.source?.kind === "github-pr";
}

/** `true` quando a entrega pode saltar a verificação composta (1 PR, ponta contém a base). */
export function isUnitGateDelivery(params: {
  repo: string;
  baseSha: string;
  lots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
}): boolean {
  if (!isUnitGateMode(params.config) || params.lots.length !== 1) return false;
  const lot = params.lots[0];
  if (!lot || !isGithubPrLot(lot) || !isUntrustedTrainLot(lot)) return false;
  return lotContainsBase(params.repo, params.baseSha, lot, params.gitRunner);
}

function lotContainsBase(repo: string, baseSha: string, lot: TrainLotInput, gitRunner: GitRunner): boolean {
  return gitRunner(repo, ["merge-base", "--is-ancestor", baseSha, lot.headSha]).status === 0;
}

/**
 * Escolhe o único PR a entregar na porta unitária: o 1.º (por ordem de fila) cuja ponta já contém a base;
 * se nenhum contém, devolve o 1.º para que o guarda recuse com a razão `unit-gate-pr-behind-target`.
 */
export function selectUnitGateBatch<T extends TrainLotInput>(params: {
  repo: string;
  baseSha: string;
  lots: readonly T[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
}): T[] {
  if (!isUnitGateMode(params.config) || params.config.verifyCommand === null || params.lots.length <= 1) {
    return [...params.lots];
  }
  const prLots = params.lots.filter((lot) => isGithubPrLot(lot) && isUntrustedTrainLot(lot));
  if (prLots.length !== params.lots.length) return [...params.lots];
  const ready = prLots.find((lot) => lotContainsBase(params.repo, params.baseSha, lot, params.gitRunner));
  return [ready ?? prLots[0]!];
}

function checkUnitGate(params: {
  repo: string;
  baseSha: string;
  lots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
}): { blocked: boolean; reason: string | null } {
  if (!isUnitGateMode(params.config)) return { blocked: false, reason: null };
  if (!params.lots.some((lot) => isGithubPrLot(lot) && isUntrustedTrainLot(lot))) {
    return { blocked: false, reason: null };
  }
  if (params.lots.length !== 1) return { blocked: true, reason: "unit-gate-single-pr-only" };
  const lot = params.lots[0];
  if (!lot || !lotContainsBase(params.repo, params.baseSha, lot, params.gitRunner)) {
    return { blocked: true, reason: "unit-gate-pr-behind-target" };
  }
  return { blocked: false, reason: null };
}

export function checkUntrustedLotsWithoutVerify(params: {
  repo: string;
  baseSha: string;
  lots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
}): { blocked: boolean; reason: string | null } {
  if (params.lots.length === 0) {
    return { blocked: false, reason: null };
  }
  if (params.config.verifyCommand !== null) {
    return checkUnitGate(params);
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

const TRANSIENT_PRECONDITION_FAILURES = new Set<PackageInstallPreconditionFailure>([
  "active_jobs_running",
  "active_runs_present",
]);

/**
 * Evaluates `package-install` preconditions fail-closed.
 * Every required guard must be explicitly `true` (and `activeJobsCount === 0`, `runsActivosEmpty === true`).
 */
export function evaluatePackageInstallPreconditions(
  snapshot: PackageInstallPreconditionsSnapshot,
  rawPolicy?: Partial<PackageInstallPreconditions>,
): PackageInstallPreconditionsEvaluation {
  const policy = PackageInstallPreconditionsSchema.parse({
    requireChecksumFile: true,
    requireDefesa: true,
    requireZeroActiveJobs: true,
    requireBackup: true,
    readbackPaths: [...DEFAULT_PACKAGE_INSTALL_READBACK_PATHS],
    rollbackProgram: null,
    ...(rawPolicy ?? {}),
  });

  const missing: PackageInstallPreconditionFailure[] = [];
  if (policy.requireChecksumFile && snapshot.checksumVerified !== true) {
    missing.push("checksum_unverified");
  }
  if (policy.requireDefesa && snapshot.defesaPresent !== true) {
    missing.push("defesa_missing");
  }
  if (
    policy.requireZeroActiveJobs &&
    (!Number.isInteger(snapshot.activeJobsCount) || snapshot.activeJobsCount !== 0)
  ) {
    missing.push("active_jobs_running");
  }
  if (policy.requireBackup && snapshot.backupVerified !== true) {
    missing.push("backup_missing");
  }
  if (snapshot.runsActivosEmpty !== true) {
    missing.push("active_runs_present");
  }

  return {
    ok: missing.length === 0,
    missing,
    transientOnly: missing.length > 0 && missing.every((item) => TRANSIENT_PRECONDITION_FAILURES.has(item)),
  };
}

/**
 * Converts a resolved `DeployProdTarget` (`package-install`) from `ProjectDeliveryRouting`
 * into a validated Release Train `PackageInstallDeployStage`. Fails closed on any other kind.
 */
export function packageInstallStageFromDeployProdTarget(
  target: DeployProdTarget,
): PackageInstallDeployStage {
  if (target.kind !== "package-install") {
    throw new Error(
      `Cannot build package-install deploy stage from deploy-prod target kind "${target.kind}"`,
    );
  }
  return PackageInstallDeployStageSchema.parse({
    kind: "package-install",
    program: target.program,
    args: [...target.args],
    timeoutMs: target.timeoutMs,
    preconditions: {
      ...target.preconditions,
      readbackPaths: [...target.preconditions.readbackPaths],
    },
  });
}

export interface ExecutePackageInstallDeployParams {
  projectId: string;
  repo: string;
  trainId: string;
  manifestPath: string;
  domain: string | null;
  stage: PackageInstallDeployStage;
  deps?: ExecutorDeps;
  assertLockHeld?: () => void;
}

export interface PackageInstallDeployResult {
  status: "delivered" | "parked-external" | "failed";
  preconditionFailures?: PackageInstallPreconditionFailure[];
  rollbackAttempted?: boolean;
  rollbackSucceeded?: boolean;
  error?: string;
}

async function preflightPackageInstallStage(
  params: ExecutePackageInstallDeployParams,
): Promise<PackageInstallDeployResult | null> {
  const stage = PackageInstallDeployStageSchema.parse(params.stage);
  if (!isSafeProgramName(stage.program) || !stage.args.every(isSafeCommandArg)) {
    return { status: "failed", error: "Unsafe package-install command rejected" };
  }
  if (!params.deps?.checkPackageInstallPreconditions) {
    return { status: "failed", error: "package-install preconditions probe is not configured" };
  }
  if (stage.preconditions.readbackPaths.length > 0 && !params.deps?.verifyPackageInstallReadback) {
    return { status: "failed", error: "package-install readback probe is not configured" };
  }

  params.assertLockHeld?.();
  const snapshot = await params.deps.checkPackageInstallPreconditions({
    projectId: params.projectId,
    repo: params.repo,
    trainId: params.trainId,
    manifestPath: params.manifestPath,
    domain: params.domain,
    preconditions: stage.preconditions,
  });
  const evaluation = evaluatePackageInstallPreconditions(snapshot, stage.preconditions);
  if (!evaluation.ok) {
    return {
      status: evaluation.transientOnly ? "parked-external" : "failed",
      preconditionFailures: evaluation.missing,
      error: `package-install preconditions failed: ${evaluation.missing.join(", ")}`,
    };
  }
  return null;
}

/**
 * Executes the `deploy-prod: package-install` stage fail-closed:
 * 1. Validates command safety, preconditions probe, and readback probe.
 * 2. Evaluates preconditions (checksum, DEFESA, zero active jobs, backup, empty active runs).
 * 3. Runs `stage.program` with `manifestPath`.
 * 4. Runs post-install readback verification on `readbackPaths`.
 * 5. Triggers `rollbackProgram` if install or readback fails.
 */
export async function executePackageInstallDeploy(
  params: ExecutePackageInstallDeployParams,
  options?: { skipPreflight?: boolean },
): Promise<PackageInstallDeployResult> {
  const stage = PackageInstallDeployStageSchema.parse(params.stage);
  const execFile = params.deps?.execFile ?? defaultExecFile;

  if (!options?.skipPreflight) {
    const preflightFailure = await preflightPackageInstallStage(params);
    if (preflightFailure) return preflightFailure;
  }

  const runRollbackIfConfigured = async (): Promise<{
    rollbackAttempted?: boolean;
    rollbackSucceeded?: boolean;
  }> => {
    const rbProgram = stage.preconditions.rollbackProgram;
    if (!rbProgram || !isSafeProgramName(rbProgram)) {
      return {};
    }
    const rbRes = await execFile(rbProgram, [params.manifestPath], {
      cwd: params.repo,
      timeoutMs: stage.timeoutMs,
    });
    return {
      rollbackAttempted: true,
      rollbackSucceeded: rbRes.status === 0,
    };
  };

  params.assertLockHeld?.();
  const execRes = await execFile(stage.program, [...stage.args, params.manifestPath], {
    cwd: params.repo,
    timeoutMs: stage.timeoutMs,
  });
  if (execRes.status !== 0) {
    const rb = await runRollbackIfConfigured();
    return {
      ...rb,
      status: execRes.timedOut ? "parked-external" : "failed",
      error: execRes.stderr.trim() || execRes.stdout.trim() || `package-install exited ${execRes.status}`,
    };
  }

  if (stage.preconditions.readbackPaths.length > 0 && params.deps?.verifyPackageInstallReadback) {
    params.assertLockHeld?.();
    const readback = await params.deps.verifyPackageInstallReadback({
      projectId: params.projectId,
      repo: params.repo,
      trainId: params.trainId,
      readbackPaths: stage.preconditions.readbackPaths,
      domain: params.domain,
    });
    if (!readback.ok) {
      const rb = await runRollbackIfConfigured();
      return {
        ...rb,
        status: "failed",
        preconditionFailures: ["readback_not_verified"],
        error:
          readback.error ??
          (readback.failedPaths?.length
            ? `package-install readback failed: ${readback.failedPaths.join(", ")}`
            : "package-install readback verification failed"),
      };
    }
  }

  return { status: "delivered" };
}

function buildManifestPayload(params: ExecuteTrainDeliveryParams, nowMs: number): TrainManifestPayload {
  return {
    version: 1,
    trainId: params.trainId,
    projectId: params.projectId,
    domain: params.config.domain ?? null,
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

const DEPENDENCY_MANIFESTS = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"] as const;

/**
 * HAR-602: o worktree de verificação nasce sem `node_modules`. Liga o do repositório, mas só quando os ficheiros
 * de dependências do composto são byte a byte iguais aos do repositório (senão a verificação correria com
 * dependências erradas): nesse caso não liga nada e o `verifyCommand` falha de forma visível.
 */
function linkRepoDependencies(repo: string, verifyDir: string): boolean {
  const source = join(repo, "node_modules");
  const target = join(verifyDir, "node_modules");
  if (!existsSync(source) || existsSync(target)) return false;
  for (const name of DEPENDENCY_MANIFESTS) {
    const inRepo = join(repo, name);
    const inVerify = join(verifyDir, name);
    const repoHas = existsSync(inRepo);
    const verifyHas = existsSync(inVerify);
    if (repoHas !== verifyHas) return false;
    if (repoHas && !readFileSync(inRepo).equals(readFileSync(inVerify))) return false;
  }
  try {
    symlinkSync(source, target, "dir");
    return true;
  } catch {
    return false;
  }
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
    linkRepoDependencies(params.repo, verifyDir);
    return await params.execFile(cmd.program, cmd.args, {
      cwd: verifyDir,
      timeoutMs: cmd.timeoutMs,
      compositeSha: params.compositeSha,
      includedLotIds: params.includedLots.map((lot) => lot.id),
    });
  } finally {
    if (verifyDir) {
      try {
        const nm = join(verifyDir, "node_modules");
        if (lstatSync(nm).isSymbolicLink()) unlinkSync(nm);
      } catch {
        // sem node_modules ligado
      }
    }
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

  // HAR-602: porta unitária — o `pr-verde` da ponta exacta já provou este conteúdo; como a ponta contém a
  // base, a árvore composta tem de ser idêntica à do PR. Se não for, volta à verificação composta (reserva).
  const unitGate =
    config.verifyCommand !== null &&
    isUnitGateDelivery({ repo, baseSha, lots: activeLots, config, gitRunner: deps.gitRunner }) &&
    deps.gitRunner(repo, ["rev-parse", "--verify", "--quiet", `${activeLots[0]!.headSha}^{tree}`]).stdout.trim().toLowerCase() ===
      compositeTree;

  if (config.verifyCommand && !unitGate) {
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

  const startedAt = nowMs();
  const manifest = buildManifestPayload(params, startedAt);
  const { manifestPath, cleanupDir } = ensureManifestFile(manifest, params.manifestPath);

  const deployStage = params.config.deployProd
    ? PackageInstallDeployStageSchema.parse(params.config.deployProd)
    : null;

  const baseResult = {
    executorKind: executor.kind,
    trainId: params.trainId,
    domain: params.config.domain ?? null,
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
    // Fail-closed preflight for deploy-prod: package-install BEFORE mutating or promoting.
    if (deployStage) {
      const preflightFailure = await preflightPackageInstallStage({
        projectId: params.projectId,
        repo: params.repo,
        trainId: params.trainId,
        manifestPath,
        domain: params.config.domain ?? null,
        stage: deployStage,
        deps: params.deps,
        assertLockHeld: params.assertLockHeld,
      });
      if (preflightFailure) {
        return {
          ...baseResult,
          status: preflightFailure.status,
          includedLotIds: [],
          preconditionFailures: preflightFailure.preconditionFailures,
          durationMs: Math.max(0, nowMs() - startedAt),
          error: preflightFailure.error,
        };
      }
    }

    if (executor.kind === "deterministic-git") {
      const res = await executeDeterministicGit(params, {
        execFile,
        gitRunner,
        nowMs,
        classifyVerifyFailure,
        ensurePullRequest,
      });
      if (res.status === "delivered" && deployStage) {
        const deployRes = await executePackageInstallDeploy(
          {
            projectId: params.projectId,
            repo: params.repo,
            trainId: params.trainId,
            manifestPath,
            domain: params.config.domain ?? null,
            stage: deployStage,
            deps: { ...params.deps, execFile },
            assertLockHeld: params.assertLockHeld,
          },
          { skipPreflight: true },
        );
        if (deployRes.status !== "delivered") {
          return {
            ...res,
            domain: params.config.domain ?? null,
            status: deployRes.status,
            includedLotIds: [],
            preconditionFailures: deployRes.preconditionFailures,
            rollbackAttempted: deployRes.rollbackAttempted,
            rollbackSucceeded: deployRes.rollbackSucceeded,
            durationMs: Math.max(0, nowMs() - startedAt),
            error: deployRes.error,
          };
        }
      }
      return {
        ...res,
        domain: params.config.domain ?? null,
      };
    }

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
    if (deployStage) {
      const deployRes = await executePackageInstallDeploy(
        {
          projectId: params.projectId,
          repo: params.repo,
          trainId: params.trainId,
          manifestPath,
          domain: params.config.domain ?? null,
          stage: deployStage,
          deps: { ...params.deps, execFile },
          assertLockHeld: params.assertLockHeld,
        },
        { skipPreflight: true },
      );
      if (deployRes.status !== "delivered") {
        return {
          ...baseResult,
          status: deployRes.status,
          includedLotIds: [],
          preconditionFailures: deployRes.preconditionFailures,
          rollbackAttempted: deployRes.rollbackAttempted,
          rollbackSucceeded: deployRes.rollbackSucceeded,
          durationMs: Math.max(0, nowMs() - startedAt),
          error: deployRes.error,
        };
      }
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
