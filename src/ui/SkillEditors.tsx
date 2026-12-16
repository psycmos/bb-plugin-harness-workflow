import { useEffect, useId, useState } from "react";
import { en } from "../i18n/en";
import type { SkillEditorsMessages } from "../i18n/types";

// Controlled editors. They never resolve skills or persist anything themselves:
// resolution and saving are delegated to the callbacks (typed structurally here,
// bound to the RPC contract at the call site).

export interface SkillOption { id: string; name: string; domain?: string }
export interface ResolvedSkill {
  name: string;
  origin: string;
  reason: string;
  domain?: string;
  conflict?: string;
  missing?: boolean;
}
export interface LocalEnv { program: string; args: string[] }
export interface ProjectDraft { selected: string[]; env: LocalEnv }
export interface ProjectSkillsData extends ProjectDraft { projectId: string; revision: number }

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function SkillChecklist({ options, selected, disabled, legend, emptyLabel, onToggle }: {
  options: readonly SkillOption[];
  selected: readonly string[];
  disabled: boolean;
  legend: string;
  emptyLabel: string;
  onToggle: (id: string) => void;
}) {
  const base = useId();
  return (
    <fieldset disabled={disabled}>
      <legend>{legend}</legend>
      {options.length === 0 ? <p>{emptyLabel}</p> : null}
      {options.map((o) => {
        const id = `${base}-${o.id}`;
        return (
          <div key={o.id}>
            <input id={id} type="checkbox" checked={selected.includes(o.id)} disabled={disabled} onChange={() => onToggle(o.id)} />
            <label htmlFor={id}>{o.domain ? `${o.name} (${o.domain})` : o.name}</label>
          </div>
        );
      })}
    </fieldset>
  );
}

function Resolution({ resolved, labels }: { resolved: readonly ResolvedSkill[]; labels: SkillEditorsMessages }) {
  return (
    <section>
      <ul aria-label={labels.effective}>
        {resolved.length === 0 ? <li>{labels.noResolution}</li> : null}
        {resolved.map((r, i) => (
          <li key={`${r.name}-${i}`}>
            <strong>{r.name}</strong> · {labels.origin}: {r.origin} · {labels.reason}: {r.reason}
            {r.domain ? ` · ${labels.domain}: ${r.domain}` : ""}
            {r.conflict ? ` · ${labels.conflict}: ${r.conflict}` : ""}
            {r.missing ? ` · ${labels.missing}` : ""}
          </li>
        ))}
      </ul>
    </section>
  );
}

function toggled(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

export interface RoleSkillsEditorProps {
  role: string;
  revision: number;
  available: readonly SkillOption[];
  selected: readonly string[];
  resolved: readonly ResolvedSkill[];
  unavailable?: boolean;
  busy?: boolean;
  labels?: SkillEditorsMessages;
  onSave: (selected: string[], expectedRevision: number) => void;
  onPreview?: (draft: string[]) => void;
}

interface RoleDraft { selected: string[]; baseRevision: number }

export function RoleSkillsEditor({ role, revision, available, selected, resolved, unavailable = false, busy = false, labels = en.skillEditors, onSave, onPreview }: RoleSkillsEditorProps) {
  const [drafts, setDrafts] = useState<Record<string, RoleDraft>>({});
  const draft = drafts[role];
  const current = draft?.selected ?? [...selected];
  const dirty = draft !== undefined && !sameList(draft.selected, selected);
  const stale = dirty && draft.baseRevision !== revision;
  useEffect(() => {
    if (draft !== undefined && !dirty) {
      setDrafts((d) => {
        if (!(role in d)) return d;
        const { [role]: _drop, ...rest } = d;
        return rest;
      });
    }
  }, [role, draft, dirty]);
  const disabled = unavailable || busy;
  const edit = (next: string[]) => setDrafts((d) => ({ ...d, [role]: { selected: next, baseRevision: dirty ? d[role]!.baseRevision : revision } }));
  const cancel = () => setDrafts((d) => { const { [role]: _drop, ...rest } = d; return rest; });
  return (
    <section aria-label={labels.roleTitle}>
      <h3>{labels.roleTitle}: {role}</h3>
      {unavailable ? <p role="alert">{labels.unavailable}</p> : null}
      {stale ? <p role="alert">{labels.stale}</p> : null}
      {dirty && !stale ? <p>{labels.dirty}</p> : null}
      <SkillChecklist options={available} selected={current} disabled={disabled} legend={labels.available} emptyLabel={labels.noSkills} onToggle={(id) => edit(toggled(current, id))} />
      <div>
        <button type="button" disabled={disabled || !dirty || stale} onClick={() => { onSave(current, draft!.baseRevision); }}>{labels.save}</button>
        <button type="button" disabled={!dirty} onClick={cancel}>{labels.cancel}</button>
        <button type="button" disabled={disabled || !onPreview} onClick={() => onPreview?.(current)}>{labels.preview}</button>
      </div>
      <p>{labels.previewLocal}</p>
      <Resolution resolved={resolved} labels={labels} />
    </section>
  );
}

export function envHealth(env: LocalEnv, labels: SkillEditorsMessages): string[] {
  const problems: string[] = [];
  const program = env.program.trim();
  if (program === "" && env.args.length > 0) problems.push(labels.healthProgramRequired);
  if (/\s/.test(program)) problems.push(labels.healthProgramSpaces);
  if (env.args.some((a) => a.trim() === "")) problems.push(labels.healthArgsEmpty);
  return problems;
}

export interface ProjectSkillsEditorProps {
  projectId: string;
  /** Last loaded data; may belong to a previous project while a slow read is in flight. */
  data: ProjectSkillsData | null;
  available: readonly SkillOption[];
  resolved: readonly ResolvedSkill[];
  unavailable?: boolean;
  busy?: boolean;
  labels?: SkillEditorsMessages;
  onSave: (draft: ProjectDraft, expectedRevision: number) => void;
  onPreview?: (draft: ProjectDraft) => void;
}

interface ProjectDraftState { draft: ProjectDraft; baseRevision: number }

export function ProjectSkillsEditor({ projectId, data, available, resolved, unavailable = false, busy = false, labels = en.skillEditors, onSave, onPreview }: ProjectSkillsEditorProps) {
  const [drafts, setDrafts] = useState<Record<string, ProjectDraftState>>({});
  const programId = useId();
  const argsId = useId();
  const hasMatchingData = data !== null && data.projectId === projectId;
  const saved: ProjectDraft | null = hasMatchingData ? { selected: data.selected, env: data.env } : null;
  const state = drafts[projectId];
  const dirty = saved !== null && state !== undefined && (
    !sameList(state.draft.selected, saved.selected)
    || state.draft.env.program !== saved.env.program
    || !sameList(state.draft.env.args, saved.env.args)
  );
  useEffect(() => {
    if (saved !== null && state !== undefined && !dirty) {
      setDrafts((d) => {
        if (!(projectId in d)) return d;
        const { [projectId]: _drop, ...rest } = d;
        return rest;
      });
    }
  }, [projectId, hasMatchingData, state, dirty]);
  if (!hasMatchingData || saved === null) {
    return <section aria-label={labels.projectTitle}><p role="status">{labels.loading}</p></section>;
  }
  const current = state?.draft ?? saved;
  const stale = dirty && state!.baseRevision !== data.revision;
  const problems = envHealth(current.env, labels);
  const disabled = unavailable || busy;
  const edit = (next: ProjectDraft) => setDrafts((d) => ({ ...d, [projectId]: { draft: next, baseRevision: dirty ? d[projectId]!.baseRevision : data.revision } }));
  const cancel = () => setDrafts((d) => { const { [projectId]: _drop, ...rest } = d; return rest; });
  return (
    <section aria-label={labels.projectTitle}>
      <h3>{labels.projectTitle}</h3>
      {unavailable ? <p role="alert">{labels.unavailable}</p> : null}
      {stale ? <p role="alert">{labels.stale}</p> : null}
      {dirty && !stale ? <p>{labels.dirty}</p> : null}
      <SkillChecklist options={available} selected={current.selected} disabled={disabled} legend={labels.available} emptyLabel={labels.noSkills} onToggle={(id) => edit({ ...current, selected: toggled(current.selected, id) })} />
      <div>
        <label htmlFor={programId}>{labels.program}</label>
        <input id={programId} type="text" value={current.env.program} disabled={disabled} onChange={(e) => edit({ ...current, env: { ...current.env, program: e.target.value } })} />
      </div>
      <div>
        <label htmlFor={argsId}>{labels.args}</label>
        <textarea id={argsId} value={current.env.args.join("\n")} disabled={disabled} onChange={(e) => edit({ ...current, env: { ...current.env, args: e.target.value === "" ? [] : e.target.value.split("\n") } })} />
      </div>
      {problems.length > 0
        ? <ul role="alert" aria-label={labels.health}>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        : <p role="status">{labels.healthOk}</p>}
      <div>
        <button type="button" disabled={disabled || !dirty || stale || problems.length > 0} onClick={() => onSave({ selected: [...current.selected], env: { program: current.env.program, args: [...current.env.args] } }, state!.baseRevision)}>{labels.save}</button>
        <button type="button" disabled={!dirty} onClick={cancel}>{labels.cancel}</button>
        <button type="button" disabled={disabled || !onPreview} onClick={() => onPreview?.(current)}>{labels.preview}</button>
      </div>
      <p>{labels.previewLocal}</p>
      <Resolution resolved={resolved} labels={labels} />
    </section>
  );
}
