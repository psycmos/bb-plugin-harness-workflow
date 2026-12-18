import { CrewAttentionItemSchema, sanitizeAttentionText } from "../attention";
import type {
  BbRuntimeProbe,
  CrewAttentionItem,
  DiscoveredProviderModel,
  GraphStudioGraphsReader,
  InstalledPluginEntry,
  IntegrationHealth,
  OptionalIntegrationId,
  PoolCapacitySnapshot,
} from "./types";

declare module "./types" {
  interface DiscoveredProviderModel {
    supportedReasoningEfforts?: string[];
    defaultReasoningEffort?: string;
    supportedServiceTiers?: string[];
  }
}

const integrationIds = ["crew", "firstmate-crew", "account-pool-balanced"] as const;
const graphStudioId = "graph-studio";
const poolId = "account-pool-balanced";
type PoolSource = Exclude<PoolCapacitySnapshot["source"], "standalone">;

const details: Record<IntegrationHealth["status"], string> = {
  connected: "Plugin is running.",
  not_installed: "Plugin is not installed.",
  disabled: "Plugin is disabled.",
  unavailable: "Plugin could not be reached.",
  optional: "Optional plugin was not detected.",
};

async function graphStudioHealth(read: GraphStudioGraphsReader | undefined): Promise<IntegrationHealth> {
  let graphs: string[] | null = null;
  try {
    const result = await read?.();
    graphs = Array.isArray(result) ? result.filter((id) => typeof id === "string") : null;
  } catch {
    graphs = null;
  }
  if (graphs === null) {
    return {
      id: graphStudioId, installed: false, running: false, status: "optional", version: null, detail: details.optional,
    };
  }
  return {
    id: graphStudioId, installed: true, running: true, status: "connected", version: null,
    detail: graphs.length > 0
      ? `${graphs.length} custom ${graphs.length === 1 ? "graph" : "graphs"} available`
      : "Graph Studio available",
    summary: { graphs: graphs.slice(0, 50) },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function findPlugin(plugins: InstalledPluginEntry[], id: OptionalIntegrationId | PoolSource) {
  const excludeBalanced = id === "account-pool" ? "(?!-balanced(?:$|[-_.]))" : "";
  const variant = new RegExp(`(?:^|[-_.])${id}${excludeBalanced}(?:$|[-_.])`);
  return plugins.find((plugin) => plugin?.id === id) ?? plugins.find((plugin) => {
    if (typeof plugin?.id !== "string") return false;
    const name = plugin.id.split("/").at(-1) ?? "";
    return variant.test(name) && (id !== "crew" || !name.includes("firstmate-crew"));
  });
}

function findPoolPlugin(plugins: InstalledPluginEntry[]) {
  const running = plugins.filter((plugin) => plugin?.status === "running" && plugin.enabled !== false);
  for (const candidates of [running, plugins]) {
    for (const source of [poolId, "account-pool"] as const) {
      const plugin = findPlugin(candidates, source);
      if (plugin) return { plugin, source };
    }
  }
  return undefined;
}

function pluginHealth(id: OptionalIntegrationId, plugin: InstalledPluginEntry | undefined): IntegrationHealth {
  let status: IntegrationHealth["status"] = "not_installed";
  if (plugin) {
    if (plugin.enabled === false || plugin.status === "disabled") status = "disabled";
    else if (plugin.status === "running" || (plugin.status === undefined && plugin.enabled === true)) {
      status = "connected";
    } else status = "unavailable";
  }
  return {
    id,
    ...(id === poolId ? { detectedPluginId: plugin?.id ?? null } : {}),
    installed: plugin !== undefined, running: status === "connected", status,
    version: typeof plugin?.version === "string" ? plugin.version : null,
    detail: details[status],
  };
}

function isPercent(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function readyAccountCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function normalizePoolCapacity(payload: unknown, source: PoolSource): PoolCapacitySnapshot | undefined {
  const envelope = record(payload);
  const summary = record(envelope?.summary) ?? record(envelope?.data) ?? envelope;
  const rawPools = Array.isArray(payload) ? payload : summary?.pools;
  const poolMap = record(rawPools);
  if (!Array.isArray(rawPools) && !poolMap) {
    const providers = record(summary?.providers);
    if (!providers || summary?.available === false) return undefined;

    const entries = Object.entries(providers);
    let hasSummary = entries.length === 0;
    const pools: PoolCapacitySnapshot["pools"] = [];
    const usageEntries: Array<[string, number]> = [];
    for (const [poolKey, value] of entries) {
      const provider = record(value);
      if (!provider || typeof provider.readyCount !== "number" || !poolKey.trim()) continue;
      const { readyCount, totalEnabled, minUsedPercent, exhausted } = provider;
      hasSummary = true;
      if (totalEnabled === 0 && readyCount === 0) continue;

      const readyAccounts = readyAccountCount(readyCount);
      const usedPercent = isPercent(minUsedPercent) ? minUsedPercent : null;
      const state = exhausted === true || readyAccounts === 0 || (usedPercent !== null && usedPercent >= 95)
        ? "red"
        : usedPercent === null || usedPercent >= 60 ? "yellow" : "green";
      pools.push({ poolKey, state, usedPercent, readyAccounts });
      if (usedPercent !== null) usageEntries.push([poolKey, usedPercent]);
    }
    if (!hasSummary) return undefined;
    return { source, available: true, pools, usageMap: Object.fromEntries(usageEntries) };
  }

  const entries = Array.isArray(rawPools)
    ? rawPools.map((pool): [string, unknown] => ["", pool])
    : Object.entries(poolMap ?? {});
  const pools: PoolCapacitySnapshot["pools"] = [];
  for (const [key, value] of entries) {
    const pool = record(value);
    if (!pool) continue;
    const poolKey = typeof pool.poolKey === "string" ? pool.poolKey : key;
    if (!poolKey.trim()) continue;
    const { state, usedPercent, readyAccounts } = pool;
    pools.push({
      poolKey,
      state: state === "green" || state === "yellow" || state === "red" ? state : "unknown",
      usedPercent: isPercent(usedPercent) ? usedPercent : null,
      readyAccounts: readyAccountCount(readyAccounts),
    });
  }
  if (entries.length > 0 && pools.length === 0) return undefined;

  const usageMap = Object.fromEntries(
    Object.entries(record(summary?.usageMap) ?? {}).filter((entry): entry is [string, number] =>
      isPercent(entry[1])),
  );
  return { source, available: summary?.available !== false, pools, usageMap };
}

async function readPoolCapacity(probe: BbRuntimeProbe, installedId: string, source: PoolSource) {
  for (const id of new Set([installedId, source])) {
    for (const method of ["status", "poolSummary"]) {
      try {
        const capacity = normalizePoolCapacity(await probe.callPluginRpc?.(id, method, null), source);
        if (capacity?.available) return capacity;
      } catch {
        // The other read-only endpoint may still be available.
      }
    }
  }
  try {
    const capacity = normalizePoolCapacity(await probe.readPoolSummaryCli?.(installedId), source);
    if (capacity?.available) return capacity;
  } catch {
    // The public CLI summary may also be unavailable.
  }
  return undefined;
}

function normalizeCapabilityList(raw: unknown, objectKey: "reasoningEffort" | "id"): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const candidate = typeof item === "string"
      ? item.trim()
      : (item !== null && typeof item === "object" && objectKey in item
        && typeof (item as Record<string, unknown>)[objectKey] === "string")
        ? ((item as Record<string, unknown>)[objectKey] as string).trim()
        : "";
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

function normalizeModels(models: DiscoveredProviderModel[]): DiscoveredProviderModel[] {
  if (!Array.isArray(models)) throw new TypeError("Expected a list of provider models.");
  const byId = new Map<string, DiscoveredProviderModel>();
  for (const entry of models) {
    if (!entry) continue;
    const { id, provider, model, label, supportedReasoningEfforts, defaultReasoningEffort, supportedServiceTiers } = entry;
    if (typeof provider !== "string" || !/^[^/\s]+$/.test(provider)
      || typeof model !== "string" || !/^[^/\s]+(?:\/[^/\s]+)*$/.test(model)
      || id !== `${provider}/${model}` || byId.has(id)) continue;
    const efforts = normalizeCapabilityList(supportedReasoningEfforts, "reasoningEffort");
    const defaultEffort = typeof defaultReasoningEffort === "string" && defaultReasoningEffort.trim()
      ? defaultReasoningEffort.trim()
      : undefined;
    const tiers = normalizeCapabilityList(supportedServiceTiers, "id");
    byId.set(id, {
      id,
      provider,
      model,
      ...(typeof label === "string" ? { label } : {}),
      ...(efforts !== undefined ? { supportedReasoningEfforts: efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultReasoningEffort: defaultEffort } : {}),
      ...(tiers !== undefined ? { supportedServiceTiers: tiers } : {}),
    });
  }
  return [...byId.values()];
}

export async function probeOptionalIntegrations(
  probe: BbRuntimeProbe, { listGraphStudioGraphs }: { listGraphStudioGraphs?: GraphStudioGraphsReader } = {},
): Promise<{
  mode: "standalone" | "enhanced";
  integrations: IntegrationHealth[];
  capacity: PoolCapacitySnapshot;
  models: DiscoveredProviderModel[];
  crewAttention: CrewAttentionItem[];
  errors: string[];
}> {
  const errors: string[] = [];
  let integrations: IntegrationHealth[];
  let pool: ReturnType<typeof findPoolPlugin>;
  try {
    const plugins = await probe.listPlugins();
    if (!Array.isArray(plugins)) throw new TypeError("Expected a list of plugins.");
    pool = findPoolPlugin(plugins);
    integrations = integrationIds.map((id) => pluginHealth(id, id === poolId ? pool?.plugin : findPlugin(plugins, id)));
    for (const health of integrations) {
      if (health.status === "unavailable") errors.push(`${health.id}: Plugin is not running.`);
    }
  } catch {
    const detail = "Could not list installed plugins.";
    errors.push(detail);
    integrations = integrationIds.map((id) => ({
      ...pluginHealth(id, undefined), status: "unavailable", detail,
    }));
  }

  // Graph Studio is an optional authoring surface: it never changes mode or raises errors.
  integrations.push(await graphStudioHealth(listGraphStudioGraphs));

  let capacity: PoolCapacitySnapshot = { source: "standalone", available: false, pools: [], usageMap: {} };
  const poolHealth = integrations.find(({ id }) => id === poolId);
  if (pool && poolHealth?.running) {
    const snapshot = await readPoolCapacity(probe, pool.plugin.id, pool.source);
    if (snapshot) {
      capacity = snapshot;
      poolHealth.summary = { pools: snapshot.pools, usageMap: snapshot.usageMap };
    } else {
      const detail = "Could not read an available pool capacity summary.";
      poolHealth.status = "unavailable";
      poolHealth.detail = detail;
      errors.push(`${poolId}: ${detail}`);
    }
  }

  let models: DiscoveredProviderModel[] = [];
  try {
    if (probe.listProviderModels) models = normalizeModels(await probe.listProviderModels());
  } catch {
    errors.push("Could not list provider models.");
  }

  let crewAttention: CrewAttentionItem[] = [];
  if (integrations.some(({ id, status }) => id === "crew" && status === "connected")) {
    try {
      const payload = await probe.readCrewAttention?.();
      if (Array.isArray(payload)) {
        for (const entry of payload) {
          const parsed = CrewAttentionItemSchema.safeParse(entry);
          if (!parsed.success) continue;
          const item = parsed.data;
          crewAttention.push({
            ...item,
            title: sanitizeAttentionText(item.title, 240),
            detail: sanitizeAttentionText(item.detail, 800),
          });
          if (crewAttention.length === 50) break;
        }
      }
    } catch {
      crewAttention = [];
    }
  }

  return {
    mode: integrations.some(({ id, status }) => id !== graphStudioId && status === "connected") ? "enhanced" : "standalone",
    integrations, capacity, models, errors, crewAttention,
  };
}

export const WAVE_GRAPH_ID = "onda-limitada";
const ACTIVE_GRAPH_RUN_STATUSES = ["running", "waiting-human"] as const;
const RUNS_PAGE_LIMIT = 200;
const RUNS_MAX_PAGES = 5;
const MAX_CHILD_THREADS = 500;

export interface ActiveGraphPendingQuestion {
  nodeId: string;
  label: string;
  question: string;
}

export interface ActiveGraphRun {
  runId: string;
  graphId: string;
  status: (typeof ACTIVE_GRAPH_RUN_STATUSES)[number];
  startedAt: string | null;
  updatedAt?: string | null;
  threadId?: string | null;
  pendingQuestion?: ActiveGraphPendingQuestion | null;
}

export interface ActiveGraphRunsSnapshot {
  runs: ActiveGraphRun[];
  /** Child threads of the node runs of the active wave runs: the only threads the plugin raises questions for. */
  childThreadIds: string[];
}

function isoTimestamp(value: unknown): string | null {
  const millis = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(millis) && millis > 0 ? new Date(millis).toISOString() : null;
}

/**
 * Reads the active `onda-limitada` runs from Graph Studio (`listRuns`, read-only).
 * `null` when Graph Studio cannot be reached; a partial read is never reported as complete.
 */
export async function readActiveGraphRuns(probe: BbRuntimeProbe): Promise<ActiveGraphRunsSnapshot | null> {
  if (!probe.callPluginRpc) return null;
  const byId = new Map<string, ActiveGraphRun>();
  const childThreadIds = new Set<string>();
  try {
    for (const status of ACTIVE_GRAPH_RUN_STATUSES) {
      let cursor: string | null = null;
      for (let page = 0; page < RUNS_MAX_PAGES; page++) {
        const payload = record(await probe.callPluginRpc(graphStudioId, "listRuns", {
          status, limit: RUNS_PAGE_LIMIT, ...(cursor ? { cursor } : {}),
        }));
        if (!Array.isArray(payload?.runs)) return null;
        for (const entry of payload.runs) {
          const run = record(entry);
          if (!run || typeof run.id !== "string" || run.graphId !== WAVE_GRAPH_ID || run.status !== status) continue;
          const pq = record(run.pendingQuestion);
          const pendingQuestion = pq && typeof pq.question === "string" && pq.question.trim() !== ""
            ? {
                nodeId: typeof pq.nodeId === "string" ? pq.nodeId : "human",
                label: typeof pq.label === "string" ? pq.label : "Human decision",
                question: pq.question.trim(),
              }
            : null;
          byId.set(run.id, {
            runId: run.id,
            graphId: WAVE_GRAPH_ID,
            status,
            startedAt: isoTimestamp(run.createdAt ?? run.startedAt),
            updatedAt: isoTimestamp(run.updatedAt ?? run.createdAt ?? run.startedAt),
            threadId: typeof run.threadId === "string" && run.threadId.trim() !== "" ? run.threadId : null,
            pendingQuestion,
          });
          for (const nodeRun of Array.isArray(run.nodeRuns) ? run.nodeRuns : []) {
            const child = record(nodeRun)?.childThreadId;
            if (typeof child === "string" && child !== "" && childThreadIds.size < MAX_CHILD_THREADS) childThreadIds.add(child);
          }
        }
        const next: unknown = payload.nextCursor;
        if (typeof next !== "string" || next === "") break;
        if (page === RUNS_MAX_PAGES - 1) return null;
        cursor = next;
      }
    }
  } catch {
    return null;
  }
  const runs = [...byId.values()].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  return { runs, childThreadIds: [...childThreadIds] };
}
