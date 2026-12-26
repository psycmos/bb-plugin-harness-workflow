import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../../server";
import { CAPACITY_GIB_BYTES } from "../engine/capacity-policy";
import { getMessages, type Locale, type Messages } from "../i18n/index";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import { HostCapacityPanel } from "./HostCapacityPanel";
import { ReleaseTrainCard, type TrainView } from "./ReleaseTrainCard";
import {
  Badge,
  EmptyState,
  Panel,
  buildReleaseTrainCardLabels,
  formatTime,
  useHostCapacity,
  useNodesStatus,
  useOptionalHarness,
  useReleaseTrainStatus,
  type HostCapacityAdapter,
  type NodeConnectionState,
  type NodeRuntimeStatus,
  type NodeState,
  type NodeStepState,
  type NodesAdapter,
  type Severity,
} from "./shared";

export interface CockpitReleaseTrainState {
  trains: readonly TrainView[] | null;
  busy: boolean;
  error: string | null;
  unavailable: boolean;
  refresh: () => void;
  flush: (projectId: string) => Promise<boolean> | void;
  togglePause: (projectId: string, paused: boolean) => Promise<boolean> | void;
  excludeLot: (projectId: string, lotId: string) => Promise<boolean> | void;
  promoteLot: (projectId: string, lotId: string) => Promise<boolean> | void;
}

export interface CockpitTabProps {
  capacityAdapter?: HostCapacityAdapter;
  nodesAdapter?: NodesAdapter;
  releaseTrain?: CockpitReleaseTrainState;
  locale?: Locale;
  messages?: Messages;
}

const CONNECTION_TONE: Record<NodeConnectionState, Severity> = {
  connected: "info",
  connecting: "medium",
  idle: "info",
  disconnected: "high",
  error: "critical",
};

const NODE_STATE_TONE: Record<NodeState, Severity> = {
  livre: "info",
  "a-responder": "info",
  ocupado: "medium",
  drenando: "high",
  offline: "critical",
};

const STEP_STATE_TONE: Record<NodeStepState, Severity> = {
  ok: "info",
  "a-correr": "medium",
  "a-correndo": "medium",
  desconhecido: "info",
  estagnado: "high",
  cancelado: "high",
  falhou: "critical",
};

function formatGib(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "–";
  return `${(bytes / CAPACITY_GIB_BYTES).toFixed(1)} GiB`;
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "–";
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function formatDurationMs(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function formatTimestampMs(ms: number | null, locale: Locale): string {
  if (ms === null || !Number.isFinite(ms)) return "–";
  return formatTime(new Date(ms).toISOString(), locale);
}

function NodeCard({ node, locale, m }: { node: NodeRuntimeStatus; locale: Locale; m: Messages }) {
  const labels = m.cockpit.nodes;
  const snapshot = node.snapshot;
  const job = snapshot?.jobAtual ?? null;
  const isStale = node.connectionState === "disconnected" || node.connectionState === "error";
  const duration = formatDurationMs(job?.duracaoMs);
  const cap = formatDurationMs(job?.tectoMs);

  return (
    <li
      data-testid={`cockpit-node-${node.id}`}
      className="min-w-0 rounded-md border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words text-sm font-medium">{node.label ?? node.id}</span>
            {node.label && node.label !== node.id ? (
              <code className="text-xs text-muted-foreground">{node.id}</code>
            ) : null}
            <Badge>{node.origem}</Badge>
            {!node.enabled ? <Badge tone="info">{labels.disabled}</Badge> : null}
          </div>
          <div className="mt-0.5 break-all font-mono text-xs text-muted-foreground">{node.url}</div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={CONNECTION_TONE[node.connectionState]}>
            {labels.connection[node.connectionState]}
          </Badge>
          {snapshot ? (
            <Badge tone={NODE_STATE_TONE[snapshot.estado]}>
              {labels.state[snapshot.estado]}
            </Badge>
          ) : null}
          {node.droppedFrames > 0 ? (
            <Badge tone="medium">
              {node.droppedFrames} {labels.droppedFrames}
            </Badge>
          ) : null}
        </div>
      </div>

      {node.projectos.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <span>{labels.projects}:</span>
          {node.projectos.map((project) => (
            <Badge key={project}>{project}</Badge>
          ))}
        </div>
      ) : null}

      {isStale ? (
        <div
          role="alert"
          data-testid={`node-stale-warning-${node.id}`}
          className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <div>{labels.staleNotice}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {node.lastSeenAtMs !== null ? (
              <span>
                {labels.lastSeen}:{" "}
                <time dateTime={new Date(node.lastSeenAtMs).toISOString()}>
                  {formatTimestampMs(node.lastSeenAtMs, locale)}
                </time>
              </span>
            ) : null}
            {node.lastError ? <span className="font-mono">{node.lastError}</span> : null}
          </div>
        </div>
      ) : node.lastError ? (
        <div className="mt-2 rounded-md bg-muted px-2.5 py-1 text-xs text-muted-foreground font-mono">
          {node.lastError}
        </div>
      ) : null}

      {snapshot === null ? (
        <div className="mt-2 text-xs text-muted-foreground">{labels.noSnapshot}</div>
      ) : (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-2 text-xs @md:grid-cols-4">
            <div className="rounded-md bg-muted/50 px-2 py-1.5">
              <dt className="text-muted-foreground">{labels.metrics.cpu}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">{formatPct(snapshot.cpuPct)}</dd>
            </div>
            <div className="rounded-md bg-muted/50 px-2 py-1.5">
              <dt className="text-muted-foreground">{labels.metrics.ram}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                {snapshot.ramUsadaBytes === null && snapshot.ramMaxBytes === null
                  ? "–"
                  : `${formatGib(snapshot.ramUsadaBytes)} / ${formatGib(snapshot.ramMaxBytes)}`}
              </dd>
            </div>
            <div className="rounded-md bg-muted/50 px-2 py-1.5">
              <dt className="text-muted-foreground">{labels.metrics.diskFree}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">{formatGib(snapshot.discoLivreBytes)}</dd>
            </div>
            <div className="rounded-md bg-muted/50 px-2 py-1.5">
              <dt className="text-muted-foreground">{labels.metrics.forks}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                {snapshot.forks === null && snapshot.maxForks === null
                  ? "–"
                  : `${snapshot.forks ?? "–"} / ${snapshot.maxForks ?? "–"}`}
              </dd>
            </div>
          </dl>

          {job !== null ? (
            <div className="mt-2.5 rounded-md border border-border bg-background/60 p-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{labels.job.active}:</span>
                <code className="font-mono font-medium">{job.comando}</code>
                <code className="text-muted-foreground">{job.id}</code>
                {job.passo ? (
                  <span className="text-muted-foreground">
                    {labels.job.step}: {job.passo}
                  </span>
                ) : null}
                {job.passoEstado ? (
                  <Badge tone={STEP_STATE_TONE[job.passoEstado]}>
                    {labels.stepState[job.passoEstado]}
                  </Badge>
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                {job.ramo ? (
                  <span>
                    {labels.job.branch}: <code className="font-mono">{job.ramo}</code>
                  </span>
                ) : null}
                {job.pr !== undefined ? <Badge tone="info">PR #{job.pr}</Badge> : null}
                {job.sha ? <code className="font-mono">{job.sha.slice(0, 7)}</code> : null}
                {duration ? (
                  <span className="tabular-nums">
                    {labels.job.duration}: {duration}
                    {cap ? ` / ${cap}` : ""}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
        </>
      )}
    </li>
  );
}

type WavesRpc = Pick<typeof rpcContract, "waves_get">;
type WavesResult = z.output<WavesRpc["waves_get"]["output"]>;

const routeReasons = {
  owner_cascades_invalid: ["A cascata guardada é inválida.", "The saved cascade is invalid."],
  owner_cascade_empty: ["A cascata do revisor está vazia.", "The reviewer cascade is empty."],
  owner_templates_unavailable: ["A configuração da equipa está indisponível.", "Team settings are unavailable."],
  no_enabled_cross_lab_reviewer: ["Nenhum revisor activo de outro laboratório está disponível.", "No enabled reviewer from another lab is available."],
  no_compatible_cross_lab_lot_reviewer: ["Nenhum revisor de outro laboratório é elegível para o lote.", "No reviewer from another lab is eligible for the lot."],
  pool_locked_or_unavailable: ["A pool está bloqueada ou indisponível.", "The pool is locked or unavailable."],
  live_catalog_unavailable: ["O catálogo de modelos está indisponível.", "The live model catalogue is unavailable."],
} as const;

function WavePanel({ locale, m, revision, refresh }: { locale: Locale; m: Messages; revision: unknown; refresh: number }) {
  const rpc = useRpc<WavesRpc>();
  const navigate = useBbNavigate();
  const [result, setResult] = useState<WavesResult | null>(null);
  const pt = locale === "pt";

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => rpc.call("waves_get", null)).then(
      (value) => { if (active) setResult(value); },
      () => { if (active) setResult({ available: false, waves: [] }); },
    );
    return () => { active = false; };
  }, [rpc, revision, refresh]);

  return (
    <Panel title={m.overview.parallelGraphs}>
      {result === null ? <EmptyState>{m.common.loading}</EmptyState> : !result.available ? (
        <EmptyState>{m.common.unavailable}</EmptyState>
      ) : result.waves.length === 0 ? <EmptyState>{m.overview.parallelGraphsEmpty}</EmptyState> : (
        <ul className="space-y-2" aria-label={m.overview.parallelGraphs}>
          {result.waves.map(({ runId, status, taskKey, directorThreadId, reviewRoute }) => {
            const reason = reviewRoute?.motivo;
            const translated = reason && Object.hasOwn(routeReasons, reason)
              ? routeReasons[reason as keyof typeof routeReasons][pt ? 0 : 1] : reason;
            const pool = reviewRoute?.estadoDaPool;
            return (
              <li key={runId} className="rounded-md border border-border p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  {taskKey ? <strong>{taskKey}</strong> : null}
                  <code>{runId}</code>
                  {status === "running" || status === "waiting-human" ? <Badge>{m.overview.graphRunStatus[status]}</Badge> : null}
                </div>
                {directorThreadId ? (
                  <Button variant="link" size="sm" className="px-0" onClick={() => navigate.toThread(directorThreadId)}>
                    {pt ? "Director do pedido" : "Request Director"} · {directorThreadId}
                  </Button>
                ) : null}
                <p>
                  <strong>{pt ? "Rota do revisor" : "Reviewer route"}</strong>
                  {reviewRoute?.degrau != null ? ` · ${pt ? "Degrau" : "Step"} ${reviewRoute.degrau}` : null}
                  {reviewRoute?.status === "estacionado" ? ` · ${pt ? "Em espera" : "Waiting"}` : null}
                  {" · "}{translated ?? (pt ? "Sem rota registada" : "No recorded route")}
                </p>
                {pool ? <p className="text-xs text-muted-foreground">
                  {pool.poolKey} · Quota {formatPct(pool.usedPercent)} · {pt ? "Reserva" : "Reserve"} {formatPct(pool.hardReservePercent)}
                </p> : null}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function CockpitContent({
  capacityAdapter,
  nodesAdapter,
  releaseTrain,
  locale,
  m,
}: {
  capacityAdapter?: HostCapacityAdapter;
  nodesAdapter?: NodesAdapter;
  releaseTrain: CockpitReleaseTrainState | null;
  locale: Locale;
  m: Messages;
}) {
  const harness = useOptionalHarness();
  const capacity = useHostCapacity(capacityAdapter);
  const nodesState = useNodesStatus(nodesAdapter);
  const [waveRefresh, setWaveRefresh] = useState(0);

  const nodes = nodesState.nodes ?? [];
  const connectedNodes = nodes.filter((node) => node.connectionState === "connected").length;
  const activeJobs = nodes.filter((node) => node.snapshot?.jobAtual !== null && node.snapshot?.jobAtual !== undefined).length;
  const activeTrains = (releaseTrain?.trains ?? []).filter((train) => train.mode !== "off");
  const totalLots = activeTrains.reduce((sum, train) => sum + train.lots.length, 0);

  const refreshAll = () => {
    if (!capacityAdapter && harness) {
      harness.refreshCapacity();
    } else {
      capacity.refresh();
    }
    nodesState.refresh();
    setWaveRefresh((value) => value + 1);
    releaseTrain?.refresh();
  };

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto"
      data-testid="tab-cockpit"
    >
      <section
        aria-label={m.cockpit.summary.label}
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4"
      >
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">{m.cockpit.title}</h2>
          <p className="text-xs text-muted-foreground">{m.cockpit.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            data-testid="cockpit-summary-capacity"
            className="flex items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-xs"
          >
            <span className="text-muted-foreground">{m.cockpit.summary.capacity}:</span>
            {capacity.status ? (
              <span className="font-medium tabular-nums">
                {capacity.status.queue.running} / {capacity.status.limits.maxWorkers} {m.cockpit.summary.workers}
              </span>
            ) : (
              <span className="text-muted-foreground">{m.common.unavailable}</span>
            )}
          </div>
          <div
            data-testid="cockpit-summary-nodes"
            className="flex items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-xs"
          >
            <span className="text-muted-foreground">{m.cockpit.summary.nodes}:</span>
            {nodesState.unavailable ? (
              <span className="text-muted-foreground">{m.common.unavailable}</span>
            ) : (
              <span className="font-medium tabular-nums">
                {connectedNodes} / {nodes.length} {m.cockpit.summary.connected}
                {activeJobs > 0 ? ` · ${activeJobs} ${m.cockpit.summary.activeJobs}` : ""}
              </span>
            )}
          </div>
          <div
            data-testid="cockpit-summary-train"
            className="flex items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1 text-xs"
          >
            <span className="text-muted-foreground">{m.cockpit.summary.releaseTrain}:</span>
            {releaseTrain === null || releaseTrain.unavailable ? (
              <span className="text-muted-foreground">{m.common.unavailable}</span>
            ) : (
              <span className="font-medium tabular-nums">
                {activeTrains.length} {m.cockpit.summary.activeTrains} · {totalLots} {m.cockpit.summary.lotsQueued}
              </span>
            )}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={refreshAll}>
            <Icon name="RefreshCw" className="size-3.5" />
            {m.cockpit.summary.refreshAll}
          </Button>
        </div>
      </section>

      {harness ? <WavePanel locale={locale} m={m} revision={harness.overview?.activeGraphRuns} refresh={waveRefresh} /> : null}
      <HostCapacityPanel adapter={capacityAdapter} locale={locale} messages={m} />

      <div className="grid min-h-0 grid-cols-1 gap-4 @4xl:grid-cols-2">
        <div data-testid="cockpit-nodes-panel" className="min-w-0">
          <Panel
            title={m.cockpit.nodes.title}
            description={m.cockpit.nodes.description}
          >
            {nodesState.loading && nodesState.nodes === null ? (
              <div className="text-sm text-muted-foreground">{m.common.loading}</div>
            ) : nodesState.unavailable ? (
              <div data-testid="cockpit-nodes-unavailable">
                <EmptyState>{m.cockpit.nodes.unavailable}</EmptyState>
              </div>
            ) : nodes.length === 0 ? (
              <EmptyState>{m.cockpit.nodes.empty}</EmptyState>
            ) : (
              <ul className="flex min-w-0 flex-col gap-3">
                {nodes.map((node) => (
                  <NodeCard key={node.id} node={node} locale={locale} m={m} />
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <div data-testid="cockpit-release-train" className="min-w-0 space-y-2">
          {releaseTrain === null || (releaseTrain.unavailable && releaseTrain.trains === null) ? (
            <Panel title={m.releaseTrain.title}>
              <div data-testid="cockpit-release-train-unavailable">
                <EmptyState>{m.cockpit.releaseTrain.unavailable}</EmptyState>
              </div>
            </Panel>
          ) : (
            <>
              {releaseTrain.error ? (
                <div role="alert" className={cn("rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive")}>
                  {releaseTrain.error}
                </div>
              ) : null}
              <ReleaseTrainCard
                trains={releaseTrain.trains ?? []}
                busy={releaseTrain.busy}
                labels={buildReleaseTrainCardLabels(m, locale)}
                onFlush={(projectId) => void releaseTrain.flush(projectId)}
                onTogglePause={(projectId, paused) => void releaseTrain.togglePause(projectId, paused)}
                onExcludeLot={(projectId, lotId) => void releaseTrain.excludeLot(projectId, lotId)}
                onPromoteLot={(projectId, lotId) => void releaseTrain.promoteLot(projectId, lotId)}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function CockpitWithHarnessTrain(props: {
  capacityAdapter?: HostCapacityAdapter;
  nodesAdapter?: NodesAdapter;
  locale: Locale;
  m: Messages;
}) {
  const releaseTrain = useReleaseTrainStatus();
  return <CockpitContent {...props} releaseTrain={releaseTrain} />;
}

export function CockpitTab({
  capacityAdapter,
  nodesAdapter,
  releaseTrain,
  locale: localeProp,
  messages: messagesProp,
}: CockpitTabProps = {}) {
  const harness = useOptionalHarness();
  const locale: Locale = localeProp ?? harness?.locale ?? "en";
  const m: Messages = messagesProp ?? (localeProp ? getMessages(localeProp) : harness?.m ?? getMessages(locale));

  if (releaseTrain === undefined && harness !== null) {
    return (
      <CockpitWithHarnessTrain
        capacityAdapter={capacityAdapter}
        nodesAdapter={nodesAdapter}
        locale={locale}
        m={m}
      />
    );
  }

  return (
    <CockpitContent
      capacityAdapter={capacityAdapter}
      nodesAdapter={nodesAdapter}
      releaseTrain={releaseTrain ?? null}
      locale={locale}
      m={m}
    />
  );
}
