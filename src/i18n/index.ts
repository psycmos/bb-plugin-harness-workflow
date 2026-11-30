import { en } from "./en";
import { pt } from "./pt";
import type { Locale, Messages } from "./types";

export { en, pt };
export type { Locale, Messages };

export function resolveLocale(input?: string | null): Locale {
  const language = input?.trim().toLowerCase().split(/[-_]/, 1)[0];
  return language === "pt" ? "pt" : "en";
}

export function getMessages(locale?: string | null): Messages {
  return resolveLocale(locale) === "pt" ? pt : en;
}
