// Variante C (código temporário, fora do pacote): tabela densa por cargo com linha expansível.
import { Fragment, useState } from "react";
import dados from "../../../../desenho/quota-cargos.json";
import { Button } from "../../../../../components/ui/button";
import { Badge, Panel } from "../../../../../src/ui/shared";
import { CascataC } from "./CascadeEditor";

export * from "../../../../../src/ui/TeamTemplatesTab";

type Cargo = (typeof dados.cargos)[number];

/** Os sete estados do desenho, sempre em palavras. */
function estados(c: Cargo): string[] {
  const f = dados.fornecedores.find((x) => c.modelo && dados.listas.some((l) => l.modelos.some((m) => m.id === c.modelo && m.fornecedor === x.id)));
  const saida: string[] = [];
  if (c.tipo === "codigo") saida.push("é código, não agente");
  if (c.threadArquivadaSemSucessora) saida.push("fio arquivado sem sucessor");
  if (c.ordemEditadaNaoActiva) saida.push("ordem editada, ainda não activa");
  if (c.tipo === "agente" && !c.modelo) saida.push("sem modelo");
  if (f?.semLeitura) saida.push("quota sem leitura");
  if (f && !f.semLeitura && c.modelo) {
    const m = dados.listas.flatMap((l) => l.modelos).find((x) => x.id === c.modelo);
    if (m && m.usadoPct >= f.reservaPct) saida.push("reserva activa");
  }
  if (c.ultimosCasos.length === 0) saida.push("sem casos recentes");
  return saida.length > 0 ? saida : ["tudo em ordem"];
}

function FichaC() {
  const [aberto, setAberto] = useState<string | null>(dados.cargos[0]?.id ?? null);
  return (
    <Panel title="Cargos" description="Tabela densa por cargo; abre a linha para ver a ficha.">
      <div data-zona="ficha" className="overflow-x-auto">
        <table role="table" className="w-full text-xs">
          <thead>
            <tr className="text-left">
              <th className="p-1">Cargo</th>
              <th className="p-1">Tipo</th>
              <th className="p-1">Modelo</th>
              <th className="p-1">Ordem</th>
              <th className="p-1">Estado</th>
              <th className="p-1"><span className="sr-only">Ficha</span></th>
            </tr>
          </thead>
          <tbody>
            {dados.cargos.map((c) => {
              const aberta = aberto === c.id;
              return (
                <Fragment key={c.id}>
                  <tr className="border-t border-border">
                    <td className="p-1 font-medium">{c.nome}</td>
                    <td className="p-1">{c.tipo === "codigo" ? "código" : "agente"}</td>
                    <td className="p-1">{c.modelo ?? "sem modelo"}</td>
                    <td className="p-1">{c.ordemVersao ?? "sem ordem"}</td>
                    <td className="p-1">{estados(c).join("; ")}</td>
                    <td className="p-1">
                      <Button type="button" variant="outline" size="sm" aria-expanded={aberta} onClick={() => setAberto(aberta ? null : c.id)}>
                        {aberta ? "Fechar" : "Abrir"}
                      </Button>
                    </td>
                  </tr>
                  {aberta ? (
                    <tr data-testid={`ficha-${c.id}`}>
                      <td colSpan={6} className="bg-muted/30 p-2">
                        <p>{`Quem é agora: ${c.atual ?? "não aplicável (código)"}`}</p>
                        <p>{`Modelo: ${c.modelo ?? "sem modelo"} · ordem ${c.ordemVersao ?? "sem versão"}`}</p>
                        <p className="flex flex-wrap items-center gap-1">
                          Skills: {c.skills.length === 0 ? "nenhuma" : c.skills.map((s) => <Badge key={s}>{s}</Badge>)}
                        </p>
                        <p>Últimos casos:</p>
                        <ul className="list-disc pl-4">
                          {c.ultimosCasos.length === 0 ? <li>nenhum</li> : c.ultimosCasos.map((k) => <li key={k.quando}>{`${k.quando.slice(0, 16).replace("T", " ")} · ${k.resumo}`}</li>)}
                        </ul>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

export function TeamTemplatesTab() {
  return (
    <div data-testid="variante-c" className="flex h-full min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
      <FichaC />
      <CascataC />
    </div>
  );
}
