import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readCapacitySample,
  type CapacitySample,
  type CapacitySensorsDeps,
  type ReadCapacitySampleInput,
} from "../src/server/capacity-sensors";

const FIXED_NOW = 1_700_000_000_000;

function makeBaseDeps(overrides: Partial<CapacitySensorsDeps> = {}): CapacitySensorsDeps {
  const files: Record<string, string> = {
    "/proc/self/mountinfo":
      "29 22 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw\n",
    "/proc/self/cgroup": "0::/workloads/runner-a\n",
    "/proc/meminfo": "MemTotal:       33554432 kB\nMemAvailable:   16777216 kB\n",
    "/sys/fs/cgroup/workloads/runner-a/cpu.max": "400000 100000\n",
    "/sys/fs/cgroup/workloads/runner-a/memory.max": String(16 * 1024 ** 3) + "\n",
    "/sys/fs/cgroup/workloads/runner-a/memory.current": String(4 * 1024 ** 3) + "\n",
    "/sys/fs/cgroup/workloads/runner-a/pids.current": "25\n",
    "/sys/fs/cgroup/workloads/runner-a/pids.max": "512\n",
    "/sys/fs/cgroup/workloads/cpu.max": "max 100000\n",
    "/sys/fs/cgroup/workloads/memory.max": "max\n",
    "/sys/fs/cgroup/workloads/pids.max": "max\n",
    "/sys/fs/cgroup/cpu.max": "max 100000\n",
    "/sys/fs/cgroup/memory.max": "max\n",
    "/sys/fs/cgroup/pids.max": "max\n",
  };

  return {
    localHostId: "host-alpha",
    platform: "linux",
    os: {
      loadavg: () => [2.0, 1.5, 1.0],
      cpus: () => Array.from({ length: 8 }, () => ({})),
      availableParallelism: () => 8,
      freemem: () => 12 * 1024 ** 3,
      totalmem: () => 32 * 1024 ** 3,
    },
    fs: {
      readFileSync: (filePath: string) => {
        if (filePath in files) return files[filePath];
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      realpathSync: (p: string) => p,
      lstatSync: () => ({ isSymbolicLink: () => false }),
      statSync: () => ({ dev: 2049n }),
      statfsSync: () => ({
        bavail: 10_000_000n,
        blocks: 20_000_000n,
        bsize: 4096n,
        type: 0xef53n,
      }),
    },
    readConcurrencyLimitStatus: async () => ({
      globalLimit: 22,
      hosts: [{ id: "host-alpha", effectiveLimit: 16, status: "connected" }],
      observedAtMs: FIXED_NOW,
    }),
    listThreadsPage: async () => ({
      threads: [],
      nextCursor: null,
    }),
    readActiveClaims: async () => [],
    readPools: async () => ({
      status: "ok",
      observedAtMs: FIXED_NOW,
      pools: [
        {
          poolKey: "pool-alpha",
          state: "green",
          usedPercent: 25,
          readyCount: 2,
          exhausted: false,
        },
      ],
    }),
    ...overrides,
  };
}

function makeBaseInput(overrides: Partial<ReadCapacitySampleInput> = {}): ReadCapacitySampleInput {
  return {
    hostId: "host-alpha",
    roots: [{ path: "/srv/work/repo-a", allowedBase: "/srv/work" }],
    now: () => FIXED_NOW,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("readCapacitySample — RED scenarios & core invariants", () => {
  it("reports global 22 and host 30 and blocks without inventing 0 used when BB inventory fails", async () => {
    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        readConcurrencyLimitStatus: async () => ({
          globalLimit: 22,
          hosts: [{ id: "host-alpha", effectiveLimit: 30, status: "connected" }],
          observedAtMs: FIXED_NOW,
        }),
        listThreadsPage: async () => {
          throw new Error("bb inventory unavailable");
        },
      }),
    );

    expect(sample.bb).toEqual({
      globalLimit: 22,
      hostLimit: 30,
      globalUsed: null,
      hostUsed: null,
    });
    expect(sample.quality.bb).toBe("unknown");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("bb_inventory_unknown");
  });

  it("caps CPU cores and RAM bytes to container cgroup v2 limits when container is smaller than host OS", async () => {
    const cgroupFiles: Record<string, string> = {
      "/proc/self/mountinfo":
        "29 22 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw\n",
      "/proc/self/cgroup": "0::/containers/worker-1\n",
      "/proc/meminfo": "MemTotal:       67108864 kB\nMemAvailable:   41943040 kB\n",
      "/sys/fs/cgroup/containers/worker-1/cpu.max": "200000 100000\n",
      "/sys/fs/cgroup/containers/worker-1/memory.max": String(8 * 1024 ** 3) + "\n",
      "/sys/fs/cgroup/containers/worker-1/memory.current": String(6 * 1024 ** 3) + "\n",
      "/sys/fs/cgroup/containers/worker-1/pids.current": "40\n",
      "/sys/fs/cgroup/containers/worker-1/pids.max": "200\n",
    };

    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        os: {
          loadavg: () => [1.5, 1.0, 0.5],
          cpus: () => Array.from({ length: 16 }, () => ({})),
          availableParallelism: () => 16,
          freemem: () => 30 * 1024 ** 3,
          totalmem: () => 64 * 1024 ** 3,
        },
        fs: {
          readFileSync: (filePath: string) => {
            if (filePath in cgroupFiles) return cgroupFiles[filePath];
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 1_000_000n, blocks: 2_000_000n, bsize: 4096n }),
        },
      }),
    );

    expect(sample.cpu).toEqual({ load1: 1.5, cores: 2, ratio: 0.75 });
    expect(sample.ram).toEqual({
      available: 2 * 1024 ** 3,
      total: 8 * 1024 ** 3,
    });
    expect(sample.pids).toEqual({ current: 40, max: 200 });
    expect(sample.quality.overall).toBe("ok");
    expect(sample.blocked).toBe(false);
  });

  it("deduplicates two repos on the same volume, uses BigInt bavail * bsize, and omits raw paths", async () => {
    const statfsSpy = vi.fn(() => ({
      // Large values that require BigInt multiplication to stay exact
      bavail: 500_000_000n,
      blocks: 1_000_000_000n,
      bsize: 4096n,
    }));

    const sample = await readCapacitySample(
      makeBaseInput({
        roots: [
          { path: "/srv/work/repo-a", allowedBase: "/srv/work" },
          { path: "/srv/work/repo-b", allowedBase: "/srv/work" },
          { path: "/srv/fast-disk/worktree-1", allowedBase: "/srv/fast-disk" },
        ],
      }),
      makeBaseDeps({
        fs: {
          readFileSync: makeBaseDeps().fs!.readFileSync,
          realpathSync: (p: string) => p,
          statSync: (p: string) => ({ dev: p.startsWith("/srv/fast-disk") ? 2050n : 2049n }),
          statfsSync: statfsSpy,
        },
      }),
    );

    expect(sample.volumes).toHaveLength(2);
    expect(statfsSpy).toHaveBeenCalledTimes(2);
    expect(sample.volumes[0].free).toBe(Number(500_000_000n * 4096n));
    expect(sample.volumes[0].total).toBe(Number(1_000_000_000n * 4096n));
    expect(sample.volumes[0].id).toMatch(/^vol_[a-f0-9]{12}$/);
    expect(sample.volumes[1].id).toMatch(/^vol_[a-f0-9]{12}$/);
    expect(sample.volumes[0].id).not.toBe(sample.volumes[1].id);
    expect(JSON.stringify(sample)).not.toContain("/srv/work");
    expect(JSON.stringify(sample)).not.toContain("/srv/fast-disk");
  });

  it("blocks with host_mismatch when reading from the wrong host without remote RPC", async () => {
    const sample = await readCapacitySample(
      makeBaseInput({ hostId: "host-beta" }),
      makeBaseDeps({ localHostId: "host-alpha" }),
    );

    expect(sample.hostId).toBe("host-beta");
    expect(sample.quality.host).toBe("unknown");
    expect(sample.quality.overall).toBe("blocked");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("host_mismatch");
  });
});

describe("readCapacitySample — Linux nested cgroups, max unlimited, PIDs, macOS & permissions", () => {
  it("applies the tightest limiting parent across nested Linux cgroup v2 hierarchy", async () => {
    const nestedFiles: Record<string, string> = {
      "/proc/self/mountinfo":
        "29 22 0:26 / /sys/fs/cgroup rw,relatime - cgroup2 cgroup2 rw\n",
      "/proc/self/cgroup": "0::/org/team/worker-sub\n",
      "/proc/meminfo": "MemTotal:       67108864 kB\nMemAvailable:   50000000 kB\n",
      // Leaf has generous limits
      "/sys/fs/cgroup/org/team/worker-sub/cpu.max": "800000 100000\n",
      "/sys/fs/cgroup/org/team/worker-sub/memory.max": String(32 * 1024 ** 3) + "\n",
      "/sys/fs/cgroup/org/team/worker-sub/memory.current": String(2 * 1024 ** 3) + "\n",
      "/sys/fs/cgroup/org/team/worker-sub/pids.current": "10\n",
      "/sys/fs/cgroup/org/team/worker-sub/pids.max": "max\n",
      // Parent /org/team imposes tighter CPU, RAM, and PIDs caps
      "/sys/fs/cgroup/org/team/cpu.max": "300000 100000\n",
      "/sys/fs/cgroup/org/team/memory.max": String(10 * 1024 ** 3) + "\n",
      "/sys/fs/cgroup/org/team/memory.current": String(9 * 1024 ** 3) + "\n",
      "/sys/fs/cgroup/org/team/pids.current": "95\n",
      "/sys/fs/cgroup/org/team/pids.max": "100\n",
      // Grandparent /org is unlimited
      "/sys/fs/cgroup/org/cpu.max": "max 100000\n",
      "/sys/fs/cgroup/org/memory.max": "max\n",
      "/sys/fs/cgroup/org/pids.max": "max\n",
    };

    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        os: {
          loadavg: () => [3.0, 2.0, 1.0],
          cpus: () => Array.from({ length: 16 }, () => ({})),
          availableParallelism: () => 12,
          freemem: () => 40 * 1024 ** 3,
          totalmem: () => 64 * 1024 ** 3,
        },
        fs: {
          readFileSync: (filePath: string) => {
            if (filePath in nestedFiles) return nestedFiles[filePath];
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 100_000n, blocks: 200_000n, bsize: 4096n }),
        },
      }),
    );

    expect(sample.cpu).toEqual({ load1: 3.0, cores: 3, ratio: 1.0 });
    expect(sample.ram).toEqual({
      available: 1 * 1024 ** 3,
      total: 10 * 1024 ** 3,
    });
    expect(sample.pids).toEqual({ current: 95, max: 100 });
    expect(sample.quality.cgroup).toBe("ok");
    expect(sample.blocked).toBe(false);
  });

  it("handles unlimited 'max' in cgroup v2 and respects availableParallelism < cpus.length", async () => {
    const unlimitedFiles: Record<string, string> = {
      "/proc/self/mountinfo":
        "29 22 0:26 / /sys/fs/cgroup rw,relatime - cgroup2 cgroup2 rw\n",
      "/proc/self/cgroup": "0::/unlimited\n",
      "/proc/meminfo": "MemTotal:       16777216 kB\nMemAvailable:   10485760 kB\n",
      "/sys/fs/cgroup/unlimited/cpu.max": "max 100000\n",
      "/sys/fs/cgroup/unlimited/memory.max": "max\n",
      "/sys/fs/cgroup/unlimited/pids.current": "18\n",
      "/sys/fs/cgroup/unlimited/pids.max": "max\n",
    };

    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        os: {
          loadavg: () => [2.0, 1.0, 0.5],
          cpus: () => Array.from({ length: 8 }, () => ({})),
          availableParallelism: () => 4,
          freemem: () => 4 * 1024 ** 3,
          totalmem: () => 16 * 1024 ** 3,
        },
        fs: {
          readFileSync: (filePath: string) => {
            if (filePath in unlimitedFiles) return unlimitedFiles[filePath];
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 100_000n, blocks: 200_000n, bsize: 4096n }),
        },
      }),
    );

    expect(sample.cpu).toEqual({ load1: 2.0, cores: 4, ratio: 0.5 });
    expect(sample.ram).toEqual({
      available: 10_485_760 * 1024,
      total: 16_777_216 * 1024,
    });
    expect(sample.pids).toEqual({ current: 18, max: null });
    expect(sample.quality.pids).toBe("ok");
    expect(sample.blocked).toBe(false);
  });

  it("reports exhausted PIDs accurately without throwing or faking availability", async () => {
    const exhaustedFiles: Record<string, string> = {
      "/proc/self/mountinfo":
        "29 22 0:26 / /sys/fs/cgroup rw,relatime - cgroup2 cgroup2 rw\n",
      "/proc/self/cgroup": "0::/tight\n",
      "/proc/meminfo": "MemTotal:       16777216 kB\nMemAvailable:   8388608 kB\n",
      "/sys/fs/cgroup/tight/pids.current": "256\n",
      "/sys/fs/cgroup/tight/pids.max": "256\n",
    };

    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        fs: {
          readFileSync: (filePath: string) => {
            if (filePath in exhaustedFiles) return exhaustedFiles[filePath];
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 100_000n, blocks: 200_000n, bsize: 4096n }),
        },
      }),
    );

    expect(sample.pids).toEqual({ current: 256, max: 256 });
    expect(sample.quality.pids).toBe("ok");
    expect(sample.blocked).toBe(false);
  });

  it("marks cgroup and pids as unsupported on macOS without /proc and falls back to freemem without blocking", async () => {
    const readFileSpy = vi.fn(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        platform: "darwin",
        os: {
          loadavg: () => [4.0, 3.0, 2.0],
          cpus: () => Array.from({ length: 10 }, () => ({})),
          availableParallelism: () => 10,
          freemem: () => 6 * 1024 ** 3,
          totalmem: () => 24 * 1024 ** 3,
        },
        fs: {
          readFileSync: readFileSpy,
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 16777220n }),
          statfsSync: () => ({ bavail: 500_000n, blocks: 1_000_000n, bsize: 4096n }),
        },
      }),
    );

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(sample.quality.cgroup).toBe("unsupported");
    expect(sample.quality.pids).toBe("unsupported");
    expect(sample.quality.ram).toBe("ok");
    expect(sample.quality.overall).toBe("degraded");
    expect(sample.ram).toEqual({
      available: 6 * 1024 ** 3,
      total: 24 * 1024 ** 3,
    });
    expect(sample.pids).toEqual({ current: null, max: null });
    expect(sample.blocked).toBe(false);
  });

  it("blocks on EACCES when reading cgroup, meminfo, or statfs", async () => {
    const eacces = () => Object.assign(new Error("Permission denied"), { code: "EACCES" });

    const sampleCgroupDenied = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        fs: {
          readFileSync: (filePath: string) => {
            if (filePath === "/proc/self/mountinfo") throw eacces();
            if (filePath === "/proc/meminfo") {
              return "MemTotal:       16777216 kB\nMemAvailable:   8388608 kB\n";
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 100_000n, blocks: 200_000n, bsize: 4096n }),
        },
      }),
    );
    expect(sampleCgroupDenied.quality.cgroup).toBe("unknown");
    expect(sampleCgroupDenied.blocked).toBe(true);
    expect(sampleCgroupDenied.blockingReasons).toContain("eacces");

    const sampleStatfsDenied = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        fs: {
          readFileSync: makeBaseDeps().fs!.readFileSync,
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => {
            throw eacces();
          },
        },
      }),
    );
    expect(sampleStatfsDenied.quality.volumes).toBe("unknown");
    expect(sampleStatfsDenied.blocked).toBe(true);
    expect(sampleStatfsDenied.blockingReasons).toContain("eacces");
  });
});

describe("readCapacitySample — volumes, symlinks, BB pagination/claims, pools, timeout & RPC", () => {
  it("reports disk out of space (bavail=0n) with free=0 and ok volume quality", async () => {
    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        fs: {
          readFileSync: makeBaseDeps().fs!.readFileSync,
          realpathSync: (p: string) => p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: () => ({ bavail: 0n, blocks: 10_000_000n, bsize: 4096n }),
        },
      }),
    );

    expect(sample.quality.volumes).toBe("ok");
    expect(sample.volumes).toHaveLength(1);
    expect(sample.volumes[0].free).toBe(0);
    expect(sample.volumes[0].total).toBe(10_000_000 * 4096);
    expect(sample.blocked).toBe(false);
  });

  it("blocks when a root symlink resolves outside the authorized project base and never leaks the path", async () => {
    const statfsSpy = vi.fn(() => ({ bavail: 100_000n, blocks: 200_000n, bsize: 4096n }));

    const sample = await readCapacitySample(
      makeBaseInput({
        roots: [{ path: "/srv/work/repo-escape", allowedBase: "/srv/work" }],
      }),
      makeBaseDeps({
        fs: {
          readFileSync: makeBaseDeps().fs!.readFileSync,
          realpathSync: (p: string) =>
            p === "/srv/work/repo-escape" ? "/etc/private-target" : p,
          statSync: () => ({ dev: 2049n }),
          statfsSync: statfsSpy,
        },
      }),
    );

    expect(statfsSpy).not.toHaveBeenCalled();
    expect(sample.quality.volumes).toBe("unknown");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("root_symlink_outside_project");
    expect(JSON.stringify(sample)).not.toContain("/etc/private-target");
    expect(JSON.stringify(sample)).not.toContain("/srv/work/repo-escape");
  });

  it("paginates global BB inventory including external work and deduplicates active threads and claims", async () => {
    const pages: Record<string, { threads: Array<{ id: string; hostId: string; status: string; external?: boolean }>; nextCursor: string | null }> = {
      __first__: {
        threads: [
          { id: "thread-1", hostId: "host-alpha", status: "running" },
          { id: "thread-2", hostId: "host-alpha", status: "running", external: true },
          { id: "thread-idle", hostId: "host-alpha", status: "idle" },
        ],
        nextCursor: "page-2",
      },
      "page-2": {
        threads: [
          // Duplicate across pages due to pagination shift
          { id: "thread-2", hostId: "host-alpha", status: "running", external: true },
          // External work on another host
          { id: "thread-3", hostId: "host-beta", status: "queued", external: true },
          { id: "thread-done", hostId: "host-beta", status: "done" },
        ],
        nextCursor: null,
      },
    };

    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        listThreadsPage: async ({ cursor }) => pages[cursor ?? "__first__"],
        readActiveClaims: async () => [
          // Already present in active threads -> must be deduplicated
          { claimId: "claim-1", threadId: "thread-1", hostId: "host-alpha", status: "active" },
          // In-flight launch not yet in thread list -> adds 1 to both global and host
          { claimId: "claim-2", threadId: null, hostId: "host-alpha", status: "pending" },
          // Terminal claim -> must be ignored
          { claimId: "claim-3", threadId: null, hostId: "host-alpha", status: "released" },
          // In-flight claim on another host -> adds 1 to global only
          { claimId: "claim-4", threadId: null, hostId: "host-beta", status: "active" },
        ],
      }),
    );

    // Active global keys: thread-1, thread-2, thread-3, claim-2, claim-4 = 5
    // Active host-alpha keys: thread-1, thread-2, claim-2 = 3
    expect(sample.bb).toEqual({
      globalLimit: 22,
      hostLimit: 16,
      globalUsed: 5,
      hostUsed: 3,
    });
    expect(sample.quality.bb).toBe("ok");
    expect(sample.blocked).toBe(false);
  });

  it("blocks when BB thread pagination is incomplete (exceeds maxThreadPages)", async () => {
    const sample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        maxThreadPages: 2,
        listThreadsPage: async ({ cursor }) => ({
          threads: [{ id: `thread-${cursor ?? "0"}`, hostId: "host-alpha", status: "running" }],
          nextCursor: cursor === null ? "p2" : "p3",
          hasMore: true,
        }),
      }),
    );

    expect(sample.bb.globalUsed).toBeNull();
    expect(sample.bb.hostUsed).toBeNull();
    expect(sample.quality.bb).toBe("unknown");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("bb_inventory_incomplete");
  });

  it("blocks on stale signal in pools or BB limits", async () => {
    const sample = await readCapacitySample(
      makeBaseInput({ maxSampleAgeMs: 10_000 }),
      makeBaseDeps({
        readPools: async () => ({
          status: "ok",
          observedAtMs: FIXED_NOW - 60_000,
          pools: [{ poolKey: "pool-alpha", state: "green", usedPercent: 10, readyCount: 2, exhausted: false }],
        }),
      }),
    );

    expect(sample.pools).toBeNull();
    expect(sample.quality.pools).toBe("unknown");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("stale_signal");
  });

  it("handles Pool null fail-closed and strips account identifiers and paths from public pools output", async () => {
    const nullPoolSample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({ readPools: async () => null }),
    );
    expect(nullPoolSample.pools).toBeNull();
    expect(nullPoolSample.quality.pools).toBe("unknown");
    expect(nullPoolSample.blocked).toBe(true);
    expect(nullPoolSample.blockingReasons).toContain("pools_unknown");

    const sanitizedSample = await readCapacitySample(
      makeBaseInput(),
      makeBaseDeps({
        readPools: async () => ({
          status: "ok",
          observedAtMs: FIXED_NOW,
          pools: [
            {
              poolKey: "pool-alpha",
              state: "yellow",
              usedPercent: 64,
              readyCount: 3,
              exhausted: false,
              accountId: "acct-secret-999",
              email: "owner@example.invalid",
              credentialPath: "/etc/secret/creds.json",
            },
          ],
        }),
      }),
    );

    expect(sanitizedSample.pools).toEqual([
      {
        poolKey: "pool-alpha",
        state: "yellow",
        usedPercent: 64,
        readyCount: 3,
        exhausted: false,
      },
    ]);
    const serialized = JSON.stringify(sanitizedSample);
    expect(serialized).not.toContain("acct-secret-999");
    expect(serialized).not.toContain("owner@example.invalid");
    expect(serialized).not.toContain("/etc/secret/creds.json");
  });

  it("times out hanging sensors cleanly and blocks with timeout reason", async () => {
    vi.useFakeTimers();

    const samplePromise = readCapacitySample(
      makeBaseInput({ timeoutMs: 250 }),
      makeBaseDeps({
        readPools: () => new Promise(() => {}),
      }),
    );

    await vi.advanceTimersByTimeAsync(300);
    const sample = await samplePromise;

    expect(sample.pools).toBeNull();
    expect(sample.quality.pools).toBe("unknown");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("timeout");
  });

  it("supports remote host RPC when hostId differs, rejecting mismatched or stale remote responses", async () => {
    const remoteValid: CapacitySample = {
      sampleId: "smp_remote_ok",
      hostId: "host-beta",
      observedAtMs: FIXED_NOW - 1_000,
      cpu: { load1: 1.0, cores: 4, ratio: 0.25 },
      ram: { available: 8 * 1024 ** 3, total: 16 * 1024 ** 3 },
      volumes: [{ id: "vol_abcdef012345", free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 }],
      pids: { current: 20, max: 200 },
      bb: { globalLimit: 22, hostLimit: 12, globalUsed: 4, hostUsed: 2 },
      pools: [{ poolKey: "pool-alpha", state: "green", usedPercent: 15, readyCount: 2, exhausted: false }],
      quality: {
        host: "ok",
        cpu: "ok",
        ram: "ok",
        volumes: "ok",
        pids: "ok",
        bb: "ok",
        pools: "ok",
        cgroup: "ok",
        overall: "ok",
      },
      blocked: false,
      blockingReasons: [],
    };

    const okRemote = await readCapacitySample(
      makeBaseInput({ hostId: "host-beta" }),
      makeBaseDeps({
        localHostId: "host-alpha",
        readRemoteHostSample: async () => remoteValid,
      }),
    );
    expect(okRemote.hostId).toBe("host-beta");
    expect(okRemote.blocked).toBe(false);
    expect(okRemote.quality.overall).toBe("ok");

    const wrongHostRemote = await readCapacitySample(
      makeBaseInput({ hostId: "host-beta" }),
      makeBaseDeps({
        localHostId: "host-alpha",
        readRemoteHostSample: async () => ({ ...remoteValid, hostId: "host-gamma" }),
      }),
    );
    expect(wrongHostRemote.blocked).toBe(true);
    expect(wrongHostRemote.blockingReasons).toContain("host_mismatch");

    const staleRemote = await readCapacitySample(
      makeBaseInput({ hostId: "host-beta", maxSampleAgeMs: 5_000 }),
      makeBaseDeps({
        localHostId: "host-alpha",
        readRemoteHostSample: async () => ({ ...remoteValid, observedAtMs: FIXED_NOW - 60_000 }),
      }),
    );
    expect(staleRemote.blocked).toBe(true);
    expect(staleRemote.blockingReasons).toContain("stale_signal");
  });

  it("marks quality.volumes='unknown' and overall='blocked' when one authorized root fails with EACCES even if another volume succeeds (BBP-151)", async () => {
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const baseDeps = makeBaseDeps();
    const sample = await readCapacitySample(
      makeBaseInput({ roots: ["/srv/denied", "/srv/ok"] }),
      {
        ...baseDeps,
        fs: {
          ...baseDeps.fs!,
          realpathSync: (p) => {
            if (p === "/srv/denied") throw eacces;
            return p;
          },
          statSync: () => ({ dev: 77n }),
          statfsSync: () => ({ bavail: 100n * 1024n * 256n, blocks: 400n * 1024n * 256n, bsize: 4096n }),
        },
      },
    );

    expect(sample.volumes).toHaveLength(1);
    expect(sample.quality.volumes).toBe("unknown");
    expect(sample.quality.overall).toBe("blocked");
    expect(sample.blocked).toBe(true);
    expect(sample.blockingReasons).toContain("eacces");
  });
});
