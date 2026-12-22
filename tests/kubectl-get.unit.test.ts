import { expect, test, describe, vi, beforeEach, afterEach } from "vitest";
import { kubectlGet } from "../src/tools/kubectl-get.js";
import { KubernetesManager } from "../src/utils/kubernetes-manager.js";
import { execFileSync } from "child_process";

/**
 * Unit tests for the kubectl_get tool's `output: "custom"` path.
 *
 * Regression coverage for the same class of bug fixed in kubectl-logs (#338):
 * the custom-columns output format was built with LITERAL single quotes
 * ("-o 'custom-columns=...'"). Those quotes are shell syntax, but
 * execFileSyncSafe runs kubectl via execFileSync (no shell), so kubectl
 * received them verbatim and rejected the output format as unknown
 * ("unable to match a printer suitable for the output format \"'custom-columns=...\"").
 *
 * Strategy: mock child_process.execFileSync (which execFileSyncSafe calls) so
 * we can assert the exact argv kubectl receives.
 */

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

const CUSTOM_TABLE =
  "NAME         NAMESPACE     STATUS    AGE\n" +
  "coredns-abc  kube-system   Running   2026-07-15T00:00:00Z\n";

const mockK8sManager = {} as KubernetesManager;

describe("kubectl_get tool custom output", () => {
  const mockedExecFileSync = vi.mocked(execFileSync);

  beforeEach(() => {
    vi.clearAllMocks();
    mockedExecFileSync.mockReturnValue(CUSTOM_TABLE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function argvOf(callIndex: number): string[] {
    return mockedExecFileSync.mock.calls[callIndex][1] as string[];
  }

  // Regression: the -o value must be a bare custom-columns spec, with no
  // literal single quotes, since there is no shell to strip them.
  test("custom output builds an unquoted custom-columns argument", async () => {
    const result = await kubectlGet(mockK8sManager, {
      resourceType: "pods",
      namespace: "kube-system",
      output: "custom",
    });

    const argv = argvOf(0);
    const outFlag = argv.indexOf("-o");
    expect(outFlag).toBeGreaterThan(-1);
    expect(argv[outFlag + 1]).toBe(
      "custom-columns=NAME:.metadata.name,NAMESPACE:.metadata.namespace,STATUS:.status.phase,AGE:.metadata.creationTimestamp"
    );
    for (const tok of argv) {
      expect(tok).not.toContain("'");
    }

    expect(result.content[0].text).toBe(CUSTOM_TABLE);
  });

  test("custom output for events uses the event columns, unquoted", async () => {
    await kubectlGet(mockK8sManager, {
      resourceType: "events",
      output: "custom",
    });

    const argv = argvOf(0);
    const outFlag = argv.indexOf("-o");
    expect(argv[outFlag + 1]).toBe(
      "custom-columns=LASTSEEN:.lastTimestamp,TYPE:.type,REASON:.reason,OBJECT:.involvedObject.name,MESSAGE:.message"
    );
    for (const tok of argv) {
      expect(tok).not.toContain("'");
    }
  });
});

describe("kubectl_get status of workloads in a list", () => {
  const mockedExecFileSync = vi.mocked(execFileSync);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function statusOf(item: Record<string, unknown>): Promise<string> {
    mockedExecFileSync.mockReturnValue(
      JSON.stringify({ apiVersion: "v1", kind: "List", items: [item] })
    );
    const result = await kubectlGet(mockK8sManager, {
      resourceType: `${item.kind}s`,
      namespace: "shop",
    });
    return JSON.parse(result.content[0].text as string).items[0].status;
  }

  // Regression: the API server omits readyReplicas when it is 0, and such a
  // workload was listed as "Active".
  test.each(["Deployment", "ReplicaSet", "StatefulSet", "ReplicationController"])(
    "%s without a ready pod is 0/3 ready",
    async (kind) => {
      expect(
        await statusOf({
          kind,
          metadata: { name: "web" },
          spec: { replicas: 3 },
          status: { replicas: 3, unavailableReplicas: 3 },
        })
      ).toBe("0/3 ready");
    }
  );

  test("counts the wanted replicas when no pod could be created", async () => {
    expect(
      await statusOf({
        kind: "Deployment",
        metadata: { name: "web" },
        spec: { replicas: 3 },
        status: { observedGeneration: 1 },
      })
    ).toBe("0/3 ready");
  });

  test("keeps the ready count of a healthy deployment", async () => {
    expect(
      await statusOf({
        kind: "Deployment",
        metadata: { name: "web" },
        spec: { replicas: 3 },
        status: { replicas: 3, readyReplicas: 3 },
      })
    ).toBe("3/3 ready");
  });

  test.each([
    [0, "0/2 ready"],
    [2, "2/2 ready"],
  ])("DaemonSet with %i ready pods is %s", async (numberReady, expected) => {
    expect(
      await statusOf({
        kind: "DaemonSet",
        metadata: { name: "agent" },
        spec: {},
        status: { desiredNumberScheduled: 2, numberReady },
      })
    ).toBe(expected);
  });
});
