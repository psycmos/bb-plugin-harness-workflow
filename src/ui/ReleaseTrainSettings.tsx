import { useState } from "react";
import { Button } from "../../components/ui/button";
import { Badge, Panel, inputClass, selectClass } from "./shared";
import type { TrainMode } from "./ReleaseTrainCard";

export type DeliveryExecutorId = "deterministic-git" | "ephemeral-integrator-thread" | "crew-member" | "graph-studio-flow" | "external-command";
export type IntegrationStrategy = "local-merge-push" | "streaming-train-pr" | "pr-per-train" | "direct-main";
export type PresetId = "conservative" | "balanced" | "fast" | "tests-only-fast";

export interface TrainProjectConfig {
  mode: TrainMode;
  executor: DeliveryExecutorId;
  crewMember: string;
  graphId: string;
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
  conservative: { mode: "propose", minLots: 3, maxLots: 6, maxWaitMinutes: 30, attestation: true, bisect: true },
  balanced: { mode: "propose", minLots: 2, maxLots: 8, maxWaitMinutes: 15, attestation: true, bisect: true },
  fast: { mode: "auto", minLots: 1, maxLots: 4, maxWaitMinutes: 5, attestation: true, bisect: true },
  "tests-only-fast": { mode: "auto", minLots: 1, maxLots: 12, maxWaitMinutes: 2, attestation: false, bisect: false },
};

export interface ReleaseTrainSettingsLabels {
  title: string;
  empty: string;
  preset: string;
  presets: Record<PresetId, string>;
  presetPlaceholder: string;
  mode: string;
  modes: Record<TrainMode, string>;
  executor: string;
  executors: Record<DeliveryExecutorId, string>;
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
  save: string;
  reset: string;
  standalone: string;
  enhanced: string;
}

export const DEFAULT_RELEASE_TRAIN_SETTINGS_LABELS: ReleaseTrainSettingsLabels = {
  title: "Release train settings",
  empty: "No projects discovered.",
  preset: "Quick preset",
  presets: { conservative: "Conservative", balanced: "Balanced", fast: "Fast", "tests-only-fast": "Tests-only fast-track" },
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
  crewMember: "Crew integrator",
  graph: "Graph",
  strategy: "Git strategy",
  strategies: {
    "local-merge-push": "Local merge and push",
    "streaming-train-pr": "Streaming train PR",
    "pr-per-train": "PR per train",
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
  const executors: DeliveryExecutorId[] = ["deterministic-git", "ephemeral-integrator-thread"];
  if (capabilities.availableCrewIntegrators.length > 0) executors.push("crew-member");
  if (capabilities.availableGraphs.length > 0) executors.push("graph-studio-flow");
  executors.push("external-command");
  const num = (key: "minLots" | "maxLots" | "maxWaitMinutes" | "quiescenceSeconds", label: string) => (
    <div className="min-w-0">
      <label htmlFor={id(key)} className="mb-1 block text-xs font-medium">{label}</label>
      <input id={id(key)} type="number" min={0} className={inputClass} value={cfg[key]} onChange={(e) => set(key, Number(e.target.value))} />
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
        onSaveProject(project.id, cfg);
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
          <select id={id("executor")} className={selectClass} value={cfg.executor} onChange={(e) => set("executor", e.target.value as DeliveryExecutorId)}>
            {executors.map((x) => <option key={x} value={x}>{labels.executors[x]}</option>)}
          </select>
          <Badge className="mt-1">{capabilities.mode === "enhanced" ? labels.enhanced : labels.standalone}</Badge>
        </div>
        <div className="min-w-0">
          <label htmlFor={id("strategy")} className="mb-1 block text-xs font-medium">{labels.strategy}</label>
          <select id={id("strategy")} className={selectClass} value={cfg.strategy} onChange={(e) => set("strategy", e.target.value as IntegrationStrategy)}>
            {(Object.keys(labels.strategies) as IntegrationStrategy[]).map((s) => <option key={s} value={s}>{labels.strategies[s]}</option>)}
          </select>
          {cfg.strategy === "direct-main" ? (
            <div role="alert" className="mt-1 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{labels.directMainWarning}</div>
          ) : null}
        </div>
        {cfg.executor === "crew-member" ? (
          <div className="min-w-0">
            <label htmlFor={id("crew")} className="mb-1 block text-xs font-medium">{labels.crewMember}</label>
            <select id={id("crew")} className={selectClass} value={cfg.crewMember} onChange={(e) => set("crewMember", e.target.value)}>
              {capabilities.availableCrewIntegrators.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        ) : null}
        {cfg.executor === "graph-studio-flow" ? (
          <div className="min-w-0">
            <label htmlFor={id("graph")} className="mb-1 block text-xs font-medium">{labels.graph}</label>
            <select id={id("graph")} className={selectClass} value={cfg.graphId} onChange={(e) => set("graphId", e.target.value)}>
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
        </div>
      </details>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>{labels.save}</Button>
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
