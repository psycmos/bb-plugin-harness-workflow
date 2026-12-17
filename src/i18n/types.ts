import type { ExecutionPolicy } from "../engine/model-catalog";
import type { en } from "./en";

export type Locale = "en" | "pt";
export type WatchdogLimitLabels = Record<"softTokens" | "softPercent" | "hardTokens" | "hardPercent" | "maxReworkRounds", string>;
export type Messages = Omit<typeof en, "parametersAndContracts"> & { parametersAndContracts: ParametersAndContractsMessages };

// H54-P2 reads tabs.parametersAndContracts and parametersAndContracts.{sections,
// parameters,reset,findingsContract,securityInvariants,pendingBlindReviewsHelp}.
// Parameters use the exact ExecutionPolicy keys and carry their section ID;
// securityInvariants exposes title and items; each item has label and help.
export type ParameterSectionId = "findingsQuality" | "parallelGraphs" | "basePesado" | "diskWorktreeGc" | "intakeReview";
export type ParameterHelp = { contract: string; raise: string; lower: string; alerts: string };
export type ParametersAndContractsMessages = {
  reset: string;
  sections: Record<ParameterSectionId, string>;
  parameters: Record<keyof ExecutionPolicy, { section: ParameterSectionId; label: string; unit: string; help: ParameterHelp }>;
  findingsContract: string;
  pendingBlindReviewsHelp: string;
  securityInvariants: {
    title: string;
    items: Record<"crossLabQuorum" | "physicalWorkerCap" | "z1z2Confinement" | "activeSecurityStop" | "worktreeAndRemote",
      { label: string; help: string }>;
  };
};

export type SkillEditorsMessages = (typeof en)["skillEditors"];
export type HostCapacityMessages = (typeof en)["hostCapacity"];
export type CockpitMessages = (typeof en)["cockpit"];
