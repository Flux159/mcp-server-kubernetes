import { expect, test, describe, vi, afterEach } from "vitest";
import { kubectlGet } from "../src/tools/kubectl-get.js";
import { KubernetesManager } from "../src/utils/kubernetes-manager.js";
import { execFileSync } from "child_process";

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

const condition = (type: string, status = "True") => ({ type, status });

describe("kubectl_get status of jobs in a list", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function statusOf(job: Record<string, unknown>): Promise<string> {
    vi.mocked(execFileSync).mockReturnValue(
      JSON.stringify({
        apiVersion: "v1",
        kind: "List",
        items: [
          {
            apiVersion: "batch/v1",
            kind: "Job",
            metadata: { name: "backup" },
            ...job,
          },
        ],
      })
    );
    const result = await kubectlGet({} as KubernetesManager, {
      resourceType: "jobs",
      namespace: "ops",
    });
    return JSON.parse(result.content[0].text as string).items[0].status;
  }

  test.each([
    ["a succeeded job", { succeeded: 1, conditions: [condition("Complete")] }, "Complete"],
    ["a failed job", { failed: 3, conditions: [condition("Failed")] }, "Failed"],
    [
      "a job that failed after some pods succeeded",
      { succeeded: 1, failed: 3, conditions: [condition("Failed")] },
      "Failed",
    ],
    ["a job with some completions left", { succeeded: 1, active: 2 }, "Running"],
    ["a job that just started", { active: 1 }, "Running"],
    [
      "a condition that is not True",
      { active: 1, conditions: [condition("Failed", "False")] },
      "Running",
    ],
    ["a suspended job", { conditions: [condition("Suspended")] }, "Suspended"],
    [
      "a resumed job",
      { active: 1, conditions: [condition("Suspended", "False")] },
      "Running",
    ],
    [
      "a job about to fail",
      { conditions: [condition("FailureTarget")] },
      "FailureTarget",
    ],
    [
      "a job about to complete",
      { conditions: [condition("SuccessCriteriaMet")] },
      "SuccessCriteriaMet",
    ],
  ])("%s", async (_case, status, expected) => {
    expect(await statusOf({ status })).toBe(expected);
  });

  test("a job being deleted is Terminating", async () => {
    expect(
      await statusOf({
        metadata: { name: "backup", deletionTimestamp: "2026-01-01T00:00:00Z" },
        status: { active: 1 },
      })
    ).toBe("Terminating");
  });
});
