export interface InstalledPluginEntry {
  id: string;
  version?: string;
  status?: string;
  enabled?: boolean;
}

export interface DiscoveredProviderModel {
  id: string;
  provider: string;
  model: string;
  label?: string;
}

export interface BbRuntimeProbe {
  listPlugins: () => Promise<InstalledPluginEntry[]>;
  callPluginRpc?: <T = unknown>(pluginId: string, method: string, input?: unknown) => Promise<T>;
  listProviderModels?: () => Promise<DiscoveredProviderModel[]>;
}

export type OptionalIntegrationId = "crew" | "firstmate-crew" | "account-pool-balanced";

export interface IntegrationHealth {
  id: OptionalIntegrationId;
  installed: boolean;
  running: boolean;
  status: "connected" | "not_installed" | "disabled" | "unavailable";
  version: string | null;
  detail: string;
  summary?: Record<string, unknown>;
}

export interface PoolCapacitySnapshot {
  source: "account-pool-balanced" | "standalone";
  available: boolean;
  pools: Array<{
    poolKey: string;
    state: "green" | "yellow" | "red" | "unknown";
    usedPercent: number | null;
    readyAccounts: number;
  }>;
  usageMap: Record<string, number>;
}
