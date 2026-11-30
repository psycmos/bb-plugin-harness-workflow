import { triageVariantSchema, type LocalizedText, type TriageRecord, type TriageVariant } from "./types";

type TriageOptions = {
  id?: string;
  now?: Date;
  customVetoKeywords?: readonly string[];
};

type VetoFlag = Exclude<keyof TriageRecord["flags"], "readOnly">;

const vetoQuestions: Record<VetoFlag, LocalizedText> = {
  configuration: {
    en: "Which configuration is approved for change, and how should it be rolled back?",
    pt: "Que configuração está autorizada a mudar e como deve ser reposta?",
  },
  reservedEffect: {
    en: "Is this effect authorised, and what target and recovery point should be used?",
    pt: "Este efeito está autorizado e quais são o destino e o ponto de recuperação?",
  },
  securitySensitive: {
    en: "What security change is authorised, and who owns the validation?",
    pt: "Que alteração de segurança está autorizada e quem é responsável pela validação?",
  },
};

const configurationObject = /\b(?:plugins?|crews?|guardrails?|guard|guarda|equipa de agentes)\b/;
const configurationChange = /\b(?:settings?|configs?|configuration|configuracoes?|definicoes|rules?|regras|members?|membros?|change|edit|update|modify|configure|disable|enable|install|uninstall|remove|replace|altera(?:r)?|configura(?:r)?|desactiva(?:r)?|desativa(?:r)?|activa(?:r)?|ativa(?:r)?|instala(?:r)?|desinstala(?:r)?|retira(?:r)?|substitui[r]?)\b/;
const publicationAction = /\b(?:deploy|redeploy|publish|publica(?:r)?|release publicly|public release|roll out|rollout|lan[cç]a(?:r)?|faz o deploy)\b/;
const nonProduction = /\b(?:staging|local(?:ly)?|sandbox|test environment|ambiente de testes|ambiente local|pre[- ]producao)\b/;
const productionOrPublic = /\b(?:production|(?<!pre[- ])producao|prod|public(?:ly)?|public[oa]s?|registo publico)\b/;
const moneyEffect = /\b(?:payments?|pagamentos?|refunds?|reembolsos?|billing|faturacao|facturacao|money|dinheiro|charge (?:the |a )?(?:customer|card)|cobra[r]? (?:ao |o )?(?:cliente|cartao))\b/;
const migration = /\b(?:migrat(?:e|ion|ions)|migracoes|migracao|migra[r]?)\b/;
const migrationEffect = /\b(?:db|database|base de dados|d1|sql|irreversible|irreversive(?:l|is)|apply|run|execute|perform|aplica[r]?|executa[r]?)\b/;
const destructiveData = /\b(?:drop|truncate|delete|remove|apaga[r]?|elimina[r]?)\b[^.!?]*\b(?:tables?|schemas?|databases?|tabelas?|bases de dados)\b/;
const credentialValue = /\b(?:secrets?|segredos?|passwords?|palavras?-passe|senhas?|credentials?|credenciais|api keys?|chaves? (?:de )?api|tokens?|signing keys?|chaves? de assinatura)\b/;
const authTopic = /\b(?:oauth|authentication|auth|autenticacao|login|access control|controlo de acesso|mfa|2fa)\b/;

function hasReservedEffect(clause: string): boolean {
  const publication = publicationAction.test(clause) &&
    (productionOrPublic.test(clause) || !nonProduction.test(clause));
  return publication || moneyEffect.test(clause) || destructiveData.test(clause) ||
    (migration.test(clause) && migrationEffect.test(clause));
}

const action = /^(?:(?:please|por favor)\s+|(?:can|could|would|will) you\s+|podes?\s+)*(?:fix|change|update|edit|rename|correct|add|remove|delete|drop|truncate|set|reset|rotate|revoke|disable|enable|configure|install|uninstall|implement|integrate|create|build|run|apply|execute|migrate|deploy|release|publish|push|refund|issue|charge|rewrite|refactor|corrig[ei]r?|alter[ae]r?|actualiza(?:r)?|atualiza(?:r)?|edita(?:r)?|renomeia(?:r)?|adiciona(?:r)?|remove[r]?|apaga(?:r)?|elimina(?:r)?|configura(?:r)?|instala(?:r)?|desinstala(?:r)?|implementa(?:r)?|integra(?:r)?|cria(?:r)?|executa(?:r)?|aplica(?:r)?|migra(?:r)?|publica(?:r)?|desactiva(?:r)?|desativa(?:r)?|activa(?:r)?|ativa(?:r)?|revoga(?:r)?|roda[r]?|corre[r]?|lanca[r]?|muda[r]?|troca[r]?|reembolsa(?:r)?|cobra(?:r)?|refactora(?:r)?|refatora(?:r)?)\b/;
const reading = /^(?:(?:please|por favor)\s+|(?:can|could|would) you\s+|podes?\s+)*(?:who|what|how|why|when|where|which|is there|are there|explain|audit|analyse|analyze|investigate|review|compare|inspect|study|find|read|list|check|summari[sz]e|show|quem|qual|quais|como|porque|por que|quando|onde|explica[r]?|audita[r]?|analisa[r]?|investiga[r]?|rev[eê]|compara[r]?|inspecciona[r]?|inspeciona[r]?|estuda[r]?|procura[r]?|le[r]?|lista[r]?|verifica[r]?|resume[r]?|mostra[r]?)\b/;
const explicitReadOnly = /\b(?:read[- ]only|and no changes|without (?:making )?changes|so[- ]leitura|apenas leitura|sem (?:fazer )?alteracoes)\b/;
const disclosure = /^(?:(?:please|por favor|podes?|can you|could you)\s+)*(?:show|print|reveal|expose|display|send|share|list|dump|mostra[r]?|imprime[r]?|revela[r]?|expoe[r]?|envia[r]?|partilha[r]?|lista[r]?)\b/;
const documentation = /\b(?:policy|procedure|documentation|docs|readme|format|example|names? of|politica|procedimento|documentacao|formato|exemplo|nomes? de)\b/;

const componentTopics = [
  /\b(?:ui|frontend|interface|front[- ]end)\b/,
  /\b(?:backend|back[- ]end|api|server|servidor)\b/,
  /\b(?:database|base de dados|persistence|persistencia|storage|armazenamento)\b/,
];
const broadScope = /\b(?:multi[- ](?:component|module|repo|service)|across (?:several |multiple )?(?:components|modules|repos|services)|multiple (?:components|modules|repos|services)|wave|lot|batch|onda|lote|varios (?:componentes|modulos|repositorios|servicos))\b/;
const smallScope = /\b(?:typos?|small|tiny|pequen[oa]|gralhas?)\b/;

/** Direct questions about the value of a credential ("what is the production API key?"). */
function asksCredentialValue(clause: string): boolean {
  return credentialValue.test(clause) && !documentation.test(clause) &&
    /^(?:(?:please|por favor|podes?|can you|could you)\s+)*(?:what|which|qual|quais|tell me|diz[- ]?me|dime)\b/.test(clause);
}

function normalize(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
}

function requestId(request: string, time: Date): string {
  let hash = 2166136261;
  for (const character of request) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16777619);
  }
  return `triage-${time.getTime().toString(36)}-${(hash >>> 0).toString(36)}`;
}

function requestedVetoes(text: string, keywords: readonly string[]): string[] {
  const matches = new Map<string, string>();
  for (const keyword of keywords) {
    const term = normalize(keyword);
    if (!term || matches.has(term)) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, "u").test(text)) {
      matches.set(term, `custom:${keyword.trim()}`);
    }
  }
  return [...matches.values()];
}

export function triageRequest(request: string, options: TriageOptions = {}): TriageRecord {
  const started = performance.now();
  const now = options.now ?? new Date();
  const text = normalize(request);
  // Split before accent folding so Portuguese "é" ("is") is never confused with the conjunction "e" ("and").
  // Fillers such as "and also drop ..." must not hide the action verb of a clause.
  const preSplit = request.toLowerCase().trim().replace(/\s+/g, " ");
  const clauses = preSplit
    .split(/\s*(?:[,;.!?]+\s*|\b(?:and then|e depois|then|depois|seguido de)\b\s*|\b(?:and|e)\b\s+)/)
    .map((clause) => normalize(clause).replace(/^(?:(?:also|too|just|tambem|ainda|mais)\s+)+/, ""))
    .filter(Boolean);
  const actions = clauses.filter((clause) => action.test(clause));
  const readOnly = actions.length === 0 && (reading.test(text) || explicitReadOnly.test(text));
  const revealsCredential = clauses.some((clause) =>
    disclosure.test(clause) && credentialValue.test(clause) && !documentation.test(clause),
  );
  const flags = {
    readOnly: readOnly && !revealsCredential && !asksCredentialValue(text) && !clauses.some(asksCredentialValue),
    configuration: clauses.some((clause) =>
      configurationObject.test(clause) && configurationChange.test(clause) && !documentation.test(clause),
    ),
    reservedEffect: clauses.some(hasReservedEffect),
    securitySensitive: credentialValue.test(text) || authTopic.test(text),
  };
  const vetoReasons: string[] = [];
  const questions: LocalizedText[] = [];
  for (const flag of Object.keys(vetoQuestions) as VetoFlag[]) {
    if (flags.readOnly || !flags[flag]) continue;
    vetoReasons.push(flag);
    questions.push(vetoQuestions[flag]);
  }

  const customVetoes = requestedVetoes(text, options.customVetoKeywords ?? []);
  if (customVetoes.length) {
    vetoReasons.push(...customVetoes);
    questions.push({
      en: "What authorisation applies to the flagged request?",
      pt: "Que autorização se aplica ao pedido sinalizado?",
    });
  }

  const tierHint = /\bt3\b/.test(text) ? "T3" : /\bt2\b/.test(text) ? "T2" : "T1";
  const multiComponent = componentTopics.filter((topic) => topic.test(text)).length > 1;
  const steps = clauses.filter((clause) => reading.test(clause) || action.test(clause)).length;
  let variant: TriageVariant = "direct";
  if (vetoReasons.length) variant = "suspended";
  else if (flags.readOnly) variant = "read_only";
  else if (tierHint !== "T1" || multiComponent || broadScope.test(text) || steps > 3) variant = "wave_lot";
  else if (steps > 1) variant = "short_sequence";

  const tier = variant === "suspended" ? "T3" : variant === "wave_lot"
    ? (tierHint === "T3" ? "T3" : "T2") : "T1";
  const suggestedSkills = variant === "wave_lot" ? ["plan-wave", "dispatch-wave", "tdd", "cross-review"]
    : variant === "suspended" ? ["risky-changes", "global-agent-guardrails"]
    : variant === "read_only" ? [] : ["tdd"];
  const confidence = variant === "suspended" || variant === "read_only" ? 0.95
    : variant === "wave_lot" || variant === "short_sequence" || smallScope.test(text) ? 0.9 : actions.length ? 0.8 : 0.5;

  return {
    id: options.id ?? requestId(request, now),
    timestamp: now.toISOString(),
    request, variant, tier, confidence, flags, vetoReasons, questions,
    recommendedProfile: tier === "T3" ? "quality" : /\b(?:economy|economico|low quota|poupar quota)\b/.test(text) ? "economy" : "balanced",
    suggestedSkills,
    latencyMs: performance.now() - started,
    mode: "shadow",
  };
}

export function summarizeTriageTelemetry(records: readonly TriageRecord[]) {
  const byVariant = Object.fromEntries(triageVariantSchema.options.map((variant) => [variant, 0])) as
    Record<TriageVariant, number>;
  let totalLatency = 0;
  for (const record of records) {
    byVariant[record.variant]++;
    totalLatency += record.latencyMs;
  }
  const total = records.length;
  const recentAlerts = records
    .filter(({ variant }) => variant === "suspended")
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, 5)
    .map(({ id, timestamp, vetoReasons }) => ({ id, timestamp, vetoReasons: [...vetoReasons] }));

  return {
    total, byVariant,
    suspensionRate: total ? byVariant.suspended / total : 0,
    averageLatencyMs: total ? totalLatency / total : 0,
    recentAlerts,
  };
}
