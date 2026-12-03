import { expect, test, describe, vi, beforeEach, afterEach } from "vitest";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { execFileSync } from "child_process";
import * as yaml from "js-yaml";
import {
  maskSecretsData,
  maskDescribeSecretsOutput,
  extractKubectlOutputFormat,
  argvReferencesSecret,
  assertMaskSafeSecretOutputFormat,
  resourceReferencesSecret,
} from "../src/utils/secret-masking.js";
import { kubectlGet } from "../src/tools/kubectl-get.js";
import { kubectlDescribe } from "../src/tools/kubectl-describe.js";
import { kubectlGeneric } from "../src/tools/kubectl-generic.js";
import { KubernetesManager } from "../src/utils/kubernetes-manager.js";

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

const mockK8sManager = {} as KubernetesManager;

const LAST_APPLIED_KEY = "kubectl.kubernetes.io/last-applied-configuration";

function makeAppliedSecret() {
  const lastApplied = JSON.stringify({
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      annotations: {},
      name: "demo-secret",
      namespace: "default",
    },
    stringData: {
      password: "plaintext-password-value",
    },
    data: {
      token: "c2VjcmV0LXRva2Vu",
    },
    type: "Opaque",
  });

  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: "demo-secret",
      namespace: "default",
      annotations: {
        "example.com/keep": "visible",
        [LAST_APPLIED_KEY]: lastApplied,
      },
    },
    type: "Opaque",
    data: {
      password: "cGxhaW50ZXh0LXBhc3N3b3JkLXZhbHVl",
      token: "c2VjcmV0LXRva2Vu",
    },
  };
}

describe("secret masking helpers", () => {
  test("masks data, stringData, and last-applied-configuration in JSON", () => {
    const raw = JSON.stringify(makeAppliedSecret());
    const masked = JSON.parse(maskSecretsData(raw, "json"));

    expect(masked.data.password).toBe("***");
    expect(masked.data.token).toBe("***");
    expect(masked.metadata.annotations["example.com/keep"]).toBe("visible");

    const parsedAnnotation = JSON.parse(
      masked.metadata.annotations[LAST_APPLIED_KEY]
    );
    expect(parsedAnnotation.stringData.password).toBe("***");
    expect(parsedAnnotation.data.token).toBe("***");
    expect(parsedAnnotation.metadata.name).toBe("demo-secret");
    expect(JSON.stringify(masked)).not.toContain("plaintext-password-value");
    expect(JSON.stringify(masked)).not.toContain("c2VjcmV0LXRva2Vu");
  });

  test("masks last-applied-configuration in YAML and SecretList", () => {
    const secretList = {
      apiVersion: "v1",
      kind: "SecretList",
      items: [makeAppliedSecret()],
    };
    const rawYaml = yaml.dump(secretList);
    const maskedYaml = maskSecretsData(rawYaml, "yaml");

    expect(maskedYaml).not.toContain("plaintext-password-value");
    expect(maskedYaml).not.toContain("c2VjcmV0LXRva2Vu");
    const parsed = yaml.load(maskedYaml) as any;
    expect(parsed.items[0].data.password).toBe("***");
    const ann = JSON.parse(
      parsed.items[0].metadata.annotations[LAST_APPLIED_KEY]
    );
    expect(ann.stringData.password).toBe("***");
    expect(ann.data.token).toBe("***");
  });

  test("fails closed when last-applied-configuration is not valid JSON", () => {
    const secret = makeAppliedSecret();
    secret.metadata.annotations[LAST_APPLIED_KEY] =
      '{"stringData":{"password":"truncated-secret"';
    const masked = JSON.parse(maskSecretsData(JSON.stringify(secret), "json"));

    expect(masked.metadata.annotations[LAST_APPLIED_KEY]).toBe("***");
    expect(JSON.stringify(masked)).not.toContain("truncated-secret");
  });

  test("masks Secrets in a mixed List without touching ConfigMaps", () => {
    const mixedList = {
      apiVersion: "v1",
      kind: "List",
      items: [
        makeAppliedSecret(),
        {
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: {
            name: "demo-cm",
            annotations: {
              [LAST_APPLIED_KEY]: JSON.stringify({
                apiVersion: "v1",
                kind: "ConfigMap",
                data: { key: "public-value" },
              }),
            },
          },
          data: { key: "public-value" },
        },
      ],
    };

    const masked = JSON.parse(
      maskSecretsData(JSON.stringify(mixedList), "json")
    );
    expect(masked.items[0].data.password).toBe("***");
    expect(masked.items[0].metadata.annotations[LAST_APPLIED_KEY]).not.toContain(
      "plaintext-password-value"
    );
    expect(masked.items[1].data.key).toBe("public-value");
    expect(masked.items[1].metadata.annotations[LAST_APPLIED_KEY]).toContain(
      "public-value"
    );
  });

  test("maskDescribeSecretsOutput masks single-line and multi-line annotations", () => {
    const singleLine = [
      "Name:         demo-secret",
      "Namespace:    default",
      "Labels:       <none>",
      `Annotations:  ${LAST_APPLIED_KEY}: {"apiVersion":"v1","kind":"Secret","stringData":{"password":"top-secret-1"}}`,
      "              example.com/keep: visible",
      "Type:         Opaque",
      "Data",
      "====",
      "password:  12 bytes",
    ].join("\n");

    const maskedSingle = maskDescribeSecretsOutput(singleLine);
    expect(maskedSingle).not.toContain("top-secret-1");
    expect(maskedSingle).toContain('"password":"***"');
    expect(maskedSingle).toContain("example.com/keep: visible");

    const multiLine = [
      "Name:         demo-secret",
      `Annotations:  ${LAST_APPLIED_KEY}:`,
      '                {"apiVersion":"v1","kind":"Secret",',
      '                 "stringData":{"password":"top-secret-2"}}',
      "Type:         Opaque",
    ].join("\n");

    const maskedMulti = maskDescribeSecretsOutput(multiLine);
    expect(maskedMulti).not.toContain("top-secret-2");
    expect(maskedMulti).toContain('"password":"***"');
    expect(maskedMulti).toContain("Type:         Opaque");
  });

  test("extractKubectlOutputFormat parses short, long, and clustered flags", () => {
    expect(extractKubectlOutputFormat(["get", "secrets", "-o", "json"])).toBe(
      "json"
    );
    expect(extractKubectlOutputFormat(["get", "secrets", "-o=yaml"])).toBe(
      "yaml"
    );
    expect(extractKubectlOutputFormat(["get", "secrets", "-oyaml"])).toBe(
      "yaml"
    );
    expect(extractKubectlOutputFormat(["get", "secrets", "-Aojson"])).toBe(
      "json"
    );
    expect(
      extractKubectlOutputFormat(["get", "secrets", "--output=jsonpath={.data}"])
    ).toBe("jsonpath={.data}");
    // -l consumes the rest of the token, so "o" inside the selector is not -o
    expect(
      extractKubectlOutputFormat(["get", "secrets", "-lapp=foo"])
    ).toBeUndefined();
  });

  test("argvReferencesSecret detects Secret operands without flagging namespace values", () => {
    expect(argvReferencesSecret(["get", "secret", "demo"])).toBe(true);
    expect(argvReferencesSecret(["get", "secrets"])).toBe(true);
    expect(argvReferencesSecret(["get", "secret/demo"])).toBe(true);
    expect(argvReferencesSecret(["get", "configmap,secret.v1."])).toBe(true);
    expect(argvReferencesSecret(["get", "pods", "-n", "secret"])).toBe(false);
    expect(
      argvReferencesSecret(["get", "pods", "--context", "secret"])
    ).toBe(false);
    expect(resourceReferencesSecret("secrets.v1./my-secret")).toBe(true);
  });
});

describe("tool-level secret masking", () => {
  const mockedExecFileSync = vi.mocked(execFileSync);
  const savedMaskSecrets = process.env.MASK_SECRETS;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.MASK_SECRETS;
  });

  afterEach(() => {
    if (savedMaskSecrets === undefined) {
      delete process.env.MASK_SECRETS;
    } else {
      process.env.MASK_SECRETS = savedMaskSecrets;
    }
  });

  test("kubectl_get masks last-applied-configuration in JSON and YAML", async () => {
    const secret = makeAppliedSecret();
    mockedExecFileSync.mockReturnValue(JSON.stringify(secret) as any);

    const jsonRes = await kubectlGet(mockK8sManager, {
      resourceType: "secrets",
      name: "demo-secret",
      output: "json",
    });
    expect(jsonRes.content[0].text).not.toContain("plaintext-password-value");
    expect(jsonRes.content[0].text).not.toContain("c2VjcmV0LXRva2Vu");

    mockedExecFileSync.mockReturnValue(yaml.dump(secret) as any);
    const yamlRes = await kubectlGet(mockK8sManager, {
      resourceType: "secrets",
      name: "demo-secret",
      output: "yaml",
    });
    expect(yamlRes.content[0].text).not.toContain("plaintext-password-value");
    expect(yamlRes.content[0].text).not.toContain("c2VjcmV0LXRva2Vu");
  });

  test("kubectl_describe masks last-applied-configuration for Secrets", async () => {
    const describeOut = [
      "Name:         demo-secret",
      `Annotations:  ${LAST_APPLIED_KEY}: {"apiVersion":"v1","kind":"Secret","stringData":{"password":"describe-secret"}}`,
      "Type:         Opaque",
    ].join("\n");
    mockedExecFileSync.mockReturnValue(describeOut as any);

    const res = await kubectlDescribe(mockK8sManager, {
      resourceType: "secret",
      name: "demo-secret",
    });
    expect(res.content[0].text).not.toContain("describe-secret");
    expect(res.content[0].text).toContain('"password":"***"');

    // Respects MASK_SECRETS=false
    process.env.MASK_SECRETS = "false";
    const unmasked = await kubectlDescribe(mockK8sManager, {
      resourceType: "secret",
      name: "demo-secret",
    });
    expect(unmasked.content[0].text).toContain("describe-secret");
  });

  test("kubectl_generic masks Secrets in JSON and YAML output", async () => {
    const secret = makeAppliedSecret();
    mockedExecFileSync.mockReturnValue(JSON.stringify(secret) as any);

    const jsonRes = await kubectlGeneric(mockK8sManager, {
      command: "get",
      resourceType: "secret",
      name: "demo-secret",
      outputFormat: "json",
    });
    const parsed = JSON.parse(jsonRes.content[0].text);
    expect(parsed.data.password).toBe("***");
    expect(parsed.data.token).toBe("***");
    expect(jsonRes.content[0].text).not.toContain("plaintext-password-value");
    expect(jsonRes.content[0].text).not.toContain("c2VjcmV0LXRva2Vu");

    mockedExecFileSync.mockReturnValue(yaml.dump(secret) as any);
    const yamlRes = await kubectlGeneric(mockK8sManager, {
      command: "get",
      args: ["secret/demo-secret", "-o", "yaml"],
    });
    expect(yamlRes.content[0].text).not.toContain("plaintext-password-value");
    expect(yamlRes.content[0].text).not.toContain("c2VjcmV0LXRva2Vu");
  });

  test("kubectl_generic masks Secret JSON returned via -f without 'secret' in argv", async () => {
    mockedExecFileSync.mockReturnValue(
      JSON.stringify(makeAppliedSecret()) as any
    );

    const res = await kubectlGeneric(mockK8sManager, {
      command: "get",
      args: ["-f", "manifest.yaml", "-o", "json"],
    });
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.data.password).toBe("***");
    expect(res.content[0].text).not.toContain("plaintext-password-value");
  });

  test("kubectl_generic masks kubectl describe secret output", async () => {
    const describeOut = [
      "Name:         demo-secret",
      `Annotations:  ${LAST_APPLIED_KEY}: {"apiVersion":"v1","kind":"Secret","data":{"pw":"c2VjcmV0"}}`,
      "Type:         Opaque",
    ].join("\n");
    mockedExecFileSync.mockReturnValue(describeOut as any);

    const res = await kubectlGeneric(mockK8sManager, {
      command: "describe",
      resourceType: "secret",
      name: "demo-secret",
    });
    expect(res.content[0].text).not.toContain("c2VjcmV0");
    expect(res.content[0].text).toContain('"pw":"***"');
  });

  test("kubectl_generic leaves non-Secret ConfigMap output untouched", async () => {
    const cm = JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "app-config" },
      data: { key: "plain-config-value" },
    });
    mockedExecFileSync.mockReturnValue(cm as any);

    const res = await kubectlGeneric(mockK8sManager, {
      command: "get",
      resourceType: "configmap",
      name: "app-config",
      outputFormat: "json",
    });
    expect(res.content[0].text).toBe(cm);
  });

  test("kubectl_generic respects MASK_SECRETS=false", async () => {
    process.env.MASK_SECRETS = "false";
    const raw = JSON.stringify(makeAppliedSecret());
    mockedExecFileSync.mockReturnValue(raw as any);

    const res = await kubectlGeneric(mockK8sManager, {
      command: "get",
      resourceType: "secret",
      name: "demo-secret",
      outputFormat: "json",
    });
    expect(res.content[0].text).toContain("plaintext-password-value");
    expect(res.content[0].text).toContain("c2VjcmV0LXRva2Vu");
  });

  test("kubectl_generic refuses custom/template output formats on Secrets while MASK_SECRETS is enabled", async () => {
    for (const args of [
      ["secret", "demo", "-o", "jsonpath={.data.password}"],
      ["secrets", "-o=go-template={{.data}}"],
      ["secret/demo", "--output=custom-columns=PW:.data.password"],
    ]) {
      await expect(
        kubectlGeneric(mockK8sManager, {
          command: "get",
          args,
        })
      ).rejects.toThrow(McpError);
    }
    expect(mockedExecFileSync).not.toHaveBeenCalled();

    try {
      assertMaskSafeSecretOutputFormat([
        "get",
        "secret",
        "demo",
        "-o",
        "jsonpath={.data.password}",
      ]);
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(McpError);
      expect((e as McpError).code).toBe(ErrorCode.InvalidParams);
    }

    // Allowed on non-Secret resources (including a namespace named "secret")
    expect(() =>
      assertMaskSafeSecretOutputFormat([
        "get",
        "pods",
        "-n",
        "secret",
        "-o",
        "jsonpath={.items[*].metadata.name}",
      ])
    ).not.toThrow();

    // Allowed when MASK_SECRETS=false
    process.env.MASK_SECRETS = "false";
    expect(() =>
      assertMaskSafeSecretOutputFormat([
        "get",
        "secret",
        "demo",
        "-o",
        "jsonpath={.data.password}",
      ])
    ).not.toThrow();
  });
});
