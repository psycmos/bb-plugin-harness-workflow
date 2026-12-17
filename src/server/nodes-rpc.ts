import { z } from "zod";
import {
  HARNESS_NODES_CHANNEL,
  NodeRuntimeStatusSchema,
  type NodesConnector,
} from "./nodes-conector";
import {
  NodesConfigUpsertInputSchema,
  NodesStoreV1Schema,
  SafeNodeIdSchema,
  type NodesConfigUpsertInput,
  type NodesStore,
  type NodesStoreV1,
} from "./nodes-store";

export const NodesStatusInputSchema = z.union([
  z.null(),
  z.strictObject({
    nodeId: SafeNodeIdSchema.optional(),
  }),
]);
export type NodesStatusInput = z.infer<typeof NodesStatusInputSchema>;

export const NodesStatusResponseSchema = z.strictObject({
  channel: z.literal(HARNESS_NODES_CHANNEL),
  revision: z.number().int().min(0),
  nodes: z.array(NodeRuntimeStatusSchema),
});
export type NodesStatusResponse = z.infer<typeof NodesStatusResponseSchema>;

/**
 * RPC contract fragment ready to be merged into `defineRpcContract(...)` in `server.ts`.
 */
export const nodesRpcContract = {
  nodes_status: {
    input: NodesStatusInputSchema,
    output: NodesStatusResponseSchema,
  },
  nodes_config_get: {
    input: z.null(),
    output: NodesStoreV1Schema,
  },
  nodes_config_upsert: {
    input: NodesConfigUpsertInputSchema,
    output: NodesStoreV1Schema,
  },
} as const;

export interface NodesRpcDeps {
  store: NodesStore;
  connector: NodesConnector;
}

export interface NodesRpcHandlers {
  nodes_status(input: NodesStatusInput): Promise<NodesStatusResponse>;
  nodes_config_get(input: null): Promise<NodesStoreV1>;
  nodes_config_upsert(input: NodesConfigUpsertInput): Promise<NodesStoreV1>;
}

export function createNodesRpcHandlers(deps: NodesRpcDeps): NodesRpcHandlers {
  return {
    async nodes_status(input: NodesStatusInput): Promise<NodesStatusResponse> {
      const parsed = NodesStatusInputSchema.parse(input);
      const config = await deps.store.getConfig();
      const status = deps.connector.getStatus(parsed?.nodeId);
      return {
        channel: status.channel,
        revision: config.revision,
        nodes: status.nodes,
      };
    },

    async nodes_config_get(_input: null): Promise<NodesStoreV1> {
      return deps.store.getConfig();
    },

    async nodes_config_upsert(input: NodesConfigUpsertInput): Promise<NodesStoreV1> {
      const saved = await deps.store.upsertConfig(input);
      deps.connector.syncNodes(saved.nodes);
      return saved;
    },
  };
}
