import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import {
  CAPACITY_GIB_BYTES,
  CAPACITY_LIMIT_BOUNDS,
  CAPACITY_PRESETS,
} from "../engine/capacity-policy";
import { getMessages, type Locale, type Messages } from "../i18n/index";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import {
  Badge,
  Panel,
  formatTime,
  inputClass,
  useHostCapacity,
  useOptionalHarness,
  type CapacityPolicyPatch,
  type CapacityPolicyView,
  type CapacityProfileId,
  type CapacitySignalQuality,
  type CapacityStatusResponse,
  type HostCapacityAdapter,
  type Severity,
} from "./shared";

const PROFILE_ORDER: readonly CapacityProfileId[] = ["eco", "balanced", "turbo", "custom"];

interface CapacityDraft {
  profile: CapacityProfileId;
  targetPct: string;
  ramFloorPct: string;
  ramFloorGib: string;
  diskFloorPct: string;
  diskFloorGib: string;
  pidMaxPct: string;
  maxRuns: string;
  maxWorkers: string;
  slotsPerReadyAccount: string;
  gapPct: string;
  recoverSamples: string;
  pumpEnabled: boolean;
  autoPlanEnabled: boolean;
}

function draftFromPolicy(policy: CapacityPolicyView): CapacityDraft {
  return {
    profile: policy.profile,
    targetPct: String(policy.targetPct),
    ramFloorPct: String(policy.ramFloor.pct),
    ramFloorGib: String(policy.ramFloor.gib),
    diskFloorPct: String(policy.diskFloor.pct),
    diskFloorGib: String(policy.diskFloor.gib),
    pidMaxPct: String(policy.pidMaxPct),
    maxRuns: String(policy.maxRuns),
    maxWorkers: String(policy.maxWorkers),
    slotsPerReadyAccount: String(policy.slotsPerReadyAccount),
    gapPct: String(policy.hysteresis.gapPct),
    recoverSamples: String(policy.hysteresis.recoverSamples),
    pumpEnabled: policy.pumpEnabled,
    autoPlanEnabled: policy.autoPlanEnabled,
  };
}

function parseNum(raw: string): number {
  if (raw.trim() === "") return Number.NaN;
  return Number(raw);
}

function isIntInRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validateDraft(draft: CapacityDraft): {
  invalidFields: Set<keyof CapacityDraft>;
  recoveryImpossible: boolean;
  patch: CapacityPolicyPatch | null;
} {
  const invalidFields = new Set<keyof CapacityDraft>();
  const targetPct = parseNum(draft.targetPct);
  const ramFloorPct = parseNum(draft.ramFloorPct);
  const ramFloorGib = parseNum(draft.ramFloorGib);
  const diskFloorPct = parseNum(draft.diskFloorPct);
  const diskFloorGib = parseNum(draft.diskFloorGib);
  const pidMaxPct = parseNum(draft.pidMaxPct);
  const maxRuns = parseNum(draft.maxRuns);
  const maxWorkers = parseNum(draft.maxWorkers);
  const slotsPerReadyAccount = parseNum(draft.slotsPerReadyAccount);
  const gapPct = parseNum(draft.gapPct);
  const recoverSamples = parseNum(draft.recoverSamples);

  if (!isIntInRange(targetPct, 10, 95)) invalidFields.add("targetPct");
  if (!isIntInRange(ramFloorPct, 5, 90)) invalidFields.add("ramFloorPct");
  if (!Number.isFinite(ramFloorGib) || ramFloorGib < 0) invalidFields.add("ramFloorGib");
  if (!isIntInRange(diskFloorPct, 5, 90)) invalidFields.add("diskFloorPct");
  if (!Number.isFinite(diskFloorGib) || diskFloorGib < 0) invalidFields.add("diskFloorGib");
  if (!isIntInRange(pidMaxPct, 10, 95)) invalidFields.add("pidMaxPct");
  if (!isIntInRange(maxRuns, CAPACITY_LIMIT_BOUNDS.maxRuns.min, CAPACITY_LIMIT_BOUNDS.maxRuns.max)) invalidFields.add("maxRuns");
  if (!isIntInRange(maxWorkers, CAPACITY_LIMIT_BOUNDS.maxWorkers.min, CAPACITY_LIMIT_BOUNDS.maxWorkers.max)) invalidFields.add("maxWorkers");
  if (
    !isIntInRange(
      slotsPerReadyAccount,
      CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.min,
      CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.max,
    )
  ) {
    invalidFields.add("slotsPerReadyAccount");
  }
  if (!isIntInRange(gapPct, 1, 25)) invalidFields.add("gapPct");
  if (!isIntInRange(recoverSamples, 1, 10)) invalidFields.add("recoverSamples");

  let recoveryImpossible = false;
  if (invalidFields.size === 0) {
    if (
      targetPct - gapPct <= 0
      || pidMaxPct - gapPct <= 0
      || ramFloorPct + gapPct >= 100
      || diskFloorPct + gapPct >= 100
    ) {
      recoveryImpossible = true;
      invalidFields.add("gapPct");
    }
  }

  if (invalidFields.size > 0) {
    return { invalidFields, recoveryImpossible, patch: null };
  }

  return {
    invalidFields,
    recoveryImpossible: false,
    patch: {
      profile: draft.profile,
      targetPct,
      ramFloor: { pct: ramFloorPct, gib: ramFloorGib },
      diskFloor: { pct: diskFloorPct, gib: diskFloorGib },
      pidMaxPct,
      maxRuns,
      maxWorkers,
      slotsPerReadyAccount,
      hysteresis: { gapPct, recoverSamples },
      pumpEnabled: draft.pumpEnabled,
      autoPlanEnabled: draft.autoPlanEnabled,
    },
  };
}

function isDraftDirty(draft: CapacityDraft, policy: CapacityPolicyView): boolean {
  const base = draftFromPolicy(policy);
  return (Object.keys(base) as Array<keyof CapacityDraft>).some((key) => draft[key] !== base[key]);
}

function overallQuality(sample: CapacityStatusResponse["sample"]): CapacitySignalQuality {
  if (!sample) return "unknown";
  return typeof sample.quality === "string" ? sample.quality : sample.quality.overall;
}

function sourceQuality(
  sample: CapacityStatusResponse["sample"],
  source: "cpu" | "ram" | "disk" | "pids" | "bb" | "pools",
  direct?: CapacitySignalQuality,
): CapacitySignalQuality {
  if (direct) return direct;
  if (!sample) return "unknown";
  if (typeof sample.quality === "object" && sample.quality[source]) {
    return sample.quality[source]!;
  }
  return typeof sample.quality === "string" ? sample.quality : sample.quality.overall;
}

function qualityTone(quality: CapacitySignalQuality): Severity {
  if (quality === "ok") return "medium";
  if (quality === "unknown") return "high";
  return "info";
}

function formatGib(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "–";
  return `${(bytes / CAPACITY_GIB_BYTES).toFixed(1)} GiB`;
}

const CAPACITY_REASONS: Readonly<Record<string, readonly [en: string, pt: string]>> = {
  ok: ["Capacity available", "Capacidade disponível"],
  cpu_pressure: ["Waiting for CPU load to fall", "À espera de baixar a carga do processador"],
  ram_pressure: ["Waiting for available RAM to recover", "À espera de recuperar memória RAM disponível"],
  disk_pressure: ["Waiting for free disk space to recover", "À espera de recuperar espaço livre em disco"],
  pids_pressure: ["Waiting for process slots to become free", "À espera de libertar lugares para processos"],
  hysteresis_recovering: ["Waiting for sustained resource recovery", "À espera de recuperação sustentada dos recursos"],
  cpu_unknown: ["Waiting for a CPU reading", "À espera de uma leitura do processador"],
  ram_unknown: ["Waiting for a RAM reading", "À espera de uma leitura da memória RAM"],
  disk_unknown: ["Waiting for a disk reading", "À espera de uma leitura do disco"],
  pids_unknown: ["Waiting for process counts", "À espera da contagem de processos"],
  bb_unknown: ["Waiting for a BB capacity reading", "À espera de uma leitura da capacidade BB"],
  bb_limit: ["Waiting for a BB slot", "À espera de lugar no BB"],
  invalid_sample: ["Waiting for a valid capacity reading", "À espera de uma leitura válida da capacidade"],
  ram_floor_unrecoverable: ["Available RAM is below the minimum with no automatic recovery", "Memória RAM disponível abaixo do mínimo, sem recuperação automática"],
  disk_floor_unrecoverable: ["Free disk space is below the minimum with no automatic recovery", "Espaço livre em disco abaixo do mínimo, sem recuperação automática"],
  mode_paused: ["Waiting for the capacity policy to resume", "À espera de retoma da política de capacidade"],
  mode_draining: ["Waiting for active work to drain", "À espera de terminar o trabalho em curso"],
  granted: ["Capacity granted", "Capacidade atribuída"],
  partial_grant: ["Capacity granted to part of the queue", "Capacidade atribuída a parte da fila"],
  review_priority: ["Slots held for reviews", "Lugares reservados para revisão"],
  review_priority_reserved: ["Slots held for reviews", "Lugares reservados para revisão"],
  pool_capacity_exhausted: ["All slots in the provider pool are in use", "Todos os lugares do fornecedor estão ocupados"],
  pool_no_ready_accounts: ["Waiting for a provider account to become ready", "À espera de uma conta disponível no fornecedor"],
  quota_blocked: ["Waiting for provider quota to recover", "À espera de recuperar quota no fornecedor"],
  quota_t3_reserved: ["Waiting for provider quota to leave the T3 reserve", "À espera de que a quota do fornecedor saia da reserva T3"],
  bb_global_exhausted: ["All global BB slots are in use", "Todos os lugares globais do BB estão ocupados"],
  bb_host_exhausted: ["All BB slots on this host are in use", "Todos os lugares BB deste servidor estão ocupados"],
  max_workers_reached: ["The worker limit has been reached", "Foi atingido o limite de executores"],
  max_runs_reached: ["The concurrent run limit has been reached", "Foi atingido o limite de execuções simultâneas"],
  pesado_limit_reached: ["Waiting for a slot in pesado", "À espera de lugar no pesado"],
  path_conflict: ["Waiting for another unit editing the same paths", "À espera de outra unidade que edita os mesmos caminhos"],
  no_structural_route: ["No eligible route in the current cascade", "A cascata actual não tem rota elegível"],
  dual_review_pair_unavailable: ["Waiting for two eligible reviewers from different labs", "À espera de dois revisores elegíveis de laboratórios diferentes"],
  policy_paused: ["Waiting for the capacity policy to resume", "À espera de retoma da política de capacidade"],
  policy_draining: ["Waiting for active work to drain", "À espera de terminar o trabalho em curso"],
  draining: ["Waiting for active work to drain", "À espera de terminar o trabalho em curso"],
  capacity_unknown: ["Waiting for a reliable capacity reading", "À espera de uma leitura fiável da capacidade"],
  stale_sample: ["Waiting for a fresh capacity reading", "À espera de uma leitura recente da capacidade"],
  host_pressure: ["Waiting for host resources to recover", "À espera de recuperar recursos no servidor"],
  ram_floor: ["Waiting for available RAM to recover", "À espera de recuperar memória RAM disponível"],
  no_units: ["No units to schedule", "Sem unidades para agendar"],
};

function capacityReason(reason: string, locale: Locale): string {
  return Object.hasOwn(CAPACITY_REASONS, reason) ? CAPACITY_REASONS[reason][locale === "pt" ? 1 : 0] : reason;
}

function heldReasonEntries(status: CapacityStatusResponse, unknownLabel: string): Array<[string, number]> {
  const byReason = status.queue.heldByReason;
  if (byReason && Object.keys(byReason).length > 0) {
    return Object.entries(byReason).filter(([, count]) => count > 0);
  }
  const heldItems = status.queue.items?.held;
  if (heldItems && heldItems.length > 0) {
    const counts = new Map<string, number>();
    for (const item of heldItems) {
      const reason = item.reason?.trim() || unknownLabel;
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    return [...counts.entries()];
  }
  if (status.queue.held > 0) {
    return [[status.decision?.reason?.trim() || unknownLabel, status.queue.held]];
  }
  return [];
}

export interface HostCapacityPanelProps {
  adapter?: HostCapacityAdapter;
  locale?: Locale;
  messages?: Messages;
}

export function HostCapacityPanel({ adapter, locale: localeProp, messages: messagesProp }: HostCapacityPanelProps = {}) {
  const harness = useOptionalHarness();
  const locale: Locale = localeProp ?? harness?.locale ?? "en";
  const m: Messages = messagesProp ?? (localeProp ? getMessages(localeProp) : harness?.m ?? getMessages(locale));
  const labels = m.hostCapacity;
  const titleId = useId();
  const profileGroupId = useId();

  const { status, loading, unavailable, busy, error, revisionConflict, refresh, update, control } = useHostCapacity(adapter);
  const [draft, setDraft] = useState<CapacityDraft | null>(null);
  const [drainTarget, setDrainTarget] = useState("0");

  useEffect(() => {
    if (status) {
      setDraft(draftFromPolicy(status.policy));
    } else {
      setDraft(null);
    }
  }, [status]);

  const effectiveDraft = draft ?? (status ? draftFromPolicy(status.policy) : null);

  const validation = useMemo(
    () => (effectiveDraft ? validateDraft(effectiveDraft) : { invalidFields: new Set<keyof CapacityDraft>(), recoveryImpossible: false, patch: null }),
    [effectiveDraft],
  );
  const dirty = Boolean(status && effectiveDraft && isDraftDirty(effectiveDraft, status.policy));
  const drainTargetNum = parseNum(drainTarget);
  const drainTargetValid = isIntInRange(drainTargetNum, 0, CAPACITY_LIMIT_BOUNDS.maxWorkers.max);

  const selectProfile = (profile: CapacityProfileId) => {
    setDraft((prev) => {
      const base = prev ?? (status ? draftFromPolicy(status.policy) : null);
      if (!base) return base;
      if (profile === "custom") return { ...base, profile: "custom" };
      const preset = CAPACITY_PRESETS[profile];
      return {
        ...base,
        profile,
        targetPct: String(preset.targetPct),
        ramFloorPct: String(preset.ramFloor.pct),
        ramFloorGib: String(preset.ramFloor.gib),
        diskFloorPct: String(preset.diskFloor.pct),
        diskFloorGib: String(preset.diskFloor.gib),
        pidMaxPct: String(preset.pidMaxPct),
      };
    });
  };

  const editThreshold = (field: "targetPct" | "ramFloorPct" | "ramFloorGib" | "diskFloorPct" | "diskFloorGib" | "pidMaxPct", value: string) => {
    setDraft((prev) => {
      const base = prev ?? (status ? draftFromPolicy(status.policy) : null);
      return base ? { ...base, profile: "custom", [field]: value } : base;
    });
  };

  const editField = <K extends keyof CapacityDraft>(field: K, value: CapacityDraft[K]) => {
    setDraft((prev) => {
      const base = prev ?? (status ? draftFromPolicy(status.policy) : null);
      return base ? { ...base, [field]: value } : base;
    });
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!status || !effectiveDraft || !dirty || busy || !validation.patch) return;
    await update({
      hostId: status.hostId,
      expectedRevision: status.revision,
      patch: validation.patch,
    });
  };

  const handleControl = async (action: "pause" | "resume" | "drain") => {
    if (!status || busy) return;
    if (action === "drain" && !drainTargetValid) return;
    await control({
      hostId: status.hostId,
      expectedRevision: status.revision,
      action,
      ...(action === "drain" ? { targetCount: drainTargetNum } : {}),
    });
  };

  const errorBannerText = revisionConflict
    ? labels.revisionConflict
    : error === "saveError"
      ? labels.saveError
      : error === "controlError"
        ? labels.controlError
        : error;

  const sample = status?.sample ?? null;
  const quality = overallQuality(sample);
  const heldReasons = status ? heldReasonEntries(status, labels.unknownReason) : [];
  const drainInfo = status?.drain ?? (status?.policy.mode === "draining"
    ? {
        activeCount: null,
        targetCount: null,
        complete: false,
      }
    : null);

  return (
    <section aria-labelledby={titleId} data-testid="host-capacity-panel" className="min-w-0 @container">
      <Panel
        title={<span id={titleId}>{labels.title}</span>}
        description={labels.description}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {status ? (
              <>
                <Badge className="font-mono">{status.hostId}</Badge>
                <Badge className="font-mono">r{status.revision}</Badge>
                <Badge tone={qualityTone(quality)}>
                  {labels.qualityLabel}: {labels.quality[quality]}
                </Badge>
                <Badge tone={status.policy.mode === "ready" ? "medium" : status.policy.mode === "paused" ? "info" : "high"}>
                  {labels.modes[status.policy.mode]}
                </Badge>
              </>
            ) : null}
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={refresh}>
              {labels.reload}
            </Button>
          </div>
        }
      >
        {loading && !status && !unavailable ? (
          <p role="status" className="text-sm text-muted-foreground">{m.common.loading}</p>
        ) : null}

        {unavailable || !status || !effectiveDraft ? (
          !loading || unavailable ? (
            <div role="status" className="rounded-md border border-dashed border-border px-4 py-4 text-sm text-muted-foreground">
              {labels.unavailable}
            </div>
          ) : null
        ) : (
          <div className="space-y-4">
            {errorBannerText ? (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {errorBannerText}
              </p>
            ) : null}

            {/* Telemetry & Queue */}
            <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{labels.telemetryTitle}</h3>
                  <span className="text-xs text-muted-foreground">
                    {labels.observedAt}:{" "}
                    {sample?.observedAtMs ? formatTime(new Date(sample.observedAtMs).toISOString(), locale) : "–"}
                  </span>
                </div>
                <dl className="grid grid-cols-1 gap-2 text-xs @sm:grid-cols-2">
                  <div className="rounded border border-border/60 p-2">
                    <dt className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span>{labels.cpuLoad}</span>
                      <Badge tone={qualityTone(sourceQuality(sample, "cpu", sample?.cpu.quality))}>
                        {labels.quality[sourceQuality(sample, "cpu", sample?.cpu.quality)]}
                      </Badge>
                    </dt>
                    <dd className="mt-1 font-mono text-sm">
                      {sample?.cpu.load1 !== null && sample?.cpu.load1 !== undefined && sample.cpu.cores !== null
                        ? `${sample.cpu.load1.toFixed(2)} / ${sample.cpu.cores}${sample.cpu.ratio !== null ? ` (${sample.cpu.ratio.toFixed(2)})` : ""}`
                        : "–"}
                    </dd>
                  </div>

                  <div className="rounded border border-border/60 p-2">
                    <dt className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span>{labels.ram}</span>
                      <Badge tone={qualityTone(sourceQuality(sample, "ram", sample?.ram.quality))}>
                        {labels.quality[sourceQuality(sample, "ram", sample?.ram.quality)]}
                      </Badge>
                    </dt>
                    <dd className="mt-1 font-mono text-sm">
                      {formatGib(sample?.ram.available ?? null)} / {formatGib(sample?.ram.total ?? null)}
                    </dd>
                  </div>

                  <div className="rounded border border-border/60 p-2">
                    <dt className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span>{labels.pids}</span>
                      <Badge tone={qualityTone(sourceQuality(sample, "pids", sample?.pids.quality))}>
                        {labels.quality[sourceQuality(sample, "pids", sample?.pids.quality)]}
                      </Badge>
                    </dt>
                    <dd className="mt-1 font-mono text-sm">
                      {sample?.pids.current !== null && sample?.pids.current !== undefined ? sample.pids.current : "–"}
                      {" / "}
                      {sample?.pids.max !== null && sample?.pids.max !== undefined ? sample.pids.max : "–"}
                    </dd>
                  </div>

                  <div className="rounded border border-border/60 p-2">
                    <dt className="flex items-center justify-between gap-1 text-muted-foreground">
                      <span>{labels.bbSlots}</span>
                      <Badge tone={qualityTone(sourceQuality(sample, "bb", sample?.bb.quality))}>
                        {labels.quality[sourceQuality(sample, "bb", sample?.bb.quality)]}
                      </Badge>
                    </dt>
                    <dd className="mt-1 font-mono text-sm">
                      {sample?.bb.globalUsed ?? "–"}/{sample?.bb.globalLimit ?? "–"} · {sample?.bb.hostUsed ?? "–"}/{sample?.bb.hostLimit ?? "–"}
                    </dd>
                  </div>
                </dl>

                <div className="space-y-1 pt-1">
                  <div className="text-xs font-medium text-muted-foreground">{labels.disks}</div>
                  {sample && sample.volumes.length > 0 ? (
                    <ul className="space-y-1 text-xs">
                      {sample.volumes.map((volume) => {
                        const volQuality = sourceQuality(sample, "disk", volume.quality);
                        return (
                          <li key={volume.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 px-2 py-1">
                            <span className="font-mono">{volume.id}</span>
                            <span className="flex items-center gap-2 font-mono">
                              <span>{formatGib(volume.free)} / {formatGib(volume.total)}</span>
                              <Badge tone={qualityTone(volQuality)}>{labels.quality[volQuality]}</Badge>
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-foreground">{labels.noDisks}</p>
                  )}
                </div>

                <div className="space-y-1 pt-1">
                  <div className="text-xs font-medium text-muted-foreground">{labels.poolPhases}</div>
                  {sample && sample.pools.length > 0 ? (
                    <ul className="space-y-1 text-xs">
                      {sample.pools.map((pool) => {
                        const capEntry = status.limits.poolCaps[pool.poolKey];
                        const workerCap = pool.workerCap ?? (typeof capEntry === "object" ? capEntry.worker : capEntry) ?? "–";
                        const reviewCap = pool.reviewCap ?? (typeof capEntry === "object" ? capEntry.review : undefined) ?? "–";
                        const contCap = pool.continuationCap ?? (typeof capEntry === "object" ? capEntry.continuation : undefined) ?? "–";
                        return (
                          <li key={pool.poolKey} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 px-2 py-1">
                            <span className="font-mono font-medium">{pool.poolKey}</span>
                            <span className="font-mono text-muted-foreground">
                              {pool.usedPercent === null ? "–" : `${Math.round(pool.usedPercent)}%`} · {pool.readyAccounts} ready
                            </span>
                            <span className="font-mono">
                              {labels.phaseWorker}: {workerCap} · {labels.phaseReview}: {reviewCap} · {labels.phaseContinuation}: {contCap}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-foreground">{labels.noPools}</p>
                  )}
                </div>
              </div>

              {/* Queue, Decision & Maintenance */}
              <div className="flex flex-col justify-between gap-3 rounded-md border border-border p-3">
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{labels.queueTitle}</h3>
                  <div className="grid grid-cols-3 gap-2 text-center text-xs">
                    <div className="rounded border border-border/60 p-2">
                      <div className="text-muted-foreground">{labels.queueReady}</div>
                      <div className="font-mono text-base font-semibold">{status.queue.ready}</div>
                    </div>
                    <div className="rounded border border-border/60 p-2">
                      <div className="text-muted-foreground">{labels.queueRunning}</div>
                      <div className="font-mono text-base font-semibold">{status.queue.running}</div>
                    </div>
                    <div className="rounded border border-border/60 p-2">
                      <div className="text-muted-foreground">{labels.queueHeld}</div>
                      <div className="font-mono text-base font-semibold">{status.queue.held}</div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">{labels.heldReasonsTitle}</div>
                    {heldReasons.length > 0 ? (
                      <ul className="space-y-1 text-xs" data-testid="held-reasons-list">
                        {heldReasons.map(([reason, count]) => (
                          <li key={reason} className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1">
                            <span title={reason}>{capacityReason(reason, locale)}</span>
                            <Badge>{count}</Badge>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-xs text-muted-foreground">{labels.noHeld}</p>
                    )}
                  </div>

                  {status.decision ? (
                    <div className="flex flex-wrap gap-x-3 gap-y-1 rounded bg-muted/30 px-2 py-1.5 text-xs text-muted-foreground">
                      <span>{labels.decisionEpoch}: <strong className="font-mono text-foreground">{status.decision.epoch}</strong></span>
                      <span>{labels.decisionReason}: <strong className="font-mono text-foreground">{status.decision.reason ? capacityReason(status.decision.reason, locale) : "–"}</strong></span>
                      {status.decision.expiresAtMs ? (
                        <span>{labels.decisionExpires}: <strong className="font-mono text-foreground">{formatTime(new Date(status.decision.expiresAtMs).toISOString(), locale)}</strong></span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Maintenance Controls */}
                <div className="space-y-2 border-t border-border pt-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{labels.maintenanceTitle}</h3>
                  <div className="flex flex-wrap items-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy || status.policy.mode === "paused"}
                      onClick={() => void handleControl("pause")}
                    >
                      {labels.pauseIngestion}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy || status.policy.mode === "ready"}
                      onClick={() => void handleControl("resume")}
                    >
                      {labels.resume}
                    </Button>
                    <label className="flex flex-col gap-1 text-xs font-medium">
                      <span>{labels.drainTarget}</span>
                      <input
                        type="number"
                        min={0}
                        max={CAPACITY_LIMIT_BOUNDS.maxWorkers.max}
                        step={1}
                        disabled={busy}
                        aria-invalid={!drainTargetValid || undefined}
                        className={cn(inputClass, "w-20")}
                        value={drainTarget}
                        onChange={(event) => setDrainTarget(event.target.value)}
                      />
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busy || !drainTargetValid}
                      onClick={() => void handleControl("drain")}
                    >
                      {labels.drainTo}
                    </Button>
                  </div>
                  {drainInfo ? (
                    <p
                      role="status"
                      data-testid="drain-progress"
                      className="rounded border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                    >
                      {!drainInfo.complete || drainInfo.activeCount === null || drainInfo.targetCount === null
                        ? labels.drainUnknown
                        : drainInfo.activeCount === 0
                          ? labels.drainConfirmedZero.replace("{target}", String(drainInfo.targetCount))
                          : labels.drainInProgress
                              .replace("{active}", String(drainInfo.activeCount))
                              .replace("{target}", String(drainInfo.targetCount))}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>

            {/* Policy Form */}
            <form onSubmit={(event) => void handleSave(event)} noValidate className="space-y-4 rounded-md border border-border p-3">
              <fieldset disabled={busy} className="space-y-4">
                <fieldset role="radiogroup" aria-label={labels.profilesTitle} className="min-w-0">
                  <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {labels.profilesTitle}
                  </legend>
                  <div className="flex flex-wrap gap-x-4 gap-y-2">
                    {PROFILE_ORDER.map((profile) => (
                      <label key={profile} className="flex min-h-9 items-center gap-2 text-sm">
                        <input
                          type="radio"
                          name={profileGroupId}
                          value={profile}
                          checked={effectiveDraft.profile === profile}
                          onChange={() => selectProfile(profile)}
                          className="size-4 shrink-0 accent-primary"
                        />
                        <span>{labels.profiles[profile]}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{labels.limitsTitle}</h3>
                  <div className="grid grid-cols-1 gap-3 @sm:grid-cols-2 @xl:grid-cols-3">
                    {([
                      ["targetPct", 10, 95, 1, true],
                      ["ramFloorPct", 5, 90, 1, true],
                      ["ramFloorGib", 0, undefined, "any", true],
                      ["diskFloorPct", 5, 90, 1, true],
                      ["diskFloorGib", 0, undefined, "any", true],
                      ["pidMaxPct", 10, 95, 1, true],
                      ["maxRuns", CAPACITY_LIMIT_BOUNDS.maxRuns.min, CAPACITY_LIMIT_BOUNDS.maxRuns.max, 1, false],
                      ["maxWorkers", CAPACITY_LIMIT_BOUNDS.maxWorkers.min, CAPACITY_LIMIT_BOUNDS.maxWorkers.max, 1, false],
                      [
                        "slotsPerReadyAccount",
                        CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.min,
                        CAPACITY_LIMIT_BOUNDS.slotsPerReadyAccount.max,
                        1,
                        false,
                      ],
                      ["gapPct", 1, 25, 1, false],
                      ["recoverSamples", 1, 10, 1, false],
                    ] as const).map(([field, min, max, step, isThreshold]) => {
                      const invalid = validation.invalidFields.has(field);
                      return (
                        <label key={field} className="flex min-w-0 flex-col gap-1 text-xs font-medium">
                          <span>{labels.fields[field]}</span>
                          <input
                            type="number"
                            className={inputClass}
                            min={min}
                            max={max}
                            step={step}
                            required
                            aria-invalid={invalid || undefined}
                            value={effectiveDraft[field]}
                            onChange={(event) => {
                              const nextVal = event.target.value;
                              if (isThreshold) {
                                editThreshold(field as "targetPct" | "ramFloorPct" | "ramFloorGib" | "diskFloorPct" | "diskFloorGib" | "pidMaxPct", nextVal);
                              } else {
                                editField(field, nextVal);
                              }
                            }}
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2 border-t border-border pt-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{labels.switchesTitle}</h3>
                  <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
                    <label className="flex items-start gap-2 rounded border border-border/60 p-2 text-sm">
                      <input
                        type="checkbox"
                        role="switch"
                        checked={effectiveDraft.pumpEnabled}
                        onChange={(event) => editField("pumpEnabled", event.currentTarget.checked)}
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">{labels.pumpEnabled}</span>
                        <span className="block text-xs text-muted-foreground">{labels.pumpEnabledHelp}</span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 rounded border border-border/60 p-2 text-sm">
                      <input
                        type="checkbox"
                        role="switch"
                        checked={effectiveDraft.autoPlanEnabled}
                        onChange={(event) => editField("autoPlanEnabled", event.currentTarget.checked)}
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">{labels.autoPlanEnabled}</span>
                        <span className="block text-xs text-muted-foreground">{labels.autoPlanEnabledHelp}</span>
                      </span>
                    </label>
                  </div>
                </div>

                {validation.invalidFields.size > 0 ? (
                  <p role="alert" className="text-xs text-destructive">
                    {validation.recoveryImpossible ? labels.recoveryImpossibleError : labels.validationError}
                  </p>
                ) : null}

                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm" disabled={busy || !dirty || validation.invalidFields.size > 0}>
                    {m.common.save}
                  </Button>
                </div>
              </fieldset>
            </form>
          </div>
        )}
      </Panel>
    </section>
  );
}
