import { useState } from "react";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import {
  Badge,
  ErrorLine,
  Panel,
  buildReleaseTrainSettingsLabels,
  inputClass,
  selectClass,
  useDeliveryRoutingConfig,
  useDiscoveryProjects,
  useHarness,
  useReleaseTrainConfig,
  useT,
  type DiscoveryProjectView,
  type Locale,
  type Messages,
  type ProjectDeliveryRouting,
} from "./shared";
import { DeliveryRoutingSettings } from "./DeliveryRoutingSettings";
import {
  ReleaseTrainSettings,
  type TrainCapabilities,
  type TrainProjectConfig,
  type TrainSettingsProject,
} from "./ReleaseTrainSettings";
import {
  ProjectSkillsEditor,
  type ProjectDraft,
  type ProjectSkillsData,
  type ResolvedSkill,
  type SkillOption,
} from "./SkillEditors";

type Translate = ReturnType<typeof useT>;
export type DiscoveryProjectInput = Parameters<ReturnType<typeof useDiscoveryProjects>["upsert"]>[0];

export interface ComposedProject {
  id: string;
  name: string;
  prefixes: string[];
  repo: string | null;
  discoveryProjects: DiscoveryProjectView[];
  trainProject: TrainSettingsProject | null;
}

export interface ComposedProjectList {
  projects: ComposedProject[];
  unlinkedPrefixes: DiscoveryProjectView[];
}

export interface DiscoveryController {
  projects: readonly DiscoveryProjectView[] | null;
  warnings: readonly string[];
  error: string | null;
  busy: boolean;
  refresh: () => Promise<boolean> | void;
  upsert: (input: DiscoveryProjectInput) => Promise<boolean> | void;
  remove: (prefix: string) => Promise<boolean> | void;
  reset: () => Promise<boolean> | void;
}

export interface ReleaseTrainController {
  projects: readonly TrainSettingsProject[];
  capabilities: TrainCapabilities;
  busy: boolean;
  error: string | null;
  onSaveProject: (projectId: string, config: TrainProjectConfig) => Promise<boolean> | void;
  onResetProject: (projectId: string) => Promise<boolean> | void;
}

export interface ProjectSkillsController {
  dataByProjectId?: Readonly<Record<string, ProjectSkillsData | null>>;
  available: readonly SkillOption[];
  resolvedByProjectId?: Readonly<Record<string, readonly ResolvedSkill[]>>;
  unavailable?: boolean;
  busy?: boolean;
  error?: string | null;
  onSave: (projectId: string, draft: ProjectDraft, expectedRevision: number) => void;
  onPreview?: (projectId: string, draft: ProjectDraft) => void;
}

export interface DeliveryRoutingController {
  revision: number;
  projects: Readonly<Record<string, ProjectDeliveryRouting>>;
  busy: boolean;
  error: string | null;
  revisionConflict?: boolean;
  onSaveProject: (
    bbProjectId: string,
    routing: ProjectDeliveryRouting,
    expectedRevision: number,
  ) => Promise<boolean> | void;
}

export interface ProjectsViewProps {
  locale: Locale;
  m: Messages;
  discovery: DiscoveryController;
  releaseTrain: ReleaseTrainController | null;
  deliveryRouting?: DeliveryRoutingController | null;
  projectSkills?: ProjectSkillsController;
  selectedProjectId?: string | null;
  onSelectProject?: (projectId: string) => void;
}

/**
 * Composes one entry per BB project id from Release Train and Discovery sources.
 * Aliases (multiple discovery prefixes with the same bbProjectId) attach to the
 * existing project id; orphan prefixes (no bbProjectId) stay in `unlinkedPrefixes`
 * and never synthesize a new project id key.
 */
export function composeProjectsById(
  discoveryProjects: readonly DiscoveryProjectView[],
  trainProjects: readonly TrainSettingsProject[],
): ComposedProjectList {
  const byId = new Map<string, ComposedProject>();
  const unlinkedPrefixes: DiscoveryProjectView[] = [];

  for (const trainProject of trainProjects) {
    const id = trainProject.id.trim();
    if (id === "") continue;
    byId.set(id, {
      id,
      name: trainProject.name || id,
      prefixes: [],
      repo: null,
      discoveryProjects: [],
      trainProject,
    });
  }

  for (const dp of discoveryProjects) {
    const linkedId = dp.bbProjectId?.trim() ?? "";
    if (linkedId === "") {
      unlinkedPrefixes.push(dp);
      continue;
    }
    const existing = byId.get(linkedId);
    if (existing !== undefined) {
      existing.discoveryProjects.push(dp);
      if (!existing.prefixes.includes(dp.prefix)) existing.prefixes.push(dp.prefix);
      if (existing.repo === null && dp.repo) existing.repo = dp.repo;
      if (existing.name === existing.id && dp.name) existing.name = dp.name;
    } else {
      byId.set(linkedId, {
        id: linkedId,
        name: dp.name ?? dp.prefix,
        prefixes: [dp.prefix],
        repo: dp.repo,
        discoveryProjects: [dp],
        trainProject: null,
      });
    }
  }

  return { projects: [...byId.values()], unlinkedPrefixes };
}

function ProjectRow({
  project,
  api,
  t,
  linkableProjects,
}: {
  project: DiscoveryProjectView;
  api: DiscoveryController;
  t: Translate;
  linkableProjects?: readonly ComposedProject[];
}) {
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
          <input
            type="checkbox"
            role="switch"
            className="size-4 accent-primary"
            checked={enabled}
            aria-label={t(`${prefix} enabled`, `${prefix} activo`)}
            onChange={(event) => setEnabled(event.currentTarget.checked)}
          />
          {enabled ? "ON" : "OFF"}
        </label>
      </div>
      {linkableProjects && linkableProjects.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <select
            className={selectClass}
            value={bbProjectId}
            aria-label={t(`Link ${prefix} to project`, `Associar ${prefix} ao projecto`)}
            onChange={(event) => setBbProjectId(event.currentTarget.value)}
          >
            <option value="">{t("Choose project to link…", "Escolher projecto para associar…")}</option>
            {linkableProjects.map((target) => (
              <option key={target.id} value={target.id}>
                {target.name} ({target.id})
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <div className="grid gap-2 @xl:grid-cols-3">
        <input
          className={inputClass}
          value={bbProjectId}
          aria-label={t(`${prefix} BB project id`, `${prefix} id do projecto BB`)}
          onChange={(event) => setBbProjectId(event.currentTarget.value)}
        />
        <input
          className={inputClass}
          value={repo}
          aria-label={t(`${prefix} repository`, `${prefix} repositório`)}
          onChange={(event) => setRepo(event.currentTarget.value)}
        />
        <input
          className={inputClass}
          value={verify}
          aria-label={t(`${prefix} verify command`, `${prefix} comando de verificação`)}
          onChange={(event) => setVerify(event.currentTarget.value)}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={api.busy}
          aria-label={t(`Save ${prefix}`, `Guardar ${prefix}`)}
          onClick={() =>
            void api.upsert({
              prefix,
              enabled,
              bbProjectId: bbProjectId.trim() || null,
              repo: repo.trim() || null,
              verifyCmdDefault: verify.trim() || null,
            })
          }
        >
          {t("Save", "Guardar")}
        </Button>
        {project.stored ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={api.busy}
            aria-label={t(`Remove ${prefix}`, `Remover ${prefix}`)}
            onClick={() => void api.remove(prefix)}
          >
            {t("Remove", "Remover")}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function AddProjectForm({
  api,
  t,
  onAdded,
}: {
  api: DiscoveryController;
  t: Translate;
  onAdded?: (bbProjectId: string | null) => void;
}) {
  const [prefix, setPrefix] = useState("");
  const [bbProjectId, setBbProjectId] = useState("");
  const [repo, setRepo] = useState("");
  const [verify, setVerify] = useState("");
  const [enabled, setEnabled] = useState(false);
  return (
    <form
      noValidate
      className="space-y-2 rounded-md border border-dashed border-border p-3"
      onSubmit={async (event) => {
        event.preventDefault();
        const nextId = bbProjectId.trim() || null;
        const ok = await api.upsert({
          prefix,
          enabled,
          bbProjectId: nextId,
          repo: repo.trim() || null,
          verifyCmdDefault: verify.trim() || null,
        });
        if (ok !== false) {
          onAdded?.(nextId);
          setPrefix("");
          setBbProjectId("");
          setRepo("");
          setVerify("");
          setEnabled(false);
        }
      }}
    >
      <h3 className="text-sm font-semibold">{t("Add project", "Adicionar projecto")}</h3>
      <div className="grid gap-2 @xl:grid-cols-4">
        <input
          className={inputClass}
          value={prefix}
          aria-label={t("New prefix", "Novo prefixo")}
          onChange={(event) => setPrefix(event.currentTarget.value)}
        />
        <input
          className={inputClass}
          value={bbProjectId}
          aria-label={t("New BB project id", "Novo id do projecto BB")}
          onChange={(event) => setBbProjectId(event.currentTarget.value)}
        />
        <input
          className={inputClass}
          value={repo}
          aria-label={t("New repository", "Novo repositório")}
          onChange={(event) => setRepo(event.currentTarget.value)}
        />
        <input
          className={inputClass}
          value={verify}
          aria-label={t("New verify command", "Novo comando de verificação")}
          onChange={(event) => setVerify(event.currentTarget.value)}
        />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          role="switch"
          className="size-4 accent-primary"
          checked={enabled}
          aria-label={t("New enabled", "Novo activo")}
          onChange={(event) => setEnabled(event.currentTarget.checked)}
        />
        {enabled ? "ON" : "OFF"}
      </label>
      <Button type="submit" size="sm" disabled={api.busy || prefix.trim() === ""}>
        {t("Add project", "Adicionar projecto")}
      </Button>
    </form>
  );
}

function matchesQuery(project: ComposedProject, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (query === "") return true;
  if (project.id.toLowerCase().includes(query)) return true;
  if (project.name.toLowerCase().includes(query)) return true;
  if (project.repo !== null && project.repo.toLowerCase().includes(query)) return true;
  return project.prefixes.some((prefix) => prefix.toLowerCase().includes(query));
}

export function ProjectsView({
  locale,
  m,
  discovery,
  releaseTrain,
  deliveryRouting,
  projectSkills,
  selectedProjectId,
  onSelectProject,
}: ProjectsViewProps) {
  const t = useT(locale);
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const { projects, unlinkedPrefixes } = composeProjectsById(
    discovery.projects ?? [],
    releaseTrain?.projects ?? [],
  );

  const filtered = projects.filter((project) => matchesQuery(project, query));
  const activeId = selectedProjectId !== undefined ? selectedProjectId : internalSelectedId;
  const selectId = (id: string) => {
    if (onSelectProject) onSelectProject(id);
    else setInternalSelectedId(id);
  };

  const selected: ComposedProject | null =
    projects.length === 0
      ? null
      : projects.length === 1
        ? projects[0]!
        : projects.find((project) => project.id === activeId) ?? filtered[0] ?? projects[0]!;

  const rtLabels = buildReleaseTrainSettingsLabels(m, locale);
  const discoveryTitle = t("Discovery loop projects", "Projectos do ciclo de descobertas");
  const unlinkedTitle = t("Unlinked discovery prefixes", "Prefixos de descoberta não ligados");

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto" data-testid="tab-projects">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={discovery.busy} onClick={() => void discovery.refresh()}>
          {t("Refresh discovery", "Actualizar descoberta")}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={discovery.busy} onClick={() => void discovery.reset()}>
          {t("Reset project defaults", "Repor defaults dos projectos")}
        </Button>
      </div>

      {discovery.error ? <p role="alert" data-testid="discovery-error" className="text-xs text-destructive">{discovery.error}</p> : null}
      {discovery.warnings.map((warning) => (
        <p key={warning} className="text-xs text-muted-foreground">{warning}</p>
      ))}

      {projects.length > 1 ? (
        <Panel title={<h2>{m.tabs.projects}</h2>}>
          <div className="space-y-3">
            <input
              type="search"
              role="searchbox"
              className={inputClass}
              value={query}
              aria-label={t("Search projects", "Pesquisar projectos")}
              placeholder={t("Filter by id, name, prefix or repo…", "Filtrar por id, nome, prefixo ou repo…")}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {filtered.length === 0 ? (
              <p className="text-sm text-muted-foreground">{m.common.empty}</p>
            ) : (
              <ul role="list" aria-label={m.tabs.projects} className="grid gap-2 @xl:grid-cols-2">
                {filtered.map((project) => {
                  const isSelected = selected?.id === project.id;
                  return (
                    <li key={project.id}>
                      <button
                        type="button"
                        data-testid={`project-item-${project.id}`}
                        aria-pressed={isSelected}
                        onClick={() => selectId(project.id)}
                        className={cn(
                          "flex w-full min-w-0 flex-col items-start gap-1 rounded-md border p-2.5 text-left transition-colors hover:bg-state-hover",
                          isSelected ? "border-foreground bg-muted/40" : "border-border bg-card",
                        )}
                      >
                        <span className="flex w-full flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold">{project.name}</span>
                          <span className="text-xs text-muted-foreground">{project.id}</span>
                          {project.prefixes.map((prefix) => (
                            <Badge key={prefix}>{prefix}</Badge>
                          ))}
                        </span>
                        {project.repo ? <span className="text-xs text-muted-foreground">{project.repo}</span> : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Panel>
      ) : null}

      {selected !== null ? (
        <div className="space-y-4" data-testid="project-detail">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{selected.name}</h2>
            <Badge>{selected.id}</Badge>
            {selected.prefixes.map((prefix) => (
              <Badge key={prefix}>{prefix}</Badge>
            ))}
          </div>

          <section aria-label={discoveryTitle} data-testid="project-discovery-section">
            <Panel title={<h3>{discoveryTitle}</h3>}>
              {selected.discoveryProjects.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("No discovery prefix linked to this project yet.", "Nenhum prefixo de descoberta ligado a este projecto.")}
                </p>
              ) : (
                <ul className="space-y-2">
                  {selected.discoveryProjects.map((project) => (
                    <ProjectRow
                      key={`${project.prefix}:${JSON.stringify(project)}`}
                      project={project}
                      api={discovery}
                      t={t}
                    />
                  ))}
                </ul>
              )}
            </Panel>
          </section>

          {releaseTrain !== null ? (
            <section aria-label={rtLabels.title} data-testid="release-train-settings-section">
              <div className="space-y-2">
                {releaseTrain.error ? <ErrorLine message={releaseTrain.error} /> : null}
                <ReleaseTrainSettings
                  projects={selected.trainProject ? [selected.trainProject] : []}
                  capabilities={releaseTrain.capabilities}
                  busy={releaseTrain.busy}
                  labels={rtLabels}
                  onSaveProject={(projectId, config) => void releaseTrain.onSaveProject(projectId, config)}
                  onResetProject={(projectId) => void releaseTrain.onResetProject(projectId)}
                />
              </div>
            </section>
          ) : null}

          {deliveryRouting ? (
            <section aria-label={m.deliveryRouting.title} data-testid="project-delivery-routing-section">
              <DeliveryRoutingSettings
                projectId={selected.id}
                routing={deliveryRouting.projects[selected.id] ?? null}
                revision={deliveryRouting.revision}
                busy={deliveryRouting.busy}
                error={deliveryRouting.error}
                revisionConflict={deliveryRouting.revisionConflict}
                labels={m.deliveryRouting}
                onSave={(routing, expectedRevision) =>
                  deliveryRouting.onSaveProject(selected.id, routing, expectedRevision)
                }
              />
            </section>
          ) : null}

          <div data-testid="project-skills-section">
            <Panel title={<h3>{m.skillEditors.projectTitle}</h3>}>
              {projectSkills?.error ? <ErrorLine message={projectSkills.error} /> : null}
              <ProjectSkillsEditor
                projectId={selected.id}
                data={
                  projectSkills
                    ? (projectSkills.dataByProjectId?.[selected.id] ?? null)
                    : { projectId: selected.id, revision: 0, selected: [], env: { program: "", args: [] } }
                }
                available={projectSkills?.available ?? []}
                resolved={projectSkills?.resolvedByProjectId?.[selected.id] ?? []}
                unavailable={projectSkills ? (projectSkills.unavailable ?? false) : true}
                busy={projectSkills?.busy ?? false}
                labels={m.skillEditors}
                onSave={(draft, expectedRevision) => projectSkills?.onSave(selected.id, draft, expectedRevision)}
                onPreview={projectSkills?.onPreview ? (draft) => projectSkills.onPreview!(selected.id, draft) : undefined}
              />
            </Panel>
          </div>
        </div>
      ) : null}

      {unlinkedPrefixes.length > 0 ? (
        <section aria-label={unlinkedTitle} data-testid="unlinked-prefixes-section">
          <Panel title={<h3>{unlinkedTitle}</h3>}>
            <ul className="space-y-2">
              {unlinkedPrefixes.map((project) => (
                <ProjectRow
                  key={`${project.prefix}:${JSON.stringify(project)}`}
                  project={project}
                  api={discovery}
                  t={t}
                  linkableProjects={projects}
                />
              ))}
            </ul>
          </Panel>
        </section>
      ) : null}

      <AddProjectForm
        api={discovery}
        t={t}
        onAdded={(nextId) => {
          if (nextId !== null) selectId(nextId);
        }}
      />
    </div>
  );
}

export function ProjectsTab({ projectSkills }: { projectSkills?: ProjectSkillsController } = {}) {
  const { m, locale } = useHarness();
  const discovery = useDiscoveryProjects();
  const rt = useReleaseTrainConfig();
  const dr = useDeliveryRoutingConfig();
  const releaseTrain: ReleaseTrainController | null =
    rt.config === null
      ? null
      : {
          projects: rt.config.projects,
          capabilities: rt.config.capabilities,
          busy: rt.busy,
          error: rt.error,
          onSaveProject: rt.saveProject,
          onResetProject: rt.resetProject,
        };
  const deliveryRouting: DeliveryRoutingController | null =
    dr.unavailable || dr.store === null
      ? null
      : {
          revision: dr.store.revision,
          projects: dr.store.projects,
          busy: dr.busy,
          error: dr.error,
          revisionConflict: dr.revisionConflict,
          onSaveProject: dr.saveProject,
        };
  return (
    <ProjectsView
      locale={locale}
      m={m}
      discovery={discovery}
      releaseTrain={releaseTrain}
      deliveryRouting={deliveryRouting}
      projectSkills={projectSkills}
    />
  );
}
