import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SendCrewInput, SendCrewResult } from "./executors";

export function defaultHarnessRuntimeConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const releasesRoot = env.HARNESS_RELEASES_ROOT ?? join(home, ".bb-main", "harness-releases");
  const current = join(releasesRoot, "current", "locais", "fluxo", "harness-runtime-config.json");
  if (existsSync(current)) return current;
  return join(home, ".agents", "locais", "fluxo", "harness-runtime-config.json");
}

export interface BbCliRunnerResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export type BbCliRunner = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<BbCliRunnerResult>;

export interface ResolvedIntegratorCrewTarget {
  ok: true;
  crew: string;
  memberAddress: string;
  projectId: string;
  threadId: string;
  shift: number | null;
  status: string | null;
}

export interface FailedIntegratorCrewTarget {
  ok: false;
  error: string;
}

export type ResolveIntegratorCrewResult =
  | ResolvedIntegratorCrewTarget
  | FailedIntegratorCrewTarget;

interface HarnessRuntimeIntegratorEntry {
  integratorProjectId?: string;
  memberAddress?: string;
}

interface HarnessRuntimeConfigShape {
  integratorsByDomain?: Record<string, HarnessRuntimeIntegratorEntry>;
  projectDomainMap?: Record<string, string>;
}

export function lookupRuntimeIntegrator(
  projectId: string,
  runtimeConfigPath: string = process.env.HARNESS_RUNTIME_CONFIG_PATH ?? defaultHarnessRuntimeConfigPath(),
): { integratorProjectId: string; memberAddress: string; crew: string } | null {
  if (!runtimeConfigPath || !existsSync(runtimeConfigPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(runtimeConfigPath, "utf8")) as HarnessRuntimeConfigShape;
    const domain = parsed.projectDomainMap?.[projectId];
    if (!domain) return null;
    const entry = parsed.integratorsByDomain?.[domain];
    const integratorProjectId = entry?.integratorProjectId?.trim();
    const memberAddress = entry?.memberAddress?.trim();
    if (!integratorProjectId || !memberAddress || !memberAddress.includes("@")) return null;
    const crew = memberAddress.split("@")[1]!.trim();
    if (!crew) return null;
    return { integratorProjectId, memberAddress, crew };
  } catch {
    return null;
  }
}

export function createDefaultBbCliRunner(resolveBbCli: () => string): BbCliRunner {
  return (args, timeoutMs) =>
    new Promise((resolveRun) => {
      execFile(
        resolveBbCli(),
        [...args],
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const code = typeof (error as NodeJS.ErrnoException).code === "number"
              ? Number((error as NodeJS.ErrnoException).code)
              : 1;
            resolveRun({
              status: code,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
              error: String(stderr ?? "").trim() || error.message || "bb command failed",
            });
            return;
          }
          resolveRun({
            status: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
        },
      );
    });
}

export async function resolveIntegratorCrewTarget(params: {
  crew: string;
  memberAddress: string;
  projectId: string;
  runBb: BbCliRunner;
  runtimeConfigPath?: string;
  timeoutMs?: number;
}): Promise<ResolveIntegratorCrewResult> {
  const timeoutMs = params.timeoutMs ?? 15_000;
  const runtimeConfigPath =
    params.runtimeConfigPath ??
    process.env.HARNESS_RUNTIME_CONFIG_PATH ??
    defaultHarnessRuntimeConfigPath();

  let effectiveProjectId = params.projectId.trim();
  let effectiveCrew = params.crew.trim();
  let effectiveMemberAddress = params.memberAddress.trim();

  // Se o projecto estiver mapeado no harness-runtime-config.json para outro projecto de integrador
  // (projecto de código → projecto da crew do integrador do domínio), usa o projecto da crew.
  const mapped = lookupRuntimeIntegrator(effectiveProjectId, runtimeConfigPath);
  if (mapped && (!effectiveMemberAddress || effectiveMemberAddress === mapped.memberAddress)) {
    effectiveProjectId = mapped.integratorProjectId;
    effectiveCrew = effectiveCrew || mapped.crew;
    effectiveMemberAddress = effectiveMemberAddress || mapped.memberAddress;
  }

  if (!effectiveProjectId || !effectiveCrew || !effectiveMemberAddress) {
    return {
      ok: false,
      error: "alvo do integrador incompleto (projectId/crew/memberAddress em falta)",
    };
  }

  const psRes = await params.runBb(
    ["crew", "ps", effectiveCrew, "--project", effectiveProjectId, "--json"],
    timeoutMs,
  );
  if (psRes.status !== 0) {
    return {
      ok: false,
      error: `bb crew ps ${effectiveCrew} --project ${effectiveProjectId} falhou: ${psRes.error || psRes.stderr.trim() || `rc=${psRes.status}`}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(psRes.stdout || "[]");
  } catch {
    return {
      ok: false,
      error: `bb crew ps ${effectiveCrew} --project ${effectiveProjectId} devolveu JSON inválido`,
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      error: `bb crew ps ${effectiveCrew} --project ${effectiveProjectId} não devolveu lista de crews`,
    };
  }

  const crewRecord = parsed.find(
    (entry): entry is { name?: string; status?: string; members?: Array<Record<string, unknown>> } =>
      Boolean(entry && typeof entry === "object" && (entry as { name?: unknown }).name === effectiveCrew),
  );
  if (!crewRecord) {
    return {
      ok: false,
      error: `crew "${effectiveCrew}" não encontrada em ${effectiveProjectId}`,
    };
  }

  const memberKey = effectiveMemberAddress.includes("@")
    ? effectiveMemberAddress.split("@")[0]!
    : effectiveMemberAddress;
  const members = Array.isArray(crewRecord.members) ? crewRecord.members : [];
  const member = members.find((m) => {
    const addr = typeof m.address === "string" ? m.address.trim() : "";
    const key = typeof m.key === "string" ? m.key.trim() : "";
    return addr === effectiveMemberAddress || key === memberKey;
  });
  if (!member) {
    return {
      ok: false,
      error: `membro "${effectiveMemberAddress}" não encontrado na crew "${effectiveCrew}" (${effectiveProjectId})`,
    };
  }

  const threadState = typeof member.thread === "string" ? member.thread.trim() : "";
  const threadId = typeof member.threadId === "string" ? member.threadId.trim() : "";
  if ((threadState && threadState !== "present") || !threadId) {
    return {
      ok: false,
      error: `membro "${effectiveMemberAddress}" sem thread activa na crew "${effectiveCrew}" (${effectiveProjectId})`,
    };
  }

  return {
    ok: true,
    crew: effectiveCrew,
    memberAddress: typeof member.address === "string" && member.address.trim()
      ? member.address.trim()
      : effectiveMemberAddress,
    projectId: effectiveProjectId,
    threadId,
    shift: typeof member.shift === "number" ? member.shift : null,
    status: typeof member.status === "string" ? member.status : null,
  };
}

export function createValidatedSendCrew(params: {
  runBb: BbCliRunner;
  runtimeConfigPath?: string;
  timeoutMs?: number;
}): (input: SendCrewInput) => Promise<SendCrewResult> {
  const timeoutMs = params.timeoutMs ?? 15_000;
  return async (input: SendCrewInput): Promise<SendCrewResult> => {
    const resolved = await resolveIntegratorCrewTarget({
      crew: input.crew,
      memberAddress: input.memberAddress,
      projectId: input.projectId,
      runBb: params.runBb,
      runtimeConfigPath: params.runtimeConfigPath,
      timeoutMs,
    });
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }

    const subject = `Porta de fusão: ${input.trainId}`;
    const mergeKeyLabel = input.mergeKey?.trim() || input.trainId;
    const shaLabel = input.compositeSha?.trim() || "n/a";
    const body = `Fusão concluída no comboio ${input.trainId} [mergeKey: ${mergeKeyLabel}; compositeSha: ${shaLabel}] (manifesto: ${input.manifestPath}). Avançar publicação/verificação segundo o mandato do domínio (idempotente se repetido).`;
    const sendRes = await params.runBb(
      [
        "crew",
        "send",
        resolved.memberAddress,
        body,
        "--crew",
        resolved.crew,
        "--subject",
        subject,
        "--project",
        resolved.projectId,
        "--json",
      ],
      timeoutMs,
    );
    if (sendRes.status !== 0) {
      return {
        ok: false,
        error: sendRes.error || sendRes.stderr.trim() || `bb crew send falhou (rc=${sendRes.status})`,
      };
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(sendRes.stdout || "");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, error: "bb crew send devolveu resposta JSON inesperada" };
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      return { ok: false, error: "bb crew send não devolveu JSON válido" };
    }

    if (parsed.ok === false) {
      const errObj = parsed.error as { message?: string } | string | undefined;
      const errMsg =
        typeof errObj === "string"
          ? errObj
          : typeof errObj?.message === "string"
            ? errObj.message
            : "bb crew send devolveu ok: false";
      return { ok: false, error: errMsg };
    }

    const messageId =
      typeof parsed.messageId === "string" && parsed.messageId.trim()
        ? parsed.messageId.trim()
        : typeof parsed.id === "string" && parsed.id.trim()
          ? parsed.id.trim()
          : undefined;
    if (!messageId && parsed.ok !== true) {
      return {
        ok: false,
        error: "bb crew send não devolveu confirmação de entrega (messageId/id/ok)",
      };
    }

    return { ok: true, messageId };
  };
}
