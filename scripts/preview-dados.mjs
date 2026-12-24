import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Directório por omissão dos dados gravados: fora da árvore verificada (os.tmpdir()),
 * um por árvore. Recusa configuração duvidosa; nunca cai para dentro da raiz.
 */
export function dadosDirPadrao(raiz, config) {
  const dados = config?.dados;
  const prefixo = dados?.prefixoTmp;
  const dir = dados?.dir;
  if (typeof prefixo !== "string" || prefixo === "" || /[\\/]/.test(prefixo) || prefixo.includes("..")) {
    throw new Error("preview: dados.prefixoTmp tem de ser um nome simples, sem separadores.");
  }
  if (typeof dir !== "string" || dir === "" || isAbsolute(dir) || /^[a-zA-Z]:/.test(dir) || dir.split(/[\\/]/).includes("..")) {
    throw new Error("preview: dados.dir tem de ser relativo e sem '..'.");
  }
  const hash = createHash("sha1").update(resolve(raiz)).digest("hex").slice(0, 12);
  return join(tmpdir(), `${prefixo}-${hash}`, dir);
}
