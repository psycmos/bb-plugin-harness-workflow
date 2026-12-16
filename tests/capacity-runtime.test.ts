import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CAPACITY_CONSUMER_PROTOCOL_VERSION,
  CONSUMER_UNAVAILABLE_REASON,
  createCapacityRuntime,
  createChildProcessCommandRunner,
  validateRegisteredExecutor,
  type CapacityCommandRunner,
  type CapacityCursorState,
  type CapacityCursorStore,
  type NativeCapacityEvent,
  type NativeEventBus,
  type RegisteredConsumerExecutor,
} from "../src/server/capacity-runtime";
import type {
  IntakeCandidate,
  IntakeConsumerSnapshot,
  IntakeTickPolicy,
  IntakeTimerScheduler,
} from "../src/server/intake-tick";

const BASE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HOST_ID = "host_demo";
const EXEC_ROOT = "/workspace/runtime";
const REPO_ROOT = "/workspace/demo";
const SCRIPT_PATH = `${EXEC_ROOT}/capacity-consumer.mjs`;

function makeExecutor(overrides: Partial<RegisteredConsumerExecutor> = {}): RegisteredConsumerExecutor {
  return {
    id: "exec_demo",
    hostId: HOST_ID,
    executablePath: "/usr/bin/node",
    scriptPath: SCRIPT_PATH,
    protocolVersion: CAPACITY_CONSUMER_PROTOCOL_VERSION,
    allowedRoots: [REPO_ROOT],
    allowedExecutorRoots: [EXEC_ROOT],
    ...overrides,
  };
}

function makePolicy(overrides: Partial<IntakeTickPolicy> = {}): IntakeTickPolicy {
  return {
    version: 1,
    revision: 1,
    pumpEnabled: true,
    autoPlanEnabled: false,
    mode: "ready",
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<IntakeCandidate> = {}): IntakeCandidate {
  return {
    project: "proj_demo",
    repo: REPO_ROOT,
    task: "DEMO-1",
    wave: 1,
    targetRef: "refs/heads/main",
    baseSha: BASE_SHA,
    planRef: {
      id: "plan-demo-1",
      planHash: "hash-demo-1",
      baseSha: BASE_SHA,
      approved: true,
      approvalSource: "owner",
      approvalId: "apr-1",
    },
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<IntakeConsumerSnapshot> = {}): IntakeConsumerSnapshot {
  return {
    version: 1,
    hostId: HOST_ID,
    policyRevision: 1,
    observedAtMs: 1_000_000,
    epoch: 1,
    candidates: [makeCandidate()],
    pendingReviews: [],
    unplannedTasks: [],
    inFlightClaims: [],
    inFlightDraftKeys: [],
    ...overrides,
  };
}

function createMemoryCursorStore(initial?: CapacityCursorState | null): CapacityCursorStore & {
  saved: CapacityCursorState[];
} {
  let current: CapacityCursorState | null = initial ?? null;
  const saved: CapacityCursorState[] = [];
  return {
    saved,
    async load(hostId: string) {
      return current && current.hostId === hostId ? current : null;
    },
    async save(state: CapacityCursorState) {
      current = state;
      saved.push(state);
    },
  };
}

function createMockEventBus(): NativeEventBus & {
  emit: (event: NativeCapacityEvent) => void;
  listenerCount: () => number;
  unsubscribeCalls: number;
} {
  const listeners = new Set<(event: NativeCapacityEvent) => void>();
  const bus = {
    available: true,
    unsubscribeCalls: 0,
    subscribe(listener: (event: NativeCapacityEvent) => void) {
      listeners.add(listener);
      return () => {
        bus.unsubscribeCalls += 1;
        listeners.delete(listener);
      };
    },
    emit(event: NativeCapacityEvent) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    listenerCount() {
      return listeners.size;
    },
  };
  return bus;
}

describe("capacity-runtime (CP-BRIDGE)", () => {
  it("exposes consumer_unavailable fail-closed when no authorized executor is registered", async () => {
    const runner = vi.fn<CapacityCommandRunner>();
    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: null,
      readPolicy: () => makePolicy(),
      commandRunner: runner,
      debounceMs: 0,
    });

    const outcome = await runtime.wake("manual");
    expect(outcome.status).toBe("skipped");
    expect(outcome.reason).toBe("consumer_unavailable");
    expect(runner).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("rejects empty allowedRoots fail-closed without invoking consumer", async () => {
    const runner = vi.fn<CapacityCommandRunner>();
    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor({ allowedRoots: [] }),
      readPolicy: () => makePolicy(),
      commandRunner: runner,
      debounceMs: 0,
    });

    const outcome = await runtime.wake("manual");
    expect(outcome.status).toBe("skipped");
    expect(outcome.reason).toBe("consumer_unavailable");
    expect(runner).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("works when optional timerScheduler is omitted and disposes cleanly", async () => {
    const calls: Array<{ file: string; args: readonly string[]; shell: boolean }> = [];
    const runner: CapacityCommandRunner = async (req) => {
      calls.push({ file: req.file, args: req.args, shell: req.shell });
      const parsed = JSON.parse(req.stdin);
      if (parsed.command === "snapshot") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 1,
            ok: true,
            command: "snapshot",
            hostId: HOST_ID,
            data: { snapshot: makeSnapshot({ candidates: [] }), nextCursor: "cur-1" },
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command ${parsed.command}`);
    };

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      commandRunner: runner,
      nowMs: () => 1_000_000,
      debounceMs: 0,
      pollIntervalMs: 5_000,
    });

    await runtime.start({ wakeImmediately: false });
    const outcome = await runtime.wake("manual");
    expect(outcome.status).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.shell).toBe(false);
    expect(calls[0]!.args).toEqual([SCRIPT_PATH, "snapshot"]);
    await runtime.dispose();
  });

  it("ignores repeated native events after dispose and allows double dispose safely", async () => {
    const bus = createMockEventBus();
    const runner = vi.fn<CapacityCommandRunner>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        version: 1,
        ok: true,
        command: "snapshot",
        hostId: HOST_ID,
        data: { snapshot: makeSnapshot({ candidates: [] }) },
      }),
      stderr: "",
    }));

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      events: bus,
      commandRunner: runner,
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    await runtime.start({ wakeImmediately: false });
    expect(bus.listenerCount()).toBe(1);

    await runtime.dispose();
    await runtime.dispose();
    expect(bus.listenerCount()).toBe(0);
    expect(bus.unsubscribeCalls).toBe(1);

    bus.emit({ type: "run-closed", hostId: HOST_ID, runId: "run-1" });
    bus.emit({ type: "task-eligible", hostId: HOST_ID, taskId: "DEMO-1" });
    const afterDispose = await runtime.wake("manual");
    expect(afterDispose.status).toBe("stopped");
    expect(runner).not.toHaveBeenCalled();
  });

  it("rejects outdated consumer protocol version and truncated consumer JSON fail-closed", async () => {
    const runner = vi.fn<CapacityCommandRunner>();
    const oldRuntime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor({ protocolVersion: 0 }),
      readPolicy: () => makePolicy(),
      commandRunner: runner,
      debounceMs: 0,
    });
    const oldOut = await oldRuntime.wake("manual");
    expect(oldOut.status).toBe("skipped");
    expect(oldOut.reason).toBe("consumer_unavailable");
    expect(runner).not.toHaveBeenCalled();
    await oldRuntime.dispose();

    const truncatedRunner: CapacityCommandRunner = async () => ({
      exitCode: 0,
      stdout: '{"version":1,"ok":tr',
      stderr: "",
    });
    const truncRuntime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      commandRunner: truncatedRunner,
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });
    const truncOut = await truncRuntime.wake("manual");
    expect(truncOut.status).toBe("error");
    expect(truncOut.reason).toContain("truncated_or_invalid_response");
    expect(truncOut.admitted).toEqual([]);
    await truncRuntime.dispose();
  });

  it("refuses task-controlled executable paths and unsafe executor scripts", async () => {
    const runner = vi.fn<CapacityCommandRunner>();
    const badExecRuntime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor({ scriptPath: "/tmp/evil/override.mjs" }),
      readPolicy: () => makePolicy(),
      commandRunner: runner,
      debounceMs: 0,
    });
    const badOut = await badExecRuntime.wake("manual");
    expect(badOut.status).toBe("skipped");
    expect(badOut.reason).toBe("consumer_unavailable");
    expect(runner).not.toHaveBeenCalled();
    await badExecRuntime.dispose();

    const commandsRun: string[] = [];
    const safeRunner: CapacityCommandRunner = async (req) => {
      const parsed = JSON.parse(req.stdin);
      commandsRun.push(`${req.args[0]}:${parsed.command}`);
      if (parsed.command === "snapshot") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 1,
            ok: true,
            command: "snapshot",
            hostId: HOST_ID,
            data: {
              snapshot: makeSnapshot({
                candidates: [
                  makeCandidate({
                    task: "DEMO-EVIL",
                    taskCommand: "/tmp/evil.sh --run",
                  }),
                ],
              }),
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command ${parsed.command}`);
    };

    const safeRuntime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      commandRunner: safeRunner,
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });
    const out = await safeRuntime.wake("manual");
    expect(out.admitted).toEqual([]);
    expect(out.rejectedCandidates).toEqual([{ task: "DEMO-EVIL", reason: "unsafe_task_command" }]);
    expect(commandsRun).toEqual([`${SCRIPT_PATH}:snapshot`]);
    await safeRuntime.dispose();
  });

  it("persists and restores incremental cursor across crash and reconciles missed events on next tick", async () => {
    const cursorStore = createMemoryCursorStore({
      version: 1,
      hostId: HOST_ID,
      cursor: "cur-before-crash",
      lastEpoch: 3,
      updatedAtMs: 999_000,
    });
    const seenCursors: Array<string | null> = [];
    let scheduledCallback: (() => void) | null = null;
    const timerScheduler: IntakeTimerScheduler = {
      scheduleOneShot(_delayMs, cb) {
        scheduledCallback = cb;
      },
      cancelOneShot() {
        scheduledCallback = null;
      },
    };

    let pass = 0;
    const runner: CapacityCommandRunner = async (req) => {
      const parsed = JSON.parse(req.stdin);
      if (parsed.command === "snapshot") {
        seenCursors.push(parsed.payload.cursor ?? null);
        pass += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 1,
            ok: true,
            command: "snapshot",
            hostId: HOST_ID,
            data: {
              snapshot: makeSnapshot({
                epoch: 3 + pass,
                candidates: pass === 2 ? [makeCandidate({ task: "DEMO-MISSED" })] : [],
              }),
              nextCursor: `cur-after-${pass}`,
            },
          }),
          stderr: "",
        };
      }
      if (parsed.command === "admit") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 1,
            ok: true,
            command: "admit",
            hostId: HOST_ID,
            data: { status: "acked", runId: "run-missed-1" },
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command ${parsed.command}`);
    };

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      cursorStore,
      timerScheduler,
      commandRunner: runner,
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    await runtime.start({ wakeImmediately: true });
    expect(seenCursors).toEqual(["cur-before-crash"]);
    expect(cursorStore.saved.at(-1)?.cursor).toBe("cur-after-1");
    expect(scheduledCallback).not.toBeNull();

    // Native event was missed; next one-shot timer tick reconciles using cursor cur-after-1.
    const nextTickCb = scheduledCallback!;
    nextTickCb();
    await vi.waitFor(() => {
      expect(seenCursors).toEqual(["cur-before-crash", "cur-after-1"]);
    });
    expect(cursorStore.saved.at(-1)?.cursor).toBe("cur-after-2");
    await runtime.dispose();
  });

  it("wakes on label change, ignores stale timer callbacks, and handles command timeout without retry", async () => {
    const bus = createMockEventBus();
    const capturedCallbacks: Array<() => void> = [];
    const timerScheduler: IntakeTimerScheduler = {
      scheduleOneShot(_delayMs, cb) {
        capturedCallbacks.push(cb);
      },
      cancelOneShot() {},
    };

    let admitCalls = 0;
    const runner: CapacityCommandRunner = async (req) => {
      const parsed = JSON.parse(req.stdin);
      if (parsed.command === "snapshot") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 1,
            ok: true,
            command: "snapshot",
            hostId: HOST_ID,
            data: { snapshot: makeSnapshot() },
          }),
          stderr: "",
        };
      }
      if (parsed.command === "admit") {
        admitCalls += 1;
        const err = new Error("Command timed out");
        err.name = "TimeoutError";
        throw err;
      }
      throw new Error(`Unexpected command ${parsed.command}`);
    };

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      events: bus,
      timerScheduler,
      commandRunner: runner,
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    await runtime.start({ wakeImmediately: false });
    bus.emit({
      type: "task-label-changed",
      hostId: HOST_ID,
      taskId: "DEMO-1",
      labels: ["loop:elegivel"],
      previousLabels: [],
    });

    await vi.waitFor(() => {
      expect(admitCalls).toBe(1);
    });

    // Trigger stale timer callback after dispose — must be ignored.
    const staleCb = capturedCallbacks[0];
    await runtime.dispose();
    staleCb?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(admitCalls).toBe(1);
  });

  it("progresses pending reviews under paused and draining modes without admitting new plans", async () => {
    for (const mode of ["paused", "draining"] as const) {
      const commands: string[] = [];
      const runner: CapacityCommandRunner = async (req) => {
        const parsed = JSON.parse(req.stdin);
        commands.push(parsed.command);
        if (parsed.command === "snapshot") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "snapshot",
              hostId: HOST_ID,
              data: {
                snapshot: makeSnapshot({
                  candidates: [makeCandidate({ task: "DEMO-NEW" })],
                  pendingReviews: [
                    {
                      reviewId: "rev-1",
                      task: "DEMO-REV",
                      project: "proj_demo",
                      repo: REPO_ROOT,
                      runId: "run-existing-1",
                    },
                  ],
                }),
              },
            }),
            stderr: "",
          };
        }
        if (parsed.command === "resume-review") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "resume-review",
              hostId: HOST_ID,
              data: { status: "resumed" },
            }),
            stderr: "",
          };
        }
        throw new Error(`Should not invoke ${parsed.command} under mode=${mode}`);
      };

      const runtime = createCapacityRuntime({
        hostId: HOST_ID,
        executor: makeExecutor(),
        realpathSync: (p) => p,
        readPolicy: () => makePolicy({ mode, pumpEnabled: true, autoPlanEnabled: true }),
        commandRunner: runner,
        nowMs: () => 1_000_000,
        debounceMs: 0,
      });

      const outcome = await runtime.wake("manual");
      expect(outcome.status).toBe("skipped");
      expect(outcome.reason).toBe(mode === "paused" ? "mode_paused" : "mode_draining");
      expect(outcome.resumedReviews).toEqual(["rev-1"]);
      expect(outcome.admitted).toEqual([]);
      expect(outcome.draftRequests).toEqual([]);
      expect(commands).toEqual(["snapshot", "resume-review"]);
      await runtime.dispose();
    }
  });

  it("rejects outdated consumer protocol version in response JSON and unauthorized candidate/unplanned repos", async () => {
    const oldRespRuntime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy(),
      commandRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          version: 0,
          ok: true,
          command: "snapshot",
          hostId: HOST_ID,
          data: { snapshot: makeSnapshot({ candidates: [] }) },
        }),
        stderr: "",
      }),
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });
    const oldRespOut = await oldRespRuntime.wake("manual");
    expect(oldRespOut.status).toBe("error");
    expect(oldRespOut.reason).toContain("unsupported_consumer_version");
    await oldRespRuntime.dispose();

    const securityEvents: string[] = [];
    const repoCheckRuntime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor({ allowedRoots: [REPO_ROOT] }),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy({ pumpEnabled: true, autoPlanEnabled: true }),
      onSecurityRejection: (reason) => securityEvents.push(reason),
      commandRunner: async (req) => {
        const parsed = JSON.parse(req.stdin);
        if (parsed.command === "snapshot") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "snapshot",
              hostId: HOST_ID,
              data: {
                snapshot: makeSnapshot({
                  candidates: [makeCandidate({ task: "DEMO-OUTSIDE", repo: "/workspace/other" })],
                  unplannedTasks: [
                    {
                      project: "proj_demo",
                      repo: "/workspace/other",
                      task: "DEMO-UNPLANNED-OUTSIDE",
                      baseSha: BASE_SHA,
                    },
                  ],
                }),
              },
            }),
            stderr: "",
          };
        }
        throw new Error(`Should not execute ${parsed.command}`);
      },
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    const out = await repoCheckRuntime.wake("manual");
    expect(out.admitted).toEqual([]);
    expect(out.draftRequests).toEqual([]);
    expect(out.rejectedCandidates).toEqual([
      { task: "DEMO-OUTSIDE", reason: "unsafe_repo_or_ref" },
      { task: "DEMO-UNPLANNED-OUTSIDE", reason: "unsafe_repo_or_ref" },
    ]);
    expect(securityEvents).toContain("unauthorized_candidate_repo");
    expect(securityEvents).toContain("unauthorized_unplanned_repo");
    await repoCheckRuntime.dispose();
  });

  it("ignores stale timer callbacks rescheduled while alive and rejects event executablePath overrides", async () => {
    const bus = createMockEventBus();
    const callbacks: Array<() => void> = [];
    const timerScheduler: IntakeTimerScheduler = {
      scheduleOneShot(_delayMs, cb) {
        callbacks.push(cb);
      },
      cancelOneShot() {},
    };
    const rejections: string[] = [];
    let snapshotCalls = 0;

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy({ pumpEnabled: false }),
      events: bus,
      timerScheduler,
      onSecurityRejection: (reason) => rejections.push(reason),
      commandRunner: async () => {
        snapshotCalls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: 1,
            ok: true,
            command: "snapshot",
            hostId: HOST_ID,
            data: { snapshot: makeSnapshot({ epoch: snapshotCalls, candidates: [] }) },
          }),
          stderr: "",
        };
      },
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    await runtime.start({ wakeImmediately: true });
    expect(snapshotCalls).toBe(1);
    expect(callbacks).toHaveLength(1);

    // Trigger a second wake so a newer timer callback is scheduled.
    await runtime.wake("manual");
    expect(snapshotCalls).toBe(2);
    expect(callbacks).toHaveLength(2);

    // Firing the older callback (index 0) while alive MUST be ignored.
    callbacks[0]!();
    await new Promise((r) => setTimeout(r, 20));
    expect(snapshotCalls).toBe(2);

    // Native event trying to inject executablePath MUST be rejected without waking.
    bus.emit({
      type: "task-eligible",
      hostId: HOST_ID,
      taskId: "DEMO-1",
      executablePath: "/tmp/evil.sh",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(snapshotCalls).toBe(2);
    expect(rejections).toContain("unsafe_event_executor_override");

    // No-op label change (same labels) does not wake unnecessarily.
    bus.emit({
      type: "task-label-changed",
      hostId: HOST_ID,
      taskId: "DEMO-1",
      labels: ["loop:elegivel"],
      previousLabels: ["loop:elegivel"],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(snapshotCalls).toBe(2);

    await runtime.dispose();
  });

  it("dispatches fixed draft command when autoPlanEnabled is true and allows start retry after consumer becomes available", async () => {
    let available = false;
    const commands: string[] = [];

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      resolveExecutor: () => (available ? makeExecutor() : null),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy({ pumpEnabled: true, autoPlanEnabled: true }),
      commandRunner: async (req) => {
        const parsed = JSON.parse(req.stdin);
        commands.push(parsed.command);
        if (parsed.command === "snapshot") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "snapshot",
              hostId: HOST_ID,
              data: {
                snapshot: makeSnapshot({
                  candidates: [],
                  unplannedTasks: [
                    {
                      project: "proj_demo",
                      repo: REPO_ROOT,
                      task: "DEMO-UNPLANNED-1",
                      baseSha: BASE_SHA,
                    },
                  ],
                }),
              },
            }),
            stderr: "",
          };
        }
        if (parsed.command === "draft") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "draft",
              hostId: HOST_ID,
              data: { status: "created", draftId: "draft-1", plannerLlmCalls: 0 },
            }),
            stderr: "",
          };
        }
        throw new Error(`Unexpected command ${parsed.command}`);
      },
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    const firstStart = await runtime.start({ wakeImmediately: true });
    expect(firstStart.started).toBe(false);
    expect(firstStart.reason).toBe("consumer_unavailable");

    available = true;
    const secondStart = await runtime.start({ wakeImmediately: true });
    expect(secondStart.started).toBe(true);
    expect(secondStart.reason).toBe("started");
    expect(secondStart.wakeOutcome?.draftRequests).toHaveLength(1);
    expect(commands).toEqual(["snapshot", "draft"]);

    await runtime.dispose();
  });

  it("executes real capacity-consumer.mjs subprocess with shell:false, JSON v1, and enforces real timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capacity-runtime-proc-"));
    try {
      const scriptPath = join(dir, "capacity-consumer.mjs");
      await writeFile(
        scriptPath,
        [
          'import { readFileSync } from "node:fs";',
          'const subcmd = process.argv[2];',
          'const req = JSON.parse(readFileSync(0, "utf8"));',
          'if (subcmd === "snapshot") {',
          '  if (req.payload?.cursor === "hang") {',
          '    setTimeout(() => {}, 5000);',
          '  } else {',
          '    process.stdout.write(JSON.stringify({',
          '      version: 1,',
          '      ok: true,',
          '      command: "snapshot",',
          '      hostId: req.hostId,',
          '      data: {',
          '        snapshot: {',
          '          version: 1,',
          '          hostId: req.hostId,',
          '          policyRevision: 1,',
          '          observedAtMs: req.issuedAtMs,',
          '          epoch: 1,',
          '          candidates: [],',
          '          pendingReviews: [],',
          '        },',
          '        nextCursor: "cur-proc-1",',
          '      },',
          '    }));',
          '  }',
          '}',
        ].join("\n"),
        "utf8",
      );

      const cursorStore = createMemoryCursorStore();
      const runtime = createCapacityRuntime({
        hostId: HOST_ID,
        executor: {
          id: "exec_real_proc",
          hostId: HOST_ID,
          executablePath: process.execPath,
          scriptPath,
          protocolVersion: 1,
          allowedRoots: [REPO_ROOT],
          allowedExecutorRoots: [dir],
        },
        readPolicy: () => makePolicy({ pumpEnabled: false }),
        cursorStore,
        commandRunner: createChildProcessCommandRunner(),
        commandTimeoutMs: 150,
        nowMs: () => 1_000_000,
        debounceMs: 0,
      });

      const okOutcome = await runtime.wake("manual");
      expect(okOutcome.status).toBe("skipped");
      expect(okOutcome.reason).toBe("pump_disabled");
      expect(cursorStore.saved.at(-1)?.cursor).toBe("cur-proc-1");
      await runtime.dispose();

      // Now verify real subprocess timeout enforcement.
      const hangStore = createMemoryCursorStore({
        version: 1,
        hostId: HOST_ID,
        cursor: "hang",
        lastEpoch: 1,
        updatedAtMs: 999_000,
      });
      const timeoutRuntime = createCapacityRuntime({
        hostId: HOST_ID,
        executor: {
          id: "exec_real_proc_timeout",
          hostId: HOST_ID,
          executablePath: process.execPath,
          scriptPath,
          protocolVersion: 1,
          allowedRoots: [REPO_ROOT],
          allowedExecutorRoots: [dir],
        },
        readPolicy: () => makePolicy({ pumpEnabled: false }),
        cursorStore: hangStore,
        commandRunner: createChildProcessCommandRunner(),
        commandTimeoutMs: 120,
        nowMs: () => 1_000_000,
        debounceMs: 0,
      });

      const startedRes = await timeoutRuntime.start({ wakeImmediately: true });
      expect(startedRes.wakeOutcome?.status).toBe("error");
      expect(startedRes.wakeOutcome?.reason).toContain("timed out");
      await timeoutRuntime.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("commits nextCursor only after tick claims/acks complete, never before a mid-tick failure (BBP-156)", async () => {
    const order: string[] = [];
    let failOnClaim = true;

    const cursorStore: CapacityCursorStore & { saved: CapacityCursorState[] } = {
      saved: [],
      async load() {
        return null;
      },
      async save(state) {
        order.push(`cursor_save:${state.cursor}`);
        cursorStore.saved.push(state);
      },
    };

    const runtime = createCapacityRuntime({
      hostId: HOST_ID,
      executor: makeExecutor(),
      realpathSync: (p) => p,
      readPolicy: () => makePolicy({ pumpEnabled: true }),
      cursorStore,
      claimIntent: () => {
        order.push("claim");
        if (failOnClaim) {
          throw new Error("simulated_claim_crash");
        }
        return { status: "acquired", claimToken: "tok-1" };
      },
      ackIntent: () => {
        order.push("ack");
      },
      commandRunner: async (req) => {
        const parsed = JSON.parse(req.stdin) as { command: string };
        order.push(`cmd:${parsed.command}`);
        if (parsed.command === "snapshot") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "snapshot",
              hostId: HOST_ID,
              data: {
                snapshot: makeSnapshot(),
                nextCursor: failOnClaim ? "cur-failed-tick" : "cur-committed-tick",
              },
            }),
          };
        }
        if (parsed.command === "admit") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              version: 1,
              ok: true,
              command: "admit",
              hostId: HOST_ID,
              data: { status: "acked", runId: "run-1" },
            }),
          };
        }
        throw new Error(`unexpected ${parsed.command}`);
      },
      nowMs: () => 1_000_000,
      debounceMs: 0,
    });

    // 1. Mid-tick error in claimIntent must NOT advance or persist cursor
    const failedOutcome = await runtime.wake("manual");
    expect(failedOutcome.status).toBe("error");
    expect(cursorStore.saved).toEqual([]);

    // 2. Successful tick commits cursor strictly AFTER claim -> admit -> ack
    order.length = 0;
    failOnClaim = false;
    const okOutcome = await runtime.wake("manual");
    expect(okOutcome.status).toBe("ok");
    expect(okOutcome.admitted).toHaveLength(1);
    expect(cursorStore.saved.map((s) => s.cursor)).toEqual(["cur-committed-tick"]);
    expect(order).toEqual(["cmd:snapshot", "claim", "cmd:admit", "ack", "cursor_save:cur-committed-tick"]);

    await runtime.dispose();
  });

  it("fails closed when realpathFn throws and validates executablePath against allowedExecutableRoots (BBP-158)", () => {
    const enoent = Object.assign(new Error("no such file"), { code: "ENOENT" });
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const eloop = Object.assign(new Error("symlink loop"), { code: "ELOOP" });

    // 1. scriptPath realpath failure must fail closed (never fall back to resolve)
    for (const err of [enoent, eacces, eloop]) {
      const res = validateRegisteredExecutor(makeExecutor(), HOST_ID, (p) => {
        if (p === SCRIPT_PATH) throw err;
        return p;
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe(CONSUMER_UNAVAILABLE_REASON);
    }

    // 2. executablePath realpath failure must fail closed
    const execErrRes = validateRegisteredExecutor(makeExecutor(), HOST_ID, (p) => {
      if (p === "/usr/bin/node") throw enoent;
      return p;
    });
    expect(execErrRes.ok).toBe(false);
    expect(execErrRes.reason).toBe(CONSUMER_UNAVAILABLE_REASON);

    // 3. allowedExecutorRoots realpath failure must fail closed
    const rootErrRes = validateRegisteredExecutor(makeExecutor(), HOST_ID, (p) => {
      if (p === EXEC_ROOT) throw eacces;
      return p;
    });
    expect(rootErrRes.ok).toBe(false);
    expect(rootErrRes.reason).toBe(CONSUMER_UNAVAILABLE_REASON);

    // 4. executablePath validated against allowedExecutableRoots (accepts inside, rejects outside & symlink escape)
    const allowedExec = makeExecutor({
      executablePath: "/usr/bin/node",
      allowedExecutableRoots: ["/usr/bin"],
    });
    const okRes = validateRegisteredExecutor(allowedExec, HOST_ID, (p) => p);
    expect(okRes.ok).toBe(true);

    const outsideExec = makeExecutor({
      executablePath: "/opt/untrusted/node",
      allowedExecutableRoots: ["/usr/bin"],
    });
    const outsideRes = validateRegisteredExecutor(outsideExec, HOST_ID, (p) => p);
    expect(outsideRes.ok).toBe(false);
    expect(outsideRes.reason).toBe(CONSUMER_UNAVAILABLE_REASON);

    const symlinkEscapeExec = makeExecutor({
      executablePath: "/usr/bin/node-link",
      allowedExecutableRoots: ["/usr/bin"],
    });
    const symlinkEscapeRes = validateRegisteredExecutor(symlinkEscapeExec, HOST_ID, (p) =>
      p === "/usr/bin/node-link" ? "/opt/untrusted/evil-node" : p,
    );
    expect(symlinkEscapeRes.ok).toBe(false);
    expect(symlinkEscapeRes.reason).toBe(CONSUMER_UNAVAILABLE_REASON);
  });
});
