import type { CatalogModel, LocalizedText, RoleGuideEntry, TeamTemplate, Tier } from "./types";

const text = (en: string, pt: string): LocalizedText => ({ en, pt });

function model(data: Omit<CatalogModel, "id">): CatalogModel {
  return { id: `${data.provider}/${data.model}`, ...data };
}

const standard: Tier[] = ["T1", "T2"];
const critical: Tier[] = ["T1", "T2", "T3"];

// Relative scheduling weights. Availability and quota come from each installation.
const codexMini = model({
  provider: "codex", model: "gpt-5.4-mini", lab: "openai", modelClass: "fast",
  tiers: standard, reviewerTiers: ["T1"], quotaBurn: 2, qualityScore: 6, label: "GPT-5.4 mini",
  usageNote: text("Low-cost coding and verification.", "Programação e verificação de baixo custo."),
  whenToUse: text("Small patches or independent tests with clear acceptance criteria.", "Pequenas alterações ou testes independentes com critérios claros."),
  whenNotToUse: text("Critical changes requiring broad architectural judgment.", "Alterações críticas que exijam avaliar a arquitectura de forma abrangente."),
});

const codex = model({
  provider: "codex", model: "gpt-5.4", lab: "openai", modelClass: "frontier",
  tiers: critical, reviewerTiers: critical, quotaBurn: 7, qualityScore: 9, label: "GPT-5.4",
  usageNote: text("Complex coding and integration work.", "Programação complexa e trabalho de integração."),
  whenToUse: text("Changes that cross modules or require careful invariants.", "Alterações entre módulos ou com invariantes que exigem atenção."),
  whenNotToUse: text("Routine batches where quota is the main constraint.", "Lotes de rotina em que a quota é a principal limitação."),
});

const sonnet = model({
  provider: "claude-code", model: "claude-sonnet-4-6", lab: "anthropic", modelClass: "balanced",
  tiers: standard, reviewerTiers: standard, quotaBurn: 4, qualityScore: 8, label: "Claude Sonnet 4.6",
  usageNote: text("General-purpose implementation and review.", "Implementação e revisão de propósito geral."),
  whenToUse: text("Scoped multi-file work with a clear validation path.", "Trabalho delimitado em vários ficheiros com uma forma clara de validar."),
  whenNotToUse: text("Independent review of work from the same lab.", "Revisão independente de trabalho do mesmo laboratório."),
});

const opus = model({
  provider: "claude-code", model: "claude-opus-4-6", lab: "anthropic", modelClass: "frontier",
  tiers: critical, reviewerTiers: critical, quotaBurn: 9, qualityScore: 10, label: "Claude Opus 4.6",
  usageNote: text("High-assurance reasoning and complex reviews.", "Raciocínio exigente e revisões complexas."),
  whenToUse: text("Sensitive invariants, difficult trade-offs and critical reviews.", "Invariantes sensíveis, decisões difíceis e revisões críticas."),
  whenNotToUse: text("Repeatable changes with narrow, mechanical checks.", "Alterações repetitivas com verificações mecânicas e circunscritas."),
});

const geminiFlash = model({
  provider: "acp-opencode", model: "google/gemini-3-flash-preview", lab: "google", modelClass: "fast",
  tiers: standard, reviewerTiers: standard, quotaBurn: 2, qualityScore: 7, label: "Gemini 3 Flash",
  usageNote: text("Fast implementation or review through a configured ACP provider.", "Implementação ou revisão rápida através de um fornecedor ACP configurado."),
  whenToUse: text("Independent checks and changes with quick feedback.", "Verificações independentes e alterações com retorno rápido."),
  whenNotToUse: text("Critical work or installations without access to the preview.", "Trabalho crítico ou instalações sem acesso à versão de pré-visualização."),
});

const geminiPro = model({
  provider: "acp-opencode", model: "google/gemini-3.1-pro-preview", lab: "google", modelClass: "frontier",
  tiers: critical, reviewerTiers: critical, quotaBurn: 7, qualityScore: 9, label: "Gemini 3.1 Pro",
  usageNote: text("High-tier implementation and cross-lab review through ACP.", "Implementação de exigência elevada e revisão entre laboratórios através de ACP."),
  whenToUse: text("A critical lot needs another independent reviewer.", "Um lote crítico precisa de outro revisor independente."),
  whenNotToUse: text("The preview is unavailable or the change can use a cheaper model.", "A pré-visualização está indisponível ou a alteração admite um modelo mais económico."),
});

const qwen = model({
  provider: "acp-opencode", model: "ollama/qwen3-coder", lab: "open-weights", modelClass: "balanced",
  tiers: standard, reviewerTiers: ["T1"], quotaBurn: 1, qualityScore: 6, label: "Qwen3-Coder",
  usageNote: text("Open-weight coding through a configured local model provider.", "Programação com pesos abertos através de um fornecedor local configurado."),
  whenToUse: text("Contained work where hosted quota is scarce.", "Trabalho circunscrito quando a quota dos serviços alojados é escassa."),
  whenNotToUse: text("Critical reviews that require an explicitly qualified reviewer.", "Revisões críticas que exigem um revisor com qualificação explícita."),
});

export const DEFAULT_MODELS: readonly CatalogModel[] = [
  codexMini, codex, sonnet, opus, geminiFlash, geminiPro, qwen,
];

export const DEFAULT_TEAM_TEMPLATES: readonly TeamTemplate[] = [
  {
    id: "balanced",
    name: text("Balanced", "Equilibrado"),
    badge: text("Everyday", "Uso corrente"),
    description: text("Implementation and review for routine work across several providers.", "Implementação e revisão para trabalho corrente com vários fornecedores."),
    profile: "balanced",
    roles: {
      coordinator: sonnet.id, integrator: codex.id, reviewer: geminiFlash.id,
      worker: sonnet.id, triager: codexMini.id, arbiter: opus.id,
    },
  },
  {
    id: "quality",
    name: text("High-Assurance T3", "Qualidade T3"),
    badge: text("Critical", "Crítico"),
    description: text("Complex work with two independent reviewer labs available in the catalog.", "Trabalho complexo com dois laboratórios de revisão independentes disponíveis no catálogo."),
    profile: "quality",
    roles: {
      coordinator: codex.id, integrator: opus.id, reviewer: geminiPro.id,
      worker: opus.id, triager: sonnet.id, arbiter: codex.id,
    },
  },
  {
    id: "economy",
    name: text("Economy", "Económico"),
    badge: text("Quota saving", "Poupança de quota"),
    description: text("Large batches of scoped changes with low quota consumption.", "Lotes grandes de alterações delimitadas com baixo consumo de quota."),
    profile: "economy",
    roles: {
      coordinator: sonnet.id, integrator: codex.id, reviewer: geminiFlash.id,
      worker: qwen.id, triager: codexMini.id, arbiter: sonnet.id,
    },
  },
  {
    id: "solo-fast",
    name: text("Solo Fast", "Solo Rápido"),
    badge: text("Focused T1/T2", "T1/T2 focado"),
    description: text("Focused changes with one worker and a cross-lab reviewer.", "Alterações focadas com um executor e um revisor de outro laboratório."),
    profile: "economy",
    roles: {
      coordinator: geminiFlash.id, integrator: sonnet.id, reviewer: geminiFlash.id,
      worker: codexMini.id, triager: codexMini.id, arbiter: sonnet.id,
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
    responsibility: text("Sequences independent tasks and tracks dependencies, available slots and blockers.", "Ordena as tarefas independentes e acompanha dependências, lugares disponíveis e bloqueios."),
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
    recommendation: text("Use a qualified model from a different lab and reserve two distinct labs for T3.", "Escolha um modelo qualificado de outro laboratório e reserve dois laboratórios distintos para T3."),
    guarantees: text("Assignments exclude the author's lab and report any shortfall in independent reviewers.", "As atribuições excluem o laboratório do autor e sinalizam qualquer falta de revisores independentes."),
  },
  {
    id: "worker", order: 5,
    title: text("Worker", "Executor"),
    subtitle: text("Delivers a scoped task", "Entrega uma tarefa delimitada"),
    responsibility: text("Implements the task in its assigned paths and runs its verification command.", "Implementa a tarefa nos caminhos atribuídos e corre o comando de verificação."),
    recommendation: text("Use a fast or balanced model for bounded work and a qualified model for critical work.", "Escolha um modelo rápido ou equilibrado para trabalho circunscrito e um modelo qualificado para trabalho crítico."),
    guarantees: text("Assignments retain the task scope and select an author eligible for its tier.", "As atribuições preservam o âmbito da tarefa e seleccionam um autor elegível para o seu nível."),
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
];
