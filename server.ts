import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { YAMLParseError } from "yaml";
import { harnessCliCommands, MAX_PLAN_SIZE, runHarnessCli } from "./src/cli";
import { getMessages } from "./src/i18n";
import { localizeIntegrationDetail } from "./src/i18n/pt";
import { probeOptionalIntegrations, type BbRuntimeProbe } from "./src/adapters";
import {
  AttentionItemSchema, AttentionKindSchema, AttentionOptionSchema, AttentionSeveritySchema,
  AttentionStatusSchema, AttentionSummarySchema, CrewAttentionItemSchema, resolveAttentionItem, summarizeAttention,
  sanitizeAttentionText, upsertAttentionItem, type AttentionItem, type CrewAttentionItem,
} from "./src/attention";
import {
  assignWave, catalogModelSchema, DEFAULT_MODELS, DEFAULT_ROLE_GUIDE, DEFAULT_TEAM_TEMPLATES,
  getEffectiveRolePolicy, localeSchema, mergeDynamicModels, parsePlanContract, planContractSchema,
  profileIdSchema, roleGuideEntrySchema, summarizeTriageTelemetry, teamTemplateSchema,
  triageRecordSchema, triageRequest, triageVariantSchema, validatePlanContract,
  validationResultSchema, waveAssignmentResultSchema,
} from "./src/engine";
import {
  appendAuditEvent, evaluateCommand, GuardAuditEventSchema, GuardConfigSchema, GuardModeSchema,
  GuardRulePackIdSchema, GuardSeveritySchema, GUARD_RULE_PACKS, summarizeGuardEvents,
  type GuardAuditSource,
} from "./src/guard";
import {
  createHarnessStore, HARNESS_CHANGED_CHANNEL, overrideRoleSchema, roleOverridesSchema, type HarnessTeam,
} from "./src/server/storage";

const integrationSchema = z.object({
  id: z.enum(["crew", "firstmate-crew", "account-pool-balanced"]),
  detectedPluginId: z.string().nullable().optional(),
  installed: z.boolean(),
  running: z.boolean(),
  status: z.enum(["connected", "not_installed", "disabled", "unavailable"]),
  version: z.string().nullable(),
  detail: z.string(),
  summary: z.record(z.string(), z.unknown()).optional(),
});
const poolCapacitySchema = z.object({
  source: z.enum(["account-pool-balanced", "account-pool", "standalone"]),
  available: z.boolean(),
  pools: z.array(z.object({
    poolKey: z.string(),
    state: z.enum(["green", "yellow", "red", "unknown"]),
    usedPercent: z.number().nullable(),
    readyAccounts: z.number(),
  })),
  usageMap: z.record(z.string(), z.number()),
});
const alertSchema = z.object({
  id: z.string(),
  severity: z.enum(["critical", "high", "medium", "info"]),
  source: z.enum(["guard", "decisor", "integration"]),
  title: z.string(),
  detail: z.string(),
  timestamp: z.string(),
});
const telemetrySchema = z.object({
  total: z.number(),
  byVariant: z.record(triageVariantSchema, z.number()),
  suspensionRate: z.number(),
  averageLatencyMs: z.number(),
  recentAlerts: z.array(z.object({ id: z.string(), timestamp: z.string(), vetoReasons: z.array(z.string()) })),
});
const localizedText = z.object({ en: z.string(), pt: z.string() });
const ruleFields = {
  severity: GuardSeveritySchema,
  title: localizedText,
  remediation: localizedText,
};
const guardSummarySchema = z.object({
  total: z.number(),
  blocked: z.number(),
  warned: z.number(),
  byPack: z.record(GuardRulePackIdSchema, z.number()),
  bySeverity: z.record(GuardSeveritySchema, z.number()),
});
const guardHistoryFields = { events: z.array(GuardAuditEventSchema), summary: guardSummarySchema };
const teamStateSchema = z.object({
  activeTemplateId: z.string(),
  roleOverrides: roleOverridesSchema,
  effectivePolicy: z.record(overrideRoleSchema, catalogModelSchema),
});
const assignmentInput = z.object({
  content: z.string().min(1).max(MAX_PLAN_SIZE),
  wave: z.number().int().positive().optional(),
  profile: profileIdSchema.optional(),
});
const planError = z.object({ ok: z.literal(false), error: z.string() });
const cleared = z.object({ cleared: z.literal(true) });
const guardCommandSchema = z.string().min(1).max(4000);

export const rpcContract = defineRpcContract({
  get_overview: {
    input: z.null(),
    output: z.object({
      locale: localeSchema,
      mode: z.enum(["standalone", "enhanced"]),
      integrations: z.array(integrationSchema),
      poolCapacity: poolCapacitySchema,
      modelsCount: z.number(),
      activeTemplateId: z.string(),
      guardMode: GuardModeSchema,
      guardSummary: guardSummarySchema,
      triageTelemetry: telemetrySchema,
      attentionSummary: AttentionSummarySchema,
      alerts: z.array(alertSchema).max(20),
    }),
  },
  set_locale: {
    input: z.object({ locale: localeSchema }),
    output: z.object({ locale: localeSchema }),
  },
  team_get: {
    input: z.null(),
    output: teamStateSchema.extend({
      models: z.array(catalogModelSchema),
      templates: z.array(teamTemplateSchema),
      roleGuide: z.array(roleGuideEntrySchema),
    }),
  },
  team_apply_template: {
    input: z.object({ templateId: z.string().min(1), clearOverrides: z.boolean().optional() }),
    output: teamStateSchema,
  },
  team_set_override: {
    input: z.object({ role: overrideRoleSchema, modelId: z.string().nullable() }),
    output: teamStateSchema,
  },
  decisor_triage: {
    input: z.object({ request: z.string().trim().min(1).max(4000) }),
    output: z.object({ record: triageRecordSchema, telemetry: telemetrySchema }),
  },
  decisor_list: {
    input: z.null(),
    output: z.object({ records: z.array(triageRecordSchema), telemetry: telemetrySchema }),
  },
  decisor_clear: { input: z.null(), output: cleared },
  plan_validate: {
    input: z.object({ content: z.string().min(1).max(MAX_PLAN_SIZE), strictOwnedPaths: z.boolean().optional() }),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), validation: validationResultSchema, plan: planContractSchema }),
      planError,
    ]),
  },
  plan_assign: {
    input: assignmentInput,
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), result: waveAssignmentResultSchema }),
      planError,
    ]),
  },
  guard_get: {
    input: z.null(),
    output: z.object({
      config: GuardConfigSchema,
      packs: z.array(z.object({
        id: GuardRulePackIdSchema,
        title: localizedText,
        description: localizedText,
        enabled: z.boolean(),
        ruleCount: z.number(),
        rules: z.array(z.object({ ...ruleFields, id: z.string(), description: localizedText })),
      })),
      ...guardHistoryFields,
      poolCapacity: poolCapacitySchema,
    }),
  },
  guard_update_config: {
    input: z.object({
      mode: GuardModeSchema.optional(),
      enabledPacks: z.partialRecord(GuardRulePackIdSchema, z.boolean()).optional(),
      confirmEnforce: z.boolean().optional(),
    }),
    output: z.object({ config: GuardConfigSchema }),
  },
  guard_dry_run: {
    input: z.object({ command: guardCommandSchema, recordAudit: z.boolean().optional() }),
    output: z.object({
      ...guardHistoryFields,
      decision: z.object({
        allowed: z.boolean(),
        action: z.enum(["allow", "warn", "block"]),
        mode: GuardModeSchema,
        commandPreview: z.string(),
        evaluatedAt: z.string(),
        matches: z.array(z.object({ ...ruleFields, ruleId: z.string(), pack: GuardRulePackIdSchema })),
      }),
    }),
  },
  guard_clear_audit: { input: z.null(), output: cleared },
  attention_list: {
    input: z.object({ status: z.enum(["open", "resolved", "dismissed", "all"]).optional() }).nullable(),
    output: z.object({
      items: z.array(AttentionItemSchema), crewItems: z.array(CrewAttentionItemSchema), summary: AttentionSummarySchema,
    }),
  },
  attention_add: {
    input: z.object({
      kind: AttentionKindSchema,
      severity: AttentionSeveritySchema.optional(),
      title: z.string().trim().min(1).max(160),
      detail: z.string().max(1500).optional(),
      taskKey: z.string().trim().max(40).nullable().optional(),
      scope: z.string().trim().max(120).nullable().optional(),
      evidence: z.string().trim().max(240).nullable().optional(),
      blocksScope: z.string().trim().max(240).nullable().optional(),
      options: z.array(AttentionOptionSchema).max(6).optional(),
      dedupeKey: z.string().trim().max(120).nullable().optional(),
      source: z.enum(["cli", "ui", "agent", "wave"]).optional(),
    }),
    output: z.object({ item: AttentionItemSchema, deduplicated: z.boolean(), summary: AttentionSummarySchema }),
  },
  attention_resolve: {
    input: z.object({
      id: z.string().min(1), status: AttentionStatusSchema,
      selectedOption: z.string().trim().max(24).nullable().optional(),
      resolutionNote: z.string().max(1000).nullable().optional(),
    }),
    output: z.object({ item: AttentionItemSchema, summary: AttentionSummarySchema }),
  },
  attention_clear_resolved: {
    input: z.null(),
    output: z.object({ removed: z.number().int().nonnegative(), summary: AttentionSummarySchema }),
  },
});

type RpcInput<K extends keyof typeof rpcContract> = z.input<(typeof rpcContract)[K]["input"]>;

function compareAttention(a: AttentionItem, b: AttentionItem) {
  const severity = AttentionSeveritySchema.options;
  return Number(b.status === "open") - Number(a.status === "open")
    || severity.indexOf(a.severity) - severity.indexOf(b.severity)
    || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

function parsePlanInput(content: string) {
  try {
    return parsePlanContract(content);
  } catch (error) {
    // YAML excerpts and schema errors can contain input values or keys.
    if (error instanceof YAMLParseError) {
      const position = error.linePos?.[0];
      throw new Error(position
        ? `Invalid plan YAML at line ${position.line}, column ${position.col}.`
        : "Invalid plan YAML.");
    }
    throw new Error("Input does not contain a valid plan contract.");
  }
}

function rows(payload: unknown, field: string): unknown[] {
  if (Array.isArray(payload)) return payload;
  const parsed = z.object({ [field]: z.array(z.unknown()) }).safeParse(payload);
  return parsed.success ? parsed.data[field] : [];
}

const installedPluginSchema = z.object({
  id: z.string().min(1), status: z.string().optional(), enabled: z.boolean().optional(),
  version: z.string().optional(),
});
const modelRowSchema = z.object({
  id: z.string().optional(), provider: z.string().optional(), providerId: z.string().optional(),
  routeProviderId: z.string().optional(), model: z.string().optional(),
  label: z.string().optional(), displayName: z.string().optional(),
});
const providerRowSchema = z.object({
  id: z.string().min(1), available: z.boolean().optional(), models: z.array(z.unknown()).optional(),
});
const projectRowSchema = z.object({ id: z.string().min(1) });
const crewRowSchema = z.object({
  name: z.string().min(1), summary: z.string().catch(""),
  escalated: z.array(z.unknown()).catch([]), members: z.array(z.unknown()).catch([]),
});
const escalatedRowSchema = z.object({
  id: z.string().min(1), title: z.string().min(1), owner: z.string().catch(""),
});
const crewMemberRowSchema = z.object({
  key: z.string().min(1), activity: z.string().catch(""), needsYou: z.array(z.string()).min(1),
});

function* crewAttentionFromOverview(projectId: string, overview: unknown): Iterable<CrewAttentionItem> {
  for (const row of rows(overview, "crews")) {
    const { data: crew } = crewRowSchema.safeParse(row);
    if (!crew) continue;
    for (const entry of crew.escalated) {
      const { data: item } = escalatedRowSchema.safeParse(entry);
      if (!item) continue;
      yield {
        id: `crew-esc-${projectId}-${item.id}`, crew: crew.name, member: item.owner || crew.name,
        projectId, kind: "escalated", threadId: null,
        title: sanitizeAttentionText(item.title, 240),
        detail: sanitizeAttentionText(`Escalated item in crew ${crew.name}`, 800),
      };
    }
    for (const entry of crew.members) {
      const { data: member } = crewMemberRowSchema.safeParse(entry);
      if (!member) continue;
      yield {
        id: `crew-q-${projectId}-${crew.name}-${member.key}`, crew: crew.name, member: member.key,
        projectId, kind: "question", threadId: null,
        title: sanitizeAttentionText(`${member.key}@${crew.name}: ${member.needsYou.join(", ")}`, 240),
        detail: sanitizeAttentionText(crew.summary || member.activity || "Waiting for human input", 800),
      };
    }
  }
}

function normalizeModels(entries: unknown[], providerId?: string) {
  return entries.flatMap((entry) => {
    const { data } = modelRowSchema.safeParse(entry);
    if (!data) return [];
    const separator = data.id?.indexOf("/") ?? -1;
    const provider = data.provider ?? data.providerId ?? data.routeProviderId ?? providerId
      ?? (separator > 0 ? data.id?.slice(0, separator) : undefined);
    const model = data.model ?? (provider && data.id?.startsWith(provider + "/")
      ? data.id.slice(provider.length + 1) : data.id);
    if (!provider || !model || !/^[^/\s]+$/.test(provider) || !/^[^/\s]+(?:\/[^/\s]+)*$/.test(model)) return [];
    const label = data.label ?? data.displayName;
    return [{ id: `${provider}/${model}`, provider, model, ...(label ? { label } : {}) }];
  });
}

function resolveBbCli() {
  if (process.env.BB_CLI) return process.env.BB_CLI;
  if (process.argv[1]) {
    const packagedCli = resolve(dirname(process.argv[1]), "..", "..", "host-daemon", "dist", "bb");
    if (existsSync(packagedCli)) return packagedCli;
  }
  return "bb";
}

export function createBbRuntimeProbe(bb: BbPluginApi): BbRuntimeProbe {
  let poolSummary: { expiresAt: number; result: Promise<unknown> } | undefined;
  function readSdk() {
    try {
      return bb.sdk;
    } catch {
      return undefined;
    }
  }

  return {
    async listPlugins() {
      const sdk = readSdk();
      if (!sdk) return [];
      return rows(await sdk.plugins.list(), "plugins")
        .flatMap((row) => {
          const parsed = installedPluginSchema.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        });
    },
    async readCrewAttention() {
      try {
        const sdk = readSdk();
        if (!sdk) return [];
        const projects = rows(await sdk.projects.list(), "projects").slice(0, 20);
        const overviews = await Promise.all(projects.map(async (row) => {
          const { data: project } = projectRowSchema.safeParse(row);
          if (!project) return [];
          try {
            const overview = await sdk.plugins.callRpc({
              pluginId: "crew", method: "projectOverview", input: { projectId: project.id }, outputSchema: z.unknown(),
            });
            return crewAttentionFromOverview(project.id, overview);
          } catch {
            return [];
          }
        }));
        const items = new Map<string, CrewAttentionItem>();
        for (const overview of overviews) {
          for (const item of overview) {
            if (items.has(item.id)) continue;
            items.set(item.id, item);
            if (items.size === 50) return [...items.values()];
          }
        }
        return [...items.values()];
      } catch {
        return [];
      }
    },
    async callPluginRpc<T>(pluginId: string, method: string, input: unknown = null): Promise<T> {
      const sdk = readSdk();
      if (!sdk) throw new Error("BB SDK is unavailable");
      const payload = z.json().parse(input);
      const call = (name: string) =>
        sdk.plugins.callRpc({ pluginId, method: name, input: payload, outputSchema: z.unknown() });
      try {
        return await call(method) as T;
      } catch (error) {
        const name = pluginId.split("/").at(-1);
        const isPool = name === "account-pool-balanced" || name === "account-pool";
        if (!isPool || method !== "status") throw error;
        return await call("status.get") as T;
      }
    },
    readPoolSummaryCli() {
      const now = Date.now();
      if (poolSummary && now < poolSummary.expiresAt) return poolSummary.result;

      const result = new Promise<string>((resolveOutput, reject) => {
        execFile(resolveBbCli(), ["pool", "status", "--summary"], { timeout: 5000 }, (error, stdout) => {
          if (error) reject(error);
          else resolveOutput(stdout);
        });
      }).then((stdout): unknown => JSON.parse(stdout)).catch(() => undefined);
      poolSummary = { expiresAt: now + 30_000, result };
      return result;
    },
    async listProviderModels() {
      try {
        const providers = readSdk()?.providers;
        if (!providers) return [];
        const result = typeof providers.models === "function" ? await providers.models() : await providers.list();
        const providerRows = rows(Array.isArray(result) ? [] : result, "providers");
        const models = normalizeModels(rows(result, "models"));
        const byProvider = await Promise.all(
          [...providerRows, ...(Array.isArray(result) ? result : [])].map(async (row) => {
            const { data } = providerRowSchema.safeParse(row);
            if (!data || data.available === false) return [];
            if (data.models) return normalizeModels(data.models, data.id);
            if (Array.isArray(result) || models.some(({ provider }) => provider === data.id)) return [];
            try {
              return normalizeModels(rows(await providers.models({ providerId: data.id }), "models"), data.id);
            } catch {
              return [];
            }
          }),
        );
        return [...models, ...byProvider.flat()];
      } catch {
        return [];
      }
    },
  };
}

export function createHarnessService({
  store, probe = { listPlugins: async () => [] }, defaultLocale = "en",
}: {
  store: ReturnType<typeof createHarnessStore>;
  probe?: BbRuntimeProbe;
  defaultLocale?: z.infer<typeof localeSchema>;
}) {
  // Queue read-modify-write operations shared by CLI and RPC. A failed write
  // must not prevent subsequent operations from running.
  let pending: Promise<unknown> = Promise.resolve();
  function mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  }

  async function runtime() {
    const state = await probeOptionalIntegrations(probe);
    return { ...state, catalog: mergeDynamicModels(DEFAULT_MODELS, state.models) };
  }

  async function readCrewItems() {
    if (!probe.readCrewAttention) return [];
    const { crewAttention } = await probeOptionalIntegrations({
      listPlugins: () => probe.listPlugins(), readCrewAttention: probe.readCrewAttention.bind(probe),
    });
    return crewAttention;
  }

  function availableOverrides(team: HarnessTeam, models: typeof DEFAULT_MODELS) {
    const ids = new Set(models.map(({ id }) => id));
    return roleOverridesSchema.parse(Object.fromEntries(
      Object.entries(team.roleOverrides).filter(([, id]) => ids.has(id)),
    ));
  }

  function teamState(team: HarnessTeam, models: typeof DEFAULT_MODELS) {
    return {
      ...team,
      effectivePolicy: getEffectiveRolePolicy(models, team.activeTemplateId, availableOverrides(team, models)),
    };
  }

  const guardHistory = (events: z.infer<typeof GuardAuditEventSchema>[]) => ({ events, summary: summarizeGuardEvents(events) });
  const triageHistory = (records: z.infer<typeof triageRecordSchema>[]) => ({ records, telemetry: summarizeTriageTelemetry(records) });
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

  async function checkGuard(input: RpcInput<"guard_dry_run">, source: GuardAuditSource) {
    const { command, recordAudit } = rpcContract.guard_dry_run.input.parse(input);
    return mutate(async () => {
      const config = await store.getGuardConfig();
      const decision = evaluateCommand(command, config);
      let events = await store.getGuardAudit();
      if (recordAudit !== false && decision.action !== "allow") {
        events = await store.setGuardAudit(appendAuditEvent(events, decision, source, config.maxAuditEvents));
      }
      return { decision, ...guardHistory(events) };
    });
  }

  const handlers = {
    async get_overview(_input: null) {
      const [{ mode, integrations: runtimeIntegrations, capacity, catalog, crewAttention }, locale, team, config, events, records, attentionItems] =
        await Promise.all([runtime(), store.getLocale(defaultLocale), store.getTeam(), store.getGuardConfig(),
          store.getGuardAudit(), store.getTriageRecords(), store.getAttentionItems()]);
      const { alertTitles, vetoReasons: vetoLabels } = getMessages(locale).overview;
      const integrations = runtimeIntegrations.map((integration) => ({
        ...integration, detail: localizeIntegrationDetail(integration.detail, locale),
      }));
      const triageTelemetry = summarizeTriageTelemetry(records);
      const now = new Date().toISOString();
      const alerts: z.infer<typeof alertSchema>[] = [
        ...events.map((event) => ({
          id: event.id, severity: event.highestSeverity, source: "guard" as const,
          title: alertTitles[event.action],
          detail: event.commandPreview, timestamp: event.timestamp,
        })),
        ...triageTelemetry.recentAlerts.map(({ id, timestamp, vetoReasons }) => ({
          id, timestamp, severity: "high" as const, source: "decisor" as const,
          title: alertTitles.triageSuspended,
          detail: vetoReasons.map((reason) => Object.hasOwn(vetoLabels, reason)
            ? vetoLabels[reason as keyof typeof vetoLabels] : reason).join(", "),
        })),
        ...integrations.filter(({ status }) => status === "unavailable").map(({ id, detail }) => ({
          id, detail: `${id}: ${detail}`, severity: "info" as const, source: "integration" as const,
          title: alertTitles.integrationUnavailable, timestamp: now,
        })),
      ];
      return {
        locale, mode, integrations, poolCapacity: capacity, modelsCount: catalog.length,
        activeTemplateId: team.activeTemplateId, guardMode: config.mode, guardSummary: summarizeGuardEvents(events),
        triageTelemetry, attentionSummary: summarizeAttention(attentionItems, crewAttention),
        alerts: alerts.reverse().sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 20),
      };
    },
    async set_locale(input: RpcInput<"set_locale">) {
      const { locale } = rpcContract.set_locale.input.parse(input);
      return mutate(async () => ({ locale: await store.setLocale(locale) }));
    },
    async team_get(_input: null) {
      const [{ catalog }, team] = await Promise.all([runtime(), store.getTeam()]);
      return {
        ...teamState(team, catalog), models: catalog,
        templates: [...DEFAULT_TEAM_TEMPLATES], roleGuide: [...DEFAULT_ROLE_GUIDE],
      };
    },
    async team_apply_template(input: RpcInput<"team_apply_template">) {
      const { templateId, clearOverrides } = rpcContract.team_apply_template.input.parse(input);
      if (!DEFAULT_TEAM_TEMPLATES.some(({ id }) => id === templateId)) throw new Error(`Unknown team template: ${templateId}`);
      const { catalog } = await runtime();
      return mutate(async () => {
        const { roleOverrides } = await store.getTeam();
        const team = await store.setTeam({ activeTemplateId: templateId, roleOverrides: clearOverrides ? {} : roleOverrides });
        return teamState(team, catalog);
      });
    },
    async team_set_override(input: RpcInput<"team_set_override">) {
      const { role, modelId } = rpcContract.team_set_override.input.parse(input);
      const { catalog } = await runtime();
      if (modelId !== null && !catalog.some(({ id }) => id === modelId)) throw new Error(`Unknown model: ${modelId}`);
      return mutate(async () => {
        const team = await store.getTeam();
        const roleOverrides = { ...team.roleOverrides };
        if (modelId === null) delete roleOverrides[role];
        else roleOverrides[role] = modelId;
        return teamState(await store.setTeam({ ...team, roleOverrides }), catalog);
      });
    },
    async decisor_triage(input: RpcInput<"decisor_triage">) {
      const { request } = rpcContract.decisor_triage.input.parse(input);
      return mutate(async () => {
        const record = triageRequest(request);
        const records = await store.setTriageRecords([...(await store.getTriageRecords()), record]);
        return { record, telemetry: summarizeTriageTelemetry(records) };
      });
    },
    async decisor_list(_input: null) {
      return triageHistory(await store.getTriageRecords());
    },
    async decisor_clear(_input: null) {
      return mutate(async () => {
        await store.setTriageRecords([]);
        return { cleared: true as const };
      });
    },
    async plan_validate(input: RpcInput<"plan_validate">) {
      try {
        const { content, strictOwnedPaths } = rpcContract.plan_validate.input.parse(input);
        const plan = parsePlanInput(content);
        return { ok: true as const, validation: validatePlanContract(plan, { strictOwnedPaths }), plan };
      } catch (error) {
        return { ok: false as const, error: errorMessage(error) };
      }
    },
    async plan_assign(input: RpcInput<"plan_assign">) {
      try {
        const { content, wave, profile } = rpcContract.plan_assign.input.parse(input);
        const plan = parsePlanInput(content);
        const [{ catalog, capacity }, team] = await Promise.all([runtime(), store.getTeam()]);
        const result = assignWave(plan, {
          wave, profile, models: catalog, poolUsage: capacity.usageMap, roleOverrides: availableOverrides(team, catalog),
        });
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, error: errorMessage(error) };
      }
    },
    async guard_get(_input: null) {
      const [config, events, { capacity }] = await Promise.all([store.getGuardConfig(), store.getGuardAudit(), runtime()]);
      const packs = GUARD_RULE_PACKS.map(({ id, title, description, rules }) => ({
        id, title, description, enabled: config.enabledPacks[id], ruleCount: rules.length,
        rules: rules.map(({ id, severity, title, description, remediation }) => ({ id, severity, title, description, remediation })),
      }));
      return { config, packs, ...guardHistory(events), poolCapacity: capacity };
    },
    async guard_update_config(input: RpcInput<"guard_update_config">) {
      const { mode, enabledPacks, confirmEnforce } = rpcContract.guard_update_config.input.parse(input);
      return mutate(async () => {
        const current = await store.getGuardConfig();
        if (mode === "enforce" && current.mode !== "enforce" && confirmEnforce !== true) {
          throw new Error("Explicit confirmation (confirmEnforce: true) is required to enable enforce mode");
        }
        const nextPacks = { ...current.enabledPacks };
        for (const id of GuardRulePackIdSchema.options) {
          const enabled = enabledPacks?.[id];
          if (typeof enabled === "boolean") nextPacks[id] = enabled;
        }
        return { config: await store.setGuardConfig({
          ...current, mode: mode ?? current.mode, enabledPacks: nextPacks,
        }) };
      });
    },
    guard_dry_run: (input: RpcInput<"guard_dry_run">) => checkGuard(input, "ui-tester"),
    async guard_clear_audit(_input: null) {
      return mutate(async () => {
        await store.setGuardAudit([]);
        return { cleared: true as const };
      });
    },
    async attention_list(input: RpcInput<"attention_list">) {
      const status = rpcContract.attention_list.input.parse(input)?.status;
      const [allItems, crewItems] = await Promise.all([store.getAttentionItems(), readCrewItems()]);
      const items = status && status !== "all" ? allItems.filter((item) => item.status === status) : allItems;
      return { items: items.sort(compareAttention), crewItems, summary: summarizeAttention(allItems, crewItems) };
    },
    async attention_add(input: RpcInput<"attention_add">) {
      const { severity, source, ...fields } = rpcContract.attention_add.input.parse(input);
      const { item, deduplicated, items } = await mutate(async () => {
        const result = upsertAttentionItem(await store.getAttentionItems(), {
          ...fields, severity: severity ?? (fields.kind === "finding" ? "medium" : "high"), source: source ?? "ui",
        });
        return { ...result, items: await store.setAttentionItems(result.items) };
      });
      return { item, deduplicated, summary: summarizeAttention(items, await readCrewItems()) };
    },
    async attention_resolve(input: RpcInput<"attention_resolve">) {
      const resolution = rpcContract.attention_resolve.input.parse(input);
      const { id, selectedOption } = resolution;
      const { item, items } = await mutate(async () => {
        const result = resolveAttentionItem(await store.getAttentionItems(), resolution);
        if (!result.item) throw new Error(`No attention item with id ${id}`);
        const { options } = result.item;
        if (selectedOption != null && options.length && !options.some(({ key }) => key === selectedOption)) {
          throw new Error("Invalid selectedOption: choose one of the attention item's option keys.");
        }
        return { item: result.item, items: await store.setAttentionItems(result.items) };
      });
      return { item, summary: summarizeAttention(items, await readCrewItems()) };
    },
    async attention_clear_resolved(_input: null) {
      const { removed, items } = await mutate(async () => {
        const existing = await store.getAttentionItems();
        const openItems = existing.filter(({ status }) => status === "open");
        return { removed: existing.length - openItems.length, items: await store.setAttentionItems(openItems) };
      });
      return { removed, summary: summarizeAttention(items, await readCrewItems()) };
    },
  };

  async function diagnostics() {
    const [{ mode, integrations, models, errors }, config] = await Promise.all([
      probeOptionalIntegrations(probe), store.getGuardConfig(),
    ]);
    return { mode, integrations, discoveredModels: models, guardMode: config.mode, errors };
  }

  return { ...handlers, checkGuard, diagnostics };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    defaultLocale: { type: "string", label: "Default language (en or pt)", default: "en" },
  });
  const { defaultLocale } = await settings.get();
  let active = true;
  const store = createHarnessStore(bb.storage.kv, (topic) => {
    if (active) bb.realtime.publish(HARNESS_CHANGED_CHANNEL, { topic });
  });
  const { checkGuard, diagnostics, ...handlers } = createHarnessService({
    store, probe: createBbRuntimeProbe(bb), defaultLocale: localeSchema.safeParse(defaultLocale).data,
  });
  bb.rpc.register(rpcContract, handlers);
  const service = { ...handlers, checkGuard, diagnostics };
  const entryDir = new URL(".", import.meta.url);
  const pluginDir = fileURLToPath(entryDir.pathname.endsWith("/dist/") ? new URL("..", entryDir) : entryDir);
  bb.cli.register({
    name: "harness",
    summary: "Inspect workflow health, manage attention, triage requests, plan waves, list teams and skills, and evaluate guard rules",
    commands: harnessCliCommands,
    rendersHelp: true,
    run: (argv, { cwd }) => runHarnessCli(argv, { service, cwd, pluginDir }),
  });
  bb.onDispose(() => { active = false; });
}
