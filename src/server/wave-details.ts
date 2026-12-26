import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { parsePlanDocument } from "../engine/wave-selector";
import type { BbRuntimeProbe } from "../adapters";
import config from "./wave-details.config.json";

export const waveRunIdSchema = z.string().regex(/^run_[a-z0-9-]+$/i).max(80);
const taskKeySchema = z.string().regex(/^[A-Z]+-[0-9]+$/).max(40);
const directorIdSchema = z.string().regex(/^thr_[a-z0-9]{8,}$/);
const waveInputSchema = z.object({
  waveRoot: z.string(),
  planPath: z.string(),
  planHash: z.string(),
  runId: z.string(),
  rerunGen: z.number().int().nonnegative().default(0),
});
const reviewRouteSchema = z.object({
  status: z.enum(["rota", "estacionado"]).optional(),
  degrau: z.number().int().positive().nullable(),
  motivo: z.string().max(512).nullable(),
  estadoDaPool: z.object({
    poolKey: z.string().nullable(),
    usedPercent: z.number().nullable(),
    hardReservePercent: z.number(),
  }).nullish(),
});
export const waveDetailsSchema = z.object({
  runId: waveRunIdSchema,
  status: z.string(),
  taskKey: taskKeySchema.nullable(),
  directorThreadId: directorIdSchema.nullable(),
  reviewRoute: reviewRouteSchema.nullable(),
});

const graphRunSchema = z.object({
  id: waveRunIdSchema, graphId: z.literal("onda-limitada"), status: z.string(), input: z.string(),
});
const wavePlanSchema = z.object({ planContract: z.object({ taskKey: taskKeySchema }) });
const taskSchema = z.object({ task: z.object({ key: taskKeySchema, description: z.string().nullish() }) });
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function insideRoot(path: string, root: string): boolean {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

async function readArtifact(path: string, roots: readonly string[], maxBytes: number): Promise<Buffer> {
  if (!isAbsolute(path) || !roots.some((root) => insideRoot(path, root)) || await realpath(path) !== path) {
    throw new Error("Wave artifact outside approved roots");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error("Invalid wave artifact");
    if (process.platform === "linux" && await realpath(`/proc/self/fd/${handle.fd}`) !== path) {
      throw new Error("Wave artifact path changed");
    }
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("Wave artifact size changed");
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function directorFromDescription(description: string): string | null {
  let fence: string | null = null;
  const directors: string[] = [];
  for (const line of description.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (marker && marker[1].startsWith(fence) && marker[2].trim() === "") fence = null;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    const director = /^\*\*Director do pedido:\*\*\s*(\S+)/.exec(line);
    if (director) directors.push(director[1].replace(/[.,;:]+$/, ""));
  }
  return directors.length === 1 && directorIdSchema.safeParse(directors[0]).success ? directors[0] : null;
}

export async function readWaveDetails(
  runId: string,
  probe: BbRuntimeProbe,
  readTask: (key: string) => Promise<string>,
  roots: readonly string[],
): Promise<z.infer<typeof waveDetailsSchema> | null> {
  const result = await probe.callPluginRpc?.("graph-studio", "getRun", { id: runId }).catch(() => null);
  const wrapped = z.object({ run: graphRunSchema }).safeParse(result);
  const graph = graphRunSchema.safeParse(wrapped.success ? wrapped.data.run : result);
  if (!graph.success || graph.data.id !== runId) return null;
  const details = { runId, status: graph.data.status, taskKey: null, directorThreadId: null, reviewRoute: null };
  const path = graph.data.input;
  const root = dirname(path);
  if (basename(path) !== "wave-input.json") return details;
  try {
    const bytes = await readArtifact(path, roots, config.maxPlanBytes);
    const input = waveInputSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (input.waveRoot !== root) return details;
    const generation = input.rerunGen;
    const statePath = join(root, generation ? `state-gen-${generation}.json` : "state.json");
    const stateRead = readArtifact(statePath, roots, config.maxStateBytes).then(async (body) => {
      const state = z.object({
        runId: z.string(), inputDigest: z.string(), reviewRoute: reviewRouteSchema.nullish(),
        nativeGenHighWater: z.number().int().nonnegative().optional(),
      }).parse(JSON.parse(body.toString("utf8")));
      if (state.runId === input.runId && state.inputDigest === sha256(bytes)) return state.reviewRoute ?? null;
      if (state.runId !== runId || state.nativeGenHighWater === undefined) return null;

      // Graph Studio binds its own run ID to a per-generation copy of the dispatched input.
      const nativePath = join(root, "graph-studio", `${runId}-gen-${state.nativeGenHighWater}.json`);
      const nativeBytes = await readArtifact(nativePath, roots, config.maxPlanBytes);
      if (state.inputDigest !== sha256(nativeBytes)) return null;
      const native = waveInputSchema.parse(JSON.parse(nativeBytes.toString("utf8")));
      return native.runId === runId && native.waveRoot === root && native.rerunGen === generation
        && native.planPath === input.planPath && native.planHash === input.planHash
        ? state.reviewRoute ?? null : null;
    }).catch(() => null);
    const taskRead = (async () => {
      if (input.planPath !== join(root, "PLAN.md")) return details;
      const plan = await readArtifact(input.planPath, roots, config.maxPlanBytes);
      if (sha256(plan) !== input.planHash) return details;
      const { planContract: { taskKey } } = wavePlanSchema.parse(parsePlanDocument(plan.toString("utf8")));
      const task = await readTask(taskKey).then((json) => taskSchema.parse(JSON.parse(json)).task).catch(() => null);
      const directorThreadId = task?.key === taskKey ? directorFromDescription(task.description ?? "") : null;
      return { ...details, taskKey, directorThreadId };
    })().catch(() => details);
    const [reviewRoute, task] = await Promise.all([stateRead, taskRead]);
    return { ...task, reviewRoute };
  } catch {
    return details;
  }
}
