// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@get-bb/plugin-sdk/app", () => import("../preview/sdk-shim"));

const WRITE_TEXT = "Pré-visualização: gravações desligadas";
const CENARIO = "teste";

const fixture = {
  cenario: CENARIO,
  metodos: {
    get_overview: { "null": { locale: "pt", modelsCount: 3, integrations: [], alerts: [], mode: "standalone" } },
    get_thing: { '{"a":1,"b":2}': { ok: true } },
    get_refused: { "null": { inputRecusado: "esperava null" } },
  },
};
const config = { metodosEscrita: ["team_set_execution_policy"] };

function setUrl(search: string) {
  window.history.replaceState(null, "", `/${search}`);
}

beforeEach(() => {
  (window as unknown as { __PREVIEW_CENARIO__: string }).__PREVIEW_CENARIO__ = CENARIO;
  setUrl("");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = url.includes(`dados/${CENARIO}.json`) ? fixture : url.includes("preview.config.json") ? config : null;
    return body === null
      ? ({ ok: false, status: 404, json: async () => ({}) } as Response)
      : ({ ok: true, status: 200, json: async () => body } as Response);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function shim() {
  return await import("../preview/sdk-shim");
}

describe("preview SDK shim", () => {
  it("definePluginApp guarda o painel registado", async () => {
    const { definePluginApp, getRegisteredPanel } = await shim();
    const component = () => null;
    definePluginApp((app: any) => app.slots.navPanel({ id: "x", title: "X", icon: "Workflow", path: "x", component }));
    expect(getRegisteredPanel()?.component).toBe(component);
  });

  it("useRpc lê o dado gravado por chave estável do input", async () => {
    const { useRpc } = await shim();
    const rpc = (useRpc as any)();
    await expect(rpc.call("get_thing", { b: 2, a: 1 })).resolves.toEqual({ ok: true });
  });

  it("método de escrita rejeita com a mensagem de gravações desligadas", async () => {
    const { useRpc } = await shim();
    await expect((useRpc as any)().call("team_set_execution_policy", { reset: true })).rejects.toThrow(WRITE_TEXT);
  });

  it("método sem dado gravado rejeita com o nome do método", async () => {
    const { useRpc } = await shim();
    await expect((useRpc as any)().call("nao_existe", null)).rejects.toThrow("nao_existe");
    await expect((useRpc as any)().call("get_thing", { a: 9 })).rejects.toThrow("get_thing");
  });

  it("preserva a recusa do contrato gravada", async () => {
    const { useRpc } = await shim();
    await expect((useRpc as any)().call("get_refused", null)).rejects.toThrow("esperava null");
  });

  it("?locale=en e ?locale=pt sobrepõem get_overview; valor inválido é ignorado", async () => {
    const { useRpc } = await shim();
    setUrl("?locale=en");
    await expect((useRpc as any)().call("get_overview", null)).resolves.toMatchObject({ locale: "en", modelsCount: 3 });
    setUrl("?locale=pt");
    await expect((useRpc as any)().call("get_overview", null)).resolves.toMatchObject({ locale: "pt", modelsCount: 3 });
    setUrl("?locale=xx");
    await expect((useRpc as any)().call("get_overview", null)).resolves.toMatchObject({ locale: "pt", modelsCount: 3 });
  });

  it("set_locale só guarda em memória, sem escrita real", async () => {
    const { useRpc } = await shim();
    const rpc = (useRpc as any)();
    await expect(rpc.call("set_locale", { locale: "en" })).resolves.toEqual({ locale: "en" });
    await expect(rpc.call("get_overview", null)).resolves.toMatchObject({ locale: "en" });
    expect((fetch as any).mock.calls.every(([u]: [string]) => !u.includes("set_locale"))).toBe(true);
  });

  it("useRealtime é no-op com cleanup", async () => {
    const { useRealtime } = await shim();
    const handler = vi.fn();
    function Probe() {
      (useRealtime as any)("harness-changed", handler);
      return null;
    }
    const view = render(<Probe />);
    view.unmount();
    expect(handler).not.toHaveBeenCalled();
  });

  it("monta o painel real de app.tsx e mostra o separador Equipa & Templates e o nome do método em falta", async () => {
    setUrl("?locale=en");
    const { getRegisteredPanel } = await shim();
    await import("../app");
    const Panel = getRegisteredPanel()!.component as () => JSX.Element;
    render(<Panel />);
    const tab = await screen.findByRole("tab", { name: /Team & Templates/ });
    fireEvent.click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.body.textContent).toMatch(/Pré-visualização: sem dado gravado para [a-z_]+/));
  });
});
