import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InvalidLotBaseError,
  OwnedPathsViolationError,
  composeTrainInObjectStore,
  computeAttestationContentDigest,
  defaultGitRunner,
  syncLocalCheckoutFfOnly,
  updateTrainBranchRef,
  verifyLotAttestationChain,
} from "../src/release-train/git-ops";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeAndCommit(
  repo: string,
  files: Record<string, string>,
  message: string,
): string {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repo, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    git(repo, ["add", relPath]);
  }
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function initRepoWithOrigin(): { bareOrigin: string; repo: string; initialSha: string } {
  const root = createTempDir("rt-git-ops-");
  const bareOrigin = join(root, "origin.git");
  const repo = join(root, "work");
  mkdirSync(bareOrigin, { recursive: true });
  mkdirSync(repo, { recursive: true });

  git(bareOrigin, ["init", "--bare", "--initial-branch=main"]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["remote", "add", "origin", bareOrigin]);

  const initialSha = writeAndCommit(
    repo,
    {
      "README.md": "# Repo\n",
      "src/base.ts": "export const base = 1;\n",
      "src/shared.ts": "export const shared = 'initial';\n",
    },
    "chore: initial commit",
  );
  git(repo, ["push", "-u", "origin", "main"]);
  return { bareOrigin, repo, initialSha };
}

function cloneFromOrigin(bareOrigin: string, name: string): string {
  const dir = join(createTempDir("rt-clone-"), name);
  execFileSync("git", ["--no-replace-objects", "clone", bareOrigin, dir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  git(dir, ["config", "user.name", "Other User"]);
  git(dir, ["config", "user.email", "other@example.com"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("composeTrainInObjectStore", () => {
  it("composes 3 disjoint lots from different ancestor bases and supports surgical git revert -m 1", () => {
    const { repo, initialSha } = initRepoWithOrigin();

    const mainSha1 = writeAndCommit(repo, { "src/main-a.ts": "export const a = 1;\n" }, "main: add a");
    const mainSha2 = writeAndCommit(repo, { "src/main-b.ts": "export const b = 2;\n" }, "main: add b");

    git(repo, ["checkout", "-b", "lot-1", initialSha]);
    const lot1Head = writeAndCommit(repo, { "src/lot1.ts": "export const lot1 = 'one';\n" }, "feat: lot 1");

    git(repo, ["checkout", "-b", "lot-2", mainSha1]);
    const lot2Head = writeAndCommit(repo, { "src/lot2.ts": "export const lot2 = 'two';\n" }, "feat: lot 2");

    git(repo, ["checkout", "-b", "lot-3", mainSha2]);
    const lot3Head = writeAndCommit(repo, { "src/lot3.ts": "export const lot3 = 'three';\n" }, "feat: lot 3");

    git(repo, ["checkout", "main"]);
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(mainSha2);

    const result = composeTrainInObjectStore({
      repo,
      baseSha: mainSha2,
      trainId: "train-2026-01",
      lots: [
        {
          id: "lot-1",
          taskKey: "TASK-101",
          baseSha: initialSha,
          headSha: lot1Head,
          bundleDigest: "1".repeat(64),
          ownedPaths: ["src/lot1.ts"],
        },
        {
          id: "lot-2",
          taskKey: "TASK-102",
          baseSha: mainSha1,
          headSha: lot2Head,
          bundleDigest: "2".repeat(64),
          ownedPaths: ["src/lot2.ts"],
        },
        {
          id: "lot-3",
          taskKey: "TASK-103",
          baseSha: mainSha2,
          headSha: lot3Head,
          bundleDigest: "3".repeat(64),
          ownedPaths: ["src/lot3.ts"],
        },
      ],
    });

    expect(git(repo, ["rev-parse", "HEAD"])).toBe(mainSha2);
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    expect(result.includedLots).toHaveLength(3);
    expect(result.deferredConflicts).toEqual([]);
    expect(result.mainConflicts).toEqual([]);
    expect(result.compositeSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.compositeTree).toMatch(/^[0-9a-f]{40}$/);
    expect(result.compositeSha).toBe(result.includedLots[2].mergeCommitSha);

    for (const included of result.includedLots) {
      expect(() =>
        git(repo, ["merge-base", "--is-ancestor", included.headSha, result.compositeSha]),
      ).not.toThrow();
    }

    // Surgical revert of lot 2 via git revert -m 1 preserves lot 1 and lot 3
    git(repo, ["checkout", "-b", "verify-revert", result.compositeSha]);
    git(repo, ["revert", "--no-edit", "-m", "1", result.includedLots[1].mergeCommitSha]);

    expect(readFileSync(join(repo, "src/lot1.ts"), "utf8")).toContain("one");
    expect(readFileSync(join(repo, "src/lot3.ts"), "utf8")).toContain("three");
    expect(() => readFileSync(join(repo, "src/lot2.ts"), "utf8")).toThrow();
  });

  it("distinguishes conflict-with-main from conflict-with-batch-sibling and keeps composing remaining lots", () => {
    const { repo, initialSha } = initRepoWithOrigin();

    // Advance main by editing src/base.ts
    const mainHead = writeAndCommit(
      repo,
      { "src/base.ts": "export const base = 999;\n" },
      "main: update base",
    );

    // Lot A: edits src/shared.ts cleanly against main
    git(repo, ["checkout", "-b", "lot-a", mainHead]);
    const lotAHead = writeAndCommit(
      repo,
      { "src/shared.ts": "export const shared = 'from-lot-a';\n" },
      "feat: lot A edits shared",
    );

    // Lot B: based on initialSha, edits src/base.ts -> conflicts directly with main!
    git(repo, ["checkout", "-b", "lot-b", initialSha]);
    const lotBHead = writeAndCommit(
      repo,
      { "src/base.ts": "export const base = 42;\n" },
      "feat: lot B conflicts with main",
    );

    // Lot C: based on mainHead, edits src/shared.ts -> clean against main, conflicts with sibling Lot A!
    git(repo, ["checkout", "-b", "lot-c", mainHead]);
    const lotCHead = writeAndCommit(
      repo,
      { "src/shared.ts": "export const shared = 'from-lot-c';\n" },
      "feat: lot C conflicts with sibling lot A",
    );

    // Lot D: independent file -> should still be composed after B and C fail
    git(repo, ["checkout", "-b", "lot-d", mainHead]);
    const lotDHead = writeAndCommit(
      repo,
      { "src/independent.ts": "export const ok = true;\n" },
      "feat: lot D independent",
    );

    git(repo, ["checkout", "main"]);

    const result = composeTrainInObjectStore({
      repo,
      baseSha: mainHead,
      trainId: "train-conflicts",
      lots: [
        {
          id: "lot-a",
          taskKey: "TASK-201",
          baseSha: mainHead,
          headSha: lotAHead,
          bundleDigest: "a".repeat(64),
          ownedPaths: ["src/shared.ts"],
        },
        {
          id: "lot-b",
          taskKey: "TASK-202",
          baseSha: initialSha,
          headSha: lotBHead,
          bundleDigest: "b".repeat(64),
          ownedPaths: ["src/base.ts"],
        },
        {
          id: "lot-c",
          taskKey: "TASK-203",
          baseSha: mainHead,
          headSha: lotCHead,
          bundleDigest: "c".repeat(64),
          ownedPaths: ["src/shared.ts"],
        },
        {
          id: "lot-d",
          taskKey: "TASK-204",
          baseSha: mainHead,
          headSha: lotDHead,
          bundleDigest: "d".repeat(64),
          ownedPaths: ["src/independent.ts"],
        },
      ],
    });

    expect(result.includedLots.map((lot) => lot.id)).toEqual(["lot-a", "lot-d"]);
    expect(result.mainConflicts).toHaveLength(1);
    expect(result.mainConflicts[0].lot.id).toBe("lot-b");
    expect(result.mainConflicts[0].kind).toBe("conflict-with-main");
    expect(result.mainConflicts[0].conflictedPaths).toContain("src/base.ts");

    expect(result.deferredConflicts).toHaveLength(1);
    expect(result.deferredConflicts[0].lot.id).toBe("lot-c");
    expect(result.deferredConflicts[0].kind).toBe("conflict-with-batch-sibling");
    expect(result.deferredConflicts[0].conflictedPaths).toContain("src/shared.ts");

    // Both lot-a and lot-d are ancestors of compositeSha
    expect(() =>
      git(repo, ["merge-base", "--is-ancestor", lotAHead, result.compositeSha]),
    ).not.toThrow();
    expect(() =>
      git(repo, ["merge-base", "--is-ancestor", lotDHead, result.compositeSha]),
    ).not.toThrow();
  });

  it("fails closed when a lot's actual diff escapes declared ownedPaths", () => {
    const { repo, initialSha } = initRepoWithOrigin();

    git(repo, ["checkout", "-b", "lot-escape", initialSha]);
    const escapeHead = writeAndCommit(
      repo,
      {
        "src/allowed.ts": "export const allowed = 1;\n",
        "src/secret-escape.ts": "export const leaked = true;\n",
      },
      "feat: touches file outside ownedPaths",
    );
    git(repo, ["checkout", "main"]);

    expect(() =>
      composeTrainInObjectStore({
        repo,
        baseSha: initialSha,
        trainId: "train-escape",
        lots: [
          {
            id: "lot-escape",
            taskKey: "TASK-301",
            baseSha: initialSha,
            headSha: escapeHead,
            bundleDigest: "e".repeat(64),
            ownedPaths: ["src/allowed.ts"],
          },
        ],
      }),
    ).toThrow(OwnedPathsViolationError);

    try {
      composeTrainInObjectStore({
        repo,
        baseSha: initialSha,
        trainId: "train-escape",
        lots: [
          {
            id: "lot-escape",
            taskKey: "TASK-301",
            baseSha: initialSha,
            headSha: escapeHead,
            bundleDigest: "e".repeat(64),
            ownedPaths: ["src/allowed.ts"],
          },
        ],
      });
    } catch (error) {
      expect(error).toBeInstanceOf(OwnedPathsViolationError);
      const err = error as OwnedPathsViolationError;
      expect(err.outsidePaths).toEqual(["src/secret-escape.ts"]);
    }

    // Main branch remains untouched
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(initialSha);
  });

  it("supports glob ownedPaths and rejects non-ancestor lot baseSha fail-closed", () => {
    const { repo, initialSha } = initRepoWithOrigin();

    git(repo, ["checkout", "-b", "lot-glob", initialSha]);
    const globHead = writeAndCommit(
      repo,
      { "src/feature/nested/mod.ts": "export const x = 1;\n" },
      "feat: nested file",
    );
    git(repo, ["checkout", "main"]);

    const ok = composeTrainInObjectStore({
      repo,
      baseSha: initialSha,
      trainId: "train-glob",
      lots: [
        {
          id: "lot-glob",
          taskKey: "TASK-302",
          baseSha: initialSha,
          headSha: globHead,
          bundleDigest: "f".repeat(64),
          ownedPaths: ["src/feature/**"],
        },
      ],
    });
    expect(ok.includedLots).toHaveLength(1);

    // Non-ancestor baseSha (globHead is NOT an ancestor of initialSha)
    expect(() =>
      composeTrainInObjectStore({
        repo,
        baseSha: initialSha,
        trainId: "train-bad-base",
        lots: [
          {
            id: "lot-bad-base",
            taskKey: "TASK-303",
            baseSha: globHead,
            headSha: globHead,
            bundleDigest: "0".repeat(64),
            ownedPaths: ["src/feature/**"],
          },
        ],
      }),
    ).toThrow(InvalidLotBaseError);
  });
});

describe("updateTrainBranchRef", () => {
  it("atomically creates and updates refs/heads/train/<id> via CAS and rejects non-train refs", () => {
    const { repo, initialSha } = initRepoWithOrigin();
    const secondSha = writeAndCommit(repo, { "src/c2.ts": "export const c2 = 2;\n" }, "second");

    // Atomic create when ref does not exist
    const created = updateTrainBranchRef({
      repo,
      trainRef: "refs/heads/train/t-01",
      expectedOldSha: null,
      newSha: initialSha,
    });
    expect(created.updated).toBe(true);
    expect(git(repo, ["rev-parse", "refs/heads/train/t-01"])).toBe(initialSha);

    // CAS mismatch when expectedOldSha is wrong
    const mismatch = updateTrainBranchRef({
      repo,
      trainRef: "refs/heads/train/t-01",
      expectedOldSha: secondSha,
      newSha: secondSha,
    });
    expect(mismatch.updated).toBe(false);
    expect(mismatch.reason).toBe("cas-mismatch");
    expect(git(repo, ["rev-parse", "refs/heads/train/t-01"])).toBe(initialSha);

    // Atomic CAS update when expectedOldSha matches
    const updated = updateTrainBranchRef({
      repo,
      trainRef: "refs/heads/train/t-01",
      expectedOldSha: initialSha,
      newSha: secondSha,
    });
    expect(updated.updated).toBe(true);
    expect(git(repo, ["rev-parse", "refs/heads/train/t-01"])).toBe(secondSha);

    // Refuses refs/heads/main and traversal attempts
    expect(() =>
      updateTrainBranchRef({
        repo,
        trainRef: "refs/heads/main",
        expectedOldSha: initialSha,
        newSha: secondSha,
      }),
    ).toThrow(/refs\/heads\/train\//);

    expect(() =>
      updateTrainBranchRef({
        repo,
        trainRef: "refs/heads/train/../main",
        expectedOldSha: initialSha,
        newSha: secondSha,
      }),
    ).toThrow(/refs\/heads\/train\//);
  });
});

describe("verifyLotAttestationChain", () => {
  it("trusts a cryptographically valid, bound, anchored, disjoint lot and allows skipping intermediate suite", () => {
    const manifestDigest = "a".repeat(64);
    const compositeTree = "b".repeat(40);
    const payload = JSON.stringify({
      lotId: "lot-1",
      taskKey: "TASK-401",
      manifestDigest,
      compositeTree,
      exitCode: 0,
      passedCount: 5,
    });
    const integritySha256 = createHash("sha256").update(payload, "utf8").digest("hex");

    const result = verifyLotAttestationChain({
      lot: {
        id: "lot-1",
        taskKey: "TASK-401",
        manifestDigest,
        compositeTree,
        passedCount: 5,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/alpha.ts", "tests/alpha.test.ts"],
        pesado: {
          integritySha256,
          payload,
          exitCode: 0,
          passedCount: 5,
          filePath: "/virtual/attestation.json",
        },
      },
      existingLots: [
        { id: "lot-0", taskKey: "TASK-400", ownedPaths: ["src/beta.ts", "tests/beta.test.ts"] },
      ],
      trustAnchor: {
        expectedIntegritySha256: integritySha256,
      },
      fsApi: {
        readFileSync: () => payload,
      },
    });

    expect(result).toEqual({
      trusted: true,
      canSkipIntermediateSuite: true,
      reasons: [],
    });
  });

  it("supports HMAC trust anchor and manifestPayload trust anchor, plus valid embedded integritySha256", () => {
    const compositeTree = "c".repeat(40);
    const hmacKey = "release-train-test-signing-key";

    // Case 1: embedded integritySha256 with HMAC trust anchor
    const manifestDigest1 = "d".repeat(64);
    const body1 = {
      lotId: "lot-hmac",
      taskKey: "TASK-405",
      manifestDigest: manifestDigest1,
      compositeTree,
      exitCode: 0,
      passedCount: 7,
    };
    const canonicalDigest1 = computeAttestationContentDigest(body1);
    const validHmac = createHmac("sha256", hmacKey).update(canonicalDigest1, "utf8").digest("hex");
    const embeddedFile = JSON.stringify({
      ...body1,
      integritySha256: canonicalDigest1,
      hmacSha256: validHmac,
    });

    const hmacOk = verifyLotAttestationChain({
      lot: {
        id: "lot-hmac",
        taskKey: "TASK-405",
        manifestDigest: manifestDigest1,
        compositeTree,
        passedCount: 7,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/gamma.ts"],
        pesado: {
          integritySha256: canonicalDigest1,
          filePath: "/virtual/embedded.json",
        },
      },
      existingLots: [],
      trustAnchor: { hmacKey },
      fsApi: { readFileSync: () => embeddedFile },
    });
    expect(hmacOk).toEqual({ trusted: true, canSkipIntermediateSuite: true, reasons: [] });

    // Invalid HMAC must fail closed
    const hmacBad = verifyLotAttestationChain({
      lot: {
        id: "lot-hmac",
        taskKey: "TASK-405",
        manifestDigest: manifestDigest1,
        compositeTree,
        passedCount: 7,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/gamma.ts"],
        pesado: {
          integritySha256: canonicalDigest1,
          filePath: "/virtual/embedded.json",
        },
      },
      existingLots: [],
      trustAnchor: { hmacKey: "wrong-signing-key" },
      fsApi: { readFileSync: () => embeddedFile },
    });
    expect(hmacBad.trusted).toBe(false);
    expect(hmacBad.canSkipIntermediateSuite).toBe(false);
    expect(hmacBad.reasons).toContain("attestation-hmac-mismatch");

    // Case 2: manifestPayload trust anchor (manifestDigest = sha256(manifest) -> binds attestation digest + tree + lot)
    const rawAttestation = JSON.stringify({
      lotId: "lot-manifest",
      taskKey: "TASK-406",
      compositeTree,
      exitCode: 0,
      passedCount: 3,
    });
    const attDigest = createHash("sha256").update(rawAttestation, "utf8").digest("hex");
    const manifestPayload = JSON.stringify({
      lotId: "lot-manifest",
      taskKey: "TASK-406",
      compositeTree,
      attestationIntegritySha256: attDigest,
    });
    const manifestDigest = createHash("sha256").update(manifestPayload, "utf8").digest("hex");

    const manifestOk = verifyLotAttestationChain({
      lot: {
        id: "lot-manifest",
        taskKey: "TASK-406",
        manifestDigest,
        compositeTree,
        passedCount: 3,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/delta.ts"],
        pesado: {
          integritySha256: attDigest,
          payload: rawAttestation,
        },
      },
      existingLots: [],
      trustAnchor: { manifestPayload },
    });
    expect(manifestOk).toEqual({ trusted: true, canSkipIntermediateSuite: true, reasons: [] });

    // Tampered manifestPayload (digest mismatch) must fail closed
    const manifestBad = verifyLotAttestationChain({
      lot: {
        id: "lot-manifest",
        taskKey: "TASK-406",
        manifestDigest: "1".repeat(64),
        compositeTree,
        passedCount: 3,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/delta.ts"],
        pesado: {
          integritySha256: attDigest,
          payload: rawAttestation,
        },
      },
      existingLots: [],
      trustAnchor: { manifestPayload },
    });
    expect(manifestBad.trusted).toBe(false);
    expect(manifestBad.canSkipIntermediateSuite).toBe(false);
    expect(manifestBad.reasons).toContain("manifest-payload-digest-mismatch");
  });

  it("rejects proof with missing content or mismatched payload vs file", () => {
    const manifestDigest = "a".repeat(64);
    const compositeTree = "b".repeat(40);
    const digest = "f".repeat(64);

    const noContent = verifyLotAttestationChain({
      lot: {
        id: "lot-empty",
        taskKey: "TASK-407",
        manifestDigest,
        compositeTree,
        passedCount: 2,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/empty.ts"],
        pesado: {
          integritySha256: digest,
          expectedIntegritySha256: digest,
        },
      },
      existingLots: [],
    });
    expect(noContent.trusted).toBe(false);
    expect(noContent.canSkipIntermediateSuite).toBe(false);
    expect(noContent.reasons).toContain("missing-attestation-content");

    const payloadA = JSON.stringify({
      lotId: "lot-mismatch",
      taskKey: "TASK-408",
      manifestDigest,
      compositeTree,
      exitCode: 0,
      passedCount: 2,
    });
    const payloadB = JSON.stringify({
      lotId: "lot-mismatch",
      taskKey: "TASK-408",
      manifestDigest,
      compositeTree,
      exitCode: 0,
      passedCount: 9,
    });
    const digestB = createHash("sha256").update(payloadB, "utf8").digest("hex");

    const filePayloadMismatch = verifyLotAttestationChain({
      lot: {
        id: "lot-mismatch",
        taskKey: "TASK-408",
        manifestDigest,
        compositeTree,
        passedCount: 2,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/mismatch.ts"],
        pesado: {
          integritySha256: digestB,
          expectedIntegritySha256: digestB,
          payload: payloadA,
          filePath: "/virtual/b.json",
        },
      },
      existingLots: [],
      fsApi: { readFileSync: () => payloadB },
    });
    expect(filePayloadMismatch.trusted).toBe(false);
    expect(filePayloadMismatch.canSkipIntermediateSuite).toBe(false);
    expect(filePayloadMismatch.reasons).toContain("attestation-payload-file-mismatch");
  });

  it("rejects tampered digests, overlapping ownedPaths, nonzero c1Count, active security findings, or 0 passed tests", () => {
    const payload = JSON.stringify({ exitCode: 0, passedCount: 3 });
    const tamperedDigest = "0".repeat(64);

    const tampered = verifyLotAttestationChain({
      lot: {
        id: "lot-tampered",
        manifestDigest: "not-a-sha256",
        compositeTree: "short",
        passedCount: 0,
        c1Count: 1,
        securityActive: ["SEC-1"],
        ownedPaths: ["src/shared/**"],
        pesado: {
          integritySha256: tamperedDigest,
          payload,
        },
      },
      existingLots: [{ id: "lot-existing", ownedPaths: ["src/shared/utils.ts"] }],
    });

    expect(tampered.trusted).toBe(false);
    expect(tampered.canSkipIntermediateSuite).toBe(false);
    expect(tampered.reasons).toEqual(
      expect.arrayContaining([
        "invalid-manifest-digest",
        "invalid-composite-tree",
        "attestation-payload-digest-mismatch",
        "insufficient-passed-count",
        "nonzero-c1-count",
        "security-active-present",
        "owned-paths-overlap:lot-existing:src/shared/**:src/shared/utils.ts",
      ]),
    );
  });

  it("fails closed when proof is omitted altogether (C1 release-train-attestation-binding)", () => {
    const res = verifyLotAttestationChain({
      lot: {
        id: "lot-no-proof",
        taskKey: "TASK-402",
        manifestDigest: "a".repeat(64),
        compositeTree: "b".repeat(40),
        passedCount: 5,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/alpha.ts"],
      },
      existingLots: [],
    });

    expect(res.trusted).toBe(false);
    expect(res.canSkipIntermediateSuite).toBe(false);
    expect(res.reasons).toContain("missing-attestation-proof");
  });

  it("recomputes digest over file content even when file embeds integritySha256 (detects tampering)", () => {
    const manifestDigest = "a".repeat(64);
    const compositeTree = "b".repeat(40);
    const originalBody = {
      lotId: "lot-1",
      taskKey: "TASK-403",
      manifestDigest,
      compositeTree,
      exitCode: 0,
      passedCount: 5,
    };
    const declaredDigest = createHash("sha256")
      .update(JSON.stringify(originalBody), "utf8")
      .digest("hex");

    // Attacker tampers with passedCount/compositeTree while keeping embedded integritySha256 unchanged
    const tamperedFileContent = JSON.stringify({
      ...originalBody,
      compositeTree: "c".repeat(40),
      passedCount: 99,
      integritySha256: declaredDigest,
    });

    const res = verifyLotAttestationChain({
      lot: {
        id: "lot-1",
        taskKey: "TASK-403",
        manifestDigest,
        compositeTree,
        passedCount: 99,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/alpha.ts"],
        pesado: {
          integritySha256: declaredDigest,
          expectedIntegritySha256: declaredDigest,
          filePath: "/virtual/tampered.json",
        },
      },
      existingLots: [],
      fsApi: {
        readFileSync: () => tamperedFileContent,
      },
    });

    expect(res.trusted).toBe(false);
    expect(res.canSkipIntermediateSuite).toBe(false);
    expect(res.reasons).toContain("attestation-content-digest-mismatch");
  });

  it("rejects self-attested proof without a trust anchor and rejects mismatched lot/manifest/tree bindings", () => {
    const manifestDigest = "a".repeat(64);
    const compositeTree = "b".repeat(40);
    const payload = JSON.stringify({
      lotId: "lot-other",
      taskKey: "TASK-OTHER",
      manifestDigest: "f".repeat(64),
      compositeTree: "e".repeat(40),
      exitCode: 0,
      passedCount: 4,
    });
    const digest = createHash("sha256").update(payload, "utf8").digest("hex");

    const unanchored = verifyLotAttestationChain({
      lot: {
        id: "lot-1",
        taskKey: "TASK-404",
        manifestDigest,
        compositeTree,
        passedCount: 4,
        c1Count: 0,
        securityActive: [],
        ownedPaths: ["src/alpha.ts"],
        pesado: {
          integritySha256: digest,
          payload,
          exitCode: 0,
          passedCount: 4,
        },
      },
      existingLots: [],
    });

    expect(unanchored.trusted).toBe(false);
    expect(unanchored.canSkipIntermediateSuite).toBe(false);
    expect(unanchored.reasons).toEqual(
      expect.arrayContaining([
        "missing-trust-anchor",
        "attestation-manifest-binding-mismatch",
        "attestation-tree-binding-mismatch",
        "attestation-lot-id-binding-mismatch",
        "attestation-task-key-binding-mismatch",
      ]),
    );
  });
});

describe("syncLocalCheckoutFfOnly", () => {
  it("fast-forwards a clean checkout behind origin without ever using --force or reset --hard", () => {
    const { bareOrigin, repo, initialSha } = initRepoWithOrigin();

    // Advance origin/main from a separate clone
    const remoteClone = cloneFromOrigin(bareOrigin, "pusher");
    const remoteNewSha = writeAndCommit(
      remoteClone,
      { "src/upstream.ts": "export const upstream = 1;\n" },
      "feat: upstream commit",
    );
    git(remoteClone, ["push", "origin", "main"]);

    const invokedCommands: string[][] = [];
    const spyRunner = (cwd: string, args: readonly string[]) => {
      invokedCommands.push([...args]);
      return defaultGitRunner(cwd, args);
    };

    const synced = syncLocalCheckoutFfOnly({
      repo,
      targetBranch: "main",
      gitRunner: spyRunner,
    });

    expect(synced).toEqual({
      status: "synced",
      reason: null,
      headBefore: initialSha,
      headAfter: remoteNewSha,
      originSha: remoteNewSha,
    });
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(remoteNewSha);

    // Ensure no --force or reset --hard was ever issued
    const flattened = invokedCommands.map((cmd) => cmd.join(" "));
    expect(flattened.some((cmd) => cmd.includes("--force") || cmd.includes("reset --hard"))).toBe(false);

    // Second run when already up to date
    const alreadyUpToDate = syncLocalCheckoutFfOnly({ repo, targetBranch: "main" });
    expect(alreadyUpToDate).toEqual({
      status: "already-up-to-date",
      reason: null,
      headBefore: remoteNewSha,
      headAfter: remoteNewSha,
      originSha: remoteNewSha,
    });
  });

  it("skips when working tree is dirty", () => {
    const { repo, initialSha } = initRepoWithOrigin();
    writeFileSync(join(repo, "src/base.ts"), "export const base = 'dirty';\n", "utf8");

    const res = syncLocalCheckoutFfOnly({ repo, targetBranch: "main" });
    expect(res).toEqual({
      status: "skipped",
      reason: "dirty",
      headBefore: initialSha,
      headAfter: initialSha,
      originSha: null,
    });
    expect(readFileSync(join(repo, "src/base.ts"), "utf8")).toContain("dirty");
  });

  it("skips when checked out on another branch", () => {
    const { repo, initialSha } = initRepoWithOrigin();
    git(repo, ["checkout", "-b", "feature/wip"]);

    const res = syncLocalCheckoutFfOnly({ repo, targetBranch: "main" });
    expect(res).toEqual({
      status: "skipped",
      reason: "wrong-branch",
      headBefore: initialSha,
      headAfter: initialSha,
      originSha: null,
    });
  });

  it("skips with diverged when local branch has unpushed diverging commit and preserves it intact", () => {
    const { bareOrigin, repo } = initRepoWithOrigin();

    // Advance origin/main from another clone
    const remoteClone = cloneFromOrigin(bareOrigin, "pusher-diverge");
    const remoteSha = writeAndCommit(
      remoteClone,
      { "src/remote-only.ts": "export const r = 1;\n" },
      "feat: remote advance",
    );
    git(remoteClone, ["push", "origin", "main"]);

    // Make a diverging local commit on main
    const localSha = writeAndCommit(
      repo,
      { "src/local-only.ts": "export const l = 1;\n" },
      "feat: local diverging commit",
    );

    const res = syncLocalCheckoutFfOnly({ repo, targetBranch: "main" });
    expect(res).toEqual({
      status: "skipped",
      reason: "diverged",
      headBefore: localSha,
      headAfter: localSha,
      originSha: remoteSha,
    });
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(localSha);
    expect(readFileSync(join(repo, "src/local-only.ts"), "utf8")).toContain("export const l = 1;");
  });
  it("does not count a proof-supplied expectedIntegritySha256 as an independent trust anchor", () => {
    const manifestDigest = "a".repeat(64);
    const compositeTree = "b".repeat(40);
    const payload = JSON.stringify({
      lotId: "lot-self",
      taskKey: "TASK-SELF",
      manifestDigest,
      compositeTree,
      exitCode: 0,
      passedCount: 4,
    });
    const digest = createHash("sha256").update(payload, "utf8").digest("hex");
    const lot = {
      id: "lot-self",
      taskKey: "TASK-SELF",
      manifestDigest,
      compositeTree,
      passedCount: 4,
      c1Count: 0,
      securityActive: [] as string[],
      ownedPaths: ["src/self.ts"],
      pesado: { integritySha256: digest, expectedIntegritySha256: digest, payload, exitCode: 0, passedCount: 4 },
    };
    const selfAnchored = verifyLotAttestationChain({ lot, existingLots: [] });
    expect(selfAnchored.trusted).toBe(false);
    expect(selfAnchored.reasons).toContain("missing-trust-anchor");

    const independent = verifyLotAttestationChain({
      lot,
      existingLots: [],
      trustAnchor: { expectedIntegritySha256: digest },
    });
    expect(independent.reasons).not.toContain("missing-trust-anchor");
    expect(independent.trusted).toBe(true);

    const conflicting = verifyLotAttestationChain({
      lot,
      existingLots: [],
      trustAnchor: { expectedIntegritySha256: "1".repeat(64) },
    });
    expect(conflicting.trusted).toBe(false);
    expect(conflicting.reasons).toContain("attestation-trust-anchor-conflict");
  });
});
