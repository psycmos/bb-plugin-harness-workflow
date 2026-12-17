import { parseArgs } from "node:util";
import {
  CrewMemberTargetSchema,
  DeliveryModeSchema,
  DeployProdTargetSchema,
  MergeMainTargetSchema,
  RoutingProfileSlotSchema,
  SealLocalTargetSchema,
  SmokeModeSchema,
  type CrewMemberTarget,
  type DeployProdTarget,
  type MergeMainTarget,
  type RoutingProfileSlot,
  type SealLocalTarget,
} from "./schema";
import type { DeliveryRoutingService } from "./store";

export const MAX_ROUTING_JSON_BYTES = 64_000;

const SECRET_IN_ROUTING_RE = new RegExp(
  [
    "BEGIN\\s+(?:RSA\\s+|OPENSSH\\s+|EC\\s+)?PRIVATE\\s+KEY",
    ["sk", "-", "[A-Za-z0-9]{20,}"].join(""),
    ["ghp", "_", "[A-Za-z0-9]{20,}"].join(""),
    ["github", "_pat_", "[A-Za-z0-9_]{20,}"].join(""),
    ["AK", "IA", "[0-9A-Z]{16}"].join(""),
    ["AI", "za", "[A-Za-z0-9_-]{30,}"].join(""),
    ["xox", "[baprs]-", "[A-Za-z0-9-]{10,}"].join(""),
  ].join("|"),
);

export const routingCliCommands = [
  {
    name: "routing config",
    summary: "Show declarative project delivery routing configuration",
    usage: "bb harness routing config [--project <bbProjectId>] [--json]",
  },
  {
    name: "routing set",
    summary: "Set a delivery routing target for a project profile",
    usage:
      "bb harness routing set <bbProjectId> --profile <seal-local|seal-local-smoke-fallback|merge-main|deploy-prod|legacy> --target <spec|json|null> [--expected-revision <n>] [--domain <id>] [--preferred-node <id>] [--capabilities <a,b>] [--hold-until <a,b>] [--json]",
  },
  {
    name: "routing resolve",
    summary: "Deterministically resolve the delivery profile and executor for a lot (fail-closed)",
    usage:
      "bb harness routing resolve --project <bbProjectId> --delivery-mode <local-only|queued-train|draft-pr|pushed|published> --target-ref <refs/heads/...> [--smoke <off|optional|required>] [--satisfied-milestone <id>] [--json]",
  },
] as const;

export interface RoutingCliResult {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

const routingOptionDefinitions = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  project: { type: "string" },
  profile: { type: "string" },
  target: { type: "string" },
  "expected-revision": { type: "string" },
  domain: { type: "string" },
  "preferred-node": { type: "string" },
  capabilities: { type: "string" },
  "hold-until": { type: "string" },
  "delivery-mode": { type: "string" },
  "target-ref": { type: "string" },
  smoke: { type: "string" },
  "satisfied-milestone": { type: "string", multiple: true },
} as const;

function parseNonNegativeInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flagName} must be a non-negative integer.`);
  }
  return Number.parseInt(trimmed, 10);
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function parseRoutingTargetSpec(
  profile: RoutingProfileSlot,
  rawSpec: string,
): SealLocalTarget | MergeMainTarget | DeployProdTarget | CrewMemberTarget | null {
  const trimmed = rawSpec.trim();
  if (!trimmed) {
    throw new Error("--target must not be empty.");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_ROUTING_JSON_BYTES) {
    throw new Error(`--target payload exceeds ${MAX_ROUTING_JSON_BYTES} bytes.`);
  }
  if (SECRET_IN_ROUTING_RE.test(trimmed)) {
    throw new Error("Refusing --target payload containing secret-like material.");
  }

  let candidate: unknown;
  if (trimmed === "null" || trimmed === "none") {
    return null;
  } else if (trimmed.startsWith("{")) {
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON passed to --target.");
    }
  } else if (trimmed === "deterministic-seal") {
    candidate = { kind: "deterministic-seal" };
  } else if (trimmed === "release-train") {
    candidate = { kind: "release-train" };
  } else if (trimmed === "disabled") {
    candidate = { kind: "disabled" };
  } else if (trimmed === "ephemeral" || trimmed === "ephemeral-integrator-thread") {
    candidate = { kind: "ephemeral-integrator-thread" };
  } else if (trimmed.startsWith("ephemeral:")) {
    const modelOverride = trimmed.slice("ephemeral:".length).trim();
    candidate = {
      kind: "ephemeral-integrator-thread",
      ...(modelOverride ? { modelOverride } : {}),
    };
  } else if (trimmed.startsWith("crew:") || trimmed.startsWith("crew-member:")) {
    const rest = trimmed.startsWith("crew:") ? trimmed.slice("crew:".length) : trimmed.slice("crew-member:".length);
    const colon = rest.indexOf(":");
    if (colon <= 0 || colon === rest.length - 1) {
      throw new Error('Crew target spec must follow "crew:<crewName>:<member@crew>".');
    }
    const crew = rest.slice(0, colon).trim();
    const memberAddress = rest.slice(colon + 1).trim();
    candidate = { kind: "crew-member", crew, memberAddress };
  } else if (trimmed.startsWith("graph:") || trimmed.startsWith("graph-studio-flow:")) {
    const graphId = (trimmed.startsWith("graph:")
      ? trimmed.slice("graph:".length)
      : trimmed.slice("graph-studio-flow:".length)).trim();
    candidate = { kind: "graph-studio-flow", graphId };
  } else {
    throw new Error(`Unsupported --target spec "${trimmed}". Pass a shorthand spec or a JSON object.`);
  }

  switch (profile) {
    case "seal-local":
      return SealLocalTargetSchema.parse(candidate);
    case "seal-local-smoke-fallback":
    case "legacy":
      return CrewMemberTargetSchema.parse(candidate);
    case "merge-main":
      return MergeMainTargetSchema.parse(candidate);
    case "deploy-prod":
      return DeployProdTargetSchema.parse(candidate);
  }
}

export async function runRoutingCli(
  argv: string[],
  service: DeliveryRoutingService,
): Promise<RoutingCliResult> {
  const endOfOptions = argv.indexOf("--");
  const jsonRequested = (endOfOptions < 0 ? argv : argv.slice(0, endOfOptions)).includes("--json");
  const reply = (value: unknown, message: string, exitCode = 0): RoutingCliResult => ({
    exitCode,
    stdout: jsonRequested ? JSON.stringify(value) : message,
  });
  const fail = (error: string, code?: string): RoutingCliResult => ({
    exitCode: 1,
    stderr: jsonRequested ? JSON.stringify({ error, ...(code ? { code } : {}) }) : error,
  });

  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: routingOptionDefinitions,
      allowPositionals: true,
    });

    const args = [...positionals];
    if (args[0] === "routing") args.shift();
    const subcommand = args.shift();

    if (values.help || !subcommand || subcommand === "help") {
      const helpText = [
        "Usage:",
        ...routingCliCommands.map((cmd) => `  ${cmd.usage}\n    ${cmd.summary}`),
      ].join("\n");
      return reply({ commands: routingCliCommands, help: helpText }, helpText);
    }

    switch (subcommand) {
      case "config": {
        if (args.length > 0) {
          return fail(`Usage: ${routingCliCommands[0].usage}`, "invalid_usage");
        }
        if (values.project) {
          const result = await service.getProject(values.project);
          return reply(
            result,
            result.project
              ? `Routing ${result.bbProjectId} (rev ${result.revision}): domain=${result.project.domain ?? "none"}, sealLocal=${result.project.sealLocal?.kind ?? "inherit"}, mergeMain=${result.project.mergeMain?.kind ?? "inherit"}, deployProd=${result.project.deployProd?.kind ?? "inherit"}`
              : `Routing ${result.bbProjectId} (rev ${result.revision}): unconfigured`,
          );
        }
        const store = await service.getStore();
        const projectIds = Object.keys(store.projects).sort();
        return reply(
          store,
          projectIds.length === 0
            ? `Delivery routing store v${store.version} (rev ${store.revision}): 0 projects configured.`
            : `Delivery routing store v${store.version} (rev ${store.revision}): ${projectIds.join(", ")}`,
        );
      }

      case "set": {
        const bbProjectId = args.shift() ?? values.project;
        if (!bbProjectId || args.length > 0) {
          return fail(`Usage: ${routingCliCommands[1].usage}`, "invalid_usage");
        }
        if (!values.profile) {
          return fail("routing set requires --profile <seal-local|seal-local-smoke-fallback|merge-main|deploy-prod|legacy>.", "invalid_input");
        }
        if (values.target === undefined) {
          return fail("routing set requires --target <spec|json|null>.", "invalid_input");
        }
        const profile = RoutingProfileSlotSchema.parse(values.profile);
        const target = parseRoutingTargetSpec(profile, values.target);
        const expectedRevision = values["expected-revision"] !== undefined
          ? parseNonNegativeInt(values["expected-revision"], "--expected-revision")
          : undefined;

        const metadata: {
          domain?: string | null;
          preferredNode?: string | null;
          capabilities?: string[];
          holdUntil?: { allOf: string[] } | null;
        } = {};
        if (values.domain !== undefined) {
          metadata.domain = values.domain === "null" || values.domain === "none" ? null : values.domain;
        }
        if (values["preferred-node"] !== undefined) {
          metadata.preferredNode =
            values["preferred-node"] === "null" || values["preferred-node"] === "none"
              ? null
              : values["preferred-node"];
        }
        if (values.capabilities !== undefined) {
          metadata.capabilities = parseCsvList(values.capabilities);
        }
        if (values["hold-until"] !== undefined) {
          if (values["hold-until"] === "null" || values["hold-until"] === "none") {
            metadata.holdUntil = null;
          } else {
            const allOf = parseCsvList(values["hold-until"]);
            metadata.holdUntil = allOf.length > 0 ? { allOf } : null;
          }
        }

        const updated = await service.setProfileTarget({
          bbProjectId,
          expectedRevision,
          profile,
          target,
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        });
        return reply(
          {
            version: updated.version,
            revision: updated.revision,
            bbProjectId,
            project: updated.projects[bbProjectId],
          },
          `Updated delivery routing for ${bbProjectId} (${profile} -> ${target ? target.kind : "null"}) at rev ${updated.revision}.`,
        );
      }

      case "resolve": {
        if (args.length > 0) {
          return fail(`Usage: ${routingCliCommands[2].usage}`, "invalid_usage");
        }
        if (!values.project) {
          return fail("routing resolve requires --project <bbProjectId>.", "invalid_input");
        }
        if (!values["delivery-mode"]) {
          return fail("routing resolve requires --delivery-mode <local-only|queued-train|draft-pr|pushed|published>.", "invalid_input");
        }
        if (!values["target-ref"]) {
          return fail("routing resolve requires --target-ref <refs/heads/...>.", "invalid_input");
        }

        const deliveryMode = DeliveryModeSchema.parse(values["delivery-mode"]);
        const smoke = values.smoke ? SmokeModeSchema.parse(values.smoke) : "off";
        const satisfiedMilestones = values["satisfied-milestone"]?.flatMap(parseCsvList);

        const result = await service.resolve({
          bbProjectId: values.project,
          deliveryMode,
          targetRef: values["target-ref"],
          smoke,
          ...(satisfiedMilestones && satisfiedMilestones.length > 0 ? { satisfiedMilestones } : {}),
        });

        if (!result.ok) {
          return reply(result, `Routing resolve failed [${result.code}]: ${result.reason}`, 1);
        }

        return reply(
          result,
          `Resolved ${result.bbProjectId}: profile=${result.profile}, executor=${result.executor.kind}, digest=${result.routeDigest.slice(0, 12)}`,
          0,
        );
      }

      default:
        return fail(`Unknown routing subcommand: ${subcommand}. Run bb harness routing --help.`, "unknown_command");
    }
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : undefined;
    return fail(error instanceof Error ? error.message : String(error), code);
  }
}
