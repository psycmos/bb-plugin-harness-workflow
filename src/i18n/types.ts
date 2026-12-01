import type { en } from "./en";

export type Locale = "en" | "pt";
export type WatchdogLimitLabels = Record<"softTokens" | "softPercent" | "hardTokens" | "hardPercent" | "maxReworkRounds", string>;
export type Messages = typeof en;
