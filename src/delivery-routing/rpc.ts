import { z } from "zod";
import {
  DeliveryRoutingStoreV1Schema,
  ProjectDeliveryRoutingSchema,
  ProjectIdKeySchema,
  type DeliveryRoutingStoreV1,
} from "./schema";
import type { DeliveryRoutingService } from "./store";

export const RoutingConfigUpsertInputSchema = z.strictObject({
  bbProjectId: ProjectIdKeySchema,
  expectedRevision: z.number().int().min(0).optional(),
  routing: ProjectDeliveryRoutingSchema,
});
export type RoutingConfigUpsertInput = z.input<typeof RoutingConfigUpsertInputSchema>;

/**
 * RPC contract fragment ready to be merged into `defineRpcContract(...)` in `server.ts`.
 */
export const routingRpcContract = {
  routing_config_get: {
    input: z.null(),
    output: DeliveryRoutingStoreV1Schema,
  },
  routing_config_upsert: {
    input: RoutingConfigUpsertInputSchema,
    output: DeliveryRoutingStoreV1Schema,
  },
} as const;

export interface RoutingRpcHandlers {
  routing_config_get(input: null): Promise<DeliveryRoutingStoreV1>;
  routing_config_upsert(input: RoutingConfigUpsertInput): Promise<DeliveryRoutingStoreV1>;
}

const serializedServices = new WeakSet<object>();

/**
 * Wraps a routing service so every mutation (RPC, CLI, UI) goes through one shared queue.
 * Idempotent: wrapping an already-wrapped service returns it unchanged.
 */
export function serializeRoutingService(service: DeliveryRoutingService): DeliveryRoutingService {
  if (serializedServices.has(service)) return service;
  let tail: Promise<unknown> = Promise.resolve();
  function run<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn, fn);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  const wrapped: DeliveryRoutingService = {
    getStore: () => service.getStore(),
    getProject: (id) => service.getProject(id),
    resolve: (input) => service.resolve(input),
    upsertProject: (input) => run(() => service.upsertProject(input)),
    setProfileTarget: (input) => run(() => service.setProfileTarget(input)),
    deleteProject: (input) => run(() => service.deleteProject(input)),
  };
  serializedServices.add(wrapped);
  return wrapped;
}

export function createRoutingRpcHandlers(service: DeliveryRoutingService): RoutingRpcHandlers {
  const shared = serializeRoutingService(service);
  return {
    async routing_config_get(_input: null): Promise<DeliveryRoutingStoreV1> {
      return shared.getStore();
    },

    async routing_config_upsert(input: RoutingConfigUpsertInput): Promise<DeliveryRoutingStoreV1> {
      const parsed = RoutingConfigUpsertInputSchema.parse(input);
      return shared.upsertProject(parsed);
    },
  };
}
