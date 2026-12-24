// Variante C (código temporário, fora do pacote): cascata com quota em texto e marca de reserva.
import dados from "../../../../desenho/quota-cargos.json";
import { Badge, Panel } from "../../../../../src/ui/shared";

export * from "../../../../../src/ui/CascadeEditor";

type Fornecedor = (typeof dados.fornecedores)[number];

const nomeFornecedor = (id: string): string => dados.fornecedores.find((f) => f.id === id)?.nome ?? id;

function marcaReserva(f: Fornecedor): string {
  if (f.semLeitura) return "sem leitura";
  return f.usadoPct >= f.reservaPct ? "reserva activa" : "abaixo da reserva";
}

function reposicao(f: Fornecedor): string {
  return f.reposicaoEm ? `repõe em ${f.reposicaoEm.slice(0, 10)}` : "reposição desconhecida";
}

export function CascataC() {
  const ensaio = dados.ensaioRevisor;
  return (
    <Panel title="Cascata e quota" description="Uso da quota por modelo, reserva por fornecedor e laboratórios por lista.">
      <div data-zona="cascata" className="flex flex-col gap-4 text-xs">
        <section aria-label="Reserva por fornecedor">
          <h4 className="mb-1 text-sm font-semibold">Reserva por fornecedor</h4>
          <ul className="flex flex-col gap-1">
            {dados.fornecedores.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-2 border-b border-border py-1">
                <span className="font-medium">{f.nome}</span>
                <span>{f.semLeitura ? "uso sem leitura" : `usado ${f.usadoPct}%`}</span>
                <span>reserva a {f.reservaPct}%</span>
                <Badge>{marcaReserva(f)}</Badge>
                <span className="text-muted-foreground">{reposicao(f)}</span>
              </li>
            ))}
          </ul>
        </section>
        {dados.listas.map((l) => (
          <section key={l.id} aria-label={l.nome}>
            <h4 className="mb-1 flex flex-wrap items-center gap-2 text-sm font-semibold">
              {l.nome}
              <Badge>{`degrau em uso: ${l.degrau}`}</Badge>
              <span className={l.laboratorios < 3 ? "text-amber-500" : "text-muted-foreground"}>
                {l.laboratorios < 3 ? `aviso: ${l.laboratorios} laboratórios, menos de 3` : `${l.laboratorios} laboratórios`}
              </span>
            </h4>
            {l.modelos.length === 0 ? (
              <p role="status" className="text-muted-foreground">Lista sem modelos.</p>
            ) : (
              <ol className="flex flex-col gap-1">
                {l.modelos.map((m) => {
                  const f = dados.fornecedores.find((x) => x.id === m.fornecedor);
                  return (
                    <li key={m.id} className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{m.id}</span>
                      <span>{nomeFornecedor(m.fornecedor)}</span>
                      <span>{`quota usada ${m.usadoPct}%`}</span>
                      {f && m.usadoPct >= f.reservaPct ? <Badge>marca de reserva</Badge> : null}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        ))}
        <section aria-label="Quem revê?">
          <h4 className="mb-1 text-sm font-semibold">Quem revê?</h4>
          <p>{`Autor ${ensaio.autor} (${ensaio.tier}) → revisor ${ensaio.revisor}, degrau ${ensaio.degrau}.`}</p>
        </section>
      </div>
    </Panel>
  );
}
