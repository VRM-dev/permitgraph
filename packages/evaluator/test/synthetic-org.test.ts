import { describe, expect, it } from "vitest";
import { API_NESTING_LIMIT, measureOrg, pickDryRunChange, sampleDecisions } from "../bench/measure.js";
import { generateSyntheticOrg, generateSyntheticSize, SYNTHETIC_SIZES } from "../bench/synthetic-org.js";
import type { SyntheticOrgOptions } from "../bench/synthetic-org.js";
import { buildGraph, measureNesting, simulateChange, validateSnapshot } from "../src/index.js";

const tiny: SyntheticOrgOptions = {
  seed: 7,
  users: 60,
  services: 6,
  groups: 20,
  resources: 25,
  nestingDepth: 4,
  diamondShare: 0.2,
  cycles: 2,
  grantsPerResource: 2.5,
  policyShare: 0.3,
};

/** A clock that advances 1 ms per reading, so timings are deterministic. */
function fakeClock(): () => number {
  let t = 0;
  return () => t++;
}

describe("generateSyntheticOrg", () => {
  it("gives the same snapshot for the same options and a different one for another seed", () => {
    const a = generateSyntheticOrg(tiny);
    const b = generateSyntheticOrg(tiny);
    expect(JSON.stringify(b.snapshot)).toBe(JSON.stringify(a.snapshot));
    const c = generateSyntheticOrg({ ...tiny, seed: 8 });
    expect(JSON.stringify(c.snapshot)).not.toBe(JSON.stringify(a.snapshot));
  });

  it("produces a valid snapshot with the requested node counts", () => {
    const { snapshot, levels } = generateSyntheticOrg(tiny);
    expect(validateSnapshot(snapshot)).toMatchObject({ valid: true, errorCount: 0, warningCount: 0 });
    expect(snapshot.principals.filter((p) => p.kind === "user")).toHaveLength(60);
    expect(snapshot.principals.filter((p) => p.kind === "service")).toHaveLength(6);
    expect(snapshot.groups).toHaveLength(20);
    expect(snapshot.resources).toHaveLength(25);
    expect(levels).toHaveLength(4);
    expect(levels.flat().sort()).toEqual(snapshot.groups.map((g) => g.id).sort());
  });

  it("nests teams to the requested depth and adds membership cycles", () => {
    const org = generateSyntheticOrg(tiny);
    const graph = buildGraph(org.snapshot);
    const nesting = measureNesting(graph.groups.keys(), graph.groupsOf);
    expect(nesting.cycles.length).toBeGreaterThan(0);
    expect(nesting.depth).toBeGreaterThanOrEqual(tiny.nestingDepth);
    const acyclic = generateSyntheticOrg({ ...tiny, cycles: 0 });
    const plain = buildGraph(acyclic.snapshot);
    expect(measureNesting(plain.groups.keys(), plain.groupsOf)).toMatchObject({ depth: 4, cycles: [] });
  });

  it("puts every principal in at least one group and every resource under a grant", () => {
    const { snapshot } = generateSyntheticOrg(tiny);
    const members = new Set(snapshot.memberships.map((m) => m.member));
    expect(snapshot.principals.every((p) => members.has(p.id))).toBe(true);
    const granted = new Set((snapshot.grants ?? []).map((g) => g.resource));
    expect(granted.size).toBeGreaterThan(snapshot.resources.length / 2);
    expect(snapshot.policies?.some((p) => p.condition !== undefined)).toBe(true);
  });

  it("rejects options outside their ranges", () => {
    expect(() => generateSyntheticOrg({ ...tiny, users: 0 })).toThrow(RangeError);
    expect(() => generateSyntheticOrg({ ...tiny, nestingDepth: 31 })).toThrow(RangeError);
    expect(() => generateSyntheticOrg({ ...tiny, groups: 3 })).toThrow(RangeError);
    expect(() => generateSyntheticOrg({ ...tiny, diamondShare: 1.5 })).toThrow(RangeError);
    expect(() => generateSyntheticOrg({ ...tiny, seed: -1 })).toThrow(RangeError);
  });

  it("keeps the large preset inside the API import limits", () => {
    const { snapshot } = generateSyntheticSize("large");
    expect(snapshot.principals.length).toBeLessThanOrEqual(10_000);
    expect(snapshot.groups.length).toBeLessThanOrEqual(10_000);
    expect(snapshot.resources.length).toBeLessThanOrEqual(10_000);
    expect(snapshot.memberships.length).toBeLessThanOrEqual(50_000);
    expect(snapshot.grants!.length).toBeLessThanOrEqual(100_000);
    expect(snapshot.policies!.length).toBeLessThanOrEqual(10_000);
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(8 * 1024 * 1024);
    const report = validateSnapshot(snapshot, { maxNestingDepth: API_NESTING_LIMIT });
    expect(report.valid).toBe(true);
  });

  it("has a preset for each documented size", () => {
    expect(Object.keys(SYNTHETIC_SIZES)).toEqual(["small", "medium", "large"]);
  });
});

describe("measureOrg", () => {
  it("times every operation and reports sizes and results", () => {
    const org = generateSyntheticOrg(tiny);
    const result = measureOrg(org, { iterations: 2, decisions: 12, now: fakeClock() });
    expect(result.size).toMatchObject({ principals: 66, groups: 20, resources: 25, memberships: org.snapshot.memberships.length });
    expect(result.size.jsonBytes).toBe(Buffer.byteLength(JSON.stringify(org.snapshot)));
    expect(result.timings.map((t) => t.operation)).toEqual([
      "validateSnapshot (import check, nesting limit 32)",
      "normalizeSnapshot (import hash input)",
      "buildGraph (index, once per cached snapshot)",
      "measureNesting",
      "evaluateAccess",
      "findBroadGrants (default thresholds)",
      "simulateChange (remove a small team from its parent)",
      "simulateChange (remove the widest team from its department)",
    ]);
    for (const timing of result.timings) {
      expect(timing.runs).toBe(timing.unit.endsWith("1 run") ? 1 : 2);
      expect(timing.medianMs).toBeGreaterThan(0);
      expect(timing.maxMs).toBeGreaterThanOrEqual(timing.medianMs);
    }
    const { ALLOW, DENY, UNKNOWN } = result.queries.outcomes;
    expect(ALLOW + DENY + UNKNOWN).toBe(12);
    expect(result.queries.p95Ms).toBeGreaterThanOrEqual(result.queries.p50Ms);
    expect(result.dryRuns.team.change).toEqual(pickDryRunChange(org, "team"));
    expect(result.dryRuns.department.change).toEqual(pickDryRunChange(org, "department"));
  });

  it("compares the decisions of principals below the removed team", () => {
    // Without diamonds and cycles nobody reaches the department another way.
    const org = generateSyntheticOrg({ ...tiny, diamondShare: 0, cycles: 0 });
    const result = measureOrg(org, { iterations: 1, decisions: 3, now: fakeClock() });
    expect(result.dryRuns.department.decisions).toBeGreaterThan(0);
    expect(result.dryRuns.department.affectedPrincipals).toBeGreaterThan(0);
  });

  it("samples decisions deterministically, half on granted resources", () => {
    const { snapshot } = generateSyntheticOrg(tiny);
    const a = sampleDecisions(snapshot, 30);
    expect(sampleDecisions(snapshot, 30)).toEqual(a);
    expect(new Set(a.map((d) => d.permission))).toEqual(new Set(["read", "write", "admin"]));
    const granted = new Set((snapshot.grants ?? []).map((g) => g.resource));
    expect(a.filter((_, i) => i % 2 === 0).every((d) => granted.has(d.resource))).toBe(true);
  });

  it("removes a team's membership in a department for the department dry run", () => {
    const org = generateSyntheticOrg(tiny);
    const change = pickDryRunChange(org, "department");
    if (change.op !== "remove_membership") throw new Error("expected a membership removal");
    expect(org.levels[0]).toContain(change.group);
    expect(org.levels[0]).not.toContain(change.member);
  });

  it("picks dry runs that change access, the department one wider than the team one", () => {
    const org = generateSyntheticSize("small");
    const team = simulateChange(org.snapshot, [pickDryRunChange(org, "team")], { maxRecords: 1 });
    const department = simulateChange(org.snapshot, [pickDryRunChange(org, "department")], { maxRecords: 1 });
    expect(team.summary.affectedPrincipals).toBeGreaterThan(0);
    expect(department.summary.affectedPrincipals).toBeGreaterThan(team.summary.affectedPrincipals);
    const change = pickDryRunChange(org, "team");
    if (change.op !== "remove_membership") throw new Error("expected a membership removal");
    expect(org.levels[org.levels.length - 1]).toContain(change.member);
    expect(org.levels[org.levels.length - 2]).toContain(change.group);
  });

  it("skips the department dry run when asked", () => {
    const org = generateSyntheticOrg(tiny);
    const result = measureOrg(org, { iterations: 1, decisions: 3, now: fakeClock(), departmentDryRun: false });
    expect(result.timings.map((t) => t.operation)).not.toContain("simulateChange (remove the widest team from its department)");
    expect(result.dryRuns.department.decisions).toBe(0);
  });

  it("refuses non-positive iteration and decision counts", () => {
    const org = generateSyntheticOrg(tiny);
    expect(() => measureOrg(org, { iterations: 0, decisions: 1, now: fakeClock() })).toThrow(RangeError);
    expect(() => measureOrg(org, { iterations: 1, decisions: 0, now: fakeClock() })).toThrow(RangeError);
  });
});
