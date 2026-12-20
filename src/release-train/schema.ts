import { z } from "zod";

const nonBlank = z.string().trim().min(1);

const SHELL_METACHAR_RE = /[;|&`$><\r\n\0]|\$\(/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const FORBIDDEN_PROGRAMS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "pwsh",
  "eval",
  "exec",
  "source",
  "sudo",
  "su",
  "doas",
  "rm",
  "env",
]);

function programBasename(program: string): string {
  const parts = program.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

export function isSafeProgramName(program: string): boolean {
  const trimmed = program.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (/\s/.test(trimmed)) return false;
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  if (PATH_TRAVERSAL_RE.test(trimmed)) return false;
  return !FORBIDDEN_PROGRAMS.has(programBasename(trimmed));
}

export function isSafeCommandArg(arg: string): boolean {
  if (arg.length > 1024) return false;
  return !SHELL_METACHAR_RE.test(arg);
}

function findUnsafeCommandReason(program: string, args: readonly string[]): string | null {
  if (!isSafeProgramName(program)) {
    return `Program "${program}" is not allowed`;
  }
  for (const arg of args) {
    if (!isSafeCommandArg(arg)) {
      return "Command arguments must not contain shell metacharacters or control characters";
    }
  }

  const base = programBasename(program);
  const lowerArgs = args.map((a) => a.toLowerCase());

  if ((base === "node" || base === "bun" || base === "deno") && lowerArgs.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print")) {
    return `Inline code evaluation flags are not allowed for ${base}`;
  }
  if ((base === "python" || base === "python3" || base === "perl" || base === "ruby") && lowerArgs.some((a) => a === "-c" || a === "-e")) {
    return `Inline code evaluation flags are not allowed for ${base}`;
  }
  if (base === "php" && lowerArgs.some((a) => a === "-r")) {
    return "Inline code evaluation flags are not allowed for php";
  }

  if (base === "git") {
    if (lowerArgs.some((a) => a === "-c" || a.startsWith("--config-env") || a.startsWith("--exec-path"))) {
      return "git config override and exec-path flags are forbidden";
    }
    const sub = lowerArgs.find((a) => !a.startsWith("-"));
    if (sub === "push" && lowerArgs.some((a) => a === "--force" || a.startsWith("--force=") || a === "-f")) {
      return "git push --force / -f is forbidden";
    }
    if (sub === "reset" && lowerArgs.includes("--hard")) {
      return "git reset --hard is forbidden";
    }
    if (sub === "worktree" && lowerArgs.includes("prune")) {
      return "git worktree prune is forbidden";
    }
    if (sub === "clean" && lowerArgs.some((a) => /^-[a-z]*[xf][a-z]*$/.test(a) || a === "--force")) {
      return "git clean with force or ignored-file deletion is forbidden";
    }
  }

  return null;
}

/**
 * Checks whether a regex pattern compiles and avoids obvious catastrophic
 * backtracking constructs (nested quantifiers, quantified alternations,
 * backreferences, or stacked unbounded wildcards).
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (typeof pattern !== "string") return false;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (/\\[1-9]/.test(pattern)) return false;
  if (/(?:\.\*|\.\+){2,}/.test(pattern)) return false;

  try {
    // Validate syntax first.
    // eslint-disable-next-line no-new
    new RegExp(pattern);
  } catch {
    return false;
  }

  let inCharClass = false;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      continue;
    }
    if (ch === ")") {
      const group = groupStack.pop();
      const next = pattern[i + 1];
      const groupIsQuantified = next === "+" || next === "*" || next === "{";
      if (group && groupIsQuantified && (group.hasQuantifier || group.hasAlternation)) {
        return false;
      }
      if (groupStack.length > 0 && (groupIsQuantified || group?.hasQuantifier)) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
    }
  }

  return true;
}

const SafeProgramSchema = nonBlank.max(256).refine(isSafeProgramName, {
  message: "Program name is forbidden or contains unsafe characters",
});

const SafeArgSchema = z.string().max(1024).refine(isSafeCommandArg, {
  message: "Command argument contains forbidden shell metacharacters",
});

const SafeRegexPatternSchema = nonBlank.max(256).refine(isSafeRegexPattern, {
  message: "Pattern must be a valid regex without ReDoS-prone nested quantifiers",
});

const SafeIdentifierSchema = nonBlank
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Identifier must start with an alphanumeric character and use only [a-z0-9._-]");

const SafeRelativeHttpPathSchema = nonBlank
  .max(256)
  .refine(
    (path) => path.startsWith("/") && !path.startsWith("//") && !/[?#\\\s\x00-\x1f]/.test(path) && !PATH_TRAVERSAL_RE.test(path),
    { message: "Path must be a clean relative HTTP path starting with /" },
  );

export const DEFAULT_PACKAGE_INSTALL_READBACK_PATHS = ["/saude", "/metrics", "/ao-vivo"] as const;

export const PackageInstallPreconditionsSchema = z.strictObject({
  requireChecksumFile: z.boolean().default(true),
  requireDefesa: z.boolean().default(true),
  requireZeroActiveJobs: z.boolean().default(true),
  requireBackup: z.boolean().default(true),
  readbackPaths: z
    .array(SafeRelativeHttpPathSchema)
    .min(1)
    .max(16)
    .default(() => [...DEFAULT_PACKAGE_INSTALL_READBACK_PATHS]),
  rollbackProgram: SafeProgramSchema.nullable().default(null),
});

export const PackageInstallDeployStageSchema = z
  .strictObject({
    kind: z.literal("package-install"),
    program: SafeProgramSchema,
    args: z.array(SafeArgSchema).default([]),
    timeoutMs: z.int().min(1_000).max(3_600_000).default(900_000),
    preconditions: PackageInstallPreconditionsSchema.default(() => ({
      requireChecksumFile: true,
      requireDefesa: true,
      requireZeroActiveJobs: true,
      requireBackup: true,
      readbackPaths: [...DEFAULT_PACKAGE_INSTALL_READBACK_PATHS],
      rollbackProgram: null,
    })),
  })
  .superRefine((stage, ctx) => {
    const reason = findUnsafeCommandReason(stage.program, stage.args);
    if (reason) {
      ctx.addIssue({ code: "custom", path: ["program"], message: reason });
    }
    if (stage.preconditions.rollbackProgram) {
      const rollbackReason = findUnsafeCommandReason(stage.preconditions.rollbackProgram, []);
      if (rollbackReason) {
        ctx.addIssue({ code: "custom", path: ["preconditions", "rollbackProgram"], message: rollbackReason });
      }
    }
  });

const SafeBranchNameSchema = nonBlank
  .max(128)
  .regex(/^[a-zA-Z0-9._/-]+$/, "Branch name contains unsupported characters")
  .refine(
    (value) => !value.includes("..") && !value.startsWith("/") && !value.endsWith("/") && !value.startsWith("-"),
    "Branch name must be a valid Git branch ref",
  );

const SafeRemoteNameSchema = nonBlank
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, "Remote name must start with an alphanumeric character and use only [a-zA-Z0-9._-]");

export const ReleaseTrainModeSchema = z.enum(["off", "propose", "auto"]);
export const ReleaseTrainConfigSourceSchema = z.enum(["target-ref", "worktree"]);

export const LotRiskClassSchema = z.enum([
  "tests-only",
  "migration",
  "t3-critical",
  "urgent",
  "code-only",
]);

export const CommandSpecSchema = z
  .strictObject({
    program: SafeProgramSchema,
    args: z.array(SafeArgSchema).default([]),
    timeoutMs: z.int().min(1_000).max(3_600_000).default(300_000),
  })
  .superRefine((cmd, ctx) => {
    const reason = findUnsafeCommandReason(cmd.program, cmd.args);
    if (reason) {
      ctx.addIssue({ code: "custom", path: ["program"], message: reason });
    }
  });

/** BBP-204: igualdade estrutural de CommandSpec (program, args por elemento, timeoutMs). */
export function commandSpecsEqual(
  a: { program: string; args: readonly string[]; timeoutMs: number } | null | undefined,
  b: { program: string; args: readonly string[]; timeoutMs: number } | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.program === b.program &&
    a.timeoutMs === b.timeoutMs &&
    a.args.length === b.args.length &&
    a.args.every((arg, i) => arg === b.args[i])
  );
}

export const PreMergeCommandSpecSchema = CommandSpecSchema.refine(
  (cmd) => cmd.program.startsWith("/"),
  {
    path: ["program"],
    message: "preMergeCommand.program must be an absolute path starting with /",
  },
);

export const SmokeConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  command: CommandSpecSchema.nullable().default(null),
  url: z
    .string()
    .url()
    .refine((value) => /^https?:\/\//.test(value), "Smoke URL must use http or https")
    .nullable()
    .default(null),
  timeoutMs: z.int().min(1_000).max(300_000).default(30_000),
});

export const DeliveryExecutorSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("deterministic-git"),
    }),
    z.strictObject({
      kind: z.literal("ephemeral-integrator-thread"),
      modelOverride: nonBlank.max(160).nullable().optional(),
    }),
    z.strictObject({
      kind: z.literal("crew-member"),
      crew: nonBlank.max(120),
      memberAddress: nonBlank.max(160),
      projectId: nonBlank.max(120).nullable().optional(),
    }),
    z.strictObject({
      kind: z.literal("graph-studio-flow"),
      graphId: nonBlank.max(120),
      projectId: nonBlank.max(120).nullable().optional(),
    }),
    z.strictObject({
      kind: z.literal("external-command"),
      program: SafeProgramSchema,
      args: z.array(SafeArgSchema),
      timeoutMs: z.int().min(1_000).max(3_600_000).default(300_000),
    }),
  ])
  .superRefine((executor, ctx) => {
    if (executor.kind !== "external-command") return;
    const reason = findUnsafeCommandReason(executor.program, executor.args);
    if (reason) {
      ctx.addIssue({ code: "custom", path: ["program"], message: reason });
    }
  });

export const IntegrationStrategySchema = z.enum([
  "streaming-train-pr",
  "streaming-train-burst-prs",
  "local-merge-push",
  "direct-main",
]);

export function isDirectPushIntegrationStrategy(strategy: z.infer<typeof IntegrationStrategySchema>): boolean {
  return strategy === "local-merge-push" || strategy === "direct-main";
}

export const PostReleaseLocalSyncSchema = z.strictObject({
  enabled: z.boolean().default(true),
  mode: z.literal("ff-only").default("ff-only"),
  requireCleanTree: z.boolean().default(true),
  warnOnSkip: z.boolean().default(true),
});

export const WindowPolicyFieldsSchema = z.strictObject({
  minLots: z.int().min(1).max(12).default(2),
  maxLots: z.int().min(1).max(12).default(6),
  maxWaitMinutes: z.int().min(1).max(60).default(10),
  quiescenceSeconds: z.int().min(0).max(600).default(90),
  dispatchOnRepoIdle: z.boolean().default(true),
  maxFilesPerTrain: z.int().min(10).max(2000).default(120),
  maxDiffLinesPerTrain: z.int().min(100).max(50000).default(4000),
});

export const WindowPolicySchema = WindowPolicyFieldsSchema.refine(
  ({ minLots, maxLots }) => maxLots >= minLots,
  { path: ["maxLots"], message: "maxLots must be at least minLots" },
);

export const DEFAULT_PATH_CLASSIFIERS = {
  testsOnly: ["^tests?/", "\\.(?:test|spec)\\.[cm]?[jt]sx?$"],
  migrations: ["^migrations?/", "(?:^|/)db/migrations?/", "\\.sql$"],
  criticalPaths: ["(?:^|/)auth/", "(?:^|/)billing/", "(?:^|/)payments?/", "(?:^|/)security/"],
} as const;

export const PathClassifiersSchema = z.strictObject({
  testsOnly: z.array(SafeRegexPatternSchema).default(() => [...DEFAULT_PATH_CLASSIFIERS.testsOnly]),
  migrations: z.array(SafeRegexPatternSchema).default(() => [...DEFAULT_PATH_CLASSIFIERS.migrations]),
  criticalPaths: z.array(SafeRegexPatternSchema).default(() => [...DEFAULT_PATH_CLASSIFIERS.criticalPaths]),
});

export const RiskPolicySchema = z.strictObject({
  testsOnlyFastTrack: z.boolean().default(true),
  migrationIsolation: z.enum(["solo", "ordered-barrier"]).default("solo"),
  t3Policy: z.enum(["propose-solo", "auto-solo", "groupable-with-approval"]).default("propose-solo"),
  urgentBypass: z.boolean().default(true),
  trustAttestedDisjoint: z.boolean().default(true),
  pathClassifiers: PathClassifiersSchema.default(() => ({
    testsOnly: [...DEFAULT_PATH_CLASSIFIERS.testsOnly],
    migrations: [...DEFAULT_PATH_CLASSIFIERS.migrations],
    criticalPaths: [...DEFAULT_PATH_CLASSIFIERS.criticalPaths],
  })),
});

export const BisectionPolicySchema = z.strictObject({
  enabled: z.boolean().default(true),
  speculativeCulpritEviction: z.boolean().default(true),
  maxDepth: z.int().min(1).max(5).default(3),
  maxVerifyAttemptsPerTrain: z.int().min(1).max(12).default(6),
  maxBaseRebaseRetries: z.int().min(0).max(5).default(2),
});

export const LocalTruthGuardSchema = z.strictObject({
  alertAfterPendingLots: z.int().min(1).max(20).default(2),
  alertAfterMinutes: z.int().min(5).max(240).default(30),
});

export const PreMergeGuardSchema = z
  .strictObject({
    id: SafeIdentifierSchema,
    program: SafeProgramSchema,
    args: z.array(SafeArgSchema).default([]),
    retryExitCodes: z.array(z.int().min(1).max(255)).default([]),
    nonOverridableExitCodes: z.array(z.int().min(1).max(255)).default([]),
    timeoutMs: z.int().min(1_000).max(3_600_000).default(60_000),
  })
  .superRefine((guard, ctx) => {
    const reason = findUnsafeCommandReason(guard.program, guard.args);
    if (reason) {
      ctx.addIssue({ code: "custom", path: ["program"], message: reason });
    }
    const retrySet = new Set(guard.retryExitCodes);
    for (const code of guard.nonOverridableExitCodes) {
      if (retrySet.has(code)) {
        ctx.addIssue({
          code: "custom",
          path: ["nonOverridableExitCodes"],
          message: `Exit code ${code} cannot appear in both retryExitCodes and nonOverridableExitCodes`,
        });
      }
    }
  });

const UtcMinuteRangeSchema = z
  .tuple([z.int().min(0).max(1439), z.int().min(0).max(1440)])
  .refine(([start, end]) => start !== end, {
    message: "Blackout UTC minute interval must not be empty (start !== end); start > end wraps past midnight",
  });

export const BlackoutWindowSchema = z.strictObject({
  id: SafeIdentifierSchema,
  appliesToClasses: z.array(LotRiskClassSchema).min(1),
  minutesUtc: z.array(UtcMinuteRangeSchema).min(1),
});

export const PrAuthorAssociationSchema = z.enum(["OWNER", "MEMBER", "COLLABORATOR"]);
export const PrOnOutdatedPolicySchema = z.enum(["evict", "wait", "update"]);

const SafePrLabelSchema = nonBlank.max(64).refine((value) => !CONTROL_CHAR_RE.test(value), {
  message: "PR label must not contain control characters",
});

const SafePrStatusNameSchema = nonBlank.max(128).refine((value) => !CONTROL_CHAR_RE.test(value), {
  message: "Required status name must not contain control characters",
});

const SafeNoticeDirSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) => !PATH_TRAVERSAL_RE.test(value) && !SHELL_METACHAR_RE.test(value) && !CONTROL_CHAR_RE.test(value),
    {
      message: "postMergeNoticeDir must not contain path traversal, shell metacharacters, or control characters",
    },
  );

const SafeAbsoluteFilePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      value.startsWith("/") &&
      !PATH_TRAVERSAL_RE.test(value) &&
      !SHELL_METACHAR_RE.test(value) &&
      !CONTROL_CHAR_RE.test(value),
    {
      message: "File path must be a clean absolute path without traversal, shell metacharacters, or control characters",
    },
  );

const SafeAbsoluteDirPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      value.startsWith("/") &&
      !value.includes(":") &&
      !PATH_TRAVERSAL_RE.test(value) &&
      !SHELL_METACHAR_RE.test(value) &&
      !CONTROL_CHAR_RE.test(value),
    {
      message: "Directory path must be a clean absolute path without ':', traversal, shell metacharacters, or control characters",
    },
  );

const FORBIDDEN_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "IFS",
  "PROMPT_COMMAND",
]);

const SafeEnvKeySchema = nonBlank
  .max(128)
  .regex(/^[A-Z_][A-Z0-9_]*$/, "Environment variable name must match ^[A-Z_][A-Z0-9_]*$")
  .refine((key) => !FORBIDDEN_ENV_KEYS.has(key), {
    message: "Environment variable key is forbidden for safety",
  });

const SafeEnvValueSchema = z
  .string()
  .max(2048)
  .refine((value) => !/[\0\r\n]/.test(value), {
    message: "Environment variable value must not contain NUL or newline characters",
  });

export const CommandEnvMapSchema = z.record(SafeEnvKeySchema, SafeEnvValueSchema);

export const DEFAULT_OUTPUT_TAIL_LINES = 40;
export const DEFAULT_LOG_MAX_BYTES = 1_048_576;
export const DEFAULT_LOG_MAX_FILES = 30;
export const DEFAULT_KILL_GRACE_MS = 2_000;
export const DEFAULT_SECRET_ENV_NAME_PATTERNS = [
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "KEY",
  "CREDENTIAL",
] as const;

const SafeMigrationGlobSchema = nonBlank
  .max(256)
  .regex(/^[a-zA-Z0-9._/*-]+$/, "Migration path glob contains unsupported characters")
  .refine(
    (value) => !value.startsWith("/") && !PATH_TRAVERSAL_RE.test(value),
    {
      message: "Migration path glob must be repo-relative without path traversal",
    },
  );

export const PostMergeIntegratorNoticeSchema = z.strictObject({
  crew: nonBlank.max(120),
  memberAddress: nonBlank
    .max(160)
    .regex(/^[a-z0-9._-]+@[a-z0-9._-]+$/i, "Member address must be in the form <member>@<crew>"),
  projectId: nonBlank.max(120).nullable().optional(),
});

export const DEFAULT_PR_SOURCE_CONFIG = {
  enabled: false,
  label: "ready",
  requiredStatus: "ci-green",
  scanIntervalSec: 30,
  idleScanIntervalSec: 300,
  requireUpToDateBranch: false,
  skipVerifyIfUpToDate: false,
  removeLabelOnEviction: true,
  commentOnEviction: true,
  allowedAuthorAssociations: ["OWNER", "MEMBER", "COLLABORATOR"] as const,
} as const;

const SafeRequiredStatusSourceSchema = nonBlank
  .max(120)
  .regex(
    /^(app|login):[a-zA-Z0-9._\[\]-]+$/,
    "Required status source must use explicit prefix 'app:<slug>' or 'login:<user>'",
  );

export const ReleaseTrainPrSourceRepoFileSchema = z.strictObject({
  enabled: z.boolean().optional(),
  label: SafePrLabelSchema.optional(),
  requiredStatus: SafePrStatusNameSchema.optional(),
  requiredStatusSources: z.array(SafeRequiredStatusSourceSchema).min(1).max(16).optional(),
  scanIntervalSec: z.int().min(15).max(3600).optional(),
  idleScanIntervalSec: z.int().min(30).max(3600).optional(),
  requireUpToDateBranch: z.boolean().optional(),
  skipVerifyIfUpToDate: z.boolean().optional(),
  reuseRequiredStatusOnSingleLot: z.boolean().optional(),
  onOutdated: PrOnOutdatedPolicySchema.optional(),
  maxConcurrentUpdates: z.int().min(1).max(6).optional(),
  maxUpdateAttemptsPerPr: z.int().min(1).max(20).optional(),
  updateCooldownSec: z.int().min(10).max(3600).optional(),
  waitAlertAfterMinutes: z.int().min(1).max(1440).optional(),
  waitCiTimeoutMinutes: z.int().min(1).max(2880).optional(),
  removeLabelOnEviction: z.boolean().optional(),
  commentOnEviction: z.boolean().optional(),
  allowedAuthorAssociations: z.array(PrAuthorAssociationSchema).min(1).optional(),
  postMergeNoticeDir: SafeNoticeDirSchema.nullable().optional(),
});

export const ReleaseTrainPrSourceSchema = z.strictObject({
  enabled: z.boolean().default(DEFAULT_PR_SOURCE_CONFIG.enabled),
  label: SafePrLabelSchema.default(DEFAULT_PR_SOURCE_CONFIG.label),
  requiredStatus: SafePrStatusNameSchema.default(DEFAULT_PR_SOURCE_CONFIG.requiredStatus),
  requiredStatusSources: z.array(SafeRequiredStatusSourceSchema).min(1).max(16).optional(),
  scanIntervalSec: z.int().min(15).max(3600).default(DEFAULT_PR_SOURCE_CONFIG.scanIntervalSec),
  idleScanIntervalSec: z.int().min(30).max(3600).default(DEFAULT_PR_SOURCE_CONFIG.idleScanIntervalSec),
  requireUpToDateBranch: z.boolean().default(DEFAULT_PR_SOURCE_CONFIG.requireUpToDateBranch),
  skipVerifyIfUpToDate: z.boolean().default(DEFAULT_PR_SOURCE_CONFIG.skipVerifyIfUpToDate),
  reuseRequiredStatusOnSingleLot: z.boolean().optional(),
  onOutdated: PrOnOutdatedPolicySchema.optional(),
  maxConcurrentUpdates: z.int().min(1).max(6).optional(),
  maxUpdateAttemptsPerPr: z.int().min(1).max(20).optional(),
  updateCooldownSec: z.int().min(10).max(3600).optional(),
  waitAlertAfterMinutes: z.int().min(1).max(1440).optional(),
  waitCiTimeoutMinutes: z.int().min(1).max(2880).optional(),
  removeLabelOnEviction: z.boolean().default(DEFAULT_PR_SOURCE_CONFIG.removeLabelOnEviction),
  commentOnEviction: z.boolean().default(DEFAULT_PR_SOURCE_CONFIG.commentOnEviction),
  allowedAuthorAssociations: z
    .array(PrAuthorAssociationSchema)
    .min(1)
    .default(() => [...DEFAULT_PR_SOURCE_CONFIG.allowedAuthorAssociations]),
  postMergeNoticeDir: SafeNoticeDirSchema.nullable().optional(),
});

export const ReleaseTrainRepoConfigSchema = z.strictObject({
  mode: ReleaseTrainModeSchema.default("off"),
  paused: z.boolean().default(false),
  domain: SafeIdentifierSchema.nullable().default(null),
  targetBranch: SafeBranchNameSchema.default("main"),
  remote: SafeRemoteNameSchema.default("origin"),
  configSource: ReleaseTrainConfigSourceSchema.default("worktree"),
  deliveryExecutor: DeliveryExecutorSchema.default(() => ({ kind: "deterministic-git" as const })),
  integrationStrategy: IntegrationStrategySchema.default("streaming-train-pr"),
  postReleaseLocalSync: PostReleaseLocalSyncSchema.default(() => ({
    enabled: true,
    mode: "ff-only" as const,
    requireCleanTree: true,
    warnOnSkip: true,
  })),
  window: WindowPolicySchema.default(() => ({
    minLots: 2,
    maxLots: 6,
    maxWaitMinutes: 10,
    quiescenceSeconds: 90,
    dispatchOnRepoIdle: true,
    maxFilesPerTrain: 120,
    maxDiffLinesPerTrain: 4000,
  })),
  risk: RiskPolicySchema.default(() => ({
    testsOnlyFastTrack: true,
    migrationIsolation: "solo" as const,
    t3Policy: "propose-solo" as const,
    urgentBypass: true,
    trustAttestedDisjoint: true,
    pathClassifiers: {
      testsOnly: [...DEFAULT_PATH_CLASSIFIERS.testsOnly],
      migrations: [...DEFAULT_PATH_CLASSIFIERS.migrations],
      criticalPaths: [...DEFAULT_PATH_CLASSIFIERS.criticalPaths],
    },
  })),
  bisection: BisectionPolicySchema.default(() => ({
    enabled: true,
    speculativeCulpritEviction: true,
    maxDepth: 3,
    maxVerifyAttemptsPerTrain: 6,
    maxBaseRebaseRetries: 2,
  })),
  localTruthGuard: LocalTruthGuardSchema.default(() => ({
    alertAfterPendingLots: 2,
    alertAfterMinutes: 30,
  })),
  preMergeGuards: z.array(PreMergeGuardSchema).default(() => []),
  preMergeCommand: PreMergeCommandSpecSchema.nullable().default(null),
  autoIntegrationSwitchPath: SafeAbsoluteFilePathSchema.nullable().default(null),
  excludeMigrationPaths: z.array(SafeMigrationGlobSchema).default(() => []),
  postMergeIntegratorNotice: PostMergeIntegratorNoticeSchema.nullable().default(null),
  postMergeNoticeAlertAfterAttempts: z.int().min(1).max(50).default(3),
  pendingMergeReconcileAlertAfterFailures: z.int().min(1).max(100).default(3),
  pendingMergeReconcileMaxAttempts: z.int().min(1).max(100).default(5),
  pendingPostMergeNoticesMaxQueue: z.int().min(1).max(500).default(20),
  requirePreMergeGuards: z.boolean().default(false),
  blackoutWindows: z.array(BlackoutWindowSchema).default(() => []),
  verifyCommand: CommandSpecSchema.nullable().default(null),
  verifyTimeoutMs: z.int().min(1_000).max(7_200_000).nullable().default(null),
  killGraceMs: z.int().min(100).max(30_000).default(DEFAULT_KILL_GRACE_MS),
  pathPrepend: z.array(SafeAbsoluteDirPathSchema).max(16).default(() => []),
  commandEnv: CommandEnvMapSchema.default(() => ({})),
  secretEnvNamePatterns: z
    .array(SafeRegexPatternSchema)
    .max(32)
    .default(() => [...DEFAULT_SECRET_ENV_NAME_PATTERNS]),
  outputTailLines: z.int().min(1).max(200).default(DEFAULT_OUTPUT_TAIL_LINES),
  logMaxBytes: z.int().min(4096).max(50_000_000).default(DEFAULT_LOG_MAX_BYTES),
  logMaxFiles: z.int().min(1).max(200).default(DEFAULT_LOG_MAX_FILES),
  publishCommand: CommandSpecSchema.nullable().default(null),
  deployProd: PackageInstallDeployStageSchema.nullable().default(null),
  smokeConfig: SmokeConfigSchema.nullable().default(null),
  prSource: ReleaseTrainPrSourceSchema.default(() => ({
    ...DEFAULT_PR_SOURCE_CONFIG,
    allowedAuthorAssociations: [...DEFAULT_PR_SOURCE_CONFIG.allowedAuthorAssociations],
  })),
});

export const ReleaseTrainStoreSchema = z.strictObject({
  version: z.literal(1),
  configRevision: z.int().nonnegative(),
  projects: z.record(nonBlank.max(128), ReleaseTrainRepoConfigSchema),
});

export const ReleaseTrainRepoFileConfigSchema = z.strictObject({
  mode: ReleaseTrainModeSchema.optional(),
  paused: z.boolean().optional(),
  domain: SafeIdentifierSchema.nullable().optional(),
  targetBranch: SafeBranchNameSchema.optional(),
  remote: SafeRemoteNameSchema.optional(),
  window: WindowPolicyFieldsSchema.partial().optional(),
  pathClassifiers: PathClassifiersSchema.partial().optional(),
  preMergeGuards: z.array(PreMergeGuardSchema).optional(),
  preMergeCommand: PreMergeCommandSpecSchema.nullable().optional(),
  autoIntegrationSwitchPath: SafeAbsoluteFilePathSchema.nullable().optional(),
  excludeMigrationPaths: z.array(SafeMigrationGlobSchema).optional(),
  postMergeIntegratorNotice: PostMergeIntegratorNoticeSchema.nullable().optional(),
  postMergeNoticeAlertAfterAttempts: z.int().min(1).max(50).optional(),
  pendingMergeReconcileAlertAfterFailures: z.int().min(1).max(100).optional(),
  pendingMergeReconcileMaxAttempts: z.int().min(1).max(100).optional(),
  pendingPostMergeNoticesMaxQueue: z.int().min(1).max(500).optional(),
  requirePreMergeGuards: z.boolean().optional(),
  blackoutWindows: z.array(BlackoutWindowSchema).optional(),
  verifyCommand: CommandSpecSchema.nullable().optional(),
  verifyTimeoutMs: z.int().min(1_000).max(7_200_000).nullable().optional(),
  killGraceMs: z.int().min(100).max(30_000).optional(),
  pathPrepend: z.array(SafeAbsoluteDirPathSchema).max(16).optional(),
  commandEnv: CommandEnvMapSchema.optional(),
  secretEnvNamePatterns: z.array(SafeRegexPatternSchema).max(32).optional(),
  outputTailLines: z.int().min(1).max(200).optional(),
  logMaxBytes: z.int().min(4096).max(50_000_000).optional(),
  logMaxFiles: z.int().min(1).max(200).optional(),
  publishCommand: CommandSpecSchema.nullable().optional(),
  deployProd: PackageInstallDeployStageSchema.nullable().optional(),
  smokeConfig: SmokeConfigSchema.nullable().optional(),
  prSource: ReleaseTrainPrSourceRepoFileSchema.optional(),
});

export const ReleaseTrainPresetIdSchema = z.enum([
  "off",
  "direct",
  "streaming-train",
  "propose-manual",
]);

export type ReleaseTrainMode = z.infer<typeof ReleaseTrainModeSchema>;
export type ReleaseTrainConfigSource = z.infer<typeof ReleaseTrainConfigSourceSchema>;
export type LotRiskClass = z.infer<typeof LotRiskClassSchema>;
export type CommandSpec = z.infer<typeof CommandSpecSchema>;
export type PackageInstallPreconditions = z.infer<typeof PackageInstallPreconditionsSchema>;
export type PackageInstallDeployStage = z.infer<typeof PackageInstallDeployStageSchema>;
export type SmokeConfig = z.infer<typeof SmokeConfigSchema>;
export type DeliveryExecutor = z.infer<typeof DeliveryExecutorSchema>;
export type IntegrationStrategy = z.infer<typeof IntegrationStrategySchema>;
export type PostReleaseLocalSync = z.infer<typeof PostReleaseLocalSyncSchema>;
export type WindowPolicy = z.infer<typeof WindowPolicySchema>;
export type PathClassifiers = z.infer<typeof PathClassifiersSchema>;
export type RiskPolicy = z.infer<typeof RiskPolicySchema>;
export type BisectionPolicy = z.infer<typeof BisectionPolicySchema>;
export type LocalTruthGuard = z.infer<typeof LocalTruthGuardSchema>;
export type PreMergeGuard = z.infer<typeof PreMergeGuardSchema>;
export type PostMergeIntegratorNotice = z.infer<typeof PostMergeIntegratorNoticeSchema>;
export type BlackoutWindow = z.infer<typeof BlackoutWindowSchema>;
export type PrAuthorAssociation = z.infer<typeof PrAuthorAssociationSchema>;
export type PrOnOutdatedPolicy = z.infer<typeof PrOnOutdatedPolicySchema>;
export type ReleaseTrainPrSourceConfig = z.infer<typeof ReleaseTrainPrSourceSchema>;
export type ReleaseTrainRepoConfig = z.infer<typeof ReleaseTrainRepoConfigSchema>;
export type ReleaseTrainStore = z.infer<typeof ReleaseTrainStoreSchema>;
export type ReleaseTrainRepoFileConfig = z.infer<typeof ReleaseTrainRepoFileConfigSchema>;
export type ReleaseTrainPresetId = z.infer<typeof ReleaseTrainPresetIdSchema>;

export interface ReleaseTrainPresetDefinition {
  readonly id: ReleaseTrainPresetId;
  readonly patch: {
    readonly mode: ReleaseTrainMode;
    readonly paused: boolean;
    readonly integrationStrategy: IntegrationStrategy;
    readonly window?: Partial<WindowPolicy>;
    readonly bisection?: Partial<BisectionPolicy>;
  };
}

export const RELEASE_TRAIN_PRESETS: Readonly<Record<ReleaseTrainPresetId, ReleaseTrainPresetDefinition>> = {
  off: {
    id: "off",
    patch: {
      mode: "off",
      paused: false,
      integrationStrategy: "streaming-train-pr",
    },
  },
  direct: {
    id: "direct",
    patch: {
      mode: "auto",
      paused: false,
      integrationStrategy: "local-merge-push",
      window: {
        minLots: 1,
        maxLots: 1,
        maxWaitMinutes: 1,
        quiescenceSeconds: 0,
        dispatchOnRepoIdle: true,
      },
    },
  },
  "streaming-train": {
    id: "streaming-train",
    patch: {
      mode: "auto",
      paused: false,
      integrationStrategy: "streaming-train-pr",
      window: {
        minLots: 2,
        maxLots: 6,
        maxWaitMinutes: 10,
        quiescenceSeconds: 90,
        dispatchOnRepoIdle: true,
      },
      bisection: {
        enabled: true,
        speculativeCulpritEviction: true,
      },
    },
  },
  "propose-manual": {
    id: "propose-manual",
    patch: {
      mode: "propose",
      paused: false,
      integrationStrategy: "streaming-train-pr",
      window: {
        minLots: 2,
        maxLots: 6,
        maxWaitMinutes: 10,
        quiescenceSeconds: 90,
        dispatchOnRepoIdle: true,
      },
    },
  },
};

export function createDefaultRepoConfig(): ReleaseTrainRepoConfig {
  return ReleaseTrainRepoConfigSchema.parse({});
}

export function resolveWaitCiTimeoutMinutes(
  prSource: Pick<ReleaseTrainPrSourceConfig, "waitAlertAfterMinutes" | "waitCiTimeoutMinutes">,
): number {
  if (prSource.waitCiTimeoutMinutes !== undefined) {
    return prSource.waitCiTimeoutMinutes;
  }
  return (prSource.waitAlertAfterMinutes ?? 30) * 2;
}

export function createDefaultReleaseTrainStore(): ReleaseTrainStore {
  return {
    version: 1,
    configRevision: 0,
    projects: {},
  };
}

/**
 * Parses a repository `.bb/release-train.json` payload fail-closed.
 * Rejects malformed JSON, unknown keys, invalid modes (e.g. "propose-manual"),
 * invalid/ReDoS regex patterns in pathClassifiers (e.g. glob "drizzle/**"),
 * and unsafe commands or paths.
 */
export function parseRepoReleaseTrainFile(rawJson: string): ReleaseTrainRepoFileConfig {
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    throw new Error("Repository release-train config must be a non-empty JSON string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(
      `Invalid JSON in repository release-train config: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return ReleaseTrainRepoFileConfigSchema.parse(parsed);
}

export function applyReleaseTrainPreset(
  presetId: ReleaseTrainPresetId,
  base?: Partial<ReleaseTrainRepoConfig> | ReleaseTrainRepoConfig,
): ReleaseTrainRepoConfig {
  const validPresetId = ReleaseTrainPresetIdSchema.parse(presetId);
  const preset = RELEASE_TRAIN_PRESETS[validPresetId];
  const current = ReleaseTrainRepoConfigSchema.parse(base ?? {});

  const nextWindow = preset.patch.window
    ? { ...current.window, ...preset.patch.window }
    : { ...current.window };
  const nextBisection = preset.patch.bisection
    ? { ...current.bisection, ...preset.patch.bisection }
    : { ...current.bisection };

  return ReleaseTrainRepoConfigSchema.parse({
    ...current,
    mode: preset.patch.mode,
    paused: preset.patch.paused,
    integrationStrategy: preset.patch.integrationStrategy,
    window: nextWindow,
    bisection: nextBisection,
  });
}

const MODE_RANK: Readonly<Record<ReleaseTrainMode, number>> = {
  off: 0,
  propose: 1,
  auto: 2,
};

function mergeUniqueStrings(ownerList: readonly string[], repoList?: readonly string[]): string[] {
  if (!repoList || repoList.length === 0) return [...ownerList];
  const seen = new Set(ownerList);
  const merged = [...ownerList];
  for (const item of repoList) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

function mergeByIdOwnerWins<T extends { id: string }>(ownerItems: readonly T[], repoItems?: readonly T[]): T[] {
  if (!repoItems || repoItems.length === 0) return [...ownerItems];
  const seen = new Set(ownerItems.map((item) => item.id));
  const merged = [...ownerItems];
  for (const item of repoItems) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

export interface ResolvedRepoConfig {
  readonly config: ReleaseTrainRepoConfig;
  readonly refusedOverrides: string[];
}

/**
 * Resolves the effective Release Train configuration with strict UI > repo precedence.
 * The optional repository file (.bb/release-train.json) may supply technical metadata
 * or tighten limits, but can NEVER elevate `mode`, unpause an owner-paused repo,
 * exceed owner `maxLots`/`maxWaitMinutes`, or remove owner guards/blackouts.
 */
export function resolveEffectiveRepoConfig(
  ownerConfig: ReleaseTrainRepoConfig | Partial<ReleaseTrainRepoConfig> | null | undefined,
  repoFileConfig?: unknown,
): ResolvedRepoConfig {
  const owner = ReleaseTrainRepoConfigSchema.parse(ownerConfig ?? {});
  if (repoFileConfig === undefined || repoFileConfig === null) {
    return { config: owner, refusedOverrides: [] };
  }

  const repo = ReleaseTrainRepoFileConfigSchema.parse(repoFileConfig);
  const refusedOverrides: string[] = [];

  // Mode: repo can only stay equal or lower (off < propose < auto).
  let effectiveMode = owner.mode;
  if (repo.mode !== undefined) {
    if (MODE_RANK[repo.mode] > MODE_RANK[owner.mode]) {
      refusedOverrides.push(`mode: repo attempted "${repo.mode}" above owner ceiling "${owner.mode}"`);
    } else {
      effectiveMode = repo.mode;
    }
  }

  // Paused: repo can pause itself, but never lift an owner pause.
  let effectivePaused = owner.paused;
  if (repo.paused !== undefined) {
    if (owner.paused && !repo.paused) {
      refusedOverrides.push("paused: repo attempted to unpause while owner paused");
    } else {
      effectivePaused = owner.paused || repo.paused;
    }
  }

  // Window: clamp maxLots and maxWaitMinutes to owner ceilings; keep minLots <= maxLots.
  const effectiveWindow: WindowPolicy = { ...owner.window };
  if (repo.window) {
    if (repo.window.maxLots !== undefined) {
      if (repo.window.maxLots > owner.window.maxLots) {
        refusedOverrides.push(
          `window.maxLots: repo attempted ${repo.window.maxLots} above owner ceiling ${owner.window.maxLots}`,
        );
      } else {
        effectiveWindow.maxLots = repo.window.maxLots;
      }
    }
    if (repo.window.minLots !== undefined) {
      effectiveWindow.minLots = Math.min(repo.window.minLots, effectiveWindow.maxLots);
      if (repo.window.minLots > effectiveWindow.maxLots) {
        refusedOverrides.push(
          `window.minLots: repo attempted ${repo.window.minLots} above effective maxLots ${effectiveWindow.maxLots}`,
        );
      }
    } else if (effectiveWindow.minLots > effectiveWindow.maxLots) {
      effectiveWindow.minLots = effectiveWindow.maxLots;
    }

    if (repo.window.maxWaitMinutes !== undefined) {
      if (repo.window.maxWaitMinutes > owner.window.maxWaitMinutes) {
        refusedOverrides.push(
          `window.maxWaitMinutes: repo attempted ${repo.window.maxWaitMinutes} above owner ceiling ${owner.window.maxWaitMinutes}`,
        );
      } else {
        effectiveWindow.maxWaitMinutes = repo.window.maxWaitMinutes;
      }
    }
    if (repo.window.quiescenceSeconds !== undefined) {
      effectiveWindow.quiescenceSeconds = repo.window.quiescenceSeconds;
    }
    if (repo.window.dispatchOnRepoIdle !== undefined) {
      effectiveWindow.dispatchOnRepoIdle = repo.window.dispatchOnRepoIdle;
    }
    if (repo.window.maxFilesPerTrain !== undefined) {
      if (repo.window.maxFilesPerTrain > owner.window.maxFilesPerTrain) {
        refusedOverrides.push(
          `window.maxFilesPerTrain: repo attempted ${repo.window.maxFilesPerTrain} above owner ceiling ${owner.window.maxFilesPerTrain}`,
        );
      } else {
        effectiveWindow.maxFilesPerTrain = repo.window.maxFilesPerTrain;
      }
    }
    if (repo.window.maxDiffLinesPerTrain !== undefined) {
      if (repo.window.maxDiffLinesPerTrain > owner.window.maxDiffLinesPerTrain) {
        refusedOverrides.push(
          `window.maxDiffLinesPerTrain: repo attempted ${repo.window.maxDiffLinesPerTrain} above owner ceiling ${owner.window.maxDiffLinesPerTrain}`,
        );
      } else {
        effectiveWindow.maxDiffLinesPerTrain = repo.window.maxDiffLinesPerTrain;
      }
    }
  }

  const effectivePathClassifiers: PathClassifiers = {
    testsOnly: repo.pathClassifiers?.testsOnly
      ? [...repo.pathClassifiers.testsOnly]
      : [...owner.risk.pathClassifiers.testsOnly],
    migrations: mergeUniqueStrings(owner.risk.pathClassifiers.migrations, repo.pathClassifiers?.migrations),
    criticalPaths: mergeUniqueStrings(owner.risk.pathClassifiers.criticalPaths, repo.pathClassifiers?.criticalPaths),
  };

  const effectivePrSource: ReleaseTrainPrSourceConfig = {
    ...owner.prSource,
    allowedAuthorAssociations: [...owner.prSource.allowedAuthorAssociations],
  };
  if (repo.prSource) {
    if (repo.prSource.enabled !== undefined) {
      if (!owner.prSource.enabled && repo.prSource.enabled) {
        refusedOverrides.push("prSource.enabled: repo attempted to enable prSource while owner has it disabled");
      } else {
        effectivePrSource.enabled = owner.prSource.enabled && repo.prSource.enabled;
      }
    }

    if (repo.prSource.skipVerifyIfUpToDate !== undefined) {
      if (!owner.prSource.skipVerifyIfUpToDate && repo.prSource.skipVerifyIfUpToDate) {
        refusedOverrides.push(
          "prSource.skipVerifyIfUpToDate: repo attempted to enable skipVerifyIfUpToDate while owner has it disabled",
        );
      } else {
        effectivePrSource.skipVerifyIfUpToDate =
          owner.prSource.skipVerifyIfUpToDate && repo.prSource.skipVerifyIfUpToDate;
      }
    }

    if (repo.prSource.reuseRequiredStatusOnSingleLot !== undefined) {
      const ownerAllows = owner.prSource.reuseRequiredStatusOnSingleLot === true;
      if (!ownerAllows && repo.prSource.reuseRequiredStatusOnSingleLot) {
        refusedOverrides.push(
          "prSource.reuseRequiredStatusOnSingleLot: repo attempted to enable reuseRequiredStatusOnSingleLot while owner has it disabled",
        );
      } else {
        effectivePrSource.reuseRequiredStatusOnSingleLot =
          ownerAllows && repo.prSource.reuseRequiredStatusOnSingleLot;
      }
    }

    if (repo.prSource.requireUpToDateBranch !== undefined) {
      if (owner.prSource.requireUpToDateBranch && !repo.prSource.requireUpToDateBranch) {
        refusedOverrides.push(
          "prSource.requireUpToDateBranch: repo attempted to relax requireUpToDateBranch below owner policy",
        );
      } else {
        effectivePrSource.requireUpToDateBranch =
          owner.prSource.requireUpToDateBranch || repo.prSource.requireUpToDateBranch;
      }
    }

    if (repo.prSource.scanIntervalSec !== undefined) {
      if (repo.prSource.scanIntervalSec < owner.prSource.scanIntervalSec) {
        refusedOverrides.push(
          `prSource.scanIntervalSec: repo attempted ${repo.prSource.scanIntervalSec} below owner floor ${owner.prSource.scanIntervalSec}`,
        );
      } else {
        effectivePrSource.scanIntervalSec = repo.prSource.scanIntervalSec;
      }
    }

    if (repo.prSource.idleScanIntervalSec !== undefined) {
      if (repo.prSource.idleScanIntervalSec < owner.prSource.idleScanIntervalSec) {
        refusedOverrides.push(
          `prSource.idleScanIntervalSec: repo attempted ${repo.prSource.idleScanIntervalSec} below owner floor ${owner.prSource.idleScanIntervalSec}`,
        );
      } else {
        effectivePrSource.idleScanIntervalSec = repo.prSource.idleScanIntervalSec;
      }
    }

    if (repo.prSource.allowedAuthorAssociations !== undefined) {
      const ownerAllowed = new Set(owner.prSource.allowedAuthorAssociations);
      const widened = repo.prSource.allowedAuthorAssociations.filter((assoc) => !ownerAllowed.has(assoc));
      if (widened.length > 0) {
        refusedOverrides.push(
          `prSource.allowedAuthorAssociations: repo attempted to widen beyond owner policy (${widened.join(", ")})`,
        );
      }
      const restricted: PrAuthorAssociation[] = [];
      const seen = new Set<PrAuthorAssociation>();
      for (const assoc of repo.prSource.allowedAuthorAssociations) {
        if (ownerAllowed.has(assoc) && !seen.has(assoc)) {
          seen.add(assoc);
          restricted.push(assoc);
        }
      }
      if (restricted.length > 0) {
        effectivePrSource.allowedAuthorAssociations = restricted;
      } else {
        effectivePrSource.enabled = false;
        refusedOverrides.push(
          "prSource.allowedAuthorAssociations: intersection with owner policy is empty; disabling prSource ingestion",
        );
      }
    }

    if (repo.prSource.label !== undefined) {
      effectivePrSource.label = repo.prSource.label;
    }
    if (repo.prSource.requiredStatus !== undefined) {
      effectivePrSource.requiredStatus = repo.prSource.requiredStatus;
    }
    if (repo.prSource.requiredStatusSources !== undefined) {
      refusedOverrides.push("prSource.requiredStatusSources: owner-only setting ignored from repo config");
    }
    if (repo.prSource.waitCiTimeoutMinutes !== undefined) {
      refusedOverrides.push("prSource.waitCiTimeoutMinutes: owner-only setting ignored from repo config");
    }
    if (repo.prSource.removeLabelOnEviction !== undefined) {
      effectivePrSource.removeLabelOnEviction = repo.prSource.removeLabelOnEviction;
    }
    if (repo.prSource.commentOnEviction !== undefined) {
      effectivePrSource.commentOnEviction = repo.prSource.commentOnEviction;
    }
    if (repo.prSource.postMergeNoticeDir !== undefined) {
      effectivePrSource.postMergeNoticeDir = repo.prSource.postMergeNoticeDir;
    }
    if (repo.prSource.maxConcurrentUpdates !== undefined) {
      const ownerMax = owner.prSource.maxConcurrentUpdates;
      if (ownerMax !== undefined && repo.prSource.maxConcurrentUpdates > ownerMax) {
        refusedOverrides.push(
          `prSource.maxConcurrentUpdates: repo attempted ${repo.prSource.maxConcurrentUpdates} above owner ceiling ${ownerMax}`,
        );
      } else {
        effectivePrSource.maxConcurrentUpdates = repo.prSource.maxConcurrentUpdates;
      }
    }
    if (repo.prSource.maxUpdateAttemptsPerPr !== undefined) {
      const ownerMax = owner.prSource.maxUpdateAttemptsPerPr;
      if (ownerMax !== undefined && repo.prSource.maxUpdateAttemptsPerPr > ownerMax) {
        refusedOverrides.push(
          `prSource.maxUpdateAttemptsPerPr: repo attempted ${repo.prSource.maxUpdateAttemptsPerPr} above owner ceiling ${ownerMax}`,
        );
      } else {
        effectivePrSource.maxUpdateAttemptsPerPr = repo.prSource.maxUpdateAttemptsPerPr;
      }
    }
    if (repo.prSource.waitAlertAfterMinutes !== undefined) {
      const ownerMin = owner.prSource.waitAlertAfterMinutes;
      if (ownerMin !== undefined && repo.prSource.waitAlertAfterMinutes > ownerMin) {
        refusedOverrides.push(
          `prSource.waitAlertAfterMinutes: repo attempted ${repo.prSource.waitAlertAfterMinutes} above owner ceiling ${ownerMin}`,
        );
      } else {
        effectivePrSource.waitAlertAfterMinutes = repo.prSource.waitAlertAfterMinutes;
      }
    }
    if (repo.prSource.updateCooldownSec !== undefined) {
      const ownerFloor = owner.prSource.updateCooldownSec;
      if (ownerFloor !== undefined && repo.prSource.updateCooldownSec < ownerFloor) {
        refusedOverrides.push(
          `prSource.updateCooldownSec: repo attempted ${repo.prSource.updateCooldownSec} below owner floor ${ownerFloor}`,
        );
      } else {
        effectivePrSource.updateCooldownSec = repo.prSource.updateCooldownSec;
      }
    }
    if (repo.prSource.onOutdated !== undefined) {
      effectivePrSource.onOutdated = repo.prSource.onOutdated;
    }
  }

  // Domain: owner pinning wins; repo may supply domain only when owner has not pinned one.
  let effectiveDomain = owner.domain;
  if (repo.domain !== undefined && repo.domain !== null) {
    if (owner.domain !== null && repo.domain !== owner.domain) {
      refusedOverrides.push(
        `domain: repo attempted "${repo.domain}" overriding owner domain "${owner.domain}"`,
      );
    } else if (owner.domain === null) {
      effectiveDomain = repo.domain;
    }
  }

  // HAR-642: ambiente e tempos de execução são estritamente SÓ do dono; se vierem no repo, são ignorados com aviso.
  if (repo.pathPrepend !== undefined) {
    refusedOverrides.push("pathPrepend: owner-only setting ignored from repo config");
  }
  if (repo.commandEnv !== undefined) {
    refusedOverrides.push("commandEnv: owner-only setting ignored from repo config");
  }
  if (repo.verifyTimeoutMs !== undefined) {
    refusedOverrides.push("verifyTimeoutMs: owner-only setting ignored from repo config");
  }
  if (repo.killGraceMs !== undefined) {
    refusedOverrides.push("killGraceMs: owner-only setting ignored from repo config");
  }
  // BBP-192: destino e limites da fila de avisos pós-fusão são estritamente SÓ do dono.
  if (repo.postMergeIntegratorNotice !== undefined) {
    refusedOverrides.push("postMergeIntegratorNotice: owner-only setting ignored from repo config");
  }
  if (repo.postMergeNoticeAlertAfterAttempts !== undefined) {
    refusedOverrides.push("postMergeNoticeAlertAfterAttempts: owner-only setting ignored from repo config");
  }
  if (repo.pendingMergeReconcileAlertAfterFailures !== undefined) {
    refusedOverrides.push("pendingMergeReconcileAlertAfterFailures: owner-only setting ignored from repo config");
  }
  if (repo.pendingPostMergeNoticesMaxQueue !== undefined) {
    refusedOverrides.push("pendingPostMergeNoticesMaxQueue: owner-only setting ignored from repo config");
  }
  // BBP-188: quando o dono definiu preMergeCommand/verifyCommand/publishCommand, o ficheiro do repositório não os substitui.
  if (owner.preMergeCommand !== null && repo.preMergeCommand !== undefined && !commandSpecsEqual(owner.preMergeCommand, repo.preMergeCommand)) {
    refusedOverrides.push("preMergeCommand: owner setting takes precedence over repo config");
  }
  if (owner.verifyCommand !== null && repo.verifyCommand !== undefined && !commandSpecsEqual(owner.verifyCommand, repo.verifyCommand)) {
    refusedOverrides.push("verifyCommand: owner setting takes precedence over repo config");
  }
  if (owner.publishCommand !== null && repo.publishCommand !== undefined && !commandSpecsEqual(owner.publishCommand, repo.publishCommand)) {
    refusedOverrides.push("publishCommand: owner setting takes precedence over repo config");
  }

  const rawOwner = (ownerConfig ?? {}) as Record<string, unknown>;
  const effectiveOutputTailLines =
    rawOwner.outputTailLines !== undefined ? owner.outputTailLines : (repo.outputTailLines ?? owner.outputTailLines);
  const effectiveLogMaxBytes =
    rawOwner.logMaxBytes !== undefined ? owner.logMaxBytes : (repo.logMaxBytes ?? owner.logMaxBytes);
  const effectiveLogMaxFiles =
    rawOwner.logMaxFiles !== undefined ? owner.logMaxFiles : (repo.logMaxFiles ?? owner.logMaxFiles);

  const config = ReleaseTrainRepoConfigSchema.parse({
    ...owner,
    mode: effectiveMode,
    paused: effectivePaused,
    domain: effectiveDomain,
    targetBranch: owner.targetBranch,
    remote: owner.remote,
    configSource: owner.configSource,
    window: effectiveWindow,
    risk: {
      ...owner.risk,
      pathClassifiers: effectivePathClassifiers,
    },
    preMergeGuards: mergeByIdOwnerWins(owner.preMergeGuards, repo.preMergeGuards),
    preMergeCommand: owner.preMergeCommand ?? repo.preMergeCommand ?? null,
    autoIntegrationSwitchPath: owner.autoIntegrationSwitchPath ?? repo.autoIntegrationSwitchPath ?? null,
    excludeMigrationPaths: mergeUniqueStrings(owner.excludeMigrationPaths, repo.excludeMigrationPaths),
    postMergeIntegratorNotice: owner.postMergeIntegratorNotice ?? null,
    postMergeNoticeAlertAfterAttempts: owner.postMergeNoticeAlertAfterAttempts,
    pendingMergeReconcileAlertAfterFailures: owner.pendingMergeReconcileAlertAfterFailures,
    pendingMergeReconcileMaxAttempts: owner.pendingMergeReconcileMaxAttempts,
    pendingPostMergeNoticesMaxQueue: owner.pendingPostMergeNoticesMaxQueue,
    requirePreMergeGuards: owner.requirePreMergeGuards || (repo.requirePreMergeGuards ?? false),
    blackoutWindows: mergeByIdOwnerWins(owner.blackoutWindows, repo.blackoutWindows),
    verifyCommand: owner.verifyCommand ?? repo.verifyCommand ?? null,
    verifyTimeoutMs: owner.verifyTimeoutMs,
    killGraceMs: owner.killGraceMs,
    pathPrepend: [...owner.pathPrepend],
    commandEnv: { ...owner.commandEnv },
    secretEnvNamePatterns: mergeUniqueStrings(owner.secretEnvNamePatterns, repo.secretEnvNamePatterns),
    outputTailLines: effectiveOutputTailLines,
    logMaxBytes: effectiveLogMaxBytes,
    logMaxFiles: effectiveLogMaxFiles,
    publishCommand: owner.publishCommand ?? repo.publishCommand ?? null,
    deployProd: owner.deployProd ?? repo.deployProd ?? null,
    smokeConfig: owner.smokeConfig ?? repo.smokeConfig ?? null,
    prSource: effectivePrSource,
  });

  return { config, refusedOverrides };
}
