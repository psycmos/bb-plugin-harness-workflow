import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import {
  decideCapacity,
  type CapacityHysteresisState,
  type CapacityPolicyV1,
  type CapacitySample as PolicyCapacitySample,
} from "../engine/capacity-policy";
import {
  createIntakeTick,
  DEFAULT_POLL_INTERVAL_MS,
  INTAKE_TICK_VERSION,
  type IntakeCandidate,
  type IntakeClaimResult,
  type IntakeConsumerSnapshot,
  type IntakeDecision,
  type IntakeDraftRequest,
  type IntakeDraftResult,
  type IntakeEmitResult,
  type IntakeIntent,
  type IntakeReconcileResult,
  type IntakeReviewContinuation,
  type IntakeReviewResumeResult,
  type IntakeTickController,
  type IntakeTickOutcome,
  type IntakeTickPolicy,
  type IntakeTimerScheduler,
  type IntakeWakeReason,
} from "./intake-tick";

export const CAPACITY_CONSUMER_PROTOCOL_VERSION = 1 as const;
export const CAPACITY_CONSUMER_SCRIPT_NAME = "capacity-consumer.mjs" as const;
export const CAPACITY_CONSUMER_COMMANDS = [
  "snapshot",
  "admit",
  "resume-review",
  "draft",
] as const;
export const CONSUMER_UNAVAILABLE_REASON = "consumer_unavailable" as const;
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ELIGIBLE_LABEL = "loop:elegivel";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;

export type CapacityConsumerCommand = (typeof CAPACITY_CONSUMER_COMMANDS)[number];

export interface RegisteredConsumerExecutor {
  readonly id: string;
  readonly hostId: string;
  readonly executablePath: string;
  readonly scriptPath: string;
  readonly protocolVersion: number;
  readonly consumerVersion?: string;
  readonly allowedRoots: readonly string[];
  readonly allowedExecutorRoots?: readonly string[];
  readonly allowedExecutableRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface CapacityCommandRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly shell: false;
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface CapacityCommandResponse {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly truncated?: boolean;
}

export type CapacityCommandRunner = (
  request: CapacityCommandRequest,
) => Promise<CapacityCommandResponse>;

export interface CapacityCursorState {
  readonly version: 1;
  readonly hostId: string;
  readonly cursor: string | null;
  readonly lastEpoch: number;
  readonly updatedAtMs: number;
}

export interface CapacityCursorStore {
  load(hostId: string): Promise<CapacityCursorState | null> | CapacityCursorState | null;
  save(state: CapacityCursorState): Promise<void> | void;
}

export interface NativeCapacityEvent {
  readonly type: "run-closed" | "task-eligible" | "task-label-changed";
  readonly hostId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly labels?: readonly string[];
  readonly previousLabels?: readonly string[];
  readonly eligible?: boolean;
  readonly cursor?: string;
  readonly occurredAtMs?: number;
  /** Forbidden override fields from untrusted task/event payloads — always rejected/ignored. */
  readonly executablePath?: string;
  readonly scriptPath?: string;
  readonly taskCommand?: string;
}

export interface NativeEventBus {
  readonly available?: boolean;
  subscribe(listener: (event: NativeCapacityEvent) => void): (() => void) | { dispose(): void };
}

export interface ExecutorValidationResult {
  readonly ok: boolean;
  readonly reason: typeof CONSUMER_UNAVAILABLE_REASON | "ok";
  readonly detail?: string;
  readonly normalizedRoots?: readonly string[];
  readonly normalizedScriptPath?: string;
  readonly normalizedExecutablePath?: string;
}

export interface CapacityRuntimeStartOptions {
  readonly wakeImmediately?: boolean;
}

export interface CapacityRuntimeStartResult {
  readonly started: boolean;
  readonly reason: "started" | "already_started" | "disposed" | typeof CONSUMER_UNAVAILABLE_REASON;
  readonly nativeEventsAttached: boolean;
  readonly restoredCursor: string | null;
  readonly wakeOutcome?: IntakeTickOutcome;
}

export interface CapacityRuntimeDeps {
  readonly hostId: string;
  readonly executor?: RegisteredConsumerExecutor | null;
  readonly resolveExecutor?: (hostId: string) => RegisteredConsumerExecutor | null | Promise<RegisteredConsumerExecutor | null>;
  readonly readPolicy: (hostId: string, signal: AbortSignal) => Promise<IntakeTickPolicy> | IntakeTickPolicy;
  readonly readFullCapacityPolicy?: (hostId: string, signal: AbortSignal) => Promise<CapacityPolicyV1 | null> | CapacityPolicyV1 | null;
  readonly readCapacitySample?: (hostId: string, signal: AbortSignal) => Promise<PolicyCapacitySample | null> | PolicyCapacitySample | null;
  readonly decide?: (input: {
    readonly hostId: string;
    readonly policy: IntakeTickPolicy;
    readonly snapshot: IntakeConsumerSnapshot;
    readonly candidates: readonly IntakeCandidate[];
    readonly pendingReviews: readonly IntakeReviewContinuation[];
    readonly nowMs: number;
  }) => Promise<IntakeDecision> | IntakeDecision;
  readonly claimIntent?: (input: {
    readonly intentId: string;
    readonly hostId: string;
    readonly expectedRevision: number;
    readonly expectedEpoch: number;
    readonly intent: IntakeIntent;
    readonly nowMs: number;
    readonly signal: AbortSignal;
  }) => Promise<IntakeClaimResult> | IntakeClaimResult;
  readonly ackIntent?: (input: {
    readonly intentId: string;
    readonly claimToken: string;
    readonly hostId: string;
    readonly runId?: string;
  }) => Promise<void> | void;
  readonly markClaimUncertain?: (input: {
    readonly intentId: string;
    readonly claimToken: string;
    readonly hostId: string;
    readonly reason: string;
  }) => Promise<void> | void;
  readonly reconcileClaims?: (
    hostId: string,
    signal: AbortSignal,
  ) => Promise<IntakeReconcileResult> | IntakeReconcileResult;
  readonly events?: NativeEventBus | null;
  readonly cursorStore?: CapacityCursorStore | null;
  readonly timerScheduler?: IntakeTimerScheduler;
  readonly commandRunner?: CapacityCommandRunner;
  readonly realpathSync?: (path: string) => string;
  readonly nowMs?: () => number;
  readonly debounceMs?: number;
  readonly maxDebounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly minPollIntervalMs?: number;
  readonly maxPollIntervalMs?: number;
  readonly maxSnapshotAgeMs?: number;
  readonly maxClockSkewMs?: number;
  readonly maxPlanAgeMs?: number;
  readonly commandTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly eligibleLabel?: string;
  readonly onSecurityRejection?: (reason: string, detail: Record<string, unknown>) => void;
  readonly onError?: (error: unknown, phase: string) => void;
}

export interface CapacityRuntime {
  start(options?: CapacityRuntimeStartOptions): Promise<CapacityRuntimeStartResult>;
  dispose(): Promise<void>;
  wake(reason?: IntakeWakeReason, options?: { readonly immediate?: boolean }): Promise<IntakeTickOutcome>;
}

interface ConsumerRequestEnvelope<TPayload> {
  readonly version: typeof CAPACITY_CONSUMER_PROTOCOL_VERSION;
  readonly command: CapacityConsumerCommand;
  readonly hostId: string;
  readonly requestId: string;
  readonly issuedAtMs: number;
  readonly allowedRoots: readonly string[];
  readonly payload: TPayload;
}

interface ConsumerResponseEnvelope<TData = unknown> {
  readonly version: number;
  readonly ok: boolean;
  readonly command: string;
  readonly hostId: string;
  readonly data?: TData;
  readonly error?: { readonly code?: string; readonly message?: string };
}

interface SnapshotCommandData {
  readonly snapshot: IntakeConsumerSnapshot;
  readonly nextCursor?: string | null;
}

function isSafeNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function isSafeAbsolutePath(value: unknown): value is string {
  if (!isSafeNonEmptyString(value)) return false;
  if (PATH_TRAVERSAL_RE.test(value)) return false;
  return isAbsolute(value);
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function tryResolveRealpath(
  filePath: string,
  realpathFn?: (p: string) => string,
): { ok: true; path: string } | { ok: false } {
  if (!realpathFn) return { ok: true, path: resolve(filePath) };
  try {
    return { ok: true, path: realpathFn(filePath) };
  } catch {
    return { ok: false };
  }
}

/**
 * Validates a host-registered consumer executor fail-closed.
 * Rejects missing executors, host mismatches, outdated protocol versions,
 * unresolvable realpaths, non-canonical script names, paths outside allowed executor/executable roots,
 * and empty allowedRoots.
 */
export function validateRegisteredExecutor(
  executor: RegisteredConsumerExecutor | null | undefined,
  expectedHostId: string,
  realpathFn?: (path: string) => string,
): ExecutorValidationResult {
  if (!executor || typeof executor !== "object") {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "no_registered_executor" };
  }
  if (!isSafeNonEmptyString(executor.id)) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "invalid_executor_id" };
  }
  if (executor.hostId !== expectedHostId) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "host_mismatch" };
  }
  if (executor.protocolVersion !== CAPACITY_CONSUMER_PROTOCOL_VERSION) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unsupported_consumer_version" };
  }
  if (!isSafeAbsolutePath(executor.executablePath)) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unsafe_executable_path" };
  }
  if (!isSafeAbsolutePath(executor.scriptPath)) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unsafe_executor_path" };
  }
  if (basename(executor.scriptPath) !== CAPACITY_CONSUMER_SCRIPT_NAME) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unsafe_executor_script_name" };
  }

  const resolvedExecutable = tryResolveRealpath(executor.executablePath, realpathFn);
  if (!resolvedExecutable.ok) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unresolvable_executable_path" };
  }
  const normalizedExecutablePath = resolvedExecutable.path;

  if (executor.allowedExecutableRoots !== undefined) {
    if (!Array.isArray(executor.allowedExecutableRoots) || executor.allowedExecutableRoots.length === 0) {
      return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "no_authorized_executable_roots" };
    }
    const normalizedExecutableRoots: string[] = [];
    for (const root of executor.allowedExecutableRoots) {
      if (!isSafeAbsolutePath(root)) {
        return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "invalid_executable_root" };
      }
      const resolvedRoot = tryResolveRealpath(root, realpathFn);
      if (!resolvedRoot.ok) {
        return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unresolvable_executable_root" };
      }
      normalizedExecutableRoots.push(resolvedRoot.path);
    }
    const insideExecutableRoot = normalizedExecutableRoots.some((root) =>
      isPathInsideRoot(normalizedExecutablePath, root),
    );
    if (!insideExecutableRoot) {
      return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "executable_outside_allowed_roots" };
    }
  }

  const resolvedScript = tryResolveRealpath(executor.scriptPath, realpathFn);
  if (!resolvedScript.ok) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unresolvable_executor_path" };
  }
  const normalizedScriptPath = resolvedScript.path;
  if (basename(normalizedScriptPath) !== CAPACITY_CONSUMER_SCRIPT_NAME) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unsafe_executor_symlink" };
  }

  if (executor.allowedExecutorRoots !== undefined) {
    if (!Array.isArray(executor.allowedExecutorRoots) || executor.allowedExecutorRoots.length === 0) {
      return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "no_authorized_executor_roots" };
    }
    const normalizedExecRoots: string[] = [];
    for (const root of executor.allowedExecutorRoots) {
      if (!isSafeAbsolutePath(root)) {
        return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "invalid_executor_root" };
      }
      const resolvedRoot = tryResolveRealpath(root, realpathFn);
      if (!resolvedRoot.ok) {
        return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "unresolvable_executor_root" };
      }
      normalizedExecRoots.push(resolvedRoot.path);
    }
    const insideExecRoot = normalizedExecRoots.some((root) => isPathInsideRoot(normalizedScriptPath, root));
    if (!insideExecRoot) {
      return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "executor_outside_allowed_roots" };
    }
  }

  if (!Array.isArray(executor.allowedRoots) || executor.allowedRoots.length === 0) {
    return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "no_authorized_roots" };
  }

  const normalizedRoots: string[] = [];
  for (const root of executor.allowedRoots) {
    if (!isSafeAbsolutePath(root)) {
      return { ok: false, reason: CONSUMER_UNAVAILABLE_REASON, detail: "invalid_allowed_root" };
    }
    normalizedRoots.push(resolve(root));
  }

  return {
    ok: true,
    reason: "ok",
    normalizedRoots,
    normalizedScriptPath,
    normalizedExecutablePath,
  };
}

/**
 * Default real server-side one-shot timer scheduler with generation token guarding
 * so stale callbacks can never fire after cancellation or rescheduling.
 */
export function createServerOneShotTimerScheduler(): IntakeTimerScheduler {
  let handle: ReturnType<typeof setTimeout> | null = null;
  let token = 0;

  return {
    scheduleOneShot(delayMs: number, callback: () => void): void {
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
      token += 1;
      const myToken = token;
      const safeDelay = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0;
      const timer = setTimeout(() => {
        if (handle === timer) {
          handle = null;
        }
        if (myToken !== token) return;
        callback();
      }, safeDelay);
      timer.unref?.();
      handle = timer;
    },
    cancelOneShot(): void {
      token += 1;
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
    },
  };
}

/**
 * Default real subprocess command runner using `child_process.spawn` with `shell: false`,
 * separate `argv`, bounded stdout capture, timeout kill, and AbortSignal cancellation.
 */
export function createChildProcessCommandRunner(): CapacityCommandRunner {
  return (request: CapacityCommandRequest): Promise<CapacityCommandResponse> => {
    if (request.shell !== false) {
      return Promise.reject(new Error("Refusing to run consumer command with shell enabled"));
    }

    return new Promise<CapacityCommandResponse>((resolvePromise, rejectPromise) => {
      if (request.signal?.aborted) {
        const abortErr = new Error("Consumer command aborted");
        abortErr.name = "AbortError";
        rejectPromise(abortErr);
        return;
      }

      const child = spawn(request.file, [...request.args], {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: request.env ? { ...process.env, ...request.env } : process.env,
      });

      let settled = false;
      let stdoutBytes = 0;
      let truncated = false;
      let timedOut = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        clearTimeout(timeoutHandle);
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        request.signal?.removeEventListener("abort", onAbort);
      };

      const terminateChild = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // already gone
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
        }, 250);
        killTimer.unref?.();
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        terminateChild();
        const abortErr = new Error("Consumer command aborted");
        abortErr.name = "AbortError";
        rejectPromise(abortErr);
      };

      request.signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutHandle = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        settled = true;
        cleanup();
        terminateChild();
        const timeoutErr = new Error(`Consumer command timed out after ${request.timeoutMs}ms`);
        timeoutErr.name = "TimeoutError";
        (timeoutErr as Error & { code?: string }).code = "ETIMEDOUT";
        rejectPromise(timeoutErr);
      }, Math.max(1, request.timeoutMs));
      timeoutHandle.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (truncated) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > request.maxResponseBytes) {
          truncated = true;
          terminateChild();
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrChunks.length < 32) {
          stderrChunks.push(chunk);
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise({
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut,
          truncated,
        });
      });

      child.stdin?.on("error", () => {
        // Ignore EPIPE if child closes stdin early
      });
      child.stdin?.end(request.stdin, "utf8");
    });
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown };
  return (
    record.name === "TimeoutError" ||
    record.code === "ETIMEDOUT" ||
    record.code === "TIMEOUT"
  );
}

function makeUnavailableOutcome(hostId: string, nextWakeMs: number | null): IntakeTickOutcome {
  return {
    status: "skipped",
    reason: CONSUMER_UNAVAILABLE_REASON,
    hostId,
    admitted: [],
    deduplicated: [],
    timedOut: [],
    rejectedAdmissions: [],
    rejectedCandidates: [],
    resumedReviews: [],
    draftRequests: [],
    plannerMetrics: {
      tickLlmCalls: 0,
      draftRequestsSent: 0,
      draftRequestsDeduplicated: 0,
      plannerLlmCallsReported: 0,
    },
    nextWakeMs,
  };
}

function makeStoppedOutcome(hostId: string): IntakeTickOutcome {
  return {
    status: "stopped",
    reason: "stopped",
    hostId,
    admitted: [],
    deduplicated: [],
    timedOut: [],
    rejectedAdmissions: [],
    rejectedCandidates: [],
    resumedReviews: [],
    draftRequests: [],
    plannerMetrics: {
      tickLlmCalls: 0,
      draftRequestsSent: 0,
      draftRequestsDeduplicated: 0,
      plannerLlmCallsReported: 0,
    },
    nextWakeMs: null,
  };
}

function hasEligibleLabelTransition(event: NativeCapacityEvent, eligibleLabel: string): boolean {
  if (typeof event.eligible === "boolean") return true;
  if (!event.labels && !event.previousLabels) return true;
  const hadLabel = (event.previousLabels ?? []).includes(eligibleLabel);
  const hasLabel = (event.labels ?? []).includes(eligibleLabel);
  if (hadLabel !== hasLabel) return true;
  // Also wake if label set actually changed in case eligibility depends on secondary labels.
  const prevSet = new Set(event.previousLabels ?? []);
  const nextSet = new Set(event.labels ?? []);
  if (prevSet.size !== nextSet.size) return true;
  for (const label of nextSet) {
    if (!prevSet.has(label)) return true;
  }
  return false;
}

/**
 * Creates the host capacity execution runtime bridging verified fixed consumer commands
 * (`capacity-consumer.mjs snapshot|admit|resume-review|draft`, JSON v1, `shell: false`),
 * native BB event subscriptions, incremental cursor reconciliation, and a server-side
 * one-shot timer scheduler with fail-closed identity and disposal guarantees.
 */
export function createCapacityRuntime(deps: CapacityRuntimeDeps): CapacityRuntime {
  if (!isSafeNonEmptyString(deps.hostId)) {
    throw new Error("createCapacityRuntime requires a non-empty hostId");
  }

  const nowMs = deps.nowMs ?? (() => Date.now());
  const commandRunner = deps.commandRunner ?? createChildProcessCommandRunner();
  const commandTimeoutMs = Math.max(1, deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
  const maxResponseBytes = Math.max(1024, deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  const pollIntervalMs = Math.max(1, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const eligibleLabel = deps.eligibleLabel ?? DEFAULT_ELIGIBLE_LABEL;
  const realpathFn = deps.realpathSync ?? ((p: string) => realpathSync(p));

  let started = false;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let generation = 0;
  let unsubscribeEvents: (() => void) | null = null;

  let currentCursor: string | null = null;
  let lastCursorEpoch = 0;
  let pendingCursor: string | null = null;
  let pendingCursorEpoch = 0;
  let cursorWriteChain: Promise<void> = Promise.resolve();
  let hysteresisState: CapacityHysteresisState | null = null;

  // Standalone in-memory claim table used only when caller does not inject a durable claimIntent.
  const localClaims = new Map<string, { claimToken: string; state: string }>();

  // Wrap any provided or default timerScheduler with generation guarding so stale callbacks
  // captured before dispose() or before a newer scheduleOneShot() can never execute.
  const innerTimerScheduler: IntakeTimerScheduler =
    deps.timerScheduler ?? createServerOneShotTimerScheduler();
  let timerToken = 0;

  const guardedTimerScheduler: IntakeTimerScheduler = {
    scheduleOneShot(delayMs: number, callback: () => void) {
      if (disposed) return;
      timerToken += 1;
      const expectedTimerToken = timerToken;
      const expectedGen = generation;
      return innerTimerScheduler.scheduleOneShot(delayMs, () => {
        if (disposed || expectedGen !== generation || expectedTimerToken !== timerToken) {
          return;
        }
        callback();
      });
    },
    cancelOneShot() {
      timerToken += 1;
      return innerTimerScheduler.cancelOneShot();
    },
  };

  async function resolveValidatedExecutor(): Promise<
    | {
        ok: true;
        executor: RegisteredConsumerExecutor;
        normalizedRoots: readonly string[];
        normalizedScriptPath: string;
        normalizedExecutablePath: string;
      }
    | { ok: false; detail: string }
  > {
    const rawExecutor = deps.resolveExecutor
      ? await deps.resolveExecutor(deps.hostId)
      : (deps.executor ?? null);
    const validation = validateRegisteredExecutor(rawExecutor, deps.hostId, realpathFn);
    if (
      !validation.ok ||
      !rawExecutor ||
      !validation.normalizedRoots ||
      !validation.normalizedScriptPath ||
      !validation.normalizedExecutablePath
    ) {
      return { ok: false, detail: validation.detail ?? "consumer_unavailable" };
    }
    return {
      ok: true,
      executor: rawExecutor,
      normalizedRoots: validation.normalizedRoots,
      normalizedScriptPath: validation.normalizedScriptPath,
      normalizedExecutablePath: validation.normalizedExecutablePath,
    };
  }

  /**
   * Short serialized cursor write queue — never wraps consumer subprocess calls or RPCs.
   */
  function persistCursorShortLock(nextCursor: string, epoch: number): Promise<void> {
    if (!deps.cursorStore || disposed) return Promise.resolve();
    const state: CapacityCursorState = {
      version: 1,
      hostId: deps.hostId,
      cursor: nextCursor,
      lastEpoch: Math.max(lastCursorEpoch, epoch),
      updatedAtMs: nowMs(),
    };
    currentCursor = nextCursor;
    lastCursorEpoch = state.lastEpoch;

    const writeTask = cursorWriteChain.then(async () => {
      if (disposed) return;
      await deps.cursorStore!.save(state);
    });
    cursorWriteChain = writeTask.catch((err) => {
      deps.onError?.(err, "cursor_save");
    });
    return writeTask;
  }

  async function invokeConsumerCommand<TPayload, TData>(
    command: CapacityConsumerCommand,
    payload: TPayload,
    signal: AbortSignal,
  ): Promise<TData> {
    if (!CAPACITY_CONSUMER_COMMANDS.includes(command)) {
      throw new Error(`unsafe_consumer_command: ${String(command)}`);
    }

    const resolved = await resolveValidatedExecutor();
    if (!resolved.ok) {
      const err = new Error(`${CONSUMER_UNAVAILABLE_REASON}: ${resolved.detail}`);
      (err as Error & { code?: string }).code = CONSUMER_UNAVAILABLE_REASON;
      throw err;
    }

    const envelope: ConsumerRequestEnvelope<TPayload> = {
      version: CAPACITY_CONSUMER_PROTOCOL_VERSION,
      command,
      hostId: deps.hostId,
      requestId: randomUUID(),
      issuedAtMs: nowMs(),
      allowedRoots: resolved.normalizedRoots,
      payload,
    };

    const response = await commandRunner({
      file: resolved.normalizedExecutablePath,
      args: [resolved.normalizedScriptPath, command],
      shell: false,
      stdin: JSON.stringify(envelope),
      timeoutMs: commandTimeoutMs,
      maxResponseBytes,
      env: resolved.executor.env,
      signal,
    });

    if (response.timedOut) {
      const timeoutErr = new Error(`Consumer command ${command} timed out`);
      timeoutErr.name = "TimeoutError";
      (timeoutErr as Error & { code?: string }).code = "ETIMEDOUT";
      throw timeoutErr;
    }

    if (response.truncated) {
      throw new Error("truncated_or_invalid_response: response exceeded byte limit");
    }

    const rawStdout = response.stdout.trim();
    if (!rawStdout) {
      throw new Error(`truncated_or_invalid_response: empty stdout (exit=${String(response.exitCode)})`);
    }

    let parsed: ConsumerResponseEnvelope<TData>;
    try {
      parsed = JSON.parse(rawStdout) as ConsumerResponseEnvelope<TData>;
    } catch {
      throw new Error("truncated_or_invalid_response: malformed JSON");
    }

    if (!parsed || typeof parsed !== "object") {
      throw new Error("truncated_or_invalid_response: non-object JSON");
    }
    if (parsed.version !== CAPACITY_CONSUMER_PROTOCOL_VERSION) {
      throw new Error(`unsupported_consumer_version: ${String(parsed.version)}`);
    }
    if (parsed.command !== command) {
      throw new Error(`consumer_command_mismatch: expected ${command}, got ${String(parsed.command)}`);
    }
    if (parsed.hostId !== deps.hostId) {
      throw new Error(`consumer_host_mismatch: expected ${deps.hostId}, got ${String(parsed.hostId)}`);
    }
    if (response.exitCode !== 0 || parsed.ok !== true) {
      const code = parsed.error?.code ?? `consumer_exit_${String(response.exitCode)}`;
      const msg = parsed.error?.message ? `: ${parsed.error.message}` : "";
      throw new Error(`${code}${msg}`);
    }

    return parsed.data as TData;
  }

  async function defaultDecide(input: {
    readonly hostId: string;
    readonly policy: IntakeTickPolicy;
    readonly snapshot: IntakeConsumerSnapshot;
    readonly candidates: readonly IntakeCandidate[];
    readonly pendingReviews: readonly IntakeReviewContinuation[];
    readonly nowMs: number;
  }): Promise<IntakeDecision> {
    const resumeReviews = input.pendingReviews.map((review) => ({
      reviewId: review.reviewId,
      task: review.task,
    }));

    if (input.policy.mode !== "ready" || !input.policy.pumpEnabled) {
      return {
        admit: [],
        resumeReviews,
        reason: input.policy.mode !== "ready" ? `mode_${input.policy.mode}` : "pump_disabled",
        nextWakeMs: pollIntervalMs,
      };
    }

    // Optional host capacity gate when full policy + sensor sample readers are provided.
    if (deps.readFullCapacityPolicy && deps.readCapacitySample) {
      const controller = new AbortController();
      const [fullPolicy, sample] = await Promise.all([
        deps.readFullCapacityPolicy(input.hostId, controller.signal),
        deps.readCapacitySample(input.hostId, controller.signal),
      ]);
      if (fullPolicy && sample) {
        const capDecision = decideCapacity(fullPolicy, sample, hysteresisState, {
          nowMs: input.nowMs,
        });
        hysteresisState = capDecision.state;
        if (!capDecision.allowNewEntries || !capDecision.allowAutomation) {
          return {
            admit: [],
            resumeReviews,
            reason: capDecision.reason,
            nextWakeMs: pollIntervalMs,
          };
        }
      }
    }

    return {
      admit: input.candidates.map((c) => ({ task: c.task })),
      resumeReviews,
      reason: input.candidates.length > 0 ? "admit_ready" : "no_candidates",
      nextWakeMs: pollIntervalMs,
    };
  }

  const defaultClaimIntent = (input: {
    readonly intentId: string;
    readonly hostId: string;
    readonly expectedRevision: number;
    readonly expectedEpoch: number;
    readonly intent: IntakeIntent;
    readonly nowMs: number;
    readonly signal: AbortSignal;
  }): IntakeClaimResult => {
    const existing = localClaims.get(input.intentId);
    if (existing) {
      return { status: "already_claimed", existingState: existing.state as "claimed" };
    }
    const claimToken = `clm_${randomUUID()}`;
    localClaims.set(input.intentId, { claimToken, state: "claimed" });
    return { status: "acquired", claimToken };
  };

  let activeAllowedRepos: readonly string[] | undefined;

  const tickController: IntakeTickController = createIntakeTick({
    hostId: deps.hostId,
    nowMs,
    debounceMs: deps.debounceMs,
    maxDebounceMs: deps.maxDebounceMs,
    pollIntervalMs: deps.pollIntervalMs,
    minPollIntervalMs: deps.minPollIntervalMs,
    maxPollIntervalMs: deps.maxPollIntervalMs,
    maxSnapshotAgeMs: deps.maxSnapshotAgeMs,
    maxClockSkewMs: deps.maxClockSkewMs,
    maxPlanAgeMs: deps.maxPlanAgeMs,
    timerScheduler: guardedTimerScheduler,
    readPolicy: deps.readPolicy,
    readSnapshot: async (_hostId, signal) => {
      pendingCursor = null;
      pendingCursorEpoch = lastCursorEpoch;
      const data = await invokeConsumerCommand<{ cursor: string | null }, SnapshotCommandData>(
        "snapshot",
        { cursor: currentCursor },
        signal,
      );
      if (!data || typeof data !== "object" || !data.snapshot || typeof data.snapshot !== "object") {
        throw new Error("truncated_or_invalid_response: missing snapshot payload");
      }

      // Enforce allowedRoots on every returned candidate & unplanned task (defense-in-depth).
      const allowedRootsList = activeAllowedRepos ?? [];
      const isAuthorizedRepo = (repo: string): boolean => {
        if (!isSafeAbsolutePath(repo)) return false;
        const resolvedRepo = resolve(repo);
        return allowedRootsList.some((root) => isPathInsideRoot(resolvedRepo, root));
      };
      const sanitizedCandidates = Array.isArray(data.snapshot.candidates)
        ? data.snapshot.candidates.map((candidate) => {
            if (!isAuthorizedRepo(candidate.repo)) {
              deps.onSecurityRejection?.("unauthorized_candidate_repo", {
                task: candidate.task,
              });
              return { ...candidate, repo: "../unauthorized_root" };
            }
            return candidate;
          })
        : [];
      const sanitizedUnplanned = Array.isArray(data.snapshot.unplannedTasks)
        ? data.snapshot.unplannedTasks.map((task) => {
            if (!isAuthorizedRepo(task.repo)) {
              deps.onSecurityRejection?.("unauthorized_unplanned_repo", {
                task: task.task,
              });
              return { ...task, repo: "../unauthorized_root" };
            }
            return task;
          })
        : [];

      const nextCursor = typeof data.nextCursor === "string" && data.nextCursor.trim().length > 0
        ? data.nextCursor.trim()
        : null;
      if (nextCursor !== null && !disposed) {
        pendingCursor = nextCursor;
        pendingCursorEpoch = data.snapshot.epoch ?? lastCursorEpoch;
      }

      return {
        ...data.snapshot,
        candidates: sanitizedCandidates,
        unplannedTasks: sanitizedUnplanned,
      };
    },
    decide: deps.decide ?? defaultDecide,
    claimIntent: deps.claimIntent ?? defaultClaimIntent,
    emitIntent: async (input): Promise<IntakeEmitResult> => {
      try {
        const data = await invokeConsumerCommand<
          {
            intentId: string;
            claimToken: string;
            expectedRevision: number;
            expectedEpoch: number;
            intent: IntakeIntent;
          },
          { status?: string; runId?: string; detail?: string; reason?: string }
        >(
          "admit",
          {
            intentId: input.intentId,
            claimToken: input.claimToken,
            expectedRevision: input.expectedRevision,
            expectedEpoch: input.expectedEpoch,
            intent: input.intent,
          },
          input.signal,
        );

        if (data?.status === "acked") {
          return { status: "acked", ...(data.runId ? { runId: data.runId } : {}) };
        }
        if (data?.status === "timeout") {
          return { status: "timeout", detail: data.detail ?? "consumer_timeout" };
        }
        return { status: "rejected", reason: data?.reason ?? "consumer_rejected" };
      } catch (err) {
        if (isTimeoutError(err)) {
          return { status: "timeout", detail: "consumer_timeout" };
        }
        return {
          status: "rejected",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
    ackIntent: deps.ackIntent,
    markClaimUncertain: deps.markClaimUncertain,
    resumeReview: async (input): Promise<IntakeReviewResumeResult> => {
      const data = await invokeConsumerCommand<
        {
          review: IntakeReviewContinuation;
          policyRevision: number;
          mode: IntakeTickPolicy["mode"];
          epoch: number;
        },
        { status?: string; reason?: string }
      >(
        "resume-review",
        {
          review: input.review,
          policyRevision: input.policy.revision,
          mode: input.policy.mode,
          epoch: input.epoch,
        },
        input.signal,
      );

      if (data?.status === "resumed") return { status: "resumed" };
      if (data?.status === "noop") return { status: "noop", reason: data.reason };
      return { status: "rejected", reason: data?.reason ?? "resume_rejected" };
    },
    requestPlanDraft: async (draftRequest: IntakeDraftRequest, signal: AbortSignal): Promise<IntakeDraftResult> => {
      const data = await invokeConsumerCommand<IntakeDraftRequest, IntakeDraftResult>(
        "draft",
        draftRequest,
        signal,
      );
      if (data?.status === "created" || data?.status === "deduplicated") {
        return data;
      }
      return { status: "rejected", reason: data?.reason ?? "draft_rejected" };
    },
    reconcileClaims: deps.reconcileClaims,
    onTickComplete: async (outcome) => {
      const cursorToCommit = pendingCursor;
      const epochToCommit = pendingCursorEpoch;
      pendingCursor = null;
      if (cursorToCommit !== null && !disposed && (outcome.status === "ok" || outcome.status === "skipped")) {
        await persistCursorShortLock(cursorToCommit, epochToCommit);
      }
    },
    onError: deps.onError,
  });

  function attachNativeEvents(expectedGen: number): boolean {
    if (!deps.events || deps.events.available === false) {
      return false;
    }

    const sub = deps.events.subscribe((event: NativeCapacityEvent) => {
      if (disposed || expectedGen !== generation) return;
      if (!event || typeof event !== "object") return;
      if (event.hostId !== undefined && event.hostId !== deps.hostId) return;

      // Reject any untrusted attempt to inject an executable/command path via event payload.
      if (
        event.executablePath !== undefined ||
        event.scriptPath !== undefined ||
        event.taskCommand !== undefined
      ) {
        deps.onSecurityRejection?.("unsafe_event_executor_override", {
          type: event.type,
          taskId: event.taskId ?? null,
        });
        return;
      }

      if (event.type === "run-closed") {
        void wake("run-closed");
        return;
      }
      if (event.type === "task-eligible") {
        void wake("task-eligible");
        return;
      }
      if (event.type === "task-label-changed") {
        if (hasEligibleLabelTransition(event, eligibleLabel)) {
          void wake("task-eligible");
        }
      }
    });

    unsubscribeEvents = typeof sub === "function" ? sub : () => sub.dispose();
    return true;
  }

  async function wake(
    reason: IntakeWakeReason = "manual",
    options?: { readonly immediate?: boolean },
  ): Promise<IntakeTickOutcome> {
    if (disposed) {
      return makeStoppedOutcome(deps.hostId);
    }

    const resolved = await resolveValidatedExecutor();
    if (disposed) {
      return makeStoppedOutcome(deps.hostId);
    }
    if (!resolved.ok) {
      deps.onSecurityRejection?.(resolved.detail, { hostId: deps.hostId });
      return makeUnavailableOutcome(deps.hostId, pollIntervalMs);
    }

    activeAllowedRepos = resolved.normalizedRoots;
    return tickController.wake(reason, options);
  }

  async function start(options?: CapacityRuntimeStartOptions): Promise<CapacityRuntimeStartResult> {
    if (disposed) {
      return {
        started: false,
        reason: "disposed",
        nativeEventsAttached: false,
        restoredCursor: currentCursor,
      };
    }

    if (started) {
      return {
        started: true,
        reason: "already_started",
        nativeEventsAttached: unsubscribeEvents !== null,
        restoredCursor: currentCursor,
      };
    }

    const resolved = await resolveValidatedExecutor();
    if (disposed) {
      return {
        started: false,
        reason: "disposed",
        nativeEventsAttached: false,
        restoredCursor: currentCursor,
      };
    }

    if (deps.cursorStore) {
      const loaded = await deps.cursorStore.load(deps.hostId);
      if (
        !disposed &&
        loaded &&
        loaded.version === INTAKE_TICK_VERSION &&
        loaded.hostId === deps.hostId
      ) {
        currentCursor = loaded.cursor;
        lastCursorEpoch = Number.isInteger(loaded.lastEpoch) && loaded.lastEpoch >= 0 ? loaded.lastEpoch : 0;
      }
    }

    if (disposed) {
      return {
        started: false,
        reason: "disposed",
        nativeEventsAttached: false,
        restoredCursor: currentCursor,
      };
    }

    if (!resolved.ok) {
      deps.onSecurityRejection?.(resolved.detail, { hostId: deps.hostId });
      return {
        started: false,
        reason: CONSUMER_UNAVAILABLE_REASON,
        nativeEventsAttached: false,
        restoredCursor: currentCursor,
      };
    }

    started = true;
    const nativeEventsAttached = attachNativeEvents(generation);

    activeAllowedRepos = resolved.normalizedRoots;

    let wakeOutcome: IntakeTickOutcome | undefined;
    if (options?.wakeImmediately !== false) {
      if (deps.reconcileClaims) {
        const rec = await tickController.recover({ scheduleWake: true });
        wakeOutcome = rec.wakeOutcome;
      } else {
        wakeOutcome = await wake("recover", { immediate: true });
      }
    }

    return {
      started: true,
      reason: "started",
      nativeEventsAttached,
      restoredCursor: currentCursor,
      ...(wakeOutcome ? { wakeOutcome } : {}),
    };
  }

  async function dispose(): Promise<void> {
    if (disposePromise) {
      return disposePromise;
    }

    disposed = true;
    generation += 1;
    timerToken += 1;

    const unsub = unsubscribeEvents;
    unsubscribeEvents = null;

    disposePromise = (async () => {
      if (unsub) {
        try {
          unsub();
        } catch (err) {
          deps.onError?.(err, "event_unsubscribe");
        }
      }
      try {
        await tickController.stop();
      } finally {
        try {
          await guardedTimerScheduler.cancelOneShot();
        } catch (err) {
          deps.onError?.(err, "timer_cancel");
        }
        await cursorWriteChain.catch(() => undefined);
      }
    })();

    return disposePromise;
  }

  return {
    start,
    dispose,
    wake,
  };
}
