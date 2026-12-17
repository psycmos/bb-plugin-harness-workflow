import { z } from "zod";
import type { KvLike } from "./storage";

export const NODES_KV_KEY = "harness:nodes:v1";
export const MAX_NODES = 32;
export const MAX_ORIGIN_LENGTH = 512;

export type OriginRejectionReason =
  | "invalid_format"
  | "control_characters"
  | "protocol_not_http"
  | "credentials_forbidden"
  | "query_or_hash_forbidden"
  | "non_root_path_forbidden"
  | "invalid_port"
  | "host_not_private";

export class NodesOriginValidationError extends Error {
  readonly code = "INVALID_ORIGIN" as const;
  readonly reason: OriginRejectionReason;

  constructor(reason: OriginRejectionReason, detail: string) {
    super(`Invalid node origin (${reason}): ${detail}`);
    this.name = "NodesOriginValidationError";
    this.reason = reason;
  }
}

export class NodesRevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(expectedRevision: number, actualRevision: number) {
    super(`Nodes store revision conflict: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = "NodesRevisionConflictError";
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class NodesStoreInvalidError extends Error {
  readonly code = "STORE_INVALID" as const;

  constructor(detail: string) {
    super(`Stored nodes config is invalid: ${detail}`);
    this.name = "NodesStoreInvalidError";
  }
}

export class NodesConfigValidationError extends Error {
  readonly code = "INVALID_CONFIG" as const;

  constructor(detail: string) {
    super(`Invalid nodes config: ${detail}`);
    this.name = "NodesConfigValidationError";
  }
}

const CANONICAL_IPV4_RE = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/;
const CANONICAL_PORT_RE = /^[1-9][0-9]{0,4}$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const ULA_IPV6_RE = /^(?:fc|fd)[0-9a-f]{2}:/i;

function isPrivateIpv4Octets(o0: number, o1: number): boolean {
  // Loopback (RFC 1122)
  if (o0 === 127) return true;
  // Private RFC 1918 ranges
  if (o0 === 10) return true;
  if (o0 === 172 && o1 >= 16 && o1 <= 31) return true;
  if (o0 === 192 && o1 === 168) return true;
  // Shared address space / private mesh (RFC 6598)
  if (o0 === 100 && o1 >= 64 && o1 <= 127) return true;
  return false;
}

function isAllowedPrivateIpv4(rawHost: string): boolean {
  if (!CANONICAL_IPV4_RE.test(rawHost)) return false;
  const parts = rawHost.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return isPrivateIpv4Octets(parts[0], parts[1]);
}

function isAllowedPrivateIpv6(rawBracketedHost: string, parsedHostname: string): boolean {
  if (!rawBracketedHost.startsWith("[") || !rawBracketedHost.endsWith("]")) return false;
  const rawInner = rawBracketedHost.slice(1, -1).toLowerCase();
  // Reject zone IDs and IPv4-mapped IPv6 forms fail-closed.
  if (rawInner.includes("%") || rawInner.includes(".")) return false;
  if (!parsedHostname.startsWith("[") || !parsedHostname.endsWith("]")) return false;
  const norm = parsedHostname.slice(1, -1).toLowerCase();
  if (norm.includes("%") || norm.includes(".") || norm.includes("::ffff:")) return false;
  if (norm === "::1") return true;
  return ULA_IPV6_RE.test(norm);
}

/**
 * Validates a node base URL fail-closed:
 * - Strictly `http:` protocol (no `https:`, `file:`, `ws:`, etc.)
 * - No userinfo/credentials, no query string, no fragment, no non-root path
 * - Host must be an explicit private network literal (RFC 1918, loopback, RFC 6598, IPv6 ::1 or ULA)
 *   or exact `localhost`; rejects public IPs, arbitrary DNS names, link-local/IMDS, and obfuscated IPs.
 * Returns the canonical origin (`http://<host>` or `http://<host>:<port>`).
 */
export function validarOrigem(rawUrl: string): string {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_ORIGIN_LENGTH) {
    throw new NodesOriginValidationError("invalid_format", "Origin must be a non-empty string within length bounds");
  }
  if (CONTROL_OR_WHITESPACE_RE.test(rawUrl)) {
    throw new NodesOriginValidationError("control_characters", "Origin must not contain whitespace or control characters");
  }

  const lower = rawUrl.toLowerCase();
  if (!lower.startsWith("http://")) {
    throw new NodesOriginValidationError("protocol_not_http", "Only http:// origins are permitted");
  }

  const afterScheme = rawUrl.slice("http://".length);
  if (afterScheme.length === 0 || afterScheme.includes("\\")) {
    throw new NodesOriginValidationError("invalid_format", "Malformed authority");
  }

  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (rawAuthority.length === 0) {
    throw new NodesOriginValidationError("invalid_format", "Missing host in origin");
  }
  if (rawAuthority.includes("@")) {
    throw new NodesOriginValidationError("credentials_forbidden", "Credentials in URL authority are forbidden");
  }

  let rawHost: string;
  let rawPort: string | null = null;
  if (rawAuthority.startsWith("[")) {
    const closeIdx = rawAuthority.indexOf("]");
    if (closeIdx === -1) {
      throw new NodesOriginValidationError("invalid_format", "Unclosed IPv6 bracket");
    }
    rawHost = rawAuthority.slice(0, closeIdx + 1);
    const rest = rawAuthority.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) {
        throw new NodesOriginValidationError("invalid_format", "Invalid characters after IPv6 host");
      }
      rawPort = rest.slice(1);
    }
  } else {
    const colonIdx = rawAuthority.indexOf(":");
    if (colonIdx !== -1) {
      if (rawAuthority.indexOf(":", colonIdx + 1) !== -1) {
        throw new NodesOriginValidationError("invalid_format", "Unexpected multiple colons in authority");
      }
      rawHost = rawAuthority.slice(0, colonIdx);
      rawPort = rawAuthority.slice(colonIdx + 1);
    } else {
      rawHost = rawAuthority;
    }
  }

  if (rawPort !== null) {
    if (!CANONICAL_PORT_RE.test(rawPort)) {
      throw new NodesOriginValidationError("invalid_port", "Port must be a canonical integer between 1 and 65535");
    }
    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new NodesOriginValidationError("invalid_port", "Port out of range (1..65535)");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NodesOriginValidationError("invalid_format", "URL failed to parse");
  }

  if (parsed.protocol !== "http:") {
    throw new NodesOriginValidationError("protocol_not_http", "Only http: protocol is permitted");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new NodesOriginValidationError("credentials_forbidden", "URL credentials are forbidden");
  }
  if (parsed.search !== "" || parsed.hash !== "" || rawUrl.includes("?") || rawUrl.includes("#")) {
    throw new NodesOriginValidationError("query_or_hash_forbidden", "Query strings and fragments are forbidden");
  }
  if (parsed.pathname !== "/") {
    throw new NodesOriginValidationError("non_root_path_forbidden", "Only base origin without path is permitted");
  }

  const hostAllowed =
    rawHost.toLowerCase() === "localhost"
    || isAllowedPrivateIpv4(rawHost)
    || isAllowedPrivateIpv6(rawHost, parsed.hostname);

  if (!hostAllowed) {
    throw new NodesOriginValidationError("host_not_private", "Host must be a private network address or localhost");
  }

  return parsed.origin;
}

export const SafeNodeIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Node id must contain only safe identifier characters");

export const SafeNodeProjectSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "Project identifier must contain only safe identifier characters");

export const NodeOriginKindSchema = z.literal("bb-deploy");

export const NodeConfigInputSchema = z.strictObject({
  id: SafeNodeIdSchema,
  origem: NodeOriginKindSchema,
  url: z.string().trim().min(1).max(MAX_ORIGIN_LENGTH),
  projectos: z.array(SafeNodeProjectSchema).max(64),
  label: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
});
export type NodeConfigInput = z.infer<typeof NodeConfigInputSchema>;

export const NodeConfigSchema = z.strictObject({
  id: SafeNodeIdSchema,
  origem: NodeOriginKindSchema,
  url: z.string().trim().min(1).max(MAX_ORIGIN_LENGTH),
  projectos: z.array(SafeNodeProjectSchema).max(64),
  label: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean(),
});
export type NodeConfig = z.infer<typeof NodeConfigSchema>;

export const NodesStoreV1Schema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().min(0),
  nodes: z.array(NodeConfigSchema).max(MAX_NODES),
  updatedAtMs: z.number().finite().min(0).optional(),
});
export type NodesStoreV1 = z.infer<typeof NodesStoreV1Schema>;

export const NodesConfigUpsertInputSchema = z.strictObject({
  expectedRevision: z.number().int().min(0),
  nodes: z.array(NodeConfigInputSchema).max(MAX_NODES),
});
export type NodesConfigUpsertInput = z.infer<typeof NodesConfigUpsertInputSchema>;

export function createDefaultNodesStore(): NodesStoreV1 {
  return {
    version: 1,
    revision: 0,
    nodes: [],
  };
}

function normalizeAndValidateNodes(nodes: readonly NodeConfigInput[]): NodeConfig[] {
  const seenIds = new Set<string>();
  const normalized: NodeConfig[] = [];
  for (const node of nodes) {
    if (seenIds.has(node.id)) {
      throw new NodesConfigValidationError(`Duplicate node id: ${node.id}`);
    }
    seenIds.add(node.id);
    const canonicalUrl = validarOrigem(node.url);
    const entry: NodeConfig = {
      id: node.id,
      origem: node.origem,
      url: canonicalUrl,
      projectos: [...new Set(node.projectos)],
      enabled: node.enabled ?? true,
    };
    if (node.label !== undefined) {
      entry.label = node.label;
    }
    normalized.push(entry);
  }
  return normalized;
}

export function parseStoredNodesConfig(raw: unknown): NodesStoreV1 {
  if (raw === undefined) {
    return createDefaultNodesStore();
  }
  const parsed = NodesStoreV1Schema.safeParse(raw);
  if (!parsed.success) {
    throw new NodesStoreInvalidError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  const seenIds = new Set<string>();
  const validatedNodes: NodeConfig[] = [];
  for (const node of parsed.data.nodes) {
    if (seenIds.has(node.id)) {
      throw new NodesStoreInvalidError(`Duplicate stored node id: ${node.id}`);
    }
    seenIds.add(node.id);
    let canonicalUrl: string;
    try {
      canonicalUrl = validarOrigem(node.url);
    } catch (error) {
      throw new NodesStoreInvalidError(
        `Node ${node.id} has invalid origin: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    validatedNodes.push({
      ...node,
      url: canonicalUrl,
    });
  }
  return {
    ...parsed.data,
    nodes: validatedNodes,
  };
}

const nodesWriteQueues = new WeakMap<KvLike, Promise<unknown>>();

function serializeNodesWrite<T>(kv: KvLike, op: () => Promise<T>): Promise<T> {
  const prev = nodesWriteQueues.get(kv) ?? Promise.resolve();
  const run = prev.then(op, op);
  nodesWriteQueues.set(
    kv,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export interface NodesStore {
  getConfig(): Promise<NodesStoreV1>;
  upsertConfig(input: NodesConfigUpsertInput): Promise<NodesStoreV1>;
}

export function createNodesStore(
  kv: KvLike,
  onChanged?: (topic: "nodes") => void,
  now: () => number = () => Date.now(),
): NodesStore {
  return {
    async getConfig(): Promise<NodesStoreV1> {
      const raw = await kv.get<unknown>(NODES_KV_KEY);
      return parseStoredNodesConfig(raw);
    },

    async upsertConfig(input: NodesConfigUpsertInput): Promise<NodesStoreV1> {
      const parsedInput = NodesConfigUpsertInputSchema.parse(input);
      const normalizedNodes = normalizeAndValidateNodes(parsedInput.nodes);

      return serializeNodesWrite(kv, async () => {
        const current = parseStoredNodesConfig(await kv.get<unknown>(NODES_KV_KEY));
        if (current.revision !== parsedInput.expectedRevision) {
          throw new NodesRevisionConflictError(parsedInput.expectedRevision, current.revision);
        }
        const next: NodesStoreV1 = {
          version: 1,
          revision: current.revision + 1,
          nodes: normalizedNodes,
          updatedAtMs: now(),
        };
        await kv.set(NODES_KV_KEY, next);
        onChanged?.("nodes");
        return next;
      });
    },
  };
}
