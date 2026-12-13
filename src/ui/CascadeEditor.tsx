import { useState } from "react";
import { Button } from "../../components/ui/button";
import { moveEntry, toggleEntry, type CascadeList, type ViewCascadeEntry, type ViewCascades } from "../engine/cascade";
import { isCodingCatalogModel, isOrchestratorAliasModel, isUnversionedAliasModel } from "../engine/model-catalog";
import type { CatalogModel } from "../engine/types";
import { Badge, Panel, selectClass, type CatalogModelLike } from "./shared";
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
  busy: boolean;
  onSave: (list: CascadeList, entries: Array<{ modelId: string; enabled: boolean }>) => void;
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
  return list === "reviewerCascade" ? reviewerTiers.length > 0 : tiers.length > 0;
};

const exportable = (entries: readonly ViewCascadeEntry[]) => entries.map(({ modelId, enabled }) => ({ modelId, enabled }));

export function CascadeEditor({ cascades, source, models, selectableModels, labels, busy, onSave, onReset }: CascadeEditorProps) {
  const [chosen, setChosen] = useState<Partial<Record<CascadeList, string>>>({});
  const removeLabel = (labels as { remove?: string }).remove ?? "Remove";
  const reserveEmptyLabel = labels.reserveEmpty;
  const allModelsAddedLabel = labels.allModelsAdded;
  const byId = new Map(models.map((model) => [model.id, model]));
  const pool = selectableModels ?? models;
  const hasActiveReserve = cascades.reserveCascade.some(({ enabled }) => enabled);

  return (
    <Panel
      title={<span className="flex items-center gap-2">{labels.title}{source === "seed" ? <Badge>{labels.seed}</Badge> : null}</span>}
      description={labels.description}
      action={<Button type="button" variant="outline" size="sm" disabled={busy} onClick={onReset}>{labels.resetSeed}</Button>}
    >
      <div className="grid gap-4 @3xl:grid-cols-3" data-testid="cascade-editor">
        {LISTS.map(({ list, title }) => {
          const entries = cascades[list];
          const present = new Set(entries.map(({ modelId }) => modelId));
          const addable = pool.filter((model) => isEligibleForCascadeList(model, list) && !present.has(model.id));
          const picked = chosen[list] ?? "";
          const heading = labels[title];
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
                  return (
                    <li key={entry.modelId} className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-card/50 px-2 py-1.5 text-sm">
                      <span className="w-5 shrink-0 text-xs text-muted-foreground">{index + 1}</span>
                      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                        <span className="block">{name}</span>
                        {model ? <span className="block text-xs text-muted-foreground">{model.id}</span> : null}
                      </span>
                      {model ? <Badge>{model.lab}</Badge> : <Badge tone="high">{labels.unknownModel}</Badge>}
                      <input type="checkbox" role="switch" className="size-4 shrink-0 accent-primary"
                        aria-label={`${labels.enable}: ${name}`} checked={entry.enabled} disabled={busy}
                        onChange={() => onSave(list, exportable(toggleEntry(entries, index)))} />
                      <Button type="button" variant="ghost" size="sm" aria-label={`${labels.moveUp}: ${name}`}
                        disabled={busy || index === 0} onClick={() => onSave(list, exportable(moveEntry(entries, index, -1)))}>▲</Button>
                      <Button type="button" variant="ghost" size="sm" aria-label={`${labels.moveDown}: ${name}`}
                        disabled={busy || index === entries.length - 1} onClick={() => onSave(list, exportable(moveEntry(entries, index, 1)))}>▼</Button>
                      <Button type="button" variant="ghost" size="sm" aria-label={`${removeLabel}: ${name}`}
                        disabled={busy} onClick={() => onSave(list, exportable(entries.filter((_, i) => i !== index)))}>✕</Button>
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
                <Button type="button" variant="outline" size="sm" disabled={busy || picked === "" || entries.length >= 24}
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
