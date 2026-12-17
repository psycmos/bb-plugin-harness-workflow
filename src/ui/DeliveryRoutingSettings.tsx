import { useEffect, useId, useState } from "react";
import { Button } from "../../components/ui/button";
import {
  DEFAULT_PACKAGE_INSTALL_PRECONDITIONS,
  DEFAULT_READBACK_PATHS,
  ProjectDeliveryRoutingSchema,
  createEmptyProjectDeliveryRouting,
  type CrewMemberTarget,
  type DeployProdTarget,
  type EphemeralIntegratorTarget,
  type MergeMainTarget,
  type ProjectDeliveryRouting,
  type SealLocalTarget,
} from "../delivery-routing/schema";
import type { Messages } from "../i18n/index";
import { Panel, inputClass, selectClass } from "./shared";

export type DeliveryRoutingLabels = Messages["deliveryRouting"];

type SealLocalKind = "none" | SealLocalTarget["kind"];
type MergeMainKind = "none" | MergeMainTarget["kind"];
type DeployProdKind = "none" | DeployProdTarget["kind"];
type LegacyIntegratorKind = "none" | CrewMemberTarget["kind"];

interface CrewDraft {
  crew: string;
  memberAddress: string;
}

interface DeployProdDraft {
  kind: DeployProdKind;
  crew: string;
  memberAddress: string;
  program: string;
  argsText: string;
  argsDirty: boolean;
  rollbackProgram: string;
  graphId: string;
}

interface RoutingFormState {
  domain: string;
  sealLocalKind: SealLocalKind;
  sealLocalCrew: CrewDraft;
  mergeMainKind: MergeMainKind;
  mergeMainCrew: CrewDraft;
  deployProd: DeployProdDraft;
  legacyKind: LegacyIntegratorKind;
  legacyCrew: CrewDraft;
}

function toCrewDraft(target: { kind: string; crew?: string; memberAddress?: string } | null | undefined): CrewDraft {
  if (target && target.kind === "crew-member") {
    return { crew: target.crew ?? "", memberAddress: target.memberAddress ?? "" };
  }
  return { crew: "", memberAddress: "" };
}

function formatArgs(args: readonly string[]): string {
  if (args.length === 0) return "";
  const canUsePlainLines =
    !args[0]!.trimStart().startsWith("[") &&
    args.every((arg) => arg.length > 0 && arg === arg.trim());
  return canUsePlainLines ? args.join("\n") : JSON.stringify(args);
}

type ParseArgsResult = { ok: true; args: string[] } | { ok: false; error: string };

function parseArgsText(raw: string): ParseArgsResult {
  if (raw === "") {
    return { ok: true, args: [] };
  }
  if (raw.trimStart().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")) {
        return { ok: true, args: parsed };
      }
      return { ok: false, error: "deployProd.args: JSON array must contain only strings" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `deployProd.args: invalid JSON array (${message})` };
    }
  }
  return { ok: true, args: raw.split(/\r?\n/) };
}

function toFormState(routing: ProjectDeliveryRouting | null): RoutingFormState {
  const base = routing ?? createEmptyProjectDeliveryRouting();
  const dp = base.deployProd;
  return {
    domain: base.domain ?? "",
    sealLocalKind: base.sealLocal?.kind ?? "none",
    sealLocalCrew: toCrewDraft(base.sealLocal),
    mergeMainKind: base.mergeMain?.kind ?? "none",
    mergeMainCrew: toCrewDraft(base.mergeMain),
    deployProd: {
      kind: dp?.kind ?? "none",
      crew: dp?.kind === "crew-member" ? dp.crew : "",
      memberAddress: dp?.kind === "crew-member" ? dp.memberAddress : "",
      program: dp?.kind === "package-install" || dp?.kind === "external-command" ? dp.program : "",
      argsText: dp?.kind === "package-install" || dp?.kind === "external-command" ? formatArgs(dp.args) : "",
      argsDirty: false,
      rollbackProgram: dp?.kind === "package-install" ? (dp.preconditions.rollbackProgram ?? "") : "",
      graphId: dp?.kind === "graph-studio-flow" ? dp.graphId : "",
    },
    legacyKind: base.legacyIntegrator?.kind ?? "none",
    legacyCrew: toCrewDraft(base.legacyIntegrator),
  };
}

function buildCrewTarget(
  draft: CrewDraft,
  existingTarget: { kind: string; projectId?: string | null } | null | undefined,
): CrewMemberTarget {
  const target: CrewMemberTarget = {
    kind: "crew-member",
    crew: draft.crew.trim(),
    memberAddress: draft.memberAddress.trim(),
  };
  if (existingTarget?.kind === "crew-member" && existingTarget.projectId !== undefined) {
    target.projectId = existingTarget.projectId;
  }
  return target;
}

function buildEphemeralTarget(
  existingTarget: { kind: string; modelOverride?: string | null } | null | undefined,
): EphemeralIntegratorTarget {
  const target: EphemeralIntegratorTarget = {
    kind: "ephemeral-integrator-thread",
  };
  if (existingTarget?.kind === "ephemeral-integrator-thread" && existingTarget.modelOverride !== undefined) {
    target.modelOverride = existingTarget.modelOverride;
  }
  return target;
}

type BuildCandidateResult =
  | { ok: true; candidate: ProjectDeliveryRouting }
  | { ok: false; error: string };

function buildCandidateRouting(
  state: RoutingFormState,
  existing: ProjectDeliveryRouting | null,
): BuildCandidateResult {
  const base = existing ?? createEmptyProjectDeliveryRouting();

  let sealLocal: SealLocalTarget | null = null;
  if (state.sealLocalKind === "deterministic-seal") {
    sealLocal = { kind: "deterministic-seal" };
  } else if (state.sealLocalKind === "crew-member") {
    sealLocal = buildCrewTarget(state.sealLocalCrew, base.sealLocal);
  } else if (state.sealLocalKind === "ephemeral-integrator-thread") {
    sealLocal = buildEphemeralTarget(base.sealLocal);
  }

  let mergeMain: MergeMainTarget | null = null;
  if (state.mergeMainKind === "release-train") {
    mergeMain = { kind: "release-train" };
  } else if (state.mergeMainKind === "crew-member") {
    mergeMain = buildCrewTarget(state.mergeMainCrew, base.mergeMain);
  } else if (state.mergeMainKind === "ephemeral-integrator-thread") {
    mergeMain = buildEphemeralTarget(base.mergeMain);
  }

  let deployProd: DeployProdTarget | null = null;
  const dp = state.deployProd;
  if (dp.kind === "disabled") {
    deployProd = { kind: "disabled" };
  } else if (dp.kind === "crew-member") {
    deployProd = buildCrewTarget({ crew: dp.crew, memberAddress: dp.memberAddress }, base.deployProd);
  } else if (dp.kind === "package-install") {
    let args: string[];
    if (!dp.argsDirty && base.deployProd?.kind === "package-install") {
      args = [...base.deployProd.args];
    } else {
      const parsedArgs = parseArgsText(dp.argsText);
      if (!parsedArgs.ok) return parsedArgs;
      args = parsedArgs.args;
    }
    const existingPre =
      base.deployProd?.kind === "package-install"
        ? base.deployProd.preconditions
        : {
            ...DEFAULT_PACKAGE_INSTALL_PRECONDITIONS,
            readbackPaths: [...DEFAULT_READBACK_PATHS],
          };
    const existingTimeout =
      base.deployProd?.kind === "package-install" ? base.deployProd.timeoutMs : 900_000;
    deployProd = {
      kind: "package-install",
      program: dp.program.trim(),
      args,
      timeoutMs: existingTimeout,
      preconditions: {
        ...existingPre,
        readbackPaths: [...existingPre.readbackPaths],
        rollbackProgram: dp.rollbackProgram.trim() || null,
      },
    };
  } else if (dp.kind === "external-command") {
    let args: string[];
    if (!dp.argsDirty && base.deployProd?.kind === "external-command") {
      args = [...base.deployProd.args];
    } else {
      const parsedArgs = parseArgsText(dp.argsText);
      if (!parsedArgs.ok) return parsedArgs;
      args = parsedArgs.args;
    }
    const existingTimeout =
      base.deployProd?.kind === "external-command" ? base.deployProd.timeoutMs : 900_000;
    deployProd = {
      kind: "external-command",
      program: dp.program.trim(),
      args,
      timeoutMs: existingTimeout,
    };
  } else if (dp.kind === "graph-studio-flow") {
    const graphTarget: Extract<DeployProdTarget, { kind: "graph-studio-flow" }> = {
      kind: "graph-studio-flow",
      graphId: dp.graphId.trim(),
    };
    if (base.deployProd?.kind === "graph-studio-flow" && base.deployProd.projectId !== undefined) {
      graphTarget.projectId = base.deployProd.projectId;
    }
    deployProd = graphTarget;
  }

  let legacyIntegrator: CrewMemberTarget | null = null;
  if (state.legacyKind === "crew-member") {
    legacyIntegrator = buildCrewTarget(state.legacyCrew, base.legacyIntegrator);
  }

  return {
    ok: true,
    candidate: {
      domain: state.domain.trim() || null,
      preferredNode: base.preferredNode,
      capabilities: [...base.capabilities],
      holdUntil: base.holdUntil ? { allOf: [...base.holdUntil.allOf] } : null,
      sealLocal,
      sealLocalSmokeFallback: base.sealLocalSmokeFallback ? { ...base.sealLocalSmokeFallback } : null,
      mergeMain,
      deployProd,
      legacyIntegrator,
    },
  };
}

export interface DeliveryRoutingSettingsProps {
  projectId: string;
  routing: ProjectDeliveryRouting | null;
  revision: number;
  busy: boolean;
  error: string | null;
  revisionConflict?: boolean;
  labels: DeliveryRoutingLabels;
  onSave: (routing: ProjectDeliveryRouting, expectedRevision: number) => Promise<boolean> | void;
}

export function DeliveryRoutingSettings({
  projectId,
  routing,
  revision,
  busy,
  error,
  labels,
  onSave,
}: DeliveryRoutingSettingsProps) {
  const idPrefix = useId();
  const [form, setForm] = useState<RoutingFormState>(() => toFormState(routing));
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setForm(toFormState(routing));
    setValidationError(null);
    setSavedNotice(false);
  }, [projectId, routing, revision]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setValidationError(null);
    setSavedNotice(false);

    const built = buildCandidateRouting(form, routing);
    if (!built.ok) {
      setValidationError(`${labels.status.validationError} ${built.error}`);
      return;
    }
    const parsed = ProjectDeliveryRoutingSchema.safeParse(built.candidate);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "routing"}: ${issue.message}`)
        .join("; ");
      setValidationError(`${labels.status.validationError} ${details}`);
      return;
    }

    const result = await onSave(parsed.data, revision);
    if (result !== false) {
      setSavedNotice(true);
    }
  }

  const activeError = validationError ?? error;

  return (
    <Panel title={<h3>{labels.title}</h3>} description={labels.description}>
      <form noValidate className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
        {activeError ? (
          <div
            role="alert"
            data-testid="delivery-routing-error"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {activeError}
          </div>
        ) : null}

        {savedNotice && !activeError ? (
          <p role="status" data-testid="delivery-routing-saved" className="text-xs text-muted-foreground">
            {labels.status.saved}
          </p>
        ) : null}

        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-domain`} className="block text-xs font-medium">
            {labels.domainLabel}
          </label>
          <input
            id={`${idPrefix}-domain`}
            className={inputClass}
            value={form.domain}
            placeholder={labels.domainPlaceholder}
            disabled={busy}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setForm((prev) => ({ ...prev, domain: value }));
            }}
          />
          <p className="text-xs text-muted-foreground">{labels.domainHelp}</p>
        </div>

        {/* sealLocal */}
        <div className="space-y-2 rounded-md border border-border p-3">
          <label htmlFor={`${idPrefix}-sealLocal`} className="block text-xs font-medium">
            {labels.profiles.sealLocal}
          </label>
          <select
            id={`${idPrefix}-sealLocal`}
            className={selectClass}
            value={form.sealLocalKind}
            disabled={busy}
            onChange={(event) => {
              const value = event.currentTarget.value as SealLocalKind;
              setForm((prev) => ({
                ...prev,
                sealLocalKind: value,
              }));
            }}
          >
            <option value="none">{labels.kinds.none}</option>
            <option value="deterministic-seal">{labels.kinds["deterministic-seal"]}</option>
            <option value="crew-member">{labels.kinds["crew-member"]}</option>
            <option value="ephemeral-integrator-thread">{labels.kinds["ephemeral-integrator-thread"]}</option>
          </select>
          {form.sealLocalKind === "crew-member" ? (
            <div className="grid gap-2 @xl:grid-cols-2">
              <input
                className={inputClass}
                data-testid="routing-sealLocal-crew"
                aria-label={`${labels.profiles.sealLocal} ${labels.fields.crew}`}
                placeholder={labels.fields.crew}
                value={form.sealLocalCrew.crew}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    sealLocalCrew: { ...prev.sealLocalCrew, crew: value },
                  }));
                }}
              />
              <input
                className={inputClass}
                data-testid="routing-sealLocal-memberAddress"
                aria-label={`${labels.profiles.sealLocal} ${labels.fields.memberAddress}`}
                placeholder={labels.fields.memberAddress}
                value={form.sealLocalCrew.memberAddress}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    sealLocalCrew: { ...prev.sealLocalCrew, memberAddress: value },
                  }));
                }}
              />
            </div>
          ) : null}
        </div>

        {/* mergeMain */}
        <div className="space-y-2 rounded-md border border-border p-3">
          <label htmlFor={`${idPrefix}-mergeMain`} className="block text-xs font-medium">
            {labels.profiles.mergeMain}
          </label>
          <select
            id={`${idPrefix}-mergeMain`}
            className={selectClass}
            value={form.mergeMainKind}
            disabled={busy}
            onChange={(event) => {
              const value = event.currentTarget.value as MergeMainKind;
              setForm((prev) => ({
                ...prev,
                mergeMainKind: value,
              }));
            }}
          >
            <option value="none">{labels.kinds.none}</option>
            <option value="release-train">{labels.kinds["release-train"]}</option>
            <option value="crew-member">{labels.kinds["crew-member"]}</option>
            <option value="ephemeral-integrator-thread">{labels.kinds["ephemeral-integrator-thread"]}</option>
          </select>
          {form.mergeMainKind === "crew-member" ? (
            <div className="grid gap-2 @xl:grid-cols-2">
              <input
                className={inputClass}
                data-testid="routing-mergeMain-crew"
                aria-label={`${labels.profiles.mergeMain} ${labels.fields.crew}`}
                placeholder={labels.fields.crew}
                value={form.mergeMainCrew.crew}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    mergeMainCrew: { ...prev.mergeMainCrew, crew: value },
                  }));
                }}
              />
              <input
                className={inputClass}
                data-testid="routing-mergeMain-memberAddress"
                aria-label={`${labels.profiles.mergeMain} ${labels.fields.memberAddress}`}
                placeholder={labels.fields.memberAddress}
                value={form.mergeMainCrew.memberAddress}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    mergeMainCrew: { ...prev.mergeMainCrew, memberAddress: value },
                  }));
                }}
              />
            </div>
          ) : null}
        </div>

        {/* deployProd */}
        <div className="space-y-2 rounded-md border border-border p-3">
          <label htmlFor={`${idPrefix}-deployProd`} className="block text-xs font-medium">
            {labels.profiles.deployProd}
          </label>
          <select
            id={`${idPrefix}-deployProd`}
            className={selectClass}
            value={form.deployProd.kind}
            disabled={busy}
            onChange={(event) => {
              const kind = event.currentTarget.value as DeployProdKind;
              setForm((prev) => ({
                ...prev,
                deployProd: { ...prev.deployProd, kind },
              }));
            }}
          >
            <option value="none">{labels.kinds.none}</option>
            <option value="disabled">{labels.kinds.disabled}</option>
            <option value="crew-member">{labels.kinds["crew-member"]}</option>
            <option value="package-install">{labels.kinds["package-install"]}</option>
            <option value="external-command">{labels.kinds["external-command"]}</option>
            <option value="graph-studio-flow">{labels.kinds["graph-studio-flow"]}</option>
          </select>

          {form.deployProd.kind === "crew-member" ? (
            <div className="grid gap-2 @xl:grid-cols-2">
              <input
                className={inputClass}
                data-testid="routing-deployProd-crew"
                aria-label={`${labels.profiles.deployProd} ${labels.fields.crew}`}
                placeholder={labels.fields.crew}
                value={form.deployProd.crew}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    deployProd: { ...prev.deployProd, crew: value },
                  }));
                }}
              />
              <input
                className={inputClass}
                data-testid="routing-deployProd-memberAddress"
                aria-label={`${labels.profiles.deployProd} ${labels.fields.memberAddress}`}
                placeholder={labels.fields.memberAddress}
                value={form.deployProd.memberAddress}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    deployProd: { ...prev.deployProd, memberAddress: value },
                  }));
                }}
              />
            </div>
          ) : null}

          {form.deployProd.kind === "package-install" || form.deployProd.kind === "external-command" ? (
            <div className="space-y-2">
              <input
                className={inputClass}
                data-testid="routing-deployProd-program"
                aria-label={`${labels.profiles.deployProd} ${labels.fields.program}`}
                placeholder={labels.fields.program}
                value={form.deployProd.program}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    deployProd: { ...prev.deployProd, program: value },
                  }));
                }}
              />
              <textarea
                rows={2}
                className={inputClass}
                data-testid="routing-deployProd-args"
                aria-label={`${labels.profiles.deployProd} ${labels.fields.args}`}
                placeholder={labels.fields.args}
                value={form.deployProd.argsText}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    deployProd: { ...prev.deployProd, argsText: value, argsDirty: true },
                  }));
                }}
              />
              {form.deployProd.kind === "package-install" ? (
                <input
                  className={inputClass}
                  data-testid="routing-deployProd-rollbackProgram"
                  aria-label={`${labels.profiles.deployProd} ${labels.fields.rollbackProgram}`}
                  placeholder={labels.fields.rollbackProgram}
                  value={form.deployProd.rollbackProgram}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((prev) => ({
                      ...prev,
                      deployProd: { ...prev.deployProd, rollbackProgram: value },
                    }));
                  }}
                />
              ) : null}
            </div>
          ) : null}

          {form.deployProd.kind === "graph-studio-flow" ? (
            <input
              className={inputClass}
              data-testid="routing-deployProd-graphId"
              aria-label={`${labels.profiles.deployProd} ${labels.fields.graphId}`}
              placeholder={labels.fields.graphId}
              value={form.deployProd.graphId}
              disabled={busy}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setForm((prev) => ({
                  ...prev,
                  deployProd: { ...prev.deployProd, graphId: value },
                }));
              }}
            />
          ) : null}
        </div>

        {/* legacyIntegrator */}
        <div className="space-y-2 rounded-md border border-border p-3">
          <label htmlFor={`${idPrefix}-legacyIntegrator`} className="block text-xs font-medium">
            {labels.profiles.legacyIntegrator}
          </label>
          <select
            id={`${idPrefix}-legacyIntegrator`}
            className={selectClass}
            value={form.legacyKind}
            disabled={busy}
            onChange={(event) => {
              const value = event.currentTarget.value as LegacyIntegratorKind;
              setForm((prev) => ({
                ...prev,
                legacyKind: value,
              }));
            }}
          >
            <option value="none">{labels.kinds.none}</option>
            <option value="crew-member">{labels.kinds["crew-member"]}</option>
          </select>
          {form.legacyKind === "crew-member" ? (
            <div className="grid gap-2 @xl:grid-cols-2">
              <input
                className={inputClass}
                data-testid="routing-legacyIntegrator-crew"
                aria-label={`${labels.profiles.legacyIntegrator} ${labels.fields.crew}`}
                placeholder={labels.fields.crew}
                value={form.legacyCrew.crew}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    legacyCrew: { ...prev.legacyCrew, crew: value },
                  }));
                }}
              />
              <input
                className={inputClass}
                data-testid="routing-legacyIntegrator-memberAddress"
                aria-label={`${labels.profiles.legacyIntegrator} ${labels.fields.memberAddress}`}
                placeholder={labels.fields.memberAddress}
                value={form.legacyCrew.memberAddress}
                disabled={busy}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setForm((prev) => ({
                    ...prev,
                    legacyCrew: { ...prev.legacyCrew, memberAddress: value },
                  }));
                }}
              />
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? labels.actions.saving : labels.actions.save}
          </Button>
        </div>
      </form>
    </Panel>
  );
}
