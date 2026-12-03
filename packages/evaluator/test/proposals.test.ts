import { describe, expect, it } from "vitest";
import { applyChanges, buildGraph, ProposalError, simulateChange } from "../src/index.js";
import type { ChangeOperation, GraphSnapshot, ImpactRecord } from "../src/index.js";
import { sampleOrg } from "./fixtures/sample-org.js";

const brief = (records: readonly ImpactRecord[]) =>
  records.map((r) => `${r.change} ${r.subject} ${r.permission} ${r.resource}`);

const contractors = ["u-contractor-01", "u-contractor-02", "u-contractor-03", "u-contractor-04", "u-contractor-05"];

function proposalError(fn: () => unknown): ProposalError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProposalError) return error;
    throw error;
  }
  throw new Error("expected a ProposalError");
}

describe("simulateChange", () => {
  it("separates access lost from access kept through an alternate grant when a membership is removed", () => {
    const report = simulateChange(sampleOrg, [{ op: "remove_membership", member: "u-contractor-01", group: "g-contractors" }]);

    expect(brief(report.records)).toEqual([
      "LOST u-contractor-01 read repo-api",
      // Write on docs came from the direct grant only, so it is not listed; read now rests on it alone.
      "RETAINED u-contractor-01 read repo-docs",
      "LOST u-contractor-01 read repo-handbook",
      "LOST u-contractor-01 read repo-web",
      "LOST u-contractor-01 write repo-web",
    ]);
    expect(report.summary).toEqual({ LOST: 4, GAINED: 0, RETAINED: 1, NOW_UNKNOWN: 0, NO_LONGER_UNKNOWN: 0, affectedPrincipals: 1 });
    expect(report.scope).toEqual({ principals: 1, resources: 4, decisions: 12 });
    expect(report).toMatchObject({ totalRecords: 5, truncated: false });

    const retained = report.records.find((r) => r.change === "RETAINED")!;
    expect(retained.before).toMatchObject({ decision: "ALLOW", reason: "ALLOWED" });
    expect(retained.after.explanation).toBe('"u-contractor-01" has write on "repo-docs" through a grant to "u-contractor-01".');
    const lost = report.records.find((r) => r.resource === "repo-web" && r.permission === "write")!;
    expect(lost.before.explanation).toContain("g-contractors");
    expect(lost.after).toMatchObject({ decision: "DENY", reason: "NO_MATCHING_ALLOW" });
  });

  it("reports every member of a group when its grant is removed", () => {
    const report = simulateChange(sampleOrg, [
      { op: "remove_grant", subject: "g-contractors", resource: "repo-web", permission: "write" },
    ]);
    expect(report.scope).toEqual({ principals: 5, resources: 1, decisions: 15 });
    expect(brief(report.records)).toEqual(
      contractors.flatMap((c) => [`RETAINED ${c} read repo-web`, `LOST ${c} write repo-web`]),
    );
    expect(report.summary).toMatchObject({ LOST: 5, RETAINED: 5, affectedPrincipals: 5 });
  });

  it("reports access gained by a new membership", () => {
    const report = simulateChange(sampleOrg, [{ op: "add_membership", member: "u-support-01", group: "g-finance" }]);
    expect(brief(report.records)).toEqual(["GAINED u-support-01 read repo-ledger", "GAINED u-support-01 write repo-ledger"]);
  });

  it("applies deny statements with their precedence", () => {
    const deny = simulateChange(sampleOrg, [
      {
        op: "add_policy",
        policy: { id: "deny-contractors-web-write", effect: "deny", subject: "g-contractors", resource: "repo-web", permission: "write" },
      },
    ]);
    // Denying write leaves read alone, and its evidence did not change.
    expect(brief(deny.records)).toEqual(contractors.map((c) => `LOST ${c} write repo-web`));
    expect(deny.records[0]!.after).toMatchObject({ decision: "DENY", reason: "EXPLICIT_DENY" });

    const conditional = simulateChange(sampleOrg, [
      {
        op: "add_policy",
        policy: {
          id: "deny-contractors-web-write-off-hours",
          effect: "deny",
          subject: "g-contractors",
          resource: "repo-web",
          permission: "write",
          condition: { type: "time_window", start: "18:00", end: "08:00" },
        },
      },
    ]);
    expect(brief(conditional.records)).toEqual(contractors.map((c) => `NOW_UNKNOWN ${c} write repo-web`));
    expect(conditional.records[0]!.after).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_DENY" });
  });

  it("reports removing a policy statement, including UNKNOWN becoming known", () => {
    const withPolicies: GraphSnapshot = {
      ...sampleOrg,
      policies: [
        { id: "allow-security-ledger-read", effect: "allow", subject: "g-security", resource: "repo-ledger", permission: "read" },
        {
          id: "allow-ci-api-write-from-build-net",
          effect: "allow",
          subject: "svc-ci",
          resource: "repo-api",
          permission: "write",
          condition: { type: "ip_range", cidr: "10.20.0.0/16" },
        },
      ],
    };
    const report = simulateChange(withPolicies, [
      { op: "remove_policy", id: "allow-security-ledger-read" },
      { op: "remove_policy", id: "allow-ci-api-write-from-build-net" },
    ]);
    expect(brief(report.records)).toEqual([
      "NO_LONGER_UNKNOWN svc-ci write repo-api",
      ...["u-platform-01", "u-security-01", "u-security-02", "u-security-03", "u-security-04"].map(
        (u) => `LOST ${u} read repo-ledger`,
      ),
    ]);
    expect(report.records[0]).toMatchObject({ before: { decision: "UNKNOWN" }, after: { decision: "DENY" } });
    expect(report.after.policies).toEqual([]);
  });

  it("does not list changes that cancel out", () => {
    const report = simulateChange(sampleOrg, [
      { op: "remove_grant", subject: "g-frontend", resource: "repo-web", permission: "write" },
      { op: "add_grant", subject: "g-frontend", resource: "repo-web", permission: "write" },
    ]);
    expect(report.records).toEqual([]);
    expect(report.scope.principals).toBe(7);
  });

  it("caps the listed records but keeps complete totals", () => {
    const report = simulateChange(
      sampleOrg,
      [{ op: "remove_grant", subject: "g-all-staff", resource: "repo-handbook", permission: "read" }],
      { maxRecords: 3 },
    );
    expect(report.records).toHaveLength(3);
    expect(report.truncated).toBe(true);
    expect(report.totalRecords).toBe(report.summary.LOST + report.summary.RETAINED);
    // Support staff keep reading the handbook through their own write grant.
    expect(report.summary).toMatchObject({ LOST: 30, RETAINED: 4 });
  });
});

describe("applyChanges", () => {
  it("returns a new valid snapshot and leaves the input alone", () => {
    const before = JSON.stringify(sampleOrg);
    const after = applyChanges(sampleOrg, [
      { op: "remove_membership", member: "u-contractor-01", group: "g-contractors" },
      { op: "add_grant", subject: "u-contractor-01", resource: "repo-web", permission: "read" },
    ]);
    expect(JSON.stringify(sampleOrg)).toBe(before);
    expect(after.memberships).toHaveLength(sampleOrg.memberships.length - 1);
    expect(after.grants).toContainEqual({ subject: "u-contractor-01", resource: "repo-web", permission: "read" });
    expect(after.principals).toBe(sampleOrg.principals);
    expect(() => buildGraph(after)).not.toThrow();
    expect(after.policies).toBeUndefined();
  });

  it("checks each change against the state the earlier changes left", () => {
    const changes: ChangeOperation[] = [
      { op: "remove_grant", subject: "g-platform", resource: "repo-api", permission: "write" },
      { op: "remove_grant", subject: "g-platform", resource: "repo-api", permission: "write" },
    ];
    const error = proposalError(() => applyChanges(sampleOrg, changes));
    expect(error).toMatchObject({ code: "CHANGE_TARGET_MISSING", index: 1 });
  });

  it.each<[string, ChangeOperation, string]>([
    ["absent membership", { op: "remove_membership", member: "u-ceo", group: "g-finance" }, "CHANGE_TARGET_MISSING"],
    ["inherited membership is not a direct edge", { op: "remove_membership", member: "u-platform-02", group: "g-engineering" }, "CHANGE_TARGET_MISSING"],
    ["absent grant", { op: "remove_grant", subject: "g-platform", resource: "repo-api", permission: "admin" }, "CHANGE_TARGET_MISSING"],
    ["absent policy", { op: "remove_policy", id: "nope" }, "CHANGE_TARGET_MISSING"],
    ["existing membership", { op: "add_membership", member: "u-ceo", group: "g-all-staff" }, "CHANGE_ALREADY_PRESENT"],
    ["existing grant", { op: "add_grant", subject: "u-ceo", resource: "repo-ledger", permission: "read" }, "CHANGE_ALREADY_PRESENT"],
    ["unknown group", { op: "add_membership", member: "u-ceo", group: "g-board" }, "INVALID_CHANGE"],
    ["resource as member", { op: "add_membership", member: "repo-api", group: "g-finance" }, "INVALID_CHANGE"],
    ["self membership", { op: "add_membership", member: "g-finance", group: "g-finance" }, "INVALID_CHANGE"],
    ["grant on a group", { op: "add_grant", subject: "u-ceo", resource: "g-finance", permission: "read" }, "INVALID_CHANGE"],
    [
      "unknown permission",
      { op: "add_grant", subject: "u-ceo", resource: "repo-api", permission: "owner" as never },
      "INVALID_CHANGE",
    ],
    [
      "policy without condition type",
      {
        op: "add_policy",
        policy: { id: "p1", effect: "allow", subject: "u-ceo", resource: "repo-api", permission: "read", condition: { type: "" } },
      },
      "INVALID_CHANGE",
    ],
    ["unsupported operation", { op: "rename_group" } as never, "INVALID_CHANGE"],
  ])("refuses %s", (_name, change, code) => {
    const error = proposalError(() => applyChanges(sampleOrg, [change]));
    expect(error).toMatchObject({ code, index: 0 });
    expect(error.message).toMatch(/^Change 1/);
  });

  it("refuses a policy id that is already used", () => {
    const policy = { id: "p1", effect: "allow" as const, subject: "u-ceo", resource: "repo-api", permission: "read" as const };
    const error = proposalError(() =>
      applyChanges(sampleOrg, [
        { op: "add_policy", policy },
        { op: "add_policy", policy: { ...policy, permission: "write" } },
      ]),
    );
    expect(error).toMatchObject({ code: "CHANGE_ALREADY_PRESENT", index: 1 });
  });

  it("refuses an empty proposal", () => {
    expect(proposalError(() => applyChanges(sampleOrg, []))).toMatchObject({ code: "EMPTY_PROPOSAL", index: -1 });
  });
});
