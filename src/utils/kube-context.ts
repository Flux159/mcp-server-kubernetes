/**
 * Context that kubectl and helm child processes should use when the caller
 * does not pick one. It is set when K8S_CONTEXT is applied to a file-based
 * kubeconfig, so kubectl and helm act on the same context as the in-process
 * client. Passing it as a flag, instead of rewriting current-context in a
 * kubeconfig file, leaves the user's kubeconfig files and the place kubectl
 * writes to (config set-context, use-context, ...) unchanged.
 */
let defaultKubeContext: string | undefined;

export function setDefaultKubeContext(contextName: string | undefined): void {
  defaultKubeContext = contextName || undefined;
}

export function getDefaultKubeContext(): string | undefined {
  return defaultKubeContext;
}

const contextFlags: Record<string, string> = {
  kubectl: "--context",
  helm: "--kube-context",
};

/**
 * Return args with the default context flag added, when there is a default
 * context, the command is kubectl or helm, and the args do not already select
 * a context. "kubectl config ..." is left alone: it works on the kubeconfig
 * files themselves. The flag goes before a "--" separator, so it is never
 * passed to a command run with "kubectl exec ... --".
 */
export function withDefaultKubeContext(
  file: string,
  args: readonly string[]
): string[] {
  const flag = contextFlags[file];
  if (!defaultKubeContext || !flag) {
    return [...args];
  }
  if (file === "kubectl" && args[0] === "config") {
    return [...args];
  }

  const separator = args.indexOf("--");
  const flagArgs = separator === -1 ? args : args.slice(0, separator);
  if (flagArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`))) {
    return [...args];
  }

  const contextArg = `${flag}=${defaultKubeContext}`;
  if (separator === -1) {
    return [...args, contextArg];
  }
  return [...args.slice(0, separator), contextArg, ...args.slice(separator)];
}
