// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  createDeliveryRoutingService,
  createRoutingRpcHandlers,
  DeliveryRoutingRevisionConflictError,
  routingRpcContract,
  type DeliveryRoutingKvAdapter,
  type ProjectDeliveryRouting,
} from "../src/delivery-routing";
import { en } from "../src/i18n/en";
import { pt } from "../src/i18n/pt";
import {
  ProjectsView,
  type DeliveryRoutingController,
  type DiscoveryController,
} from "../src/ui/ProjectsTab";

afterEach(cleanup);

function createMemoryKv(): DeliveryRoutingKvAdapter {
  const map = new Map<string, unknown>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
  };
}

function makeDiscoveryController(projects: DiscoveryController["projects"]): DiscoveryController {
  return {
    projects,
    warnings: [],
    error: null,
    busy: false,
    refresh: vi.fn(),
    upsert: vi.fn(() => true),
    remove: vi.fn(() => true),
    reset: vi.fn(() => true),
  };
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe("delivery-routing RPC contract & handlers", () => {
  it("exposes routing_config_get and routing_config_upsert with optimistic CAS", async () => {
    expect(Object.keys(routingRpcContract).sort()).toEqual([
      "routing_config_get",
      "routing_config_upsert",
    ]);

    const service = createDeliveryRoutingService(createMemoryKv());
    const handlers = createRoutingRpcHandlers(service);

    const initial = await handlers.routing_config_get(null);
    expect(initial).toEqual({ version: 1, revision: 0, projects: {} });

    const saved = await handlers.routing_config_upsert({
      bbProjectId: "ecom-project",
      expectedRevision: 0,
      routing: {
        domain: "ecommerce",
        preferredNode: null,
        capabilities: [],
        holdUntil: null,
        sealLocal: { kind: "deterministic-seal" },
        sealLocalSmokeFallback: null,
        mergeMain: {
          kind: "crew-member",
          crew: "ecommerce",
          memberAddress: "execucao-integrador@ecommerce",
        },
        deployProd: {
          kind: "crew-member",
          crew: "ecommerce",
          memberAddress: "execucao-integrador@ecommerce",
        },
        legacyIntegrator: null,
      },
    });

    expect(saved.revision).toBe(1);
    expect(saved.projects["ecom-project"]?.domain).toBe("ecommerce");
    expect(saved.projects["ecom-project"]?.deployProd).toEqual({
      kind: "crew-member",
      crew: "ecommerce",
      memberAddress: "execucao-integrador@ecommerce",
    });

    const reloaded = await handlers.routing_config_get(null);
    expect(reloaded).toEqual(saved);

    await expect(
      handlers.routing_config_upsert({
        bbProjectId: "ecom-project",
        expectedRevision: 0,
        routing: saved.projects["ecom-project"]!,
      }),
    ).rejects.toThrow(DeliveryRoutingRevisionConflictError);
  });

  it("serializes concurrent routing_config_upsert calls with the same expectedRevision without losing a route", async () => {
    const map = new Map<string, unknown>();
    const asyncKv: DeliveryRoutingKvAdapter = {
      async get(key) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return map.get(key);
      },
      async set(key, value) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        map.set(key, value);
      },
    };

    const service = createDeliveryRoutingService(asyncKv);
    const handlers = createRoutingRpcHandlers(service);

    const routingA: ProjectDeliveryRouting = {
      domain: "ecommerce",
      preferredNode: null,
      capabilities: [],
      holdUntil: null,
      sealLocal: { kind: "deterministic-seal" },
      sealLocalSmokeFallback: null,
      mergeMain: null,
      deployProd: { kind: "disabled" },
      legacyIntegrator: null,
    };
    const routingB: ProjectDeliveryRouting = {
      domain: "harness",
      preferredNode: null,
      capabilities: [],
      holdUntil: null,
      sealLocal: { kind: "deterministic-seal" },
      sealLocalSmokeFallback: null,
      mergeMain: null,
      deployProd: { kind: "disabled" },
      legacyIntegrator: null,
    };

    const [resA, resB] = await Promise.allSettled([
      handlers.routing_config_upsert({
        bbProjectId: "proj-a",
        expectedRevision: 0,
        routing: routingA,
      }),
      handlers.routing_config_upsert({
        bbProjectId: "proj-b",
        expectedRevision: 0,
        routing: routingB,
      }),
    ]);

    expect(resA.status).toBe("fulfilled");
    expect(resB.status).toBe("rejected");
    if (resB.status === "rejected") {
      expect(resB.reason).toBeInstanceOf(DeliveryRoutingRevisionConflictError);
    }

    const storedAfterConflict = await handlers.routing_config_get(null);
    expect(storedAfterConflict.revision).toBe(1);
    expect(Object.keys(storedAfterConflict.projects)).toEqual(["proj-a"]);
    expect(storedAfterConflict.projects["proj-a"]?.domain).toBe("ecommerce");

    // Subsequent mutation with the updated revision must still succeed
    const nextSaved = await handlers.routing_config_upsert({
      bbProjectId: "proj-b",
      expectedRevision: 1,
      routing: routingB,
    });
    expect(nextSaved.revision).toBe(2);
    expect(Object.keys(nextSaved.projects).sort()).toEqual(["proj-a", "proj-b"]);
  });
});

describe("DeliveryRoutingSettings in ProjectsView", () => {
  const discoveryProjects = [
    {
      prefix: "ECO",
      name: "Storefront",
      discovered: true,
      stored: true,
      enabled: true,
      bbProjectId: "ecom-project",
      repo: "/work/store",
      verifyCmdDefault: "npm test",
    },
    {
      prefix: "HAR",
      name: "Harness Plugin",
      discovered: true,
      stored: true,
      enabled: true,
      bbProjectId: "harness-project",
      repo: "/work/harness",
      verifyCmdDefault: "npx vitest run",
    },
    {
      prefix: "BBD",
      name: "Deploy Runner",
      discovered: true,
      stored: true,
      enabled: true,
      bbProjectId: "deploy-project",
      repo: "/work/deploy-runner",
      verifyCmdDefault: "npm test",
    },
  ];

  it("renders and saves isolated routing for ecommerce, harness, and deploy (package-install)", async () => {
    const savedCalls: Array<{
      bbProjectId: string;
      routing: ProjectDeliveryRouting;
      expectedRevision: number;
    }> = [];

    const controller: DeliveryRoutingController = {
      revision: 3,
      projects: {
        "ecom-project": {
          domain: "ecommerce",
          preferredNode: null,
          capabilities: [],
          holdUntil: null,
          sealLocal: { kind: "deterministic-seal" },
          sealLocalSmokeFallback: null,
          mergeMain: {
            kind: "crew-member",
            crew: "ecommerce",
            memberAddress: "execucao-integrador@ecommerce",
          },
          deployProd: {
            kind: "crew-member",
            crew: "ecommerce",
            memberAddress: "execucao-integrador@ecommerce",
          },
          legacyIntegrator: null,
        },
        "harness-project": {
          domain: "harness",
          preferredNode: null,
          capabilities: [],
          holdUntil: null,
          sealLocal: { kind: "deterministic-seal" },
          sealLocalSmokeFallback: null,
          mergeMain: {
            kind: "crew-member",
            crew: "harness",
            memberAddress: "execucao-integrador@harness",
          },
          deployProd: {
            kind: "crew-member",
            crew: "harness",
            memberAddress: "execucao-integrador@harness",
          },
          legacyIntegrator: null,
        },
      },
      busy: false,
      error: null,
      onSaveProject: vi.fn(async (bbProjectId, routing, expectedRevision) => {
        savedCalls.push({ bbProjectId, routing, expectedRevision });
        return true;
      }),
    };

    const { rerender } = render(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        deliveryRouting={controller}
        selectedProjectId="ecom-project"
      />,
    );

    const section = screen.getByTestId("project-delivery-routing-section");
    expect((within(section).getByLabelText(en.deliveryRouting.domainLabel) as HTMLInputElement).value).toBe(
      "ecommerce",
    );
    expect((within(section).getByLabelText(en.deliveryRouting.profiles.deployProd) as HTMLSelectElement).value).toBe(
      "crew-member",
    );

    // Save ecommerce unchanged to verify expectedRevision is sent
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));
    await waitFor(() => expect(savedCalls).toHaveLength(1));
    expect(savedCalls[0]).toMatchObject({
      bbProjectId: "ecom-project",
      expectedRevision: 3,
      routing: {
        domain: "ecommerce",
        deployProd: {
          kind: "crew-member",
          crew: "ecommerce",
          memberAddress: "execucao-integrador@ecommerce",
        },
      },
    });

    // Switch to harness project — must display isolated harness routing
    rerender(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        deliveryRouting={controller}
        selectedProjectId="harness-project"
      />,
    );

    const harnessSection = screen.getByTestId("project-delivery-routing-section");
    expect((within(harnessSection).getByLabelText(en.deliveryRouting.domainLabel) as HTMLInputElement).value).toBe(
      "harness",
    );
    expect((within(harnessSection).getByTestId("routing-deployProd-memberAddress") as HTMLInputElement).value).toBe(
      "execucao-integrador@harness",
    );

    // Switch to deploy runner project — configure domain: deploy + package-install
    rerender(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        deliveryRouting={controller}
        selectedProjectId="deploy-project"
      />,
    );

    const deploySection = screen.getByTestId("project-delivery-routing-section");
    fireEvent.change(within(deploySection).getByLabelText(en.deliveryRouting.domainLabel), {
      target: { value: "deploy" },
    });
    fireEvent.change(within(deploySection).getByLabelText(en.deliveryRouting.profiles.deployProd), {
      target: { value: "package-install" },
    });
    fireEvent.change(within(deploySection).getByTestId("routing-deployProd-program"), {
      target: { value: "bb-deploy-install" },
    });
    fireEvent.change(within(deploySection).getByTestId("routing-deployProd-args"), {
      target: { value: "--apply\n--verify" },
    });
    fireEvent.change(within(deploySection).getByTestId("routing-deployProd-rollbackProgram"), {
      target: { value: "bb-deploy-rollback" },
    });

    fireEvent.click(within(deploySection).getByRole("button", { name: en.deliveryRouting.actions.save }));
    await waitFor(() => expect(savedCalls).toHaveLength(2));
    expect(savedCalls[1]).toMatchObject({
      bbProjectId: "deploy-project",
      expectedRevision: 3,
      routing: {
        domain: "deploy",
        deployProd: {
          kind: "package-install",
          program: "bb-deploy-install",
          args: ["--apply", "--verify"],
          preconditions: {
            rollbackProgram: "bb-deploy-rollback",
          },
        },
      },
    });
  });

  it("fails open when deliveryRouting controller is omitted and displays revision conflict and validation errors", () => {
    const onSaveProject = vi.fn();
    const { rerender } = render(
      <ProjectsView
        locale="pt"
        m={pt}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        selectedProjectId="ecom-project"
      />,
    );

    expect(screen.queryByTestId("project-delivery-routing-section")).toBeNull();

    rerender(
      <ProjectsView
        locale="pt"
        m={pt}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        selectedProjectId="ecom-project"
        deliveryRouting={{
          revision: 2,
          projects: {},
          busy: false,
          error: pt.deliveryRouting.status.revisionConflict,
          revisionConflict: true,
          onSaveProject,
        }}
      />,
    );

    const section = screen.getByTestId("project-delivery-routing-section");
    expect(within(section).getByRole("alert").textContent).toContain(pt.deliveryRouting.status.revisionConflict);

    // Invalid crew-member address should trigger client-side validation error without calling onSaveProject
    fireEvent.change(within(section).getByLabelText(pt.deliveryRouting.profiles.legacyIntegrator), {
      target: { value: "crew-member" },
    });
    fireEvent.change(within(section).getByTestId("routing-legacyIntegrator-crew"), {
      target: { value: "harness" },
    });
    fireEvent.change(within(section).getByTestId("routing-legacyIntegrator-memberAddress"), {
      target: { value: "invalid-address-without-at" },
    });
    fireEvent.click(within(section).getByRole("button", { name: pt.deliveryRouting.actions.save }));

    expect(within(section).getByRole("alert").textContent).toContain(pt.deliveryRouting.status.validationError);
    expect(onSaveProject).not.toHaveBeenCalled();
  });

  it("preserves non-editable target override fields when saving domain changes while target kinds stay the same", async () => {
    const savedCalls: Array<{
      bbProjectId: string;
      routing: ProjectDeliveryRouting;
      expectedRevision: number;
    }> = [];

    const controller: DeliveryRoutingController = {
      revision: 5,
      projects: {
        "harness-project": {
          domain: "harness",
          preferredNode: "node-a",
          capabilities: ["deploy"],
          holdUntil: { allOf: ["gate-1"] },
          sealLocal: {
            kind: "ephemeral-integrator-thread",
            modelOverride: "custom-seal-model",
          },
          sealLocalSmokeFallback: {
            kind: "crew-member",
            crew: "harness",
            memberAddress: "smoke@harness",
            projectId: "proj-smoke-override",
          },
          mergeMain: {
            kind: "crew-member",
            crew: "harness",
            memberAddress: "execucao-integrador@harness",
            projectId: "proj-merge-override",
          },
          deployProd: {
            kind: "graph-studio-flow",
            graphId: "deploy-flow-1",
            projectId: "proj-deploy-override",
          },
          legacyIntegrator: {
            kind: "crew-member",
            crew: "legacy",
            memberAddress: "integrador@legacy",
            projectId: "proj-legacy-override",
          },
        },
        "ecom-project": {
          domain: "ecommerce",
          preferredNode: null,
          capabilities: [],
          holdUntil: null,
          sealLocal: null,
          sealLocalSmokeFallback: null,
          mergeMain: null,
          deployProd: {
            kind: "crew-member",
            crew: "ecommerce",
            memberAddress: "execucao-integrador@ecommerce",
            projectId: "proj-crew-deploy-override",
          },
          legacyIntegrator: null,
        },
      },
      busy: false,
      error: null,
      onSaveProject: vi.fn(async (bbProjectId, routing, expectedRevision) => {
        savedCalls.push({ bbProjectId, routing, expectedRevision });
        return true;
      }),
    };

    const { rerender } = render(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        deliveryRouting={controller}
        selectedProjectId="harness-project"
      />,
    );

    const section = screen.getByTestId("project-delivery-routing-section");
    fireEvent.change(within(section).getByLabelText(en.deliveryRouting.domainLabel), {
      target: { value: "platform" },
    });
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));

    await waitFor(() => expect(savedCalls).toHaveLength(1));
    expect(savedCalls[0]?.routing).toEqual({
      domain: "platform",
      preferredNode: "node-a",
      capabilities: ["deploy"],
      holdUntil: { allOf: ["gate-1"] },
      sealLocal: {
        kind: "ephemeral-integrator-thread",
        modelOverride: "custom-seal-model",
      },
      sealLocalSmokeFallback: {
        kind: "crew-member",
        crew: "harness",
        memberAddress: "smoke@harness",
        projectId: "proj-smoke-override",
      },
      mergeMain: {
        kind: "crew-member",
        crew: "harness",
        memberAddress: "execucao-integrador@harness",
        projectId: "proj-merge-override",
      },
      deployProd: {
        kind: "graph-studio-flow",
        graphId: "deploy-flow-1",
        projectId: "proj-deploy-override",
      },
      legacyIntegrator: {
        kind: "crew-member",
        crew: "legacy",
        memberAddress: "integrador@legacy",
        projectId: "proj-legacy-override",
      },
    });

    // Also verify crew-member deployProd preserves projectId when only domain changes
    rerender(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        deliveryRouting={controller}
        selectedProjectId="ecom-project"
      />,
    );
    const ecomSection = screen.getByTestId("project-delivery-routing-section");
    fireEvent.change(within(ecomSection).getByLabelText(en.deliveryRouting.domainLabel), {
      target: { value: "storefront" },
    });
    fireEvent.click(within(ecomSection).getByRole("button", { name: en.deliveryRouting.actions.save }));

    await waitFor(() => expect(savedCalls).toHaveLength(2));
    expect(savedCalls[1]?.routing.deployProd).toEqual({
      kind: "crew-member",
      crew: "ecommerce",
      memberAddress: "execucao-integrador@ecommerce",
      projectId: "proj-crew-deploy-override",
    });

    // Changing deployProd kind must not carry over projectId from previous kind
    fireEvent.change(within(ecomSection).getByLabelText(en.deliveryRouting.profiles.deployProd), {
      target: { value: "graph-studio-flow" },
    });
    fireEvent.change(within(ecomSection).getByTestId("routing-deployProd-graphId"), {
      target: { value: "new-flow" },
    });
    fireEvent.click(within(ecomSection).getByRole("button", { name: en.deliveryRouting.actions.save }));

    await waitFor(() => expect(savedCalls).toHaveLength(3));
    expect(savedCalls[2]?.routing.deployProd).toEqual({
      kind: "graph-studio-flow",
      graphId: "new-flow",
    });
  });

  it("preserves exact deploy argv when unedited and supports empty/spaced arguments when edited", async () => {
    const savedCalls: Array<{
      bbProjectId: string;
      routing: ProjectDeliveryRouting;
      expectedRevision: number;
    }> = [];

    const exactArgs = ["--label", "  keep spaces  ", "", "trailing "];
    const controller: DeliveryRoutingController = {
      revision: 4,
      projects: {
        "deploy-project": {
          domain: "deploy",
          preferredNode: null,
          capabilities: [],
          holdUntil: null,
          sealLocal: null,
          sealLocalSmokeFallback: null,
          mergeMain: null,
          deployProd: {
            kind: "external-command",
            program: "bb-deploy-run",
            args: exactArgs,
            timeoutMs: 120_000,
          },
          legacyIntegrator: null,
        },
      },
      busy: false,
      error: null,
      onSaveProject: vi.fn(async (bbProjectId, routing, expectedRevision) => {
        savedCalls.push({ bbProjectId, routing, expectedRevision });
        return true;
      }),
    };

    render(
      <ProjectsView
        locale="en"
        m={en}
        discovery={makeDiscoveryController(discoveryProjects)}
        releaseTrain={null}
        deliveryRouting={controller}
        selectedProjectId="deploy-project"
      />,
    );

    const section = screen.getByTestId("project-delivery-routing-section");
    // Change only domain without touching args
    fireEvent.change(within(section).getByLabelText(en.deliveryRouting.domainLabel), {
      target: { value: "deploy-v2" },
    });
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));

    await waitFor(() => expect(savedCalls).toHaveLength(1));
    expect(savedCalls[0]?.routing.deployProd).toEqual({
      kind: "external-command",
      program: "bb-deploy-run",
      args: exactArgs,
      timeoutMs: 120_000,
    });

    const argsInput = within(section).getByTestId("routing-deployProd-args");

    // Edit to represent a single empty argument [""] via JSON array
    fireEvent.change(argsInput, { target: { value: '[""]' } });
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));
    await waitFor(() => expect(savedCalls).toHaveLength(2));
    expect(savedCalls[1]?.routing.deployProd).toEqual({
      kind: "external-command",
      program: "bb-deploy-run",
      args: [""],
      timeoutMs: 120_000,
    });

    // Edit to represent zero arguments []
    fireEvent.change(argsInput, { target: { value: "" } });
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));
    await waitFor(() => expect(savedCalls).toHaveLength(3));
    expect(savedCalls[2]?.routing.deployProd).toEqual({
      kind: "external-command",
      program: "bb-deploy-run",
      args: [],
      timeoutMs: 120_000,
    });

    // Edit line-by-line preserving spaces and empty arguments
    fireEvent.change(argsInput, { target: { value: "--flag\n  spaced  \n" } });
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));
    await waitFor(() => expect(savedCalls).toHaveLength(4));
    expect(savedCalls[3]?.routing.deployProd).toEqual({
      kind: "external-command",
      program: "bb-deploy-run",
      args: ["--flag", "  spaced  ", ""],
      timeoutMs: 120_000,
    });

    // Invalid JSON array must surface validation error and block save
    fireEvent.change(argsInput, { target: { value: '["unterminated' } });
    fireEvent.click(within(section).getByRole("button", { name: en.deliveryRouting.actions.save }));
    expect(within(section).getByRole("alert").textContent).toContain(en.deliveryRouting.status.validationError);
    expect(savedCalls).toHaveLength(4);
  });

  it("maintains exact EN/PT i18n key parity for deliveryRouting", () => {
    expect(collectLeafKeys(en.deliveryRouting as unknown as Record<string, unknown>)).toEqual(
      collectLeafKeys(pt.deliveryRouting as unknown as Record<string, unknown>),
    );
  });
});
