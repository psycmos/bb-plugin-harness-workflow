import { agruparIntencoes, type IntencaoEntrada } from "../engine/intencoes";
import { Badge, Panel } from "./shared";
import { CargoRead, CargoValues, Source, useCargoRead } from "./CargoCards";

function Intention({ entry }: { entry: IntencaoEntrada }) {
  return <li className="space-y-1 rounded-md border border-border p-3">
    <div className="flex flex-wrap items-center gap-2"><strong>{entry.titulo}</strong><Badge>{entry.estado}</Badge></div>
    <dl className="flex flex-wrap gap-x-3 text-xs">
      <div><dt className="inline font-medium">Âmbito </dt><dd className="inline">{entry.ambito}</dd></div>
      <div><dt className="inline font-medium">Início </dt><dd className="inline">{entry.inicio}</dd></div>
      <div><dt className="inline font-medium">Fim </dt><dd className="inline">{entry.fim}</dd></div>
    </dl>
    <p>{entry.texto}</p>
    {entry.naoFazer && <p>{entry.naoFazer}</p>}
    {entry.ponteiro && <Source>{entry.ponteiro}</Source>}
  </li>;
}

export function CargoContracts() {
  const intentions = useCargoRead("cargos_intencoes");
  const orders = useCargoRead("cargos_ordens");
  const skills = useCargoRead("cargos_skills");
  const limits = useCargoRead("cargos_tectos");
  return <>
    <Panel title="Intenções" description="Leitura da release instalada. Gravação reservada ao dono, por ligar.">
      <CargoRead state={intentions}>{({ release, value }) => {
        if (!value.ok) return <p role="status">O harness recusou a leitura do ficheiro de intenções.</p>;
        const { ambitos, reconfirmar } = agruparIntencoes(value);
        return <div className="space-y-3 text-sm">
          <Source>{value.ficheiro} · {release}</Source>
          {value.entradas.length === 0 && <p>O ficheiro está vazio.</p>}
          {ambitos.map(({ ambito, entradas }) => <section key={ambito}>
            <h3 className="font-semibold">{ambito}</h3>
            <ul className="space-y-2">{entradas.map((entry) => <Intention key={entry.id} entry={entry} />)}</ul>
          </section>)}
          {reconfirmar.length > 0 && <section>
            <h3 className="font-semibold">A reconfirmar</h3>
            <ul className="space-y-2">{reconfirmar.map((entry) => <Intention key={entry.id} entry={entry} />)}</ul>
          </section>}
        </div>;
      }}</CargoRead>
    </Panel>
    <Panel title="Ordens">
      <CargoRead state={orders}>{({ orders }) => <div className="space-y-2 text-sm">
        {orders.map(({ path, title, sha, date, text }) =>
          <details key={path + title} className="rounded-md border border-border p-2">
            <summary className="cursor-pointer font-medium">{title}</summary>
            <Source>{path} · {sha} · {date}</Source>
            <pre className="mt-2 whitespace-pre-wrap break-words text-xs">{text}</pre>
          </details>)}
      </div>}</CargoRead>
    </Panel>
    <Panel title="Skills">
      <CargoRead state={skills}>{({ release, manifest, skills }) => <div className="space-y-2 text-sm">
        <Source>{manifest} · {release}</Source>
        <ul className="space-y-2">{skills.map((skill) => <li key={skill.id}>
          <div className="flex flex-wrap items-center gap-2">
            <strong>{skill.id}</strong>
            <Badge tone={skill.status === "difere" ? "medium" : undefined}>
              {skill.status === "difere" ? "A cópia do plugin difere do harness" : skill.status}
            </Badge>
          </div>
          {skill.harnessPath && <Source>{skill.harnessPath}</Source>}
          {skill.bundledPath && <Source>{skill.bundledPath}</Source>}
        </li>)}</ul>
      </div>}</CargoRead>
    </Panel>
    <Panel title="Tectos do portão por projecto" description="Valores configurados. Os prazos de cada execução podem ser mais curtos.">
      <CargoRead state={limits}>{({ ref, projects }) => <div className="space-y-2 text-sm">
        <Source>Harness · main @ {ref}</Source>
        {projects.map(({ project, composite, entry, suite }) =>
          <details key={project} className="rounded-md border border-border p-2">
            <summary className="cursor-pointer font-medium">{project}</summary>
            <CargoValues values={suite ? [entry, composite, suite] : [entry, composite]} />
          </details>)}
      </div>}</CargoRead>
    </Panel>
  </>;
}
