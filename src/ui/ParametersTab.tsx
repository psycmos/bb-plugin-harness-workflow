import { useId, useState } from "react";
import { Button } from "../../components/ui/button";
import { executionPolicyFields } from "../engine/model-catalog";
import type { ParameterSectionId } from "../i18n/types";
import {
  ErrorLine,
  InfoDisclosure,
  Panel,
  buildReleaseTrainSettingsLabels,
  inputClass,
  useDiscoveryProjects,
  useExecutionPolicyEditor,
  useHarness,
  useReleaseTrainConfig,
  useT,
  type DiscoveryProjectView,
} from "./shared";
import { ReleaseTrainSettings } from "./ReleaseTrainSettings";

const keys = executionPolicyFields.keyof().options;

type ProjectsApi = ReturnType<typeof useDiscoveryProjects>;
type Translate = ReturnType<typeof useT>;

function ProjectRow({ project, api, t }: { project: DiscoveryProjectView; api: ProjectsApi; t: Translate }) {
  const [enabled, setEnabled] = useState(project.enabled);
  const [bbProjectId, setBbProjectId] = useState(project.bbProjectId ?? "");
  const [repo, setRepo] = useState(project.repo ?? "");
  const [verify, setVerify] = useState(project.verifyCmdDefault ?? "");
  const { prefix } = project;
  return (
    <li className="space-y-2 rounded-md border border-border p-3" data-testid={`discovery-project-${prefix}`}>
      <div className="flex flex-wrap items-center gap-2">
        <strong>{prefix}</strong>
        {project.name ? <span className="text-sm text-muted-foreground">{project.name}</span> : null}
        <span className="rounded border border-border px-1.5 text-xs">{project.discovered ? t("Discovered", "Descoberto") : t("Manual", "Manual")}</span>
        <label className="ml-auto flex items-center gap-2 text-sm">
          <input type="checkbox" role="switch" className="size-4 accent-primary" checked={enabled}
            aria-label={t(`${prefix} enabled`, `${prefix} activo`)} onChange={(event) => setEnabled(event.currentTarget.checked)} />
          {enabled ? "ON" : "OFF"}
        </label>
      </div>
      <div className="grid gap-2 @xl:grid-cols-3">
        <input className={inputClass} value={bbProjectId} aria-label={t(`${prefix} BB project id`, `${prefix} id do projecto BB`)}
          onChange={(event) => setBbProjectId(event.currentTarget.value)} />
        <input className={inputClass} value={repo} aria-label={t(`${prefix} repository`, `${prefix} repositório`)}
          onChange={(event) => setRepo(event.currentTarget.value)} />
        <input className={inputClass} value={verify} aria-label={t(`${prefix} verify command`, `${prefix} comando de verificação`)}
          onChange={(event) => setVerify(event.currentTarget.value)} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={api.busy} aria-label={t(`Save ${prefix}`, `Guardar ${prefix}`)}
          onClick={() => void api.upsert({
            prefix, enabled, bbProjectId: bbProjectId.trim() || null, repo: repo.trim() || null, verifyCmdDefault: verify.trim() || null,
          })}>{t("Save", "Guardar")}</Button>
        {project.stored ? (
          <Button type="button" variant="outline" size="sm" disabled={api.busy} aria-label={t(`Remove ${prefix}`, `Remover ${prefix}`)}
            onClick={() => void api.remove(prefix)}>{t("Remove", "Remover")}</Button>
        ) : null}
      </div>
    </li>
  );
}

function AddProjectForm({ api, t }: { api: ProjectsApi; t: Translate }) {
  const [prefix, setPrefix] = useState("");
  const [bbProjectId, setBbProjectId] = useState("");
  const [repo, setRepo] = useState("");
  const [verify, setVerify] = useState("");
  const [enabled, setEnabled] = useState(false);
  return (
    <form noValidate className="space-y-2 rounded-md border border-dashed border-border p-3" onSubmit={async (event) => {
      event.preventDefault();
      const ok = await api.upsert({
        prefix, enabled, bbProjectId: bbProjectId.trim() || null, repo: repo.trim() || null, verifyCmdDefault: verify.trim() || null,
      });
      if (ok) { setPrefix(""); setBbProjectId(""); setRepo(""); setVerify(""); setEnabled(false); }
    }}>
      <h3 className="text-sm font-semibold">{t("Add project", "Adicionar projecto")}</h3>
      <div className="grid gap-2 @xl:grid-cols-4">
        <input className={inputClass} value={prefix} aria-label={t("New prefix", "Novo prefixo")} onChange={(event) => setPrefix(event.currentTarget.value)} />
        <input className={inputClass} value={bbProjectId} aria-label={t("New BB project id", "Novo id do projecto BB")} onChange={(event) => setBbProjectId(event.currentTarget.value)} />
        <input className={inputClass} value={repo} aria-label={t("New repository", "Novo repositório")} onChange={(event) => setRepo(event.currentTarget.value)} />
        <input className={inputClass} value={verify} aria-label={t("New verify command", "Novo comando de verificação")} onChange={(event) => setVerify(event.currentTarget.value)} />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" role="switch" className="size-4 accent-primary" checked={enabled}
          aria-label={t("New enabled", "Novo activo")} onChange={(event) => setEnabled(event.currentTarget.checked)} />
        {enabled ? "ON" : "OFF"}
      </label>
      <Button type="submit" size="sm" disabled={api.busy || prefix.trim() === ""}>{t("Add project", "Adicionar projecto")}</Button>
    </form>
  );
}

function DiscoveryProjectsSection({ t }: { t: Translate }) {
  const api = useDiscoveryProjects();
  const title = t("Discovery loop projects", "Projectos do ciclo de descobertas");
  return (
    <section aria-label={title}>
      <Panel title={<h2>{title}</h2>}>
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={api.busy} onClick={() => void api.refresh()}>
              {t("Refresh discovery", "Actualizar descoberta")}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={api.busy} onClick={() => void api.reset()}>
              {t("Reset project defaults", "Repor defaults dos projectos")}
            </Button>
          </div>
          {api.error ? <p role="alert" className="text-xs text-destructive">{api.error}</p> : null}
          {api.warnings.map((warning) => <p key={warning} className="text-xs text-muted-foreground">{warning}</p>)}
          <ul className="space-y-2">
            {(api.projects ?? []).map((project) => (
              <ProjectRow key={`${project.prefix}:${JSON.stringify(project)}`} project={project} api={api} t={t} />
            ))}
          </ul>
          <AddProjectForm api={api} t={t} />
        </div>
      </Panel>
    </section>
  );
}

function ReleaseTrainSettingsSection() {
  const { m, locale } = useHarness();
  const api = useReleaseTrainConfig();
  if (api.config === null) return null;
  const labels = buildReleaseTrainSettingsLabels(m, locale);
  return (
    <section aria-label={labels.title} data-testid="release-train-settings-section">
      <div className="space-y-2">
        {api.error ? <ErrorLine message={api.error} /> : null}
        <ReleaseTrainSettings
          projects={api.config.projects}
          capabilities={api.config.capabilities}
          busy={api.busy}
          labels={labels}
          onSaveProject={(projectId, config) => void api.saveProject(projectId, config)}
          onResetProject={(projectId) => void api.resetProject(projectId)}
        />
      </div>
    </section>
  );
}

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
                    const description = [unit ? `${inputId}-unit` : null, error ? `${inputId}-error` : null]
                      .filter(Boolean).join(" ") || undefined;
                    return (
                      <div key={key} className="min-w-0 rounded-md border border-border p-3">
                        <InfoDisclosure label={label}
                          heading={<label htmlFor={inputId} className="text-sm font-medium">{label}</label>}>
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
                        {typeof value === "boolean" ? (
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
      <DiscoveryProjectsSection t={t} />
      <ReleaseTrainSettingsSection />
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
