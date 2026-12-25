import { expect, test, describe, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "fs";
import os from "os";
import path from "path";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Stands in for `kubectl port-forward`: records its pid, prints the line
// port_forward waits for and then runs until it is killed.
const FAKE_KUBECTL = `#!/bin/sh
echo $$ > "$FAKE_KUBECTL_PID_FILE"
echo "Forwarding from 127.0.0.1:18080 -> 80"
exec sleep 300
`;

function readPid(file: string): number {
  const pid = Number(fs.readFileSync(file, "utf8").trim());
  expect(Number.isInteger(pid) && pid > 1).toBe(true);
  return pid;
}

describe("port_forward when the server exits", () => {
  let dir: string;
  let pidFile: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-kubectl-"));
    pidFile = path.join(dir, "pid");
    fs.writeFileSync(path.join(dir, "kubectl"), FAKE_KUBECTL, { mode: 0o755 });
  });

  afterAll(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 1 && isRunning(pid)) {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // no pid file: the fake kubectl never ran
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("stops the kubectl port-forward it started", async () => {
    // stdio, with every tool available
    const env = { ...process.env } as Record<string, string>;
    for (const name of [
      "ENABLE_UNSAFE_SSE_TRANSPORT",
      "ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT",
      "ALLOWED_TOOLS",
      "ALLOW_ONLY_READONLY_TOOLS",
      "ALLOW_ONLY_NON_DESTRUCTIVE_TOOLS",
    ]) {
      delete env[name];
    }
    env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
    env.FAKE_KUBECTL_PID_FILE = pidFile;

    const transport = new StdioClientTransport({
      command: "bun",
      args: ["src/index.ts"],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    let pid: number;
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: "port_forward",
        arguments: {
          resourceType: "pod",
          resourceName: "web",
          localPort: 18080,
          targetPort: 80,
        },
      });
      expect(result.isError).toBeFalsy();
      pid = readPid(pidFile);
      expect(isRunning(pid)).toBe(true);
    } finally {
      // The SDK's shutdown: end stdin, then SIGTERM if the server is still up.
      await client.close();
    }

    const deadline = Date.now() + 5000;
    while (isRunning(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(isRunning(pid)).toBe(false);
  });
});
