import { useCallback, useId, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { RoleId } from "../engine/index";
import { CascadeEditor } from "./CascadeEditor";
import type { Cascades, CascadeList, ViewCascades } from "../engine/cascade";
import { DEFAULT_EXECUTION_POLICY, executionPolicyFields, executionPolicySchema, type ExecutionPolicy } from "../engine/model-catalog";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import { guideFor, RoleGuideModal } from "./RoleGuideModal";
import {
  Badge,
  Panel,
  inputClass,
  modelLabel,
  ROLES,
  pick,
  selectClass,
  useHarness,
  useT,
  type OverrideRoleId,
} from "./shared";

const roleCellClass = "block min-w-0 p-0 @3xl:table-cell @3xl:px-4 @3xl:py-2.5 @3xl:align-top";
const cardLabelClass = "mb-1 block text-[11px] font-medium uppercase tracking-wide text-muted-foreground @3xl:hidden";
const numericPolicyFields = ["maxSlots", "batchMinTasks", "batchMaxTasks", "batchMaxWaitMinutes", "maxReworkAttempts"] as const;
const intakePolicyFields = ["intakeBatchSize", "intakeMaxWaitMinutes"] as const;
interface CascadeState { cascades: ViewCascades | null; cascadeRevision: number; cascadeSource: "stored" | "seed" | "invalid" }
type CascadeRpc = Pick<typeof rpcContract, "team_set_cascade" | "team_reset_cascades">;

export function TeamTemplatesTab() {
  const { rpc, locale, m, team, setTeam, report } = useHarness();
  const policyRpc = useRpc<Pick<typeof rpcContract, "team_set_execution_policy">>();
  const cascadeRpc = useRpc<CascadeRpc>();
  const t = useT(locale);
  const [guideRole, setGuideRole] = useState<RoleId | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [policyPatch, setPolicyPatch] = useState<Partial<ExecutionPolicy>>({});
  const reviewNoteId = useId();
  const policyLabels = m.teamAndTemplates.executionPolicy;
  const storedPolicy = team && "executionPolicy" in team ? team.executionPolicy : undefined;
  const policy = { ...(executionPolicySchema.safeParse(storedPolicy).data ?? DEFAULT_EXECUTION_POLICY), ...policyPatch };
  const invalidBatch = policy.batchMaxTasks < policy.batchMinTasks;

  // `reload` re-reads the team after a write that does not return the cascade revision,
  // so the next cascade edit never carries a stale expectedRevision.
  const run = async <T,>(key: string, call: Promise<T>, apply: (value: T) => void, reload = false) => {
    if (busy !== null) return;
    setBusy(key);
    try {
      apply(await call);
      if (reload) setTeam(await rpc.call("team_get"));
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(null);
    }
  };
  const applyTemplate = (templateId: string) =>
    run(`template:${templateId}`, rpc.call("team_apply_template", { templateId }), (value) => setTeam({ ...(team as NonNullable<typeof team>), ...value }), true);
  const setOverride = (role: OverrideRoleId, modelId: string | null) =>
    run(`override:${role}`, rpc.call("team_set_override", { role, modelId }), (value) => setTeam({ ...(team as NonNullable<typeof team>), ...value }), true);
  const updateExecutionPolicy = (input: Partial<ExecutionPolicy> | { reset: true }) => {
    if (team === null || busy !== null) return;
    return run("execution-policy", policyRpc.call("team_set_execution_policy", input), (value) => {
      setTeam({ ...team, ...value });
      setPolicyPatch({});
    }, true);
  };

  const cascadeState = team !== null && "cascades" in team ? (team as unknown as CascadeState) : null;
  const applyCascade = (value: { cascades: Cascades; cascadeRevision: number; cascadeSource: "stored" | "seed" }) =>
    setTeam({ ...(team as NonNullable<typeof team>), ...value } as NonNullable<typeof team>);
  const saveCascade = (list: CascadeList, entries: Array<{ modelId: string; enabled: boolean }>) => {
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
  const models = team?.models ?? [];
  const catalogModels = models.filter((model) => model.dynamic !== true);
  const dynamicModels = models.filter((model) => model.dynamic === true);
  const modelOptions = (entries: typeof models) => entries.map((model) => (
    <option key={model.id} value={model.id}>{modelLabel(model, locale)}</option>
  ));
  const templateDefaultLabel = t("Template default", "Omissão do template");
  const actionsLabel = t("Actions", "Acções");
  const activeTemplate = templates.find((item) => item.id === team?.activeTemplateId);
  const orderOf = (roleId: RoleId) => guide.find((entry) => entry.id === roleId)?.order ?? 99;
  const guide = team?.roleGuide ?? [];
  const roles: RoleId[] = [...ROLES].sort((a, b) => orderOf(a) - orderOf(b));
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto" data-testid="tab-team">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{m.teamAndTemplates.roleGuideTitle}</h3>
        <Button variant="outline" size="sm" onClick={() => openGuide(null)} aria-label={m.teamAndTemplates.openRoleGuide}>
          <Icon name="Info" className="size-4" />
          {m.teamAndTemplates.roleGuideButton}
        </Button>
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
          if (!invalidBatch && Object.keys(policyPatch).length > 0) void updateExecutionPolicy(policyPatch);
        }} className="space-y-4">
          <fieldset disabled={team === null || busy !== null} className="space-y-4">
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" role="switch" className="size-4 shrink-0 accent-primary"
                  aria-describedby={reviewNoteId} checked={policy.dualReview}
                  onChange={(event) => {
                    const dualReview = event.currentTarget.checked;
                    setPolicyPatch((patch) => ({ ...patch, dualReview }));
                  }} />
                {policyLabels.dualReview}
              </label>
              <p id={reviewNoteId} className="text-xs text-muted-foreground">{policyLabels.reviewNote}</p>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" role="switch" className="size-4 shrink-0 accent-primary"
                  checked={policy.dualReviewOnRework}
                  onChange={(event) => {
                    const dualReviewOnRework = event.currentTarget.checked;
                    setPolicyPatch((patch) => ({ ...patch, dualReviewOnRework }));
                  }} />
                {policyLabels.dualReviewOnRework}
              </label>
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
                      setPolicyPatch((patch) => ({ ...patch, [field]: value }));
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
                      setPolicyPatch((patch) => ({ ...patch, [field]: value }));
                    }} />
                </label>
              ))}
            </div>
            {invalidBatch ? <p role="alert" className="text-sm text-destructive">{policyLabels.batchRangeError}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={invalidBatch || Object.keys(policyPatch).length === 0}>{m.common.save}</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => updateExecutionPolicy({ reset: true })}>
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
          labels={m.teamAndTemplates.cascade}
          busy={busy !== null}
          onSave={(list, entries) => void saveCascade(list, entries)}
          onReset={() => void resetCascades()}
        />
      ) : null}
      <Panel
        title={m.teamAndTemplates.models}
        description={m.teamAndTemplates.roleGuideDescription}
        bodyClassName="p-0"
      >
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
              const isManual = roleId === "firstMate" || entry.manualOnly === true;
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
                        <div className="text-xs text-muted-foreground">{roleId}</div>
                      </div>
                    </div>
                  </td>
                  <td role="cell" className={roleCellClass}>
                    <span aria-hidden="true" className={cardLabelClass}>{m.teamAndTemplates.model}</span>
                    {isManual ? (
                      <span className="text-xs text-muted-foreground">{t("Manual selection", "Selecção manual")}</span>
                    ) : (
                      <select
                        aria-label={`${m.teamAndTemplates.selectModel}: ${pick(locale, entry.title)}`}
                        className={selectClass}
                        value={currentId ?? ""}
                        disabled={busy !== null}
                        onChange={(event) => setOverride(roleId as OverrideRoleId, event.target.value)}
                      >
                        {currentId !== null && current === undefined ? (
                          <option value={currentId}>{currentId}</option>
                        ) : null}
                        {catalogModels.length > 0 && dynamicModels.length > 0 ? (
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

