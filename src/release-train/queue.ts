import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  checkUntrustedLotsWithoutVerify,
  selectUnitGateBatch,
  executeTrainDelivery,
  runProposeGuardsDryRun,
  type CommandExecutionRecord,
  type CommandFailureReasonKind,
  type ExecutorDeps,
  type PullRequestDeliveryRef,
  type ReleaseTrainGuardExecutionResult,
  type ReleaseTrainGuardStatus,
  type TrainDeliveryResult,
  type TrainManifestPayload,
} from "./executors";
import type { PushActorDiagnostics } from "./push-actor";
import { lookupRuntimeIntegrator } from "./integrator-resolver";
import {
  composeTrainInObjectStore,
  DEFAULT_GIT_TIMEOUT_MS,
  defaultGitRunner,
  syncLocalCheckoutFfOnly,
  verifyLotAttestationChain,
  type AttestationTrustAnchor,
  type AttestedLotInput,
  type ComposeTrainResult,
  type GitRunner,
  type SyncLocalCheckoutResult,
  type TrainLotInput,
  type VerifyLotAttestationResult,
} from "./git-ops";
import {
  hasValidRequiredStatusSources,
  type PrLotSourceMetadata,
  type PrUpdateState,
  type WaitingOutdatedPr,
} from "./pr-source";
import {
  createDefaultRepoConfig,
  isDirectPushIntegrationStrategy,
  parseRepoReleaseTrainFile,
  resolveEffectiveRepoConfig,
  type PostMergeIntegratorNotice,
  type ReleaseTrainConfigSource,
  type ReleaseTrainMode,
  type ReleaseTrainRepoConfig,
  type ReleaseTrainRepoFileConfig,
  type ReleaseTrainStore,
} from "./schema";
import type { DeliveryRoutingStoreV1 } from "../delivery-routing/schema";
import {
  classifyLotRisk,
  evaluateWindowDecision,
  type RiskClass,
  type WindowDecision,
  type WindowLot,
} from "./window";

export const DEFAULT_LOCK_LEASE_MS = 60_000;

export class ReleaseTrainLockBusyError extends Error {
  readonly code = "LOCK_BUSY" as const;
  readonly lockPath: string;

  constructor(lockPath: string) {
    super(`Release train state lock is busy: ${lockPath}`);
    this.name = "ReleaseTrainLockBusyError";
    this.lockPath = lockPath;
  }
}

export class ReleaseTrainLockLostError extends Error {
  readonly code = "LOCK_LOST" as const;
  readonly lockPath: string;
  readonly owner: string;

  constructor(lockPath: string, owner: string) {
    super(`Release train state lock ownership lost for ${owner}: ${lockPath}`);
    this.name = "ReleaseTrainLockLostError";
    this.lockPath = lockPath;
    this.owner = owner;
  }
}

export class ReleaseTrainDomainMismatchError extends Error {
  readonly code = "DOMAIN_MISMATCH" as const;
  readonly expectedDomain: string;
  readonly actualDomain: string;

  constructor(expectedDomain: string, actualDomain: string, context?: string) {
    super(
      context ??
        `Release train domain mismatch: expected "${expectedDomain}", received "${actualDomain}"`,
    );
    this.name = "ReleaseTrainDomainMismatchError";
    this.expectedDomain = expectedDomain;
    this.actualDomain = actualDomain;
  }
}

function normalizeQueueDomain(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface AtomicFileLockHandle {
  (): void;
  readonly owner: string;
  readonly lockPath: string;
  readonly leaseMs: number;
  renew(): boolean;
  isHeld(): boolean;
  assertHeld(): void;
  release(): void;
}

export interface ReleaseTrainMetrics {
  trainsCompleted: number;
  trainsFailed: number;
  lotsDelivered: number;
  lotsEvictedByBisect: number;
  lotsDeferredConflict: number;
  prsSaved: number;
  deploysSaved: number;
  verifyRunsSaved: number;
  totalLeadTimeMs: number;
  avgLeadTimeMs: number;
  totalComposeMs: number;
  lastDeliveredAt: string | null;
  lastLocalSyncStatus: SyncLocalCheckoutResult["status"] | null;
}

export function createEmptyMetrics(): ReleaseTrainMetrics {
  return {
    trainsCompleted: 0,
    trainsFailed: 0,
    lotsDelivered: 0,
    lotsEvictedByBisect: 0,
    lotsDeferredConflict: 0,
    prsSaved: 0,
    deploysSaved: 0,
    verifyRunsSaved: 0,
    totalLeadTimeMs: 0,
    avgLeadTimeMs: 0,
    totalComposeMs: 0,
    lastDeliveredAt: null,
    lastLocalSyncStatus: null,
  };
}

export interface QueuedLot extends TrainLotInput {
  manifestDigest: string;
  compositeTree: string;
  sealedAtMs: number;
  files?: number;
  lines?: number;
  urgent?: boolean;
  domain?: string | null;
  mergeTreeOk?: boolean | null;
  configSha?: string | null;
  attestation: VerifyLotAttestationResult;
  source?: PrLotSourceMetadata;
}

export interface PendingTrainProposal {
  trainId: string;
  dedupeKey: string;
  lotIds: string[];
  createdAtMs: number;
}

export interface PendingDelivery {
  trainId: string;
  strategy: ReleaseTrainRepoConfig["integrationStrategy"];
  compositeSha: string | null;
  trainRef: string | null;
  lotIds: string[];
  pullRequests: PullRequestDeliveryRef[];
  externalRef?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export type RepoTrainRuntimeState =
  | "idle"
  | "collecting"
  | "verifying"
  | "bisecting"
  | "paused"
  | "guard-blocked";

export interface LastRejectionRecord {
  lotId: string;
  taskKey: string;
  prNumber: number | null;
  reason: string;
  atMs: number;
  command?: string | null;
  cwd?: string | null;
  rc?: number | null;
  durationMs?: number | null;
  failureKind?: CommandFailureReasonKind | null;
  stdoutTail?: string[];
  stderrTail?: string[];
  logPath?: string | null;
  nodeVersion?: string | null;
  effectivePath?: string | null;
}

export interface PendingPostMergeNotice {
  eventKey: string;
  projectId: string;
  repo: string;
  targetBranch: string;
  domain: string | null;
  trainId: string;
  compositeSha: string | null;
  deliveredLotIds: string[];
  deliveredLots?: QueuedLot[];
  manifestPath: string;
  target: { crew: string; memberAddress: string; projectId?: string | null } | null;
  attempts: number;
  firstFailedAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastError: string | null;
  attentionRaised: boolean;
  inFlightSinceMs?: number | null;
  inFlightOwner?: string | null;
}

export interface PendingMergeIntent {
  eventKey: string;
  projectId: string;
  repo: string;
  targetBranch: string;
  domain: string | null;
  trainId: string;
  compositeSha: string;
  deliveredLotIds: string[];
  deliveredLots?: QueuedLot[];
  manifestPath: string;
  target: { crew: string; memberAddress: string; projectId?: string | null } | null;
  recordedAtMs: number;
  reconcileFailures?: number;
  lastReconcileError?: string | null;
  reconcileAttentionRaised?: boolean;
}

export interface RepoQueueState {
  version: 1;
  projectId: string;
  projectName: string;
  domain?: string | null;
  repo: string;
  targetBranch: string;
  paused: boolean;
  runtimeState: RepoTrainRuntimeState;
  pendingLots: QueuedLot[];
  seenDigests: string[];
  nextWakeAtMs: number | null;
  localTruthAlert: boolean;
  pendingProposal: PendingTrainProposal | null;
  pendingDelivery?: PendingDelivery | null;
  lastRejection?: LastRejectionRecord | null;
  lastGuardResults?: Record<string, ReleaseTrainGuardExecutionResult>;
  /** BBP-204: identifica o ensaio verde de `propose` (comboio, base e guardas configuradas). */
  lastProposeRehearsal?: { dedupeKey: string; baseSha: string; guardsFingerprint: string } | null;
  lastNoticeError?: string | null;
  pendingPostMergeNotices?: PendingPostMergeNotice[];
  pendingMergeIntent?: PendingMergeIntent | null;
  staleTrainRefs?: string[];
  waitingOutdatedPrs?: WaitingOutdatedPr[];
  prUpdateStates?: PrUpdateState[];
  emittedAttentionKeys?: string[];
  notifiedMergeKeys?: string[];
  metrics: ReleaseTrainMetrics;
  updatedAtMs: number;
}

interface RepoRegistryEntry {
  projectId: string;
  projectName: string;
  repo: string;
  targetBranch: string;
  repoTargetHash: string;
}

interface RepoRegistryFile {
  version: 1;
  entries: Record<string, RepoRegistryEntry>;
}

export interface AttentionOption {
  key: string;
  label: string;
  recommended?: boolean;
}

export interface AttentionProposalEvent {
  dedupeKey: string;
  projectId: string;
  repo: string;
  trainId: string;
  title: string;
  summary: string;
  lotIds: string[];
  options: AttentionOption[];
  kind?: "decision" | "blocker" | "finding";
  severity?: "critical" | "high" | "medium" | "info";
}

export interface PostMergeIntegratorNoticeEvent {
  eventKey: string;
  projectId: string;
  repo: string;
  targetBranch: string;
  domain: string | null;
  trainId: string;
  compositeSha: string | null;
  deliveredLots: readonly QueuedLot[];
  deliveredAtMs: number;
  target: PostMergeIntegratorNotice | null;
}

export interface ReleaseTrainAttentionSink {
  publish(event: AttentionProposalEvent): Promise<void> | void;
  dismiss?(dedupeKey: string): Promise<void> | void;
}

export interface ReleaseTrainTimerScheduler {
  scheduleOneShot(wakeAtMs: number, repoKey: string): Promise<void> | void;
  cancelOneShot(repoKey: string): Promise<void> | void;
}

export interface ReleaseTrainEngineOptions {
  storageDir: string;
  getConfig: () => Promise<ReleaseTrainStore> | ReleaseTrainStore;
  getDeliveryRouting?: () => Promise<DeliveryRoutingStoreV1> | DeliveryRoutingStoreV1;
  nowMs?: () => number;
  deps?: ExecutorDeps;
  attentionSink?: ReleaseTrainAttentionSink;
  timerScheduler?: ReleaseTrainTimerScheduler;
  leaseMs?: number;
  onLotsEvictedByBisect?: (event: {
    projectId: string;
    repo: string;
    trainId: string;
    evictedLots: readonly QueuedLot[];
    reason: string;
  }) => Promise<void> | void;
  onPostMergeNotify?: (event: PostMergeIntegratorNoticeEvent) => Promise<void> | void;
  runtimeConfigPath?: string;
  diagnosePushActor?: (params: { repo: string; remote: string }) => Promise<PushActorDiagnostics | null> | PushActorDiagnostics | null;
}

export interface IngestLotInput {
  projectId: string;
  projectName?: string;
  repo: string;
  targetBranch?: string;
  lot: TrainLotInput & {
    manifestDigest: string;
    compositeTree: string;
    sealedAtMs?: number;
    files?: number;
    lines?: number;
    urgent?: boolean;
    domain?: string | null;
    passedCount?: number;
    c1Count: number;
    securityActive: readonly string[];
    pesado?: AttestedLotInput["pesado"];
    attestation?: AttestedLotInput["attestation"];
    trusted?: boolean;
    source?: PrLotSourceMetadata;
  };
  trustAnchor?: AttestationTrustAnchor;
}

export interface IngestLotResult {
  ingested: boolean;
  deduplicated: boolean;
  lot: QueuedLot;
  pendingCount: number;
}

export interface EvaluateRepoInput {
  projectId: string;
  repo: string;
  activeRepoRuns: number;
  repoFileConfig?: unknown;
  baseSha?: string;
}

export interface EvaluateRepoResult {
  action: "noop" | "wait" | "proposed" | "executed";
  reason: string;
  domain?: string | null;
  decision?: WindowDecision;
  trainId?: string;
  dedupeKey?: string;
  delivery?: TrainDeliveryResult;
  nextWakeAtMs: number | null;
  refusedOverrides: string[];
}

export interface FlushNowInput {
  projectId: string;
  repo?: string;
  domain?: string;
  baseSha?: string;
  forceApproveProposal?: boolean;
  repoFileConfig?: unknown;
}

export interface ComposeDryRunInput {
  projectId: string;
  repo?: string;
  baseSha: string;
}

export interface ConfirmPendingDeliveryInput {
  projectId: string;
  repo?: string;
  trainId?: string;
  mergedSha?: string;
}

export interface ConfirmPendingDeliveryResult {
  confirmed: boolean;
  reason: string;
  trainId?: string;
  deliveredLotIds: string[];
  localSync: SyncLocalCheckoutResult | null;
}

export interface ReleaseTrainStatusLot {
  id: string;
  taskKey: string;
  headSha: string;
  risk: RiskClass;
  ageMinutes: number;
  domain?: string | null;
  mergeTreeOk: boolean | null;
  source?: PrLotSourceMetadata;
}

export interface ReleaseTrainStatusGuard {
  id: string;
  label: string;
  ok: boolean;
  status: ReleaseTrainGuardStatus;
  detail?: string | null;
  lastRunAtMs?: number | null;
}

export interface ReleaseTrainStatusEntry {
  projectId: string;
  projectName: string;
  domain?: string | null;
  repo: string;
  targetBranch: string;
  mode: ReleaseTrainMode;
  state: RepoTrainRuntimeState;
  collected: number;
  maxLots: number;
  paused: boolean;
  guards: ReleaseTrainStatusGuard[];
  localTruthMinutes: number | null;
  lots: ReleaseTrainStatusLot[];
  metrics: ReleaseTrainMetrics;
  nextWakeAtMs: number | null;
  pendingProposal: PendingTrainProposal | null;
  lastRejection?: LastRejectionRecord | null;
  lastNoticeError?: string | null;
  pendingPostMergeNoticesCount?: number;
  guardWarning?: string | null;
  statusSummary?: string;
  waitingOutdatedPrs?: WaitingOutdatedPr[];
  prUpdateStates?: PrUpdateState[];
  pushActor?: PushActorDiagnostics | null;
  configSourceInfo?: RepoConfigSourceInfo | null;
}

export interface ReleaseTrainStatusSummary {
  trains: ReleaseTrainStatusEntry[];
  metrics: ReleaseTrainMetrics;
  nextWakeAtMs: number | null;
}

export function computeRepoTargetHash(repo: string, targetBranch: string): string {
  return createHash("sha256").update(`${repo}\0${targetBranch}`, "utf8").digest("hex").slice(0, 16);
}

function computeDeterministicTrainId(repo: string, targetBranch: string, lots: readonly QueuedLot[]): string {
  const sortedDigests = [...lots]
    .map((lot) => lot.manifestDigest || `${lot.id}:${lot.headSha}`)
    .sort()
    .join(",");
  const hash = createHash("sha256")
    .update(`${repo}\0${targetBranch}\0${sortedDigests}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  return `tr-${hash}`;
}

interface LockPayload {
  owner: string;
  pid: number;
  /** PID of the kernel-flock helper process that actually holds the exclusive lock. */
  helperPid?: number | null;
  acquiredAtMs: number;
  expiresAtMs: number;
}

interface ActiveLock {
  owner: string;
  child: ChildProcess;
}

const activeInProcessLocks = new Map<string, ActiveLock>();
const acquiringInProcessLocks = new Set<string>();
/** Helper processes of released locks that have not exited yet (the kernel frees the flock on exit). */
const releasingInProcessLocks = new Map<string, Promise<void>>();

const FLOCK_BUSY_EXIT_CODE = 75;

function writeAtomicJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

const NOTICE_PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const NOTICE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export type RepoConfigErrorCode =
  | "GIT_FETCH_FAILED"
  | "TARGET_REF_UNRESOLVED"
  | "CONFIG_FILE_MISSING"
  | "CONFIG_FILE_MALFORMED"
  | "CONFIG_PATH_ESCAPE";

export class ReleaseTrainRepoConfigError extends Error {
  readonly code: RepoConfigErrorCode;
  readonly ref: string | null;
  readonly sha: string | null;

  constructor(
    code: RepoConfigErrorCode,
    message: string,
    opts?: { ref?: string | null; sha?: string | null },
  ) {
    super(message);
    this.name = "ReleaseTrainRepoConfigError";
    this.code = code;
    this.ref = opts?.ref ?? null;
    this.sha = opts?.sha ?? null;
  }
}

export interface RepoConfigSourceInfo {
  source: ReleaseTrainConfigSource;
  ref: string | null;
  sha: string | null;
  shortSha: string | null;
  fileFound: boolean;
  fileDigest?: string | null;
  localHeadSha: string | null;
  localBehindBy: number | null;
  error: string | null;
  summary: string;
}

export interface LoadRepoReleaseTrainOptions {
  configSource?: ReleaseTrainConfigSource;
  remote?: string;
  targetBranch?: string;
  gitRunner?: GitRunner;
  timeoutMs?: number;
  skipFetch?: boolean;
  cacheTtlMs?: number;
  nowMs?: () => number;
}

interface TargetRefConfigCacheEntry {
  expiresAtMs: number;
  config: ReleaseTrainRepoFileConfig;
  info: RepoConfigSourceInfo;
}

const DEFAULT_STATUS_CONFIG_CACHE_TTL_MS = 5_000;
const targetRefConfigCache = new Map<string, TargetRefConfigCacheEntry>();

function inspectLocalBehindTarget(
  repo: string,
  targetRefOrSha: string,
  runGit: GitRunner,
  timeoutMs: number,
): { localHeadSha: string | null; localBehindBy: number | null } {
  let localHeadSha: string | null = null;
  let localBehindBy: number | null = null;
  try {
    const headRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], { timeoutMs });
    const head = headRes.stdout.trim().toLowerCase();
    if (headRes.status === 0 && /^[0-9a-f]{40}$/.test(head)) {
      localHeadSha = head;
      const revListRes = runGit(repo, ["rev-list", "--count", `HEAD..${targetRefOrSha}`], { timeoutMs });
      if (revListRes.status === 0) {
        const parsed = Number.parseInt(revListRes.stdout.trim(), 10);
        if (Number.isInteger(parsed) && parsed >= 0) {
          localBehindBy = parsed;
        }
      }
    }
  } catch {
    // best-effort diagnostic only
  }
  return { localHeadSha, localBehindBy };
}

/**
 * Loads `.bb/release-train.json` either from the tip of `<remote>/<targetBranch>`
 * (`configSource: "target-ref"`, fail-closed after `git fetch`) or from the local worktree
 * (`configSource: "worktree"`, backward-compatible default).
 */
export function loadRepoReleaseTrainConfig(
  repo: string,
  opts?: LoadRepoReleaseTrainOptions,
): { config: ReleaseTrainRepoFileConfig | null; info: RepoConfigSourceInfo } {
  const configSource: ReleaseTrainConfigSource = opts?.configSource ?? "worktree";
  const remote = opts?.remote ?? "origin";
  const targetBranch = opts?.targetBranch ?? "main";
  const runGit = opts?.gitRunner ?? defaultGitRunner;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const targetRefDisplay = `${remote}/${targetBranch}`;
  const targetRefFull = `refs/remotes/${remote}/${targetBranch}`;

  if (!repo || !repo.trim()) {
    return {
      config: null,
      info: {
        source: configSource,
        ref: null,
        sha: null,
        shortSha: null,
        fileFound: false,
        localHeadSha: null,
        localBehindBy: null,
        error: null,
        summary: "Sem repositório configurado",
      },
    };
  }

  if (configSource === "target-ref") {
    const cacheTtlMs = typeof opts?.cacheTtlMs === "number" && opts.cacheTtlMs > 0 ? opts.cacheTtlMs : 0;
    const nowFn = opts?.nowMs ?? (() => Date.now());
    const cacheKey = `${repo}\0${remote}\0${targetBranch}`;
    if (cacheTtlMs > 0) {
      const cached = targetRefConfigCache.get(cacheKey);
      if (cached && cached.expiresAtMs > nowFn()) {
        return { config: cached.config, info: { ...cached.info } };
      }
    }

    if (!opts?.skipFetch) {
      const explicitRefspec = `+refs/heads/${targetBranch}:${targetRefFull}`;
      const fetchRes = runGit(repo, ["fetch", "--no-tags", "--", remote, explicitRefspec], { timeoutMs });
      if (fetchRes.status !== 0) {
        const detail = fetchRes.stderr.trim() || `rc ${fetchRes.status}`;
        throw new ReleaseTrainRepoConfigError(
          "GIT_FETCH_FAILED",
          `Falha ao actualizar ${targetRefDisplay} por git fetch: ${detail}`,
          { ref: targetRefDisplay },
        );
      }
    }

    const revRes = runGit(repo, ["rev-parse", "--verify", "--quiet", targetRefFull], { timeoutMs });
    const remoteRefSha = revRes.status === 0 ? revRes.stdout.trim().toLowerCase() : "";
    let sha = /^[0-9a-f]{40}$/.test(remoteRefSha) ? remoteRefSha : "";

    if (!opts?.skipFetch) {
      const fetchHeadRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD"], { timeoutMs });
      const fetchHeadSha = fetchHeadRes.status === 0 ? fetchHeadRes.stdout.trim().toLowerCase() : "";
      if (/^[0-9a-f]{40}$/.test(fetchHeadSha)) {
        if (sha && sha !== fetchHeadSha) {
          throw new ReleaseTrainRepoConfigError(
            "TARGET_REF_UNRESOLVED",
            `Ponta remota ${targetRefDisplay} (${sha.slice(0, 12)}) diverge de FETCH_HEAD (${fetchHeadSha.slice(0, 12)}); recusa fail-closed.`,
            { ref: targetRefDisplay, sha: fetchHeadSha },
          );
        }
        sha = fetchHeadSha;
      }
    }

    if (!sha) {
      throw new ReleaseTrainRepoConfigError(
        "TARGET_REF_UNRESOLVED",
        `Não foi possível resolver a ponta do ramo alvo ${targetRefDisplay}`,
        { ref: targetRefDisplay },
      );
    }
    const shortSha = sha.slice(0, 12);

    const showRes = runGit(repo, ["show", `${sha}:.bb/release-train.json`], { timeoutMs });
    if (showRes.status !== 0) {
      const detail = showRes.stderr.trim();
      throw new ReleaseTrainRepoConfigError(
        "CONFIG_FILE_MISSING",
        `Ficheiro .bb/release-train.json ausente em ${targetRefDisplay}@${shortSha}${detail ? ` (${detail})` : ""}; recusa fail-closed (não cai na árvore local).`,
        { ref: targetRefDisplay, sha },
      );
    }

    let parsed: ReleaseTrainRepoFileConfig;
    try {
      parsed = parseRepoReleaseTrainFile(showRes.stdout);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new ReleaseTrainRepoConfigError(
        "CONFIG_FILE_MALFORMED",
        `Ficheiro .bb/release-train.json malformado em ${targetRefDisplay}@${shortSha}: ${msg}`,
        { ref: targetRefDisplay, sha },
      );
    }

    const fileDigest = createHash("sha256").update(showRes.stdout, "utf8").digest("hex");
    const { localHeadSha, localBehindBy } = inspectLocalBehindTarget(repo, sha, runGit, timeoutMs);
    const behindText =
      localBehindBy !== null && localBehindBy > 0
        ? ` (raiz local ${localBehindBy} commit(s) atrás de ${targetRefDisplay})`
        : "";
    const info: RepoConfigSourceInfo = {
      source: "target-ref",
      ref: targetRefDisplay,
      sha,
      shortSha,
      fileFound: true,
      fileDigest,
      localHeadSha,
      localBehindBy,
      error: null,
      summary: `Config lida de ${targetRefDisplay}@${shortSha}${behindText}`,
    };
    if (cacheTtlMs > 0) {
      targetRefConfigCache.set(cacheKey, {
        expiresAtMs: nowFn() + cacheTtlMs,
        config: parsed,
        info: { ...info },
      });
    }
    return {
      config: parsed,
      info,
    };
  }

  // configSource === "worktree" (omissão compatível)
  const filePath = join(repo, ".bb", "release-train.json");
  const { localHeadSha, localBehindBy } = inspectLocalBehindTarget(repo, targetRefFull, runGit, timeoutMs);
  const localShortSha = localHeadSha ? localHeadSha.slice(0, 12) : null;
  const behindText =
    localBehindBy !== null && localBehindBy > 0
      ? ` (aviso: raiz local ${localBehindBy} commit(s) atrás de ${targetRefDisplay})`
      : "";

  if (!existsSync(filePath)) {
    return {
      config: null,
      info: {
        source: "worktree",
        ref: localShortSha ? `worktree@${localShortSha}` : "worktree",
        sha: localHeadSha,
        shortSha: localShortSha,
        fileFound: false,
        localHeadSha,
        localBehindBy,
        error: null,
        summary: `Sem .bb/release-train.json na árvore local${localShortSha ? ` (${localShortSha})` : ""}${behindText}`,
      },
    };
  }

  const realRepo = realpathSync(repo);
  const realFile = realpathSync(filePath);
  const rel = relative(realRepo, realFile);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new ReleaseTrainRepoConfigError(
      "CONFIG_PATH_ESCAPE",
      "Refusing to load .bb/release-train.json outside repository root",
    );
  }
  const raw = readFileSync(realFile, "utf8");
  const parsed = parseRepoReleaseTrainFile(raw);
  return {
    config: parsed,
    info: {
      source: "worktree",
      ref: localShortSha ? `worktree@${localShortSha}` : "worktree",
      sha: localHeadSha,
      shortSha: localShortSha,
      fileFound: true,
      localHeadSha,
      localBehindBy,
      error: null,
      summary: `Config lida da árvore local${localShortSha ? ` (${localShortSha})` : ""}${behindText}`,
    },
  };
}

/**
 * Loads `<repo>/.bb/release-train.json` (or from `<remote>/<targetBranch>` when
 * `opts.configSource === "target-ref"`).
 * Returns `null` if the file does not exist in worktree mode (optional).
 * Throws fail-closed if the file is malformed, violates schema, escapes the repo via symlink,
 * or if `target-ref` mode cannot fetch/resolve/read `.bb/release-train.json`.
 */
export function loadRepoReleaseTrainFile(
  repo: string,
  opts?: LoadRepoReleaseTrainOptions,
): ReleaseTrainRepoFileConfig | null {
  return loadRepoReleaseTrainConfig(repo, opts).config;
}

/**
 * Atomically writes a post-merge notice file `<timestamp>-train-<trainId>.md`
 * into an explicitly configured `postMergeNoticeDir`.
 * Rejects path traversal, control characters, and symlinked target directories.
 */
export function writePostMergeNotice(params: {
  noticeDir: string;
  trainId: string;
  projectId: string;
  repo: string;
  targetBranch: string;
  compositeSha: string | null;
  deliveredLots: readonly QueuedLot[];
  deliveredAtMs: number;
}): string {
  const rawDir = params.noticeDir.trim();
  if (!rawDir || NOTICE_PATH_TRAVERSAL_RE.test(rawDir) || NOTICE_CONTROL_CHAR_RE.test(rawDir)) {
    throw new Error("Invalid postMergeNoticeDir: path traversal and control characters are forbidden");
  }
  const resolvedDir = resolve(rawDir);
  if (existsSync(resolvedDir)) {
    const stat = lstatSync(resolvedDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Refusing to write post-merge notice into symlink or non-directory postMergeNoticeDir");
    }
  } else {
    // Ensure no existing ancestor prefix is a symlinked leaf being traversed maliciously
    const parent = dirname(resolvedDir);
    if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) {
      throw new Error("Refusing to create postMergeNoticeDir under a symbolic link");
    }
    mkdirSync(resolvedDir, { recursive: true });
  }

  const ts = new Date(params.deliveredAtMs)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const safeTrainId = params.trainId.replace(/[^A-Za-z0-9._-]/g, "_");
  const fileName = `${ts}-train-${safeTrainId}.md`;
  const targetPath = join(resolvedDir, fileName);
  const tmpPath = join(resolvedDir, `.${fileName}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);

  const lotLines = params.deliveredLots.map((lot) => {
    const prRef = lot.source?.kind === "github-pr" ? ` (${lot.source.prUrl})` : "";
    return `- ${lot.taskKey} (\`${lot.id}\`, head \`${lot.headSha.slice(0, 12)}\`)${prRef}`;
  });
  const body = [
    `# Release train delivered: ${params.trainId}`,
    "",
    `- Project: \`${params.projectId}\``,
    `- Branch: \`${params.targetBranch}\``,
    `- Composite SHA: \`${params.compositeSha ?? "n/a"}\``,
    `- Delivered at: ${new Date(params.deliveredAtMs).toISOString()}`,
    "",
    "## Delivered lots",
    ...lotLines,
    "",
  ].join("\n");

  writeFileSync(tmpPath, body, "utf8");
  renameSync(tmpPath, targetPath);
  return targetPath;
}

/**
 * Mutual exclusion backed by the kernel: a helper process holds `flock(2)` LOCK_EX on a dedicated
 * `${lockPath}.flock` file (stable inode, never unlinked) for as long as its stdin stays open. The
 * lock is released by the kernel when the helper exits, which also happens on SIGKILL of the owner
 * (stdin EOF). A suspended or slow live holder is therefore never stolen, and there is no
 * read-decide-unlink protocol left to race. `lockPath` itself only carries diagnostic metadata.
 */
export async function acquireAtomicFileLock(
  lockPath: string,
  nowMs: () => number,
  leaseMs = DEFAULT_LOCK_LEASE_MS,
): Promise<AtomicFileLockHandle> {
  const resolvedPath = resolve(lockPath);
  if (activeInProcessLocks.has(resolvedPath) || acquiringInProcessLocks.has(resolvedPath)) {
    throw new ReleaseTrainLockBusyError(lockPath);
  }
  acquiringInProcessLocks.add(resolvedPath);
  try {
    // A lock released a moment ago in this process is only free once its helper has exited.
    const pendingRelease = releasingInProcessLocks.get(resolvedPath);
    if (pendingRelease) await pendingRelease;

    mkdirSync(dirname(resolvedPath), { recursive: true });
    const flockPath = `${resolvedPath}.flock`;
    const flockBin = existsSync("/usr/bin/flock") ? "/usr/bin/flock" : "flock";
    const child = spawn(
      flockBin,
      ["-n", "-F", "-E", String(FLOCK_BUSY_EXIT_CODE), flockPath, "sh", "-c", 'printf "LOCKED\\n"; exec cat'],
      { stdio: ["pipe", "pipe", "ignore"] },
    );

    await new Promise<void>((resolveHandshake, rejectHandshake) => {
      let settled = false;
      let buffered = "";
      const settle = (error: Error | null): void => {
        if (settled) return;
        settled = true;
        child.stdout?.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
        if (error) {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
          rejectHandshake(error);
        } else {
          resolveHandshake();
        }
      };
      const onData = (chunk: Buffer): void => {
        buffered += chunk.toString("utf8");
        if (buffered.includes("LOCKED\n")) settle(null);
      };
      const onExit = (code: number | null): void => {
        settle(
          code === FLOCK_BUSY_EXIT_CODE || code === null || code === 0
            ? new ReleaseTrainLockBusyError(lockPath)
            : new Error(`flock helper exited with code ${code} while acquiring ${flockPath}`),
        );
      };
      const onError = (error: Error): void => {
        settle(
          new Error(`cannot start flock helper (${flockBin}): ${error.message}`, { cause: error }),
        );
      };
      child.stdout?.on("data", onData);
      child.on("exit", onExit);
      child.on("error", onError);
    });
    // The helper is now held open by the writer end of its stdin pipe; ignore EPIPE on teardown.
    child.stdin?.on("error", () => undefined);

    const owner = `${process.pid}-${randomBytes(8).toString("hex")}`;
    const acquiredAtMs = nowMs();
    const onProcessExit = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    process.once("exit", onProcessExit);
    activeInProcessLocks.set(resolvedPath, { owner, child });
    try {
      writeAtomicJson(lockPath, {
        owner,
        pid: process.pid,
        helperPid: child.pid ?? null,
        acquiredAtMs,
        expiresAtMs: acquiredAtMs + leaseMs,
      } satisfies LockPayload);
    } catch (error) {
      process.off("exit", onProcessExit);
      activeInProcessLocks.delete(resolvedPath);
      onProcessExit();
      throw error;
    }
    return createLockHandle(lockPath, resolvedPath, owner, acquiredAtMs, leaseMs, nowMs, child, onProcessExit);
  } finally {
    acquiringInProcessLocks.delete(resolvedPath);
  }
}

function createLockHandle(
  lockPath: string,
  resolvedPath: string,
  owner: string,
  acquiredAtMs: number,
  leaseMs: number,
  nowMs: () => number,
  child: ChildProcess,
  onProcessExit: () => void,
): AtomicFileLockHandle {
  let released = false;

  const isHeld = (): boolean => {
    if (released) return false;
    return (
      child.exitCode === null &&
      child.signalCode === null &&
      !child.killed &&
      activeInProcessLocks.get(resolvedPath)?.owner === owner
    );
  };

  const assertHeld = (): void => {
    if (!isHeld()) {
      throw new ReleaseTrainLockLostError(lockPath, owner);
    }
  };

  const renew = (): boolean => {
    if (!isHeld()) return false;
    try {
      writeAtomicJson(lockPath, {
        owner,
        pid: process.pid,
        helperPid: child.pid ?? null,
        acquiredAtMs,
        expiresAtMs: nowMs() + leaseMs,
      } satisfies LockPayload);
    } catch {
      return false;
    }
    return isHeld();
  };

  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", onProcessExit);
    if (activeInProcessLocks.get(resolvedPath)?.owner === owner) {
      activeInProcessLocks.delete(resolvedPath);
    }
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => {
        child.once("exit", () => resolveExit());
      });
      releasingInProcessLocks.set(resolvedPath, exited);
      void exited.then(() => {
        if (releasingInProcessLocks.get(resolvedPath) === exited) releasingInProcessLocks.delete(resolvedPath);
      });
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    try {
      const current = readJsonIfExists<LockPayload>(lockPath);
      if (current && current.owner === owner) {
        unlinkSync(lockPath);
      }
    } catch {
      // Diagnostic metadata already removed.
    }
  };

  const handle = (() => {
    release();
  }) as AtomicFileLockHandle;
  Object.defineProperties(handle, {
    owner: { value: owner, enumerable: true },
    lockPath: { value: lockPath, enumerable: true },
    leaseMs: { value: leaseMs, enumerable: true },
    renew: { value: renew, enumerable: true },
    isHeld: { value: isHeld, enumerable: true },
    assertHeld: { value: assertHeld, enumerable: true },
    release: { value: release, enumerable: true },
  });
  return handle;
}

function primaryRiskClass(lot: QueuedLot, config: ReleaseTrainRepoConfig): RiskClass {
  const classes = classifyLotRisk(
    {
      id: lot.id,
      ownedPaths: [...lot.ownedPaths],
      sealedAtMs: lot.sealedAtMs,
      files: lot.files,
      lines: lot.lines,
      urgent: lot.urgent,
    },
    config.risk,
  );
  if (classes.includes("urgent")) return "urgent";
  if (classes.includes("migration")) return "migration";
  if (classes.includes("t3-critical")) return "t3-critical";
  if (classes.includes("tests-only")) return "tests-only";
  return "code-only";
}

function mergeMetrics(list: readonly ReleaseTrainMetrics[]): ReleaseTrainMetrics {
  const out = createEmptyMetrics();
  for (const m of list) {
    out.trainsCompleted += m.trainsCompleted;
    out.trainsFailed += m.trainsFailed;
    out.lotsDelivered += m.lotsDelivered;
    out.lotsEvictedByBisect += m.lotsEvictedByBisect;
    out.lotsDeferredConflict += m.lotsDeferredConflict;
    out.prsSaved += m.prsSaved;
    out.deploysSaved += m.deploysSaved;
    out.verifyRunsSaved += m.verifyRunsSaved;
    out.totalLeadTimeMs += m.totalLeadTimeMs;
    out.totalComposeMs += m.totalComposeMs;
    if (m.lastDeliveredAt && (!out.lastDeliveredAt || m.lastDeliveredAt > out.lastDeliveredAt)) {
      out.lastDeliveredAt = m.lastDeliveredAt;
      out.lastLocalSyncStatus = m.lastLocalSyncStatus;
    }
  }
  out.avgLeadTimeMs = out.lotsDelivered > 0 ? Math.round(out.totalLeadTimeMs / out.lotsDelivered) : 0;
  return out;
}

function toWindowLots(lots: readonly QueuedLot[]): WindowLot[] {
  return lots.map((lot) => ({
    id: lot.id,
    ownedPaths: [...lot.ownedPaths],
    sealedAtMs: lot.sealedAtMs,
    files: lot.files,
    lines: lot.lines,
    urgent: lot.urgent,
    domain: normalizeQueueDomain(lot.domain),
  }));
}

export function createReleaseTrainEngine(options: ReleaseTrainEngineOptions) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const leaseMs = options.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
  const gitRunner = options.deps?.gitRunner ?? defaultGitRunner;
  const trainRootDir = join(options.storageDir, "release-train");
  const registryPath = join(trainRootDir, "index.json");

  function repoDir(repo: string, targetBranch: string): string {
    return join(trainRootDir, computeRepoTargetHash(repo, targetBranch));
  }

  function stateFilePath(repo: string, targetBranch: string): string {
    return join(repoDir(repo, targetBranch), "state.json");
  }

  function lockFilePath(repo: string, targetBranch: string): string {
    return join(repoDir(repo, targetBranch), "state.lock");
  }

  function readRegistry(): RepoRegistryFile {
    const existing = readJsonIfExists<RepoRegistryFile>(registryPath);
    if (existing && existing.version === 1 && existing.entries && typeof existing.entries === "object") {
      return existing;
    }
    return { version: 1, entries: {} };
  }

  function registerRepo(entry: RepoRegistryEntry): void {
    const registry = readRegistry();
    registry.entries[entry.projectId] = entry;
    writeAtomicJson(registryPath, registry);
  }

  async function withRepoLock<T>(
    repo: string,
    targetBranch: string,
    fn: (lock: AtomicFileLockHandle) => Promise<T> | T,
  ): Promise<T> {
    const lock = await acquireAtomicFileLock(lockFilePath(repo, targetBranch), nowMs, leaseMs);
    const renewIntervalMs = Math.max(25, Math.floor(leaseMs / 3));
    const heartbeat = setInterval(() => {
      lock.renew();
    }, renewIntervalMs);
    heartbeat.unref?.();
    try {
      return await fn(lock);
    } finally {
      clearInterval(heartbeat);
      lock.release();
    }
  }

  function loadOrInitState(
    projectId: string,
    projectName: string,
    repo: string,
    targetBranch: string,
  ): RepoQueueState {
    const existing = readJsonIfExists<RepoQueueState>(stateFilePath(repo, targetBranch));
    if (existing && existing.version === 1) {
      return {
        ...existing,
        projectId,
        projectName: projectName || existing.projectName || projectId,
        metrics: { ...createEmptyMetrics(), ...existing.metrics },
      };
    }
    return {
      version: 1,
      projectId,
      projectName: projectName || projectId,
      repo,
      targetBranch,
      paused: false,
      runtimeState: "idle",
      pendingLots: [],
      seenDigests: [],
      nextWakeAtMs: null,
      localTruthAlert: false,
      pendingProposal: null,
      metrics: createEmptyMetrics(),
      updatedAtMs: nowMs(),
    };
  }

  function saveState(state: RepoQueueState, lock?: AtomicFileLockHandle): void {
    lock?.assertHeld();
    state.updatedAtMs = nowMs();
    writeAtomicJson(stateFilePath(state.repo, state.targetBranch), state);
  }

  async function resolveProjectConfig(
    projectId: string,
    repoFileConfig?: unknown,
    repo?: string,
  ): Promise<{
    config: ReleaseTrainRepoConfig;
    refusedOverrides: string[];
    configSourceInfo: RepoConfigSourceInfo | null;
  }> {
    const store = await options.getConfig();
    const ownerCfg = store.projects[projectId] ?? createDefaultRepoConfig();
    let effectiveRepoFile: unknown = repoFileConfig;
    let configSourceInfo: RepoConfigSourceInfo | null = null;
    if (repoFileConfig === undefined) {
      if (repo) {
        const loaded = loadRepoReleaseTrainConfig(repo, {
          configSource: ownerCfg.configSource,
          remote: ownerCfg.remote,
          targetBranch: ownerCfg.targetBranch,
          gitRunner,
        });
        effectiveRepoFile = loaded.config;
        configSourceInfo = loaded.info;
      } else {
        effectiveRepoFile = null;
      }
    }
    const resolved = resolveEffectiveRepoConfig(ownerCfg, effectiveRepoFile);
    if (options.getDeliveryRouting) {
      const routingStore = await options.getDeliveryRouting();
      const routedDomain = normalizeQueueDomain(routingStore.projects[projectId]?.domain);
      const configDomain = normalizeQueueDomain(resolved.config.domain);
      if (configDomain !== null && routedDomain !== null && configDomain !== routedDomain) {
        throw new ReleaseTrainDomainMismatchError(
          routedDomain,
          configDomain,
          `Project "${projectId}" delivery routing domain "${routedDomain}" conflicts with release-train config domain "${configDomain}"`,
        );
      }
      if (configDomain === null && routedDomain !== null) {
        return {
          config: { ...resolved.config, domain: routedDomain },
          refusedOverrides: resolved.refusedOverrides,
          configSourceInfo,
        };
      }
    }
    return { ...resolved, configSourceInfo };
  }

  function verifyConfigUnchangedAtBaseSha(
    repo: string,
    config: ReleaseTrainRepoConfig,
    configSourceInfo: RepoConfigSourceInfo | null,
    baseSha: string,
  ): { ok: true } | { ok: false; reason: string } {
    if (config.configSource !== "target-ref" || !configSourceInfo?.sha) {
      return { ok: true };
    }
    if (baseSha.toLowerCase() === configSourceInfo.sha.toLowerCase()) {
      return { ok: true };
    }
    const showRes = gitRunner(repo, ["show", `${baseSha}:.bb/release-train.json`]);
    if (showRes.status !== 0) {
      return { ok: false, reason: "config-changed-before-merge" };
    }
    const currentDigest = createHash("sha256").update(showRes.stdout, "utf8").digest("hex");
    if (!configSourceInfo.fileDigest || currentDigest !== configSourceInfo.fileDigest) {
      return { ok: false, reason: "config-changed-before-merge" };
    }
    return { ok: true };
  }

  function resolveRepoEntry(projectId: string, repo?: string, targetBranch?: string): {
    repo: string;
    targetBranch: string;
    projectName: string;
  } {
    const registry = readRegistry();
    const known = registry.entries[projectId];
    const resolvedRepo = repo ?? known?.repo;
    if (!resolvedRepo) {
      throw new Error(`No repository registered for project "${projectId}"`);
    }
    return {
      repo: resolvedRepo,
      targetBranch: targetBranch ?? known?.targetBranch ?? "main",
      projectName: known?.projectName ?? projectId,
    };
  }

  function resolveBaseSha(repo: string, targetBranch: string, remote: string, explicitBaseSha?: string): string {
    if (explicitBaseSha && /^[0-9a-f]{40}$/i.test(explicitBaseSha)) {
      return explicitBaseSha.toLowerCase();
    }
    // Best-effort fetch of remote targetBranch before resolving baseSha (C2-11 / HAR-638 explicit refspec).
    gitRunner(repo, ["fetch", "--no-tags", "--", remote, `+refs/heads/${targetBranch}:refs/remotes/${remote}/${targetBranch}`]);
    for (const ref of [`refs/remotes/${remote}/${targetBranch}`, `refs/heads/${targetBranch}`, "HEAD"]) {
      const res = gitRunner(repo, ["rev-parse", "--verify", "--quiet", ref]);
      const sha = res.stdout.trim();
      if (res.status === 0 && /^[0-9a-f]{40}$/i.test(sha)) {
        return sha.toLowerCase();
      }
    }
    throw new Error(`Unable to resolve baseSha for ${repo} (${targetBranch})`);
  }

  function recordConfirmedDelivery(
    state: RepoQueueState,
    deliveredLots: readonly QueuedLot[],
    strategy: ReleaseTrainRepoConfig["integrationStrategy"],
    localSync: SyncLocalCheckoutResult | null,
    completedAtMs: number,
  ): void {
    const deliveredCount = deliveredLots.length;
    const deliveredSet = new Set(deliveredLots.map((lot) => lot.id));
    state.metrics.trainsCompleted += 1;
    state.metrics.lotsDelivered += deliveredCount;
    if (strategy === "streaming-train-pr" || strategy === "local-merge-push") {
      state.metrics.prsSaved += Math.max(0, deliveredCount - 1);
    }
    state.metrics.deploysSaved += Math.max(0, deliveredCount - 1);
    for (const lot of deliveredLots) {
      if (lot.attestation.canSkipIntermediateSuite) {
        state.metrics.verifyRunsSaved += 1;
      }
      state.metrics.totalLeadTimeMs += Math.max(0, completedAtMs - lot.sealedAtMs);
    }
    state.metrics.avgLeadTimeMs =
      state.metrics.lotsDelivered > 0
        ? Math.round(state.metrics.totalLeadTimeMs / state.metrics.lotsDelivered)
        : 0;
    state.metrics.lastDeliveredAt = new Date(completedAtMs).toISOString();
    state.metrics.lastLocalSyncStatus = localSync?.status ?? null;

    state.pendingLots = state.pendingLots.filter((lot) => !deliveredSet.has(lot.id));
    state.pendingProposal = null;
    state.pendingDelivery = null;
    state.nextWakeAtMs = null;
    state.runtimeState = state.pendingLots.length > 0 ? "collecting" : "idle";
  }

  function isShaInTargetBranch(
    repo: string,
    targetBranch: string,
    remote: string,
    sha: string,
  ): boolean {
    if (!/^[0-9a-f]{40}$/i.test(sha)) return false;
    // Best-effort fetch to pick up remote merges
    gitRunner(repo, ["fetch", remote, targetBranch]);
    for (const ref of [`refs/remotes/${remote}/${targetBranch}`, `refs/heads/${targetBranch}`]) {
      const check = gitRunner(repo, ["merge-base", "--is-ancestor", sha, ref]);
      if (check.status === 0) return true;
    }
    return false;
  }

  function applyDeliveryOutcome(
    state: RepoQueueState,
    batchLots: readonly QueuedLot[],
    config: ReleaseTrainRepoConfig,
    delivery: TrainDeliveryResult,
    completedAtMs: number,
  ): void {
    const includedSet = new Set(delivery.includedLotIds);
    const evictedSet = new Set(delivery.evictedLotIds);
    const mainConflictSet = new Set(delivery.mainConflictLotIds);

    state.metrics.totalComposeMs += delivery.durationMs;
    state.metrics.lotsEvictedByBisect += delivery.evictedLotIds.length;
    state.metrics.lotsDeferredConflict += delivery.deferredLotIds.length;

    if (delivery.guardResults && delivery.guardResults.length > 0) {
      const nextGuards: Record<string, ReleaseTrainGuardExecutionResult> = {
        ...(state.lastGuardResults ?? {}),
      };
      for (const gr of delivery.guardResults) {
        nextGuards[gr.id] = gr;
      }
      state.lastGuardResults = nextGuards;
    }

    if (delivery.status === "delivered") {
      const deliveredLots = batchLots.filter((lot) => includedSet.has(lot.id));
      recordConfirmedDelivery(
        state,
        deliveredLots,
        config.integrationStrategy,
        delivery.localSync,
        completedAtMs,
      );
      state.lastRejection = null;
      if (state.emittedAttentionKeys && state.emittedAttentionKeys.length > 0) {
        state.emittedAttentionKeys = state.emittedAttentionKeys.filter(
          (k) => !k.startsWith("release-train-guard-refusal:"),
        );
      }
      if (evictedSet.size > 0 || mainConflictSet.size > 0) {
        state.pendingLots = state.pendingLots.filter(
          (lot) => !evictedSet.has(lot.id) && !mainConflictSet.has(lot.id),
        );
      }
      state.runtimeState = state.pendingLots.length > 0 ? "collecting" : "idle";
      return;
    }

    if (delivery.status === "pending-pr" || delivery.status === "dispatched") {
      // Remove only evicted/main-conflict lots; keep delivered-pending lots queued until promotion is confirmed.
      if (evictedSet.size > 0 || mainConflictSet.size > 0) {
        state.pendingLots = state.pendingLots.filter(
          (lot) => !evictedSet.has(lot.id) && !mainConflictSet.has(lot.id),
        );
      }
      if (delivery.staleTrainRefs && delivery.staleTrainRefs.length > 0) {
        const merged = new Set<string>(state.staleTrainRefs ?? []);
        for (const ref of delivery.staleTrainRefs) merged.add(ref);
        state.staleTrainRefs = [...merged].slice(-20);
      }
      state.pendingProposal = null;
      state.pendingDelivery = {
        trainId: delivery.trainId,
        strategy: config.integrationStrategy,
        compositeSha: delivery.compositeSha,
        trainRef: delivery.trainRef,
        lotIds: [...delivery.includedLotIds],
        pullRequests: delivery.pullRequests ? [...delivery.pullRequests] : [],
        externalRef: delivery.externalRef,
        createdAtMs: state.pendingDelivery?.trainId === delivery.trainId
          ? state.pendingDelivery.createdAtMs
          : completedAtMs,
        updatedAtMs: completedAtMs,
      };
      state.nextWakeAtMs = null;
      state.runtimeState = "verifying";
      return;
    }

    // Delivery did not succeed
    if (delivery.status !== "no-op") {
      state.metrics.trainsFailed += 1;
    }
    if (evictedSet.size > 0 || mainConflictSet.size > 0) {
      state.pendingLots = state.pendingLots.filter(
        (lot) => !evictedSet.has(lot.id) && !mainConflictSet.has(lot.id),
      );
    }
    if (delivery.staleTrainRefs && delivery.staleTrainRefs.length > 0) {
      const merged = new Set<string>(state.staleTrainRefs ?? []);
      for (const ref of delivery.staleTrainRefs) merged.add(ref);
      state.staleTrainRefs = [...merged].slice(-20);
    }
    if (
      (delivery.status === "failed" ||
        delivery.status === "parked-external" ||
        delivery.status === "parked-flaky-or-budget") &&
      delivery.error
    ) {
      const firstId = delivery.evictedLotIds[0] ?? batchLots[0]?.id ?? delivery.trainId;
      const firstLot = batchLots.find((lot) => lot.id === firstId) ?? batchLots[0];
      const execRec: CommandExecutionRecord | null = delivery.lastCommandExecution ?? null;
      state.lastRejection = {
        lotId: firstId,
        taskKey: firstLot?.taskKey ?? firstId,
        prNumber: firstLot?.source?.kind === "github-pr" ? firstLot.source.prNumber : null,
        reason: delivery.error,
        atMs: completedAtMs,
        ...(execRec
          ? {
              command: execRec.command,
              cwd: execRec.cwd,
              rc: execRec.rc,
              durationMs: execRec.durationMs,
              failureKind: execRec.reasonKind,
              stdoutTail: [...execRec.stdoutTail],
              stderrTail: [...execRec.stderrTail],
              logPath: execRec.logPath,
              nodeVersion: execRec.nodeVersion,
              effectivePath: execRec.effectivePath,
            }
          : {}),
      };
    }
    if (
      delivery.status === "parked-external" ||
      delivery.status === "parked-flaky-or-budget" ||
      (delivery.status === "failed" && delivery.evictedLotIds.length === 0 && Boolean(delivery.error))
    ) {
      state.runtimeState = "guard-blocked";
    } else {
      state.runtimeState = state.pendingLots.length > 0 ? "collecting" : "idle";
    }
  }

  function recordNoticeError(state: RepoQueueState, lock: AtomicFileLockHandle, err: unknown): void {
    const msg = (err instanceof Error ? err.message : String(err)).trim();
    const combined = state.lastNoticeError ? `${state.lastNoticeError}; ${msg}` : msg;
    state.lastNoticeError = combined.length > 500 ? combined.slice(-500) : combined;
    saveState(state, lock);
  }

  async function publishAttentionOnce(
    state: RepoQueueState,
    lock: AtomicFileLockHandle,
    event: AttentionProposalEvent,
  ): Promise<boolean> {
    if (!options.attentionSink) return false;
    const emitted = state.emittedAttentionKeys ?? [];
    if (emitted.includes(event.dedupeKey)) return false;
    try {
      await options.attentionSink.publish(event);
      state.emittedAttentionKeys = [...emitted, event.dedupeKey].slice(-200);
      saveState(state, lock);
      return true;
    } catch (err) {
      recordNoticeError(state, lock, err);
      return false;
    }
  }

  async function dismissAttentionKey(
    state: RepoQueueState,
    lock: AtomicFileLockHandle,
    dedupeKey: string,
  ): Promise<void> {
    const emitted = state.emittedAttentionKeys ?? [];
    if (emitted.includes(dedupeKey)) {
      state.emittedAttentionKeys = emitted.filter((k) => k !== dedupeKey);
      saveState(state, lock);
    }
    if (options.attentionSink?.dismiss) {
      try {
        await options.attentionSink.dismiss(dedupeKey);
      } catch (err) {
        recordNoticeError(state, lock, err);
      }
    }
  }

  async function checkWaitDurationAlerts(
    state: RepoQueueState,
    lock: AtomicFileLockHandle,
    projectId: string,
    repo: string,
    config: ReleaseTrainRepoConfig,
  ): Promise<void> {
    const limitMinutes = config.prSource.waitAlertAfterMinutes ?? 30;
    const thresholdMs = limitMinutes * 60_000;
    const now = nowMs();
    const activeWaitKeys = new Set<string>();

    for (const w of state.waitingOutdatedPrs ?? []) {
      const phase = w.phase ?? "outdated";
      const warnKey = `release-train-wait-timeout:${projectId}:pr-${w.prNumber}:${phase}`;
      const expiredKey = `${warnKey}:ci-expired`;
      activeWaitKeys.add(warnKey);
      if (w.ciExpired === true) {
        activeWaitKeys.add(expiredKey);
      }
      if (!options.attentionSink) continue;
      const since = w.firstWaitingAtMs ?? now;
      const elapsedMs = now - since;
      const elapsedMin = Math.floor(elapsedMs / 60_000);
      if (w.ciExpired === true) {
        await publishAttentionOnce(state, lock, {
          dedupeKey: expiredKey,
          projectId,
          repo,
          trainId: `wait-pr-${w.prNumber}`,
          title: `PR #${w.prNumber} bloqueado: prazo de CI expirado (${elapsedMin} min)`,
          summary: `${w.detail} (limite: ${limitMinutes} min)`,
          lotIds: [w.lotId],
          options: [],
          kind: "blocker",
          severity: "high",
        });
      } else if (elapsedMs >= thresholdMs) {
        await publishAttentionOnce(state, lock, {
          dedupeKey: warnKey,
          projectId,
          repo,
          trainId: `wait-pr-${w.prNumber}`,
          title: `PR #${w.prNumber} em espera há ${elapsedMin} min`,
          summary: `${w.detail} (limite: ${limitMinutes} min)`,
          lotIds: [w.lotId],
          options: [],
          kind: "finding",
          severity: "medium",
        });
      }
    }

    // Dispensa Atenções de espera cuja causa já desapareceu
    const waitPrefix = `release-train-wait-timeout:${projectId}:`;
    const staleKeys = (state.emittedAttentionKeys ?? []).filter(
      (k) => k.startsWith(waitPrefix) && !activeWaitKeys.has(k),
    );
    for (const staleKey of staleKeys) {
      await dismissAttentionKey(state, lock, staleKey);
    }
  }

  function missingRequiredPreMergeGuardsReason(config: ReleaseTrainRepoConfig): string | null {
    if (!config.requirePreMergeGuards || config.mode !== "auto") return null;
    if (!config.preMergeCommand || !config.autoIntegrationSwitchPath) {
      return "missing-required-pre-merge-guards: modo auto com requirePreMergeGuards exige preMergeCommand e autoIntegrationSwitchPath";
    }
    return null;
  }

  const POST_MERGE_NOTICE_INFLIGHT_TIMEOUT_MS = 120_000;

  function assertPathNotSymlinkIfExists(filePath: string): void {
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink()) {
        throw new Error(`refused symlink at ${filePath}`);
      }
      if (!st.isFile()) {
        throw new Error(`refused non-regular file at ${filePath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw err;
    }
  }

  function appendOverflowNoticeSecure(
    storageDir: string,
    lines: string,
    limits: { maxBytes: number; maxFiles: number },
  ): string {
    const overflowPath = join(storageDir, "post-merge-notices-overflow.jsonl");
    mkdirSync(storageDir, { recursive: true });
    assertPathNotSymlinkIfExists(overflowPath);

    const maxBytes = Math.max(4096, limits.maxBytes);
    const maxFiles = Math.max(1, limits.maxFiles);
    const payloadBytes = Buffer.byteLength(lines, "utf8");
    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_APPEND |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

    let fd = openSync(overflowPath, openFlags, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new Error(`refused non-regular file descriptor at ${overflowPath}`);
      }
      fchmodSync(fd, 0o600);

      if (st.size > 0 && st.size + payloadBytes > maxBytes) {
        closeSync(fd);
        fd = -1;
        // Rotação: mantém no máximo maxFiles ficheiros (activo + .1 .. .(maxFiles-1))
        if (maxFiles === 1) {
          assertPathNotSymlinkIfExists(overflowPath);
          unlinkSync(overflowPath);
        } else {
          const maxArchiveIdx = maxFiles - 1;
          for (let idx = maxArchiveIdx; idx >= 1; idx -= 1) {
            const dst = `${overflowPath}.${idx}`;
            assertPathNotSymlinkIfExists(dst);
            if (idx === maxArchiveIdx && existsSync(dst)) {
              unlinkSync(dst);
            }
            const src = idx === 1 ? overflowPath : `${overflowPath}.${idx - 1}`;
            if (existsSync(src)) {
              assertPathNotSymlinkIfExists(src);
              renameSync(src, dst);
            }
          }
        }
        fd = openSync(overflowPath, openFlags, 0o600);
        const stNew = fstatSync(fd);
        if (!stNew.isFile()) {
          throw new Error(`refused non-regular file descriptor at ${overflowPath}`);
        }
        fchmodSync(fd, 0o600);
      }

      writeSync(fd, lines, null, "utf8");
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
    return overflowPath;
  }

  async function enqueuePendingPostMergeNoticeLocked(
    state: RepoQueueState,
    config: ReleaseTrainRepoConfig,
    lock: AtomicFileLockHandle,
    notice: PendingPostMergeNotice,
  ): Promise<void> {
    lock.assertHeld();
    const notified = state.notifiedMergeKeys ?? [];
    const pending = state.pendingPostMergeNotices ?? [];
    if (
      notified.includes(notice.eventKey) ||
      pending.some((n) => n.eventKey === notice.eventKey)
    ) {
      return;
    }
    const maxQueue = Math.max(1, config.pendingPostMergeNoticesMaxQueue ?? 20);
    const nextQueue = [...pending, notice];
    if (nextQueue.length > maxQueue) {
      const overflowCount = nextQueue.length - maxQueue;
      const evicted = nextQueue.slice(0, overflowCount);
      const archivedAtMs = nowMs();
      const lines =
        evicted
          .map((item) => JSON.stringify({ archivedAtMs, ...item }))
          .join("\n") + "\n";
      try {
        const overflowPath = appendOverflowNoticeSecure(options.storageDir, lines, {
          maxBytes: config.logMaxBytes,
          maxFiles: config.logMaxFiles,
        });
        state.pendingPostMergeNotices = nextQueue.slice(-maxQueue);
        await publishAttentionOnce(state, lock, {
          dedupeKey: `release-train-post-merge-queue-overflow:${state.projectId}`,
          projectId: state.projectId,
          repo: state.repo,
          trainId: notice.trainId,
          title: `Fila de avisos pós-fusão excedida (${maxQueue})`,
          summary: `${overflowCount} aviso(s) pós-fusão mais antigos foram guardados em disco (${overflowPath}, 0600) sem descarte silencioso.`,
          lotIds: evicted.flatMap((e) => e.deliveredLotIds),
          options: [],
          kind: "blocker",
          severity: "high",
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        state.lastNoticeError = `falha ao arquivar transbordo de avisos pós-fusão: ${errMsg}`;
        // Não descarta os avisos se o arquivo seguro falhar (ex.: symlink recusado).
        state.pendingPostMergeNotices = nextQueue;
        await publishAttentionOnce(state, lock, {
          dedupeKey: `release-train-post-merge-queue-overflow-err:${state.projectId}`,
          projectId: state.projectId,
          repo: state.repo,
          trainId: notice.trainId,
          title: `Falha ao arquivar transbordo de avisos pós-fusão`,
          summary: `Recusado escrever post-merge-notices-overflow.jsonl (${errMsg}); avisos mantidos em fila.`,
          lotIds: evicted.flatMap((e) => e.deliveredLotIds),
          options: [],
          kind: "blocker",
          severity: "high",
        });
      }
    } else {
      state.pendingPostMergeNotices = nextQueue;
    }
  }

  async function reconcilePendingMergeIntentLocked(
    state: RepoQueueState,
    config: ReleaseTrainRepoConfig,
    lock: AtomicFileLockHandle,
  ): Promise<void> {
    const intent = state.pendingMergeIntent;
    if (!intent) return;
    lock.assertHeld();

    const fetchRes = gitRunner(intent.repo, [
      "fetch",
      "--no-tags",
      config.remote,
      intent.targetBranch,
    ]);
    const remoteRef = `refs/remotes/${config.remote}/${intent.targetBranch}`;
    const localRef = `refs/heads/${intent.targetBranch}`;

    const isAncestorRemote =
      fetchRes.status === 0
        ? gitRunner(intent.repo, ["merge-base", "--is-ancestor", intent.compositeSha, remoteRef])
        : null;
    const isAncestorLocal =
      isAncestorRemote && isAncestorRemote.status === 0
        ? isAncestorRemote
        : gitRunner(intent.repo, ["merge-base", "--is-ancestor", intent.compositeSha, localRef]);

    const provenMerged =
      (isAncestorRemote !== null && isAncestorRemote.status === 0) ||
      isAncestorLocal.status === 0;

    if (provenMerged) {
      await enqueuePendingPostMergeNoticeLocked(state, config, lock, {
        eventKey: intent.eventKey,
        projectId: intent.projectId,
        repo: intent.repo,
        targetBranch: intent.targetBranch,
        domain: intent.domain,
        trainId: intent.trainId,
        compositeSha: intent.compositeSha,
        deliveredLotIds: [...intent.deliveredLotIds],
        ...(intent.deliveredLots ? { deliveredLots: intent.deliveredLots } : {}),
        manifestPath: intent.manifestPath,
        target: intent.target,
        attempts: 0,
        firstFailedAtMs: null,
        lastAttemptAtMs: null,
        lastError: null,
        attentionRaised: false,
      });
      if (state.runtimeState === "verifying") {
        state.runtimeState = "idle";
      }
      state.pendingMergeIntent = null;
      await dismissAttentionKey(
        state,
        lock,
        `release-train-reconcile-intent:${state.projectId}:${intent.eventKey}`,
      );
      saveState(state, lock);
      return;
    }

    // Prova negativa: fetch sucedeu e git merge-base --is-ancestor confirmou rc=1 (não é ancestral).
    const provenNotMerged =
      fetchRes.status === 0 &&
      isAncestorRemote !== null &&
      isAncestorRemote.status === 1 &&
      (isAncestorLocal.status === 1 || isAncestorLocal.status === 128);

    if (provenNotMerged) {
      state.pendingMergeIntent = null;
      await dismissAttentionKey(
        state,
        lock,
        `release-train-reconcile-intent:${state.projectId}:${intent.eventKey}`,
      );
      saveState(state, lock);
      return;
    }

    // Leitura inconclusiva (fetch falhou ou git merge-base devolveu rc diferente de 0/1, ex. rc 128):
    // MANTÉM a intenção, emite Atenção única e estaciona com motivo ao atingir pendingMergeReconcileMaxAttempts.
    const failures = (intent.reconcileFailures ?? 0) + 1;
    const errDetail =
      fetchRes.status !== 0
        ? `git fetch falhou (rc=${fetchRes.status}): ${(fetchRes.stderr || fetchRes.stdout || "erro de rede").trim().slice(0, 240)}`
        : `git merge-base inconclusivo (remote rc=${isAncestorRemote?.status ?? "n/a"}, local rc=${isAncestorLocal.status})`;
    const alertThreshold = Math.max(1, config.pendingMergeReconcileAlertAfterFailures ?? 3);
    const maxAttempts = Math.max(1, config.pendingMergeReconcileMaxAttempts ?? 5);
    const updatedIntent: PendingMergeIntent = {
      ...intent,
      reconcileFailures: failures,
      lastReconcileError: errDetail,
    };
    if (failures >= alertThreshold && !updatedIntent.reconcileAttentionRaised) {
      const published = await publishAttentionOnce(state, lock, {
        dedupeKey: `release-train-reconcile-intent:${state.projectId}:${intent.eventKey}`,
        projectId: state.projectId,
        repo: state.repo,
        trainId: intent.trainId,
        title: `Reconciliação pós-fusão falhou ${failures}x (${intent.trainId})`,
        summary: `Não foi possível confirmar se ${intent.compositeSha.slice(0, 12)} entrou em ${intent.targetBranch} (${errDetail}). A intenção mantém-se para nova tentativa.`,
        lotIds: [...intent.deliveredLotIds],
        options: [],
        kind: "blocker",
        severity: "high",
      });
      if (published) {
        updatedIntent.reconcileAttentionRaised = true;
      }
    }
    if (failures >= maxAttempts) {
      const exhaustedReason = `pending-merge-reconcile-exhausted: reconciliação inconclusiva ${failures}/${maxAttempts} para ${intent.eventKey} (${errDetail})`;
      state.paused = true;
      state.runtimeState = "paused";
      state.lastRejection = {
        lotId: intent.deliveredLotIds[0] ?? intent.trainId,
        taskKey: intent.deliveredLots?.[0]?.taskKey ?? intent.trainId,
        prNumber: intent.deliveredLots?.[0]?.source?.kind === "github-pr" ? intent.deliveredLots[0].source.prNumber : null,
        reason: exhaustedReason,
        atMs: nowMs(),
      };
      await publishAttentionOnce(state, lock, {
        dedupeKey: `release-train-reconcile-exhausted:${state.projectId}:${intent.eventKey}`,
        projectId: state.projectId,
        repo: state.repo,
        trainId: intent.trainId,
        title: `Fila estacionada: reconciliação inconclusiva (${failures}/${maxAttempts})`,
        summary: `${exhaustedReason}. Confirma o estado em ${intent.targetBranch} e retoma explicitamente.`,
        lotIds: [...intent.deliveredLotIds],
        options: [],
        kind: "blocker",
        severity: "high",
      });
    }
    state.pendingMergeIntent = updatedIntent;
    saveState(state, lock);
  }

  async function flushPendingPostMergeNoticesUnlocked(params: {
    projectId: string;
    projectName: string;
    repo: string;
    targetBranch: string;
    config: ReleaseTrainRepoConfig;
    maxPerTick?: number;
  }): Promise<void> {
    const maxPerTick = Math.max(1, params.maxPerTick ?? 3);
    const flightOwner = `pid-${process.pid}-${randomBytes(4).toString("hex")}`;

    // Passo 1 (sob bloqueio, rápido): seleccionar até maxPerTick avisos pendentes não em curso
    // e persistir a marca inFlightSinceMs ANTES de libertar o lock.
    // Semântica declarada: entrega pelo menos uma vez (at-least-once). Se o processo cair
    // exactamente entre o envio bem-sucedido no Passo 2 e a gravação do Passo 3, a marca expira
    // após POST_MERGE_NOTICE_INFLIGHT_TIMEOUT_MS (120 s) e o aviso é reenviado com o mesmo
    // mergeKey e compositeSha no texto para deduplicação idempotente no receptor.
    const toSend = await withRepoLock(params.repo, params.targetBranch, (lock) => {
      lock.assertHeld();
      const state = loadOrInitState(
        params.projectId,
        params.projectName,
        params.repo,
        params.targetBranch,
      );
      const queue = state.pendingPostMergeNotices ?? [];
      if (queue.length === 0) return [] as PendingPostMergeNotice[];
      const notified = new Set<string>(state.notifiedMergeKeys ?? []);
      const now = nowMs();
      const selected: PendingPostMergeNotice[] = [];
      let mutated = false;
      const nextQueue = queue.map((n) => {
        if (notified.has(n.eventKey)) return n;
        const inFlightFresh =
          typeof n.inFlightSinceMs === "number" &&
          now - n.inFlightSinceMs < POST_MERGE_NOTICE_INFLIGHT_TIMEOUT_MS;
        if (inFlightFresh || selected.length >= maxPerTick) {
          return n;
        }
        const marked: PendingPostMergeNotice = {
          ...n,
          inFlightSinceMs: now,
          inFlightOwner: flightOwner,
        };
        selected.push(marked);
        mutated = true;
        return marked;
      });
      if (mutated) {
        state.pendingPostMergeNotices = nextQueue;
        saveState(state, lock);
      }
      return selected;
    });

    if (toSend.length === 0) return;

    function resolveOwnerPostMergeTarget(
      noticeTarget: PendingPostMergeNotice["target"],
      ownerConfigTarget: ReleaseTrainRepoConfig["postMergeIntegratorNotice"],
      projectId: string,
    ): { crew: string; memberAddress: string; projectId?: string | null } | null {
      const direct = noticeTarget ?? ownerConfigTarget ?? null;
      if (direct) return direct;
      const runtimeMapped = lookupRuntimeIntegrator(projectId, options.runtimeConfigPath);
      if (runtimeMapped) {
        return {
          crew: runtimeMapped.crew,
          memberAddress: runtimeMapped.memberAddress,
          projectId: runtimeMapped.integratorProjectId,
        };
      }
      return null;
    }

    // Passo 2 (FORA do bloqueio do repositório): enviar cada aviso sem segurar o lock.
    const outcomes: Array<{
      eventKey: string;
      ok: boolean;
      error: string | null;
      attemptAtMs: number;
      immediateAlert?: boolean;
    }> = [];

    for (const notice of toSend) {
      const attemptAtMs = nowMs();
      const target = resolveOwnerPostMergeTarget(
        notice.target,
        params.config.postMergeIntegratorNotice,
        notice.projectId,
      );
      const deliveredLots = notice.deliveredLots ?? [];
      try {
        if (options.onPostMergeNotify) {
          await options.onPostMergeNotify({
            eventKey: notice.eventKey,
            projectId: notice.projectId,
            repo: notice.repo,
            targetBranch: notice.targetBranch,
            domain: notice.domain,
            trainId: notice.trainId,
            compositeSha: notice.compositeSha,
            deliveredLots,
            deliveredAtMs: attemptAtMs,
            target,
          });
        } else if (!target) {
          outcomes.push({
            eventKey: notice.eventKey,
            ok: false,
            error:
              "destino por definir: configura postMergeIntegratorNotice no dono ou no harness-runtime-config.json",
            attemptAtMs,
            immediateAlert: true,
          });
          continue;
        } else if (options.deps?.sendCrew) {
          const res = await options.deps.sendCrew({
            crew: target.crew,
            memberAddress: target.memberAddress,
            projectId: target.projectId ?? notice.projectId,
            manifestPath: notice.manifestPath,
            trainId: notice.trainId,
            mergeKey: notice.eventKey,
            compositeSha: notice.compositeSha,
          });
          if (res && res.ok === false) {
            throw new Error(res.error?.trim() || "sendCrew devolveu ok: false");
          }
        } else {
          throw new Error(
            "aviso pós-fusão não enviado: nenhum canal (onPostMergeNotify/sendCrew) ligado ao motor",
          );
        }
        outcomes.push({ eventKey: notice.eventKey, ok: true, error: null, attemptAtMs });
      } catch (err) {
        const errMsg =
          (err instanceof Error ? err.message : String(err)).trim() ||
          "erro ao enviar aviso pós-fusão";
        outcomes.push({
          eventKey: notice.eventKey,
          ok: false,
          error: errMsg.length > 400 ? errMsg.slice(0, 400) : errMsg,
          attemptAtMs,
        });
      }
    }

    // Passo 3 (sob bloqueio, rápido): persistir resultados e gerir Atenção.
    await withRepoLock(params.repo, params.targetBranch, async (lock) => {
      lock.assertHeld();
      const state = loadOrInitState(
        params.projectId,
        params.projectName,
        params.repo,
        params.targetBranch,
      );
      const queue = state.pendingPostMergeNotices ?? [];
      const notified = new Set<string>(state.notifiedMergeKeys ?? []);
      const outcomeByKey = new Map(outcomes.map((o) => [o.eventKey, o]));
      const alertThreshold = Math.max(1, params.config.postMergeNoticeAlertAfterAttempts ?? 3);
      const remaining: PendingPostMergeNotice[] = [];
      let mutated = false;

      for (const notice of queue) {
        if (notified.has(notice.eventKey)) {
          mutated = true;
          continue;
        }
        const outcome = outcomeByKey.get(notice.eventKey);
        if (!outcome) {
          remaining.push(notice);
          continue;
        }
        mutated = true;
        if (outcome.ok) {
          notified.add(notice.eventKey);
          state.notifiedMergeKeys = [...notified].slice(-100);
          await dismissAttentionKey(
            state,
            lock,
            `release-train-post-merge-notice:${state.projectId}:${notice.eventKey}`,
          );
        } else {
          const target = notice.target ?? params.config.postMergeIntegratorNotice ?? null;
          const updated: PendingPostMergeNotice = {
            ...notice,
            attempts: notice.attempts + 1,
            firstFailedAtMs: notice.firstFailedAtMs ?? outcome.attemptAtMs,
            lastAttemptAtMs: outcome.attemptAtMs,
            lastError: outcome.error,
            inFlightSinceMs: null,
            inFlightOwner: null,
          };
          state.lastNoticeError = updated.lastError;
          if ((outcome.immediateAlert || updated.attempts >= alertThreshold) && !updated.attentionRaised) {
            const targetLabel = target ? target.memberAddress : "integrador do domínio";
            const published = await publishAttentionOnce(state, lock, {
              dedupeKey: `release-train-post-merge-notice:${state.projectId}:${updated.eventKey}`,
              projectId: state.projectId,
              repo: state.repo,
              trainId: updated.trainId,
              title: `Fundido, aviso por entregar a ${targetLabel}`,
              summary: `A fusão ${updated.eventKey} entrou em ${updated.targetBranch}, mas o aviso a ${targetLabel} falhou ${updated.attempts}x: ${updated.lastError}`,
              lotIds: [...updated.deliveredLotIds],
              options: [],
              kind: "blocker",
              severity: "high",
            });
            if (published) {
              updated.attentionRaised = true;
            }
          }
          remaining.push(updated);
        }
      }

      state.pendingPostMergeNotices = remaining;
      if (remaining.length === 0 && mutated) {
        state.lastNoticeError = null;
      }
      if (mutated) {
        saveState(state, lock);
      }
    });
  }

  async function handlePostDeliveryHooks(params: {
    state: RepoQueueState;
    lock: AtomicFileLockHandle;
    projectId: string;
    repo: string;
    targetBranch: string;
    batchDomain: string | null;
    trainId: string;
    manifestPath: string;
    batchLots: readonly QueuedLot[];
    config: ReleaseTrainRepoConfig;
    delivery: TrainDeliveryResult;
    completedAtMs: number;
  }): Promise<void> {
    const {
      state,
      lock,
      projectId,
      repo,
      targetBranch,
      batchDomain,
      trainId,
      manifestPath,
      batchLots,
      config,
      delivery,
      completedAtMs,
    } = params;

    if (delivery.status === "delivered") {
      const guardPrefix = `release-train-guard-refusal:${projectId}:`;
      const staleGuardKeys = (state.emittedAttentionKeys ?? []).filter((k) => k.startsWith(guardPrefix));
      for (const k of staleGuardKeys) {
        await dismissAttentionKey(state, lock, k);
      }
    }

    if (delivery.status === "delivered" && config.prSource.postMergeNoticeDir) {
      const includedSet = new Set(delivery.includedLotIds);
      const deliveredLots = batchLots.filter((lot) => includedSet.has(lot.id));
      writePostMergeNotice({
        noticeDir: config.prSource.postMergeNoticeDir,
        trainId,
        projectId,
        repo,
        targetBranch,
        compositeSha: delivery.compositeSha,
        deliveredLots,
        deliveredAtMs: completedAtMs,
      });
    }

    if (
      delivery.status === "delivered" &&
      (config.postMergeIntegratorNotice || options.onPostMergeNotify || options.deps?.sendCrew)
    ) {
      const includedSet = new Set(delivery.includedLotIds);
      const deliveredLots = batchLots.filter((lot) => includedSet.has(lot.id));
      const eventKey = `${trainId}:${delivery.compositeSha ?? ""}`;
      await enqueuePendingPostMergeNoticeLocked(state, config, lock, {
        eventKey,
        projectId,
        repo,
        targetBranch,
        domain: batchDomain,
        trainId,
        compositeSha: delivery.compositeSha,
        deliveredLotIds: deliveredLots.map((l) => l.id),
        deliveredLots,
        manifestPath,
        target: config.postMergeIntegratorNotice ?? null,
        attempts: 0,
        firstFailedAtMs: null,
        lastAttemptAtMs: null,
        lastError: null,
        attentionRaised: false,
      });
      state.pendingMergeIntent = null;
      saveState(state, lock);
    } else if (state.pendingMergeIntent) {
      state.pendingMergeIntent = null;
      saveState(state, lock);
    }

    if (
      (delivery.status === "failed" ||
        delivery.status === "parked-external" ||
        delivery.status === "parked-flaky-or-budget") &&
      delivery.error &&
      options.attentionSink
    ) {
      const execRec = delivery.lastCommandExecution ?? null;
      const formatAttentionSummary = (baseError: string): string => {
        if (!execRec) return baseError;
        const lines: string[] = [
          baseError,
          `comando: ${execRec.command}`,
          `pasta: ${execRec.cwd}`,
          `rc: ${execRec.rc} | duração: ${execRec.durationMs} ms | motivo: ${execRec.reasonKind}`,
        ];
        if (execRec.nodeVersion) lines.push(`node: ${execRec.nodeVersion}`);
        if (execRec.logPath) lines.push(`log: ${execRec.logPath}`);
        const tailPreview = [...execRec.stderrTail.slice(-5), ...execRec.stdoutTail.slice(-5)].filter(Boolean);
        if (tailPreview.length > 0) {
          lines.push(`saída: ${tailPreview.join(" | ")}`);
        }
        return lines.join("\n");
      };
      const richSummary = formatAttentionSummary(delivery.error);

      if (delivery.evictedLotIds.length > 0) {
        const firstId = delivery.evictedLotIds[0]!;
        const firstLot = batchLots.find((lot) => lot.id === firstId);
        const prLabel = firstLot?.source?.kind === "github-pr" ? `PR #${firstLot.source.prNumber}` : (firstLot?.taskKey ?? firstId);
        await publishAttentionOnce(state, lock, {
          dedupeKey: `release-train-reject:${trainId}:${firstId}`,
          projectId,
          repo,
          trainId,
          title: `${prLabel} recusado na porta de fusão`,
          summary: richSummary,
          lotIds: [...delivery.evictedLotIds],
          options: [],
          kind: "finding",
          severity: "medium",
        });
      } else {
        // HAR-631 / HAR-642: recusa sem expulsão (ex. pre-merge-guard-not-applicable ou timeout) gera 1 Atenção por causa, não por tick.
        const causeCode = execRec?.reasonKind === "timeout"
          ? "verify-timeout"
          : delivery.error.split(":")[0]?.trim() || "guard-refusal";
        await publishAttentionOnce(state, lock, {
          dedupeKey: `release-train-guard-refusal:${projectId}:${causeCode}`,
          projectId,
          repo,
          trainId,
          title: `Porta de fusão bloqueada (${causeCode})`,
          summary: richSummary,
          lotIds: batchLots.map((lot) => lot.id),
          options: [],
          kind: "blocker",
          severity: "high",
        });
      }
    }

    if (delivery.evictedLotIds.length > 0 && options.onLotsEvictedByBisect) {
      const evictedSet = new Set(delivery.evictedLotIds);
      const evictedLots = batchLots.filter((lot) => evictedSet.has(lot.id));
      if (evictedLots.length > 0) {
        try {
          await options.onLotsEvictedByBisect({
            projectId,
            repo,
            trainId,
            evictedLots,
            reason: "bisect-culprit",
          });
        } catch (err) {
          recordNoticeError(state, lock, err);
        }
      }
    }
  }

  async function ingestLot(input: IngestLotInput): Promise<IngestLotResult> {
    const { config } = await resolveProjectConfig(input.projectId);
    const repoDomain = normalizeQueueDomain(config.domain);
    const incomingDomain = normalizeQueueDomain(input.lot.domain);
    if (repoDomain !== null && incomingDomain !== null && incomingDomain !== repoDomain) {
      throw new ReleaseTrainDomainMismatchError(
        repoDomain,
        incomingDomain,
        `Cannot ingest lot "${input.lot.id}" with domain "${incomingDomain}" into project "${input.projectId}" pinned to domain "${repoDomain}"`,
      );
    }
    const effectiveLotDomain = incomingDomain ?? repoDomain;
    const targetBranch = input.targetBranch ?? config.targetBranch;
    const projectName = input.projectName ?? input.projectId;
    const repoTargetHash = computeRepoTargetHash(input.repo, targetBranch);

    return withRepoLock(input.repo, targetBranch, (lock) => {
      registerRepo({
        projectId: input.projectId,
        projectName,
        repo: input.repo,
        targetBranch,
        repoTargetHash,
      });

      const state = loadOrInitState(input.projectId, projectName, input.repo, targetBranch);
      state.domain = repoDomain;
      const existingPending = state.pendingLots.find(
        (lot) => lot.manifestDigest === input.lot.manifestDigest,
      );
      if (existingPending) {
        return {
          ingested: false,
          deduplicated: true,
          lot: existingPending,
          pendingCount: state.pendingLots.length,
        };
      }
      const existingByIdIndex = state.pendingLots.findIndex((lot) => lot.id === input.lot.id);
      if (existingByIdIndex === -1 && state.seenDigests.includes(input.lot.manifestDigest)) {
        const stub: QueuedLot = {
          id: input.lot.id,
          taskKey: input.lot.taskKey,
          baseSha: input.lot.baseSha,
          headSha: input.lot.headSha,
          bundleDigest: input.lot.bundleDigest,
          ownedPaths: [...input.lot.ownedPaths],
          manifestDigest: input.lot.manifestDigest,
          compositeTree: input.lot.compositeTree,
          sealedAtMs: input.lot.sealedAtMs ?? nowMs(),
          files: input.lot.files,
          lines: input.lot.lines,
          urgent: input.lot.urgent,
          mergeTreeOk: null,
          attestation: { trusted: false, canSkipIntermediateSuite: false, reasons: ["already-ingested"] },
          ...(input.lot.source ? { source: input.lot.source } : {}),
        };
        return {
          ingested: false,
          deduplicated: true,
          lot: stub,
          pendingCount: state.pendingLots.length,
        };
      }

      const rawAttestation = verifyLotAttestationChain({
        lot: {
          id: input.lot.id,
          taskKey: input.lot.taskKey,
          manifestDigest: input.lot.manifestDigest,
          compositeTree: input.lot.compositeTree,
          passedCount: input.lot.passedCount,
          c1Count: input.lot.c1Count,
          securityActive: input.lot.securityActive,
          ownedPaths: input.lot.ownedPaths,
          pesado: input.lot.pesado,
          attestation: input.lot.attestation,
        },
        existingLots: state.pendingLots
          .filter((existing) => existing.id !== input.lot.id)
          .map((existing) => ({
            id: existing.id,
            taskKey: existing.taskKey,
            ownedPaths: existing.ownedPaths,
          })),
        trustAnchor: input.trustAnchor,
      });

      const forceUntrusted = input.lot.trusted === false || input.lot.source?.kind === "github-pr";
      const attestation: VerifyLotAttestationResult = forceUntrusted
        ? {
            trusted: false,
            canSkipIntermediateSuite: false,
            reasons: rawAttestation.reasons.includes("untrusted-source")
              ? rawAttestation.reasons
              : [...rawAttestation.reasons, "untrusted-source"],
          }
        : rawAttestation;

      const queuedLot: QueuedLot = {
        id: input.lot.id,
        taskKey: input.lot.taskKey,
        baseSha: input.lot.baseSha,
        headSha: input.lot.headSha,
        bundleDigest: input.lot.bundleDigest,
        ownedPaths: [...input.lot.ownedPaths],
        manifestDigest: input.lot.manifestDigest,
        compositeTree: input.lot.compositeTree,
        sealedAtMs: input.lot.sealedAtMs ?? nowMs(),
        files: input.lot.files,
        lines: input.lot.lines,
        urgent: input.lot.urgent,
        domain: effectiveLotDomain,
        mergeTreeOk: null,
        attestation,
        ...(input.lot.source ? { source: input.lot.source } : {}),
      };

      if (existingByIdIndex >= 0) {
        // Exact-SHA replacement (C2-8): replace stale pending lot for the same PR/id in place.
        state.pendingLots[existingByIdIndex] = queuedLot;
        if (state.pendingProposal?.lotIds.includes(input.lot.id)) {
          state.pendingProposal = null;
        }
      } else {
        state.pendingLots.push(queuedLot);
      }
      state.seenDigests.push(input.lot.manifestDigest);
      if (state.seenDigests.length > 500) {
        state.seenDigests = state.seenDigests.slice(-500);
      }
      if (!state.paused) {
        state.runtimeState = "collecting";
      }
      saveState(state, lock);

      return {
        ingested: true,
        deduplicated: false,
        lot: queuedLot,
        pendingCount: state.pendingLots.length,
      };
    });
  }

  async function evaluateRepo(input: EvaluateRepoInput): Promise<EvaluateRepoResult> {
    const { config, refusedOverrides, configSourceInfo } = await resolveProjectConfig(
      input.projectId,
      input.repoFileConfig,
      input.repo,
    );
    const targetBranch = config.targetBranch;
    const repoKey = computeRepoTargetHash(input.repo, targetBranch);
    let resolvedProjectName = input.projectId;
    let shouldFlushNotices = false;

    const result: EvaluateRepoResult = await withRepoLock(input.repo, targetBranch, async (lock): Promise<EvaluateRepoResult> => {
      const registry = readRegistry();
      const projectName = registry.entries[input.projectId]?.projectName ?? input.projectId;
      resolvedProjectName = projectName;
      registerRepo({
        projectId: input.projectId,
        projectName,
        repo: input.repo,
        targetBranch,
        repoTargetHash: repoKey,
      });

      const state = loadOrInitState(input.projectId, projectName, input.repo, targetBranch);
      await reconcilePendingMergeIntentLocked(state, config, lock);
      if ((state.pendingPostMergeNotices?.length ?? 0) > 0) {
        shouldFlushNotices = true;
      }
      if (state.pendingMergeIntent) {
        lock.assertHeld();
        state.runtimeState = "guard-blocked";
        state.nextWakeAtMs = null;
        saveState(state, lock);
        return {
          action: "wait",
          reason: "pending-merge-intent-unresolved",
          trainId: state.pendingMergeIntent.trainId,
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }
      if (config.mode === "off") {
        lock.assertHeld();
        await options.timerScheduler?.cancelOneShot(repoKey);
        state.nextWakeAtMs = null;
        state.runtimeState = "idle";
        saveState(state, lock);
        return {
          action: "noop",
          reason: "mode-off",
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }

      if (config.paused || state.paused) {
        lock.assertHeld();
        await options.timerScheduler?.cancelOneShot(repoKey);
        state.nextWakeAtMs = null;
        state.runtimeState = "paused";
        saveState(state, lock);
        return {
          action: "noop",
          reason: "paused",
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }

      await checkWaitDurationAlerts(state, lock, input.projectId, input.repo, config);

      if (state.pendingDelivery) {
        const reconciled = await tryConfirmPendingDeliveryLocked(
          state,
          config,
          lock,
        );
        if (!reconciled.confirmed) {
          const pendingSet = new Set(state.pendingDelivery.lotIds);
          const hasNewLots = state.pendingLots.some((lot) => !pendingSet.has(lot.id));
          if (!hasNewLots) {
            saveState(state, lock);
            return {
              action: "wait",
              reason: "pending-pr",
              trainId: state.pendingDelivery.trainId,
              nextWakeAtMs: null,
              refusedOverrides,
            };
          }
        }
      }

      const decision = evaluateWindowDecision({
        pendingLots: toWindowLots(state.pendingLots),
        policy: {
          ...config.window,
          alertAfterPendingLots: config.localTruthGuard.alertAfterPendingLots,
          alertAfterMinutes: config.localTruthGuard.alertAfterMinutes,
        },
        riskPolicy: config.risk,
        activeRepoRuns: input.activeRepoRuns,
        nowMs: nowMs(),
        blackoutWindows: config.blackoutWindows,
      });

      state.localTruthAlert = decision.localTruthAlert;
      state.nextWakeAtMs = decision.nextWakeAtMs;

      if (decision.action === "wait") {
        state.runtimeState =
          decision.reason === "empty"
            ? "idle"
            : decision.reason === "blackout"
              ? "guard-blocked"
              : "collecting";
        if (decision.nextWakeAtMs !== null) {
          lock.assertHeld();
          await options.timerScheduler?.scheduleOneShot(decision.nextWakeAtMs, repoKey);
        } else {
          lock.assertHeld();
          await options.timerScheduler?.cancelOneShot(repoKey);
        }
        saveState(state, lock);
        return {
          action: "wait",
          reason: decision.reason,
          decision,
          nextWakeAtMs: decision.nextWakeAtMs,
          refusedOverrides,
        };
      }

      // decision.action === "dispatch"
      const batchIds = new Set(decision.batch.map((lot) => lot.id));
      const dispatchedLots = state.pendingLots.filter((lot) => batchIds.has(lot.id));
      // HAR-602: na porta unitária (modo auto) entrega-se 1 PR de cada vez, sem agrupar.
      const batchLots =
        config.mode === "auto"
          ? selectUnitGateBatch({
              repo: input.repo,
              baseSha: resolveBaseSha(input.repo, targetBranch, config.remote, input.baseSha),
              lots: dispatchedLots,
              config,
              gitRunner,
            })
          : dispatchedLots;
      const batchDomain = normalizeQueueDomain(batchLots[0]?.domain) ?? normalizeQueueDomain(config.domain);
      const effectiveConfig: ReleaseTrainRepoConfig =
        batchDomain !== config.domain ? { ...config, domain: batchDomain } : config;
      const trainId = computeDeterministicTrainId(input.repo, targetBranch, batchLots);
      const dedupeKey = `release-train:${trainId}`;

      if (config.mode === "propose") {
        lock.assertHeld();
        await options.timerScheduler?.cancelOneShot(repoKey);
        state.nextWakeAtMs = null;
        state.runtimeState = "collecting";

        // BBP-204: ensaio real das guardas de pré-fusão (sem fundir, sem push, sem tocar no remoto).
        const rehearsalConfigured =
          effectiveConfig.autoIntegrationSwitchPath !== null ||
          effectiveConfig.excludeMigrationPaths.length > 0 ||
          effectiveConfig.preMergeCommand !== null;
        const rehearsalBaseSha = resolveBaseSha(input.repo, targetBranch, config.remote, input.baseSha);
        const guardsFingerprint = JSON.stringify({
          sw: effectiveConfig.autoIntegrationSwitchPath,
          mig: effectiveConfig.excludeMigrationPaths,
          cmd: effectiveConfig.preMergeCommand,
          pg: effectiveConfig.preMergeGuards,
          pr: effectiveConfig.prSource,
          rq: effectiveConfig.requirePreMergeGuards,
        });
        const prevRehearsal = state.lastProposeRehearsal ?? null;
        // A deduplicação da Atenção (pendingProposal) é independente da validade do ensaio:
        // só se reutiliza o ensaio verde para o mesmo comboio, a mesma base e as mesmas guardas.
        const alreadyProvenOk =
          prevRehearsal !== null &&
          prevRehearsal.dedupeKey === dedupeKey &&
          prevRehearsal.baseSha === rehearsalBaseSha &&
          prevRehearsal.guardsFingerprint === guardsFingerprint &&
          Object.values(state.lastGuardResults ?? {}).length > 0 &&
          Object.values(state.lastGuardResults ?? {}).every((g) => g.ok);
        if (rehearsalConfigured && batchLots.length === 1 && !alreadyProvenOk) {
          lock.assertHeld();
          const rehearsal = await runProposeGuardsDryRun({
            repo: input.repo,
            trainId,
            baseSha: rehearsalBaseSha,
            lots: batchLots,
            config: effectiveConfig,
            logsDir: join(repoDir(input.repo, targetBranch), "logs"),
            gitRunner,
            nowMs,
            deps: options.deps,
          });
          const nextGuards: Record<string, ReleaseTrainGuardExecutionResult> = {
            ...(state.lastGuardResults ?? {}),
          };
          for (const gr of rehearsal.guardResults) nextGuards[gr.id] = gr;
          state.lastGuardResults = nextGuards;
          state.lastProposeRehearsal = rehearsal.ok
            ? { dedupeKey, baseSha: rehearsalBaseSha, guardsFingerprint }
            : null;
          if (!rehearsal.ok) {
            // Falha real registada; nada avança nem é fundido e a fila fica intacta (sem expulsar lotes).
            state.runtimeState = "guard-blocked";
            saveState(state, lock);
            return {
              action: "noop",
              reason: rehearsal.reason ?? "propose-guards-failed",
              decision,
              trainId,
              nextWakeAtMs: null,
              refusedOverrides,
            };
          }
        }

        if (state.pendingProposal?.dedupeKey !== dedupeKey) {
          lock.assertHeld();
          await options.attentionSink?.publish({
            dedupeKey,
            projectId: input.projectId,
            repo: input.repo,
            trainId,
            title: `Release train ready (${batchLots.length} lots)`,
            summary: `Lots: ${batchLots.map((l) => l.taskKey).join(", ")}`,
            lotIds: batchLots.map((l) => l.id),
            options: [
              { key: "a", label: "Aprovar comboio", recommended: true },
              { key: "b", label: "Pausar comboio" },
            ],
          });
          state.pendingProposal = {
            trainId,
            dedupeKey,
            lotIds: batchLots.map((l) => l.id),
            createdAtMs: nowMs(),
          };
        }

        saveState(state, lock);
        return {
          action: "proposed",
          reason: decision.reason,
          decision,
          trainId,
          dedupeKey,
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }

      // config.mode === "auto"
      const missingGuardsReason = missingRequiredPreMergeGuardsReason(effectiveConfig);
      if (missingGuardsReason) {
        lock.assertHeld();
        await options.timerScheduler?.cancelOneShot(repoKey);
        state.nextWakeAtMs = null;
        state.runtimeState = "guard-blocked";
        saveState(state, lock);
        return {
          action: "noop",
          reason: missingGuardsReason,
          decision,
          trainId,
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }

      const preflightBaseSha = resolveBaseSha(input.repo, targetBranch, config.remote, input.baseSha);
      if (configSourceInfo?.sha) {
        for (const lot of batchLots) {
          lot.configSha = configSourceInfo.sha;
        }
      }
      const configBinding = verifyConfigUnchangedAtBaseSha(input.repo, config, configSourceInfo, preflightBaseSha);
      if (!configBinding.ok) {
        lock.assertHeld();
        await options.timerScheduler?.cancelOneShot(repoKey);
        state.nextWakeAtMs = null;
        state.runtimeState = "guard-blocked";
        state.lastRejection = {
          lotId: batchLots[0]?.id ?? trainId,
          taskKey: batchLots[0]?.taskKey ?? trainId,
          prNumber: batchLots[0]?.source?.kind === "github-pr" ? batchLots[0].source.prNumber : null,
          reason: configBinding.reason,
          atMs: nowMs(),
        };
        saveState(state, lock);
        return {
          action: "noop",
          reason: configBinding.reason,
          decision,
          trainId,
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }
      const untrustedGuard = checkUntrustedLotsWithoutVerify({
        repo: input.repo,
        baseSha: preflightBaseSha,
        lots: batchLots,
        config,
        gitRunner,
      });
      if (untrustedGuard.blocked) {
        lock.assertHeld();
        await options.timerScheduler?.cancelOneShot(repoKey);
        state.nextWakeAtMs = null;
        state.runtimeState = "guard-blocked";
        saveState(state, lock);
        return {
          action: "noop",
          reason: untrustedGuard.reason ?? "untrusted-lot-without-verify-command",
          decision,
          trainId,
          nextWakeAtMs: null,
          refusedOverrides,
        };
      }

      lock.assertHeld();
      await options.timerScheduler?.cancelOneShot(repoKey);
      state.nextWakeAtMs = null;
      state.runtimeState = "verifying";
      saveState(state, lock);

      const baseSha = preflightBaseSha;
      const manifestPath = join(repoDir(input.repo, targetBranch), "manifests", `${trainId}.json`);
      const logsDir = join(repoDir(input.repo, targetBranch), "logs");
      lock.assertHeld();
      const delivery = await executeTrainDelivery({
        projectId: input.projectId,
        repo: input.repo,
        baseSha,
        trainId,
        lots: batchLots,
        config: effectiveConfig,
        manifestPath,
        logsDir,
        deps: { ...options.deps, nowMs },
        assertLockHeld: () => lock.assertHeld(),
        onBeforePromote: (intent) => {
          if (!effectiveConfig.postMergeIntegratorNotice && !options.onPostMergeNotify && !options.deps?.sendCrew) return;
          lock.assertHeld();
          const nextEventKey = `${intent.trainId}:${intent.compositeSha}`;
          if (
            state.pendingMergeIntent &&
            state.pendingMergeIntent.eventKey !== nextEventKey &&
            state.pendingMergeIntent.trainId !== intent.trainId
          ) {
            throw new Error(
              `pending-merge-intent-unresolved: não é permitido substituir intenção ${state.pendingMergeIntent.eventKey} por ${nextEventKey}`,
            );
          }
          const includedIds = new Set(intent.includedLots.map((l) => l.id));
          const includedQueued = batchLots.filter((l) => includedIds.has(l.id));
          state.pendingMergeIntent = {
            eventKey: nextEventKey,
            projectId: input.projectId,
            repo: input.repo,
            targetBranch,
            domain: batchDomain,
            trainId: intent.trainId,
            compositeSha: intent.compositeSha,
            deliveredLotIds: includedQueued.map((l) => l.id),
            deliveredLots: includedQueued,
            manifestPath,
            target: effectiveConfig.postMergeIntegratorNotice ?? null,
            recordedAtMs: nowMs(),
          };
          saveState(state, lock);
        },
      });

      lock.assertHeld();
      const completedAtMs = nowMs();
      applyDeliveryOutcome(state, batchLots, effectiveConfig, delivery, completedAtMs);
      saveState(state, lock);

      await handlePostDeliveryHooks({
        state,
        lock,
        projectId: input.projectId,
        repo: input.repo,
        targetBranch,
        batchDomain,
        trainId,
        manifestPath,
        batchLots,
        config: effectiveConfig,
        delivery,
        completedAtMs,
      });

      if ((state.pendingPostMergeNotices?.length ?? 0) > 0) {
        shouldFlushNotices = true;
      }

      return {
        action: "executed",
        reason: decision.reason,
        domain: batchDomain,
        decision,
        trainId,
        delivery,
        nextWakeAtMs: state.nextWakeAtMs,
        refusedOverrides,
      };
    });

    if (shouldFlushNotices) {
      await flushPendingPostMergeNoticesUnlocked({
        projectId: input.projectId,
        projectName: resolvedProjectName,
        repo: input.repo,
        targetBranch,
        config,
      });
    }

    return result;
  }

  async function composeDryRun(input: ComposeDryRunInput): Promise<ComposeTrainResult> {
    const { config } = await resolveProjectConfig(input.projectId);
    const entry = resolveRepoEntry(input.projectId, input.repo, config.targetBranch);
    return withRepoLock(entry.repo, entry.targetBranch, () => {
      const state = loadOrInitState(
        input.projectId,
        entry.projectName,
        entry.repo,
        entry.targetBranch,
      );
      const trainId = computeDeterministicTrainId(entry.repo, entry.targetBranch, state.pendingLots);
      return composeTrainInObjectStore({
        repo: entry.repo,
        baseSha: input.baseSha,
        lots: state.pendingLots,
        trainId,
        gitRunner,
      });
    });
  }

  async function tryConfirmPendingDeliveryLocked(
    state: RepoQueueState,
    config: ReleaseTrainRepoConfig,
    lock: AtomicFileLockHandle,
    explicitMergedSha?: string,
  ): Promise<ConfirmPendingDeliveryResult> {
    const pending = state.pendingDelivery;
    if (!pending) {
      return {
        confirmed: false,
        reason: "no-pending-delivery",
        deliveredLotIds: [],
        localSync: null,
      };
    }

    let isConfirmed = false;
    const pendingLotMap = new Map(state.pendingLots.map((lot) => [lot.id, lot]));
    const pendingLots = pending.lotIds
      .map((id) => pendingLotMap.get(id))
      .filter((lot): lot is QueuedLot => Boolean(lot));
    const isAncestor = (ancestor: string, descendant: string): boolean =>
      gitRunner(state.repo, ["merge-base", "--is-ancestor", ancestor, descendant]).status === 0;
    const isBurst = pending.strategy === "streaming-train-burst-prs";
    let burstChanged = false;
    if (explicitMergedSha && /^[0-9a-f]{40}$/i.test(explicitMergedSha)) {
      const sha = explicitMergedSha.toLowerCase();
      if (isBurst) {
        // Burst: one SHA can only prove the PR(s) it contains, never the whole train.
        if (isShaInTargetBranch(state.repo, state.targetBranch, config.remote, sha)) {
          for (const pr of pending.pullRequests) {
            if (pr.merged) continue;
            const prLots = pr.lotIds.map((id) => pendingLotMap.get(id));
            const contained =
              pr.mergeCommitSha?.toLowerCase() === sha ||
              (prLots.length > 0 &&
                prLots.every((lot) => lot !== undefined && isAncestor(lot.headSha, sha)));
            if (contained) {
              pr.merged = true;
              pr.mergeCommitSha = sha;
              burstChanged = true;
            }
          }
        }
      } else {
        // The SHA must belong to THIS pending delivery, not just be any commit on the target branch.
        const known = new Set<string>();
        if (pending.compositeSha) known.add(pending.compositeSha.toLowerCase());
        for (const pr of pending.pullRequests) {
          if (pr.mergeCommitSha) known.add(pr.mergeCommitSha.toLowerCase());
        }
        const bound =
          known.has(sha) ||
          (pending.compositeSha ? isAncestor(pending.compositeSha, sha) : false) ||
          (pendingLots.length > 0 &&
            pendingLots.length === pending.lotIds.length &&
            pendingLots.every((lot) => isAncestor(lot.headSha, sha)));
        if (bound) {
          isConfirmed = isShaInTargetBranch(state.repo, state.targetBranch, config.remote, sha);
        }
      }
    }

    if (!isConfirmed && pending.compositeSha && pending.strategy === "streaming-train-pr") {
      isConfirmed = isShaInTargetBranch(state.repo, state.targetBranch, config.remote, pending.compositeSha);
    }

    if (!isConfirmed && pending.pullRequests.length > 0 && options.deps?.ensurePullRequest) {
      let allMerged = true;
      for (const pr of pending.pullRequests) {
        if (pr.merged) continue;
        const checked = await options.deps.ensurePullRequest({
          repo: state.repo,
          remote: config.remote,
          baseBranch: state.targetBranch,
          headBranch: pr.headBranch,
          trainId: pending.trainId,
          strategy:
            pending.strategy === "streaming-train-burst-prs"
              ? "streaming-train-burst-prs"
              : "streaming-train-pr",
          lotIds: pr.lotIds,
          title: `Release train ${pending.trainId}`,
          body: `Release train ${pending.trainId}`,
        });
        if (checked.ok && checked.merged) {
          pr.merged = true;
          pr.mergeCommitSha = checked.mergeCommitSha;
          burstChanged = true;
        } else {
          allMerged = false;
        }
      }
      if (allMerged) {
        isConfirmed = true;
      }
    }

    if (isBurst && pending.pullRequests.length > 0) {
      isConfirmed = pending.pullRequests.every((pr) => pr.merged === true);
    }

    if (!isConfirmed) {
      pending.updatedAtMs = nowMs();
      if (burstChanged) saveState(state, lock);
      return {
        confirmed: false,
        reason: "awaiting-merge",
        trainId: pending.trainId,
        deliveredLotIds: [],
        localSync: null,
      };
    }

    lock.assertHeld();
    let localSync: SyncLocalCheckoutResult | null = null;
    if (config.postReleaseLocalSync.enabled) {
      localSync = syncLocalCheckoutFfOnly({
        repo: state.repo,
        targetBranch: state.targetBranch,
        remote: config.remote,
        gitRunner,
      });
    }

    const pendingIdSet = new Set(pending.lotIds);
    const deliveredLots = state.pendingLots.filter((lot) => pendingIdSet.has(lot.id));
    const confirmedAtMs = nowMs();
    recordConfirmedDelivery(state, deliveredLots, pending.strategy, localSync, confirmedAtMs);
    saveState(state, lock);

    if (config.prSource.postMergeNoticeDir) {
      writePostMergeNotice({
        noticeDir: config.prSource.postMergeNoticeDir,
        trainId: pending.trainId,
        projectId: state.projectId,
        repo: state.repo,
        targetBranch: state.targetBranch,
        compositeSha: pending.compositeSha,
        deliveredLots,
        deliveredAtMs: confirmedAtMs,
      });
    }

    return {
      confirmed: true,
      reason: "confirmed",
      trainId: pending.trainId,
      deliveredLotIds: deliveredLots.map((lot) => lot.id),
      localSync,
    };
  }

  async function confirmPendingDelivery(
    input: ConfirmPendingDeliveryInput,
  ): Promise<ConfirmPendingDeliveryResult> {
    const { config } = await resolveProjectConfig(input.projectId);
    const entry = resolveRepoEntry(input.projectId, input.repo, config.targetBranch);
    return withRepoLock(entry.repo, entry.targetBranch, async (lock) => {
      const state = loadOrInitState(
        input.projectId,
        entry.projectName,
        entry.repo,
        entry.targetBranch,
      );
      if (input.trainId && state.pendingDelivery && state.pendingDelivery.trainId !== input.trainId) {
        return {
          confirmed: false,
          reason: "train-id-mismatch",
          trainId: state.pendingDelivery.trainId,
          deliveredLotIds: [],
          localSync: null,
        };
      }
      const res = await tryConfirmPendingDeliveryLocked(state, config, lock, input.mergedSha);
      if (!res.confirmed && state.pendingDelivery) {
        saveState(state, lock);
      }
      return res;
    });
  }

  async function flushNow(input: FlushNowInput): Promise<TrainDeliveryResult> {
    const entry = resolveRepoEntry(input.projectId, input.repo);
    const { config, configSourceInfo } = await resolveProjectConfig(input.projectId, input.repoFileConfig, entry.repo);
    const targetBranch = config.targetBranch;
    const repoKey = computeRepoTargetHash(entry.repo, targetBranch);

    let shouldFlushNotices = false;
    const deliveryResult: TrainDeliveryResult = await withRepoLock(entry.repo, targetBranch, async (lock): Promise<TrainDeliveryResult> => {
      lock.assertHeld();
      await options.timerScheduler?.cancelOneShot(repoKey);
      const state = loadOrInitState(
        input.projectId,
        entry.projectName,
        entry.repo,
        targetBranch,
      );
      await reconcilePendingMergeIntentLocked(state, config, lock);
      if ((state.pendingPostMergeNotices?.length ?? 0) > 0) {
        shouldFlushNotices = true;
      }
      if (state.pendingMergeIntent) {
        state.runtimeState = "guard-blocked";
        state.nextWakeAtMs = null;
        saveState(state, lock);
        return {
          status: "parked-external",
          executorKind: config.deliveryExecutor.kind,
          trainId: state.pendingMergeIntent.trainId,
          domain: state.pendingMergeIntent.domain,
          includedLotIds: [],
          evictedLotIds: [],
          deferredLotIds: state.pendingLots.map((l) => l.id),
          mainConflictLotIds: [],
          compositeSha: null,
          compositeTree: null,
          trainRef: null,
          localSync: null,
          verifyAttempts: 0,
          bisectionSteps: 0,
          durationMs: 0,
          error: `pending-merge-intent-unresolved: reconciliação pós-fusão pendente para ${state.pendingMergeIntent.eventKey}`,
        };
      }

      let batchLots = [...state.pendingLots];
      if (input.forceApproveProposal && state.pendingProposal) {
        const proposedSet = new Set(state.pendingProposal.lotIds);
        const matched = state.pendingLots.filter((lot) => proposedSet.has(lot.id));
        if (matched.length > 0) batchLots = matched;
      }

      // Enforce domain isolation on flush: never mix lots from different domains in one train.
      const requestedDomain = normalizeQueueDomain(input.domain);
      if (requestedDomain !== null) {
        batchLots = batchLots.filter((lot) => normalizeQueueDomain(lot.domain) === requestedDomain);
      } else if (batchLots.length > 1) {
        const oldestDomain = normalizeQueueDomain(batchLots[0]?.domain);
        batchLots = batchLots.filter((lot) => normalizeQueueDomain(lot.domain) === oldestDomain);
      }

      const batchDomain =
        requestedDomain ??
        normalizeQueueDomain(batchLots[0]?.domain) ??
        normalizeQueueDomain(config.domain);
      const effectiveConfig: ReleaseTrainRepoConfig =
        batchDomain !== config.domain ? { ...config, domain: batchDomain } : config;

      if (batchLots.length === 0) {
        state.nextWakeAtMs = null;
        state.runtimeState = state.paused ? "paused" : "idle";
        saveState(state, lock);
        return {
          status: "no-op",
          executorKind: effectiveConfig.deliveryExecutor.kind,
          trainId: `tr-empty-${nowMs()}`,
          domain: batchDomain,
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
        };
      }

      const trainId = computeDeterministicTrainId(entry.repo, targetBranch, batchLots);
      const baseSha = resolveBaseSha(entry.repo, targetBranch, config.remote, input.baseSha);
      if (configSourceInfo?.sha) {
        for (const lot of batchLots) {
          lot.configSha = configSourceInfo.sha;
        }
      }
      const configBinding = verifyConfigUnchangedAtBaseSha(entry.repo, config, configSourceInfo, baseSha);
      if (!configBinding.ok) {
        state.runtimeState = "guard-blocked";
        state.lastRejection = {
          lotId: batchLots[0]?.id ?? trainId,
          taskKey: batchLots[0]?.taskKey ?? trainId,
          prNumber: batchLots[0]?.source?.kind === "github-pr" ? batchLots[0].source.prNumber : null,
          reason: configBinding.reason,
          atMs: nowMs(),
        };
        saveState(state, lock);
        return {
          status: "failed",
          executorKind: config.deliveryExecutor.kind,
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
          durationMs: 0,
          error: configBinding.reason,
        };
      }
      const untrustedGuard = checkUntrustedLotsWithoutVerify({
        repo: entry.repo,
        baseSha,
        lots: batchLots,
        config,
        gitRunner,
      });
      if (untrustedGuard.blocked) {
        state.runtimeState = "guard-blocked";
        saveState(state, lock);
        return {
          status: "failed",
          executorKind: config.deliveryExecutor.kind,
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
          durationMs: 0,
          error: untrustedGuard.reason ?? "untrusted-lot-without-verify-command",
        };
      }

      const manifestPath = join(repoDir(entry.repo, targetBranch), "manifests", `${trainId}.json`);
      const logsDir = join(repoDir(entry.repo, targetBranch), "logs");
      lock.assertHeld();
      const delivery = await executeTrainDelivery({
        projectId: input.projectId,
        repo: entry.repo,
        baseSha,
        trainId,
        lots: batchLots,
        config: effectiveConfig,
        manifestPath,
        logsDir,
        deps: { ...options.deps, nowMs },
        assertLockHeld: () => lock.assertHeld(),
        onBeforePromote: (intent) => {
          if (!effectiveConfig.postMergeIntegratorNotice && !options.onPostMergeNotify && !options.deps?.sendCrew) return;
          lock.assertHeld();
          const nextEventKey = `${intent.trainId}:${intent.compositeSha}`;
          if (
            state.pendingMergeIntent &&
            state.pendingMergeIntent.eventKey !== nextEventKey &&
            state.pendingMergeIntent.trainId !== intent.trainId
          ) {
            throw new Error(
              `pending-merge-intent-unresolved: não é permitido substituir intenção ${state.pendingMergeIntent.eventKey} por ${nextEventKey}`,
            );
          }
          const includedIds = new Set(intent.includedLots.map((l) => l.id));
          const includedQueued = batchLots.filter((l) => includedIds.has(l.id));
          state.pendingMergeIntent = {
            eventKey: nextEventKey,
            projectId: input.projectId,
            repo: entry.repo,
            targetBranch,
            domain: batchDomain,
            trainId: intent.trainId,
            compositeSha: intent.compositeSha,
            deliveredLotIds: includedQueued.map((l) => l.id),
            deliveredLots: includedQueued,
            manifestPath,
            target: effectiveConfig.postMergeIntegratorNotice ?? null,
            recordedAtMs: nowMs(),
          };
          saveState(state, lock);
        },
      });

      lock.assertHeld();
      const completedAtMs = nowMs();
      applyDeliveryOutcome(state, batchLots, effectiveConfig, delivery, completedAtMs);
      saveState(state, lock);

      await handlePostDeliveryHooks({
        state,
        lock,
        projectId: input.projectId,
        repo: entry.repo,
        targetBranch,
        batchDomain,
        trainId,
        manifestPath,
        batchLots,
        config: effectiveConfig,
        delivery,
        completedAtMs,
      });

      if ((state.pendingPostMergeNotices?.length ?? 0) > 0) {
        shouldFlushNotices = true;
      }

      return delivery;
    });

    if (shouldFlushNotices) {
      await flushPendingPostMergeNoticesUnlocked({
        projectId: input.projectId,
        projectName: entry.projectName,
        repo: entry.repo,
        targetBranch,
        config,
      });
    }

    return deliveryResult;
  }

  async function pauseRepo(projectId: string, repo?: string): Promise<void> {
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    const repoKey = computeRepoTargetHash(entry.repo, entry.targetBranch);
    await withRepoLock(entry.repo, entry.targetBranch, async (lock) => {
      lock.assertHeld();
      await options.timerScheduler?.cancelOneShot(repoKey);
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      state.paused = true;
      state.runtimeState = "paused";
      state.nextWakeAtMs = null;
      saveState(state, lock);
    });
  }

  async function resumeRepo(projectId: string, repo?: string): Promise<void> {
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    await withRepoLock(entry.repo, entry.targetBranch, async (lock) => {
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      state.paused = false;
      if (state.pendingMergeIntent) {
        const key = `release-train-reconcile-exhausted:${projectId}:${state.pendingMergeIntent.eventKey}`;
        state.pendingMergeIntent = { ...state.pendingMergeIntent, reconcileFailures: 0 };
        await dismissAttentionKey(state, lock, key);
      }
      state.runtimeState = state.pendingLots.length > 0 ? "collecting" : "idle";
      saveState(state, lock);
    });
  }

  async function evictStalePrLots(
    projectId: string,
    staleIds: readonly string[],
    repo?: string,
  ): Promise<{ evictedIds: string[]; remainingCount: number }> {
    if (staleIds.length === 0) {
      const status = await getStatus(projectId);
      return { evictedIds: [], remainingCount: status.trains[0]?.collected ?? 0 };
    }
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    const staleSet = new Set(staleIds);
    return withRepoLock(entry.repo, entry.targetBranch, (lock) => {
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      const evictedIds: string[] = [];
      state.pendingLots = state.pendingLots.filter((lot) => {
        if (staleSet.has(lot.id)) {
          evictedIds.push(lot.id);
          return false;
        }
        return true;
      });
      if (state.pendingProposal && state.pendingProposal.lotIds.some((id) => staleSet.has(id))) {
        state.pendingProposal = null;
      }
      if (state.pendingLots.length === 0 && !state.paused) {
        state.runtimeState = "idle";
        state.nextWakeAtMs = null;
      }
      if (evictedIds.length > 0) {
        saveState(state, lock);
      }
      return { evictedIds, remainingCount: state.pendingLots.length };
    });
  }

  async function setWaitingOutdatedPrs(
    projectId: string,
    waiting: readonly WaitingOutdatedPr[],
    repo?: string,
    prUpdateStates?: readonly PrUpdateState[],
  ): Promise<void> {
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    await withRepoLock(entry.repo, entry.targetBranch, (lock) => {
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      const prevByKey = new Map<string, WaitingOutdatedPr>();
      for (const prev of state.waitingOutdatedPrs ?? []) {
        prevByKey.set(`${prev.prNumber}:${prev.phase ?? "outdated"}`, prev);
      }
      const now = nowMs();
      state.waitingOutdatedPrs = waiting.map((w) => {
        const prev = prevByKey.get(`${w.prNumber}:${w.phase ?? "outdated"}`);
        return {
          ...w,
          firstWaitingAtMs: w.firstWaitingAtMs ?? prev?.firstWaitingAtMs ?? now,
        };
      });
      if (prUpdateStates !== undefined) {
        state.prUpdateStates = prUpdateStates.map((s) => ({ ...s }));
      }
      saveState(state, lock);
    });
  }

  async function excludeLot(projectId: string, lotId: string, repo?: string): Promise<boolean> {
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    return withRepoLock(entry.repo, entry.targetBranch, (lock) => {
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      const before = state.pendingLots.length;
      state.pendingLots = state.pendingLots.filter((lot) => lot.id !== lotId);
      if (state.pendingProposal?.lotIds.includes(lotId)) {
        state.pendingProposal = null;
      }
      if (state.pendingLots.length === 0 && !state.paused) {
        state.runtimeState = "idle";
        state.nextWakeAtMs = null;
      }
      saveState(state, lock);
      return state.pendingLots.length < before;
    });
  }

  async function promoteLot(projectId: string, lotId: string, repo?: string): Promise<boolean> {
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    return withRepoLock(entry.repo, entry.targetBranch, (lock) => {
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      const target = state.pendingLots.find((lot) => lot.id === lotId);
      if (!target) return false;
      target.urgent = true;
      saveState(state, lock);
      return true;
    });
  }

  async function dismissInactiveAttention(
    openKeys: ReadonlySet<string>,
    dismiss: (keys: ReadonlySet<string>, note: string) => Promise<void>,
  ): Promise<void> {
    if (openKeys.size === 0) return;
    const isOff = async ({ projectId, repo, targetBranch }: RepoRegistryEntry): Promise<boolean> => {
      const owner = (await options.getConfig()).projects[projectId] ?? createDefaultRepoConfig();
      if (targetBranch !== owner.targetBranch) return false;
      // The owner's mode is a ceiling. Proving it is off does not require polling Git or the PR source.
      if (owner.mode === "off") return true;
      if (owner.configSource !== "worktree") return false;
      const local = loadRepoReleaseTrainFile(repo, { configSource: owner.configSource, gitRunner });
      return resolveEffectiveRepoConfig(owner, local).config.mode === "off";
    };
    const rejections = [...openKeys].filter((key) => key.startsWith("release-train-reject:"));
    const registry = readRegistry();
    await Promise.all(Object.values(registry.entries).map(async (entry) => {
      const { projectId, repo, targetBranch } = entry;
      const queuePath = stateFilePath(repo, targetBranch);
      const projectKeys = [...openKeys].filter((key) =>
        key.startsWith(`release-train-guard-refusal:${projectId}:`)
        || key.startsWith(`release-train-wait-timeout:${projectId}:`));
      const matchingKeys = (state: RepoQueueState | null) => [
        ...projectKeys,
        ...rejections.filter((key) => {
          if (state?.emittedAttentionKeys?.includes(key)) return true;
          // Old refusal keys had no project and their emission ledger can be rotated away.
          const match = /^release-train-reject:(tr-[0-9a-f]{12}):(.+)$/.exec(key);
          if (!match) return false;
          const [, trainId, lotId] = match;
          const path = join(repoDir(repo, targetBranch), "manifests", `${trainId}.json`);
          const manifest = readJsonIfExists<TrainManifestPayload>(path);
          return manifest?.version === 1 && manifest.trainId === trainId && manifest.projectId === projectId
            && manifest.repo === repo && manifest.targetBranch === targetBranch
            && Array.isArray(manifest.lots) && manifest.lots.some((lot) => lot?.id === lotId);
        }),
      ];
      try {
        if (projectKeys.length === 0 && rejections.length === 0) return;
        if (!(await isOff(entry))) return;
        if (matchingKeys(readJsonIfExists<RepoQueueState>(queuePath)).length === 0) return;

        await withRepoLock(repo, targetBranch, async (lock) => {
          const state = readJsonIfExists<RepoQueueState>(queuePath);
          if (state?.version !== 1 || state.projectId !== projectId || state.repo !== repo
            || state.targetBranch !== targetBranch
            || !Array.isArray(state.pendingLots) || state.pendingLots.length !== 0
            || (state.waitingOutdatedPrs !== undefined
              && (!Array.isArray(state.waitingOutdatedPrs) || state.waitingOutdatedPrs.length !== 0))
            || state.pendingDelivery || state.pendingMergeIntent || state.pendingProposal
            || state.runtimeState === "verifying") return;
          if (!(await isOff(entry))) return;
          const keys = new Set(matchingKeys(state));
          if (keys.size === 0) return;
          lock.assertHeld();
          await dismiss(keys, `Modo efectivo off, fila vazia (${projectId}, ${targetBranch}).`);
          const emitted = state.emittedAttentionKeys ?? [];
          const remaining = emitted.filter((key) => !keys.has(key));
          if (remaining.length !== emitted.length) {
            state.emittedAttentionKeys = remaining;
            saveState(state, lock);
          }
        });
      } catch {
        // An unavailable configuration or queue is not proof of recovery.
      }
    }));
  }

  async function getStatus(
    projectId?: string,
    filter?: { domain?: string },
  ): Promise<ReleaseTrainStatusSummary> {
    const store = await options.getConfig();
    const routingStore = options.getDeliveryRouting ? await options.getDeliveryRouting() : null;
    const registry = readRegistry();
    const projectIds = new Set<string>([
      ...Object.keys(registry.entries),
      ...Object.keys(store.projects),
    ]);
    const targetIds = projectId ? [projectId] : [...projectIds];
    const filterDomain = normalizeQueueDomain(filter?.domain);
    const now = nowMs();

    const trains: ReleaseTrainStatusEntry[] = [];
    let earliestWake: number | null = null;

    for (const pid of targetIds) {
      const reg = registry.entries[pid];
      const cfg = store.projects[pid] ?? createDefaultRepoConfig();
      const entryDomain =
        normalizeQueueDomain(cfg.domain) ??
        normalizeQueueDomain(routingStore?.projects[pid]?.domain);
      const repo = reg?.repo ?? "";
      const targetBranch = cfg.targetBranch;
      // HAR-602 / HAR-638: o modo mostrado é o efectivo (o menor entre dono e `.bb/release-train.json`),
      // lido da fonte configurada (`target-ref` na ponta de origin/<targetBranch> ou `worktree`).
      let effectiveMode = cfg.mode;
      let configSourceInfo: RepoConfigSourceInfo | null = null;
      let refusedOverrides: string[] = [];
      if (repo) {
        try {
          const loaded = loadRepoReleaseTrainConfig(repo, {
            configSource: cfg.configSource,
            remote: cfg.remote,
            targetBranch,
            gitRunner,
            cacheTtlMs: DEFAULT_STATUS_CONFIG_CACHE_TTL_MS,
            nowMs,
          });
          configSourceInfo = loaded.info;
          const resolved = resolveEffectiveRepoConfig(cfg, loaded.config);
          effectiveMode = resolved.config.mode;
          refusedOverrides = resolved.refusedOverrides;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const ref = err instanceof ReleaseTrainRepoConfigError ? err.ref : `${cfg.remote}/${targetBranch}`;
          const sha = err instanceof ReleaseTrainRepoConfigError ? err.sha : null;
          configSourceInfo = {
            source: cfg.configSource,
            ref,
            sha,
            shortSha: sha ? sha.slice(0, 12) : null,
            fileFound: false,
            localHeadSha: null,
            localBehindBy: null,
            error: message,
            summary: `Erro ao ler config: ${message}`,
          };
        }
      }
      const state = repo
        ? loadOrInitState(pid, reg?.projectName ?? pid, repo, targetBranch)
        : {
            version: 1 as const,
            projectId: pid,
            projectName: pid,
            domain: entryDomain,
            repo: "",
            targetBranch,
            paused: cfg.paused,
            runtimeState: cfg.paused ? ("paused" as const) : ("idle" as const),
            pendingLots: [] as QueuedLot[],
            seenDigests: [] as string[],
            nextWakeAtMs: null,
            localTruthAlert: false,
            pendingProposal: null,
            metrics: createEmptyMetrics(),
            updatedAtMs: now,
          };

      if (filterDomain !== null) {
        const matchesProject = entryDomain === filterDomain;
        const matchesLot = state.pendingLots.some((lot) => normalizeQueueDomain(lot.domain) === filterDomain);
        if (!matchesProject && !matchesLot) continue;
      }

      const visibleLots =
        filterDomain !== null
          ? state.pendingLots.filter((lot) => normalizeQueueDomain(lot.domain) === filterDomain)
          : state.pendingLots;

      const oldestSealedAt =
        visibleLots.length > 0
          ? Math.min(...visibleLots.map((lot) => lot.sealedAtMs))
          : null;
      const ageMinutes =
        oldestSealedAt !== null ? Math.max(0, Math.floor((now - oldestSealedAt) / 60_000)) : null;
      const localTruthMinutes =
        oldestSealedAt !== null &&
        (state.localTruthAlert ||
          visibleLots.length > cfg.localTruthGuard.alertAfterPendingLots ||
          (ageMinutes !== null && ageMinutes >= cfg.localTruthGuard.alertAfterMinutes))
          ? ageMinutes
          : null;

      if (state.nextWakeAtMs !== null) {
        earliestWake =
          earliestWake === null ? state.nextWakeAtMs : Math.min(earliestWake, state.nextWakeAtMs);
      }

      const effectivePaused = cfg.paused || state.paused;
      const effectiveState: RepoTrainRuntimeState =
        effectiveMode === "off"
          ? "idle"
          : effectivePaused
            ? "paused"
            : state.runtimeState;

      const configuredGuardIds: Array<{ id: string; label: string }> = [
        ...cfg.preMergeGuards.map((g) => ({ id: g.id, label: g.id })),
      ];
      if (cfg.preMergeCommand !== null) {
        configuredGuardIds.push({ id: "pre-merge-command", label: "pre-merge-command" });
      }
      if (cfg.autoIntegrationSwitchPath !== null) {
        configuredGuardIds.push({ id: "auto-integration-switch", label: "auto-integration-switch" });
      }
      if (cfg.excludeMigrationPaths.length > 0) {
        configuredGuardIds.push({ id: "migration-exclusion", label: "migration-exclusion" });
      }
      if (cfg.prSource.enabled && (cfg.prSource.skipVerifyIfUpToDate || cfg.prSource.requireUpToDateBranch)) {
        configuredGuardIds.push({ id: "pr-revalidation", label: "pr-revalidation" });
        configuredGuardIds.push({ id: "up-to-date-branch", label: "up-to-date-branch" });
      }
      const recordedGuards = ("lastGuardResults" in state ? state.lastGuardResults : undefined) ?? {};
      const guards: ReleaseTrainStatusGuard[] = configuredGuardIds.map((g) => {
        const ran = recordedGuards[g.id];
        if (!ran) {
          return {
            id: g.id,
            label: g.label,
            ok: false,
            status: "pending",
            detail: "por correr",
            lastRunAtMs: null,
          };
        }
        return {
          id: g.id,
          label: g.label,
          ok: ran.status === "ok",
          status: ran.status,
          detail: ran.detail ?? null,
          lastRunAtMs: ran.ranAtMs,
        };
      });

      let pushActor: PushActorDiagnostics | null | undefined;
      if (repo && options.diagnosePushActor) {
        try {
          pushActor = await options.diagnosePushActor({ repo, remote: cfg.remote });
        } catch {
          pushActor = null;
        }
      }

      let guardWarning: string | null = null;
      let blockingGuardWarning: string | null = null;
      if (configSourceInfo?.error) {
        guardWarning = configSourceInfo.summary;
        blockingGuardWarning = configSourceInfo.summary;
      } else if (effectiveMode === "auto") {
        if (cfg.requirePreMergeGuards && (!cfg.preMergeCommand || !cfg.autoIntegrationSwitchPath)) {
          guardWarning =
            "modo auto bloqueado: requirePreMergeGuards exige preMergeCommand e autoIntegrationSwitchPath";
          blockingGuardWarning = guardWarning;
        } else if (!cfg.preMergeCommand && !cfg.autoIntegrationSwitchPath && cfg.preMergeGuards.length === 0) {
          guardWarning = "modo auto ligado sem guardas de pré-fusão configuradas";
          blockingGuardWarning = guardWarning;
        }
      }
      if (
        cfg.prSource.enabled &&
        !hasValidRequiredStatusSources(cfg.prSource.requiredStatusSources)
      ) {
        if (isDirectPushIntegrationStrategy(cfg.integrationStrategy)) {
          const sourceWarn =
            "origem do check por configurar (define prSource.requiredStatusSources no dono)";
          guardWarning = guardWarning ? `${guardWarning} | ${sourceWarn}` : sourceWarn;
          blockingGuardWarning = blockingGuardWarning
            ? `${blockingGuardWarning} | ${sourceWarn}`
            : sourceWarn;
        } else {
          const sourceWarn =
            "origem do check obrigatório não restringida (define prSource.requiredStatusSources no dono)";
          guardWarning = guardWarning ? `${guardWarning} | ${sourceWarn}` : sourceWarn;
        }
      }
      if ("pendingMergeIntent" in state && state.pendingMergeIntent) {
        const intentWarn = `reconciliação pós-fusão pendente (${state.pendingMergeIntent.eventKey}): nova entrega bloqueada até confirmar na ${state.pendingMergeIntent.targetBranch}`;
        guardWarning = guardWarning ? `${guardWarning} | ${intentWarn}` : intentWarn;
        blockingGuardWarning = blockingGuardWarning
          ? `${blockingGuardWarning} | ${intentWarn}`
          : intentWarn;
      }
      if (refusedOverrides.length > 0) {
        const overrideWarning = `campos recusados/ignorados do repositório: ${refusedOverrides.join("; ")}`;
        guardWarning = guardWarning ? `${guardWarning} | ${overrideWarning}` : overrideWarning;
      }
      const staleTrainRefs = ("staleTrainRefs" in state ? state.staleTrainRefs : undefined) ?? [];
      if (staleTrainRefs.length > 0) {
        const staleWarning = `ramos train/* antigos no remoto para limpeza: ${staleTrainRefs.join(", ")}`;
        guardWarning = guardWarning ? `${guardWarning} | ${staleWarning}` : staleWarning;
      }

      const waitingOutdatedPrs = ("waitingOutdatedPrs" in state ? state.waitingOutdatedPrs : undefined) ?? [];
      const prUpdateStates = ("prUpdateStates" in state ? state.prUpdateStates : undefined) ?? [];
      const lastNoticeError = ("lastNoticeError" in state ? state.lastNoticeError : undefined) ?? null;
      const pendingPostMergeNoticesCount = (
        ("pendingPostMergeNotices" in state ? state.pendingPostMergeNotices : undefined) ?? []
      ).length;
      if (pendingPostMergeNoticesCount > 0) {
        const noticeWarn = `fundido, aviso por entregar (${pendingPostMergeNoticesCount})${lastNoticeError ? `: ${lastNoticeError}` : ""}`;
        guardWarning = guardWarning ? `${guardWarning} | ${noticeWarn}` : noticeWarn;
      }

      let statusSummary: string;
      if (configSourceInfo?.error) {
        statusSummary = configSourceInfo.summary;
      } else if (effectiveMode === "off") {
        statusSummary = "Porta desligada";
      } else if (effectivePaused) {
        statusSummary = "Porta em pausa";
      } else if (pendingPostMergeNoticesCount > 0) {
        statusSummary = `Fundido, aviso por entregar (${pendingPostMergeNoticesCount})${lastNoticeError ? `: ${lastNoticeError}` : ""}`;
      } else if (blockingGuardWarning && cfg.requirePreMergeGuards) {
        statusSummary = blockingGuardWarning;
      } else if (effectiveState === "guard-blocked" && state.lastRejection?.reason) {
        statusSummary = `Parada: ${state.lastRejection.reason}`;
      } else if (waitingOutdatedPrs.length > 0) {
        const primaryWait =
          waitingOutdatedPrs.find((w) => w.phase === "conflict") ??
          waitingOutdatedPrs.find((w) => w.phase === "attempts-exhausted") ??
          waitingOutdatedPrs.find((w) => w.phase === "waiting-ci" && w.ciExpired === true) ??
          waitingOutdatedPrs.find((w) => w.phase === "waiting-ci") ??
          waitingOutdatedPrs[0]!;
        statusSummary = primaryWait.detail;
      } else if (effectiveState === "verifying") {
        statusSummary = "A verificar e fundir lote em curso";
      } else if (visibleLots.length > 0) {
        statusSummary = `Em fila: ${visibleLots.length} lote(s) prontos a fundir`;
      } else {
        statusSummary = "Livre — sem PRs em fila";
      }

      trains.push({
        projectId: pid,
        projectName: state.projectName,
        domain: entryDomain ?? normalizeQueueDomain(state.domain),
        repo,
        targetBranch,
        mode: effectiveMode,
        state: effectiveState,
        collected: visibleLots.length,
        maxLots: cfg.window.maxLots,
        paused: effectivePaused,
        guards,
        localTruthMinutes,
        lots: visibleLots.map((lot) => ({
          id: lot.id,
          taskKey: lot.taskKey,
          headSha: lot.headSha,
          risk: primaryRiskClass(lot, cfg),
          ageMinutes: Math.max(0, Math.floor((now - lot.sealedAtMs) / 60_000)),
          domain: normalizeQueueDomain(lot.domain),
          mergeTreeOk: lot.mergeTreeOk ?? null,
          ...(lot.source ? { source: lot.source } : {}),
        })),
        metrics: state.metrics,
        nextWakeAtMs: state.nextWakeAtMs,
        pendingProposal: state.pendingProposal,
        lastRejection: state.lastRejection ?? null,
        lastNoticeError,
        pendingPostMergeNoticesCount,
        guardWarning,
        statusSummary,
        waitingOutdatedPrs,
        prUpdateStates,
        ...(pushActor !== undefined ? { pushActor } : {}),
        ...(configSourceInfo !== null ? { configSourceInfo } : {}),
      });
    }

    return {
      trains,
      metrics: mergeMetrics(trains.map((t) => t.metrics)),
      nextWakeAtMs: earliestWake,
    };
  }

  async function getMetrics(projectId?: string): Promise<ReleaseTrainMetrics> {
    const status = await getStatus(projectId);
    return status.metrics;
  }

  function runPostReleaseSync(params: {
    repo: string;
    targetBranch: string;
    remote?: string;
  }): SyncLocalCheckoutResult {
    return syncLocalCheckoutFfOnly({
      repo: params.repo,
      targetBranch: params.targetBranch,
      remote: params.remote,
      gitRunner,
    });
  }

  async function recordExternalRejection(
    projectId: string,
    rejection: LastRejectionRecord,
    repo?: string,
  ): Promise<void> {
    const { config } = await resolveProjectConfig(projectId);
    const entry = resolveRepoEntry(projectId, repo, config.targetBranch);
    await withRepoLock(entry.repo, entry.targetBranch, (lock) => {
      const state = loadOrInitState(projectId, entry.projectName, entry.repo, entry.targetBranch);
      state.lastRejection = { ...rejection };
      saveState(state, lock);
    });
  }

  return {
    ingestLot,
    evaluateRepo,
    composeDryRun,
    flushNow,
    confirmPendingDelivery,
    pauseRepo,
    resumeRepo,
    evictStalePrLots,
    setWaitingOutdatedPrs,
    recordExternalRejection,
    excludeLot,
    promoteLot,
    getStatus,
    dismissInactiveAttention,
    getMetrics,
    runPostReleaseSync,
  };
}
