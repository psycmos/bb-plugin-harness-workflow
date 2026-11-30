import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const excluded = new Set(["node_modules", ".git"]);

// Split sensitive prefixes so the gate also scans its own source.
const patterns = [
  ["private-name", ["higi", "max"]],
  ["private-name", ["elo", "run"]],
  ["private-name", ["krin", "do"]],
  ["private-name", ["un", "raid"]],
  ["private-path", ["/opt/", "bb-main"]],
  ["private-path", ["/root/", "\\.agents"]],
  ["private-path", ["/root/", "\\.bb"]],
  ["private-path", ["/root/", "handoffs"]],
  ["private-path", ["/projects/", "higi", "max"]],
  ["private-address", ["(?<![0-9])(?<![0-9]\\.)192", "\\.168\\.\\d{1,3}\\.\\d{1,3}(?![0-9]|\\.[0-9])"]],
  ["private-address", ["(?<![0-9])(?<![0-9]\\.)10", "(?:\\.\\d{1,3}){3}(?![0-9]|\\.[0-9])"]],
  ["private-address", ["(?<![0-9])(?<![0-9]\\.)172", "\\.(?:1[6-9]|2\\d|3[01])(?:\\.\\d{1,3}){2}(?![0-9]|\\.[0-9])"]],
  ["thread-id", ["thr", "_", "[a-z0-9]{6,}"]],
  ["project-id", ["proj", "_", "[a-z0-9]{6,}"]],
  ["api-key", ["sk", "-", "[a-z0-9]{20,}"]],
  ["api-key", ["ghp", "_", "[a-z0-9]{20,}"]],
  ["api-key", ["AI", "za", "[a-z0-9_-]{30,}"]],
  ["api-key", ["github", "_pat_", "[a-z0-9_]{20,}"]],
  ["api-key", ["AK", "IA", "[0-9A-Z]{16}"]],
  ["api-key", ["xox", "[baprs]-", "[a-z0-9-]{10,}"]],
  ["private-key", ["BEGIN ", "(?:RSA |OPENSSH |EC )?", "PRIVATE KEY"]],
].map(([kind, parts]) => ({ kind, regex: new RegExp(parts.join(""), "gi") }));

function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return bytes.toString("utf8");
}

export async function scanRepositoryForLeaks(rootDir, { includeDist = false } = {}) {
  const root = resolve(rootDir);
  const leaks = [];

  function scan(text, path, location) {
    for (const [index, line] of text.split(/\r\n|\n|\r/).entries()) {
      for (const { kind, regex } of patterns) {
        for (const match of line.matchAll(regex)) {
          leaks.push({
            path, location, kind, line: index + 1, column: match.index + 1,
          });
        }
      }
    }
  }

  function safePath(path) {
    for (const { regex } of patterns) path = path.replace(regex, "[redacted]");
    return path;
  }

  async function walk(directory) {
    for (const name of (await readdir(directory)).sort()) {
      if (excluded.has(name) || (name === "dist" && !includeDist)) continue;
      const absolute = join(directory, name);
      const path = safePath(relative(root, absolute));
      scan(name, path, "name");
      const info = await lstat(absolute);
      if (info.isDirectory()) await walk(absolute);
      else if (info.isFile()) scan(decode(await readFile(absolute)), path, "content");
      else if (info.isSymbolicLink()) scan(await readlink(absolute), path, "link");
    }
  }

  await walk(root);
  return leaks;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const leaks = await scanRepositoryForLeaks(repositoryRoot, {
      includeDist: process.argv.slice(2).includes("--include-dist"),
    });
    for (const leak of leaks) {
      console.error(`${JSON.stringify(leak.path)}:${leak.line}:${leak.column} [${leak.location}] ${leak.kind}`);
    }
    const summary = `Zero-leak scan: ${leaks.length} leak(s).`;
    if (leaks.length) {
      console.error(summary);
      process.exitCode = 1;
    } else {
      console.log(summary);
    }
  } catch (error) {
    // File-system error messages may contain absolute paths or private filenames.
    console.error(`Zero-leak scan could not finish (${error.code ?? "unknown error"}).`);
    process.exitCode = 1;
  }
}
