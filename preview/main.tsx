import { createRoot } from "react-dom/client";
import "../app";
import { getRegisteredPanel } from "./sdk-shim";

const params = new URLSearchParams(window.location.search);
const cenario = params.get("cenario") || "normal";
const tema = params.get("tema") === "light" ? "light" : "dark";
const separador = params.get("separador");

(window as unknown as { __PREVIEW_CENARIO__: string }).__PREVIEW_CENARIO__ = cenario;
document.documentElement.classList.toggle("dark", tema === "dark");

const registo = getRegisteredPanel();
if (!registo) throw new Error("Pré-visualização: nenhum painel registado por app.tsx");
const Painel = registo.component;

const raiz = document.getElementById("raiz");
if (!raiz) throw new Error("Pré-visualização: #raiz em falta");
createRoot(raiz).render(
  <div data-bb-plugin="harness-workflow" className="h-full w-full">
    <Painel />
  </div>,
);

if (separador) {
  const aplicar = (): boolean => {
    const alvo = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (t) => t.id === `tab-${separador}` || t.id === separador,
    );
    if (!alvo) return false;
    alvo.click();
    return true;
  };
  if (!aplicar()) {
    const observador = new MutationObserver(() => {
      if (aplicar()) observador.disconnect();
    });
    observador.observe(document.body, { childList: true, subtree: true });
  }
}
