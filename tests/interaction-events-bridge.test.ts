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
});
