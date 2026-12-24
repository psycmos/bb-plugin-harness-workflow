import { useState } from "react";
import dados from "../../../../desenho/quota-cargos.json";
import { Badge, Panel } from "../../../../../src/ui/shared";
import { TeamTemplatesTab as TabOriginal } from "../../../../../src/ui/TeamTemplatesTab";
import { CascataColunasD } from "./CascadeEditor";

export * from "../../../../../src/ui/TeamTemplatesTab";

type Cargo = (typeof dados.cargos)[number];

/** Os sete estados do desenho, sempre em palavras. */
function estados(c: Cargo): string[] {
  const out: string[] = [];
  if (c.tipo !== "agente") out.push("Cargo de código: não usa modelo");
  else if (c.modelo === null) out.push("Sem modelo atribuído");
  if (c.atual === null) out.push("Ninguém ocupa o cargo agora");
  if (c.ordemEditadaNaoActiva) out.push("Ordem editada, ainda não activa");
  if (c.threadArquivadaSemSucessora) out.push("Fio arquivado, sem sucessor");
  if (c.skills.length === 0) out.push("Sem skills");
  if (c.ultimosCasos.length === 0) out.push("Sem casos recentes");
  if (out.length === 0) out.push("Em ordem");
  return out;
}

/** Variante D: ficha em gaveta lateral sobre a lista de cargos; cascata em colunas. */
export function TeamTemplatesTab(props: Parameters<typeof TabOriginal>[0] = {}) {
  const [aberto, setAberto] = useState<string | null>(dados.cargos[0]?.id ?? null);
  const cargo = dados.cargos.find((c) => c.id === aberto);
  return (
    <div data-testid="variante-d" className="relative flex flex-col gap-4">
      <div data-zona="ficha" className="relative flex min-h-[22rem] overflow-hidden rounded-md border border-border">
        <ul className="flex w-full flex-col divide-y divide-border" aria-label="Cargos">
          {dados.cargos.map((c) => (
            <li key={c.id}>
              <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-muted" aria-pressed={aberto === c.id} onClick={() => setAberto(c.id)}>
                {c.nome} <span className="text-xs text-muted-foreground">({c.tipo})</span>
              </button>
            </li>
          ))}
        </ul>
        {cargo ? (
          <aside aria-label={`Ficha de ${cargo.nome}`} className="absolute inset-y-0 right-0 w-full max-w-sm overflow-y-auto border-l border-border bg-background p-3 shadow-lg">
            <header className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{cargo.nome}</h3>
              <button type="button" className="text-xs underline" onClick={() => setAberto(null)}>Fechar ficha</button>
            </header>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt>Tipo</dt><dd>{cargo.tipo}</dd>
              <dt>Quem é agora</dt><dd>{cargo.atual ?? "ninguém"}</dd>
              <dt>Modelo</dt><dd>{cargo.modelo ?? "nenhum"}</dd>
              <dt>Ordem</dt><dd>{cargo.ordemVersao ?? "sem versão"}</dd>
              <dt>Skills</dt><dd>{cargo.skills.length ? cargo.skills.join(", ") : "nenhuma"}</dd>
            </dl>
            <div className="mt-2 flex flex-wrap gap-1">{estados(cargo).map((e) => <Badge key={e}>{e}</Badge>)}</div>
            <h4 className="mt-3 text-xs font-semibold">Últimos casos</h4>
            <ul className="text-xs">
              {cargo.ultimosCasos.map((k) => <li key={k.quando}>{k.quando.slice(0, 10)}: {k.resumo}</li>)}
            </ul>
          </aside>
        ) : (
          <p className="absolute right-3 top-3 text-xs text-muted-foreground">Nenhuma ficha aberta.</p>
        )}
      </div>
      <CascataColunasD />
      <Panel title="Equipa e modelos (original)" description="Separador de produto, sem alterações.">
        <TabOriginal {...props} />
      </Panel>
    </div>
  );
}
