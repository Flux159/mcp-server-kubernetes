#!/usr/bin/env node

// Initialize OpenTelemetry before any other imports
// This must be done first to ensure proper instrumentation
import { initializeTelemetry, getTelemetryConfigSummary } from "./config/telemetry-config.js";
const telemetrySdk = initializeTelemetry();

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  installHelmChart,
  installHelmChartSchema,
  upgradeHelmChart,
  upgradeHelmChartSchema,
  uninstallHelmChart,
  uninstallHelmChartSchema,
} from "./tools/helm-operations.js";



import {
  nodeManagement,
  nodeManagementSchema,
} from "./tools/node-management.js";
import {
  explainResource,
  explainResourceSchema,
  listApiResources,
  listApiResourcesSchema,
} from "./tools/kubectl-operations.js";
import { execInPod, execInPodSchema } from "./tools/exec_in_pod.js";
import { getResourceHandlers } from "./resources/handlers.js";
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { KubernetesManager } from "./types.js";
import { serverConfig } from "./config/server-config.js";
import { cleanupSchema } from "./config/cleanup-config.js";
import { startSSEServer } from "./utils/sse.js";
import {
  startPortForward,
  PortForwardSchema,
  stopPortForward,
  StopPortForwardSchema,
} from "./tools/port_forward.js";
import { kubectlScale, kubectlScaleSchema } from "./tools/kubectl-scale.js";
import {
  kubectlContext,
  kubectlContextSchema,
} from "./tools/kubectl-context.js";
import {
  kubectlReconnect,
  kubectlReconnectSchema,
} from "./tools/kubectl-reconnect.js";
import { kubectlGet, kubectlGetSchema } from "./tools/kubectl-get.js";
import {
  kubectlDescribe,
  kubectlDescribeSchema,
} from "./tools/kubectl-describe.js";
import { kubectlApply, kubectlApplySchema } from "./tools/kubectl-apply.js";
import { kubectlDelete, kubectlDeleteSchema } from "./tools/kubectl-delete.js";
import { kubectlCreate, kubectlCreateSchema } from "./tools/kubectl-create.js";
import { kubectlLogs, kubectlLogsSchema } from "./tools/kubectl-logs.js";
import {
  kubectlGeneric,
  kubectlGenericSchema,
} from "./tools/kubectl-generic.js";
import { kubectlPatch, kubectlPatchSchema } from "./tools/kubectl-patch.js";
import {
  kubectlRollout,
  kubectlRolloutSchema,
} from "./tools/kubectl-rollout.js";
import { registerPromptHandlers } from "./prompts/index.js";
import { ping, pingSchema } from "./tools/ping.js";
import { startStreamableHTTPServer } from "./utils/streamable-http.js";
import { withTelemetry } from "./middleware/telemetry-middleware.js";
import { validateToolInput } from "./utils/validate-tool-input.js";

// Check environment variables for tool filtering
const allowOnlyReadonlyTools = process.env.ALLOW_ONLY_READONLY_TOOLS === "true";
const allowedToolsEnv = process.env.ALLOWED_TOOLS;
const nonDestructiveTools =
  process.env.ALLOW_ONLY_NON_DESTRUCTIVE_TOOLS === "true";

const explicitlyAllowedToolNames = allowedToolsEnv
  ? new Set(allowedToolsEnv.split(",").map((t) => t.trim()).filter(Boolean))
  : null;

const isToolAllowed = (name: string): boolean => {
  if (explicitlyAllowedToolNames) {
    return explicitlyAllowedToolNames.has(name);
  }
  if (allowOnlyReadonlyTools) {
    return readonlyTools.some((t) => t.name === name);
  }
  if (nonDestructiveTools) {
    return !destructiveTools.some((dt) => dt.name === name);
  }
  return true;
};

// Define readonly tools
const readonlyTools = [
  kubectlGetSchema,
  kubectlDescribeSchema,
  kubectlLogsSchema,
  kubectlContextSchema,
  kubectlReconnectSchema,
  explainResourceSchema,
  listApiResourcesSchema,
  pingSchema,
];

// Define destructive tools (delete and uninstall operations)
const destructiveTools = [
  kubectlDeleteSchema, // This replaces all individual delete operations
  uninstallHelmChartSchema,
  cleanupSchema, // Cleanup is also destructive as it deletes resources
  kubectlGenericSchema, // Generic kubectl command can perform destructive operations

  nodeManagementSchema, // Node management can drain nodes (destructive)
  execInPodSchema, // Arbitrary command execution inside a pod; can read SA tokens and mutate state
];

// Get all available tools
const allTools = [
  // Core operation tools
  cleanupSchema,

  // Unified kubectl-style tools - these replace many specific tools
  kubectlGetSchema,
  kubectlDescribeSchema,
  kubectlApplySchema,
  kubectlDeleteSchema,
  kubectlCreateSchema,
  kubectlLogsSchema,
  kubectlScaleSchema,
  kubectlPatchSchema,
  kubectlRolloutSchema,

  // Kubernetes context management
  kubectlContextSchema,
  kubectlReconnectSchema,

  // Special operations that aren't covered by simple kubectl commands
  explainResourceSchema,

  // Helm operations
  installHelmChartSchema,
  upgradeHelmChartSchema,
  uninstallHelmChartSchema,

  nodeManagementSchema,

  // Port forwarding
  PortForwardSchema,
  StopPortForwardSchema,
  execInPodSchema,

  // API resource operations
  listApiResourcesSchema,
  // Generic kubectl command
  kubectlGenericSchema,

  // Ping utility
  pingSchema,
];

/**
 * Returns the names in `allowedToolNames` that no tool actually provides.
 *
 * Exported for testing.
 */
export function findUnknownToolNames(
  allowedToolNames: Iterable<string>,
  knownToolNames: Iterable<string>
): string[] {
  const known = new Set(knownToolNames);
  return [...allowedToolNames].filter((name) => !known.has(name)).sort();
}

// A misspelled name in ALLOWED_TOOLS would otherwise be dropped silently,
// leaving a narrower tool surface than was configured. Refuse to start instead.
if (explicitlyAllowedToolNames) {
  const unknownToolNames = findUnknownToolNames(
    explicitlyAllowedToolNames,
    allTools.map((tool) => tool.name)
  );

  if (unknownToolNames.length > 0) {
    console.error(
      `ALLOWED_TOOLS contains unknown tool ${
        unknownToolNames.length === 1 ? "name" : "names"
      }: ${unknownToolNames.join(", ")}`
    );
    console.error(
      `Available tools: ${allTools
        .map((tool) => tool.name)
        .sort()
        .join(", ")}`
    );
    process.exit(1);
  }
}

const k8sManager = new KubernetesManager();

// Resources handlers — gate on kubectl_get so ALLOWED_TOOLS restrictions that
// exclude cluster reads apply to MCP resources as well as tools.
const resourceHandlers = getResourceHandlers(k8sManager, {
  isAllowed: () => isToolAllowed("kubectl_get"),
});

// Tools handlers
const listTools = async () => {
  const baseTools = allowOnlyReadonlyTools ? readonlyTools : allTools;
  const tools = baseTools.filter((tool) => isToolAllowed(tool.name));
  return { tools };
};

const callTool = withTelemetry(
  async (request: {
    params: { name: string; _meta?: any; arguments?: Record<string, any> };
    method: string;
  }) => {
    try {
      const { name, arguments: rawInput } = request.params;

      if (!isToolAllowed(name)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Tool '${name}' is not allowed under the current server configuration`
        );
      }

      // The handlers below only cast their arguments; nothing else checks
      // them against the tool's inputSchema before they reach kubectl/helm.
      const tool = allTools.find((t) => t.name === name);
      const input: Record<string, any> = tool
        ? validateToolInput(tool, rawInput)
        : rawInput ?? {};

      // Handle new kubectl-style commands
      if (name === "kubectl_context") {
        return await kubectlContext(
          k8sManager,
          input as {
            operation: "list" | "get" | "set";
            name?: string;
            showCurrent?: boolean;
            detailed?: boolean;
            output?: string;
            context?: string;
          }
        );
      }

      if (name === "kubectl_reconnect") {
        return await kubectlReconnect(k8sManager);
      }

      if (name === "kubectl_get") {
        return await kubectlGet(
          k8sManager,
          input as {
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
        );
      }

      if (name === "kubectl_describe") {
        return await kubectlDescribe(
          k8sManager,
          input as {
            resourceType: string;
            name: string;
            namespace?: string;
            allNamespaces?: boolean;
            context?: string;
          }
        );
      }

      if (name === "kubectl_apply") {
        return await kubectlApply(
          k8sManager,
          input as {
            manifest?: string;
            filename?: string;
            namespace?: string;
            dryRun?: boolean;
            force?: boolean;
            context?: string;
          }
        );
      }

      if (name === "kubectl_delete") {
        return await kubectlDelete(
          k8sManager,
          input as {
            resourceType?: string;
            name?: string;
            namespace?: string;
            labelSelector?: string;
            manifest?: string;
            filename?: string;
            allNamespaces?: boolean;
            force?: boolean;
            gracePeriodSeconds?: number;
            context?: string;
          }
        );
      }

      if (name === "kubectl_create") {
        return await kubectlCreate(
          k8sManager,
          input as {
            manifest?: string;
            filename?: string;
            namespace?: string;
            dryRun?: boolean;
            validate?: boolean;
            context?: string;
          }
        );
      }

      if (name === "kubectl_logs") {
        return await kubectlLogs(
          k8sManager,
          input as {
            resourceType: string;
            name: string;
            namespace: string;
            container?: string;
            tail?: number;
            since?: string;
            sinceTime?: string;
            timestamps?: boolean;
            previous?: boolean;
            follow?: boolean;
            labelSelector?: string;
            context?: string;
          }
        );
      }

      if (name === "kubectl_patch") {
        return await kubectlPatch(
          k8sManager,
          input as {
            resourceType: string;
            name: string;
            namespace?: string;
            patchType?: "strategic" | "merge" | "json";
            patchData?: object;
            patchFile?: string;
            dryRun?: boolean;
            context?: string;
          }
        );
      }

      if (name === "kubectl_rollout") {
        return await kubectlRollout(
          k8sManager,
          input as {
            subCommand:
              | "history"
              | "pause"
              | "restart"
              | "resume"
              | "status"
              | "undo";
            resourceType: "deployment" | "daemonset" | "statefulset";
            name: string;
            namespace?: string;
            revision?: number;
            toRevision?: number;
            timeout?: string;
            watch?: boolean;
            context?: string;
          }
        );
      }

      if (name === "kubectl_generic") {
        return await kubectlGeneric(
          k8sManager,
          input as {
            command: string;
            subCommand?: string;
            resourceType?: string;
            name?: string;
            namespace?: string;
            allNamespaces?: boolean;
            outputFormat?: string;
            flags?: Record<string, any>;
            args?: string[];
            context?: string;
          }
        );
      }

      if (name === "kubectl_events") {
        return await kubectlGet(k8sManager, {
          resourceType: "events",
          namespace: (input as { namespace?: string }).namespace,
          fieldSelector: (input as { fieldSelector?: string }).fieldSelector,
          labelSelector: (input as { labelSelector?: string }).labelSelector,
          sortBy: (input as { sortBy?: string }).sortBy,
          output: (input as { output?: string }).output,
          context: (input as { context?: string }).context,
        });
      }

      // Handle specific non-kubectl operations
      switch (name) {
        case "cleanup": {
          await k8sManager.cleanup();
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    success: true,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "explain_resource": {
          return await explainResource(
            input as {
              context?: string;
              resource: string;
              apiVersion?: string;
              recursive?: boolean;
              output?: "plaintext" | "plaintext-openapiv2";
            }
          );
        }

        case "install_helm_chart": {
          return await installHelmChart(
            input as {
              name: string;
              chart: string;
              repo: string;
              namespace: string;
              values?: Record<string, any>;
              context?: string;
            }
          );
        }

        case "uninstall_helm_chart": {
          return await uninstallHelmChart(
            input as {
              name: string;
              namespace: string;
              context?: string;
            }
          );
        }

        case "upgrade_helm_chart": {
          return await upgradeHelmChart(
            input as {
              name: string;
              chart: string;
              repo: string;
              namespace: string;
              values?: Record<string, any>;
              context?: string;
            }
          );
        }





        case "node_management": {
          return await nodeManagement(
            input as {
              operation: "cordon" | "drain" | "uncordon";
              nodeName?: string;
              force?: boolean;
              gracePeriod?: number;
              deleteLocalData?: boolean;
              ignoreDaemonsets?: boolean;
              timeout?: string;
              dryRun?: boolean;
              confirmDrain?: boolean;
            }
          );
        }

        case "list_api_resources": {
          return await listApiResources(
            input as {
              apiGroup?: string;
              namespaced?: boolean;
              verbs?: string[];
              output?: "wide" | "name" | "no-headers";
              context?: string;
            }
          );
        }

        case "port_forward": {
          return await startPortForward(
            k8sManager,
            input as {
              resourceType: string;
              resourceName: string;
              localPort: number;
              targetPort: number;
              context?: string;
            }
          );
        }

        case "stop_port_forward": {
          return await stopPortForward(
            k8sManager,
            input as {
              id: string;
            }
          );
        }

        case "kubectl_scale": {
          return await kubectlScale(
            k8sManager,
            input as {
              name: string;
              namespace?: string;
              replicas: number;
              resourceType?: string;
              context?: string;
            }
          );
        }

        case "ping": {
          return await ping();
        }

        case "exec_in_pod": {
          return await execInPod(
            k8sManager,
            input as {
              name: string;
              namespace?: string;
              command: string[];
              container?: string;
              timeout?: number;
              context?: string;
            }
          );
        }

        default:
          throw new McpError(ErrorCode.InvalidRequest, `Unknown tool: ${name}`);
      }
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw new McpError(
        ErrorCode.InternalError,
        `Tool execution failed: ${error}`
      );
    }
  }
);

/**
 * Creates an MCP Server with all handlers registered.
 *
 * A Server serves one transport at a time: connecting it to a second
 * transport throws ("Already connected to a transport"), and closing a
 * transport aborts every request the Server is still handling. The SSE and
 * Streamable HTTP transports therefore create one Server per connection or
 * request instead of sharing one.
 */
function createServer(): Server {
  const server = new Server(
    {
      name: serverConfig.name,
      version: serverConfig.version,
    },
    {
      ...serverConfig,
      capabilities: {
        prompts: {},
        ...serverConfig.capabilities,
      },
    }
  );
  server.setRequestHandler(
    ListResourcesRequestSchema,
    resourceHandlers.listResources
  );
  server.setRequestHandler(
    ReadResourceRequestSchema,
    resourceHandlers.readResource
  );
  registerPromptHandlers(server, k8sManager);
  server.setRequestHandler(ListToolsRequestSchema, listTools);
  server.setRequestHandler(CallToolRequestSchema, callTool);
  return server;
}

// Start the server
let stdioServer: Server | undefined;
if (process.env.ENABLE_UNSAFE_SSE_TRANSPORT) {
  startSSEServer(createServer);
  console.log(`SSE server started`);
} else if (process.env.ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT) {
  startStreamableHTTPServer(createServer);
  console.log(`Streamable HTTP server started`);
} else {
  const transport = new StdioServerTransport();

  console.error(
    `Starting Kubernetes MCP server v${serverConfig.version}, handling commands...`
  );
  console.error(getTelemetryConfigSummary());

  stdioServer = createServer();
  stdioServer.connect(transport);
}

["SIGINT", "SIGTERM"].forEach((signal) => {
  process.on(signal, async () => {
    console.log(`Received ${signal}, shutting down...`);
    await stdioServer?.close();
    process.exit(0);
  });
});

export { allTools, destructiveTools };
