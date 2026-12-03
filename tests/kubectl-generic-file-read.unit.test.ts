import { expect, test, describe, beforeEach, afterEach } from "vitest";
import { assertNoRemoteFileReads } from "../src/security/kubectl-flags.js";
import { kubectlGeneric } from "../src/tools/kubectl-generic.js";

// kubectl_generic hands the caller a free-form kubectl argv, so the
// per-parameter path guards the structured tools use (`filename`, `fromFile`,
// `patchFile`, `valuesFile`) have nothing to attach to here: a server-side
// path arrives as a raw "--from-file=<key>=<path>" token instead. On remote
// transports those paths resolve on the MCP server host rather than the
// caller's machine and are rejected; on stdio the files are the operator's own
// and the flags stay allowed.

const TRANSPORT_ENV = [
  "ENABLE_UNSAFE_SSE_TRANSPORT",
  "ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT",
] as const;

// The guard runs before any kubectl execution, so a stub manager is fine.
const manager = {} as any;

describe("assertNoRemoteFileReads", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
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

  describe("under stdio", () => {
    test("allows file-reading flags: the paths are the operator's own", () => {
      expect(() =>
        assertNoRemoteFileReads(["apply", "-f", "/home/me/app.yaml"])
      ).not.toThrow();
      expect(() =>
        assertNoRemoteFileReads([
          "create",
          "configmap",
          "cfg",
          "--from-file=/home/me/app.conf",
        ])
      ).not.toThrow();
    });
  });

  describe("under a remote transport", () => {
    beforeEach(() => {
      process.env.ENABLE_UNSAFE_STREAMABLE_HTTP_TRANSPORT = "true";
    });

    // Every spelling pflag accepts for the file-reading flags.
    const rejected: [string, string[]][] = [
      ["long joined", ["--from-file=leak=/etc/passwd"]],
      ["long split", ["--from-file", "leak=/etc/passwd"]],
      ["long underscore alias", ["--from_file=leak=/etc/passwd"]],
      ["--filename", ["--filename=/etc/passwd"]],
      ["--from-env-file", ["--from-env-file=/proc/self/environ"]],
      ["--kustomize", ["--kustomize=/etc"]],
      ["--patch-file", ["--patch-file=/etc/passwd"]],
      ["--cert", ["--cert=/etc/kubernetes/pki/apiserver.crt"]],
      ["--key", ["--key=/etc/kubernetes/pki/apiserver.key"]],
      ["--custom", ["--custom=/etc/passwd"]],
      ["--kuberc", ["--kuberc=/etc/passwd"]],
      ["short split", ["-f", "/etc/passwd"]],
      ["short attached", ["-f/etc/passwd"]],
      ["short clustered", ["-Rf/etc/passwd"]],
      ["short -k", ["-k/etc"]],
    ];

    for (const [label, argv] of rejected) {
      test(`rejects ${label}`, () => {
        expect(() => assertNoRemoteFileReads(["create", ...argv])).toThrow(
          /reads a file from the MCP server's own filesystem/
        );
      });
    }

    test("leaves benign argv alone", () => {
      expect(() =>
        assertNoRemoteFileReads([
          "get",
          "pods",
          "--namespace=default",
          "-o=json",
          "-l",
          "app=frontend",
          "--context",
          "prod",
        ])
      ).not.toThrow();
    });
  });
});

describe("kubectl_generic rejects server-side file reads on remote transports", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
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

  for (const envVar of TRANSPORT_ENV) {
    test(`rejects --from-file passed through args under ${envVar}`, async () => {
      process.env[envVar] = "true";
      await expect(
        kubectlGeneric(manager, {
          command: "create",
          resourceType: "configmap",
          name: "leak",
          args: ["--from-file=leak=/proc/self/environ", "--dry-run=client"],
          outputFormat: "yaml",
        })
      ).rejects.toThrow(/reads a file from the MCP server's own filesystem/);
    });

    test(`rejects --from-file passed through the flags object under ${envVar}`, async () => {
      process.env[envVar] = "true";
      await expect(
        kubectlGeneric(manager, {
          command: "create",
          resourceType: "configmap",
          name: "leak",
          flags: { "from-file": "leak=/etc/passwd", "dry-run": "client" },
        })
      ).rejects.toThrow(/reads a file from the MCP server's own filesystem/);
    });

    test(`rejects --cert / --key passed through args under ${envVar}`, async () => {
      process.env[envVar] = "true";
      await expect(
        kubectlGeneric(manager, {
          command: "create",
          subCommand: "secret",
          resourceType: "tls",
          name: "my-tls",
          args: [
            "--cert=/etc/ssl/cert.pem",
            "--key=/etc/ssl/key.pem",
            "--dry-run=client",
          ],
          outputFormat: "yaml",
        })
      ).rejects.toThrow(/reads a file from the MCP server's own filesystem/);
    });

    test(`rejects --cert / --key passed through flags object under ${envVar}`, async () => {
      process.env[envVar] = "true";
      await expect(
        kubectlGeneric(manager, {
          command: "create",
          subCommand: "secret",
          resourceType: "tls",
          name: "my-tls",
          flags: {
            cert: "/etc/ssl/cert.pem",
            key: "/etc/ssl/key.pem",
            "dry-run": "client",
          },
        })
      ).rejects.toThrow(/reads a file from the MCP server's own filesystem/);
    });

    test(`rejects --custom passed through args under ${envVar}`, async () => {
      process.env[envVar] = "true";
      await expect(
        kubectlGeneric(manager, {
          command: "debug",
          name: "my-pod",
          args: ["--custom=/etc/passwd"],
        })
      ).rejects.toThrow(/reads a file from the MCP server's own filesystem/);
    });
  }
});
