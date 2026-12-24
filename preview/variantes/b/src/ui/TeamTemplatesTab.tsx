// Opção B (temporária, fora do pacote): cartões por cargo em grelha, quota em anel ao lado do modelo.
// Substitui o separador «Equipa & Templates» só na pré-visualização; o original continua reexportado.
import dados from "../../../../desenho/quota-cargos.json";
import { Anel, CascataVarianteB } from "./CascadeEditor";

export * from "../../../../../src/ui/TeamTemplatesTab";

type Cargo = (typeof dados.cargos)[number];

const dataPt = (iso: string): string => iso.slice(0, 16).replace("T", " ");

function Estados({ c }: { c: Cargo }) {
  const marcas: string[] = [];
  if (c.ordemVersao === null && c.tipo === "agente") marcas.push("Sem ordem");
  if (c.ordemEditadaNaoActiva) marcas.push("Ordem editada, ainda não activa");
  if (c.threadArquivadaSemSucessora) marcas.push("Sem sucessora");
  return (
    <div className="flex flex-wrap gap-1">
      {marcas.map((t) => (
        <span key={t} className="rounded-md bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
          {t}
        </span>
      ))}
    </div>
  );
}

function Cartao({ c }: { c: Cargo }) {
  const modelo = dados.listas.flatMap((l) => l.modelos).find((m) => m.id === c.modelo);
  return (
    <article className="flex flex-col gap-2 rounded-lg border border-border p-3" data-cartao-cargo={c.id}>
      <header className="flex items-center justify-between gap-2">
        <h4 className="font-semibold">{c.nome}</h4>
        <span className="rounded-md bg-muted px-2 py-0.5 text-xs">{c.tipo === "agente" ? "Agente" : "Código"}</span>
      </header>
      <div className="text-sm">Agora: {c.atual ?? "ninguém"}</div>
      <div className="flex items-center justify-between gap-2 text-sm">
        <span>Modelo: {c.modelo ?? "sem modelo"}</span>
        {modelo ? <Anel pct={modelo.usadoPct} rotulo={modelo.id} /> : null}
      </div>
      <div className="text-xs text-muted-foreground">Ordem {c.ordemVersao ?? "—"}</div>
      <Estados c={c} />
      <div className="text-xs">Skills: {c.skills.length > 0 ? c.skills.join(", ") : "nenhuma"}</div>
      <ul className="text-xs text-muted-foreground">
        {c.ultimosCasos.length === 0 ? <li>Sem casos recentes</li> : null}
        {c.ultimosCasos.map((u) => (
          <li key={u.quando}>
            {dataPt(u.quando)} · {u.resumo}
          </li>
        ))}
      </ul>
    </article>
  );
}

export function TeamTemplatesTab() {
  return (
    <div data-testid="variante-b" className="flex flex-col gap-4 overflow-y-auto">
      <section data-zona="ficha" className="flex flex-col gap-3">
        <h3 className="text-base font-semibold">Cargos</h3>
        <div className="grid gap-3 @3xl:grid-cols-3">
          {dados.cargos.map((c) => (
            <Cartao key={c.id} c={c} />
          ))}
        </div>
      </section>
      <CascataVarianteB />
    </div>
  );
}
