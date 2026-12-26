import { useEffect, useState, type ReactNode } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { cargoProvenanceContract } from "../server/cargo-provenance";
import { cascadeEntrySchema } from "../engine/cascade";
import type { RoleSkillsController } from "./TeamTemplatesTab";
import { Badge, Panel, selectClass, useHarness } from "./shared";

type Contract = typeof cargoProvenanceContract;
type ReadMethod = keyof Contract;
type Result<K extends ReadMethod> = z.output<Contract[K]["output"]>;
type ReadState<T> = { status: "loading" } | { status: "error" } | { status: "ready"; data: T };

export function useCargoRead<K extends ReadMethod>(method: K): ReadState<Result<K>> {
  const rpc = useRpc<Contract>();
  const [state, setState] = useState<ReadState<Result<K>>>({ status: "loading" });
  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => rpc.call(method, null)).then(
      (data) => {
        if (active) setState(data == null ? { status: "error" } : { status: "ready", data: data as Result<K> });
      },
      () => { if (active) setState({ status: "error" }); },
    );
    return () => { active = false; };
  }, [method, rpc]);
  return state;
}

export function CargoRead<T>({ state, children }: { state: ReadState<T>; children: (data: T) => ReactNode }) {
  if (state.status === "ready") return <>{children(state.data)}</>;
  if (state.status === "error") return <p role="status">Fonte indisponível. Reabre o separador para repetir a leitura.</p>;
  return <p role="status">A ler o harness…</p>;
}

export function Source({ children }: { children: ReactNode }) {
  return <code className="block break-all text-xs text-muted-foreground">{children}</code>;
}

export function CargoValues({ values }: { values: { label: string; path: string; value: unknown }[] }) {
  if (values.length === 0) return <p className="text-muted-foreground">Sem valor nesta fonte.</p>;
  return <ul className="space-y-2">{values.map(({ label, path, value }) =>
    <li key={label + path}>
      <div className="font-medium">{label}</div>
      <Source>{path}</Source>
      {typeof value === "string" ? <div className="break-words">{value}</div> :
        <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(value, null, 2)}</pre>}
    </li>
  )}</ul>;
}

const cascadeEntries = z.array(cascadeEntrySchema.extend({ unknown: z.literal(true).optional() }));
const viewCascadesSchema = z.object({ workerCascade: cascadeEntries, reserveCascade: cascadeEntries, reviewerCascade: cascadeEntries });
const cascadeKeys = { worker: ["workerCascade", "reserveCascade"], reviewer: ["reviewerCascade"] } as const;

export function CargoCards({ roleSkills }: { roleSkills?: RoleSkillsController }) {
  const state = useCargoRead("cargos_fichas");
  const { team } = useHarness();
  const cascades = viewCascadesSchema.safeParse(team && "cascades" in team ? team.cascades : null);
  const [selected, setSelected] = useState<string>("dono");
  return <Panel title="Fichas por cargo">
    <CargoRead state={state}>{({ ref, roles }) => {
      const role = roles.find(({ id }) => id === selected) ?? roles[0];
      if (!role) return <p>Sem fichas na fonte.</p>;
      const cascadeNames = cascadeKeys[role.id as keyof typeof cascadeKeys] ?? [];
      const activeModels = cascadeNames.flatMap((key) => cascades.success ? [{
        label: key, path: "Plugin · team_get.cascades",
        value: cascades.data[key].filter(({ enabled, unknown }) => enabled && !unknown).map(({ modelId }) => modelId),
      }] : []);
      const configuredSkills = roleSkills?.selectedByRole[role.id];
      const policySkills = configuredSkills ? [{
        label: "Selecção do papel", path: "Plugin · profiles_get", value: configuredSkills,
      }] : [];
      return <div className="space-y-3">
        <Source>Harness · main @ {ref}</Source>
        <label className="grid gap-1 text-sm">
          Cargo
          <select className={selectClass} value={role.id} onChange={(event) => setSelected(event.target.value)}>
            {roles.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <article className="min-w-0 space-y-3 text-sm" aria-label={role.name}>
          <div className="flex items-center gap-2"><h3 className="font-semibold">{role.name}</h3><Badge>{role.type}</Badge></div>
          <dl className="grid gap-3 @xl:grid-cols-[minmax(7rem,auto)_minmax(0,1fr)]">
            <dt className="font-semibold">Modelo</dt><dd><CargoValues values={[...activeModels, ...role.models]} /></dd>
            <dt className="font-semibold">Ordem e versão</dt>
            <dd>{role.orders.length === 0 ? <p className="text-muted-foreground">Sem ordem versionada identificada.</p> :
              <ul className="space-y-1">{role.orders.map(({ path, sha, date }) =>
                <li key={path}><Source>{path} · {sha} · {date}</Source></li>
              )}</ul>}</dd>
            <dt className="font-semibold">Skills</dt><dd><CargoValues values={[...role.skills, ...policySkills]} /></dd>
            <dt className="font-semibold">Definições</dt><dd><CargoValues values={role.settings} /></dd>
          </dl>
        </article>
      </div>;
    }}</CargoRead>
  </Panel>;
}
