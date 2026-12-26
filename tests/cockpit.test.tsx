// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { CockpitTab } from "../src/ui/CockpitTab";
import {
  HARNESS_CAPACITY_CHANNEL,
  HARNESS_NODES_CHANNEL,
  HarnessProvider,
  type CapacityStatusResponse,
  type HostCapacityAdapter,
  type NodeRealtimeEvent,
  type NodeRuntimeStatus,
  type NodesAdapter,
  type NodesStatusResponse,
  type ReleaseTrainStatusResult,
} from "../src/ui/shared";
import type { TrainView } from "../src/ui/ReleaseTrainCard";

afterEach(cleanup);

function makeCapacityStatus(overrides: Partial<CapacityStatusResponse> = {}): CapacityStatusResponse {
  const base: CapacityStatusResponse = {
    version: 1,
    hostId: "host-alpha",
    revision: 3,
    policy: {
      version: 1,
      revision: 3,
      profile: "balanced",
      targetPct: 75,
      ramFloor: { pct: 25, gib: 4 },
      diskFloor: { pct: 25, gib: 20 },
      pidMaxPct: 75,
      maxRuns: 6,
      maxWorkers: 16,
      slotsPerReadyAccount: 2,
      hysteresis: { gapPct: 3, recoverSamples: 3 },
      pumpEnabled: false,
      autoPlanEnabled: false,
      mode: "ready",
    },
    sample: {
      sampleId: "smp-1",
      hostId: "host-alpha",
      observedAtMs: Date.parse("2026-12-17T03:00:00Z"),
      cpu: { load1: 2.0, cores: 8, ratio: 0.25, quality: "ok" },
      ram: { available: 16 * 1024 ** 3, total: 32 * 1024 ** 3, quality: "ok" },
      volumes: [
        { id: "vol-root", free: 240 * 1024 ** 3, total: 500 * 1024 ** 3, quality: "ok" },
      ],
      pids: { current: 180, max: 4096, quality: "ok" },
      bb: { globalLimit: 22, hostLimit: 16, globalUsed: 6, hostUsed: 4, complete: true, quality: "ok" },
      pools: [
        { poolKey: "pool-a", usedPercent: 40, readyAccounts: 2, workerCap: 4, reviewCap: 2, continuationCap: 2, quality: "ok" },
      ],
      quality: "ok",
    },
    limits: {
      maxRuns: 6,
      maxWorkers: 16,
      poolCaps: {
        "pool-a": { worker: 4, review: 2, continuation: 2 },
      },
    },
    queue: {
      ready: 2,
      running: 4,
      held: 1,
      complete: true,
      heldByReason: { ram_floor: 1 },
    },
    decision: {
      epoch: 5,
      grants: 4,
      held: 1,
      reason: "ram_floor",
      expiresAtMs: Date.parse("2026-12-17T03:01:00Z"),
    },
  };
  return {
    ...base,
    ...overrides,
    policy: { ...base.policy, ...overrides.policy },
    limits: { ...base.limits, ...overrides.limits },
    queue: { ...base.queue, ...overrides.queue },
  };
}

function makeNode(overrides: Partial<NodeRuntimeStatus> = {}): NodeRuntimeStatus {
  const base: NodeRuntimeStatus = {
    id: "node-builder-1",
    origem: "bb-deploy",
    url: "http://127.0.0.1:4101",
    projectos: ["storefront", "api"],
    label: "Builder One",
    enabled: true,
    connectionState: "connected",
    lastSeenAtMs: Date.parse("2026-12-17T03:00:00Z"),
    lastError: null,
    droppedFrames: 0,
    snapshot: {
      id: "node-builder-1",
      estado: "ocupado",
      cpuPct: 42.5,
      ramUsadaBytes: 6 * 1024 ** 3,
      ramMaxBytes: 16 * 1024 ** 3,
      discoLivreBytes: 128.5 * 1024 ** 3,
      forks: 2,
      maxForks: 8,
      heartbeatAgeMs: 1200,
      jobAtual: {
        id: "job-77",
        comando: "deploy-prod",
        passo: "build",
        passoEstado: "a-correr",
        duracaoMs: 15_000,
        tectoMs: 120_000,
        ramo: "main",
        pr: 412,
        sha: "abcdef1234567890",
      },
      atualizadoEmMs: Date.parse("2026-12-17T03:00:00Z"),
    },
  };
  return { ...base, ...overrides };
}

function makeTrain(overrides: Partial<TrainView> = {}): TrainView {
  return {
    projectId: "demo-app",
    projectName: "Demo App",
    mode: "auto",
    state: "collecting",
    collected: 1,
    maxLots: 4,
    paused: false,
    guards: [{ id: "g1", label: "ci-green", ok: true }],
    localTruthMinutes: null,
    lots: [
      {
        id: "lot-1",
        taskKey: "TASK-101",
        headSha: "1234567890abcdef",
        risk: "code-only",
        ageMinutes: 5,
        mergeTreeOk: true,
      },
    ],
    ...overrides,
  };
}

function createCockpitHarnessApp() {
  return definePluginApp((app) => {
    app.slots.navPanel({
      id: "cockpit-test",
      title: "Cockpit Test",
      icon: "Workflow",
      path: "cockpit-test",
      component: () => (
        <HarnessProvider>
          <CockpitTab />
        </HarnessProvider>
      ),
    });
  });
}

function makeBaseRpc(overrides: Record<string, (input: unknown) => unknown> = {}) {
  const overview = {
    locale: "en",
    mode: "standalone",
    integrations: [],
    poolCapacity: { source: "standalone", available: false, pools: [], usageMap: {} },
    modelsCount: 4,
    activeTemplateId: "balanced",
    guardMode: "advisory",
    guardSummary: { total: 0, allowed: 0, warned: 0, blocked: 0 },
    triageTelemetry: {
      total: 0,
      byVariant: { direct: 0, short_sequence: 0, wave_lot: 0, read_only: 0, suspended: 0 },
      suspensionRate: 0,
      averageLatencyMs: 0,
      recentAlerts: [],
    },
    alerts: [],
    watchdogSummary: {
      policy: "progressive",
      activeThreads: 0,
      softAlerts: 0,
      hardAlerts: 0,
      blockedThreads: 0,
      averageUsagePercent: 0,
    },
    complianceSummary: {
      totalRuns: 0,
      passedRuns: 0,
      failedRuns: 0,
      pendingBlindReviews: 0,
      openFindings: 0,
    },
    integrationsState: "ready",
  };
  return {
    get_overview: () => overview,
    get_overview_runtime: () => ({
      integrations: [],
      mode: "standalone",
      modelsCount: 4,
      poolCapacity: { source: "standalone", available: false, pools: [], usageMap: {} },
      activeGraphRuns: [],
      integrationsState: "ready",
    }),
    watchdog_get: () => ({
      config: { policy: "progressive", softTokens: 80_000, softPercent: 60, hardTokens: 120_000, hardPercent: 85, maxReworkRounds: 2 },
      summary: overview.watchdogSummary,
      snapshots: [],
    }),
    team_get: () => ({
      activeTemplateId: "balanced",
      roleOverrides: {},
      models: [],
      templates: [],
      roleGuide: [],
      effectivePolicy: {},
    }),
    decisor_list: () => ({ records: [], telemetry: overview.triageTelemetry }),
    guard_get: () => ({
      config: { mode: "advisory", enabledPacks: {} },
      packs: [],
      events: [],
      summary: overview.guardSummary,
      poolCapacity: overview.poolCapacity,
    }),
    attention_list: () => ({
      items: [],
      crewItems: [],
      summary: { total: 0, open: 0, resolved: 0, dismissed: 0, openDecisions: 0, openFindings: 0, openBlockers: 0, crewPending: 0 },
    }),
    capacity_status: () => makeCapacityStatus(),
    capacity_update: () => makeCapacityStatus(),
    capacity_control: () => makeCapacityStatus(),
    nodes_status: (): NodesStatusResponse => ({
      channel: HARNESS_NODES_CHANNEL,
      revision: 2,
      nodes: [makeNode()],
    }),
    release_train_status: (): ReleaseTrainStatusResult => ({
      trains: [makeTrain()],
    }),
    release_train_action: (): ReleaseTrainStatusResult => ({
      trains: [makeTrain({ paused: true, state: "paused" })],
    }),
    ...overrides,
  };
}

describe("CockpitTab", () => {
  it("renders unified host capacity, SSE nodes and release train in one view", async () => {
    const app = await loadPluginApp(createCockpitHarnessApp());
    const rendered = renderSlot(app.navPanels[0], {} as never, {
      rpc: makeBaseRpc(),
    });

    await waitFor(() => {
      expect(rendered.getByTestId("tab-cockpit")).toBeTruthy();
      expect(rendered.getByTestId("host-capacity-panel")).toBeTruthy();
      expect(rendered.getByTestId("cockpit-nodes-panel")).toBeTruthy();
      expect(rendered.getByTestId("cockpit-node-node-builder-1")).toBeTruthy();
      expect(rendered.getByTestId("train-demo-app")).toBeTruthy();
    });

    const nodeCard = rendered.getByTestId("cockpit-node-node-builder-1");
    expect(within(nodeCard).getByText("Builder One")).toBeTruthy();
    expect(within(nodeCard).getByText("http://127.0.0.1:4101")).toBeTruthy();
    expect(within(nodeCard).getByText(/42\.5%|43%/)).toBeTruthy();
    expect(within(nodeCard).getByText(/deploy-prod/)).toBeTruthy();
    expect(within(nodeCard).getByText(/PR #412/)).toBeTruthy();
    expect(within(nodeCard).getByText(/abcdef1/)).toBeTruthy();
  });

  it("shows the recorded reviewer step and opens the Director thread", async () => {
    const directorThreadId = "thr_" + "director42";
    const app = await loadPluginApp(createCockpitHarnessApp());
    const rendered = renderSlot(app.navPanels[0], {} as never, {
      rpc: makeBaseRpc({
        waves_get: () => ({ available: true, waves: [{
          runId: "run_wave-001", status: "running", taskKey: "HAR-42", directorThreadId,
          reviewRoute: {
            status: "rota", degrau: 4, motivo: "substituto marcado pelo dono",
            estadoDaPool: { poolKey: "codex", usedPercent: 70, hardReservePercent: 80 },
          },
        }] }),
      }),
    });
    const link = await rendered.findByRole("button", { name: `Request Director · ${directorThreadId}` });
    expect(rendered.getByText(/Step 4 · substituto marcado pelo dono/)).toBeTruthy();
    expect(rendered.getByText(/codex · Quota 70% · Reserve 80%/)).toBeTruthy();
    fireEvent.click(link);
    expect(rendered.inspection.navigateCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: "toThread", threadId: directorThreadId }),
    ]));
  });

  it("applies live harness-nodes realtime updates and preserves last snapshot on disconnect", async () => {
    const app = await loadPluginApp(createCockpitHarnessApp());
    const rendered = renderSlot(app.navPanels[0], {} as never, {
      rpc: makeBaseRpc(),
    });

    await waitFor(() => {
      expect(rendered.getByTestId("cockpit-node-node-builder-1")).toBeTruthy();
    });

    const liveSnapshotEvent: NodeRealtimeEvent = {
      kind: "snapshot",
      nodeId: "node-builder-1",
      connectionState: "connected",
      lastSeenAtMs: Date.parse("2026-12-17T03:05:00Z"),
      lastError: null,
      droppedFrames: 1,
      snapshot: {
        id: "node-builder-1",
        estado: "livre",
        cpuPct: 12,
        ramUsadaBytes: 4 * 1024 ** 3,
        ramMaxBytes: 16 * 1024 ** 3,
        discoLivreBytes: 120 * 1024 ** 3,
        forks: 0,
        maxForks: 8,
        heartbeatAgeMs: 400,
        jobAtual: null,
        atualizadoEmMs: Date.parse("2026-12-17T03:05:00Z"),
      },
      emittedAtMs: Date.parse("2026-12-17T03:05:00Z"),
    };

    await rendered.behavior.emitRealtime(HARNESS_NODES_CHANNEL, liveSnapshotEvent);

    await waitFor(() => {
      const card = rendered.getByTestId("cockpit-node-node-builder-1");
      expect(within(card).getByText(/12%/)).toBeTruthy();
      expect(within(card).getByText(/0 \/ 8/)).toBeTruthy();
    });

    // Disconnect preserves snapshot and surfaces last-seen + error
    const disconnectEvent: NodeRealtimeEvent = {
      kind: "state",
      nodeId: "node-builder-1",
      connectionState: "disconnected",
      lastSeenAtMs: Date.parse("2026-12-17T03:05:00Z"),
      lastError: "stream_closed",
      droppedFrames: 1,
      snapshot: liveSnapshotEvent.snapshot,
      emittedAtMs: Date.parse("2026-12-17T03:06:00Z"),
    };

    await rendered.behavior.emitRealtime(HARNESS_NODES_CHANNEL, disconnectEvent);

    await waitFor(() => {
      const card = rendered.getByTestId("cockpit-node-node-builder-1");
      expect(within(card).getByTestId("node-stale-warning-node-builder-1")).toBeTruthy();
      expect(within(card).getByText(/stream_closed/)).toBeTruthy();
      // Preserved snapshot metric remains visible
      expect(within(card).getByText(/12%/)).toBeTruthy();
    });
  });

  it("updates HostCapacityPanel in real time from harness-capacity and harness-changed capacity events", async () => {
    let currentCap = makeCapacityStatus({ revision: 3, queue: { ready: 2, running: 4, held: 1 } });
    const capacityStatusMock = vi.fn(() => currentCap);
    const app = await loadPluginApp(createCockpitHarnessApp());
    const rendered = renderSlot(app.navPanels[0], {} as never, {
      rpc: makeBaseRpc({
        capacity_status: capacityStatusMock,
      }),
    });

    await waitFor(() => {
      expect(rendered.getByTestId("host-capacity-panel")).toBeTruthy();
      expect(rendered.getByTestId("cockpit-summary-capacity").textContent).toContain("4 / 16");
    });

    // Direct push of full CapacityStatusResponse over harness-capacity updates immediately without RPC
    const pushedStatus = makeCapacityStatus({
      revision: 4,
      policy: { mode: "draining" },
      queue: { ready: 1, running: 7, held: 0 },
    });
    const callsBeforePush = capacityStatusMock.mock.calls.length;
    await rendered.behavior.emitRealtime(HARNESS_CAPACITY_CHANNEL, pushedStatus);

    await waitFor(() => {
      expect(rendered.getByTestId("cockpit-summary-capacity").textContent).toContain("7 / 16");
    });
    expect(capacityStatusMock.mock.calls.length).toBe(callsBeforePush);

    // Topic signal on harness-changed triggers background re-read without unmounting panel
    currentCap = makeCapacityStatus({
      revision: 5,
      queue: { ready: 0, running: 9, held: 0 },
    });
    await rendered.behavior.emitRealtime("harness-changed", { topic: "capacity" });

    await waitFor(() => {
      expect(rendered.getByTestId("cockpit-summary-capacity").textContent).toContain("9 / 16");
    });
  });

  it("handles release train actions and fails open when individual subsystems are unavailable", async () => {
    const trainActionMock = vi.fn(() => ({
      trains: [makeTrain({ paused: true, state: "paused" })],
    }));
    const app = await loadPluginApp(createCockpitHarnessApp());
    const rendered = renderSlot(app.navPanels[0], {} as never, {
      rpc: makeBaseRpc({
        nodes_status: () => { throw new Error("nodes rpc offline"); },
        release_train_action: trainActionMock,
      }),
    });

    await waitFor(() => {
      expect(rendered.getByTestId("cockpit-nodes-unavailable")).toBeTruthy();
      expect(rendered.getByTestId("host-capacity-panel")).toBeTruthy();
      expect(rendered.getByTestId("train-demo-app")).toBeTruthy();
    });

    const holdBtn = rendered.getByRole("button", { name: /Hold — Demo App/i });
    fireEvent.click(holdBtn);

    await waitFor(() => {
      expect(trainActionMock).toHaveBeenCalledWith({ action: "pause", projectId: "demo-app" });
    });
  });

  it("supports standalone adapters and PT locale without HarnessProvider", async () => {
    let nodeListener: ((event: NodeRealtimeEvent) => void) | null = null;
    const capacityAdapter: HostCapacityAdapter = {
      status: vi.fn(async () => makeCapacityStatus()),
      update: vi.fn(async () => makeCapacityStatus()),
      control: vi.fn(async () => makeCapacityStatus()),
    };
    const nodesAdapter: NodesAdapter = {
      status: vi.fn(async () => ({
        channel: HARNESS_NODES_CHANNEL,
        revision: 1,
        nodes: [makeNode({ id: "node-pt-1", label: "Nó Local" })],
      })),
      subscribe: (listener) => {
        nodeListener = listener;
        return () => { nodeListener = null; };
      },
    };

    const rendered = render(
      <CockpitTab
        locale="pt"
        capacityAdapter={capacityAdapter}
        nodesAdapter={nodesAdapter}
        releaseTrain={{
          trains: [makeTrain()],
          busy: false,
          error: null,
          unavailable: false,
          refresh: vi.fn(),
          flush: vi.fn(async () => true),
          togglePause: vi.fn(async () => true),
          excludeLot: vi.fn(async () => true),
          promoteLot: vi.fn(async () => true),
        }}
      />,
    );

    await waitFor(() => {
      expect(rendered.getByTestId("cockpit-node-node-pt-1")).toBeTruthy();
      expect(rendered.getByText("Nó Local")).toBeTruthy();
    });

    act(() => {
      nodeListener?.({
        kind: "snapshot",
        nodeId: "node-pt-1",
        connectionState: "connected",
        lastSeenAtMs: Date.parse("2026-12-17T03:10:00Z"),
        lastError: null,
        droppedFrames: 0,
        snapshot: {
          id: "node-pt-1",
          estado: "drenando",
          cpuPct: 55,
          ramUsadaBytes: 8 * 1024 ** 3,
          ramMaxBytes: 16 * 1024 ** 3,
          discoLivreBytes: 90 * 1024 ** 3,
          forks: 1,
          maxForks: 4,
          heartbeatAgeMs: 500,
          jobAtual: null,
          atualizadoEmMs: Date.parse("2026-12-17T03:10:00Z"),
        },
        emittedAtMs: Date.parse("2026-12-17T03:10:00Z"),
      });
    });

    await waitFor(() => {
      const card = rendered.getByTestId("cockpit-node-node-pt-1");
      expect(within(card).getByText(/55%/)).toBeTruthy();
      expect(within(card).getByText(/A drenar/i)).toBeTruthy();
    });
  });

  it("refreshes capacity, nodes and release train when clicking Refresh cockpit and reconciles unknown nodeId events", async () => {
    const capMock = vi.fn(() => makeCapacityStatus());
    const nodesList = [makeNode()];
    const nodesMock = vi.fn((): NodesStatusResponse => ({
      channel: HARNESS_NODES_CHANNEL,
      revision: 2,
      nodes: nodesList,
    }));
    const trainMock = vi.fn((): ReleaseTrainStatusResult => ({
      trains: [makeTrain()],
    }));

    const app = await loadPluginApp(createCockpitHarnessApp());
    const rendered = renderSlot(app.navPanels[0], {} as never, {
      rpc: makeBaseRpc({
        capacity_status: capMock,
        nodes_status: nodesMock,
        release_train_status: trainMock,
      }),
    });

    await waitFor(() => {
      expect(rendered.getByTestId("cockpit-node-node-builder-1")).toBeTruthy();
    });

    const capBefore = capMock.mock.calls.length;
    const nodesBefore = nodesMock.mock.calls.length;
    const trainBefore = trainMock.mock.calls.length;

    fireEvent.click(rendered.getByRole("button", { name: /Refresh cockpit/i }));

    await waitFor(() => {
      expect(capMock.mock.calls.length).toBeGreaterThan(capBefore);
      expect(nodesMock.mock.calls.length).toBeGreaterThan(nodesBefore);
      expect(trainMock.mock.calls.length).toBeGreaterThan(trainBefore);
    });

    // Unknown nodeId over harness-nodes triggers a reconciliation fetch
    const nodesBeforeUnknown = nodesMock.mock.calls.length;
    nodesList.push(makeNode({ id: "node-builder-2", label: "Builder Two", url: "http://127.0.0.1:4102" }));
    await rendered.behavior.emitRealtime(HARNESS_NODES_CHANNEL, {
      kind: "state",
      nodeId: "node-builder-2",
      connectionState: "connected",
      lastSeenAtMs: Date.parse("2026-12-17T03:12:00Z"),
      lastError: null,
      droppedFrames: 0,
      snapshot: null,
      emittedAtMs: Date.parse("2026-12-17T03:12:00Z"),
    } satisfies NodeRealtimeEvent);

    await waitFor(() => {
      expect(nodesMock.mock.calls.length).toBeGreaterThan(nodesBeforeUnknown);
      expect(rendered.getByTestId("cockpit-node-node-builder-2")).toBeTruthy();
    });
  });
});
