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

// TDD skill: the three shipped steps stay verbatim; the body gains vertical slices,
// public seams, the three anti-patterns and the rule against weakening tests.
const tddFrozenSteps = [
  "1. Red. Add the smallest test that exercises the observable behaviour through its normal entry point. Run it and confirm the intended assertion fails.",
  "2. Green. Implement the simplest correct change. Rerun the test and related cases. Check that cases executed and assertions still exercise the feature.",
  "3. Refactor. Simplify names or structure while preserving behaviour. Rerun the same checks. Repeat for the next behaviour.",
];

describe("tdd skill judgment", () => {
  it("keeps the three shipped Red, Green, Refactor steps verbatim", async () => {
    const text = body(await read("skills/tdd/SKILL.md"));
    for (const step of tddFrozenSteps) {
      expect(text, `missing frozen step: ${step}`).toContain(step);
    }
  });

  it("stays between 1 024 and 2 560 bytes", async () => {
    const bytes = Buffer.byteLength(await read("skills/tdd/SKILL.md"), "utf8");
    expect(bytes).toBeGreaterThanOrEqual(1024);
    expect(bytes).toBeLessThanOrEqual(2560);
  });

  it("explains vertical slices: one behaviour test, minimal implementation, repeat", async () => {
    const text = body(await read("skills/tdd/SKILL.md"));
    expect(text).toMatch(/vertical slices?|cortes? verticais?/i);
    expect(text).toMatch(/one behaviou?r test|um teste de comportamento/i);
    expect(text).toMatch(/minimal implementation|implementação mínima/i);
    expect(text).toMatch(/repeat|repetir/i);
  });

  it("requires testing through public seams, never internal details", async () => {
    const text = body(await read("skills/tdd/SKILL.md"));
    expect(text).toMatch(/public seams?|fronteira pública|seams? públicos?/i);
    expect(text).toMatch(/never[^.\n]*internal details|nunca[^.\n]*detalhes internos/i);
  });

  it("names the three anti-patterns, one line each", async () => {
    const text = body(await read("skills/tdd/SKILL.md"));
    const lines = text.split(/\r?\n/);
    const coupled = lines.filter((line) => /implementation[- ]coupled|acoplad\w*\s+à\s+implementação/i.test(line));
    const tautological = lines.filter((line) => /tautolog/i.test(line));
    const horizontal = lines.filter((line) => /horizontal/i.test(line));
    expect(coupled, "missing implementation-coupled anti-pattern").toHaveLength(1);
    expect(tautological, "missing tautological anti-pattern").toHaveLength(1);
    expect(horizontal, "missing horizontal slicing anti-pattern").toHaveLength(1);
  });

  it("forbids deleting, skipping or widening a test to get green", async () => {
    const text = body(await read("skills/tdd/SKILL.md"));
    expect(text).toMatch(/delet\w*[^.\n]*skip\w*[^.\n]*widen|apag\w*[^.\n]*salt\w*[^.\n]*alarg\w*/i);
    expect(text).toMatch(/green|verde/i);
  });
});
