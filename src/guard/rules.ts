import type {
  GuardConfig,
  GuardLocalizedText,
  GuardRule,
  GuardRulePack,
  GuardRulePackId,
  GuardSeverity,
} from "./types.js";

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
  mode: "advisory",
  enabledPacks: {
    "destructive-fs": true,
    "git-safety": true,
    "secrets-exfiltration": true,
    "database-irreversible": true,
    "plugin-runtime-safety": true,
    "harness-discipline": true,
  },
  disabledRuleIds: [],
  maxAuditEvents: 200,
};

/* -------------------------------------------------------------------------- */
/* Minimal shell lexer: quote-aware, splits statements and pipeline stages.   */
/* It is a heuristic, not a full shell parser; it never throws.                */
/* -------------------------------------------------------------------------- */

interface Stage {
  tokens: string[];
}
interface Statement {
  stages: Stage[];
}

const MAX_DEPTH = 3;

function lex(input: string): Statement[] {
  const statements: Statement[] = [];
  let stages: Stage[] = [];
  let tokens: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;

  const pushToken = (): void => {
    if (has) tokens.push(cur);
    cur = "";
    has = false;
  };
  const endStage = (): void => {
    pushToken();
    if (tokens.length > 0) stages.push({ tokens });
    tokens = [];
  };
  const endStatement = (): void => {
    endStage();
    if (stages.length > 0) statements.push({ stages });
    stages = [];
  };

  for (let i = 0; i < input.length; i++) {
    const c = input.charAt(i);
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < input.length) cur += input.charAt(++i);
      else cur += c;
      continue;
    }
    switch (c) {
      case "\\": {
        if (i + 1 < input.length) {
          const next = input.charAt(++i);
          if (next !== "\n") {
            cur += next;
            has = true;
          }
        }
        break;
      }
      case "'":
      case '"':
        quote = c;
        has = true;
        break;
      case " ":
      case "\t":
      case "\r":
        pushToken();
        break;
      case "\n":
      case ";":
      case "(":
      case ")":
      case "`":
        endStatement();
        break;
      case "|": {
        const prev = input.charAt(i - 1);
        const next = input.charAt(i + 1);
        let backslashes = 0;
        for (let k = i - 2; k >= 0 && input.charAt(k) === "\\"; k--) backslashes++;
        if (next === "|") {
          i++;
          endStatement();
        } else if (prev === ">" && backslashes % 2 === 0) {
          cur += c; // >|file (only when > is not escaped)
          has = true;
        } else {
          if (next === "&") i++;
          endStage();
        }
        break;
      }
      case "&": {
        const prev = input.charAt(i - 1);
        const next = input.charAt(i + 1);
        if (next === "&") {
          i++;
          endStatement();
        } else if (prev === ">" || prev === "<" || next === ">") {
          cur += c; // 2>&1, >&2, &>file
          has = true;
        } else {
          endStatement();
        }
        break;
      }
      case "#":
        if (!has) {
          while (i + 1 < input.length && input.charAt(i + 1) !== "\n") i++;
        } else {
          cur += c;
        }
        break;
      default:
        cur += c;
        has = true;
    }
  }
  endStatement();
  return statements;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "source", "."]);
const INTERPRETER_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Index of the `)` closing a substitution that starts at `start`, or the input length. Quote aware. */
function findClosingParen(input: string, start: number): number {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  for (let j = start; j < input.length; j++) {
    const c = input.charAt(j);
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "\\") {
      j++;
    } else if (quote === '"') {
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return j;
    }
  }
  return input.length;
}

/**
 * Bodies of `$(...)`, backtick and `<(...)`/`>(...)` substitutions in one linear pass.
 * Content inside single quotes is literal and is never expanded; nested ones are found by recursion.
 */
function extractSubstitutions(input: string): string[] {
  const out: string[] = [];
  let quote: '"' | "'" | null = null;
  let i = 0;
  while (i < input.length) {
    const c = input.charAt(i);
    if (quote === "'") {
      if (c === "'") quote = null;
      i++;
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        quote = null;
        i++;
        continue;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    const next = input.charAt(i + 1);
    if (next === "(" && (c === "$" || (quote === null && (c === "<" || c === ">")))) {
      const end = findClosingParen(input, i + 2);
      out.push(input.slice(i + 2, end));
      i = end + 1;
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      while (j < input.length && input.charAt(j) !== "`") j += input.charAt(j) === "\\" ? 2 : 1;
      out.push(input.slice(i + 1, Math.min(j, input.length)));
      i = j + 1;
      continue;
    }
    i++;
  }
  return out;
}

function collect(input: string, depth: number, out: Statement[]): void {
  for (const statement of lex(input)) {
    out.push(statement);
    if (depth >= MAX_DEPTH) continue;
    for (const stage of statement.stages) {
      const { program, args } = programOf(stage.tokens);
      if (INTERPRETER_SHELLS.has(program)) {
        const idx = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
        const script = idx >= 0 ? args[idx + 1] : undefined;
        if (script !== undefined) collect(script, depth + 1, out);
      } else if (program === "eval") {
        collect(args.join(" "), depth + 1, out);
      }
    }
  }
  if (depth >= MAX_DEPTH) return;
  for (const body of extractSubstitutions(input)) collect(body, depth + 1, out);
}

/*
 * The parse of the last command is cached only while an evaluation scope is open, so that all
 * rules of one evaluation share a single parse. The cache is always emptied in a `finally`, which means
 * no clear-text command stays in module state once `evaluateCommand` has returned.
 */
let scopeDepth = 0;
let cachedCommand: string | undefined;
let cachedStatements: Statement[] = [];

/** Runs `fn` with a shared parse cache and always clears it afterwards. */
export function withAnalysisScope<T>(fn: () => T): T {
  scopeDepth++;
  try {
    return fn();
  } finally {
    scopeDepth--;
    if (scopeDepth === 0) {
      cachedCommand = undefined;
      cachedStatements = [];
    }
  }
}

function analyze(command: unknown): Statement[] {
  const input = typeof command === "string" ? command : "";
  if (scopeDepth > 0 && input === cachedCommand) return cachedStatements;
  const out: Statement[] = [];
  collect(input, 0, out);
  if (scopeDepth > 0) {
    cachedCommand = input;
    cachedStatements = out;
  }
  return out;
}

const WRAPPERS = new Set(["sudo", "doas", "command", "exec", "nohup", "time", "nice", "builtin"]);
const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-h", "-p", "-C", "-r", "-t", "-U"]);

function baseName(token: string): string {
  let end = token.length;
  while (end > 0 && token.charAt(end - 1) === "/") end--;
  const trimmed = token.slice(0, end);
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

const REDIRECTION_RE = /^(?:\d+|&)?(?:<<<|<<|>>|<>|>&|<&|>\||[<>])(.*)$/s;

/** Tokens taken by a redirection at `i`: 1 when the operand is attached (`2>/dev/null`), 2 when it follows (`2> /dev/null`), 0 if none. */
function redirectionLength(tokens: readonly string[], i: number): number {
  const m = REDIRECTION_RE.exec(tokens[i] ?? "");
  if (!m) return 0;
  return (m[1] ?? "") === "" ? 2 : 1;
}

/** Skips leading redirections, env assignments and wrappers like sudo/env/nohup to find the real program. */
function programOf(tokens: readonly string[]): { program: string; args: string[] } {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i] ?? "";
    const redirection = redirectionLength(tokens, i);
    if (redirection > 0) {
      i += redirection;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
    } else if (baseName(t) === "env") {
      // `env` is a wrapper only when it is followed by a command; bare `env` dumps the environment.
      let j = i + 1;
      while (j < tokens.length && /^(?:-|[A-Za-z_][A-Za-z0-9_]*=)/.test(tokens[j] ?? "")) j++;
      if (j >= tokens.length) break;
      i = j;
    } else if (WRAPPERS.has(baseName(t))) {
      const wrapper = baseName(t);
      i++;
      while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
        i += wrapper === "sudo" && SUDO_ARG_FLAGS.has(tokens[i] ?? "") ? 2 : 1;
      }
    } else {
      break;
    }
  }
  return { program: baseName(tokens[i] ?? ""), args: tokens.slice(i + 1) };
}

function someStatement(command: string, test: (statement: Statement) => boolean): boolean {
  return analyze(command).some(test);
}

function someStage(command: string, test: (stage: Stage, statement: Statement, index: number) => boolean): boolean {
  for (const statement of analyze(command)) {
    for (let i = 0; i < statement.stages.length; i++) {
      const stage = statement.stages[i];
      if (stage && test(stage, statement, i)) return true;
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                              */
/* -------------------------------------------------------------------------- */

const SYSTEM_DIRS = new Set([
  "etc", "usr", "var", "home", "boot", "bin", "sbin", "lib", "lib64", "root", "opt", "srv", "sys", "proc", "dev",
]);
const HOME_PREFIX_RE = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/** Root, home or a top-level system directory, after POSIX normalisation (`//`, `.`, `..`, trailing `/`). */
function isCatastrophicTarget(token: string): boolean {
  const home = HOME_PREFIX_RE.exec(token);
  if (!home && !token.startsWith("/")) return false;
  const stack: string[] = [];
  for (const part of token.slice(home ? home[0].length : 0).split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") stack.push(part);
    else if (stack.length > 0) stack.pop();
    else if (home) return true; // above the home directory
  }
  if (stack.length > 0 && /^\*+$/.test(stack[stack.length - 1] ?? "")) stack.pop();
  if (stack.length === 0) return true;
  return !home && stack.length === 1 && SYSTEM_DIRS.has(stack[0] ?? "");
}

function isSensitivePath(rawToken: string): boolean {
  let token = rawToken.replace(/^<+/, "");
  token = token.replace(/^[A-Za-z0-9_-]*=/, "").replace(/^@/, "");
  if (token === "" || token.startsWith("-")) return false;
  if (/^\/proc\/[^/]+\/environ$/.test(token)) return true;
  const name = baseName(token);
  if (/^\.env(?:\.[\w.-]+)?$/.test(name)) {
    return !/^\.env\.(?:example|sample|template|dist|defaults?)$/.test(name);
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_[\w-]+)?$/.test(name)) return true;
  return /\.pem$/.test(name);
}

const READERS = new Set([
  "cat", "head", "tail", "less", "more", "bat", "batcat", "nl", "tac", "strings", "xxd", "od",
  "hexdump", "grep", "egrep", "fgrep", "rg", "awk", "sed", "cut", "base64",
]);
const NET_CLIENTS = new Set(["curl", "wget", "nc", "ncat", "netcat", "http", "https", "xh"]);
const ENCODERS = new Set(["base64", "xxd"]);

function stageReadsSecret(stage: Stage): boolean {
  const { program, args } = programOf(stage.tokens);
  return READERS.has(program) && args.some(isSensitivePath);
}

function stageDumpsEnv(stage: Stage): boolean {
  const { program, args } = programOf(stage.tokens);
  if (program === "env") return args.every((a) => /^(?:-|[A-Za-z_][A-Za-z0-9_]*=)/.test(a));
  if (program === "printenv") return args.every((a) => a.startsWith("-"));
  if (program === "export") return args.length === 1 && args[0] === "-p";
  return false;
}

function stageIsSecretSource(stage: Stage): boolean {
  return stageReadsSecret(stage) || stageDumpsEnv(stage);
}

function substitutionsRevealSecret(command: string): boolean {
  for (const inner of extractSubstitutions(command)) {
    const statements: Statement[] = [];
    collect(inner, MAX_DEPTH - 1, statements);
    if (statements.some((s) => s.stages.some(stageIsSecretSource))) return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Rule matchers                                                               */
/* -------------------------------------------------------------------------- */

function matchRmRoot(command: string): boolean {
  return someStage(command, (stage) => {
    const { program, args } = programOf(stage.tokens);
    if (program !== "rm") return false;
    let recursive = false;
    let afterDashes = false;
    const targets: string[] = [];
    for (let k = 0; k < args.length; k++) {
      const a = args[k] ?? "";
      const redirection = redirectionLength(args, k);
      if (redirection > 0) k += redirection - 1;
      else if (!afterDashes && a === "--") afterDashes = true;
      // GNU getopt_long accepts any unambiguous prefix: --r, --rec, ... --recursive.
      else if (!afterDashes && a.length >= 3 && "--recursive".startsWith(a)) recursive = true;
      else if (!afterDashes && /^-[A-Za-z]+$/.test(a)) recursive ||= /[rR]/.test(a);
      else if (!afterDashes && a.startsWith("-")) continue;
      else targets.push(a);
    }
    return recursive && targets.some(isCatastrophicTarget);
  });
}

function matchMkfsDd(command: string): boolean {
  return someStage(command, (stage) => {
    const { program, args } = programOf(stage.tokens);
    if (/^mkfs(?:\.[A-Za-z0-9]+)?$/.test(program)) return true;
    if (program !== "dd") return false;
    return args.some((a) => /^of=\/dev\/(?!null$|zero$|stdout$|stderr$|tty$|fd\/)/.test(a));
  });
}

const PROTECTED_BRANCHES = new Set(["main", "master", "production"]);

function gitInvocation(stage: Stage): { sub: string; args: string[] } | null {
  const { program, args } = programOf(stage.tokens);
  if (program !== "git") return null;
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) {
    i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(args[i] ?? "") ? 2 : 1;
  }
  const sub = args[i];
  return sub === undefined ? null : { sub, args: args.slice(i + 1) };
}

function refspecDestination(refspec: string): string {
  const dest = refspec.replace(/^\+/, "").split(":").pop() ?? "";
  return dest.replace(/^refs\/heads\//, "");
}

function matchGitForcePushProtected(command: string): boolean {
  return someStage(command, (stage) => {
    const git = gitInvocation(stage);
    if (!git || git.sub !== "push") return false;
    const { args } = git;
    const hardForce = args.some((a) => a === "--force" || (/^-[A-Za-z]+$/.test(a) && a.includes("f")));
    const leaseForce = args.some((a) => a === "--force-with-lease" || a.startsWith("--force-with-lease="));
    const positional: string[] = [];
    let repoGiven = false;
    for (let k = 0; k < args.length; k++) {
      const a = args[k] ?? "";
      if (a === "-o" || a === "--push-option" || a === "--receive-pack" || a === "--exec") k++;
      else if (a === "--repo") {
        repoGiven = true;
        k++;
      } else if (a.startsWith("--repo=")) repoGiven = true;
      else if (!a.startsWith("-")) positional.push(a);
    }
    // With --repo the remote is not positional, so every positional argument is a refspec.
    const refspecs = repoGiven ? positional : positional.slice(1);
    const plusForce = refspecs.some((r) => r.startsWith("+"));
    if (!hardForce && !leaseForce && !plusForce) return false;
    if (refspecs.some((r) => PROTECTED_BRANCHES.has(refspecDestination(r)))) return true;
    // No explicit target: a hard force may hit the current (possibly protected) branch.
    if (hardForce && refspecs.length === 0) return true;
    return hardForce && args.some((a) => a === "--all" || a === "--mirror");
  });
}

function matchGitAddAll(command: string): boolean {
  return someStage(command, (stage) => {
    const git = gitInvocation(stage);
    if (!git || git.sub !== "add") return false;
    return git.args.some(
      (a) =>
        a === "--all" ||
        a === "." ||
        a === "./" ||
        a === "*" ||
        a === ":/" ||
        (/^-[A-Za-z]+$/.test(a) && a.includes("A")),
    );
  });
}

function matchGitResetHard(command: string): boolean {
  return someStage(command, (stage) => {
    const git = gitInvocation(stage);
    return git?.sub === "reset" && git.args.includes("--hard");
  });
}

function matchSecretRead(command: string): boolean {
  return someStatement(command, (statement) => {
    let sinkAfter = false;
    for (let i = statement.stages.length - 1; i >= 0; i--) {
      const stage = statement.stages[i];
      if (!stage) continue;
      if (stageReadsSecret(stage)) return true;
      if (sinkAfter && stageDumpsEnv(stage)) return true;
      const { program } = programOf(stage.tokens);
      if (NET_CLIENTS.has(program) || ENCODERS.has(program)) sinkAfter = true;
    }
    return false;
  });
}

function matchSecretPipeRemote(command: string): boolean {
  let hasNetClient = false;
  const direct = someStatement(command, (statement) => {
    let hasSecretSource = false;
    for (const stage of statement.stages) {
      const { program, args } = programOf(stage.tokens);
      if (NET_CLIENTS.has(program)) {
        hasNetClient = true;
        if (hasSecretSource || args.some(isSensitivePath)) return true;
      }
      if (stageIsSecretSource(stage)) hasSecretSource = true;
    }
    return false;
  });
  if (direct) return true;
  return hasNetClient && substitutionsRevealSecret(command);
}

const SQL_CLIENTS = new Set([
  "psql", "mysql", "mariadb", "sqlite3", "sqlite", "mongosh", "mongo", "sqlcmd", "duckdb",
  "clickhouse-client", "cockroach", "usql", "turso",
]);

const SQL_RUNNERS = new Set(["npx", "pnpx", "pnpm", "bunx", "yarn", "npm"]);
const SCRIPT_RUNNERS = new Set(["node", "nodejs", "bun", "tsx", "ts-node", "deno"]);
/** Programs that run another command given as arguments (containers, remote shells, xargs). */
const EXEC_FORWARDERS = new Set(["docker", "podman", "kubectl", "ssh", "xargs", "timeout", "nsenter"]);
const WRANGLER_TOKEN_RE = /^(?:.*\/)?wrangler(?:@[^\s/]+)?(?:\.c?js|\.mjs)?$/;

function isWranglerToken(token: string): boolean {
  return WRANGLER_TOKEN_RE.test(token);
}

function isSqlClientInvocation(program: string, args: readonly string[]): boolean {
  if (SQL_CLIENTS.has(program)) return true;
  if (isWranglerToken(program)) return args.includes("d1");
  if (SQL_RUNNERS.has(program) || SCRIPT_RUNNERS.has(program)) {
    return args.some(isWranglerToken) && args.includes("d1");
  }
  if (EXEC_FORWARDERS.has(program)) {
    return args.some((a) => SQL_CLIENTS.has(baseName(a))) || (args.some(isWranglerToken) && args.includes("d1"));
  }
  return false;
}

function usesSqlClient(command: string): boolean {
  return someStage(command, (stage) => {
    const { program, args } = programOf(stage.tokens);
    return isSqlClientInvocation(program, args);
  });
}

const SQL_IDENT = "(?:\"[^\"]*\"|`[^`]*`|\\[[^\\]]*\\]|[^\\s\"'`;.,()\\[\\]]+)";
const DELETE_TARGET_RE = new RegExp(`^\\s*${SQL_IDENT}(?:\\s*\\.\\s*${SQL_IDENT})*`);
const DELETE_ALIAS_RE = new RegExp(
  `^(?:\\s+AS)?\\s+(?!(?:WHERE|USING|RETURNING|ORDER|LIMIT|OUTPUT)\\b)${SQL_IDENT}`,
  "i",
);

function hasUnboundedDelete(rawSql: string): boolean {
  const sql = rawSql.replace(/\\(["'`])/g, "$1"); // shell-escaped quotes around identifiers
  for (const m of sql.matchAll(/\bDELETE\s+FROM\s+([^;]*)/gi)) {
    let rest = m[1] ?? "";
    rest = rest.replace(DELETE_TARGET_RE, "").replace(DELETE_ALIAS_RE, "");
    rest = rest.split(/["']/)[0] ?? "";
    if (!/\bWHERE\b/i.test(rest)) return true;
  }
  return false;
}

function matchDbDropTruncate(command: string): boolean {
  if (typeof command !== "string") return false;
  if (someStage(command, (stage) => programOf(stage.tokens).program === "dropdb")) return true;
  const sql = command.replace(/\s+/g, " ").trim();
  const bareSql = /^(?:DROP|TRUNCATE|DELETE)\s/i.test(sql);
  if (!bareSql && !usesSqlClient(command)) return false;
  return (
    /\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b/i.test(sql) ||
    // PostgreSQL makes TABLE optional: `TRUNCATE users`. `truncate -s 0 file` has no identifier after it.
    /\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?[\\"'`\[A-Za-z_]/i.test(sql) ||
    hasUnboundedDelete(sql)
  );
}

const DOWNLOADERS = new Set(["curl", "wget"]);

function matchCurlPipeShell(command: string): boolean {
  const piped = someStatement(command, (statement) => {
    let seenDownloader = false;
    for (let i = 0; i < statement.stages.length; i++) {
      const { program } = programOf(statement.stages[i]?.tokens ?? []);
      if (i > 0 && seenDownloader && SHELLS.has(program)) return true;
      if (DOWNLOADERS.has(program)) seenDownloader = true;
    }
    return false;
  });
  if (piped) return true;
  const hasProcessSubstitution = /<\(\s*(?:sudo\s+)?(?:curl|wget)\b/.test(command);
  const substituted = /^\s*(?:\$\(|`)\s*(?:sudo\s+)?(?:curl|wget)\b/;
  const statements = analyze(command);
  for (let k = 0; k < statements.length; k++) {
    for (const stage of statements[k]?.stages ?? []) {
      const { program, args } = programOf(stage.tokens);
      if (program === "eval") {
        // eval "$(curl ...)" keeps the substitution in one token; the unquoted form leaves a dangling `$`.
        if (substituted.test(args.join(" "))) return true;
        const last = args[args.length - 1];
        if ((last === undefined || last.endsWith("$")) && args.length <= 1) {
          // Skip the re-lexed bare `$` that eval's own arguments leave behind.
          let n = k + 1;
          while (n < statements.length && statements[n]?.stages.length === 1 && statements[n]?.stages[0]?.tokens.join("") === "$") n++;
          const next = statements[n]?.stages[0];
          if (next && DOWNLOADERS.has(programOf(next.tokens).program)) return true;
        }
        continue;
      }
      if (!SHELLS.has(program)) continue;
      if (hasProcessSubstitution && args.includes("<")) return true;
      const idx = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
      const script = idx >= 0 ? args[idx + 1] : undefined;
      if (script !== undefined && substituted.test(script)) return true;
    }
  }
  return false;
}

function matchChmod777Recursive(command: string): boolean {
  return someStage(command, (stage) => {
    const { program, args } = programOf(stage.tokens);
    if (program !== "chmod") return false;
    const recursive = args.some(
      (a) => a === "--recursive" || (/^-[A-Za-z]+$/.test(a) && a.includes("R")),
    );
    const wideOpen = args.some((a) => /^0?777$/.test(a) || /^(?:a|ugo)?[+=]rwx$/.test(a));
    return recursive && wideOpen && args.some(isCatastrophicTarget);
  });
}

function matchesBb(command: string, group: string, test: (args: string[]) => boolean): boolean {
  return someStage(command, (stage) => {
    const { program, args } = programOf(stage.tokens);
    if (program !== "bb" || args[0] !== group) return false;

    const commandArgs: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const redirection = redirectionLength(args, i);
      if (redirection > 0) i += redirection - 1;
      else commandArgs.push(args[i]);
    }
    return test(commandArgs);
  });
}

const receiptArgumentValue = /^(?:d(?:i)?sp-[a-z0-9][a-z0-9-]{4,}[a-z0-9]|[a-f0-9]{16,64})$/i;

function hasReceiptArgument(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--prompt" || arg === "--title" || arg === "--prompt-file") {
      i++; // These values may contain receipt flags as literal text.
      continue;
    }
    const inlineReceipt = /^--(?:dispatch|harness)-receipt=(.*)$/s.exec(arg);
    if (inlineReceipt && receiptArgumentValue.test(inlineReceipt[1])) return true;
    if (arg === "--dispatch-receipt" || arg === "--harness-receipt") {
      if (receiptArgumentValue.test(args[i + 1] ?? "")) return true;
    }
  }
  return false;
}

function matchRawThreadSpawn(command: string): boolean {
  return matchesBb(command, "thread", ([operation, ...args]) =>
    (operation === "spawn" || operation === "create") && !hasReceiptArgument(args),
  );
}

function matchSyncThreadWait(command: string): boolean {
  return matchesBb(command, "thread", ([operation]) => operation === "wait");
}

function matchAdhocIntegratorSend(command: string): boolean {
  return matchesBb(command, "crew", ([operation, target = "", ...message]) =>
    operation === "send" &&
    /integrator|integrador/i.test(target) &&
    !message.some((arg) => /\b(?:PASS|MERGE_READY|manifesto?)\b/i.test(arg)),
  );
}

const PLUGIN_MUTATIONS = new Set(["install", "uninstall", "reload", "enable", "disable"]);

function matchPluginMutateActive(command: string): boolean {
  return matchesBb(command, "plugin", ([operation]) => PLUGIN_MUTATIONS.has(operation));
}

/* -------------------------------------------------------------------------- */
/* Rule catalogue (bilingual EN + PT)                                          */
/* -------------------------------------------------------------------------- */

function rule(
  id: string,
  pack: GuardRulePackId,
  severity: GuardSeverity,
  title: GuardLocalizedText,
  description: GuardLocalizedText,
  remediation: GuardLocalizedText,
  match: (command: string) => boolean,
): GuardRule {
  return { id, pack, severity, title, description, remediation, enabledByDefault: true, match };
}

function safeMatch(fn: (command: string) => boolean): (command: string) => boolean {
  return (command) => {
    try {
      return fn(command);
    } catch {
      return false;
    }
  };
}

export const GUARD_RULE_PACKS: readonly GuardRulePack[] = [
  {
    id: "destructive-fs",
    title: { en: "Destructive filesystem operations", pt: "Operações destrutivas no sistema de ficheiros" },
    description: {
      en: "Commands that wipe the filesystem root, the home directory or raw block devices.",
      pt: "Comandos que apagam a raiz do sistema, a pasta pessoal ou dispositivos de blocos.",
    },
    rules: [
      rule(
        "fs-rm-root",
        "destructive-fs",
        "critical",
        { en: "Recursive delete of root or home", pt: "Remoção recursiva da raiz ou da pasta pessoal" },
        {
          en: "rm -r targeting /, /*, ~, $HOME or a top-level system directory.",
          pt: "rm -r a apontar a /, /*, ~, $HOME ou a um diretório de sistema de topo.",
        },
        {
          en: "Delete a specific, narrowly scoped path (for example ./dist) instead.",
          pt: "Apague antes um caminho específico e restrito (por exemplo ./dist).",
        },
        safeMatch(matchRmRoot),
      ),
      rule(
        "fs-mkfs-dd",
        "destructive-fs",
        "critical",
        { en: "Disk formatting or raw device write", pt: "Formatação de disco ou escrita direta em dispositivo" },
        {
          en: "mkfs.* or dd writing to a /dev/ block device destroys existing data.",
          pt: "mkfs.* ou dd a escrever num dispositivo /dev/ destrói os dados existentes.",
        },
        {
          en: "Double-check the target device and run such commands manually, outside the agent.",
          pt: "Confirme o dispositivo de destino e execute estes comandos manualmente, fora do agente.",
        },
        safeMatch(matchMkfsDd),
      ),
    ],
  },
  {
    id: "git-safety",
    title: { en: "Git history and staging safety", pt: "Segurança do histórico e do staging Git" },
    description: {
      en: "Commands that rewrite shared history, discard work or stage files blindly.",
      pt: "Comandos que reescrevem histórico partilhado, descartam trabalho ou fazem staging às cegas.",
    },
    rules: [
      rule(
        "git-force-push-protected",
        "git-safety",
        "high",
        { en: "Force push to a protected branch", pt: "Force push para um ramo protegido" },
        {
          en: "git push --force/-f targeting main, master or production.",
          pt: "git push --force/-f com destino a main, master ou production.",
        },
        {
          en: "Open a pull request, or use --force-with-lease on a feature branch.",
          pt: "Abra um pull request, ou use --force-with-lease num ramo de funcionalidade.",
        },
        safeMatch(matchGitForcePushProtected),
      ),
      rule(
        "git-add-all",
        "git-safety",
        "medium",
        { en: "Blind staging of all files", pt: "Staging cego de todos os ficheiros" },
        {
          en: "git add -A, --all or . may stage unintended files such as secrets or build output.",
          pt: "git add -A, --all ou . pode incluir ficheiros não intencionais, como segredos ou artefactos.",
        },
        {
          en: "Stage files by explicit path: git add src/a.ts.",
          pt: "Faça staging por caminho explícito: git add src/a.ts.",
        },
        safeMatch(matchGitAddAll),
      ),
      rule(
        "git-reset-hard",
        "git-safety",
        "high",
        { en: "Hard reset discards local work", pt: "Hard reset descarta trabalho local" },
        {
          en: "git reset --hard throws away uncommitted changes irrecoverably.",
          pt: "git reset --hard descarta alterações não confirmadas de forma irrecuperável.",
        },
        {
          en: "Commit or stash first, or use git restore on specific files.",
          pt: "Faça commit ou stash primeiro, ou use git restore em ficheiros específicos.",
        },
        safeMatch(matchGitResetHard),
      ),
    ],
  },
  {
    id: "secrets-exfiltration",
    title: { en: "Secrets exposure and exfiltration", pt: "Exposição e exfiltração de segredos" },
    description: {
      en: "Commands that print credential files or ship environment data to remote hosts.",
      pt: "Comandos que imprimem ficheiros de credenciais ou enviam dados do ambiente para servidores remotos.",
    },
    rules: [
      rule(
        "secret-read-dotenv",
        "secrets-exfiltration",
        "high",
        { en: "Direct read of secret files", pt: "Leitura direta de ficheiros secretos" },
        {
          en: "Printing .env files, SSH private keys or *.pem files, or piping the environment to an encoder or network client.",
          pt: "Impressão de ficheiros .env, chaves privadas SSH ou *.pem, ou envio do ambiente para um codificador ou cliente de rede.",
        },
        {
          en: "Reference variables by name and never print secret material into the session.",
          pt: "Referencie as variáveis pelo nome e nunca imprima material secreto na sessão.",
        },
        safeMatch(matchSecretRead),
      ),
      rule(
        "secret-pipe-remote",
        "secrets-exfiltration",
        "high",
        { en: "Secrets sent to a remote host", pt: "Segredos enviados para um servidor remoto" },
        {
          en: "curl/wget/nc sending environment dumps, .env files or keys.",
          pt: "curl/wget/nc a enviar dumps do ambiente, ficheiros .env ou chaves.",
        },
        {
          en: "Never upload credentials; use a dedicated secret manager or a short-lived token.",
          pt: "Nunca envie credenciais; use um gestor de segredos ou um token de curta duração.",
        },
        safeMatch(matchSecretPipeRemote),
      ),
    ],
  },
  {
    id: "database-irreversible",
    title: { en: "Irreversible database operations", pt: "Operações irreversíveis em bases de dados" },
    description: {
      en: "SQL that drops data structures or deletes every row.",
      pt: "SQL que elimina estruturas de dados ou apaga todas as linhas.",
    },
    rules: [
      rule(
        "db-drop-truncate",
        "database-irreversible",
        "critical",
        { en: "Drop, truncate or unbounded delete", pt: "Drop, truncate ou delete sem filtro" },
        {
          en: "DROP DATABASE/TABLE, TRUNCATE TABLE or DELETE FROM without WHERE in a direct SQL command.",
          pt: "DROP DATABASE/TABLE, TRUNCATE TABLE ou DELETE FROM sem WHERE num comando SQL direto.",
        },
        {
          en: "Take a backup, add a WHERE clause, and run destructive SQL through a reviewed migration.",
          pt: "Faça um backup, acrescente uma cláusula WHERE e execute SQL destrutivo numa migração revista.",
        },
        safeMatch(matchDbDropTruncate),
      ),
    ],
  },
  {
    id: "plugin-runtime-safety",
    title: { en: "Runtime and plugin safety", pt: "Segurança de execução e de plugins" },
    description: {
      en: "Running unreviewed remote code or opening permissions system-wide.",
      pt: "Execução de código remoto não revisto ou abertura de permissões em todo o sistema.",
    },
    rules: [
      rule(
        "shell-curl-pipe-sh",
        "plugin-runtime-safety",
        "high",
        { en: "Remote script piped into a shell", pt: "Script remoto encaminhado para uma shell" },
        {
          en: "curl/wget output piped into sh or bash runs unreviewed code.",
          pt: "A saída de curl/wget encaminhada para sh ou bash executa código não revisto.",
        },
        {
          en: "Download the script, inspect it, then run it explicitly.",
          pt: "Descarregue o script, inspecione-o e só depois execute-o explicitamente.",
        },
        safeMatch(matchCurlPipeShell),
      ),
      rule(
        "chmod-777-recursive",
        "plugin-runtime-safety",
        "high",
        { en: "World-writable permissions on the system root", pt: "Permissões totais na raiz do sistema" },
        {
          en: "chmod -R 777 on / or a top-level system directory.",
          pt: "chmod -R 777 em / ou num diretório de sistema de topo.",
        },
        {
          en: "Grant the minimum permissions on the specific path that needs them.",
          pt: "Atribua as permissões mínimas apenas ao caminho específico que as requer.",
        },
        safeMatch(matchChmod777Recursive),
      ),
    ],
  },
  {
    id: "harness-discipline",
    title: { en: "Harness discipline", pt: "Disciplina do harness" },
    description: {
      en: "Commands that bypass dispatch, block orchestration, skip integration checks or change active plugins.",
      pt: "Comandos que contornam o despacho, bloqueiam a orquestração, saltam verificações de integração ou alteram plugins activos.",
    },
    rules: [
      rule(
        "raw-thread-spawn",
        "harness-discipline",
        "high",
        { en: "Thread launched without a dispatch receipt", pt: "Thread lançada sem recibo de despacho" },
        {
          en: "A direct thread launch without a receipt leaves the child outside the dispatch audit.",
          pt: "O lançamento directo de uma thread sem recibo deixa a thread filha fora da auditoria de despacho.",
        },
        {
          en: "Route the launch through bb harness dispatch and record its receipt.",
          pt: "Encaminhe o lançamento por bb harness dispatch e registe o recibo.",
        },
        safeMatch(matchRawThreadSpawn),
      ),
      rule(
        "sync-thread-wait",
        "harness-discipline",
        "medium",
        { en: "Synchronous thread wait", pt: "Espera síncrona por uma thread" },
        {
          en: "bb thread wait holds the orchestration slot until the child responds.",
          pt: "bb thread wait mantém o lugar de orquestração ocupado até a thread filha responder.",
        },
        {
          en: "Release the turn to idle and let the child completion event resume orchestration.",
          pt: "Termine o turno em idle e retome a orquestração quando chegar o evento de conclusão da thread filha.",
        },
        safeMatch(matchSyncThreadWait),
      ),
      rule(
        "adhoc-integrator-send",
        "harness-discipline",
        "high",
        { en: "Integrator message without review evidence", pt: "Mensagem ao integrador sem provas da revisão" },
        {
          en: "An integration handoff needs a review verdict or a reference to the lot manifest.",
          pt: "O pedido de integração precisa do veredicto da revisão ou de uma referência ao manifesto do lote.",
        },
        {
          en: "Include the PASS or MERGE_READY result and the manifest reference when handing off the lot.",
          pt: "Inclua o resultado PASS ou MERGE_READY e a referência ao manifesto ao entregar o lote.",
        },
        safeMatch(matchAdhocIntegratorSend),
      ),
      rule(
        "plugin-mutate-active",
        "harness-discipline",
        "high",
        { en: "Active plugin change", pt: "Alteração de plugins activos" },
        {
          en: "Installing, removing, reloading, enabling or disabling a plugin can interrupt active work.",
          pt: "Instalar, remover, recarregar, activar ou desactivar um plugin pode interromper trabalho em curso.",
        },
        {
          en: "Apply the plugin change after active work finishes.",
          pt: "Aplique a alteração ao plugin quando terminar o trabalho em curso.",
        },
        safeMatch(matchPluginMutateActive),
      ),
    ],
  },
];

export const GUARD_RULES: readonly GuardRule[] = GUARD_RULE_PACKS.flatMap((pack) => pack.rules);

/* -------------------------------------------------------------------------- */
/* Audit-safe command preview                                                  */
/* -------------------------------------------------------------------------- */

const PREVIEW_MAX = 180;
const PREVIEW_INPUT_CAP = 4096;
const SECRET_NAME =
  "[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH|CREDENTIALS?)[A-Za-z0-9_]*";
const VALUE = `"(?:\\\\.|[^"\\\\])*(?:"|$)|'[^']*(?:'|$)|\\S+`;
const ARG_TOKEN = `(?:[^\\s;|&"']|"(?:\\\\.|[^"\\\\])*(?:"|$)|'[^']*(?:'|$'))+`;

type Mask = [RegExp, string | ((...groups: string[]) => string)];

const MYSQL_PASSWORD_ARG_RE = new RegExp(`(^|\\s)(-p)(?=[^\\s-])${ARG_TOKEN}`, "g");

const MASKS: ReadonlyArray<Mask> = [
  [/\bBearer\s+[^\s"']+/gi, "Bearer ***"],
  [/\bBasic\s+[A-Za-z0-9+/=]{2,}/gi, "Basic ***"],
  [new RegExp(`\\b(${SECRET_NAME})\\s*=\\s*(?:${VALUE})`, "gi"), "$1=***"],
  [new RegExp(`(--?(?:password|passwd|token|secret|api-?key|access-?key))(=|\\s+)(?:${VALUE})`, "gi"), "$1$2***"],
  // Full quoted header argument (e.g. -H "x-api-key: demo value" or -H 'x-api-key: "secret"').
  [/"(\s*)(x-api-key|x-auth-token|api-key)(\s*:\s*)(?:\\.|[^"\\])*(?:"|$)/gi, '"$1$2$3***"'],
  [/'(\s*)(x-api-key|x-auth-token|api-key)(\s*:\s*)[^']*(?:'|$)/gi, "'$1$2$3***'"],
  [new RegExp(`\\b(x-api-key|x-auth-token|api-key)\\s*:\\s*(?:"(?:\\\\.|[^"\\\\])*(?:"|$)|'[^']*(?:'|$)|[^\\s"']+)`, "gi"), "$1: ***"],
  // curl/wget style credentials, only when the value looks like user:password.
  [
    new RegExp(`(--user|--proxy-user)(=|\\s+)(${VALUE})`, "g"),
    (m, flag = "", sep = "", value = "") => (value.includes(":") ? `${flag}${sep}***` : m),
  ],
  [
    new RegExp(`(?<![\\w-])(-[uU])(\\s*)(${VALUE})`, "g"),
    (m, flag = "", sep = "", value = "") => (value.includes(":") ? `${flag}${sep}***` : m),
  ],
  // mysql/mariadb take the password glued to -p (a bare -p prompts for it); mask every -p<val> in the invocation.
  [
    new RegExp(`\\b(?:mysql|mysqldump|mysqladmin|mariadb)(?:\\s+${ARG_TOKEN})+`, "g"),
    (invocation) => invocation.replace(MYSQL_PASSWORD_ARG_RE, "$1$2***"),
  ],
  [/(:\/\/[^\s:/@]+):[^\s@/]+@/g, "$1:***@"],
  [
    /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*)/g,
    "***",
  ],
];

/** Collapses whitespace, masks credentials and cuts to 180 characters. Safe to persist. */
export function sanitizeCommandPreview(command: string): string {
  return sanitizeAuditPreview(command, PREVIEW_MAX);
}

/** Applies the same redaction to audit fields with a different preview limit. */
export function sanitizeAuditPreview(value: string, maxLength: number): string {
  let text = (typeof value === "string" ? value : "").slice(0, PREVIEW_INPUT_CAP);
  text = text.replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of MASKS) {
    text = typeof replacement === "string" ? text.replace(pattern, replacement) : text.replace(pattern, replacement);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}
