import { execFileSync } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathsOverlap } from "../engine/wave-selector";

const HEX40_RE = /^[0-9a-f]{40}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const ZERO_SHA = "0".repeat(40);
const TRAIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRAIN_REF_PREFIX = "refs/heads/train/";
const VALID_REF_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/g;

export const DEFAULT_GIT_TIMEOUT_MS = 15_000;

export interface GitCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface GitRunnerOptions {
  timeoutMs?: number;
}

export type GitRunner = (repo: string, args: readonly string[], options?: GitRunnerOptions) => GitCommandResult;

export interface AttestationFsApi {
  readFileSync(path: string, encoding: BufferEncoding): string;
}

export interface TrainLotInput {
  id: string;
  taskKey: string;
  baseSha: string;
  headSha: string;
  bundleDigest: string;
  ownedPaths: readonly string[];
}

export interface IncludedTrainLot extends TrainLotInput {
  mergeCommitSha: string;
  changedPaths: string[];
}

export type TrainConflictKind = "conflict-with-main" | "conflict-with-batch-sibling";

export interface TrainLotConflict {
  lot: TrainLotInput;
  kind: TrainConflictKind;
  conflictedPaths: string[];
  stderr: string;
}

export interface ComposeTrainParams {
  repo: string;
  baseSha: string;
  lots: readonly TrainLotInput[];
  trainId: string;
  gitRunner?: GitRunner;
}

export interface ComposeTrainResult {
  compositeSha: string;
  compositeTree: string;
  includedLots: IncludedTrainLot[];
  deferredConflicts: TrainLotConflict[];
  mainConflicts: TrainLotConflict[];
}

export interface UpdateTrainBranchRefParams {
  repo: string;
  trainRef: string;
  expectedOldSha: string | null;
  newSha: string;
  gitRunner?: GitRunner;
}

export interface UpdateTrainBranchRefResult {
  updated: boolean;
  trainRef: string;
  oldSha: string | null;
  newSha: string;
  reason: string | null;
  stderr: string;
}

export interface LotAttestationProof {
  integritySha256?: string;
  expectedIntegritySha256?: string;
  hmacSha256?: string;
  passedCount?: number;
  exitCode?: number;
  filePath?: string;
  payload?: string | Buffer;
}

export interface AttestationTrustAnchor {
  expectedIntegritySha256?: string;
  hmacKey?: string | Buffer;
  manifestPayload?: string | Buffer;
}

export interface AttestedLotInput {
  id?: string;
  taskKey?: string;
  manifestDigest: string;
  compositeTree: string;
  passedCount?: number;
  c1Count: number;
  securityActive: readonly string[];
  ownedPaths: readonly string[];
  pesado?: LotAttestationProof;
  attestation?: LotAttestationProof;
}

export interface ExistingLotScope {
  id?: string;
  taskKey?: string;
  ownedPaths: readonly string[];
}

export interface VerifyLotAttestationParams {
  lot: AttestedLotInput;
  existingLots: readonly ExistingLotScope[];
  trustAnchor?: AttestationTrustAnchor;
  fsApi?: AttestationFsApi;
}

export interface VerifyLotAttestationResult {
  trusted: boolean;
  canSkipIntermediateSuite: boolean;
  reasons: string[];
}

export interface SyncLocalCheckoutParams {
  repo: string;
  targetBranch: string;
  remote?: string;
  gitRunner?: GitRunner;
}

export interface SyncLocalCheckoutResult {
  status: "synced" | "already-up-to-date" | "skipped";
  reason: "wrong-branch" | "dirty" | "diverged" | "fetch-failed" | null;
  headBefore: string | null;
  headAfter: string | null;
  originSha: string | null;
}

export class OwnedPathsViolationError extends Error {
  readonly lotId: string;
  readonly taskKey: string;
  readonly outsidePaths: string[];
  readonly ownedPaths: readonly string[];

  constructor(lotId: string, taskKey: string, outsidePaths: string[], ownedPaths: readonly string[]) {
    super(
      `Lot ${lotId} (${taskKey}) modified paths outside ownedPaths: ${outsidePaths.join(", ")}`,
    );
    this.name = "OwnedPathsViolationError";
    this.lotId = lotId;
    this.taskKey = taskKey;
    this.outsidePaths = outsidePaths;
    this.ownedPaths = ownedPaths;
  }
}

export class InvalidLotBaseError extends Error {
  readonly lotId: string;
  readonly taskKey: string;
  readonly lotBaseSha: string;
  readonly trainBaseSha: string;

  constructor(lotId: string, taskKey: string, lotBaseSha: string, trainBaseSha: string) {
    super(
      `Lot ${lotId} (${taskKey}) baseSha ${lotBaseSha} is not an ancestor of train baseSha ${trainBaseSha}`,
    );
    this.name = "InvalidLotBaseError";
    this.lotId = lotId;
    this.taskKey = taskKey;
    this.lotBaseSha = lotBaseSha;
    this.trainBaseSha = trainBaseSha;
  }
}

export function defaultGitRunner(repo: string, args: readonly string[], options?: GitRunnerOptions): GitCommandResult {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  try {
    const stdout = execFileSync("git", ["--no-replace-objects", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as { status?: unknown; stdout?: unknown; stderr?: unknown; code?: unknown; killed?: unknown; message?: string };
    const timedOut = err.code === "ETIMEDOUT" || (err.killed === true && typeof err.status !== "number");
    const stderrText =
      typeof err.stderr === "string"
        ? err.stderr
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString("utf8")
          : err.message ?? "git command failed";
    return {
      status: typeof err.status === "number" ? err.status : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString("utf8") : "",
      stderr: timedOut ? `git command timed out after ${timeoutMs}ms${stderrText ? `: ${stderrText}` : ""}` : stderrText,
    };
  }
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function assertHex40(value: unknown, label: string): string {
  if (typeof value !== "string" || !HEX40_RE.test(value)) {
    throw new Error(`${label} must be a 40-character hexadecimal SHA`);
  }
  return value.toLowerCase();
}

function assertTrainId(trainId: unknown): string {
  if (typeof trainId !== "string" || !TRAIN_ID_RE.test(trainId) || trainId.includes("..")) {
    throw new Error(`Invalid trainId: ${JSON.stringify(trainId)}`);
  }
  return trainId;
}

function assertTrainRef(trainRef: unknown): string {
  if (
    typeof trainRef !== "string" ||
    !trainRef.startsWith(TRAIN_REF_PREFIX) ||
    trainRef.includes("..") ||
    trainRef.includes("@{") ||
    trainRef.includes("//") ||
    trainRef.endsWith("/") ||
    trainRef.endsWith(".lock")
  ) {
    throw new Error(`trainRef must stay strictly under ${TRAIN_REF_PREFIX}: ${JSON.stringify(trainRef)}`);
  }
  const suffix = trainRef.slice(TRAIN_REF_PREFIX.length);
  const segments = suffix.split("/");
  if (segments.length === 0 || segments.some((seg) => !VALID_REF_SEGMENT_RE.test(seg))) {
    throw new Error(`Invalid trainRef segments: ${JSON.stringify(trainRef)}`);
  }
  return trainRef;
}

function assertBranchName(branch: unknown): string {
  if (
    typeof branch !== "string" ||
    branch.length === 0 ||
    branch.length > 200 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.startsWith("refs/") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    /[\s\\~^:?*[\]\0]/.test(branch)
  ) {
    throw new Error(`Invalid targetBranch: ${JSON.stringify(branch)}`);
  }
  return branch;
}

function assertRemoteName(remote: unknown): string {
  if (typeof remote !== "string" || !REMOTE_NAME_RE.test(remote) || remote.includes("..")) {
    throw new Error(`Invalid remote name: ${JSON.stringify(remote)}`);
  }
  return remote;
}

function sanitizeCommitToken(value: string, maxLen = 160): string {
  const cleaned = value
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/\$\(/g, " ")
    .replace(/[;|&`$><\r\n\0]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function buildTrainMergeCommitMessage(
  trainId: string,
  taskKey: string,
  bundleDigest?: string | null,
): string {
  return `release-train(${sanitizeCommitToken(trainId, 80)}): merge ${sanitizeCommitToken(taskKey, 120)} (${sanitizeCommitToken(bundleDigest || "no-digest", 120)})`;
}

function normalizeRelPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) {
    return null;
  }
  const stripped = trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
  if (stripped === "" || stripped === ".") return ".";
  const parts = stripped.split("/");
  if (parts.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return parts.join("/");
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern: string): RegExp | null {
  if (pattern.length > 256) return null;
  const wildcardCount = (pattern.match(/\*/g) ?? []).length;
  if (wildcardCount > 8) return null;

  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.+/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    regex += escapeRegexLiteral(ch);
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

function matchesOwnedPattern(filePath: string, rawPattern: string): boolean {
  const pattern = normalizeRelPath(rawPattern);
  if (!pattern) return false;
  if (pattern === ".") return true;

  if (!/[*?]/.test(pattern)) {
    return filePath === pattern || filePath.startsWith(`${pattern}/`);
  }

  const compiled = globToRegex(pattern);
  if (!compiled) return false;
  return compiled.test(filePath);
}

function isPathWithinOwnedPaths(rawFilePath: string, ownedPaths: readonly string[]): boolean {
  const filePath = normalizeRelPath(rawFilePath);
  if (!filePath || filePath === ".") return false;
  return ownedPaths.some((pattern) => matchesOwnedPattern(filePath, pattern));
}

function parseMergeTreeOutput(stdout: string): { treeSha: string | null; conflictedPaths: string[] } {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return { treeSha: null, conflictedPaths: [] };
  const first = lines[0];
  if (HEX40_RE.test(first)) {
    return {
      treeSha: first.toLowerCase(),
      conflictedPaths: lines.slice(1),
    };
  }
  return { treeSha: null, conflictedPaths: lines };
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const normA = Buffer.from(a.toLowerCase(), "utf8");
  const normB = Buffer.from(b.toLowerCase(), "utf8");
  if (normA.length !== normB.length) return false;
  return timingSafeEqual(normA, normB);
}

export function composeTrainInObjectStore(params: ComposeTrainParams): ComposeTrainResult {
  const repo = assertNonEmptyString(params.repo, "repo");
  const baseSha = assertHex40(params.baseSha, "baseSha");
  const trainId = assertTrainId(params.trainId);
  const runGit = params.gitRunner ?? defaultGitRunner;

  const baseCommitCheck = runGit(repo, ["rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`]);
  if (baseCommitCheck.status !== 0 || !HEX40_RE.test(baseCommitCheck.stdout.trim())) {
    throw new Error(`baseSha ${baseSha} is not a valid commit in ${repo}`);
  }

  const baseTreeRes = runGit(repo, ["rev-parse", "--verify", "--quiet", `${baseSha}^{tree}`]);
  if (baseTreeRes.status !== 0 || !HEX40_RE.test(baseTreeRes.stdout.trim())) {
    throw new Error(`Unable to resolve tree for baseSha ${baseSha}`);
  }

  let currentCommit = baseSha;
  let currentTree = baseTreeRes.stdout.trim().toLowerCase();
  const includedLots: IncludedTrainLot[] = [];
  const deferredConflicts: TrainLotConflict[] = [];
  const mainConflicts: TrainLotConflict[] = [];

  for (const lot of params.lots) {
    const lotId = assertNonEmptyString(lot.id, "lot.id");
    const taskKey = assertNonEmptyString(lot.taskKey, "lot.taskKey");
    const lotBaseSha = assertHex40(lot.baseSha, `lot(${lotId}).baseSha`);
    const lotHeadSha = assertHex40(lot.headSha, `lot(${lotId}).headSha`);
    if (!Array.isArray(lot.ownedPaths) || lot.ownedPaths.length === 0) {
      throw new OwnedPathsViolationError(lotId, taskKey, ["<empty-owned-paths>"], []);
    }
    for (const owned of lot.ownedPaths) {
      if (!normalizeRelPath(owned)) {
        throw new Error(`Lot ${lotId} (${taskKey}) has invalid ownedPath: ${JSON.stringify(owned)}`);
      }
    }

    // 1. Validate lot.baseSha is an ancestor of train baseSha
    const ancestorRes = runGit(repo, ["merge-base", "--is-ancestor", lotBaseSha, baseSha]);
    if (ancestorRes.status !== 0) {
      throw new InvalidLotBaseError(lotId, taskKey, lotBaseSha, baseSha);
    }

    // 2. Dry-compose in object store against current composite C_{i-1}
    const mergeRes = runGit(repo, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      "--name-only",
      currentCommit,
      lotHeadSha,
    ]);

    if (mergeRes.status !== 0) {
      if (mergeRes.status !== 1) {
        throw new Error(
          `git merge-tree failed unexpectedly for lot ${lotId} (exit ${mergeRes.status}): ${mergeRes.stderr.trim()}`,
        );
      }

      const { conflictedPaths } = parseMergeTreeOutput(mergeRes.stdout);

      // Distinguish conflict-with-main vs conflict-with-batch-sibling
      const vsMainRes = runGit(repo, [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        baseSha,
        lotHeadSha,
      ]);

      if (vsMainRes.status === 1) {
        mainConflicts.push({
          lot,
          kind: "conflict-with-main",
          conflictedPaths,
          stderr: mergeRes.stderr.trim(),
        });
      } else if (vsMainRes.status === 0) {
        deferredConflicts.push({
          lot,
          kind: "conflict-with-batch-sibling",
          conflictedPaths,
          stderr: mergeRes.stderr.trim(),
        });
      } else {
        throw new Error(
          `git merge-tree against baseSha failed unexpectedly for lot ${lotId} (exit ${vsMainRes.status}): ${vsMainRes.stderr.trim()}`,
        );
      }
      continue;
    }

    const { treeSha } = parseMergeTreeOutput(mergeRes.stdout);
    if (!treeSha) {
      throw new Error(`git merge-tree succeeded for lot ${lotId} without returning a valid tree SHA`);
    }

    // 3. Create genuine --no-ff merge commit in object store (HEAD & main untouched)
    const message = buildTrainMergeCommitMessage(trainId, taskKey, lot.bundleDigest);
    const commitRes = runGit(repo, [
      "commit-tree",
      treeSha,
      "-p",
      currentCommit,
      "-p",
      lotHeadSha,
      "-m",
      message,
    ]);
    if (commitRes.status !== 0 || !HEX40_RE.test(commitRes.stdout.trim())) {
      throw new Error(
        `git commit-tree failed for lot ${lotId} (exit ${commitRes.status}): ${commitRes.stderr.trim()}`,
      );
    }
    const mergeCommitSha = commitRes.stdout.trim().toLowerCase();

    // 4. Fail-closed ownedPaths containment check on actual diff C_{i-1}..C_i
    const diffRes = runGit(repo, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      currentCommit,
      mergeCommitSha,
    ]);
    if (diffRes.status !== 0) {
      throw new Error(`git diff failed for lot ${lotId}: ${diffRes.stderr.trim()}`);
    }
    const changedPaths = diffRes.stdout.split("\0").filter((entry) => entry.length > 0);
    const outsidePaths = changedPaths.filter((filePath) => !isPathWithinOwnedPaths(filePath, lot.ownedPaths));
    if (outsidePaths.length > 0) {
      throw new OwnedPathsViolationError(lotId, taskKey, outsidePaths, lot.ownedPaths);
    }

    // 5. Confirm lotHeadSha is an ancestor of C_i
    const lineageRes = runGit(repo, ["merge-base", "--is-ancestor", lotHeadSha, mergeCommitSha]);
    if (lineageRes.status !== 0) {
      throw new Error(`Lineage verification failed: ${lotHeadSha} is not an ancestor of ${mergeCommitSha}`);
    }

    currentCommit = mergeCommitSha;
    currentTree = treeSha;
    includedLots.push({
      ...lot,
      baseSha: lotBaseSha,
      headSha: lotHeadSha,
      mergeCommitSha,
      changedPaths,
    });
  }

  return {
    compositeSha: currentCommit,
    compositeTree: currentTree,
    includedLots,
    deferredConflicts,
    mainConflicts,
  };
}

export function updateTrainBranchRef(params: UpdateTrainBranchRefParams): UpdateTrainBranchRefResult {
  const repo = assertNonEmptyString(params.repo, "repo");
  const trainRef = assertTrainRef(params.trainRef);
  const newSha = assertHex40(params.newSha, "newSha");
  const runGit = params.gitRunner ?? defaultGitRunner;

  let oldShaArg: string;
  let normalizedOldSha: string | null;
  if (params.expectedOldSha === null || params.expectedOldSha === "" || params.expectedOldSha === ZERO_SHA) {
    oldShaArg = ZERO_SHA;
    normalizedOldSha = null;
  } else {
    normalizedOldSha = assertHex40(params.expectedOldSha, "expectedOldSha");
    oldShaArg = normalizedOldSha;
  }

  const commitCheck = runGit(repo, ["rev-parse", "--verify", "--quiet", `${newSha}^{commit}`]);
  if (commitCheck.status !== 0) {
    throw new Error(`newSha ${newSha} is not a valid commit in ${repo}`);
  }

  const updateRes = runGit(repo, ["update-ref", trainRef, newSha, oldShaArg]);
  if (updateRes.status !== 0) {
    return {
      updated: false,
      trainRef,
      oldSha: normalizedOldSha,
      newSha,
      reason: "cas-mismatch",
      stderr: updateRes.stderr.trim(),
    };
  }

  return {
    updated: true,
    trainRef,
    oldSha: normalizedOldSha,
    newSha,
    reason: null,
    stderr: "",
  };
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = canonicalizeJsonValue(entry);
      }
    }
    return out;
  }
  return value;
}

export function computeAttestationContentDigest(content: Record<string, unknown> | string | Buffer): string {
  if (typeof content === "string" || Buffer.isBuffer(content)) {
    return createHash("sha256").update(content).digest("hex");
  }
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(content)) {
    if (key === "integritySha256" || key === "hmacSha256" || key === "signature") continue;
    stripped[key] = value;
  }
  const canonical = JSON.stringify(canonicalizeJsonValue(stripped));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function computeAttestationHmac(contentDigest: string, hmacKey: string | Buffer): string {
  return createHmac("sha256", hmacKey).update(contentDigest.toLowerCase(), "utf8").digest("hex");
}

function validateProof(
  proof: LotAttestationProof,
  lot: AttestedLotInput,
  trustAnchor: AttestationTrustAnchor | undefined,
  reasons: string[],
  fsApi: AttestationFsApi,
): Record<string, unknown> | null {
  if (proof.integritySha256 !== undefined) {
    if (typeof proof.integritySha256 !== "string" || !HEX64_RE.test(proof.integritySha256)) {
      reasons.push("invalid-attestation-integrity-sha256");
    }
  }

  if (proof.exitCode !== undefined && proof.exitCode !== 0) {
    reasons.push("attestation-exit-code-nonzero");
  }

  let fileBytes: Buffer | null = null;
  if (proof.filePath !== undefined) {
    try {
      const rawFile = fsApi.readFileSync(proof.filePath, "utf8");
      fileBytes = Buffer.from(rawFile, "utf8");
    } catch {
      reasons.push("attestation-file-unreadable");
      return null;
    }
  }

  let payloadBytes: Buffer | null = null;
  if (proof.payload !== undefined) {
    payloadBytes = Buffer.isBuffer(proof.payload) ? proof.payload : Buffer.from(proof.payload, "utf8");
  }

  if (fileBytes !== null && payloadBytes !== null && !fileBytes.equals(payloadBytes)) {
    reasons.push("attestation-payload-file-mismatch");
  }

  const rawBytes = fileBytes ?? payloadBytes;
  if (rawBytes === null) {
    reasons.push("missing-attestation-content");
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawBytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      reasons.push("attestation-content-invalid-json");
      return null;
    }
    parsed = value as Record<string, unknown>;
  } catch {
    reasons.push("attestation-content-invalid-json");
    return null;
  }

  // Always recompute content digest from actual content (never trust embedded integritySha256 blindly)
  let effectiveContentDigest: string;
  if (parsed.integritySha256 !== undefined) {
    const canonicalDigest = computeAttestationContentDigest(parsed);
    effectiveContentDigest = canonicalDigest;
    if (typeof parsed.integritySha256 !== "string" || !HEX64_RE.test(parsed.integritySha256)) {
      reasons.push("attestation-file-integrity-invalid");
    } else if (!timingSafeHexEqual(parsed.integritySha256, canonicalDigest)) {
      reasons.push("attestation-content-digest-mismatch");
    }
  } else {
    effectiveContentDigest = createHash("sha256").update(rawBytes).digest("hex");
  }

  if (typeof proof.integritySha256 === "string" && HEX64_RE.test(proof.integritySha256)) {
    if (!timingSafeHexEqual(effectiveContentDigest, proof.integritySha256)) {
      reasons.push(
        proof.payload !== undefined && proof.filePath === undefined
          ? "attestation-payload-digest-mismatch"
          : "attestation-content-digest-mismatch",
      );
    }
  }

  // Validate execution outcome inside the verified content
  if (parsed.exitCode === undefined) {
    reasons.push("missing-attestation-exit-code");
  } else if (parsed.exitCode !== 0) {
    reasons.push("attestation-file-exit-code-nonzero");
  }

  if (
    typeof parsed.passedCount !== "number" ||
    !Number.isInteger(parsed.passedCount) ||
    parsed.passedCount < 1
  ) {
    reasons.push("attestation-file-passed-count-invalid");
  } else {
    if (lot.passedCount !== undefined && lot.passedCount !== parsed.passedCount) {
      reasons.push("attestation-passed-count-mismatch");
    }
    if (proof.passedCount !== undefined && proof.passedCount !== parsed.passedCount) {
      reasons.push("attestation-passed-count-mismatch");
    }
  }

  // Validate trust anchor(s): at least one verifiable trust anchor is required (fail-closed)
  let anchorsChecked = 0;
  let manifestBindsAttestation = false;

  const anchorExpectedDigest = trustAnchor?.expectedIntegritySha256;
  const proofExpectedDigest = proof.expectedIntegritySha256;
  if (anchorExpectedDigest !== undefined && proofExpectedDigest !== undefined) {
    if (
      typeof anchorExpectedDigest !== "string" ||
      typeof proofExpectedDigest !== "string" ||
      !HEX64_RE.test(anchorExpectedDigest) ||
      !HEX64_RE.test(proofExpectedDigest) ||
      !timingSafeHexEqual(anchorExpectedDigest, proofExpectedDigest)
    ) {
      reasons.push("attestation-trust-anchor-conflict");
    }
  }

  // Only an independently supplied anchor counts as trust. A digest declared inside the proof
  // is checked for consistency but never counts as an anchor (the proof must not vouch for itself).
  if (anchorExpectedDigest !== undefined) {
    anchorsChecked += 1;
    if (
      typeof anchorExpectedDigest !== "string" ||
      !HEX64_RE.test(anchorExpectedDigest) ||
      !timingSafeHexEqual(effectiveContentDigest, anchorExpectedDigest)
    ) {
      reasons.push("attestation-trust-anchor-digest-mismatch");
    }
  }
  if (
    proofExpectedDigest !== undefined &&
    (typeof proofExpectedDigest !== "string" ||
      !HEX64_RE.test(proofExpectedDigest) ||
      !timingSafeHexEqual(effectiveContentDigest, proofExpectedDigest))
  ) {
    reasons.push("attestation-trust-anchor-digest-mismatch");
  }

  if (trustAnchor?.hmacKey !== undefined) {
    anchorsChecked += 1;
    const key = trustAnchor.hmacKey;
    const keyEmpty =
      (typeof key === "string" && key.length === 0) ||
      (Buffer.isBuffer(key) && key.length === 0);
    if (keyEmpty) {
      reasons.push("invalid-trust-anchor-hmac-key");
    } else {
      const proofHmac = typeof proof.hmacSha256 === "string" ? proof.hmacSha256 : null;
      const contentHmac = typeof parsed.hmacSha256 === "string" ? parsed.hmacSha256 : null;
      if (proofHmac && contentHmac && !timingSafeHexEqual(proofHmac, contentHmac)) {
        reasons.push("attestation-hmac-mismatch");
      }
      const providedHmac = proofHmac ?? contentHmac;
      if (!providedHmac || !HEX64_RE.test(providedHmac)) {
        reasons.push("missing-attestation-hmac");
      } else {
        const expectedHmac = computeAttestationHmac(effectiveContentDigest, key);
        if (!timingSafeHexEqual(providedHmac, expectedHmac)) {
          reasons.push("attestation-hmac-mismatch");
        }
      }
    }
  }

  if (trustAnchor?.manifestPayload !== undefined) {
    anchorsChecked += 1;
    const computedManifestDigest = createHash("sha256").update(trustAnchor.manifestPayload).digest("hex");
    let manifestDigestValid = false;
    if (typeof lot.manifestDigest === "string" && HEX64_RE.test(lot.manifestDigest)) {
      if (timingSafeHexEqual(computedManifestDigest, lot.manifestDigest)) {
        manifestDigestValid = true;
      } else {
        reasons.push("manifest-payload-digest-mismatch");
      }
    }

    const manifestRaw = Buffer.isBuffer(trustAnchor.manifestPayload)
      ? trustAnchor.manifestPayload.toString("utf8")
      : trustAnchor.manifestPayload;
    let manifestObj: Record<string, unknown> | null = null;
    try {
      const parsedManifest = JSON.parse(manifestRaw);
      if (parsedManifest && typeof parsedManifest === "object" && !Array.isArray(parsedManifest)) {
        manifestObj = parsedManifest as Record<string, unknown>;
      }
    } catch {
      manifestObj = null;
    }

    if (!manifestObj) {
      reasons.push("manifest-payload-invalid-json");
    } else {
      const manifestAttestationDigest =
        typeof manifestObj.attestationIntegritySha256 === "string"
          ? manifestObj.attestationIntegritySha256
          : typeof manifestObj.integritySha256 === "string"
            ? manifestObj.integritySha256
            : null;
      let digestBound = false;
      if (
        !manifestAttestationDigest ||
        !HEX64_RE.test(manifestAttestationDigest) ||
        !timingSafeHexEqual(manifestAttestationDigest, effectiveContentDigest)
      ) {
        reasons.push("manifest-attestation-digest-mismatch");
      } else {
        digestBound = true;
      }

      if (
        typeof manifestObj.compositeTree !== "string" ||
        !HEX40_RE.test(manifestObj.compositeTree) ||
        !HEX40_RE.test(lot.compositeTree) ||
        !timingSafeHexEqual(manifestObj.compositeTree, lot.compositeTree)
      ) {
        reasons.push("manifest-tree-mismatch");
      }

      const manifestLotId =
        typeof manifestObj.lotId === "string"
          ? manifestObj.lotId
          : typeof manifestObj.id === "string"
            ? manifestObj.id
            : null;
      if (typeof lot.id === "string" && lot.id.trim() !== "" && manifestLotId !== lot.id) {
        reasons.push("manifest-lot-mismatch");
      }
      if (
        typeof lot.taskKey === "string" &&
        lot.taskKey.trim() !== "" &&
        manifestObj.taskKey !== lot.taskKey
      ) {
        reasons.push("manifest-lot-mismatch");
      }

      if (manifestDigestValid && digestBound) {
        manifestBindsAttestation = true;
      }
    }
  }

  if (anchorsChecked === 0) {
    reasons.push("missing-trust-anchor");
  }

  // Verify cryptographic binding to manifest, tree, and lot identity
  if (parsed.manifestDigest !== undefined) {
    if (typeof parsed.manifestDigest !== "string" || !HEX64_RE.test(parsed.manifestDigest)) {
      reasons.push("missing-attestation-manifest-binding");
    } else if (
      typeof lot.manifestDigest === "string" &&
      HEX64_RE.test(lot.manifestDigest) &&
      !timingSafeHexEqual(parsed.manifestDigest, lot.manifestDigest)
    ) {
      reasons.push("attestation-manifest-binding-mismatch");
    }
  } else if (!manifestBindsAttestation) {
    reasons.push("missing-attestation-manifest-binding");
  }

  if (typeof parsed.compositeTree !== "string" || !HEX40_RE.test(parsed.compositeTree)) {
    reasons.push("missing-attestation-tree-binding");
  } else if (
    typeof lot.compositeTree === "string" &&
    HEX40_RE.test(lot.compositeTree) &&
    !timingSafeHexEqual(parsed.compositeTree, lot.compositeTree)
  ) {
    reasons.push("attestation-tree-binding-mismatch");
  }

  const proofLotId =
    typeof parsed.lotId === "string"
      ? parsed.lotId
      : typeof parsed.id === "string"
        ? parsed.id
        : null;
  const proofTaskKey = typeof parsed.taskKey === "string" ? parsed.taskKey : null;

  if (typeof lot.id === "string" && lot.id.trim() !== "") {
    if (proofLotId !== lot.id) {
      reasons.push("attestation-lot-id-binding-mismatch");
    }
  }
  if (typeof lot.taskKey === "string" && lot.taskKey.trim() !== "") {
    if (proofTaskKey !== lot.taskKey) {
      reasons.push("attestation-task-key-binding-mismatch");
    }
  }

  return parsed;
}

export function verifyLotAttestationChain(params: VerifyLotAttestationParams): VerifyLotAttestationResult {
  const { lot, existingLots, trustAnchor } = params;
  const fsApi: AttestationFsApi = params.fsApi ?? { readFileSync };
  const reasons: string[] = [];

  if (typeof lot.manifestDigest !== "string" || !HEX64_RE.test(lot.manifestDigest)) {
    reasons.push("invalid-manifest-digest");
  }

  if (typeof lot.compositeTree !== "string" || !HEX40_RE.test(lot.compositeTree)) {
    reasons.push("invalid-composite-tree");
  }

  const hasLotId = typeof lot.id === "string" && lot.id.trim() !== "";
  const hasTaskKey = typeof lot.taskKey === "string" && lot.taskKey.trim() !== "";
  if (!hasLotId && !hasTaskKey) {
    reasons.push("missing-lot-identity");
  }

  const proof = lot.pesado ?? lot.attestation;
  if (lot.pesado && lot.attestation) {
    if (
      lot.pesado.integritySha256 &&
      lot.attestation.integritySha256 &&
      (!HEX64_RE.test(lot.pesado.integritySha256) ||
        !HEX64_RE.test(lot.attestation.integritySha256) ||
        !timingSafeHexEqual(lot.pesado.integritySha256, lot.attestation.integritySha256))
    ) {
      reasons.push("conflicting-attestation-digests");
    }
    if (lot.attestation.exitCode !== undefined && lot.attestation.exitCode !== 0) {
      reasons.push("attestation-exit-code-nonzero");
    }
    if (
      lot.pesado.expectedIntegritySha256 &&
      lot.attestation.expectedIntegritySha256 &&
      (!HEX64_RE.test(lot.pesado.expectedIntegritySha256) ||
        !HEX64_RE.test(lot.attestation.expectedIntegritySha256) ||
        !timingSafeHexEqual(lot.pesado.expectedIntegritySha256, lot.attestation.expectedIntegritySha256))
    ) {
      reasons.push("attestation-trust-anchor-conflict");
    }
  }

  let verifiedContent: Record<string, unknown> | null = null;
  if (!proof) {
    reasons.push("missing-attestation-proof");
  } else {
    verifiedContent = validateProof(proof, lot, trustAnchor, reasons, fsApi);
  }

  const verifiedPassedCount =
    verifiedContent && typeof verifiedContent.passedCount === "number"
      ? verifiedContent.passedCount
      : undefined;
  const passedCount = lot.passedCount ?? proof?.passedCount ?? verifiedPassedCount;
  if (typeof passedCount !== "number" || !Number.isInteger(passedCount) || passedCount < 1) {
    reasons.push("insufficient-passed-count");
  }

  if (lot.c1Count !== 0) {
    reasons.push("nonzero-c1-count");
  }

  if (!Array.isArray(lot.securityActive) || lot.securityActive.length > 0) {
    reasons.push("security-active-present");
  }

  if (!Array.isArray(lot.ownedPaths) || lot.ownedPaths.length === 0) {
    reasons.push("empty-owned-paths");
  } else {
    const normalizedLotPaths: string[] = [];
    for (const rawPath of lot.ownedPaths) {
      const norm = normalizeRelPath(rawPath);
      if (!norm) {
        reasons.push(`invalid-owned-path:${String(rawPath)}`);
      } else {
        normalizedLotPaths.push(norm);
      }
    }

    for (const existing of existingLots) {
      const label = existing.id || existing.taskKey || "existing";
      for (const rawOther of existing.ownedPaths) {
        const normOther = normalizeRelPath(rawOther);
        if (!normOther) {
          reasons.push(`invalid-existing-owned-path:${label}:${String(rawOther)}`);
          continue;
        }
        for (const normLot of normalizedLotPaths) {
          if (pathsOverlap(normLot, normOther)) {
            reasons.push(`owned-paths-overlap:${label}:${normLot}:${normOther}`);
          }
        }
      }
    }
  }

  const trusted = reasons.length === 0;
  return {
    trusted,
    canSkipIntermediateSuite: trusted,
    reasons,
  };
}

export function syncLocalCheckoutFfOnly(params: SyncLocalCheckoutParams): SyncLocalCheckoutResult {
  const repo = assertNonEmptyString(params.repo, "repo");
  const targetBranch = assertBranchName(params.targetBranch);
  const remote = assertRemoteName(params.remote ?? "origin");
  const runGit = params.gitRunner ?? defaultGitRunner;

  const headRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const headBefore =
    headRes.status === 0 && HEX40_RE.test(headRes.stdout.trim())
      ? headRes.stdout.trim().toLowerCase()
      : null;

  const symRefRes = runGit(repo, ["symbolic-ref", "-q", "HEAD"]);
  const expectedRef = `refs/heads/${targetBranch}`;
  if (symRefRes.status !== 0 || symRefRes.stdout.trim() !== expectedRef) {
    return {
      status: "skipped",
      reason: "wrong-branch",
      headBefore,
      headAfter: headBefore,
      originSha: null,
    };
  }

  const statusRes = runGit(repo, ["status", "--porcelain"]);
  if (statusRes.status !== 0 || statusRes.stdout.trim() !== "") {
    return {
      status: "skipped",
      reason: "dirty",
      headBefore,
      headAfter: headBefore,
      originSha: null,
    };
  }

  const fetchRes = runGit(repo, ["fetch", remote, targetBranch]);
  if (fetchRes.status !== 0) {
    return {
      status: "skipped",
      reason: "fetch-failed",
      headBefore,
      headAfter: headBefore,
      originSha: null,
    };
  }

  const remoteRef = `refs/remotes/${remote}/${targetBranch}`;
  let originRes = runGit(repo, ["rev-parse", "--verify", "--quiet", remoteRef]);
  let mergeTarget = `${remote}/${targetBranch}`;
  if (originRes.status !== 0 || !HEX40_RE.test(originRes.stdout.trim())) {
    originRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD"]);
    mergeTarget = "FETCH_HEAD";
  }

  if (originRes.status !== 0 || !HEX40_RE.test(originRes.stdout.trim())) {
    return {
      status: "skipped",
      reason: "fetch-failed",
      headBefore,
      headAfter: headBefore,
      originSha: null,
    };
  }

  const originSha = originRes.stdout.trim().toLowerCase();
  if (headBefore !== null && headBefore === originSha) {
    return {
      status: "already-up-to-date",
      reason: null,
      headBefore,
      headAfter: headBefore,
      originSha,
    };
  }

  const mergeRes = runGit(repo, ["merge", "--ff-only", mergeTarget]);
  const afterRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const headAfter =
    afterRes.status === 0 && HEX40_RE.test(afterRes.stdout.trim())
      ? afterRes.stdout.trim().toLowerCase()
      : headBefore;

  if (mergeRes.status !== 0) {
    return {
      status: "skipped",
      reason: "diverged",
      headBefore,
      headAfter,
      originSha,
    };
  }

  if (headBefore !== null && headAfter === headBefore) {
    return {
      status: "already-up-to-date",
      reason: null,
      headBefore,
      headAfter,
      originSha,
    };
  }

  return {
    status: "synced",
    reason: null,
    headBefore,
    headAfter,
    originSha,
  };
}
