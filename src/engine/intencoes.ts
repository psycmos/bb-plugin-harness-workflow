import { z } from "zod";

/** Módulo puro: forma da saída de `intencoes.mjs --listar --json` (peça A) e agrupamento para o ecrã. */

const DATA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const dataSchema = z.string().regex(DATA);
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const IntencaoEntradaSchema = z.object({
  id: z.string(),
  titulo: z.string(),
  autor: z.string(),
  ambito: z.string(),
  inicio: dataSchema,
  fim: z.union([dataSchema, z.literal("ate-eu-dizer")]),
  texto: z.string(),
  naoFazer: z.string(),
  ponteiro: z.string(),
  estado: z.enum(["activa", "expirada", "futura"]),
}).strict();

const contagensSchema = z.object({
  total: z.number().int().nonnegative(),
  activas: z.number().int().nonnegative(),
  expiradas: z.number().int().nonnegative(),
  futuras: z.number().int().nonnegative(),
}).strict();

export const IntencoesSaidaSchema = z.object({
  versao: z.literal(1),
  ok: z.boolean(),
  ficheiro: z.string().nullable(),
  sha256: hashSchema.nullable(),
  bytes: z.number().int().nonnegative().nullable(),
  agora: dataSchema.nullable(),
  entradas: z.array(IntencaoEntradaSchema),
  contagens: contagensSchema,
  erros: z.array(z.string()),
}).strict().superRefine((v, ctx) => {
  const falha = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  const conta = (e: string) => v.entradas.filter((x) => x.estado === e).length;
  const c = v.contagens;
  if (c.total !== v.entradas.length || c.activas !== conta("activa") || c.expiradas !== conta("expirada") || c.futuras !== conta("futura")) {
    falha("contagens não batem com as entradas");
  }
  if (v.ok) {
    if (v.erros.length > 0) falha("ok:true com erros");
    if (v.ficheiro === null || v.sha256 === null || v.bytes === null || v.agora === null) falha("ok:true com campo nulo");
  } else {
    if (v.entradas.length > 0) falha("ok:false com entradas");
    if (v.erros.length < 1) falha("ok:false sem erros");
  }
});

export type IntencaoEntrada = z.infer<typeof IntencaoEntradaSchema>;
export type IntencoesSaida = z.infer<typeof IntencoesSaidaSchema>;

export interface IntencoesAgrupadas {
  ambitos: Array<{ ambito: string; entradas: IntencaoEntrada[] }>;
  reconfirmar: IntencaoEntrada[];
}

const GLOBAL = "global";

function ordemAmbito(a: string, b: string): number {
  if (a === b) return 0;
  if (a === GLOBAL) return -1;
  if (b === GLOBAL) return 1;
  return a < b ? -1 : 1;
}

export function agruparIntencoes(valor: Pick<IntencoesSaida, "entradas">): IntencoesAgrupadas {
  const porAmbito = new Map<string, IntencaoEntrada[]>();
  const reconfirmar: IntencaoEntrada[] = [];
  for (const e of valor.entradas) {
    if (e.estado === "expirada") {
      reconfirmar.push(e);
      continue;
    }
    const lista = porAmbito.get(e.ambito);
    if (lista) lista.push(e);
    else porAmbito.set(e.ambito, [e]);
  }
  const ambitos = [...porAmbito.keys()]
    .sort(ordemAmbito)
    .map((ambito) => ({ ambito, entradas: porAmbito.get(ambito)! }));
  return { ambitos, reconfirmar };
}
