import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { sanitizeAttentionReplyError } from "../attention";
import type { AttentionItem, AttentionKind, AttentionOption, AttentionSeverity, AttentionStatus, AttentionSummary } from "../attention/types";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import {
  Badge,
  EmptyState,
  ErrorLine,
  Modal,
  Panel,
  errorMessage,
  formatTime,
  inputClass,
  selectClass,
  useAttentionSummary,
  useHarness,
  useT,
  type AttentionAddInput,
} from "./shared";

type Filter = AttentionStatus | "all";
const FILTERS: readonly Filter[] = ["open", "resolved", "dismissed", "all"];
const KINDS: readonly AttentionKind[] = ["decision", "finding", "blocker"];
const SEVERITIES: readonly AttentionSeverity[] = ["critical", "high", "medium", "info"];

/** Parses lines like `a*:Recommended option` / `b:Other option` into attention options. */
export function parseOptionLines(text: string): AttentionOption[] {
  const options: AttentionOption[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    let key = line.slice(0, separator).trim();
    const label = line.slice(separator + 1).trim();
    const recommended = key.endsWith("*");
    if (recommended) key = key.slice(0, -1).trim();
    if (key === "" || label === "") continue;
    options.push(recommended ? { key, label, recommended: true } : { key, label });
  }
  return options.slice(0, 6);
}

const optional = (value: string): string | undefined => {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

function AddItemModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { rpc, locale, m, setAttention, refresh } = useHarness();
  const t = useT(locale);
  const titleRef = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<AttentionKind>("decision");
  const [severity, setSeverity] = useState<AttentionSeverity>("medium");
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [taskKey, setTaskKey] = useState("");
  const [scope, setScope] = useState("");
  const [evidence, setEvidence] = useState("");
  const [blocksScope, setBlocksScope] = useState("");
  const [replyThreadId, setReplyThreadId] = useState("");
  const [optionLines, setOptionLines] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const kindLabel: Record<AttentionKind, string> = { decision: m.attention.decision, finding: m.attention.finding, blocker: m.attention.blocker };

  const reset = () => {
    setKind("decision"); setSeverity("medium"); setTitle(""); setDetail(""); setTaskKey("");
    setScope(""); setEvidence(""); setBlocksScope(""); setReplyThreadId(""); setOptionLines(""); setError(null);
  };
  const close = () => { reset(); onClose(); };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() === "" || submitting) return;
    const options = parseOptionLines(optionLines);
    const input: AttentionAddInput = {
      kind,
      severity,
      title: title.trim(),
      source: "ui",
      ...(optional(detail) === undefined ? {} : { detail: optional(detail) }),
      ...(optional(taskKey) === undefined ? {} : { taskKey: optional(taskKey) }),
      ...(optional(scope) === undefined ? {} : { scope: optional(scope) }),
      ...(optional(evidence) === undefined ? {} : { evidence: optional(evidence) }),
      ...(optional(blocksScope) === undefined ? {} : { blocksScope: optional(blocksScope) }),
      ...(optional(replyThreadId) === undefined ? {} : { replyThreadId: optional(replyThreadId) }),
      ...(options.length === 0 ? {} : { options }),
    };
    setSubmitting(true);
    setError(null);
    try {
      const result = await rpc.call("attention_add", input);
      setAttention((current) => current === null ? current : {
        ...current,
        items: [result.item, ...current.items.filter((item) => item.id !== result.item.id)],
        summary: result.summary,
      });
      refresh();
      reset();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const field = (label: string, control: ReactNode, hint?: string) => (
    <label className="block space-y-1 text-xs font-medium text-muted-foreground">
      <span>{label}</span>
      {control}
      {hint === undefined ? null : <span className="block font-normal">{hint}</span>}
    </label>
  );

  return (
    <Modal open={open} onClose={close} titleId="attention-add-title" descriptionId="attention-add-description" initialFocus={titleRef}>
      <form className="space-y-3" onSubmit={(event) => void submit(event)} data-testid="attention-add-form">
        <div>
          <h2 id="attention-add-title" className="text-base font-semibold">{m.attention.addItem}</h2>
          <p id="attention-add-description" className="text-xs text-muted-foreground">{m.attention.subtitle}</p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {field(m.attention.kind, (
            <select className={selectClass} value={kind} onChange={(event) => setKind(event.target.value as AttentionKind)} aria-label={m.attention.kind}>
              {KINDS.map((value) => <option key={value} value={value}>{kindLabel[value]}</option>)}
            </select>
          ))}
          {field(m.attention.severity, (
            <select className={selectClass} value={severity} onChange={(event) => setSeverity(event.target.value as AttentionSeverity)} aria-label={m.attention.severity}>
              {SEVERITIES.map((value) => <option key={value} value={value}>{m.common.severity[value]}</option>)}
            </select>
          ))}
        </div>
        {field(m.attention.itemTitle, (
          <input ref={titleRef} className={inputClass} value={title} maxLength={160} required onChange={(event) => setTitle(event.target.value)} aria-label={m.attention.itemTitle} />
        ))}
        {field(m.attention.detail, (
          <textarea className={cn(inputClass, "min-h-20")} value={detail} maxLength={1500} onChange={(event) => setDetail(event.target.value)} aria-label={m.attention.detail} />
        ))}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {field(m.attention.task, (
            <input className={cn(inputClass, "font-mono")} value={taskKey} maxLength={40} onChange={(event) => setTaskKey(event.target.value)} aria-label={m.attention.task} placeholder="EX-1" />
          ))}
          {field(m.attention.scope, (
            <input className={inputClass} value={scope} maxLength={120} onChange={(event) => setScope(event.target.value)} aria-label={m.attention.scope} />
          ))}
        </div>
        {field(m.attention.evidence, (
          <input className={cn(inputClass, "font-mono")} value={evidence} maxLength={240} onChange={(event) => setEvidence(event.target.value)} aria-label={m.attention.evidence} />
        ))}
        {field(m.attention.blocksScope, (
          <input className={inputClass} value={blocksScope} maxLength={240} onChange={(event) => setBlocksScope(event.target.value)} aria-label={m.attention.blocksScope} />
        ))}
        {field(m.attention.replyThreadId, (
          <input className={cn(inputClass, "font-mono")} value={replyThreadId} maxLength={120} onChange={(event) => setReplyThreadId(event.target.value)} aria-label={m.attention.replyThreadId} placeholder="thread-lead-01" />
        ))}
        {field(m.attention.options, (
          <textarea
            className={cn(inputClass, "min-h-20 font-mono")}
            value={optionLines}
            onChange={(event) => setOptionLines(event.target.value)}
            aria-label={m.attention.options}
            placeholder={"a*:" + t("Recommended option", "Opção recomendada") + "\nb:" + t("Another option", "Outra opção")}
          />
        ), t("One option per line as key:label. Add * after the key to mark the recommended one.", "Uma opção por linha como chave:rótulo. Junta * à chave para marcar a recomendada."))}
        <ErrorLine message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={close}>{m.common.cancel}</Button>
          <Button type="submit" disabled={submitting || title.trim() === ""}>{m.common.save}</Button>
        </div>
      </form>
    </Modal>
  );
}

function AttentionCard({ item }: { item: AttentionItem }) {
  const { rpc, locale, m, setAttention, refresh, report } = useHarness();
  const t = useT(locale);
  const recommended = item.options.find((option) => option.recommended === true) ?? item.options[0];
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const selectedKey = picked ?? recommended?.key ?? null;
  const kindLabel: Record<AttentionKind, string> = { decision: m.attention.decision, finding: m.attention.finding, blocker: m.attention.blocker };
  const statusLabel: Record<AttentionStatus, string> = { open: m.attention.open, resolved: m.attention.resolved, dismissed: m.attention.dismissed };
  const chosen = item.selectedOption === null ? undefined : item.options.find((option) => option.key === item.selectedOption);
  const replyError = item.replyThreadId && item.replyDeliveryError ? sanitizeAttentionReplyError(item.replyDeliveryError) : null;

  const send = async (status: AttentionStatus) => {
    if (busy) return;
    setBusy(true);
    try {
      const noteValue = optional(note);
      const result = await rpc.call("attention_resolve", {
        id: item.id,
        status,
        ...(status === "resolved" && selectedKey !== null ? { selectedOption: selectedKey } : {}),
        ...(status !== "open" && noteValue !== undefined ? { resolutionNote: noteValue } : {}),
      });
      setAttention((current) => current === null ? current : {
        ...current,
        items: current.items.map((entry) => (entry.id === result.item.id ? result.item : entry)),
        summary: result.summary,
      });
      setNote("");
      setPicked(null);
      if (result.item.replyDeliveryError) {
        report(new Error(`${m.attention.replyFailed} · ${sanitizeAttentionReplyError(result.item.replyDeliveryError)}`));
      }
      refresh();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="space-y-2 rounded-md border border-border p-3" data-testid={`attention-item-${item.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge>{kindLabel[item.kind]}</Badge>
        <Badge tone={item.severity}>{m.common.severity[item.severity]}</Badge>
        <Badge>{statusLabel[item.status]}</Badge>
        {item.replyThreadId ? (
          item.status === "open" ? <Badge>{m.attention.repliesToThread}</Badge>
            : replyError ? <Badge tone="high">{m.attention.replyFailed}</Badge>
              : item.replyDeliveredAt ? <Badge tone="medium">{m.attention.replySent}</Badge> : null
        ) : null}
        {item.taskKey === null ? null : <Badge className="font-mono">{item.taskKey}</Badge>}
        {item.scope === null ? null : <Badge>{item.scope}</Badge>}
        {item.occurrences > 1 ? <Badge className="tabular-nums">×{item.occurrences}</Badge> : null}
        <time className="text-xs text-muted-foreground" dateTime={item.updatedAt} title={item.updatedAt}>{formatTime(item.updatedAt, locale)}</time>
      </div>
      <div className="min-w-0 break-words [overflow-wrap:anywhere] text-sm font-medium">{item.title}</div>
      {item.detail === "" ? null : <div className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm text-muted-foreground">{item.detail}</div>}
      {item.evidence === null ? null : (
        <div className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground">
          <span className="font-sans font-medium">{m.attention.evidence}: </span>{item.evidence}
        </div>
      )}
      {item.blocksScope === null ? null : (
        <div className="flex items-start gap-2 rounded-md bg-primary/10 px-2 py-1.5 text-xs text-primary" data-testid="attention-blocks-scope">
          <Icon name="Clock" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words [overflow-wrap:anywhere]"><span className="font-medium">{m.attention.blocksScope}:</span> {item.blocksScope}</span>
        </div>
      )}

      {item.status === "open" ? (
        <div className="space-y-2 pt-1">
          {item.options.length === 0 ? null : (
            <div role="group" aria-label={m.attention.options} className="grid grid-cols-1 gap-2 @2xl:grid-cols-2">
              {item.options.map((option) => {
                const selected = option.key === selectedKey;
                return (
                  <button
                    key={option.key}
                    type="button"
                    aria-pressed={selected}
                    disabled={busy}
                    onClick={() => setPicked(option.key)}
                    className={cn(
                      "flex min-h-10 items-start gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors",
                      selected ? "border-foreground bg-state-hover" : "border-border hover:bg-state-hover",
                    )}
                    data-testid={`attention-option-${item.id}-${option.key}`}
                  >
                    <Icon name={selected ? "CircleCheck" : "Circle"} className="mt-0.5 size-4 shrink-0" />
                    <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                      <span className="font-mono text-xs text-muted-foreground">({option.key}) </span>{option.label}
                    </span>
                    {option.recommended === true ? <Badge tone="medium">{m.attention.recommended}</Badge> : null}
                  </button>
                );
              })}
            </div>
          )}
          <input
            className={inputClass}
            value={note}
            maxLength={1000}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
            placeholder={m.attention.resolutionNote}
            aria-label={`${m.attention.resolutionNote} — ${item.title}`}
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => void send("resolved")} aria-label={`${m.attention.resolve} — ${item.title}`}>
              <Icon name="Check" className="size-3.5" />
              {m.attention.resolve}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void send("dismissed")} aria-label={`${m.attention.dismiss} — ${item.title}`}>
              {m.attention.dismiss}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
          {item.selectedOption === null ? null : (
            <div>
              <span className="font-medium">{m.attention.selectedOption}: </span>
              <span className="font-mono">({item.selectedOption})</span>{chosen === undefined ? null : ` ${chosen.label}`}
            </div>
          )}
          {item.resolutionNote === null || item.resolutionNote === "" ? null : (
            <div className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              <span className="font-medium">{m.attention.resolutionNote}: </span>{item.resolutionNote}
            </div>
          )}
          {replyError ? <div className="min-w-0 break-words [overflow-wrap:anywhere]">{replyError}</div> : null}
          {item.resolvedAt === null ? null : (
            <div>
              {statusLabel[item.status]} · <time dateTime={item.resolvedAt} title={item.resolvedAt}>{formatTime(item.resolvedAt, locale)}</time>
            </div>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void send("open")} aria-label={`${m.attention.reopen} — ${item.title}`}>
            <Icon name="RotateCcw" className="size-3.5" />
            {m.attention.reopen}
          </Button>
        </div>
      )}
    </li>
  );
}

const countFor = (summary: AttentionSummary, filter: Filter) => (filter === "all" ? summary.total : summary[filter]);

export function AttentionInbox() {
  const { rpc, locale, m, attention, attentionError, setAttention, refresh, report } = useHarness();
  const t = useT(locale);
  const summary = useAttentionSummary();
  const [filter, setFilter] = useState<Filter>("open");
  const [adding, setAdding] = useState(false);
  const [clearing, setClearing] = useState(false);
  const filterLabel: Record<Filter, string> = { open: m.attention.open, resolved: m.attention.resolved, dismissed: m.attention.dismissed, all: m.attention.all };
  const items = useMemo(
    () => (attention?.items ?? []).filter((item) => filter === "all" || item.status === filter),
    [attention, filter],
  );
  const crewItems = attention?.crewItems ?? [];
  const closedCount = summary.resolved + summary.dismissed;

  const clearResolved = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      const result = await rpc.call("attention_clear_resolved", null);
      setAttention((current) => current === null ? current : {
        ...current,
        items: current.items.filter((item) => item.status === "open"),
        summary: result.summary,
      });
      refresh();
    } catch (cause) {
      report(cause);
    } finally {
      setClearing(false);
    }
  };

  const openGroups: Array<{ kind: AttentionKind; label: string }> = [
    { kind: "decision", label: t("Your decision", "Decisão tua") },
    { kind: "blocker", label: t("Blocked", "Em bloqueio") },
    { kind: "finding", label: t("Information", "Informação") },
  ];

  const action = (
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label={m.attention.status} className="flex rounded-md border border-border p-0.5" data-testid="attention-filters">
        {FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
            className={cn(
              "rounded px-2 py-0.5 text-xs font-medium transition-colors",
              filter === value ? "bg-foreground text-background" : "text-muted-foreground hover:bg-state-hover",
            )}
            data-testid={`attention-filter-${value}`}
          >
            {filterLabel[value]} ({countFor(summary, value)})
          </button>
        ))}
      </div>
      <Button size="sm" variant="outline" disabled={closedCount === 0 || clearing} onClick={() => void clearResolved()}>
        <Icon name="Trash2" className="size-3.5" />
        {m.attention.clearResolved}
      </Button>
      <Button size="sm" onClick={() => setAdding(true)}>
        <Icon name="Plus" className="size-3.5" />
        {m.attention.addItem}
      </Button>
    </div>
  );

  return (
    <Panel title={m.attention.title} description={m.attention.subtitle} action={action} className="@container" bodyClassName="space-y-3">
      {summary.openDecisions > 0 ? (
        <div className="flex items-start gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground" data-testid="attention-parallel-note">
          <Icon name="GitBranch" className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <span className="font-medium text-foreground">{m.attention.parallelWorkContinues}.</span>{" "}
            {t(
              "Only the scope that depends on each decision waits for your answer; the other fronts keep working.",
              "Só o âmbito que depende de cada decisão espera pela tua resposta; as outras frentes continuam a trabalhar.",
            )}
          </span>
        </div>
      ) : null}
      {attentionError === null ? null : (
        <div className="space-y-2" data-testid="attention-error">
          <ErrorLine message={`${m.attention.loadError} ${attentionError}`} />
          <Button size="sm" variant="outline" onClick={refresh}>
            <Icon name="RefreshCw" className="size-3.5" />
            {m.common.retry}
          </Button>
        </div>
      )}
      {attentionError !== null && attention === null ? null : attention === null ? (
        <div className="text-sm text-muted-foreground">{m.common.loading}</div>
      ) : items.length === 0 ? (
        <EmptyState>{filter === "open" ? m.attention.emptyOpen : m.attention.empty}</EmptyState>
      ) : filter === "open" ? (
        openGroups.map(({ kind, label }) => {
          const group = items.filter((item) => item.kind === kind);
          return group.length === 0 ? null : (
            <section key={kind} aria-label={label} className="space-y-2">
              <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
              <ul className="space-y-2">
                {group.map((item) => <AttentionCard key={item.id} item={item} />)}
              </ul>
            </section>
          );
        })
      ) : (
        <ul className="space-y-2">
          {items.map((item) => <AttentionCard key={item.id} item={item} />)}
        </ul>
      )}
      {crewItems.length === 0 ? null : (
        <section aria-label={m.attention.crewMirrored} className="space-y-2 border-t border-border pt-3" data-testid="attention-crew">
          <div className="flex items-start gap-2 text-xs text-muted-foreground">
            <Icon name="Users" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              <span className="font-medium text-foreground">{m.attention.crewMirrored}</span>{" · "}
              {t(
                "From the optional crew integration, read-only: answer these in the crew.",
                "Da integração opcional crew, só de leitura: responde a estes na crew.",
              )}
            </span>
          </div>
          <ul className="space-y-2">
            {crewItems.map((item) => (
              <li key={item.id} className="rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={item.kind === "escalated" ? "high" : "medium"}>
                    {item.kind === "escalated" ? m.attention.crewEscalated : m.attention.crewQuestion}
                  </Badge>
                  <span className="font-mono text-xs text-muted-foreground">{item.member}@{item.crew}</span>
                </div>
                <div className="mt-1 min-w-0 break-words [overflow-wrap:anywhere] text-sm font-medium">{item.title}</div>
                {item.detail === "" ? null : <div className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs text-muted-foreground">{item.detail}</div>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <AddItemModal open={adding} onClose={() => setAdding(false)} />
    </Panel>
  );
}
