import { constants, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { AttentionKindSchema, AttentionSeveritySchema, type AttentionItem, type AttentionOption } from "../attention";
import { normalizeExcludedProviders, profileIdSchema } from "../engine";
import { executionPolicyFields } from "../engine/model-catalog";
import { PROMPT_TEMPLATE_MAX_BYTES } from "../engine/prompt-templates";
import { SkillsRequestV1Schema, SkillsResultV1Schema } from "../engine/skill-policy";
import { ReceiptUnitReviewSchema } from "../auditor";
import { DispatchManifestSchema } from "../dispatch/types";
import { NativeHarvestStatusSchema } from "../server/storage";
import { CapacityDecideInputSchema, type CapacityService } from "../server/capacity-service";
import { routingCliCommands, runRoutingCli } from "../delivery-routing/cli";
import { NodeConfigInputSchema } from "../server/nodes-store";
import { ContextOperationKindSchema, ContextPolicySchema } from "../watchdog/types";
import { GuardModeSchema } from "../guard";
import {
  applyReleaseTrainPreset,
  createDefaultRepoConfig,
  IntegrationStrategySchema,
  ReleaseTrainConfigSourceSchema,
  ReleaseTrainModeSchema,
  ReleaseTrainPresetIdSchema,
  ReleaseTrainRepoConfigSchema,
  type DeliveryExecutor,
} from "../release-train/schema";
import type { createHarnessService } from "../../server";

type Service = ReturnType<typeof createHarnessService>;
export const MAX_PLAN_SIZE = 256_000;

export interface HarnessCliDeps {
  service: Pick<Service,
    "get_overview" | "decisor_triage" | "plan_validate" | "plan_assign" | "team_get" |
    "team_set_dual_review" | "team_set_execution_policy" | "team_list_discovery_projects" |
    "team_upsert_discovery_project" | "team_delete_discovery_project" | "team_reset_discovery_projects" | "team_set_cascade" | "team_reset_cascades" |
    "guard_get" | "guard_update_config" | "checkGuard" | "diagnostics" |
    "attention_list" | "attention_add" | "attention_resolve" | "attention_clear_resolved" |
    "watchdog_get" | "watchdog_update_config" | "watchdog_check" |
    "dispatch_prepare" | "dispatch_execute" | "dispatch_harvest" | "compliance_status" | "compliance_record_review" | "compliance_archive_receipt" | "compliance_close_receipt" |
    "release_train_config_get" | "release_train_config_upsert" | "release_train_config_reset" |
    "release_train_status" | "release_train_metrics" | "release_train_action" |
    "release_train_ingest" | "release_train_evaluate" | "release_train_compose" |
    "release_train_bisect" | "release_train_sync_local" |
    "profiles_get" | "profiles_update" | "skills_resolve">
    & Partial<CapacityService>
    & Partial<Pick<Service, "nodes_status" | "nodes_config_get" | "nodes_config_upsert" | "waves_get" | "deliveryRouting" | "prompts_list" | "prompts_get" | "prompts_set" | "prompts_reset">>;
  fs?: {
    readFile?(path: string, encoding: "utf8"): Promise<string>;
    readdir?(path: string): Promise<string[]>;
    stat?(path: string): Promise<{ size: number; isFile(): boolean }>;
  };
  cwd?: string;
  capacityInputDir?: string;
  threadId?: string;
  projectId?: string;
  pluginDir?: string;
}

const commands = [
  { name: "waves", summary: "Read a wave’s Director and recorded reviewer route", usage: "bb harness waves [--run <id>] [--json]" },
  { name: "help", summary: "Show this help", usage: "bb harness help [--json]" },
  { name: "status", summary: "Show workflow status", usage: "bb harness status [--json]" },
  { name: "triage", summary: "Triage a request in shadow mode", usage: 'bb harness triage "<request>" [--json]' },
  { name: "plan validate", summary: "Validate a plan contract", usage: "bb harness plan validate <file> [--strict-owned-paths] [--json]" },
  { name: "plan assign", summary: "Assign a wave", usage: "bb harness plan assign <file> [--wave N] [--profile balanced|economy|quality] [--exclude-provider a,b] [--json]" },
  { name: "watchdog status", summary: "Show context policy and tracked threads", usage: "bb harness watchdog status [--json]" },
  { name: "watchdog config", summary: "Show or update context policy and limits", usage: "bb harness watchdog config [--policy progressive|advisory|strict] [--soft-tokens N] [--soft-percent N] [--hard-tokens N] [--hard-percent N] [--max-rework-rounds N] [--json]" },
  { name: "watchdog check", summary: "Check context before an operation", usage: 'bb harness watchdog check [--thread <id>] [--used-tokens N] [--window N] [--active-children N] [--operation new-wave|review|rework|cleanup] [--override "<reason>"] [--json]' },
  { name: "dispatch", summary: "Prepare a dispatch or explicitly execute it", usage: 'bb harness dispatch <manifest.json> [--execute] [--coordinator | --coordinator-thread <id>] [--approved-by-owner] [--exclude-provider a,b] [--override-context-limit "<reason>"] [--override-rework-limit "<reason>"] [--approval-id <id>] [--thread <id>] [--used-tokens N] [--window N] [--json]' },
  { name: "dispatch harvest", summary: "Record an idempotent terminal harvest receipt for a native dispatch", usage: 'bb harness dispatch harvest --task <KEY> --replay-key <key> [--exec-id <id>] [--status failed|stopped|done|terminal|cancelled] [--reason "<text>"] [--out-dir <dir>] [--json]' },
  { name: "compliance status", summary: "Show dispatch receipts, findings and pending reviews", usage: "bb harness compliance status [--json]" },
  { name: "compliance review", summary: "Record a blind review verdict", usage: "bb harness compliance review <receiptId> --unit <unitId> --verdict PASS|REWORK|CHURN --lab <lab> [--reviewer-thread <id>] [--keep-superseded] [--no-archive] [--json]" },
  { name: "compliance archive", summary: "Archive all threads recorded on a dispatch receipt", usage: "bb harness compliance archive <receiptId> [--json]" },
  { name: "compliance close", summary: "Archive the threads of a receipt that has no pending blind reviews", usage: "bb harness compliance close <receiptId> [--no-archive] [--json]" },
  { name: "templates", summary: "List team templates and overrides", usage: "bb harness templates [--json]" },
  { name: "templates dual-review", summary: "Enable or disable dual T3 review", usage: "bb harness templates dual-review <on|off> [--json]" },
  { name: "templates set", summary: "Set an execution policy field", usage: "bb harness templates set <field> <value> [--json]" },
  { name: "templates cascade", summary: "Set a model cascade list, or reset to the seed", usage: "bb harness templates cascade <worker|reserve|reviewer|director|planner|substitutes> --set \"<id>[:off|:on][:effort=<v>][:tier=<v>],...\" [--json] | bb harness templates cascade reset [--json]" },
  { name: "templates projects", summary: "List, set, delete or reset discovery-loop projects (auto-discovered from BB Tasks and BB)", usage: "bb harness templates projects [--json] | bb harness templates projects set <PREFIX> [--enabled true|false] [--bb-project <id>] [--repo <path>] [--verify-cmd <cmd>] [--note <text>] [--json] | bb harness templates projects delete <PREFIX> [--json] | bb harness templates projects reset [--json]" },
  { name: "templates reset", summary: "Restore the execution policy defaults", usage: "bb harness templates reset [--json]" },
  { name: "prompts", summary: "List editable prompt templates", usage: "bb harness prompts [--json]" },
  { name: "prompts show", summary: "Show a prompt template body and metadata", usage: "bb harness prompts show <id> [--json]" },
  { name: "prompts set", summary: "Update a prompt template from a file with version check", usage: "bb harness prompts set <id> --file <path> --expected-version <n> [--json]" },
  { name: "prompts reset", summary: "Reset a prompt template to its packaged seed", usage: "bb harness prompts reset <id> [--json]" },
  { name: "guard status", summary: "Show guard mode, packs and audit totals", usage: "bb harness guard status [--json]" },
  { name: "guard mode", summary: "Set guard mode", usage: "bb harness guard mode <advisory|enforce> [--confirm] [--json]" },
  { name: "guard check", summary: "Evaluate and audit a command without executing it", usage: 'bb harness guard check "<command>" [--json]' },
  { name: "attention list", summary: "List open attention and the read-only Crew mirror. Use --status to include closed items", usage: "bb harness attention list [--status open|resolved|dismissed|all] [--json]" },
  {
    name: "attention add", summary: "Raise a decision, finding or blocker",
    usage: 'bb harness attention add --kind <decision|finding|blocker> --title "<title>" [--severity critical|high|medium|info] [--detail "<text>"] [--task <KEY>] [--scope "<area>"] [--evidence "<file:line>"] [--blocks "<waiting scope>"] [--option "<key[*]:label>" ...] [--dedupe "<key>"] [--source cli|agent|wave] [--reply-thread <id> | --reply-self] [--json]',
  },
  { name: "attention resolve", summary: "Resolve, dismiss or reopen an attention item", usage: 'bb harness attention resolve <id> [--option "<key>"] [--note "<text>"] [--dismiss] [--reopen] [--json]' },
  { name: "attention clear", summary: "Clear resolved and dismissed attention items", usage: "bb harness attention clear [--json]" },
  { name: "skills list", summary: "List packaged skills", usage: "bb harness skills list [--json]" },
  {
    name: "skills resolve",
    summary: "Resolve effective skills for units (including planner policy before authoring) via v1 JSON contract",
    usage: "bb harness skills resolve --request-json <json> [--json]",
  },
  { name: "release-train config", summary: "Show release train configuration and discovered capabilities", usage: "bb harness release-train config [--json]" },
  { name: "release-train set", summary: "Configure release train settings for a project", usage: "bb harness release-train set <projectId> [--preset off|direct|streaming-train|propose-manual] [--mode off|propose|auto] [--strategy streaming-train-pr|streaming-train-burst-prs|local-merge-push|direct-main] [--executor deterministic-git|ephemeral-integrator-thread|crew-member|graph-studio-flow|external-command] [--repo <path>] [--branch <name>] [--min-lots N] [--max-lots N] [--max-wait N] [--quiescence N] [--sync-ff-only true|false] [--pr-source-enabled true|false] [--required-status-sources <app:slug,login:user>] [--json]" },
  { name: "release-train reset", summary: "Reset release train configuration for a project", usage: "bb harness release-train reset <projectId> [--json]" },
  { name: "release-train status", summary: "Show release train queue and runtime status", usage: "bb harness release-train status [--project <id>] [--json]" },
  { name: "release-train metrics", summary: "Show release train savings metrics", usage: "bb harness release-train metrics [--project <id>] [--json]" },
  { name: "release-train ingest", summary: "Ingest a sealed lot manifest into the release train queue", usage: "bb harness release-train ingest --manifest <path> [--wave-root <dir>] [--project <id>] [--repo <path>] [--json]" },
  { name: "release-train evaluate", summary: "Evaluate adaptive window rules for one or all active release trains", usage: "bb harness release-train evaluate [--project <id>] [--repo <path>] [--active-runs N] [--json]" },
  { name: "release-train compose", summary: "Dry-compose queued lots in the Git object store", usage: "bb harness release-train compose --train <id> [--project <id>] [--repo <path>] [--base-sha <sha>] [--json]" },
  { name: "release-train bisect", summary: "Compute the next deterministic bisection step for a failing train", usage: "bb harness release-train bisect --train <id> --failure-kind <internal|external> [--failing-files <a,b>] [--json]" },
  { name: "release-train flush", summary: "Flush queued lots for a project immediately", usage: "bb harness release-train flush <projectId> [--json]" },
  { name: "release-train pause", summary: "Pause release train dispatching for a project", usage: "bb harness release-train pause <projectId> [--json]" },
  { name: "release-train resume", summary: "Resume release train dispatching for a project", usage: "bb harness release-train resume <projectId> [--json]" },
  { name: "release-train exclude", summary: "Exclude a queued lot from a project release train", usage: "bb harness release-train exclude <projectId> --lot <lotId> [--json]" },
  { name: "release-train promote", summary: "Promote a queued lot as urgent in a project release train", usage: "bb harness release-train promote <projectId> --lot <lotId> [--json]" },
  { name: "release-train sync-local", summary: "Fast-forward sync a local checkout after release (--ff-only)", usage: "bb harness release-train sync-local --repo <path> --branch <branch> [--remote <name>] [--json]" },
  { name: "capacity status", summary: "Show versioned host capacity status, policy, sample and limits", usage: "bb harness capacity status [--host <id>] [--json]" },
  { name: "capacity update", summary: "Update host capacity policy with optimistic concurrency (CAS)", usage: "bb harness capacity update --expected-revision <n> --patch-json <json> [--host <id>] [--json]" },
  { name: "capacity pause", summary: "Pause new capacity admissions for a host", usage: "bb harness capacity pause --expected-revision <n> [--host <id>] [--json]" },
  { name: "capacity resume", summary: "Resume capacity admissions for a host", usage: "bb harness capacity resume --expected-revision <n> [--host <id>] [--json]" },
  { name: "capacity drain", summary: "Drain active work on a host without starting new entries", usage: "bb harness capacity drain --expected-revision <n> [--target-count <n>] [--host <id>] [--json]" },
  { name: "capacity decide", summary: "Run deterministic capacity arbitration from a private input file", usage: "bb harness capacity decide --input-file <path> [--host <id>] [--json]" },
  { name: "nodes status", summary: "Show configured bb-deploy nodes and live SSE connection state", usage: "bb harness nodes status [--node <id>] [--json]" },
  { name: "nodes config", summary: "Show stored bb-deploy nodes configuration (harness:nodes:v1)", usage: "bb harness nodes config [--json]" },
  { name: "nodes set", summary: "Replace stored bb-deploy nodes configuration with CAS revision check", usage: "bb harness nodes set --expected-revision <n> --nodes-json <json> [--json]" },
  ...routingCliCommands,
  { name: "doctor", summary: "Diagnose plugin and integration health", usage: "bb harness doctor [--json]" },
];

// BB registers top-level subcommands only. Keep the full invocations in usage.
const cliMetadata = new Map<string, (typeof commands)[number]>();
for (const command of commands) {
  const name = command.name.split(" ")[0];
  const group = cliMetadata.get(name);
  cliMetadata.set(name, group
    ? { name, summary: `${group.summary} / ${command.summary}`, usage: `${group.usage}\n${command.usage}` }
    : { ...command, name });
}
export const harnessCliCommands = [...cliMetadata.values()];

const help = ["Usage:", ...commands.map(({ usage, summary }) => `  ${usage}\n    ${summary}`)].join("\n");
const skillSchema = z.object({ name: z.string().min(1), description: z.string().min(1) });
const versionSchema = z.object({ version: z.string().min(1) });
const attentionListStatusSchema = z.enum(["open", "resolved", "dismissed", "all"]);
const attentionSourceSchema = z.enum(["cli", "agent", "wave"]);
const optionDefinitions = {
  run: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  "strict-owned-paths": { type: "boolean" },
  wave: { type: "string" },
  profile: { type: "string" },
  confirm: { type: "boolean" },
  "exclude-provider": { type: "string", multiple: true },
  policy: { type: "string" },
  "soft-tokens": { type: "string" },
  "soft-percent": { type: "string" },
  "hard-tokens": { type: "string" },
  "hard-percent": { type: "string" },
  "max-rework-rounds": { type: "string" },
  thread: { type: "string" },
  "used-tokens": { type: "string" },
  window: { type: "string" },
  set: { type: "string" },
  "active-children": { type: "string" },
  operation: { type: "string" },
  override: { type: "string" },
  execute: { type: "boolean" },
  coordinator: { type: "boolean" },
  "coordinator-thread": { type: "string" },
  "no-archive": { type: "boolean" },
  "keep-superseded": { type: "boolean" },
  "reviewer-thread": { type: "string" },
  "approved-by-owner": { type: "boolean" },
  "override-context-limit": { type: "string" },
  "approval-id": { type: "string" },
  "override-rework-limit": { type: "string" },
  "replay-key": { type: "string" },
  "exec-id": { type: "string" },
  reason: { type: "string" },
  "out-dir": { type: "string" },
  unit: { type: "string" },
  verdict: { type: "string" },
  lab: { type: "string" },
  status: { type: "string" },
  kind: { type: "string" },
  title: { type: "string" },
  severity: { type: "string" },
  detail: { type: "string" },
  task: { type: "string" },
  scope: { type: "string" },
  evidence: { type: "string" },
  blocks: { type: "string" },
  option: { type: "string", multiple: true },
  dedupe: { type: "string" },
  "reply-thread": { type: "string" },
  "reply-self": { type: "boolean" },
  source: { type: "string" },
  note: { type: "string" },
  enabled: { type: "string" },
  "bb-project": { type: "string" },
  repo: { type: "string" },
  "verify-cmd": { type: "string" },
  dismiss: { type: "boolean" },
  reopen: { type: "boolean" },
  preset: { type: "string" },
  mode: { type: "string" },
  strategy: { type: "string" },
  executor: { type: "string" },
  branch: { type: "string" },
  "min-lots": { type: "string" },
  "max-lots": { type: "string" },
  "max-wait": { type: "string" },
  quiescence: { type: "string" },
  "sync-ff-only": { type: "string" },
  "pr-source-enabled": { type: "string" },
  "required-status-sources": { type: "string" },
  "config-source": { type: "string" },
  project: { type: "string" },
  manifest: { type: "string" },
  "wave-root": { type: "string" },
  "active-runs": { type: "string" },
  train: { type: "string" },
  "base-sha": { type: "string" },
  "failure-kind": { type: "string" },
  "failing-files": { type: "string" },
  lot: { type: "string" },
  remote: { type: "string" },
  "request-json": { type: "string" },
  host: { type: "string" },
  "expected-revision": { type: "string" },
  "patch-json": { type: "string" },
  "target-count": { type: "string" },
  "input-file": { type: "string" },
  node: { type: "string" },
  "nodes-json": { type: "string" },
  file: { type: "string" },
  "expected-version": { type: "string" },
} as const;
const MAX_SKILLS_REQUEST_JSON_BYTES = 64_000;
const MAX_CAPACITY_JSON_BYTES = 64_000;
const SECRET_IN_REQUEST_RE = new RegExp(
  [
    "BEGIN\\s+(?:RSA\\s+|OPENSSH\\s+|EC\\s+)?PRIVATE\\s+KEY",
    ["sk", "-", "[A-Za-z0-9]{20,}"].join(""),
    ["ghp", "_", "[A-Za-z0-9]{20,}"].join(""),
    ["github", "_pat_", "[A-Za-z0-9_]{20,}"].join(""),
    ["AK", "IA", "[0-9A-Z]{16}"].join(""),
    ["AI", "za", "[A-Za-z0-9_-]{30,}"].join(""),
    ["xox", "[baprs]-", "[A-Za-z0-9-]{10,}"].join(""),
  ].join("|"),
);

async function listSkills(io: Required<Pick<NonNullable<HarnessCliDeps["fs"]>, "readFile" | "readdir">>, pluginDir: string) {
  const root = join(pluginDir, "skills");
  let names: string[];
  try {
    names = await io.readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const skills = [];
  for (const name of names.sort()) {
    let content: string;
    try {
      content = await io.readFile(join(root, name, "SKILL.md"), "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(content);
    if (!frontmatter || frontmatter.index !== 0) throw new Error(`Missing frontmatter in skill ${name}`);
    skills.push(skillSchema.parse(parse(frontmatter[1])));
  }
  return skills;
}

function rejectSensitivePlanPath(path: string) {
  const portable = path.replaceAll("\\", "/");
  if (/^(?:\.env(?:\.|$)|(?:id_rsa|id_ed25519)$)/i.test(basename(portable))
    || /\.(?:pem|key)$/i.test(portable)
    || portable === "/etc/shadow" || /^\/proc\/(?:[^/]+\/)+environ$/.test(portable)) {
    throw new Error("Refusing to read a sensitive plan path.");
  }
}

function checkPlanSize(size: number) {
  if (size > MAX_PLAN_SIZE) throw new Error(`Plan file must be at most ${MAX_PLAN_SIZE} bytes.`);
}

function checkPlanFile(info: { size: number; isFile(): boolean }) {
  if (!info.isFile()) throw new Error("Plan path must be a regular file.");
  checkPlanSize(info.size);
}

async function readPlanFile(path: string, io: HarnessCliDeps["fs"]) {
  rejectSensitivePlanPath(path);
  if (io?.readFile) {
    const info = await (io.stat?.(path) ?? fs.stat(path).catch((error: NodeJS.ErrnoException) => {
      // Older injected readers can supply virtual files with no on-disk metadata.
      if (error.code !== "ENOENT") throw error;
      return undefined;
    }));
    if (info) checkPlanFile(info);
    const content = await io.readFile(path, "utf8");
    checkPlanSize(Buffer.byteLength(content, "utf8"));
    return content;
  }

  const target = await fs.realpath(path);
  rejectSensitivePlanPath(target);
  checkPlanFile(await (io?.stat?.(target) ?? fs.stat(target)));
  const file = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    checkPlanFile(await file.stat());
    const bytes = Buffer.alloc(MAX_PLAN_SIZE + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    checkPlanSize(size);
    return bytes.toString("utf8", 0, size);
  } finally {
    await file.close();
  }
}

async function readPromptFile(path: string, io: HarnessCliDeps["fs"]) {
  rejectSensitivePlanPath(path);
  const checkSize = (size: number) => {
    if (size > PROMPT_TEMPLATE_MAX_BYTES) {
      throw makeCodedError("body_too_large", `Prompt file must be at most ${PROMPT_TEMPLATE_MAX_BYTES} bytes.`);
    }
  };
  const checkRegular = (info: { size: number; isFile(): boolean }) => {
    if (!info.isFile()) throw makeCodedError("invalid_input", "Prompt path must be a regular file.");
    checkSize(info.size);
  };
  let content: string;
  if (io?.readFile) {
    const info = await (io.stat?.(path) ?? fs.stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    }));
    if (info) checkRegular(info);
    content = await io.readFile(path, "utf8");
    checkSize(Buffer.byteLength(content, "utf8"));
  } else {
    const target = await fs.realpath(path);
    rejectSensitivePlanPath(target);
    checkRegular(await (io?.stat?.(target) ?? fs.stat(target)));
    const file = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      checkRegular(await file.stat());
      const bytes = Buffer.alloc(PROMPT_TEMPLATE_MAX_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      checkSize(size);
      content = bytes.toString("utf8", 0, size);
    } finally {
      await file.close();
    }
  }
  if (SECRET_IN_REQUEST_RE.test(content)) {
    throw makeCodedError("secret_detected", "Refusing prompt file containing secret-like material.");
  }
  return content;
}

function formatIntegrations(integrations: Awaited<ReturnType<Service["get_overview"]>>["integrations"]) {
  return integrations.map(({ id, status, detail }) => `  ${id}: ${status} — ${detail}`).join("\n");
}

function parseAttentionOption(value: string, index: number): AttentionOption {
  const colon = value.indexOf(":");
  const key = colon === -1 ? String.fromCharCode(97 + index) : value.slice(0, colon).trim();
  const label = value.slice(colon + 1).trim();
  const starred = key.endsWith("*");
  const recommended = starred || /\((Recommended|Recomendada)\)|^Recommended:/i.test(label);
  return { key: starred ? key.slice(0, -1) : key, label, ...(recommended ? { recommended } : {}) };
}

function formatAttentionItem({ id, title, status, kind, severity, detail, options }: AttentionItem) {
  return [
    `  ${id} [${status}, ${severity}, ${kind}] ${title}`,
    ...(detail ? [`    ${detail}`] : []),
    ...options.map(({ key, label, recommended }) => `    ${key}${recommended ? "*" : ""}: ${label}`),
  ];
}

const numericOption = z.string().trim().min(1).pipe(z.coerce.number()).optional();

function formatWatchdog({ config, summary }: Awaited<ReturnType<Service["watchdog_update_config"]>>) {
  return [
    `Context Watchdog: ${config.policy}`,
    `Soft: ${config.softTokens} tokens or ${config.softPercent}% | Hard: ${config.hardTokens} tokens or ${config.hardPercent}%`,
    `Max rework rounds: ${config.maxReworkRounds}`,
    `Tracked: ${summary.trackedThreads} | Soft: ${summary.softAlerts} | Hard: ${summary.hardAlerts}`,
  ];
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function parseNonNegativeIntFlag(raw: string | undefined, flagName: string): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    throw makeCodedError("invalid_input", `${flagName} must be a non-negative integer.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw makeCodedError("invalid_input", `${flagName} must be a safe non-negative integer.`);
  }
  return value;
}

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveDefaultPrivateCapacityInputDir(): string {
  const uidSegment = typeof process.getuid === "function" ? `uid-${process.getuid()}` : "local";
  return join(tmpdir(), `bb-harness-capacity-${uidSegment}`);
}

async function readPrivateCapacityInputFile(rawPath: string, allowedBaseDir: string): Promise<string> {
  if (!rawPath || rawPath.trim() === "" || rawPath.includes("\0")) {
    throw makeCodedError("invalid_input", "capacity decide requires a valid --input-file path.");
  }
  const portable = rawPath.replaceAll("\\", "/");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(portable)) {
    throw makeCodedError("path_outside_allowed_dir", "Refusing --input-file with path traversal segments.");
  }
  rejectSensitivePlanPath(rawPath);

  let dirLstat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    dirLstat = await fs.lstat(allowedBaseDir);
  } catch {
    throw makeCodedError("path_outside_allowed_dir", "Allowed capacity input directory does not exist.");
  }
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw makeCodedError("symlink_rejected", "Allowed capacity input directory must be a non-symlink directory.");
  }

  let realAllowedDir: string;
  try {
    realAllowedDir = await fs.realpath(allowedBaseDir);
  } catch {
    throw makeCodedError("path_outside_allowed_dir", "Allowed capacity input directory does not exist.");
  }

  const dirStat = await fs.stat(realAllowedDir);
  if (!dirStat.isDirectory()) {
    throw makeCodedError("path_outside_allowed_dir", "Allowed capacity input directory must be a directory.");
  }
  if (process.platform !== "win32") {
    if ((dirStat.mode & 0o077) !== 0) {
      throw makeCodedError(
        "insecure_dir_permissions",
        "Refusing capacity input directory with non-private permissions (must be owner-only, e.g. 0700).",
      );
    }
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw makeCodedError(
        "untrusted_dir_owner",
        "Refusing capacity input directory not owned by the current user.",
      );
    }
  }

  const candidatePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realAllowedDir, rawPath);
  if (!isPathInsideDir(candidatePath, realAllowedDir)) {
    throw makeCodedError("path_outside_allowed_dir", "Refusing --input-file outside the allowed private directory.");
  }

  let lstatInfo: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstatInfo = await fs.lstat(candidatePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw makeCodedError("invalid_input", "Capacity decide input file does not exist.");
    }
    throw error;
  }
  if (lstatInfo.isSymbolicLink()) {
    throw makeCodedError("symlink_rejected", "Refusing symlink for capacity decide --input-file.");
  }

  const realTarget = await fs.realpath(candidatePath);
  if (realTarget !== candidatePath || !isPathInsideDir(realTarget, realAllowedDir)) {
    throw makeCodedError("symlink_rejected", "Refusing --input-file that resolves through a symlink or outside the allowed directory.");
  }
  rejectSensitivePlanPath(realTarget);

  const file = await fs.open(candidatePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile()) {
      throw makeCodedError("invalid_input", "Capacity decide --input-file must be a regular file.");
    }
    if (process.platform !== "win32") {
      if ((st.mode & 0o077) !== 0) {
        throw makeCodedError(
          "insecure_file_permissions",
          "Refusing --input-file with non-private permissions (must be owner-only, e.g. 0600).",
        );
      }
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw makeCodedError(
          "untrusted_file_owner",
          "Refusing --input-file not owned by the current user.",
        );
      }
    }
    if (st.size > MAX_CAPACITY_JSON_BYTES) {
      throw makeCodedError(
        "payload_too_large",
        `Capacity decide --input-file exceeds ${MAX_CAPACITY_JSON_BYTES} bytes.`,
      );
    }
    const bytes = Buffer.alloc(MAX_CAPACITY_JSON_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_CAPACITY_JSON_BYTES) {
      throw makeCodedError(
        "payload_too_large",
        `Capacity decide --input-file exceeds ${MAX_CAPACITY_JSON_BYTES} bytes.`,
      );
    }
    const content = bytes.toString("utf8", 0, size);
    if (SECRET_IN_REQUEST_RE.test(content)) {
      throw makeCodedError(
        "secret_detected",
        "Refusing --input-file payload containing secret-like material.",
      );
    }
    return content;
  } finally {
    await file.close();
  }
}

export async function runHarnessCli(
  argv: string[], { service, fs: fileSystem, cwd, capacityInputDir, threadId, projectId, pluginDir = fileURLToPath(new URL("../../", import.meta.url)) }: HarnessCliDeps,
): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
  const io = {
    readFile: fileSystem?.readFile?.bind(fileSystem) ?? fs.readFile,
    readdir: fileSystem?.readdir?.bind(fileSystem) ?? fs.readdir,
  };
  const endOfOptions = argv.indexOf("--");
  const jsonRequested = (endOfOptions < 0 ? argv : argv.slice(0, endOfOptions)).includes("--json");
  const reply = (value: unknown, message: string, exitCode = 0) => ({
    exitCode, stdout: jsonRequested ? JSON.stringify(value) : message,
  });
  const fail = (error: string, code?: string) => ({
    exitCode: 1, stderr: jsonRequested ? JSON.stringify({ error, ...(code ? { code } : {}) }) : error,
  });

  try {
    const firstNonJsonIndex = argv.findIndex((token) => token !== "--json");
    if (firstNonJsonIndex >= 0 && argv[firstNonJsonIndex] === "routing") {
      if (!service.deliveryRouting) {
        return fail("Delivery routing service is not enabled.", "routing_unavailable");
      }
      return runRoutingCli(argv, service.deliveryRouting);
    }

    const { values, positionals } = parseArgs({ args: argv, options: optionDefinitions, allowPositionals: true });
    const [command, ...args] = positionals;
    if (values.help || command === undefined || command === "help") return reply({ help }, help);
    const group = ["plan", "guard", "skills", "attention", "watchdog", "compliance", "release-train", "capacity", "nodes"].includes(command)
      || (command === "templates" && args.length > 0)
      || (command === "prompts" && args.length > 0)
      || (command === "dispatch" && args[0] === "harvest");
    const rawVerb = group ? `${command} ${args.shift() ?? ""}` : command;
    // "templates policy" is the documented alias of "templates set"; "prompts list" aliases "prompts".
    const verb = rawVerb === "templates policy"
      ? "templates set"
      : rawVerb === "prompts list"
        ? "prompts"
        : rawVerb;
    const projectsAction = verb === "templates projects" ? args.shift() : undefined;
    const spec = commands.find(({ name }) => name === verb);
    if (!spec) return fail(`Unknown command: ${verb}. Run bb harness help.`);
    for (const flag of Object.keys(values)) {
      if (!new Set(spec.usage.match(/--[a-z-]+/g)).has(`--${flag}`)) return fail(`Unexpected option --${flag}. Usage: ${spec.usage}`);
    }
    const takesArgument = [
      "triage", "plan validate", "plan assign", "guard mode", "guard check",
      "attention resolve", "dispatch", "compliance review", "compliance archive",
      "compliance close", "templates dual-review", "templates cascade",
      "prompts show", "prompts set", "prompts reset",
      "release-train set", "release-train reset", "release-train flush",
      "release-train pause", "release-train resume", "release-train exclude", "release-train promote",
    ].includes(verb);
    if (verb === "templates projects") {
      const action = projectsAction ?? "list";
      const expected = action === "set" || action === "delete" ? 1 : 0;
      if (!["list", "set", "delete", "reset"].includes(action) || args.length !== expected) {
        return fail(`Usage: ${spec.usage}`);
      }
    } else if (args.length !== (verb === "templates set" ? 2 : Number(takesArgument))) return fail(`Usage: ${spec.usage}`);

    const exclusions = values["exclude-provider"]?.flatMap((entry) => entry.split(","));
    const context = () => ({
      threadId: values.thread ?? threadId,
      usedTokens: numericOption.parse(values["used-tokens"]),
      modelContextWindow: numericOption.parse(values.window),
    });
    switch (verb) {
      case "waves": {
        if (!service.waves_get) return fail("Wave details unavailable.");
        const result = await service.waves_get(values.run ? { runId: values.run } : null);
        if (!result.available) return fail("Wave details unavailable.");
        return reply(result, result.waves.map(({ runId, status, taskKey, directorThreadId, reviewRoute }) =>
          [runId, status, taskKey, directorThreadId, reviewRoute?.degrau, reviewRoute?.motivo].filter((v) => v != null).join(" · ")
        ).join("\n") || "No active waves.");
      }
      case "status": {
        const result = await service.get_overview(null);
        const interactionLine = result.interactionEventsDetail
          ? `Interaction events: ${result.interactionEvents} (${result.interactionEventsDetail})`
          : `Interaction events: ${result.interactionEvents}`;
        return reply(result, [
          `Mode: ${result.mode}`, `Guard: ${result.guardMode}`, `Models: ${result.modelsCount}`,
          `Active template: ${result.activeTemplateId}`, `Decisions: ${result.triageTelemetry.total}`,
          `Alerts: ${result.alerts.length}`, interactionLine, "Integrations:", formatIntegrations(result.integrations),
        ].join("\n"));
      }
      case "triage": {
        const result = await service.decisor_triage({ request: args[0] });
        const { record } = result;
        return reply(result, [
          `Shadow triage: ${record.variant} (${record.tier})`,
          `Confidence: ${Math.round(record.confidence * 100)}%`,
          `Vetoes: ${record.vetoReasons.join(", ") || "none"}`,
          `Questions: ${record.questions.map(({ en }) => en).join(" | ") || "none"}`,
        ].join("\n"));
      }
      case "plan validate": {
        const content = await readPlanFile(resolve(cwd ?? process.cwd(), args[0]), fileSystem);
        const result = await service.plan_validate({ content, strictOwnedPaths: values["strict-owned-paths"] });
        if (!result.ok) return jsonRequested ? reply(result, result.error, 1) : fail(result.error);
        const { valid, errors, warnings } = result.validation;
        return reply(result, [valid ? "Plan is valid." : "Plan is invalid.", ...errors, ...warnings].join("\n"), valid ? 0 : 1);
      }
      case "plan assign": {
        const wave = values.wave === undefined ? undefined : z.coerce.number().int().positive().parse(values.wave);
        const profile = profileIdSchema.optional().parse(values.profile);
        const content = await readPlanFile(resolve(cwd ?? process.cwd(), args[0]), fileSystem);
        const response = await service.plan_assign({ content, wave, profile, excludeProviders: exclusions });
        if (!response.ok) return jsonRequested ? reply(response, response.error, 1) : fail(response.error);
        const { result } = response;
        return reply(response, [
          `Wave ${result.wave} (${result.profile})`,
          ...result.assignments.map(({ taskId, author, reviewers }) =>
            `  ${taskId}: ${author.modelId} | reviewers: ${reviewers.map(({ modelId }) => modelId).join(", ") || "none"}`),
        ].join("\n"));
      }
      case "watchdog status": {
        const result = await service.watchdog_get(null);
        return reply(result, [
          ...formatWatchdog(result),
          ...result.snapshots.map(({ threadId, title, usedTokens, percent }) =>
            `  ${title ? `${title} (${threadId})` : threadId}: ${usedTokens} tokens (${percent}%)`),
        ].join("\n"));
      }
      case "watchdog config": {
        const patch = {
          policy: ContextPolicySchema.optional().parse(values.policy),
          softTokens: numericOption.parse(values["soft-tokens"]),
          softPercent: numericOption.parse(values["soft-percent"]),
          hardTokens: numericOption.parse(values["hard-tokens"]),
          hardPercent: numericOption.parse(values["hard-percent"]),
          maxReworkRounds: numericOption.parse(values["max-rework-rounds"]),
        };
        if (Object.values(patch).every((value) => value === undefined)) {
          const { config, summary } = await service.watchdog_get(null);
          return reply({ config, summary }, formatWatchdog({ config, summary }).join("\n"));
        }
        const result = await service.watchdog_update_config(patch);
        return reply(result, formatWatchdog(result).join("\n"));
      }
      case "watchdog check": {
        const evaluation = await service.watchdog_check({
          ...context(), activeChildren: numericOption.parse(values["active-children"]),
          operationKind: ContextOperationKindSchema.optional().parse(values.operation), overrideReason: values.override,
        });
        return reply(evaluation, [
          `${evaluation.action} (${evaluation.level}, ${evaluation.policy}): ${evaluation.reason.en}`,
          evaluation.recommendation.en,
        ].join("\n"), evaluation.action === "block" ? 2 : 0);
      }
      case "dispatch": {
        const requestCwd = resolve(cwd ?? process.cwd());
        const manifestPath = resolve(requestCwd, args[0]);
        const manifestDir = dirname(manifestPath);
        const content = await readPlanFile(manifestPath, fileSystem);
        let decoded: unknown;
        try { decoded = JSON.parse(content); } catch { return fail("Invalid dispatch manifest JSON."); }
        const parsedManifest = DispatchManifestSchema.parse(decoded);
        const manifest = manifestDir !== requestCwd
          ? {
              ...parsedManifest,
              units: parsedManifest.units.map((unit) => {
                const file = unit.promptFile?.trim();
                if (!file || isAbsolute(file)) return unit;
                const relativeToManifest = resolve(manifestDir, file);
                const relativeToCwd = resolve(requestCwd, file);
                if (!existsSync(relativeToCwd) && existsSync(relativeToManifest)) {
                  return { ...unit, promptFile: relativeToManifest };
                }
                return unit;
              }),
            }
          : parsedManifest;
        const requestedCoordinatorId = values["coordinator-thread"];
        const coordinator = values.coordinator || requestedCoordinatorId !== undefined
          ? { ...manifest.coordinator, enabled: true, threadId: requestedCoordinatorId ?? manifest.coordinator?.threadId }
          : manifest.coordinator;
        const request = {
          ...context(), pluginDir, cwd: requestCwd,
          manifest: {
            ...manifest, coordinator, projectId: manifest.projectId ?? projectId,
            excludeProviders: normalizeExcludedProviders([...manifest.excludeProviders, ...(exclusions ?? [])]),
            approvedByOwner: values["approved-by-owner"] ?? manifest.approvedByOwner,
            overrideContextLimit: values["override-context-limit"] ?? manifest.overrideContextLimit,
            approvalId: values["approval-id"] ?? manifest.approvalId,
            overrideReworkLimit: values["override-rework-limit"] ?? manifest.overrideReworkLimit,
          },
        };
        const execution = values.execute ? await service.dispatch_execute(request) : null;
        const prepared = execution?.prepared ?? await service.dispatch_prepare(request);
        const result = execution ?? prepared;
        if (!prepared.ready) return reply(result, `Blocked (${prepared.blockedBy}): ${prepared.reason}`, 2);
        const spawned = new Map(execution?.spawned.map(({ unitId, threadId }) => [unitId, threadId]));
        const coordinatorThreadId = execution?.coordinatorThreadId ?? (coordinator?.enabled ? coordinator.threadId : undefined);
        const heading = execution?.status === "duplicate-dispatch"
          ? `Duplicate dispatch (duplicate-dispatch) ${prepared.receiptId} (${prepared.mode})`
          : `${execution ? "Dispatch" : "Prepared"} ${prepared.receiptId} (${prepared.mode})`;
        return reply(result, [
          heading,
          ...(coordinatorThreadId ? [`  Coordinator: ${coordinatorThreadId}`] : []),
          ...prepared.units.map(({ id, author }) => `  ${id}: ${spawned.get(id) ?? author.modelId}`),
          ...prepared.warnings,
          ...(execution?.failures ?? []).map(({ unitId, error }) => `  ${unitId}: ${error}`),
        ].join("\n"), execution?.failures?.length ? 1 : 0);
      }
      case "dispatch harvest": {
        if (!values.task?.trim()) return fail("Dispatch harvest requires --task.");
        if (!values["replay-key"]?.trim()) return fail("Dispatch harvest requires --replay-key.");
        const status = NativeHarvestStatusSchema.optional().parse(values.status);
        const outDir = values["out-dir"] ? resolve(cwd ?? process.cwd(), values["out-dir"]) : undefined;
        const result = await service.dispatch_harvest({
          taskKey: values.task,
          replayKey: values["replay-key"],
          execId: values["exec-id"],
          status,
          reason: values.reason,
          outDir,
        });
        const { receipt, deduplicated, receiptPath } = result;
        return reply(result, [
          `Harvested ${receipt.harvestId} (${receipt.status}, ${deduplicated ? "deduplicated" : "created"}) for ${receipt.taskKey} [replay=${receipt.replayKey}]`,
          ...(receiptPath ? [`  Receipt: ${receiptPath}`] : []),
        ].join("\n"));
      }
      case "compliance status": {
        const result = await service.compliance_status(null);
        const { summary, findings, pendingReviews } = result;
        return reply(result, [
          `Dispatch receipts: ${summary.totalReceipts} (${summary.executedReceipts} executed)`,
          `Pending blind reviews: ${summary.pendingBlindReviews} | Findings: ${findings.length} | Overrides: ${summary.overrideCount}`,
          ...pendingReviews.map(({ receiptId, detail }) => `  ${receiptId}: ${detail.en}`),
          ...findings.slice().reverse().map(({ severity, title, detail }) => `  [${severity}] ${title.en}: ${detail.en}`),
        ].join("\n"));
      }
      case "compliance review": {
        const input = ReceiptUnitReviewSchema.parse({
          receiptId: args[0], unitId: values.unit, verdict: values.verdict, reviewerLab: values.lab,
          reviewerThreadId: values["reviewer-thread"],
        });
        const result = await service.compliance_record_review({
          ...input,
          archiveCompleted: values["no-archive"] ? false : undefined,
          archiveSuperseded: values["keep-superseded"] ? false : undefined,
        });
        return reply(result, [
          `Recorded ${input.verdict} for ${input.receiptId} / ${input.unitId}.`,
          ...(result.archivedThreadIds.length ? [`Archived ${result.archivedThreadIds.length} thread(s).`] : []),
          ...result.archiveWarnings,
        ].join("\n"));
      }
      case "compliance archive": {
        const result = await service.compliance_archive_receipt({ receiptId: args[0] });
        return reply(result, [
          `Archived ${result.archivedThreadIds.length} thread(s) for ${result.receiptId}.`,
          `Skipped ${result.skippedThreadIds.length} thread(s).`,
          ...result.archiveWarnings,
        ].join("\n"));
      }
      case "compliance close": {
        const result = await service.compliance_close_receipt({
          receiptId: args[0], archiveCompleted: values["no-archive"] ? false : undefined,
        });
        if (values["no-archive"]) return reply(result, `Closed ${args[0]} without archiving threads.`);
        return reply(result, [
          `Closed ${result.receiptId}: archived ${result.archivedThreadIds.length} thread(s), skipped ${result.skippedThreadIds.length}.`,
          ...result.archiveWarnings,
        ].join("\n"));
      }
      case "templates": {
        const {
          activeTemplateId, roleOverrides, templates, dualReview, executionPolicy, executionPolicySources,
          cascadeVersion, cascadeRevision, cascadeSource, cascades, triager,
          models, roleGuide, cascadeSelectableModels, discoveryProjects, discoveryProjectsByPrefix,
        } = await service.team_get(null);
        // "invalid" carries no cascades at all: consumers must not fall back to a seed.
        const exported = cascades === null ? null : {
          director: [],
          planner: [],
          ...Object.fromEntries(Object.entries(cascades).filter(([list]) => list !== "reviewerSubstitutes").map(([list, entries]) => [
          list, entries.map(({ modelId, enabled, reasoningEffort, serviceTier }) => ({
            modelId,
            enabled,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(serviceTier !== undefined ? { serviceTier } : {}),
          })),
          ])),
          reviewerSubstitutes: (cascades.reviewerSubstitutes ?? []).filter(({ enabled }) => enabled).map(({ modelId }) => modelId),
        };
        const modelPool = cascadeSelectableModels ?? models;
        const poolById = new Map(modelPool.map((m) => [m.id, m]));
        const seen = new Set<string>();
        const cascadeModels = cascades === null ? [] : Object.values(cascades).flat().flatMap(({ modelId }) => {
          if (seen.has(modelId)) return [];
          seen.add(modelId);
          const found = poolById.get(modelId);
          if (!found) return [];
          return [{
            id: found.id,
            provider: found.provider,
            model: found.model,
            lab: found.lab,
            label: found.label,
            tiers: [...found.tiers],
            reviewerTiers: [...found.reviewerTiers],
            dynamic: Boolean(found.dynamic),
            ...(found.supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts: [...found.supportedReasoningEfforts] } : {}),
            ...(found.defaultReasoningEffort !== undefined ? { defaultReasoningEffort: found.defaultReasoningEffort } : {}),
            ...(found.supportedServiceTiers !== undefined ? { supportedServiceTiers: [...found.supportedServiceTiers] } : {}),
          }];
        });
        return reply({
          activeTemplateId, roleOverrides, templates, dualReview, executionPolicy, executionPolicySources,
          cascadeVersion, cascadeRevision, cascadeSource, cascades: exported, cascadeModels, triager, discoveryProjects, discoveryProjectsByPrefix, roleGuide,
        }, [
          `Active template: ${activeTemplateId}`,
          ...templates.map(({ id }) => `  ${id}`),
          `Overrides: ${Object.entries(roleOverrides).map(([role, model]) => `${role}=${model}`).join(", ") || "none"}`,
          ...Object.entries(executionPolicy).map(([field, value]) => {
            const src = executionPolicySources?.[field as keyof typeof executionPolicy];
            const rendered = Array.isArray(value) ? JSON.stringify(value) : String(value);
            return `  ${field}: ${rendered}${src ? ` (${src})` : ""}`;
          }),
        ].join("\n"));
      }
      case "templates cascade": {
        if (args[0] === "reset") {
          if (values.set !== undefined) return fail(`Usage: ${spec.usage}`);
          const result = await service.team_reset_cascades(null);
          return reply(result, `Cascades reset to the seed (revision ${result.cascadeRevision}).`);
        }
        const list = ({ worker: "workerCascade", reserve: "reserveCascade", reviewer: "reviewerCascade", director: "director", planner: "planner", substitutes: "reviewerSubstitutes" } as const)[
          z.enum(["worker", "reserve", "reviewer", "director", "planner", "substitutes"]).parse(args[0])
        ];
        if (values.set === undefined) return fail(`Usage: ${spec.usage}`);
        const entries = values.set.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
          let rest = item;
          let enabled = true;
          let reasoningEffort: string | undefined;
          let serviceTier: "default" | "fast" | "auto" | undefined;
          // Parse optional trailing modifiers right-to-left while keeping colons inside model tags (e.g. ollama/qwen3:32b).
          while (true) {
            const match = /:(off|on|effort=([^:,]+)|(?:tier|speed)=([^:,]+))$/i.exec(rest);
            if (!match) break;
            const token = match[1].toLowerCase();
            if (token === "off") enabled = false;
            else if (token === "on") enabled = true;
            else if (match[2] !== undefined) reasoningEffort = match[2].trim();
            else if (match[3] !== undefined) {
              serviceTier = z.enum(["default", "fast", "auto"]).parse(match[3].trim().toLowerCase());
            }
            rest = rest.slice(0, match.index);
          }
          return {
            modelId: rest,
            enabled,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(serviceTier !== undefined ? { serviceTier } : {}),
          };
        });
        const result = await service.team_set_cascade({ list, entries });
        const formatEntry = ({ modelId, enabled, reasoningEffort, serviceTier }: NonNullable<(typeof result.cascades)[typeof list]>[number]) => {
          const parts = [modelId];
          if (!enabled) parts.push("off");
          if (reasoningEffort) parts.push(`effort=${reasoningEffort}`);
          if (serviceTier) parts.push(`tier=${serviceTier}`);
          return parts.join(":");
        };
        return reply(result, `${list}: ${(result.cascades[list] ?? []).map(formatEntry).join(", ") || "empty"}`);
      }
      case "templates dual-review": {
        const setting = z.enum(["on", "off"]).parse(args[0]);
        const result = await service.team_set_dual_review({ dualReview: setting === "on" });
        return reply(result, `Dual T3 review: ${setting}`);
      }
      case "templates set": {
        const field = executionPolicyFields.keyof().parse(args[0]);
        const raw = args[1];
        const shape = executionPolicyFields.shape[field];
        const parseList = (text: string, allowEmpty: boolean): string[] => {
          const trimmed = text.trim();
          if (trimmed === "" || trimmed === "[]" || trimmed.toLowerCase() === "none") {
            return allowEmpty ? [] : [""];
          }
          if (trimmed.startsWith("[")) {
            const parsed = JSON.parse(trimmed);
            if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
              throw new Error(`${field} must be a list of strings`);
            }
            return parsed.map((v) => v.trim());
          }
          return trimmed.split(",").map((v) => v.trim());
        };
        let value: unknown;
        if (shape instanceof z.ZodBoolean) {
          value = z.enum(["true", "false"]).parse(raw) === "true";
        } else if (field === "intakeConfidenceMin" || field === "intakeTriageConfidenceMin") {
          value = Number(z.string().regex(/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/, `${field} must be a decimal number`).parse(raw));
        } else if (field === "genericIntakeCutoffAt") {
          const trimmed = raw.trim();
          value = trimmed === "" || trimmed.toLowerCase() === "null" || trimmed.toLowerCase() === "none" ? null : trimmed;
        } else if (field === "genericIntakeLabel" || field === "genericIntakeOrder" || field === "intakeTriageMode") {
          value = raw.trim();
        } else if (field === "genericIntakeStatuses") {
          value = parseList(raw, false).map((s) => s.toLowerCase());
        } else if (field === "genericIntakeAllowedRoots" || field === "genericIntakeDeniedRoots") {
          value = parseList(raw, true);
        } else {
          value = Number(z.string().regex(/^[0-9]+$/, `${field} must be an integer`).parse(raw));
        }
        const result = await service.team_set_execution_policy({ [field]: value });
        const saved = result.executionPolicy[field];
        return reply(result, `${field}: ${Array.isArray(saved) ? JSON.stringify(saved) : String(saved)}`);
      }
      case "templates projects": {
        const action = projectsAction ?? "list";
        const view = ({ prefix, name, enabled, stored, discovered, repo, bbProjectId }: { prefix: string; name: string | null; enabled: boolean; stored: boolean; discovered: boolean; repo: string | null; bbProjectId: string | null }) =>
          `  ${prefix}${name ? ` (${name})` : ""}: ${enabled ? "on" : "off"} [${discovered ? "discovered" : "manual"}${stored ? ", stored" : ""}] bbProject=${bbProjectId ?? "-"} repo=${repo ?? "-"}`;
        if (action === "set") {
          const enabled = values.enabled === undefined ? undefined : z.enum(["true", "false"]).parse(values.enabled) === "true";
          const result = await service.team_upsert_discovery_project({
            prefix: args[0],
            ...(enabled !== undefined ? { enabled } : {}),
            ...(values["bb-project"] !== undefined ? { bbProjectId: values["bb-project"] } : {}),
            ...(values.repo !== undefined ? { repo: values.repo } : {}),
            ...(values["verify-cmd"] !== undefined ? { verifyCmdDefault: values["verify-cmd"] } : {}),
            ...(values.note !== undefined ? { note: values.note } : {}),
          });
          return reply(result, `Saved discovery project:\n${view(result.project)}`);
        }
        if (action === "delete") {
          const result = await service.team_delete_discovery_project({ prefix: args[0].trim().toUpperCase() });
          return reply(result, result.deleted ? `Removed stored configuration for ${args[0].toUpperCase()}.` : `No stored configuration for ${args[0].toUpperCase()}.`);
        }
        if (action === "reset") {
          const result = await service.team_reset_discovery_projects(null);
          return reply(result, ["Discovery projects reset to safe defaults.", ...result.projects.map(view)].join("\n"));
        }
        const result = await service.team_list_discovery_projects(null);
        return reply(result, [...result.projects.map(view), ...result.warnings.map((warning) => `warning: ${warning}`)].join("\n") || "No discovery projects.");
      }
      case "templates reset": {
        const result = await service.team_set_execution_policy({ reset: true });
        return reply(result, "Execution policy defaults restored.");
      }
      case "guard status": {
        const { config, packs, summary } = await service.guard_get(null);
        return reply({ config, packs, summary }, [
          `Guard: ${config.mode}`, `Active packs: ${packs.filter(({ enabled }) => enabled).map(({ id }) => id).join(", ") || "none"}`,
          `Audit: ${summary.total} total, ${summary.warned} warned, ${summary.blocked} blocked`,
        ].join("\n"));
      }
      case "guard mode": {
        const mode = GuardModeSchema.parse(args[0]);
        if (mode === "enforce" && !values.confirm) return fail("Enforce mode requires --confirm.");
        const result = await service.guard_update_config({ mode, confirmEnforce: values.confirm });
        return reply(result, `Guard mode: ${result.config.mode}`);
      }
      case "guard check": {
        const result = await service.checkGuard({ command: args[0] }, "cli");
        const { decision } = result;
        return reply(result, [
          `${decision.action} (${decision.mode}): ${decision.commandPreview}`,
          ...decision.matches.map(({ title, remediation }) => `  ${title.en} — ${remediation.en}`),
        ].join("\n"), decision.action === "block" ? 2 : 0);
      }
      case "attention list": {
        const status = attentionListStatusSchema.parse(values.status ?? "open");
        const result = await service.attention_list({ status });
        const { items, crewItems, summary } = result;
        return reply(result, [
          `Attention: ${summary.open} open, ${summary.resolved} resolved, ${summary.dismissed} dismissed, ${summary.crewPending} Crew pending`,
          ...items.flatMap(formatAttentionItem),
          ...crewItems.map(({ id, crew, kind, title, detail }) => `  ${id} [Crew ${crew}, ${kind}] ${title}\n    ${detail}`),
        ].join("\n"));
      }
      case "attention add": {
        if (!values.kind || !values.title?.trim()) return fail("Attention add requires --kind and --title.");
        if (values["reply-self"] && values["reply-thread"] !== undefined) {
          return fail("Cannot use --reply-thread and --reply-self together.");
        }
        const replyThreadId = values["reply-self"] ? threadId ?? process.env.BB_THREAD_ID : values["reply-thread"];
        if ((values["reply-self"] || values["reply-thread"] !== undefined) && !replyThreadId?.trim()) {
          return fail("Provide a thread ID with --reply-thread or run --reply-self from a BB thread.");
        }
        const result = await service.attention_add({
          kind: AttentionKindSchema.parse(values.kind), title: values.title,
          severity: AttentionSeveritySchema.optional().parse(values.severity), detail: values.detail,
          taskKey: values.task, scope: values.scope, evidence: values.evidence, blocksScope: values.blocks,
          options: values.option?.map(parseAttentionOption), dedupeKey: values.dedupe,
          replyThreadId,
          source: attentionSourceSchema.parse(values.source ?? "cli"),
        });
        const { item, deduplicated } = result;
        return reply(result, `${deduplicated ? "Updated" : "Added"} ${item.id}: ${item.title}`);
      }
      case "attention resolve": {
        if (values.dismiss && values.reopen) return fail("Cannot use --dismiss and --reopen together.");
        if (values.option && values.option.length > 1) return fail("Attention resolve accepts only one --option.");
        const status = values.dismiss ? "dismissed" : values.reopen ? "open" : "resolved";
        const result = await service.attention_resolve({
          id: args[0], status, selectedOption: values.option?.[0], resolutionNote: values.note,
        });
        const { item } = result;
        const lines = [`${item.id} is ${item.status}: ${item.title}`];
        if (item.replyThreadId && item.replyDeliveredAt) lines.push(`Reply delivered to ${item.replyThreadId}`);
        if (item.replyThreadId && item.replyDeliveryError) lines.push(`Reply delivery failed: ${item.replyDeliveryError}`);
        return reply(result, lines.join("\n"));
      }
      case "attention clear": {
        const result = await service.attention_clear_resolved(null);
        return reply(result, `Removed ${result.removed} closed attention item(s).`);
      }
      case "skills list": {
        const skills = await listSkills(io, pluginDir);
        return reply({ skills }, skills.map(({ name, description }) => `${name}: ${description}`).join("\n") || "No packaged skills.");
      }
      case "skills resolve": {
        const rawJson = values["request-json"];
        if (rawJson === undefined || rawJson.trim() === "") {
          return fail("skills resolve requires --request-json <json>.");
        }
        if (Buffer.byteLength(rawJson, "utf8") > MAX_SKILLS_REQUEST_JSON_BYTES) {
          return fail(`--request-json payload exceeds ${MAX_SKILLS_REQUEST_JSON_BYTES} bytes.`);
        }
        if (SECRET_IN_REQUEST_RE.test(rawJson)) {
          return fail("Refusing --request-json payload containing secret-like material.");
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawJson);
        } catch {
          return fail("Invalid JSON passed to --request-json.");
        }
        const request = SkillsRequestV1Schema.parse(decoded);
        const result = SkillsResultV1Schema.parse(await service.skills_resolve(request));
        const lines = [
          `Skills v${result.version} (${result.bbProjectId}, rev ${result.revision})`,
          ...result.units.map((unit) =>
            "error" in unit
              ? `  ${unit.unitKey}: ERROR [${unit.error.code}] ${unit.error.message}`
              : `  ${unit.unitKey}: ${unit.skills.map((s) => `${s.id} (${s.reason})`).join(", ") || "none"}`),
        ];
        return reply(result, lines.join("\n"));
      }
      case "release-train config": {
        const result = await service.release_train_config_get(null);
        return reply(result, [
          `Release Train config (revision ${result.configRevision}, ${result.capabilities.mode})`,
          ...result.projects.map(({ id, name, config }) => `  ${id} (${name}): mode=${config.mode}, strategy=${config.strategy}, window=${config.minLots}..${config.maxLots}`),
        ].join("\n"));
      }
      case "release-train set": {
        const targetProject = args[0];
        const current = await service.release_train_config_get(null);
        let next = current.rawProjects[targetProject] ?? createDefaultRepoConfig();
        if (values.preset !== undefined) {
          next = applyReleaseTrainPreset(ReleaseTrainPresetIdSchema.parse(values.preset), next);
        }
        if (values.mode !== undefined) {
          next = { ...next, mode: ReleaseTrainModeSchema.parse(values.mode) };
        }
        if (values.strategy !== undefined) {
          next = { ...next, integrationStrategy: IntegrationStrategySchema.parse(values.strategy) };
        }
        if (values.executor !== undefined) {
          const rawExec = values.executor.trim();
          let deliveryExecutor: DeliveryExecutor;
          if (rawExec === "deterministic-git") {
            deliveryExecutor = { kind: "deterministic-git" };
          } else if (rawExec === "ephemeral-integrator-thread") {
            deliveryExecutor = { kind: "ephemeral-integrator-thread" };
          } else if (rawExec.startsWith("crew-member:")) {
            const rest = rawExec.slice("crew-member:".length);
            const slash = rest.indexOf("/");
            if (slash <= 0 || slash === rest.length - 1) {
              return fail("Executor crew-member requires format crew-member:<crew>/<memberAddress>.");
            }
            deliveryExecutor = { kind: "crew-member", crew: rest.slice(0, slash), memberAddress: rest.slice(slash + 1) };
          } else if (rawExec.startsWith("graph-studio-flow:")) {
            const graphId = rawExec.slice("graph-studio-flow:".length).trim();
            if (!graphId) return fail("Executor graph-studio-flow requires format graph-studio-flow:<graphId>.");
            deliveryExecutor = { kind: "graph-studio-flow", graphId };
          } else {
            return fail(`Unsupported --executor value: ${rawExec}`);
          }
          next = { ...next, deliveryExecutor };
        }
        if (values.branch !== undefined) {
          next = { ...next, targetBranch: values.branch };
        }
        const minLots = numericOption.parse(values["min-lots"]);
        const maxLots = numericOption.parse(values["max-lots"]);
        const maxWaitMinutes = numericOption.parse(values["max-wait"]);
        const quiescenceSeconds = numericOption.parse(values.quiescence);
        if (minLots !== undefined || maxLots !== undefined || maxWaitMinutes !== undefined || quiescenceSeconds !== undefined) {
          next = {
            ...next,
            window: {
              ...next.window,
              ...(minLots !== undefined ? { minLots } : {}),
              ...(maxLots !== undefined ? { maxLots } : {}),
              ...(maxWaitMinutes !== undefined ? { maxWaitMinutes } : {}),
              ...(quiescenceSeconds !== undefined ? { quiescenceSeconds } : {}),
            },
          };
        }
        if (values["sync-ff-only"] !== undefined) {
          const enabled = z.enum(["true", "false"]).parse(values["sync-ff-only"]) === "true";
          next = { ...next, postReleaseLocalSync: { ...next.postReleaseLocalSync, enabled } };
        }
        if (values["pr-source-enabled"] !== undefined) {
          const enabled = z.enum(["true", "false"]).parse(values["pr-source-enabled"]) === "true";
          next = { ...next, prSource: { ...next.prSource, enabled } };
        }
        if (values["required-status-sources"] !== undefined) {
          const parsedSources = values["required-status-sources"]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          next = ReleaseTrainRepoConfigSchema.parse({
            ...next,
            prSource: { ...next.prSource, requiredStatusSources: parsedSources },
          });
        }
        if (values["config-source"] !== undefined) {
          next = { ...next, configSource: ReleaseTrainConfigSourceSchema.parse(values["config-source"]) };
        }
        const result = await service.release_train_config_upsert({
          projectId: targetProject,
          config: next,
          expectedRevision: current.configRevision,
          ...(values.repo ? { repo: resolve(cwd ?? process.cwd(), values.repo) } : {}),
        });
        return reply(result, `Updated release train config for ${targetProject} (revision ${result.configRevision}).`);
      }
      case "release-train reset": {
        const targetProject = args[0];
        const current = await service.release_train_config_get(null);
        const result = await service.release_train_config_reset({
          projectId: targetProject,
          expectedRevision: current.configRevision,
        });
        return reply(result, `Reset release train config for ${targetProject} (revision ${result.configRevision}).`);
      }
      case "release-train status": {
        const result = await service.release_train_status(values.project ? { projectId: values.project } : null);
        return reply(result, [
          `Release trains: ${result.trains.length}`,
          ...result.trains.flatMap((t) => {
            const lines = [
              `  ${t.projectId}: ${t.mode} [${t.state}] ${t.collected}/${t.maxLots}${t.paused ? " (paused)" : ""}${t.configSourceInfo?.summary ? ` | ${t.configSourceInfo.summary}` : ""}`,
            ];
            if (t.lastRejection) {
              const r = t.lastRejection;
              const meta = [
                r.command ? `cmd="${r.command}"` : null,
                r.rc !== undefined && r.rc !== null ? `rc=${r.rc}` : null,
                r.durationMs !== undefined && r.durationMs !== null ? `dur=${r.durationMs}ms` : null,
                r.failureKind ? `kind=${r.failureKind}` : null,
                r.logPath ? `log=${r.logPath}` : null,
              ].filter(Boolean).join(" | ");
              lines.push(`    lastRejection (${r.taskKey}): ${r.reason}${meta ? ` [${meta}]` : ""}`);
            }
            return lines;
          }),
        ].join("\n"));
      }
      case "release-train metrics": {
        const result = await service.release_train_metrics(values.project ? { projectId: values.project } : null);
        return reply(result, [
          `Trains completed: ${result.trainsCompleted} | Lots delivered: ${result.lotsDelivered}`,
          `Saved: ${result.prsSaved} PRs, ${result.deploysSaved} deploys, ${result.verifyRunsSaved} verify runs`,
          `Avg lead time: ${result.avgLeadTimeMs} ms | Evicted by bisect: ${result.lotsEvictedByBisect}`,
        ].join("\n"));
      }
      case "release-train ingest": {
        if (!values.manifest?.trim()) return fail("Release train ingest requires --manifest <path>.");
        const manifestPath = resolve(cwd ?? process.cwd(), values.manifest);
        const result = await service.release_train_ingest({
          manifestPath,
          ...(values["wave-root"] ? { waveRoot: resolve(cwd ?? process.cwd(), values["wave-root"]) } : {}),
          ...(values.project ? { projectId: values.project } : {}),
          ...(values.repo ? { repo: resolve(cwd ?? process.cwd(), values.repo) } : {}),
        });
        return reply(result, `${result.deduplicated ? "Deduplicated" : "Ingested"} lot ${result.lot.id} (${result.lot.taskKey}) for ${result.projectId}; pending=${result.pendingCount}.`);
      }
      case "release-train evaluate": {
        const activeRepoRuns = numericOption.parse(values["active-runs"]);
        const result = await service.release_train_evaluate({
          ...(values.project ? { projectId: values.project } : {}),
          ...(values.repo ? { repo: resolve(cwd ?? process.cwd(), values.repo) } : {}),
          ...(activeRepoRuns !== undefined ? { activeRepoRuns } : {}),
        });
        return reply(result, [
          `Evaluated ${result.evaluated.length} project(s).`,
          ...result.evaluated.map((e) => `  ${e.projectId}: ${e.action} (${e.reason})${e.trainId ? ` [${e.trainId}]` : ""}`),
        ].join("\n"));
      }
      case "release-train compose": {
        if (!values.train?.trim()) return fail("Release train compose requires --train <id>.");
        const result = await service.release_train_compose({
          trainId: values.train,
          ...(values.project ? { projectId: values.project } : {}),
          ...(values.repo ? { repo: resolve(cwd ?? process.cwd(), values.repo) } : {}),
          ...(values["base-sha"] ? { baseSha: values["base-sha"] } : {}),
        });
        return reply(result, `Composed ${result.trainId} (${result.trainBranch}): sha=${result.compositeSha.slice(0, 12)}, included=${result.includedLots.length}, deferred=${result.deferredConflicts.length}, mainConflicts=${result.mainConflicts.length}.`);
      }
      case "release-train bisect": {
        if (!values.train?.trim()) return fail("Release train bisect requires --train <id>.");
        if (!values["failure-kind"]?.trim()) return fail("Release train bisect requires --failure-kind <internal|external>.");
        const failureKind = z.enum(["internal", "external"]).parse(values["failure-kind"]);
        const failingFiles = values["failing-files"]
          ? values["failing-files"].split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const result = await service.release_train_bisect({
          trainId: values.train,
          failureKind,
          failingFiles,
        });
        const suspect = "suspectedCulprit" in result && result.suspectedCulprit ? ` (suspect=${result.suspectedCulprit})` : "";
        const culprit = "culpritLotId" in result && result.culpritLotId ? ` (culprit=${result.culpritLotId})` : "";
        return reply(result, `Bisect ${result.trainId}: ${result.action}${suspect}${culprit}.`);
      }
      case "release-train flush": {
        const result = await service.release_train_action({ action: "flush", projectId: args[0] });
        return reply(result, `Flushed release train for ${args[0]}.`);
      }
      case "release-train pause": {
        const result = await service.release_train_action({ action: "pause", projectId: args[0] });
        return reply(result, `Paused release train for ${args[0]}.`);
      }
      case "release-train resume": {
        const result = await service.release_train_action({ action: "resume", projectId: args[0] });
        return reply(result, `Resumed release train for ${args[0]}.`);
      }
      case "release-train exclude": {
        if (!values.lot?.trim()) return fail("Release train exclude requires --lot <lotId>.");
        const result = await service.release_train_action({ action: "exclude", projectId: args[0], lotId: values.lot });
        return reply(result, `Excluded lot ${values.lot} from ${args[0]}.`);
      }
      case "release-train promote": {
        if (!values.lot?.trim()) return fail("Release train promote requires --lot <lotId>.");
        const result = await service.release_train_action({ action: "promote", projectId: args[0], lotId: values.lot });
        return reply(result, `Promoted lot ${values.lot} as urgent in ${args[0]}.`);
      }
      case "release-train sync-local": {
        if (!values.repo?.trim()) return fail("Release train sync-local requires --repo <path>.");
        if (!values.branch?.trim()) return fail("Release train sync-local requires --branch <branch>.");
        const result = await service.release_train_sync_local({
          repo: resolve(cwd ?? process.cwd(), values.repo),
          branch: values.branch,
          ...(values.remote ? { remote: values.remote } : {}),
        });
        return reply(result, `Sync local (${values.branch}): ${result.status}${result.reason ? ` (${result.reason})` : ""}.`);
      }
      case "capacity status": {
        if (!service.capacity_status) return fail("Capacity service is not enabled on this host.", "capacity_unavailable");
        const result = await service.capacity_status(values.host ? { hostId: values.host } : null);
        const reasonLines = result.sensorReasons
          ? Object.entries(result.sensorReasons).map(([sensor, reason]) => `Sensor ${sensor}: ${reason}`)
          : [];
        return reply(result, [
          `Capacity ${result.hostId} (rev ${result.revision}, profile=${result.policy.profile}, mode=${result.policy.mode})`,
          `Limits: maxRuns=${result.limits.maxRuns}, maxWorkers=${result.limits.maxWorkers}`,
          `Queue: ready=${result.queue.ready}, running=${result.queue.running}, held=${result.queue.held}`,
          `Decision: ${result.decision?.reason ?? "none"}`,
          ...reasonLines,
        ].join("\n"));
      }
      case "capacity update": {
        if (!service.capacity_update) return fail("Capacity service is not enabled on this host.", "capacity_unavailable");
        const expectedRevision = parseNonNegativeIntFlag(values["expected-revision"], "--expected-revision");
        const rawPatch = values["patch-json"];
        if (rawPatch === undefined || rawPatch.trim() === "") {
          return fail("capacity update requires --patch-json <json>.", "invalid_input");
        }
        if (Buffer.byteLength(rawPatch, "utf8") > MAX_CAPACITY_JSON_BYTES) {
          return fail(`--patch-json payload exceeds ${MAX_CAPACITY_JSON_BYTES} bytes.`, "payload_too_large");
        }
        if (SECRET_IN_REQUEST_RE.test(rawPatch)) {
          return fail("Refusing --patch-json payload containing secret-like material.", "secret_detected");
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawPatch);
        } catch {
          return fail("Invalid JSON passed to --patch-json.", "invalid_input");
        }
        if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
          return fail("--patch-json must decode to a JSON object.", "invalid_input");
        }
        const result = await service.capacity_update({
          ...(values.host ? { hostId: values.host } : {}),
          expectedRevision,
          patch: decoded as Record<string, unknown>,
        });
        return reply(result, `Updated capacity ${result.hostId} to revision ${result.revision} (profile=${result.policy.profile}, mode=${result.policy.mode}).`);
      }
      case "capacity pause":
      case "capacity resume":
      case "capacity drain": {
        if (!service.capacity_control) return fail("Capacity service is not enabled on this host.", "capacity_unavailable");
        const action = verb.split(" ")[1] as "pause" | "resume" | "drain";
        const expectedRevision = parseNonNegativeIntFlag(values["expected-revision"], "--expected-revision");
        const targetCount = values["target-count"] !== undefined
          ? parseNonNegativeIntFlag(values["target-count"], "--target-count")
          : undefined;
        const result = await service.capacity_control({
          ...(values.host ? { hostId: values.host } : {}),
          expectedRevision,
          action,
          ...(targetCount !== undefined ? { targetCount } : {}),
        });
        return reply(result, `Capacity ${result.hostId} ${action} -> mode=${result.policy.mode} (rev ${result.revision}).`);
      }
      case "capacity decide": {
        if (!service.capacity_decide) return fail("Capacity service is not enabled on this host.", "capacity_unavailable");
        if (!values["input-file"]?.trim()) {
          return fail("capacity decide requires --input-file <path>.", "invalid_input");
        }
        let allowedDir: string;
        if (capacityInputDir) {
          allowedDir = capacityInputDir;
        } else {
          allowedDir = resolveDefaultPrivateCapacityInputDir();
          await fs.mkdir(allowedDir, { recursive: true, mode: 0o700 });
        }
        const content = await readPrivateCapacityInputFile(values["input-file"], allowedDir);
        let decoded: unknown;
        try {
          decoded = JSON.parse(content);
        } catch {
          return fail("Invalid JSON in capacity decide --input-file.", "invalid_input");
        }
        const parsed = CapacityDecideInputSchema.parse(decoded);
        const result = await service.capacity_decide({
          ...parsed,
          ...(values.host ? { hostId: values.host } : {}),
        });
        return reply(result, `Capacity decide ${result.hostId} (rev ${result.revision}): ${result.reason} (grants=${result.grants.length}, held=${result.held.length}).`);
      }
      case "nodes status": {
        if (!service.nodes_status) return fail("Nodes service is not enabled on this host.", "nodes_unavailable");
        const result = await service.nodes_status(values.node ? { nodeId: values.node } : null);
        return reply(result, [
          `Nodes (rev ${result.revision}, channel=${result.channel}): ${result.nodes.length}`,
          ...result.nodes.map((node) =>
            `  ${node.id}: ${node.connectionState} (${node.enabled ? "enabled" : "disabled"}) ${node.url}${node.snapshot ? ` [${node.snapshot.estado}]` : ""}`),
        ].join("\n"));
      }
      case "nodes config": {
        if (!service.nodes_config_get) return fail("Nodes service is not enabled on this host.", "nodes_unavailable");
        const result = await service.nodes_config_get(null);
        return reply(result, [
          `Nodes config v${result.version} (rev ${result.revision}): ${result.nodes.length} node(s)`,
          ...result.nodes.map((node) =>
            `  ${node.id}: ${node.url} (${node.enabled ? "enabled" : "disabled"}, projects=${node.projectos.join(",") || "none"})`),
        ].join("\n"));
      }
      case "nodes set": {
        if (!service.nodes_config_upsert) return fail("Nodes service is not enabled on this host.", "nodes_unavailable");
        const expectedRevision = parseNonNegativeIntFlag(values["expected-revision"], "--expected-revision");
        const rawNodes = values["nodes-json"];
        if (rawNodes === undefined || rawNodes.trim() === "") {
          return fail("nodes set requires --nodes-json <json>.", "invalid_input");
        }
        if (Buffer.byteLength(rawNodes, "utf8") > MAX_CAPACITY_JSON_BYTES) {
          return fail(`--nodes-json payload exceeds ${MAX_CAPACITY_JSON_BYTES} bytes.`, "payload_too_large");
        }
        if (SECRET_IN_REQUEST_RE.test(rawNodes)) {
          return fail("Refusing --nodes-json payload containing secret-like material.", "secret_detected");
        }
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawNodes);
        } catch {
          return fail("Invalid JSON passed to --nodes-json.", "invalid_input");
        }
        if (!Array.isArray(decoded)) {
          return fail("--nodes-json must decode to a JSON array of node configs.", "invalid_input");
        }
        const nodes = z.array(NodeConfigInputSchema).parse(decoded);
        const result = await service.nodes_config_upsert({ expectedRevision, nodes });
        return reply(result, `Updated nodes config to revision ${result.revision} (${result.nodes.length} node(s)).`);
      }
      case "prompts": {
        if (!service.prompts_list) return fail("Prompt templates service is not enabled on this host.", "prompts_unavailable");
        const result = await service.prompts_list(null);
        return reply(result, [
          `Prompt templates: ${result.prompts.length}`,
          ...result.prompts.map((item) =>
            `  ${item.id}: v${item.version} (${item.source}, sha256=${item.sha256.slice(0, 12)}, updatedAt=${item.updatedAt ?? "never"})`),
        ].join("\n"));
      }
      case "prompts show": {
        if (!service.prompts_get) return fail("Prompt templates service is not enabled on this host.", "prompts_unavailable");
        const result = await service.prompts_get({ id: args[0] });
        return reply(result, [
          `Prompt: ${result.id}`,
          `Version: ${result.version} (${result.source})`,
          `SHA-256: ${result.sha256}`,
          `Updated: ${result.updatedAt ?? "never"}`,
          "",
          result.body,
        ].join("\n"));
      }
      case "prompts set": {
        if (!service.prompts_set) return fail("Prompt templates service is not enabled on this host.", "prompts_unavailable");
        const fileFlag = values.file?.trim();
        if (!fileFlag) return fail("prompts set requires --file <path>.", "invalid_input");
        const expectedVersion = parseNonNegativeIntFlag(values["expected-version"], "--expected-version");
        const body = await readPromptFile(resolve(cwd ?? process.cwd(), fileFlag), fileSystem);
        const result = await service.prompts_set({
          id: args[0],
          body,
          expectedVersion,
          updatedBy: "cli",
        });
        return reply(
          result,
          `Updated prompt ${result.id} to v${result.version} (${result.source}, sha256=${result.sha256.slice(0, 12)}).`,
        );
      }
      case "prompts reset": {
        if (!service.prompts_reset) return fail("Prompt templates service is not enabled on this host.", "prompts_unavailable");
        const result = await service.prompts_reset({ id: args[0], updatedBy: "cli" });
        return reply(
          result,
          `Reset prompt ${result.id} to default seed at v${result.version} (${result.source}, sha256=${result.sha256.slice(0, 12)}).`,
        );
      }
      case "doctor": {
        const [health, skills, manifest] = await Promise.all([
          service.diagnostics(), listSkills(io, pluginDir), io.readFile(join(pluginDir, "package.json"), "utf8"),
        ]);
        const { version } = versionSchema.parse(JSON.parse(manifest));
        const { mode, integrations, discoveredModels, guardMode, errors } = health;
        return reply({ version, ...health, skillsCount: skills.length }, [
          `Harness Workflow v${version} (${mode})`, `Guard: ${guardMode}`, `Packaged skills: ${skills.length}`,
          `Discovered models: ${discoveredModels.length}`, ...discoveredModels.map(({ id }) => `  ${id}`),
          "Integrations:", formatIntegrations(integrations), ...errors,
        ].join("\n"));
      }
    }
    return fail(`Unknown command: ${verb}`);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
    return fail(error instanceof Error ? error.message : String(error), code);
  }
}
