import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const css = join(root, "preview/host-base.css");
const fontes = {
  "preview/fonts/inter-latin-wght-normal.woff2": {
    bytes: 48256,
    sha256: "3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62",
  },
  "preview/fonts/inter-latin-ext-wght-normal.woff2": {
    bytes: 85068,
    sha256: "34b9c504cab7a73e37b746343a449132e56cf7b5481af2cb81dc74dcff25c956",
  },
};

describe("folha de base fixada do host (bb-app@0.52.0)", () => {
  it("regista a origem, a versão e o sha256 sem caminhos privados", async () => {
    const texto = await readFile(css, "utf8");
    expect(texto.slice(0, 600)).toContain("bb-app@0.52.0");
    expect(texto.slice(0, 600)).toContain("app/dist/assets/index-oK4R9H4p.css");
    expect(texto.slice(0, 600)).toContain("18cdd17f7390f0863e82f904a77e09db114d9927c3f2e2e9d2007a1300885e75");
  });

  it("declara a ordem das camadas e o @layer base do host sem utilitários", async () => {
    const texto = await readFile(css, "utf8");
    expect(texto).toContain("@layer properties, theme, base, utilities;");
    expect(texto).toContain("@layer base{");
    expect(texto).toContain("ol,ul,menu{list-style:none}");
    expect(texto).toMatch(/button,input,select,optgroup,textarea\{[^}]*background-color:#0000/);
    expect(texto).toContain("font-family:var(--font-sans)");
    expect(texto).not.toContain("@layer utilities{");
    expect(texto).toMatch(/:root,\.light\{[^}]*--font-sans:"Inter Variable"/);
    expect(texto).toMatch(/\.dark\{[^}]*--lightningcss-dark:initial/);
  });

  it("carrega as 2 fontes Inter Variable localmente, sem URLs externas nem /assets/", async () => {
    const texto = await readFile(css, "utf8");
    const faces = texto.match(/@font-face\{[^}]*\}/g) ?? [];
    expect(faces).toHaveLength(2);
    for (const face of faces) expect(face).toContain("font-family:Inter Variable");
    expect(texto).toContain("url(./fonts/inter-latin-wght-normal.woff2)");
    expect(texto).toContain("url(./fonts/inter-latin-ext-wght-normal.woff2)");
    expect(texto).not.toMatch(/url\((?:https?:)?\/\//);
    expect(texto.replace(/^\/\*[\s\S]*?\*\//, "")).not.toContain("/assets/");
  });

  for (const [caminho, esperado] of Object.entries(fontes)) {
    it(`fonte ${caminho} é woff2 com sha256 fixado`, async () => {
      const bytes = await readFile(join(root, caminho));
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("wOF2");
      expect(bytes.length).toBe(esperado.bytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(esperado.sha256);
    });
  }

  it("não introduz fugas privadas", async () => {
    const dir = await mkdtemp(join(tmpdir(), "host-base-"));
    try {
      await mkdir(join(dir, "fonts"), { recursive: true });
      await copyFile(css, join(dir, "host-base.css"));
      for (const caminho of Object.keys(fontes)) await copyFile(join(root, caminho), join(dir, "fonts", caminho.split("/").pop()!));
      expect(await scanRepositoryForLeaks(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
