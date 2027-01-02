import { configuredDefaultNamespace } from "../config/default-namespace.js";

export const contextParameter = {
  type: "string" as const,
  description: "Kubeconfig Context to use for the command (optional - defaults to null)",
  default: "",
};

export const namespaceParameter = {
  type: "string" as const,
  description:
    'Kubernetes namespace (optional - defaults to $K8S_NAMESPACE if set, otherwise "default")',
  // A getter, so the advertised default is read from the environment when the
  // schema is listed, like the fallback the tools apply on each call.
  get default(): string {
    return configuredDefaultNamespace();
  },
};

export const dryRunParameter = {
  type: "boolean" as const,
  description: "If true, only validate the resource, don't actually execute the operation",
  default: false,
};