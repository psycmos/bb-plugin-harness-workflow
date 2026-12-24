import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const raiz = fileURLToPath(new URL("..", import.meta.url));

type Preview = {
  construir: (o: { outDir: string; variante?: string; cssPath?: string; variantesDir?: string }) => Promise<{ ficheiros: string[] }>;
  gerarCss: (o: { raiz?: string; env?: NodeJS.ProcessEnv }) => Promise<void>;
};

async function carregar(): Promise<Preview> {
  return (await import("../scripts/preview.mjs")) as unknown as Preview;
}

async function jsDe(dir: string): Promise<string> {
  const assets = join(dir, "assets");
  const nomes = (await readdir(assets)).filter((n) => n.endsWith(".js"));
  const partes = await Promise.all(nomes.map((n) => readFile(join(assets, n), "utf8")));
  return partes.join("\n");
}

async function bbFalso(dir: string, origem: string): Promise<{ bin: string; registo: string }> {
  const registo = join(dir, "chamadas.log");
  const bin = join(dir, "bb");
  const lista = JSON.stringify({ plugins: [{ id: "harness-workflow", source: `path:${origem}`, rootDir: origem }] });
  await writeFile(
    bin,
    `#!/usr/bin/env node\nconst fs=require("node:fs");\nconst a=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(registo)}, a.join(" ")+"\\n");\nif(a[0]==="plugin"&&a[1]==="list"){process.stdout.write(${JSON.stringify(lista)});}\n`,
  );
  await chmod(bin, 0o755);
  return { bin, registo };
}

describe("preview: construção da página com o shim", () => {
  let tmp = "";
  let css = "";
  let preview: Preview;

  beforeAll(async () => {
    preview = await carregar();
    tmp = await mkdtemp(join(tmpdir(), "preview-build-"));
    css = join(tmp, "app.css");
    await writeFile(css, ".x{color:red}\n");
  });
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("constrói index.html + JS e o alias troca o SDK real pelo shim", async () => {
    const out = join(tmp, "out-base");
    await preview.construir({ outDir: out, cssPath: css });
    expect(existsSync(join(out, "index.html"))).toBe(true);
    expect(existsSync(join(out, "app.css"))).toBe(true);
    const js = await jsDe(out);
    expect(js.length).toBeGreaterThan(1000);
    expect(js).not.toContain("useRpc is not available");
    expect(js).toContain("Pré-visualização: gravações desligadas");
  }, 120_000);

  it("falha com instrução quando falta dist/app.css", async () => {
    await expect(preview.construir({ outDir: join(tmp, "out-semcss"), cssPath: join(tmp, "nao-existe.css") })).rejects.toThrow(/preview --css/);
  });

  it("destino personalizado não vazio sem marca: recusa e preserva o ficheiro sentinela", async () => {
    const alheio = join(tmp, "alheio");
    await mkdir(alheio, { recursive: true });
    await writeFile(join(alheio, "sentinela.txt"), "nao-apagar");
    await expect(preview.construir({ outDir: alheio, cssPath: css })).rejects.toThrow(/recus/i);
    expect(await readFile(join(alheio, "sentinela.txt"), "utf8")).toBe("nao-apagar");
  });

  it("destino dedicado construído antes é limpo e reconstruído", async () => {
    const ded = join(tmp, "dedicado");
    await preview.construir({ outDir: ded, cssPath: css });
    await writeFile(join(ded, "velho.txt"), "x");
    await preview.construir({ outDir: ded, cssPath: css });
    expect(existsSync(join(ded, "velho.txt"))).toBe(false);
    expect(existsSync(join(ded, "index.html"))).toBe(true);
  }, 120_000);

  it("variante inexistente falha", async () => {
    const vd = join(tmp, "variantes-vazias");
    await mkdir(vd, { recursive: true });
    await expect(preview.construir({ outDir: join(tmp, "o1"), cssPath: css, variante: "zz", variantesDir: vd })).rejects.toThrow(/variante/i);
  });

  it("variante com ficheiro que não corresponde a módulo de produto falha", async () => {
    const vd = join(tmp, "variantes-mau");
    await mkdir(join(vd, "a/src/ui"), { recursive: true });
    await writeFile(join(vd, "a/src/ui/NaoExiste.tsx"), "export default 1;\n");
    await expect(preview.construir({ outDir: join(tmp, "o2"), cssPath: css, variante: "a", variantesDir: vd })).rejects.toThrow(/NaoExiste/);
  });

  it("variante substitui o módulo de produto com o mesmo caminho relativo", async () => {
    const vd = join(tmp, "variantes-ok");
    await mkdir(join(vd, "a/src/ui"), { recursive: true });
    const orig = await readFile(join(raiz, "src/ui/CascadeEditor.tsx"), "utf8");
    const nomes = [...orig.matchAll(/export (?:default )?(?:function|const) (\w+)/g)].map((m) => m[1]);
    expect(nomes.length).toBeGreaterThan(0);
    const exportsFalsos = nomes.map((n) => `export const ${n} = () => "MARCADOR_VARIANTE_A";`).join("\n");
    await writeFile(join(vd, "a/src/ui/CascadeEditor.tsx"), exportsFalsos + "\n");
    const out = join(tmp, "out-a");
    await preview.construir({ outDir: out, cssPath: css, variante: "a", variantesDir: vd });
    expect(await jsDe(out)).toContain("MARCADOR_VARIANTE_A");
  }, 120_000);
});

describe("preview --css: guarda da origem do plugin instalado", () => {
  let tmp = "";
  let preview: Preview;
  beforeAll(async () => {
    preview = await carregar();
    tmp = await mkdtemp(join(tmpdir(), "preview-css-"));
  });
  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("origem igual à pasta de build: recusa e nunca chama build", async () => {
    const real = await realpath(raiz);
    const { bin, registo } = await bbFalso(tmp, real);
    await expect(preview.gerarCss({ raiz, env: { ...process.env, PATH: `${dirname(bin)}:${process.env.PATH}`, BB_CLI: bin } })).rejects.toThrow(/^(?!.*guarda-escritas-vivas)(?=[\s\S]*recus)/is);
    const log = existsSync(registo) ? await readFile(registo, "utf8") : "";
    expect(log).not.toMatch(/plugin build/);
    expect(log).not.toMatch(/reload/);
  });

  it("origem inexistente (realpath falha): recusa e nunca chama build", async () => {
    const t4 = await mkdtemp(join(tmpdir(), "preview-css4-"));
    try {
      const { bin, registo } = await bbFalso(t4, join(t4, "nao-existe"));
      await expect(preview.gerarCss({ raiz, env: { ...process.env, PATH: `${dirname(bin)}:${process.env.PATH}`, BB_CLI: bin } })).rejects.toThrow(/^(?!.*guarda-escritas-vivas)(?=[\s\S]*recus)/is);
      const log = existsSync(registo) ? await readFile(registo, "utf8") : "";
      expect(log).not.toMatch(/plugin build/);
    } finally {
      await rm(t4, { recursive: true, force: true });
    }
  });

  it("origem ilegível: recusa (fail-closed)", async () => {
    const t2 = await mkdtemp(join(tmpdir(), "preview-css2-"));
    try {
      await writeFile(join(t2, "bb"), "#!/bin/sh\necho nao-json\n");
      await chmod(join(t2, "bb"), 0o755);
      await expect(preview.gerarCss({ raiz, env: { ...process.env, PATH: `${t2}:${process.env.PATH}`, BB_CLI: join(t2, "bb") } })).rejects.toThrow(/^(?!.*guarda-escritas-vivas)(?=[\s\S]*recus)/is);
    } finally {
      await rm(t2, { recursive: true, force: true });
    }
  });

  it("origem diferente: chama build uma vez e nunca reload", async () => {
    const t3 = await mkdtemp(join(tmpdir(), "preview-css3-"));
    try {
      const outro = join(t3, "outro-checkout");
      await mkdir(outro, { recursive: true });
      const { bin, registo } = await bbFalso(t3, outro);
      await preview.gerarCss({ raiz, env: { ...process.env, PATH: `${dirname(bin)}:${process.env.PATH}`, BB_CLI: bin } });
      const linhas = (await readFile(registo, "utf8")).split("\n").filter(Boolean);
      expect(linhas.filter((l) => l.startsWith("plugin build"))).toHaveLength(1);
      expect(linhas.join("\n")).not.toMatch(/reload|install/);
    } finally {
      await rm(t3, { recursive: true, force: true });
    }
  });
});
