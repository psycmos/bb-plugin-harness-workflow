import type { CatalogModel, LocalizedText, RoleGuideEntry, TeamTemplate, Tier } from "./types";

const text = (en: string, pt: string): LocalizedText => ({ en, pt });

function model(data: Omit<CatalogModel, "id">): CatalogModel {
  return { id: `${data.provider}/${data.model}`, ...data };
}

const t1: Tier[] = ["T1"];
const execution: Tier[] = ["T2", "T3"];
const all: Tier[] = ["T1", "T2", "T3"];

const luna = model({
  provider: "codex", model: "gpt-6-luna", lab: "openai", modelClass: "fast",
  tiers: t1, reviewerTiers: t1, quotaBurn: 2, qualityScore: 76, label: "GPT-6 Luna",
  usageNote: text("Fast Codex route for T1.", "Via rápida Codex para T1."),
  whenToUse: text("Small patches or independent tests.", "Pequenas alterações ou testes independentes."),
  whenNotToUse: text("T2 or T3 work.", "Trabalho T2 ou T3."),
});

const sol = model({
  provider: "codex", model: "gpt-6.2-sol", lab: "openai", modelClass: "frontier",
  tiers: execution, reviewerTiers: execution, quotaBurn: 6, qualityScore: 96, label: "GPT-6.2 Sol",
  usageNote: text("Fast Codex route for demanding implementation.", "Via rápida Codex para implementação exigente."),
  whenToUse: text("Complex code and infrastructure work.", "Código e infra-estrutura complexos."),
  whenNotToUse: text("Routine T1 work.", "Trabalho corrente T1."),
});

const sonnet = model({
  provider: "claude-code", model: "claude-sonnet-5-5", lab: "anthropic", modelClass: "balanced",
  tiers: execution, reviewerTiers: all, quotaBurn: 4, qualityScore: 93, label: "Claude Sonnet 5.5",
  usageNote: text("Primary balanced implementation model.", "Modelo equilibrado principal para implementação."),
  whenToUse: text("Scoped T2/T3 work and independent review.", "Trabalho T2/T3 delimitado e revisão independente."),
  whenNotToUse: text("Review of work from the same lab.", "Revisão de trabalho do mesmo laboratório."),
});

const opus = model({
  provider: "claude-code", model: "claude-opus-5-5", lab: "anthropic", modelClass: "frontier",
  tiers: execution, reviewerTiers: execution, quotaBurn: 10, qualityScore: 97, label: "Claude Opus 5.5",
  usageNote: text("Coordination and demanding implementation with medium reasoning.", "Coordenação e implementação exigente com raciocínio médio."),
  whenToUse: text("Sensitive invariants and difficult trade-offs.", "Invariantes sensíveis e decisões difíceis."),
  whenNotToUse: text("Small, routine T1 changes.", "Pequenas alterações de rotina T1."),
});

const haiku = model({
  provider: "claude-code", model: "claude-haiku-5-5", lab: "anthropic", modelClass: "fast",
  tiers: t1, reviewerTiers: t1, quotaBurn: 2, qualityScore: 78, label: "Claude Haiku 5.5",
  usageNote: text("Low-cost T1 implementation.", "Implementação T1 de baixo custo."),
  whenToUse: text("Scoped changes with quick feedback.", "Alterações delimitadas com retorno rápido."),
  whenNotToUse: text("T2 or T3 work.", "Trabalho T2 ou T3."),
});

const astra = model({
  provider: "codex", model: "gpt-6.3-astra", lab: "openai", modelClass: "balanced",
  tiers: [], reviewerTiers: all, quotaBurn: 3, qualityScore: 87, label: "GPT-6.3 Astra",
  usageNote: text("Planning, integration and independent review.", "Planeamento, integração e revisão independente."),
  whenToUse: text("Integration or cross-lab review at any tier.", "Integração ou revisão entre laboratórios em qualquer grau."),
  whenNotToUse: text("Task authorship.", "Autoria de tarefas."),
});

const neon = model({
  provider: "acp-antigravity", model: "gemini-4-neon", lab: "google", modelClass: "balanced",
  tiers: all, reviewerTiers: all, quotaBurn: 3, qualityScore: 91, label: "Gemini 4 Neon",
  usageNote: text("Dynamic Google model for execution or cross-lab review according to cascade order.", "Modelo Google dinâmico para execução ou revisão cross-lab conforme a ordem da cascata."),
  whenToUse: text("T1/T2/T3 execution or independent cross-lab review wherever placed in the cascades.", "Execução T1/T2/T3 ou revisão cross-lab independente conforme a posição nas cascatas."),
  whenNotToUse: text("Review of work from the same lab.", "Revisão de trabalho do mesmo laboratório."),
});

const glm = model({
  provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.4", lab: "zai", modelClass: "balanced",
  tiers: execution, reviewerTiers: all, quotaBurn: 2, qualityScore: 80, label: "GLM-5.4",
  usageNote: text("Optional worker when Z.AI has quota.", "Executor opcional quando a Z.AI tem quota."),
  whenToUse: text("T2/T3 work when this route is available.", "Trabalho T2/T3 quando esta via está disponível."),
  whenNotToUse: text("Required coordination or mandatory execution capacity.", "Coordenação ou capacidade de execução obrigatória."),
});

const glmFlash = model({
  provider: "acp-opencode-zai", model: "zai-coding-plan/glm-5.3-flash", lab: "zai", modelClass: "fast",
  tiers: t1, reviewerTiers: t1, quotaBurn: 1, qualityScore: 70, label: "GLM-5.3 Flash",
  usageNote: text("Optional low-cost worker for T1.", "Executor económico opcional para T1."),
  whenToUse: text("Documentation and small changes.", "Documentação e pequenas alterações."),
  whenNotToUse: text("T2 or T3 work.", "Trabalho T2 ou T3."),
});

const ifm = model({
  provider: "acp-opencode-ifm", model: "ifm/IFM/K2-Horizon-375B-A23B", lab: "ifm", modelClass: "fast",
  tiers: t1, reviewerTiers: t1, quotaBurn: 1, qualityScore: 74, label: "IFM K2 Horizon",
  usageNote: text("Additional low-cost worker for T1.", "Executor económico adicional para T1."),
  whenToUse: text("Scoped documentation or verification.", "Documentação ou verificação delimitada."),
  whenNotToUse: text("T2 or T3 work.", "Trabalho T2 ou T3."),
});

export const DEFAULT_MODELS: readonly CatalogModel[] = [
  luna, sol, sonnet, opus, haiku, astra, neon, glm, glmFlash, ifm,
];

export const DEFAULT_REASONING_EFFORT = "medium" as const;

export const H4_SCHEDULING_DEFAULTS = {
  executorReserveOnly: [neon.id],
  reasoningByModel: { [opus.id]: DEFAULT_REASONING_EFFORT },
  serviceTierByProvider: { codex: "fast" },
} as const;

export const DEFAULT_TEAM_TEMPLATES: readonly TeamTemplate[] = [
  {
    id: "balanced",
    name: text("Balanced", "Equilibrado"),
    badge: text("Everyday", "Uso corrente"),
    description: text("Implementation and review for routine work across several providers.", "Implementação e revisão para trabalho corrente com vários fornecedores."),
    profile: "balanced",
    roles: {
      coordinator: opus.id, integrator: astra.id, reviewer: neon.id,
      worker: sonnet.id, triager: sonnet.id, arbiter: sonnet.id,
    },
  },
  {
    id: "quality",
    name: text("High-Assurance T3", "Qualidade T3"),
    badge: text("Critical", "Crítico"),
    description: text("Complex work with two independent reviewer labs available in the catalog.", "Trabalho complexo com dois laboratórios de revisão independentes disponíveis no catálogo."),
    profile: "quality",
    roles: {
      coordinator: opus.id, integrator: astra.id, reviewer: neon.id,
      worker: opus.id, triager: sonnet.id, arbiter: astra.id,
    },
  },
  {
    id: "economy",
    name: text("Economy", "Económico"),
    badge: text("Quota saving", "Poupança de quota"),
    description: text("Large batches of scoped changes with low quota consumption.", "Lotes grandes de alterações delimitadas com baixo consumo de quota."),
    profile: "economy",
    roles: {
      coordinator: opus.id, integrator: astra.id, reviewer: neon.id,
      worker: haiku.id, triager: luna.id, arbiter: sonnet.id,
    },
  },
  {
    id: "solo-fast",
    name: text("Solo Fast", "Solo Rápido"),
    badge: text("Focused T1/T2", "T1/T2 focado"),
    description: text("Focused changes with one worker and a cross-lab reviewer.", "Alterações focadas com um executor e um revisor de outro laboratório."),
    profile: "economy",
    roles: {
      coordinator: opus.id, integrator: astra.id, reviewer: neon.id,
      worker: luna.id, triager: luna.id, arbiter: sonnet.id,
    },
  },
];

export const DEFAULT_ROLE_GUIDE: readonly RoleGuideEntry[] = [
  {
    id: "firstMate", order: 1, manualOnly: true,
    title: text("First Mate", "Primeiro Oficial"),
    subtitle: text("Owns the conversation and the scope", "É responsável pela conversa e pelo âmbito"),
    responsibility: text("Agrees on the outcome with the requester and decides how the work will be delegated.", "Acorda o resultado com o utilizador e decide como delegar o trabalho."),
    recommendation: text("Select this role manually and keep decision-making with the person who understands the project context.", "Seleccione este papel manualmente e mantenha as decisões com quem conhece o contexto do projecto."),
    guarantees: text("Team templates leave this role for manual selection.", "Os modelos de equipa reservam este papel para selecção manual."),
  },
  {
    id: "coordinator", order: 2,
    title: text("Coordinator", "Coordenador"),
    subtitle: text("Organises the wave", "Organiza a onda"),
    responsibility: text("Sequences independent tasks and tracks dependencies, available slots and blockers across 1–6 parallel onda-limitada runs.", "Ordena tarefas independentes e acompanha dependências, slots e bloqueios em 1–6 runs paralelos de onda-limitada."),
    recommendation: text("Use a balanced model that can keep a coherent plan across several tasks.", "Escolha um modelo equilibrado que mantenha um plano coerente entre várias tarefas."),
    guarantees: text("A valid plan places each dependency in an earlier wave and gives parallel tasks disjoint paths.", "Um plano válido coloca cada dependência numa onda anterior e atribui caminhos distintos a tarefas em paralelo."),
  },
  {
    id: "integrator", order: 3,
    title: text("Integrator", "Integrador"),
    subtitle: text("Verifies the combined change", "Verifica as alterações em conjunto"),
    responsibility: text("Combines reviewed work and checks that the result meets the acceptance criteria.", "Combina o trabalho revisto e verifica se o resultado cumpre os critérios de aceitação."),
    recommendation: text("Use a model that can reason across modules and interpret verification failures.", "Escolha um modelo capaz de raciocinar entre módulos e interpretar falhas de verificação."),
    guarantees: text("The assignment carries each task's verification command for the integration handoff.", "A atribuição inclui o comando de verificação de cada tarefa para a passagem à integração."),
  },
  {
    id: "reviewer", order: 4,
    title: text("Reviewer", "Revisor"),
    subtitle: text("Provides independent review", "Faz a revisão independente"),
    responsibility: text("Checks the change against the requirements and reports defects with evidence.", "Confere a alteração face aos requisitos e regista defeitos com evidência."),
    recommendation: text("Use one qualified blind reviewer from a different lab by default, including in T3. A second lab in T3 requires explicit dualReview opt-in.", "Use por omissão um revisor cego qualificado de outro laboratório, incluindo em T3. Um segundo laboratório em T3 exige activar dualReview explicitamente."),
    guarantees: text("Assignments exclude the author's lab and report any shortfall in independent reviewers.", "As atribuições excluem o laboratório do autor e sinalizam qualquer falta de revisores independentes."),
  },
  {
    id: "worker", order: 5,
    title: text("Worker", "Executor"),
    subtitle: text("Delivers a scoped task", "Entrega uma tarefa delimitada"),
    responsibility: text("Implements the task in its assigned paths and runs its verification command.", "Implementa a tarefa nos caminhos atribuídos e corre o comando de verificação."),
    recommendation: text("Use a fast or balanced model for bounded work and a qualified model for critical work.", "Escolha um modelo rápido ou equilibrado para trabalho circunscrito e um modelo qualificado para trabalho crítico."),
    guarantees: text("The UI cascades use only ON entries, in order. With no eligible route, the unit waits without a hidden fallback.", "As cascatas da UI usam apenas entradas ON, pela ordem definida. Sem rota elegível, a unidade aguarda sem recurso oculto."),
  },
  {
    id: "triager", order: 6,
    title: text("Triager", "Responsável pela triagem"),
    subtitle: text("Classifies incoming requests", "Classifica pedidos recebidos"),
    responsibility: text("Identifies likely scope, risk and questions that need a decision.", "Identifica o âmbito provável, o risco e as questões que precisam de decisão."),
    recommendation: text("Use a fast model for additional context when the local rules leave ambiguity.", "Escolha um modelo rápido para esclarecer o contexto quando as regras locais deixarem dúvidas."),
    guarantees: text("Shadow triage records its recommendation without triggering any work.", "A triagem em modo sombra regista a recomendação sem desencadear trabalho."),
  },
  {
    id: "arbiter", order: 7,
    title: text("Arbiter", "Árbitro"),
    subtitle: text("Resolves disagreements with evidence", "Resolve divergências com evidência"),
    responsibility: text("Compares conflicting findings and identifies which concern remains unresolved.", "Compara conclusões divergentes e identifica a questão que continua por resolver."),
    recommendation: text("Use a strong reasoning model with access to the evidence and acceptance criteria.", "Escolha um modelo com forte capacidade de raciocínio e acesso à evidência e aos critérios de aceitação."),
    guarantees: text("The role policy identifies the model selected for arbitration.", "A política de papéis identifica o modelo seleccionado para a arbitragem."),
  },
  {
    id: "director", order: 8,
    title: text("Request Director", "Director"),
    subtitle: text("Keeps the request context", "Guarda o contexto do pedido"),
    responsibility: text("The request thread is its Director.", "O Director é a thread onde nasceu o pedido."),
    recommendation: text("Choose the model and cascade for a successor.", "Escolha o modelo e a cascata para um sucessor."),
    guarantees: text("The Task identifies the current Director.", "A Task identifica o Director actual."),
  },
  {
    id: "planner", order: 9,
    title: text("Planner", "Planeador"),
    subtitle: text("Turns the Task into a plan", "Transforma a Task num plano"),
    responsibility: text("Prepares the plan and sends questions to the Director.", "Prepara o plano e envia as dúvidas ao Director."),
    recommendation: text("Choose a model that can check scope and dependencies.", "Escolha um modelo capaz de verificar o âmbito e as dependências."),
    guarantees: text("Planning questions go to the request Director.", "As dúvidas de planeamento seguem para o Director do pedido."),
  },
];
