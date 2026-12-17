import { z } from "zod";
import {
  NodeOriginKindSchema,
  NodesOriginValidationError,
  SafeNodeIdSchema,
  SafeNodeProjectSchema,
  validarOrigem,
  type NodeConfig,
} from "./nodes-store";

export const HARNESS_NODES_CHANNEL = "harness-nodes";
export const NODES_SSE_PATH = "/api/ao-vivo/nos";
export const MAX_SSE_FRAME_BYTES = 4096;
export const MAX_SSE_BUFFER_BYTES = 16_384;
export const DEFAULT_RECONNECT_BASE_MS = 1000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;

export const NodeStateSchema = z.enum([
  "offline",
  "a-responder",
  "livre",
  "ocupado",
  "drenando",
]);
export type NodeState = z.infer<typeof NodeStateSchema>;

export const NodeStepStateSchema = z.enum([
  "desconhecido",
  "a-correr",
  "a-correndo",
  "ok",
  "falhou",
  "estagnado",
  "cancelado",
]);
export type NodeStepState = z.infer<typeof NodeStepStateSchema>;

export const NodeCurrentJobSchema = z.strictObject({
  id: z.string().trim().min(1).max(128),
  comando: z.string().trim().min(1).max(128),
  passo: z.string().trim().min(1).max(128).optional(),
  passoEstado: NodeStepStateSchema.optional(),
  inicioMs: z.number().finite().min(0).optional(),
  duracaoMs: z.number().finite().min(0).optional(),
  tectoMs: z.number().finite().min(0).optional(),
  ramo: z.string().trim().min(1).max(128).optional(),
  pr: z.number().int().min(1).optional(),
  sha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(),
});
export type NodeCurrentJob = z.infer<typeof NodeCurrentJobSchema>;

export const NodeSnapshotSchema = z.strictObject({
  id: SafeNodeIdSchema,
  estado: NodeStateSchema,
  cpuPct: z.number().finite().min(0).max(100).nullable().optional(),
  ramUsadaBytes: z.number().finite().min(0).nullable().optional(),
  ramMaxBytes: z.number().finite().min(0).nullable().optional(),
  discoLivreBytes: z.number().finite().min(0).nullable().optional(),
  forks: z.number().int().min(0).nullable().optional(),
  maxForks: z.number().int().min(1).nullable().optional(),
  heartbeatAgeMs: z.number().finite().min(0).nullable().optional(),
  jobAtual: NodeCurrentJobSchema.nullable().optional(),
  atualizadoEmMs: z.number().finite().min(0),
});
export type NodeSnapshot = {
  id: string;
  estado: NodeState;
  cpuPct: number | null;
  ramUsadaBytes: number | null;
  ramMaxBytes: number | null;
  discoLivreBytes: number | null;
  forks: number | null;
  maxForks: number | null;
  heartbeatAgeMs: number | null;
  jobAtual: NodeCurrentJob | null;
  atualizadoEmMs: number;
};

export const NormalizedNodeSnapshotSchema = z.strictObject({
  id: SafeNodeIdSchema,
  estado: NodeStateSchema,
  cpuPct: z.number().finite().min(0).max(100).nullable(),
  ramUsadaBytes: z.number().finite().min(0).nullable(),
  ramMaxBytes: z.number().finite().min(0).nullable(),
  discoLivreBytes: z.number().finite().min(0).nullable(),
  forks: z.number().int().min(0).nullable(),
  maxForks: z.number().int().min(1).nullable(),
  heartbeatAgeMs: z.number().finite().min(0).nullable(),
  jobAtual: NodeCurrentJobSchema.nullable(),
  atualizadoEmMs: z.number().finite().min(0),
});

export const AoVivoNoItemSchema = z.strictObject({
  id: z.string().min(1),
  estado: z.string().min(1),
  fresco: z.boolean().nullable().optional(),
  cpuPct: z.number().finite().nullable().optional(),
  load1: z.number().finite().nullable().optional(),
  memPct: z.number().finite().nullable().optional(),
  trabalhosActivos: z.number().finite().nullable().optional(),
  capacidade: z.number().finite().nullable().optional(),
  memLivreMb: z.number().finite().nullable().optional(),
  discoLivreGb: z.number().finite().nullable().optional(),
  maxForks: z.number().finite().nullable().optional(),
  limiteCpu: z.number().finite().nullable().optional(),
  limiteRam: z.number().finite().nullable().optional(),
  idadeMs: z.number().finite().nullable().optional(),
});
export type AoVivoNoItem = z.infer<typeof AoVivoNoItemSchema>;

export const AoVivoNosEnvelopeSchema = z.strictObject({
  formato: z.literal("ao-vivo-nos@1"),
  em: z.string().min(1),
  totalNos: z.number().finite().optional(),
  truncado: z.boolean().optional(),
  omitidos: z.number().finite().optional(),
  nos: z.array(AoVivoNoItemSchema),
});
export type AoVivoNosEnvelope = z.infer<typeof AoVivoNosEnvelopeSchema>;

export const NodeConnectionStateSchema = z.enum([
  "idle",
  "connecting",
  "connected",
  "disconnected",
  "error",
]);
export type NodeConnectionState = z.infer<typeof NodeConnectionStateSchema>;

export const NodeRuntimeStatusSchema = z.strictObject({
  id: SafeNodeIdSchema,
  origem: NodeOriginKindSchema,
  url: z.string().trim().min(1).max(512),
  projectos: z.array(SafeNodeProjectSchema).max(64),
  label: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean(),
  connectionState: NodeConnectionStateSchema,
  lastSeenAtMs: z.number().finite().min(0).nullable(),
  lastError: z.string().max(240).nullable(),
  droppedFrames: z.number().int().min(0),
  snapshot: NormalizedNodeSnapshotSchema.nullable(),
});
export type NodeRuntimeStatus = z.infer<typeof NodeRuntimeStatusSchema>;

export interface NodeRealtimeEvent {
  kind: "snapshot" | "state";
  nodeId: string;
  connectionState: NodeConnectionState;
  lastSeenAtMs: number | null;
  lastError: string | null;
  droppedFrames: number;
  snapshot: NodeSnapshot | null;
  emittedAtMs: number;
}

function selectAoVivoNode(
  nos: readonly AoVivoNoItem[],
  expectedNodeId?: string,
): AoVivoNoItem | null {
  if (nos.length === 0) return null;

  const needle = expectedNodeId?.trim().toLowerCase();
  if (needle) {
    const exact = nos.filter((item) => item.id.trim().toLowerCase() === needle);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;

    const partial = nos.filter((item) => item.id.toLowerCase().includes(needle));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) return null;
  }

  if (nos.length === 1) return nos[0];
  const fresh = nos.filter((item) => item.fresco === true);
  if (fresh.length === 1) return fresh[0];
  return null;
}

function resolveAoVivoSnapshotId(itemId: string, expectedNodeId?: string): string | null {
  if (expectedNodeId !== undefined) {
    const parsedExpected = SafeNodeIdSchema.safeParse(expectedNodeId);
    if (parsedExpected.success) return parsedExpected.data;
  }
  const parsedItem = SafeNodeIdSchema.safeParse(itemId);
  if (parsedItem.success) return parsedItem.data;

  const sanitized = itemId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/-+$/g, "")
    .slice(0, 64);
  const parsedSanitized = SafeNodeIdSchema.safeParse(sanitized);
  return parsedSanitized.success ? parsedSanitized.data : null;
}

function mapAoVivoEstado(
  rawEstado: string,
  trabalhosActivos: number | null | undefined,
): NodeState | null {
  switch (rawEstado.trim().toLowerCase()) {
    case "pronto":
      return (trabalhosActivos ?? 0) > 0 ? "ocupado" : "livre";
    case "ocupado":
      return "ocupado";
    case "drenando":
    case "degradado":
      // NodeStateSchema mantém o conjunto fechado de 5 estados consumidos pela UI/i18n;
      // "degradado" (bb-deploy ao-vivo-nos@1) partilha a severidade de alerta alto ("high") com "drenando".
      return "drenando";
    case "offline":
    case "desconhecido":
      return "offline";
    case "a-responder":
      return "a-responder";
    case "livre":
      return "livre";
    default:
      return null;
  }
}

function normalizeAoVivoEnvelope(
  candidate: Record<string, unknown>,
  expectedNodeId?: string,
): NodeSnapshot | null {
  const parsedEnvelope = AoVivoNosEnvelopeSchema.safeParse(candidate);
  if (!parsedEnvelope.success) {
    return null;
  }

  const envelope = parsedEnvelope.data;
  const atualizadoEmMs = Date.parse(envelope.em);
  if (!Number.isFinite(atualizadoEmMs) || atualizadoEmMs < 0) {
    return null;
  }

  const item = selectAoVivoNode(envelope.nos, expectedNodeId);
  if (!item) {
    return null;
  }

  const id = resolveAoVivoSnapshotId(item.id, expectedNodeId);
  if (!id) {
    return null;
  }

  const estado = mapAoVivoEstado(item.estado, item.trabalhosActivos);
  if (!estado) {
    return null;
  }

  const cpuPct =
    item.cpuPct != null && Number.isFinite(item.cpuPct) && item.cpuPct >= 0 && item.cpuPct <= 100
      ? item.cpuPct
      : null;

  const ramMaxBytes =
    item.limiteRam != null && Number.isFinite(item.limiteRam) && item.limiteRam >= 0
      ? Math.round(item.limiteRam * 1024 ** 3)
      : null;

  let ramUsadaBytes: number | null = null;
  if (ramMaxBytes != null && item.memPct != null && Number.isFinite(item.memPct)) {
    ramUsadaBytes = Math.max(0, Math.min(ramMaxBytes, Math.round((ramMaxBytes * item.memPct) / 100)));
  } else if (ramMaxBytes != null && item.memLivreMb != null && Number.isFinite(item.memLivreMb)) {
    ramUsadaBytes = Math.max(0, Math.min(ramMaxBytes, Math.round(ramMaxBytes - item.memLivreMb * 1024 ** 2)));
  }

  const discoLivreBytes =
    item.discoLivreGb != null && Number.isFinite(item.discoLivreGb) && item.discoLivreGb >= 0
      ? Math.round(item.discoLivreGb * 1024 ** 3)
      : null;

  const forks =
    item.trabalhosActivos != null && Number.isInteger(item.trabalhosActivos) && item.trabalhosActivos >= 0
      ? item.trabalhosActivos
      : null;

  const rawMaxForks = item.maxForks ?? item.capacidade;
  const maxForks =
    rawMaxForks != null && Number.isInteger(rawMaxForks) && rawMaxForks >= 1
      ? rawMaxForks
      : null;

  const heartbeatAgeMs =
    item.idadeMs != null && Number.isFinite(item.idadeMs) && item.idadeMs >= 0
      ? item.idadeMs
      : null;

  const validated = NormalizedNodeSnapshotSchema.safeParse({
    id,
    estado,
    cpuPct,
    ramUsadaBytes,
    ramMaxBytes,
    discoLivreBytes,
    forks,
    maxForks,
    heartbeatAgeMs,
    jobAtual: null,
    atualizadoEmMs,
  });

  return validated.success ? validated.data : null;
}

/**
 * Normalizes a raw SSE frame (JSON string or parsed object) into a closed-whitelist `NodeSnapshot`.
 * Accepts both direct `NodeSnapshotSchema` payloads and `ao-vivo-nos@1` envelopes from `bb-deploy`.
 * Fail-closed: returns `null` (discards frame) if size exceeds `MAX_SSE_FRAME_BYTES`,
 * JSON is malformed, any field is unknown, or any metric is out of bounds.
 */
export function normalizar(frame: unknown, expectedNodeId?: string): NodeSnapshot | null {
  let candidate: unknown;
  if (typeof frame === "string") {
    if (frame.length === 0 || Buffer.byteLength(frame, "utf8") > MAX_SSE_FRAME_BYTES) {
      return null;
    }
    try {
      candidate = JSON.parse(frame);
    } catch {
      return null;
    }
  } else if (frame !== null && typeof frame === "object" && !Array.isArray(frame)) {
    try {
      const serialized = JSON.stringify(frame);
      if (Buffer.byteLength(serialized, "utf8") > MAX_SSE_FRAME_BYTES) {
        return null;
      }
    } catch {
      return null;
    }
    candidate = frame;
  } else {
    return null;
  }

  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }

  const record = candidate as Record<string, unknown>;
  if (record.formato === "ao-vivo-nos@1" && Array.isArray(record.nos)) {
    return normalizeAoVivoEnvelope(record, expectedNodeId);
  }

  const parsed = NodeSnapshotSchema.safeParse(candidate);
  if (!parsed.success) {
    return null;
  }

  const data = parsed.data;
  return {
    id: data.id,
    estado: data.estado,
    cpuPct: data.cpuPct ?? null,
    ramUsadaBytes: data.ramUsadaBytes ?? null,
    ramMaxBytes: data.ramMaxBytes ?? null,
    discoLivreBytes: data.discoLivreBytes ?? null,
    forks: data.forks ?? null,
    maxForks: data.maxForks ?? null,
    heartbeatAgeMs: data.heartbeatAgeMs ?? null,
    jobAtual: data.jobAtual ?? null,
    atualizadoEmMs: data.atualizadoEmMs,
  };
}

function sanitizeErrorMessage(error: unknown): string {
  if (error instanceof NodesOriginValidationError) {
    return `${error.code}:${error.reason}`;
  }
  const raw = error instanceof Error ? error.message : String(error ?? "unknown_error");
  return raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200) || "unknown_error";
}

function isSafeEventId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !/[\r\n\u0000-\u001f\u007f]/.test(id);
}

interface NodeClientEntry {
  config: NodeConfig;
  canonicalOrigin: string | null;
  connectionState: NodeConnectionState;
  lastSeenAtMs: number | null;
  lastError: string | null;
  lastEventId: string | null;
  droppedFrames: number;
  snapshot: NodeSnapshot | null;
  abortController: AbortController | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  generation: number;
}

export interface NodesConnectorDeps {
  publish: (channel: string, payload: NodeRealtimeEvent) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export interface NodesConnectorStatus {
  channel: typeof HARNESS_NODES_CHANNEL;
  nodes: NodeRuntimeStatus[];
}

export interface NodesConnector {
  syncNodes(nodes: readonly NodeConfig[]): void;
  getStatus(nodeId?: string): NodesConnectorStatus;
  stop(): void;
}

export function createNodesConnector(deps: NodesConnectorDeps): NodesConnector {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const reconnectBaseMs = Math.max(5, deps.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
  const reconnectMaxMs = Math.max(reconnectBaseMs, deps.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);

  const entries = new Map<string, NodeClientEntry>();
  let active = true;

  function emit(entry: NodeClientEntry, kind: "snapshot" | "state"): void {
    if (!active) return;
    deps.publish(HARNESS_NODES_CHANNEL, {
      kind,
      nodeId: entry.config.id,
      connectionState: entry.connectionState,
      lastSeenAtMs: entry.lastSeenAtMs,
      lastError: entry.lastError,
      droppedFrames: entry.droppedFrames,
      snapshot: entry.snapshot,
      emittedAtMs: now(),
    });
  }

  function stopEntry(entry: NodeClientEntry): void {
    entry.generation += 1;
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    if (entry.abortController !== null) {
      entry.abortController.abort();
      entry.abortController = null;
    }
  }

  function scheduleReconnect(entry: NodeClientEntry, generation: number): void {
    if (!active || entry.generation !== generation) return;
    const delayMs = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** entry.reconnectAttempt);
    entry.reconnectAttempt = Math.min(entry.reconnectAttempt + 1, 10);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (!active || entry.generation !== generation) return;
      void connectEntry(entry, generation);
    }, delayMs);
  }

  async function consumeSseStream(
    entry: NodeClientEntry,
    generation: number,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let dataLines: string[] = [];
    let pendingEventId: string | null = null;
    let frameBytes = 0;
    let frameOverflow = false;

    const dispatchEvent = () => {
      if (dataLines.length === 0) {
        pendingEventId = null;
        frameBytes = 0;
        frameOverflow = false;
        return;
      }
      const rawData = dataLines.join("\n");
      const eventId = pendingEventId;
      dataLines = [];
      pendingEventId = null;
      frameBytes = 0;

      if (frameOverflow) {
        frameOverflow = false;
        entry.droppedFrames += 1;
        return;
      }

      const snapshot = normalizar(rawData, entry.config.id);
      if (snapshot === null) {
        entry.droppedFrames += 1;
        return;
      }

      entry.snapshot = snapshot;
      entry.lastSeenAtMs = now();
      entry.connectionState = "connected";
      entry.lastError = null;
      entry.reconnectAttempt = 0;
      if (eventId !== null && isSafeEventId(eventId)) {
        entry.lastEventId = eventId;
      }
      emit(entry, "snapshot");
    };

    try {
      while (active && entry.generation === generation) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer, "utf8") > MAX_SSE_BUFFER_BYTES) {
          throw new Error("sse_buffer_overflow");
        }

        let newlineIdx = buffer.search(/\r\n|\n|\r/);
        while (newlineIdx !== -1) {
          if (buffer[newlineIdx] === "\r" && newlineIdx === buffer.length - 1) {
            break;
          }
          const line = buffer.slice(0, newlineIdx);
          const sepLen = buffer[newlineIdx] === "\r" && buffer[newlineIdx + 1] === "\n" ? 2 : 1;
          buffer = buffer.slice(newlineIdx + sepLen);

          if (line === "") {
            dispatchEvent();
          } else if (!line.startsWith(":")) {
            const colonIdx = line.indexOf(":");
            const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
            const rawVal = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
            const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;

            if (field === "data") {
              frameBytes += Buffer.byteLength(val, "utf8") + 1;
              if (frameBytes > MAX_SSE_FRAME_BYTES) {
                frameOverflow = true;
              } else {
                dataLines.push(val);
              }
            } else if (field === "id") {
              if (!val.includes("\0")) {
                pendingEventId = val;
              }
            }
          }

          newlineIdx = buffer.search(/\r\n|\n|\r/);
        }
      }
      if (dataLines.length > 0 && active && entry.generation === generation) {
        dispatchEvent();
      }
    } finally {
      reader.releaseLock();
    }
  }

  async function connectEntry(entry: NodeClientEntry, generation: number): Promise<void> {
    if (!active || entry.generation !== generation) return;

    // Defense-in-depth: re-validate origin before every outbound GET.
    let canonicalOrigin: string;
    try {
      canonicalOrigin = validarOrigem(entry.config.url);
    } catch (error) {
      entry.canonicalOrigin = null;
      entry.connectionState = "error";
      entry.lastError = sanitizeErrorMessage(error);
      emit(entry, "state");
      return;
    }

    entry.canonicalOrigin = canonicalOrigin;
    entry.connectionState = "connecting";
    const controller = new AbortController();
    entry.abortController = controller;

    const headers: Record<string, string> = {
      Accept: "text/event-stream",
    };
    if (entry.lastEventId !== null && isSafeEventId(entry.lastEventId)) {
      headers["Last-Event-ID"] = entry.lastEventId;
    }

    try {
      const response = await fetchImpl(`${canonicalOrigin}${NODES_SSE_PATH}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });

      if (!active || entry.generation !== generation) return;

      if (!response.ok) {
        throw new Error(`http_status_${response.status}`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/event-stream")) {
        throw new Error("invalid_content_type");
      }
      if (!response.body) {
        throw new Error("empty_sse_body");
      }

      entry.connectionState = "connected";
      entry.lastError = null;
      entry.reconnectAttempt = 0;
      emit(entry, "state");

      await consumeSseStream(entry, generation, response.body);

      if (!active || entry.generation !== generation) return;
      entry.connectionState = "disconnected";
      entry.lastError = "stream_closed";
      emit(entry, "state");
      scheduleReconnect(entry, generation);
    } catch (error) {
      if (!active || entry.generation !== generation || controller.signal.aborted) {
        return;
      }
      entry.connectionState = "disconnected";
      entry.lastError = sanitizeErrorMessage(error);
      emit(entry, "state");
      scheduleReconnect(entry, generation);
    } finally {
      if (entry.abortController === controller) {
        entry.abortController = null;
      }
    }
  }

  function toRuntimeStatus(entry: NodeClientEntry): NodeRuntimeStatus {
    const status: NodeRuntimeStatus = {
      id: entry.config.id,
      origem: entry.config.origem,
      url: entry.canonicalOrigin ?? entry.config.url,
      projectos: [...entry.config.projectos],
      enabled: entry.config.enabled,
      connectionState: entry.connectionState,
      lastSeenAtMs: entry.lastSeenAtMs,
      lastError: entry.lastError,
      droppedFrames: entry.droppedFrames,
      snapshot: entry.snapshot ? structuredClone(entry.snapshot) : null,
    };
    if (entry.config.label !== undefined) {
      status.label = entry.config.label;
    }
    return status;
  }

  return {
    syncNodes(nodes: readonly NodeConfig[]): void {
      if (!active) return;

      const nextIds = new Set(nodes.map((n) => n.id));
      for (const [id, existing] of entries.entries()) {
        if (!nextIds.has(id)) {
          stopEntry(existing);
          entries.delete(id);
        }
      }

      for (const node of nodes) {
        const existing = entries.get(node.id);
        let validatedOrigin: string | null = null;
        let originError: string | null = null;
        try {
          validatedOrigin = validarOrigem(node.url);
        } catch (error) {
          originError = sanitizeErrorMessage(error);
        }

        if (
          existing
          && existing.config.enabled === node.enabled
          && existing.canonicalOrigin === validatedOrigin
          && originError === null
          && (node.enabled ? existing.connectionState !== "error" : true)
        ) {
          existing.config = structuredClone(node);
          continue;
        }

        if (existing) {
          stopEntry(existing);
        }

        const entry: NodeClientEntry = existing
          ? {
              ...existing,
              config: structuredClone(node),
              canonicalOrigin: validatedOrigin,
              lastError: originError,
              reconnectAttempt: 0,
            }
          : {
              config: structuredClone(node),
              canonicalOrigin: validatedOrigin,
              connectionState: "idle",
              lastSeenAtMs: null,
              lastError: originError,
              lastEventId: null,
              droppedFrames: 0,
              snapshot: null,
              abortController: null,
              reconnectTimer: null,
              reconnectAttempt: 0,
              generation: 0,
            };

        entries.set(node.id, entry);

        if (!node.enabled) {
          entry.connectionState = "idle";
          entry.lastError = null;
          continue;
        }

        if (originError !== null) {
          entry.connectionState = "error";
          entry.lastError = originError;
          emit(entry, "state");
          continue;
        }

        const gen = entry.generation;
        void connectEntry(entry, gen);
      }
    },

    getStatus(nodeId?: string): NodesConnectorStatus {
      const list = nodeId !== undefined
        ? (entries.has(nodeId) ? [toRuntimeStatus(entries.get(nodeId)!)] : [])
        : Array.from(entries.values()).map(toRuntimeStatus);
      return {
        channel: HARNESS_NODES_CHANNEL,
        nodes: list,
      };
    },

    stop(): void {
      active = false;
      for (const entry of entries.values()) {
        stopEntry(entry);
      }
      entries.clear();
    },
  };
}
