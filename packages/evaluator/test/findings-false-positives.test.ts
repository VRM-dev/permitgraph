import { describe, expect, it } from "vitest";
import { buildGraph, findBroadGrants, validateSnapshot } from "../src/index.js";
import type { GraphSnapshot } from "../src/index.js";
import { boundaries, nearMisses } from "./fixtures/findings-cases.js";
import { reorder } from "./fixtures/sample-org.js";

const allCases = [...nearMisses, ...boundaries];

function shuffled(snapshot: GraphSnapshot, seed: number): GraphSnapshot {
  return {
    principals: reorder(snapshot.principals, seed),
    groups: reorder(snapshot.groups, seed + 1),
    memberships: reorder(snapshot.memberships, seed + 2),
    resources: reorder(snapshot.resources, seed + 3),
    grants: reorder(snapshot.grants ?? [], seed + 4),
    ...(snapshot.policies ? { policies: reorder(snapshot.policies, seed + 5) } : {}),
  };
}

describe("broad-grant fixtures", () => {
  it.each(allCases.map((c) => [c.name, c] as const))("%s is a valid snapshot", (_name, c) => {
    const report = validateSnapshot(c.snapshot);
    expect(report.issues).toEqual([]);
    expect(c.why.length).toBeGreaterThan(0);
  });

  it("have unique names", () => {
    expect(new Set(allCases.map((c) => c.name)).size).toBe(allCases.length);
  });
});

describe("findBroadGrants stays silent on near misses", () => {
  it.each(nearMisses.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const report = findBroadGrants(buildGraph(c.snapshot));
    expect(report.findings.map((f) => f.id)).toEqual(c.expected);
    expect(report.summary.grantsChecked).toBe(c.snapshot.grants?.length ?? 0);
    for (const seed of [3, 11]) {
      expect(findBroadGrants(buildGraph(shuffled(c.snapshot, seed))).findings).toEqual([]);
    }
  });

  it("each near miss is caught once its threshold is lowered", () => {
    // Guards against a near miss that is silent for the wrong reason
    // (for example a grant the analyzer never looks at).
    const silentAtAnyThreshold = new Set(["wide allow statement, no grants"]);
    for (const c of nearMisses) {
      const report = findBroadGrants(buildGraph(c.snapshot), { minPrincipals: 1, minShare: 0, adminMinPrincipals: 1 });
      expect(report.findings.length > 0, c.name).toBe(!silentAtAnyThreshold.has(c.name));
    }
  });
});

describe("findBroadGrants on the threshold boundaries", () => {
  it.each(boundaries.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const report = findBroadGrants(buildGraph(c.snapshot));
    expect(report.findings.map((f) => f.id)).toEqual(c.expected);
    for (const seed of [3, 11]) {
      expect(findBroadGrants(buildGraph(shuffled(c.snapshot, seed)))).toEqual(report);
    }
  });

  const byName = (name: string) => {
    const c = boundaries.find((b) => b.name === name)!;
    return findBroadGrants(buildGraph(c.snapshot)).findings;
  };

  it("counts each principal once through cycles and diamonds", () => {
    const [finding] = byName("exactly 5 admins through a cycle and a diamond");
    expect(finding!.evidence).toMatchObject({ principals: 5, groupsTraversed: 2, maxDepth: 2 });
    expect(finding!.evidence.samples.find((s) => s.principal === "u-ring-01")!.via).toEqual(["u-ring-01", "g-ring-b", "g-ring-a"]);
  });

  it("shows a fully denied grant as such in the evidence", () => {
    const [finding] = byName("broad grant everyone is denied");
    expect(finding!.evidence).toMatchObject({ principals: 12, deniedByPolicy: 12, conditionallyDenied: 0, reliantPrincipals: 12 });
  });

  it("shows a fully covered grant with no reliant principals", () => {
    const read = byName("broad grant fully covered by another").find((f) => f.grant.permission === "read")!;
    expect(read.evidence).toMatchObject({ principals: 12, coveredElsewhere: 12, reliantPrincipals: 0 });
    expect(read.evidence.samples.every((s) => s.coveredElsewhere)).toBe(true);
    expect(read.summary).toBe(
      'Read on "repo" granted to "g-all" reaches 12 principals (100% of 12); every one of them has another grant for it.',
    );
  });

  it("reports share against principals only, never groups", () => {
    const [finding] = byName("exactly 10 principals and 25%");
    expect(finding!.evidence).toMatchObject({ principals: 10, totalPrincipals: 40, share: 0.25 });
  });
});
