import {
  DELIVERY_ROUTING_KEY,
  DeliveryRoutingStoreV1Schema,
  ProjectDeliveryRoutingSchema,
  ProjectIdKeySchema,
  RoutingProfileSlotSchema,
  createDefaultDeliveryRoutingStore,
  createEmptyProjectDeliveryRouting,
  type CrewMemberTarget,
  type DeliveryRoutingStoreV1,
  type DeployProdTarget,
  type MergeMainTarget,
  type ProjectDeliveryRouting,
  type RoutingProfileSlot,
  type RoutingResolveInput,
  type SealLocalTarget,
} from "./schema";
import { resolveProjectDeliveryRoute, type RoutingResolveResult } from "./resolver";

export interface DeliveryRoutingKvAdapter {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export class DeliveryRoutingRevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  constructor(readonly expectedRevision: number, readonly actualRevision: number) {
    super(`Delivery routing revision conflict: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = "DeliveryRoutingRevisionConflictError";
  }
}

export class DeliveryRoutingStoreInvalidError extends Error {
  readonly code = "STORE_INVALID" as const;
  constructor(detail?: string) {
    super(
      detail
        ? `Stored delivery routing state is invalid (${detail}); refusing to overwrite it.`
        : "Stored delivery routing state is invalid; refusing to overwrite it.",
    );
    this.name = "DeliveryRoutingStoreInvalidError";
  }
}

export interface UpsertProjectRoutingInput {
  bbProjectId: string;
  expectedRevision?: number;
  routing: ProjectDeliveryRouting;
}

export interface SetProfileTargetInput {
  bbProjectId: string;
  expectedRevision?: number;
  profile: RoutingProfileSlot;
  target: SealLocalTarget | MergeMainTarget | DeployProdTarget | CrewMemberTarget | null;
  metadata?: {
    domain?: string | null;
    preferredNode?: string | null;
    capabilities?: string[];
    holdUntil?: { allOf: string[] } | null;
  };
}

export interface DeleteProjectRoutingInput {
  bbProjectId: string;
  expectedRevision?: number;
}

export interface DeliveryRoutingService {
  getStore(): Promise<DeliveryRoutingStoreV1>;
  getProject(bbProjectId: string): Promise<{ revision: number; bbProjectId: string; project: ProjectDeliveryRouting | null }>;
  upsertProject(input: UpsertProjectRoutingInput): Promise<DeliveryRoutingStoreV1>;
  setProfileTarget(input: SetProfileTargetInput): Promise<DeliveryRoutingStoreV1>;
  deleteProject(input: DeleteProjectRoutingInput): Promise<DeliveryRoutingStoreV1>;
  resolve(input: RoutingResolveInput): Promise<RoutingResolveResult>;
}

function assertRevision(expectedRevision: number | undefined, actualRevision: number): void {
  if (expectedRevision !== undefined && expectedRevision !== actualRevision) {
    throw new DeliveryRoutingRevisionConflictError(expectedRevision, actualRevision);
  }
}

export function createDeliveryRoutingService(kv: DeliveryRoutingKvAdapter): DeliveryRoutingService {
  async function loadStore(): Promise<DeliveryRoutingStoreV1> {
    const raw = await kv.get(DELIVERY_ROUTING_KEY);
    if (raw === undefined || raw === null) {
      return createDefaultDeliveryRoutingStore();
    }
    const parsed = DeliveryRoutingStoreV1Schema.safeParse(raw);
    if (!parsed.success) {
      throw new DeliveryRoutingStoreInvalidError(
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "store"}: ${issue.message}`).join("; "),
      );
    }
    return structuredClone(parsed.data);
  }

  async function saveStore(next: DeliveryRoutingStoreV1): Promise<DeliveryRoutingStoreV1> {
    const validated = DeliveryRoutingStoreV1Schema.parse(next);
    await kv.set(DELIVERY_ROUTING_KEY, structuredClone(validated));
    return structuredClone(validated);
  }

  return {
    async getStore() {
      return loadStore();
    },

    async getProject(rawProjectId: string) {
      const bbProjectId = ProjectIdKeySchema.parse(rawProjectId);
      const store = await loadStore();
      return {
        revision: store.revision,
        bbProjectId,
        project: store.projects[bbProjectId] ? structuredClone(store.projects[bbProjectId]) : null,
      };
    },

    async upsertProject(input: UpsertProjectRoutingInput) {
      const bbProjectId = ProjectIdKeySchema.parse(input.bbProjectId);
      const routing = ProjectDeliveryRoutingSchema.parse(input.routing);
      const current = await loadStore();
      assertRevision(input.expectedRevision, current.revision);
      const next: DeliveryRoutingStoreV1 = {
        version: 1,
        revision: current.revision + 1,
        projects: {
          ...current.projects,
          [bbProjectId]: routing,
        },
      };
      return saveStore(next);
    },

    async setProfileTarget(input: SetProfileTargetInput) {
      const bbProjectId = ProjectIdKeySchema.parse(input.bbProjectId);
      const profile = RoutingProfileSlotSchema.parse(input.profile);
      const current = await loadStore();
      assertRevision(input.expectedRevision, current.revision);

      const base = current.projects[bbProjectId]
        ? structuredClone(current.projects[bbProjectId])
        : createEmptyProjectDeliveryRouting();

      const candidate: Record<string, unknown> = {
        ...base,
        ...(input.metadata?.domain !== undefined ? { domain: input.metadata.domain } : {}),
        ...(input.metadata?.preferredNode !== undefined ? { preferredNode: input.metadata.preferredNode } : {}),
        ...(input.metadata?.capabilities !== undefined ? { capabilities: input.metadata.capabilities } : {}),
        ...(input.metadata?.holdUntil !== undefined ? { holdUntil: input.metadata.holdUntil } : {}),
      };

      switch (profile) {
        case "seal-local":
          candidate.sealLocal = input.target;
          break;
        case "seal-local-smoke-fallback":
          candidate.sealLocalSmokeFallback = input.target;
          break;
        case "merge-main":
          candidate.mergeMain = input.target;
          break;
        case "deploy-prod":
          candidate.deployProd = input.target;
          break;
        case "legacy":
          candidate.legacyIntegrator = input.target;
          break;
      }

      const validatedRouting = ProjectDeliveryRoutingSchema.parse(candidate);
      const next: DeliveryRoutingStoreV1 = {
        version: 1,
        revision: current.revision + 1,
        projects: {
          ...current.projects,
          [bbProjectId]: validatedRouting,
        },
      };
      return saveStore(next);
    },

    async deleteProject(input: DeleteProjectRoutingInput) {
      const bbProjectId = ProjectIdKeySchema.parse(input.bbProjectId);
      const current = await loadStore();
      assertRevision(input.expectedRevision, current.revision);
      const projects = { ...current.projects };
      delete projects[bbProjectId];
      const next: DeliveryRoutingStoreV1 = {
        version: 1,
        revision: current.revision + 1,
        projects,
      };
      return saveStore(next);
    },

    async resolve(input: RoutingResolveInput) {
      const store = await loadStore();
      return resolveProjectDeliveryRoute(store, input);
    },
  };
}
