import { defineRpcContract } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  HARNESS_NODES_CHANNEL,
  MAX_SSE_FRAME_BYTES,
  createNodesConnector,
  normalizar,
  type NodeRealtimeEvent,
} from "../src/server/nodes-conector";
import { createNodesRpcHandlers, nodesRpcContract } from "../src/server/nodes-rpc";
import { createNodesStore, NodesOriginValidationError, type NodeConfig } from "../src/server/nodes-store";
import type { KvLike } from "../src/server/storage";

const ip = (...octets: [number, number, number, number]) => octets.join(".");

function makeMemoryKv(): KvLike {
  const data = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return data.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      data.set(key, structuredClone(value));
    },
  };
}

function makeSseResponse(chunks: string[], options?: { keepOpen?: boolean; status?: number; contentType?: string }): Response {
  const encoder = new TextEncoder();
  const status = options?.status ?? 200;
  const contentType = options?.contentType ?? "text/event-stream; charset=utf-8";

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (!options?.keepOpen) {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status,
    headers: { "content-type": contentType },
  });
}

describe("normalizar (lista fechada de campos)", () => {
  it("normaliza um frame válido para NodeSnapshot", () => {
    const raw = {
      id: "runner-1",
      estado: "ocupado",
      cpuPct: 42.5,
      ramUsadaBytes: 2_147_483_648,
      ramMaxBytes: 12_884_901_888,
      discoLivreBytes: 85_899_345_920,
      forks: 4,
      maxForks: 6,
      heartbeatAgeMs: 1200,
      jobAtual: {
        id: "job-101",
        comando: "verificar-rapido",
        passo: "vitest",
        passoEstado: "a-correr",
        inicioMs: 1_700_000_000_000,
        duracaoMs: 15_000,
        tectoMs: 120_000,
        ramo: "main",
        pr: 42,
        sha: "abcdef1234567890abcdef1234567890abcdef12",
      },
      atualizadoEmMs: 1_700_000_015_000,
    };

    const snap = normalizar(JSON.stringify(raw));
    expect(snap).not.toBeNull();
    expect(snap).toMatchObject({
      id: "runner-1",
      estado: "ocupado",
      cpuPct: 42.5,
      forks: 4,
      maxForks: 6,
      jobAtual: {
        id: "job-101",
        comando: "verificar-rapido",
        passo: "vitest",
        passoEstado: "a-correr",
      },
    });
  });

  it("descarta frame com campo desconhecido no topo ou dentro de jobAtual", () => {
    const withTopToken = {
      id: "runner-1",
      estado: "livre",
      atualizadoEmMs: 1_700_000_000_000,
      token: "ghp_secret_must_never_leak",
    };
    expect(normalizar(withTopToken)).toBeNull();
    expect(normalizar(JSON.stringify(withTopToken))).toBeNull();

    const withNestedToken = {
      id: "runner-1",
      estado: "ocupado",
      atualizadoEmMs: 1_700_000_000_000,
      jobAtual: {
        id: "job-1",
        comando: "verificar",
        secretHeader: "Bearer xyz",
      },
    };
    expect(normalizar(withNestedToken)).toBeNull();
  });

  it("descarta JSON malformado, estado inválido, métricas fora de intervalo ou frame > 4 KiB", () => {
    expect(normalizar("{not-json")).toBeNull();
    expect(normalizar(null)).toBeNull();
    expect(normalizar({ id: "runner-1", estado: "inventado", atualizadoEmMs: 10 })).toBeNull();
    expect(normalizar({ id: "runner-1", estado: "livre", cpuPct: 150, atualizadoEmMs: 10 })).toBeNull();
    expect(normalizar({ id: "runner-1", estado: "livre", ramUsadaBytes: -1, atualizadoEmMs: 10 })).toBeNull();

    const oversized = JSON.stringify({
      id: "runner-1",
      estado: "livre",
      atualizadoEmMs: 10,
      jobAtual: { id: "j", comando: "x".repeat(MAX_SSE_FRAME_BYTES + 100) },
    });
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_SSE_FRAME_BYTES);
    expect(normalizar(oversized)).toBeNull();
  });

  it("normaliza envelope real ao-vivo-nos@1 com 3 nós para o nó esperado", () => {
    const envelope = {
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T10:30:00.000Z",
      totalNos: 3,
      truncado: false,
      omitidos: 0,
      nos: [
        {
          id: "bb-deploy (BUILD-SRV)",
          estado: "pronto",
          fresco: true,
          cpuPct: 18.5,
          load1: 0.72,
          memPct: 25,
          trabalhosActivos: 0,
          capacidade: 4,
          memLivreMb: 12_288,
          discoLivreGb: 120.5,
          maxForks: 6,
          limiteCpu: 8,
          limiteRam: 16,
          idadeMs: 450,
        },
        {
          id: "bb-worker",
          estado: "ocupado",
          fresco: true,
          cpuPct: 75,
          memPct: 50,
          trabalhosActivos: 2,
          capacidade: 4,
          limiteRam: 8,
          idadeMs: 900,
        },
        {
          id: "tower",
          estado: "offline",
          fresco: false,
          cpuPct: null,
          memPct: null,
          trabalhosActivos: null,
          idadeMs: null,
        },
      ],
    };

    const snap = normalizar(JSON.stringify(envelope), "BUILD-SRV");
    expect(snap).toEqual({
      id: "BUILD-SRV",
      estado: "livre",
      cpuPct: 18.5,
      ramMaxBytes: 17_179_869_184,
      ramUsadaBytes: 4_294_967_296,
      discoLivreBytes: 129_385_889_792,
      forks: 0,
      maxForks: 6,
      heartbeatAgeMs: 450,
      jobAtual: null,
      atualizadoEmMs: Date.parse("2026-12-17T10:30:00.000Z"),
    });
  });

  it("mapeia estado pronto com trabalhosActivos > 0 para ocupado e usa memLivreMb como fallback de ramUsadaBytes", () => {
    const envelope = {
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T11:00:00.000Z",
      nos: [
        {
          id: "node-busy",
          estado: "pronto",
          fresco: true,
          cpuPct: 64,
          memPct: null,
          memLivreMb: 2048,
          trabalhosActivos: 2,
          capacidade: 4,
          limiteRam: 8,
          idadeMs: 120,
        },
      ],
    };

    const snap = normalizar(envelope, "node-busy");
    expect(snap).toEqual({
      id: "node-busy",
      estado: "ocupado",
      cpuPct: 64,
      ramMaxBytes: 8_589_934_592,
      ramUsadaBytes: 6_442_450_944,
      discoLivreBytes: null,
      forks: 2,
      maxForks: 4,
      heartbeatAgeMs: 120,
      jobAtual: null,
      atualizadoEmMs: Date.parse("2026-12-17T11:00:00.000Z"),
    });

    const unknownState = normalizar({
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T11:00:00.000Z",
      nos: [{ id: "node-x", estado: "desconhecido" }],
    }, "node-x");
    expect(unknownState?.estado).toBe("offline");

    const degradedState = normalizar({
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T11:05:00.000Z",
      totalNos: 1,
      truncado: false,
      omitidos: 0,
      nos: [
        {
          id: "worker-a",
          estado: "degradado",
          fresco: true,
          cpuPct: 88.5,
          memPct: 75,
          trabalhosActivos: 1,
          capacidade: 4,
          limiteRam: 8,
          idadeMs: 250,
        },
      ],
    }, "worker-a");
    expect(degradedState).toEqual({
      id: "worker-a",
      estado: "drenando",
      cpuPct: 88.5,
      ramMaxBytes: 8_589_934_592,
      ramUsadaBytes: 6_442_450_944,
      discoLivreBytes: null,
      forks: 1,
      maxForks: 4,
      heartbeatAgeMs: 250,
      jobAtual: null,
      atualizadoEmMs: Date.parse("2026-12-17T11:05:00.000Z"),
    });
  });

  it("rejeita fail-closed envelope ao-vivo-nos@1 malformado, timestamp em inválido ou sem correspondência inequívoca", () => {
    expect(
      normalizar(
        {
          formato: "ao-vivo-nos@1",
          em: "not-a-timestamp",
          nos: [{ id: "node-1", estado: "pronto" }],
        },
        "node-1",
      ),
    ).toBeNull();

    expect(
      normalizar(
        {
          formato: "ao-vivo-nos@1",
          em: "2026-12-17T11:00:00.000Z",
          secretLeak: "nope",
          nos: [{ id: "node-1", estado: "pronto" }],
        },
        "node-1",
      ),
    ).toBeNull();

    expect(
      normalizar(
        {
          formato: "ao-vivo-nos@1",
          em: "2026-12-17T11:00:00.000Z",
          nos: [{ id: "node-1", estado: "estado-inventado" }],
        },
        "node-1",
      ),
    ).toBeNull();

    expect(
      normalizar(
        {
          formato: "ao-vivo-nos@1",
          em: "2026-12-17T11:00:00.000Z",
          nos: [
            { id: "bb-deploy (BUILD-SRV-1)", estado: "pronto", fresco: true },
            { id: "bb-deploy (BUILD-SRV-2)", estado: "pronto", fresco: true },
          ],
        },
        "BUILD-SRV",
      ),
    ).toBeNull();

    expect(
      normalizar(
        {
          formato: "ao-vivo-nos@1",
          em: "2026-12-17T11:00:00.000Z",
          nos: [
            { id: "worker-a", estado: "pronto", fresco: true },
            { id: "worker-b", estado: "pronto", fresco: true },
          ],
        },
        "outro-no",
      ),
    ).toBeNull();
  });
});

describe("createNodesConnector (SSE -> bb.realtime.publish)", () => {
  it("liga-se por GET sem tokens com redirect=error, normaliza frames e publica em harness-nodes", async () => {
    const published: Array<{ channel: string; payload: NodeRealtimeEvent }> = [];
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const nodeUrl = `http://${ip(192, 168, 5, 10)}:8120`;

    const validFrame = JSON.stringify({
      id: "node-a",
      estado: "livre",
      cpuPct: 12,
      ramUsadaBytes: 1024,
      ramMaxBytes: 4096,
      forks: 0,
      maxForks: 4,
      atualizadoEmMs: 1000,
    });
    const invalidFrame = JSON.stringify({
      id: "node-a",
      estado: "livre",
      atualizadoEmMs: 1001,
      extraUnknown: "drop-me",
    });

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      requests.push({ url: String(input), init });
      return makeSseResponse(
        [
          `id: evt-1\ndata: ${validFrame}\n\n`,
          `id: evt-2\ndata: ${invalidFrame}\n\n`,
        ],
        { keepOpen: true },
      );
    });

    const connector = createNodesConnector({
      fetchImpl,
      publish: (channel, payload) => published.push({ channel, payload }),
      now: () => 5000,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });

    const node: NodeConfig = {
      id: "node-a",
      origem: "bb-deploy",
      url: nodeUrl,
      projectos: ["storefront"],
      enabled: true,
    };

    connector.syncNodes([node]);

    await vi.waitFor(() => {
      const status = connector.getStatus();
      expect(status.nodes[0]?.snapshot?.estado).toBe("livre");
      expect(status.nodes[0]?.droppedFrames).toBe(1);
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${nodeUrl}/api/ao-vivo/nos`);
    expect(requests[0].init?.method).toBe("GET");
    expect(requests[0].init?.redirect).toBe("error");
    const headers = new Headers(requests[0].init?.headers);
    expect(headers.get("accept")).toBe("text/event-stream");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();

    const snapshotEvents = published.filter(
      (entry) => entry.channel === HARNESS_NODES_CHANNEL && entry.payload.kind === "snapshot",
    );
    expect(snapshotEvents).toHaveLength(1);
    expect(snapshotEvents[0].payload.nodeId).toBe("node-a");
    expect(snapshotEvents[0].payload.snapshot?.cpuPct).toBe(12);

    connector.stop();
  });

  it("preserva último snapshot e lastSeenAtMs quando o socket cai e reconecta com Last-Event-ID", async () => {
    const nodeUrl = `http://${ip(10, 0, 1, 20)}:8120`;
    let attempt = 0;
    const seenLastEventIds: Array<string | null> = [];

    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      seenLastEventIds.push(headers.get("last-event-id"));

      if (attempt === 1) {
        return makeSseResponse([
          `id: e-10\ndata: ${JSON.stringify({ id: "node-b", estado: "ocupado", cpuPct: 60, atualizadoEmMs: 1000 })}\n\n`,
        ]);
      }
      return makeSseResponse(
        [
          `id: e-11\ndata: ${JSON.stringify({ id: "node-b", estado: "livre", cpuPct: 10, atualizadoEmMs: 2000 })}\n\n`,
        ],
        { keepOpen: true },
      );
    });

    let clock = 10_000;
    const connector = createNodesConnector({
      fetchImpl,
      publish: () => undefined,
      now: () => {
        clock += 500;
        return clock;
      },
      reconnectBaseMs: 15,
      reconnectMaxMs: 30,
    });

    connector.syncNodes([
      { id: "node-b", origem: "bb-deploy", url: nodeUrl, projectos: ["app"], enabled: true },
    ]);

    await vi.waitFor(() => {
      expect(attempt).toBeGreaterThanOrEqual(2);
      const status = connector.getStatus();
      expect(status.nodes[0]?.snapshot?.estado).toBe("livre");
      expect(status.nodes[0]?.lastSeenAtMs).toBeGreaterThan(10_000);
    });

    expect(seenLastEventIds[0]).toBeNull();
    expect(seenLastEventIds[1]).toBe("e-10");
    connector.stop();
  });

  it("recusa ligar-se a origem inválida (defesa em profundidade) sem chamar fetch", () => {
    const fetchImpl = vi.fn();
    const connector = createNodesConnector({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      publish: () => undefined,
    });

    connector.syncNodes([
      {
        id: "evil-node",
        origem: "bb-deploy",
        url: "https://evil.example.com:8120",
        projectos: [],
        enabled: true,
      },
    ]);

    expect(fetchImpl).not.toHaveBeenCalled();
    const status = connector.getStatus();
    expect(status.nodes[0]?.connectionState).toBe("error");
    expect(status.nodes[0]?.lastError).toMatch(/invalid_origin|protocol_not_http|http/i);
    connector.stop();
  });

  it("consome stream SSE ao-vivo-nos@1 ligado ao id do nó e conta frames inválidos em droppedFrames", async () => {
    const published: Array<{ channel: string; payload: NodeRealtimeEvent }> = [];
    const nodeUrl = `http://${ip(192, 168, 5, 22)}:8120`;
    const validEnvelope = JSON.stringify({
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T12:00:00.000Z",
      totalNos: 3,
      truncado: false,
      omitidos: 0,
      nos: [
        {
          id: "bb-deploy (BUILD-SRV)",
          estado: "pronto",
          fresco: true,
          cpuPct: 22.5,
          memPct: 50,
          trabalhosActivos: 0,
          capacidade: 4,
          limiteRam: 16,
          discoLivreGb: 80,
          idadeMs: 300,
        },
        { id: "bb-worker", estado: "ocupado", fresco: true, trabalhosActivos: 1 },
        { id: "tower", estado: "offline", fresco: false },
      ],
    });
    const invalidTimestampEnvelope = JSON.stringify({
      formato: "ao-vivo-nos@1",
      em: "invalid-date",
      nos: [{ id: "bb-deploy (BUILD-SRV)", estado: "pronto", fresco: true }],
    });

    const fetchImpl: typeof fetch = vi.fn(async () =>
      makeSseResponse(
        [
          `id: live-1\ndata: ${validEnvelope}\n\n`,
          `id: live-2\ndata: ${invalidTimestampEnvelope}\n\n`,
        ],
        { keepOpen: true },
      ),
    );

    const connector = createNodesConnector({
      fetchImpl,
      publish: (channel, payload) => published.push({ channel, payload }),
      now: () => 9000,
    });

    connector.syncNodes([
      {
        id: "BUILD-SRV",
        origem: "bb-deploy",
        url: nodeUrl,
        projectos: ["harness"],
        enabled: true,
      },
    ]);

    await vi.waitFor(() => {
      const status = connector.getStatus("BUILD-SRV");
      expect(status.nodes[0]?.snapshot?.estado).toBe("livre");
      expect(status.nodes[0]?.droppedFrames).toBe(1);
    });

    const status = connector.getStatus("BUILD-SRV");
    expect(status.nodes[0]?.snapshot).toEqual({
      id: "BUILD-SRV",
      estado: "livre",
      cpuPct: 22.5,
      ramMaxBytes: 17_179_869_184,
      ramUsadaBytes: 8_589_934_592,
      discoLivreBytes: 85_899_345_920,
      forks: 0,
      maxForks: 4,
      heartbeatAgeMs: 300,
      jobAtual: null,
      atualizadoEmMs: Date.parse("2026-12-17T12:00:00.000Z"),
    });

    const snapshotEvents = published.filter(
      (entry) => entry.channel === HARNESS_NODES_CHANNEL && entry.payload.kind === "snapshot",
    );
    expect(snapshotEvents).toHaveLength(1);
    expect(snapshotEvents[0].payload.droppedFrames).toBe(0);

    connector.stop();
  });

  it("actualiza o snapshot na transição SSE de pronto para degradado sem descartar o frame", async () => {
    const published: Array<{ channel: string; payload: NodeRealtimeEvent }> = [];
    const nodeUrl = `http://${ip(192, 168, 5, 23)}:8120`;
    const readyEnvelope = JSON.stringify({
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T12:10:00.000Z",
      totalNos: 1,
      truncado: false,
      omitidos: 0,
      nos: [
        {
          id: "worker-a",
          estado: "pronto",
          fresco: true,
          cpuPct: 15,
          memPct: 25,
          trabalhosActivos: 0,
          capacidade: 4,
          limiteRam: 8,
          idadeMs: 200,
        },
      ],
    });
    const degradedEnvelope = JSON.stringify({
      formato: "ao-vivo-nos@1",
      em: "2026-12-17T12:10:05.000Z",
      totalNos: 1,
      truncado: false,
      omitidos: 0,
      nos: [
        {
          id: "worker-a",
          estado: "degradado",
          fresco: true,
          cpuPct: 91,
          memPct: 80,
          trabalhosActivos: 1,
          capacidade: 4,
          limiteRam: 8,
          idadeMs: 350,
        },
      ],
    });

    const fetchImpl: typeof fetch = vi.fn(async () =>
      makeSseResponse(
        [
          `id: deg-1\nevent: nos\ndata: ${readyEnvelope}\n\n`,
          `id: deg-2\nevent: nos\ndata: ${degradedEnvelope}\n\n`,
        ],
        { keepOpen: true },
      ),
    );

    const connector = createNodesConnector({
      fetchImpl,
      publish: (channel, payload) => published.push({ channel, payload }),
      now: () => 9500,
    });

    connector.syncNodes([
      {
        id: "worker-a",
        origem: "bb-deploy",
        url: nodeUrl,
        projectos: ["harness"],
        enabled: true,
      },
    ]);

    await vi.waitFor(() => {
      const status = connector.getStatus("worker-a");
      expect(status.nodes[0]?.snapshot?.estado).toBe("drenando");
    });

    const status = connector.getStatus("worker-a");
    expect(status.nodes[0]?.droppedFrames).toBe(0);
    expect(status.nodes[0]?.snapshot).toEqual({
      id: "worker-a",
      estado: "drenando",
      cpuPct: 91,
      ramMaxBytes: 8_589_934_592,
      ramUsadaBytes: 6_871_947_674,
      discoLivreBytes: null,
      forks: 1,
      maxForks: 4,
      heartbeatAgeMs: 350,
      jobAtual: null,
      atualizadoEmMs: Date.parse("2026-12-17T12:10:05.000Z"),
    });

    const snapshotEvents = published.filter(
      (entry) => entry.channel === HARNESS_NODES_CHANNEL && entry.payload.kind === "snapshot",
    );
    expect(snapshotEvents).toHaveLength(2);
    expect(snapshotEvents[0].payload.snapshot?.estado).toBe("livre");
    expect(snapshotEvents[1].payload.snapshot?.estado).toBe("drenando");
    expect(snapshotEvents[1].payload.droppedFrames).toBe(0);

    connector.stop();
  });
});

describe("nodesRpcContract e createNodesRpcHandlers", () => {
  it("define contrato RPC válido e sincroniza KV + conector em nodes_config_upsert e nodes_status", async () => {
    const contract = defineRpcContract(nodesRpcContract);
    expect(Object.keys(contract).sort()).toEqual([
      "nodes_config_get",
      "nodes_config_upsert",
      "nodes_status",
    ]);

    const kv = makeMemoryKv();
    const store = createNodesStore(kv);
    const fetchImpl: typeof fetch = vi.fn(async () =>
      makeSseResponse(
        [`id: 1\ndata: ${JSON.stringify({ id: "n1", estado: "livre", atualizadoEmMs: 100 })}\n\n`],
        { keepOpen: true },
      ),
    );
    const connector = createNodesConnector({
      fetchImpl,
      publish: () => undefined,
    });

    const handlers = createNodesRpcHandlers({ store, connector });

    const initial = await handlers.nodes_config_get(null);
    expect(initial).toEqual({ version: 1, revision: 0, nodes: [] });

    const privateUrl = `http://${ip(192, 168, 2, 15)}:8120`;
    const updated = await handlers.nodes_config_upsert({
      expectedRevision: 0,
      nodes: [{ id: "n1", origem: "bb-deploy", url: privateUrl, projectos: ["harness"] }],
    });
    expect(updated.revision).toBe(1);

    await vi.waitFor(async () => {
      const status = await handlers.nodes_status(null);
      expect(status.revision).toBe(1);
      expect(status.channel).toBe(HARNESS_NODES_CHANNEL);
      expect(status.nodes).toHaveLength(1);
      expect(status.nodes[0].snapshot?.estado).toBe("livre");
    });

    const filtered = await handlers.nodes_status({ nodeId: "missing" });
    expect(filtered.nodes).toEqual([]);

    await expect(
      handlers.nodes_config_upsert({
        expectedRevision: 1,
        nodes: [{ id: "bad", origem: "bb-deploy", url: "https://example.com:8120", projectos: [] }],
      }),
    ).rejects.toBeInstanceOf(NodesOriginValidationError);

    connector.stop();
  });
});
