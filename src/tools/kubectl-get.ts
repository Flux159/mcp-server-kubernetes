import { KubernetesManager } from "../types.js";
import {
  assertNotFlagLike,
  execFileSyncSafe,
} from "../security/kubectl-flags.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { getSpawnMaxBuffer } from "../config/max-buffer.js";
import {
  isSecretMaskingEnabled,
  maskSecretsData,
  resourceReferencesSecret,
} from "../utils/secret-masking.js";
import {
  contextParameter,
  namespaceParameter,
} from "../models/common-parameters.js";
import { getDefaultNamespace } from "../config/default-namespace.js";

export { maskSecretsData, resourceReferencesSecret };

export const kubectlGetSchema = {
  name: "kubectl_get",
  description:
    "Get or list Kubernetes resources by resource type, name, and optionally namespace",
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      resourceType: {
        type: "string",
        description:
          "Type of resource to get (e.g., pods, deployments, services, configmaps, events, etc.)",
      },
      name: {
        type: "string",
        description:
          "Name of the resource (optional - if not provided, lists all resources of the specified type)",
      },
      namespace: namespaceParameter,
      output: {
        type: "string",
        enum: ["json", "yaml", "wide", "name", "custom"],
        description: "Output format",
        default: "json",
      },
      allNamespaces: {
        type: "boolean",
        description: "If true, list resources across all namespaces",
        default: false,
      },
      labelSelector: {
        type: "string",
        description: "Filter resources by label selector (e.g. 'app=nginx')",
      },
      fieldSelector: {
        type: "string",
        description:
          "Filter resources by field selector (e.g. 'metadata.name=my-pod')",
      },
      sortBy: {
        type: "string",
        description:
          "Sort events by a field (default: lastTimestamp). Only applicable for events.",
      },
      context: contextParameter,
    },
    required: ["resourceType"],
  },
} as const;

export async function kubectlGet(
  k8sManager: KubernetesManager,
  input: {
    resourceType: string;
    name?: string;
    namespace?: string;
    output?: string;
    allNamespaces?: boolean;
    labelSelector?: string;
    fieldSelector?: string;
    sortBy?: string;
    context?: string;
  }
) {
  try {
    // A resource type or name is an RFC 1123 name, never a flag. Refusing a
    // leading "-" closes the positional injection slot itself rather than
    // relying on the argv denylist to know every dangerous flag.
    assertNotFlagLike(input.resourceType, "resourceType");
    assertNotFlagLike(input.name, "name");

    const resourceType = input.resourceType.toLowerCase();
    const name = input.name || "";
    const namespace = input.namespace || getDefaultNamespace();
    const output = input.output || "json";
    const allNamespaces = input.allNamespaces || false;
    const labelSelector = input.labelSelector || "";
    const fieldSelector = input.fieldSelector || "";
    const sortBy = input.sortBy;
    const context = input.context || "";

    // Build the kubectl command
    const command = "kubectl";
    const args = ["get", resourceType];

    // Add name if provided
    if (name) {
      args.push(name);
    }

    // For events, default to all namespaces unless explicitly specified
    const shouldShowAllNamespaces =
      resourceType === "events"
        ? input.namespace
          ? false
          : true
        : allNamespaces;

    // Add namespace flag unless all namespaces is specified
    if (shouldShowAllNamespaces) {
      args.push("--all-namespaces");
    } else if (namespace && !isNonNamespacedResource(resourceType)) {
      args.push("-n", namespace);
    }

    if (context) {
      args.push("--context", context);
    }

    // Add label selector if provided
    if (labelSelector) {
      args.push("-l", labelSelector);
    }

    // Add field selector if provided
    if (fieldSelector) {
      args.push(`--field-selector=${fieldSelector}`);
    }

    // Add sort-by for events
    if (resourceType === "events" && sortBy) {
      args.push(`--sort-by=.${sortBy}`);
    } else if (resourceType === "events") {
      args.push(`--sort-by=.lastTimestamp`);
    }

    // Add output format
    if (output === "json") {
      args.push("-o", "json");
    } else if (output === "yaml") {
      args.push("-o", "yaml");
    } else if (output === "wide") {
      args.push("-o", "wide");
    } else if (output === "name") {
      args.push("-o", "name");
    } else if (output === "custom") {
      if (resourceType === "events") {
        args.push(
          "-o",
          "custom-columns=LASTSEEN:.lastTimestamp,TYPE:.type,REASON:.reason,OBJECT:.involvedObject.name,MESSAGE:.message"
        );
      } else {
        args.push(
          "-o",
          "custom-columns=NAME:.metadata.name,NAMESPACE:.metadata.namespace,STATUS:.status.phase,AGE:.metadata.creationTimestamp"
        );
      }
    }

    // Execute the command
    try {
      const result = execFileSyncSafe(command, args, {
        encoding: "utf8",
        maxBuffer: getSpawnMaxBuffer(),
        env: { ...process.env, KUBECONFIG: process.env.KUBECONFIG },
      });

      // Apply secrets masking if enabled and dealing with secrets.
      // resourceReferencesSecret normalizes combined forms like
      // "secret/my-secret", group-qualified "secrets.v1./my-secret", and
      // comma-separated lists ("secret,configmap") so the masking decision
      // cannot be bypassed by addressing a Secret through an alternate syntax.
      const shouldMaskSecrets =
        isSecretMaskingEnabled() && resourceReferencesSecret(resourceType);

      let processedResult = result;
      if (shouldMaskSecrets) {
        processedResult = maskSecretsData(result, output);
      }

      // Format the results for better readability
      const isListOperation = !name;
      if (isListOperation && output === "json") {
        try {
          // Parse JSON and extract key information
          const parsed = JSON.parse(processedResult);

          if (parsed.kind && parsed.kind.endsWith("List") && parsed.items) {
            if (resourceType === "events") {
              const formattedEvents = parsed.items.map((event: any) => ({
                type: event.type || "",
                reason: event.reason || "",
                message: event.message || "",
                involvedObject: {
                  kind: event.involvedObject?.kind || "",
                  name: event.involvedObject?.name || "",
                  namespace: event.involvedObject?.namespace || "",
                },
                firstTimestamp: event.firstTimestamp || "",
                lastTimestamp: event.lastTimestamp || "",
                count: event.count || 0,
              }));

              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ events: formattedEvents }, null, 2),
                  },
                ],
              };
            } else {
              const items = parsed.items.map((item: any) => ({
                name: item.metadata?.name || "",
                namespace: item.metadata?.namespace || "",
                kind: item.kind || resourceType,
                status: getResourceStatus(item, resourceType),
                createdAt: item.metadata?.creationTimestamp,
              }));

              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ items }, null, 2),
                  },
                ],
              };
            }
          }
        } catch (parseError) {
          // If JSON parsing fails, return the raw output
          console.error("Error parsing JSON:", parseError);
        }
      }

      return {
        content: [
          {
            type: "text",
            text: processedResult,
          },
        ],
      };
    } catch (error: any) {
      if (error.status === 404 || error.message.includes("not found")) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: `Resource ${resourceType}${
                    name ? `/${name}` : ""
                  } not found`,
                  status: "not_found",
                },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      throw new McpError(
        ErrorCode.InternalError,
        `Failed to get resource: ${error.message}`
      );
    }
  } catch (error: any) {
    throw new McpError(
      ErrorCode.InternalError,
      `Failed to execute kubectl get command: ${error.message}`
    );
  }
}

// Compute pod status the same way kubectl does, by inspecting container statuses
// Based on kubernetes/pkg/printers/internalversion/printers.go printPod()
function getPodStatus(pod: any): string {
  let reason = pod.status?.phase || "Unknown";

  if (pod.status?.reason) {
    reason = pod.status.reason;
  }

  // Check init container statuses
  const initContainerStatuses = pod.status?.initContainerStatuses || [];
  for (let i = 0; i < initContainerStatuses.length; i++) {
    const container = initContainerStatuses[i];
    const terminated = container.state?.terminated;
    const waiting = container.state?.waiting;

    if (terminated && terminated.exitCode === 0) {
      // Init container completed successfully, continue
      continue;
    }

    if (terminated) {
      if (terminated.reason) {
        reason = `Init:${terminated.reason}`;
      } else if (terminated.signal) {
        reason = `Init:Signal:${terminated.signal}`;
      } else {
        reason = `Init:ExitCode:${terminated.exitCode}`;
      }
    } else if (waiting && waiting.reason && waiting.reason !== "PodInitializing") {
      reason = `Init:${waiting.reason}`;
    } else {
      const totalInit = initContainerStatuses.length;
      reason = `Init:${i}/${totalInit}`;
    }
    break;
  }

  // If all init containers are done, check regular container statuses
  if (
    initContainerStatuses.length === 0 ||
    !reason.startsWith("Init:")
  ) {
    const containerStatuses = pod.status?.containerStatuses || [];
    let hasRunning = false;

    for (let i = containerStatuses.length - 1; i >= 0; i--) {
      const container = containerStatuses[i];
      const waiting = container.state?.waiting;
      const terminated = container.state?.terminated;

      if (waiting && waiting.reason) {
        reason = waiting.reason;
      } else if (terminated) {
        if (terminated.reason) {
          reason = terminated.reason;
        } else if (terminated.signal) {
          reason = `Signal:${terminated.signal}`;
        } else {
          reason = `ExitCode:${terminated.exitCode}`;
        }
      } else if (container.ready && container.state?.running) {
        hasRunning = true;
      }
    }

    // If all containers are ready and running, use the phase
    if (hasRunning && reason === (pod.status?.phase || "Unknown")) {
      reason = pod.status?.phase || "Running";
    }
  }

  // Handle pod deletion
  if (pod.metadata?.deletionTimestamp) {
    reason = "Terminating";
  }

  return reason;
}

const REPLICATED_KINDS = [
  "Deployment",
  "ReplicaSet",
  "StatefulSet",
  "ReplicationController",
];

// Extract status from various resource types
function getResourceStatus(resource: any, resourceType?: string): string {
  if (!resource) return "Unknown";

  const isPod =
    resource.kind === "Pod" ||
    resourceType === "pods" ||
    resourceType === "pod" ||
    resourceType === "po" ||
    (resource.status?.phase !== undefined &&
      resource.status?.containerStatuses !== undefined);

  // Pod status - use kubectl-equivalent logic
  if (isPod) {
    return getPodStatus(resource);
  }

  // Deployment, ReplicaSet, StatefulSet status. The API server leaves
  // readyReplicas out when it is 0, so the kind has to decide here.
  if (
    REPLICATED_KINDS.includes(resource.kind) ||
    resource.status?.readyReplicas !== undefined
  ) {
    const ready = resource.status?.readyReplicas || 0;
    const total = resource.spec?.replicas ?? resource.status?.replicas ?? 0;
    return `${ready}/${total} ready`;
  }

  // DaemonSet status
  if (resource.status?.desiredNumberScheduled !== undefined) {
    const ready = resource.status.numberReady || 0;
    return `${ready}/${resource.status.desiredNumberScheduled} ready`;
  }

  // Service status
  if (resource.spec?.type) {
    return resource.spec.type;
  }

  // Node status
  if (resource.status?.conditions) {
    const readyCondition = resource.status.conditions.find(
      (c: any) => c.type === "Ready"
    );
    if (readyCondition) {
      return readyCondition.status === "True" ? "Ready" : "NotReady";
    }
  }

  // Job status, as `kubectl get jobs` shows it. Other API groups have a Job kind too.
  if (resource.kind === "Job" && resource.apiVersion?.startsWith("batch/")) {
    const has = (type: string) =>
      resource.status?.conditions?.some(
        (c: any) => c.type === type && c.status === "True"
      );
    if (has("Complete")) return "Complete";
    if (has("Failed")) return "Failed";
    if (resource.metadata?.deletionTimestamp) return "Terminating";
    return (
      ["Suspended", "FailureTarget", "SuccessCriteriaMet"].find(has) ??
      "Running"
    );
  }

  // Job/CronJob status
  if (resource.status?.succeeded !== undefined) {
    return resource.status.succeeded ? "Completed" : "Running";
  }

  // PV/PVC status
  if (resource.status?.phase) {
    return resource.status.phase;
  }

  return "Active";
}

// Helper function to determine if a resource is non-namespaced
function isNonNamespacedResource(resourceType: string): boolean {
  const nonNamespacedResources = [
    "nodes",
    "node",
    "no",
    "namespaces",
    "namespace",
    "ns",
    "persistentvolumes",
    "pv",
    "storageclasses",
    "sc",
    "clusterroles",
    "clusterrolebindings",
    "customresourcedefinitions",
    "crd",
    "crds",
  ];

  return nonNamespacedResources.includes(resourceType.toLowerCase());
}
