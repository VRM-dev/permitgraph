import { describe, expect, it } from "vitest";
import { buildGraph, DEFAULT_FINDING_OPTIONS, findBroadGrants, normalizeSnapshot, resolveFindingOptions } from "../src/index.js";
import type { GraphSnapshot } from "../src/index.js";
import { reorder, sampleOrg } from "./fixtures/sample-org.js";

describe("findBroadGrants on the sample organisation", () => {
  const report = findBroadGrants(buildGraph(sampleOrg));

  it("flags the wide group grants, highest severity first", () => {
    expect(report.findings.map((f) => [f.ruleId, f.severity, f.grantEdgeId])).toEqual([
      ["PG-F002", "high", "grant:admin:g-security->repo-infra"],
      ["PG-F001", "low", "grant:read:g-all-staff->repo-handbook"],
      ["PG-F001", "low", "grant:read:g-engineering->repo-api"],
      ["PG-F001", "low", "grant:read:g-engineering->repo-docs"],
      ["PG-F001", "low", "grant:read:g-engineering->repo-web"],
    ]);
    expect(report.summary).toEqual({
      grantsChecked: 17,
      findings: 5,
      bySeverity: { high: 1, medium: 0, low: 4 },
      byRule: { "PG-F001": 4, "PG-F002": 1 },
    });
  });

  it("links every finding to a rule and to assumptions the report defines", () => {
    const rules = new Map(report.rules.map((r) => [r.id, r]));
    const assumptionIds = new Set(report.assumptions.map((a) => a.id));
    for (const finding of report.findings) {
      const rule = rules.get(finding.ruleId);
      expect(rule).toBeDefined();
      expect(finding.assumptions).toEqual(rule!.assumptions);
      expect(finding.assumptions.length).toBeGreaterThan(0);
      for (const id of finding.assumptions) expect(assumptionIds.has(id)).toBe(true);
    }
    expect(rules.get("PG-F001")!.description).toContain("at least 10 principals and at least 25%");
    expect(rules.get("PG-F002")!.description).toContain("at least 5 principals");
  });

  it("gives audience evidence with membership chains", () => {
    const allStaff = report.findings.find((f) => f.grantEdgeId === "grant:read:g-all-staff->repo-handbook")!;
    expect(allStaff.evidence).toMatchObject({
      principals: 34,
      users: 34,
      services: 0,
      share: 0.85,
      totalPrincipals: 40,
      groupsTraversed: 8,
      maxDepth: 3,
      coveredElsewhere: 4, // g-support also has write
      reliantPrincipals: 30,
      deniedByPolicy: 0,
      conditionallyDenied: 0,
    });
    expect(allStaff.evidence.samples).toHaveLength(DEFAULT_FINDING_OPTIONS.maxSamples);
    expect(allStaff.evidence.samples[0]).toEqual({
      principal: "u-ceo",
      kind: "user",
      via: ["u-ceo", "g-all-staff"],
      coveredElsewhere: false,
    });
    expect(allStaff.evidence.samples.find((s) => s.principal === "u-contractor-01")!.via).toEqual([
      "u-contractor-01",
      "g-contractors",
      "g-engineering",
      "g-all-staff",
    ]);
    expect(allStaff.summary).toBe(
      'Read on "repo-handbook" granted to "g-all-staff" reaches 34 principals (85% of 40); 30 of them have no other grant for it.',
    );
  });

  it("counts a principal reached twice once, through its shortest chain", () => {
    const security = report.findings[0]!;
    expect(security.evidence).toMatchObject({ principals: 5, reliantPrincipals: 5, maxDepth: 1 });
    expect(security.evidence.samples.map((s) => s.principal)).toContain("u-platform-01");
    expect(security.summary).toBe(
      'Admin on "repo-infra" granted to "g-security" reaches 5 principals (12.5% of 40); none of them has another grant for it.',
    );
  });

  it("lists reliant principals before those covered elsewhere", () => {
    const web = report.findings.find((f) => f.grantEdgeId === "grant:read:g-engineering->repo-web")!;
    expect(web.evidence).toMatchObject({ principals: 20, coveredElsewhere: 12, reliantPrincipals: 8 });
    const samples = findBroadGrants(buildGraph(sampleOrg), { maxSamples: 20 }).findings.find((f) => f.id === web.id)!
      .evidence.samples;
    expect(samples.slice(0, 8).every((s) => !s.coveredElsewhere)).toBe(true);
    expect(samples.slice(8).every((s) => s.coveredElsewhere)).toBe(true);
  });

  it("does not depend on the snapshot's array order", () => {
    for (const seed of [1, 7, 42]) {
      const shuffled: GraphSnapshot = {
        principals: reorder(sampleOrg.principals, seed),
        groups: reorder(sampleOrg.groups, seed + 1),
        memberships: reorder(sampleOrg.memberships, seed + 2),
        resources: reorder(sampleOrg.resources, seed + 3),
        grants: reorder(sampleOrg.grants ?? [], seed + 4),
      };
      expect(findBroadGrants(buildGraph(shuffled))).toEqual(report);
    }
  });

  it("finds the same grants after normalization", () => {
    expect(findBroadGrants(buildGraph(sampleOrg)).findings.map((f) => f.id)).toEqual(report.findings.map((f) => f.id));
    expect(normalizeSnapshot(sampleOrg).edges.map((e) => e.id)).toEqual(
      expect.arrayContaining(report.findings.map((f) => f.grantEdgeId)),
    );
  });
});

describe("findBroadGrants thresholds and rules", () => {
  const graph = buildGraph(sampleOrg);

  it("follows the thresholds", () => {
    expect(findBroadGrants(graph, { minPrincipals: 21 }).findings.map((f) => f.grantEdgeId)).toEqual([
      "grant:admin:g-security->repo-infra",
      "grant:read:g-all-staff->repo-handbook",
    ]);
    expect(findBroadGrants(graph, { minShare: 0.9, adminMinPrincipals: 6 }).findings).toEqual([]);
    const narrow = findBroadGrants(graph, { minPrincipals: 5, minShare: 0 });
    expect(narrow.findings.filter((f) => f.ruleId === "PG-F001").map((f) => [f.grantEdgeId, f.severity])).toEqual([
      ["grant:admin:g-security->repo-infra", "high"],
      ["grant:write:g-platform->repo-api", "medium"],
      ["grant:write:g-platform->repo-infra", "medium"],
      ["grant:write:g-frontend->repo-web", "medium"],
      ["grant:write:g-contractors->repo-web", "medium"],
      ["grant:write:g-finance->repo-ledger", "medium"],
      ["grant:read:g-all-staff->repo-handbook", "low"],
      ["grant:read:g-engineering->repo-api", "low"],
      ["grant:read:g-engineering->repo-docs", "low"],
      ["grant:read:g-engineering->repo-web", "low"],
      ["grant:read:g-automation->repo-api", "low"],
    ]);
  });

  it("reports both rules for an admin grant that is also broad", () => {
    const report = findBroadGrants(graph, { minPrincipals: 5, minShare: 0 });
    expect(report.findings.filter((f) => f.grantEdgeId === "grant:admin:g-security->repo-infra").map((f) => f.ruleId)).toEqual([
      "PG-F001",
      "PG-F002",
    ]);
  });

  it("never flags a grant held directly by one principal at the defaults", () => {
    const report = findBroadGrants(graph, { minShare: 0, adminMinPrincipals: 2 });
    expect(report.findings.some((f) => !f.grant.subject.startsWith("g-"))).toBe(false);
  });

  it("rejects invalid options", () => {
    expect(() => resolveFindingOptions({ minPrincipals: 0 })).toThrow(RangeError);
    expect(() => resolveFindingOptions({ minPrincipals: 2.5 })).toThrow(RangeError);
    expect(() => resolveFindingOptions({ minShare: 1.5 })).toThrow(RangeError);
    expect(() => resolveFindingOptions({ minShare: Number.NaN })).toThrow(RangeError);
    expect(() => resolveFindingOptions({ maxSamples: 101 })).toThrow(RangeError);
    expect(resolveFindingOptions({ minPrincipals: undefined })).toEqual(DEFAULT_FINDING_OPTIONS);
  });
});

describe("findBroadGrants evidence details", () => {
  const snapshot: GraphSnapshot = {
    principals: [
      { id: "u-a", kind: "user" },
      { id: "u-b", kind: "user" },
      { id: "u-c", kind: "user" },
      { id: "svc-x", kind: "service" },
    ],
    groups: [{ id: "g-everyone" }, { id: "g-team" }, { id: "g-loop" }],
    memberships: [
      { member: "u-a", group: "g-team" },
      { member: "u-b", group: "g-team" },
      { member: "g-team", group: "g-everyone" },
      { member: "u-c", group: "g-everyone" },
      { member: "svc-x", group: "g-everyone" },
      // A membership cycle must not loop or count anyone twice.
      { member: "g-loop", group: "g-team" },
      { member: "g-team", group: "g-loop" },
    ],
    resources: [{ id: "repo", kind: "repository" }],
    grants: [
      { subject: "g-everyone", resource: "repo", permission: "write" },
      { subject: "u-a", resource: "repo", permission: "read" },
    ],
    policies: [
      { id: "deny-b", effect: "deny", subject: "u-b", resource: "repo", permission: "write" },
      { id: "deny-admin", effect: "deny", subject: "g-everyone", resource: "repo", permission: "admin" },
      { id: "maybe-deny-c", effect: "deny", subject: "u-c", resource: "repo", permission: "read", condition: { type: "ip_range" } },
      { id: "maybe-deny-b", effect: "deny", subject: "u-b", resource: "repo", permission: "read", condition: { type: "ip_range" } },
    ],
  };
  const report = findBroadGrants(buildGraph(snapshot), { minPrincipals: 4, minShare: 1 });

  it("counts kinds, depth and policy denies without evaluating conditions", () => {
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding!.severity).toBe("medium");
    expect(finding!.evidence).toMatchObject({
      principals: 4,
      users: 3,
      services: 1,
      share: 1,
      groupsTraversed: 2,
      maxDepth: 2,
      // a read grant does not cover write
      coveredElsewhere: 0,
      reliantPrincipals: 4,
      // deny write applies; deny admin is stronger than write and does not block it
      deniedByPolicy: 1,
      // u-b is already denied, so only u-c is counted as conditional
      conditionallyDenied: 1,
    });
    expect(finding!.evidence.samples.map((s) => [s.principal, s.via])).toEqual([
      ["svc-x", ["svc-x", "g-everyone"]],
      ["u-a", ["u-a", "g-team", "g-everyone"]],
      ["u-b", ["u-b", "g-team", "g-everyone"]],
      ["u-c", ["u-c", "g-everyone"]],
    ]);
  });

  it("returns no samples when asked for none", () => {
    expect(findBroadGrants(buildGraph(snapshot), { minPrincipals: 4, minShare: 1, maxSamples: 0 }).findings[0]!.evidence.samples).toEqual([]);
  });

  it("handles an empty snapshot", () => {
    const empty = findBroadGrants(buildGraph({ principals: [], groups: [], memberships: [], resources: [] }));
    expect(empty.findings).toEqual([]);
    expect(empty.summary.grantsChecked).toBe(0);
  });
});
