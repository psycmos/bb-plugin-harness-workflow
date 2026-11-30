import type {
  BbRuntimeProbe,
  DiscoveredProviderModel,
  InstalledPluginEntry,
  IntegrationHealth,
  OptionalIntegrationId,
  PoolCapacitySnapshot,
} from "./types";

const integrationIds = ["crew", "firstmate-crew", "account-pool-balanced"] as const;
const poolId = "account-pool-balanced";

const details: Record<IntegrationHealth["status"], string> = {
  connected: "Plugin is running.",
  not_installed: "Plugin is not installed.",
  disabled: "Plugin is disabled.",
  unavailable: "Plugin could not be reached.",
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function findPlugin(plugins: InstalledPluginEntry[], id: OptionalIntegrationId) {
  const variant = new RegExp(`(?:^|[-_.])${id}(?:$|[-_.])`);
  return plugins.find((plugin) => plugin?.id === id) ?? plugins.find((plugin) => {
    if (typeof plugin?.id !== "string") return false;
    const name = plugin.id.split("/").at(-1) ?? "";
    return variant.test(name) && (id !== "crew" || !name.includes("firstmate-crew"));
  });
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
    id, installed: plugin !== undefined, running: status === "connected", status,
    version: typeof plugin?.version === "string" ? plugin.version : null,
    detail: details[status],
  };
}

function isPercent(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function normalizePoolCapacity(payload: unknown): PoolCapacitySnapshot | undefined {
  const envelope = record(payload);
  const summary = record(envelope?.summary) ?? record(envelope?.data) ?? envelope;
  const rawPools = Array.isArray(payload) ? payload : summary?.pools;
  const poolMap = record(rawPools);
  if (!Array.isArray(rawPools) && !poolMap) return undefined;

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
      readyAccounts: typeof readyAccounts === "number" && Number.isSafeInteger(readyAccounts) && readyAccounts >= 0
        ? readyAccounts : 0,
    });
  }
  if (entries.length > 0 && pools.length === 0) return undefined;

  const usageMap = Object.fromEntries(
    Object.entries(record(summary?.usageMap) ?? {}).filter((entry): entry is [string, number] =>
      isPercent(entry[1])),
  );
  return { source: poolId, available: summary?.available !== false, pools, usageMap };
}

async function readPoolCapacity(probe: BbRuntimeProbe, installedId: string) {
  for (const id of new Set([poolId, installedId])) {
    for (const method of ["status", "poolSummary"]) {
      try {
        if (!probe.callPluginRpc) return undefined;
        const capacity = normalizePoolCapacity(await probe.callPluginRpc(id, method, null));
        if (capacity?.available) return capacity;
      } catch {
        // The other read-only endpoint may still be available.
      }
    }
  }
  return undefined;
}

function normalizeModels(models: DiscoveredProviderModel[]): DiscoveredProviderModel[] {
  if (!Array.isArray(models)) throw new TypeError("Expected a list of provider models.");
  const byId = new Map<string, DiscoveredProviderModel>();
  for (const entry of models) {
    if (!entry) continue;
    const { id, provider, model, label } = entry;
    if (typeof provider !== "string" || !/^[^/\s]+$/.test(provider)
      || typeof model !== "string" || !/^[^/\s]+(?:\/[^/\s]+)*$/.test(model)
      || id !== `${provider}/${model}` || byId.has(id)) continue;
    byId.set(id, typeof label === "string" ? { id, provider, model, label } : { id, provider, model });
  }
  return [...byId.values()];
}

export async function probeOptionalIntegrations(probe: BbRuntimeProbe): Promise<{
  mode: "standalone" | "enhanced";
  integrations: IntegrationHealth[];
  capacity: PoolCapacitySnapshot;
  models: DiscoveredProviderModel[];
  errors: string[];
}> {
  const errors: string[] = [];
  let integrations: IntegrationHealth[];
  let poolPluginId: string = poolId;
  try {
    const plugins = await probe.listPlugins();
    if (!Array.isArray(plugins)) throw new TypeError("Expected a list of plugins.");
    integrations = integrationIds.map((id) => {
      const plugin = findPlugin(plugins, id);
      if (id === poolId && plugin) poolPluginId = plugin.id;
      return pluginHealth(id, plugin);
    });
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

  let capacity: PoolCapacitySnapshot = { source: "standalone", available: false, pools: [], usageMap: {} };
  const poolHealth = integrations.find(({ id }) => id === poolId);
  if (poolHealth?.running) {
    const snapshot = await readPoolCapacity(probe, poolPluginId);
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

  return {
    mode: integrations.some(({ status }) => status === "connected") ? "enhanced" : "standalone",
    integrations, capacity, models, errors,
  };
}
