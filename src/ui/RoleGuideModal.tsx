import { useRef, useState } from "react";
import type { RoleId } from "../engine/index";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import {
  ROLES,
  Modal,
  pick,
  type EffectivePolicy,
  type Locale,
  type Messages,
  type RoleGuideEntry,
} from "./shared";

const FALLBACK_TITLE: Record<RoleId, { en: string; pt: string }> = {
  firstMate: { en: "FirstMate", pt: "FirstMate" },
  coordinator: { en: "Coordinator", pt: "Coordenador" },
  integrator: { en: "Integrator", pt: "Integrador" },
  reviewer: { en: "Reviewer", pt: "Revisor" },
  worker: { en: "Worker", pt: "Executor" },
  triager: { en: "Triager", pt: "Triagem" },
  arbiter: { en: "Arbiter", pt: "Árbitro" },
};

export function guideFor(guide: RoleGuideEntry[], roleId: RoleId): RoleGuideEntry {
  return guide.find((entry) => entry.id === roleId) ?? {
    id: roleId,
    order: 0,
    title: FALLBACK_TITLE[roleId],
    subtitle: { en: "", pt: "" },
    responsibility: { en: "", pt: "" },
    recommendation: { en: "", pt: "" },
    guarantees: { en: "", pt: "" },
  };
}

export function RoleGuideModal({
  open,
  onClose,
  initialRoleId,
  locale,
  m,
  guide,
  effectivePolicy,
}: {
  open: boolean;
  onClose: () => void;
  initialRoleId: RoleId | null;
  locale: Locale;
  m: Messages;
  guide: RoleGuideEntry[];
  effectivePolicy: Partial<EffectivePolicy>;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<RoleId>(initialRoleId ?? "firstMate");
  const active = selected;
  const entry = guideFor(guide, active);
  const model = effectivePolicy[active as keyof EffectivePolicy];
  const sections: Array<{ key: "subtitle" | "responsibility" | "recommendation" | "guarantees"; title: string }> = [
    { key: "subtitle", title: locale === "pt" ? "Resumo" : "Summary" },
    { key: "responsibility", title: locale === "pt" ? "Responsabilidade" : "Responsibility" },
    { key: "recommendation", title: locale === "pt" ? "Recomendação" : "Recommendation" },
    { key: "guarantees", title: locale === "pt" ? "Garantias" : "Guarantees" },
  ];
  const modelSections: Array<{ key: "usageNote" | "whenToUse" | "whenNotToUse"; title: string }> = [
    { key: "usageNote", title: locale === "pt" ? "Nota de utilização" : "Usage note" },
    { key: "whenToUse", title: locale === "pt" ? "Quando usar" : "When to use" },
    { key: "whenNotToUse", title: locale === "pt" ? "Quando não usar" : "When not to use" },
  ];
  return (
    <Modal open={open} onClose={onClose} titleId="role-guide-title" initialFocus={closeButton}>
      <div className="flex items-start justify-between gap-4 break-words [overflow-wrap:anywhere]">
        <div className="min-w-0">
          <h2 id="role-guide-title" className="text-base font-semibold leading-none">
            {m.teamAndTemplates.roleGuideTitle}
          </h2>
          <p className="mt-1.5 text-sm text-muted-foreground">{m.teamAndTemplates.roleGuideDescription}</p>
        </div>
        <Button ref={closeButton} variant="ghost" size="icon" className="size-9 shrink-0" onClick={onClose} aria-label={m.common.close}>
          <Icon name="X" className="size-4" />
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
        <nav className="flex min-w-0 flex-row gap-1 overflow-x-auto overscroll-x-contain pb-1 sm:flex-col" aria-label={m.teamAndTemplates.roleGuideTitle}>
          {ROLES.map((roleId) => {
            const item = guideFor(guide, roleId);
            const isActive = roleId === active;
            return (
              <button
                key={roleId}
                type="button"
                onClick={() => setSelected(roleId)}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "flex min-h-9 shrink-0 items-center gap-2 break-words [overflow-wrap:anywhere] rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover",
                  isActive ? "bg-state-active font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <Icon name="Info" className="size-3.5 shrink-0" />
                <span className="min-w-0">{pick(locale, item.title)}</span>
              </button>
            );
          })}
        </nav>
        <div className="min-w-0 space-y-3 break-words [overflow-wrap:anywhere]">
          <div>
            <h3 className="text-sm font-semibold">{pick(locale, entry.title)}</h3>
            {entry.manualOnly === true || active === "firstMate" ? (
              <p className="mt-1 text-xs text-muted-foreground">{m.teamAndTemplates.manualFirstMateWarning}</p>
            ) : null}
          </div>
          {sections.map(({ key, title }) =>
            entry[key].en === "" && entry[key].pt === "" ? null : (
              <div key={key}>
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</div>
                <p className="mt-0.5 text-sm">{pick(locale, entry[key])}</p>
              </div>
            ),
          )}
          {model === undefined ? null : (
            <div className="rounded-md border border-border bg-muted/50 p-3">
              <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {m.teamAndTemplates.model}
              </div>
              <div className="mt-0.5 text-sm font-medium">
                {model.label}
                <span className="ml-2 font-normal text-muted-foreground">
                  {model.lab} · {model.modelClass}
                  {model.dynamic === true ? ` · ${locale === "pt" ? "ACP / Dinâmico" : "ACP / Dynamic"}` : ""}
                </span>
              </div>
              {modelSections.map(({ key, title }) => (
                <p key={key} className="mt-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{title}: </span>
                  {pick(locale, model[key])}
                </p>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
