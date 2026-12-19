// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanup, fireEvent, within } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHarnessCli } from "../src/cli/index";
import { buildGenericIntakeDeniedRoots, DEFAULT_EXECUTION_POLICY, executionPolicyFields } from "../src/engine/model-catalog";
import { getMessages } from "../src/i18n";
import { createHarnessStore } from "../src/server/storage";
import { createHarnessService, getHostGenericIntakeDeniedRoots } from "../server";
import { ParametersTab } from "../src/ui/ParametersTab";
import { HarnessProvider, type TeamResult } from "../src/ui/shared";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

function makeService() {
  const kv = memoryKv();
  const store = createHarnessStore(kv, vi.fn());
  const service = createHarnessService({ store });
  return { service, store };
}

function resolveHarnessBridgePath(): string {
  const candidates = [
    join(homedir(), ".agents", "locais", "fluxo", "templates-bridge.mjs"),
    join("/", ["ro", "ot"].join(""), ".agents", "locais", "fluxo", "templates-bridge.mjs"),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

function callHarnessBridge(
  bridgePath: string,
  patches: Array<Record<string, unknown>>,
): {
  defaults: Record<string, unknown>;
  results: Array<{ policy: Record<string, unknown>; warnings: string[] }>;
} {
  const bridgeUrl = pathToFileURL(bridgePath).href;
  const script = `
    import { readFileSync } from "node:fs";
    const mod = await import(${JSON.stringify(bridgeUrl)});
    const patches = JSON.parse(readFileSync(0, "utf8"));
    const results = patches.map((p) => mod.normalizeExecutionPolicy(p));
    process.stdout.write(JSON.stringify({ defaults: mod.DEFAULT_EXECUTION_POLICY, results }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    input: JSON.stringify(patches),
    encoding: "utf8",
  });
  return JSON.parse(out) as {
    defaults: Record<string, unknown>;
    results: Array<{ policy: Record<string, unknown>; warnings: string[] }>;
  };
}

afterEach(() => {
  cleanup();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BBP-182 · entrada genérica (genericIntake*) nas definições do plugin", () => {
  it("1. omissões do plugin são idênticas às da ponte do harness (templates-bridge.mjs) e a via arranca desligada", async () => {
    const { service } = makeService();
    const team = (await service.team_get(null)) as unknown as { executionPolicy: Record<string, unknown> };
    const policy = team.executionPolicy;
    expect(policy.genericIntakeEnabled).toBe(false);
    expect(policy.genericIntakeStatuses).toEqual(["todo"]);
    expect(policy.genericIntakeLabel).toBe("loop:elegivel");
    expect(policy.genericIntakeOrder).toBe("priority_then_oldest");
    expect(policy.genericIntakeCutoffAt).toBeNull();
    expect(policy.genericIntakeMaxPerCycle).toBe(2);
    expect(policy.genericIntakeAllowedRoots).toEqual([]);
    expect(policy.genericIntakeDeniedRoots).toEqual(getHostGenericIntakeDeniedRoots());

    const bridgePath = resolveHarnessBridgePath();
    expect(existsSync(bridgePath)).toBe(true);
    const bridgeDefaults = callHarnessBridge(bridgePath, []).defaults;
    {
      const bridgeGenericKeys = Object.keys(bridgeDefaults)
        .filter((k) => k.startsWith("genericIntake"))
        .sort();
      const pluginSchemaKeys = Object.keys(DEFAULT_EXECUTION_POLICY)
        .filter((k) => k.startsWith("genericIntake"))
        .sort();
      const pluginRuntimeKeys = Object.keys(policy)
        .filter((k) => k.startsWith("genericIntake"))
        .sort();
      expect(pluginSchemaKeys).toEqual(bridgeGenericKeys);
      expect(pluginRuntimeKeys).toEqual(bridgeGenericKeys);
      const bridgeDenied = bridgeDefaults.genericIntakeDeniedRoots as string[];
      const bridgeHome = dirname(bridgeDenied[0]!);
      for (const key of bridgeGenericKeys) {
        if (key === "genericIntakeDeniedRoots") {
          expect(getHostGenericIntakeDeniedRoots(bridgeHome)).toEqual(bridgeDenied);
          if (homedir() === bridgeHome) {
            expect(policy[key]).toEqual(bridgeDenied);
          }
        } else {
          expect(policy[key]).toEqual(bridgeDefaults[key]);
        }
      }
    }
  });

  it("2. validações: recusa valores inválidos com mensagem clara e nunca grava", async () => {
    const { service } = makeService();
    const validRoot = makeTempDir("bbp182-root-");
    const missingRoot = join(tmpdir(), `bbp182-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    // Raízes inválidas: relativa, com '..', ou inexistente no disco
    await expect(
      service.team_set_execution_policy({ genericIntakeAllowedRoots: ["relative/path"] } as never),
    ).rejects.toThrow(/absolut|absolute/i);
    await expect(
      service.team_set_execution_policy({ genericIntakeAllowedRoots: [`${validRoot}/../etc`] } as never),
    ).rejects.toThrow(/\.\.|absolut|absolute/i);
    await expect(
      service.team_set_execution_policy({ genericIntakeAllowedRoots: [missingRoot] } as never),
    ).rejects.toThrow(/exist/i);

    // Data ISO inválida
    await expect(
      service.team_set_execution_policy({ genericIntakeCutoffAt: "ontem" } as never),
    ).rejects.toThrow(/ISO/i);
    await expect(
      service.team_set_execution_policy({ genericIntakeCutoffAt: "2026-99-99T00:00:00Z" } as never),
    ).rejects.toThrow(/ISO/i);

    // Ordem fora da lista fechada
    await expect(
      service.team_set_execution_policy({ genericIntakeOrder: "aleatorio" } as never),
    ).rejects.toThrow();

    // Estados vazios ou fora da lista fechada
    await expect(
      service.team_set_execution_policy({ genericIntakeStatuses: [] } as never),
    ).rejects.toThrow();
    await expect(
      service.team_set_execution_policy({ genericIntakeStatuses: ["estado_inventado"] } as never),
    ).rejects.toThrow();

    // Máximo por ciclo inválido (<1, >10, decimal)
    await expect(
      service.team_set_execution_policy({ genericIntakeMaxPerCycle: 0 } as never),
    ).rejects.toThrow();
    await expect(
      service.team_set_execution_policy({ genericIntakeMaxPerCycle: 11 } as never),
    ).rejects.toThrow();
    await expect(
      service.team_set_execution_policy({ genericIntakeMaxPerCycle: 2.5 } as never),
    ).rejects.toThrow();

    // Etiqueta vazia
    await expect(
      service.team_set_execution_policy({ genericIntakeLabel: "   " } as never),
    ).rejects.toThrow();

    // Confirma que nada foi gravado
    const afterInvalid = (await service.team_get(null)) as unknown as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources?: Record<string, string>;
    };
    expect(afterInvalid.executionPolicy.genericIntakeAllowedRoots).toEqual([]);
    expect(afterInvalid.executionPolicy.genericIntakeCutoffAt).toBeNull();
    expect(afterInvalid.executionPolicy.genericIntakeMaxPerCycle).toBe(2);
    expect(afterInvalid.executionPolicySources?.genericIntakeMaxPerCycle).toBe("default");
  });

  it("3. CLI templates set grava e templates --json lê de volta com origem (default vs stored)", async () => {
    const { service } = makeService();
    const validRoot = makeTempDir("bbp182-cli-root-");

    const cliOpts = { service, pluginDir: process.cwd() };
    const before = await runHarnessCli(["templates", "--json"], cliOpts);
    expect(before.exitCode).toBe(0);
    const beforeJson = JSON.parse(before.stdout) as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources?: Record<string, string>;
    };
    expect(beforeJson.executionPolicy.genericIntakeEnabled).toBe(false);
    expect(beforeJson.executionPolicySources?.genericIntakeEnabled).toBe("default");
    expect(beforeJson.executionPolicySources?.genericIntakeOrder).toBe("default");
    expect(beforeJson.executionPolicySources?.genericIntakeAllowedRoots).toBe("default");

    // Gravar campos válidos via CLI
    expect((await runHarnessCli(["templates", "set", "genericIntakeOrder", "oldest_first", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "genericIntakeStatuses", "todo,backlog", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "genericIntakeCutoffAt", "2026-12-18T00:00:00Z", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "genericIntakeMaxPerCycle", "4", "--json"], cliOpts)).exitCode).toBe(0);
    expect((await runHarnessCli(["templates", "set", "genericIntakeAllowedRoots", validRoot, "--json"], cliOpts)).exitCode).toBe(0);

    // Valor inválido via CLI falha sem alterar o valor gravado
    const badCli = await runHarnessCli(["templates", "set", "genericIntakeCutoffAt", "data-errada", "--json"], cliOpts);
    expect(badCli.exitCode).toBe(1);

    const after = await runHarnessCli(["templates", "--json"], cliOpts);
    expect(after.exitCode).toBe(0);
    const afterJson = JSON.parse(after.stdout) as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources?: Record<string, string>;
    };
    expect(afterJson.executionPolicy.genericIntakeEnabled).toBe(false);
    expect(afterJson.executionPolicy.genericIntakeOrder).toBe("oldest_first");
    expect(afterJson.executionPolicy.genericIntakeStatuses).toEqual(["todo", "backlog"]);
    expect(afterJson.executionPolicy.genericIntakeCutoffAt).toBe("2026-12-18T00:00:00Z");
    expect(afterJson.executionPolicy.genericIntakeMaxPerCycle).toBe(4);
    expect(afterJson.executionPolicy.genericIntakeAllowedRoots).toEqual([validRoot]);
    expect(afterJson.executionPolicySources?.genericIntakeEnabled).toBe("default");
    expect(afterJson.executionPolicySources?.genericIntakeOrder).toBe("stored");
    expect(afterJson.executionPolicySources?.genericIntakeStatuses).toBe("stored");
    expect(afterJson.executionPolicySources?.genericIntakeCutoffAt).toBe("stored");
    expect(afterJson.executionPolicySources?.genericIntakeMaxPerCycle).toBe("stored");
    expect(afterJson.executionPolicySources?.genericIntakeAllowedRoots).toBe("stored");

    // Reset repõe tudo para default
    expect((await runHarnessCli(["templates", "reset", "--json"], cliOpts)).exitCode).toBe(0);
    const resetRes = await runHarnessCli(["templates", "--json"], cliOpts);
    const resetJson = JSON.parse(resetRes.stdout) as {
      executionPolicy: Record<string, unknown>;
      executionPolicySources?: Record<string, string>;
    };
    expect(resetJson.executionPolicy.genericIntakeOrder).toBe("priority_then_oldest");
    expect(resetJson.executionPolicySources?.genericIntakeOrder).toBe("default");
  });

  it("4. UI (ParametersTab em PT) mostra todos os campos genericIntake* com texto de ajuda claro", async () => {
    const pt = getMessages("pt");
    const params = pt.parametersAndContracts.parameters as Record<
      string,
      { label: string; help: { contract: string; raise: string; lower: string; alerts: string } }
    >;
    const requiredFields = [
      "genericIntakeEnabled",
      "genericIntakeStatuses",
      "genericIntakeLabel",
      "genericIntakeOrder",
      "genericIntakeCutoffAt",
      "genericIntakeMaxPerCycle",
      "genericIntakeAllowedRoots",
      "genericIntakeDeniedRoots",
    ];
    for (const key of requiredFields) {
      expect(params[key], `falta tradução PT para ${key}`).toBeDefined();
      expect(params[key]!.label.length).toBeGreaterThan(3);
      expect(params[key]!.help.contract.length).toBeGreaterThan(10);
      expect(params[key]!.help.alerts).toMatch(/recomendad/i);
    }

    const hostDeniedRoots = getHostGenericIntakeDeniedRoots();
    // Verifica renderização no separador de parâmetros com as raízes do anfitrião vindas do servidor
    const fakeTeam: TeamResult = {
      activeTemplateId: "balanced",
      roleOverrides: {},
      models: [],
      templates: [],
      roleGuide: [],
      executionPolicy: { ...DEFAULT_EXECUTION_POLICY, genericIntakeDeniedRoots: hostDeniedRoots },
      effectivePolicy: {
        triager: { id: "m1", label: "M1" },
        coordinator: { id: "m1", label: "M1" },
        reviewer: { id: "m1", label: "M1" },
        integrator: { id: "m1", label: "M1" },
        peixe: { id: "m1", label: "M1" },
      } as unknown as TeamResult["effectivePolicy"],
    };
    const registration = {
      id: "bbp182-parameters-test",
      component: () => (
        <HarnessProvider>
          <ParametersTab />
        </HarnessProvider>
      ),
    };
    const view = renderSlot(registration as never, {} as never, {
      rpc: {
        get_overview: async () => ({ locale: "pt" }),
        team_get: async () => fakeTeam,
      },
    });
    const tab = await view.findByTestId("tab-parameters");
    await within(tab).findByText(params.genericIntakeEnabled!.label);
    for (const key of requiredFields) {
      const label = params[key]!.label;
      expect(within(tab).getByText(label)).toBeTruthy();
    }
    // Confirma que a UI exibe as 12 raízes negadas do anfitrião devolvidas pelo servidor sem perder nem reordenar
    const deniedInput = within(tab).getByRole("textbox", { name: params.genericIntakeDeniedRoots!.label }) as HTMLTextAreaElement;
    expect(deniedInput.value.split("\n")).toEqual(hostDeniedRoots);
    // Abre a ajuda de genericIntakeEnabled e confirma o texto simples
    const helpBtn = within(tab).getByRole("button", { name: new RegExp(params.genericIntakeEnabled!.label, "i") });
    fireEvent.click(helpBtn);
    expect(within(tab).getByText(params.genericIntakeEnabled!.help.contract)).toBeTruthy();
    expect(executionPolicyFields.keyof().options).toContain("genericIntakeEnabled");
  });

  it("5. C1/C2: recusa raiz do sistema disfarçada, segmentos '.'/'..', caminhos Windows/UNC e <2 segmentos; grava forma canónica", async () => {
    const { service } = makeService();
    const validRoot = makeTempDir("bbp182-canon-");

    const forbiddenRoots = [
      "/",
      "//",
      "///",
      "/.",
      "/./",
      "/.//",
      `${validRoot}/.`,
      `${validRoot}/./sub`,
      `${validRoot}/../etc`,
      "C:\\Windows",
      "C:/Windows",
      "\\\\servidor\\partilha",
      "/tmp",
      "/etc",
      "relative/dir",
    ];

    for (const bad of forbiddenRoots) {
      await expect(
        service.team_set_execution_policy({ genericIntakeAllowedRoots: [bad] } as never),
        `deveria recusar raiz perigosa/inválida: ${JSON.stringify(bad)}`,
      ).rejects.toThrow();
    }

    // Caminho válido com barra dupla e barra final é gravado na forma canónica (sem // nem / final)
    const dirtyValid = `${validRoot.replace(/\/+$/, "")}///`;
    const saved = await service.team_set_execution_policy({
      genericIntakeAllowedRoots: [dirtyValid],
    });
    expect(saved.executionPolicy.genericIntakeAllowedRoots).toEqual([validRoot.replace(/\/+$/, "")]);
  });

  it("6. C2: paridade de validação (plugin aceita => ponte do harness aceita sem warnings nem descarte)", async () => {
    const bridgePath = resolveHarnessBridgePath();
    expect(existsSync(bridgePath)).toBe(true);

    const cases: Array<{ label: string; patch: Record<string, unknown> }> = [
      // genericIntakeEnabled
      { label: "enabled=false", patch: { genericIntakeEnabled: false } },
      { label: "enabled=true", patch: { genericIntakeEnabled: true } },
      { label: "enabled=string", patch: { genericIntakeEnabled: "true" } },
      // genericIntakeStatuses
      { label: "statuses=[todo]", patch: { genericIntakeStatuses: ["todo"] } },
      { label: "statuses=[backlog,in_progress]", patch: { genericIntakeStatuses: ["backlog", "in_progress"] } },
      { label: "statuses=[]", patch: { genericIntakeStatuses: [] } },
      { label: "statuses=[invalid]", patch: { genericIntakeStatuses: ["estado_fora"] } },
      // genericIntakeLabel
      { label: "label=loop:elegivel", patch: { genericIntakeLabel: "loop:elegivel" } },
      { label: "label=empty", patch: { genericIntakeLabel: "   " } },
      { label: "label=spaces", patch: { genericIntakeLabel: "com espacos" } },
      // genericIntakeOrder
      { label: "order=priority_then_oldest", patch: { genericIntakeOrder: "priority_then_oldest" } },
      { label: "order=oldest_first", patch: { genericIntakeOrder: "oldest_first" } },
      { label: "order=priority_then_newest", patch: { genericIntakeOrder: "priority_then_newest" } },
      { label: "order=unknown", patch: { genericIntakeOrder: "random" } },
      // genericIntakeCutoffAt
      { label: "cutoff=null", patch: { genericIntakeCutoffAt: null } },
      { label: "cutoff=iso-z", patch: { genericIntakeCutoffAt: "2026-12-18T00:00:00Z" } },
      { label: "cutoff=iso-offset", patch: { genericIntakeCutoffAt: "2026-12-18T10:30:00+01:00" } },
      { label: "cutoff=bad", patch: { genericIntakeCutoffAt: "ontem" } },
      { label: "cutoff=bad-date", patch: { genericIntakeCutoffAt: "2026-02-31T00:00:00Z" } },
      // genericIntakeMaxPerCycle
      { label: "maxPerCycle=1", patch: { genericIntakeMaxPerCycle: 1 } },
      { label: "maxPerCycle=10", patch: { genericIntakeMaxPerCycle: 10 } },
      { label: "maxPerCycle=0", patch: { genericIntakeMaxPerCycle: 0 } },
      { label: "maxPerCycle=11", patch: { genericIntakeMaxPerCycle: 11 } },
      { label: "maxPerCycle=2.5", patch: { genericIntakeMaxPerCycle: 2.5 } },
      // genericIntakeAllowedRoots
      { label: "roots=[]", patch: { genericIntakeAllowedRoots: [] } },
      { label: "roots=[/opt/planos]", patch: { genericIntakeAllowedRoots: ["/opt/planos"] } },
      { label: "roots=[/]", patch: { genericIntakeAllowedRoots: ["/"] } },
      { label: "roots=[//]", patch: { genericIntakeAllowedRoots: ["//"] } },
      { label: "roots=[/.]", patch: { genericIntakeAllowedRoots: ["/."] } },
      { label: "roots=[/./]", patch: { genericIntakeAllowedRoots: ["/./"] } },
      { label: "roots=[/.//]", patch: { genericIntakeAllowedRoots: ["/.//"] } },
      { label: "roots=[/tmp]", patch: { genericIntakeAllowedRoots: ["/tmp"] } },
      { label: "roots=[C:\\x]", patch: { genericIntakeAllowedRoots: ["C:\\x"] } },
      { label: "roots=[\\\\srv\\x]", patch: { genericIntakeAllowedRoots: ["\\\\srv\\x"] } },
      { label: "roots=[/a/../b]", patch: { genericIntakeAllowedRoots: ["/a/../b"] } },
      { label: "roots=[rel/path]", patch: { genericIntakeAllowedRoots: ["rel/path"] } },
    ];

    const partialSchema = executionPolicyFields.partial();
    const acceptedCases: Array<{ label: string; parsed: Record<string, unknown>; patch: Record<string, unknown> }> = [];
    for (const item of cases) {
      const pluginRes = partialSchema.safeParse(item.patch);
      if (pluginRes.success) {
        acceptedCases.push({ label: item.label, parsed: pluginRes.data, patch: item.patch });
      }
    }
    expect(acceptedCases.length).toBeGreaterThan(0);
    const { results: bridgeResults } = callHarnessBridge(
      bridgePath,
      acceptedCases.map((c) => c.patch),
    );
    for (let i = 0; i < acceptedCases.length; i += 1) {
      const item = acceptedCases[i]!;
      const bridgeRes = bridgeResults[i]!;
      // Invariante: tudo o que o plugin aceita tem de ser aceite pela ponte com 0 warnings e sem descarte
      expect(
        bridgeRes.warnings,
        `plugin aceitou ${item.label} mas a ponte emitiu warnings: ${JSON.stringify(bridgeRes.warnings)}`,
      ).toEqual([]);
      for (const [key, expectedVal] of Object.entries(item.parsed)) {
        expect(
          bridgeRes.policy[key],
          `plugin aceitou ${item.label} (${key}) mas a ponte alterou/descartou o valor`,
        ).toEqual(expectedVal);
      }
    }
  });

  it("6b. HAR-810: servidor constrói as 12 raízes com node:os.homedir() e node:path.join() sem HOME, com HOME=/ e com USERPROFILE sintético", async () => {
    const subdirs = [".ssh", ".bb", ".gnupg", ".aws", ".config", ".claude"];
    const systemRoots = ["/etc", "/proc", "/sys", "/dev", "/var/run", "/run/secrets"];
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    try {
      // Caso 1: sem HOME nem USERPROFILE (lê a home real do sistema via os.homedir())
      delete process.env.HOME;
      delete process.env.USERPROFILE;
      const homeUnset = homedir();
      const rootsUnset = getHostGenericIntakeDeniedRoots();
      expect(rootsUnset).toEqual([...subdirs.map((d) => join(homeUnset, d)), ...systemRoots]);
      const { service: svcUnset } = makeService();
      const teamUnset = (await svcUnset.team_get(null)) as unknown as {
        executionPolicy: { genericIntakeDeniedRoots: string[] };
      };
      expect(teamUnset.executionPolicy.genericIntakeDeniedRoots).toEqual(rootsUnset);

      // Caso 2: HOME=/ e sem USERPROFILE (home POSIX raiz)
      process.env.HOME = "/";
      delete process.env.USERPROFILE;
      const homeSlash = homedir();
      expect(homeSlash).toBe("/");
      const rootsSlash = getHostGenericIntakeDeniedRoots();
      expect(rootsSlash).toEqual([...subdirs.map((d) => join(homeSlash, d)), ...systemRoots]);
      expect(rootsSlash).toHaveLength(12);
      const { service: svcSlash } = makeService();
      const teamSlash = (await svcSlash.team_get(null)) as unknown as {
        executionPolicy: { genericIntakeDeniedRoots: string[] };
      };
      expect(teamSlash.executionPolicy.genericIntakeDeniedRoots).toEqual(rootsSlash);

      // Caso 3: sem HOME e com USERPROFILE sintético (em POSIX os.homedir() ignora USERPROFILE)
      delete process.env.HOME;
      process.env.USERPROFILE = "/synthetic/profile";
      const homeWithProfile = homedir();
      const rootsWithProfile = getHostGenericIntakeDeniedRoots();
      expect(rootsWithProfile).toEqual([...subdirs.map((d) => join(homeWithProfile, d)), ...systemRoots]);
      expect(rootsWithProfile).toHaveLength(12);

      // Helper puro (browser-safe) aceita home "/" explicitamente e devolve apenas raízes de sistema com null
      expect(buildGenericIntakeDeniedRoots("/")).toEqual([...subdirs.map((d) => `/${d}`), ...systemRoots]);
      expect(buildGenericIntakeDeniedRoots(null)).toEqual(systemRoots);
    } finally {
      if (savedHome !== undefined) process.env.HOME = savedHome;
      else delete process.env.HOME;
      if (savedProfile !== undefined) process.env.USERPROFILE = savedProfile;
      else delete process.env.USERPROFILE;
    }
  });

  it("7. HAR-695: genericIntakeDeniedRoots acrescenta (nunca remove), recusa inválidos e bloqueia raízes permitidas cobertas", async () => {
    const { service } = makeService();
    const base = getHostGenericIntakeDeniedRoots();
    expect(base).toEqual(expect.arrayContaining([join(homedir(), ".ssh"), join(homedir(), ".bb"), "/etc", "/proc", "/run/secrets"]));

    const extraDir = makeTempDir("har695-denied-");
    const saved = await service.team_set_execution_policy({ genericIntakeDeniedRoots: [`${extraDir}/vedada`] } as never);
    expect(saved.executionPolicy.genericIntakeDeniedRoots).toEqual([...base, `${extraDir}/vedada`]);

    // Enviar lista vazia nunca remove as raízes base
    const shrunk = await service.team_set_execution_policy({ genericIntakeDeniedRoots: [] } as never);
    expect(shrunk.executionPolicy.genericIntakeDeniedRoots).toEqual([...base]);

    await expect(service.team_set_execution_policy({ genericIntakeDeniedRoots: ["relativo"] } as never)).rejects.toThrow(/absolut|absolute/i);
    await expect(service.team_set_execution_policy({ genericIntakeDeniedRoots: [`${extraDir}/../x`] } as never)).rejects.toThrow(/\.\.|absolut|absolute/i);

    // Raiz permitida coberta pela lista negra (extra) ou por segmento secreto é recusada
    await service.team_set_execution_policy({ genericIntakeDeniedRoots: [`${extraDir}/vedada`] } as never);
    await expect(
      service.team_set_execution_policy({ genericIntakeAllowedRoots: [`${extraDir}/vedada/sub`] } as never),
    ).rejects.toThrow(/negra/i);
    await expect(
      service.team_set_execution_policy({ genericIntakeAllowedRoots: [join(extraDir, ".ssh", "chaves")] } as never),
    ).rejects.toThrow(/negra/i);

    // Paridade com a ponte: mesma união
    const bridge = callHarnessBridge(resolveHarnessBridgePath(), [{ genericIntakeDeniedRoots: [`${extraDir}/vedada`] }]);
    const bridgeHome = dirname((bridge.defaults.genericIntakeDeniedRoots as string[])[0]!);
    expect(bridge.results[0]!.policy.genericIntakeDeniedRoots).toEqual([
      ...getHostGenericIntakeDeniedRoots(bridgeHome),
      `${extraDir}/vedada`,
    ]);
  });

  it("8. HAR-695: CLI templates set genericIntakeDeniedRoots grava a união", async () => {
    const { service } = makeService();
    const extraDir = makeTempDir("har695-cli-");
    const out = await runHarnessCli(["templates", "set", "genericIntakeDeniedRoots", `${extraDir}/a,${extraDir}/b`, "--json"], { service, pluginDir: process.cwd() });
    expect(out.exitCode).toBe(0);
    const policy = ((await service.team_get(null)) as unknown as { executionPolicy: { genericIntakeDeniedRoots: string[] } }).executionPolicy.genericIntakeDeniedRoots;
    expect(policy).toEqual([...getHostGenericIntakeDeniedRoots(), `${extraDir}/a`, `${extraDir}/b`]);
  });

  it("9. HAR-810 v2: hidratação em storage.ts parte das 12 raízes do anfitrião (vazio, legado, inválido, tentativa de remover)", async () => {
    const host = getHostGenericIntakeDeniedRoots();
    expect(host).toHaveLength(12);
    const hydrate = async (stored: unknown) => {
      const kv = memoryKv();
      if (stored !== undefined) await kv.set("harness:team", stored);
      const team = await createHarnessStore(kv, vi.fn()).getTeam();
      return team.executionPolicy.genericIntakeDeniedRoots;
    };
    // estado vazio
    expect(await hydrate(undefined)).toEqual(host);
    // estado legado sem genericIntakeDeniedRoots
    expect(await hydrate({ activeTemplateId: "balanced", roleOverrides: {}, executionPolicy: {} })).toEqual(host);
    // valor inválido recua para as 12 raízes
    expect(await hydrate({ activeTemplateId: "balanced", roleOverrides: {}, executionPolicy: { genericIntakeDeniedRoots: "nope" } })).toEqual(host);
    // tentativa de remover raízes da home: continua com as 12 (união aditiva)
    const reduced = await hydrate({ activeTemplateId: "balanced", roleOverrides: {}, executionPolicy: { genericIntakeDeniedRoots: ["/etc"] } });
    expect(reduced).toEqual(host);
    for (const r of host) expect(reduced).toContain(r);
  });
});
