import { expect, describe, test, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { KubernetesManager } from "../src/utils/kubernetes-manager.js";
import { execFileSyncSafe } from "../src/security/kubectl-flags.js";
import { kubectlContext } from "../src/tools/kubectl-context.js";
import {
  getDefaultKubeContext,
  setDefaultKubeContext,
  withDefaultKubeContext,
} from "../src/utils/kube-context.js";

/**
 * K8S_CONTEXT switches the context of the in-process client, but most tools
 * run kubectl or helm, which read the kubeconfig files on their own. The
 * context is passed to them as --context / --kube-context, so they act on the
 * same context without changing which kubeconfig file kubectl writes to.
 */

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  execFileSync: vi.fn(),
}));

const twoContexts = `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://dev.example.com
  name: dev
- cluster:
    server: https://prod.example.com
  name: prod
users:
- name: admin
  user:
    token: secret
contexts:
- context:
    cluster: dev
    user: admin
  name: dev
- context:
    cluster: prod
    user: admin
  name: production
current-context: dev
`;

describe("withDefaultKubeContext", () => {
  afterEach(() => setDefaultKubeContext(undefined));

  test("leaves args alone without a default context", () => {
    expect(withDefaultKubeContext("kubectl", ["get", "pods"])).toEqual([
      "get",
      "pods",
    ]);
  });

  test("adds --context for kubectl and --kube-context for helm", () => {
    setDefaultKubeContext("production");
    expect(withDefaultKubeContext("kubectl", ["get", "pods"])).toEqual([
      "get",
      "pods",
      "--context=production",
    ]);
    expect(withDefaultKubeContext("helm", ["list", "-n", "x"])).toEqual([
      "list",
      "-n",
      "x",
      "--kube-context=production",
    ]);
  });

  test("puts the flag before a -- separator", () => {
    setDefaultKubeContext("production");
    expect(
      withDefaultKubeContext("kubectl", ["exec", "pod", "--", "ls", "-l"])
    ).toEqual(["exec", "pod", "--context=production", "--", "ls", "-l"]);
  });

  test("keeps a context chosen by the caller", () => {
    setDefaultKubeContext("production");
    expect(
      withDefaultKubeContext("kubectl", ["get", "pods", "--context", "dev"])
    ).toEqual(["get", "pods", "--context", "dev"]);
    expect(
      withDefaultKubeContext("helm", ["list", "--kube-context=dev"])
    ).toEqual(["list", "--kube-context=dev"]);
  });

  test("leaves kubectl config and other commands alone", () => {
    setDefaultKubeContext("production");
    expect(
      withDefaultKubeContext("kubectl", ["config", "set-context", "new"])
    ).toEqual(["config", "set-context", "new"]);
    expect(withDefaultKubeContext("ls", ["-l"])).toEqual(["-l"]);
  });
});

describe("K8S_CONTEXT reaches kubectl and helm", () => {
  const originalEnv = process.env;
  const mockedExecFileSync = vi.mocked(execFileSync);
  let dir: string;
  let kubeconfigPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    for (const key of [
      "KUBECONFIG",
      "KUBECONFIG_YAML",
      "KUBECONFIG_JSON",
      "K8S_SERVER",
      "K8S_TOKEN",
      "KUBECONFIG_PATH",
      "K8S_CONTEXT",
      "KUBERNETES_SERVICE_HOST",
      "KUBERNETES_SERVICE_PORT",
    ]) {
      delete process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-k8s-context-"));
    kubeconfigPath = path.join(dir, "config");
    fs.writeFileSync(kubeconfigPath, twoContexts);
  });

  afterEach(() => {
    process.env = originalEnv;
    setDefaultKubeContext(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("with KUBECONFIG", () => {
    process.env.KUBECONFIG = kubeconfigPath;
    process.env.K8S_CONTEXT = "production";

    const manager = new KubernetesManager();

    expect(manager.getKubeConfig().getCurrentContext()).toBe("production");
    expect(getDefaultKubeContext()).toBe("production");
    expect(process.env.KUBECONFIG).toBe(kubeconfigPath);
    expect(fs.readFileSync(kubeconfigPath, "utf8")).toBe(twoContexts);

    mockedExecFileSync.mockReturnValue("");
    execFileSyncSafe("kubectl", ["get", "pods"], { encoding: "utf8" });
    expect(mockedExecFileSync).toHaveBeenLastCalledWith(
      "kubectl",
      ["get", "pods", "--context=production"],
      expect.objectContaining({ encoding: "utf8" })
    );
  });

  test("with KUBECONFIG_PATH", () => {
    process.env.KUBECONFIG_PATH = kubeconfigPath;
    process.env.K8S_CONTEXT = "production";

    new KubernetesManager();

    expect(getDefaultKubeContext()).toBe("production");
  });

  test("with KUBECONFIG_YAML", () => {
    process.env.KUBECONFIG_YAML = twoContexts;
    process.env.K8S_CONTEXT = "production";

    new KubernetesManager();

    expect(getDefaultKubeContext()).toBe("production");
  });

  test("without K8S_CONTEXT no context is added", () => {
    process.env.KUBECONFIG = kubeconfigPath;

    new KubernetesManager();

    expect(getDefaultKubeContext()).toBeUndefined();
  });

  test("an unknown K8S_CONTEXT adds no context", () => {
    process.env.KUBECONFIG = kubeconfigPath;
    process.env.K8S_CONTEXT = "missing";

    new KubernetesManager();

    expect(getDefaultKubeContext()).toBeUndefined();
  });

  test("kubectl_context set moves kubectl, helm and the client together", async () => {
    process.env.KUBECONFIG = kubeconfigPath;
    process.env.K8S_CONTEXT = "production";
    const manager = new KubernetesManager();

    mockedExecFileSync.mockImplementation(((_file: string, args: string[]) =>
      args[1] === "get-contexts" ? "dev\nproduction\n" : "") as any);

    await kubectlContext(manager, { operation: "set", name: "dev" });

    // use-context runs without --context, against the user's kubeconfig.
    expect(mockedExecFileSync).toHaveBeenLastCalledWith(
      "kubectl",
      ["config", "use-context", "dev"],
      expect.objectContaining({
        env: expect.objectContaining({ KUBECONFIG: kubeconfigPath }),
      })
    );
    expect(getDefaultKubeContext()).toBe("dev");
    expect(manager.getKubeConfig().getCurrentContext()).toBe("dev");

    const current = await kubectlContext(manager, { operation: "get" });
    expect(JSON.parse(current.content[0].text)).toEqual({
      currentContext: "dev",
    });
  });
});
