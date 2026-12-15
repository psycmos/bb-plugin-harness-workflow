import { localizeIntegrationDetail } from "../i18n/pt";
import type { IntegrationHealth } from "../adapters/index";
import { Icon } from "../../components/ui/icon";
import { AttentionInbox } from "./AttentionInbox";
import { ReleaseTrainCard } from "./ReleaseTrainCard";
import { cn } from "../../lib/utils";
import {
  Badge,
  EmptyState,
  ErrorLine,
  InfoDisclosure,
  Panel,
  buildReleaseTrainCardLabels,
  formatTime,
  pendingAttentionCount,
  severityDot,
  useAttentionSummary,
  useHarness,
  useReleaseTrainStatus,
  useT,
  type HarnessAlert,
  type Severity,
} from "./shared";

const INTEGRATION_LABEL = {
  crew: "Crew",
  "firstmate-crew": "FirstMate Crew",
  "graph-studio": "Graph Studio",
};
const MAX_GRAPH_RUNS_SHOWN = 6;
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, info: 3 };
const SOURCE_LABEL: Record<HarnessAlert["source"], { en: string; pt: string }> = {
  guard: { en: "Guard", pt: "Guarda" },
  decisor: { en: "Decisor", pt: "Decisor" },
  integration: { en: "Integration", pt: "Integração" },
  watchdog: { en: "Watchdog", pt: "Monitor de contexto" },
  compliance: { en: "Compliance", pt: "Conformidade" },
};

export function OverviewTab() {
  const { locale, m, overview } = useHarness();
  const t = useT(locale);
  const releaseTrain = useReleaseTrainStatus();
  const integrations = overview?.integrations ?? [];
  const connected = integrations.filter((item) => item.status === "connected").length;
  // `null`: the store reply has not arrived. Afterwards the integrations probe is checking, ready or unavailable.
  const integrationsState = overview === null ? null : overview.integrationsState ?? "ready";
  const integrationsReady = integrationsState === "ready";
  const integrationsPlaceholder = integrationsState === "error" ? m.common.unavailable : m.overview.checking;
  const graphRuns = overview?.activeGraphRuns ?? null;
  const telemetry = overview?.triageTelemetry;
  const guard = overview?.guardSummary;
  const watchdog = overview?.watchdogSummary;
  const alerts = [...(overview?.alerts ?? [])].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const statusLabel: Record<IntegrationHealth["status"], string> = {
    connected: m.common.connected,
    not_installed: m.common.notInstalled,
    disabled: m.common.disabled,
    unavailable: m.common.unavailable,
    optional: t("Optional", "Opcional"),
  };
  const statusTone = (status: IntegrationHealth["status"]) =>
    status === "connected" ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground";
  const attentionSummary = useAttentionSummary();
  const pending = pendingAttentionCount(attentionSummary);
  const plural = (n: number, en: [string, string], pt: [string, string]) =>
    `${n} ${t(n === 1 ? en[0] : en[1], n === 1 ? pt[0] : pt[1])}`;
  const attentionHint = pending === 0
    ? t("All clear", "Tudo limpo")
    : [
        attentionSummary.openDecisions > 0 ? plural(attentionSummary.openDecisions, ["decision", "decisions"], ["decisão", "decisões"]) : null,
        attentionSummary.openFindings > 0 ? plural(attentionSummary.openFindings, ["finding", "findings"], ["achado", "achados"]) : null,
        attentionSummary.openBlockers > 0 ? plural(attentionSummary.openBlockers, ["blocker", "blockers"], ["bloqueio", "bloqueios"]) : null,
        attentionSummary.crewPending > 0 ? `${attentionSummary.crewPending} crew` : null,
      ].filter((part) => part !== null).join(" · ");
  const kpis = [
    { label: m.overview.pendingAttention, value: pending, hint: attentionHint },
    {
      label: m.overview.connectedIntegrations,
      value: integrationsReady && integrations.length > 0 ? `${connected} / ${integrations.length}` : "–",
      hint: overview === null ? m.common.loading
        : !integrationsReady ? integrationsPlaceholder
        : overview.mode === "enhanced" ? m.overview.enhanced : m.overview.standalone,
    },
    {
      label: m.overview.availableModels,
      value: overview?.modelsCount ?? "–",
      hint: overview === null || integrationsReady ? t("Catalog and ACP", "Catálogo e ACP") : m.overview.localCatalog,
    },
    {
      label: m.overview.decisions,
      value: telemetry?.total ?? "–",
      hint: t("Suspension rate", "Taxa de suspensão") + ` ${Math.round((telemetry?.suspensionRate ?? 0) * 100)}%`,
    },
    {
      label: m.overview.errorsAndAlerts,
      value: `${guard?.blocked ?? 0} / ${guard?.warned ?? 0}`,
      hint: `${m.capacityAndGuard.guardMode}: ${overview?.guardMode === "enforce" ? m.capacityAndGuard.enforce : m.capacityAndGuard.advisory}`,
    },
  ];
  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto"
      data-testid="tab-overview"
    >
      <section aria-label={m.overview.kpis} className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-3">
        {kpis.map((kpi) => (
          <div key={kpi.label} className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs text-muted-foreground">{kpi.label}</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{kpi.value}</div>
            <div className="mt-1 text-xs text-muted-foreground">{kpi.hint}</div>
            {kpi.label === m.overview.errorsAndAlerts && watchdog && (
              <div className="mt-1 text-xs text-muted-foreground">
                <div>{m.watchdog.policies[watchdog.policy]} · {m.watchdog.alerts} {watchdog.softAlerts + watchdog.hardAlerts}</div>
                <InfoDisclosure label={m.watchdog.pendingReviews}
                  heading={<span>{m.watchdog.pendingReviews} {overview?.complianceSummary.pendingBlindReviews ?? 0}</span>}>
                  {m.parametersAndContracts.pendingBlindReviewsHelp}
                </InfoDisclosure>
              </div>
            )}
          </div>
        ))}
      </section>
      <AttentionInbox />
      {graphRuns !== null && (
        <Panel title={m.overview.parallelGraphs} description={m.overview.parallelGraphsDescription}>
          {graphRuns.length === 0 ? <EmptyState>{m.overview.parallelGraphsEmpty}</EmptyState> : (
            <ul className="space-y-2" data-testid="active-graph-runs">
              {graphRuns.slice(0, MAX_GRAPH_RUNS_SHOWN).map((run) => (
                <li key={run.runId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <div className="font-mono text-sm">{run.runId}</div>
                    <div className="text-xs text-muted-foreground">
                      {run.graphId}
                      {run.startedAt === null ? null : <> · <time dateTime={run.startedAt} title={run.startedAt}>{formatTime(run.startedAt, locale)}</time></>}
                    </div>
                  </div>
                  <Badge tone={run.status === "waiting-human" ? "medium" : "info"}>{m.overview.graphRunStatus[run.status]}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}
      {releaseTrain.trains !== null && (
        <div className="space-y-2" data-testid="release-train-overview">
          {releaseTrain.error ? <ErrorLine message={releaseTrain.error} /> : null}
          <ReleaseTrainCard
            trains={releaseTrain.trains}
            busy={releaseTrain.busy}
            labels={buildReleaseTrainCardLabels(m, locale)}
            onFlush={(projectId) => void releaseTrain.flush(projectId)}
            onTogglePause={(projectId, paused) => void releaseTrain.togglePause(projectId, paused)}
            onExcludeLot={(projectId, lotId) => void releaseTrain.excludeLot(projectId, lotId)}
            onPromoteLot={(projectId, lotId) => void releaseTrain.promoteLot(projectId, lotId)}
          />
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 @4xl:grid-cols-2">
        <Panel
          title={m.overview.errorsAndAlerts}
          description={t("Recent alerts from the Guard, Decisor, Watchdog, Auditor and integrations.", "Alertas recentes da guarda, do decisor, do monitor, do auditor e das integrações.")}
        >
          {overview !== null && alerts.length === 0 ? (
            <EmptyState>{t("No alerts. Everything is running normally.", "Sem alertas. Tudo a correr normalmente.")}</EmptyState>
          ) : (
            <ul className="space-y-2">
              {alerts.map((alert) => (
                <li key={alert.id} className="flex items-start gap-3 rounded-md border border-border p-3">
                  <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", severityDot(alert.severity))} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={alert.severity}>{m.common.severity[alert.severity]}</Badge>
                      <Badge>{locale === "pt" ? SOURCE_LABEL[alert.source].pt : SOURCE_LABEL[alert.source].en}</Badge>
                      <time className="text-xs text-muted-foreground" dateTime={alert.timestamp} title={alert.timestamp}>{formatTime(alert.timestamp, locale)}</time>
                    </div>
                    <div className="mt-1 min-w-0 break-words [overflow-wrap:anywhere] text-sm font-medium">{alert.title}</div>
                    <div className="min-w-0 break-words [overflow-wrap:anywhere] whitespace-pre-line text-xs text-muted-foreground">{alert.detail}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel
          title={m.overview.optionalIntegrations}
          description={t(
            "Zero forks are needed: everything below is optional and the plugin runs fully in standalone mode.",
            "Não é preciso nenhum fork: tudo abaixo é opcional e o plugin funciona por inteiro em modo autónomo.",
          )}
        >
          <ul className="space-y-3">
            {overview?.integrations.map((item) => {
              const { id } = item;
              const isPool = id === "account-pool-balanced";
              const label = isPool ? m.overview.poolIntegrationTitle : INTEGRATION_LABEL[id] ?? id;
              return (
                <li key={id} className="rounded-md border border-border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-words [overflow-wrap:anywhere] text-sm font-medium">{label}</span>
                    <span className={cn("rounded-md px-2 py-0.5 text-xs font-medium", statusTone(item.status))}>
                      {statusLabel[item.status]}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="min-w-0 break-words [overflow-wrap:anywhere] font-mono">{item.detectedPluginId ?? id}</span>
                    {item.version === null ? (
                      <span>{t("Version unknown", "Versão desconhecida")}</span>
                    ) : (
                      <span>{t("Version", "Versão")} {item.version}</span>
                    )}
                  </div>
                  {item.detail === "" ? null : <div className="mt-1 min-w-0 break-words [overflow-wrap:anywhere] text-xs text-muted-foreground">{localizeIntegrationDetail(item.detail, locale)}</div>}
                  {isPool && (
                    <p className="mt-1 text-xs text-muted-foreground">{m.overview.poolIntegrationSupport}</p>
                  )}
                </li>
              );
            })}
            {overview === null ? <li className="text-sm text-muted-foreground">{m.common.loading}</li> : null}
            {overview !== null && !integrationsReady
              ? <li className="text-sm text-muted-foreground" data-testid="integrations-placeholder">{integrationsPlaceholder}</li>
              : null}
          </ul>
          <div className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
            <Icon name="Info" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {t(
                "Detected automatically when installed. Without them, capacity uses the standalone snapshot.",
                "Detectadas automaticamente quando instaladas. Sem elas, a capacidade usa o instantâneo autónomo.",
              )}
            </span>
          </div>
        </Panel>
      </div>
    </div>
  );
}
