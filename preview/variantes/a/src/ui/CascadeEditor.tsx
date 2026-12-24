// Variante A (pré-visualização temporária, fora do pacote): quota em barras por modelo.
import dados from "../../../../desenho/quota-cargos.json";

export * from "../../../../../src/ui/CascadeEditor";

type Fornecedor = (typeof dados.fornecedores)[number];

const fmtData = (iso: string | null): string => (iso === null ? "sem data de reposição" : iso.slice(0, 16).replace("T", " ") + " UTC");

function Barra({ pct, reserva }: { pct: number; reserva?: number }) {
  const acima = reserva !== undefined && pct >= reserva;
  return (
    <div className="relative h-2 w-full overflow-hidden rounded bg-muted" role="img" aria-label={`${pct}% usado${reserva !== undefined ? `, reserva a ${reserva}%` : ""}`}>
      <div className={acima ? "h-full bg-amber-500" : "h-full bg-primary"} style={{ width: `${Math.min(100, pct)}%` }} />
      {reserva !== undefined ? <div className="absolute inset-y-0 w-px bg-foreground" style={{ left: `${reserva}%` }} /> : null}
    </div>
  );
}

/** Zona da cascata: quota por modelo em barras, reserva por fornecedor, laboratórios por lista, degrau e ensaio «quem revê?». */
export function CascataVarianteA() {
  const porId = new Map<string, Fornecedor>(dados.fornecedores.map((f) => [f.id, f]));
  const e = dados.ensaioRevisor;
  return (
    <section data-zona="cascata" aria-label="Cascata e quota" className="grid gap-4 rounded-md border border-border bg-card p-3 text-sm">
      <h3 className="text-base font-semibold">Cascata e quota</h3>
      <div className="grid gap-4 @3xl:grid-cols-2">
        <div className="grid gap-2">
          <h4 className="font-medium">Reserva por fornecedor</h4>
          <ul className="grid gap-2">
            {dados.fornecedores.map((f) => (
              <li key={f.id} className="grid gap-1">
                <div className="flex flex-wrap justify-between gap-2">
                  <span>{f.nome}</span>
                  <span className="text-xs text-muted-foreground">
                    {f.semLeitura ? "sem leitura de quota" : `${f.usadoPct}% usado, reserva a ${f.reservaPct}%`} · repõe em {fmtData(f.reposicaoEm)}
                  </span>
                </div>
                <Barra pct={f.usadoPct} reserva={f.reservaPct} />
              </li>
            ))}
          </ul>
        </div>
        <div className="grid gap-3">
          {dados.listas.map((l) => (
            <div key={l.id} className="grid gap-1 rounded-md border border-border p-2" data-lista={l.id}>
              <div className="flex flex-wrap justify-between gap-2">
                <h4 className="font-medium">{l.nome}</h4>
                <span className="text-xs text-muted-foreground">degrau em uso: {l.degrau}</span>
              </div>
              {l.laboratorios < 3 ? (
                <p role="alert" className="rounded bg-amber-500/15 px-2 py-1 text-xs text-amber-600 dark:text-amber-400">
                  Aviso: só {l.laboratorios} laboratórios na lista (mínimo recomendado: 3).
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">{l.laboratorios} laboratórios na lista.</p>
              )}
              {l.modelos.length === 0 ? <p className="text-xs text-muted-foreground">Sem modelos nesta lista.</p> : null}
              {l.modelos.map((m) => (
                <div key={m.id} className="grid gap-0.5">
                  <div className="flex justify-between text-xs">
                    <span>{m.id} · {porId.get(m.fornecedor)?.nome ?? m.fornecedor}</span>
                    <span>{m.usadoPct}%</span>
                  </div>
                  <Barra pct={m.usadoPct} reserva={porId.get(m.fornecedor)?.reservaPct} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="rounded-md border border-dashed border-border p-2" data-testid="ensaio-revisor">
        <h4 className="font-medium">Quem revê?</h4>
        <p>
          Autor «{e.autor}» ({e.tier}) é revisto por «{e.revisor}» no degrau {e.degrau}.
        </p>
      </div>
    </section>
  );
}
