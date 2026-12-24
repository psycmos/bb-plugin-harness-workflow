// Variante A (pré-visualização temporária, fora do pacote): lista de cargos à esquerda, ficha à direita.
import { useState } from "react";
import dados from "../../../../desenho/quota-cargos.json";
import { Badge, Panel } from "../../../../../src/ui/shared";
import { CascataVarianteA } from "./CascadeEditor";

export * from "../../../../../src/ui/TeamTemplatesTab";

type Cargo = (typeof dados.cargos)[number];

/** Os sete estados do desenho, sempre em palavras. */
function estados(c: Cargo): string[] {
  const forn = dados.fornecedores.find((f) => f.id === dados.listas.flatMap((l) => l.modelos).find((m) => m.id === c.modelo)?.fornecedor);
  const lista = dados.listas.find((l) => l.modelos.some((m) => m.id === c.modelo));
  const out: string[] = [];
  if (c.tipo === "codigo") out.push("Cargo de código: não tem fio de conversa nem modelo.");
  if (c.ordemEditadaNaoActiva) out.push("Ordem editada mas ainda não activa.");
  if (c.threadArquivadaSemSucessora) out.push("Fio arquivado sem sucessor.");
  if (forn?.semLeitura) out.push("Modelo sem leitura de quota.");
  if (forn && forn.usadoPct >= forn.reservaPct) out.push("Reserva do fornecedor atingida.");
  if (lista && lista.laboratorios < 3) out.push("Lista com menos de 3 laboratórios.");
  if (out.length === 0) out.push("Normal: tudo em ordem.");
  return out;
}

export function TeamTemplatesTab() {
  const [sel, setSel] = useState(dados.cargos[0].id);
  const cargo = dados.cargos.find((c) => c.id === sel) ?? dados.cargos[0];
  return (
    <div data-testid="variante-a" className="grid gap-4 p-2 text-sm">
      <Panel title="Cargos" className="" bodyClassName="grid gap-3 @3xl:grid-cols-[14rem_1fr]">
      <div data-zona="ficha" aria-label="Cargos" className="contents">
        <ul role="list" className="grid content-start gap-1">
          {dados.cargos.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                aria-current={c.id === sel ? "true" : undefined}
                onClick={() => setSel(c.id)}
                className={`w-full rounded-md px-2 py-1 text-left ${c.id === sel ? "bg-primary/15 font-medium" : "hover:bg-muted"}`}
              >
                {c.nome}
              </button>
            </li>
          ))}
        </ul>
        <article className="grid content-start gap-2" data-testid="ficha-cargo">
          <h3 className="text-base font-semibold">{cargo.nome}</h3>
          <dl className="grid grid-cols-[8rem_1fr] gap-x-2 gap-y-1">
            <dt className="text-muted-foreground">Tipo</dt>
            <dd><Badge>{cargo.tipo === "codigo" ? "Código" : "Agente"}</Badge></dd>
            <dt className="text-muted-foreground">Quem é agora</dt>
            <dd>{cargo.atual}</dd>
            <dt className="text-muted-foreground">Modelo</dt>
            <dd>{cargo.modelo}</dd>
            <dt className="text-muted-foreground">Ordem</dt>
            <dd>{cargo.ordemVersao === null ? <Badge>Sem ordem</Badge> : <Badge tone="info">versão {cargo.ordemVersao}</Badge>}</dd>
            <dt className="text-muted-foreground">Skills</dt>
            <dd>{cargo.skills.length ? cargo.skills.join(", ") : "nenhuma"}</dd>
          </dl>
          <div>
            <h4 className="font-medium">Estado</h4>
            <ul className="list-disc pl-5">{estados(cargo).map((s) => <li key={s}>{s}</li>)}</ul>
          </div>
          <div>
            <h4 className="font-medium">Últimos casos</h4>
            {cargo.ultimosCasos.length === 0 ? <p className="text-muted-foreground">Sem casos registados.</p> : (
              <ul className="grid gap-0.5">{cargo.ultimosCasos.map((k) => <li key={k.quando}>{k.quando.slice(0, 16).replace("T", " ")} · {k.resumo}</li>)}</ul>
            )}
          </div>
        </article>
      </div>
      </Panel>
      <CascataVarianteA />
    </div>
  );
}
