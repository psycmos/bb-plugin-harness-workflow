import { en } from "./en";
import { pt } from "./pt";
import type { Locale, Messages } from "./types";

export { en, pt };
export type { Locale, Messages };

export function reworkApprovalRequired(itemId: string) {
  return {
    en: `Rework override requires human approval: resolve Attention item ${itemId} with option 'c' before retrying --override-rework-limit.`,
    pt: `Excepção de rework exige aprovação humana: resolva o item de atenção ${itemId} com a opção 'c' antes de repetir --override-rework-limit.`,
  };
}

export function resolveLocale(input?: string | null): Locale {
  const language = input?.trim().toLowerCase().split(/[-_]/, 1)[0];
  return language === "pt" ? "pt" : "en";
}

export function getMessages(locale?: string | null): Messages {
  return resolveLocale(locale) === "pt" ? pt : en;
}
