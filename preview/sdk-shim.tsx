// Shim do `@get-bb/plugin-sdk/app` para a pré-visualização fora do BB.
// `useRpc` lê dados gravados; nada é escrito e nada é inventado.
import { useEffect, type ReactNode } from "react";

interface NavPanelRegistration {
  id: string;
  title: string;
  icon?: string;
  path?: string;
  component: () => ReactNode;
}

interface PreviewApp {
  slots: { navPanel: (registration: NavPanelRegistration) => void };
}

interface RecordedScenario {
  metodos?: Record<string, Record<string, unknown>>;
}

const MSG_WRITE_DISABLED = "Pré-visualização: gravações desligadas";
const LOCALES = ["pt", "en"] as const;
type PreviewLocale = (typeof LOCALES)[number];

let registeredPanel: NavPanelRegistration | null = null;
let memoryLocale: PreviewLocale | null = null;
const cache = new Map<string, Promise<unknown>>();

export function definePluginApp(setup: (app: PreviewApp) => void): (app?: PreviewApp) => void {
  const run = (app?: PreviewApp) => {
    const target: PreviewApp = app ?? {
      slots: { navPanel: (registration) => { registeredPanel = registration; } },
    };
    setup(target);
  };
  run();
  return run;
}

export function getRegisteredPanel(): NavPanelRegistration | null {
  return registeredPanel;
}

/** JSON estável: chaves de objectos ordenadas; ausente conta como null. */
export function chaveEstavel(input: unknown): string {
  const normalise = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalise);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, normalise(v)]),
      );
    }
    return value;
  };
  return JSON.stringify(normalise(input ?? null));
}

function loadJson<T>(url: string): Promise<T> {
  let pending = cache.get(url);
  if (pending === undefined) {
    pending = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`Pré-visualização: ${url} indisponível (${response.status})`);
      return response.json();
    });
    pending.catch(() => cache.delete(url));
    cache.set(url, pending);
  }
  return pending as Promise<T>;
}

function scenarioName(): string {
  const value = (window as unknown as { __PREVIEW_CENARIO__?: unknown }).__PREVIEW_CENARIO__;
  return typeof value === "string" && value !== "" ? value : "normal";
}

function urlLocale(): PreviewLocale | null {
  const value = new URLSearchParams(window.location.search).get("locale");
  return (LOCALES as readonly string[]).includes(value ?? "") ? (value as PreviewLocale) : null;
}

function isRefusal(value: unknown): boolean {
  return value !== null && typeof value === "object" && "inputRecusado" in (value as object);
}

async function call(method: string, input?: unknown): Promise<unknown> {
  if (method === "set_locale") {
    const next = (input as { locale?: unknown } | null)?.locale;
    if ((LOCALES as readonly string[]).includes(String(next))) memoryLocale = next as PreviewLocale;
    return { locale: memoryLocale ?? urlLocale() };
  }
  const config = await loadJson<{ metodosEscrita?: string[] }>("./preview.config.json");
  if ((config.metodosEscrita ?? []).includes(method)) throw new Error(MSG_WRITE_DISABLED);
  const scenario = await loadJson<RecordedScenario>(`./dados/${scenarioName()}.json`);
  const byKey = scenario.metodos?.[method];
  const key = chaveEstavel(input);
  if (byKey === undefined || !Object.prototype.hasOwnProperty.call(byKey, key)) {
    throw new Error(`Pré-visualização: sem dado gravado para ${method}`);
  }
  const recorded = byKey[key];
  if (isRefusal(recorded)) throw new Error(String((recorded as { inputRecusado: unknown }).inputRecusado));
  if (method === "get_overview" && recorded !== null && typeof recorded === "object") {
    const locale = memoryLocale ?? urlLocale();
    if (locale !== null) return { ...(recorded as object), locale };
  }
  return recorded;
}

const rpc = { call };

export function useRpc<_Contract = unknown>(): { call: (method: string, input?: unknown) => Promise<never> } {
  return rpc as { call: (method: string, input?: unknown) => Promise<never> };
}

const previewNavigation = { toThread: (_threadId: string) => undefined };

export function useBbNavigate() {
  return previewNavigation;
}

export function useRealtime(_channel: string, _handler: (payload: unknown) => void): void {
  useEffect(() => () => undefined, []);
}

/** O host entrega os ícones; fora do BB fica um marcador neutro com o nome do ícone. */
export function experimental_Icon(props: { name?: string; className?: string }) {
  return <span aria-hidden="true" data-icon={props.name} className={props.className} />;
}
export type ExperimentalIconProps = { name?: string; className?: string };
