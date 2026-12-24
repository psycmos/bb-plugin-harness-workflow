import dados from "../../../../desenho/quota-cargos.json";
import { Badge, Panel } from "../../../../../src/ui/shared";

export * from "../../../../../src/ui/CascadeEditor";

type Lista = (typeof dados.listas)[number];

const fmt = (iso: string | null): string => (iso === null ? "sem data de reposição" : iso.slice(0, 10));

/** Variante D: cascata em colunas por lista, com o degrau em uso no topo. */
export function CascataColunasD() {
  const fornecedor = (id: string) => dados.fornecedores.find((f) => f.id === id);
  return (
    <div data-zona="cascata" className="flex flex-col gap-3">
      <Panel title="Cascata por lista" description="Uso da quota por modelo, reserva por fornecedor e degrau em uso (dados simulados).">
        <div className="grid gap-4 @3xl:grid-cols-2">
          {dados.listas.map((lista: Lista) => (
            <section key={lista.id} aria-label={lista.nome} className="flex min-w-0 flex-col gap-2">
              <header className="flex flex-wrap items-center gap-2">
                <h4 className="text-sm font-semibold">{lista.nome}</h4>
                <Badge>Degrau em uso: {lista.degrau}</Badge>
                {lista.laboratorios < 3 ? (
                  <span role="status" className="text-xs text-amber-500">
                    Aviso: apenas {lista.laboratorios} laboratórios (mínimo recomendado: 3)
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">{lista.laboratorios} laboratórios</span>
                )}
              </header>
              {lista.modelos.length === 0 ? (
                <p className="text-xs text-muted-foreground">Lista vazia: nenhum modelo nesta lista.</p>
              ) : (
                <ol className="flex flex-col gap-1.5">
                  {lista.modelos.map((m) => {
                    const f = fornecedor(m.fornecedor);
                    const reservaAtingida = f !== undefined && f.usadoPct >= f.reservaPct;
                    return (
                      <li key={m.id} className="rounded-md border border-border p-2 text-xs">
                        <div className="font-medium">{m.id}</div>
                        <div>Uso da quota: {m.usadoPct}%</div>
                        {f ? (
                          <div className="text-muted-foreground">
                            {f.nome}: reserva em {f.reservaPct}%, reposição {fmt(f.reposicaoEm)}
                            {f.semLeitura ? " · sem leitura de quota" : ""}
                            {reservaAtingida ? " · reserva atingida" : ""}
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>
          ))}
        </div>
        <section aria-label="Reserva por fornecedor" className="mt-3 flex flex-col gap-1.5" data-testid="fornecedores">
          <h4 className="text-sm font-semibold">Reserva por fornecedor</h4>
          <ul className="grid gap-1.5 @3xl:grid-cols-2">
            {dados.fornecedores.map((f) => {
              const nModelos = dados.listas.reduce((n, l) => n + l.modelos.filter((m) => m.fornecedor === f.id).length, 0);
              return (
                <li key={f.id} className="rounded-md border border-border p-2 text-xs">
                  <div className="font-medium">{f.nome}</div>
                  <div className="text-muted-foreground">
                    Uso {f.usadoPct}%, reserva em {f.reservaPct}%, reposição {fmt(f.reposicaoEm)}
                    {f.semLeitura ? " · sem leitura de quota" : ""}
                    {!f.semLeitura && f.usadoPct >= f.reservaPct ? " · reserva atingida" : ""}
                    {nModelos === 0 ? " · sem modelos em nenhuma lista" : ""}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
        <p className="mt-3 text-xs text-muted-foreground" data-testid="ensaio-revisor">
          Ensaio «quem revê?»: autor {dados.ensaioRevisor.autor} ({dados.ensaioRevisor.tier}) é revisto por{" "}
          {dados.ensaioRevisor.revisor} no degrau {dados.ensaioRevisor.degrau}.
        </p>
      </Panel>
    </div>
  );
}
