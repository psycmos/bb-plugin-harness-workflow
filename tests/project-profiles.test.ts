import { describe, expect, it } from "vitest";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import { ProfileStoreV1Schema, DevServerSchema, ProfileRevisionConflictError, ProfileStoreInvalidError } from "../src/server/project-profiles";

function memoryKv(): KvLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string) { return data.get(key) as T | undefined; },
    async set(key: string, value: unknown) { await Promise.resolve(); data.set(key, structuredClone(value)); },
  };
}
const server = (over: Record<string, unknown> = {}) => ({
  mode: "shared-singleton", start: { program: "npm", args: ["run", "dev", "--", "--port", "{{port}}"] },
  healthPath: "/health", visualProof: "composite-gate", domains: ["frontend"], ...over,
});

describe("project profile store", () => {
  it("reads an empty default when nothing is stored", async () => {
    const store = createHarnessStore(memoryKv());
    expect(await store.readProfiles()).toEqual({
      version: 1, revision: 0,
      roles: { worker: [], reviewer: [], integrator: [], planner: [] }, projects: {},
    });
  });

  it("round-trips roles and project profiles and bumps the revision", async () => {
    const store = createHarnessStore(memoryKv());
    const saved = await store.updateProfiles(0, {
      roles: { worker: ["tdd"] },
      projects: { proj_a: { skills: { always: ["x"], byDomain: { ui: ["y"] } }, devServer: server() } },
    });
    expect(saved.revision).toBe(1);
    const read = await store.readProfiles();
    expect(read).toEqual(saved);
    expect(read.roles.worker).toEqual(["tdd"]);
    expect(read.projects.proj_a.devServer?.healthPath).toBe("/health");
  });

  it("makes the second of two editors with the same revision lose without overwriting", async () => {
    const store = createHarnessStore(memoryKv());
    const results = await Promise.allSettled([
      store.updateProfiles(0, { roles: { worker: ["a"] } }),
      store.updateProfiles(0, { roles: { worker: ["b"] } }),
    ]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ProfileRevisionConflictError);
    expect((await store.readProfiles()).roles.worker).toEqual(["a"]);
  });

  it("fails closed on an invalid stored value instead of overwriting it", async () => {
    const kv = memoryKv();
    kv.data.set("harness:profiles", { version: 7 });
    const store = createHarnessStore(kv);
    expect((await store.readProfiles()).revision).toBe(0);
    await expect(store.updateProfiles(0, { roles: { worker: ["a"] } })).rejects.toBeInstanceOf(ProfileStoreInvalidError);
    expect(kv.data.get("harness:profiles")).toEqual({ version: 7 });
  });

  it("resets one project in isolation and rejects a missing profile reset silently", async () => {
    const store = createHarnessStore(memoryKv());
    await store.updateProfiles(0, { projects: {
      a: { skills: { always: ["1"], byDomain: {} } }, b: { skills: { always: ["2"], byDomain: {} } },
    } });
    const next = await store.updateProfiles(1, { projects: { a: null, missing: null } });
    expect(Object.keys(next.projects)).toEqual(["b"]);
  });

  it("rejects values above the KV limit without writing", async () => {
    const kv = memoryKv();
    const store = createHarnessStore(kv);
    const big = Array.from({ length: 2000 }, (_, i) => `skill-${i}-${"x".repeat(150)}`);
    await expect(store.updateProfiles(0, { roles: { worker: big } })).rejects.toThrow();
    expect(kv.data.has("harness:profiles")).toBe(false);
  });

  it("leaves team cascades, discovery and release train keys untouched", async () => {
    const kv = memoryKv();
    kv.data.set("harness:team", { cascadeRevision: 3 });
    kv.data.set("harness:release-train:config", { sentinel: true });
    const store = createHarnessStore(kv);
    await store.updateProfiles(0, { roles: { worker: ["a"] } });
    expect(kv.data.get("harness:team")).toEqual({ cascadeRevision: 3 });
    expect(kv.data.get("harness:release-train:config")).toEqual({ sentinel: true });
  });
});

describe("devServer validation", () => {
  const ok = (v: unknown) => DevServerSchema.safeParse(v).success;
  it("accepts the approved shape", () => {
    expect(ok(server())).toBe(true);
    expect(ok(server({ healthPath: "/a/b" }))).toBe(true);
  });
  it("rejects shells, inline interpreters and ambiguous paths", () => {
    expect(ok(server({ start: { program: "bash", args: ["-c", "x", "{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "node", args: ["-e", "1", "{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "/usr/bin/npm", args: ["{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "curl", args: ["{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "npm", args: ["run", "../x", "{{port}}"] } }))).toBe(false);
  });
  it("enforces the full adapter contract: package-manager script runner only", () => {
    const P = "{{port}}";
    const start = (program: string, args: string[]) => server({ start: { program, args } });
    // Approved shapes per runner.
    expect(ok(start("npm", ["run", "dev", "--", "--port", P]))).toBe(true);
    expect(ok(start("pnpm", ["run", "dev:web", "--", "--port", P]))).toBe(true);
    expect(ok(start("yarn", ["run", "dev", "--port", P]))).toBe(true);
    expect(ok(start("bun", ["run", "dev", "--port", P]))).toBe(true);
    // Arbitrary code launchers and subcommands are not part of the adapter.
    expect(ok(start("node", ["server.js", "--port", P]))).toBe(false);
    expect(ok(start("node", ["--port", P]))).toBe(false);
    expect(ok(start("npx", ["some-pkg", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["exec", "evil", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["install", "evil", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["x", "--port", P]))).toBe(false);
    expect(ok(start("pnpm", ["dlx", "evil", "--port", P]))).toBe(false);
    expect(ok(start("bun", ["x", "evil", "--port", P]))).toBe(false);
    // Extra or reordered arguments, option-like scripts and flag injection.
    expect(ok(start("npm", ["run", "dev", "--", "--port", P, "--host", "0.0.0.0"]))).toBe(false);
    expect(ok(start("npm", ["run", "dev", "--", "--host", "0.0.0.0", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "--prefix", "/x", "dev", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "-ddd", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "dev", "--port", P]))).toBe(false);
    expect(ok(start("yarn", ["run", "dev", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "dev", "--", "--port", P, "--"]))).toBe(false);
  });
  it("requires exactly one standalone {{port}} argument", () => {
    expect(ok(server({ start: { program: "npm", args: ["run", "dev"] } }))).toBe(false);
    expect(ok(server({ start: { program: "npm", args: ["{{port}}", "{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "npm", args: ["--port={{port}}"] } }))).toBe(false);
  });
  it("rejects absolute URLs and non-relative health paths", () => {
    for (const healthPath of ["http://evil.test/", "//evil.test/x", "health", "/h?x=1", "/h#f", "/a/../b", "/h\\x", ""]) {
      expect(ok(server({ healthPath }))).toBe(false);
    }
  });
  it("rejects extra keys, free env and other modes", () => {
    expect(ok(server({ env: { A: "1" } }))).toBe(false);
    expect(ok(server({ mode: "per-run" }))).toBe(false);
    expect(ok(server({ visualProof: "none" }))).toBe(false);
    expect(ok(server({ url: "http://x" }))).toBe(false);
  });
  it("treats an absent devServer as off and strict profile objects", () => {
    expect(ProfileStoreV1Schema.safeParse({ version: 1, revision: 0, roles: { worker: [], reviewer: [], integrator: [], planner: [] }, projects: { a: { skills: { always: [], byDomain: {} } } } }).success).toBe(true);
    expect(ProfileStoreV1Schema.safeParse({ version: 1, revision: 0, roles: { worker: [""], reviewer: [], integrator: [], planner: [] }, projects: {} }).success).toBe(false);
  });
});
