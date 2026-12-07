import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { scanRepositoryForLeaks } from "../scripts/check-zero-leaks.mjs";

const root = process.cwd();
const read = (path: string) => readFile(`${root}/${path}`, "utf8");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const triggeredSkills = [
  "before-building", "cross-review", "designs", "dispatch-wave", "firstmate-intake",
  "global-agent-guardrails", "goal-loop", "occams-razor", "plan-wave", "retro",
  "risky-changes", "side-findings", "systematic-debugging", "tdd",
] as const;

// Skills whose bodies the judgment waves never rewrite: body SHA-256 pinned from the base.
const frozenBodies: Record<string, string> = {
  "before-building": "128b2a0cbcd1ef8bb5721024263fa8f66de16a0594eeb7a68de717797c4f1cc0",
  "cross-review": "d33c833bea6f066acf65746e74e6c0a8e3af93fb2206efccc6d9f40cc513b9d9",
  designs: "dc4665e5b6b84cf336b18e7358789c80e6301ae095420c47ee72fed01f0d0c4c",
  "dispatch-wave": "f7de9207313db889481509ca0dcc6db2369c58f510e839a99b821326758739d0",
  "firstmate-intake": "910d976743cca0992c235a93abc5d7f755b5ee42d9f62e45bb5419cb939f612a",
  "global-agent-guardrails": "59359e5a0988ee2819a21996855179c9597534d2aba979b07e6c2474fc609d58",
  "goal-loop": "f477e80b70430b7664a323d2f870590a3fc4283612b6639d61a09433503d96d5",
  "occams-razor": "a27ecab8d8bdc2c7315a47fd24cb5cde11375654baf04deacb65d374cf42a5ea",
  "plan-wave": "dffa92ef4742983df5be3b3691d428707470120e1f16c9b4a1d254deb77ac4f5",
  "risky-changes": "8e0512834b31bd4c32e814ba8c11411106c615685f052b5d384e9f5c5f421a2b",
  "side-findings": "922e67c6a9659b93af0d9c07c45107032b70980064d9125c9441ad44da7a9d5a",
};
const negativeBranchSkills = ["before-building", "occams-razor", "retro"];

describe("skill description triggers", () => {
  it.each(triggeredSkills)("%s description follows the trigger mold", async (name) => {
    const file = await read(`skills/${name}/SKILL.md`);
    const frontmatter = file.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/);
    expect(frontmatter, "skill must have frontmatter").not.toBeNull();
    const metadata = parse(frontmatter![1]) as { name: string; description: string };
    expect(metadata.name).toBe(name);
    const description = metadata.description;
    expect(description.trim()).not.toBe("");
    expect(description).toContain("Use when");
    expect(description.length).toBeLessThan(250);
    const useWhen = description.slice(description.indexOf("Use when") + "Use when".length).split(/\.\s/)[0];
    const branches = useWhen.split(/,\s*/).filter((branch) => branch.trim() !== "");
    expect(branches.length, `expected 2-4 trigger branches in ${name}`).toBeGreaterThanOrEqual(2);
    expect(branches.length).toBeLessThanOrEqual(4);
    if (negativeBranchSkills.includes(name)) {
      expect(description).toMatch(/do not invoke|Never .*(schedule|invoke)/i);
    }
  });

  it("keeps at least one negative trigger across the family", async () => {
    let negatives = 0;
    for (const name of triggeredSkills) {
      const { description } = parse(
        (await read(`skills/${name}/SKILL.md`)).match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/)![1],
      ) as { description: string };
      if (/do not invoke|never /i.test(description)) negatives += 1;
    }
    expect(negatives).toBeGreaterThanOrEqual(3);
  });

  it("keeps side-findings under 250 characters with its automatic trigger and three actions", async () => {
    const { description } = parse(
      (await read("skills/side-findings/SKILL.md")).match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/)![1],
    ) as { description: string };
    expect(description.length).toBeLessThan(250);
    expect(description).toMatch(/automatic|automatically/i);
    expect(description).toMatch(/Fix in-scope/i);
    expect(description).toMatch(/record/i);
    expect(description).toMatch(/Attention/i);
  });

  it("keeps the body of untouched skills byte-identical", async () => {
    for (const name of Object.keys(frozenBodies)) {
      const file = await read(`skills/${name}/SKILL.md`);
      const body = file.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
      expect(sha256(body), `body of skills/${name}/SKILL.md changed`).toBe(frozenBodies[name]);
    }
    expect(Object.keys(frozenBodies)).toHaveLength(11);
  });

  it("keeps descriptions YAML-safe: colons and comment hashes require quoting", async () => {
    for (const name of triggeredSkills) {
      const frontmatter = (await read(`skills/${name}/SKILL.md`)).match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/)![1];
      const line = frontmatter.split(/\r?\n/).find((candidate) => candidate.startsWith("description:"));
      expect(line, `description line in ${name}`).toBeDefined();
      const value = line!.slice("description:".length).trim();
      if (/(:\s|#)/.test(value)) {
        expect(/^["']/.test(value), `unquoted risky description in ${name}`).toBe(true);
      }
    }
  });

  it.each(triggeredSkills)("%s carries zero forbidden references", async (name) => {
    expect(await scanRepositoryForLeaks(`${root}/skills/${name}`)).toEqual([]);
  });
});
