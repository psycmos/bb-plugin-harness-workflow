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

export function createRoutingRpcHandlers(service: DeliveryRoutingService): RoutingRpcHandlers {
  let mutationTail: Promise<unknown> = Promise.resolve();

  function runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationTail.then(fn, fn);
    mutationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    async routing_config_get(_input: null): Promise<DeliveryRoutingStoreV1> {
      return service.getStore();
    },

    async routing_config_upsert(input: RoutingConfigUpsertInput): Promise<DeliveryRoutingStoreV1> {
      const parsed = RoutingConfigUpsertInputSchema.parse(input);
      return runSerializedMutation(() => service.upsertProject(parsed));
    },
  };
}
