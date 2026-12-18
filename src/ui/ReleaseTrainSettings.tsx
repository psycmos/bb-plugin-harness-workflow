import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Badge, Panel, inputClass, selectClass } from "./shared";
import type { TrainMode } from "./ReleaseTrainCard";

export type DeliveryExecutorId = "deterministic-git" | "ephemeral-integrator-thread" | "crew-member" | "graph-studio-flow" | "external-command";
// IDs mirror src/release-train/schema.ts (IntegrationStrategySchema, ReleaseTrainPresetIdSchema, DeliveryExecutorSchema).
export type IntegrationStrategy = "streaming-train-pr" | "streaming-train-burst-prs" | "local-merge-push" | "direct-main";
export type PresetId = "off" | "direct" | "streaming-train" | "propose-manual";
export const INTEGRATION_STRATEGIES: readonly IntegrationStrategy[] = ["streaming-train-pr", "streaming-train-burst-prs", "local-merge-push", "direct-main"];
export const DELIVERY_EXECUTOR_IDS: readonly DeliveryExecutorId[] = ["deterministic-git", "ephemeral-integrator-thread", "crew-member", "graph-studio-flow", "external-command"];
// Bounds of WindowPolicySchema.
export const WINDOW_BOUNDS = {
  minLots: { min: 1, max: 12 },
  maxLots: { min: 1, max: 12 },
  maxWaitMinutes: { min: 1, max: 60 },
  quiescenceSeconds: { min: 0, max: 600 },
} as const;

export interface TrainProjectConfig {
  mode: TrainMode;
  executor: DeliveryExecutorId;
  /** crew-member: crew name + member address (both required by the policy). */
  crew: string;
  memberAddress: string;
  graphId: string;
  /** ephemeral-integrator-thread: optional model override. */
  modelOverride: string;
  /** external-command: program, one argument per line, timeout. */
  externalProgram: string;
  externalArgs: string;
  externalTimeoutMs: number;
  strategy: IntegrationStrategy;
  minLots: number;
  maxLots: number;
  maxWaitMinutes: number;
  quiescenceSeconds: number;
  riskGlobs: string;
  attestation: boolean;
  bisect: boolean;
  syncFfOnly: boolean;
  blackouts: string;
  guards: string;
  verifyCommand: string;
  prSourceEnabled?: boolean;
  prSourceLabel?: string;
  prSourceRequiredStatus?: string;
  prSourceRequiredStatusSources?: string;
  prSourcePostMergeNoticeDir?: string;
}
export interface TrainSettingsProject {
  id: string;
  name: string;
  config: TrainProjectConfig;
}
export interface TrainCapabilities {
  mode: "standalone" | "enhanced";
  availableCrewIntegrators: readonly string[];
  availableGraphs: readonly string[];
}

export const RELEASE_TRAIN_PRESETS: Record<PresetId, Partial<TrainProjectConfig>> = {
  off: { mode: "off", strategy: "streaming-train-pr" },
  direct: { mode: "auto", strategy: "local-merge-push", minLots: 1, maxLots: 1, maxWaitMinutes: 1, quiescenceSeconds: 0 },
  "streaming-train": { mode: "auto", strategy: "streaming-train-pr", minLots: 2, maxLots: 6, maxWaitMinutes: 10, quiescenceSeconds: 90, bisect: true },
  "propose-manual": { mode: "propose", strategy: "streaming-train-pr", minLots: 2, maxLots: 6, maxWaitMinutes: 10, quiescenceSeconds: 90 },
};

export interface ReleaseTrainSettingsLabels {
  title: string;
  empty: string;
  preset: string;
  presets: Record<PresetId, string>;
  modelOverride: string;
  memberAddress: string;
  externalProgram: string;
  externalArgs: string;
  externalTimeout: string;
  invalid: string;
  presetPlaceholder: string;
  mode: string;
  modes: Record<TrainMode, string>;
  executor: string;
  executors: Record<DeliveryExecutorId, string>;
  crew: string;
  crewMember: string;
  graph: string;
  strategy: string;
  strategies: Record<IntegrationStrategy, string>;
  directMainWarning: string;
  window: string;
  minLots: string;
  maxLots: string;
  maxWait: string;
  quiescence: string;
  risk: string;
  attestation: string;
  bisect: string;
  sync: string;
  advanced: string;
  guards: string;
  blackouts: string;
  verifyCommand: string;
  prSourceSection?: string;
  prSourceEnabled?: string;
  prSourceLabel?: string;
  prSourceRequiredStatus?: string;
  prSourceRequiredStatusSources?: string;
  prSourcePostMergeNoticeDir?: string;
  prSourceRequiresVerify?: string;
  save: string;
  reset: string;
  standalone: string;
  enhanced: string;
}

export const DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS: ReleaseTrainSettingsLabels = {
  title: "Release train settings",
  empty: "No projects discovered.",
  preset: "Quick preset",
  presets: { off: "Off", direct: "Direct", "streaming-train": "Streaming train", "propose-manual": "Propose manually" },
  modelOverride: "Model override (optional)",
  memberAddress: "Member address",
  externalProgram: "Program",
  externalArgs: "Arguments (one per line)",
  externalTimeout: "Timeout (ms)",
  invalid: "Fix before saving:",
  presetPlaceholder: "Choose a preset",
  mode: "Mode",
  modes: { off: "Off", propose: "Propose", auto: "Auto" },
  executor: "Delivery executor",
  executors: {
    "deterministic-git": "Deterministic Git/PR",
    "ephemeral-integrator-thread": "Ephemeral thread",
    "crew-member": "Crew member",
    "graph-studio-flow": "Graph",
    "external-command": "External command",
  },
  crew: "Crew",
  crewMember: "Crew integrator",
  graph: "Graph",
  strategy: "Git strategy",
  strategies: {
    "local-merge-push": "Local merge and push",
    "streaming-train-pr": "Streaming train PR",
    "streaming-train-burst-prs": "Streaming train, burst PRs",
    "direct-main": "Direct to main",
  },
  directMainWarning: "Direct to main skips review: every verified train lands without a pull request.",
  window: "Adaptive window",
  minLots: "Minimum lots",
  maxLots: "Maximum lots",
  maxWait: "Maximum wait (min)",
  quiescence: "Quiescence (s)",
  risk: "Risk isolation (globs, one per line)",
  attestation: "Attestation chain",
  bisect: "Bisection",
  sync: "Local sync after release (--ff-only)",
  advanced: "Guards, blackouts and commands",
  guards: "Guards (one per line)",
  blackouts: "Blackout windows (one per line)",
  verifyCommand: "Verify command",
  prSourceSection: "Pull request source",
  prSourceEnabled: "Ingest open PRs (PR source)",
  prSourceLabel: "PR label",
  prSourceRequiredStatus: "Required PR status check",
  prSourceRequiredStatusSources: "Allowed check sources (e.g. app:github-actions)",
  prSourcePostMergeNoticeDir: "Post-merge notice directory (optional)",
  prSourceRequiresVerify: "PR source requires a verification command",
  save: "Save",
  reset: "Reset",
  standalone: "Standalone: deterministic delivery only",
  enhanced: "Enhanced: crews and graphs detected",
};

export interface ReleaseTrainSettingsProps {
  projects: readonly TrainSettingsProject[];
  capabilities: TrainCapabilities;
  busy?: boolean;
  labels?: ReleaseTrainSettingsLabels;
  onSaveProject: (projectId: string, config: TrainProjectConfig) => void;
  onResetProject: (projectId: string) => void;
}

function ProjectForm({
  project,
  capabilities,
  busy,
  labels,
  onSaveProject,
  onResetProject,
}: Required<Pick<ReleaseTrainSettingsProps, "capabilities" | "busy" | "labels" | "onSaveProject" | "onResetProject">> & {
  project: TrainSettingsProject;
}) {
  const [cfg, setCfg] = useState<TrainProjectConfig>(project.config);
  const set = <K extends keyof TrainProjectConfig>(key: K, value: TrainProjectConfig[K]) => setCfg((c) => ({ ...c, [key]: value }));
  const id = (name: string) => `rt-${project.id}-${name}`;
  const executors: DeliveryExecutorId[] = DELIVERY_EXECUTOR_IDS.filter(
    (x) =>
      (x !== "crew-member" || capabilities.availableCrewIntegrators.length > 0) &&
      (x !== "graph-studio-flow" || capabilities.availableGraphs.length > 0),
  );
  const problems: string[] = [];
  for (const key of ["minLots", "maxLots", "maxWaitMinutes", "quiescenceSeconds"] as const) {
    const { min, max } = WINDOW_BOUNDS[key];
    const v = cfg[key];
    if (!Number.isInteger(v) || v < min || v > max) problems.push(`${labels[key === "maxWaitMinutes" ? "maxWait" : key === "quiescenceSeconds" ? "quiescence" : key]} (${min}–${max})`);
  }
  if (cfg.maxLots < cfg.minLots) problems.push(labels.maxLots);
  if (cfg.executor === "crew-member" && (cfg.crew.trim() === "" || cfg.memberAddress.trim() === "")) problems.push(`${labels.crew} / ${labels.memberAddress}`);
  if (cfg.executor === "graph-studio-flow" && cfg.graphId.trim() === "") problems.push(labels.graph);
  if (cfg.executor === "external-command" && (cfg.externalProgram.trim() === "" || !Number.isInteger(cfg.externalTimeoutMs) || cfg.externalTimeoutMs < 1000 || cfg.externalTimeoutMs > 3_600_000)) problems.push(`${labels.externalProgram} / ${labels.externalTimeout}`);
  if (cfg.prSourceEnabled === true && cfg.verifyCommand.trim() === "") {
    problems.push(labels.prSourceRequiresVerify ?? DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS.prSourceRequiresVerify!);
  }
  const invalid = problems.length > 0;
  const num = (key: "minLots" | "maxLots" | "maxWaitMinutes" | "quiescenceSeconds", label: string) => (
    <div className="min-w-0">
      <label htmlFor={id(key)} className="mb-1 block text-xs font-medium">{label}</label>
      <input id={id(key)} type="number" min={WINDOW_BOUNDS[key].min} max={WINDOW_BOUNDS[key].max} step={1} className={inputClass} value={cfg[key]} onChange={(e) => set(key, Number(e.target.value))} />
    </div>
  );
  const check = (key: "attestation" | "bisect" | "syncFfOnly", label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={cfg[key]} onChange={(e) => set(key, e.target.checked)} /> {label}
    </label>
  );
  return (
    <form
      aria-label={project.name}
      className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!invalid) onSaveProject(project.id, cfg);
      }}
    >
      <div className="text-sm font-medium">{project.name}</div>
      <div className="grid min-w-0 gap-3 @xl:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor={id("preset")} className="mb-1 block text-xs font-medium">{labels.preset}</label>
          <select
            id={id("preset")}
            className={selectClass}
            value=""
            onChange={(e) => {
              const preset = RELEASE_TRAIN_PRESETS[e.target.value as PresetId];
              if (preset !== undefined) setCfg((c) => ({ ...c, ...preset }));
            }}
          >
            <option value="">{labels.presetPlaceholder}</option>
            {(Object.keys(RELEASE_TRAIN_PRESETS) as PresetId[]).map((p) => (
              <option key={p} value={p}>{labels.presets[p]}</option>
            ))}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor={id("mode")} className="mb-1 block text-xs font-medium">{labels.mode}</label>
          <select id={id("mode")} className={selectClass} value={cfg.mode} onChange={(e) => set("mode", e.target.value as TrainMode)}>
            {(Object.keys(labels.modes) as TrainMode[]).map((m) => <option key={m} value={m}>{labels.modes[m]}</option>)}
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor={id("executor")} className="mb-1 block text-xs font-medium">{labels.executor}</label>
          <select
            id={id("executor")}
            className={selectClass}
            value={cfg.executor}
            onChange={(e) => {
              const nextExecutor = e.target.value as DeliveryExecutorId;
              setCfg((c) => ({
                ...c,
                executor: nextExecutor,
                graphId:
                  nextExecutor === "graph-studio-flow" &&
                  c.graphId.trim() === "" &&
                  capabilities.availableGraphs.length === 1
                    ? capabilities.availableGraphs[0]
                    : c.graphId,
              }));
            }}
          >
            {executors.map((x) => <option key={x} value={x}>{labels.executors[x]}</option>)}
          </select>
          <Badge className="mt-1">{capabilities.mode === "enhanced" ? labels.enhanced : labels.standalone}</Badge>
        </div>
        <div className="min-w-0">
          <label htmlFor={id("strategy")} className="mb-1 block text-xs font-medium">{labels.strategy}</label>
          <select id={id("strategy")} className={selectClass} value={cfg.strategy} onChange={(e) => set("strategy", e.target.value as IntegrationStrategy)}>
            {INTEGRATION_STRATEGIES.map((s) => <option key={s} value={s}>{labels.strategies[s]}</option>)}
          </select>
          {cfg.strategy === "direct-main" ? (
            <div role="alert" className="mt-1 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{labels.directMainWarning}</div>
          ) : null}
        </div>
        {cfg.executor === "crew-member" ? (
          <div className="min-w-0">
            <label htmlFor={id("crew")} className="mb-1 block text-xs font-medium">{labels.crewMember}</label>
            <select id={id("crew")} className={selectClass} value={cfg.memberAddress} onChange={(e) => set("memberAddress", e.target.value)}>
              <option value="">—</option>
              {capabilities.availableCrewIntegrators.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        ) : null}
        {cfg.executor === "crew-member" ? (
          <div className="min-w-0">
            <label htmlFor={id("crewName")} className="mb-1 block text-xs font-medium">{labels.crew}</label>
            <input id={id("crewName")} className={inputClass} value={cfg.crew} onChange={(e) => set("crew", e.target.value)} />
          </div>
        ) : null}
        {cfg.executor === "ephemeral-integrator-thread" ? (
          <div className="min-w-0">
            <label htmlFor={id("model")} className="mb-1 block text-xs font-medium">{labels.modelOverride}</label>
            <input id={id("model")} className={inputClass} value={cfg.modelOverride} onChange={(e) => set("modelOverride", e.target.value)} />
          </div>
        ) : null}
        {cfg.executor === "external-command" ? (
          <>
            <div className="min-w-0">
              <label htmlFor={id("extProgram")} className="mb-1 block text-xs font-medium">{labels.externalProgram}</label>
              <input id={id("extProgram")} className={inputClass} value={cfg.externalProgram} onChange={(e) => set("externalProgram", e.target.value)} />
            </div>
            <div className="min-w-0">
              <label htmlFor={id("extTimeout")} className="mb-1 block text-xs font-medium">{labels.externalTimeout}</label>
              <input id={id("extTimeout")} type="number" min={1000} max={3600000} step={1} className={inputClass} value={cfg.externalTimeoutMs} onChange={(e) => set("externalTimeoutMs", Number(e.target.value))} />
            </div>
            <div className="min-w-0 @xl:col-span-2">
              <label htmlFor={id("extArgs")} className="mb-1 block text-xs font-medium">{labels.externalArgs}</label>
              <textarea id={id("extArgs")} className={inputClass} rows={2} value={cfg.externalArgs} onChange={(e) => set("externalArgs", e.target.value)} />
            </div>
          </>
        ) : null}
        {cfg.executor === "graph-studio-flow" ? (
          <div className="min-w-0">
            <label htmlFor={id("graph")} className="mb-1 block text-xs font-medium">{labels.graph}</label>
            <select id={id("graph")} className={selectClass} value={cfg.graphId} onChange={(e) => set("graphId", e.target.value)}>
              <option value="">—</option>
              {capabilities.availableGraphs.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
          </div>
        ) : null}
      </div>
      <fieldset className="min-w-0">
        <legend className="mb-1 text-xs font-semibold">{labels.window}</legend>
        <div className="grid gap-3 @xl:grid-cols-4">
          {num("minLots", labels.minLots)}
          {num("maxLots", labels.maxLots)}
          {num("maxWaitMinutes", labels.maxWait)}
          {num("quiescenceSeconds", labels.quiescence)}
        </div>
      </fieldset>
      <div className="min-w-0">
        <label htmlFor={id("risk")} className="mb-1 block text-xs font-medium">{labels.risk}</label>
        <textarea id={id("risk")} className={inputClass} rows={3} value={cfg.riskGlobs} onChange={(e) => set("riskGlobs", e.target.value)} />
      </div>
      <div className="flex flex-wrap gap-4">
        {check("attestation", labels.attestation)}
        {check("bisect", labels.bisect)}
        {check("syncFfOnly", labels.sync)}
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={Boolean(cfg.prSourceEnabled)}
            onChange={(e) => set("prSourceEnabled", e.target.checked)}
          />{" "}
          {labels.prSourceEnabled ?? DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS.prSourceEnabled}
        </label>
      </div>
      <details className="min-w-0">
        <summary className="cursor-pointer text-xs font-semibold">{labels.advanced}</summary>
        <div className="mt-2 grid min-w-0 gap-3 @xl:grid-cols-2">
          <div>
            <label htmlFor={id("guards")} className="mb-1 block text-xs font-medium">{labels.guards}</label>
            <textarea id={id("guards")} className={inputClass} rows={3} value={cfg.guards} onChange={(e) => set("guards", e.target.value)} />
          </div>
          <div>
            <label htmlFor={id("blackouts")} className="mb-1 block text-xs font-medium">{labels.blackouts}</label>
            <textarea id={id("blackouts")} className={inputClass} rows={3} value={cfg.blackouts} onChange={(e) => set("blackouts", e.target.value)} />
          </div>
          <div className="@xl:col-span-2">
            <label htmlFor={id("verify")} className="mb-1 block text-xs font-medium">{labels.verifyCommand}</label>
            <input id={id("verify")} className={inputClass} value={cfg.verifyCommand} onChange={(e) => set("verifyCommand", e.target.value)} />
          </div>
          {cfg.prSourceEnabled ? (
            <>
              <div>
                <label htmlFor={id("prLabel")} className="mb-1 block text-xs font-medium">
                  {labels.prSourceLabel ?? DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS.prSourceLabel}
                </label>
                <input
                  id={id("prLabel")}
                  className={inputClass}
                  value={cfg.prSourceLabel ?? "ready"}
                  onChange={(e) => set("prSourceLabel", e.target.value)}
                />
              </div>
              <div>
                <label htmlFor={id("prStatus")} className="mb-1 block text-xs font-medium">
                  {labels.prSourceRequiredStatus ?? DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS.prSourceRequiredStatus}
                </label>
                <input
                  id={id("prStatus")}
                  className={inputClass}
                  value={cfg.prSourceRequiredStatus ?? "ci-green"}
                  onChange={(e) => set("prSourceRequiredStatus", e.target.value)}
                />
              </div>
              <div className="@xl:col-span-2">
                <label htmlFor={id("prStatusSources")} className="mb-1 block text-xs font-medium">
                  {labels.prSourceRequiredStatusSources ?? DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS.prSourceRequiredStatusSources}
                </label>
                <input
                  id={id("prStatusSources")}
                  className={inputClass}
                  placeholder="app:github-actions, login:ci-bot"
                  value={cfg.prSourceRequiredStatusSources ?? ""}
                  onChange={(e) => set("prSourceRequiredStatusSources", e.target.value)}
                />
              </div>
              <div className="@xl:col-span-2">
                <label htmlFor={id("prNoticeDir")} className="mb-1 block text-xs font-medium">
                  {labels.prSourcePostMergeNoticeDir ?? DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS.prSourcePostMergeNoticeDir}
                </label>
                <input
                  id={id("prNoticeDir")}
                  className={inputClass}
                  value={cfg.prSourcePostMergeNoticeDir ?? ""}
                  onChange={(e) => set("prSourcePostMergeNoticeDir", e.target.value)}
                />
              </div>
            </>
          ) : null}
        </div>
      </details>
      {invalid ? (
        <div role="alert" className="rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{labels.invalid} {problems.join(", ")}</div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || invalid}>{labels.save}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { onResetProject(project.id); setCfg(project.config); }}>
          {labels.reset}
        </Button>
      </div>
    </form>
  );
}

export function ReleaseTrainSettings({
  projects,
  capabilities,
  busy = false,
  labels = DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS,
  onSaveProject,
  onResetProject,
}: ReleaseTrainSettingsProps) {
  return (
    <Panel title={labels.title} className="@container">
      {projects.length === 0 ? (
        <div role="status" className="text-sm text-muted-foreground">{labels.empty}</div>
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          {projects.map((project) => (
            <ProjectForm key={project.id} {...{ project, capabilities, busy, labels, onSaveProject, onResetProject }} />
          ))}
        </div>
      )}
    </Panel>
  );
}
