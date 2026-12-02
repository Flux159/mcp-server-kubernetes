import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { KubernetesManager } from "../types.js";

export interface ResourceHandlerOptions {
  /**
   * Predicate controlling whether MCP resource listing and reading are
   * permitted under the current server configuration (e.g. ALLOWED_TOOLS).
   * Defaults to allowing access when omitted.
   */
  isAllowed?: () => boolean;
}

export const getResourceHandlers = (
  k8sManager: KubernetesManager,
  options?: ResourceHandlerOptions
) => {
  const isResourceAccessAllowed = (): boolean =>
    options?.isAllowed ? options.isAllowed() : true;

  return {
    listResources: async () => {
      if (!isResourceAccessAllowed()) {
        return { resources: [] };
      }

      const defaultNamespace =
        k8sManager.getDefaultNamespace?.() || "default";

      return {
        resources: [
          {
            uri: `k8s://${defaultNamespace}/pods`,
            name: "Kubernetes Pods",
            mimeType: "application/json",
            description: `List of pods in the ${defaultNamespace} namespace`,
          },
          {
            uri: `k8s://${defaultNamespace}/deployments`,
            name: "Kubernetes Deployments",
            mimeType: "application/json",
            description: `List of deployments in the ${defaultNamespace} namespace`,
          },
          {
            uri: `k8s://${defaultNamespace}/services`,
            name: "Kubernetes Services",
            mimeType: "application/json",
            description: `List of services in the ${defaultNamespace} namespace`,
          },
          {
            uri: "k8s://namespaces",
            name: "Kubernetes Namespaces",
            mimeType: "application/json",
            description: "List of all namespaces",
          },
          {
            uri: "k8s://nodes",
            name: "Kubernetes Nodes",
            mimeType: "application/json",
            description: "List of all nodes in the cluster",
          },
        ],
      };
    },

    readResource: async (request: { params: { uri: string } }) => {
      try {
        if (!isResourceAccessAllowed()) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            "Reading Kubernetes resources is not allowed under the current server configuration"
          );
        }

        const uri = request.params.uri;
        if (typeof uri !== "string" || !uri.startsWith("k8s://")) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            `Invalid Kubernetes resource URI: ${uri}`
          );
        }

        const parts = uri.slice("k8s://".length).split("/");

        const isNamespaces = parts[0] === "namespaces";
        const isNodes = parts[0] === "nodes";
        if ((isNamespaces || isNodes) && parts.length === 1) {
          const fn = isNodes ? "listNode" : "listNamespace";
          const { items } = await k8sManager.getCoreApi()[fn]();
          return {
            contents: [
              {
                uri: request.params.uri,
                mimeType: "application/json",
                text: JSON.stringify(items, null, 2),
              },
            ],
          };
        }

        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            `Invalid Kubernetes resource URI: ${uri}`
          );
        }

        const [namespace, resourceType] = parts;

        switch (resourceType) {
          case "pods": {
            const { items } = await k8sManager
              .getCoreApi()
              .listNamespacedPod({ namespace });
            return {
              contents: [
                {
                  uri: request.params.uri,
                  mimeType: "application/json",
                  text: JSON.stringify(items, null, 2),
                },
              ],
            };
          }
          case "deployments": {
            const { items } = await k8sManager
              .getAppsApi()
              .listNamespacedDeployment({ namespace });
            return {
              contents: [
                {
                  uri: request.params.uri,
                  mimeType: "application/json",
                  text: JSON.stringify(items, null, 2),
                },
              ],
            };
          }
          case "services": {
            const { items } = await k8sManager
              .getCoreApi()
              .listNamespacedService({ namespace });
            return {
              contents: [
                {
                  uri: request.params.uri,
                  mimeType: "application/json",
                  text: JSON.stringify(items, null, 2),
                },
              ],
            };
          }
          default:
            throw new McpError(
              ErrorCode.InvalidRequest,
              `Unsupported resource type: ${resourceType}`
            );
        }
      } catch (error) {
        if (error instanceof McpError) throw error;
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to read resource: ${error}`
        );
      }
    },
  };
};
