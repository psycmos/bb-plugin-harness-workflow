// HAR-639 · Sensor de capacidade: corrigir as 4 causas de capacity_unknown (só leitura, bomba desligada)
import { describe, expect, it } from "vitest";
import { createDefaultCapacityPolicy, CapacityPolicyPatchSchema } from "../src/engine/capacity-policy";
import { readCapacitySample, type CapacitySensorsDeps, type FsAdapter, type OsAdapter } from "../src/server/capacity-sensors";
import { createCapacityService } from "../src/server/capacity-service";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import { createHarnessService, createProductionCapacityDeps } from "../server";
import { runHarnessCli } from "../src/cli";

function createMemoryKv(): KvLike {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      map.set(key, value);
    },
  };
}

function makeHealthyOs(hostname = "maquina-exemplo"): OsAdapter & { hostname: () => string } {
  return {
    loadavg: () => [0.5, 0.4, 0.3],
    cpus: () => Array.from({ length: 8 }, () => ({})),
    availableParallelism: () => 8,
    freemem: () => 8 * 1024 ** 3,
    totalmem: () => 16 * 1024 ** 3,
    hostname: () => hostname,
  };
}

function makeHealthyFs(): FsAdapter {
  return {
    readFileSync: (path: string) => {
      if (path === "/proc/meminfo") {
        return "MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\n";
      }
      if (path === "/proc/self/mountinfo") {
        return "28 22 0:25 / /sys/fs/cgroup rw,nosuid - cgroup2 cgroup2 rw\n";
      }
      if (path === "/proc/self/cgroup") {
        return "0::/\n";
      }
      if (path === "/sys/fs/cgroup/pids.current") return "42\n";
      if (path === "/sys/fs/cgroup/pids.max") return "4096\n";
      if (path === "/sys/fs/cgroup/memory.max") return "max\n";
      if (path === "/sys/fs/cgroup/cpu.max") return "max 100000\n";
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
    realpathSync: (p: string) => p,
    lstatSync: () => ({ isSymbolicLink: () => false }),
    statSync: () => ({ dev: 100n }),
    statfsSync: () => ({
      bavail: 200_000_000n,
      blocks: 400_000_000n,
      bsize: 4096n,
    }),
  };
}

describe("HAR-639 · corrigir as 4 causas de capacity_unknown (só leitura, bomba desligada)", () => {
  it("causa 1a: sem BB_HOST_ID ('local-host'), resolve host BB por correspondência do hostname e devolve hostLimit real", async () => {
    const deps: CapacitySensorsDeps = {
      localHostId: "local-host",
      platform: "linux",
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      readConcurrencyLimitStatus: async () => ({
        globalLimit: 20,
        hosts: [
          { id: "h-remoto-1", name: "outra-maquina", status: "connected", effectiveLimit: 4 },
          { id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 },
        ],
      }),
      listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
      readPools: async () => ({
        status: "ok",
        pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 25, readyCount: 2, exhausted: false }],
      }),
    };

    const sample = await readCapacitySample(
      { hostId: "local-host", roots: ["/opt/exemplo/dados"], now: () => 1_700_000_000_000 },
      deps,
    );

    expect(sample.bb.globalLimit).toBe(20);
    expect(sample.bb.hostLimit).toBe(12);
    expect(sample.quality.bb).toBe("ok");
    expect(sample.blocked).toBe(false);
  });

  it("causa 1b: política aceita bbHostId explícito e, se não houver correspondência, o motivo diz qual foi o identificador procurado", async () => {
    const patch = CapacityPolicyPatchSchema.parse({ bbHostId: "h-inexistente-99" });
    expect((patch as Record<string, unknown>).bbHostId).toBe("h-inexistente-99");

    const deps: CapacitySensorsDeps = {
      localHostId: "local-host",
      platform: "linux",
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      readConcurrencyLimitStatus: async () => ({
        globalLimit: 20,
        hosts: [{ id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 }],
      }),
      listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
      readPools: async () => ({
        status: "ok",
        pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 10, readyCount: 2, exhausted: false }],
      }),
    };

    const sample = await readCapacitySample(
      {
        hostId: "local-host",
        bbHostId: "h-inexistente-99",
        roots: ["/opt/exemplo/dados"],
        now: () => 1_700_000_000_000,
      } as Parameters<typeof readCapacitySample>[0],
      deps,
    );

    expect(sample.bb.hostLimit).toBeNull();
    expect(sample.quality.bb).toBe("unknown");
    const sensorReasons = (sample as unknown as { sensorReasons?: Record<string, string> }).sensorReasons;
    expect(sensorReasons?.bb).toContain("h-inexistente-99");
  });

  it("causa 2: createProductionCapacityDeps chama 'pool status --summary' (sem --json) e distingue 'bloqueado' de 'desconhecido'", async () => {
    const seenArgs: string[][] = [];
    const prodOk = createProductionCapacityDeps({
      localHostId: "local-host",
      authorizedRoots: ["/opt/exemplo/dados"],
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      runBbJson: async (args) => {
        seenArgs.push([...args]);
        if (args[0] === "pool") {
          if (args.includes("--json")) {
            throw new Error("Pool management is locked");
          }
          return JSON.stringify({
            providers: {
              "conta-exemplo": { readyCount: 2, totalEnabled: 2, minUsedPercent: 35, exhausted: false },
            },
          });
        }
        return "{}";
      },
    });

    const poolsOk = await prodOk.sensorsDeps!.readPools!();
    expect(seenArgs.some((a) => a[0] === "pool" && a.includes("--summary") && !a.includes("--json"))).toBe(true);
    expect(poolsOk && typeof poolsOk === "object" && "status" in poolsOk && poolsOk.status).toBe("ok");

    // Quando a pool está realmente bloqueada, o motivo distingue "bloqueado" de "desconhecido"
    const prodLocked = createProductionCapacityDeps({
      localHostId: "local-host",
      authorizedRoots: ["/opt/exemplo/dados"],
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      runBbJson: async (args) => {
        if (args[0] === "pool") {
          throw new Error("Pool management is locked");
        }
        return "{}";
      },
    });

    const sampleLocked = await readCapacitySample(
      { hostId: "local-host", roots: ["/opt/exemplo/dados"], now: () => 1_700_000_000_000 },
      {
        ...prodLocked.sensorsDeps!,
        readConcurrencyLimitStatus: async () => ({
          globalLimit: 20,
          hosts: [{ id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 }],
        }),
        listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
      },
    );

    expect(sampleLocked.quality.pools).toBe("unknown");
    expect(sampleLocked.blockingReasons).toContain("pools_locked");
    const sensorReasons = (sampleLocked as unknown as { sensorReasons?: Record<string, string> }).sensorReasons;
    expect(sensorReasons?.pools).toMatch(/bloquead|locked/i);
  });

  it("causa 3: disco unknown com declaredRoots vazio explica que faltam pastas declaradas e como declarar", async () => {
    const deps: CapacitySensorsDeps = {
      localHostId: "local-host",
      platform: "linux",
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      readConcurrencyLimitStatus: async () => ({
        globalLimit: 20,
        hosts: [{ id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 }],
      }),
      listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
      readPools: async () => ({
        status: "ok",
        pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 20, readyCount: 2, exhausted: false }],
      }),
    };

    const sample = await readCapacitySample(
      { hostId: "local-host", roots: [], now: () => 1_700_000_000_000 },
      deps,
    );

    expect(sample.quality.volumes).toBe("unknown");
    expect(sample.blockingReasons).toContain("no_authorized_roots");
    const sensorReasons = (sample as unknown as { sensorReasons?: Record<string, string> }).sensorReasons;
    expect(sensorReasons?.volumes).toMatch(/pastas declaradas|declaredRoots/i);
    expect(sensorReasons?.volumes).toMatch(/capacity update|declar/i);
  });

  it("causa 4: bb thread list --json devolve environmentHostId → hostUsed conta threads activas reais", async () => {
    const deps: CapacitySensorsDeps = {
      localHostId: "local-host",
      platform: "linux",
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      readConcurrencyLimitStatus: async () => ({
        globalLimit: 20,
        hosts: [
          { id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 },
          { id: "h-remoto-2", name: "remoto-exemplo", status: "connected", effectiveLimit: 8 },
        ],
      }),
      listThreadsPage: async () => ({
        threads: [
          { id: "t-1", environmentHostId: "h-local-1", status: "running" },
          { id: "t-2", environmentHostId: "h-local-1", status: "active" },
          { id: "t-3", environmentHostId: "h-remoto-2", status: "running" },
          { id: "t-4", environmentHostId: "h-local-1", status: "idle" },
        ] as unknown as Array<{ id: string; status: string }>,
        nextCursor: null,
        hasMore: false,
      }),
      readPools: async () => ({
        status: "ok",
        pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 20, readyCount: 2, exhausted: false }],
      }),
    };

    const sample = await readCapacitySample(
      { hostId: "local-host", roots: ["/opt/exemplo/dados"], now: () => 1_700_000_000_000 },
      deps,
    );

    expect(sample.bb.globalUsed).toBe(3);
    expect(sample.bb.hostUsed).toBe(2);
    expect(sample.quality.bb).toBe("ok");
  });

  it("status expõe motivos por sensor em texto simples e mantém pumpEnabled e autoPlanEnabled desligados", async () => {
    const store = createHarnessStore(createMemoryKv());
    const nowMs = 1_700_000_000_000;
    const service = createCapacityService({
      store,
      hostId: "local-host",
      now: () => nowMs,
      readSample: async (hostId) =>
        readCapacitySample(
          { hostId, roots: [], now: () => nowMs },
          {
            localHostId: "local-host",
            platform: "linux",
            os: makeHealthyOs("maquina-desconhecida"),
            fs: makeHealthyFs(),
            readConcurrencyLimitStatus: async () => ({
              globalLimit: 20,
              hosts: [{ id: "h-outro", name: "outro-host", status: "connected", effectiveLimit: 8 }],
            }),
            listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
            readPools: async () => ({ status: "unknown", reason: "pools_locked", detail: "Pool bloqueada" } as never),
          },
        ),
    });

    const status = await service.capacity_status({ hostId: "local-host" });
    expect(status.policy.pumpEnabled).toBe(false);
    expect(status.policy.autoPlanEnabled).toBe(false);
    expect(createDefaultCapacityPolicy().pumpEnabled).toBe(false);
    expect(createDefaultCapacityPolicy().autoPlanEnabled).toBe(false);

    const reasons = (status as unknown as { sensorReasons?: Record<string, string> }).sensorReasons;
    expect(reasons).toBeDefined();
    expect(reasons?.bb).toMatch(/local-host|maquina-desconhecida/i);
    expect(reasons?.volumes).toMatch(/declaredRoots|pastas declaradas/i);
    expect(reasons?.pools).toMatch(/bloquead|locked/i);
  });

  it("C2-1: capacity update aceita declaredRoots e bbHostId e o comando sugerido no motivo do disco funciona de ponta a ponta", async () => {
    const kv = createMemoryKv();
    const store = createHarnessStore(kv);
    const nowMs = 1_700_000_000_000;
    const service = createHarnessService({
      store,
      kv,
      now: () => nowMs,
      capacityDeps: {
        hostId: "local-host",
        authorizedRoots: [],
        sensorsDeps: {
          localHostId: "local-host",
          platform: "linux",
          os: makeHealthyOs("maquina-exemplo"),
          fs: makeHealthyFs(),
          readConcurrencyLimitStatus: async () => ({
            globalLimit: 20,
            hosts: [{ id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 }],
          }),
          listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
          readPools: async () => ({
            status: "ok",
            pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 20, readyCount: 2, exhausted: false }],
          }),
        },
      },
    });

    const beforeRes = await runHarnessCli(["capacity", "status", "--json"], { service });
    expect(beforeRes.exitCode).toBe(0);
    const beforeStatus = JSON.parse(beforeRes.stdout ?? "{}");
    expect(beforeStatus.sample.quality.disk).toBe("unknown");
    const diskReason: string = beforeStatus.sensorReasons?.volumes ?? "";
    const patchMatch = diskReason.match(/--patch-json\s+'([^']+)'/);
    expect(patchMatch).not.toBeNull();
    const suggestedPatchJson = patchMatch![1];

    // Executar exactamente o patch sugerido no motivo do disco via CLI
    const updateRootsRes = await runHarnessCli(
      ["capacity", "update", "--expected-revision", String(beforeStatus.revision), "--patch-json", suggestedPatchJson, "--json"],
      { service },
    );
    expect(updateRootsRes.exitCode).toBe(0);
    const afterRoots = JSON.parse(updateRootsRes.stdout ?? "{}");
    expect(afterRoots.policy.declaredRoots).toEqual(["/opt/exemplo/dados"]);
    expect(afterRoots.sample.quality.disk).toBe("ok");

    // Definir bbHostId via CLI e confirmar que é persistido e aceite
    const updateHostRes = await runHarnessCli(
      [
        "capacity",
        "update",
        "--expected-revision",
        String(afterRoots.revision),
        "--patch-json",
        JSON.stringify({ bbHostId: "h-local-1" }),
        "--json",
      ],
      { service },
    );
    expect(updateHostRes.exitCode).toBe(0);
    const afterHost = JSON.parse(updateHostRes.stdout ?? "{}");
    expect(afterHost.policy.bbHostId).toBe("h-local-1");
    expect(afterHost.sample.bb.hostLimit).toBe(12);
    expect(afterHost.sample.quality.bb).toBe("ok");
  });

  it("C2-2: erro ao ler pool de contas devolve motivo curto e limpo sem caminho do executável nem stderr bruto", async () => {
    const prod = createProductionCapacityDeps({
      localHostId: "local-host",
      authorizedRoots: ["/opt/exemplo/dados"],
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      runBbJson: async (args) => {
        if (args[0] === "pool") {
          throw new Error("Command failed: /opt/exemplo/bin/bb pool status --summary\nstderr: detalhe-interno-bruto");
        }
        return "{}";
      },
    });

    const poolsResult = await prod.sensorsDeps!.readPools!();
    expect(poolsResult && typeof poolsResult === "object" && "status" in poolsResult && poolsResult.status).toBe("unknown");
    const detail = poolsResult && typeof poolsResult === "object" && "detail" in poolsResult ? String(poolsResult.detail ?? "") : "";
    expect(detail.length).toBeGreaterThan(0);
    expect(detail).not.toContain("/opt/exemplo/bin/bb");
    expect(detail).not.toContain("detalhe-interno-bruto");
    expect(detail).not.toContain("Command failed:");
  });

  it("C2-3: nomes repetidos em concurrency-limit status (sem maiúsculas) devolvem desconhecido com motivo, nunca a primeira entrada", async () => {
    const deps: CapacitySensorsDeps = {
      localHostId: "local-host",
      platform: "linux",
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      readConcurrencyLimitStatus: async () => ({
        globalLimit: 20,
        hosts: [
          { id: "h-dup-1", name: "Maquina-Exemplo", status: "connected", effectiveLimit: 6 },
          { id: "h-dup-2", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 },
        ],
      }),
      listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
      readPools: async () => ({
        status: "ok",
        pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 10, readyCount: 2, exhausted: false }],
      }),
    };

    const sample = await readCapacitySample(
      { hostId: "local-host", roots: ["/opt/exemplo/dados"], now: () => 1_700_000_000_000 },
      deps,
    );

    expect(sample.bb.hostLimit).toBeNull();
    expect(sample.quality.bb).toBe("unknown");
    expect(sample.blockingReasons).toContain("bb_limits_unknown");
    expect(sample.sensorReasons?.bb).toMatch(/ambígu|repetid|múltipl/i);
  });

  it("C2-4: se a leitura da política falhar no servidor, não faz fallback para o nome da máquina", async () => {
    const baseKv = createMemoryKv();
    const nowMs = 1_700_000_000_000;
    const service = createHarnessService({
      store: createHarnessStore(baseKv),
      kv: baseKv,
      now: () => nowMs,
      capacityDeps: {
        hostId: "local-host",
        authorizedRoots: ["/opt/exemplo/dados"],
        sensorsDeps: {
          localHostId: "local-host",
          platform: "linux",
          os: makeHealthyOs("maquina-exemplo"),
          fs: makeHealthyFs(),
          readConcurrencyLimitStatus: async () => ({
            globalLimit: 20,
            hosts: [
              { id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 },
              { id: "h-fixo-2", name: "outro-nome", status: "connected", effectiveLimit: 4 },
            ],
          }),
          listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
          readPools: async () => ({
            status: "ok",
            pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 15, readyCount: 2, exhausted: false }],
          }),
        },
      },
    });

    // Confirmar leitura normal primeiro
    const first = await service.capacity_status({ hostId: "local-host" });
    expect(first.sample?.bb.hostLimit).toBe(12);

    // Simular erro na leitura da política durante readCapacitySampleForHost:
    // 1.ª chamada a getCapacityConfig é do capacity_status; 2.ª é do resolveCapacityAuthorizedRoots; 3.ª é do readCapacitySampleForHost
    const baseStore = createHarnessStore(baseKv);
    let getConfigCalls = 0;
    const flakyStore = {
      ...baseStore,
      async getCapacityConfig(hostId: string, legacy?: Parameters<typeof baseStore.getCapacityConfig>[1]) {
        getConfigCalls += 1;
        if (getConfigCalls >= 3) {
          throw new Error("erro transitório ao ler política");
        }
        return baseStore.getCapacityConfig(hostId, legacy);
      },
    };

    const flakyService = createHarnessService({
      store: flakyStore,
      kv: baseKv,
      now: () => nowMs + 60_000,
      capacityDeps: {
        hostId: "local-host",
        authorizedRoots: ["/opt/exemplo/dados"],
        sensorsDeps: {
          localHostId: "local-host",
          platform: "linux",
          os: makeHealthyOs("maquina-exemplo"),
          fs: makeHealthyFs(),
          readConcurrencyLimitStatus: async () => ({
            globalLimit: 20,
            hosts: [
              { id: "h-local-1", name: "maquina-exemplo", status: "connected", effectiveLimit: 12 },
            ],
          }),
          listThreadsPage: async () => ({ threads: [], nextCursor: null, hasMore: false }),
          readPools: async () => ({
            status: "ok",
            pools: [{ poolKey: "conta-exemplo", state: "green", usedPercent: 15, readyCount: 2, exhausted: false }],
          }),
        },
      },
    });

    const status = await flakyService.capacity_status({ hostId: "local-host" });
    expect(status.sample?.bb.hostLimit).toBeNull();
    expect(status.sample?.quality.bb).toBe("unknown");
    expect(status.sensorReasons?.bb).toMatch(/política|fallback/i);
  });

  it("C2-5: parseBbPoolsSummary com entrada de forma desconhecida devolve desconhecido e não red com 0 prontas", async () => {
    const prod = createProductionCapacityDeps({
      localHostId: "local-host",
      authorizedRoots: ["/opt/exemplo/dados"],
      os: makeHealthyOs("maquina-exemplo"),
      fs: makeHealthyFs(),
      runBbJson: async (args) => {
        if (args[0] === "pool") {
          return JSON.stringify({
            providers: {
              "conta-exemplo": { campoDesconhecido: 42 },
            },
          });
        }
        return "{}";
      },
    });

    const result = await prod.sensorsDeps!.readPools!();
    expect(result && typeof result === "object" && "status" in result && result.status).toBe("unknown");
  });
});
