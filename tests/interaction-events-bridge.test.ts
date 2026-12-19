import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { createHarnessService, normalizeInteractionEvent } from "../server";
import { createHarnessStore } from "../src/server/storage";
import { runHarnessCli } from "../src/cli/index";

function createMemoryKv() {
  const data = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return data.get(key) as T | undefined; },
    async set(key: string, value: unknown) { data.set(key, value); },
  };
}

describe("BBP-183 interaction events bridge & read-only waiting-human poller", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes native bb.events interaction.pending payloads ({ thread, interaction })", () => {
    const normalized = normalizeInteractionEvent({
      thread: { id: "thread-child-1" },
      interaction: {
        id: "int-native-1",
        status: "pending",
        payload: {
          kind: "user_question",
          questions: [{ id: "q1", prompt: "Should we proceed with rollout?" }],
        },
      },
    });
    expect(normalized).toEqual({
      threadId: "thread-child-1",
      interactionId: "int-native-1",
      status: "pending",
      question: "Should we proceed with rollout?",
    });
  });

  it("subscribes via bb.events.on('interaction.pending') even when bb.sdk throws at factory load time", async () => {
    const { bb, harness } = createFakePluginHost();
    const eventHandlers = new Map<string, Array<(payload: unknown) => unknown>>();
    Object.defineProperty(bb, "events", {
      value: {
        on: vi.fn((event: string, handler: (payload: unknown) => unknown) => {
          const list = eventHandlers.get(event) ?? [];
          list.push(handler);
          eventHandlers.set(event, list);
        }),
      },
      configurable: true,
    });

    let serverListening = false;
    const callRpc = vi.fn(async ({ method, input }: { method: string; input?: { status?: string } }) => {
      if (method !== "listRuns") return {};
      return input?.status === "running"
        ? {
            runs: [{
              id: "run-wave-1",
              graphId: "onda-limitada",
              status: "running",
              createdAt: Date.now() - 60_000,
              nodeRuns: [{ childThreadId: "thread-child-1" }],
            }],
            nextCursor: null,
          }
        : { runs: [], nextCursor: null };
    });
    Object.defineProperty(bb, "sdk", {
      get() {
        if (!serverListening) {
          throw new Error("bb.sdk is not available until the server is listening — use it inside handlers, services, or timers, not at factory load time");
        }
        return {
          plugins: { list: async () => [], callRpc },
        };
      },
      configurable: true,
    });

    await plugin(bb);
    serverListening = true;
    try {
      const overview = await harness.callRpc("get_overview", null) as {
        interactionEvents: string;
        interactionEventsDetail?: string;
      };
      expect(overview.interactionEvents).toBe("subscribed");
      expect(overview.interactionEventsDetail).toMatch(/interaction\.pending/i);

      const handlers = eventHandlers.get("interaction.pending") ?? [];
      expect(handlers.length).toBeGreaterThan(0);
      await handlers[0]({
        thread: { id: "thread-child-1" },
        interaction: {
          id: "int-wave-1",
          status: "pending",
          payload: {
            kind: "user_question",
            questions: [{ id: "q1", prompt: "Confirm schema migration?" }],
          },
        },
      });

      const list = await harness.callRpc("attention_list", { status: "open" }) as {
        items: Array<{ dedupeKey: string | null; detail: string; replyThreadId: string | null }>;
      };
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({
        dedupeKey: "interaction:int-wave-1",
        detail: "Confirm schema migration?",
        replyThreadId: "thread-child-1",
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("reports polling fallback in plain text in status when event subscription API is unavailable", async () => {
    const { bb, harness } = createFakePluginHost();
    Object.defineProperty(bb, "events", {
      value: {
        on: vi.fn((event: string) => {
          throw new Error(`unknown event "${event}" — supported events: thread.idle`);
        }),
      },
      configurable: true,
    });
    Object.defineProperty(bb, "sdk", {
      get() {
        throw new Error("bb.sdk is not available until the server is listening");
      },
      configurable: true,
    });

    await plugin(bb);
    try {
      const overview = await harness.callRpc("get_overview", null) as {
        interactionEvents: string;
        interactionEventsDetail?: string;
      };
      expect(overview.interactionEvents).toBe("polling");
      expect(overview.interactionEventsDetail).toBeTruthy();
      expect(overview.interactionEventsDetail).toMatch(/polling|sondagem/i);

      const cliOut = await runHarnessCli(["status"], {
        service: {
          get_overview: () => harness.callRpc("get_overview", null),
        } as never,
      });
      expect(cliOut.exitCode).toBe(0);
      expect(cliOut.stdout).toMatch(/Interaction events:\s*polling/i);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("polls waiting-human graph runs read-only, opens one attention item after N minutes, deduplicates, and dismisses when answered", async () => {
    const baseNow = Date.parse("2026-12-18T00:00:00.000Z");
    let currentNow = baseNow;
    let waitingRunPresent = true;
    const callPluginRpc = vi.fn(async (_pluginId: string, method: string, input: Record<string, unknown>) => {
      if (method === "listRuns" && input.status === "waiting-human") {
        if (!waitingRunPresent) return { runs: [], nextCursor: null };
        return {
          runs: [{
            id: "run-waiting-1",
            graphId: "onda-limitada",
            status: "waiting-human",
            threadId: "thread-parent-1",
            createdAt: baseNow - 20 * 60_000,
            updatedAt: baseNow - 4 * 60_000,
            pendingQuestion: {
              nodeId: "human_decision",
              label: "Human decision",
              question: "Choose how to continue the wave",
            },
            nodeRuns: [],
          }],
          nextCursor: null,
        };
      }
      if (method === "listRuns") return { runs: [], nextCursor: null };
      return null;
    });

    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      now: () => currentNow,
      pendingQuestionAlertMinutes: 10,
      pendingQuestionPollBudgetMs: 2_000,
    });

    // 4 minutes elapsed (< 10 min threshold): no attention item yet
    await service.pollPendingQuestionsOnce();
    expect((await service.attention_list({ status: "open" })).items).toHaveLength(0);

    // Advance 7 minutes -> 11 minutes unanswered (>= 10 min threshold): opens 1 item
    currentNow = baseNow + 7 * 60_000;
    await service.pollPendingQuestionsOnce();
    const afterFirst = await service.attention_list({ status: "open" });
    expect(afterFirst.items).toHaveLength(1);
    expect(afterFirst.items[0]).toMatchObject({
      kind: "blocker",
      severity: "high",
      dedupeKey: "graph-waiting-human:run-waiting-1",
      replyThreadId: "thread-parent-1",
    });
    expect(afterFirst.items[0].detail).toContain("Choose how to continue the wave");

    // Repeated polling stays idempotent (still exactly 1 item)
    currentNow = baseNow + 15 * 60_000;
    await service.pollPendingQuestionsOnce();
    const afterRepeat = await service.attention_list({ status: "open" });
    expect(afterRepeat.items).toHaveLength(1);

    // Once the run leaves waiting-human, the item is dismissed automatically
    waitingRunPresent = false;
    await service.pollPendingQuestionsOnce();
    const afterResolved = await service.attention_list({ status: "open" });
    expect(afterResolved.items).toHaveLength(0);
  });

  it("notifies once across 5 polls with zero writes on unchanged ticks, stays dismissed for same question, re-alerts on new question, and cleans up on exit", async () => {
    const baseNow = Date.parse("2026-12-18T00:00:00.000Z");
    let currentNow = baseNow + 15 * 60_000;
    let waitingRunPresent = true;
    let currentQuestion = "Approve batch release A?";
    let currentNodeId = "human_decision_1";

    const data = new Map<string, unknown>();
    const setSpy = vi.fn(async (key: string, value: unknown) => { data.set(key, value); });
    const kv = {
      async get<T>(key: string) { return data.get(key) as T | undefined; },
      set: setSpy,
    };

    const callPluginRpc = vi.fn(async (_pluginId: string, method: string, input: Record<string, unknown>) => {
      if (method === "listRuns" && input.status === "waiting-human") {
        if (!waitingRunPresent) return { runs: [], nextCursor: null };
        return {
          runs: [{
            id: "run-once-1",
            graphId: "onda-limitada",
            status: "waiting-human",
            threadId: "thread-parent-once",
            createdAt: baseNow,
            updatedAt: baseNow,
            pendingQuestion: {
              nodeId: currentNodeId,
              label: "Human decision",
              question: currentQuestion,
            },
            nodeRuns: [],
          }],
          nextCursor: null,
        };
      }
      if (method === "listRuns") return { runs: [], nextCursor: null };
      return null;
    });

    const service = createHarnessService({
      store: createHarnessStore(kv),
      probe: { listPlugins: async () => [], callPluginRpc },
      now: () => currentNow,
      pendingQuestionAlertMinutes: 10,
      pendingQuestionPollBudgetMs: 2_000,
    });

    // 1st poll: alerts once
    const first = await service.pollPendingQuestionsOnce();
    expect(first.alerted).toBe(1);
    const openAfter1 = (await service.attention_list({ status: "open" })).items;
    expect(openAfter1).toHaveLength(1);
    expect(openAfter1[0].occurrences).toBe(1);

    // 4 more consecutive polls with same question: 0 alerts, 0 store writes, occurrences stays 1
    setSpy.mockClear();
    for (let i = 0; i < 4; i++) {
      currentNow += 60_000;
      const tick = await service.pollPendingQuestionsOnce();
      expect(tick.alerted).toBe(0);
    }
    expect(setSpy).not.toHaveBeenCalled();
    const openAfter5 = (await service.attention_list({ status: "open" })).items;
    expect(openAfter5).toHaveLength(1);
    expect(openAfter5[0].occurrences).toBe(1);

    // Owner dismisses the item while run is still waiting-human with the same question -> must NOT reopen
    await service.attention_resolve({ id: openAfter5[0].id, status: "dismissed" });
    setSpy.mockClear();
    currentNow += 60_000;
    const afterDismiss = await service.pollPendingQuestionsOnce();
    expect(afterDismiss.alerted).toBe(0);
    expect(setSpy).not.toHaveBeenCalled();
    expect((await service.attention_list({ status: "open" })).items).toHaveLength(0);

    // Question changes on the same run -> alerts once again
    currentNodeId = "human_decision_2";
    currentQuestion = "Approve rollback plan B?";
    currentNow += 60_000;
    const afterNewQuestion = await service.pollPendingQuestionsOnce();
    expect(afterNewQuestion.alerted).toBe(1);
    const openAfterNew = (await service.attention_list({ status: "open" })).items;
    expect(openAfterNew).toHaveLength(1);
    expect(openAfterNew[0].detail).toContain("Approve rollback plan B?");

    // Run exits waiting-human -> item dismissed and persisted key cleaned
    waitingRunPresent = false;
    currentNow += 60_000;
    const afterExit = await service.pollPendingQuestionsOnce();
    expect(afterExit.dismissed).toBe(1);
    expect((await service.attention_list({ status: "open" })).items).toHaveLength(0);
  });

  it("does not dismiss open attention items for waiting-human runs beyond the first 20", async () => {
    const baseNow = Date.parse("2026-12-18T00:00:00.000Z");
    const runs = Array.from({ length: 22 }, (_, i) => ({
      id: `run-many-${String(i + 1).padStart(2, "0")}`,
      graphId: "onda-limitada",
      status: "waiting-human",
      threadId: "thread-parent-many",
      createdAt: baseNow,
      updatedAt: baseNow,
      pendingQuestion: {
        nodeId: "human_decision",
        label: "Human decision",
        question: `Question ${i + 1}`,
      },
      nodeRuns: [],
    }));

    const callPluginRpc = vi.fn(async (_pluginId: string, method: string, input: Record<string, unknown>) => {
      if (method === "listRuns" && input.status === "waiting-human") {
        return { runs, nextCursor: null };
      }
      if (method === "listRuns") return { runs: [], nextCursor: null };
      return null;
    });

    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      now: () => baseNow + 2 * 60_000,
      pendingQuestionAlertMinutes: 10,
    });

    // Pre-existing open attention item for the 22nd run (outside the first 20 slice)
    await service.attention_add({
      kind: "blocker",
      severity: "high",
      source: "wave",
      title: "Pergunta pendente numa onda (run-many-22)",
      detail: "Existing alert for run 22",
      dedupeKey: "graph-waiting-human:run-many-22",
    });

    const outcome = await service.pollPendingQuestionsOnce();
    expect(outcome.dismissed).toBe(0);
    const open = (await service.attention_list({ status: "open" })).items;
    expect(open.some((item) => item.dedupeKey === "graph-waiting-human:run-many-22")).toBe(true);
  });

  it("keeps inFlight locked after a budget timeout until the pending read settles", async () => {
    let releaseRead!: () => void;
    let listCalls = 0;
    const callPluginRpc = vi.fn((_pluginId: string, method: string) => {
      if (method === "listRuns") {
        listCalls += 1;
        if (listCalls === 1) {
          return new Promise((resolve) => {
            releaseRead = () => resolve({ runs: [], nextCursor: null });
          });
        }
        return Promise.resolve({ runs: [], nextCursor: null });
      }
      return Promise.resolve(null);
    });

    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      pendingQuestionAlertMinutes: 1,
      pendingQuestionPollBudgetMs: 40,
    });

    const started = Date.now();
    const first = await service.pollPendingQuestionsOnce();
    expect(first.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);

    // While the 1st read is still unsettled, a 2nd tick must skip instead of launching a concurrent read
    const second = await service.pollPendingQuestionsOnce();
    expect(second.skipped).toBe(true);
    expect(listCalls).toBe(1);

    // Once the 1st read settles, a subsequent tick can run again
    releaseRead();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const third = await service.pollPendingQuestionsOnce();
    expect(third.skipped).toBe(false);
    expect(third.timedOut).toBe(false);
    expect(listCalls).toBeGreaterThan(1);
  });

  it("exposes poll interval and budget settings alongside alert threshold in plugin settings", async () => {
    const { bb, harness } = createFakePluginHost();
    await plugin(bb);
    try {
      expect(harness.registrations.settingsDescriptors).toMatchObject({
        pendingQuestionAlertMinutes: { type: "number", default: 10 },
        pendingQuestionPollIntervalMs: { type: "number", default: 60_000 },
        pendingQuestionPollBudgetMs: { type: "number", default: 3_000 },
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("aborts read-only polling cleanly when the time budget is exceeded", async () => {
    const callPluginRpc = vi.fn(() => new Promise(() => {
      // Intentionally never resolves to simulate a slow Graph Studio RPC.
    }));

    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      pendingQuestionAlertMinutes: 1,
      pendingQuestionPollBudgetMs: 40,
    });

    const started = Date.now();
    const outcome = await service.pollPendingQuestionsOnce();
    const elapsed = Date.now() - started;
    expect(outcome.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
    expect((await service.attention_list({ status: "open" })).items).toHaveLength(0);
  });
  it("BBP-187: frees inFlight at the absolute ceiling, counts the expiry, and ignores a late settle of the stale read", async () => {
    const resolvers: Array<() => void> = [];
    let listCalls = 0;
    const callPluginRpc = vi.fn((_pluginId: string, method: string) => {
      if (method === "listRuns") {
        listCalls += 1;
        if (listCalls <= 2) {
          return new Promise((resolve) => { resolvers.push(() => resolve({ runs: [], nextCursor: null })); });
        }
        return Promise.resolve({ runs: [], nextCursor: null });
      }
      return Promise.resolve(null);
    });
    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      pendingQuestionAlertMinutes: 1,
      pendingQuestionPollBudgetMs: 20,
      pendingQuestionPollMaxInFlightMs: 60,
    });
    try {
      const first = await service.pollPendingQuestionsOnce();
      expect(first.timedOut).toBe(true);
      expect((await service.pollPendingQuestionsOnce()).skipped).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Ceiling elapsed: counter is visible and the next round starts a new (also hanging) read
      const overview = await service.get_overview(null) as { pendingQuestionPollTimeouts?: number };
      expect(overview.pendingQuestionPollTimeouts).toBe(1);
      const second = await service.pollPendingQuestionsOnce();
      expect(second.skipped).toBe(false);
      expect(second.timedOut).toBe(true);
      expect(listCalls).toBe(2);
      // Late settle of the OLD read must not release the newer round
      resolvers[0]();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await service.pollPendingQuestionsOnce()).skipped).toBe(true);
      // Newer read settles normally -> released
      resolvers[1]();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const after = await service.pollPendingQuestionsOnce();
      expect(after.skipped).toBe(false);
      expect(after.timedOut).toBe(false);
    } finally {
      service.stopPendingQuestionPoller();
    }
  });

  it("BBP-187: stopPendingQuestionPoller clears the pending ceiling timer", async () => {
    const callPluginRpc = vi.fn(() => new Promise(() => {}));
    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      pendingQuestionPollBudgetMs: 20,
      pendingQuestionPollMaxInFlightMs: 60,
    });
    await service.pollPendingQuestionsOnce();
    service.stopPendingQuestionPoller();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const overview = await service.get_overview(null) as { pendingQuestionPollTimeouts?: number };
    expect(overview.pendingQuestionPollTimeouts ?? 0).toBe(0);
  });

  it("BBP-187: stop during a hanging read releases the lock so a restarted poll runs a fresh read", async () => {
    for (const waitMs of [0, 120]) {
      let listCalls = 0;
      const callPluginRpc = vi.fn((_p: string, method: string) => {
        if (method === "listRuns") {
          listCalls += 1;
          if (listCalls === 1) return new Promise(() => {});
          return Promise.resolve({ runs: [], nextCursor: null });
        }
        return Promise.resolve(null);
      });
      const service = createHarnessService({
        store: createHarnessStore(createMemoryKv()),
        probe: { listPlugins: async () => [], callPluginRpc },
        pendingQuestionAlertMinutes: 1,
        pendingQuestionPollBudgetMs: 20,
        pendingQuestionPollMaxInFlightMs: 60,
      });
      try {
        expect((await service.pollPendingQuestionsOnce()).timedOut).toBe(true);
        service.stopPendingQuestionPoller();
        if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
        const next = await service.pollPendingQuestionsOnce();
        expect(next.skipped).toBe(false);
        expect(next.timedOut).toBe(false);
        expect(listCalls).toBeGreaterThanOrEqual(2);
        const overview = await service.get_overview(null) as { pendingQuestionPollTimeouts?: number };
        expect(overview.pendingQuestionPollTimeouts ?? 0).toBe(0);
      } finally {
        service.stopPendingQuestionPoller();
      }
    }
  });

  it("BBP-187: alerts exactly once when the question text only arrives on a later round, and not again after dismissal", async () => {
    const baseNow = Date.parse("2026-12-18T00:00:00.000Z");
    let questionKnown = false;
    const callPluginRpc = vi.fn(async (_pluginId: string, method: string, input: Record<string, unknown>) => {
      if (method === "listRuns" && input.status === "waiting-human") {
        return {
          runs: [{
            id: "run-late-q", graphId: "onda-limitada", status: "waiting-human", threadId: "t1",
            createdAt: baseNow - 30 * 60_000, updatedAt: baseNow - 20 * 60_000,
            pendingQuestion: questionKnown ? { nodeId: "human_decision", label: "h", question: "Which way?" } : null,
            nodeRuns: [],
          }],
          nextCursor: null,
        };
      }
      if (method === "listRuns") return { runs: [], nextCursor: null };
      return null;
    });
    const service = createHarnessService({
      store: createHarnessStore(createMemoryKv()),
      probe: { listPlugins: async () => [], callPluginRpc },
      now: () => baseNow,
      pendingQuestionAlertMinutes: 10,
      pendingQuestionPollBudgetMs: 2_000,
    });
    await service.pollPendingQuestionsOnce();
    expect((await service.attention_list({ status: "open" })).items).toHaveLength(0);
    questionKnown = true;
    await service.pollPendingQuestionsOnce();
    const open = await service.attention_list({ status: "open" });
    expect(open.items).toHaveLength(1);
    expect(open.items[0].detail).toContain("Which way?");
    await service.attention_resolve({ id: open.items[0].id, status: "dismissed" });
    await service.pollPendingQuestionsOnce();
    expect((await service.attention_list({ status: "open" })).items).toHaveLength(0);
  });
});
