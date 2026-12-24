import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import yaml from "js-yaml";

/**
 * The tool switches (allowOnlyReadonly, allowOnlyNonDestructive) only hide
 * tools inside the server. These tests check that the chart's ClusterRole
 * follows them, so the ServiceAccount token cannot do more than the tools.
 */

type Rule = { apiGroups?: string[]; resources?: string[]; verbs: string[] };

function hasHelm(): boolean {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function rules(...sets: string[]): Rule[] {
  const args = ["template", "t", "helm-chart", "-s", "templates/rbac.yaml"];
  for (const s of sets) args.push("--set", s);
  const out = execFileSync("helm", args, { encoding: "utf8" });
  const role = yaml
    .loadAll(out)
    .find((d: any) => d?.kind === "ClusterRole") as { rules?: Rule[] };
  return role.rules ?? [];
}

function grants(rs: Rule[], verb: string, resource: string): boolean {
  return rs.some(
    (r) =>
      (r.verbs.includes(verb) || r.verbs.includes("*")) &&
      (r.resources ?? []).some((x) => x === resource || x === "*")
  );
}

describe.skipIf(!hasHelm())("helm chart RBAC follows the tool mode", () => {
  test("default rules are unchanged", () => {
    const rs = rules();
    expect(grants(rs, "delete", "persistentvolumeclaims")).toBe(true);
    expect(grants(rs, "create", "pods/exec")).toBe(true);
  });

  test("allowOnlyReadonly keeps only read verbs", () => {
    const rs = rules("security.allowOnlyReadonly=true");
    for (const r of rs) {
      expect(r.verbs.every((v) => ["get", "list", "watch"].includes(v))).toBe(true);
    }
    for (const sub of ["pods/exec", "pods/attach", "pods/portforward"]) {
      expect(grants(rs, "get", sub)).toBe(false);
    }
    expect(grants(rs, "get", "pods")).toBe(true);
    expect(grants(rs, "get", "pods/log")).toBe(true);
  });

  test("allowOnlyNonDestructive drops delete and exec", () => {
    const rs = rules("security.allowOnlyNonDestructive=true");
    for (const r of rs) {
      expect(r.verbs).not.toContain("delete");
      expect(r.verbs).not.toContain("deletecollection");
    }
    expect(grants(rs, "create", "pods/exec")).toBe(false);
    expect(grants(rs, "patch", "deployments")).toBe(true);
  });

  test("a wildcard verb is narrowed, not dropped", () => {
    const legacy = ["rbac.useLegacyRules=true"];
    const ro = rules(...legacy, "security.allowOnlyReadonly=true");
    expect(ro).toEqual([{ apiGroups: ["*"], resources: ["*"], verbs: ["get", "list", "watch"] }]);
    const nd = rules(...legacy, "security.allowOnlyNonDestructive=true");
    expect(nd[0].verbs).not.toContain("*");
    expect(nd[0].verbs).not.toContain("delete");
  });
});
