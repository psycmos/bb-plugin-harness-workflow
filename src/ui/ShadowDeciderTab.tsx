import { useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import {
  FLAG_LABELS,
  Panel,
  VARIANTS,
  formatTime,
  pick,
  inputClass,
  useHarness,
  Badge,
  useT,
  type TriageRecord,
} from "./shared";

export function ShadowDeciderTab() {
  const { rpc, locale, m, decisor, setDecisor, refresh, report } = useHarness();
  const t = useT(locale);
  const [request, setRequest] = useState("");
  const [pending, setPending] = useState(false);
  const [last, setLast] = useState<TriageRecord | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = request.trim();
    if (text === "" || pending) return;
    setPending(true);
    try {
      const result = await rpc.call("decisor_triage", { request: text });
      setLast(result.record);
      setDecisor(await rpc.call("decisor_list"));
      refresh();
    } catch (cause) {
      report(cause);
    } finally {
      setPending(false);
    }
  };
  const clear = async () => {
    try {
      await rpc.call("decisor_clear");
      setLast(null);
      setDecisor(await rpc.call("decisor_list"));
      refresh();
    } catch (cause) {
      report(cause);
    }
  };

  const telemetry = decisor?.telemetry;
  const records = decisor?.records ?? [];
  const flags = last
    ? (Object.keys(last.flags) as Array<keyof TriageRecord["flags"]>).filter((key) => last.flags[key])
    : [];
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto" data-testid="tab-decider">
      <div className="flex items-start gap-3 rounded-lg border border-primary/40 bg-primary/10 p-3 text-sm">
        <Icon name="Eye" className="mt-0.5 size-4 shrink-0 text-primary" />
        <div>
          <div className="font-medium">{m.shadowDecider.shadowMode}</div>
          <div className="text-muted-foreground">{m.shadowDecider.shadowModeDescription}</div>
        </div>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 @4xl:grid-cols-2">
        <Panel title={m.shadowDecider.trial} description={t("Write a request in English or Portuguese.", "Escreve um pedido em inglês ou português.")}>
          <form onSubmit={submit} className="flex flex-col gap-2">
            <label className="text-xs text-muted-foreground" htmlFor="triage-request">
              {m.shadowDecider.inputLabel}
            </label>
            <textarea
              id="triage-request"
              className={cn(inputClass, "min-h-24 resize-y sm:min-h-24")}
              value={request}
              onChange={(event) => setRequest(event.target.value)}
              placeholder={m.shadowDecider.inputPlaceholder}
            />
            <div>
              <Button type="submit" size="sm" disabled={pending || request.trim() === ""}>
                {pending ? m.common.loading : m.shadowDecider.triage}
              </Button>
            </div>
          </form>
          {last !== null ? (
            <div className="mt-4 space-y-3 rounded-md border border-border bg-muted/40 p-3" data-testid="triage-result">
              <div className="flex flex-wrap items-center gap-2">
                <Badge>{last.variant}</Badge>
                <Badge>{last.tier}</Badge>
                <Badge className="bg-primary/15 text-primary">
                  {t("Confidence", "Confiança")}: {Math.round(last.confidence * 100)}%
                </Badge>
                <Badge>{t("Profile", "Perfil")}: {last.recommendedProfile}</Badge>
              </div>
              <div className="text-xs text-muted-foreground">
                {t("Flags", "Marcadores")}: {flags.length === 0 ? "–" : flags.map((key) => pick(locale, FLAG_LABELS[key])).join(", ")}
              </div>
              <div>
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{m.shadowDecider.vetoes}</div>
                {last.vetoReasons.length === 0 ? (
                  <div className="text-sm text-muted-foreground">{t("None", "Nenhum")}</div>
                ) : (
                  <ul className="list-disc pl-5 text-sm">
                    {last.vetoReasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {m.shadowDecider.materialQuestions}
                </div>
                {last.questions.length === 0 ? (
                  <div className="text-sm text-muted-foreground">{t("None", "Nenhuma")}</div>
                ) : (
                  <ol className="list-decimal pl-5 text-sm">
                    {last.questions.map((question) => (
                      <li key={question.en}>{question[locale]}</li>
                    ))}
                  </ol>
                )}
              </div>
            </div>
          ) : null}
        </Panel>
        <Panel
          title={m.shadowDecider.telemetry}
          action={
            <Button variant="ghost" size="sm" onClick={clear} disabled={records.length === 0}>
              {t("Clear", "Limpar")}
            </Button>
          }
        >
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-3 text-sm">
            <div className="rounded-md border border-border p-3">
              <div className="text-xs text-muted-foreground">{m.overview.decisions}</div>
              <div className="text-xl font-semibold tabular-nums">{telemetry?.total ?? 0}</div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-xs text-muted-foreground">{t("Suspension rate", "Taxa de suspensão")}</div>
              <div className="text-xl font-semibold tabular-nums">{Math.round((telemetry?.suspensionRate ?? 0) * 100)}%</div>
            </div>
            <div className="rounded-md border border-border p-3">
              <div className="text-xs text-muted-foreground">{t("Average latency", "Latência média")}</div>
              <div className="text-xl font-semibold tabular-nums">{Math.round(telemetry?.averageLatencyMs ?? 0)} ms</div>
            </div>
          </div>
          <ul className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2 text-xs">
            {VARIANTS.map((variant) => (
              <li key={variant} className="flex items-center justify-between gap-2 rounded-md bg-muted px-2 py-1">
                <span>{variant}</span>
                <span className="font-medium tabular-nums">{telemetry?.byVariant[variant] ?? 0}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("Recent decisions", "Decisões recentes")}
          </div>
          {records.length === 0 ? (
            <div className="mt-1 text-sm text-muted-foreground">{m.common.empty}</div>
          ) : (
            <ul className="mt-1 divide-y divide-border text-sm">
              {[...records].reverse().map((record) => (
                <li key={record.id} className="flex flex-wrap items-center gap-2 py-1.5">
                  <span className="text-xs text-muted-foreground">{formatTime(record.timestamp, locale)}</span>
                  <div className="flex flex-wrap gap-1">
                    <Badge>{record.variant}</Badge>
                    <Badge>{record.tier}</Badge>
                  </div>
                  <span className="min-w-0 flex-1 basis-40 break-words [overflow-wrap:anywhere] text-muted-foreground" title={record.request}>
                    {record.request}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

