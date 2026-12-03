import { describe, expect, it } from "vitest";
import { buildGraph, evaluateAccess, GraphError, normalizeSnapshot, toSnapshot, validateSnapshot } from "../src/index.js";
import type { GraphSnapshot, Permission, PolicyStatement } from "../src/index.js";
import { reorder, sampleOrg } from "./fixtures/sample-org.js";

/** Policy statements layered on the sample organisation. All made up. */
const policies: PolicyStatement[] = [
  // Offboarding: one contractor keeps reading the web repo but may no longer push.
  { id: "deny-offboarding-web-write", effect: "deny", subject: "u-contractor-03", resource: "repo-web", permission: "write" },
  // Nobody below the security team may administer infra, even through nested groups.
  { id: "deny-staff-infra-admin", effect: "deny", subject: "g-all-staff", resource: "repo-infra", permission: "admin" },
  // Contractors may only write docs inside a change window, which the evaluator cannot check.
  {
    id: "deny-contractors-docs-outside-window",
    effect: "deny",
    subject: "g-contractors",
    resource: "repo-docs",
    permission: "write",
    condition: { type: "time_window", start: "09:00", end: "17:00" },
  },
  // CI may push to the API repo only from the build network.
  {
    id: "allow-ci-api-write-from-build-net",
    effect: "allow",
    subject: "svc-ci",
    resource: "repo-api",
    permission: "write",
    condition: { type: "ip_range", cidr: "10.20.0.0/16" },
  },
  // Auditors read the ledger without holding a grant in the source system.
  { id: "allow-security-ledger-read", effect: "allow", subject: "g-security", resource: "repo-ledger", permission: "read" },
  // A conditional deny on something nobody is allowed anyway.
  {
    id: "deny-staff-ledger-admin-on-weekends",
    effect: "deny",
    subject: "g-all-staff",
    resource: "repo-ledger",
    permission: "admin",
    condition: { type: "day_of_week", days: ["sat", "sun"] },
  },
];

const policyOrg: GraphSnapshot = { ...sampleOrg, policies };

describe("evaluateAccess golden cases", () => {
  const graph = buildGraph(policyOrg);

  it("ALLOW: a contractor's inherited write grant", () => {
    const result = evaluateAccess(graph, "u-contractor-02", "repo-web", "write");
    expect(result).toMatchObject({ decision: "ALLOW", reason: "ALLOWED", decidedBy: [], statements: [] });
    expect(result.grants.outcome).toBe("GRANTED");
    expect(result.explanation).toBe(
      '"u-contractor-02" has write on "repo-web" through a grant to "g-contractors" (u-contractor-02 → g-contractors).',
    );
  });

  it("DENY: an explicit deny overrides the inherited grant", () => {
    const result = evaluateAccess(graph, "u-contractor-03", "repo-web", "write");
    expect(result).toMatchObject({ decision: "DENY", reason: "EXPLICIT_DENY", decidedBy: ["deny-offboarding-web-write"] });
    expect(result.grants.outcome).toBe("GRANTED");
    expect(result.explanation).toBe(
      'Policy "deny-offboarding-web-write" denies write on "repo-web" to "u-contractor-03"; deny overrides every allow.',
    );
  });

  it("a deny on write leaves read alone", () => {
    const result = evaluateAccess(graph, "u-contractor-03", "repo-web", "read");
    expect(result).toMatchObject({ decision: "ALLOW", statements: [] });
  });

  it("DENY: a deny on a group reaches members through nested groups and covers stronger levels only", () => {
    const admin = evaluateAccess(graph, "u-security-01", "repo-infra", "admin");
    expect(admin).toMatchObject({ decision: "DENY", reason: "EXPLICIT_DENY", decidedBy: ["deny-staff-infra-admin"] });
    expect(admin.statements).toEqual([
      {
        id: "deny-staff-infra-admin",
        effect: "deny",
        subject: "g-all-staff",
        permission: "admin",
        conditional: false,
        via: ["u-security-01", "g-security", "g-all-staff"],
      },
    ]);
    expect(evaluateAccess(graph, "u-security-01", "repo-infra", "write").decision).toBe("ALLOW");
  });

  it("DENY: nothing gives the permission, so the default applies", () => {
    const result = evaluateAccess(graph, "u-contractor-02", "repo-ledger", "read");
    expect(result).toMatchObject({ decision: "DENY", reason: "NO_MATCHING_ALLOW", decidedBy: [], statements: [] });
    expect(result.explanation).toBe('No grant or allow statement gives "u-contractor-02" read on "repo-ledger", so access is denied by default.');
  });

  it("UNKNOWN: a conditional deny could take away a direct grant", () => {
    const result = evaluateAccess(graph, "u-contractor-01", "repo-docs", "write");
    expect(result).toMatchObject({
      decision: "UNKNOWN",
      reason: "CONDITIONAL_DENY",
      decidedBy: ["deny-contractors-docs-outside-window"],
    });
    expect(result.statements[0]).toMatchObject({ conditional: true, conditionType: "time_window" });
    expect(result.grants).toMatchObject({ outcome: "GRANTED", effective: "write" });
    expect(result.explanation).toContain('only when its "time_window" condition holds');
  });

  it("UNKNOWN: only a conditional allow could give the permission", () => {
    const result = evaluateAccess(graph, "svc-ci", "repo-api", "write");
    expect(result).toMatchObject({
      decision: "UNKNOWN",
      reason: "CONDITIONAL_ALLOW",
      decidedBy: ["allow-ci-api-write-from-build-net"],
    });
    expect(result.grants).toMatchObject({ outcome: "NOT_GRANTED", effective: "read" });
    // Reading is already granted, so the condition does not matter.
    expect(evaluateAccess(graph, "svc-ci", "repo-api", "read")).toMatchObject({ decision: "ALLOW", reason: "ALLOWED" });
  });

  it("ALLOW: an unconditional allow statement without any grant", () => {
    const result = evaluateAccess(graph, "u-security-02", "repo-ledger", "read");
    expect(result).toMatchObject({ decision: "ALLOW", reason: "ALLOWED", decidedBy: ["allow-security-ledger-read"] });
    expect(result.grants.outcome).toBe("NOT_GRANTED");
    expect(result.explanation).toBe(
      'Policy "allow-security-ledger-read" allows read on "repo-ledger" to "g-security" (u-security-02 → g-security).',
    );
    // An allow for read does not reach write.
    expect(evaluateAccess(graph, "u-security-02", "repo-ledger", "write").reason).toBe("NO_MATCHING_ALLOW");
  });

  it("DENY, not UNKNOWN, when a conditional deny could not change the answer", () => {
    const result = evaluateAccess(graph, "u-support-01", "repo-ledger", "admin");
    expect(result).toMatchObject({ decision: "DENY", reason: "NO_MATCHING_ALLOW" });
    expect(result.statements.map((s) => s.id)).toEqual(["deny-staff-ledger-admin-on-weekends"]);
  });

  it("gives the same decision whatever order the snapshot arrays were in", () => {
    const shuffled: GraphSnapshot = {
      principals: reorder(sampleOrg.principals, 3),
      groups: reorder(sampleOrg.groups, 5),
      memberships: reorder(sampleOrg.memberships, 7),
      resources: reorder(sampleOrg.resources, 11),
      grants: reorder(sampleOrg.grants ?? [], 13),
      policies: reorder(policies, 4),
    };
    const other = buildGraph(shuffled);
    for (const [subject, resource, permission] of [
      ["u-security-01", "repo-infra", "admin"],
      ["u-contractor-01", "repo-docs", "write"],
      ["u-security-02", "repo-ledger", "read"],
    ] as const) {
      expect(evaluateAccess(other, subject, resource, permission)).toEqual(evaluateAccess(graph, subject, resource, permission));
    }
  });

  it("throws for unknown ids and permissions", () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return err instanceof GraphError ? err.code : "other";
      }
      return undefined;
    };
    expect(code(() => evaluateAccess(graph, "u-nobody", "repo-web", "read"))).toBe("UNKNOWN_SUBJECT");
    expect(code(() => evaluateAccess(graph, "u-ceo", "g-security", "read"))).toBe("UNKNOWN_RESOURCE");
    expect(code(() => evaluateAccess(graph, "u-ceo", "repo-web", "owner" as Permission))).toBe("INVALID_PERMISSION");
  });
});

describe("policy statements in snapshots", () => {
  const broken: GraphSnapshot = {
    ...sampleOrg,
    policies: [
      policies[0]!,
      { ...policies[1]!, id: "deny-offboarding-web-write" },
      { id: "p-effect", effect: "maybe" as "allow", subject: "u-ceo", resource: "repo-web", permission: "read" },
      { id: "p-refs", effect: "allow", subject: "repo-web", resource: "g-security", permission: "owner" as Permission },
      { id: "p-condition", effect: "deny", subject: "u-ceo", resource: "repo-web", permission: "read", condition: {} as never },
    ],
  };

  it("validateSnapshot lists every policy problem with its path", () => {
    const report = validateSnapshot(broken);
    expect(report.valid).toBe(false);
    expect(report.issues.map((i) => [i.code, i.path])).toEqual([
      ["DUPLICATE_POLICY_ID", "policies[1].id"],
      ["INVALID_EFFECT", "policies[2].effect"],
      ["UNKNOWN_SUBJECT", "policies[3].subject"],
      ["UNKNOWN_RESOURCE", "policies[3].resource"],
      ["INVALID_PERMISSION", "policies[3].permission"],
      ["INVALID_CONDITION", "policies[4].condition"],
    ]);
  });

  it("buildGraph rejects the first problem with the same code", () => {
    expect(() => buildGraph(broken)).toThrowError(expect.objectContaining({ code: "DUPLICATE_POLICY_ID" }));
    expect(validateSnapshot(policyOrg).valid).toBe(true);
  });

  it("normalization keeps policies sorted by id and round-trips them", () => {
    const normalized = normalizeSnapshot({ ...policyOrg, policies: reorder(policies, 5) });
    expect(normalized.policies?.map((p) => p.id)).toEqual([...policies.map((p) => p.id)].sort());
    expect(normalizeSnapshot(toSnapshot(normalized))).toEqual(normalized);
    expect(normalized.policies?.find((p) => p.id === "allow-ci-api-write-from-build-net")?.condition).toEqual({
      type: "ip_range",
      cidr: "10.20.0.0/16",
    });
  });

  it("grant-only snapshots normalize exactly as before", () => {
    expect(normalizeSnapshot(sampleOrg)).not.toHaveProperty("policies");
    expect(toSnapshot(normalizeSnapshot(sampleOrg))).not.toHaveProperty("policies");
  });
});
