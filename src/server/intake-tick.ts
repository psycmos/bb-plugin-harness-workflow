import { createHash } from "node:crypto";

export const INTAKE_TICK_VERSION = 1 as const;
export const DEFAULT_DEBOUNCE_MS = 50;
export const DEFAULT_MAX_DEBOUNCE_MS = 250;
export const DEFAULT_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_MIN_POLL_INTERVAL_MS = 250;
export const DEFAULT_MAX_POLL_INTERVAL_MS = 300_000;
export const DEFAULT_MAX_SNAPSHOT_AGE_MS = 30_000;
export const DEFAULT_MAX_CLOCK_SKEW_MS = 5_000;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const SAFE_PLAN_ID_RE = /^[A-Za-z0-9._:@-]+$/;

export type IntakeOperatingMode = "ready" | "paused" | "draining";

export interface IntakeTickPolicy {
  readonly version: 1;
  readonly revision: number;
  readonly pumpEnabled: boolean;
  readonly autoPlanEnabled: boolean;
  readonly mode: IntakeOperatingMode;
}

export type IntakeWakeReason =
  | "timer"
  | "task-eligible"
  | "run-closed"
  | "recover"
  | "manual";

export interface IntakePlanRef {
  readonly id: string;
  readonly planHash: string;
  readonly baseSha: string;
  readonly approved: boolean;
  /** Explicit approval provenance. Label-only approval is always rejected. */
  readonly approvalSource: "owner" | "approval-record" | "label" | "none" | string;
  readonly approvalId?: string;
  readonly updatedAtMs?: number;
  readonly expiresAtMs?: number;
  /** Forbidden free-form filesystem path; if present, candidate is rejected fail-closed. */
  readonly freePath?: string;
  /** Forbidden embedded command; if present, candidate is rejected fail-closed. */
  readonly command?: string;
}

export interface IntakeCandidate {
  readonly project: string;
  readonly repo: string;
  readonly task: string;
  readonly wave: number | string;
  readonly targetRef: string;
  readonly baseSha: string;
  readonly planRef: IntakePlanRef;
  /** Forbidden task-supplied command; if present, candidate is rejected fail-closed. */
  readonly taskCommand?: string;
}

export interface IntakeReviewContinuation {
  readonly reviewId: string;
  readonly task: string;
  readonly project: string;
  readonly repo: string;
  readonly runId?: string;
}

export interface IntakeUnplannedTask {
  readonly project: string;
  readonly repo: string;
  readonly task: string;
  readonly baseSha: string;
  readonly targetRef?: string;
  /** Forbidden task-supplied command; if present, draft request is rejected fail-closed. */
  readonly taskCommand?: string;
}

export type IntakeClaimState =
  | "claimed"
  | "dispatched"
  | "acked"
  | "timeout_uncertain"
  | "completed"
  | "released";

export interface IntakeClaimRecord {
  readonly intentId: string;
  readonly state: IntakeClaimState;
  readonly claimedAtMs?: number;
  readonly runId?: string;
}

export interface IntakeConsumerSnapshot {
  readonly version: number;
  readonly hostId: string;
  readonly policyRevision: number;
  readonly observedAtMs: number;
  readonly epoch: number;
  readonly candidates: readonly IntakeCandidate[];
  readonly pendingReviews?: readonly IntakeReviewContinuation[];
  readonly unplannedTasks?: readonly IntakeUnplannedTask[];
  readonly inFlightClaims?: readonly IntakeClaimRecord[];
  readonly inFlightDraftKeys?: readonly string[];
}

export interface IntakeIntentTuple {
  readonly host: string;
  readonly project: string;
  readonly repo: string;
  readonly task: string;
  readonly planHash: string;
  readonly baseSha: string;
  readonly wave: number | string;
  readonly targetRef: string;
}

export interface IntakeIntent {
  readonly intentId: string;
  readonly host: string;
  readonly project: string;
  readonly repo: string;
  readonly task: string;
  readonly planId: string;
  readonly planHash: string;
  readonly baseSha: string;
  readonly wave: number | string;
  readonly targetRef: string;
  readonly approvalId: string;
  readonly policyRevision: number;
  readonly epoch: number;
}

export interface IntakeAdmitOrder {
  readonly task: string;
  readonly intentId?: string;
}

export interface IntakeReviewOrder {
  readonly reviewId: string;
  readonly task?: string;
}

export interface IntakeDecision {
  readonly admit: readonly IntakeAdmitOrder[];
  readonly resumeReviews?: readonly IntakeReviewOrder[];
  readonly held?: readonly { readonly task: string; readonly reason: string }[];
  readonly reason?: string;
  readonly nextWakeMs?: number | null;
}

export type IntakeClaimResult =
  | { readonly status: "acquired"; readonly claimToken: string }
  | { readonly status: "already_claimed"; readonly existingState?: IntakeClaimState }
  | { readonly status: "revision_conflict"; readonly currentRevision?: number }
  | { readonly status: "epoch_conflict"; readonly currentEpoch?: number }
  | { readonly status: "lock_busy" };

export type IntakeEmitResult =
  | { readonly status: "acked"; readonly runId?: string }
  | { readonly status: "timeout"; readonly detail?: string }
  | { readonly status: "rejected"; readonly reason: string };

export interface IntakeDraftRequest {
  readonly draftKey: string;
  readonly hostId: string;
  readonly project: string;
  readonly repo: string;
  readonly task: string;
  readonly baseSha: string;
  readonly targetRef?: string;
  readonly policyRevision: number;
  readonly epoch: number;
}

export interface IntakeDraftResult {
  readonly status: "created" | "deduplicated" | "rejected";
  readonly draftId?: string;
  readonly reason?: string;
  /** Optional LLM usage reported separately by the authorized planner flow (never by the tick). */
  readonly plannerLlmCalls?: number;
}

export interface IntakeReviewResumeResult {
  readonly status: "resumed" | "noop" | "rejected";
  readonly reason?: string;
}

export interface IntakeReconcileResult {
  readonly reconciled: number;
  readonly stillInFlight: readonly string[];
  readonly uncertain: readonly string[];
  readonly released: readonly string[];
}

export interface IntakeTimerScheduler {
  scheduleOneShot(delayMs: number, callback: () => void): Promise<void> | void;
  cancelOneShot(): Promise<void> | void;
}

export interface IntakeRejectedCandidate {
  readonly task: string;
  readonly reason:
    | "unsafe_task_command"
    | "unsafe_plan_reference"
    | "unsafe_repo_or_ref"
    | "plan_not_approved"
    | "plan_stale"
    | "invalid_intent_tuple";
}

export interface IntakePlannerMetrics {
  readonly tickLlmCalls: 0;
  readonly draftRequestsSent: number;
  readonly draftRequestsDeduplicated: number;
  readonly plannerLlmCallsReported: number;
}

export interface IntakeTickOutcome {
  readonly status: "ok" | "skipped" | "stopped" | "error";
  readonly reason: string;
  readonly hostId: string;
  readonly admitted: readonly string[];
  readonly deduplicated: readonly string[];
  readonly timedOut: readonly string[];
  readonly rejectedAdmissions: readonly { readonly intentId: string; readonly reason: string }[];
  readonly rejectedCandidates: readonly IntakeRejectedCandidate[];
  readonly resumedReviews: readonly string[];
  readonly draftRequests: readonly string[];
  readonly plannerMetrics: IntakePlannerMetrics;
  readonly nextWakeMs: number | null;
  readonly timerError?: string;
}

export interface IntakeRecoverOutcome {
  readonly status: "recovered" | "stopped";
  readonly reconciled: number;
  readonly stillInFlight: readonly string[];
  readonly uncertain: readonly string[];
  readonly released: readonly string[];
  readonly wakeOutcome?: IntakeTickOutcome;
}

export interface IntakeTickDeps {
  readonly hostId: string;
  readonly nowMs?: () => number;
  readonly debounceMs?: number;
  readonly maxDebounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly minPollIntervalMs?: number;
  readonly maxPollIntervalMs?: number;
  readonly maxSnapshotAgeMs?: number;
  readonly maxClockSkewMs?: number;
  readonly maxPlanAgeMs?: number;
  readonly allowedRepos?: readonly string[];
  readonly timerScheduler?: IntakeTimerScheduler;
  readonly readPolicy: (hostId: string, signal: AbortSignal) => Promise<IntakeTickPolicy> | IntakeTickPolicy;
  readonly readSnapshot: (hostId: string, signal: AbortSignal) => Promise<IntakeConsumerSnapshot> | IntakeConsumerSnapshot;
  readonly decide: (input: {
    readonly hostId: string;
    readonly policy: IntakeTickPolicy;
    readonly snapshot: IntakeConsumerSnapshot;
    readonly candidates: readonly IntakeCandidate[];
    readonly pendingReviews: readonly IntakeReviewContinuation[];
    readonly nowMs: number;
  }) => Promise<IntakeDecision> | IntakeDecision;
  readonly claimIntent: (input: {
    readonly intentId: string;
    readonly hostId: string;
    readonly expectedRevision: number;
    readonly expectedEpoch: number;
    readonly intent: IntakeIntent;
    readonly nowMs: number;
    readonly signal: AbortSignal;
  }) => Promise<IntakeClaimResult> | IntakeClaimResult;
  readonly emitIntent: (input: {
    readonly intentId: string;
    readonly claimToken: string;
    readonly hostId: string;
    readonly expectedRevision: number;
    readonly expectedEpoch: number;
    readonly intent: IntakeIntent;
    readonly signal: AbortSignal;
  }) => Promise<IntakeEmitResult> | IntakeEmitResult;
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
  readonly resumeReview?: (input: {
    readonly hostId: string;
    readonly review: IntakeReviewContinuation;
    readonly policy: IntakeTickPolicy;
    readonly epoch: number;
    readonly signal: AbortSignal;
  }) => Promise<IntakeReviewResumeResult> | IntakeReviewResumeResult;
  readonly requestPlanDraft?: (
    input: IntakeDraftRequest,
    signal: AbortSignal,
  ) => Promise<IntakeDraftResult> | IntakeDraftResult;
  readonly reconcileClaims?: (
    hostId: string,
    signal: AbortSignal,
  ) => Promise<IntakeReconcileResult> | IntakeReconcileResult;
  readonly onTickComplete?: (outcome: IntakeTickOutcome) => Promise<void> | void;
  readonly onError?: (error: unknown, phase: string) => void;
}

export interface IntakeTickController {
  wake(reason?: IntakeWakeReason, options?: { readonly immediate?: boolean }): Promise<IntakeTickOutcome>;
  stop(): Promise<void>;
  recover(options?: { readonly scheduleWake?: boolean }): Promise<IntakeRecoverOutcome>;
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function isSafeRepoOrRef(value: unknown): value is string {
  return isNonEmptySafeString(value) && !PATH_TRAVERSAL_RE.test(value);
}

function isValidWave(wave: unknown): wave is number | string {
  if (typeof wave === "number") {
    return Number.isInteger(wave) && wave >= 1;
  }
  return isNonEmptySafeString(wave);
}

/**
 * Computes the deterministic idempotency key for an admission intent as
 * sha256(canonical JSON `[host, project, repo, task, planHash, baseSha, wave, targetRef]`).
 */
export function computeIntakeIntentKey(tuple: IntakeIntentTuple): string {
  if (!isNonEmptySafeString(tuple.host)) {
    throw new Error("Invalid intent tuple: host must be a non-empty safe string");
  }
  if (!isNonEmptySafeString(tuple.project)) {
    throw new Error("Invalid intent tuple: project must be a non-empty safe string");
  }
  if (!isSafeRepoOrRef(tuple.repo)) {
    throw new Error("Invalid intent tuple: repo must be a safe non-empty string");
  }
  if (!isNonEmptySafeString(tuple.task)) {
    throw new Error("Invalid intent tuple: task must be a non-empty safe string");
  }
  if (!isNonEmptySafeString(tuple.planHash)) {
    throw new Error("Invalid intent tuple: planHash must be a non-empty safe string");
  }
  if (typeof tuple.baseSha !== "string" || !SHA40_RE.test(tuple.baseSha)) {
    throw new Error("Invalid intent tuple: baseSha must be a 40-char hex SHA");
  }
  if (!isValidWave(tuple.wave)) {
    throw new Error("Invalid intent tuple: wave must be a positive integer or non-empty string");
  }
  if (!isSafeRepoOrRef(tuple.targetRef)) {
    throw new Error("Invalid intent tuple: targetRef must be a safe non-empty string");
  }

  const canonical = JSON.stringify([
    tuple.host,
    tuple.project,
    tuple.repo,
    tuple.task,
    tuple.planHash,
    tuple.baseSha.toLowerCase(),
    tuple.wave,
    tuple.targetRef,
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Computes the deterministic deduplication key for an explicit autoPlan draft request.
 */
export function computePlanDraftKey(input: {
  readonly host: string;
  readonly project: string;
  readonly repo: string;
  readonly task: string;
  readonly baseSha: string;
}): string {
  if (
    !isNonEmptySafeString(input.host) ||
    !isNonEmptySafeString(input.project) ||
    !isSafeRepoOrRef(input.repo) ||
    !isNonEmptySafeString(input.task) ||
    typeof input.baseSha !== "string" ||
    !SHA40_RE.test(input.baseSha)
  ) {
    throw new Error("Invalid draft key input");
  }
  const canonical = JSON.stringify([
    "draft",
    input.host,
    input.project,
    input.repo,
    input.task,
    input.baseSha.toLowerCase(),
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export type SnapshotValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "unsupported_version"
        | "host_mismatch"
        | "revision_mismatch"
        | "stale_snapshot"
        | "stale_epoch";
    };

export function validateConsumerSnapshot(params: {
  readonly snapshot: IntakeConsumerSnapshot;
  readonly expectedHostId: string;
  readonly expectedPolicyRevision: number;
  readonly lastAcceptedEpoch: number;
  readonly nowMs: number;
  readonly maxSnapshotAgeMs: number;
  readonly maxClockSkewMs: number;
}): SnapshotValidationResult {
  const { snapshot, expectedHostId, expectedPolicyRevision, lastAcceptedEpoch, nowMs, maxSnapshotAgeMs, maxClockSkewMs } = params;
  if (!snapshot || snapshot.version !== INTAKE_TICK_VERSION) {
    return { ok: false, reason: "unsupported_version" };
  }
  if (snapshot.hostId !== expectedHostId) {
    return { ok: false, reason: "host_mismatch" };
  }
  if (!Number.isInteger(snapshot.policyRevision) || snapshot.policyRevision !== expectedPolicyRevision) {
    return { ok: false, reason: "revision_mismatch" };
  }
  if (!Number.isFinite(snapshot.observedAtMs)) {
    return { ok: false, reason: "stale_snapshot" };
  }
  const ageMs = nowMs - snapshot.observedAtMs;
  if (ageMs > maxSnapshotAgeMs || ageMs < -maxClockSkewMs) {
    return { ok: false, reason: "stale_snapshot" };
  }
  if (!Number.isInteger(snapshot.epoch) || snapshot.epoch < 0 || snapshot.epoch < lastAcceptedEpoch) {
    return { ok: false, reason: "stale_epoch" };
  }
  return { ok: true };
}

export type CandidateValidationResult =
  | { readonly ok: true; readonly intentId: string }
  | { readonly ok: false; readonly reason: IntakeRejectedCandidate["reason"] };

export function validateIntakeCandidate(params: {
  readonly hostId: string;
  readonly candidate: IntakeCandidate;
  readonly nowMs: number;
  readonly maxPlanAgeMs?: number;
  readonly allowedRepos?: ReadonlySet<string>;
}): CandidateValidationResult {
  const { hostId, candidate, nowMs, maxPlanAgeMs, allowedRepos } = params;

  // Never execute a command coming from a Task.
  if (candidate.taskCommand !== undefined && candidate.taskCommand !== "") {
    return { ok: false, reason: "unsafe_task_command" };
  }

  // Never accept a free-form plan path or embedded command.
  const ref = candidate.planRef;
  if (!ref || typeof ref !== "object") {
    return { ok: false, reason: "unsafe_plan_reference" };
  }
  if (ref.freePath !== undefined || ref.command !== undefined) {
    return { ok: false, reason: "unsafe_plan_reference" };
  }
  if (
    !isNonEmptySafeString(ref.id) ||
    !SAFE_PLAN_ID_RE.test(ref.id) ||
    PATH_TRAVERSAL_RE.test(ref.id)
  ) {
    return { ok: false, reason: "unsafe_plan_reference" };
  }

  // Validate repo & targetRef against traversal and optional allowlist.
  if (!isSafeRepoOrRef(candidate.repo) || !isSafeRepoOrRef(candidate.targetRef)) {
    return { ok: false, reason: "unsafe_repo_or_ref" };
  }
  if (allowedRepos && !allowedRepos.has(candidate.repo)) {
    return { ok: false, reason: "unsafe_repo_or_ref" };
  }

  // Explicit approval required; label-only approval is strictly forbidden.
  const isExplicitApprovalSource =
    ref.approvalSource === "owner" || ref.approvalSource === "approval-record";
  if (!ref.approved || !isExplicitApprovalSource || !isNonEmptySafeString(ref.approvalId)) {
    return { ok: false, reason: "plan_not_approved" };
  }

  // Plan freshness: baseSha must match, and plan must not be expired or stale.
  if (
    typeof candidate.baseSha !== "string" ||
    !SHA40_RE.test(candidate.baseSha) ||
    typeof ref.baseSha !== "string" ||
    !SHA40_RE.test(ref.baseSha)
  ) {
    return { ok: false, reason: "invalid_intent_tuple" };
  }
  if (ref.baseSha.toLowerCase() !== candidate.baseSha.toLowerCase()) {
    return { ok: false, reason: "plan_stale" };
  }
  if (ref.expiresAtMs !== undefined && (!Number.isFinite(ref.expiresAtMs) || nowMs > ref.expiresAtMs)) {
    return { ok: false, reason: "plan_stale" };
  }
  if (
    maxPlanAgeMs !== undefined &&
    ref.updatedAtMs !== undefined &&
    (!Number.isFinite(ref.updatedAtMs) || nowMs - ref.updatedAtMs > maxPlanAgeMs)
  ) {
    return { ok: false, reason: "plan_stale" };
  }

  try {
    const intentId = computeIntakeIntentKey({
      host: hostId,
      project: candidate.project,
      repo: candidate.repo,
      task: candidate.task,
      planHash: ref.planHash,
      baseSha: candidate.baseSha,
      wave: candidate.wave,
      targetRef: candidate.targetRef,
    });
    return { ok: true, intentId };
  } catch {
    return { ok: false, reason: "invalid_intent_tuple" };
  }
}

function isBlockingClaimState(state: IntakeClaimState): boolean {
  return (
    state === "claimed" ||
    state === "dispatched" ||
    state === "acked" ||
    state === "timeout_uncertain" ||
    state === "completed"
  );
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

function createDefaultTimerScheduler(): IntakeTimerScheduler {
  let handle: ReturnType<typeof setTimeout> | null = null;
  return {
    scheduleOneShot(delayMs: number, callback: () => void): void {
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
      const timer = setTimeout(() => {
        if (handle === timer) {
          handle = null;
        }
        callback();
      }, Math.max(0, delayMs));
      timer.unref?.();
      handle = timer;
    },
    cancelOneShot(): void {
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
    },
  };
}

/**
 * Creates a token-free, single-flight-per-host intake tick controller with
 * dirty-bit coalescing, bounded debounce, durable CAS idempotency, and safe stop/recover.
 */
export function createIntakeTick(deps: IntakeTickDeps): IntakeTickController {
  if (!isNonEmptySafeString(deps.hostId)) {
    throw new Error("createIntakeTick requires a non-empty hostId");
  }

  const nowMs = deps.nowMs ?? (() => Date.now());
  const debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const maxDebounceMs = Math.max(debounceMs, deps.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS);
  const pollIntervalMs = Math.max(1, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const minPollIntervalMs = Math.max(1, deps.minPollIntervalMs ?? DEFAULT_MIN_POLL_INTERVAL_MS);
  const maxPollIntervalMs = Math.max(minPollIntervalMs, deps.maxPollIntervalMs ?? DEFAULT_MAX_POLL_INTERVAL_MS);
  const maxSnapshotAgeMs = Math.max(1, deps.maxSnapshotAgeMs ?? DEFAULT_MAX_SNAPSHOT_AGE_MS);
  const maxClockSkewMs = Math.max(0, deps.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS);
  const allowedRepos = deps.allowedRepos ? new Set(deps.allowedRepos) : undefined;
  const timerScheduler = deps.timerScheduler ?? createDefaultTimerScheduler();

  let stopped = false;
  let generation = 0;
  let inFlight: Promise<IntakeTickOutcome> | null = null;
  let recovering: Promise<void> | null = null;
  let dirty = false;
  let lastAcceptedEpoch = 0;
  let activeAbort: AbortController | null = null;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceFirstWakeMs: number | null = null;
  let pendingWakeResolvers: Array<(outcome: IntakeTickOutcome) => void> = [];
  let queuedDirtyResolvers: Array<(outcome: IntakeTickOutcome) => void> = [];

  /** Local memory of uncertain/in-flight intents (e.g. after timeout or recover) to prevent duplicate retries. */
  const blockedIntents = new Set<string>();
  /** Local deduplication of draft requests within this process lifetime. */
  const seenDraftKeys = new Set<string>();

  function emptyOutcome(
    status: IntakeTickOutcome["status"],
    reason: string,
    nextWakeMs: number | null = null,
  ): IntakeTickOutcome {
    return {
      status,
      reason,
      hostId: deps.hostId,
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

  function clearDebounceTimer(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    debounceFirstWakeMs = null;
  }

  async function safeCancelOneShot(): Promise<void> {
    try {
      await timerScheduler.cancelOneShot();
    } catch (error) {
      deps.onError?.(error, "timer_cancel");
    }
  }

  async function safeScheduleOneShot(delayMs: number, expectedGen: number): Promise<string | undefined> {
    if (stopped || expectedGen !== generation) return undefined;
    const clamped = Math.min(maxPollIntervalMs, Math.max(minPollIntervalMs, Math.floor(delayMs)));
    try {
      await timerScheduler.scheduleOneShot(clamped, () => {
        if (stopped || expectedGen !== generation) return;
        void wake("timer", { immediate: true });
      });
      return undefined;
    } catch (error) {
      deps.onError?.(error, "timer_schedule");
      return error instanceof Error ? error.message : String(error);
    }
  }

  function clampNextWake(candidateMs: number | null | undefined): number {
    if (typeof candidateMs === "number" && Number.isFinite(candidateMs) && candidateMs > 0) {
      return Math.min(maxPollIntervalMs, Math.max(minPollIntervalMs, Math.floor(candidateMs)));
    }
    return pollIntervalMs;
  }

  async function executeSinglePass(expectedGen: number): Promise<IntakeTickOutcome> {
    if (stopped || expectedGen !== generation) {
      return emptyOutcome("stopped", "stopped");
    }

    const controller = new AbortController();
    activeAbort = controller;
    const signal = controller.signal;

    const admitted: string[] = [];
    const deduplicated: string[] = [];
    const timedOut: string[] = [];
    const rejectedAdmissions: Array<{ intentId: string; reason: string }> = [];
    const rejectedCandidates: IntakeRejectedCandidate[] = [];
    const resumedReviews: string[] = [];
    const draftRequests: string[] = [];
    let draftRequestsSent = 0;
    let draftRequestsDeduplicated = 0;
    let plannerLlmCallsReported = 0;
    let requestedNextWakeMs: number | null = null;
    let reason = "completed";
    let status: IntakeTickOutcome["status"] = "ok";

    try {
      const policy = await deps.readPolicy(deps.hostId, signal);
      if (stopped || signal.aborted || expectedGen !== generation) {
        return emptyOutcome("stopped", "stopped");
      }

      if (!policy || policy.version !== INTAKE_TICK_VERSION || !Number.isInteger(policy.revision)) {
        return emptyOutcome("skipped", "invalid_policy", pollIntervalMs);
      }

      const snapshot = await deps.readSnapshot(deps.hostId, signal);
      if (stopped || signal.aborted || expectedGen !== generation) {
        return emptyOutcome("stopped", "stopped");
      }

      const tickNow = nowMs();
      const snapshotCheck = validateConsumerSnapshot({
        snapshot,
        expectedHostId: deps.hostId,
        expectedPolicyRevision: policy.revision,
        lastAcceptedEpoch,
        nowMs: tickNow,
        maxSnapshotAgeMs,
        maxClockSkewMs,
      });
      if (!snapshotCheck.ok) {
        return emptyOutcome("skipped", snapshotCheck.reason, pollIntervalMs);
      }

      lastAcceptedEpoch = snapshot.epoch;

      // Index durable in-flight claims from snapshot.
      const snapshotBlocked = new Set<string>(blockedIntents);
      for (const claim of snapshot.inFlightClaims ?? []) {
        if (isBlockingClaimState(claim.state)) {
          snapshotBlocked.add(claim.intentId);
        }
      }

      // Validate candidates strictly before asking the plugin decision engine.
      const validCandidates: IntakeCandidate[] = [];
      const intentIdByTask = new Map<string, { intentId: string; candidate: IntakeCandidate }>();
      for (const candidate of snapshot.candidates) {
        const validation = validateIntakeCandidate({
          hostId: deps.hostId,
          candidate,
          nowMs: tickNow,
          maxPlanAgeMs: deps.maxPlanAgeMs,
          allowedRepos,
        });
        if (!validation.ok) {
          rejectedCandidates.push({ task: candidate.task, reason: validation.reason });
          continue;
        }
        validCandidates.push(candidate);
        intentIdByTask.set(candidate.task, { intentId: validation.intentId, candidate });
      }

      const pendingReviews = snapshot.pendingReviews ?? [];
      const decision = await deps.decide({
        hostId: deps.hostId,
        policy,
        snapshot,
        candidates: validCandidates,
        pendingReviews,
        nowMs: tickNow,
      });
      if (stopped || signal.aborted || expectedGen !== generation) {
        return emptyOutcome("stopped", "stopped");
      }

      requestedNextWakeMs = clampNextWake(decision.nextWakeMs);

      // 1. Active reviews MUST progress even when pump is OFF, paused, or draining.
      if (deps.resumeReview && decision.resumeReviews && decision.resumeReviews.length > 0) {
        const reviewById = new Map(pendingReviews.map((r) => [r.reviewId, r]));
        for (const order of decision.resumeReviews) {
          if (stopped || signal.aborted || expectedGen !== generation) break;
          const review = reviewById.get(order.reviewId);
          if (!review) continue;
          const res = await deps.resumeReview({
            hostId: deps.hostId,
            review,
            policy,
            epoch: snapshot.epoch,
            signal,
          });
          if (res.status === "resumed") {
            resumedReviews.push(review.reviewId);
          }
        }
      }

      // 2. Policy gates for new admissions and explicit autoPlan draft requests.
      if (policy.mode === "paused") {
        status = "skipped";
        reason = "mode_paused";
      } else if (policy.mode === "draining") {
        status = "skipped";
        reason = "mode_draining";
      } else {
        // mode === "ready"
        if (!policy.pumpEnabled) {
          status = "skipped";
          reason = "pump_disabled";
        } else if (decision.admit.length === 0) {
          reason = decision.reason ?? "no_headroom_or_candidates";
        } else {
          // Admit ordered intents with policy re-check + durable CAS claim.
          for (const order of decision.admit) {
            if (stopped || signal.aborted || expectedGen !== generation) break;
            const entry = intentIdByTask.get(order.task);
            if (!entry) continue;
            const { intentId, candidate } = entry;

            // Never re-launch an already claimed, dispatched, acked, or timed-out intent.
            if (snapshotBlocked.has(intentId)) {
              deduplicated.push(intentId);
              continue;
            }

            // Re-read policy immediately before CAS claim to close tentative race with pause/drain.
            const livePolicy = await deps.readPolicy(deps.hostId, signal);
            if (stopped || signal.aborted || expectedGen !== generation) break;
            if (
              livePolicy.revision !== policy.revision ||
              livePolicy.mode !== "ready" ||
              !livePolicy.pumpEnabled
            ) {
              reason = "policy_changed_during_tick";
              break;
            }

            const intent: IntakeIntent = {
              intentId,
              host: deps.hostId,
              project: candidate.project,
              repo: candidate.repo,
              task: candidate.task,
              planId: candidate.planRef.id,
              planHash: candidate.planRef.planHash,
              baseSha: candidate.baseSha.toLowerCase(),
              wave: candidate.wave,
              targetRef: candidate.targetRef,
              approvalId: candidate.planRef.approvalId!,
              policyRevision: policy.revision,
              epoch: snapshot.epoch,
            };

            const claimResult = await deps.claimIntent({
              intentId,
              hostId: deps.hostId,
              expectedRevision: policy.revision,
              expectedEpoch: snapshot.epoch,
              intent,
              nowMs: nowMs(),
              signal,
            });

            if (claimResult.status === "already_claimed") {
              snapshotBlocked.add(intentId);
              deduplicated.push(intentId);
              continue;
            }
            if (claimResult.status === "revision_conflict" || claimResult.status === "epoch_conflict") {
              reason = claimResult.status;
              break;
            }
            if (claimResult.status === "lock_busy") {
              // Defer to next one-shot timer tick rather than spinning immediately.
              requestedNextWakeMs = Math.min(requestedNextWakeMs ?? pollIntervalMs, minPollIntervalMs);
              reason = "lock_busy";
              break;
            }

            // Claim acquired; record in-flight so no duplicate can happen in this process.
            snapshotBlocked.add(intentId);
            if (stopped || signal.aborted || expectedGen !== generation) {
              blockedIntents.add(intentId);
              break;
            }

            try {
              const emitResult = await deps.emitIntent({
                intentId,
                claimToken: claimResult.claimToken,
                hostId: deps.hostId,
                expectedRevision: policy.revision,
                expectedEpoch: snapshot.epoch,
                intent,
                signal,
              });

              if (emitResult.status === "acked") {
                admitted.push(intentId);
                await deps.ackIntent?.({
                  intentId,
                  claimToken: claimResult.claimToken,
                  hostId: deps.hostId,
                  runId: emitResult.runId,
                });
              } else if (emitResult.status === "timeout") {
                // Never generate a new attempt on timeout; keep claim blocked until reconciled.
                blockedIntents.add(intentId);
                timedOut.push(intentId);
                await deps.markClaimUncertain?.({
                  intentId,
                  claimToken: claimResult.claimToken,
                  hostId: deps.hostId,
                  reason: emitResult.detail ?? "emit_timeout",
                });
              } else {
                rejectedAdmissions.push({ intentId, reason: emitResult.reason });
              }
            } catch (emitError) {
              deps.onError?.(emitError, "emit_intent");
              if (isTimeoutError(emitError)) {
                blockedIntents.add(intentId);
                timedOut.push(intentId);
                await deps.markClaimUncertain?.({
                  intentId,
                  claimToken: claimResult.claimToken,
                  hostId: deps.hostId,
                  reason: "emit_timeout_error",
                });
              } else {
                blockedIntents.add(intentId);
                rejectedAdmissions.push({
                  intentId,
                  reason: emitError instanceof Error ? emitError.message : "emit_error",
                });
              }
            }
          }
        }

        // 3. Explicit AutoPlan: only creates deduplicated draft requests in the authorized planning flow.
        // Never invokes an LLM in the tick; planner LLM usage (if any) is measured separately.
        if (policy.autoPlanEnabled && deps.requestPlanDraft && (snapshot.unplannedTasks?.length ?? 0) > 0) {
          const snapshotDrafts = new Set(snapshot.inFlightDraftKeys ?? []);
          for (const task of snapshot.unplannedTasks ?? []) {
            if (stopped || signal.aborted || expectedGen !== generation) break;
            if (task.taskCommand !== undefined && task.taskCommand !== "") {
              rejectedCandidates.push({ task: task.task, reason: "unsafe_task_command" });
              continue;
            }
            if (!isSafeRepoOrRef(task.repo) || (allowedRepos && !allowedRepos.has(task.repo))) {
              rejectedCandidates.push({ task: task.task, reason: "unsafe_repo_or_ref" });
              continue;
            }
            let draftKey: string;
            try {
              draftKey = computePlanDraftKey({
                host: deps.hostId,
                project: task.project,
                repo: task.repo,
                task: task.task,
                baseSha: task.baseSha,
              });
            } catch {
              rejectedCandidates.push({ task: task.task, reason: "invalid_intent_tuple" });
              continue;
            }

            if (snapshotDrafts.has(draftKey) || seenDraftKeys.has(draftKey)) {
              draftRequestsDeduplicated += 1;
              continue;
            }

            const draftRes = await deps.requestPlanDraft(
              {
                draftKey,
                hostId: deps.hostId,
                project: task.project,
                repo: task.repo,
                task: task.task,
                baseSha: task.baseSha.toLowerCase(),
                targetRef: task.targetRef,
                policyRevision: policy.revision,
                epoch: snapshot.epoch,
              },
              signal,
            );
            seenDraftKeys.add(draftKey);
            snapshotDrafts.add(draftKey);

            if (typeof draftRes.plannerLlmCalls === "number" && Number.isFinite(draftRes.plannerLlmCalls) && draftRes.plannerLlmCalls > 0) {
              plannerLlmCallsReported += draftRes.plannerLlmCalls;
            }
            if (draftRes.status === "created") {
              draftRequests.push(draftKey);
              draftRequestsSent += 1;
            } else if (draftRes.status === "deduplicated") {
              draftRequestsDeduplicated += 1;
            }
          }
        }
      }

      const outcome: IntakeTickOutcome = {
        status,
        reason,
        hostId: deps.hostId,
        admitted,
        deduplicated,
        timedOut,
        rejectedAdmissions,
        rejectedCandidates,
        resumedReviews,
        draftRequests,
        plannerMetrics: {
          tickLlmCalls: 0,
          draftRequestsSent,
          draftRequestsDeduplicated,
          plannerLlmCallsReported,
        },
        nextWakeMs: requestedNextWakeMs,
      };
      if (!stopped && !signal.aborted && expectedGen === generation) {
        await deps.onTickComplete?.(outcome);
      }
      return outcome;
    } catch (error) {
      deps.onError?.(error, "tick_execute");
      return emptyOutcome(
        stopped || expectedGen !== generation ? "stopped" : "error",
        error instanceof Error ? error.message : String(error),
        pollIntervalMs,
      );
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  }

  function startRun(expectedGen: number): Promise<IntakeTickOutcome> {
    if (stopped || expectedGen !== generation) {
      const stoppedOutcome = emptyOutcome("stopped", "stopped");
      const resolvers = pendingWakeResolvers;
      pendingWakeResolvers = [];
      for (const resolve of resolvers) resolve(stoppedOutcome);
      return Promise.resolve(stoppedOutcome);
    }

    const currentResolvers = pendingWakeResolvers;
    pendingWakeResolvers = [];

    const runPromise = (async (): Promise<IntakeTickOutcome> => {
      let outcome = emptyOutcome("stopped", "stopped");
      try {
        await safeCancelOneShot();
        outcome = await executeSinglePass(expectedGen);
      } finally {
        inFlight = null;
        if (!stopped && expectedGen === generation) {
          if (dirty) {
            dirty = false;
            const followUpResolvers = queuedDirtyResolvers;
            queuedDirtyResolvers = [];
            pendingWakeResolvers.push(...followUpResolvers);
            // Trigger one single-flight follow-up pass; rearm happens when dirty drains.
            void startRun(expectedGen);
          } else {
            const delay = clampNextWake(outcome.nextWakeMs);
            const timerError = await safeScheduleOneShot(delay, expectedGen);
            if (timerError) {
              outcome = { ...outcome, timerError };
            }
          }
        } else {
          // Stopped while in-flight: drain any waiting resolvers with stopped outcome.
          const leftover = queuedDirtyResolvers;
          queuedDirtyResolvers = [];
          const stoppedOut = emptyOutcome("stopped", "stopped");
          for (const resolve of leftover) resolve(stoppedOut);
        }
      }

      for (const resolve of currentResolvers) {
        resolve(outcome);
      }
      return outcome;
    })();

    inFlight = runPromise;
    return runPromise;
  }

  function wake(
    _reason: IntakeWakeReason = "manual",
    options?: { readonly immediate?: boolean },
  ): Promise<IntakeTickOutcome> {
    if (stopped) {
      return Promise.resolve(emptyOutcome("stopped", "stopped"));
    }

    const expectedGen = generation;

    // Single-flight: if a pass or recovery is already running, set dirty bit and coalesce.
    if (inFlight !== null || recovering !== null) {
      dirty = true;
      return new Promise<IntakeTickOutcome>((resolve) => {
        queuedDirtyResolvers.push(resolve);
      });
    }

    // Immediate execution (e.g. timer fired or debounceMs === 0).
    if (options?.immediate || debounceMs === 0) {
      clearDebounceTimer();
      return startRun(expectedGen);
    }

    // Bounded debounce: coalesce bursts, but never delay beyond maxDebounceMs from first wake.
    const now = nowMs();
    if (debounceFirstWakeMs === null) {
      debounceFirstWakeMs = now;
    }
    const elapsed = Math.max(0, now - debounceFirstWakeMs);
    const remainingCap = Math.max(0, maxDebounceMs - elapsed);
    const waitMs = Math.min(debounceMs, remainingCap);

    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    return new Promise<IntakeTickOutcome>((resolve) => {
      pendingWakeResolvers.push(resolve);
      if (waitMs === 0) {
        clearDebounceTimer();
        void startRun(expectedGen);
        return;
      }
      const timer = setTimeout(() => {
        if (debounceTimer === timer) {
          debounceTimer = null;
          debounceFirstWakeMs = null;
        }
        if (stopped || expectedGen !== generation) {
          const resolvers = pendingWakeResolvers;
          pendingWakeResolvers = [];
          const stoppedOut = emptyOutcome("stopped", "stopped");
          for (const r of resolvers) r(stoppedOut);
          return;
        }
        void startRun(expectedGen);
      }, waitMs);
      timer.unref?.();
      debounceTimer = timer;
    });
  }

  async function stop(): Promise<void> {
    if (stopped) {
      if (inFlight) await inFlight;
      return;
    }
    stopped = true;
    generation += 1;
    dirty = false;
    clearDebounceTimer();

    if (activeAbort && !activeAbort.signal.aborted) {
      activeAbort.abort(new Error("Intake tick stopped"));
    }

    await safeCancelOneShot();

    const stoppedOutcome = emptyOutcome("stopped", "stopped");
    const waiting = [...pendingWakeResolvers, ...queuedDirtyResolvers];
    pendingWakeResolvers = [];
    queuedDirtyResolvers = [];
    for (const resolve of waiting) {
      resolve(stoppedOutcome);
    }

    if (inFlight) {
      await inFlight;
    }
    if (recovering) {
      await recovering;
    }
  }

  async function recover(options?: { readonly scheduleWake?: boolean }): Promise<IntakeRecoverOutcome> {
    if (stopped) {
      return {
        status: "stopped",
        reconciled: 0,
        stillInFlight: [],
        uncertain: [],
        released: [],
      };
    }

    clearDebounceTimer();
    await safeCancelOneShot();

    // Wait for any in-flight tick or prior recovery to finish before reconciling durable claims.
    if (inFlight) {
      await inFlight;
    }
    if (recovering) {
      await recovering;
    }
    if (stopped) {
      return {
        status: "stopped",
        reconciled: 0,
        stillInFlight: [],
        uncertain: [],
        released: [],
      };
    }

    const controller = new AbortController();
    activeAbort = controller;
    let reconciled = 0;
    let stillInFlight: readonly string[] = [];
    let uncertain: readonly string[] = [];
    let released: readonly string[] = [];

    const recoveryTask = (async () => {
      try {
        if (deps.reconcileClaims) {
          const res = await deps.reconcileClaims(deps.hostId, controller.signal);
          reconciled = res.reconciled;
          stillInFlight = res.stillInFlight;
          uncertain = res.uncertain;
          released = res.released;
          for (const id of res.released) {
            blockedIntents.delete(id);
          }
          for (const id of res.stillInFlight) {
            blockedIntents.add(id);
          }
          for (const id of res.uncertain) {
            blockedIntents.add(id);
          }
        }
      } finally {
        if (activeAbort === controller) {
          activeAbort = null;
        }
        recovering = null;
      }
    })();

    recovering = recoveryTask;
    await recoveryTask;

    if (stopped) {
      return {
        status: "stopped",
        reconciled,
        stillInFlight,
        uncertain,
        released,
      };
    }

    const shouldWake = options?.scheduleWake !== false || dirty;
    if (dirty) {
      dirty = false;
      const waiting = queuedDirtyResolvers;
      queuedDirtyResolvers = [];
      pendingWakeResolvers.push(...waiting);
    }

    const wakeOutcome = shouldWake ? await wake("recover", { immediate: true }) : undefined;

    return {
      status: "recovered",
      reconciled,
      stillInFlight,
      uncertain,
      released,
      wakeOutcome,
    };
  }

  return {
    wake,
    stop,
    recover,
  };
}
