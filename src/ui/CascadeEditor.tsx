import { useState } from "react";
import { Button } from "../../components/ui/button";
import {
  MAX_CASCADE_ENTRIES,
  moveEntry,
  isConfigurableRoleCascade,
  requiresReviewTiers,
  toggleEntry,
  updateEntry,
  type CascadeEntry,
  type CascadeList,
  type CascadeServiceTier,
  type ViewCascadeEntry,
  type ViewCascades,
} from "../engine/cascade";
import { DEFAULT_REASONING_EFFORT } from "../engine/catalog-data";
import { isCodingCatalogModel, isOrchestratorAliasModel, isUnversionedAliasModel } from "../engine/model-catalog";
import type { CatalogModel } from "../engine/types";
import { Badge, Panel, selectClass, type CatalogModelLike } from "./shared";
import type { PoolCapacitySnapshot } from "../adapters/types";
import type { Messages } from "../i18n/types";

const LISTS: ReadonlyArray<{ list: CascadeList; title: "workerTitle" | "reserveTitle" | "reviewerTitle" }> = [
  { list: "workerCascade", title: "workerTitle" },
  { list: "reserveCascade", title: "reserveTitle" },
  { list: "reviewerCascade", title: "reviewerTitle" },
];

export interface CascadeEditorProps {
  cascades: ViewCascades;
  source: "stored" | "seed";
  models: readonly CatalogModelLike[];
  selectableModels?: readonly CatalogModelLike[];
  labels: Messages["teamAndTemplates"]["cascade"];
  locale?: "pt" | "en";
  quotaByModel?: Readonly<Record<string, { poolKey: string; reservePercent: number | null }>>;
  poolCapacity?: PoolCapacitySnapshot;
  busy: boolean;
  onSave: (list: CascadeList, entries: CascadeEntry[]) => void;
  onReset: () => void;
}

// Media/non-coding models (whisper, flux, ...) can never author or review: keep them out of the add lists.
// Fixtures without eligibility data stay selectable.
export const isCodingModelLike = (model: CatalogModelLike): boolean => {
  if (isOrchestratorAliasModel(model.id) || isUnversionedAliasModel(model.id)) return false;
  const { tiers, reviewerTiers } = model as Partial<CatalogModel>;
  return tiers === undefined || reviewerTiers === undefined || isCodingCatalogModel(model as unknown as CatalogModel);
};

// Role-specific cascade eligibility: worker/reserve require execution tiers; reviewer requires reviewerTiers.
export const isEligibleForCascadeList = (model: CatalogModelLike, list: CascadeList): boolean => {
  if (!isCodingModelLike(model)) return false;
  const { tiers, reviewerTiers } = model as Partial<CatalogModel>;
  if (tiers === undefined || reviewerTiers === undefined) return true;
  return isConfigurableRoleCascade(list) || (requiresReviewTiers(list) ? reviewerTiers.length > 0 : tiers.length > 0);
};

const exportable = (entries: readonly ViewCascadeEntry[]): CascadeEntry[] =>
  entries.map(({ modelId, enabled, reasoningEffort, serviceTier }) => ({
    modelId,
    enabled,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
  }));

const compactSelectClass =
  "box-border h-7 max-w-full min-w-0 rounded-md border border-input bg-background px-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

function effortOptionsFor(model: CatalogModelLike | undefined, current: string | null | undefined): string[] {
  // Without confirmed capabilities only the omission (medium) and auto are offered, never specific levels.
  const confirmed = model?.supportedReasoningEfforts !== undefined && model.supportedReasoningEfforts.length > 0;
  const base = confirmed
    ? [...model!.supportedReasoningEfforts!]
    : [DEFAULT_REASONING_EFFORT as string];
  // An unconfirmed current level is never kept as a selectable option when capabilities are unknown (BBP-119).
  if (confirmed && current && current !== "auto" && !base.includes(current)) {
    base.push(current);
  }
  if (!base.includes("auto")) base.push("auto");
  return base;
}

function effectiveEffortValue(model: CatalogModelLike | undefined, current: string | null | undefined, options: readonly string[]): string {
  if (current && options.includes(current)) return current;
  if (options.includes(DEFAULT_REASONING_EFFORT)) return DEFAULT_REASONING_EFFORT;
  if (model?.defaultReasoningEffort && options.includes(model.defaultReasoningEffort)) return model.defaultReasoningEffort;
  return options[0] ?? "auto";
}

function speedOptionsFor(model: CatalogModelLike | undefined, current?: string | null): CascadeServiceTier[] {
  const tiers = model?.supportedServiceTiers;
  // A saved "fast" whose support was withdrawn keeps the control visible so it can be reset.
  if (!tiers || tiers.length === 0) return current === "fast" ? ["fast", "default", "auto"] : [];
  const out: CascadeServiceTier[] = [];
  if (tiers.includes("fast")) out.push("fast");
  else if (current === "fast") out.push("fast");
  out.push("default", "auto");
  return out;
}

export function CascadeEditor({
  cascades, source, models, selectableModels, labels, locale, quotaByModel, poolCapacity, busy, onSave, onReset,
}: CascadeEditorProps) {
  const [chosen, setChosen] = useState<Partial<Record<CascadeList, string>>>({});
  const removeLabel = (labels as { remove?: string }).remove ?? "Remove";
  const reserveEmptyLabel = labels.reserveEmpty;
  const allModelsAddedLabel = labels.allModelsAdded;
  const pt = locale === "pt";
  const noReading = pt ? "sem leitura" : "no reading";
  const usage = new Map(poolCapacity?.available
    ? poolCapacity.pools.map(({ poolKey, usedPercent }) => [poolKey, usedPercent]) : []);
  const byId = new Map(models.map((model) => [model.id, model]));
  const pool = selectableModels ?? models;
  const sections = [
    ...LISTS.map(({ list, title }) => ({ list, heading: labels[title] })),
    { list: "director", heading: pt ? "Sucessão do Director" : "Director succession" },
    { list: "planner", heading: pt ? "Planeador" : "Planner" },
    { list: "reviewerSubstitutes", heading: pt ? "Substitutos do revisor" : "Reviewer substitutes" },
  ] satisfies { list: CascadeList; heading: string }[];
  const hasActiveReserve = cascades.reserveCascade.some(({ enabled }) => enabled);

  return (
    <Panel
      title={<span className="flex items-center gap-2">{labels.title}{source === "seed" ? <Badge>{labels.seed}</Badge> : null}</span>}
      description={labels.description}
      action={<Button type="button" variant="outline" size="sm" disabled={busy} onClick={onReset}>{labels.resetSeed}</Button>}
    >
      <div className="grid gap-4 @3xl:grid-cols-3" data-testid="cascade-editor">
        {sections.map(({ list, heading }) => {
          const entries = cascades[list] ?? [];
          const present = new Set(entries.map(({ modelId }) => modelId));
          if (list === "reviewerSubstitutes") {
            for (const { modelId } of cascades.reviewerCascade) present.add(modelId);
          }
          const addable = pool.filter((model) => isEligibleForCascadeList(model, list) && !present.has(model.id));
          const chosenId = chosen[list];
          const picked = addable.some(({ id }) => id === chosenId) ? chosenId ?? "" : "";
          const hasActive = entries.some(({ enabled }) => enabled);
          const showDestructiveNoActive = !hasActive && (
            list === "reviewerCascade" || (list === "workerCascade" && !hasActiveReserve)
          );
          const showNeutralReserveEmpty = !hasActive && list === "reserveCascade";
          return (
            <section key={list} aria-label={heading} className="flex min-w-0 flex-col gap-2">
              <h4 className="text-sm font-semibold">{heading}</h4>
              {showDestructiveNoActive ? (
                <p role="status" className="text-xs text-destructive">{labels.noActive}</p>
              ) : showNeutralReserveEmpty ? (
                <p role="status" className="text-xs text-muted-foreground">{reserveEmptyLabel}</p>
              ) : null}
              <ol className="flex flex-col gap-1.5">
                {entries.map((entry, index) => {
                  const model = byId.get(entry.modelId);
                  const name = model?.label ?? entry.modelId;
                  const quota = quotaByModel && Object.hasOwn(quotaByModel, entry.modelId) ? quotaByModel[entry.modelId] : undefined;
                  const usedPercent = quota ? usage.get(quota.poolKey) : undefined;
                  const usageLabel = usedPercent == null ? noReading : `${usedPercent}%`;
                  const reserveLabel = quota?.reservePercent == null ? noReading : `${quota.reservePercent}%`;
                  const effortOptions = effortOptionsFor(model, entry.reasoningEffort);
                  const effortValue = effectiveEffortValue(model, entry.reasoningEffort, effortOptions);
                  const speedOptions = speedOptionsFor(model, entry.serviceTier);
                  const staleFast = entry.serviceTier === "fast" && model?.supportedServiceTiers?.includes("fast") !== true;
                  const speedValue: CascadeServiceTier | undefined = speedOptions.length > 0
                    ? (entry.serviceTier ?? (speedOptions.includes("fast") ? "fast" : "default"))
                    : undefined;
                  return (
                    <li key={entry.modelId} className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-card/50 px-2 py-1.5 text-sm">
                      <div className="flex min-w-0 items-start gap-2">
                        <span className="mt-0.5 w-5 shrink-0 text-xs text-muted-foreground">{index + 1}</span>
                        <span data-testid="cascade-row-text" className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                          <span className="block font-medium">{name}</span>
                          {model ? <span className="block text-xs text-muted-foreground">{model.id}</span> : null}
                          {locale ? (
                            <span className="block text-xs text-muted-foreground">
                              {quota ? `${quota.poolKey} · ` : ""}Quota {usageLabel} · {pt ? "Reserva" : "Reserve"} {reserveLabel}
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <div data-testid="cascade-row-controls" className="flex min-w-0 flex-wrap items-center gap-1.5 pl-5">
                        {model ? <Badge>{model.lab}</Badge> : <Badge tone="high">{labels.unknownModel}</Badge>}
                        {list === "reviewerSubstitutes" && entry.enabled ? (
                          <Badge>{pt ? "Substituto" : "Substitute"}</Badge>
                        ) : null}
                        <select
                          aria-label={`${labels.reasoningEffort}: ${name}`}
                          className={compactSelectClass}
                          value={effortValue}
                          disabled={busy}
                          onChange={(event) => onSave(list, exportable(updateEntry(entries, index, { reasoningEffort: event.target.value })))}
                        >
                          {effortOptions.map((effort) => (
                            <option key={effort} value={effort}>
                              {effort === "auto" ? labels.effortAuto : effort}
                            </option>
                          ))}
                        </select>
                        {speedOptions.length > 0 && speedValue !== undefined ? (
                          <select
                            aria-label={`${labels.serviceTier}: ${name}`}
                            className={compactSelectClass}
                            value={speedValue}
                            disabled={busy}
                            onChange={(event) => onSave(list, exportable(updateEntry(entries, index, { serviceTier: event.target.value as CascadeServiceTier })))}
                          >
                            {speedOptions.map((tier) => (
                              <option key={tier} value={tier} disabled={tier === "fast" && staleFast}>
                                {tier === "fast" ? labels.speedFast : tier === "default" ? labels.speedDefault : labels.speedAuto}
                              </option>
                            ))}
                          </select>
                        ) : null}
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                          <input type="checkbox" role="switch" className="size-4 shrink-0 accent-primary"
                            aria-label={`${labels.enable}: ${name}`} checked={entry.enabled} disabled={busy}
                            onChange={() => onSave(list, exportable(toggleEntry(entries, index)))} />
                          <Button type="button" variant="ghost" size="sm" aria-label={`${labels.moveUp}: ${name}`}
                            disabled={busy || index === 0} onClick={() => onSave(list, exportable(moveEntry(entries, index, -1)))}>▲</Button>
                          <Button type="button" variant="ghost" size="sm" aria-label={`${labels.moveDown}: ${name}`}
                            disabled={busy || index === entries.length - 1} onClick={() => onSave(list, exportable(moveEntry(entries, index, 1)))}>▼</Button>
                          <Button type="button" variant="ghost" size="sm" aria-label={`${removeLabel}: ${name}`}
                            disabled={busy} onClick={() => onSave(list, exportable(entries.filter((_, i) => i !== index)))}>✕</Button>
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ol>
              <div className="flex flex-wrap gap-2">
                <select aria-label={`${labels.addModelSelect}: ${heading}`} className={selectClass} value={picked} disabled={busy || addable.length === 0}
                  onChange={(event) => setChosen((state) => ({ ...state, [list]: event.target.value }))}>
                  <option value="">{addable.length === 0 ? allModelsAddedLabel : labels.chooseModel}</option>
                  {addable.map((model) => <option key={model.id} value={model.id}>{model.label} ({model.provider}) · {model.lab}</option>)}
                </select>
                <Button type="button" variant="outline" size="sm" disabled={busy || picked === "" || entries.length >= MAX_CASCADE_ENTRIES}
                  aria-label={`${labels.addModel}: ${heading}`}
                  onClick={() => {
                    onSave(list, [...exportable(entries), { modelId: picked, enabled: true }]);
                    setChosen((state) => ({ ...state, [list]: "" }));
                  }}>{labels.addModel}</Button>
              </div>
            </section>
          );
        })}
      </div>
    </Panel>
  );
}
