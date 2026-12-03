import { expect, test, describe, vi } from "vitest";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { getResourceHandlers } from "../src/resources/handlers.js";
import { KubernetesManager } from "../src/types.js";

function createMockManager(defaultNamespace = "default") {
  const listNamespacedPod = vi.fn().mockResolvedValue({ items: [{ metadata: { name: "pod-1" } }] });
  const listNamespacedDeployment = vi.fn().mockResolvedValue({ items: [] });
  const listNamespacedService = vi.fn().mockResolvedValue({ items: [] });
  const listNamespace = vi.fn().mockResolvedValue({ items: [{ metadata: { name: "default" } }] });
  const listNode = vi.fn().mockResolvedValue({ items: [{ metadata: { name: "node-1" } }] });

  const manager = {
    getDefaultNamespace: () => defaultNamespace,
    getCoreApi: () => ({
      listNamespacedPod,
      listNamespacedService,
      listNamespace,
      listNode,
    }),
    getAppsApi: () => ({
      listNamespacedDeployment,
    }),
  } as unknown as KubernetesManager;

  return {
    manager,
    listNamespacedPod,
    listNamespacedDeployment,
    listNamespacedService,
    listNamespace,
    listNode,
  };
}

describe("MCP resource handlers", () => {
  test("lists resources using the configured default namespace when allowed", async () => {
    const { manager } = createMockManager("staging");
    const handlers = getResourceHandlers(manager, { isAllowed: () => true });

    const result = await handlers.listResources();
    const uris = result.resources.map((r) => r.uri);
    expect(uris).toEqual([
      "k8s://staging/pods",
      "k8s://staging/deployments",
      "k8s://staging/services",
      "k8s://namespaces",
      "k8s://nodes",
    ]);
  });

  test("returns an empty list and rejects reads when isAllowed returns false", async () => {
    const { manager, listNamespacedPod, listNamespace, listNode } =
      createMockManager();
    const handlers = getResourceHandlers(manager, { isAllowed: () => false });

    const listed = await handlers.listResources();
    expect(listed.resources).toEqual([]);

    for (const uri of [
      "k8s://default/pods",
      "k8s://kube-system/pods",
      "k8s://namespaces",
      "k8s://nodes",
    ]) {
      try {
        await handlers.readResource({ params: { uri } });
        throw new Error("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(McpError);
        expect((e as McpError).code).toBe(ErrorCode.InvalidRequest);
        expect((e as McpError).message).toMatch(/not allowed/i);
      }
    }

    expect(listNamespacedPod).not.toHaveBeenCalled();
    expect(listNamespace).not.toHaveBeenCalled();
    expect(listNode).not.toHaveBeenCalled();
  });

  test("rejects malformed URIs", async () => {
    const { manager, listNamespacedPod } = createMockManager();
    const handlers = getResourceHandlers(manager, { isAllowed: () => true });

    for (const uri of [
      "http://default/pods",
      "default/pods",
      "k8s:///pods",
      "k8s://default/",
      "k8s://default/pods/extra",
      "k8s://default/secrets",
    ]) {
      await expect(
        handlers.readResource({ params: { uri } })
      ).rejects.toThrow(McpError);
    }

    expect(listNamespacedPod).not.toHaveBeenCalled();
  });

  test("reads valid namespaced and cluster-scoped resources when allowed", async () => {
    const { manager, listNamespacedPod, listNamespace, listNode } =
      createMockManager();
    const handlers = getResourceHandlers(manager, { isAllowed: () => true });

    const pods = await handlers.readResource({
      params: { uri: "k8s://default/pods" },
    });
    expect(listNamespacedPod).toHaveBeenCalledWith({ namespace: "default" });
    expect(JSON.parse(pods.contents[0].text)).toHaveLength(1);

    await handlers.readResource({ params: { uri: "k8s://namespaces" } });
    expect(listNamespace).toHaveBeenCalled();

    await handlers.readResource({ params: { uri: "k8s://nodes" } });
    expect(listNode).toHaveBeenCalled();
  });
});
