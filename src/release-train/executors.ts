import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
import {
  classifyRequiredStatusOnHead,
  hasValidRequiredStatusSources,
  type OpenPullRequest,
} from "./pr-source";
import { isDirectPushIntegrationStrategy } from "./schema";
import { matchesGlob } from "./window";

export interface ExecFileOptions {
  cwd?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  compositeSha?: string;
  includedLotIds?: readonly string[];
}

export type CommandFailureReasonKind = "timeout" | "rc-nonzero" | "error";

export interface CommandExecutionRecord {
  stage: "verify" | "pre-merge-command" | "pre-merge-guard" | "external-command" | "package-install";
  command: string;
  program: string;
  args: string[];
  cwd: string;
  rc: number;
  durationMs: number;
  reasonKind: CommandFailureReasonKind;
  timedOut: boolean;
  timeoutMs: number | null;
  stdoutTail: string[];
  stderrTail: string[];
  logPath: string | null;
  nodeVersion: string | null;
  effectivePath: string | null;
  atMs: number;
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
  mergeKey?: string;
  compositeSha?: string | null;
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
  revalidatePr?: (params: {
    repo: string;
    prNumber: number;
    targetBranch: string;
    label: string;
    headSha: string;
  }) => Promise<OpenPullRequest | null> | OpenPullRequest | null;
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
  logsDir?: string;
  deps?: ExecutorDeps;
  assertLockHeld?: () => void;
  onBeforePromote?: (intent: {
    trainId: string;
    compositeSha: string;
    includedLots: readonly TrainLotInput[];
  }) => void | Promise<void>;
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

export type ReleaseTrainGuardStatus = "pending" | "ok" | "failed";

export interface ReleaseTrainGuardExecutionResult {
  id: string;
  label: string;
  status: ReleaseTrainGuardStatus;
  ok: boolean;
  detail?: string | null;
  ranAtMs: number;
}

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
  guardResults?: ReleaseTrainGuardExecutionResult[];
  lastCommandExecution?: CommandExecutionRecord | null;
  reuseStatusFallbackReason?: string | null;
  staleTrainRefs?: string[];
  rollbackAttempted?: boolean;
  rollbackSucceeded?: boolean;
  error?: string;
}

const EXTERNAL_FAILURE_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|network error|rate limit|too many requests|service unavailable|bad gateway|gateway timeout|HTTP\s*50[234])\b/i;

const NON_FAST_FORWARD_RE =
  /(?:non-fast-forward|fetch first|\[rejected\]|failed to push some refs)/i;

const HEX40_RE = /^[0-9a-f]{40}$/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const OUTPUT_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

function extractPrNumber(lot: TrainLotInput): number | null {
  const candidate = lot as TrainLotInput & { source?: { kind?: unknown; prNumber?: unknown } | null };
  if (candidate.source?.kind === "github-pr" && typeof candidate.source.prNumber === "number" && Number.isInteger(candidate.source.prNumber) && candidate.source.prNumber > 0) {
    return candidate.source.prNumber;
  }
  const m = /^pr-(\d+)$/.exec(lot.id);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return null;
}

function formatOutputTail(stdout: string, stderr: string, maxChars = 400): string {
  const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
  if (!combined) return "";
  const cleaned = combined
    .replace(ANSI_ESCAPE_RE, "")
    .replace(OUTPUT_CONTROL_RE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" | ");
  if (cleaned.length <= maxChars) return cleaned;
  return `...${cleaned.slice(-maxChars)}`;
}

function formatCommandLine(program: string, args: readonly string[]): string {
  return [program, ...args].join(" ").trim();
}

const REDACTED_MARKER = "[REDACTED]";
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]+)(@)/gi;
const AUTH_HEADER_RE = /(\bAuthorization\s*:\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s\r\n"']+/gi;
const BEARER_TOKEN_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

export function redactSecrets(
  text: string,
  options?: { env?: NodeJS.ProcessEnv; secretEnvNamePatterns?: readonly string[] },
): string {
  if (!text) return text;
  let out = text
    .replace(GITHUB_TOKEN_RE, REDACTED_MARKER)
    .replace(URL_CREDENTIALS_RE, `$1${REDACTED_MARKER}$3`)
    .replace(AUTH_HEADER_RE, `$1${REDACTED_MARKER}`)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED_MARKER}`);

  const env = options?.env;
  const patterns = options?.secretEnvNamePatterns ?? [];
  if (env && patterns.length > 0) {
    const compiled: RegExp[] = [];
    for (const pat of patterns) {
      try {
        compiled.push(new RegExp(pat, "i"));
      } catch {
        // ignore invalid pattern
      }
    }
    if (compiled.length > 0) {
      const secretValues: string[] = [];
      for (const [key, val] of Object.entries(env)) {
        if (typeof val !== "string" || val.length < 6) continue;
        if (compiled.some((re) => re.test(key))) {
          secretValues.push(val);
        }
      }
      secretValues.sort((a, b) => b.length - a.length);
      for (const secret of secretValues) {
        if (out.includes(secret)) {
          out = out.split(secret).join(REDACTED_MARKER);
        }
      }
    }
  }
  return out;
}

export function extractOutputTailLines(text: string, maxLines: number): string[] {
  if (!text || maxLines <= 0) return [];
  const lines = text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(OUTPUT_CONTROL_RE, "")
    .split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length === 0) return [];
  return lines.slice(-maxLines).map((line) => (line.length > 500 ? `${line.slice(0, 497)}...` : line));
}

export function buildEffectiveCommandEnv(
  config: ReleaseTrainRepoConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; effectivePath: string; customized: boolean } {
  const hasPathPrepend = config.pathPrepend.length > 0;
  const envEntries = Object.entries(config.commandEnv);
  const hasCommandEnv = envEntries.length > 0;
  const basePath = baseEnv.PATH ?? "";
  if (!hasPathPrepend && !hasCommandEnv) {
    return { env: { ...baseEnv }, effectivePath: basePath, customized: false };
  }
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [k, v] of envEntries) {
    env[k] = v;
  }
  const currentPath = env.PATH ?? basePath;
  const effectivePath = hasPathPrepend
    ? [...config.pathPrepend, currentPath].filter(Boolean).join(":")
    : currentPath;
  if (hasPathPrepend) {
    env.PATH = effectivePath;
  }
  return { env, effectivePath, customized: true };
}

function probeEffectiveNodeVersion(env: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync("node", ["--version"], {
      env,
      timeout: 3_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

let logSeqCounter = 0;

function writeCommandExecutionLog(params: {
  logsDir: string;
  stage: CommandExecutionRecord["stage"];
  trainId: string;
  lotIds: readonly string[];
  command: string;
  cwd: string;
  rc: number;
  reasonKind: CommandFailureReasonKind;
  durationMs: number;
  timeoutMs: number | null;
  nodeVersion: string | null;
  effectivePath: string | null;
  stdout: string;
  stderr: string;
  maxBytes: number;
  maxFiles: number;
  atMs: number;
}): string | null {
  try {
    mkdirSync(params.logsDir, { recursive: true });
    logSeqCounter = (logSeqCounter + 1) % 1_000_000;
    const safeTrain = params.trainId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
    const safeStage = params.stage.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = `${String(params.atMs).padStart(15, "0")}-${String(logSeqCounter).padStart(6, "0")}-${safeStage}-${safeTrain}.log`;
    const filePath = join(params.logsDir, fileName);

    const header = [
      `stage: ${params.stage}`,
      `timestamp: ${new Date(params.atMs).toISOString()}`,
      `trainId: ${params.trainId}`,
      `lots: ${params.lotIds.join(", ") || "-"}`,
      `command: ${params.command}`,
      `cwd: ${params.cwd}`,
      `rc: ${params.rc}`,
      `reason: ${params.reasonKind}`,
      `durationMs: ${params.durationMs}`,
      `timeoutMs: ${params.timeoutMs ?? "none"}`,
      `nodeVersion: ${params.nodeVersion ?? "unknown"}`,
      `effectivePath: ${params.effectivePath ?? ""}`,
      "",
    ].join("\n");

    const body = `--- STDOUT ---\n${params.stdout}\n--- STDERR ---\n${params.stderr}\n`;
    const full = `${header}${body}`;
    let payload = Buffer.from(full, "utf8");
    const maxBytes = Math.max(4096, params.maxBytes);
    if (payload.byteLength > maxBytes) {
      const headerBuf = Buffer.from(header, "utf8");
      const marker = `\n[... truncado: excedeu limite de ${maxBytes} bytes ...]\n`;
      const markerBuf = Buffer.from(marker, "utf8");
      const remaining = maxBytes - headerBuf.byteLength - markerBuf.byteLength;
      if (remaining > 64) {
        const bodyBuf = Buffer.from(body, "utf8");
        const tailBuf = bodyBuf.subarray(Math.max(0, bodyBuf.byteLength - remaining));
        payload = Buffer.concat([headerBuf, markerBuf, tailBuf]);
      } else {
        payload = payload.subarray(0, maxBytes);
      }
    }
    writeFileSync(filePath, payload, { mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // best-effort chmod on platforms that ignore mode
    }

    // Rotação: manter apenas os últimos `maxFiles` ficheiros `.log`
    const maxFiles = Math.max(1, params.maxFiles);
    const existing = readdirSync(params.logsDir)
      .filter((name) => name.endsWith(".log"))
      .sort();
    if (existing.length > maxFiles) {
      const toRemove = existing.slice(0, existing.length - maxFiles);
      for (const old of toRemove) {
        try {
          rmSync(join(params.logsDir, old), { force: true });
        } catch {
          // best-effort rotation
        }
      }
    }
    return filePath;
  } catch {
    return null;
  }
}

function buildCommandExecutionRecord(params: {
  stage: CommandExecutionRecord["stage"];
  trainId: string;
  lotIds: readonly string[];
  program: string;
  args: readonly string[];
  cwd: string;
  result: ExecFileResult;
  durationMs: number;
  timeoutMs: number | null;
  nodeVersion: string | null;
  effectivePath: string | null;
  effectiveEnv?: NodeJS.ProcessEnv;
  config: ReleaseTrainRepoConfig;
  logsDir: string | null;
  atMs: number;
  writeLog: boolean;
}): CommandExecutionRecord {
  const redactOpts = {
    env: params.effectiveEnv ?? process.env,
    secretEnvNamePatterns: params.config.secretEnvNamePatterns,
  };
  const command = redactSecrets(formatCommandLine(params.program, params.args), redactOpts);
  const redactedStdout = redactSecrets(params.result.stdout, redactOpts);
  const redactedStderr = redactSecrets(params.result.stderr, redactOpts);
  const reasonKind: CommandFailureReasonKind = params.result.timedOut
    ? "timeout"
    : params.result.status !== 0
      ? "rc-nonzero"
      : "error";
  const logPath =
    params.writeLog && params.logsDir
      ? writeCommandExecutionLog({
          logsDir: params.logsDir,
          stage: params.stage,
          trainId: params.trainId,
          lotIds: params.lotIds,
          command,
          cwd: params.cwd,
          rc: params.result.status,
          reasonKind,
          durationMs: params.durationMs,
          timeoutMs: params.timeoutMs,
          nodeVersion: params.nodeVersion,
          effectivePath: params.effectivePath,
          stdout: redactedStdout,
          stderr: redactedStderr,
          maxBytes: params.config.logMaxBytes,
          maxFiles: params.config.logMaxFiles,
          atMs: params.atMs,
        })
      : null;

  return {
    stage: params.stage,
    command,
    program: params.program,
    args: [...params.args],
    cwd: params.cwd,
    rc: params.result.status,
    durationMs: params.durationMs,
    reasonKind,
    timedOut: Boolean(params.result.timedOut),
    timeoutMs: params.timeoutMs,
    stdoutTail: extractOutputTailLines(redactedStdout, params.config.outputTailLines),
    stderrTail: extractOutputTailLines(redactedStderr, params.config.outputTailLines),
    logPath,
    nodeVersion: params.nodeVersion,
    effectivePath: params.effectivePath,
    atMs: params.atMs,
  };
}

function formatVerifyFailureMessage(record: CommandExecutionRecord, singleLot: boolean): string {
  const prefix = singleLot ? "verificação do lote falhou" : "verificação composta falhou";
  if (record.reasonKind === "timeout") {
    const limitPart = record.timeoutMs !== null ? `, limite ${record.timeoutMs} ms` : "";
    return `${prefix} por tempo limite (${record.durationMs} ms${limitPart}): ${record.command}`;
  }
  return `${prefix} (rc ${record.rc}, ${record.durationMs} ms): ${record.command}`;
}

function resolvePreMergeCommandArgs(
  args: readonly string[],
  prNumber: number | null,
  worktreeDir: string,
): { ok: true; args: string[] } | { ok: false; reason: string } {
  if (!worktreeDir || !isSafeCommandArg(worktreeDir)) {
    return { ok: false, reason: "pre-merge-command-invalid-worktree" };
  }
  const resolved: string[] = [];
  for (const rawArg of args) {
    let next = rawArg;
    if (next.includes("{pr}")) {
      if (prNumber === null || !Number.isInteger(prNumber) || prNumber <= 0) {
        return { ok: false, reason: "pre-merge-command-missing-pr-number" };
      }
      next = next.split("{pr}").join(String(prNumber));
    }
    if (next.includes("{worktree}")) {
      next = next.split("{worktree}").join(worktreeDir);
    }
    if (!isSafeCommandArg(next)) {
      return { ok: false, reason: "pre-merge-command-unsafe-resolved-arg" };
    }
    resolved.push(next);
  }
  return { ok: true, args: resolved };
}

function checkAutoIntegrationSwitch(switchPath: string): { ok: true } | { ok: false; reason: string } {
  try {
    const content = readFileSync(switchPath, "utf8");
    if (content === "on\n") {
      return { ok: true };
    }
    const preview = content.trim().slice(0, 32) || "<vazio>";
    return {
      ok: false,
      reason: `auto-integration-switch-off: interruptor ${switchPath} não está exacto em "on\\n" (actual: ${preview})`,
    };
  } catch {
    return {
      ok: false,
      reason: `auto-integration-switch-off: interruptor ${switchPath} ausente ou ilegível`,
    };
  }
}

function parseNulNameStatusPaths(stdout: string): string[] {
  const tokens = stdout.split("\0").filter((entry) => entry.length > 0);
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i]!;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (from) paths.push(from);
      if (to) paths.push(to);
      i += 3;
    } else {
      const file = tokens[i + 1];
      if (file) paths.push(file);
      i += 2;
    }
  }
  return paths;
}

function checkExcludedMigrationPaths(params: {
  repo: string;
  baseSha: string;
  lot: TrainLotInput;
  patterns: readonly string[];
  gitRunner: GitRunner;
}): { ok: true } | { ok: false; reason: string } {
  const { repo, baseSha, lot, patterns, gitRunner } = params;
  if (patterns.length === 0) return { ok: true };

  // Fail-closed: git diff -z --name-status --no-renames contra a base real (trata não-ASCII, renomeações e apagamentos).
  let diffRes = gitRunner(repo, ["diff", "-z", "--name-status", "--no-renames", `${baseSha}...${lot.headSha}`]);
  if (diffRes.status !== 0) {
    diffRes = gitRunner(repo, ["diff", "-z", "--name-status", "--no-renames", `${baseSha}..${lot.headSha}`]);
  }
  if (diffRes.status !== 0) {
    const detail = formatOutputTail(diffRes.stdout, diffRes.stderr, 200) || `exit ${diffRes.status}`;
    return {
      ok: false,
      reason: `migracao-diff-failed: falha ao obter diff real de ${lot.taskKey} contra ${baseSha.slice(0, 12)} (${detail})`,
    };
  }

  const paths = new Set<string>();
  for (const rawPath of parseNulNameStatusPaths(diffRes.stdout)) {
    const norm = rawPath.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
    if (norm) paths.add(norm);
  }
  for (const owned of lot.ownedPaths) {
    const norm = owned.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
    if (norm) paths.add(norm);
  }

  const matched: string[] = [];
  for (const p of paths) {
    if (patterns.some((glob) => matchesGlob(glob, p))) {
      matched.push(p);
    }
  }
  if (matched.length > 0) {
    const sample = matched.slice(0, 3).join(", ");
    return {
      ok: false,
      reason: `migracao: PR ${lot.taskKey} toca caminhos de migração excluídos (${sample})`,
    };
  }
  return { ok: true };
}

function checkFreshRemoteTargetAncestry(params: {
  repo: string;
  remote: string;
  targetBranch: string;
  headSha: string;
  gitRunner: GitRunner;
}): { ok: true; targetSha: string } | { ok: false; reason: string } {
  const { repo, remote, targetBranch, headSha, gitRunner } = params;
  const tmpRef = `refs/bb-release-train/tmp/prepush-${randomUUID().replace(/[^a-zA-Z0-9-]/g, "")}`;
  try {
    const fetchRes = gitRunner(repo, [
      "fetch",
      "--no-tags",
      remote,
      `+refs/heads/${targetBranch}:${tmpRef}`,
    ]);
    if (fetchRes.status !== 0) {
      return {
        ok: false,
        reason: `unit-gate-pr-behind-target: falha ao obter ${remote}/${targetBranch} antes do push`,
      };
    }
    const shaRes = gitRunner(repo, ["rev-parse", "--verify", "--quiet", tmpRef]);
    const targetSha = shaRes.status === 0 ? shaRes.stdout.trim().toLowerCase() : "";
    if (!HEX40_RE.test(targetSha)) {
      return {
        ok: false,
        reason: `unit-gate-pr-behind-target: SHA inválido em ${remote}/${targetBranch}`,
      };
    }
    const ancRes = gitRunner(repo, ["merge-base", "--is-ancestor", targetSha, headSha]);
    if (ancRes.status !== 0) {
      return {
        ok: false,
        reason: `unit-gate-pr-behind-target: ponta ${headSha.slice(0, 12)} não contém ${targetBranch} (${targetSha.slice(0, 12)})`,
      };
    }
    return { ok: true, targetSha };
  } finally {
    gitRunner(repo, ["update-ref", "-d", tmpRef]);
  }
}

async function revalidatePrLive(params: {
  repo: string;
  lot: TrainLotInput;
  config: ReleaseTrainRepoConfig;
  revalidatePr: NonNullable<ExecutorDeps["revalidatePr"]>;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { repo, lot, config, revalidatePr } = params;
  const prNumber = extractPrNumber(lot);
  if (prNumber === null) {
    return { ok: false, reason: "unit-gate-revalidate-missing-pr-number" };
  }
  const fresh = await revalidatePr({
    repo,
    prNumber,
    targetBranch: config.targetBranch,
    label: config.prSource.label,
    headSha: lot.headSha,
  });
  if (!fresh) {
    return { ok: false, reason: `pr-not-open: PR #${prNumber} não encontrado ou fechado na revalidação pré-push` };
  }
  if (fresh.state.toUpperCase() !== "OPEN") {
    return { ok: false, reason: `pr-not-open: PR #${prNumber} está ${fresh.state} na revalidação pré-push` };
  }
  if (fresh.isDraft) {
    return { ok: false, reason: `draft-pr: PR #${prNumber} passou a rascunho antes do push` };
  }
  if (!fresh.labels.includes(config.prSource.label)) {
    return {
      ok: false,
      reason: `label-removed: PR #${prNumber} perdeu a etiqueta "${config.prSource.label}" antes do push`,
    };
  }
  if (fresh.headRefOid.toLowerCase() !== lot.headSha.toLowerCase()) {
    return {
      ok: false,
      reason: `head-sha-changed: ponta do PR #${prNumber} mudou (${fresh.headRefOid.slice(0, 12)} != ${lot.headSha.slice(0, 12)})`,
    };
  }
  const requireSources = isDirectPushIntegrationStrategy(config.integrationStrategy);
  if (
    requireSources &&
    Boolean(config.prSource.requiredStatus?.trim()) &&
    !hasValidRequiredStatusSources(config.prSource.requiredStatusSources)
  ) {
    return {
      ok: false,
      reason: `status-source-unconfigured: origem do check por configurar (define prSource.requiredStatusSources no dono)`,
    };
  }
  const statusState = classifyRequiredStatusOnHead(
    fresh,
    config.prSource.requiredStatus,
    config.prSource.requiredStatusSources,
    { requireSources },
  );
  if (statusState !== "green") {
    return {
      ok: false,
      reason: `status-not-success: estado "${config.prSource.requiredStatus}" é ${statusState} na ponta ${lot.headSha.slice(0, 12)} do PR #${prNumber}`,
    };
  }
  return { ok: true };
}

async function runPreMergeCommandOnCleanWorktree(params: {
  repo: string;
  trainId: string;
  lot: TrainLotInput;
  config: ReleaseTrainRepoConfig;
  logsDir: string | null;
  gitRunner: GitRunner;
  execFile: NonNullable<ExecutorDeps["execFile"]>;
  nowMs: () => number;
}): Promise<{ ok: true } | { ok: false; reason: string; commandExecution?: CommandExecutionRecord }> {
  const cmd = params.config.preMergeCommand;
  if (!cmd) return { ok: true };
  if (!cmd.program.startsWith("/") || !isSafeProgramName(cmd.program)) {
    return { ok: false, reason: `pre-merge-command-unsafe-program: ${cmd.program}` };
  }

  const prNumber = extractPrNumber(params.lot);
  let worktreeDir: string | null = null;
  let worktreeAdded = false;

  try {
    worktreeDir = mkdtempSync(join(tmpdir(), "bb-rt-premerge-"));
    const addRes = params.gitRunner(params.repo, [
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      params.lot.headSha,
    ]);
    if (addRes.status !== 0) {
      const detail = formatOutputTail(addRes.stdout, addRes.stderr, 240) || `exit ${addRes.status}`;
      return {
        ok: false,
        reason: `pre-merge-command-worktree-failed: ${detail}`,
      };
    }
    worktreeAdded = true;

    const argRes = resolvePreMergeCommandArgs(cmd.args, prNumber, worktreeDir);
    if (!argRes.ok) {
      return { ok: false, reason: argRes.reason };
    }

    const effectiveEnv = buildEffectiveCommandEnv(params.config);
    const startedAt = params.nowMs();
    const res = await params.execFile(cmd.program, argRes.args, {
      cwd: worktreeDir,
      timeoutMs: cmd.timeoutMs,
      killGraceMs: params.config.killGraceMs,
      ...(effectiveEnv.customized ? { env: effectiveEnv.env } : {}),
      compositeSha: params.lot.headSha,
      includedLotIds: [params.lot.id],
    });
    const finishedAt = params.nowMs();
    const durationMs = Math.max(0, finishedAt - startedAt);
    if (res.status === 0 && !res.timedOut) {
      return { ok: true };
    }
    const nodeVersion = probeEffectiveNodeVersion(effectiveEnv.env);
    const commandExecution = buildCommandExecutionRecord({
      stage: "pre-merge-command",
      trainId: params.trainId,
      lotIds: [params.lot.id],
      program: cmd.program,
      args: argRes.args,
      cwd: worktreeDir,
      result: res,
      durationMs,
      timeoutMs: cmd.timeoutMs,
      nodeVersion,
      effectivePath: effectiveEnv.effectivePath,
      effectiveEnv: effectiveEnv.env,
      config: params.config,
      logsDir: params.logsDir,
      atMs: finishedAt,
      writeLog: true,
    });
    const redactOpts = {
      env: effectiveEnv.env,
      secretEnvNamePatterns: params.config.secretEnvNamePatterns,
    };
    const tail = redactSecrets(formatOutputTail(res.stdout, res.stderr, 400), redactOpts);
    if (res.timedOut) {
      return {
        ok: false,
        reason: `pre-merge-command-timeout (${durationMs}ms, limite ${cmd.timeoutMs}ms)${tail ? `: ${tail}` : ""}`,
        commandExecution,
      };
    }
    return {
      ok: false,
      reason: `pre-merge-command-failed (rc ${res.status}, ${durationMs}ms)${tail ? `: ${tail}` : ""}`,
      commandExecution,
    };
  } finally {
    if (worktreeAdded && worktreeDir) {
      params.gitRunner(params.repo, ["worktree", "remove", "--force", worktreeDir]);
    }
    if (worktreeDir) {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
}

/**
 * BBP-204: ensaio das guardas de pré-fusão em modo `propose`. Reutiliza exactamente as guardas
 * do caminho de fusão, mas NUNCA funde, faz push, cria PR nem altera o remoto: o comando de
 * pré-fusão corre numa worktree destacada temporária e as restantes guardas só lêem.
 */
export async function runProposeGuardsDryRun(params: {
  repo: string;
  trainId: string;
  baseSha: string;
  lots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  logsDir: string | null;
  gitRunner: GitRunner;
  nowMs: () => number;
  deps?: Pick<ExecutorDeps, "execFile" | "revalidatePr">;
}): Promise<{ ok: boolean; reason: string | null; guardResults: ReleaseTrainGuardExecutionResult[] }> {
  const { lots, deps } = params;
  const execFile = deps?.execFile ?? defaultExecFile;
  const res = await runLocalMergePushGuards({
    repo: params.repo,
    trainId: params.trainId,
    baseSha: params.baseSha,
    activeLots: lots.map((lot) => ({ ...lot, mergeCommitSha: lot.headSha, changedPaths: [] })),
    config: params.config,
    unitGate: false,
    logsDir: params.logsDir,
    gitRunner: params.gitRunner,
    execFile,
    nowMs: params.nowMs,
    revalidatePr: deps?.revalidatePr,
  });
  return { ok: res.ok, reason: res.ok ? null : res.reason, guardResults: res.guardResults };
}

async function runLocalMergePushGuards(params: {
  repo: string;
  trainId: string;
  baseSha: string;
  activeLots: readonly IncludedTrainLot[];
  config: ReleaseTrainRepoConfig;
  unitGate: boolean;
  reusedSingleLotStatus?: boolean;
  logsDir: string | null;
  gitRunner: GitRunner;
  execFile: NonNullable<ExecutorDeps["execFile"]>;
  nowMs: () => number;
  revalidatePr?: ExecutorDeps["revalidatePr"];
}): Promise<
  | { ok: true; guardResults: ReleaseTrainGuardExecutionResult[] }
  | {
      ok: false;
      reason: string;
      evictLotIds: string[];
      guardResults: ReleaseTrainGuardExecutionResult[];
      lastCommandExecution?: CommandExecutionRecord | null;
    }
> {
  const {
    repo,
    trainId,
    baseSha,
    activeLots,
    config,
    unitGate,
    reusedSingleLotStatus,
    logsDir,
    gitRunner,
    execFile,
    nowMs,
    revalidatePr,
  } = params;
  const singleLot = activeLots.length === 1 ? activeLots[0]! : null;
  const isSinglePr = singleLot !== null && isGithubPrLot(singleLot);
  const guardMap = new Map<string, ReleaseTrainGuardExecutionResult>();
  const recordGuard = (id: string, ok: boolean, detail: string | null = null) => {
    guardMap.set(id, {
      id,
      label: id,
      status: ok ? "ok" : "failed",
      ok,
      detail,
      ranAtMs: nowMs(),
    });
  };
  const results = () => [...guardMap.values()];

  // 0. requirePreMergeGuards em modo auto exige preMergeCommand + autoIntegrationSwitchPath configurados
  if (config.requirePreMergeGuards && config.mode === "auto") {
    if (!config.preMergeCommand || !config.autoIntegrationSwitchPath) {
      const reason =
        "missing-required-pre-merge-guards: modo auto com requirePreMergeGuards exige preMergeCommand e autoIntegrationSwitchPath";
      recordGuard("pre-merge-command", false, reason);
      return { ok: false, reason, evictLotIds: [], guardResults: results() };
    }
  }

  // 1. Interruptor de integração automática (global: não expulsa o PR da fila)
  if (config.autoIntegrationSwitchPath) {
    const sw = checkAutoIntegrationSwitch(config.autoIntegrationSwitchPath);
    recordGuard("auto-integration-switch", sw.ok, sw.ok ? null : sw.reason);
    if (!sw.ok) {
      return { ok: false, reason: sw.reason, evictLotIds: [], guardResults: results() };
    }
  }

  // 2. Exclusão de caminhos de migração no diff real (expulsa o PR da fila com motivo migracao)
  if (config.excludeMigrationPaths.length > 0) {
    for (const lot of activeLots) {
      const mig = checkExcludedMigrationPaths({
        repo,
        baseSha,
        lot,
        patterns: config.excludeMigrationPaths,
        gitRunner,
      });
      if (!mig.ok) {
        recordGuard("migration-exclusion", false, mig.reason);
        return { ok: false, reason: mig.reason, evictLotIds: [lot.id], guardResults: results() };
      }
    }
    recordGuard("migration-exclusion", true);
  }

  // 3. Revalidação do PR (aberto, etiqueta, estado pr-verde na ponta exacta) para todos os lotes PR
  if (revalidatePr) {
    const prLots = activeLots.filter(isGithubPrLot);
    for (const prLot of prLots) {
      const rev = await revalidatePrLive({ repo, lot: prLot, config, revalidatePr });
      recordGuard("pr-revalidation", rev.ok, rev.ok ? null : rev.reason);
      if (!rev.ok) {
        return { ok: false, reason: rev.reason, evictLotIds: [prLot.id], guardResults: results() };
      }
    }
  }

  // 4. Ancestralidade fresca contra a main remota antes de correr o comando de pré-fusão
  if (unitGate || reusedSingleLotStatus || config.prSource.requireUpToDateBranch) {
    const prLots = activeLots.filter(isGithubPrLot);
    for (const prLot of prLots) {
      const anc = checkFreshRemoteTargetAncestry({
        repo,
        remote: config.remote,
        targetBranch: config.targetBranch,
        headSha: prLot.headSha,
        gitRunner,
      });
      recordGuard("up-to-date-branch", anc.ok, anc.ok ? null : anc.reason);
      if (!anc.ok) {
        return { ok: false, reason: anc.reason, evictLotIds: [], guardResults: results() };
      }
    }
  }

  // 5. Comando de pré-fusão (argv sem shell, worktree limpa na ponta exacta do PR) — falha fechada se não aplicável
  if (config.preMergeCommand) {
    if (!singleLot || activeLots.length !== 1 || !isGithubPrLot(singleLot)) {
      const reason =
        activeLots.length !== 1
          ? `pre-merge-guard-not-applicable: preMergeCommand exige lote unitário (recebidos ${activeLots.length} lotes)`
          : `pre-merge-guard-not-applicable: preMergeCommand exige lote de PR GitHub (recebido ${singleLot?.id ?? "vazio"})`;
      recordGuard("pre-merge-command", false, reason);
      return { ok: false, reason, evictLotIds: [], guardResults: results() };
    }
    const preRes = await runPreMergeCommandOnCleanWorktree({
      repo,
      trainId,
      lot: singleLot,
      config,
      logsDir,
      gitRunner,
      execFile,
      nowMs,
    });
    recordGuard("pre-merge-command", preRes.ok, preRes.ok ? null : preRes.reason);
    if (!preRes.ok) {
      return {
        ok: false,
        reason: preRes.reason,
        evictLotIds: [singleLot.id],
        guardResults: results(),
        lastCommandExecution: preRes.commandExecution ?? null,
      };
    }

    // Revalidar imediatamente antes do push após o comando de pré-fusão (fecha janela de corrida)
    if (config.autoIntegrationSwitchPath) {
      const sw2 = checkAutoIntegrationSwitch(config.autoIntegrationSwitchPath);
      recordGuard("auto-integration-switch", sw2.ok, sw2.ok ? null : sw2.reason);
      if (!sw2.ok) {
        return { ok: false, reason: sw2.reason, evictLotIds: [], guardResults: results() };
      }
    }
    if (revalidatePr && isSinglePr) {
      const rev2 = await revalidatePrLive({ repo, lot: singleLot, config, revalidatePr });
      recordGuard("pr-revalidation", rev2.ok, rev2.ok ? null : rev2.reason);
      if (!rev2.ok) {
        return { ok: false, reason: rev2.reason, evictLotIds: [singleLot.id], guardResults: results() };
      }
    }
    if (isSinglePr && (unitGate || reusedSingleLotStatus || config.prSource.requireUpToDateBranch)) {
      const anc2 = checkFreshRemoteTargetAncestry({
        repo,
        remote: config.remote,
        targetBranch: config.targetBranch,
        headSha: singleLot.headSha,
        gitRunner,
      });
      recordGuard("up-to-date-branch", anc2.ok, anc2.ok ? null : anc2.reason);
      if (!anc2.ok) {
        return { ok: false, reason: anc2.reason, evictLotIds: [], guardResults: results() };
      }
    }
  }

  return { ok: true, guardResults: results() };
}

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

export async function defaultExecFile(
  program: string,
  args: readonly string[],
  options?: ExecFileOptions,
): Promise<ExecFileResult> {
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

  const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
  const detached = process.platform !== "win32";
  const killGraceMs = options?.killGraceMs ?? 2_000;

  return new Promise<ExecFileResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let errorCode: string | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let killHandle: ReturnType<typeof setTimeout> | null = null;

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const appendChunk = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      chunks.push(chunk);
      let next = currentBytes + chunk.byteLength;
      while (next > MAX_CAPTURE_BYTES && chunks.length > 1) {
        const dropped = chunks.shift()!;
        next -= dropped.byteLength;
      }
      return next;
    };

    const clearTimers = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (killHandle !== null) {
        clearTimeout(killHandle);
        killHandle = null;
      }
    };

    const finish = (status: number, fallbackStderr?: string) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8") || (fallbackStderr ?? "");
      resolve({
        status,
        stdout,
        stderr,
        timedOut,
        errorCode,
      });
    };

    let child;
    try {
      child = spawn(program, [...args], {
        cwd: options?.cwd,
        ...(options?.env ? { env: options.env } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached,
      });
    } catch (err) {
      const e = err as { code?: unknown; message?: string };
      errorCode = typeof e.code === "string" ? e.code : undefined;
      finish(1, e.message ?? "spawn failed");
      return;
    }

    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (detached) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // fallback to direct child kill if group already gone
        }
      }
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, buf);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      stderrBytes = appendChunk(stderrChunks, stderrBytes, buf);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      errorCode = typeof err.code === "string" ? err.code : undefined;
      finish(1, err.message ?? "command failed");
    });

    child.on("close", (code) => {
      finish(typeof code === "number" ? code : 1);
    });

    if (typeof options?.timeoutMs === "number" && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        errorCode = "ETIMEDOUT";
        killGroup("SIGTERM");
        killHandle = setTimeout(() => {
          killGroup("SIGKILL");
        }, Math.max(50, killGraceMs));
        killHandle.unref?.();
      }, options.timeoutMs);
      timeoutHandle.unref?.();
    }
  });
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
  trainId: string;
  compositeSha: string;
  includedLots: readonly TrainLotInput[];
  config: ReleaseTrainRepoConfig;
  logsDir: string | null;
  gitRunner: GitRunner;
  execFile: NonNullable<ExecutorDeps["execFile"]>;
  nowMs: () => number;
}): Promise<{ result: ExecFileResult; record: CommandExecutionRecord }> {
  const cmd = CommandSpecSchema.parse(params.config.verifyCommand);
  const effectiveTimeoutMs = params.config.verifyTimeoutMs ?? cmd.timeoutMs;
  const effectiveEnv = buildEffectiveCommandEnv(params.config);
  const lotIds = params.includedLots.map((lot) => lot.id);
  let verifyDir: string | null = null;
  let worktreeAdded = false;
  const startedAt = params.nowMs();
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
      const finishedAt = params.nowMs();
      const result: ExecFileResult = {
        status: addRes.status || 1,
        stdout: "",
        stderr: `Failed to mount verification worktree for ${params.compositeSha}: ${detail}`,
        errorCode: "WORKTREE_MOUNT_FAILED",
      };
      const record = buildCommandExecutionRecord({
        stage: "verify",
        trainId: params.trainId,
        lotIds,
        program: cmd.program,
        args: cmd.args,
        cwd: verifyDir,
        result,
        durationMs: Math.max(0, finishedAt - startedAt),
        timeoutMs: effectiveTimeoutMs,
        nodeVersion: null,
        effectivePath: effectiveEnv.effectivePath,
        config: params.config,
        logsDir: params.logsDir,
        atMs: finishedAt,
        writeLog: true,
      });
      return { result, record };
    }
    worktreeAdded = true;
    linkRepoDependencies(params.repo, verifyDir);
    const result = await params.execFile(cmd.program, cmd.args, {
      cwd: verifyDir,
      timeoutMs: effectiveTimeoutMs,
      killGraceMs: params.config.killGraceMs,
      ...(effectiveEnv.customized ? { env: effectiveEnv.env } : {}),
      compositeSha: params.compositeSha,
      includedLotIds: lotIds,
    });
    const finishedAt = params.nowMs();
    const failed = result.status !== 0 || Boolean(result.timedOut);
    const nodeVersion = failed ? probeEffectiveNodeVersion(effectiveEnv.env) : null;
    const record = buildCommandExecutionRecord({
      stage: "verify",
      trainId: params.trainId,
      lotIds,
      program: cmd.program,
      args: cmd.args,
      cwd: verifyDir,
      result,
      durationMs: Math.max(0, finishedAt - startedAt),
      timeoutMs: effectiveTimeoutMs,
      nodeVersion,
      effectivePath: effectiveEnv.effectivePath,
      effectiveEnv: effectiveEnv.env,
      config: params.config,
      logsDir: params.logsDir,
      atMs: finishedAt,
      writeLog: failed,
    });
    return { result, record };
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

function sanitizePrTextSegment(raw: string, maxLen = 200): string {
  const cleaned = raw
    .replace(/\$\(/g, " ")
    .replace(/[\x00-\x1f\x7f;|&`$><]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function buildTrainPrTitle(trainId: string, lotCount: number): string {
  return `Release train ${sanitizePrTextSegment(trainId, 80)} (${lotCount} lots)`.slice(0, 256);
}

export function buildTrainPrBody(
  trainId: string,
  targetBranch: string,
  includedLots: readonly Pick<IncludedTrainLot, "id" | "taskKey">[],
): string {
  const safeTrainId = sanitizePrTextSegment(trainId, 80);
  const safeBranch = sanitizePrTextSegment(targetBranch, 120);
  const lotsSummary = includedLots
    .map((lot) => `${sanitizePrTextSegment(lot.taskKey, 80)} (${sanitizePrTextSegment(lot.id, 80)})`)
    .join(", ");
  const full = `Automated release train PR for ${safeTrainId} targeting ${safeBranch} (merge-commit required, do not squash). Lots: ${lotsSummary}`;
  return full.length > 1000 ? `${full.slice(0, 997)}...` : full;
}

export function buildBurstLotPrTitle(
  trainId: string,
  lot: Pick<IncludedTrainLot, "id" | "taskKey">,
): string {
  const safeTrainId = sanitizePrTextSegment(trainId, 80);
  const safeTaskKey = sanitizePrTextSegment(lot.taskKey, 80);
  const safeId = sanitizePrTextSegment(lot.id, 80);
  return `Release train ${safeTrainId}: ${safeTaskKey} (${safeId})`.slice(0, 256);
}

export function buildBurstLotPrBody(
  targetBranch: string,
  lot: Pick<IncludedTrainLot, "id" | "taskKey">,
): string {
  const safeBranch = sanitizePrTextSegment(targetBranch, 120);
  const safeTaskKey = sanitizePrTextSegment(lot.taskKey, 80);
  const safeId = sanitizePrTextSegment(lot.id, 80);
  const full = `Automated release train PR for lot ${safeId} (${safeTaskKey}) targeting ${safeBranch}.`;
  return full.length > 1000 ? `${full.slice(0, 997)}...` : full;
}

async function withOptionalBodyFile<T>(
  body: string,
  run: (bodyArgs: string[]) => T | Promise<T>,
): Promise<T> {
  const needsBodyFile = /[\r\n]/.test(body) || !isSafeCommandArg(body);
  if (!needsBodyFile) {
    return await run(["--body", body]);
  }
  const tmpBodyPath = join(tmpdir(), `bb-rt-pr-body-${randomUUID().replace(/[^a-zA-Z0-9-]/g, "")}.txt`);
  writeFileSync(tmpBodyPath, body, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpBodyPath, 0o600);
  } catch {
    // best-effort on non-POSIX filesystems
  }
  try {
    return await run(["--body-file", tmpBodyPath]);
  } finally {
    try {
      rmSync(tmpBodyPath, { force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

export async function defaultEnsurePullRequest(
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
        const editRes = await withOptionalBodyFile(input.body, (bodyArgs) =>
          execFile(
            "gh",
            [
              "pr",
              "edit",
              String(openPr.number),
              "--title",
              input.title,
              ...bodyArgs,
            ],
            { cwd: input.repo, timeoutMs: 30_000 },
          ),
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

  const createRes = await withOptionalBodyFile(input.body, (bodyArgs) =>
    execFile(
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
        ...bodyArgs,
      ],
      { cwd: input.repo, timeoutMs: 30_000 },
    ),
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

function pushEphemeralTrainRef(params: {
  repo: string;
  remote: string;
  targetBranch: string;
  sourceRef: string;
  trainRef: string;
  gitRunner: GitRunner;
}): {
  ok: boolean;
  pushedRef: string;
  pushedSha: string | null;
  createdNewRef: boolean;
  staleRemoteRefs: string[];
  error?: string;
} {
  const { repo, remote, targetBranch, sourceRef, trainRef, gitRunner } = params;
  if (!trainRef.startsWith("refs/heads/train/") || trainRef === `refs/heads/${targetBranch}`) {
    return {
      ok: false,
      pushedRef: trainRef,
      pushedSha: null,
      createdNewRef: false,
      staleRemoteRefs: [],
      error: `Refusing to push non-train ref ${trainRef}`,
    };
  }
  const localSha = resolveRefSha(repo, sourceRef, gitRunner);
  const staleRemoteRefs: string[] = [];
  const maxAttempts = 20;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidateRef = attempt === 1 ? trainRef : `${trainRef}-r${attempt}`;
    const pushRes = gitRunner(repo, ["push", remote, `${sourceRef}:${candidateRef}`]);
    if (pushRes.status === 0) {
      return {
        ok: true,
        pushedRef: candidateRef,
        pushedSha: localSha,
        createdNewRef: true,
        staleRemoteRefs,
      };
    }
    const detail = pushRes.stderr.trim() || pushRes.stdout.trim();
    if (!NON_FAST_FORWARD_RE.test(detail)) {
      return {
        ok: false,
        pushedRef: candidateRef,
        pushedSha: null,
        createdNewRef: false,
        staleRemoteRefs,
        error: `git push ${candidateRef} failed: ${detail}`,
      };
    }

    // Never force-push or rewrite an existing remote branch: reuse if same SHA, else pick -rN suffix.
    const lsRes = gitRunner(repo, ["ls-remote", "--heads", remote, candidateRef]);
    const firstLine = lsRes.stdout.trim().split(/\r?\n/)[0] ?? "";
    const remoteOid = firstLine.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (lsRes.status === 0 && HEX40_RE.test(remoteOid) && localSha && remoteOid === localSha.toLowerCase()) {
      return {
        ok: true,
        pushedRef: candidateRef,
        pushedSha: localSha,
        createdNewRef: false,
        staleRemoteRefs,
      };
    }
    staleRemoteRefs.push(candidateRef);
  }

  return {
    ok: false,
    pushedRef: trainRef,
    pushedSha: null,
    createdNewRef: false,
    staleRemoteRefs,
    error: `git push ${trainRef} failed: all ${maxAttempts} train ref attempts collided with existing remote refs (${staleRemoteRefs.join(", ")})`,
  };
}

function cleanupEphemeralTrainRef(params: {
  repo: string;
  remote: string;
  targetBranch: string;
  trainRef: string;
  gitRunner: GitRunner;
}): void {
  const { repo, remote, targetBranch, trainRef, gitRunner } = params;
  if (!trainRef.startsWith("refs/heads/train/") || trainRef === `refs/heads/${targetBranch}`) {
    return;
  }
  // Best-effort deletion of the ephemeral train/* branch created by THIS attempt when PR creation failed.
  gitRunner(repo, ["push", remote, "--delete", trainRef]);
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
  pushedTrainRef?: string;
  staleTrainRefs?: string[];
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
    const staleTrainRefs: string[] = [];
    for (const lot of includedLots) {
      const baseLotRef = `refs/heads/train/${trainId}/${lot.id}`;
      const pushLotRes = pushEphemeralTrainRef({
        repo,
        remote: config.remote,
        targetBranch: config.targetBranch,
        sourceRef: lot.headSha,
        trainRef: baseLotRef,
        gitRunner,
      });
      staleTrainRefs.push(...pushLotRes.staleRemoteRefs);
      if (!pushLotRes.ok) {
        return {
          ok: false,
          ...(staleTrainRefs.length > 0 ? { staleTrainRefs } : {}),
          error: pushLotRes.error ?? `git push ${baseLotRef} failed`,
        };
      }
      const headBranch = pushLotRes.pushedRef.replace(/^refs\/heads\//, "");
      const prRes = await ensurePullRequest({
        repo,
        remote: config.remote,
        baseBranch: config.targetBranch,
        headBranch,
        trainId,
        strategy,
        lotIds: [lot.id],
        title: buildBurstLotPrTitle(trainId, lot),
        body: buildBurstLotPrBody(config.targetBranch, lot),
      });
      if (!prRes.ok) {
        if (!prRes.prNumber && pushLotRes.createdNewRef) {
          cleanupEphemeralTrainRef({
            repo,
            remote: config.remote,
            targetBranch: config.targetBranch,
            trainRef: pushLotRes.pushedRef,
            gitRunner,
          });
        }
        return {
          ok: false,
          ...(staleTrainRefs.length > 0 ? { staleTrainRefs } : {}),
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
      ...(staleTrainRefs.length > 0 ? { staleTrainRefs } : {}),
    };
  }

  // streaming-train-pr: push the composite train ref and idempotently create/update a single PR.
  // Always requires merge-commit semantics (never --squash) so constituent PR headShas are preserved.
  const pushTrainRes = pushEphemeralTrainRef({
    repo,
    remote: config.remote,
    targetBranch: config.targetBranch,
    sourceRef: trainRef,
    trainRef,
    gitRunner,
  });
  if (!pushTrainRes.ok) {
    return {
      ok: false,
      ...(pushTrainRes.staleRemoteRefs.length > 0 ? { staleTrainRefs: pushTrainRes.staleRemoteRefs } : {}),
      error: pushTrainRes.error ?? `git push ${trainRef} failed`,
    };
  }
  const headBranch = pushTrainRes.pushedRef.replace(/^refs\/heads\//, "");
  const lotIds = includedLots.map((lot) => lot.id);
  const prRes = await ensurePullRequest({
    repo,
    remote: config.remote,
    baseBranch: config.targetBranch,
    headBranch,
    trainId,
    strategy: "streaming-train-pr",
    lotIds,
    title: buildTrainPrTitle(trainId, lotIds.length),
    body: buildTrainPrBody(trainId, config.targetBranch, includedLots),
    mergeMethod: "merge",
  });
  if (!prRes.ok) {
    if (!prRes.prNumber && pushTrainRes.createdNewRef) {
      cleanupEphemeralTrainRef({
        repo,
        remote: config.remote,
        targetBranch: config.targetBranch,
        trainRef: pushTrainRes.pushedRef,
        gitRunner,
      });
    }
    return {
      ok: false,
      ...(pushTrainRes.staleRemoteRefs.length > 0 ? { staleTrainRefs: pushTrainRes.staleRemoteRefs } : {}),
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
    pushedTrainRef: pushTrainRes.pushedRef,
    ...(pushTrainRes.staleRemoteRefs.length > 0 ? { staleTrainRefs: pushTrainRes.staleRemoteRefs } : {}),
  };
}

function resolveCommitTreeSha(repo: string, rev: string, gitRunner: GitRunner): string | null {
  const res = gitRunner(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{tree}`]);
  const trimmed = res.stdout.trim().toLowerCase();
  if (res.status === 0 && HEX40_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

async function canReuseRequiredStatusOnSingleLot(params: {
  repo: string;
  baseSha: string;
  compositeTree: string;
  activeLots: readonly IncludedTrainLot[];
  config: ReleaseTrainRepoConfig;
  gitRunner: GitRunner;
  revalidatePr?: ExecutorDeps["revalidatePr"];
}): Promise<{ reusable: boolean; fallbackReason: string | null }> {
  const { repo, baseSha, compositeTree, activeLots, config, gitRunner, revalidatePr } = params;
  if (!config.prSource.enabled || !config.prSource.reuseRequiredStatusOnSingleLot) {
    return { reusable: false, fallbackReason: null };
  }
  if (activeLots.length !== 1) return { reusable: false, fallbackReason: null };
  const lot = activeLots[0];
  if (!lot || !isGithubPrLot(lot)) return { reusable: false, fallbackReason: null };
  if (!lotContainsBase(repo, baseSha, lot, gitRunner)) return { reusable: false, fallbackReason: null };
  if (!HEX40_RE.test(compositeTree)) return { reusable: false, fallbackReason: null };
  const prTreeSha = resolveCommitTreeSha(repo, lot.headSha, gitRunner);
  if (!prTreeSha || prTreeSha !== compositeTree.toLowerCase()) return { reusable: false, fallbackReason: null };
  if (!revalidatePr) return { reusable: false, fallbackReason: "revalidatePr-unavailable" };
  try {
    const live = await revalidatePrLive({ repo, lot, config, revalidatePr });
    return { reusable: live.ok, fallbackReason: live.ok ? null : live.reason };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { reusable: false, fallbackReason: `github-read-error: ${msg}` };
  }
}

async function executeDeterministicGit(
  params: ExecuteTrainDeliveryParams,
  deps: Required<Pick<ExecutorDeps, "execFile" | "gitRunner" | "nowMs" | "classifyVerifyFailure" | "ensurePullRequest">> &
    Pick<ExecutorDeps, "revalidatePr">,
): Promise<TrainDeliveryResult> {
  const startedAt = deps.nowMs();
  const { repo, baseSha, trainId, config } = params;
  const logsDir =
    params.logsDir ?? (params.manifestPath ? join(dirname(dirname(params.manifestPath)), "logs") : null);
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

  const initialLotCount = activeLots.length;
  let lastCommandExecution: CommandExecutionRecord | null = null;

  // HAR-602: porta unitária — o `pr-verde` da ponta exacta já provou este conteúdo; como a ponta contém a
  // base, a árvore composta tem de ser idêntica à do PR. Se não for, volta à verificação composta (reserva).
  const unitGateTreeSha =
    activeLots.length === 1 && activeLots[0] ? resolveCommitTreeSha(repo, activeLots[0].headSha, deps.gitRunner) : null;
  const unitGate =
    config.verifyCommand !== null &&
    isUnitGateDelivery({ repo, baseSha, lots: activeLots, config, gitRunner: deps.gitRunner }) &&
    unitGateTreeSha !== null &&
    unitGateTreeSha === compositeTree.toLowerCase();

  // HAR-642: modo opcional (desligado por omissão) — com 1 só lote, ramo actualizado, prova de igualdade
  // por SHA de árvore e check exigido em SUCCESS nessa ponta exacta, dispensa repetição da verificação.
  const reuseDecision =
    config.verifyCommand !== null && !unitGate
      ? await canReuseRequiredStatusOnSingleLot({
          repo,
          baseSha,
          compositeTree,
          activeLots,
          config,
          gitRunner: deps.gitRunner,
          revalidatePr: deps.revalidatePr,
        })
      : { reusable: false, fallbackReason: null };
  const reusedSingleLotStatus = reuseDecision.reusable;
  const reuseStatusFallbackReason = reuseDecision.fallbackReason;

  if (config.verifyCommand && !unitGate && !reusedSingleLotStatus) {
    verifyAttempts += 1;
    const initialVerifyOut = await runVerifyOnComposite({
      repo,
      trainId,
      compositeSha,
      includedLots: activeLots,
      config,
      logsDir,
      gitRunner: deps.gitRunner,
      execFile: deps.execFile,
      nowMs: deps.nowMs,
    });
    const initialVerify = initialVerifyOut.result;
    lastCommandExecution = initialVerifyOut.record;

    if (initialVerify.status !== 0 || initialVerify.timedOut) {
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
        const externalError = initialVerify.timedOut
          ? formatVerifyFailureMessage(lastCommandExecution, initialLotCount === 1)
          : lastCommandExecution.stderrTail.join("\n").trim() ||
            lastCommandExecution.stdoutTail.join("\n").trim() ||
            formatVerifyFailureMessage(lastCommandExecution, initialLotCount === 1);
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
          lastCommandExecution,
          error: externalError,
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
          lastCommandExecution,
          error: formatVerifyFailureMessage(lastCommandExecution, initialLotCount === 1),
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
            lastCommandExecution,
            error: lastCommandExecution?.timedOut
              ? formatVerifyFailureMessage(lastCommandExecution, initialLotCount === 1)
              : "External verification failure during bisection",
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
            lastCommandExecution,
            error: `Bisection stopped: ${step.reason}`,
          };
        }

        if (step.action === "evict-culprit") {
          bisectionSteps += 1;
          evictedLotIds.push(step.culpritLotId);
          workingLots = workingLots.filter((lot) => lot.id !== step.culpritLotId);
          const candidateGood = [...promotedLots, ...workingLots];
          if (candidateGood.length === 0) {
            const failMsg =
              initialLotCount === 1 && lastCommandExecution
                ? formatVerifyFailureMessage(lastCommandExecution, true)
                : lastCommandExecution
                  ? `todos os lotes expulsos na bissecção: ${formatVerifyFailureMessage(lastCommandExecution, false)}`
                  : initialLotCount === 1
                    ? "verificação do lote falhou"
                    : "All lots evicted during bisection";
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
              lastCommandExecution,
              error: failMsg,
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
          const recheckOut = await runVerifyOnComposite({
            repo,
            trainId,
            compositeSha: recomposed.compositeSha,
            includedLots: recomposed.includedLots,
            config,
            logsDir,
            gitRunner: deps.gitRunner,
            execFile: deps.execFile,
            nowMs: deps.nowMs,
          });
          const recheck = recheckOut.result;
          lastCommandExecution = recheckOut.record;
          if (recheck.status === 0 && !recheck.timedOut) {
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
              lastCommandExecution,
              error: recheck.timedOut
                ? formatVerifyFailureMessage(lastCommandExecution, false)
                : "External failure while verifying recomposed lots",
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
        const subsetVerifyOut = await runVerifyOnComposite({
          repo,
          trainId,
          compositeSha: subsetComposed.compositeSha,
          includedLots: subsetComposed.includedLots,
          config,
          logsDir,
          gitRunner: deps.gitRunner,
          execFile: deps.execFile,
          nowMs: deps.nowMs,
        });
        const subsetVerify = subsetVerifyOut.result;
        lastCommandExecution = subsetVerifyOut.record;

        if (subsetVerify.status === 0 && !subsetVerify.timedOut) {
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
          const rightVerifyOut = await runVerifyOnComposite({
            repo,
            trainId,
            compositeSha: rightComposed.compositeSha,
            includedLots: rightComposed.includedLots,
            config,
            logsDir,
            gitRunner: deps.gitRunner,
            execFile: deps.execFile,
            nowMs: deps.nowMs,
          });
          const rightVerify = rightVerifyOut.result;
          lastCommandExecution = rightVerifyOut.record;

          if (rightVerify.status === 0 && !rightVerify.timedOut) {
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
              lastCommandExecution,
              error: rightVerify.timedOut
                ? formatVerifyFailureMessage(lastCommandExecution, false)
                : "External failure while testing right bisection half",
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
            lastCommandExecution,
            error: subsetVerify.timedOut
              ? formatVerifyFailureMessage(lastCommandExecution, false)
              : "External failure while testing bisection subset",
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
              const splitMsg =
                initialLotCount === 1 && lastCommandExecution
                  ? formatVerifyFailureMessage(lastCommandExecution, true)
                  : lastCommandExecution
                    ? `todos os lotes expulsos na bissecção: ${formatVerifyFailureMessage(lastCommandExecution, false)}`
                    : initialLotCount === 1
                      ? "verificação do lote falhou"
                      : "All lots evicted during binary split";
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
                lastCommandExecution,
                error: splitMsg,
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
            const recheckOut = await runVerifyOnComposite({
              repo,
              trainId,
              compositeSha: recomposed.compositeSha,
              includedLots: recomposed.includedLots,
              config,
              logsDir,
              gitRunner: deps.gitRunner,
              execFile: deps.execFile,
              nowMs: deps.nowMs,
            });
            const recheck = recheckOut.result;
            lastCommandExecution = recheckOut.record;
            if (recheck.status === 0 && !recheck.timedOut) {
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
                lastCommandExecution,
                error: recheck.timedOut
                  ? formatVerifyFailureMessage(lastCommandExecution, false)
                  : "External failure while verifying recomposed lots",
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
  let guardResults: ReleaseTrainGuardExecutionResult[] | undefined;
  const pushesDirectlyToTarget =
    config.integrationStrategy === "local-merge-push" ||
    config.integrationStrategy === "direct-main";
  if (
    pushesDirectlyToTarget &&
    (unitGate ||
      reusedSingleLotStatus ||
      config.requirePreMergeGuards ||
      config.preMergeCommand !== null ||
      config.autoIntegrationSwitchPath !== null ||
      config.excludeMigrationPaths.length > 0 ||
      Boolean(deps.revalidatePr))
  ) {
    const prePushGuard = await runLocalMergePushGuards({
      repo,
      trainId,
      baseSha,
      activeLots,
      config,
      unitGate,
      reusedSingleLotStatus,
      logsDir,
      gitRunner: deps.gitRunner,
      execFile: deps.execFile,
      nowMs: deps.nowMs,
      revalidatePr: deps.revalidatePr,
    });
    guardResults = prePushGuard.guardResults;
    if (!prePushGuard.ok) {
      for (const lotId of prePushGuard.evictLotIds) {
        if (!evictedLotIds.includes(lotId)) evictedLotIds.push(lotId);
      }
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
        guardResults,
        ...(prePushGuard.lastCommandExecution ? { lastCommandExecution: prePushGuard.lastCommandExecution } : {}),
        error: prePushGuard.reason,
      };
    }
  } else if (reusedSingleLotStatus && deps.revalidatePr && activeLots.length === 1) {
    // Revalidação obrigatória imediatamente antes do push mesmo em estratégias não directas
    const rev = await revalidatePrLive({ repo, lot: activeLots[0]!, config, revalidatePr: deps.revalidatePr });
    if (!rev.ok) {
      if (!evictedLotIds.includes(activeLots[0]!.id)) evictedLotIds.push(activeLots[0]!.id);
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
        error: rev.reason,
      };
    }
  }

  let currentBaseSha = baseSha;
  if (pushesDirectlyToTarget && params.onBeforePromote) {
    await params.onBeforePromote({ trainId, compositeSha, includedLots: activeLots });
  }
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
      const reverifyOut = await runVerifyOnComposite({
        repo,
        trainId,
        compositeSha,
        includedLots: activeLots,
        config,
        logsDir,
        gitRunner: deps.gitRunner,
        execFile: deps.execFile,
        nowMs: deps.nowMs,
      });
      const reverify = reverifyOut.result;
      lastCommandExecution = reverifyOut.record;
      if (reverify.status !== 0 || reverify.timedOut) {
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
          lastCommandExecution,
          error: formatVerifyFailureMessage(lastCommandExecution, activeLots.length === 1),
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
    // BBP-193 (A): nenhum git push para o ramo alvo sem as 3 guardas pré-fusão corridas DEPOIS da última composição.
    if (
      pushesDirectlyToTarget &&
      (unitGate ||
        reusedSingleLotStatus ||
        config.requirePreMergeGuards ||
        config.preMergeCommand !== null ||
        config.autoIntegrationSwitchPath !== null ||
        config.excludeMigrationPaths.length > 0 ||
        Boolean(deps.revalidatePr))
    ) {
      const retryPrePushGuard = await runLocalMergePushGuards({
        repo,
        trainId,
        baseSha: currentBaseSha,
        activeLots,
        config,
        unitGate,
        reusedSingleLotStatus: false,
        logsDir,
        gitRunner: deps.gitRunner,
        execFile: deps.execFile,
        nowMs: deps.nowMs,
        revalidatePr: deps.revalidatePr,
      });
      guardResults = retryPrePushGuard.guardResults;
      if (!retryPrePushGuard.ok) {
        for (const lotId of retryPrePushGuard.evictLotIds) {
          if (!evictedLotIds.includes(lotId)) evictedLotIds.push(lotId);
        }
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
          guardResults,
          ...(retryPrePushGuard.lastCommandExecution
            ? { lastCommandExecution: retryPrePushGuard.lastCommandExecution }
            : {}),
          error: retryPrePushGuard.reason,
        };
      }
    } else if (reusedSingleLotStatus && deps.revalidatePr && activeLots.length === 1) {
      const retryRev = await revalidatePrLive({
        repo,
        lot: activeLots[0]!,
        config,
        revalidatePr: deps.revalidatePr,
      });
      if (!retryRev.ok) {
        if (!evictedLotIds.includes(activeLots[0]!.id)) evictedLotIds.push(activeLots[0]!.id);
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
          error: retryRev.reason,
        };
      }
    }

    if (pushesDirectlyToTarget && params.onBeforePromote) {
      await params.onBeforePromote({ trainId, compositeSha, includedLots: activeLots });
    }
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
      trainRef: promoted.pushedTrainRef ?? trainRef,
      localSync: null,
      verifyAttempts,
      bisectionSteps,
      durationMs: Math.max(0, deps.nowMs() - startedAt),
      ...(promoted.staleTrainRefs?.length ? { staleTrainRefs: promoted.staleTrainRefs } : {}),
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
    trainRef: promoted.pushedTrainRef ?? trainRef,
    localSync,
    verifyAttempts,
    bisectionSteps,
    durationMs: Math.max(0, deps.nowMs() - startedAt),
    pullRequests: promoted.pullRequests,
    externalRef: promoted.pullRequests?.[0]?.prUrl,
    ...(promoted.staleTrainRefs?.length ? { staleTrainRefs: promoted.staleTrainRefs } : {}),
    ...(guardResults ? { guardResults } : {}),
    ...(reuseStatusFallbackReason ? { reuseStatusFallbackReason } : {}),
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
        revalidatePr: params.deps?.revalidatePr,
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
