import { CargoCards } from "./CargoCards";
import { useCallback, useId, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { RoleId } from "../engine/index";
import { CascadeEditor, isCodingModelLike } from "./CascadeEditor";
import type { CascadeEntry, Cascades, CascadeList, ViewCascades } from "../engine/cascade";
import { executionPolicyFields } from "../engine/model-catalog";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import { guideFor, orderedGuide, RoleGuideModal } from "./RoleGuideModal";
import { RoleSkillsEditor, type ResolvedSkill, type SkillOption } from "./SkillEditors";
import {
  Badge,
  Panel,
  inputClass,
  modelLabel,
  pick,
  selectClass,
  useHarness,
  useExecutionPolicyEditor,
  useT,
  type CatalogModelLike,
  type Locale,
  type Messages,
  type OverrideRoleId,
  type PendingCatalogOverride,
} from "./shared";

export const DEFAULT_SKILL_ROLES = ["worker", "reviewer", "integrator", "planner"] as const;

export interface RoleSkillsController {
  roles?: readonly string[];
  revision: number;
  available: readonly SkillOption[];
  selectedByRole: Readonly<Record<string, readonly string[]>>;
  resolvedByRole?: Readonly<Record<string, readonly ResolvedSkill[]>>;
  unavailable?: boolean;
  busy?: boolean;
  error?: string | null;
  onSave: (role: string, selected: string[], expectedRevision: number) => void;
  onPreview?: (role: string, draft: string[]) => void;
}

export interface TeamRoleSkillsSectionProps {
  locale: Locale;
  m: Messages;
  controller?: RoleSkillsController;
}

export function TeamRoleSkillsSection({ m, controller }: TeamRoleSkillsSectionProps) {
  const roles = controller?.roles && controller.roles.length > 0 ? controller.roles : DEFAULT_SKILL_ROLES;
  const [selectedRole, setSelectedRole] = useState<string>(roles[0]!);
  const activeRole = roles.includes(selectedRole) ? selectedRole : roles[0]!;
  return (
    <div data-testid="team-role-skills-section">
      <Panel title={m.skillEditors.roleTitle}>
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={m.teamAndTemplates.role}>
            {roles.map((role) => {
              const active = role === activeRole;
              return (
                <Button
                  key={role}
                  type="button"
                  size="sm"
                  variant={active ? "default" : "outline"}
                  aria-pressed={active}
                  onClick={() => setSelectedRole(role)}
                >
                  {role}
                </Button>
              );
            })}
          </div>
          {controller?.error ? <p role="alert" className="text-xs text-destructive">{controller.error}</p> : null}
          <RoleSkillsEditor
            role={activeRole}
            revision={controller?.revision ?? 0}
            available={controller?.available ?? []}
            selected={controller?.selectedByRole[activeRole] ?? []}
            resolved={controller?.resolvedByRole?.[activeRole] ?? []}
            unavailable={controller ? (controller.unavailable ?? false) : true}
            busy={controller?.busy ?? false}
            labels={m.skillEditors}
            onSave={(selected, expectedRevision) => controller?.onSave(activeRole, selected, expectedRevision)}
            onPreview={controller?.onPreview ? (draft) => controller.onPreview!(activeRole, draft) : undefined}
          />
        </div>
      </Panel>
    </div>
  );
}

const CATALOG_MANAGED_ROLES = new Set<OverrideRoleId>([
  "coordinator",
  "integrator",
  "reviewer",
  "worker",
  "triager",
  "arbiter",
]);
const CASCADE_EDITABLE_ROLES = new Set<OverrideRoleId>(["worker", "reviewer"]);

const roleCellClass = "block min-w-0 p-0 @3xl:table-cell @3xl:px-4 @3xl:py-2.5 @3xl:align-top";
const cardLabelClass = "mb-1 block text-[11px] font-medium uppercase tracking-wide text-muted-foreground @3xl:hidden";
const numericPolicyFields = ["batchMinTasks", "batchMaxTasks", "batchMaxWaitMinutes", "maxReworkAttempts"] as const;
const intakePolicyFields = ["intakeBatchSize", "intakeMaxWaitMinutes"] as const;
interface CascadeState {
  cascades: ViewCascades | null;
  cascadeRevision: number;
  cascadeSource: "stored" | "seed" | "invalid";
  cascadeSelectableModels?: readonly CatalogModelLike[];
  cascadeQuotaByModel?: Parameters<typeof CascadeEditor>[0]["quotaByModel"];
}
type CascadeRpc = Pick<typeof rpcContract, "team_set_cascade" | "team_reset_cascades">;

export function TeamTemplatesTab({ roleSkills }: { roleSkills?: RoleSkillsController } = {}) {
  const { rpc, locale, m, team, setTeam, report, overview } = useHarness();
  const cascadeRpc = useRpc<CascadeRpc>();
  const t = useT(locale);
  const [guideRole, setGuideRole] = useState<RoleId | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [pendingCatalogOverrides, setPendingCatalogOverrides] = useState<PendingCatalogOverride[] | null>(null);
  const reviewNoteId = useId();
  const policyLabels = m.teamAndTemplates.executionPolicy;
  const editor = useExecutionPolicyEditor();
  const { policy } = editor;

  // `reload` re-reads the team after a write that does not return the cascade revision,
  // so the next cascade edit never carries a stale expectedRevision.
  const run = async <T,>(key: string, call: Promise<T>, apply: (value: T) => void, reload = false) => {
    if (busy !== null) return;
    setBusy(key);
    try {
      apply(await call);
      if (reload) setTeam(await rpc.call("team_get", null));
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(null);
    }
  };
  const applyTemplate = (templateId: string, clearOverrides = false) =>
    run(
      clearOverrides ? `template:${templateId}:clear` : `template:${templateId}`,
      rpc.call("team_apply_template", clearOverrides ? { templateId, clearOverrides: true } : { templateId }),
      (value) => {
        setPendingCatalogOverrides(value.pendingCatalogOverrides ?? []);
        setTeam((current) => current === null ? current : { ...current, ...value });
      },
      true,
    );
  const setOverride = (role: OverrideRoleId, modelId: string | null) =>
    run(`override:${role}`, rpc.call("team_set_override", { role, modelId }), (value) => setTeam((current) => current === null ? current : { ...current, ...value }), true);
  const cascadeState = team !== null && "cascades" in team ? (team as unknown as CascadeState) : null;
  const applyCascade = (value: { cascades: Cascades; cascadeRevision: number; cascadeSource: "stored" | "seed" }) =>
    setTeam((current) => current === null ? current : { ...current, ...value });
  const saveCascade = (list: CascadeList, entries: CascadeEntry[]) => {
    if (cascadeState === null) return;
    return run(`cascade:${list}`, cascadeRpc.call("team_set_cascade", {
      list, entries, expectedRevision: cascadeState.cascadeRevision,
    }), applyCascade);
  };
  const resetCascades = () => run("cascade:reset", cascadeRpc.call("team_reset_cascades", null), applyCascade);

  const openGuide = (roleId: RoleId | null) => {
    setGuideRole(roleId);
    setGuideOpen(true);
  };
  const closeGuide = useCallback(() => setGuideOpen(false), []);
  const templates = team?.templates ?? [];
  const allModels = team?.models ?? [];
  const currentRoleModelIds = new Set<string>([
    ...Object.values(team?.roleOverrides ?? {}),
    ...Object.values(templates.find((item) => item.id === team?.activeTemplateId)?.roles ?? {}),
  ].filter((id): id is string => typeof id === "string"));
  const models = allModels.filter((model) => isCodingModelLike(model) || currentRoleModelIds.has(model.id));
  const catalogModels = models.filter((model) => model.dynamic !== true);
  const dynamicModels = models.filter((model) => model.dynamic === true);
  const roleCascadeOptions = cascadeState?.cascadeSelectableModels ?? models;
  const modelOptions = (entries: readonly CatalogModelLike[]) => entries.map((model) => (
    <option key={model.id} value={model.id}>{modelLabel(model, locale)}</option>
  ));
  const templateDefaultLabel = t("Template default", "Omissão do template");
  const actionsLabel = t("Actions", "Acções");
  const activeTemplate = templates.find((item) => item.id === team?.activeTemplateId);
  const guide = team?.roleGuide ?? [];
  const roles = orderedGuide(guide).map(({ id }) => id);
  const catalogStatus = team?.catalog;
  const hasReadOnlyCatalog = catalogStatus !== undefined;
  const activePendingOverrides = pendingCatalogOverrides ?? team?.pendingCatalogOverrides ?? [];
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto" data-testid="tab-team">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{m.teamAndTemplates.roleGuideTitle}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy !== null || team === null}
            onClick={() => {
              if (team !== null) void applyTemplate(team.activeTemplateId, true);
            }}
          >
            {m.teamAndTemplates.clearRoleOverrides}
          </Button>
          <Button variant="outline" size="sm" onClick={() => openGuide(null)} aria-label={m.teamAndTemplates.openRoleGuide}>
            <Icon name="Info" className="size-4" />
            {m.teamAndTemplates.roleGuideButton}
          </Button>
        </div>
      </div>
      <section aria-label={m.teamAndTemplates.selectTemplate} className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-3">
        {templates.map((template) => {
          const isActive = template.id === team?.activeTemplateId;
          return (
            <button
              key={template.id}
              type="button"
              onClick={() => applyTemplate(template.id)}
              disabled={busy !== null || isActive}
              aria-pressed={isActive}
              className={cn(
                "flex min-w-0 flex-col items-start gap-2 break-words [overflow-wrap:anywhere] rounded-lg border bg-card p-4 text-left transition-colors hover:bg-state-hover disabled:cursor-default disabled:hover:bg-card",
                isActive ? "border-foreground" : "border-border",
              )}
            >
              <span className="flex w-full flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">{pick(locale, template.name)}</span>
                <Badge>{pick(locale, template.badge)}</Badge>
                {isActive ? (
                  <Badge className="bg-primary/15 text-primary">{t("Active", "Activo")}</Badge>
                ) : null}
              </span>
              <span className="text-xs text-muted-foreground">{pick(locale, template.description)}</span>
              <span className="text-xs text-muted-foreground">{t("Profile", "Perfil")}: {template.profile}</span>
            </button>
          );
        })}
      </section>
      <Panel title={policyLabels.title}>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!editor.invalid && editor.dirty) void editor.save();
        }} noValidate className="space-y-4">
          <fieldset disabled={editor.disabled || busy !== null} className="space-y-4">
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" role="switch" className="size-4 shrink-0 accent-primary"
                  aria-describedby={reviewNoteId} checked={policy.dualReview}
                  onChange={(event) => {
                    const dualReview = event.currentTarget.checked;
                    editor.edit("dualReview", dualReview);
                  }} />
                {policyLabels.dualReview}
              </label>
              <p id={reviewNoteId} className="text-xs text-muted-foreground">{policyLabels.reviewNote}</p>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" role="switch" className="size-4 shrink-0 accent-primary"
                  checked={policy.dualReviewOnRework}
                  onChange={(event) => {
                    const dualReviewOnRework = event.currentTarget.checked;
                    editor.edit("dualReviewOnRework", dualReviewOnRework);
                  }} />
                {policyLabels.dualReviewOnRework}
              </label>
            </div>
            <div
              data-testid="max-slots-guard-notice"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
            >
              <span>
                <strong className="font-medium text-foreground">{policyLabels.maxSlots}:</strong>{" "}
                {m.capacityAndGuard.movedToGuardNotice}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => document.getElementById("tab-guard")?.click()}
              >
                {m.capacityAndGuard.openCapacityGuard}
              </Button>
            </div>
            <div className="grid gap-3 @xl:grid-cols-2">
              {numericPolicyFields.map((field) => (
                <label key={field} className="flex min-w-0 flex-col gap-1 text-sm font-medium">
                  {policyLabels[field]}
                  <input type="number" step={1} required className={inputClass}
                    min={executionPolicyFields.shape[field].minValue ?? undefined}
                    max={executionPolicyFields.shape[field].maxValue ?? undefined}
                    value={Number.isNaN(policy[field]) ? "" : policy[field]}
                    onChange={(event) => {
                      const value = event.currentTarget.valueAsNumber;
                      editor.edit(field, value);
                    }} />
                </label>
              ))}
            </div>
            <h4 className="text-sm font-semibold">{policyLabels.intakeTitle}</h4>
            <div className="grid gap-3 @xl:grid-cols-2">
              {intakePolicyFields.map((field) => (
                <label key={field} className="flex min-w-0 flex-col gap-1 text-sm font-medium">
                  {policyLabels[field]}
                  <input type="number" step={1} required className={inputClass}
                    min={executionPolicyFields.shape[field].minValue ?? undefined}
                    max={executionPolicyFields.shape[field].maxValue ?? undefined}
                    value={Number.isNaN(policy[field]) ? "" : policy[field]}
                    onChange={(event) => {
                      const value = event.currentTarget.valueAsNumber;
                      editor.edit(field, value);
                    }} />
                </label>
              ))}
            </div>
            {Object.entries(editor.errors).map(([field, message]) => (
              <p key={field} role="alert" className="text-sm text-destructive">
                {m.parametersAndContracts.parameters[field as keyof typeof policy].label} — {message}
              </p>
            ))}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={editor.invalid || !editor.dirty}>{m.common.save}</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => void editor.reset()}>
                {policyLabels.reset}
              </Button>
            </div>
          </fieldset>
        </form>
      </Panel>
      {cascadeState !== null && cascadeState.cascadeSource === "invalid" ? (
        <Panel
          title={m.teamAndTemplates.cascade.title}
          action={<Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void resetCascades()}>
            {m.teamAndTemplates.cascade.resetSeed}
          </Button>}
        >
          <p role="alert" className="text-sm text-destructive">{m.teamAndTemplates.cascade.invalidNotice}</p>
        </Panel>
      ) : null}
      {cascadeState !== null && cascadeState.cascades !== null && team !== null ? (
        <CascadeEditor
          cascades={cascadeState.cascades}
          source={cascadeState.cascadeSource === "stored" ? "stored" : "seed"}
          models={team.models}
          selectableModels={cascadeState.cascadeSelectableModels}
          labels={m.teamAndTemplates.cascade}
          locale={locale}
          quotaByModel={cascadeState.cascadeQuotaByModel}
          poolCapacity={overview?.poolCapacity}
          busy={busy !== null}
          onSave={(list, entries) => void saveCascade(list, entries)}
          onReset={() => void resetCascades()}
        />
      ) : null}
      <Panel
        title={m.teamAndTemplates.models}
        description={m.teamAndTemplates.roleGuideDescription}
        action={catalogStatus !== undefined && catalogStatus.state === "ok" ? (
          <Badge>{m.teamAndTemplates.catalogStatusOk}</Badge>
        ) : undefined}
        bodyClassName="p-0"
      >
        {catalogStatus !== undefined && catalogStatus.state !== "ok" ? (
          <div
            role="alert"
            className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <Icon name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1 break-words">
              <div className="font-medium">
                {m.teamAndTemplates.catalogStatusError} ({catalogStatus.state})
              </div>
              {catalogStatus.error !== null ? (
                <div className="mt-0.5 text-xs">{catalogStatus.error}</div>
              ) : null}
            </div>
          </div>
        ) : null}
        {activePendingOverrides.length > 0 ? (
          <div role="status" className="mx-4 mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            <div className="font-medium text-foreground">{m.teamAndTemplates.pendingCatalogOverridesTitle}</div>
            <p className="mt-0.5 text-muted-foreground">{m.teamAndTemplates.pendingCatalogOverridesNote}</p>
            <ul className="mt-1.5 space-y-1">
              {activePendingOverrides.map((item) => {
                const roleEntry = guideFor(guide, item.role);
                return (
                  <li key={`${item.role}:${item.modelId}`} className="flex flex-wrap items-center gap-1.5 break-words [overflow-wrap:anywhere]">
                    <span className="font-medium text-foreground">{pick(locale, roleEntry.title)}</span>
                    <span className="text-muted-foreground">({item.role})</span>
                    <span className="text-muted-foreground">→</span>
                    <code className="rounded bg-muted px-1 py-0.5 text-[11px] text-foreground">{item.modelId}</code>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        <table role="table" className="block w-full text-sm @3xl:table @3xl:table-fixed">
          <thead role="rowgroup" className="sr-only @3xl:not-sr-only">
            <tr role="row" className="border-b border-border text-left text-xs text-muted-foreground">
              <th role="columnheader" scope="col" className="px-4 py-2 font-medium">{m.teamAndTemplates.role}</th>
              <th role="columnheader" scope="col" className="px-4 py-2 font-medium @3xl:w-1/3">{m.teamAndTemplates.model}</th>
              <th role="columnheader" scope="col" className="px-4 py-2 font-medium">{templateDefaultLabel}</th>
              <th role="columnheader" scope="col" className="px-4 py-2 font-medium @3xl:w-1/5">{actionsLabel}</th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="grid gap-3 p-3 @3xl:table-row-group @3xl:p-0">
            {roles.map((roleId) => {
              const entry = guideFor(guide, roleId);
              const override = team?.roleOverrides[roleId as OverrideRoleId] ?? null;
              const defaultId = activeTemplate?.roles[roleId as OverrideRoleId] ?? null;
              const currentId = override ?? defaultId;
              const current = team?.models.find((model) => model.id === currentId);
              const hasOwnCascade = roleId === "director" || roleId === "planner";
              const isManual = roleId === "firstMate" || entry.manualOnly === true;
              const isCatalogManaged = !isManual && hasReadOnlyCatalog && CATALOG_MANAGED_ROLES.has(roleId as OverrideRoleId);
              return (
                <tr
                  key={roleId}
                  role="row"
                  className={cn(
                    "grid min-w-0 gap-2.5 rounded-lg border border-border bg-card/50 p-3 @3xl:table-row @3xl:rounded-none @3xl:border-0 @3xl:border-b @3xl:bg-transparent @3xl:p-0 last:@3xl:border-b-0",
                    roleId === "firstMate" && "bg-primary/5 @3xl:bg-primary/5",
                  )}
                >
                  <td role="cell" className={roleCellClass}>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openGuide(roleId)}
                        aria-label={`${m.teamAndTemplates.openRoleGuide}: ${pick(locale, entry.title)}`}
                        title={m.teamAndTemplates.openRoleGuide}
                        className="inline-flex size-8 shrink-0 sm:size-7 items-center justify-center rounded-full border border-border text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      >
                        {m.teamAndTemplates.roleGuideButton}
                      </button>
                      <div className="min-w-0 break-words [overflow-wrap:anywhere]">
                        <div className="font-medium">{pick(locale, entry.title)}</div>
                        <div className="text-xs text-muted-foreground">{roleId === "director"
                          ? t("Successor model", "Modelo para a sucessão") : roleId}</div>
                      </div>
                    </div>
                  </td>
                  <td role="cell" className={roleCellClass}>
                    <span aria-hidden="true" className={cardLabelClass}>{m.teamAndTemplates.model}</span>
                    {isManual ? (
                      <span className="text-xs text-muted-foreground">{t("Manual selection", "Selecção manual")}</span>
                    ) : isCatalogManaged ? (
                      <div className="flex flex-col items-start gap-1 break-words [overflow-wrap:anywhere]">
                        <span className="text-sm font-medium text-foreground">
                          {current !== undefined ? modelLabel(current, locale) : (currentId ?? "–")}
                        </span>
                        <Badge>{m.teamAndTemplates.catalogReadOnlyBadge}</Badge>
                      </div>
                    ) : (
                      <select
                        aria-label={`${m.teamAndTemplates.selectModel}: ${pick(locale, entry.title)}`}
                        className={selectClass}
                        value={currentId ?? ""}
                        disabled={busy !== null}
                        onChange={(event) => setOverride(roleId as OverrideRoleId, event.target.value || null)}
                      >
                        {hasOwnCascade ? <option value="">{t("No model selected", "Sem modelo escolhido")}</option> : null}
                        {currentId !== null && (current === undefined || (hasOwnCascade && !roleCascadeOptions.some(({ id }) => id === currentId))) ? (
                          <option value={currentId}>{currentId}</option>
                        ) : null}
                        {hasOwnCascade ? modelOptions(roleCascadeOptions) : catalogModels.length > 0 && dynamicModels.length > 0 ? (
                          <>
                            <optgroup label={t("Catalog", "Catálogo")}>{modelOptions(catalogModels)}</optgroup>
                            <optgroup label={t("ACP / Dynamic", "ACP / Dinâmico")}>{modelOptions(dynamicModels)}</optgroup>
                          </>
                        ) : modelOptions(models)}
                      </select>
                    )}
                    {current !== undefined && current.dynamic === true ? (
                      <span className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <Icon name="Sparkles" className="size-3" />
                        {t("ACP / Dynamic", "ACP / Dinâmico")}
                      </span>
                    ) : null}
                  </td>
                  <td role="cell" className={cn(roleCellClass, "break-words [overflow-wrap:anywhere] text-xs text-muted-foreground")}>
                    <span aria-hidden="true" className={cardLabelClass}>{templateDefaultLabel}</span>
                    {defaultId ?? "–"}
                  </td>
                  <td role="cell" className={cn(roleCellClass, "break-words [overflow-wrap:anywhere]")}>
                    <span aria-hidden="true" className={cardLabelClass}>{actionsLabel}</span>
                    {isManual ? (
                      <span className="text-xs text-muted-foreground">{m.teamAndTemplates.manualFirstMateWarning}</span>
                    ) : isCatalogManaged ? (
                      <span className="text-xs text-muted-foreground">
                        {CASCADE_EDITABLE_ROLES.has(roleId as OverrideRoleId)
                          ? m.teamAndTemplates.catalogManagedCascadeHint
                          : m.teamAndTemplates.catalogManagedAction}
                      </span>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy !== null || override === null}
                        onClick={() => setOverride(roleId as OverrideRoleId, null)}
                      >
                        {m.common.reset}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="px-4 pb-3 text-xs text-muted-foreground">{m.teamAndTemplates.manualFirstMateWarning}</p>
      </Panel>
      <CargoCards roleSkills={roleSkills} />
      <TeamRoleSkillsSection locale={locale} m={m} controller={roleSkills} />
      {guideOpen ? (
        <RoleGuideModal
          open
          onClose={closeGuide}
          initialRoleId={guideRole}
          locale={locale}
          m={m}
          guide={guide}
          effectivePolicy={team?.effectivePolicy ?? {}}
        />
      ) : null}
    </div>
  );
}

