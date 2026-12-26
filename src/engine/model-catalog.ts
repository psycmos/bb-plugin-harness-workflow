import { z } from "zod";
import { DEFAULT_MODELS, DEFAULT_TEAM_TEMPLATES, H4_SCHEDULING_DEFAULTS } from "./catalog-data";
import { reasoningLevelSchema, roleIdSchema, teamTemplateSchema, type CatalogModel, type ModelClass, type RoleId, type TeamTemplate } from "./types";

export const GENERIC_INTAKE_STATUS_VALUES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
] as const;
export type GenericIntakeStatus = (typeof GENERIC_INTAKE_STATUS_VALUES)[number];

export const GENERIC_INTAKE_ORDER_VALUES = [
  "priority_then_oldest",
  "oldest_first",
  "priority_then_newest",
] as const;
export type GenericIntakeOrder = (typeof GENERIC_INTAKE_ORDER_VALUES)[number];

export const INTAKE_TRIAGE_MODE_VALUES = ["off", "shadow", "apply"] as const;
export type IntakeTriageMode = (typeof INTAKE_TRIAGE_MODE_VALUES)[number];

const STRICT_ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export function isStrictIsoDateTime(value: string): boolean {
  const trimmed = value.trim();
  if (!STRICT_ISO_DATE_TIME_RE.test(trimmed)) return false;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return false;
  const [datePart] = trimmed.split("T");
  const [year, month, day] = datePart!.split("-").map(Number);
  const check = new Date(Date.UTC(year!, month! - 1, day!));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month! - 1 &&
    check.getUTCDate() === day
  );
}

export function normalizeGenericIntakeRootPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  // Apenas caminhos POSIX absolutos (recusa Windows C:\x, UNC \\servidor\x e relativos)
  if (!trimmed.startsWith("/") || trimmed.includes("\\")) return null;
  const rawSegments = trimmed.split("/");
  // Recusa segmentos "." e ".." em qualquer posição (inclui "/.", "/./", "/.//", "/a/../b")
  if (rawSegments.some((seg) => seg === "." || seg === "..")) return null;
  const segments = rawSegments.filter(Boolean);
  // Recusa a raiz do sistema ("/", "//") e caminhos de topo com menos de 2 segmentos (ex.: "/tmp", "/projects")
  if (segments.length < 2) return null;
  return `/${segments.join("/")}`;
}

export function isCleanAbsoluteRootPath(value: string): boolean {
  return normalizeGenericIntakeRootPath(value) !== null;
}

export const GENERIC_INTAKE_DENIED_HOME_SUBDIRS = [
  ".ssh",
  ".bb",
  ".gnupg",
  ".aws",
  ".config",
  ".claude",
] as const;

export const GENERIC_INTAKE_DENIED_SYSTEM_ROOTS = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/var/run",
  "/run/secrets",
] as const;

function normalizePosixHomeDir(home: string | null | undefined): string | null {
  if (typeof home !== "string" || !home.startsWith("/") || home.includes("\\") || /[\x00-\x1f\x7f]/.test(home)) {
    return null;
  }
  return home.replace(/\/+$/, "") || "/";
}

/** Lista negra base (HAR-695), pura e segura para o browser (sem módulos Node).
 * No servidor, `getHostGenericIntakeDeniedRoots()` constrói as raízes da home com `node:os.homedir()` e `node:path.join()`. */
export function buildGenericIntakeDeniedRoots(home: string | null = null): string[] {
  const normalizedHome = normalizePosixHomeDir(home);
  const homeRoots = normalizedHome
    ? GENERIC_INTAKE_DENIED_HOME_SUBDIRS.map((dir) => (normalizedHome === "/" ? `/${dir}` : `${normalizedHome}/${dir}`))
    : [];
  return [...homeRoots, ...GENERIC_INTAKE_DENIED_SYSTEM_ROOTS];
}

/** Raízes de sistema portáteis (sempre disponíveis mesmo no browser antes do estado do servidor). */
export const DEFAULT_GENERIC_INTAKE_DENIED_ROOTS: readonly string[] = Object.freeze([
  ...GENERIC_INTAKE_DENIED_SYSTEM_ROOTS,
]);

const GENERIC_INTAKE_SECRET_SEGMENT_RE =
  /^(?:\.ssh|\.gnupg|\.aws|\.bb|secrets|\.env(?:\.[\w.-]*)?|\.credentials\.json|auth\.json|hosts\.yml)$/i;

/** Raiz negada: caminho POSIX absoluto limpo (sem "." nem ".."), qualquer profundidade excepto "/". */
export function canonicalDeniedRoot(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed) || !trimmed.startsWith("/") || trimmed.includes("\\")) return null;
  const rawSegments = trimmed.split("/");
  if (rawSegments.some((seg) => seg === "." || seg === "..")) return null;
  const segments = rawSegments.filter(Boolean);
  if (segments.length < 1) return null;
  return `/${segments.join("/")}`;
}

/** Caminho coberto pela lista negra (base + extras), por segmento secreto ou pela própria home/raízes de topo. */
export function isDeniedGenericIntakePath(
  canonicalPath: string,
  extraDeniedRoots: readonly string[] = [],
  home: string | null = null,
): boolean {
  if (!canonicalPath.startsWith("/")) return true;
  const segments = canonicalPath.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const normalizedHome = normalizePosixHomeDir(home);
  if (canonicalPath === "/home" || (normalizedHome !== null && canonicalPath === normalizedHome)) return true;
  if (segments.some((seg) => GENERIC_INTAKE_SECRET_SEGMENT_RE.test(seg))) return true;
  for (const denied of [...buildGenericIntakeDeniedRoots(normalizedHome), ...extraDeniedRoots]) {
    if (denied === "/") return true;
    if (canonicalPath === denied || canonicalPath.startsWith(`${denied}/`)) return true;
  }
  return false;
}

export const executionPolicyFields = z.strictObject({
  dualReview: z.boolean(),
  dualReviewOnRework: z.boolean(),
  maxSlots: z.int().min(1).max(16),
  batchMinTasks: z.int().min(1).max(10),
  batchMaxTasks: z.int().min(1).max(12),
  batchMaxWaitMinutes: z.int().min(1).max(30),
  maxReworkAttempts: z.int().min(1).max(5),
  intakeBatchSize: z.int().min(1).max(12),
  intakeMaxWaitMinutes: z.int().min(1).max(30),
  maxWorkerFindingsPerUnit: z.int().min(1).max(20),
  maxWorkerLedgerKb: z.int().min(8).max(128),
  maxBusinessVisits: z.int().min(2).max(8),
  arbitroExtraVisits: z.int().min(0).max(4),
  maxWorkerRetries: z.int().min(1).max(6),
  maxReviewFallbacks: z.int().min(1).max(4),
  defaultChunkMax: z.int().min(1).max(6),
  defaultMaxRuns: z.int().min(1).max(6),
  launchTimeoutSeconds: z.int().min(60).max(600),
  harnessCliTimeoutSeconds: z.int().min(1).max(60),
  harnessCliMaxKb: z.int().min(64).max(8192),
  baseMeasureBudgetSeconds: z.int().min(120).max(1200),
  baseLockWaitSeconds: z.int().min(60).max(600),
  baseQueueMarginSeconds: z.int().min(5).max(120),
  gcMinFreeGb: z.int().min(20).max(500),
  gcMaxEffects: z.int().min(5).max(50),
  gcPressureMaxEffects: z.int().min(20).max(200),
  gcGraceMinutes: z.int().min(5).max(120),
  gcPressureGraceMinutes: z.int().min(1).max(30),
  gcPeriodicAgeHours: z.int().min(1).max(168),
  diskPreemptiveCleanGb: z.int().min(55).max(150),
  cleanExternalWorktreesOnIdle: z.boolean(),
  intakeConfidenceMin: z.number().min(0.3).max(0.95),
  intakeAutoLaunch: z.boolean(),
  loopDescobertas: z.boolean(),
  loopMaxAttempts: z.int().min(1).max(3),
  loopCooldownMinutes: z.int().min(30).max(1440),
  loopMaxDepth: z.int().min(1).max(3),
  loopMaxActiveItems: z.int().min(1).max(4),
  autofillMaxDispatchesPerTurn: z.int().min(1).max(6),
  blockOnCoupledTestPin: z.boolean(),
  genericIntakeEnabled: z.boolean(),
  genericIntakeStatuses: z
    .array(z.enum(GENERIC_INTAKE_STATUS_VALUES))
    .min(1, "genericIntakeStatuses deve ter pelo menos um estado válido")
    .transform((items) => [...new Set(items)]),
  genericIntakeLabel: z
    .string()
    .trim()
    .min(1, "genericIntakeLabel não pode ficar vazio")
    .max(64, "genericIntakeLabel tem no máximo 64 caracteres")
    .regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/, "genericIntakeLabel tem caracteres inválidos"),
  genericIntakeOrder: z.enum(GENERIC_INTAKE_ORDER_VALUES),
  genericIntakeCutoffAt: z
    .string()
    .trim()
    .refine(isStrictIsoDateTime, "genericIntakeCutoffAt deve ser uma data/hora ISO-8601 válida (ex.: 2026-12-18T00:00:00Z)")
    .nullable(),
  genericIntakeMaxPerCycle: z.int().min(1).max(10),
  genericIntakeAllowedRoots: z
    .array(
      z
        .string()
        .trim()
        .min(1, "Cada raiz em genericIntakeAllowedRoots não pode ficar vazia")
        .refine(isCleanAbsoluteRootPath, "Cada raiz em genericIntakeAllowedRoots tem de ser um caminho absoluto sem '..'"),
    )
    .transform((items) => [...new Set(items)]),
  genericIntakeDeniedRoots: z
    .array(
      z
        .string()
        .trim()
        .min(1, "Cada raiz em genericIntakeDeniedRoots não pode ficar vazia")
        .refine((value) => canonicalDeniedRoot(value) !== null, "Cada raiz em genericIntakeDeniedRoots tem de ser um caminho absoluto sem '..'"),
    )
    // Invariante aditiva: preserva a ordem recebida (ex.: raízes da home vindas do servidor) e garante as raízes de sistema.
    .transform((items) => {
      const canonical = items.map((item) => canonicalDeniedRoot(item)!);
      const missingSystem = DEFAULT_GENERIC_INTAKE_DENIED_ROOTS.filter((root) => !canonical.includes(root));
      return [...new Set([...canonical, ...missingSystem])];
    }),

  intakeTriageMode: z.enum(INTAKE_TRIAGE_MODE_VALUES),
  intakeTriageConfidenceMin: z.number().min(0.3).max(0.95),
  intakeTriageMaxPerCycle: z.int().min(1).max(10),
  intakeUrgentMaxPerDayPerProject: z.int().min(0).max(50),
});

export const executionPolicySchema = executionPolicyFields.refine(
  ({ batchMinTasks, batchMaxTasks }) => batchMaxTasks >= batchMinTasks,
  { path: ["batchMaxTasks"], message: "batchMaxTasks must be at least batchMinTasks" },
);

export type ExecutionPolicy = z.infer<typeof executionPolicySchema>;

export const DEFAULT_EXECUTION_POLICY: Readonly<ExecutionPolicy> = {
  dualReview: false,
  dualReviewOnRework: false,
  maxSlots: 10,
  batchMinTasks: 4,
  batchMaxTasks: 6,
  batchMaxWaitMinutes: 6,
  maxReworkAttempts: 2,
  intakeBatchSize: 4,
  intakeMaxWaitMinutes: 5,
  maxWorkerFindingsPerUnit: 8,
  maxWorkerLedgerKb: 32,
  maxBusinessVisits: 4,
  arbitroExtraVisits: 2,
  maxWorkerRetries: 4,
  maxReviewFallbacks: 2,
  defaultChunkMax: 4,
  defaultMaxRuns: 4,
  launchTimeoutSeconds: 180,
  harnessCliTimeoutSeconds: 10,
  harnessCliMaxKb: 1024,
  baseMeasureBudgetSeconds: 600,
  baseLockWaitSeconds: 280,
  baseQueueMarginSeconds: 5,
  gcMinFreeGb: 100,
  gcMaxEffects: 20,
  gcPressureMaxEffects: 100,
  gcGraceMinutes: 20,
  gcPressureGraceMinutes: 5,
  gcPeriodicAgeHours: 24,
  diskPreemptiveCleanGb: 75,
  cleanExternalWorktreesOnIdle: true,
  intakeConfidenceMin: 0.6,
  intakeAutoLaunch: false,
  loopDescobertas: false,
  loopMaxAttempts: 2,
  loopCooldownMinutes: 360,
  loopMaxDepth: 3,
  loopMaxActiveItems: 2,
  autofillMaxDispatchesPerTurn: 3,
  blockOnCoupledTestPin: true,
  genericIntakeEnabled: false,
  genericIntakeStatuses: ["todo"],
  genericIntakeLabel: "loop:elegivel",
  genericIntakeOrder: "priority_then_oldest",
  genericIntakeCutoffAt: null,
  genericIntakeMaxPerCycle: 2,
  genericIntakeAllowedRoots: [],
  genericIntakeDeniedRoots: [...DEFAULT_GENERIC_INTAKE_DENIED_ROOTS],

  intakeTriageMode: "off",
  intakeTriageConfidenceMin: 0.6,
  intakeTriageMaxPerCycle: 2,
  intakeUrgentMaxPerDayPerProject: 3,
};

export type ExecutionPolicySource = "default" | "stored";
export type ExecutionPolicySources = Record<keyof ExecutionPolicy, ExecutionPolicySource>;

const discoveryProjectFields = z.strictObject({
  prefix: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9]{1,9}$/, "prefix must match ^[A-Z][A-Z0-9]{1,9}$"),
  enabled: z.boolean(),
  bbProjectId: z.string().regex(/^[a-z0-9_-]{3,64}$/, "bbProjectId must match ^[a-z0-9_-]{3,64}$").nullable(),
  repo: z.string().trim().min(1, "repo must not be blank").refine((value) => /^(?:\/|[A-Za-z]:[\\/])/.test(value), "repo must be an absolute path").nullable(),
  verifyCmdDefault: z.string().nullable(),
  note: z.string().max(240).optional(),
});

/** Fail-closed: an enabled discovery project must say which BB project and repository it targets. */
export const discoveryProjectSchema = discoveryProjectFields.superRefine((project, ctx) => {
  if (!project.enabled) return;
  if (project.bbProjectId === null) ctx.addIssue({ code: "custom", path: ["bbProjectId"], message: "bbProjectId is required when enabled" });
  if (project.repo === null) ctx.addIssue({ code: "custom", path: ["repo"], message: "repo is required when enabled" });
});
export const discoveryProjectInputSchema = discoveryProjectFields.partial({
  enabled: true, bbProjectId: true, repo: true, verifyCmdDefault: true,
});
export type DiscoveryProjectConfig = z.infer<typeof discoveryProjectSchema>;
export type DiscoveryProjectsConfig = Record<string, DiscoveryProjectConfig>;

export const schedulingTemplateSchema = teamTemplateSchema.extend({
  scheduling: z.strictObject({
    peixe: z.string().min(1),
    revisor: z.string().min(1),
    coordenador: z.string().min(1),
    integrador: z.string().min(1),
    executorReserveOnly: z.array(z.string().min(1)),
    reasoningByModel: z.record(z.string(), reasoningLevelSchema),
    serviceTierByProvider: z.record(z.string(), z.literal("fast")),
  }),
});

export function withSchedulingPolicy(template: TeamTemplate): z.infer<typeof schedulingTemplateSchema> {
  const { worker, reviewer, coordinator, integrator } = template.roles;
  return {
    ...template,
    scheduling: {
      peixe: worker, revisor: reviewer, coordenador: coordinator, integrador: integrator,
      ...H4_SCHEDULING_DEFAULTS,
      executorReserveOnly: [...H4_SCHEDULING_DEFAULTS.executorReserveOnly],
    },
  };
}

const legacyTemplateModels = new Set([
  "codex/gpt-5.4-mini", "codex/gpt-5.4", "claude-code/claude-sonnet-4-6", "claude-code/claude-opus-4-6",
  "acp-opencode/google/gemini-3-flash-preview", "acp-opencode/google/gemini-3.1-pro-preview",
  "acp-opencode/ollama/qwen3-coder",
]);

const SUPERSEDED_MODEL_IDS: ReadonlyMap<string, string> = new Map([
  ["codex/gpt-6.2-astra", "codex/gpt-6.3-astra"],
]);

/**
 * Resolves a superseded legacy model ID to its canonical successor only when
 * the legacy ID is absent from `knownIds` and the successor is present.
 */
export function resolveSupersededModelId(modelId: string, knownIds: ReadonlySet<string>): string {
  if (knownIds.has(modelId)) return modelId;
  const successor = SUPERSEDED_MODEL_IDS.get(modelId);
  return successor && knownIds.has(successor) ? successor : modelId;
}

export function isOrchestratorAliasModel(model: string): boolean {
  return /(?:^|[\W_])orchestrator(?:$|[\W_])/i.test(model);
}

export function isUnversionedAliasModel(model: string): boolean {
  const leaf = (model.split("/").at(-1) ?? model).trim();
  if (!leaf) return true;
  if (/\[|\]/.test(leaf)) return true;
  return /^(?:opus|sonnet|haiku)$/i.test(leaf);
}

export function isCodingCatalogModel(model: CatalogModel): boolean {
  if (isOrchestratorAliasModel(model.model) || isOrchestratorAliasModel(model.id)) return false;
  return model.tiers.length > 0 || model.reviewerTiers.length > 0;
}

export type DiscoveredModel = string | ({
  model: string;
  label?: string;
  displayName?: string;
  supportedReasoningEfforts?: readonly (string | { reasoningEffort: string })[];
  defaultReasoningEffort?: string;
  supportedServiceTiers?: readonly (string | { id: string })[];
} & ({ provider: string } | { providerId: string }));

function normalizeDiscoveredCapabilities(item: Exclude<DiscoveredModel, string>): Pick<
  CatalogModel,
  "supportedReasoningEfforts" | "defaultReasoningEffort" | "supportedServiceTiers"
> {
  const extract = (raw: readonly (string | Record<string, string>)[] | undefined, key: "reasoningEffort" | "id") => {
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of raw) {
      const value = typeof entry === "string" ? entry.trim() : typeof entry?.[key] === "string" ? entry[key].trim() : "";
      if (value && !seen.has(value)) {
        seen.add(value);
        out.push(value);
      }
    }
    return out;
  };
  const supportedReasoningEfforts = extract(item.supportedReasoningEfforts, "reasoningEffort");
  const defaultReasoningEffort = typeof item.defaultReasoningEffort === "string" && item.defaultReasoningEffort.trim()
    ? item.defaultReasoningEffort.trim()
    : undefined;
  const supportedServiceTiers = extract(item.supportedServiceTiers, "id");
  return {
    ...(supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
    ...(supportedServiceTiers !== undefined ? { supportedServiceTiers } : {}),
  };
}

export function parseModelVersion(model: string): number[] {
  const tokens = (model.split("/").at(-1) ?? "")
    .replace(/(^|[-_:])(?:19\d{2}|[2-9]\d{3})[-.]\d{2}[-.]\d{2}(?=$|[-_.:])/g, "$1date")
    .replace(/(^|[-_:])\d+(?:\.\d+)?[btk](?=$|[-_.:])/gi, "$1params")
    .split(/[-_.:]/);
  const version: number[] = [];
  for (const token of tokens) {
    // A major can be attached to a family name or a v prefix. Subsequent
    // components must be numeric, so variant suffixes end the release tuple.
    const digits = (version.length === 0 ? /^(?:[a-z]+)?(\d+)$/i : /^(\d+)$/).exec(token)?.[1];
    if (!digits || digits.length > 8 || Number(digits) >= 1900) {
      if (version.length) break;
      continue;
    }
    version.push(Number(digits));
  }
  return version;
}

export function compareModelVersions(a: string, b: string): number {
  const left = parseModelVersion(a);
  const right = parseModelVersion(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

const nativeProviders = new Map([
  ["anthropic", ["claude-code"]],
  ["openai", ["codex"]],
  ["google", ["acp-antigravity", "gemini-cli", "google"]],
  ["zai", ["zai-coding-plan", "acp-opencode-zai"]],
  ["xai", ["acp-grok", "xai"]],
  ["open-weights", ["ollama", "nvidia", "acp-opencode"]],
]);

export function isNativeProviderForLab(provider: string, lab: string): boolean {
  return nativeProviders.get(lab)?.includes(provider) ?? false;
}

function isNonCodingMediaModel(model: string): boolean {
  return /(?:^|[\W_])(?:whisper|flux|tts|image|video|voice|paligemma|speaker-detection|safety-guard|content-safety|bevformer|sparsedrive|streampetr|embedding|rerank|studiovoice|riva-translate[\w.-]*)(?:$|[\W_])/i.test(model);
}

function isReviewerOnlyAstraModel(model: string): boolean {
  return /(?:^|[\W_])astra(?:$|[\W_])/i.test(model);
}

function modelLab(provider: string, model: string): string {
  if (provider === "codex") return "openai";
  if (provider === "claude-code") return "anthropic";

  const identity = model.toLowerCase();
  if (/^(?:(?:openrouter\/)?openai\/|gpt-|o[134](?:-|$))/.test(identity)) return "openai";
  if (/^(?:(?:openrouter\/)?anthropic\/|claude-)/.test(identity)) return "anthropic";
  if (/(?:^|\/)(?:google\/|gemini-)/.test(identity)) return "google";
  if (/(?:^|\/)(?:glm-|zai-coding-plan(?:\/|$)|z-ai\/)/.test(identity)) return "zai";
  if (/(?:^|\/)grok-/.test(identity)) return "xai";
  if (/(?:^|\/)(?:qwen|llama|deepseek|kimi|mistral|minimax|nemotron|horizon)(?:$|[\d./_-])/.test(identity)) return "open-weights";
  return "unknown";
}

function inferredClass(lab: string, model: string): ModelClass {
  if (lab === "unknown") return "balanced";
  if (/(?:^|[\W_])(?:mini|nano|haiku|flash|lite|hydrogen|luna|lightning)(?:$|[\W_])/i.test(model)) return "fast";
  if (/(?:^|[\W_])(?:opus|pro|astra|sol|neon|ultra|max)(?:$|[\W_])/i.test(model)) return "frontier";
  return "balanced";
}

type ModelEligibility = Pick<CatalogModel, "tiers" | "reviewerTiers" | "qualityScore" | "quotaBurn">;

const codingEligibility: Record<ModelClass, ModelEligibility> = {
  fast: { tiers: ["T1", "T2"], reviewerTiers: ["T1"], qualityScore: 72, quotaBurn: 2 },
  balanced: { tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"], qualityScore: 84, quotaBurn: 4 },
  frontier: { tiers: ["T1", "T2", "T3"], reviewerTiers: ["T1", "T2", "T3"], qualityScore: 90, quotaBurn: 6 },
};

// Keep discovery provenance separate from the public model schema. A bundled
// entry can be live without becoming an inferred (dynamic) model.
const discoveredBundledModels = new WeakSet<CatalogModel>();

export function mergeDynamicModels(
  baseModels: readonly CatalogModel[],
  discovered: readonly DiscoveredModel[],
): CatalogModel[] {
  const merged = new Map<string, CatalogModel>();
  for (const entry of baseModels) {
    if (!merged.has(entry.id)) merged.set(entry.id, entry);
  }

  for (const item of discovered) {
    const separator = typeof item === "string" ? item.indexOf("/") : -1;
    if (typeof item === "string" && separator < 1) continue;
    const provider = (typeof item === "string"
      ? item.slice(0, separator)
      : "provider" in item ? item.provider : item.providerId).trim();
    const model = (typeof item === "string" ? item.slice(separator + 1) : item.model).trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(provider) || !model || /\s|^\/|\/$/.test(model)) continue;

    const id = `${provider}/${model}`;
    const capabilities = typeof item === "string" ? {} : normalizeDiscoveredCapabilities(item);
    const bundled = merged.get(id);
    if (bundled) {
      const hasCapabilities = Object.keys(capabilities).length > 0;
      if ((!bundled.dynamic && !discoveredBundledModels.has(bundled)) || hasCapabilities) {
        const live = { ...bundled, ...capabilities };
        if (!bundled.dynamic) discoveredBundledModels.add(live);
        merged.set(id, live);
      }
      continue;
    }

    const nonCoding = isNonCodingMediaModel(model);
    const lab = nonCoding ? "unknown" : modelLab(provider, model);
    const modelClass = inferredClass(lab, model);
    const reviewerOnlyAstra = !nonCoding && isReviewerOnlyAstraModel(model);
    const eligibility: ModelEligibility = nonCoding
      ? { tiers: [], reviewerTiers: [], qualityScore: 0, quotaBurn: 5 }
      : reviewerOnlyAstra
        ? lab === "unknown"
          ? { tiers: [], reviewerTiers: [], qualityScore: 5, quotaBurn: 5 }
          : { ...codingEligibility[modelClass], tiers: [], reviewerTiers: ["T1", "T2", "T3"] }
        : lab === "unknown"
          ? { tiers: ["T1"], reviewerTiers: [], qualityScore: 5, quotaBurn: 5 }
          : codingEligibility[modelClass];
    merged.set(id, {
      id, provider, model, lab, modelClass, ...eligibility,
      label: (typeof item === "string" ? undefined : (item.label ?? item.displayName)?.trim()) || model,
      usageNote: { en: "Discovered from a configured provider.", pt: "Descoberto num fornecedor configurado." },
      whenToUse: nonCoding
        ? { en: "Specialized non-coding tasks.", pt: "Tarefas especializadas fora de programação." }
        : reviewerOnlyAstra
          ? lab === "unknown"
            ? { en: "Planning or integration only once lab provenance is verified.", pt: "Apenas planeamento ou integração após verificar o laboratório." }
            : { en: "Planning, review, and integration only.", pt: "Apenas planeamento, revisão e integração." }
          : lab === "unknown"
            ? { en: "Trial runs on scoped T1 tasks.", pt: "Ensaios em tarefas T1 delimitadas." }
            : { en: "Implementation or review at the eligible tiers.", pt: "Implementação ou revisão nos níveis elegíveis." },
      whenNotToUse: nonCoding
        ? { en: "Code authoring or review.", pt: "Implementação ou revisão de código." }
        : reviewerOnlyAstra
          ? { en: "Code authoring or implementation tasks.", pt: "Implementação ou autoria de código." }
          : { en: "Tasks outside the eligible tiers.", pt: "Tarefas fora dos níveis elegíveis." },
      dynamic: true,
      ...capabilities,
    });
  }
  return [...merged.values()];
}

type ConfigurableRole = "director" | "planner";
export type RolePolicy = Record<Exclude<RoleId, "firstMate" | ConfigurableRole>, CatalogModel>
  & Partial<Record<ConfigurableRole, CatalogModel>>;

const teamRoles = roleIdSchema.exclude(["firstMate", "director", "planner"]).options;
const classPreference: Record<ModelClass, readonly ModelClass[]> = {
  fast: ["fast", "balanced", "frontier"],
  balanced: ["balanced", "frontier", "fast"],
  frontier: ["frontier", "balanced", "fast"],
};

function modelFamily(model: string): string | undefined {
  return /(?:^|[-_])(?:sonnet|opus|haiku|gpt|gemini|qwen)(?=$|[-_\d])/i
    .exec(model.split("/").at(-1) ?? "")?.[0].replace(/^[-_]/, "").toLowerCase();
}

export function resolveTeamTemplates(
  catalog: readonly CatalogModel[],
  liveModels?: readonly CatalogModel[],
  baseTemplates: readonly TeamTemplate[] = DEFAULT_TEAM_TEMPLATES,
): TeamTemplate[] {
  const liveCoding = (liveModels ?? catalog.filter((m) => m.dynamic || discoveredBundledModels.has(m)))
    .filter((m) => isCodingCatalogModel(m) && m.lab !== "unknown" && !legacyTemplateModels.has(m.id)
      && !/(?:^|\/)claude-fable-/i.test(m.model));
  const templates = structuredClone([...baseTemplates]);
  if (!liveCoding.length) return templates;

  const models = new Map([...DEFAULT_MODELS, ...catalog].map((m) => [m.id, m]));
  return templates.map((template) => {
    const usedLabs = new Set<string>();
    const crossLabRoles: typeof teamRoles = [];
    function select(role: typeof teamRoles[number], candidates: readonly CatalogModel[], crossLab: boolean) {
      const intent = models.get(template.roles[role]);
      const classes = classPreference[intent?.modelClass ?? "balanced"];
      const family = intent && modelFamily(intent.model);
      const familyMatch = (m: CatalogModel) => Number(
        (family === "sonnet" || family === "opus" || family === "haiku") && modelFamily(m.model) === family,
      );
      const native = (m: CatalogModel) => Number(isNativeProviderForLab(m.provider, m.lab));
      const crossLabRank = (a: CatalogModel, b: CatalogModel) =>
        Number(usedLabs.has(a.lab)) - Number(usedLabs.has(b.lab)) ||
        (classes[0] === "fast" || template.profile === "economy" ? a.quotaBurn - b.quotaBurn
          : classes[0] === "frontier" ? b.qualityScore - a.qualityScore : 0);
      const [best] = [...candidates].sort((a, b) =>
        Number(b.id === intent?.id) - Number(a.id === intent?.id) ||
        classes.indexOf(a.modelClass) - classes.indexOf(b.modelClass) ||
        (crossLab ? crossLabRank(a, b) : 0) ||
        familyMatch(b) - familyMatch(a) ||
        native(b) - native(a) ||
        compareModelVersions(b.model, a.model) ||
        b.qualityScore - a.qualityScore ||
        a.id.localeCompare(b.id),
      );
      template.roles[role] = best.id;
      usedLabs.add(best.lab);
    }

    function candidatesFor(role: typeof teamRoles[number]) {
      return liveCoding.filter((m) => {
        if (role === "reviewer") return m.reviewerTiers.length > 0;
        if (H4_SCHEDULING_DEFAULTS.executorReserveOnly.includes(m.id)) return false;
        if ((role === "integrator" || role === "arbiter") && m.id === template.roles[role]) return true;
        return m.tiers.length > 0;
      });
    }

    // Coordination is a fixed policy. Other roles prefer eligible live models.
    usedLabs.add(models.get(template.roles.coordinator)?.lab ?? "");
    for (const role of teamRoles) {
      if (role === "coordinator") continue;
      const lab = models.get(template.roles[role])?.lab;
      const sameLab = candidatesFor(role).filter((m) => m.lab === lab);
      if (sameLab.length) select(role, sameLab, false);
      else crossLabRoles.push(role);
    }
    for (const role of crossLabRoles) {
      const candidates = candidatesFor(role);
      if (candidates.length) select(role, candidates, true);
    }
    return template;
  });
}

export function getEffectiveRolePolicy(
  catalog: readonly CatalogModel[],
  templateId: string,
  overrides: Partial<Record<RoleId, string>> = {},
  templates: readonly TeamTemplate[] = DEFAULT_TEAM_TEMPLATES,
): RolePolicy {
  const template = templates.find(({ id }) => id === templateId);
  if (!template) throw new Error(`Unknown team template: ${templateId}`);

  for (const role of Object.keys(overrides)) {
    if (!roleIdSchema.safeParse(role).success) throw new Error(`Unknown role: ${role}`);
    if (role === "firstMate" && overrides.firstMate !== undefined) {
      throw new Error("firstMate is a manual selection");
    }
  }

  const models = new Map(catalog.map((entry) => [entry.id, entry]));
  const policy = {} as RolePolicy;
  for (const role of teamRoles) {
    const modelId = overrides[role] ?? template.roles[role];
    const entry = models.get(modelId);
    if (!entry) throw new Error(`Model unavailable for ${role}: ${modelId}`);
    policy[role] = entry;
  }
  for (const role of ["director", "planner"] as const) {
    const id = overrides[role] ?? template.roles[role];
    if (id !== undefined) policy[role] = models.get(id);
  }
  return policy;
}
