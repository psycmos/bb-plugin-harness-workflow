import { CargoContracts } from "./CargoContracts";
import { useId } from "react";
import { Button } from "../../components/ui/button";
import {
  GENERIC_INTAKE_ORDER_VALUES,
  GENERIC_INTAKE_STATUS_VALUES,
  INTAKE_TRIAGE_MODE_VALUES,
  executionPolicyFields,
  type GenericIntakeOrder,
  type GenericIntakeStatus,
  type IntakeTriageMode,
} from "../engine/model-catalog";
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
      <CargoContracts />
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
                        ) : key === "intakeTriageMode" ? (
                          <select id={inputId} disabled={editor.disabled} className={inputClass}
                            value={String(value)} aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => editor.edit("intakeTriageMode", event.currentTarget.value as IntakeTriageMode)}>
                            {INTAKE_TRIAGE_MODE_VALUES.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt === "off"
                                  ? t("Off", "Desligado")
                                  : opt === "shadow"
                                    ? t("Shadow (suggest only)", "Sombra (só sugere)")
                                    : t("Apply (classify automatically)", "Aplicar (classifica automaticamente)")}
                              </option>
                            ))}
                          </select>
                        ) : key === "genericIntakeOrder" ? (
                          <select id={inputId} disabled={editor.disabled} className={inputClass}
                            value={String(value)} aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => editor.edit("genericIntakeOrder", event.currentTarget.value as GenericIntakeOrder)}>
                            {GENERIC_INTAKE_ORDER_VALUES.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt === "priority_then_oldest"
                                  ? t("Priority, then oldest first", "Prioridade e depois data (mais antiga primeiro)")
                                  : opt === "oldest_first"
                                    ? t("Oldest first", "Só data (mais antiga primeiro)")
                                    : t("Priority, then newest first", "Prioridade e depois data (mais recente primeiro)")}
                              </option>
                            ))}
                          </select>
                        ) : key === "genericIntakeStatuses" ? (
                          <div id={inputId} className="flex flex-wrap gap-2 pt-1" role="group" aria-label={label} aria-describedby={description}>
                            {GENERIC_INTAKE_STATUS_VALUES.map((status) => {
                              const current = Array.isArray(value) ? (value as GenericIntakeStatus[]) : [];
                              const checked = current.includes(status);
                              return (
                                <label key={status} className="inline-flex items-center gap-1.5 text-xs">
                                  <input type="checkbox" disabled={editor.disabled} className="size-3.5 accent-primary"
                                    checked={checked}
                                    onChange={(event) => {
                                      const next = event.currentTarget.checked
                                        ? [...new Set([...current, status])]
                                        : current.filter((item) => item !== status);
                                      editor.edit("genericIntakeStatuses", next);
                                    }} />
                                  <span>{status}</span>
                                </label>
                              );
                            })}
                          </div>
                        ) : key === "genericIntakeLabel" ? (
                          <input id={inputId} disabled={editor.disabled} type="text" className={inputClass}
                            value={String(value ?? "")} aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => editor.edit("genericIntakeLabel", event.currentTarget.value)} />
                        ) : key === "genericIntakeCutoffAt" ? (
                          <input id={inputId} disabled={editor.disabled} type="text" className={inputClass}
                            placeholder="2026-12-18T00:00:00Z"
                            value={value === null ? "" : String(value)} aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => {
                              const raw = event.currentTarget.value.trim();
                              editor.edit("genericIntakeCutoffAt", raw === "" ? null : raw);
                            }} />
                        ) : key === "genericIntakeAllowedRoots" || key === "genericIntakeDeniedRoots" ? (
                          <textarea id={inputId} disabled={editor.disabled} rows={3} className={inputClass}
                            value={Array.isArray(value) ? value.join("\n") : ""}
                            aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => {
                              const lines = event.currentTarget.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
                              editor.edit(key, lines);
                            }} />
                        ) : (
                          <input id={inputId} disabled={editor.disabled} type="number" className={inputClass} required
                            value={typeof value === "number" && !Number.isNaN(value) ? value : ""}
                            step={key === "intakeConfidenceMin" || key === "intakeTriageConfidenceMin" ? "any" : 1}
                            min={"minValue" in field ? field.minValue ?? undefined : undefined}
                            max={"maxValue" in field ? field.maxValue ?? undefined : undefined}
                            aria-invalid={error ? true : undefined} aria-describedby={description}
                            onChange={(event) => editor.edit(key, event.currentTarget.valueAsNumber as never)} />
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
