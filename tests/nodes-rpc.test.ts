import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, {
  CAPACITY_SAMPLE_INTERVAL_MS,
  createHarnessService,
  HARNESS_CAPACITY_CHANNEL,
  rpcContract,
} from "../server";
import { harnessCliCommands, runHarnessCli } from "../src/cli";
import { HARNESS_NODES_CHANNEL } from "../src/server/nodes-conector";
import { createNodesStore, NODES_KV_KEY, NodesOriginValidationError, NodesRevisionConflictError } from "../src/server/nodes-store";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import type { CapacitySample as SensorCapacitySample } from "../src/server/capacity-sensors";

function memoryKv(initial: Record<string, unknown> = {}): KvLike {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    async get<T>(key: string) {
      return data.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      data.set(key, value);
    },
  };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function makeHealthySample(hostId: string, observedAtMs: number): SensorCapacitySample {
  return {
    sampleId: `sample-${observedAtMs}`,
    hostId,
    observedAtMs,
    cpu: { load1: 0.5, cores: 8, ratio: 0.0625 },
    ram: { available: 16 * 1024 ** 3, total: 32 * 1024 ** 3 },
    volumes: [{ id: "root", path: "/", free: 120 * 1024 ** 3, total: 256 * 1024 ** 3 }],
    pids: { current: 120, max: 4096 },
    bb: { globalLimit: 22, hostLimit: 22, globalUsed: 2, hostUsed: 2, complete: true },
    pools: [],
    quality: { overall: "ok", cpu: "ok", ram: "ok", disk: "ok", pids: "ok", bb: "ok", pools: "ok" },
  };
}

function createFakeBb(kv: KvLike = memoryKv()) {
  const published: Array<{ channel: string; payload: unknown }> = [];
  const disposeHooks: Array<() => Promise<void> | void> = [];
  let registeredContract: unknown = null;
  let registeredHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  let registeredCli: {
    name: string;
    commands: unknown[];
    run: (argv: string[], context?: Record<string, unknown>) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  } | null = null;

  const bb = {
    settings: {
      define: () => ({
        get: async () => ({ defaultLocale: "en" }),
      }),
    },
    storage: { kv },
    realtime: {
      publish(channel: string, payload: unknown) {
        published.push({ channel, payload });
      },
    },
    rpc: {
      register(contract: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) {
        registeredContract = contract;
        registeredHandlers = handlers;
      },
    },
    cli: {
      register(def: NonNullable<typeof registeredCli>) {
        registeredCli = def;
      },
    },
    sdk: {},
    onDispose(fn: () => Promise<void> | void) {
      disposeHooks.push(fn);
    },
  } as unknown as BbPluginApi;

  return {
    bb,
    published,
    getContract: () => registeredContract,
    getHandlers: () => registeredHandlers,
    getCli: () => registeredCli,
    async dispose() {
      for (const hook of disposeHooks) {
        await hook();
      }
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("HR-6 · Nodes RPC, SSE connector, 5s capacity sampling, and CLI wiring", () => {
  it("exports nodes RPCs in rpcContract and wires them through createHarnessService with SSE publishing and stop", async () => {
    expect(Object.keys(rpcContract)).toEqual(
      expect.arrayContaining(["nodes_status", "nodes_config_get", "nodes_config_upsert"]),
    );

    const kv = memoryKv();
    const published: Array<{ channel: string; payload: unknown }> = [];
    const fetchMock = vi.fn(async () =>
      makeSseResponse([
        `id: evt-1\ndata: ${JSON.stringify({
          id: "node-alfa",
          estado: "livre",
          cpuPct: 14.5,
          atualizadoEmMs: 1_700_000_000_000,
        })}\n\n`,
      ]),
    );

    const service = createHarnessService({
      store: createHarnessStore(kv),
      kv,
      publishRealtime: (channel, payload) => {
        published.push({ channel, payload });
      },
      nodesDeps: {
        fetchImpl: fetchMock as unknown as typeof fetch,
        reconnectBaseMs: 60_000,
      },
    });

    try {
      const initial = await service.nodes_config_get(null);
      expect(initial).toEqual({ version: 1, revision: 0, nodes: [] });

      const updated = await service.nodes_config_upsert({
        expectedRevision: 0,
        nodes: [
          {
            id: "node-alfa",
            origem: "bb-deploy",
            url: "http://127.0.0.1:4100",
            projectos: ["proj_demo"],
          },
        ],
      });
      expect(updated.revision).toBe(1);
      expect(updated.nodes).toHaveLength(1);

      await vi.waitFor(() => {
        const status = published.find(
          (entry) => entry.channel === HARNESS_NODES_CHANNEL
            && typeof entry.payload === "object"
            && entry.payload !== null
            && (entry.payload as { kind?: string }).kind === "snapshot",
        );
        expect(status).toBeDefined();
      });

      const status = await service.nodes_status(null);
      expect(status.channel).toBe(HARNESS_NODES_CHANNEL);
      expect(status.revision).toBe(1);
      expect(status.nodes).toHaveLength(1);
      expect(status.nodes[0]?.id).toBe("node-alfa");
      expect(status.nodes[0]?.snapshot?.estado).toBe("livre");

      await expect(
        service.nodes_config_upsert({
          expectedRevision: 0,
          nodes: [],
        }),
      ).rejects.toThrow(NodesRevisionConflictError);

      await expect(
        service.nodes_config_upsert({
          expectedRevision: 1,
          nodes: [
            {
              id: "bad-node",
              origem: "bb-deploy",
              url: "https://example.com",
              projectos: ["proj_demo"],
            },
          ],
        }),
      ).rejects.toThrow(NodesOriginValidationError);
    } finally {
      service.stopNodesConnector();
    }
  });

  it("wires nodes RPCs in plugin(bb), syncs stored nodes on startup, and disposes cleanly", async () => {
    const kv = memoryKv();
    const nodesStore = createNodesStore(kv);
    await nodesStore.upsertConfig({
      expectedRevision: 0,
      nodes: [
        {
          id: "node-disabled",
          origem: "bb-deploy",
          url: "http://127.0.0.1:4101",
          projectos: ["proj_demo"],
          enabled: false,
        },
      ],
    });

    const fake = createFakeBb(kv);
    await plugin(fake.bb);

    try {
      const handlers = fake.getHandlers();
      expect(typeof handlers.nodes_status).toBe("function");
      expect(typeof handlers.nodes_config_get).toBe("function");
      expect(typeof handlers.nodes_config_upsert).toBe("function");

      const status = (await handlers.nodes_status(null)) as {
        channel: string;
        revision: number;
        nodes: Array<{ id: string; enabled: boolean; connectionState: string }>;
      };
      expect(status.channel).toBe(HARNESS_NODES_CHANNEL);
      expect(status.revision).toBe(1);
      expect(status.nodes).toHaveLength(1);
      expect(status.nodes[0]).toMatchObject({
        id: "node-disabled",
        enabled: false,
        connectionState: "idle",
      });
    } finally {
      await fake.dispose();
    }
  });

  it("samples capacity every 5 seconds, publishes to harness-capacity, prevents overlap, and stops on dispose", async () => {
    vi.useFakeTimers();
    expect(CAPACITY_SAMPLE_INTERVAL_MS).toBe(5_000);
    expect(HARNESS_CAPACITY_CHANNEL).toBe("harness-capacity");

    const kv = memoryKv();
    const published: Array<{ channel: string; payload: unknown }> = [];
    let tick = 0;
    let resolveSlowRead: ((sample: SensorCapacitySample) => void) | null = null;
    const readSample = vi.fn(async (hostId: string) => {
      tick += 1;
      if (tick === 2) {
        return new Promise<SensorCapacitySample>((resolve) => {
          resolveSlowRead = resolve;
        });
      }
      return makeHealthySample(hostId, 1_700_000_000_000 + tick * 5_000);
    });

    const service = createHarnessService({
      store: createHarnessStore(kv),
      kv,
      publishRealtime: (channel, payload) => {
        published.push({ channel, payload });
      },
      capacityDeps: {
        hostId: "test-host",
        readSample,
      },
    });

    service.startCapacitySampler();
    // Idempotent second start must not duplicate intervals.
    service.startCapacitySampler();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(readSample).toHaveBeenCalledTimes(1);
    const capacityEvents = () => published.filter((e) => e.channel === HARNESS_CAPACITY_CHANNEL);
    expect(capacityEvents()).toHaveLength(1);
    expect((capacityEvents()[0]?.payload as { hostId: string; version: number }).hostId).toBe("test-host");

    // Second tick starts slow read; third tick at 15s must not overlap.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readSample).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readSample).toHaveBeenCalledTimes(2);

    // Finish slow read and verify publish.
    resolveSlowRead?.(makeHealthySample("test-host", 1_700_000_010_000));
    await vi.advanceTimersByTimeAsync(0);
    expect(capacityEvents()).toHaveLength(2);

    // Stop sampler: advancing timers produces no further reads.
    service.stopCapacitySampler();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(readSample).toHaveBeenCalledTimes(2);
  });

  it("exposes routing and nodes commands via plugin(bb) CLI registration", async () => {
    const kv = memoryKv();
    const fake = createFakeBb(kv);
    await plugin(fake.bb);

    try {
      const cli = fake.getCli();
      expect(cli).not.toBeNull();

      const routingRes = await cli!.run(["routing", "config", "--json"]);
      expect(routingRes.exitCode).toBe(0);
      expect(JSON.parse(routingRes.stdout ?? "{}")).toEqual({
        version: 1,
        revision: 0,
        projects: {},
      });

      const nodesRes = await cli!.run(["nodes", "status", "--json"]);
      expect(nodesRes.exitCode).toBe(0);
      expect(JSON.parse(nodesRes.stdout ?? "{}")).toEqual({
        channel: HARNESS_NODES_CHANNEL,
        revision: 0,
        nodes: [],
      });
    } finally {
      await fake.dispose();
    }
  });

  it("wires bb harness routing and bb harness nodes commands in CLI", async () => {
    const topLevelNames = harnessCliCommands.map((cmd) => cmd.name);
    expect(topLevelNames).toContain("routing");
    expect(topLevelNames).toContain("nodes");

    const kv = memoryKv();
    const service = createHarnessService({
      store: createHarnessStore(kv),
      kv,
    });

    try {
      // Routing config -> set -> resolve
      const initialRouting = await runHarnessCli(["routing", "config", "--json"], { service });
      expect(initialRouting.exitCode).toBe(0);
      expect(JSON.parse(initialRouting.stdout ?? "{}")).toEqual({
        version: 1,
        revision: 0,
        projects: {},
      });

      const setRouting = await runHarnessCli(
        [
          "routing",
          "set",
          "proj_demo",
          "--profile",
          "seal-local",
          "--target",
          "deterministic-seal",
          "--domain",
          "harness",
          "--json",
        ],
        { service },
      );
      expect(setRouting.exitCode).toBe(0);
      expect(JSON.parse(setRouting.stdout ?? "{}").revision).toBe(1);

      const resolved = await runHarnessCli(
        [
          "routing",
          "resolve",
          "--project",
          "proj_demo",
          "--delivery-mode",
          "local-only",
          "--target-ref",
          "refs/heads/feat/hr-6",
          "--json",
        ],
        { service },
      );
      expect(resolved.exitCode).toBe(0);
      expect(JSON.parse(resolved.stdout ?? "{}")).toMatchObject({
        ok: true,
        profile: "seal-local",
        executor: { kind: "deterministic-seal" },
      });

      // Fail-closed on protected main ref for local-only
      const blockedMain = await runHarnessCli(
        [
          "routing",
          "resolve",
          "--project",
          "proj_demo",
          "--delivery-mode",
          "local-only",
          "--target-ref",
          "refs/heads/main",
          "--json",
        ],
        { service },
      );
      expect(blockedMain.exitCode).toBe(1);
      expect(JSON.parse(blockedMain.stdout ?? "{}")).toMatchObject({
        ok: false,
        code: "invalid_local_main_target",
      });

      // Nodes CLI: config, set, status, and secret/origin rejection
      const nodesCfg = await runHarnessCli(["nodes", "config", "--json"], { service });
      expect(nodesCfg.exitCode).toBe(0);
      expect(JSON.parse(nodesCfg.stdout ?? "{}")).toEqual({ version: 1, revision: 0, nodes: [] });

      const nodesSet = await runHarnessCli(
        [
          "nodes",
          "set",
          "--expected-revision",
          "0",
          "--nodes-json",
          JSON.stringify([
            {
              id: "node-cli",
              origem: "bb-deploy",
              url: "http://127.0.0.1:4199",
              projectos: ["proj_demo"],
              enabled: false,
            },
          ]),
          "--json",
        ],
        { service },
      );
      expect(nodesSet.exitCode).toBe(0);
      expect(JSON.parse(nodesSet.stdout ?? "{}").revision).toBe(1);

      const nodesStatus = await runHarnessCli(["nodes", "status", "--node", "node-cli", "--json"], { service });
      expect(nodesStatus.exitCode).toBe(0);
      expect(JSON.parse(nodesStatus.stdout ?? "{}")).toMatchObject({
        channel: HARNESS_NODES_CHANNEL,
        revision: 1,
        nodes: [{ id: "node-cli", enabled: false, connectionState: "idle" }],
      });

      const syntheticToken = ["gh", "p_", "123456789012345678901234567890"].join("");
      const secretReject = await runHarnessCli(
        [
          "nodes",
          "set",
          "--expected-revision",
          "1",
          "--nodes-json",
          JSON.stringify([
            {
              id: "n1",
              origem: "bb-deploy",
              url: "http://127.0.0.1:4199",
              projectos: [syntheticToken],
            },
          ]),
          "--json",
        ],
        { service },
      );
      expect(secretReject.exitCode).toBe(1);
      expect(JSON.parse(secretReject.stderr ?? "{}").code).toBe("secret_detected");

      expect(await kv.get(NODES_KV_KEY)).toBeDefined();
    } finally {
      service.stopNodesConnector();
    }
  });
});
