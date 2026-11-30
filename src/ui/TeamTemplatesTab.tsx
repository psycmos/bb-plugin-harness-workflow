import { useCallback, useState } from "react";
import type { RoleId } from "../engine/index";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { cn } from "../../lib/utils";
import { guideFor, RoleGuideModal } from "./RoleGuideModal";
import {
  Badge,
  Panel,
  modelLabel,
  ROLES,
  pick,
  selectClass,
  useHarness,
  useT,
  type OverrideRoleId,
} from "./shared";

export function TeamTemplatesTab() {
  const { rpc, locale, m, team, setTeam, report } = useHarness();
  const t = useT(locale);
  const [guideRole, setGuideRole] = useState<RoleId | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const run = async <T,>(key: string, call: Promise<T>, apply: (value: T) => void) => {
    if (busy !== null) return;
    setBusy(key);
    try {
      apply(await call);
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(null);
    }
  };
  const applyTemplate = (templateId: string) =>
    run(`template:${templateId}`, rpc.call("team_apply_template", { templateId }), (value) => setTeam({ ...(team as NonNullable<typeof team>), ...value }));
  const setOverride = (role: OverrideRoleId, modelId: string | null) =>
    run(`override:${role}`, rpc.call("team_set_override", { role, modelId }), (value) => setTeam({ ...(team as NonNullable<typeof team>), ...value }));

  const openGuide = (roleId: RoleId | null) => {
    setGuideRole(roleId);
    setGuideOpen(true);
  };
  const closeGuide = useCallback(() => setGuideOpen(false), []);
  const templates = team?.templates ?? [];
  const activeTemplate = templates.find((item) => item.id === team?.activeTemplateId);
  const orderOf = (roleId: RoleId) => guide.find((entry) => entry.id === roleId)?.order ?? 99;
  const guide = team?.roleGuide ?? [];
  const roles: RoleId[] = [...ROLES].sort((a, b) => orderOf(a) - orderOf(b));
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto" data-testid="tab-team">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{m.teamAndTemplates.roleGuideTitle}</h3>
        <Button variant="outline" size="sm" onClick={() => openGuide(null)} aria-label={m.teamAndTemplates.openRoleGuide}>
          <Icon name="Info" className="size-4" />
          {m.teamAndTemplates.roleGuideButton}
        </Button>
      </div>
      <section aria-label={m.teamAndTemplates.selectTemplate} className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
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
                "flex flex-col items-start gap-2 rounded-lg border bg-card p-4 text-left transition-colors hover:bg-state-hover disabled:cursor-default disabled:hover:bg-card",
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
      <Panel
        title={m.teamAndTemplates.models}
        description={m.teamAndTemplates.roleGuideDescription}
        className="min-h-0"
        bodyClassName="p-0"
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="px-4 py-2 font-medium">{m.teamAndTemplates.role}</th>
                <th className="px-4 py-2 font-medium">{m.teamAndTemplates.model}</th>
                <th className="px-4 py-2 font-medium">{t("Template default", "Omissão do template")}</th>
                <th className="px-4 py-2 font-medium">{t("Actions", "Acções")}</th>
              </tr>
            </thead>
            <tbody>
              {roles.map((roleId) => {
                const entry = guideFor(guide, roleId);
                const override = team?.roleOverrides[roleId as OverrideRoleId] ?? null;
                const defaultId = activeTemplate?.roles[roleId as OverrideRoleId] ?? null;
                const currentId = override ?? defaultId;
                const current = team?.models.find((model) => model.id === currentId);
                const isManual = roleId === "firstMate" || entry.manualOnly === true;
                return (
                  <tr key={roleId} className="border-b border-border last:border-b-0">
                    <td className="px-4 py-2 align-top">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => openGuide(roleId)}
                          aria-label={`${m.teamAndTemplates.openRoleGuide}: ${pick(locale, entry.title)}`}
                          title={m.teamAndTemplates.openRoleGuide}
                          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        >
                          {m.teamAndTemplates.roleGuideButton}
                        </button>
                        <div className="min-w-0">
                          <div className="font-medium">{pick(locale, entry.title)}</div>
                          <div className="text-xs text-muted-foreground">{roleId}</div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-2 align-top">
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
                          {(team?.models ?? []).map((model) => (
                            <option key={model.id} value={model.id}>
                              {modelLabel(model, locale)}
                            </option>
                          ))}
                        </select>
                      )}
                      {current !== undefined && current.dynamic === true ? (
                        <span className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
                          <Icon name="Sparkles" className="size-3" />
                          {t("ACP / Dynamic", "ACP / Dinâmico")}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-2 align-top text-xs text-muted-foreground">{defaultId ?? "–"}</td>
                    <td className="px-4 py-2 align-top">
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
        </div>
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

