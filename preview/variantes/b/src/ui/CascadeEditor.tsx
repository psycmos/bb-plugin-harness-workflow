// Opção B (temporária, fora do pacote): cascata com quota em anel ao lado de cada modelo.
// Reexporta o módulo de produto por caminho relativo e acrescenta a zona `cascata` do desenho.
import dados from "../../../../desenho/quota-cargos.json";

import { Badge, Panel } from "../../../../../src/ui/shared";

export * from "../../../../../src/ui/CascadeEditor";

type Fornecedor = (typeof dados.fornecedores)[number];

const tom = (pct: number): string => (pct >= 80 ? "#d97706" : "#3ecf8e");

export function Anel({ pct, rotulo }: { pct: number; rotulo: string }) {
  const r = 15;
  const c = 2 * Math.PI * r;
  return (
    <span className="inline-flex items-center gap-2" data-anel={pct}>
      <svg
        width="40"
        height="40"
        viewBox="0 0 40 40"
        role="img"
        aria-label={`${rotulo}: ${pct}%`}
      >
        <circle
          cx="20"
          cy="20"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.15"
          strokeWidth="5"
        />
        <circle
          cx="20"
          cy="20"
          r={r}
          fill="none"
          stroke={tom(pct)}
          strokeWidth="5"
          strokeDasharray={`${(c * pct) / 100} ${c}`}
          transform="rotate(-90 20 20)"
        />
      </svg>
      <span className="text-sm tabular-nums">{pct} %</span>
    </span>
  );
}

const dataPt = (iso: string): string => iso.slice(0, 16).replace("T", " ");

export function CascataVarianteB() {
  const forn = new Map<string, Fornecedor>(
    dados.fornecedores.map((f) => [f.id, f]),
  );
  const ens = dados.ensaioRevisor;
  const nomeCargo = (id: string): string =>
    dados.cargos.find((c) => c.id === id)?.nome ?? id;
  return (
    <div data-zona="cascata">
      <Panel title="Cascata e quota" bodyClassName="flex flex-col gap-4">
        <div className="grid gap-3 @3xl:grid-cols-4">
          {dados.fornecedores.map((f) => (
            <div
              key={f.id}
              className="rounded-md border border-border p-3"
              data-fornecedor={f.id}
            >
              <div className="font-medium">{f.nome}</div>
              {f.semLeitura ? (
                <div className="text-sm text-amber-600">Sem leitura</div>
              ) : (
                <>
                  <Anel pct={f.usadoPct} rotulo={f.nome} />
                  <div className="text-xs text-muted-foreground">
                    Reserva {f.reservaPct} %
                  </div>
                  {f.reposicaoEm !== null ? (
                    <div className="text-xs text-muted-foreground">
                      Reposição {dataPt(f.reposicaoEm)}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ))}
        </div>
        <div className="grid gap-3 @3xl:grid-cols-2">
          {dados.listas.map((l) => (
            <div
              key={l.id}
              className="rounded-md border border-border p-3"
              data-lista={l.id}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{l.nome}</span>
                <Badge>Degrau {l.degrau}</Badge>
                {l.laboratorios < 3 ? (
                  <Badge tone="medium">
                    Menos de 3 laboratórios ({l.laboratorios})
                  </Badge>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {l.laboratorios} laboratórios
                  </span>
                )}
              </div>
              {l.modelos.length === 0 ? (
                <div className="mt-2 text-sm text-muted-foreground">
                  Lista vazia
                </div>
              ) : (
                <ul className="mt-2 flex flex-col gap-2">
                  {l.modelos.map((m) => (
                    <li
                      key={m.id}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="text-sm">
                        {m.id}{" "}
                        <span className="text-xs text-muted-foreground">
                          ({forn.get(m.fornecedor)?.nome ?? m.fornecedor})
                        </span>
                      </span>
                      <Anel pct={m.usadoPct} rotulo={m.id} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
        <div
          className="rounded-md border border-dashed border-border p-3"
          data-ensaio="quem-reve"
        >
          <div className="font-medium">Quem revê?</div>
          <div className="text-sm">
            Autor {nomeCargo(ens.autor)}, tier {ens.tier}: revisor{" "}
            {nomeCargo(ens.revisor)} (degrau {ens.degrau}).
          </div>
        </div>
      </Panel>
    </div>
  );
}
