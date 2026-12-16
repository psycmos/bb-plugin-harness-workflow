import { describe, expect, it } from "vitest";
import { createHarnessStore, type KvLike } from "../src/server/storage";
import {
  createDevServerSchema,
  isValidDevServerAdapter,
  ProfileStoreV1Schema,
  DevServerSchema,
  ProfileRevisionConflictError,
  ProfileStoreInvalidError,
  type DevServerCommandAdapter,
} from "../src/server/project-profiles";

function memoryKv(): KvLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string) { return data.get(key) as T | undefined; },
    async set(key: string, value: unknown) { await Promise.resolve(); data.set(key, structuredClone(value)); },
  };
}

const SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;

/** Fixture representing an owner-approved adapter contract passed explicitly by the caller. */
const TEST_APPROVED_ADAPTER: DevServerCommandAdapter = {
  id: "fixture-dev-server-adapter-v1",
  approvedByOwner: true,
  grammars: [
    {
      program: "npm",
      args: [
        { kind: "literal", value: "run" },
        { kind: "pattern", pattern: SCRIPT_NAME_RE, description: "package.json script" },
        { kind: "literal", value: "--" },
        { kind: "literal", value: "--port" },
        { kind: "port" },
      ],
    },
    {
      program: "pnpm",
      args: [
        { kind: "literal", value: "run" },
        { kind: "pattern", pattern: SCRIPT_NAME_RE, description: "package.json script" },
        { kind: "literal", value: "--" },
        { kind: "literal", value: "--port" },
        { kind: "port" },
      ],
    },
    {
      program: "yarn",
      args: [
        { kind: "literal", value: "run" },
        { kind: "pattern", pattern: SCRIPT_NAME_RE, description: "package.json script" },
        { kind: "literal", value: "--port" },
        { kind: "port" },
      ],
    },
  ],
};

const server = (over: Record<string, unknown> = {}) => ({
  mode: "shared-singleton",
  start: { program: "npm", args: ["run", "dev", "--", "--port", "{{port}}"] },
  healthPath: "/health",
  visualProof: "composite-gate",
  domains: ["frontend"],
  ...over,
});

describe("project profile store", () => {
  it("reads an empty default when nothing is stored", async () => {
    const store = createHarnessStore(memoryKv());
    expect(await store.readProfiles()).toEqual({
      version: 1, revision: 0,
      roles: { worker: [], reviewer: [], integrator: [], planner: [] }, projects: {},
    });
  });

  it("round-trips roles and project skills without an adapter when devServer is absent", async () => {
    const store = createHarnessStore(memoryKv());
    const saved = await store.updateProfiles(0, {
      roles: { worker: ["tdd"] },
      projects: { proj_a: { skills: { always: ["x"], byDomain: { ui: ["y"] } } } },
    });
    expect(saved.revision).toBe(1);
    const read = await store.readProfiles();
    expect(read).toEqual(saved);
    expect(read.roles.worker).toEqual(["tdd"]);
    expect(read.projects.proj_a.devServer).toBeUndefined();
  });

  it("isolates stored devServer fail-closed when adapter is absent while preserving revision, roles and skills", async () => {
    const kv = memoryKv();
    const storeWithAdapter = createHarnessStore(kv, undefined, { devServerAdapter: TEST_APPROVED_ADAPTER });
    const saved = await storeWithAdapter.updateProfiles(0, {
      roles: { worker: ["tdd"] },
      projects: { proj_a: { skills: { always: ["x"], byDomain: { ui: ["y"] } }, devServer: server() } },
    });
    expect(saved.revision).toBe(1);
    const read = await storeWithAdapter.readProfiles();
    expect(read).toEqual(saved);
    expect(read.projects.proj_a.devServer?.healthPath).toBe("/health");

    // Without the bound adapter, revision, roles and skills remain readable while devServer is isolated (undefined).
    const storeWithoutAdapter = createHarnessStore(kv);
    const readWithoutAdapter = await storeWithoutAdapter.readProfiles();
    expect(readWithoutAdapter).toEqual({
      version: 1,
      revision: 1,
      roles: { worker: ["tdd"], reviewer: [], integrator: [], planner: [] },
      projects: { proj_a: { skills: { always: ["x"], byDomain: { ui: ["y"] } } } },
    });
    expect(readWithoutAdapter.projects.proj_a.devServer).toBeUndefined();

    // CAS still enforces the real stored revision (1), never accepting stale revision 0.
    await expect(storeWithoutAdapter.updateProfiles(0, { roles: { worker: ["other"] } }))
      .rejects.toBeInstanceOf(ProfileRevisionConflictError);

    // Writing a devServer without a bound adapter remains rejected fail-closed.
    await expect(storeWithoutAdapter.updateProfiles(1, {
      projects: { proj_a: { skills: { always: ["x"], byDomain: {} }, devServer: server() } },
    })).rejects.toThrow();

    // Editing roles without an adapter succeeds, keeps devServer hidden in the returned view, and preserves it in KV.
    const updatedRoles = await storeWithoutAdapter.updateProfiles(1, { roles: { worker: ["other"] } });
    expect(updatedRoles.revision).toBe(2);
    expect(updatedRoles.roles.worker).toEqual(["other"]);
    expect(updatedRoles.projects.proj_a.skills).toEqual({ always: ["x"], byDomain: { ui: ["y"] } });
    expect(updatedRoles.projects.proj_a.devServer).toBeUndefined();

    // Editing only skills of the same project without an adapter succeeds and preserves the stored devServer in KV.
    const updatedSkills = await storeWithoutAdapter.updateProfiles(2, {
      projects: { proj_a: { skills: { always: ["x", "z"], byDomain: { api: ["w"] } } } },
    });
    expect(updatedSkills.revision).toBe(3);
    expect(updatedSkills.projects.proj_a.skills).toEqual({ always: ["x", "z"], byDomain: { api: ["w"] } });
    expect(updatedSkills.projects.proj_a.devServer).toBeUndefined();

    // Reopening the same KV with the approved adapter recovers the preserved devServer intact alongside the edits.
    const restored = await storeWithAdapter.readProfiles();
    expect(restored.revision).toBe(3);
    expect(restored.roles.worker).toEqual(["other"]);
    expect(restored.projects.proj_a.skills).toEqual({ always: ["x", "z"], byDomain: { api: ["w"] } });
    expect(restored.projects.proj_a.devServer).toEqual(saved.projects.proj_a.devServer);
  });

  it("isolates devServer when a different bound adapter no longer authorizes it and allows explicit removal when authorized", async () => {
    const kv = memoryKv();
    const storeWithAdapter = createHarnessStore(kv, undefined, { devServerAdapter: TEST_APPROVED_ADAPTER });
    const saved = await storeWithAdapter.updateProfiles(0, {
      roles: { worker: ["tdd"] },
      projects: { proj_a: { skills: { always: ["x"], byDomain: {} }, devServer: server() } },
    });

    const otherAdapter: DevServerCommandAdapter = {
      id: "other-adapter-v1",
      approvedByOwner: true,
      grammars: [
        {
          program: "astro-local",
          args: [{ kind: "literal", value: "serve" }, { kind: "literal", value: "--port" }, { kind: "port" }],
        },
      ],
    };
    const storeWithOtherAdapter = createHarnessStore(kv, undefined, { devServerAdapter: otherAdapter });
    const view = await storeWithOtherAdapter.readProfiles();
    expect(view.revision).toBe(1);
    expect(view.projects.proj_a.skills).toEqual({ always: ["x"], byDomain: {} });
    expect(view.projects.proj_a.devServer).toBeUndefined();

    // Updating skills under an adapter that cannot authorize the stored devServer still preserves it.
    const afterSkillEdit = await storeWithOtherAdapter.updateProfiles(1, {
      projects: { proj_a: { skills: { always: ["x2"], byDomain: {} } } },
    });
    expect(afterSkillEdit.revision).toBe(2);
    expect(afterSkillEdit.projects.proj_a.devServer).toBeUndefined();
    expect((await storeWithAdapter.readProfiles()).projects.proj_a.devServer).toEqual(saved.projects.proj_a.devServer);

    // When the authorizing adapter is bound, omitting devServer in a project patch removes it as before.
    const removedDevServer = await storeWithAdapter.updateProfiles(2, {
      projects: { proj_a: { skills: { always: ["x2"], byDomain: {} } } },
    });
    expect(removedDevServer.revision).toBe(3);
    expect(removedDevServer.projects.proj_a.devServer).toBeUndefined();
    expect((await storeWithAdapter.readProfiles()).projects.proj_a.devServer).toBeUndefined();
  });

  it("deletes a project via null patch even without an adapter", async () => {
    const kv = memoryKv();
    const storeWithAdapter = createHarnessStore(kv, undefined, { devServerAdapter: TEST_APPROVED_ADAPTER });
    await storeWithAdapter.updateProfiles(0, {
      projects: { proj_a: { skills: { always: ["x"], byDomain: {} }, devServer: server() } },
    });

    const storeWithoutAdapter = createHarnessStore(kv);
    const next = await storeWithoutAdapter.updateProfiles(1, { projects: { proj_a: null } });
    expect(next.revision).toBe(2);
    expect(next.projects).toEqual({});
    expect((await storeWithAdapter.readProfiles()).projects).toEqual({});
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

  it("fails closed on a structurally malformed stored devServer instead of overwriting it", async () => {
    const malformedCases = [
      server({ start: { program: "npm", args: ["run", "dev"] } }), // missing {{port}}
      server({ healthPath: "http://evil.test/" }), // non-relative healthPath
      server({ mode: "per-run" }), // invalid mode
      server({ start: { program: "/usr/bin/npm", args: ["run", "dev", "--", "--port", "{{port}}"] } }), // path program
    ];
    for (const badServer of malformedCases) {
      const kv = memoryKv();
      const corrupt = {
        version: 1,
        revision: 4,
        roles: { worker: ["tdd"], reviewer: [], integrator: [], planner: [] },
        projects: { proj_a: { skills: { always: ["x"], byDomain: {} }, devServer: badServer } },
      };
      kv.data.set("harness:profiles", corrupt);
      const store = createHarnessStore(kv);
      expect((await store.readProfiles()).revision).toBe(0);
      await expect(store.updateProfiles(0, { roles: { worker: ["a"] } })).rejects.toBeInstanceOf(ProfileStoreInvalidError);
      await expect(store.updateProfiles(4, { roles: { worker: ["a"] } })).rejects.toBeInstanceOf(ProfileStoreInvalidError);
      expect(kv.data.get("harness:profiles")).toEqual(corrupt);
    }
  });

  it("resets one project in isolation and ignores a missing profile reset", async () => {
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
  const boundSchema = createDevServerSchema(TEST_APPROVED_ADAPTER);
  const ok = (v: unknown) => boundSchema.safeParse(v).success;

  it("keeps devServer unavailable when no owner-approved adapter contract is bound", async () => {
    expect(DevServerSchema.safeParse(server()).success).toBe(false);
    expect(createDevServerSchema(undefined).safeParse(server()).success).toBe(false);
    const store = createHarnessStore(memoryKv());
    await expect(store.updateProfiles(0, {
      projects: { proj_a: { skills: { always: ["x"], byDomain: {} }, devServer: server() } },
    })).rejects.toThrow();
  });

  it("keeps devServer unavailable when the adapter contract itself is unapproved or malformed", () => {
    const unapproved = { ...TEST_APPROVED_ADAPTER, approvedByOwner: false } as unknown as DevServerCommandAdapter;
    const emptyGrammars: DevServerCommandAdapter = { id: "empty", approvedByOwner: true, grammars: [] };
    const forbiddenProg: DevServerCommandAdapter = {
      id: "bad-prog",
      approvedByOwner: true,
      grammars: [{ program: "bash", args: [{ kind: "literal", value: "-c" }, { kind: "port" }] }],
    };
    const pathProg: DevServerCommandAdapter = {
      id: "path-prog",
      approvedByOwner: true,
      grammars: [{ program: "/usr/bin/npm", args: [{ kind: "port" }] }],
    };
    const missingPort: DevServerCommandAdapter = {
      id: "no-port",
      approvedByOwner: true,
      grammars: [{ program: "npm", args: [{ kind: "literal", value: "run" }] }],
    };
    const doublePort: DevServerCommandAdapter = {
      id: "two-ports",
      approvedByOwner: true,
      grammars: [{ program: "npm", args: [{ kind: "port" }, { kind: "port" }] }],
    };
    const statefulRegex: DevServerCommandAdapter = {
      id: "global-re",
      approvedByOwner: true,
      grammars: [{ program: "npm", args: [{ kind: "pattern", pattern: /^[a-z]+$/g }, { kind: "port" }] }],
    };

    for (const bad of [unapproved, emptyGrammars, forbiddenProg, pathProg, missingPort, doublePort, statefulRegex]) {
      expect(isValidDevServerAdapter(bad)).toBe(false);
      expect(createDevServerSchema(bad).safeParse(server()).success).toBe(false);
    }
  });

  it("binds validation dynamically to the grammars declared by the owner-approved adapter", () => {
    const customAdapter: DevServerCommandAdapter = {
      id: "custom-loja-local-v1",
      approvedByOwner: true,
      grammars: [
        {
          program: "astro-local",
          args: [{ kind: "literal", value: "serve" }, { kind: "literal", value: "--port" }, { kind: "port" }],
        },
      ],
    };
    const customSchema = createDevServerSchema(customAdapter);
    expect(customSchema.safeParse(server({ start: { program: "astro-local", args: ["serve", "--port", "{{port}}"] } })).success).toBe(true);
    // Programs not in this adapter (even npm) are rejected.
    expect(customSchema.safeParse(server()).success).toBe(false);
    // Reordered or extra args are rejected.
    expect(customSchema.safeParse(server({ start: { program: "astro-local", args: ["--port", "{{port}}", "serve"] } })).success).toBe(false);
  });

  it("accepts the bound adapter grammar and rejects shells, inline interpreters and ambiguous paths", () => {
    expect(ok(server())).toBe(true);
    expect(ok(server({ healthPath: "/a/b" }))).toBe(true);
    expect(ok(server({ start: { program: "bash", args: ["-c", "x", "{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "node", args: ["-e", "1", "{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "/usr/bin/npm", args: ["{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "curl", args: ["{{port}}"] } }))).toBe(false);
    expect(ok(server({ start: { program: "npm", args: ["run", "../x", "--", "--port", "{{port}}"] } }))).toBe(false);
  });

  it("enforces the complete bound adapter grammar without allowing unlisted runners or extra flags", () => {
    const P = "{{port}}";
    const start = (program: string, args: string[]) => server({ start: { program, args } });
    // Grammars declared in TEST_APPROVED_ADAPTER.
    expect(ok(start("npm", ["run", "dev", "--", "--port", P]))).toBe(true);
    expect(ok(start("pnpm", ["run", "dev:web", "--", "--port", P]))).toBe(true);
    expect(ok(start("yarn", ["run", "dev", "--port", P]))).toBe(true);
    // Program not in TEST_APPROVED_ADAPTER (even bun) is rejected.
    expect(ok(start("bun", ["run", "dev", "--port", P]))).toBe(false);
    // Arbitrary code launchers and subcommands are rejected.
    expect(ok(start("node", ["server.js", "--port", P]))).toBe(false);
    expect(ok(start("npx", ["some-pkg", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["exec", "evil", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["install", "evil", "--port", P]))).toBe(false);
    expect(ok(start("pnpm", ["dlx", "evil", "--port", P]))).toBe(false);
    // Extra or reordered arguments, option-like scripts and flag injection.
    expect(ok(start("npm", ["run", "dev", "--", "--port", P, "--host", "0.0.0.0"]))).toBe(false);
    expect(ok(start("npm", ["run", "dev", "--", "--host", "0.0.0.0", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "--prefix", "/x", "dev", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "-ddd", "--", "--port", P]))).toBe(false);
    expect(ok(start("npm", ["run", "dev", "--port", P]))).toBe(false);
    expect(ok(start("yarn", ["run", "dev", "--", "--port", P]))).toBe(false);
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

  it("treats an absent devServer as off and enforces strict profile objects", () => {
    expect(ProfileStoreV1Schema.safeParse({
      version: 1, revision: 0, roles: { worker: [], reviewer: [], integrator: [], planner: [] },
      projects: { a: { skills: { always: [], byDomain: {} } } },
    }).success).toBe(true);
    expect(ProfileStoreV1Schema.safeParse({
      version: 1, revision: 0, roles: { worker: [""], reviewer: [], integrator: [], planner: [] },
      projects: {},
    }).success).toBe(false);
  });
});
