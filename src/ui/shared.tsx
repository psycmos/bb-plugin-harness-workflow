import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { DEFAULT_EXECUTION_POLICY, executionPolicyFields, executionPolicySchema, type ExecutionPolicy } from "../engine/model-catalog";
import type { RoleGuideEntry, RoleId, TeamTemplate, TriageRecord, TriageVariant } from "../engine/index";
import type {
  GuardAuditEvent,
  GuardConfig,
  GuardDecision,
  GuardEventSummary,
  GuardRulePackId,
  GuardSeverity,
} from "../guard/index";
import type { IntegrationHealth, PoolCapacitySnapshot } from "../adapters/index";
import type {
  AttentionItem,
  AttentionKind,
  AttentionOption,
  AttentionSeverity,
  AttentionStatus,
  AttentionSummary,
  CrewAttentionItem,
} from "../attention/types";
import type { ComplianceSummary } from "../auditor/types";
import type { summarizeWatchdog, ThreadContextSnapshot, WatchdogConfig } from "../watchdog";
import { getMessages, type Locale, type Messages } from "../i18n/index";
export type { Locale, Messages } from "../i18n/index";
export type { RoleGuideEntry, TriageRecord } from "../engine/index";
import type { ReleaseTrainCardLabels, TrainView } from "./ReleaseTrainCard";
import type {
  ReleaseTrainSettingsLabels,
  TrainCapabilities,
  TrainProjectConfig,
  TrainSettingsProject,
} from "./ReleaseTrainSettings";
import type { ProfilePatch, ProfileStoreV1 } from "../server/project-profiles";
import type { PublicSkillEntry } from "../server/skill-catalog";
import type {
  NodeConnectionState,
  NodeCurrentJob,
  NodeRealtimeEvent,
  NodeRuntimeStatus,
  NodeSnapshot,
  NodeState,
  NodeStepState,
} from "../server/nodes-conector";
import type {
  NodeConfig,
  NodesConfigUpsertInput,
  NodesStoreV1,
} from "../server/nodes-store";
import type { NodesStatusInput, NodesStatusResponse } from "../server/nodes-rpc";
import type {
  DeliveryRoutingStoreV1,
  ProjectDeliveryRouting,
} from "../delivery-routing/schema";
import type { RoutingConfigUpsertInput } from "../delivery-routing/rpc";
export type {
  NodeConnectionState,
  NodeCurrentJob,
  NodeRealtimeEvent,
  NodeRuntimeStatus,
  NodeSnapshot,
  NodeState,
  NodeStepState,
  NodeConfig,
  NodesConfigUpsertInput,
  NodesStoreV1,
  NodesStatusInput,
  NodesStatusResponse,
  DeliveryRoutingStoreV1,
  ProjectDeliveryRouting,
  RoutingConfigUpsertInput,
};

export const HARNESS_NODES_CHANNEL = "harness-nodes";
export const HARNESS_CAPACITY_CHANNEL = "harness-capacity";
import { SkillRefSchema, type SkillPolicyRoleKey, type SkillsRequestV1, type SkillsResultV1 } from "../engine/skill-policy";
import type { ProjectDraft, ProjectSkillsData, ResolvedSkill, SkillOption } from "./SkillEditors";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";

interface TypeOnlySchema<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "harness-workflow-ui";
    readonly validate: (value: unknown) => { readonly value: T };
    readonly types?: { readonly input: T; readonly output: T };
  };
}
type Method<I, O> = { readonly input: TypeOnlySchema<I>; readonly output: TypeOnlySchema<O> };

export type OverrideRoleId = Exclude<RoleId, "firstMate">;
export type RolePolicy = Record<OverrideRoleId, string>;
export type EffectivePolicy = Partial<Record<OverrideRoleId, CatalogModelLike>>;
export interface CatalogModelLike {
  id: string;
  provider: string;
  model: string;
  lab: string;
  modelClass: string;
  label: string;
  usageNote: Localized;
  whenToUse: Localized;
  whenNotToUse: Localized;
  dynamic?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  supportedServiceTiers?: string[];
}
export type Localized = { en: string; pt: string };
export type Severity = "critical" | "high" | "medium" | "info";
export type AlertSource = "guard" | "decisor" | "integration" | "watchdog" | "compliance";

type WatchdogSummary = ReturnType<typeof summarizeWatchdog>;
type WatchdogSettings = { config: WatchdogConfig; summary: WatchdogSummary };
export type WatchdogResult = WatchdogSettings & { snapshots: ThreadContextSnapshot[] };

export interface TriageTelemetrySummary {
  total: number;
  byVariant: Record<TriageVariant, number>;
  suspensionRate: number;
  averageLatencyMs: number;
  recentAlerts: Array<{ id: string; timestamp: string; vetoReasons: string[] }>;
}
export interface HarnessAlert {
  id: string;
  severity: Severity;
  source: AlertSource;
  title: string;
  detail: string;
  timestamp: string;
}
export interface ActiveGraphRun {
  runId: string;
  graphId: string;
  status: "running" | "waiting-human";
  startedAt: string | null;
}
export type IntegrationsState = "pending" | "ready" | "error";
export interface OverviewRuntimeResult {
  integrations: IntegrationHealth[];
  mode: "standalone" | "enhanced";
  modelsCount: number;
  poolCapacity: PoolCapacitySnapshot;
  /** `null` when Graph Studio cannot be read: the card stays hidden. */
  activeGraphRuns: ActiveGraphRun[] | null;
  releaseTrains?: TrainView[] | null;
  integrationsState: "ready" | "error";
  detail?: string;
}
export interface OverviewResult {
  locale: Locale;
  mode: "standalone" | "enhanced";
  integrations: IntegrationHealth[];
  poolCapacity: PoolCapacitySnapshot;
  modelsCount: number;
  activeTemplateId: string;
  guardMode: "advisory" | "enforce";
  guardSummary: GuardEventSummary;
  triageTelemetry: TriageTelemetrySummary;
  alerts: HarnessAlert[];
  attentionSummary?: AttentionSummary;
  watchdogSummary: WatchdogSummary;
  complianceSummary: ComplianceSummary;
  /** Absent only in legacy replies that already carry the integrations: read as `ready`. */
  integrationsState?: IntegrationsState;
  interactionEvents?: "subscribed" | "polling" | "unavailable";
  interactionEventsDetail?: string;
  activeGraphRuns?: ActiveGraphRun[] | null;
  releaseTrains?: TrainView[] | null;
}
export interface AttentionListResult {
  items: AttentionItem[];
  crewItems: CrewAttentionItem[];
  summary: AttentionSummary;
}
export interface AttentionAddInput {
  kind: AttentionKind;
  severity?: AttentionSeverity;
  title: string;
  detail?: string;
  taskKey?: string | null;
  scope?: string | null;
  evidence?: string | null;
  blocksScope?: string | null;
  options?: AttentionOption[];
  dedupeKey?: string | null;
  replyThreadId?: string | null;
  source?: "cli" | "ui" | "agent" | "wave";
}
export interface AttentionResolveInput {
  id: string;
  status: AttentionStatus;
  selectedOption?: string | null;
  resolutionNote?: string | null;
}
export interface CatalogStatus {
  state: string;
  error: string | null;
}
export interface PendingCatalogOverride {
  role: OverrideRoleId;
  modelId: string;
}
export interface TeamResult {
  activeTemplateId: string;
  roleOverrides: Partial<RolePolicy>;
  models: CatalogModelLike[];
  templates: TeamTemplate[];
  roleGuide: RoleGuideEntry[];
  executionPolicy?: ExecutionPolicy;
  effectivePolicy: EffectivePolicy;
  catalog?: CatalogStatus;
  pendingCatalogOverrides?: PendingCatalogOverride[];
}
export interface DiscoveryProjectView {
  prefix: string;
  name: string | null;
  discovered: boolean;
  stored: boolean;
  enabled: boolean;
  bbProjectId: string | null;
  repo: string | null;
  verifyCmdDefault: string | null;
  note?: string;
}
export interface DiscoveryProjectInput {
  prefix: string;
  enabled?: boolean;
  bbProjectId?: string | null;
  repo?: string | null;
  verifyCmdDefault?: string | null;
  note?: string;
}
export interface TriageResult {
  record: TriageRecord;
  telemetry: TriageTelemetrySummary;
}
export interface DecisorListResult {
  records: TriageRecord[];
  telemetry: TriageTelemetrySummary;
}
export interface GuardPackRule {
  id: string;
  severity: GuardSeverity;
  title: Localized;
  description: Localized;
  remediation: Localized;
}
export interface GuardPackSummary {
  id: GuardRulePackId;
  title: Localized;
  description: Localized;
  enabled: boolean;
  ruleCount: number;
  rules: GuardPackRule[];
}
export interface GuardResult {
  config: GuardConfig;
  packs: GuardPackSummary[];
  events: GuardAuditEvent[];
  summary: GuardEventSummary;
  poolCapacity: PoolCapacitySnapshot;
}
export interface DryRunResult {
  decision: GuardDecision;
  events: GuardAuditEvent[];
  summary: GuardEventSummary;
}
export interface GuardUpdateInput {
  mode?: "advisory" | "enforce";
  enabledPacks?: Partial<Record<GuardRulePackId, boolean>>;
  confirmEnforce?: boolean;
}
export interface ReleaseTrainMetricsSummary {
  trainsCompleted: number;
  trainsFailed: number;
  lotsDelivered: number;
  lotsEvictedByBisect: number;
  lotsDeferredConflict: number;
  prsSaved: number;
  deploysSaved: number;
  verifyRunsSaved: number;
  totalLeadTimeMs: number;
  avgLeadTimeMs: number;
  totalComposeMs: number;
  lastDeliveredAt: string | null;
  lastLocalSyncStatus: string | null;
}
export interface ReleaseTrainStatusResult {
  trains: TrainView[];
  metrics?: ReleaseTrainMetricsSummary;
}
export type ReleaseTrainAction = "flush" | "pause" | "resume" | "exclude" | "promote";
export interface ReleaseTrainActionInput {
  action: ReleaseTrainAction;
  projectId: string;
  lotId?: string;
}
export interface ReleaseTrainConfigResult {
  configRevision: number;
  projects: TrainSettingsProject[];
  capabilities: TrainCapabilities;
}
export interface ReleaseTrainConfigUpsertInput {
  projectId: string;
  config: TrainProjectConfig;
  expectedRevision?: number;
}
export interface ReleaseTrainConfigResetInput {
  projectId: string;
  expectedRevision?: number;
}
export interface ProfilesGetInput {
  bbProjectId?: string;
  environmentId?: string;
}
export interface ProfilesGetResult {
  profiles: ProfileStoreV1;
  availableSkills: PublicSkillEntry[];
  catalogStatus?: { ok: boolean; code?: string; message?: string };
}
export interface ProfilesUpdateInput {
  expectedRevision: number;
  patch: ProfilePatch;
}
export interface ProfilesUpdateResult {
  profiles: ProfileStoreV1;
}

export type CapacityProfileId = "eco" | "balanced" | "turbo" | "custom";
export type CapacityMode = "ready" | "paused" | "draining";
export type CapacitySignalQuality = "ok" | "unsupported" | "unknown";

export interface CapacityFloor {
  pct: number;
  gib: number;
}

export interface CapacityHysteresis {
  gapPct: number;
  recoverSamples: number;
}

export interface CapacityPolicyView {
  version: 1;
  revision: number;
  profile: CapacityProfileId;
  targetPct: number;
  ramFloor: CapacityFloor;
  diskFloor: CapacityFloor;
  pidMaxPct: number;
  maxRuns: number;
  maxWorkers: number;
  slotsPerReadyAccount: number;
  hysteresis: CapacityHysteresis;
  pumpEnabled: boolean;
  autoPlanEnabled: boolean;
  mode: CapacityMode;
}

export interface CapacityVolumeSample {
  id: string;
  free: number | null;
  total: number | null;
  quality?: CapacitySignalQuality;
}

export interface CapacityPoolPhaseCap {
  poolKey: string;
  usedPercent: number | null;
  readyAccounts: number;
  workerCap?: number | null;
  reviewCap?: number | null;
  continuationCap?: number | null;
  quality?: CapacitySignalQuality;
}

export interface CapacitySampleView {
  sampleId?: string;
  hostId?: string;
  observedAtMs: number | null;
  cpu: { load1: number | null; cores: number | null; ratio: number | null; quality?: CapacitySignalQuality };
  ram: { available: number | null; total: number | null; quality?: CapacitySignalQuality };
  volumes: CapacityVolumeSample[];
  pids: { current: number | null; max: number | null; quality?: CapacitySignalQuality };
  bb: {
    globalLimit: number | null;
    hostLimit: number | null;
    globalUsed: number | null;
    hostUsed: number | null;
    complete?: boolean;
    quality?: CapacitySignalQuality;
  };
  pools: CapacityPoolPhaseCap[];
  quality: CapacitySignalQuality | {
    overall: CapacitySignalQuality;
    cpu?: CapacitySignalQuality;
    ram?: CapacitySignalQuality;
    disk?: CapacitySignalQuality;
    pids?: CapacitySignalQuality;
    bb?: CapacitySignalQuality;
    pools?: CapacitySignalQuality;
  };
}

export interface CapacityQueueItem {
  id: string;
  phase?: "worker" | "review" | "continuation";
  reason?: string;
  poolKey?: string;
}

export interface CapacityQueueSummary {
  ready: number;
  running: number;
  held: number;
  complete?: boolean;
  heldByReason?: Record<string, number>;
  items?: {
    ready?: CapacityQueueItem[];
    running?: CapacityQueueItem[];
    held?: CapacityQueueItem[];
  };
}

export interface CapacityDecisionView {
  epoch: number;
  grants: number | readonly unknown[];
  held: number | readonly unknown[];
  reason: string | null;
  expiresAtMs: number | null;
}

export interface CapacityDrainProgress {
  activeCount: number | null;
  targetCount: number;
  complete: boolean;
}

export interface CapacityStatusResponse {
  version: 1;
  hostId: string;
  revision: number;
  policy: CapacityPolicyView;
  sample: CapacitySampleView | null;
  limits: {
    maxRuns: number;
    maxWorkers: number;
    poolCaps: Record<string, { worker?: number; review?: number; continuation?: number } | number>;
  };
  queue: CapacityQueueSummary;
  decision: CapacityDecisionView | null;
  drain?: CapacityDrainProgress;
  sensorReasons?: Record<string, string>;
}

export type CapacityPolicyPatch = Partial<Omit<CapacityPolicyView, "version" | "revision" | "mode">>;

export interface CapacityUpdateInput {
  hostId?: string;
  expectedRevision: number;
  patch: CapacityPolicyPatch;
}

export type CapacityControlAction = "pause" | "resume" | "drain";

export interface CapacityControlInput {
  hostId?: string;
  expectedRevision: number;
  action: CapacityControlAction;
  targetCount?: number;
}

export interface HostCapacityAdapter {
  status: (input?: { hostId?: string } | null) => Promise<CapacityStatusResponse | null>;
  update: (input: CapacityUpdateInput) => Promise<CapacityStatusResponse>;
  control: (input: CapacityControlInput) => Promise<CapacityStatusResponse>;
  subscribe?: (listener: (payload: unknown) => void) => () => void;
}

export interface NodesAdapter {
  status: (input?: NodesStatusInput) => Promise<NodesStatusResponse | null>;
  subscribe?: (listener: (event: NodeRealtimeEvent) => void) => () => void;
}

export type HarnessRpcContract = {
  readonly get_overview: Method<null, OverviewResult>;
  readonly get_overview_runtime: Method<{ refresh?: boolean } | null, OverviewRuntimeResult>;
  readonly set_locale: Method<{ locale: Locale }, { locale: Locale }>;
  readonly team_set_execution_policy: Method<Partial<ExecutionPolicy> | { reset: true }, { executionPolicy: ExecutionPolicy }>;
  readonly team_get: Method<null, TeamResult>;
  readonly team_list_discovery_projects: Method<{ refresh?: boolean } | null, { projects: DiscoveryProjectView[]; warnings: string[] }>;
  readonly team_upsert_discovery_project: Method<DiscoveryProjectInput, { project: DiscoveryProjectView; projects: DiscoveryProjectView[] }>;
  readonly team_delete_discovery_project: Method<{ prefix: string }, { deleted: boolean; projects: DiscoveryProjectView[] }>;
  readonly team_reset_discovery_projects: Method<null, { projects: DiscoveryProjectView[] }>;
  readonly team_apply_template: Method<
    { templateId: string; clearOverrides?: boolean },
    Pick<TeamResult, "activeTemplateId" | "roleOverrides" | "effectivePolicy" | "catalog" | "pendingCatalogOverrides">
  >;
  readonly team_set_override: Method<
    { role: OverrideRoleId; modelId: string | null },
    Pick<TeamResult, "activeTemplateId" | "roleOverrides" | "effectivePolicy" | "catalog">
  >;
  readonly decisor_triage: Method<{ request: string }, TriageResult>;
  readonly decisor_list: Method<null, DecisorListResult>;
  readonly decisor_clear: Method<null, { cleared: boolean }>;
  readonly watchdog_get: Method<null, WatchdogResult>;
  readonly watchdog_update_config: Method<Partial<WatchdogConfig>, WatchdogSettings>;
  readonly guard_get: Method<null, GuardResult>;
  readonly guard_update_config: Method<GuardUpdateInput, { config: GuardConfig }>;
  readonly guard_dry_run: Method<{ command: string; recordAudit?: boolean }, DryRunResult>;
  readonly guard_clear_audit: Method<null, { cleared: boolean }>;
  readonly attention_list: Method<{ status?: "open" | "resolved" | "dismissed" | "all" } | null, AttentionListResult>;
  readonly attention_add: Method<AttentionAddInput, { item: AttentionItem; deduplicated: boolean; summary: AttentionSummary }>;
  readonly attention_resolve: Method<AttentionResolveInput, { item: AttentionItem; summary: AttentionSummary }>;
  readonly attention_clear_resolved: Method<null, { removed: number; summary: AttentionSummary }>;
  readonly release_train_status: Method<null, ReleaseTrainStatusResult>;
  readonly release_train_action: Method<ReleaseTrainActionInput, ReleaseTrainStatusResult>;
  readonly release_train_config_get: Method<null, ReleaseTrainConfigResult>;
  readonly release_train_config_upsert: Method<ReleaseTrainConfigUpsertInput, ReleaseTrainConfigResult>;
  readonly release_train_config_reset: Method<ReleaseTrainConfigResetInput, ReleaseTrainConfigResult>;
  readonly profiles_get: Method<ProfilesGetInput | null, ProfilesGetResult>;
  readonly profiles_update: Method<ProfilesUpdateInput, ProfilesUpdateResult>;
  readonly skills_resolve: Method<SkillsRequestV1, SkillsResultV1>;
  readonly skills_preview: Method<SkillsRequestV1, SkillsResultV1>;
  readonly capacity_status: Method<{ hostId?: string } | null, CapacityStatusResponse>;
  readonly capacity_update: Method<CapacityUpdateInput, CapacityStatusResponse>;
  readonly capacity_control: Method<CapacityControlInput, CapacityStatusResponse>;
  readonly nodes_status: Method<NodesStatusInput, NodesStatusResponse>;
  readonly nodes_config_get: Method<null, NodesStoreV1>;
  readonly nodes_config_upsert: Method<NodesConfigUpsertInput, NodesStoreV1>;
  readonly routing_config_get: Method<null, DeliveryRoutingStoreV1>;
  readonly routing_config_upsert: Method<RoutingConfigUpsertInput, DeliveryRoutingStoreV1>;
};

export function useHarnessRpc() {
  return useRpc<HarnessRpcContract>();
}

export type RpcClient = ReturnType<typeof useHarnessRpc>;

export const ROLES: readonly RoleId[] = [
  "firstMate", "coordinator", "integrator", "reviewer", "worker", "triager", "arbiter", "director", "planner",
];
export const PACK_IDS: readonly GuardRulePackId[] = [
  "destructive-fs", "git-safety", "secrets-exfiltration", "database-irreversible", "plugin-runtime-safety", "harness-discipline",
];
export const VARIANTS: readonly TriageVariant[] = ["direct", "short_sequence", "wave_lot", "read_only", "suspended"];
export const FLAG_LABELS: Record<keyof TriageRecord["flags"], Localized> = {
  readOnly: { en: "Read-only", pt: "Só leitura" },
  reservedEffect: { en: "Reserved effect", pt: "Efeito reservado" },
  configuration: { en: "Configuration", pt: "Configuração" },
  securitySensitive: { en: "Security sensitive", pt: "Sensível à segurança" },
};

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const formatTime = (timestamp: string, locale: Locale): string => {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date.toLocaleTimeString(locale === "pt" ? "pt-PT" : "en-GB", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
};

export interface HarnessContextValue {
  rpc: RpcClient;
  locale: Locale;
  m: Messages;
  overview: OverviewResult | null;
  team: TeamResult | null;
  decisor: DecisorListResult | null;
  guard: GuardResult | null;
  watchdog: WatchdogResult | null;
  watchdogLoadError: boolean;
  guardStatus: "loading" | "ready" | "error";
  attention: AttentionListResult | null;
  attentionError: string | null;
  error: string | null;
  refresh: () => void;
  setLocale: (locale: Locale) => Promise<void>;
  setOverview: (value: OverviewResult) => void;
  setTeam: Dispatch<SetStateAction<TeamResult | null>>;
  policyPatch: Partial<ExecutionPolicy>;
  setPolicyPatch: Dispatch<SetStateAction<Partial<ExecutionPolicy>>>;
  policyBusy: boolean;
  writeExecutionPolicy: (input: Partial<ExecutionPolicy> | { reset: true }) => Promise<void>;
  setDecisor: (value: DecisorListResult) => void;
  setGuard: Dispatch<SetStateAction<GuardResult | null>>;
  setWatchdog: Dispatch<SetStateAction<WatchdogResult | null>>;
  setAttention: Dispatch<SetStateAction<AttentionListResult | null>>;
  report: (cause: unknown) => void;
  subscribeCapacityEvents: (listener: (payload: unknown) => void) => () => void;
  subscribeNodeEvents: (listener: (event: NodeRealtimeEvent) => void) => () => void;
  refreshCapacity: () => void;
  capacityTick: number;
  nodesTick: number;
}

const HarnessContext = createContext<HarnessContextValue | null>(null);

export function HarnessProvider({ children }: { children: ReactNode }) {
  const rpc = useHarnessRpc();
  const [locale, setLocaleState] = useState<Locale>("en");
  const [storeOverview, setOverview] = useState<OverviewResult | null>(null);
  const [overviewRuntime, setOverviewRuntime] = useState<OverviewRuntimeResult | null>(null);
  const [overviewRuntimeFailed, setOverviewRuntimeFailed] = useState(false);
  const forceRuntimeRefresh = useRef(false);
  const [team, setTeam] = useState<TeamResult | null>(null);
  const [policyPatch, setPolicyPatch] = useState<Partial<ExecutionPolicy>>({});
  const [policyBusy, setPolicyBusy] = useState(false);
  const policyWriting = useRef(false);
  const [decisor, setDecisor] = useState<DecisorListResult | null>(null);
  const [guard, setGuard] = useState<GuardResult | null>(null);
  const [watchdog, setWatchdog] = useState<WatchdogResult | null>(null);
  const [watchdogLoadError, setWatchdogLoadError] = useState(false);
  const [guardStatus, setGuardStatus] = useState<HarnessContextValue["guardStatus"]>("loading");
  const [attention, setAttention] = useState<AttentionListResult | null>(null);
  const [attentionError, setAttentionError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [watchdogTick, setWatchdogTick] = useState(0);
  const [overviewTick, setOverviewTick] = useState(0);
  const [capacityTick, setCapacityTick] = useState(0);
  const [nodesTick, setNodesTick] = useState(0);
  const capacityListenersRef = useRef<Set<(payload: unknown) => void>>(new Set());
  const nodeListenersRef = useRef<Set<(event: NodeRealtimeEvent) => void>>(new Set());

  useEffect(() => {
    let active = true;
    rpc.call("get_overview", null).then(
      (value) => { if (active) { setOverview(value); setLocaleState(value.locale); } },
      (cause) => { if (active) setError(errorMessage(cause)); },
    );
    return () => { active = false; };
  }, [rpc, tick, overviewTick]);

  // Slow integration probes arrive on their own: the store data above never waits for them.
  useEffect(() => {
    let active = true;
    const refresh = forceRuntimeRefresh.current;
    forceRuntimeRefresh.current = false;
    Promise.resolve().then(() => rpc.call("get_overview_runtime", refresh ? { refresh: true } : null)).then(
      (value) => { if (active) { setOverviewRuntime(value); setOverviewRuntimeFailed(false); } },
      () => { if (active) setOverviewRuntimeFailed(true); },
    );
    return () => { active = false; };
  }, [rpc, tick]);

  const overview = useMemo<OverviewResult | null>(() => {
    if (storeOverview === null) return null;
    if (overviewRuntime !== null) {
      const { detail: _detail, ...runtime } = overviewRuntime;
      if (overviewRuntime.integrationsState === "error") return { ...storeOverview, integrationsState: "error" };
      // The store reply carries integration alerts only when its memo was warm: add the ones it could not know.
      const known = new Set(storeOverview.alerts.map(({ id }) => id));
      const title = getMessages(storeOverview.locale).overview.alertTitles.integrationUnavailable;
      const now = new Date().toISOString();
      const extra = runtime.integrations
        .filter(({ id, status }) => status === "unavailable" && !known.has(id))
        .map(({ id, detail }): HarnessAlert => ({ id, detail: `${id}: ${detail}`, severity: "info", source: "integration", title, timestamp: now }));
      const alerts = [...storeOverview.alerts, ...extra]
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 20);
      return { ...storeOverview, ...runtime, alerts, integrationsState: "ready" };
    }
    const base = storeOverview.integrationsState ?? "ready";
    return { ...storeOverview, integrationsState: base === "ready" ? "ready" : overviewRuntimeFailed ? "error" : base };
  }, [storeOverview, overviewRuntime, overviewRuntimeFailed]);

  useEffect(() => {
    let active = true;
    rpc.call("watchdog_get").then(
      (value) => {
        if (!active) return;
        setWatchdog(value);
        setWatchdogLoadError(false);
      },
      () => { if (active) setWatchdogLoadError(true); },
    );
    return () => { active = false; };
  }, [rpc, tick, watchdogTick]);

  useEffect(() => {
    let active = true;
    const load = <T,>(call: Promise<T>, set: (value: T) => void) => {
      call.then(
        (value) => { if (active) set(value); },
        (cause) => { if (active) setError(errorMessage(cause)); },
      );
    };
    load(rpc.call("team_get", null), setTeam);
    load(rpc.call("decisor_list"), setDecisor);
    setGuardStatus("loading");
    rpc.call("guard_get").then(
      (value) => {
        if (!active) return;
        setGuard(value);
        setGuardStatus("ready");
      },
      () => { if (active) setGuardStatus("error"); },
    );
    // Isolated on purpose: a failing attention_list must never break the other tabs.
    rpc.call("attention_list", null).then(
      (value) => {
        if (!active) return;
        setAttention(value);
        setAttentionError(null);
      },
      (cause) => { if (active) setAttentionError(errorMessage(cause)); },
    );
    return () => { active = false; };
  }, [rpc, tick]);

  const bump = useCallback(() => setTick((value) => value + 1), []);
  // An explicit refresh from the UI also drops the server-side integrations memo.
  const refresh = useCallback(() => {
    forceRuntimeRefresh.current = true;
    bump();
  }, [bump]);
  const onChanged = useCallback((payload: unknown) => {
    const topic = payload && typeof payload === "object" && "topic" in payload ? payload.topic : null;
    if (topic === "capacity") {
      setCapacityTick((value) => value + 1);
      return;
    }
    if (topic === "nodes") {
      setNodesTick((value) => value + 1);
      return;
    }
    if (topic === "watchdog") setWatchdogTick((value) => value + 1);
    if (topic === "watchdog" || topic === "dispatch" || topic === "compliance") {
      setOverviewTick((value) => value + 1);
    } else bump();
  }, [bump]);
  useRealtime("harness-changed", onChanged);

  const onCapacityRealtime = useCallback((payload: unknown) => {
    if (capacityListenersRef.current.size > 0) {
      for (const listener of capacityListenersRef.current) {
        listener(payload);
      }
    }
    if (!isCapacityStatusPayload(payload)) {
      setCapacityTick((value) => value + 1);
    }
  }, []);
  useRealtime(HARNESS_CAPACITY_CHANNEL, onCapacityRealtime);

  const onNodesRealtime = useCallback((payload: unknown) => {
    if (!isNodeRealtimeEventPayload(payload)) {
      setNodesTick((value) => value + 1);
      return;
    }
    for (const listener of nodeListenersRef.current) {
      listener(payload);
    }
  }, []);
  useRealtime(HARNESS_NODES_CHANNEL, onNodesRealtime);

  const subscribeCapacityEvents = useCallback((listener: (payload: unknown) => void) => {
    capacityListenersRef.current.add(listener);
    return () => {
      capacityListenersRef.current.delete(listener);
    };
  }, []);

  const subscribeNodeEvents = useCallback((listener: (event: NodeRealtimeEvent) => void) => {
    nodeListenersRef.current.add(listener);
    return () => {
      nodeListenersRef.current.delete(listener);
    };
  }, []);

  const refreshCapacity = useCallback(() => {
    setCapacityTick((value) => value + 1);
  }, []);

  const setLocale = useCallback(async (next: Locale) => {
    setLocaleState(next);
    try {
      await rpc.call("set_locale", { locale: next });
      refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [rpc, refresh]);

  const report = useCallback((cause: unknown) => setError(errorMessage(cause)), []);

  const writeExecutionPolicy = useCallback(async (input: Partial<ExecutionPolicy> | { reset: true }) => {
    if (team === null || policyWriting.current) return;
    if (!("reset" in input) && !executionPolicySchema.safeParse({ ...readPolicy(team), ...input }).success) return;
    policyWriting.current = true;
    setPolicyBusy(true);
    try {
      const result = await rpc.call("team_set_execution_policy", input);
      setTeam((current) => current === null ? current : { ...current, ...result });
      setPolicyPatch({});
    } catch (cause) {
      report(cause);
    } finally {
      policyWriting.current = false;
      setPolicyBusy(false);
    }
  }, [rpc, team, report]);

  const value = useMemo<HarnessContextValue>(() => ({
    rpc, locale, m: getMessages(locale), overview, team, decisor, guard, guardStatus, watchdog, watchdogLoadError, attention, attentionError, error,
    refresh, setLocale, setOverview, setTeam, setDecisor, setGuard, setWatchdog, setAttention, report,
    policyPatch, setPolicyPatch, policyBusy, writeExecutionPolicy,
    subscribeCapacityEvents, subscribeNodeEvents, refreshCapacity, capacityTick, nodesTick,
  }), [rpc, locale, overview, team, decisor, guard, guardStatus, watchdog, watchdogLoadError, attention, attentionError, error, refresh, setLocale, report, policyPatch, policyBusy, writeExecutionPolicy, subscribeCapacityEvents, subscribeNodeEvents, refreshCapacity, capacityTick, nodesTick]);

  return <HarnessContext.Provider value={value}>{children}</HarnessContext.Provider>;
}

export function useHarness(): HarnessContextValue {
  const value = useContext(HarnessContext);
  if (value === null) throw new Error("useHarness must be used inside HarnessProvider");
  return value;
}

export function useOptionalHarness(): HarnessContextValue | null {
  return useContext(HarnessContext);
}

const policyKeys = executionPolicyFields.keyof().options;

function readPolicy(team: TeamResult | null): ExecutionPolicy {
  const policy = { ...DEFAULT_EXECUTION_POLICY };
  for (const key of policyKeys) {
    const field = executionPolicyFields.shape[key].safeParse(team?.executionPolicy?.[key]);
    if (field.success) Object.assign(policy, { [key]: field.data });
  }
  if (policy.batchMaxTasks < policy.batchMinTasks) {
    policy.batchMinTasks = DEFAULT_EXECUTION_POLICY.batchMinTasks;
    policy.batchMaxTasks = DEFAULT_EXECUTION_POLICY.batchMaxTasks;
  }
  return policy;
}

export function useExecutionPolicyEditor() {
  const { team, locale, m, policyPatch, setPolicyPatch, policyBusy, writeExecutionPolicy } = useHarness();
  const t = useT(locale);
  const policy = { ...readPolicy(team), ...policyPatch };
  const errors: Partial<Record<keyof ExecutionPolicy, string>> = {};
  for (const key of policyKeys) {
    const field = executionPolicyFields.shape[key];
    if (field.safeParse(policy[key]).success) continue;
    if ("minValue" in field) {
      const range = `${field.minValue}–${field.maxValue}`;
      errors[key] = key === "intakeConfidenceMin" || key === "intakeTriageConfidenceMin"
        ? t(`Enter a number in the range ${range}.`, `Introduza um número no intervalo ${range}.`)
        : t(`Enter an integer in the range ${range}.`, `Introduza um número inteiro no intervalo ${range}.`);
    } else if (key === "genericIntakeCutoffAt") {
      errors[key] = t("Enter a valid ISO-8601 date/time or leave blank.", "Introduza uma data/hora ISO-8601 válida ou deixe vazio.");
    } else if (key === "genericIntakeAllowedRoots" || key === "genericIntakeDeniedRoots") {
      errors[key] = t("Each folder must be an absolute path without '..'.", "Cada pasta tem de ser um caminho absoluto sem '..'.");
    } else if (key === "genericIntakeStatuses") {
      errors[key] = t("Select at least one valid status.", "Escolha pelo menos um estado válido.");
    } else if (key === "genericIntakeLabel") {
      errors[key] = t("Enter a non-empty valid label.", "Introduza uma etiqueta válida e não vazia.");
    } else if (key === "genericIntakeOrder") {
      errors[key] = t("Choose a valid ordering option.", "Escolha uma ordem válida da lista.");
    } else if (key === "intakeTriageMode") {
      errors[key] = t("Choose a valid triage mode.", "Escolha um modo de classificação válido.");
    }
  }
  if (!errors.batchMinTasks && !errors.batchMaxTasks && policy.batchMaxTasks < policy.batchMinTasks) {
    errors.batchMaxTasks = m.teamAndTemplates.executionPolicy.batchRangeError;
  }
  return {
    policy,
    errors,
    disabled: team === null || policyBusy,
    dirty: Object.keys(policyPatch).length > 0,
    invalid: !executionPolicySchema.safeParse(policy).success,
    edit: <K extends keyof ExecutionPolicy>(key: K, value: ExecutionPolicy[K]) => {
      setPolicyPatch((patch) => ({ ...patch, [key]: value }));
    },
    save: () => writeExecutionPolicy(policyPatch),
    reset: () => writeExecutionPolicy({ reset: true }),
  };
}

/** CRUD state for the discovery-loop projects shown in Parameters; every write replaces the list with the server's answer. */
export function useDiscoveryProjects() {
  const { rpc } = useHarness();
  const [projects, setProjects] = useState<DiscoveryProjectView[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async (action: () => Promise<DiscoveryProjectView[]>) => {
    setBusy(true);
    try {
      setProjects(await action());
      setError(null);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const refresh = useCallback((force: boolean) => run(async () => {
    const result = await rpc.call("team_list_discovery_projects", force ? { refresh: true } : null);
    setWarnings(result.warnings);
    return result.projects;
  }), [rpc, run]);

  useEffect(() => { void refresh(false); }, [refresh]);

  return {
    projects, warnings, error, busy,
    refresh: () => refresh(true),
    upsert: (input: DiscoveryProjectInput) => run(async () => (await rpc.call("team_upsert_discovery_project", input)).projects),
    remove: (prefix: string) => run(async () => (await rpc.call("team_delete_discovery_project", { prefix })).projects),
    reset: () => run(async () => (await rpc.call("team_reset_discovery_projects", null)).projects),
  };
}

const EMPTY_ATTENTION_SUMMARY: AttentionSummary = {
  total: 0, open: 0, resolved: 0, dismissed: 0, openDecisions: 0, openFindings: 0, openBlockers: 0, crewPending: 0,
};
/** Freshest attention summary: the inbox list (updated on every local mutation) wins over the overview snapshot. */
export function useAttentionSummary(): AttentionSummary {
  const { attention, overview } = useHarness();
  return attention?.summary ?? overview?.attentionSummary ?? EMPTY_ATTENTION_SUMMARY;
}
export const pendingAttentionCount = (summary: AttentionSummary) => summary.openDecisions;

function isRevisionConflictError(cause: unknown): boolean {
  if (cause && typeof cause === "object" && "code" in cause) {
    const code = String((cause as { code?: unknown }).code ?? "");
    if (code === "REVISION_CONFLICT" || code === "revision_conflict") return true;
  }
  return /revision_conflict|revision|conflict/i.test(errorMessage(cause));
}

function isCapacityStatusPayload(payload: unknown): payload is CapacityStatusResponse {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<CapacityStatusResponse>;
  return (
    candidate.version === 1
    && typeof candidate.hostId === "string"
    && typeof candidate.revision === "number"
    && candidate.policy !== null
    && typeof candidate.policy === "object"
    && candidate.queue !== null
    && typeof candidate.queue === "object"
    && candidate.limits !== null
    && typeof candidate.limits === "object"
  );
}

function isNodeRealtimeEventPayload(payload: unknown): payload is NodeRealtimeEvent {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<NodeRealtimeEvent>;
  return (
    (candidate.kind === "snapshot" || candidate.kind === "state")
    && typeof candidate.nodeId === "string"
    && typeof candidate.connectionState === "string"
    && typeof candidate.droppedFrames === "number"
    && typeof candidate.emittedAtMs === "number"
  );
}

/**
 * Fail-open host capacity hook compatible with CP-API (`capacity_status`, `capacity_update`, `capacity_control`).
 * Accepts an injectable `adapter` for isolated tests or defaults to the Harness RPC client.
 * Never propagates RPC unavailability to global error state and always re-reads status after writes.
 */
export function useHostCapacity(adapter?: HostCapacityAdapter) {
  const harness = useOptionalHarness();
  const rpc = harness?.rpc;
  const effectiveAdapter = useMemo<HostCapacityAdapter | null>(() => {
    if (adapter) return adapter;
    if (!rpc) return null;
    return {
      status: (input = null) => Promise.resolve().then(() => rpc.call("capacity_status", input)),
      update: (input) => Promise.resolve().then(() => rpc.call("capacity_update", input)),
      control: (input) => Promise.resolve().then(() => rpc.call("capacity_control", input)),
    };
  }, [adapter, rpc]);

  const [status, setStatus] = useState<CapacityStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [tick, setTick] = useState(0);
  const writing = useRef(false);
  const initialCapacityTick = useRef(harness?.capacityTick ?? 0);

  const readStatus = useCallback(async () => {
    if (!effectiveAdapter) {
      setStatus(null);
      setUnavailable(true);
      setLoading(false);
      return null;
    }
    try {
      const next = await effectiveAdapter.status(null);
      if (next === null || next === undefined) {
        setStatus(null);
        setUnavailable(true);
        return null;
      }
      setStatus(next);
      setUnavailable(false);
      return next;
    } catch {
      setStatus(null);
      setUnavailable(true);
      return null;
    } finally {
      setLoading(false);
    }
  }, [effectiveAdapter]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    if (!effectiveAdapter) {
      setStatus(null);
      setUnavailable(true);
      setLoading(false);
      return () => { active = false; };
    }
    Promise.resolve()
      .then(() => effectiveAdapter.status(null))
      .then(
        (next) => {
          if (!active) return;
          if (next === null || next === undefined) {
            setStatus(null);
            setUnavailable(true);
          } else {
            setStatus(next);
            setUnavailable(false);
          }
          setLoading(false);
        },
        () => {
          if (!active) return;
          setStatus(null);
          setUnavailable(true);
          setLoading(false);
        },
      );
    return () => { active = false; };
  }, [effectiveAdapter, tick]);

  // Silent background re-read when `harness-changed` emits `{ topic: "capacity" }`.
  useEffect(() => {
    const nextTick = harness?.capacityTick ?? 0;
    if (adapter || nextTick === initialCapacityTick.current) return;
    initialCapacityTick.current = nextTick;
    if (!writing.current) {
      void readStatus();
    }
  }, [adapter, harness?.capacityTick, readStatus]);

  // Live subscription to `harness-capacity` (or custom adapter.subscribe).
  useEffect(() => {
    const subscribe = adapter?.subscribe ?? harness?.subscribeCapacityEvents;
    if (!subscribe) return;
    return subscribe((payload) => {
      if (writing.current) return;
      if (isCapacityStatusPayload(payload)) {
        setStatus(payload);
        setUnavailable(false);
        setLoading(false);
      } else {
        void readStatus();
      }
    });
  }, [adapter, harness, readStatus]);

  const refresh = useCallback(() => {
    setError(null);
    setRevisionConflict(false);
    setTick((value) => value + 1);
  }, []);

  const runWrite = useCallback(async (action: () => Promise<CapacityStatusResponse>, fallbackKind: "save" | "control") => {
    if (!effectiveAdapter || writing.current) return false;
    writing.current = true;
    setBusy(true);
    setError(null);
    setRevisionConflict(false);
    try {
      await action();
      // Mandatory re-read after every write (no optimistic success).
      const fresh = await readStatus();
      if (fresh === null) {
        setError(fallbackKind === "save" ? "saveError" : "controlError");
        return false;
      }
      return true;
    } catch (cause) {
      if (isRevisionConflictError(cause)) {
        setRevisionConflict(true);
        setError("revision_conflict");
      } else {
        setError(errorMessage(cause));
      }
      return false;
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }, [effectiveAdapter, readStatus]);

  const update = useCallback((input: CapacityUpdateInput) => {
    if (!effectiveAdapter) return Promise.resolve(false);
    return runWrite(() => effectiveAdapter.update(input), "save");
  }, [effectiveAdapter, runWrite]);

  const control = useCallback((input: CapacityControlInput) => {
    if (!effectiveAdapter) return Promise.resolve(false);
    return runWrite(() => effectiveAdapter.control(input), "control");
  }, [effectiveAdapter, runWrite]);

  return {
    status,
    loading,
    unavailable,
    busy,
    error,
    revisionConflict,
    refresh,
    update,
    control,
  };
}

/**
 * Fail-open deploy nodes status hook wired to `nodes_status` RPC and live `harness-nodes` realtime events.
 * Preserves the last known snapshot when a node disconnects so the UI can show last-seen freshness.
 */
export function useNodesStatus(adapter?: NodesAdapter) {
  const harness = useOptionalHarness();
  const rpc = harness?.rpc;
  const effectiveAdapter = useMemo<NodesAdapter | null>(() => {
    if (adapter) return adapter;
    if (!rpc) return null;
    return {
      status: (input = null) => Promise.resolve().then(() => rpc.call("nodes_status", input)),
    };
  }, [adapter, rpc]);

  const [nodes, setNodes] = useState<NodeRuntimeStatus[] | null>(null);
  const nodesRef = useRef<NodeRuntimeStatus[] | null>(null);
  const [revision, setRevision] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [tick, setTick] = useState(0);
  const initialNodesTick = useRef(harness?.nodesTick ?? 0);

  const applyNodes = useCallback((next: NodeRuntimeStatus[] | null) => {
    nodesRef.current = next;
    setNodes(next);
  }, []);

  const readStatus = useCallback(async () => {
    if (!effectiveAdapter) {
      applyNodes(null);
      setUnavailable(true);
      setLoading(false);
      return null;
    }
    try {
      const next = await effectiveAdapter.status(null);
      if (next === null || next === undefined) {
        applyNodes(null);
        setUnavailable(true);
        return null;
      }
      applyNodes(next.nodes);
      setRevision(next.revision);
      setUnavailable(false);
      return next;
    } catch {
      applyNodes(null);
      setUnavailable(true);
      return null;
    } finally {
      setLoading(false);
    }
  }, [effectiveAdapter, applyNodes]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    if (!effectiveAdapter) {
      applyNodes(null);
      setUnavailable(true);
      setLoading(false);
      return () => { active = false; };
    }
    Promise.resolve()
      .then(() => effectiveAdapter.status(null))
      .then(
        (next) => {
          if (!active) return;
          if (next === null || next === undefined) {
            applyNodes(null);
            setUnavailable(true);
          } else {
            applyNodes(next.nodes);
            setRevision(next.revision);
            setUnavailable(false);
          }
          setLoading(false);
        },
        () => {
          if (!active) return;
          applyNodes(null);
          setUnavailable(true);
          setLoading(false);
        },
      );
    return () => { active = false; };
  }, [effectiveAdapter, tick, applyNodes]);

  useEffect(() => {
    const nextTick = harness?.nodesTick ?? 0;
    if (adapter || nextTick === initialNodesTick.current) return;
    initialNodesTick.current = nextTick;
    void readStatus();
  }, [adapter, harness?.nodesTick, readStatus]);

  useEffect(() => {
    const subscribe = adapter?.subscribe ?? harness?.subscribeNodeEvents;
    if (!subscribe) return;
    return subscribe((event) => {
      const current = nodesRef.current;
      if (current === null || !current.some((item) => item.id === event.nodeId)) {
        void readStatus();
        return;
      }
      setNodes((prev) => {
        if (prev === null) return prev;
        const index = prev.findIndex((item) => item.id === event.nodeId);
        if (index === -1) return prev;
        const existing = prev[index];
        const updated: NodeRuntimeStatus = {
          ...existing,
          connectionState: event.connectionState,
          lastSeenAtMs: event.lastSeenAtMs ?? existing.lastSeenAtMs,
          lastError: event.lastError,
          droppedFrames: event.droppedFrames,
          snapshot: event.snapshot ?? existing.snapshot,
        };
        const next = prev.slice();
        next[index] = updated;
        nodesRef.current = next;
        return next;
      });
    });
  }, [adapter, harness, readStatus]);

  const refresh = useCallback(() => {
    setTick((value) => value + 1);
  }, []);

  return {
    nodes,
    revision,
    loading,
    unavailable,
    refresh,
  };
}

/** Fail-open status & action hook for the Release Train overview card. Never propagates RPC unavailability to global error state. */
export function useReleaseTrainStatus() {
  const { rpc, overview } = useHarness();
  const [status, setStatus] = useState<ReleaseTrainStatusResult | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => rpc.call("release_train_status", null))
      .then(
        (value) => {
          if (!active) return;
          setStatus(value);
          setUnavailable(false);
        },
        () => {
          if (!active) return;
          setUnavailable(true);
        },
      );
    return () => { active = false; };
  }, [rpc, tick]);

  const onChanged = useCallback((payload: unknown) => {
    const topic = payload && typeof payload === "object" && "topic" in payload ? payload.topic : null;
    if (topic === "release-train" || topic === null) setTick((value) => value + 1);
  }, []);
  useRealtime("harness-changed", onChanged);

  const runAction = useCallback(async (input: ReleaseTrainActionInput) => {
    setBusy(true);
    setError(null);
    try {
      const next = await Promise.resolve().then(() => rpc.call("release_train_action", input));
      setStatus(next);
      setUnavailable(false);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }, [rpc]);

  return {
    trains: status?.trains ?? overview?.releaseTrains ?? null,
    metrics: status?.metrics,
    unavailable,
    busy,
    error,
    refresh: () => setTick((value) => value + 1),
    flush: (projectId: string) => runAction({ action: "flush", projectId }),
    togglePause: (projectId: string, paused: boolean) => runAction({ action: paused ? "pause" : "resume", projectId }),
    excludeLot: (projectId: string, lotId: string) => runAction({ action: "exclude", projectId, lotId }),
    promoteLot: (projectId: string, lotId: string) => runAction({ action: "promote", projectId, lotId }),
  };
}

/** Fail-open configuration hook for Release Train settings with optimistic concurrency via `expectedRevision`. */
export function useReleaseTrainConfig() {
  const { rpc, locale } = useHarness();
  const [config, setConfig] = useState<ReleaseTrainConfigResult | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => rpc.call("release_train_config_get", null))
      .then(
        (value) => {
          if (!active) return;
          setConfig(value);
          setUnavailable(false);
          setError(null);
          setRevisionConflict(false);
        },
        () => {
          if (!active) return;
          setUnavailable(true);
        },
      );
    return () => { active = false; };
  }, [rpc, tick]);

  const onChanged = useCallback((payload: unknown) => {
    const topic = payload && typeof payload === "object" && "topic" in payload ? payload.topic : null;
    if (topic === "release-train") setTick((value) => value + 1);
  }, []);
  useRealtime("harness-changed", onChanged);

  const runMutation = useCallback(async (action: () => Promise<ReleaseTrainConfigResult>) => {
    setBusy(true);
    setError(null);
    setRevisionConflict(false);
    try {
      const next = await Promise.resolve().then(action);
      setConfig(next);
      setUnavailable(false);
      return true;
    } catch (cause) {
      if (isRevisionConflictError(cause)) {
        setRevisionConflict(true);
        setError(
          locale === "pt"
            ? "Conflito de revisão: a configuração do comboio mudou entretanto. Actualize e tente novamente."
            : "Revision conflict: release train settings changed elsewhere. Refresh and try again.",
        );
      } else {
        setError(errorMessage(cause));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, [locale]);

  const expectedRevision = config?.configRevision;

  return {
    config,
    configRevision: expectedRevision ?? null,
    projects: config?.projects ?? null,
    capabilities: config?.capabilities ?? null,
    unavailable,
    busy,
    error,
    revisionConflict,
    refresh: () => setTick((value) => value + 1),
    saveProject: (projectId: string, nextConfig: TrainProjectConfig) =>
      runMutation(() =>
        rpc.call("release_train_config_upsert", {
          projectId,
          config: nextConfig,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        }),
      ),
    resetProject: (projectId: string) =>
      runMutation(() =>
        rpc.call("release_train_config_reset", {
          projectId,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        }),
      ),
  };
}

/**
 * Fail-open hook wiring `routing_config_get` and `routing_config_upsert` to ProjectsTab.
 * Preserves optimistic CAS revision and degrades silently when the RPC is unavailable.
 */
export function useDeliveryRoutingConfig() {
  const { rpc, m } = useHarness();
  const [store, setStore] = useState<DeliveryRoutingStoreV1 | null>(null);
  const [unavailable, setUnavailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => rpc.call("routing_config_get", null))
      .then(
        (value) => {
          if (!active) return;
          setStore(value);
          setUnavailable(false);
          setError(null);
          setRevisionConflict(false);
        },
        () => {
          if (!active) return;
          setUnavailable(true);
        },
      );
    return () => { active = false; };
  }, [rpc, tick]);

  const onChanged = useCallback((payload: unknown) => {
    const topic = payload && typeof payload === "object" && "topic" in payload ? payload.topic : null;
    if (topic === "delivery-routing") setTick((value) => value + 1);
  }, []);
  useRealtime("harness-changed", onChanged);

  const expectedRevision = store?.revision;

  const saveProject = useCallback(
    async (
      bbProjectId: string,
      routing: ProjectDeliveryRouting,
      revisionOverride?: number,
    ): Promise<boolean> => {
      setBusy(true);
      setError(null);
      setRevisionConflict(false);
      const rev = revisionOverride ?? expectedRevision;
      try {
        const next = await Promise.resolve().then(() =>
          rpc.call("routing_config_upsert", {
            bbProjectId,
            routing,
            ...(rev !== undefined ? { expectedRevision: rev } : {}),
          }),
        );
        setStore(next);
        setUnavailable(false);
        return true;
      } catch (cause) {
        if (isRevisionConflictError(cause)) {
          setRevisionConflict(true);
          setError(m.deliveryRouting.status.revisionConflict);
        } else {
          setError(errorMessage(cause));
        }
        return false;
      } finally {
        setBusy(false);
      }
    },
    [rpc, expectedRevision, m.deliveryRouting.status.revisionConflict],
  );

  return {
    store,
    revision: expectedRevision ?? null,
    projects: store?.projects ?? null,
    unavailable,
    busy,
    error,
    revisionConflict,
    refresh: () => setTick((value) => value + 1),
    saveProject,
  };
}

const SKILL_PREVIEW_ROLES: readonly SkillPolicyRoleKey[] = ["worker", "reviewer", "integrator", "planner"];

function mapResolvedUnitToUi(unit: SkillsResultV1["units"][number]): ResolvedSkill[] {
  if ("error" in unit) {
    return [{
      name: unit.unitKey,
      origin: "policy",
      reason: unit.error.code,
      ...(unit.error.code === "skill_ambiguous" ? { conflict: unit.error.message } : {}),
      ...(unit.error.code === "skill_missing" ? { missing: true } : {}),
    }];
  }
  return unit.skills.map((skill) => ({
    name: skill.name,
    origin: skill.scope,
    reason: skill.reason,
  }));
}

function sanitizePreviewExtraSkills(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const candidate = raw.trim();
    if (!candidate || seen.has(candidate)) continue;
    if (!SkillRefSchema.safeParse(candidate).success) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

/**
 * Fail-open hook wiring `profiles_get`, `profiles_update` and `skills_preview`
 * to both `TeamTemplatesTab` (role skills) and `ProjectsTab` (project skills).
 * Never leaks internal host paths or propagates RPC unavailability to global error state.
 */
export function useSkillProfiles() {
  const { rpc, locale } = useHarness();
  const [profiles, setProfiles] = useState<ProfileStoreV1 | null>(null);
  const [availableSkills, setAvailableSkills] = useState<SkillOption[]>([]);
  const [unavailable, setUnavailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [resolvedByRole, setResolvedByRole] = useState<Record<string, readonly ResolvedSkill[]>>({});
  const [resolvedByProjectId, setResolvedByProjectId] = useState<Record<string, readonly ResolvedSkill[]>>({});
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => rpc.call("profiles_get", null))
      .then(
        (value) => {
          if (!active) return;
          setProfiles(value.profiles);
          setAvailableSkills(value.availableSkills.map((skill) => ({
            id: skill.id,
            name: skill.name,
            domain: skill.scope,
          })));
          setUnavailable(false);
          setError(null);
          setRevisionConflict(false);
        },
        () => {
          if (!active) return;
          setUnavailable(true);
        },
      );
    return () => { active = false; };
  }, [rpc, tick]);

  const onChanged = useCallback((payload: unknown) => {
    const topic = payload && typeof payload === "object" && "topic" in payload ? payload.topic : null;
    if (topic === "profiles") setTick((value) => value + 1);
  }, []);
  useRealtime("harness-changed", onChanged);

  const runProfileMutation = useCallback(async (expectedRevision: number, patch: ProfilePatch) => {
    setBusy(true);
    setError(null);
    setRevisionConflict(false);
    try {
      const next = await Promise.resolve().then(() => rpc.call("profiles_update", { expectedRevision, patch }));
      setProfiles(next.profiles);
      setUnavailable(false);
      return true;
    } catch (cause) {
      if (isRevisionConflictError(cause)) {
        setRevisionConflict(true);
        setError(
          locale === "pt"
            ? "Conflito de revisão: os perfis de skills mudaram entretanto. Actualize e tente novamente."
            : "Revision conflict: skill profiles changed elsewhere. Refresh and try again.",
        );
      } else {
        setError(errorMessage(cause));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, [rpc, locale]);

  const saveRoleSkills = useCallback((role: string, selected: string[], expectedRevision: number) => {
    if (!SKILL_PREVIEW_ROLES.includes(role as SkillPolicyRoleKey)) return;
    void runProfileMutation(expectedRevision, {
      roles: { [role as SkillPolicyRoleKey]: selected },
    });
  }, [runProfileMutation]);

  const saveProjectSkills = useCallback((projectId: string, draft: ProjectDraft, expectedRevision: number) => {
    const trimmedId = projectId.trim();
    if (!trimmedId) return;
    const existing = profiles?.projects[trimmedId];
    const program = draft.env.program.trim();
    const nextProject: ProfileStoreV1["projects"][string] = {
      skills: {
        always: [...draft.selected],
        byDomain: existing ? { ...existing.skills.byDomain } : {},
      },
      ...(program !== ""
        ? {
            devServer: {
              mode: "shared-singleton" as const,
              start: { program, args: [...draft.env.args], timeoutMs: existing?.devServer?.start.timeoutMs ?? 60_000 },
              healthPath: existing?.devServer?.healthPath ?? "/health",
              visualProof: "composite-gate" as const,
              domains: existing?.devServer?.domains?.length ? [...existing.devServer.domains] : ["ui"],
            },
          }
        : {}),
    };
    void runProfileMutation(expectedRevision, {
      projects: { [trimmedId]: nextProject },
    });
  }, [profiles, runProfileMutation]);

  const previewRoles = useCallback((role: string, draft: string[]) => {
    setBusy(true);
    setError(null);
    const draftExtraSkills = sanitizePreviewExtraSkills(draft);
    const request: SkillsRequestV1 = {
      version: 1,
      bbProjectId: "portable-package",
      environmentId: "portable-package",
      units: SKILL_PREVIEW_ROLES.map((r) => ({
        unitKey: `preview:${r}`,
        role: r,
        kind: "code",
        tier: "T2",
        domain: "general",
        providerId: "generic",
        isBug: false,
        extraSkills: r === role ? draftExtraSkills : [],
      })),
    };
    Promise.resolve()
      .then(() => rpc.call("skills_preview", request))
      .then(
        (result) => {
          const next: Record<string, readonly ResolvedSkill[]> = {};
          for (const unit of result.units) {
            const roleKey = unit.unitKey.replace(/^preview:/, "");
            next[roleKey] = mapResolvedUnitToUi(unit);
          }
          setResolvedByRole(next);
        },
        (cause) => {
          setError(errorMessage(cause));
        },
      )
      .finally(() => setBusy(false));
  }, [rpc]);

  const previewProject = useCallback((projectId: string, draft: ProjectDraft, environmentId?: string) => {
    const trimmedId = projectId.trim();
    if (!trimmedId) return;
    const trimmedEnvId = environmentId?.trim();
    setBusy(true);
    setError(null);
    const draftExtraSkills = sanitizePreviewExtraSkills(draft.selected);
    const request: SkillsRequestV1 = {
      version: 1,
      bbProjectId: trimmedId,
      environmentId: trimmedEnvId || "portable-package",
      units: [
        {
          unitKey: `preview:${trimmedId}`,
          role: "worker",
          kind: "code",
          tier: "T2",
          domain: "general",
          providerId: "generic",
          isBug: false,
          extraSkills: draftExtraSkills,
        },
      ],
    };
    Promise.resolve()
      .then(() => rpc.call("skills_preview", request))
      .then(
        (result) => {
          const unit = result.units[0];
          if (unit) {
            setResolvedByProjectId((current) => ({ ...current, [trimmedId]: mapResolvedUnitToUi(unit) }));
          }
        },
        (cause) => {
          setError(errorMessage(cause));
        },
      )
      .finally(() => setBusy(false));
  }, [rpc]);

  const dataByProjectId = useMemo<Readonly<Record<string, ProjectSkillsData | null>>>(() => {
    const rev = profiles?.revision ?? 0;
    const projectMap = profiles?.projects ?? {};
    return new Proxy<Record<string, ProjectSkillsData | null>>({}, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        const entry = Object.hasOwn(projectMap, prop) ? projectMap[prop] : undefined;
        return {
          projectId: prop,
          revision: rev,
          selected: entry ? [...entry.skills.always] : [],
          env: entry?.devServer
            ? { program: entry.devServer.start.program, args: [...entry.devServer.start.args] }
            : { program: "", args: [] },
        };
      },
    });
  }, [profiles]);

  const roleSkills = useMemo(() => ({
    roles: SKILL_PREVIEW_ROLES,
    revision: profiles?.revision ?? 0,
    available: availableSkills,
    selectedByRole: profiles?.roles ?? { worker: [], reviewer: [], integrator: [], planner: [] },
    resolvedByRole,
    unavailable,
    busy,
    error,
    onSave: saveRoleSkills,
    onPreview: previewRoles,
  }), [profiles, availableSkills, resolvedByRole, unavailable, busy, error, saveRoleSkills, previewRoles]);

  const projectSkills = useMemo(() => {
    if (unavailable && profiles === null) return undefined;
    return {
      dataByProjectId,
      available: availableSkills,
      resolvedByProjectId,
      unavailable,
      busy,
      error,
      onSave: saveProjectSkills,
      onPreview: previewProject,
    };
  }, [unavailable, profiles, dataByProjectId, availableSkills, resolvedByProjectId, busy, error, saveProjectSkills, previewProject]);

  return {
    profiles,
    availableSkills,
    unavailable,
    busy,
    error,
    revisionConflict,
    refresh: () => setTick((value) => value + 1),
    roleSkills,
    projectSkills,
  };
}

export function buildReleaseTrainCardLabels(m: Messages, locale?: Locale): ReleaseTrainCardLabels {
  const rt = m.releaseTrain;
  const isPt = locale ? locale === "pt" : m.language.label === "Idioma";
  return {
    title: rt.title,
    empty: rt.empty,
    mode: {
      off: rt.modes.off,
      propose: rt.modes.propose,
      auto: rt.modes.auto,
    },
    state: {
      idle: rt.status.idle,
      collecting: rt.status.collecting,
      verifying: rt.status.verifying,
      bisecting: rt.status.bisecting,
      paused: rt.status.paused,
      "guard-blocked": rt.status.blockedByGuard,
    },
    risk: isPt
      ? {
          "tests-only": "só testes",
          "code-only": "código",
          migration: "migração",
          "t3-critical": "crítico",
          urgent: "urgente",
        }
      : {
          "tests-only": "tests only",
          "code-only": "code",
          migration: "migration",
          "t3-critical": "critical",
          urgent: "urgent",
        },
    collecting: (n, max) => rt.status.collecting.replace("{count}", String(n)).replace("{max}", String(max)),
    localOnly: (minutes) => rt.status.localOnlyAlert.replace("{minutes}", String(minutes)),
    flush: rt.actions.flush,
    pause: rt.actions.hold,
    resume: rt.actions.resume,
    urgent: rt.actions.urgent,
    exclude: rt.actions.exclude,
    mergeOk: rt.lot.mergeTreeOk,
    mergeFail: rt.lot.mergeTreeFail,
    minutes: (n) => `${n} min`,
    prSourceBadge: (n) => rt.lot.prSourceBadge.replace("{number}", String(n)),
  };
}

export function buildReleaseTrainSettingsLabels(m: Messages, locale: Locale): ReleaseTrainSettingsLabels {
  const rt = m.releaseTrain;
  const pt = locale === "pt";
  return {
    title: rt.title,
    empty: pt ? "Nenhum projecto descoberto." : "No projects discovered.",
    preset: pt ? "Preset rápido" : "Quick preset",
    presets: {
      off: rt.presets.off,
      direct: rt.presets.direct,
      "streaming-train": rt.presets["streaming-train"],
      "propose-manual": rt.presets["propose-manual"],
    },
    modelOverride: pt ? "Modelo alternativo (opcional)" : "Model override (optional)",
    memberAddress: pt ? "Endereço do membro" : "Member address",
    externalProgram: pt ? "Programa" : "Program",
    externalArgs: pt ? "Argumentos (um por linha)" : "Arguments (one per line)",
    externalTimeout: pt ? "Limite de tempo (ms)" : "Timeout (ms)",
    invalid: pt ? "Corrija antes de guardar:" : "Fix before saving:",
    presetPlaceholder: pt ? "Escolha um preset" : "Choose a preset",
    mode: pt ? "Modo" : "Mode",
    modes: {
      off: rt.modes.off,
      propose: rt.modes.propose,
      auto: rt.modes.auto,
    },
    executor: pt ? "Executor de entrega" : "Delivery executor",
    executors: {
      "deterministic-git": rt.executors["deterministic-git"],
      "ephemeral-integrator-thread": rt.executors["ephemeral-integrator-thread"],
      "crew-member": rt.executors["crew-member"],
      "graph-studio-flow": rt.executors["graph-studio-flow"],
      "external-command": rt.executors["external-command"],
    },
    crew: "Crew",
    crewMember: pt ? "Integrador da crew" : "Crew integrator",
    graph: pt ? "Grafo" : "Graph",
    strategy: pt ? "Estratégia Git" : "Git strategy",
    strategies: {
      "local-merge-push": rt.strategies["local-merge-push"],
      "streaming-train-pr": rt.strategies["streaming-train-pr"],
      "streaming-train-burst-prs": rt.strategies["streaming-train-burst-prs"],
      "direct-main": rt.strategies["direct-main"],
    },
    directMainWarning: rt.strategyWarnings["direct-main"],
    window: rt.sections.window,
    minLots: pt ? "Mínimo de lotes" : "Minimum lots",
    maxLots: rt.fields.maxLots,
    maxWait: rt.fields.windowMaxMinutes,
    quiescence: pt ? "Quiescência (s)" : "Quiescence (s)",
    risk: rt.fields.riskGlobs,
    attestation: rt.fields.attestationRequired,
    bisect: rt.fields.bisectEnabled,
    sync: rt.fields.syncEnabled,
    advanced: `${rt.sections.guards}, ${rt.sections.blackouts} & ${rt.sections.commands}`,
    guards: rt.fields.guardCommand,
    blackouts: rt.fields.blackoutRange,
    verifyCommand: rt.fields.verifyCommand,
    prSourceSection: rt.sections.prSource,
    prSourceEnabled: rt.fields.prSourceEnabled,
    prSourceLabel: rt.fields.prSourceLabel,
    prSourceRequiredStatus: rt.fields.prSourceRequiredStatus,
    prSourceRequiredStatusSources: rt.fields.prSourceRequiredStatusSources,
    prSourcePostMergeNoticeDir: rt.fields.prSourcePostMergeNoticeDir,
    prSourceRequiresVerify: rt.fields.prSourceRequiresVerify,
    save: rt.actions.saveProject,
    reset: rt.actions.resetProject,
    standalone: rt.standalone,
    enhanced: rt.enhanced,
  };
}

export function useT(locale: Locale) {
  return useCallback((en: string, pt: string) => (locale === "pt" ? pt : en), [locale]);
}
export const pick = (locale: Locale, text: Localized) => (locale === "pt" ? text.pt : text.en);

const toneClass: Record<Severity, string> = {
  critical: "bg-destructive text-destructive-foreground",
  high: "bg-destructive/15 text-destructive",
  medium: "bg-primary/15 text-primary",
  info: "bg-muted text-muted-foreground",
};
const dotClass: Record<Severity, string> = {
  critical: "bg-destructive",
  high: "bg-destructive/70",
  medium: "bg-primary",
  info: "bg-muted-foreground",
};
export const severityDot = (severity: Severity) => dotClass[severity];

export function Badge({ children, className, tone }: { children: ReactNode; className?: string; tone?: Severity }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium",
        tone === undefined ? "bg-muted text-muted-foreground" : toneClass[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Panel({
  title,
  description,
  action,
  children,
  className,
  bodyClassName,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <Card className={cn("flex min-w-0 flex-col", className)}>
      <CardHeader className="px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="min-w-0 text-sm">{title}</CardTitle>
          {action}
        </div>
        {description === undefined ? null : (
          <div className="text-xs text-muted-foreground">{description}</div>
        )}
      </CardHeader>
      <CardContent className={cn("min-w-0 px-4 pb-4", bodyClassName)}>{children}</CardContent>
    </Card>
  );
}

export function InfoDisclosure({ label, heading, children }: { label: string; heading: ReactNode; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1">
        {heading}
        <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0"
          aria-label={label} aria-expanded={open} aria-controls={id} onClick={() => setOpen((value) => !value)}>
          <Icon name="Info" className="size-4" />
        </Button>
      </div>
      <div id={id} hidden={!open} className="mt-1 break-words rounded-md bg-muted p-2 text-xs text-muted-foreground">
        {open ? children : null}
      </div>
    </div>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

export function ErrorLine({ message, onClose }: { message: string | null; onClose?: () => void }) {
  const { m } = useHarness();
  if (message === null) return null;
  return (
    <div role="alert" className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      <Icon name="CircleAlert" className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onClose === undefined ? null : (
        <Button variant="ghost" size="icon" className="size-6" onClick={onClose} aria-label={m.common.close}>
          <Icon name="X" className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

export function Modal({
  open,
  onClose,
  titleId,
  descriptionId,
  initialFocus,
  children,
  className,
  role = "dialog",
}: {
  open: boolean;
  onClose: () => void;
  titleId: string;
  descriptionId?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
  className?: string;
  role?: "dialog" | "alertdialog";
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || dialog === null) return;
    const previouslyFocused = dialog.ownerDocument.activeElement as HTMLElement | null;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    (initialFocus?.current ?? dialog).focus();
    return () => {
      if (dialog.open) {
        if (typeof dialog.close === "function") dialog.close();
        else dialog.removeAttribute("open");
      }
      previouslyFocused?.focus?.();
    };
  }, [open, initialFocus]);
  if (!open) return null;
  return (
    <dialog
      ref={dialogRef}
      role={role}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== dialogRef.current) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) onClose();
      }}
      className={cn(
        "m-auto box-border w-[min(42rem,calc(100vw-1.5rem))] max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-4 text-foreground shadow-lg backdrop:bg-black/50 focus:outline-none sm:p-6",
        className,
      )}
    >
      <div className="space-y-4">{children}</div>
    </dialog>
  );
}

export const selectClass =
  "box-border min-h-10 w-full max-w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9";
export const inputClass =
  "box-border min-h-10 w-full max-w-full min-w-0 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:min-h-9";

export const modelLabel = (model: CatalogModelLike, locale: Locale) => {
  const parts = [model.label, `${model.lab} · ${model.modelClass}`];
  if (model.dynamic === true) parts.push(locale === "pt" ? "ACP / Dinâmico" : "ACP / Dynamic");
  return parts.join(" · ");
};
