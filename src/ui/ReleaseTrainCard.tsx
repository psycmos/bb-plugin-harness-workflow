import { Button } from "../../components/ui/button";
import { Badge, EmptyState, Panel, type Severity } from "./shared";

export type TrainMode = "off" | "propose" | "auto";
export type TrainState = "idle" | "collecting" | "verifying" | "bisecting" | "paused" | "guard-blocked";
export type LotRisk = "tests-only" | "code-only" | "migration" | "t3-critical" | "urgent";

export interface TrainLotSource {
  kind: "github-pr";
  prNumber: number;
  prUrl: string;
  prAuthor: string | null;
  headRefName: string;
}

export interface TrainLot {
  id: string;
  taskKey: string;
  headSha: string;
  risk: LotRisk;
  ageMinutes: number;
  mergeTreeOk: boolean | null;
  source?: TrainLotSource;
}
export interface TrainGuard {
  id: string;
  label: string;
  ok: boolean;
  status?: "pending" | "ok" | "failed";
  detail?: string | null;
  lastRunAtMs?: number | null;
}
export interface TrainView {
  projectId: string;
  projectName: string;
  mode: TrainMode;
  state: TrainState;
  collected: number;
  maxLots: number;
  paused: boolean;
  guards: readonly TrainGuard[];
  localTruthMinutes: number | null;
  guardWarning?: string | null;
  statusSummary?: string;
  lastRejection?: {
    lotId: string;
    taskKey: string;
    prNumber: number | null;
    reason: string;
    atMs: number;
  } | null;
  lastNoticeError?: string | null;
  lots: readonly TrainLot[];
}

export interface ReleaseTrainCardLabels {
  title: string;
  empty: string;
  mode: Record<TrainMode, string>;
  state: Record<TrainState, string>;
  risk: Record<LotRisk, string>;
  collecting: (n: number, max: number) => string;
  localOnly: (minutes: number) => string;
  flush: string;
  pause: string;
  resume: string;
  urgent: string;
  exclude: string;
  mergeOk: string;
  mergeFail: string;
  minutes: (n: number) => string;
  prSourceBadge?: (prNumber: number) => string;
}

export const DEFAULT_RELEASE_TRAIN_CARD_LABELS: ReleaseTrainCardLabels = {
  title: "Release train",
  empty: "No project has a release train configured.",
  mode: { off: "OFF", propose: "Propose", auto: "Auto" },
  state: {
    idle: "Idle",
    collecting: "Collecting",
    verifying: "Verifying",
    bisecting: "Bisecting",
    paused: "Paused",
    "guard-blocked": "Blocked by guard",
  },
  risk: {
    "tests-only": "tests only",
    "code-only": "code",
    migration: "migration",
    "t3-critical": "critical",
    urgent: "urgent",
  },
  collecting: (n, max) => `Collecting ${n}/${max}`,
  localOnly: (minutes) => `LOCAL ONLY for ${minutes} min`,
  flush: "Dispatch now",
  pause: "Hold",
  resume: "Resume",
  urgent: "Urgent",
  exclude: "Exclude",
  mergeOk: "merge-tree ok",
  mergeFail: "merge-tree conflict",
  minutes: (n) => `${n} min`,
  prSourceBadge: (n) => `PR #${n}`,
};

const riskTone: Record<LotRisk, Severity> = {
  "tests-only": "info",
  "code-only": "info",
  migration: "medium",
  "t3-critical": "high",
  urgent: "critical",
};

export interface ReleaseTrainCardProps {
  trains: readonly TrainView[];
  busy?: boolean;
  labels?: ReleaseTrainCardLabels;
  onFlush: (projectId: string) => void;
  onTogglePause: (projectId: string, paused: boolean) => void;
  onExcludeLot: (projectId: string, lotId: string) => void;
  onPromoteLot: (projectId: string, lotId: string) => void;
}

export function ReleaseTrainCard({
  trains,
  busy = false,
  labels = DEFAULT_RELEASE_TRAIN_CARD_LABELS,
  onFlush,
  onTogglePause,
  onExcludeLot,
  onPromoteLot,
}: ReleaseTrainCardProps) {
  const active = trains.filter((train) => train.mode !== "off");
  return (
    <Panel title={labels.title}>
      {active.length === 0 ? (
        <EmptyState>{labels.empty}</EmptyState>
      ) : (
        <ul className="flex min-w-0 flex-col gap-3">
          {active.map((train) => {
            const stateText =
              train.state === "collecting" ? labels.collecting(train.collected, train.maxLots) : labels.state[train.state];
            return (
              <li key={train.projectId} data-testid={`train-${train.projectId}`} className="min-w-0 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-words text-sm font-medium">{train.projectName}</span>
                  <Badge>{labels.mode[train.mode]}</Badge>
                  <Badge tone={train.state === "guard-blocked" ? "high" : "medium"}>{stateText}</Badge>
                  {train.guards.length === 0 ? null : (
                    <span className="flex items-center gap-1" role="list">
                      {train.guards.map((guard) => {
                        const guardState = guard.status ?? (guard.ok ? "ok" : "failed");
                        const tone = guardState === "ok" ? "info" : guardState === "pending" ? "medium" : "high";
                        const stateLabel = guardState === "pending" ? "por correr" : guardState === "ok" ? "ok" : "fail";
                        return (
                          <Badge key={guard.id} tone={tone} className="gap-1">
                            <span role="listitem" aria-label={`${guard.label}: ${stateLabel}`}>
                              {guardState === "ok" ? "●" : "○"} {guard.label}
                            </span>
                          </Badge>
                        );
                      })}
                    </span>
                  )}
                </div>
                {train.localTruthMinutes === null ? null : (
                  <div role="alert" className="mt-2 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">
                    {labels.localOnly(train.localTruthMinutes)}
                  </div>
                )}
                {!train.statusSummary ? null : (
                  <div className="mt-2 rounded-md bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
                    {train.statusSummary}
                  </div>
                )}
                {!train.guardWarning ? null : (
                  <div role="status" className="mt-2 rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-300">
                    {train.guardWarning}
                  </div>
                )}
                {!train.lastRejection || (train.statusSummary && train.statusSummary.includes(train.lastRejection.reason)) ? null : (
                  <div role="alert" className="mt-2 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">
                    {train.lastRejection.reason}
                  </div>
                )}
                {!train.lastNoticeError ? null : (
                  <div role="status" className="mt-2 rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-300">
                    Aviso: {train.lastNoticeError}
                  </div>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button type="button" size="sm" disabled={busy} aria-label={`${labels.flush} — ${train.projectName}`} onClick={() => onFlush(train.projectId)}>
                    ▶ {labels.flush}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    aria-pressed={train.paused}
                    aria-label={`${train.paused ? labels.resume : labels.pause} — ${train.projectName}`}
                    onClick={() => onTogglePause(train.projectId, !train.paused)}
                  >
                    ⏸ {train.paused ? labels.resume : labels.pause}
                  </Button>
                </div>
                {train.lots.length === 0 ? null : (
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {train.lots.map((lot) => (
                      <li key={lot.id} className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium">{lot.taskKey}</span>
                        {lot.source?.kind === "github-pr" ? (
                          <Badge tone="info">
                            {labels.prSourceBadge ? labels.prSourceBadge(lot.source.prNumber) : `PR #${lot.source.prNumber}`}
                          </Badge>
                        ) : null}
                        <code className="text-muted-foreground">{lot.headSha.slice(0, 7)}</code>
                        <Badge tone={riskTone[lot.risk]}>{labels.risk[lot.risk]}</Badge>
                        <span className="text-muted-foreground">{labels.minutes(lot.ageMinutes)}</span>
                        {lot.mergeTreeOk === null ? null : (
                          <span className={lot.mergeTreeOk ? "text-muted-foreground" : "text-destructive"}>
                            {lot.mergeTreeOk ? `✓ ${labels.mergeOk}` : `✕ ${labels.mergeFail}`}
                          </span>
                        )}
                        <span className="ml-auto flex gap-1">
                          <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={`${labels.urgent} ${lot.taskKey}`} onClick={() => onPromoteLot(train.projectId, lot.id)}>
                            ↑ {labels.urgent}
                          </Button>
                          <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={`${labels.exclude} ${lot.taskKey}`} onClick={() => onExcludeLot(train.projectId, lot.id)}>
                            ✕ {labels.exclude}
                          </Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
