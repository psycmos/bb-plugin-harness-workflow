// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { CAPACITY_PRESETS } from "../src/engine/capacity-policy";
import { HostCapacityPanel } from "../src/ui/HostCapacityPanel";
import type {
  CapacityControlInput,
  CapacityStatusResponse,
  CapacityUpdateInput,
  HostCapacityAdapter,
} from "../src/ui/shared";

afterEach(cleanup);

function makeStatus(overrides: Partial<CapacityStatusResponse> = {}): CapacityStatusResponse {
  const base: CapacityStatusResponse = {
    version: 1,
    hostId: "host-alpha",
    revision: 7,
    policy: {
      version: 1,
      revision: 7,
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
      observedAtMs: Date.parse("2026-12-16T10:15:00Z"),
      cpu: { load1: 2.4, cores: 8, ratio: 0.3, quality: "ok" },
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
      ready: 3,
      running: 4,
      held: 2,
      complete: true,
      heldByReason: {
        ram_floor: 1,
        review_priority: 1,
      },
    },
    decision: {
      epoch: 12,
      grants: 4,
      held: 2,
      reason: "ram_floor",
      expiresAtMs: Date.parse("2026-12-16T10:16:00Z"),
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

function createAdapter(initial: CapacityStatusResponse | null = makeStatus()): {
  adapter: HostCapacityAdapter;
  statusMock: ReturnType<typeof vi.fn>;
  updateMock: ReturnType<typeof vi.fn>;
  controlMock: ReturnType<typeof vi.fn>;
  setCurrent: (next: CapacityStatusResponse | null) => void;
} {
  let current = initial;
  const statusMock = vi.fn(async () => current);
  const updateMock = vi.fn(async (input: CapacityUpdateInput) => {
    if (!current) throw new Error("unavailable");
    current = {
      ...current,
      revision: current.revision + 1,
      policy: {
        ...current.policy,
        ...input.patch,
        revision: current.revision + 1,
        ramFloor: { ...current.policy.ramFloor, ...input.patch.ramFloor },
        diskFloor: { ...current.policy.diskFloor, ...input.patch.diskFloor },
        hysteresis: { ...current.policy.hysteresis, ...input.patch.hysteresis },
      },
    };
    return current;
  });
  const controlMock = vi.fn(async (input: CapacityControlInput) => {
    if (!current) throw new Error("unavailable");
    const nextMode = input.action === "pause" ? "paused" : input.action === "drain" ? "draining" : "ready";
    current = {
      ...current,
      revision: current.revision + 1,
      policy: { ...current.policy, mode: nextMode, revision: current.revision + 1 },
      ...(input.action === "drain"
        ? {
            drain: {
              activeCount: current.queue.complete ? current.queue.running : null,
              targetCount: input.targetCount ?? 0,
              complete: current.queue.complete === true,
            },
          }
        : {}),
    };
    return current;
  });
  return {
    adapter: { status: statusMock, update: updateMock, control: controlMock },
    statusMock,
    updateMock,
    controlMock,
    setCurrent: (next) => { current = next; },
  };
}

describe("HostCapacityPanel", () => {
  it("renders unavailable state cleanly on empty response and disables controls", async () => {
    const { adapter } = createAdapter(null);
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");
    await waitFor(() => {
      expect(within(panel).getByRole("status").textContent).toMatch(/unavailable|no host/i);
    });
    expect(within(panel).queryByRole("button", { name: /^save$/i })).toBeNull();
  });

  it("displays host telemetry with quality badges, normalized load, pool caps by phase, and held queue reasons", async () => {
    const unknownSample = makeStatus({
      sample: {
        observedAtMs: Date.parse("2026-12-16T10:15:00Z"),
        cpu: { load1: 1.5, cores: 4, ratio: 0.375, quality: "ok" },
        ram: { available: null, total: null, quality: "unknown" },
        volumes: [{ id: "vol-data", free: 100 * 1024 ** 3, total: 200 * 1024 ** 3, quality: "ok" }],
        pids: { current: null, max: null, quality: "unsupported" },
        bb: { globalLimit: 22, hostLimit: 16, globalUsed: 5, hostUsed: 3, complete: true, quality: "ok" },
        pools: [
          { poolKey: "pool-a", usedPercent: 55, readyAccounts: 2, workerCap: 4, reviewCap: 2, continuationCap: 1, quality: "ok" },
        ],
        quality: "unknown",
      },
      queue: {
        ready: 2,
        running: 3,
        held: 2,
        complete: true,
        heldByReason: { capacity_unknown: 2 },
      },
    });
    const { adapter } = createAdapter(unknownSample);
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");
    await waitFor(() => expect(within(panel).getByText("host-alpha")).toBeTruthy());
    expect(within(panel).getByText(/r7/)).toBeTruthy();
    expect(within(panel).getAllByText(/unknown/i).length).toBeGreaterThan(0);
    expect(within(panel).getAllByText(/unsupported/i).length).toBeGreaterThan(0);
    expect(within(panel).getByText(/1\.50 \/ 4/)).toBeTruthy();
    expect(within(panel).getByText("vol-data")).toBeTruthy();
    expect(within(panel).getByText("pool-a")).toBeTruthy();
    const reasons = within(panel).getByTestId("held-reasons-list");
    expect(within(reasons).getByText("Waiting for a reliable capacity reading").title).toBe("capacity_unknown");
  });

  it("switches profiles via keyboard/click without altering switches or manual limits, and switches to custom on threshold edit", async () => {
    const { adapter, updateMock, statusMock } = createAdapter(makeStatus());
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");
    const ecoRadio = await within(panel).findByRole<HTMLInputElement>("radio", { name: /eco/i });
    const turboRadio = within(panel).getByRole<HTMLInputElement>("radio", { name: /turbo/i });
    const customRadio = within(panel).getByRole<HTMLInputElement>("radio", { name: /custom/i });
    const pumpSwitch = within(panel).getByRole<HTMLInputElement>("switch", { name: /continuous ingestion pump/i });
    const autoPlanSwitch = within(panel).getByRole<HTMLInputElement>("switch", { name: /auto-plan/i });

    expect(pumpSwitch.checked).toBe(false);
    expect(autoPlanSwitch.checked).toBe(false);

    // Select Eco preset
    ecoRadio.focus();
    expect(document.activeElement).toBe(ecoRadio);
    fireEvent.click(ecoRadio);
    expect(ecoRadio.checked).toBe(true);
    expect(within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /target load/i }).value).toBe("50");
    // Manual limits and switches remain untouched
    expect(within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /max workers/i }).value).toBe("16");
    expect(pumpSwitch.checked).toBe(false);
    expect(autoPlanSwitch.checked).toBe(false);

    // Select Turbo preset
    fireEvent.click(turboRadio);
    expect(within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /target load/i }).value).toBe("90");

    // Edit threshold manually -> profile becomes custom
    fireEvent.change(within(panel).getByRole("spinbutton", { name: /target load/i }), { target: { value: "82" } });
    expect(customRadio.checked).toBe(true);

    // Toggle pump switch and save; verify mandatory re-read
    fireEvent.click(pumpSwitch);
    expect(pumpSwitch.checked).toBe(true);
    const saveBtn = within(panel).getByRole<HTMLButtonElement>("button", { name: /^save$/i });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({
      hostId: "host-alpha",
      expectedRevision: 7,
      patch: expect.objectContaining({ profile: "custom", targetPct: 82, pumpEnabled: true }),
    }));
    // Mandatory re-read after update
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(2));
  });

  it("validates invalid values, blocks save during write, and reports revision_conflict visibly", async () => {
    const { adapter, updateMock } = createAdapter(makeStatus());
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");
    const maxWorkersInput = await within(panel).findByRole<HTMLInputElement>("spinbutton", { name: /max workers/i });
    const saveBtn = within(panel).getByRole<HTMLButtonElement>("button", { name: /^save$/i });

    // Invalid value (> 24)
    fireEvent.change(maxWorkersInput, { target: { value: "40" } });
    expect(maxWorkersInput.getAttribute("aria-invalid")).toBe("true");
    expect(saveBtn.disabled).toBe(true);
    expect(within(panel).getByRole("alert")).toBeTruthy();

    // Valid value, hold promise to verify button stays disabled during write
    fireEvent.change(maxWorkersInput, { target: { value: "12" } });
    expect(saveBtn.disabled).toBe(false);

    let rejectWrite!: (err: Error) => void;
    updateMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject; }));
    fireEvent.click(saveBtn);
    expect(saveBtn.disabled).toBe(true);

    const conflictErr = Object.assign(new Error("revision_conflict"), { code: "revision_conflict" });
    rejectWrite(conflictErr);

    const alert = await within(panel).findByRole("alert");
    expect(alert.textContent).toMatch(/revision conflict/i);
  });

  it("supports Pause, Resume, and Drain to 0/N distinguishing confirmed zero from unknown", async () => {
    const confirmedZero = makeStatus({
      policy: { ...makeStatus().policy, mode: "draining" },
      queue: { ready: 0, running: 0, held: 0, complete: true },
      drain: { activeCount: 0, targetCount: 0, complete: true },
    });
    const { adapter, controlMock, statusMock, setCurrent } = createAdapter(makeStatus());
    const view = render(<HostCapacityPanel adapter={adapter} locale="pt" />);
    const panel = await view.findByTestId("host-capacity-panel");

    // Pause in PT
    const pauseBtn = await within(panel).findByRole("button", { name: /pausar ingestão/i });
    fireEvent.click(pauseBtn);
    await waitFor(() => expect(controlMock).toHaveBeenCalledWith({
      hostId: "host-alpha",
      expectedRevision: 7,
      action: "pause",
    }));
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(2));

    // Resume in PT
    const resumeBtn = within(panel).getByRole("button", { name: /retomar/i });
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(controlMock).toHaveBeenCalledWith({
      hostId: "host-alpha",
      expectedRevision: 8,
      action: "resume",
    }));

    // Drain to 0 -> confirmed zero
    controlMock.mockImplementationOnce(async () => {
      setCurrent(confirmedZero);
      return confirmedZero;
    });
    const drainBtn = within(panel).getByRole("button", { name: /drenar/i });
    fireEvent.click(drainBtn);
    await waitFor(() => {
      expect(within(panel).getByTestId("drain-progress").textContent).toMatch(/zero confirmado/i);
    });

    // Unknown active count when inventory is incomplete
    setCurrent(makeStatus({
      policy: { ...makeStatus().policy, mode: "draining" },
      queue: { ready: 0, running: 0, held: 0, complete: false },
      drain: { activeCount: null, targetCount: 0, complete: false },
    }));
    fireEvent.click(within(panel).getByRole("button", { name: /recarregar/i }));
    await waitFor(() => {
      expect(within(panel).getByTestId("drain-progress").textContent).toMatch(/desconhecid/i);
    });

    // Drain to N=2 with active=3 shows in-progress count
    const drainTargetInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /alvo de drenagem/i });
    fireEvent.change(drainTargetInput, { target: { value: "2" } });
    controlMock.mockImplementationOnce(async (input) => {
      const next = makeStatus({
        revision: 9,
        policy: { ...makeStatus().policy, mode: "draining", revision: 9 },
        queue: { ready: 0, running: 3, held: 1, complete: true, heldByReason: { draining: 1 } },
        drain: { activeCount: 3, targetCount: input.targetCount ?? 0, complete: true },
      });
      setCurrent(next);
      return next;
    });
    fireEvent.click(within(panel).getByRole("button", { name: /drenar/i }));
    await waitFor(() => {
      expect(within(panel).getByTestId("drain-progress").textContent).toMatch(/3\/2/);
    });
  });

  it("rejects impossible hysteresis recovery margin and disables Save", async () => {
    const { adapter } = createAdapter(makeStatus());
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");
    const ramFloorInput = await within(panel).findByRole<HTMLInputElement>("spinbutton", { name: /ram free floor \(%\)/i });
    const gapInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /hysteresis gap/i });
    const saveBtn = within(panel).getByRole<HTMLButtonElement>("button", { name: /^save$/i });

    fireEvent.change(ramFloorInput, { target: { value: "90" } });
    fireEvent.change(gapInput, { target: { value: "15" } });
    expect(gapInput.getAttribute("aria-invalid")).toBe("true");
    expect(saveBtn.disabled).toBe(true);
    expect(within(panel).getByRole("alert").textContent).toMatch(/no recovery margin/i);
  });

  it("shows unknown drain state without synthesizing targetCount from local input when server omits status.drain", async () => {
    const drainingWithoutServerDrain = makeStatus({
      policy: { ...makeStatus().policy, mode: "draining" },
      queue: { ready: 0, running: 0, held: 0, complete: true },
      drain: undefined,
    });
    const { adapter, setCurrent } = createAdapter(drainingWithoutServerDrain);
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");
    await waitFor(() => expect(within(panel).getByTestId("drain-progress")).toBeTruthy());

    // Change local drain target input to 5: must NOT appear as confirmed server target
    const drainTargetInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /drain target/i });
    fireEvent.change(drainTargetInput, { target: { value: "5" } });

    const progress = within(panel).getByTestId("drain-progress");
    expect(progress.textContent).toMatch(/unknown/i);
    expect(progress.textContent).not.toMatch(/0\/5|confirmed zero/i);

    // Even with running=3 and complete=true in queue, missing status.drain must stay unknown
    setCurrent(makeStatus({
      policy: { ...makeStatus().policy, mode: "draining" },
      queue: { ready: 0, running: 3, held: 0, complete: true },
      drain: undefined,
    }));
    fireEvent.click(within(panel).getByRole("button", { name: /reload/i }));
    await waitFor(() => {
      const updated = within(panel).getByTestId("drain-progress");
      expect(updated.textContent).toMatch(/unknown/i);
      expect(updated.textContent).not.toMatch(/3\/5/);
    });
  });

  it("derives preset thresholds including GiB floors directly from engine CAPACITY_PRESETS", async () => {
    const { adapter, updateMock } = createAdapter(makeStatus({
      policy: {
        ...makeStatus().policy,
        profile: "custom",
        targetPct: 68,
        ramFloor: { pct: 32, gib: 8 },
        diskFloor: { pct: 18, gib: 15 },
        pidMaxPct: 68,
      },
    }));
    const view = render(<HostCapacityPanel adapter={adapter} locale="en" />);
    const panel = await view.findByTestId("host-capacity-panel");

    const ecoRadio = await within(panel).findByRole<HTMLInputElement>("radio", { name: /eco/i });
    const balancedRadio = within(panel).getByRole<HTMLInputElement>("radio", { name: /balanced/i });
    const turboRadio = within(panel).getByRole<HTMLInputElement>("radio", { name: /turbo/i });

    const targetInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /target load/i });
    const ramPctInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /ram free floor \(%\)/i });
    const ramGibInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /ram free floor \(gib\)/i });
    const diskPctInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /disk free floor \(%\)/i });
    const diskGibInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /disk free floor \(gib\)/i });
    const pidInput = within(panel).getByRole<HTMLInputElement>("spinbutton", { name: /pid ceiling/i });

    for (const [radio, presetKey] of [
      [ecoRadio, "eco"],
      [balancedRadio, "balanced"],
      [turboRadio, "turbo"],
    ] as const) {
      fireEvent.click(radio);
      const expected = CAPACITY_PRESETS[presetKey];
      expect(targetInput.value).toBe(String(expected.targetPct));
      expect(ramPctInput.value).toBe(String(expected.ramFloor.pct));
      expect(ramGibInput.value).toBe(String(expected.ramFloor.gib));
      expect(diskPctInput.value).toBe(String(expected.diskFloor.pct));
      expect(diskGibInput.value).toBe(String(expected.diskFloor.gib));
      expect(pidInput.value).toBe(String(expected.pidMaxPct));
    }

    fireEvent.click(within(panel).getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({
      patch: expect.objectContaining({
        profile: "turbo",
        targetPct: CAPACITY_PRESETS.turbo.targetPct,
        ramFloor: { ...CAPACITY_PRESETS.turbo.ramFloor },
        diskFloor: { ...CAPACITY_PRESETS.turbo.diskFloor },
        pidMaxPct: CAPACITY_PRESETS.turbo.pidMaxPct,
      }),
    }));
  });
});
