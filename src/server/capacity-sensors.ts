import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

export type SensorQuality = "ok" | "unsupported" | "unknown";
export type OverallSampleQuality = "ok" | "degraded" | "blocked";
export type PoolHealthState = "green" | "yellow" | "red" | "unknown";

export interface CapacityCpuSample {
  load1: number | null;
  cores: number | null;
  ratio: number | null;
}

export interface CapacityRamSample {
  available: number | null;
  total: number | null;
}

export interface CapacityVolumeSample {
  id: string;
  free: number;
  total: number;
}

export interface CapacityPidsSample {
  current: number | null;
  max: number | null;
}

export interface CapacityBbSample {
  globalLimit: number | null;
  hostLimit: number | null;
  globalUsed: number | null;
  hostUsed: number | null;
}

export interface CapacityPoolSnapshot {
  poolKey: string;
  state: PoolHealthState;
  usedPercent: number | null;
  readyCount: number;
  exhausted: boolean;
}

export interface CapacitySampleQuality {
  host: SensorQuality;
  cpu: SensorQuality;
  ram: SensorQuality;
  volumes: SensorQuality;
  pids: SensorQuality;
  bb: SensorQuality;
  pools: SensorQuality;
  cgroup: SensorQuality;
  overall: OverallSampleQuality;
}

export interface CapacitySample {
  sampleId: string;
  hostId: string;
  observedAtMs: number;
  cpu: CapacityCpuSample;
  ram: CapacityRamSample;
  volumes: CapacityVolumeSample[];
  pids: CapacityPidsSample;
  bb: CapacityBbSample;
  pools: CapacityPoolSnapshot[] | null;
  quality: CapacitySampleQuality;
  blocked: boolean;
  blockingReasons: string[];
  sensorReasons?: Record<string, string>;
}

export type AuthorizedRootInput =
  | string
  | {
      path: string;
      allowedBase?: string;
      projectRoot?: string;
    };

export interface ReadCapacitySampleInput {
  hostId: string;
  bbHostId?: string | null;
  policyReadFailed?: boolean;
  roots: readonly AuthorizedRootInput[];
  allowedRootBases?: readonly string[];
  now?: () => number;
  signal?: AbortSignal;
  maxSampleAgeMs?: number;
  timeoutMs?: number;
}

export interface OsAdapter {
  loadavg: () => number[];
  cpus: () => readonly unknown[];
  availableParallelism?: () => number;
  freemem: () => number;
  totalmem: () => number;
  hostname?: () => string;
}

export interface StatFsBigIntLike {
  bavail: bigint;
  blocks: bigint;
  bsize: bigint;
  type?: bigint | number;
}

export interface FsAdapter {
  readFileSync: (path: string, encoding: BufferEncoding) => string;
  realpathSync: (path: string) => string;
  lstatSync?: (path: string) => { isSymbolicLink: () => boolean };
  statSync: (path: string, options?: { bigint?: boolean }) => { dev: bigint | number };
  statfsSync: (path: string, options: { bigint: true }) => StatFsBigIntLike;
}

export interface ConcurrencyLimitHostEntry {
  id?: string;
  name?: string;
  effectiveLimit?: number;
  limit?: number;
  status?: string;
}

export interface ConcurrencyLimitStatus {
  globalLimit?: number;
  hosts?: readonly ConcurrencyLimitHostEntry[];
  observedAtMs?: number;
}

export interface BbThreadRecord {
  id: string;
  environmentHostId?: string | null;
  hostId?: string | null;
  machineId?: string | null;
  status?: string | null;
  active?: boolean;
  consumingSlot?: boolean;
  external?: boolean;
}

export interface BbThreadsPage {
  threads: readonly BbThreadRecord[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

export interface BbActiveClaimRecord {
  claimId?: string;
  id?: string;
  threadId?: string | null;
  environmentHostId?: string | null;
  hostId?: string | null;
  status?: string | null;
}

export interface RawPoolEntry {
  poolKey?: unknown;
  state?: unknown;
  usedPercent?: unknown;
  minUsedPercent?: unknown;
  readyCount?: unknown;
  readyAccounts?: unknown;
  exhausted?: unknown;
  [extra: string]: unknown;
}

export type PoolsReadResult =
  | null
  | undefined
  | readonly RawPoolEntry[]
  | {
      status: "ok" | "unsupported" | "unknown";
      pools?: readonly RawPoolEntry[] | null;
      observedAtMs?: number;
      reason?: string;
      detail?: string;
    };

export interface CapacitySensorsDeps {
  localHostId: string | (() => string | Promise<string>);
  platform?: NodeJS.Platform;
  os?: OsAdapter;
  fs?: FsAdapter;
  readConcurrencyLimitStatus?: (signal?: AbortSignal) => Promise<ConcurrencyLimitStatus | null>;
  listThreadsPage?: (args: {
    cursor?: string | null;
    limit: number;
    signal?: AbortSignal;
  }) => Promise<BbThreadsPage | null>;
  readActiveClaims?: (signal?: AbortSignal) => Promise<readonly BbActiveClaimRecord[] | null>;
  readPools?: (signal?: AbortSignal) => Promise<PoolsReadResult>;
  readRemoteHostSample?: (input: ReadCapacitySampleInput) => Promise<CapacitySample | null>;
  createSampleId?: (hostId: string, observedAtMs: number) => string;
  maxThreadPages?: number;
  threadsPageLimit?: number;
}

const DEFAULT_MAX_SAMPLE_AGE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_THREAD_PAGES = 50;
const DEFAULT_THREADS_PAGE_LIMIT = 100;
const FUTURE_CLOCK_SKEW_MS = 5_000;

const ACTIVE_THREAD_STATUSES = new Set([
  "running",
  "active",
  "queued",
  "starting",
  "pending",
  "in_progress",
  "busy",
]);

const TERMINAL_CLAIM_STATUSES = new Set([
  "released",
  "expired",
  "cancelled",
  "canceled",
  "done",
  "completed",
  "failed",
]);

const READY_HOST_STATUSES = new Set(["connected", "online", "ready"]);

let sampleSequence = 0;

function defaultCreateSampleId(hostId: string, observedAtMs: number): string {
  sampleSequence += 1;
  const digest = createHash("sha256")
    .update(`${hostId}:${observedAtMs}:${sampleSequence}`)
    .digest("hex")
    .slice(0, 16);
  return `smp_${digest}`;
}

function defaultOsAdapter(): OsAdapter {
  return {
    loadavg: () => nodeOs.loadavg(),
    cpus: () => nodeOs.cpus(),
    availableParallelism:
      typeof nodeOs.availableParallelism === "function"
        ? () => nodeOs.availableParallelism()
        : undefined,
    freemem: () => nodeOs.freemem(),
    totalmem: () => nodeOs.totalmem(),
    hostname: () => nodeOs.hostname(),
  };
}

function defaultFsAdapter(): FsAdapter {
  return {
    readFileSync: (filePath, encoding) => nodeFs.readFileSync(filePath, encoding),
    realpathSync: (filePath) => nodeFs.realpathSync(filePath),
    lstatSync: (filePath) => nodeFs.lstatSync(filePath),
    statSync: (filePath, options) =>
      options?.bigint ? nodeFs.statSync(filePath, { bigint: true }) : nodeFs.statSync(filePath),
    statfsSync: (filePath, options) => nodeFs.statfsSync(filePath, options),
  };
}

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function isPermissionError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "EACCES" || code === "EPERM";
}

function isNotFoundError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

function isTimeoutError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (code === "ETIMEDOUT" || code === "TIMEOUT") return true;
  if (err instanceof Error && err.name === "TimeoutError") return true;
  return false;
}

function isAbortError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (code === "ABORT_ERR") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

function isFiniteNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isStaleTimestamp(observedAtMs: number, nowMs: number, maxAgeMs: number): boolean {
  if (!Number.isFinite(observedAtMs)) return true;
  if (nowMs - observedAtMs > maxAgeMs) return true;
  if (observedAtMs - nowMs > FUTURE_CLOCK_SKEW_MS) return true;
  return false;
}

function makeOpaqueVolumeId(dev: bigint | number): string {
  const digest = createHash("sha256")
    .update(`dev:${String(dev)}`)
    .digest("hex")
    .slice(0, 12);
  return `vol_${digest}`;
}

function isSafePoolKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (/[\\/@\s]/.test(trimmed)) return false;
  return true;
}

function sanitizePoolEntry(raw: RawPoolEntry): CapacityPoolSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  if (!isSafePoolKey(raw.poolKey)) return null;

  const state: PoolHealthState =
    raw.state === "green" || raw.state === "yellow" || raw.state === "red" || raw.state === "unknown"
      ? raw.state
      : "unknown";

  const rawUsedPercent = raw.usedPercent !== undefined ? raw.usedPercent : raw.minUsedPercent;
  const usedPercent =
    typeof rawUsedPercent === "number" && Number.isFinite(rawUsedPercent) && rawUsedPercent >= 0
      ? rawUsedPercent
      : null;

  const rawReady = raw.readyCount !== undefined ? raw.readyCount : raw.readyAccounts;
  const readyCount = isFiniteNonNegInt(rawReady) ? rawReady : 0;
  const exhausted = typeof raw.exhausted === "boolean" ? raw.exhausted : readyCount === 0;

  return {
    poolKey: raw.poolKey.trim(),
    state,
    usedPercent,
    readyCount,
    exhausted,
  };
}

function unescapeMountField(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 8)),
  );
}

function parseCgroup2MountPoint(mountinfo: string): string | null {
  for (const line of mountinfo.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const sepIdx = line.indexOf(" - ");
    if (sepIdx === -1) continue;
    const left = line.slice(0, sepIdx).split(" ");
    const right = line.slice(sepIdx + 3).split(" ");
    const fsType = right[0];
    if (fsType === "cgroup2" && left.length >= 5 && left[4]) {
      return unescapeMountField(left[4]);
    }
  }
  return null;
}

function parseCgroup2RelativePath(procCgroup: string): string | null {
  for (const line of procCgroup.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("0::")) {
      return trimmed.slice(3);
    }
  }
  return null;
}

function buildCgroupAncestorChain(mountPoint: string, relativePath: string): string[] | null {
  const normalizedMount = nodePath.posix.normalize(mountPoint).replace(/\/+$/, "") || "/";
  const trimmedRel = relativePath.trim();
  const segments = trimmedRel
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== ".");

  if (segments.some((seg) => seg === "..")) {
    return null;
  }

  const chain: string[] = [];
  for (let i = segments.length; i >= 0; i -= 1) {
    const suffix = segments.slice(0, i).join("/");
    if (!suffix) {
      chain.push(normalizedMount);
    } else {
      chain.push(normalizedMount === "/" ? `/${suffix}` : `${normalizedMount}/${suffix}`);
    }
  }
  return chain;
}

interface CgroupV2ReadResult {
  quality: SensorQuality;
  cpuQuotaCores: number | null;
  memoryMax: number | null;
  memoryAvailable: number | null;
  memoryUnknownReason: string | null;
  pidsCurrent: number | null;
  pidsMax: number | null;
  pidsQuality: SensorQuality;
  pidsUnknownReason: string | null;
  permissionDenied: boolean;
  cpuUnknownReason: string | null;
}

function readOptionalCgroupFile(
  fsAdapter: FsAdapter,
  filePath: string,
): { status: "ok"; content: string } | { status: "missing" } | { status: "eacces" } | { status: "error" } {
  try {
    const content = fsAdapter.readFileSync(filePath, "utf8");
    return { status: "ok", content };
  } catch (err) {
    if (isNotFoundError(err)) return { status: "missing" };
    if (isPermissionError(err)) return { status: "eacces" };
    return { status: "error" };
  }
}

function parseNonNegIntLine(content: string): number | "max" | null {
  const trimmed = content.trim();
  if (trimmed === "max") return "max";
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function parseCpuMaxLine(content: string): number | "max" | null {
  const parts = content.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const [quotaRaw, periodRaw] = parts;
  if (quotaRaw === "max") return "max";
  if (!/^\d+$/.test(quotaRaw) || !/^\d+$/.test(periodRaw)) return null;
  const quota = Number(quotaRaw);
  const period = Number(periodRaw);
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) {
    return null;
  }
  return quota / period;
}

function readCgroupV2(platform: NodeJS.Platform, fsAdapter: FsAdapter): CgroupV2ReadResult {
  const unsupportedBase: CgroupV2ReadResult = {
    quality: "unsupported",
    cpuQuotaCores: null,
    memoryMax: null,
    memoryAvailable: null,
    memoryUnknownReason: null,
    pidsCurrent: null,
    pidsMax: null,
    pidsQuality: "unsupported",
    pidsUnknownReason: null,
    permissionDenied: false,
    cpuUnknownReason: null,
  };

  if (platform !== "linux") {
    return unsupportedBase;
  }

  const mountinfoRes = readOptionalCgroupFile(fsAdapter, "/proc/self/mountinfo");
  if (mountinfoRes.status === "eacces") {
    return {
      ...unsupportedBase,
      quality: "unknown",
      pidsQuality: "unknown",
      permissionDenied: true,
      cpuUnknownReason: "eacces",
      memoryUnknownReason: "eacces",
      pidsUnknownReason: "eacces",
    };
  }
  if (mountinfoRes.status === "missing") {
    return unsupportedBase;
  }
  if (mountinfoRes.status === "error") {
    return {
      ...unsupportedBase,
      quality: "unknown",
      pidsQuality: "unknown",
      cpuUnknownReason: "cgroup_unreadable",
      memoryUnknownReason: "cgroup_unreadable",
      pidsUnknownReason: "cgroup_unreadable",
    };
  }

  const mountPoint = parseCgroup2MountPoint(mountinfoRes.content);
  if (!mountPoint) {
    return unsupportedBase;
  }

  const procCgroupRes = readOptionalCgroupFile(fsAdapter, "/proc/self/cgroup");
  if (procCgroupRes.status === "eacces") {
    return {
      ...unsupportedBase,
      quality: "unknown",
      pidsQuality: "unknown",
      permissionDenied: true,
      cpuUnknownReason: "eacces",
      memoryUnknownReason: "eacces",
      pidsUnknownReason: "eacces",
    };
  }
  if (procCgroupRes.status === "missing") {
    return unsupportedBase;
  }
  if (procCgroupRes.status === "error") {
    return {
      ...unsupportedBase,
      quality: "unknown",
      pidsQuality: "unknown",
      cpuUnknownReason: "cgroup_unreadable",
      memoryUnknownReason: "cgroup_unreadable",
      pidsUnknownReason: "cgroup_unreadable",
    };
  }

  const relPath = parseCgroup2RelativePath(procCgroupRes.content);
  if (relPath === null) {
    return unsupportedBase;
  }

  const chain = buildCgroupAncestorChain(mountPoint, relPath);
  if (!chain || chain.length === 0) {
    return {
      ...unsupportedBase,
      quality: "unknown",
      pidsQuality: "unknown",
      cpuUnknownReason: "cgroup_invalid_path",
      memoryUnknownReason: "cgroup_invalid_path",
      pidsUnknownReason: "cgroup_invalid_path",
    };
  }

  let permissionDenied = false;
  let cpuQuotaCores: number | null = null;
  let cpuUnknownReason: string | null = null;

  let memoryMax: number | null = null;
  let memoryAvailable: number | null = null;
  let memoryUnknownReason: string | null = null;

  let bestPidsConstraint: { current: number; max: number; remaining: number } | null = null;
  let leafPidsCurrent: number | null = null;
  let sawAnyPidsFile = false;
  let pidsUnknownReason: string | null = null;

  for (let idx = 0; idx < chain.length; idx += 1) {
    const dir = chain[idx];

    // CPU quota
    const cpuMaxFile = readOptionalCgroupFile(fsAdapter, nodePath.posix.join(dir, "cpu.max"));
    if (cpuMaxFile.status === "eacces") {
      permissionDenied = true;
      cpuUnknownReason = "eacces";
    } else if (cpuMaxFile.status === "error") {
      cpuUnknownReason = cpuUnknownReason ?? "cgroup_cpu_unreadable";
    } else if (cpuMaxFile.status === "ok") {
      const parsed = parseCpuMaxLine(cpuMaxFile.content);
      if (parsed === null) {
        cpuUnknownReason = cpuUnknownReason ?? "cgroup_cpu_invalid";
      } else if (parsed !== "max") {
        cpuQuotaCores = cpuQuotaCores === null ? parsed : Math.min(cpuQuotaCores, parsed);
      }
    }

    // Memory limit
    const memMaxFile = readOptionalCgroupFile(fsAdapter, nodePath.posix.join(dir, "memory.max"));
    if (memMaxFile.status === "eacces") {
      permissionDenied = true;
      memoryUnknownReason = "eacces";
    } else if (memMaxFile.status === "error") {
      memoryUnknownReason = memoryUnknownReason ?? "cgroup_memory_unreadable";
    } else if (memMaxFile.status === "ok") {
      const parsedMax = parseNonNegIntLine(memMaxFile.content);
      if (parsedMax === null) {
        memoryUnknownReason = memoryUnknownReason ?? "cgroup_memory_invalid";
      } else if (parsedMax !== "max") {
        const memCurFile = readOptionalCgroupFile(fsAdapter, nodePath.posix.join(dir, "memory.current"));
        if (memCurFile.status === "eacces") {
          permissionDenied = true;
          memoryUnknownReason = "eacces";
        } else if (memCurFile.status !== "ok") {
          memoryUnknownReason = memoryUnknownReason ?? "cgroup_memory_current_missing";
        } else {
          const parsedCur = parseNonNegIntLine(memCurFile.content);
          if (parsedCur === null || parsedCur === "max") {
            memoryUnknownReason = memoryUnknownReason ?? "cgroup_memory_current_invalid";
          } else {
            const avail = Math.max(0, parsedMax - parsedCur);
            memoryMax = memoryMax === null ? parsedMax : Math.min(memoryMax, parsedMax);
            memoryAvailable = memoryAvailable === null ? avail : Math.min(memoryAvailable, avail);
          }
        }
      }
    }

    // PIDs limit
    const pidsMaxFile = readOptionalCgroupFile(fsAdapter, nodePath.posix.join(dir, "pids.max"));
    const pidsCurFile = readOptionalCgroupFile(fsAdapter, nodePath.posix.join(dir, "pids.current"));

    if (pidsMaxFile.status === "eacces" || pidsCurFile.status === "eacces") {
      permissionDenied = true;
      pidsUnknownReason = "eacces";
      continue;
    }
    if (pidsMaxFile.status === "error" || pidsCurFile.status === "error") {
      pidsUnknownReason = pidsUnknownReason ?? "cgroup_pids_unreadable";
      continue;
    }

    if (pidsMaxFile.status === "ok" || pidsCurFile.status === "ok") {
      sawAnyPidsFile = true;
    }

    if (idx === 0 && pidsCurFile.status === "ok") {
      const parsedLeafCur = parseNonNegIntLine(pidsCurFile.content);
      if (typeof parsedLeafCur === "number") {
        leafPidsCurrent = parsedLeafCur;
      } else {
        pidsUnknownReason = pidsUnknownReason ?? "cgroup_pids_current_invalid";
      }
    }

    if (pidsMaxFile.status === "ok") {
      const parsedMax = parseNonNegIntLine(pidsMaxFile.content);
      if (parsedMax === null) {
        pidsUnknownReason = pidsUnknownReason ?? "cgroup_pids_max_invalid";
      } else if (parsedMax !== "max") {
        if (pidsCurFile.status !== "ok") {
          pidsUnknownReason = pidsUnknownReason ?? "cgroup_pids_current_missing";
        } else {
          const parsedCur = parseNonNegIntLine(pidsCurFile.content);
          if (typeof parsedCur !== "number") {
            pidsUnknownReason = pidsUnknownReason ?? "cgroup_pids_current_invalid";
          } else {
            const remaining = Math.max(0, parsedMax - parsedCur);
            if (
              bestPidsConstraint === null ||
              remaining < bestPidsConstraint.remaining ||
              (remaining === bestPidsConstraint.remaining && parsedMax < bestPidsConstraint.max)
            ) {
              bestPidsConstraint = { current: parsedCur, max: parsedMax, remaining };
            }
          }
        }
      }
    }
  }

  let pidsQuality: SensorQuality;
  let pidsCurrent: number | null = null;
  let pidsMax: number | null = null;

  if (pidsUnknownReason !== null) {
    pidsQuality = "unknown";
  } else if (bestPidsConstraint !== null) {
    pidsQuality = "ok";
    pidsCurrent = bestPidsConstraint.current;
    pidsMax = bestPidsConstraint.max;
  } else if (sawAnyPidsFile) {
    pidsQuality = "ok";
    pidsCurrent = leafPidsCurrent;
    pidsMax = null;
  } else {
    pidsQuality = "unsupported";
  }

  const cgroupQuality: SensorQuality =
    permissionDenied || cpuUnknownReason !== null || memoryUnknownReason !== null || pidsUnknownReason !== null
      ? "unknown"
      : "ok";

  return {
    quality: cgroupQuality,
    cpuQuotaCores,
    memoryMax,
    memoryAvailable,
    memoryUnknownReason,
    pidsCurrent,
    pidsMax,
    pidsQuality,
    pidsUnknownReason,
    permissionDenied,
    cpuUnknownReason,
  };
}

function parseMeminfoBytes(content: string): { availableBytes: number | null; totalBytes: number | null } {
  const availMatch = content.match(/^MemAvailable:\s+(\d+)\s+kB\b/m);
  const totalMatch = content.match(/^MemTotal:\s+(\d+)\s+kB\b/m);
  const availableBytes = availMatch ? Number(availMatch[1]) * 1024 : null;
  const totalBytes = totalMatch ? Number(totalMatch[1]) * 1024 : null;
  return {
    availableBytes: availableBytes !== null && Number.isFinite(availableBytes) ? availableBytes : null,
    totalBytes: totalBytes !== null && Number.isFinite(totalBytes) ? totalBytes : null,
  };
}

function isPathInsideBase(targetReal: string, baseReal: string): boolean {
  const rel = nodePath.relative(baseReal, targetReal);
  if (rel === "") return true;
  return !rel.startsWith("..") && !nodePath.isAbsolute(rel);
}

function isAbsoluteRootPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes("\0")) return false;
  return nodePath.isAbsolute(rawPath);
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<T> {
  if (outerSignal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const err = new Error("Sensor operation timed out");
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

function isActiveSlotThread(thread: BbThreadRecord): boolean {
  if (!thread || typeof thread !== "object" || typeof thread.id !== "string" || !thread.id.trim()) {
    return false;
  }
  if (thread.consumingSlot === true || thread.active === true) return true;
  if (typeof thread.status === "string") {
    return ACTIVE_THREAD_STATUSES.has(thread.status.trim().toLowerCase());
  }
  return false;
}

function isActiveClaim(claim: BbActiveClaimRecord): boolean {
  if (!claim || typeof claim !== "object") return false;
  if (typeof claim.status === "string" && TERMINAL_CLAIM_STATUSES.has(claim.status.trim().toLowerCase())) {
    return false;
  }
  const hasThreadId = typeof claim.threadId === "string" && claim.threadId.trim().length > 0;
  const hasClaimId =
    (typeof claim.claimId === "string" && claim.claimId.trim().length > 0) ||
    (typeof claim.id === "string" && claim.id.trim().length > 0);
  return hasThreadId || hasClaimId;
}

function makeBlockedSample(
  sampleId: string,
  hostId: string,
  observedAtMs: number,
  reasons: string[],
  hostQuality: SensorQuality = "unknown",
): CapacitySample {
  return {
    sampleId,
    hostId,
    observedAtMs,
    cpu: { load1: null, cores: null, ratio: null },
    ram: { available: null, total: null },
    volumes: [],
    pids: { current: null, max: null },
    bb: { globalLimit: null, hostLimit: null, globalUsed: null, hostUsed: null },
    pools: null,
    quality: {
      host: hostQuality,
      cpu: "unknown",
      ram: "unknown",
      volumes: "unknown",
      pids: "unknown",
      bb: "unknown",
      pools: "unknown",
      cgroup: "unknown",
      overall: "blocked",
    },
    blocked: true,
    blockingReasons: Array.from(new Set(reasons)),
  };
}

function normalizeQuality(value: unknown): SensorQuality {
  if (value === "ok" || value === "unsupported" || value === "unknown") return value;
  return "unknown";
}

function sanitizeRemoteSample(
  remote: CapacitySample,
  expectedHostId: string,
  nowMs: number,
  maxSampleAgeMs: number,
  sampleId: string,
): CapacitySample {
  if (remote.hostId !== expectedHostId) {
    return makeBlockedSample(sampleId, expectedHostId, nowMs, ["host_mismatch"], "unknown");
  }
  if (isStaleTimestamp(remote.observedAtMs, nowMs, maxSampleAgeMs)) {
    return makeBlockedSample(sampleId, expectedHostId, remote.observedAtMs, ["stale_signal"], "ok");
  }

  const sanitizedVolumes: CapacityVolumeSample[] = [];
  const seenVol = new Set<string>();
  for (const vol of Array.isArray(remote.volumes) ? remote.volumes : []) {
    if (!vol || typeof vol.id !== "string" || /[\\/]/.test(vol.id)) continue;
    if (seenVol.has(vol.id)) continue;
    if (!Number.isFinite(vol.free) || vol.free < 0 || !Number.isFinite(vol.total) || vol.total <= 0) continue;
    seenVol.add(vol.id);
    sanitizedVolumes.push({ id: vol.id, free: vol.free, total: vol.total });
  }

  let sanitizedPools: CapacityPoolSnapshot[] | null = null;
  if (Array.isArray(remote.pools)) {
    sanitizedPools = remote.pools
      .map((entry) => sanitizePoolEntry(entry as unknown as RawPoolEntry))
      .filter((entry): entry is CapacityPoolSnapshot => entry !== null);
  }

  const blockingReasons = Array.isArray(remote.blockingReasons)
    ? remote.blockingReasons.filter((r): r is string => typeof r === "string" && !/[\\/]/.test(r))
    : [];

  const qHost = normalizeQuality(remote.quality?.host);
  const qCpu = normalizeQuality(remote.quality?.cpu);
  const qRam = normalizeQuality(remote.quality?.ram);
  const qVolumes = normalizeQuality(remote.quality?.volumes);
  const qPids = normalizeQuality(remote.quality?.pids);
  const qBb = normalizeQuality(remote.quality?.bb);
  const qPools = normalizeQuality(remote.quality?.pools);
  const qCgroup = normalizeQuality(remote.quality?.cgroup);

  const hasUnknownCritical =
    qHost === "unknown" ||
    qCpu === "unknown" ||
    qRam === "unknown" ||
    qVolumes === "unknown" ||
    qPids === "unknown" ||
    qBb === "unknown" ||
    qPools === "unknown" ||
    qCgroup === "unknown";

  const blocked = Boolean(remote.blocked) || hasUnknownCritical || blockingReasons.length > 0;
  const hasUnsupported = qCgroup === "unsupported" || qPids === "unsupported" || qPools === "unsupported";
  const overall: OverallSampleQuality = blocked ? "blocked" : hasUnsupported ? "degraded" : "ok";

  return {
    sampleId: typeof remote.sampleId === "string" && remote.sampleId ? remote.sampleId : sampleId,
    hostId: expectedHostId,
    observedAtMs: remote.observedAtMs,
    cpu: {
      load1: remote.cpu?.load1 ?? null,
      cores: remote.cpu?.cores ?? null,
      ratio: remote.cpu?.ratio ?? null,
    },
    ram: {
      available: remote.ram?.available ?? null,
      total: remote.ram?.total ?? null,
    },
    volumes: sanitizedVolumes,
    pids: {
      current: remote.pids?.current ?? null,
      max: remote.pids?.max ?? null,
    },
    bb: {
      globalLimit: remote.bb?.globalLimit ?? null,
      hostLimit: remote.bb?.hostLimit ?? null,
      globalUsed: remote.bb?.globalUsed ?? null,
      hostUsed: remote.bb?.hostUsed ?? null,
    },
    pools: sanitizedPools,
    quality: {
      host: qHost,
      cpu: qCpu,
      ram: qRam,
      volumes: qVolumes,
      pids: qPids,
      bb: qBb,
      pools: qPools,
      cgroup: qCgroup,
      overall,
    },
    blocked,
    blockingReasons: Array.from(new Set(blockingReasons)),
  };
}

export async function readCapacitySample(
  input: ReadCapacitySampleInput,
  deps: CapacitySensorsDeps,
): Promise<CapacitySample> {
  const nowFn = input.now ?? (() => Date.now());
  const observedAtMs = nowFn();
  const maxSampleAgeMs = input.maxSampleAgeMs ?? DEFAULT_MAX_SAMPLE_AGE_MS;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createSampleId = deps.createSampleId ?? defaultCreateSampleId;

  const targetHostId = typeof input.hostId === "string" ? input.hostId.trim() : "";
  const sampleId = createSampleId(targetHostId || "invalid-host", observedAtMs);

  if (!targetHostId) {
    return makeBlockedSample(sampleId, "", observedAtMs, ["invalid_host_id"], "unknown");
  }

  if (input.signal?.aborted) {
    return makeBlockedSample(sampleId, targetHostId, observedAtMs, ["aborted"], "unknown");
  }

  let localHostId: string;
  try {
    localHostId =
      typeof deps.localHostId === "function"
        ? await runWithTimeout(() => Promise.resolve((deps.localHostId as () => string | Promise<string>)()), timeoutMs, input.signal)
        : deps.localHostId;
  } catch (err) {
    const reason = isTimeoutError(err) ? "timeout" : isAbortError(err) ? "aborted" : "host_unreadable";
    return makeBlockedSample(sampleId, targetHostId, observedAtMs, [reason], "unknown");
  }

  if (targetHostId !== localHostId) {
    if (!deps.readRemoteHostSample) {
      return makeBlockedSample(sampleId, targetHostId, observedAtMs, ["host_mismatch"], "unknown");
    }
    try {
      const remote = await runWithTimeout(
        (sig) => deps.readRemoteHostSample!({ ...input, hostId: targetHostId, signal: sig }),
        timeoutMs,
        input.signal,
      );
      if (!remote) {
        return makeBlockedSample(sampleId, targetHostId, observedAtMs, ["remote_host_empty"], "unknown");
      }
      return sanitizeRemoteSample(remote, targetHostId, nowFn(), maxSampleAgeMs, sampleId);
    } catch (err) {
      const reason = isTimeoutError(err) ? "timeout" : isAbortError(err) ? "aborted" : "remote_host_error";
      return makeBlockedSample(sampleId, targetHostId, observedAtMs, [reason], "unknown");
    }
  }

  const platform = deps.platform ?? process.platform;
  const osAdapter = deps.os ?? defaultOsAdapter();
  const fsAdapter = deps.fs ?? defaultFsAdapter();
  const blockingReasons: string[] = [];
  const sensorReasons: Record<string, string> = {};
  const addReason = (reason: string) => {
    if (!blockingReasons.includes(reason)) blockingReasons.push(reason);
  };
  const setSensorReason = (sensor: string, message: string) => {
    if (!sensorReasons[sensor]) sensorReasons[sensor] = message;
  };

  // 1. Cgroup v2
  const cgroup = readCgroupV2(platform, fsAdapter);
  if (cgroup.permissionDenied) addReason("eacces");

  // 2. CPU (load1 / min(cpus.length, availableParallelism, finite cgroup cpu.max/period))
  let cpuQuality: SensorQuality = "ok";
  let cpu: CapacityCpuSample = { load1: null, cores: null, ratio: null };

  if (cgroup.cpuUnknownReason !== null) {
    cpuQuality = "unknown";
    addReason(cgroup.cpuUnknownReason);
  } else {
    try {
      const loadAvg = osAdapter.loadavg();
      const load1 = Array.isArray(loadAvg) ? loadAvg[0] : Number.NaN;
      const cpusLen = osAdapter.cpus().length;
      const availPar = osAdapter.availableParallelism ? osAdapter.availableParallelism() : undefined;

      const coreCandidates: number[] = [];
      if (isFinitePositiveNumber(cpusLen)) coreCandidates.push(cpusLen);
      if (isFinitePositiveNumber(availPar)) coreCandidates.push(availPar);
      if (isFinitePositiveNumber(cgroup.cpuQuotaCores)) coreCandidates.push(cgroup.cpuQuotaCores);

      if (typeof load1 === "number" && Number.isFinite(load1) && load1 >= 0 && coreCandidates.length > 0) {
        const effectiveCores = Math.min(...coreCandidates);
        cpu = {
          load1,
          cores: effectiveCores,
          ratio: load1 / effectiveCores,
        };
      } else {
        cpuQuality = "unknown";
        addReason("cpu_unknown");
      }
    } catch {
      cpuQuality = "unknown";
      addReason("cpu_unknown");
    }
  }

  // 3. RAM (MemAvailable in KiB -> bytes, fallback freemem, capped by cgroup memory.max - memory.current and effective total)
  let ramQuality: SensorQuality = "ok";
  let ram: CapacityRamSample = { available: null, total: null };

  if (cgroup.memoryUnknownReason !== null) {
    ramQuality = "unknown";
    addReason(cgroup.memoryUnknownReason);
  } else {
    let osAvailable: number | null = null;
    let osTotal: number | null = null;
    let meminfoFailedHard = false;

    if (platform === "linux") {
      try {
        const meminfoContent = fsAdapter.readFileSync("/proc/meminfo", "utf8");
        const parsed = parseMeminfoBytes(meminfoContent);
        osAvailable = parsed.availableBytes;
        osTotal = parsed.totalBytes;
      } catch (err) {
        if (isPermissionError(err)) {
          meminfoFailedHard = true;
          ramQuality = "unknown";
          addReason("eacces");
        } else if (!isNotFoundError(err)) {
          meminfoFailedHard = true;
          ramQuality = "unknown";
          addReason("ram_unreadable");
        }
      }
    }

    if (!meminfoFailedHard) {
      try {
        if (osAvailable === null) {
          const free = osAdapter.freemem();
          osAvailable = typeof free === "number" && Number.isFinite(free) && free >= 0 ? free : null;
        }
        if (osTotal === null) {
          const total = osAdapter.totalmem();
          osTotal = isFinitePositiveNumber(total) ? total : null;
        }
      } catch {
        osAvailable = null;
        osTotal = null;
      }

      if (osAvailable === null || osTotal === null || osTotal <= 0) {
        ramQuality = "unknown";
        addReason("ram_unknown");
      } else {
        let effectiveTotal = osTotal;
        if (cgroup.memoryMax !== null) {
          effectiveTotal = Math.min(effectiveTotal, cgroup.memoryMax);
        }
        let effectiveAvailable = Math.min(osAvailable, effectiveTotal);
        if (cgroup.memoryAvailable !== null) {
          effectiveAvailable = Math.min(effectiveAvailable, cgroup.memoryAvailable);
        }
        effectiveAvailable = Math.max(0, Math.min(effectiveAvailable, effectiveTotal));
        ram = { available: effectiveAvailable, total: effectiveTotal };
      }
    }
  }

  // 4. PIDs
  const pidsQuality = cgroup.pidsQuality;
  const pids: CapacityPidsSample = {
    current: cgroup.pidsCurrent,
    max: cgroup.pidsMax,
  };
  if (cgroup.pidsUnknownReason !== null) {
    addReason(cgroup.pidsUnknownReason);
  }

  // 5. Volumes (statfsSync on real authorized roots, BigInt bavail * bsize, deduplicated, symlink containment)
  let volumesQuality: SensorQuality = "ok";
  const volumes: CapacityVolumeSample[] = [];
  const seenVolumeIds = new Set<string>();

  const NO_DECLARED_ROOTS_MSG =
    'Disco desconhecido: faltam pastas declaradas (declaredRoots vazio). Declare pelo menos uma pasta absoluta com capacity update --expected-revision <rev> --patch-json \'{"declaredRoots":["/opt/exemplo/dados"]}\'.';

  if (!Array.isArray(input.roots) || input.roots.length === 0) {
    volumesQuality = "unknown";
    addReason("no_authorized_roots");
    setSensorReason("volumes", NO_DECLARED_ROOTS_MSG);
  } else {
    const resolvedGlobalBases: string[] = [];
    if (Array.isArray(input.allowedRootBases)) {
      for (const base of input.allowedRootBases) {
        try {
          if (isAbsoluteRootPath(base)) {
            resolvedGlobalBases.push(fsAdapter.realpathSync(base));
          }
        } catch (err) {
          if (isPermissionError(err)) {
            volumesQuality = "unknown";
            addReason("eacces");
          } else {
            volumesQuality = "unknown";
            addReason("volumes_invalid_base");
          }
        }
      }
    }

    for (const rootEntry of input.roots) {
      const rawPath = typeof rootEntry === "string" ? rootEntry : rootEntry?.path;
      const entryBase =
        typeof rootEntry === "string" ? undefined : rootEntry?.allowedBase ?? rootEntry?.projectRoot;

      if (typeof rawPath !== "string" || !isAbsoluteRootPath(rawPath)) {
        volumesQuality = "unknown";
        addReason("invalid_root_path");
        continue;
      }

      let realTarget: string;
      try {
        realTarget = fsAdapter.realpathSync(rawPath);
      } catch (err) {
        volumesQuality = "unknown";
        addReason(isPermissionError(err) ? "eacces" : "volumes_unreadable");
        continue;
      }

      // Check containment if an authorized base is specified
      let allowedBasesForRoot: string[] | null = null;
      if (entryBase !== undefined) {
        if (!isAbsoluteRootPath(entryBase)) {
          volumesQuality = "unknown";
          addReason("volumes_invalid_base");
          continue;
        }
        try {
          allowedBasesForRoot = [fsAdapter.realpathSync(entryBase)];
        } catch (err) {
          volumesQuality = "unknown";
          addReason(isPermissionError(err) ? "eacces" : "volumes_invalid_base");
          continue;
        }
      } else if (resolvedGlobalBases.length > 0) {
        allowedBasesForRoot = resolvedGlobalBases;
      }

      if (allowedBasesForRoot !== null) {
        const contained = allowedBasesForRoot.some((baseReal) => isPathInsideBase(realTarget, baseReal));
        if (!contained) {
          volumesQuality = "unknown";
          addReason("root_symlink_outside_project");
          continue;
        }
      }

      try {
        const statInfo = fsAdapter.statSync(realTarget, { bigint: true });
        const volumeId = makeOpaqueVolumeId(statInfo.dev);
        if (seenVolumeIds.has(volumeId)) {
          continue;
        }

        const statfsInfo = fsAdapter.statfsSync(realTarget, { bigint: true });
        const bavail = statfsInfo.bavail;
        const blocks = statfsInfo.blocks;
        const bsize = statfsInfo.bsize;
        if (typeof bavail !== "bigint" || typeof blocks !== "bigint" || typeof bsize !== "bigint") {
          volumesQuality = "unknown";
          addReason("volumes_invalid_statfs");
          continue;
        }
        if (bavail < 0n || blocks <= 0n || bsize <= 0n) {
          volumesQuality = "unknown";
          addReason("volumes_invalid_statfs");
          continue;
        }

        const freeBig = bavail * bsize;
        const totalBig = blocks * bsize;
        const freeBytes = Number(freeBig);
        const totalBytes = Number(totalBig);
        if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) {
          volumesQuality = "unknown";
          addReason("volumes_invalid_statfs");
          continue;
        }

        seenVolumeIds.add(volumeId);
        volumes.push({
          id: volumeId,
          free: Math.max(0, freeBytes),
          total: totalBytes,
        });
      } catch (err) {
        volumesQuality = "unknown";
        addReason(isPermissionError(err) ? "eacces" : "volumes_unreadable");
      }
    }

    if (volumesQuality === "ok" && volumes.length === 0) {
      volumesQuality = "unknown";
      addReason("no_authorized_roots");
      setSensorReason("volumes", NO_DECLARED_ROOTS_MSG);
    }
  }

  // 6. BB concurrency limits + paginated global thread inventory + active claims deduplication
  let bbQuality: SensorQuality = "ok";
  const bb: CapacityBbSample = {
    globalLimit: null,
    hostLimit: null,
    globalUsed: null,
    hostUsed: null,
  };

  if (!deps.readConcurrencyLimitStatus || !deps.listThreadsPage) {
    bbQuality = "unknown";
    addReason("bb_unknown");
    setSensorReason("bb", "Leitores de concorrência ou threads BB não estão configurados.");
  } else {
    // 6a. Concurrency limits
    let limitsOk = false;
    const explicitBbHostId = typeof input.bbHostId === "string" && input.bbHostId.trim() ? input.bbHostId.trim() : null;
    const policyReadFailed = input.policyReadFailed === true;
    const osHostname = (() => {
      try {
        const h = osAdapter.hostname?.();
        return typeof h === "string" && h.trim() ? h.trim() : null;
      } catch {
        return null;
      }
    })();
    const hostLookupCandidates: string[] = [];
    if (!policyReadFailed) {
      if (explicitBbHostId) {
        hostLookupCandidates.push(explicitBbHostId);
      } else {
        hostLookupCandidates.push(targetHostId);
        if (osHostname && !hostLookupCandidates.includes(osHostname)) {
          hostLookupCandidates.push(osHostname);
        }
      }
    }
    const matchedBbHostIds = new Set<string>(explicitBbHostId ? [explicitBbHostId] : [targetHostId]);

    try {
      const limitStatus = await runWithTimeout(
        (sig) => deps.readConcurrencyLimitStatus!(sig),
        timeoutMs,
        input.signal,
      );
      if (!limitStatus || typeof limitStatus !== "object") {
        bbQuality = "unknown";
        addReason("bb_limits_unknown");
        setSensorReason("bb", "bb concurrency-limit status não devolveu dados válidos.");
      } else if (
        limitStatus.observedAtMs !== undefined &&
        isStaleTimestamp(limitStatus.observedAtMs, nowFn(), maxSampleAgeMs)
      ) {
        bbQuality = "unknown";
        addReason("stale_signal");
        setSensorReason("bb", "Amostra de limites BB desactualizada (stale_signal).");
      } else {
        const gLimit = limitStatus.globalLimit;
        if (isFiniteNonNegInt(gLimit)) {
          bb.globalLimit = gLimit;
        }
        const hosts = Array.isArray(limitStatus.hosts) ? limitStatus.hosts : null;
        let hostEntry: ConcurrencyLimitHostEntry | undefined;
        let ambiguousMatch: { candidate: string; count: number } | null = null;
        if (policyReadFailed) {
          bbQuality = "unknown";
          addReason("bb_limits_unknown");
          setSensorReason(
            "bb",
            "Política de capacidade ilegível; fallback por nome da máquina recusado para proteger bbHostId.",
          );
        } else if (hosts) {
          for (const candidate of hostLookupCandidates) {
            const byId = hosts.filter((h) => h && typeof h === "object" && h.id === candidate);
            if (byId.length === 1) {
              hostEntry = byId[0];
              break;
            }
            if (byId.length > 1) {
              ambiguousMatch = { candidate, count: byId.length };
              break;
            }
          }
          if (!hostEntry && !ambiguousMatch) {
            for (const candidate of hostLookupCandidates) {
              const lower = candidate.toLowerCase();
              const byName = hosts.filter(
                (h) => h && typeof h === "object" && typeof h.name === "string" && h.name.toLowerCase() === lower,
              );
              if (byName.length === 1) {
                hostEntry = byName[0];
                break;
              }
              if (byName.length > 1) {
                ambiguousMatch = { candidate, count: byName.length };
                break;
              }
            }
          }
        }
        if (hostEntry) {
          if (typeof hostEntry.id === "string" && hostEntry.id.trim()) {
            matchedBbHostIds.add(hostEntry.id.trim());
          }
          if (typeof hostEntry.name === "string" && hostEntry.name.trim()) {
            matchedBbHostIds.add(hostEntry.name.trim());
          }
        }
        const hostStatusRaw = typeof hostEntry?.status === "string" ? hostEntry.status.trim().toLowerCase() : null;
        const hostOnline = hostStatusRaw === null || READY_HOST_STATUSES.has(hostStatusRaw);
        const hLimit = hostEntry?.effectiveLimit ?? hostEntry?.limit;
        if (hostEntry && hostOnline && isFiniteNonNegInt(hLimit)) {
          bb.hostLimit = hLimit;
        }

        if (policyReadFailed) {
          // Já marcado como unknown acima com motivo explícito.
        } else if (bb.globalLimit === null || bb.hostLimit === null) {
          bbQuality = "unknown";
          addReason("bb_limits_unknown");
          if (ambiguousMatch) {
            setSensorReason(
              "bb",
              `Nome de máquina ambíguo em concurrency-limit status (${ambiguousMatch.count} entradas para "${ambiguousMatch.candidate}"); defina bbHostId explícito na política.`,
            );
          } else if (!hostEntry) {
            setSensorReason(
              "bb",
              `Host BB não encontrado em concurrency-limit status (identificador procurado: ${hostLookupCandidates.join(", ")}).`,
            );
          } else if (!hostOnline) {
            setSensorReason(
              "bb",
              `Host BB "${hostEntry.id ?? hostEntry.name ?? targetHostId}" indisponível (estado: ${hostStatusRaw}).`,
            );
          } else {
            setSensorReason(
              "bb",
              `Limites BB incompletos para ${hostLookupCandidates.join(", ")}.`,
            );
          }
        } else {
          limitsOk = true;
        }
      }
    } catch (err) {
      bbQuality = "unknown";
      addReason(isTimeoutError(err) ? "timeout" : isAbortError(err) ? "aborted" : "bb_limits_unknown");
      setSensorReason("bb", "Falha ao ler limites de concorrência BB.");
    }

    // 6b. Paginated global thread inventory + claims
    const maxPages = deps.maxThreadPages ?? DEFAULT_MAX_THREAD_PAGES;
    const pageLimit = deps.threadsPageLimit ?? DEFAULT_THREADS_PAGE_LIMIT;
    try {
      const globalActiveKeys = new Set<string>();
      const hostActiveKeys = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | null | undefined = null;
      let pagesRead = 0;
      let inventoryComplete = false;

      while (pagesRead < maxPages) {
        const page = await runWithTimeout(
          (sig) => deps.listThreadsPage!({ cursor, limit: pageLimit, signal: sig }),
          timeoutMs,
          input.signal,
        );
        if (!page || !Array.isArray(page.threads)) {
          bbQuality = "unknown";
          addReason("bb_inventory_unknown");
          setSensorReason("bb", "Falha ao listar threads activas BB.");
          break;
        }
        pagesRead += 1;

        for (const thread of page.threads) {
          if (!isActiveSlotThread(thread)) continue;
          const key = `thread:${thread.id.trim()}`;
          globalActiveKeys.add(key);
          const threadHost = thread.environmentHostId ?? thread.hostId ?? thread.machineId;
          if (typeof threadHost === "string" && matchedBbHostIds.has(threadHost.trim())) {
            hostActiveKeys.add(key);
          }
        }

        const next = page.nextCursor ?? null;
        const hasMore = page.hasMore ?? (next !== null && next !== "");
        if (!hasMore || !next) {
          inventoryComplete = true;
          break;
        }
        if (seenCursors.has(next)) {
          bbQuality = "unknown";
          addReason("bb_inventory_incomplete");
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }

      if (!inventoryComplete && bbQuality === "ok") {
        bbQuality = "unknown";
        addReason("bb_inventory_incomplete");
      }

      if (inventoryComplete) {
        let claimsOk = true;
        if (deps.readActiveClaims) {
          const claims = await runWithTimeout(
            (sig) => deps.readActiveClaims!(sig),
            timeoutMs,
            input.signal,
          );
          if (!Array.isArray(claims)) {
            claimsOk = false;
            bbQuality = "unknown";
            addReason("bb_claims_unknown");
          } else {
            for (const claim of claims) {
              if (!isActiveClaim(claim)) continue;
              const key =
                typeof claim.threadId === "string" && claim.threadId.trim()
                  ? `thread:${claim.threadId.trim()}`
                  : `claim:${(claim.claimId ?? claim.id ?? "").trim()}`;
              globalActiveKeys.add(key);
              const claimHost = claim.environmentHostId ?? claim.hostId;
              if (typeof claimHost === "string" && matchedBbHostIds.has(claimHost.trim())) {
                hostActiveKeys.add(key);
              }
            }
          }
        }

        if (claimsOk) {
          bb.globalUsed = globalActiveKeys.size;
          bb.hostUsed = hostActiveKeys.size;
          if (!limitsOk) {
            bbQuality = "unknown";
          }
        }
      }
    } catch (err) {
      bbQuality = "unknown";
      addReason(isTimeoutError(err) ? "timeout" : isAbortError(err) ? "aborted" : "bb_inventory_unknown");
    }
  }

  // 7. Pools (sanitized, null -> unknown + blocked)
  let poolsQuality: SensorQuality = "ok";
  let pools: CapacityPoolSnapshot[] | null = null;

  if (!deps.readPools) {
    poolsQuality = "unknown";
    pools = null;
    addReason("pools_unknown");
  } else {
    try {
      const rawPoolsResult = await runWithTimeout(
        (sig) => deps.readPools!(sig),
        timeoutMs,
        input.signal,
      );
      if (rawPoolsResult === null || rawPoolsResult === undefined) {
        poolsQuality = "unknown";
        pools = null;
        addReason("pools_unknown");
      } else if (Array.isArray(rawPoolsResult)) {
        pools = rawPoolsResult
          .map((entry) => sanitizePoolEntry(entry))
          .filter((entry): entry is CapacityPoolSnapshot => entry !== null);
        poolsQuality = "ok";
      } else if (typeof rawPoolsResult === "object") {
        const resultObj = rawPoolsResult as {
          status: "ok" | "unsupported" | "unknown";
          pools?: readonly RawPoolEntry[] | null;
          observedAtMs?: number;
          reason?: string;
          detail?: string;
        };
        if (resultObj.status === "unsupported") {
          poolsQuality = "unsupported";
          pools = [];
        } else if (resultObj.status !== "ok" || !Array.isArray(resultObj.pools)) {
          poolsQuality = "unknown";
          pools = null;
          const isLocked =
            resultObj.reason === "pools_locked" ||
            (typeof resultObj.detail === "string" && /locked|bloquead/i.test(resultObj.detail));
          addReason(isLocked ? "pools_locked" : resultObj.reason || "pools_unknown");
          setSensorReason(
            "pools",
            resultObj.detail ||
              (isLocked
                ? "Pool de contas bloqueada (pool management is locked)."
                : "Estado da pool de contas desconhecido."),
          );
        } else if (
          resultObj.observedAtMs !== undefined &&
          isStaleTimestamp(resultObj.observedAtMs, nowFn(), maxSampleAgeMs)
        ) {
          poolsQuality = "unknown";
          pools = null;
          addReason("stale_signal");
          setSensorReason("pools", "Amostra da pool de contas desactualizada (stale_signal).");
        } else {
          pools = resultObj.pools
            .map((entry) => sanitizePoolEntry(entry))
            .filter((entry): entry is CapacityPoolSnapshot => entry !== null);
          poolsQuality = "ok";
        }
      } else {
        poolsQuality = "unknown";
        pools = null;
        addReason("pools_unknown");
        setSensorReason("pools", "Estado da pool de contas desconhecido.");
      }
    } catch (err) {
      poolsQuality = "unknown";
      pools = null;
      addReason(isTimeoutError(err) ? "timeout" : isAbortError(err) ? "aborted" : "pools_unknown");
      setSensorReason("pools", "Falha ao ler pool de contas.");
    }
  }

  const hostQuality: SensorQuality = "ok";
  const hasUnknownCritical =
    cpuQuality === "unknown" ||
    ramQuality === "unknown" ||
    volumesQuality === "unknown" ||
    pidsQuality === "unknown" ||
    bbQuality === "unknown" ||
    poolsQuality === "unknown" ||
    cgroup.quality === "unknown";

  const blocked = hasUnknownCritical || blockingReasons.length > 0;
  const hasUnsupported =
    cgroup.quality === "unsupported" ||
    pidsQuality === "unsupported" ||
    poolsQuality === "unsupported";

  const overall: OverallSampleQuality = blocked
    ? "blocked"
    : hasUnsupported
      ? "degraded"
      : "ok";

  return {
    sampleId,
    hostId: targetHostId,
    observedAtMs,
    cpu,
    ram,
    volumes,
    pids,
    bb,
    pools,
    quality: {
      host: hostQuality,
      cpu: cpuQuality,
      ram: ramQuality,
      volumes: volumesQuality,
      pids: pidsQuality,
      bb: bbQuality,
      pools: poolsQuality,
      cgroup: cgroup.quality,
      overall,
    },
    blocked,
    blockingReasons,
    ...(Object.keys(sensorReasons).length > 0 ? { sensorReasons } : {}),
  };
}
