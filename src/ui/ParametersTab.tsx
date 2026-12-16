import { useId } from "react";
import { Button } from "../../components/ui/button";
import { executionPolicyFields } from "../engine/model-catalog";
import type { ParameterSectionId } from "../i18n/types";
import {
  InfoDisclosure,
  Panel,
  inputClass,
  useExecutionPolicyEditor,
  useHarness,
  useT,
} from "./shared";

const keys = executionPolicyFields.keyof().options;
const GUARD_MANAGED_KEYS = new Set<string>(["maxSlots", "intakeAutoLaunch"]);

export function ParametersTab() {
  const { m, locale } = useHarness();
  const t = useT(locale);
  const id = useId();
  const editor = useExecutionPolicyEditor();
  const { sections, parameters, findingsContract, securityInvariants, reset } = m.parametersAndContracts;
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto" data-testid="tab-parameters">
      <form noValidate onSubmit={(event) => {
        event.preventDefault();
        if (!editor.disabled && !editor.invalid && editor.dirty) void editor.save();
      }}>
        <div className="space-y-4">
          {(Object.keys(sections) as ParameterSectionId[]).map((section) => (
            <section key={section} aria-label={sections[section]}>
              <Panel title={<h2>{sections[section]}</h2>}>
                {section === "findingsQuality" ? (
                  <aside className="mb-4 space-y-1 break-words rounded-md border border-primary/30 bg-primary/10 p-3 text-sm">
                    <h3 className="font-semibold">{t("Findings contract", "Contrato de achados")}</h3>
                    <p>{findingsContract}</p>
                  </aside>
                ) : null}
                <div className="grid gap-3 @xl:grid-cols-2">
                  {keys.filter((key) => parameters[key].section === section).map((key) => {
                    const { label, unit, help } = parameters[key];
                    const value = editor.policy[key];
                    const field = executionPolicyFields.shape[key];
                    const inputId = `${id}-${key}`;
                    const error = editor.errors[key];
                    const guardManaged = GUARD_MANAGED_KEYS.has(key);
                    const description = [unit ? `${inputId}-unit` : null, error ? `${inputId}-error` : null]
                      .filter(Boolean).join(" ") || undefined;
                    return (
                      <div key={key} className="min-w-0 rounded-md border border-border p-3" data-testid={guardManaged ? `guard-managed-${key}` : undefined}>
                        <InfoDisclosure label={label}
                          heading={guardManaged
                            ? <span className="text-sm font-medium">{label}</span>
                            : <label htmlFor={inputId} className="text-sm font-medium">{label}</label>}>
                          <dl className="space-y-2">
                            {([
                              ["contract", t("Contract", "Contrato")],
                              ["raise", t("Raise", "Aumentar")],
                              ["lower", t("Lower", "Diminuir")],
                              ["alerts", t("Alerts", "Alertas")],
                            ] as const).map(([part, heading]) => (
                              <div key={part}><dt className="font-semibold">{heading}</dt><dd>{help[part]}</dd></div>
                            ))}
                          </dl>
                        </InfoDisclosure>
                        {unit ? <p id={`${inputId}-unit`} className="mb-1 text-xs text-muted-foreground">{unit}</p> : null}
                        {guardManaged ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground">
                            <span>{m.capacityAndGuard.movedToGuardNotice}</span>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => document.getElementById("tab-guard")?.click()}
                            >
                              {m.capacityAndGuard.openCapacityGuard}
                            </Button>
                          </div>
                        ) : typeof value === "boolean" ? (
                          <input id={inputId} disabled={editor.disabled} type="checkbox" role="switch" className="size-4 accent-primary"
                            checked={value} aria-describedby={description}
                            onChange={(event) => editor.edit(key, event.currentTarget.checked)} />
                        ) : (
                          <input id={inputId} disabled={editor.disabled} type="number" className={inputClass} required
                            value={Number.isNaN(value) ? "" : value}
                            step={key === "intakeConfidenceMin" ? "any" : 1}
                            min={"minValue" in field ? field.minValue ?? undefined : undefined}
                            max={"maxValue" in field ? field.maxValue ?? undefined : undefined}
                            aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => editor.edit(key, event.currentTarget.valueAsNumber)} />
                        )}
                        {error ? <p id={`${inputId}-error`} role="alert" className="mt-1 text-xs text-destructive">{error}</p> : null}
                      </div>
                    );
                  })}
                </div>
              </Panel>
            </section>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={editor.disabled || !editor.dirty || editor.invalid}>{m.common.save}</Button>
            <Button type="button" variant="outline" size="sm" disabled={editor.disabled} onClick={() => void editor.reset()}>{reset}</Button>
          </div>
        </div>
      </form>
      <section aria-label={securityInvariants.title}>
        <Panel title={<h2>{securityInvariants.title}</h2>}>
          <ul className="space-y-2">
            {Object.entries(securityInvariants.items).map(([key, { label, help }]) => (
              <li key={key} className="rounded-md border border-border p-2 text-sm">
                <InfoDisclosure label={label} heading={<span className="font-medium">{label}</span>}>{help}</InfoDisclosure>
              </li>
            ))}
          </ul>
        </Panel>
      </section>
    </div>
  );
}
