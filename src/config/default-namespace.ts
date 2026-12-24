import { assertNotFlagLike } from "../security/kubectl-flags.js";

/**
 * Namespace configured for tool calls that do not name one: K8S_NAMESPACE if
 * set, otherwise "default". Not validated; use getDefaultNamespace() to pass
 * it to kubectl.
 */
export function configuredDefaultNamespace(): string {
  return process.env.K8S_NAMESPACE?.trim() || "default";
}

/**
 * Namespace used when a tool call does not name one: K8S_NAMESPACE if set,
 * otherwise "default". A value starting with "-" is refused, like the
 * namespace a tool call passes.
 */
export function getDefaultNamespace(): string {
  const namespace = configuredDefaultNamespace();
  assertNotFlagLike(namespace, "K8S_NAMESPACE");
  return namespace;
}
