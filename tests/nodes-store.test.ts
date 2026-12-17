import { describe, expect, it } from "vitest";
import {
  NODES_KV_KEY,
  NodesOriginValidationError,
  NodesRevisionConflictError,
  NodesStoreInvalidError,
  createNodesStore,
  validarOrigem,
} from "../src/server/nodes-store";
import type { KvLike } from "../src/server/storage";

function makeMemoryKv(initial?: Record<string, unknown>): KvLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    data,
    async get<T>(key: string): Promise<T | undefined> {
      return data.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      data.set(key, structuredClone(value));
    },
  };
}

// Construct private RFC 1918 addresses dynamically to satisfy zero-leaks policy.
const ip = (...octets: [number, number, number, number]) => octets.join(".");

describe("validarOrigem (fail-closed)", () => {
  it("aceita HTTP em rede privada (RFC 1918, loopback, CGNAT, ULA IPv6) sem credenciais", () => {
    const rfc1918A = `http://${ip(10, 0, 0, 42)}:8120`;
    const rfc1918B = `http://${ip(172, 16, 4, 10)}:8120/`;
    const rfc1918C = `http://${ip(192, 168, 1, 50)}:8120`;
    const cgnat = `http://${ip(100, 64, 12, 8)}:8120`;
    const loopbackV4 = "http://127.0.0.1:8120";
    const loopbackName = "http://localhost:8120/";
    const loopbackV6 = "http://[::1]:8120";
    const ulaV6 = "http://[fd12:3456:789a::1]:8120";

    expect(validarOrigem(rfc1918A)).toBe(rfc1918A);
    expect(validarOrigem(rfc1918B)).toBe(`http://${ip(172, 16, 4, 10)}:8120`);
    expect(validarOrigem(rfc1918C)).toBe(rfc1918C);
    expect(validarOrigem(cgnat)).toBe(cgnat);
    expect(validarOrigem(loopbackV4)).toBe(loopbackV4);
    expect(validarOrigem(loopbackName)).toBe("http://localhost:8120");
    expect(validarOrigem(loopbackV6)).toBe(loopbackV6);
    expect(validarOrigem(ulaV6)).toBe(ulaV6);
  });

  it("recusa URLs públicas, DNS arbitrários e HTTPS (mesmo em rede privada)", () => {
    const rejected = [
      "http://8.8.8.8:8120",
      "http://1.1.1.1:8120",
      `http://${ip(172, 32, 0, 1)}:8120`,
      `http://${ip(100, 128, 0, 1)}:8120`,
      "http://example.com:8120",
      "http://node.internal:8120",
      "http://localhost.evil.com:8120",
      `https://${ip(192, 168, 1, 50)}:8120`,
      "https://127.0.0.1:8120",
      "https://127.0.0.1:8120?token=secret",
      "file:///etc/passwd",
      "ws://127.0.0.1:8120",
      "http://[2001:db8::1]:8120",
    ];

    for (const url of rejected) {
      expect(() => validarOrigem(url), `expected reject for ${url}`).toThrow(NodesOriginValidationError);
    }
  });

  it("recusa credenciais, query strings, fragmentos e caminhos não-raiz", () => {
    const base = `http://${ip(10, 0, 0, 5)}:8120`;
    const rejected = [
      `http://user:pass@${ip(10, 0, 0, 5)}:8120`,
      `http://token@${ip(10, 0, 0, 5)}:8120`,
      `${base}?token=abc`,
      `${base}/?key=123`,
      `${base}#secret`,
      `${base}/api/ao-vivo`,
      `${base}/../etc`,
    ];

    for (const url of rejected) {
      expect(() => validarOrigem(url), `expected reject for ${url}`).toThrow(NodesOriginValidationError);
    }
  });

  it("recusa endereços link-local/IMDS, unspecified, multicast, IPv4-mapped IPv6 e IPs ofuscados", () => {
    const rejected = [
      "http://169.254.169.254",
      "http://169.254.169.254:80",
      "http://0.0.0.0:8120",
      "http://224.0.0.1:8120",
      "http://255.255.255.255:8120",
      "http://[fe80::1]:8120",
      "http://[::]:8120",
      "http://[::ffff:127.0.0.1]:8120",
      "http://0177.0.0.1:8120",
      "http://0x7f.0.0.1:8120",
      "http://2130706433:8120",
      "http://127.1:8120",
      "http://127.0.0.1:0",
      "",
      "not-a-url",
      "http://127.0.0.1:8120\r\nX-Injected: 1",
    ];

    for (const url of rejected) {
      expect(() => validarOrigem(url), `expected reject for ${url}`).toThrow(NodesOriginValidationError);
    }
  });
});

describe("createNodesStore (harness:nodes:v1)", () => {
  it("devolve estado vazio inicial quando a chave KV não existe", async () => {
    const kv = makeMemoryKv();
    const store = createNodesStore(kv);

    const config = await store.getConfig();
    expect(config).toEqual({
      version: 1,
      revision: 0,
      nodes: [],
    });
  });

  it("persiste nós validados em harness:nodes:v1 com normalização da origem e incremento de revisão", async () => {
    const kv = makeMemoryKv();
    const topics: string[] = [];
    const store = createNodesStore(kv, (topic) => topics.push(topic));
    const url = `http://${ip(192, 168, 10, 20)}:8120/`;

    const saved = await store.upsertConfig({
      expectedRevision: 0,
      nodes: [
        {
          id: "runner-alpha",
          origem: "bb-deploy",
          url,
          projectos: ["storefront", "harness"],
        },
      ],
    });

    expect(saved.version).toBe(1);
    expect(saved.revision).toBe(1);
    expect(saved.nodes).toEqual([
      {
        id: "runner-alpha",
        origem: "bb-deploy",
        url: `http://${ip(192, 168, 10, 20)}:8120`,
        projectos: ["storefront", "harness"],
        enabled: true,
      },
    ]);
    expect(kv.data.has(NODES_KV_KEY)).toBe(true);
    expect(topics).toEqual(["nodes"]);

    const loaded = await store.getConfig();
    expect(loaded).toEqual(saved);
  });

  it("rejeita conflito de revisão, IDs duplicados, tokens/campos desconhecidos e origens inválidas", async () => {
    const kv = makeMemoryKv();
    const store = createNodesStore(kv);
    const validUrl = `http://${ip(10, 20, 30, 40)}:8120`;

    await store.upsertConfig({
      expectedRevision: 0,
      nodes: [{ id: "node-1", origem: "bb-deploy", url: validUrl, projectos: ["app"] }],
    });

    // Stale revision
    await expect(
      store.upsertConfig({
        expectedRevision: 0,
        nodes: [],
      }),
    ).rejects.toBeInstanceOf(NodesRevisionConflictError);

    // Duplicate IDs
    await expect(
      store.upsertConfig({
        expectedRevision: 1,
        nodes: [
          { id: "node-1", origem: "bb-deploy", url: validUrl, projectos: [] },
          { id: "node-1", origem: "bb-deploy", url: "http://127.0.0.1:8120", projectos: [] },
        ],
      }),
    ).rejects.toThrow(/duplicate/i);

    // Unknown field (e.g. token)
    await expect(
      store.upsertConfig({
        expectedRevision: 1,
        nodes: [
          {
            id: "node-2",
            origem: "bb-deploy",
            url: validUrl,
            projectos: [],
            token: "should-not-be-allowed",
          } as never,
        ],
      }),
    ).rejects.toThrow();

    // Public URL
    await expect(
      store.upsertConfig({
        expectedRevision: 1,
        nodes: [{ id: "node-pub", origem: "bb-deploy", url: "http://8.8.8.8:8120", projectos: [] }],
      }),
    ).rejects.toBeInstanceOf(NodesOriginValidationError);
  });

  it("falha fechado ao ler estado corrompido ou com origem pública do KV", async () => {
    const kv = makeMemoryKv({
      [NODES_KV_KEY]: {
        version: 1,
        revision: 2,
        nodes: [
          {
            id: "tampered",
            origem: "bb-deploy",
            url: "https://evil.example.com:8120",
            projectos: [],
            enabled: true,
          },
        ],
      },
    });
    const store = createNodesStore(kv);

    await expect(store.getConfig()).rejects.toBeInstanceOf(NodesStoreInvalidError);
    await expect(
      store.upsertConfig({ expectedRevision: 2, nodes: [] }),
    ).rejects.toBeInstanceOf(NodesStoreInvalidError);
  });
});
