import { useCallback, useId, useRef, useState, type FormEvent } from "react";
import { evaluateContextBudget } from "../watchdog";
import type { ContextPolicy, WatchdogConfig } from "../watchdog";
import type { GuardRulePackId } from "../guard/index";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import { HostCapacityPanel } from "./HostCapacityPanel";
import {
  Badge,
  EmptyState,
  Modal,
  PACK_IDS,
  Panel,
  formatTime,
  inputClass,
  pick,
  useHarness,
  useT,
  type DryRunResult,
  type GuardUpdateInput,
  type Severity,
} from "./shared";

const STATE_LABEL: Record<"green" | "yellow" | "red" | "unknown", { en: string; pt: string; dot: string }> = {
  green: { en: "Green", pt: "Verde", dot: "bg-primary" },
  yellow: { en: "Yellow", pt: "Amarelo", dot: "bg-yellow-500" },
  red: { en: "Red", pt: "Vermelho", dot: "bg-destructive" },
  unknown: { en: "Unknown", pt: "Desconhecido", dot: "bg-muted-foreground" },
};
const DECISION_CLASS: Record<"allow" | "warn" | "block", string> = {
  allow: "bg-primary/15 text-primary",
  warn: "bg-yellow-500/15 text-yellow-600 dark:text-yellow-400",
  block: "bg-destructive/15 text-destructive",
};
const SEVERITY_CLASS: Record<Severity, string> = {
  critical: "bg-destructive text-destructive-foreground",
  high: "bg-destructive/15 text-destructive",
  medium: "bg-yellow-500/15 text-yellow-600 dark:text-yellow-400",
  info: "bg-muted text-muted-foreground",
};

const auditCellClass = "block min-w-0 p-0 @2xl:table-cell @2xl:px-3 @2xl:py-2 @2xl:align-top";
const auditLabelClass = "mb-1 block font-medium text-muted-foreground @2xl:hidden";

const policies: readonly ContextPolicy[] = ["progressive", "advisory", "strict"];
const limits = [
  { key: "softTokens", min: 10_000, step: 1 },
  { key: "softPercent", min: 10, max: 95, step: "any" },
  { key: "hardTokens", min: 10_000, step: 1 },
  { key: "hardPercent", min: 10, max: 99, step: "any" },
  { key: "maxReworkRounds", min: 1, max: 10, step: 1 },
] as const;
type WatchdogDraft = { policy?: ContextPolicy } & Partial<Record<(typeof limits)[number]["key"], string>>;

function ContextWatchdogPanel() {
  const titleId = useId();
  const { rpc, locale, m, watchdog, watchdogLoadError, setWatchdog, refresh } = useHarness();
  const labels = m.watchdog;
  const [draft, setDraft] = useState<WatchdogDraft>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"invalidLimits" | "saveError" | null>(null);
  const numbers = new Intl.NumberFormat(locale === "pt" ? "pt-PT" : "en-GB");
  const change = (patch: WatchdogDraft) => {
    setDraft((previous) => ({ ...previous, ...patch }));
    setError(null);
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!watchdog || saving) return;
    const patch: Partial<WatchdogConfig> = {};
    if (draft.policy !== undefined) patch.policy = draft.policy;
    for (const { key } of limits) {
      if (draft[key] !== undefined) patch[key] = Number(draft[key]);
    }
    const next = { ...watchdog.config, ...patch };
    if (next.hardTokens < next.softTokens || next.hardPercent < next.softPercent) {
      setError("invalidLimits");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await rpc.call("watchdog_update_config", patch);
      setWatchdog((previous) => previous && { ...previous, ...result });
      setDraft({});
      refresh();
    } catch {
      setError("saveError");
    } finally {
      setSaving(false);
    }
  };
  return (
    <section aria-labelledby={titleId} className="min-w-0 @container">
      <Panel title={<span id={titleId}>{labels.title}</span>}>
        {watchdogLoadError ? (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span role="alert" className="text-sm text-destructive">{labels.loadError}</span>
            <Button size="sm" variant="outline" onClick={refresh}>{m.common.retry}</Button>
          </div>
        ) : !watchdog ? <p role="status" className="text-sm text-muted-foreground">{m.common.loading}</p> : null}
        {watchdog && (
          <>
            <form onSubmit={save} className="space-y-3">
              <fieldset role="radiogroup" aria-label={labels.policy} className="min-w-0" disabled={saving}>
                <legend className="text-xs font-medium">{labels.policy}</legend>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {policies.map((policy) => (
                    <label key={policy} className="flex min-h-9 items-center gap-2 text-sm">
                      <input
                        type="radio"
                        name={titleId}
                        value={policy}
                        checked={(draft.policy ?? watchdog.config.policy) === policy}
                        onChange={() => change({ policy })}
                        className="size-4 shrink-0 accent-primary"
                      />
                      <span>{labels.policies[policy]}{policy === "progressive" ? ` (${labels.recommended})` : ""}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <div className="grid grid-cols-1 gap-2 @xs:grid-cols-2">
                {limits.map(({ key, ...range }) => (
                  <label key={key} className="grid min-w-0 gap-1 text-xs font-medium">
                    {labels.limits[key]}
                    <input
                      {...range}
                      className={inputClass}
                      type="number"
                      required
                      disabled={saving}
                      value={draft[key] ?? watchdog.config[key]}
                      onChange={(event) => change({ [key]: event.target.value })}
                    />
                  </label>
                ))}
              </div>
              {error && <p role="alert" className="text-xs text-destructive">{labels[error]}</p>}
              <Button size="sm" type="submit" disabled={saving || Object.keys(draft).length === 0}>{m.common.save}</Button>
            </form>
            <div className="mt-4 space-y-2 border-t border-border pt-3">
              <h3 className="text-xs font-medium">{labels.tracked} · {watchdog.summary.trackedThreads}</h3>
              {watchdog.snapshots.length === 0 ? <EmptyState>{labels.empty}</EmptyState> : (
                <ul className="divide-y divide-border">
                  {[...watchdog.snapshots].reverse().map((snapshot) => {
                    const { level } = evaluateContextBudget(snapshot, watchdog.config);
                    const { softTokens, softPercent, hardTokens, hardPercent } = watchdog.config;
                    const [tokenLimit, percentLimit] = level === "hard" ? [hardTokens, hardPercent] : [softTokens, softPercent];
                    const byTokens = snapshot.usedTokens >= tokenLimit;
                    const byPercent = snapshot.percent >= percentLimit;
                    const trigger = level === "ok" ? null : byTokens && byPercent ? labels.trigger.both
                      : byTokens ? labels.trigger.tokens : labels.trigger.percent;
                    return (
                      <li key={snapshot.threadId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                        <div className="min-w-0 [overflow-wrap:anywhere]">
                          {snapshot.title && <div className="text-sm font-medium">{snapshot.title}</div>}
                          <div className="font-mono text-xs text-muted-foreground">{snapshot.threadId}</div>
                          <div className="text-xs text-muted-foreground">
                            {numbers.format(snapshot.usedTokens)} / {numbers.format(snapshot.modelContextWindow)} tokens
                          </div>
                        </div>
                        <Badge tone={level === "hard" ? "high" : level === "soft" ? "medium" : "info"}>
                          {numbers.format(snapshot.percent)}% · {labels.levels[level]}{trigger === null ? "" : ` · ${trigger}`}
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </Panel>
    </section>
  );
}

export function CapacityGuardTab() {
  const { rpc, locale, m, guard, guardStatus, setGuard, refresh, report } = useHarness();
  const t = useT(locale);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [command, setCommand] = useState("");
  const [dryRun, setDryRun] = useState<DryRunResult | null>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const cancelEnforce = useCallback(() => setConfirming(false), []);
  const ready = guard !== null && guardStatus === "ready";

  const updateConfig = async (input: GuardUpdateInput) => {
    if (!ready || pending) return;
    setPending(true);
    try {
      const result = await rpc.call("guard_update_config", input);
      setGuard((prev) => (prev ? { ...prev, config: result.config } : prev));
      refresh();
    } catch (cause) {
      report(cause);
    } finally {
      setPending(false);
    }
  };
  const chooseMode = (mode: "advisory" | "enforce") => {
    if (!ready || mode === guard.config.mode || pending) return;
    if (mode === "enforce") setConfirming(true);
    else void updateConfig({ mode: "advisory" });
  };
  const confirmEnforce = async () => {
    setConfirming(false);
    await updateConfig({ mode: "enforce", confirmEnforce: true });
  };
  const togglePack = (id: GuardRulePackId, enabled: boolean) => {
    if (guard === null) return;
    return updateConfig({ enabledPacks: { ...guard.config.enabledPacks, [id]: enabled } });
  };
  const runDry = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = command.trim();
    if (text === "" || !ready || pending) return;
    setPending(true);
    try {
      const result = await rpc.call("guard_dry_run", { command: text, recordAudit: true });
      setDryRun(result);
      setGuard((prev) => (prev ? { ...prev, events: result.events, summary: result.summary } : prev));
    } catch (cause) {
      report(cause);
    } finally {
      setPending(false);
    }
  };
  const clearAudit = async () => {
    try {
      await rpc.call("guard_clear_audit");
      setGuard(await rpc.call("guard_get"));
    } catch (cause) {
      report(cause);
    }
  };

  const config = guard?.config;
  const mode = config?.mode;
  const packs = PACK_IDS.flatMap((id) => {
    const pack = guard?.packs.find((item) => item.id === id);
    return pack === undefined
      ? []
      : [{ ...pack, enabled: config?.enabledPacks[id] ?? pack.enabled }];
  });
  const pool = guard?.poolCapacity;
  const hasPoolCapacity = pool !== undefined && pool.available && pool.pools.length > 0;
  const events = guard?.events ?? [];
  return (
    <div
      data-testid="tab-guard"
      className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto"
    >
      <HostCapacityPanel />
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="flex min-w-0 flex-col gap-4 lg:col-span-7 lg:@max-4xl:col-span-full">
          <Panel
            title={m.capacityAndGuard.guardMode}
            description={
              mode === undefined ? undefined : mode === "enforce" ? m.capacityAndGuard.confirmEnforceDescription
                : <>{m.capacityAndGuard.advisoryDescription} {m.capacityAndGuard.confirmEnforceDescription}</>
            }
            action={
              <div className="flex rounded-md border border-border p-0.5" role="radiogroup" aria-label={m.capacityAndGuard.guardMode}>
                {(["advisory", "enforce"] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={mode === value}
                    disabled={!ready || pending}
                    onClick={() => chooseMode(value)}
                    className={cn(
                      "min-h-9 rounded px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50",
                      mode === value ? "bg-foreground text-background" : "text-muted-foreground hover:bg-state-hover",
                    )}
                  >
                    {value === "advisory" ? m.capacityAndGuard.advisory : m.capacityAndGuard.enforce}
                  </button>
                ))}
              </div>
            }
          >
            {guardStatus === "loading" ? <p role="status" className="text-sm text-muted-foreground">{m.common.loading}</p> : null}
            {guardStatus === "error" ? (
              <div className="flex items-center justify-between gap-2">
                <span role="alert" className="text-sm text-destructive">{m.capacityAndGuard.loadError}</span>
                <Button size="sm" variant="outline" onClick={refresh}>{m.common.retry}</Button>
              </div>
            ) : null}
            <Modal
              open={confirming}
              onClose={cancelEnforce}
              role="alertdialog"
              titleId="confirm-enforce-title"
              descriptionId="confirm-enforce-description"
              initialFocus={cancelButton}
              className="max-w-sm"
            >
              <div>
                <h2 id="confirm-enforce-title" className="text-sm font-semibold">
                  {m.capacityAndGuard.confirmEnforceTitle}
                </h2>
                <p id="confirm-enforce-description" className="mt-1 text-xs text-muted-foreground">
                  {m.capacityAndGuard.confirmEnforceDescription}
                </p>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="destructive" onClick={confirmEnforce} disabled={!ready || pending} data-testid="confirm-enforce-ok">
                  {m.common.confirm}
                </Button>
                <Button ref={cancelButton} size="sm" variant="outline" onClick={cancelEnforce}>
                  {m.common.cancel}
                </Button>
              </div>
            </Modal>
          </Panel>

          <Panel title={m.capacityAndGuard.rulePacks}>
            <ul className="divide-y divide-border">
              {packs.map((pack) => (
                <li key={pack.id} className="flex items-start gap-3 py-2 first:pt-0 last:pb-0">
                  <Checkbox
                    checked={pack.enabled}
                    disabled={!ready || pending}
                    onCheckedChange={(checked) => togglePack(pack.id, checked === true)}
                    aria-label={pick(locale, pack.title)}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                      {pick(locale, pack.title)}
                      <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                        {pack.ruleCount} {t("rules", "regras")}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground">{pick(locale, pack.description)}</div>
                  </div>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title={m.capacityAndGuard.commandTester} description={t("Checks the command against the rules without running it.", "Verifica o comando face às regras sem o executar.")}>
            <form onSubmit={runDry} className="flex flex-col gap-2 sm:flex-row sm:items-center sm:@max-sm:flex-col sm:@max-sm:items-stretch">
              <input
                className={cn(inputClass, "min-w-0 flex-1")}
                value={command}
                onChange={(event) => setCommand(event.target.value)}
                placeholder={m.capacityAndGuard.commandLabel}
                aria-label={m.capacityAndGuard.commandLabel}
                data-testid="dry-run-input"
              />
              <Button type="submit" size="sm" className="min-h-10 shrink-0 sm:min-h-9" disabled={!ready || pending || command.trim() === ""} data-testid="dry-run-submit">
                {m.capacityAndGuard.dryRun}
              </Button>
            </form>
            {dryRun === null ? null : (
              <div className="mt-3 space-y-2 rounded-md border border-border bg-muted/40 p-3" data-testid="dry-run-result">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn("rounded-md px-2 py-0.5 text-xs font-medium", DECISION_CLASS[dryRun.decision.action])}>
                    {dryRun.decision.action === "allow" ? m.common.allow : dryRun.decision.action === "warn" ? m.common.warn : m.common.block}
                  </span>
                  <code className="min-w-0 flex-1 break-all [overflow-wrap:anywhere] rounded bg-background px-2 py-0.5 font-mono text-xs" title={dryRun.decision.commandPreview}>
                    {dryRun.decision.commandPreview}
                  </code>
                </div>
                {dryRun.decision.matches.length === 0 ? (
                  <div className="text-xs text-muted-foreground">{t("No rule matched.", "Nenhuma regra correspondeu.")}</div>
                ) : (
                  <ul className="space-y-2">
                    {dryRun.decision.matches.map((match) => (
                      <li key={match.ruleId} className="text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={cn("rounded-md px-1.5 py-0.5 font-medium", SEVERITY_CLASS[match.severity])}>{m.common.severity[match.severity]}</span>
                          <span className="font-medium">{pick(locale, match.title)}</span>
                          <span className="font-mono text-muted-foreground">{match.ruleId}</span>
                        </div>
                        <div className="mt-0.5 text-muted-foreground">{pick(locale, match.remediation)}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Panel>
        </div>

        <div className="flex min-w-0 flex-col gap-4 lg:col-span-5 lg:@max-4xl:col-span-full @container">
          <ContextWatchdogPanel />
          <Panel
            title={m.capacityAndGuard.poolCapacity}
            action={hasPoolCapacity && pool.source !== "standalone" ? <Badge className="font-mono">{pool.source}</Badge> : undefined}
          >
            {hasPoolCapacity ? (
              <ul className="space-y-3">
                {pool.pools.map((item) => {
                  const state = STATE_LABEL[item.state];
                  const used = item.usedPercent;
                  return (
                    <li key={item.poolKey} className="rounded-md border border-border p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <span className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs">{item.poolKey}</span>
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                          <span className={cn("size-2 rounded-full", state.dot)} />
                          {locale === "pt" ? state.pt : state.en}
                        </span>
                      </div>
                      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn("h-full rounded-full", item.state === "red" ? "bg-destructive" : item.state === "yellow" ? "bg-yellow-500" : "bg-primary")}
                          style={{ width: `${Math.min(100, Math.max(0, used ?? 0))}%` }}
                        />
                      </div>
                      <div className="mt-1 flex flex-wrap justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        <span>{m.capacityAndGuard.usedPercent}: {used === null ? "–" : `${Math.round(used)}%`}</span>
                        <span>{m.capacityAndGuard.readyAccounts}: {item.readyAccounts}</span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground" data-testid="pool-standalone">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <Icon name="Info" className="size-4" />
                  {m.overview.standalone}
                </div>
                <p className="mt-1 text-xs">{m.capacityAndGuard.poolStandaloneDescription}</p>
              </div>
            )}
          </Panel>

          <Panel
            title={m.capacityAndGuard.auditLog}
            className="min-h-0 flex-1"
            bodyClassName="flex min-h-[12rem] flex-1 flex-col p-0"
            action={
              <Button variant="ghost" size="sm" onClick={clearAudit} disabled={events.length === 0}>
                {t("Clear", "Limpar")}
              </Button>
            }
          >
            {events.length === 0 ? (
              <div className="m-4 rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                {m.common.empty}
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="audit-feed">
                <table role="table" className="block w-full text-xs @2xl:table @2xl:table-fixed">
                  <thead role="rowgroup" className="sr-only @2xl:not-sr-only @2xl:sticky @2xl:top-0 @2xl:bg-card text-left text-muted-foreground">
                    <tr role="row">
                      <th role="columnheader" scope="col" className="px-3 py-2 font-medium @2xl:w-1/6">{m.capacityAndGuard.timestamp}</th>
                      <th role="columnheader" scope="col" className="px-3 py-2 font-medium">{m.capacityAndGuard.decision}</th>
                      <th role="columnheader" scope="col" className="px-3 py-2 font-medium">{m.capacityAndGuard.rule}</th>
                      <th role="columnheader" scope="col" className="px-3 py-2 font-medium @2xl:w-2/5">{m.capacityAndGuard.command}</th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup" className="grid gap-2.5 p-3 @2xl:table-row-group @2xl:p-0">
                    {[...events].reverse().map((event) => (
                      <tr
                        key={event.id}
                        role="row"
                        className="grid min-w-0 gap-1.5 rounded-md border border-border bg-muted/20 p-3 @2xl:table-row @2xl:rounded-none @2xl:border-0 @2xl:border-t @2xl:bg-transparent @2xl:p-0"
                      >
                        <td role="cell" className={cn(auditCellClass, "text-muted-foreground")}>
                          <span aria-hidden="true" className={auditLabelClass}>{m.capacityAndGuard.timestamp}</span>
                          <time dateTime={event.timestamp} className="[overflow-wrap:anywhere]">{formatTime(event.timestamp, locale)}</time>
                        </td>
                        <td role="cell" className={auditCellClass}>
                          <span aria-hidden="true" className={auditLabelClass}>{m.capacityAndGuard.decision}</span>
                          <div className="flex flex-wrap gap-1">
                            <span className={cn("rounded-md px-1.5 py-0.5 font-medium", DECISION_CLASS[event.action])}>
                              {event.action === "block" ? m.common.block : m.common.warn}
                            </span>
                            <span className={cn("rounded-md px-1.5 py-0.5 font-medium", SEVERITY_CLASS[event.highestSeverity])}>
                              {m.common.severity[event.highestSeverity]}
                            </span>
                          </div>
                        </td>
                        <td role="cell" className={cn(auditCellClass, "[overflow-wrap:anywhere]")}>
                          <span aria-hidden="true" className={auditLabelClass}>{m.capacityAndGuard.rule}</span>
                          <div className="font-mono">{event.ruleIds.join(", ") || "–"}</div>
                          <div className="text-muted-foreground">{locale === "pt" && event.source === "ui-tester" ? m.capacityAndGuard.commandTester : event.source}</div>
                        </td>
                        <td role="cell" className={auditCellClass}>
                          <span aria-hidden="true" className={auditLabelClass}>{m.capacityAndGuard.command}</span>
                          <code className="block break-all [overflow-wrap:anywhere] font-mono" title={event.commandPreview}>
                            {event.commandPreview}
                          </code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
