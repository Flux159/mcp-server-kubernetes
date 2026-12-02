import { expect, test, describe, vi, beforeEach, afterEach } from "vitest";
import { existsSync } from "fs";
import { execFileSync } from "child_process";
import {
  installHelmChart,
  upgradeHelmChart,
} from "../src/tools/helm-operations.js";

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

const TRANSPORT_ENV = [
  "ENABLE_UNSAFE_SSE_TRANSPORT",
  "ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT",
] as const;

describe("helm remote transport chart handling", () => {
  const mockedExecFileSync = vi.mocked(execFileSync);
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockedExecFileSync.mockReturnValue("" as any);
    saved = {};
    TRANSPORT_ENV.forEach((k) => {
      saved[k] = process.env[k];
      delete process.env[k];
    });
  });

  afterEach(() => {
    TRANSPORT_ENV.forEach((k) => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });
  });

  test("allows oci:// chart references on remote transport and isolates helm cwd", async () => {
    process.env.ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT = "true";
    const result = await installHelmChart({
      name: "my-release",
      chart: "oci://registry-1.docker.io/bitnamicharts/nginx",
      namespace: "default",
    });

    expect(JSON.parse(result.content[0].text).status).toBe("installed");
    const installCall = mockedExecFileSync.mock.calls.find(
      (c: any) => c[0] === "helm" && c[1][0] === "install"
    );
    expect(installCall).toBeDefined();
    const cwd = (installCall![2] as any)?.cwd as string;
    expect(cwd).toBeTruthy();
    expect(cwd).not.toBe(process.cwd());
    // Temp cwd is cleaned up after helm finishes
    expect(existsSync(cwd)).toBe(false);
  });

  test("allows https:// chart archive URLs on remote transport", async () => {
    process.env.ENABLE_UNSAFE_SSE_TRANSPORT = "true";
    const result = await upgradeHelmChart({
      name: "my-release",
      chart: "https://example.com/charts/mychart-1.0.0.tgz",
      namespace: "default",
    });

    expect(JSON.parse(result.content[0].text).status).toBe("upgraded");
    const upgradeCall = mockedExecFileSync.mock.calls.find(
      (c: any) => c[0] === "helm" && c[1][0] === "upgrade"
    );
    expect(upgradeCall).toBeDefined();
    expect((upgradeCall![2] as any)?.cwd).toBeTruthy();
  });

  test("allows repo/chart paired with an https:// repo URL on remote transport", async () => {
    process.env.ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT = "true";
    const result = await installHelmChart({
      name: "my-release",
      chart: "bitnami/nginx",
      repo: "https://charts.bitnami.com/bitnami",
      namespace: "default",
      useTemplate: true,
    });

    expect(JSON.parse(result.content[0].text).status).toBe("installed");
    const templateCall = mockedExecFileSync.mock.calls.find(
      (c: any) => c[0] === "helm" && c[1][0] === "template"
    );
    expect(templateCall).toBeDefined();
    const cwd = (templateCall![2] as any)?.cwd as string;
    expect(cwd).toBeTruthy();
    expect(existsSync(cwd)).toBe(false);
  });

  test("allows local chart paths under stdio without overriding cwd", async () => {
    const result = await installHelmChart({
      name: "my-release",
      chart: "./charts/local-chart",
      namespace: "default",
    });

    expect(JSON.parse(result.content[0].text).status).toBe("installed");
    const installCall = mockedExecFileSync.mock.calls.find(
      (c: any) => c[0] === "helm" && c[1][0] === "install"
    );
    expect((installCall![2] as any)?.cwd).toBeUndefined();
  });
});
