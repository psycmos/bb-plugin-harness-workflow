import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (path: string) => readFile(`${root}/${path}`, "utf8");
const body = (file: string) => file.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");

// Frozen sentences: the three lines the retro skill shipped with stay verbatim.
const frozenSentences = [
  "Record what worked using one concrete example.",
  "Measure the largest friction using a count or elapsed time.",
  "Choose one improvement with an owner and a way to tell at the next delivery whether it helped.",
];

describe("retro skill judgment", () => {
  it("keeps the three shipped sentences verbatim", async () => {
    const text = body(await read("skills/retro/SKILL.md"));
    for (const sentence of frozenSentences) {
      expect(text, `missing frozen sentence: ${sentence}`).toContain(sentence);
    }
  });

  it("stays between 1 024 and 2 048 bytes", async () => {
    const bytes = Buffer.byteLength(await read("skills/retro/SKILL.md"), "utf8");
    expect(bytes).toBeGreaterThanOrEqual(1024);
    expect(bytes).toBeLessThanOrEqual(2048);
  });

  it("has a «Where to look» section with exactly 5 categories, each with a «Use when» hint", async () => {
    const text = body(await read("skills/retro/SKILL.md"));
    const match = text.match(/^##\s+Where to look\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
    expect(match, "missing «## Where to look» section").not.toBeNull();
    const items = match![1].split(/\r?\n/).filter((line) => /^\s*(?:[-*]|\d+\.)\s+/.test(line));
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(item, `category without «Use when»: ${item}`).toMatch(/Use when/);
    }
  });

  it("names the five categories: navigation, automatic checks, code patterns, guidance instructions, missing information", async () => {
    const text = body(await read("skills/retro/SKILL.md"));
    expect(text).toMatch(/navigation|navegação/i);
    expect(text).toMatch(/automatic checks|checks automáticos/i);
    expect(text).toMatch(/code patterns|padrões de código/i);
    expect(text).toMatch(/AGENTS\.md/);
    expect(text).toMatch(/missing information|informação que faltou/i);
  });

  it("tells the reader to read the repository's own verify command first, and that a check that is off or broken is the finding", async () => {
    const text = body(await read("skills/retro/SKILL.md"));
    expect(text).toMatch(/verif\w*\s+command|comando de verificação/i);
    expect(text).toMatch(/off|broken|desligad|partido/i);
  });

  it("states the rule: mechanical violation → deterministic check; judgment → review rule", async () => {
    const text = body(await read("skills/retro/SKILL.md"));
    expect(text).toMatch(/mechanical[^.\n]*check/i);
    expect(text).toMatch(/judgment[^.\n]*review rule|judgment[^.\n]*rule/i);
  });

  it("states that a repository without a command guard or checks is itself a finding", async () => {
    const text = body(await read("skills/retro/SKILL.md"));
    expect(text).toMatch(/without a command guard|sem guarda de comandos/i);
    expect(text).toMatch(/finding|achado/i);
  });
});
