import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHarnessService, rpcContract } from "../server";
import { runHarnessCli } from "../src/cli";
import { createHarnessStore } from "../src/server/storage";
import type { BbRuntimeProbe } from "../src/adapters";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const runId = "run_wave-001";
const inputRunId = "HAR-42-c0";
const taskKey = "HAR-42";
const directorThreadId = "thr_" + "director42";
// The harness writes JSON contracts in YAML fences when preparing a slice.
const plan = '# Fixture\n\n```yaml\n{\n  "planContract": { "taskKey": "HAR-42", "allowPartial": true }\n}\n```\n';
const route = { status: "rota", degrau: 4, motivo: "substituto marcado pelo dono",
  estadoDaPool: { poolKey: "codex", usedPercent: 70, hardReservePercent: 80 } };

const fixtures: string[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture({ outOfRoot = false, foreignState = false, taskDescription }: {
  outOfRoot?: boolean; foreignState?: boolean; taskDescription?: string;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "wave-details-"));
  fixtures.push(dir);
  const waveRoots = [join(dir, "handoffs")];
  const waveRoot = join(outOfRoot ? dir : waveRoots[0], "wave");
  const nativeDir = join(waveRoot, "graph-studio");
  await mkdir(nativeDir, { recursive: true });
  const planPath = join(waveRoot, "PLAN.md");
  const input = { waveRoot, planPath, planHash: sha256(plan), runId: inputRunId, rerunGen: 2 };
  const native = JSON.stringify({ ...input, runId });
  const inputPath = join(waveRoot, "wave-input.json");
  await Promise.all([
    writeFile(planPath, plan),
    writeFile(inputPath, JSON.stringify(input)),
    writeFile(join(nativeDir, `${runId}-gen-3.json`), native),
    writeFile(join(waveRoot, "state-gen-2.json"), JSON.stringify({
      inputDigest: sha256(native), runId: foreignState ? "another-run" : runId,
      nativeGenHighWater: 3, reviewRoute: route,
    })),
    writeFile(join(waveRoot, "state.json"), JSON.stringify({
      inputDigest: sha256(JSON.stringify(input)), runId: inputRunId, reviewRoute: { ...route, degrau: 1 },
    })),
  ]);
  const graphRun = { id: runId, graphId: "onda-limitada", status: "running", input: inputPath };
  const callPluginRpc = vi.fn(async (_plugin: string, method: string, input: unknown) =>
    method === "listRuns" ? { runs: (input as { status: string }).status === "running" ? [graphRun] : [] } : graphRun);
  const runBbJson = vi.fn(async () => JSON.stringify({
    task: { key: taskKey, description: taskDescription ?? `**Director do pedido:** ${directorThreadId} (sessão)` },
  }));
  const store = createHarnessStore({ get: async () => undefined, set: async () => undefined });
  const service = createHarnessService({
    store, waveRoots, runBbJson, probe: { listPlugins: async () => [], callPluginRpc: callPluginRpc as BbRuntimeProbe["callPluginRpc"] },
  });
  return { service, runBbJson, waveRoot };
}

it("reads the current generation and Task Director via both the active-wave RPC and installed CLI entry", async () => {
  const { service, runBbJson } = await fixture();
  const expected = { available: true, waves: [{ runId, status: "running", taskKey, directorThreadId, reviewRoute: route }] };
  expect(rpcContract.waves_get.output.parse(await service.waves_get(null))).toEqual(expected);
  const result = await runHarnessCli(["waves", "--run", runId, "--json"], { service });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toEqual(expected);
  expect(runBbJson).toHaveBeenCalledWith(["tasks", "show", taskKey, "--json"]);
});

it("does not read Task data for a Graph Studio input outside the authorised root", async () => {
  const { service, runBbJson } = await fixture({ outOfRoot: true });
  expect(await service.waves_get({ runId })).toMatchObject({ waves: [{ taskKey: null, directorThreadId: null, reviewRoute: null }] });
  expect(runBbJson).not.toHaveBeenCalled();
});

it("rejects state from another run and ignores a Director copied into a code block", async () => {
  const { service } = await fixture({
    foreignState: true,
    taskDescription: `\`\`\`md\n**Director do pedido:** ${directorThreadId}\n\`\`\``,
  });
  expect(await service.waves_get({ runId })).toMatchObject({ waves: [{ taskKey, directorThreadId: null, reviewRoute: null }] });
});

it("rejects a linked state file even when its digest and run ID match", async () => {
  const { service, waveRoot } = await fixture();
  const statePath = join(waveRoot, "state-gen-2.json");
  const target = join(waveRoot, "other.json");
  await rename(statePath, target);
  await symlink(target, statePath);
  expect(await service.waves_get({ runId })).toMatchObject({ waves: [{ directorThreadId, reviewRoute: null }] });
});


it("rejects a route whose native Graph Studio input no longer matches the state", async () => {
  const { service, waveRoot } = await fixture();
  await writeFile(join(waveRoot, "graph-studio", `${runId}-gen-3.json`), "{}");
  expect(await service.waves_get({ runId })).toMatchObject({ waves: [{ directorThreadId, reviewRoute: null }] });
});
