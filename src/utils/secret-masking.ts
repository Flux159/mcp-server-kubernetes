import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import * as yaml from "js-yaml";

const MASK_VALUE = "***";
const LAST_APPLIED_ANNOTATION =
  "kubectl.kubernetes.io/last-applied-configuration";

// Output formats that either omit Secret data entirely ("wide", "name") or
// produce structured Kubernetes objects that maskSecretsData can parse and
// redact ("json", "yaml", "kyaml"). Formats outside this set (e.g. jsonpath,
// go-template, custom-columns) can emit arbitrary fields as unstructured text
// that cannot be reliably masked.
const SAFE_SECRET_OUTPUT_FORMATS = new Set<string>([
  "json",
  "yaml",
  "kyaml",
  "wide",
  "name",
]);

// Short flags that consume the remainder of a single-dash token as their value
// (matching kubectl's pflag rules), so a letter like "o" inside "-lapp=foo" or
// "-nfoo" is not mistaken for the -o / --output shorthand.
const SHORT_VALUE_FLAGS = new Set<string>([
  "c",
  "k",
  "l",
  "L",
  "n",
  "o",
  "s",
  "v",
]);

export function isSecretMaskingEnabled(): boolean {
  return process.env.MASK_SECRETS !== "false";
}

/**
 * Determine whether a resourceType string references Kubernetes Secrets in any
 * of the syntaxes kubectl accepts:
 *   - plain:            "secret", "secrets"
 *   - resource/name:    "secret/my-secret"
 *   - group-qualified:  "secrets.v1.", "secret.example.com/my-secret"
 *   - comma-separated:  "secret,configmap"
 */
export function resourceReferencesSecret(resourceType: string): boolean {
  if (typeof resourceType !== "string") return false;
  return resourceType
    .split(",")
    .map((part) => {
      const resource = part.trim().split("/")[0].split(".")[0];
      return resource.toLowerCase();
    })
    .some((resource) => resource === "secret" || resource === "secrets");
}

// Common kubectl flags that consume the next argv token as their value when
// written without "=". Skipping their values prevents a namespace or context
// literally named "secret" (e.g. `-n secret`) from being mistaken for a Secret
// resource operand.
const SPLIT_VALUE_FLAGS = new Set<string>([
  "-n",
  "--namespace",
  "--context",
  "-l",
  "--selector",
  "--field-selector",
  "-o",
  "--output",
  "--sort-by",
  "-L",
  "--label-columns",
  "-c",
  "--container",
  "--chunk-size",
  "--request-timeout",
  "-v",
  "--v",
]);

/**
 * Determine whether any non-flag operand in a kubectl argv (after the verb)
 * references Kubernetes Secrets.
 */
export function argvReferencesSecret(args: readonly string[]): boolean {
  let afterSeparator = false;
  for (let i = 1; i < args.length; i++) {
    const tok = args[i];
    if (typeof tok !== "string") continue;
    if (!afterSeparator && tok === "--") {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && tok.startsWith("-")) {
      if (!tok.includes("=") && SPLIT_VALUE_FLAGS.has(tok)) {
        i++;
      }
      continue;
    }
    if (resourceReferencesSecret(tok)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract the effective `-o` / `--output` format value from a kubectl argv.
 * Returns the last specified value (matching pflag's last-flag-wins behavior),
 * or undefined when no output flag is present.
 */
export function extractKubectlOutputFormat(
  args: readonly string[]
): string | undefined {
  let format: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (typeof tok !== "string") continue;
    if (tok === "--") break;
    if (!tok.startsWith("-")) continue;

    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = (eq === -1 ? tok.slice(2) : tok.slice(2, eq))
        .toLowerCase()
        .replace(/_/g, "-");
      if (name === "output") {
        if (eq !== -1) {
          format = tok.slice(eq + 1);
        } else if (i + 1 < args.length && typeof args[i + 1] === "string") {
          format = args[i + 1];
          i++;
        }
      }
      continue;
    }

    const body = tok.slice(1);
    for (let j = 0; j < body.length; j++) {
      const letter = body[j];
      if (letter === "o") {
        let rest = body.slice(j + 1);
        if (rest.startsWith("=")) rest = rest.slice(1);
        if (rest !== "") {
          format = rest;
        } else if (i + 1 < args.length && typeof args[i + 1] === "string") {
          format = args[i + 1];
          i++;
        }
        break;
      }
      if (body[j + 1] === "=" || SHORT_VALUE_FLAGS.has(letter)) {
        break;
      }
    }
  }

  return format;
}

/**
 * When MASK_SECRETS is enabled, refuse `kubectl get` invocations targeting
 * Secrets that request template or custom-column output formats whose raw
 * output cannot be structurally masked.
 */
export function assertMaskSafeSecretOutputFormat(
  args: readonly string[]
): void {
  if (!isSecretMaskingEnabled()) return;
  const verb = typeof args[0] === "string" ? args[0].toLowerCase() : "";
  if (verb !== "get" || !argvReferencesSecret(args)) return;

  const format = extractKubectlOutputFormat(args);
  if (!format) return;

  const formatName = format.split("=")[0].toLowerCase();
  if (!SAFE_SECRET_OUTPUT_FORMATS.has(formatName)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Refusing to run kubectl get on Secrets with output format "${format}" ` +
        `while MASK_SECRETS is enabled: custom and template output formats ` +
        `cannot be structurally masked. Use "json", "yaml", "wide", or ` +
        `"name", or set MASK_SECRETS=false.`
    );
  }
}

/**
 * Recursively masks all leaf values (non-object, non-array values) in an object structure.
 */
function maskAllLeafValues(obj: any): any {
  if (obj == null) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => maskAllLeafValues(item));
  }

  if (typeof obj === "object") {
    const result: any = {};
    for (const key in obj) {
      result[key] = maskAllLeafValues(obj[key]);
    }
    return result;
  }

  return MASK_VALUE;
}

/**
 * Mask Secret data inside the `kubectl.kubernetes.io/last-applied-configuration`
 * annotation. Parses the stored JSON manifest and masks `data` / `stringData`
 * (and any nested last-applied annotation). Fails closed to "***" if the value
 * is not valid JSON.
 */
function maskLastAppliedConfiguration(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return maskAllLeafValues(raw);
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify(maskSecretObject(parsed));
    }
    return MASK_VALUE;
  } catch {
    return MASK_VALUE;
  }
}

/**
 * Mask the sensitive fields of a single Secret object:
 *   - `data` and `stringData` leaf values
 *   - `metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"]`
 */
function maskSecretObject(secret: any): any {
  if (secret == null || typeof secret !== "object") {
    return secret;
  }

  const result: any = {};
  for (const key in secret) {
    if (
      (key === "data" || key === "stringData") &&
      typeof secret[key] === "object" &&
      secret[key] !== null
    ) {
      result[key] = maskAllLeafValues(secret[key]);
    } else if (
      key === "metadata" &&
      typeof secret[key] === "object" &&
      secret[key] !== null &&
      !Array.isArray(secret[key])
    ) {
      const metadata = { ...secret[key] };
      if (
        metadata.annotations &&
        typeof metadata.annotations === "object" &&
        !Array.isArray(metadata.annotations) &&
        Object.prototype.hasOwnProperty.call(
          metadata.annotations,
          LAST_APPLIED_ANNOTATION
        )
      ) {
        metadata.annotations = {
          ...metadata.annotations,
          [LAST_APPLIED_ANNOTATION]: maskLastAppliedConfiguration(
            metadata.annotations[LAST_APPLIED_ANNOTATION]
          ),
        };
      }
      result[key] = metadata;
    } else {
      result[key] = maskDataValues(secret[key]);
    }
  }
  return result;
}

/**
 * Recursively traverses a parsed kubectl response and masks Kubernetes Secrets
 * only. Masking is scoped by object kind rather than by the presence of a
 * "data" key, so Secret values are masked even inside mixed Lists while
 * non-Secret resources such as ConfigMaps keep their data.
 */
export function maskDataValues(obj: any): any {
  if (obj == null) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => maskDataValues(item));
  }

  if (typeof obj === "object") {
    const kind =
      typeof obj.kind === "string" ? obj.kind.toLowerCase() : undefined;

    if (kind === "secret") {
      return maskSecretObject(obj);
    }

    if (kind === "secretlist" && Array.isArray(obj.items)) {
      return {
        ...obj,
        items: obj.items.map((item: any) => maskSecretObject(item)),
      };
    }

    const result: any = {};
    for (const key in obj) {
      result[key] = maskDataValues(obj[key]);
    }
    return result;
  }

  return obj;
}

/**
 * Returns true if a parsed Kubernetes object (single object, List, or array)
 * contains at least one Secret or SecretList.
 */
function containsSecretObject(obj: any): boolean {
  if (obj == null || typeof obj !== "object") return false;
  if (Array.isArray(obj)) return obj.some(containsSecretObject);

  const kind =
    typeof obj.kind === "string" ? obj.kind.toLowerCase() : undefined;
  if (kind === "secret" || kind === "secretlist") return true;

  if (Array.isArray(obj.items)) {
    return obj.items.some(containsSecretObject);
  }
  return false;
}

/**
 * Masks sensitive data in Kubernetes secrets by parsing the raw output and
 * replacing Secret data, stringData, and last-applied-configuration values
 * with "***".
 */
export function maskSecretsData(output: string, format: string): string {
  try {
    const normalizedFormat = format.toLowerCase();
    if (normalizedFormat === "json") {
      const parsed = JSON.parse(output);
      const masked = maskDataValues(parsed);
      return JSON.stringify(masked, null, 2);
    } else if (normalizedFormat === "yaml" || normalizedFormat === "kyaml") {
      const docs = yaml.loadAll(output);
      if (docs.length <= 1) {
        const masked = maskDataValues(docs[0]);
        return yaml.dump(masked, {
          indent: 2,
          lineWidth: -1,
          noRefs: true,
        });
      }
      return docs
        .map((doc) =>
          yaml.dump(maskDataValues(doc), {
            indent: 2,
            lineWidth: -1,
            noRefs: true,
          })
        )
        .join("---\n");
    }
  } catch (error) {
    console.warn("Failed to parse secrets output for masking:", error);
  }

  return output;
}

/**
 * Mask the `kubectl.kubernetes.io/last-applied-configuration` annotation value
 * in `kubectl describe` output for Secrets, handling both single-line and
 * multi-line indented annotation values.
 */
export function maskDescribeSecretsOutput(output: string): string {
  if (!output.includes(LAST_APPLIED_ANNOTATION)) {
    return output;
  }

  const lines = output.split("\n");
  const out: string[] = [];
  const headerRe =
    /^(\s*(?:Annotations:\s+)?)kubectl\.kubernetes\.io\/last-applied-configuration:[ \t]*(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(headerRe);
    if (!match) {
      out.push(lines[i]);
      continue;
    }

    const prefix = match[1];
    const inlineValue = match[2];
    const keyIndent = prefix.length;
    const valueParts: string[] = [];
    if (inlineValue.length > 0) {
      valueParts.push(inlineValue);
    }

    // Collect any continuation lines that are indented further than the
    // annotation key itself.
    while (i + 1 < lines.length) {
      const nextLine = lines[i + 1];
      const leadingSpaces = nextLine.match(/^[ \t]*/)?.[0].length ?? 0;
      if (nextLine.trim().length > 0 && leadingSpaces > keyIndent) {
        valueParts.push(nextLine.trim());
        i++;
      } else {
        break;
      }
    }

    const rawValue = valueParts.join("\n").trim();
    const masked =
      rawValue.length > 0 ? String(maskLastAppliedConfiguration(rawValue)) : "";
    out.push(
      masked.length > 0
        ? `${prefix}${LAST_APPLIED_ANNOTATION}: ${masked}`
        : `${prefix}${LAST_APPLIED_ANNOTATION}:`
    );
  }

  return out.join("\n");
}

/**
 * Mask Secret data in the output of `kubectl_generic` when MASK_SECRETS is
 * enabled. Handles JSON/YAML responses containing Secret objects (regardless
 * of whether the Secret was referenced by name, `-f`, or a list) as well as
 * `kubectl describe` output on Secrets.
 */
export function maskKubectlGenericOutput(
  cmdArgs: readonly string[],
  output: string
): string {
  if (!isSecretMaskingEnabled() || !output) {
    return output;
  }

  const verb = cmdArgs[0]?.toLowerCase();
  const referencesSecret = argvReferencesSecret(cmdArgs);

  if (verb === "describe") {
    return referencesSecret ? maskDescribeSecretsOutput(output) : output;
  }

  const explicitFormat = extractKubectlOutputFormat(cmdArgs)
    ?.split("=")[0]
    .toLowerCase();

  if (explicitFormat === "json") {
    try {
      const parsed = JSON.parse(output);
      if (referencesSecret || containsSecretObject(parsed)) {
        return JSON.stringify(maskDataValues(parsed), null, 2);
      }
    } catch {
      // Leave unparseable output untouched.
    }
    return output;
  }

  if (explicitFormat === "yaml" || explicitFormat === "kyaml") {
    try {
      const docs = yaml.loadAll(output);
      if (referencesSecret || docs.some(containsSecretObject)) {
        return maskSecretsData(output, explicitFormat);
      }
    } catch {
      // Leave unparseable output untouched.
    }
    return output;
  }

  return output;
}
