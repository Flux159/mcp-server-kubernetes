/**
 * Tool: install_helm_chart
 * Install a Helm chart with support for both standard Helm install and template-based installation.
 * Template mode bypasses authentication issues and kubeconfig API version mismatches.
 * Supports local chart paths, remote repositories, and custom values.
 */

import { mkdtempSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import {
  assertNotFlagLike,
  execFileSyncSafe,
} from "../security/kubectl-flags.js";
import { removeTempFile, writeTempFile } from "../utils/temp-file.js";
import { dump } from "js-yaml";
import { isRemoteTransport } from "../security/transport.js";
import { getSpawnMaxBuffer } from "../config/max-buffer.js";
import {
  contextParameter,
  namespaceParameter,
} from "../models/common-parameters.js";
import {
  HelmInstallOperation,
  HelmUpgradeOperation,
  HelmUninstallOperation,
} from "../models/helm-models.js";

/**
 * Schema for install_helm_chart tool.
 * - name: Release name
 * - chart: Chart name or path to chart directory
 * - namespace: Target namespace
 * - repo: (Optional) Helm repository URL
 * - values: (Optional) Custom values object
 * - valuesFile: (Optional) Path to values file
 * - useTemplate: (Optional) Use template mode instead of helm install
 * - createNamespace: (Optional) Create namespace if it doesn't exist
 */
export const installHelmChartSchema = {
  name: "install_helm_chart",
  description:
    "Install a Helm chart with support for both standard and template-based installation",
  annotations: {
    destructiveHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Name of the Helm release",
      },
      chart: {
        type: "string",
        description:
          "Chart name (e.g., 'bitnami/nginx'), OCI/HTTP(S) chart URL, or path to a local chart directory. Local filesystem paths are disabled on remote (SSE/Streamable HTTP) transports; specify a remote 'repo' URL or an oci:// / https:// chart reference instead.",
      },
      namespace: namespaceParameter,
      context: contextParameter,
      repo: {
        type: "string",
        description: "Helm repository URL (optional if using local chart path)",
      },
      values: {
        type: "object",
        description: "Custom values to override chart defaults",
      },
      valuesFile: {
        type: "string",
        description:
          "Path to values file (alternative to values object). The path is read on the machine running the MCP server, so it is rejected when the server runs over a remote (SSE/Streamable HTTP) transport; use 'values' to pass the values inline instead.",
      },
      useTemplate: {
        type: "boolean",
        description:
          "Use helm template + kubectl apply instead of helm install (bypasses auth issues)",
        default: false,
      },
      createNamespace: {
        type: "boolean",
        description: "Create namespace if it doesn't exist",
        default: true,
      },
    },
    required: ["name", "chart", "namespace"],
  },
};

/**
 * Schema for upgrade_helm_chart tool.
 * - name: Release name
 * - chart: Chart name or path
 * - namespace: Target namespace
 * - repo: (Optional) Helm repository URL
 * - values: (Optional) Custom values object
 * - valuesFile: (Optional) Path to values file
 */
export const upgradeHelmChartSchema = {
  name: "upgrade_helm_chart",
  description: "Upgrade an existing Helm chart release",
  annotations: {
    destructiveHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Name of the Helm release to upgrade",
      },
      chart: {
        type: "string",
        description: "Chart name or path to chart directory",
      },
      namespace: namespaceParameter,
      context: contextParameter,
      repo: {
        type: "string",
        description: "Helm repository URL (optional if using local chart path)",
      },
      values: {
        type: "object",
        description: "Custom values to override chart defaults",
      },
      valuesFile: {
        type: "string",
        description:
          "Path to values file (alternative to values object). The path is read on the machine running the MCP server, so it is rejected when the server runs over a remote (SSE/Streamable HTTP) transport; use 'values' to pass the values inline instead.",
      },
    },
    required: ["name", "chart", "namespace"],
  },
};

/**
 * Schema for uninstall_helm_chart tool.
 * - name: Release name
 * - namespace: Target namespace
 */
export const uninstallHelmChartSchema = {
  name: "uninstall_helm_chart",
  description: "Uninstall a Helm chart release",
  annotations: {
    destructiveHint: true,
  },
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Name of the Helm release to uninstall",
      },
      namespace: namespaceParameter,
      context: contextParameter,
    },
    required: ["name", "namespace"],
  },
};

// Resolve any relative entries in a KUBECONFIG path list against the current
// working directory so changing cwd for a child process does not break them.
const resolveKubeconfigEnv = (kubeconfig?: string): string | undefined => {
  if (!kubeconfig) return kubeconfig;
  return kubeconfig
    .split(path.delimiter)
    .map((entry) => (entry ? path.resolve(entry) : entry))
    .join(path.delimiter);
};

/**
 * Execute a command using child_process.execFileSync with proper error handling.
 * On remote transports, helm chart-loading commands run inside a fresh empty
 * temporary directory so Helm's LocateChart cannot resolve a relative chart
 * reference against files in the server's working directory.
 * @param command - The command to execute
 * @param args - Array of command arguments
 * @returns The command output as a string
 * @throws Error if command execution fails
 */
const executeCommand = (command: string, args: string[]): string => {
  const isolateCwd =
    isRemoteTransport() &&
    command === "helm" &&
    (args[0] === "install" || args[0] === "upgrade" || args[0] === "template");

  let tempCwd: string | null = null;
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      KUBECONFIG: isolateCwd
        ? resolveKubeconfigEnv(process.env.KUBECONFIG)
        : process.env.KUBECONFIG,
    };

    const options: {
      encoding: "utf8";
      timeout: number;
      maxBuffer: number;
      env: NodeJS.ProcessEnv;
      cwd?: string;
    } = {
      encoding: "utf8",
      timeout: 300000, // 5 minutes timeout
      maxBuffer: getSpawnMaxBuffer(),
      env,
    };

    if (isolateCwd) {
      tempCwd = mkdtempSync(path.join(os.tmpdir(), "mcp-k8s-helm-"));
      options.cwd = tempCwd;
    }

    return execFileSyncSafe(command, args, options);
  } catch (error: any) {
    throw new Error(`${command} command failed: ${error.message}`);
  } finally {
    if (tempCwd) {
      try {
        rmSync(tempCwd, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of empty temp directory
      }
    }
  }
};

// Reject server-side filesystem reads on remote transports. Over SSE /
// Streamable HTTP the path resolves on the MCP server host, not the client,
// so `valuesFile` (-f) would let any client that can reach the endpoint read
// arbitrary server files (kubeconfig, service-account token,
// /proc/self/environ, etc.) via helm's parse errors. Clients on these
// transports must pass values inline via `values` instead.
const rejectValuesFileOnRemoteTransport = (valuesFile?: string): void => {
  if (valuesFile && isRemoteTransport()) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      "The 'valuesFile' parameter reads a file from the MCP server's filesystem and is disabled on remote (SSE/Streamable HTTP) transports. Pass the values inline via 'values' instead."
    );
  }
};

const REMOTE_CHART_URI_RE = /^(oci|https?):\/\//i;
const REMOTE_REPO_URI_RE = /^https?:\/\//i;
// A non-URI chart reference on a remote transport must be a simple chart name
// ("nginx") or "repo/chart" pair ("bitnami/nginx") with no path traversal.
const REMOTE_CHART_REF_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

// Reject server-local chart and repository references on remote transports.
// Helm resolves positional chart operands against the local filesystem when
// given a path (or even a bare relative name without a remote URI), so remote
// clients must use an oci:// / http(s):// chart URI or pair a simple chart
// reference with an http(s):// repository URL.
const rejectLocalChartOnRemoteTransport = (
  chart: string,
  repo?: string
): void => {
  if (!isRemoteTransport()) return;

  if (repo && !REMOTE_REPO_URI_RE.test(repo)) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      "The 'repo' parameter must be an http:// or https:// URL on remote (SSE/Streamable HTTP) transports."
    );
  }

  if (REMOTE_CHART_URI_RE.test(chart)) {
    return;
  }

  if (!repo || !REMOTE_CHART_REF_RE.test(chart) || chart.includes("..")) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      "Local filesystem paths in 'chart' are disabled on remote (SSE/Streamable HTTP) transports. Specify a remote 'repo' URL with a chart name (e.g. 'bitnami/nginx'), or pass an oci:// / https:// chart reference."
    );
  }
};

// The release name, chart reference, namespace and repo URL are all placed in
// positional argv slots ("helm install <name> <chart>", "helm repo add
// <name> <url>", "kubectl create namespace <ns>"). pflag parses any token
// beginning with "-" as a flag regardless of position, so a caller-supplied
// value such as "--post-renderer=/tmp/x.sh" would become a helm flag instead
// of an operand. Reject flag-shaped operands up front rather than relying on
// the argv deny-list to know every dangerous helm flag.
const assertOperandsNotFlagLike = (params: {
  name: string;
  chart?: string;
  namespace: string;
  repo?: string;
  context?: string;
}): void => {
  assertNotFlagLike(params.name, "release name");
  assertNotFlagLike(params.chart, "chart");
  assertNotFlagLike(params.namespace, "namespace");
  assertNotFlagLike(params.repo, "repo");
  assertNotFlagLike(params.context, "context");
};

// helm selects the kubeconfig context with --kube-context, kubectl with
// --context. Without them the command runs against the current context, not
// the one the caller asked for.
const helmContextArgs = (context?: string): string[] =>
  context ? ["--kube-context", context] : [];

const kubectlContextArgs = (context?: string): string[] =>
  context ? ["--context", context] : [];

/**
 * Install a Helm chart using template mode (helm template + kubectl apply).
 * This mode bypasses authentication issues and kubeconfig API version mismatches.
 * @param params - Installation parameters
 * @returns Promise with installation result
 */
async function installHelmChartTemplate(params: {
  name: string;
  chart: string;
  namespace: string;
  repo?: string;
  values?: object;
  valuesFile?: string;
  context?: string;
}): Promise<{ content: { type: string; text: string }[] }> {
  const steps: string[] = [];

  try {
    // Step 1: Add helm repository if provided
    if (params.repo) {
      steps.push(`Adding helm repository: ${params.repo}`);
      executeCommand("helm", ["repo", "add", "temp-repo", params.repo]);
      executeCommand("helm", ["repo", "update"]);
    }

    // Step 2: Create namespace
    steps.push(`Creating namespace: ${params.namespace}`);
    try {
      executeCommand("kubectl", [
        "create",
        "namespace",
        params.namespace,
        ...kubectlContextArgs(params.context),
      ]);
    } catch (error: any) {
      if (!error.message.includes("already exists")) {
        throw error;
      }
      steps.push(`Namespace ${params.namespace} already exists`);
    }

    // Step 3: Generate YAML using helm template
    steps.push("Generating YAML using helm template");
    const templateArgs = [
      "template",
      params.name,
      params.chart,
      "--namespace",
      params.namespace,
      ...helmContextArgs(params.context),
    ];

    if (params.repo) {
      templateArgs.push("--repo", params.repo);
    }

    let tempValuesFile: string | null = null;
    if (params.valuesFile) {
      // Hand the path to helm directly rather than reading the file's
      // contents into this process.
      steps.push(`Using values file: ${params.valuesFile}`);
      templateArgs.push("-f", params.valuesFile);
    } else if (params.values) {
      steps.push("Using provided values object");
      tempValuesFile = writeTempFile("values.yaml", dump(params.values));
      templateArgs.push("-f", tempValuesFile);
    }

    let yamlOutput: string;
    try {
      yamlOutput = executeCommand("helm", templateArgs);
    } finally {
      // Clean up temp file
      if (tempValuesFile) {
        removeTempFile(tempValuesFile);
      }
    }

    // Step 4: Apply YAML using kubectl
    steps.push("Applying YAML using kubectl");
    const tempYamlFile = writeTempFile("template.yaml", yamlOutput);

    try {
      executeCommand("kubectl", [
        "apply",
        "-f",
        tempYamlFile,
        ...kubectlContextArgs(params.context),
      ]);
      steps.push("Helm chart installed successfully using template mode");
    } finally {
      // Clean up temp file
      removeTempFile(tempYamlFile);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "installed",
            message: `Helm chart '${params.name}' installed successfully using template mode`,
            steps: steps,
          }),
        },
      ],
    };
  } catch (error: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "failed",
            error: `Failed to install Helm chart using template mode: ${error.message}`,
            steps: steps,
          }),
        },
      ],
    };
  }
}

/**
 * Install a Helm chart using standard helm install command.
 * @param params - Installation parameters
 * @returns Promise with installation result
 */
export async function installHelmChart(
  params: HelmInstallOperation
): Promise<{ content: { type: string; text: string }[] }> {
  rejectValuesFileOnRemoteTransport(params.valuesFile);
  assertOperandsNotFlagLike(params);
  rejectLocalChartOnRemoteTransport(params.chart, params.repo);

  // Use template mode if requested
  if (params.useTemplate) {
    return installHelmChartTemplate(params);
  }

  try {
    // Add repository if provided
    if (params.repo) {
      const repoName = params.chart.split("/")[0];
      executeCommand("helm", ["repo", "add", repoName, params.repo]);
      executeCommand("helm", ["repo", "update"]);
    }

    const args = [
      "install",
      params.name,
      params.chart,
      "--namespace",
      params.namespace,
      ...helmContextArgs(params.context),
    ];

    // Add create namespace flag if requested
    if (params.createNamespace !== false) {
      args.push("--create-namespace");
    }

    // Add values file if provided
    if (params.valuesFile) {
      args.push("-f", params.valuesFile);
    }

    // Add values object if provided
    if (params.values) {
      const valuesContent = dump(params.values);
      const tempFile = writeTempFile("values.yaml", valuesContent);

      try {
        args.push("-f", tempFile);
        executeCommand("helm", args);
      } finally {
        removeTempFile(tempFile);
      }
    } else {
      executeCommand("helm", args);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "installed",
            message: `Helm chart '${params.name}' installed successfully in namespace '${params.namespace}'`,
          }),
        },
      ],
    };
  } catch (error: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "failed",
            error: `Failed to install Helm chart: ${error.message}`,
          }),
        },
      ],
    };
  }
}

/**
 * Upgrade an existing Helm chart release.
 * @param params - Upgrade parameters
 * @returns Promise with upgrade result
 */
export async function upgradeHelmChart(
  params: HelmUpgradeOperation
): Promise<{ content: { type: string; text: string }[] }> {
  rejectValuesFileOnRemoteTransport(params.valuesFile);
  assertOperandsNotFlagLike(params);
  rejectLocalChartOnRemoteTransport(params.chart, params.repo);

  try {
    // Add repository if provided
    if (params.repo) {
      const repoName = params.chart.split("/")[0];
      executeCommand("helm", ["repo", "add", repoName, params.repo]);
      executeCommand("helm", ["repo", "update"]);
    }

    const args = [
      "upgrade",
      params.name,
      params.chart,
      "--namespace",
      params.namespace,
      ...helmContextArgs(params.context),
    ];

    // Add values file if provided
    if (params.valuesFile) {
      args.push("-f", params.valuesFile);
    }

    // Add values object if provided
    if (params.values) {
      const valuesContent = dump(params.values);
      const tempFile = writeTempFile("values.yaml", valuesContent);

      try {
        args.push("-f", tempFile);
        executeCommand("helm", args);
      } finally {
        removeTempFile(tempFile);
      }
    } else {
      executeCommand("helm", args);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "upgraded",
            message: `Helm chart '${params.name}' upgraded successfully in namespace '${params.namespace}'`,
          }),
        },
      ],
    };
  } catch (error: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "failed",
            error: `Failed to upgrade Helm chart: ${error.message}`,
          }),
        },
      ],
    };
  }
}

/**
 * Uninstall a Helm chart release.
 * @param params - Uninstall parameters
 * @returns Promise with uninstall result
 */
export async function uninstallHelmChart(
  params: HelmUninstallOperation
): Promise<{ content: { type: string; text: string }[] }> {
  assertOperandsNotFlagLike(params);

  try {
    executeCommand("helm", [
      "uninstall",
      params.name,
      "--namespace",
      params.namespace,
      ...helmContextArgs(params.context),
    ]);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "uninstalled",
            message: `Helm chart '${params.name}' uninstalled successfully from namespace '${params.namespace}'`,
          }),
        },
      ],
    };
  } catch (error: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "failed",
            error: `Failed to uninstall Helm chart: ${error.message}`,
          }),
        },
      ],
    };
  }
}
