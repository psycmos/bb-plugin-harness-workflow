import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { localizedTextSchema, roleIdSchema, type LocalizedText, type RoleId } from "./types";

export const PROMPTS_KV_KEY = "harness:prompts:v1" as const;
export const PROMPT_TEMPLATE_ID_PATTERN = /^[a-z]+(\.[a-z0-9-]+)+$/;
export const PROMPT_TEMPLATE_MAX_BYTES = 32 * 1024;
export const PROMPT_TEMPLATE_REQUIRED_PLACEHOLDER = "{{TASK}}";
export const PROMPT_TEMPLATE_HISTORY_LIMIT = 10;

export const PromptTemplateIdSchema = z
  .string()
  .regex(PROMPT_TEMPLATE_ID_PATTERN, "Prompt template id must match ^[a-z]+(\\.[a-z0-9-]+)+$");

export const PromptTemplateSourceSchema = z.enum(["default", "stored"]);
export const PromptTemplateSha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "sha256 must be 64 lowercase hex characters");
export const PromptTemplateUpdatedBySchema = z.string().trim().min(1).max(120);

export const PromptTemplateV1Schema = z.strictObject({
  id: PromptTemplateIdSchema,
  role: roleIdSchema,
  title: localizedTextSchema,
  body: z.string().min(1),
  version: z.number().int().min(0),
  sha256: PromptTemplateSha256Schema,
  source: PromptTemplateSourceSchema,
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: PromptTemplateUpdatedBySchema.nullable(),
});

export type PromptTemplateV1 = z.infer<typeof PromptTemplateV1Schema>;
export type PromptTemplateSource = z.infer<typeof PromptTemplateSourceSchema>;

export const PromptTemplateHistoryEntryV1Schema = z.strictObject({
  version: z.number().int().min(0),
  sha256: PromptTemplateSha256Schema,
  source: PromptTemplateSourceSchema,
  body: z.string().min(1),
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: PromptTemplateUpdatedBySchema.nullable(),
});
export type PromptTemplateHistoryEntryV1 = z.infer<typeof PromptTemplateHistoryEntryV1Schema>;

export const PromptTemplateRecordV1Schema = PromptTemplateV1Schema.extend({
  history: z.array(PromptTemplateHistoryEntryV1Schema).max(PROMPT_TEMPLATE_HISTORY_LIMIT),
});
export type PromptTemplateRecordV1 = z.infer<typeof PromptTemplateRecordV1Schema>;

export const StoredPromptEntryV1Schema = z.strictObject({
  id: PromptTemplateIdSchema,
  body: z.string().min(1),
  version: z.number().int().min(1),
  sha256: PromptTemplateSha256Schema,
  source: PromptTemplateSourceSchema,
  updatedAt: z.iso.datetime(),
  updatedBy: PromptTemplateUpdatedBySchema,
  history: z.array(PromptTemplateHistoryEntryV1Schema).max(PROMPT_TEMPLATE_HISTORY_LIMIT),
});
export type StoredPromptEntryV1 = z.infer<typeof StoredPromptEntryV1Schema>;

export const StoredPromptTemplatesV1Schema = z.strictObject({
  version: z.literal(1),
  entries: z.record(z.string(), StoredPromptEntryV1Schema),
});
export type StoredPromptTemplatesV1 = z.infer<typeof StoredPromptTemplatesV1Schema>;

export interface PromptTemplateSeedSpec {
  readonly id: KnownPromptTemplateId;
  readonly role: RoleId;
  readonly title: LocalizedText;
  readonly seedFile: string;
  readonly requiredPlaceholders: readonly string[];
}

export const KNOWN_PROMPT_TEMPLATES = {
  "triager.intake": {
    id: "triager.intake",
    role: "triager",
    title: {
      en: "Intake task classifier",
      pt: "Classificador de tarefas à entrada",
    },
    seedFile: "prompts/triager.intake.md",
    requiredPlaceholders: [PROMPT_TEMPLATE_REQUIRED_PLACEHOLDER],
  },
} as const satisfies Record<string, {
  readonly id: string;
  readonly role: RoleId;
  readonly title: LocalizedText;
  readonly seedFile: string;
  readonly requiredPlaceholders: readonly string[];
}>;

export type KnownPromptTemplateId = keyof typeof KNOWN_PROMPT_TEMPLATES;

export const KNOWN_PROMPT_TEMPLATE_IDS = Object.keys(KNOWN_PROMPT_TEMPLATES) as readonly KnownPromptTemplateId[];

export type PromptTemplateValidationErrorCode =
  | "invalid_id"
  | "empty_body"
  | "body_too_large"
  | "missing_placeholder"
  | "invalid_version";

export class UnknownPromptTemplateError extends Error {
  readonly code = "unknown_prompt_template" as const;
  readonly id: string;

  constructor(id: string) {
    super(`Unknown prompt template id: ${id}`);
    this.name = "UnknownPromptTemplateError";
    this.id = id;
  }
}

export class PromptTemplateValidationError extends Error {
  readonly code: PromptTemplateValidationErrorCode;

  constructor(code: PromptTemplateValidationErrorCode, message: string) {
    super(message);
    this.name = "PromptTemplateValidationError";
    this.code = code;
  }
}

export class PromptTemplateVersionConflictError extends Error {
  readonly code = "version_conflict" as const;
  readonly id: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(id: string, expectedVersion: number, actualVersion: number) {
    super(`Prompt template version conflict for ${id}: expected ${expectedVersion}, actual ${actualVersion}`);
    this.name = "PromptTemplateVersionConflictError";
    this.id = id;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class PromptTemplateSeedUnavailableError extends Error {
  readonly code = "seed_unavailable" as const;
  readonly id: string;

  constructor(id: string, detail: string) {
    super(`Prompt template seed unavailable for ${id}: ${detail}`);
    this.name = "PromptTemplateSeedUnavailableError";
    this.id = id;
  }
}

export class PromptTemplateInvalidStateError extends Error {
  readonly code = "invalid_state" as const;

  constructor(detail: string) {
    super(`Invalid stored prompt templates state: ${detail}`);
    this.name = "PromptTemplateInvalidStateError";
  }
}

export function isValidPromptTemplateId(id: string): boolean {
  return PROMPT_TEMPLATE_ID_PATTERN.test(id);
}

export function isKnownPromptTemplateId(id: string): id is KnownPromptTemplateId {
  return isValidPromptTemplateId(id) && Object.hasOwn(KNOWN_PROMPT_TEMPLATES, id);
}

export function getPromptTemplateSpec(id: string): PromptTemplateSeedSpec | undefined {
  if (!isKnownPromptTemplateId(id)) return undefined;
  return KNOWN_PROMPT_TEMPLATES[id];
}

export function listKnownPromptTemplateSpecs(): readonly PromptTemplateSeedSpec[] {
  return KNOWN_PROMPT_TEMPLATE_IDS.map((id) => KNOWN_PROMPT_TEMPLATES[id]);
}

export function computePromptTemplateSha256(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export type PromptTemplateBodyValidationResult =
  | { readonly valid: true; readonly bytes: number }
  | { readonly valid: false; readonly code: PromptTemplateValidationErrorCode; readonly message: string };

export function validatePromptTemplateBody(
  body: unknown,
  requiredPlaceholders: readonly string[] = [PROMPT_TEMPLATE_REQUIRED_PLACEHOLDER],
): PromptTemplateBodyValidationResult {
  if (typeof body !== "string" || body.trim().length === 0) {
    return {
      valid: false,
      code: "empty_body",
      message: "Prompt template body must be a non-empty string.",
    };
  }
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > PROMPT_TEMPLATE_MAX_BYTES) {
    return {
      valid: false,
      code: "body_too_large",
      message: `Prompt template body exceeds maximum size (${bytes} > ${PROMPT_TEMPLATE_MAX_BYTES} bytes).`,
    };
  }
  for (const placeholder of requiredPlaceholders) {
    if (!body.includes(placeholder)) {
      return {
        valid: false,
        code: "missing_placeholder",
        message: `Prompt template body must include required placeholder ${placeholder}.`,
      };
    }
  }
  return { valid: true, bytes };
}

export function assertValidPromptTemplateBody(
  body: unknown,
  requiredPlaceholders: readonly string[] = [PROMPT_TEMPLATE_REQUIRED_PLACEHOLDER],
): void {
  const result = validatePromptTemplateBody(body, requiredPlaceholders);
  if (!result.valid) {
    throw new PromptTemplateValidationError(result.code, result.message);
  }
}

export function defaultPromptTemplatesPluginDir(): string {
  if (typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) {
    try {
      const here = new URL(".", import.meta.url);
      if (here.pathname.endsWith("/dist/")) return fileURLToPath(new URL("..", here).href);
      if (here.pathname.endsWith("/src/engine/")) return fileURLToPath(new URL("../../", here).href);
      return fileURLToPath(here.href);
    } catch {
      return process.cwd();
    }
  }
  return process.cwd();
}

export function resolvePromptSeedPath(pluginDir: string, id: string): string {
  const spec = getPromptTemplateSpec(id);
  if (!spec) {
    throw new UnknownPromptTemplateError(id);
  }
  return join(pluginDir, spec.seedFile);
}

export interface PromptSeedIo {
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
}

export async function loadPromptTemplateSeed(
  pluginDir: string,
  id: string,
  io?: PromptSeedIo,
): Promise<PromptTemplateV1> {
  const spec = getPromptTemplateSpec(id);
  if (!spec) {
    throw new UnknownPromptTemplateError(id);
  }
  const filePath = join(pluginDir, spec.seedFile);
  const reader = io?.readFile ?? readFile;
  let body: string;
  try {
    body = await reader(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "read_error";
    throw new PromptTemplateSeedUnavailableError(id, `failed to read seed file (${code})`);
  }
  const validation = validatePromptTemplateBody(body, spec.requiredPlaceholders);
  if (!validation.valid) {
    throw new PromptTemplateSeedUnavailableError(id, validation.message);
  }
  return PromptTemplateV1Schema.parse({
    id: spec.id,
    role: spec.role,
    title: spec.title,
    body,
    version: 0,
    sha256: computePromptTemplateSha256(body),
    source: "default",
    updatedAt: null,
    updatedBy: null,
  });
}

export function createEmptyStoredPromptTemplates(): StoredPromptTemplatesV1 {
  return { version: 1, entries: {} };
}
