import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { AttentionKindSchema, AttentionSeveritySchema, type AttentionItem, type AttentionOption } from "../attention";
import { profileIdSchema } from "../engine";
import { GuardModeSchema } from "../guard";
import type { createHarnessService } from "../../server";

type Service = ReturnType<typeof createHarnessService>;
export const MAX_PLAN_SIZE = 256_000;

export interface HarnessCliDeps {
  service: Pick<Service,
    "get_overview" | "decisor_triage" | "plan_validate" | "plan_assign" | "team_get" |
    "guard_get" | "guard_update_config" | "checkGuard" | "diagnostics" |
    "attention_list" | "attention_add" | "attention_resolve" | "attention_clear_resolved">;
  fs?: {
    readFile?(path: string, encoding: "utf8"): Promise<string>;
    readdir?(path: string): Promise<string[]>;
    stat?(path: string): Promise<{ size: number; isFile(): boolean }>;
  };
  cwd?: string;
  pluginDir?: string;
}

const commands = [
  { name: "help", summary: "Show this help", usage: "bb harness help [--json]" },
  { name: "status", summary: "Show workflow status", usage: "bb harness status [--json]" },
  { name: "triage", summary: "Triage a request in shadow mode", usage: 'bb harness triage "<request>" [--json]' },
  { name: "plan validate", summary: "Validate a plan contract", usage: "bb harness plan validate <file> [--strict-owned-paths] [--json]" },
  { name: "plan assign", summary: "Assign a wave", usage: "bb harness plan assign <file> [--wave N] [--profile balanced|economy|quality] [--json]" },
  { name: "templates", summary: "List team templates and overrides", usage: "bb harness templates [--json]" },
  { name: "guard status", summary: "Show guard mode, packs and audit totals", usage: "bb harness guard status [--json]" },
  { name: "guard mode", summary: "Set guard mode", usage: "bb harness guard mode <advisory|enforce> [--confirm] [--json]" },
  { name: "guard check", summary: "Evaluate and audit a command without executing it", usage: 'bb harness guard check "<command>" [--json]' },
  { name: "attention list", summary: "List open attention and the read-only Crew mirror. Use --status to include closed items", usage: "bb harness attention list [--status open|resolved|dismissed|all] [--json]" },
  {
    name: "attention add", summary: "Raise a decision, finding or blocker",
    usage: 'bb harness attention add --kind <decision|finding|blocker> --title "<title>" [--severity critical|high|medium|info] [--detail "<text>"] [--task <KEY>] [--scope "<area>"] [--evidence "<file:line>"] [--blocks "<waiting scope>"] [--option "<key[*]:label>" ...] [--dedupe "<key>"] [--source cli|agent|wave] [--json]',
  },
  { name: "attention resolve", summary: "Resolve, dismiss or reopen an attention item", usage: 'bb harness attention resolve <id> [--option "<key>"] [--note "<text>"] [--dismiss] [--reopen] [--json]' },
  { name: "attention clear", summary: "Clear resolved and dismissed attention items", usage: "bb harness attention clear [--json]" },
  { name: "skills list", summary: "List packaged skills", usage: "bb harness skills list [--json]" },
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
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  "strict-owned-paths": { type: "boolean" },
  wave: { type: "string" },
  profile: { type: "string" },
  confirm: { type: "boolean" },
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
  source: { type: "string" },
  note: { type: "string" },
  dismiss: { type: "boolean" },
  reopen: { type: "boolean" },
} as const;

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

export async function runHarnessCli(
  argv: string[], { service, fs: fileSystem, cwd, pluginDir = fileURLToPath(new URL("../../", import.meta.url)) }: HarnessCliDeps,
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
  const fail = (error: string) => ({
    exitCode: 1, stderr: jsonRequested ? JSON.stringify({ error }) : error,
  });

  try {
    const { values, positionals } = parseArgs({ args: argv, options: optionDefinitions, allowPositionals: true });
    const [command, ...args] = positionals;
    if (values.help || command === undefined || command === "help") return reply({ help }, help);
    const group = ["plan", "guard", "skills", "attention"].includes(command);
    const verb = group ? `${command} ${args.shift() ?? ""}` : command;
    const spec = commands.find(({ name }) => name === verb);
    if (!spec) return fail(`Unknown command: ${verb}. Run bb harness help.`);
    for (const flag of Object.keys(values)) {
      if (!spec.usage.includes(`--${flag}`)) return fail(`Unexpected option --${flag}. Usage: ${spec.usage}`);
    }
    const takesArgument = ["triage", "plan validate", "plan assign", "guard mode", "guard check", "attention resolve"].includes(verb);
    if (args.length !== Number(takesArgument)) return fail(`Usage: ${spec.usage}`);

    switch (verb) {
      case "status": {
        const result = await service.get_overview(null);
        return reply(result, [
          `Mode: ${result.mode}`, `Guard: ${result.guardMode}`, `Models: ${result.modelsCount}`,
          `Active template: ${result.activeTemplateId}`, `Decisions: ${result.triageTelemetry.total}`,
          `Alerts: ${result.alerts.length}`, "Integrations:", formatIntegrations(result.integrations),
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
        const response = await service.plan_assign({ content, wave, profile });
        if (!response.ok) return jsonRequested ? reply(response, response.error, 1) : fail(response.error);
        const { result } = response;
        return reply(response, [
          `Wave ${result.wave} (${result.profile})`,
          ...result.assignments.map(({ taskId, author, reviewers }) =>
            `  ${taskId}: ${author.modelId} | reviewers: ${reviewers.map(({ modelId }) => modelId).join(", ") || "none"}`),
        ].join("\n"));
      }
      case "templates": {
        const { activeTemplateId, roleOverrides, templates } = await service.team_get(null);
        return reply({ activeTemplateId, roleOverrides, templates }, [
          `Active template: ${activeTemplateId}`,
          ...templates.map(({ id }) => `  ${id}`),
          `Overrides: ${Object.entries(roleOverrides).map(([role, model]) => `${role}=${model}`).join(", ") || "none"}`,
        ].join("\n"));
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
        const result = await service.attention_add({
          kind: AttentionKindSchema.parse(values.kind), title: values.title,
          severity: AttentionSeveritySchema.optional().parse(values.severity), detail: values.detail,
          taskKey: values.task, scope: values.scope, evidence: values.evidence, blocksScope: values.blocks,
          options: values.option?.map(parseAttentionOption), dedupeKey: values.dedupe,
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
        return reply(result, `${result.item.id} is ${result.item.status}: ${result.item.title}`);
      }
      case "attention clear": {
        const result = await service.attention_clear_resolved(null);
        return reply(result, `Removed ${result.removed} closed attention item(s).`);
      }
      case "skills list": {
        const skills = await listSkills(io, pluginDir);
        return reply({ skills }, skills.map(({ name, description }) => `${name}: ${description}`).join("\n") || "No packaged skills.");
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
    return fail(error instanceof Error ? error.message : String(error));
  }
}
