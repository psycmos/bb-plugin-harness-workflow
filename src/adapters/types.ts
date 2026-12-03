import type { CrewAttentionItem } from "../attention";

export type { CrewAttentionItem } from "../attention";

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
  readCrewAttention?: () => Promise<CrewAttentionItem[]>;
  readPoolSummaryCli?: (pluginId: string) => Promise<unknown>;
  listProviderModels?: () => Promise<DiscoveredProviderModel[]>;
}

export type OptionalIntegrationId = "crew" | "firstmate-crew" | "account-pool-balanced" | "graph-studio";

/** Reads the IDs of the user's own graphs; `null` when Graph Studio is not available. */
export type GraphStudioGraphsReader = () => Promise<string[] | null>;

export interface IntegrationHealth {
  id: OptionalIntegrationId;
  detectedPluginId?: string | null;
  installed: boolean;
  running: boolean;
  status: "connected" | "not_installed" | "disabled" | "unavailable" | "optional";
  version: string | null;
  detail: string;
  summary?: Record<string, unknown>;
}

export interface PoolCapacitySnapshot {
  source: "account-pool-balanced" | "account-pool" | "standalone";
  available: boolean;
  pools: Array<{
    poolKey: string;
    state: "green" | "yellow" | "red" | "unknown";
    usedPercent: number | null;
    readyAccounts: number;
  }>;
  usageMap: Record<string, number>;
}
