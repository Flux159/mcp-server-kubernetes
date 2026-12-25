import { expect, test, describe, vi, beforeEach } from "vitest";
import { kubectlCreate } from "../src/tools/kubectl-create.js";
import { KubernetesManager } from "../src/utils/kubernetes-manager.js";
import { execFileSync } from "child_process";

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

describe("kubectl_create job with a command", () => {
  const mockedExecFileSync = vi.mocked(execFileSync);

  beforeEach(() => {
    vi.clearAllMocks();
    mockedExecFileSync.mockReturnValue("kind: Job\n");
  });

  test("passes every flag before the command", async () => {
    await kubectlCreate({} as KubernetesManager, {
      resourceType: "job",
      name: "backup",
      namespace: "ops",
      image: "busybox",
      command: ["/bin/sh", "-c", "echo hi"],
      dryRun: true,
      context: "staging",
    });

    const argv = mockedExecFileSync.mock.calls[0][1] as string[];
    const separator = argv.indexOf("--");
    expect(argv.slice(separator + 1)).toEqual(["/bin/sh", "-c", "echo hi"]);
    expect(argv.slice(0, separator)).toEqual([
      "create",
      "job",
      "backup",
      "--image=busybox",
      "-n",
      "ops",
      "--dry-run=client",
      "-o",
      "yaml",
      "--context",
      "staging",
    ]);
  });
});
