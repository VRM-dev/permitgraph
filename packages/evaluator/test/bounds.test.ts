import { describe, expect, it } from "vitest";
import {
  buildGraph,
  evaluateAccess,
  EXPLAIN_LIMITS,
  explainAccess,
  findBroadGrants,
  measureNesting,
  ProposalError,
  simulateChange,
  validateSnapshot,
} from "../src/index.js";
import type { GraphSnapshot, MembershipEdge } from "../src/index.js";
import { sampleOrg } from "./fixtures/sample-org.js";

/**
 * `u-0` is in `g-0`, `g-i` is in `g-(i+1)`, and the last group holds
 * write on `r`. With `loopBack`, the last group is also a member of `g-0`,
 * which turns the whole chain into one cycle.
 */
function chain(groups: number, options: { users?: number; loopBack?: boolean } = {}): GraphSnapshot {
  const users = options.users ?? 1;
  const memberships: MembershipEdge[] = [];
  for (let u = 0; u < users; u++) memberships.push({ member: `u-${u}`, group: "g-0" });
  for (let i = 0; i + 1 < groups; i++) memberships.push({ member: `g-${i}`, group: `g-${i + 1}` });
  if (options.loopBack) memberships.push({ member: `g-${groups - 1}`, group: "g-0" });
  return {
    principals: Array.from({ length: users }, (_, u) => ({ id: `u-${u}`, kind: "user" as const })),
    groups: Array.from({ length: groups }, (_, i) => ({ id: `g-${i}` })),
    memberships,
    resources: [{ id: "r", kind: "repository" }],
    grants: [{ subject: `g-${groups - 1}`, resource: "r", permission: "write" }],
  };
}

function nestingOf(snapshot: GraphSnapshot) {
  const graph = buildGraph(snapshot);
  return measureNesting(graph.groups.keys(), graph.groupsOf);
}

describe("measureNesting", () => {
  it("counts the groups on the longest chain", () => {
    expect(nestingOf(chain(5))).toEqual({ depth: 5, deepestStart: "g-0", cycles: [] });
  });

  it("is 0 without groups and 1 for flat groups", () => {
    expect(measureNesting([], new Map())).toEqual({ depth: 0, deepestStart: null, cycles: [] });
    expect(measureNesting(["g-b", "g-a"], new Map())).toEqual({ depth: 1, deepestStart: "g-a", cycles: [] });
  });

  it("counts every group of a cycle once and reports the cycle", () => {
    // g-x -> g-0 -> g-1 -> g-2 -> g-0 (cycle of three), g-2 -> g-top
    const graph = buildGraph({
      principals: [],
      groups: ["g-0", "g-1", "g-2", "g-x", "g-top"].map((id) => ({ id })),
      memberships: [
        { member: "g-x", group: "g-0" },
        { member: "g-0", group: "g-1" },
        { member: "g-1", group: "g-2" },
        { member: "g-2", group: "g-0" },
        { member: "g-2", group: "g-top" },
      ],
      resources: [],
    });
    expect(measureNesting(graph.groups.keys(), graph.groupsOf)).toEqual({
      depth: 5,
      deepestStart: "g-x",
      cycles: [["g-0", "g-1", "g-2"]],
    });
  });

  it("reports a group that is a member of itself as a cycle", () => {
    const report = measureNesting(["g-self"], new Map([["g-self", ["g-self"]]]));
    expect(report).toEqual({ depth: 1, deepestStart: "g-self", cycles: [["g-self"]] });
  });

  it("ignores edges to ids that are not groups", () => {
    expect(measureNesting(["g-a"], new Map([["g-a", ["g-missing"]]])).depth).toBe(1);
  });

  it("handles a 20 000-group chain and a 20 000-group cycle without recursion", () => {
    expect(nestingOf(chain(20_000)).depth).toBe(20_000);
    const cycle = nestingOf(chain(20_000, { loopBack: true }));
    expect(cycle.depth).toBe(20_000);
    expect(cycle.cycles).toHaveLength(1);
    expect(cycle.cycles[0]).toHaveLength(20_000);
  });

  it("does not depend on input order", () => {
    const snapshot = chain(30, { loopBack: true });
    const reversed = { ...snapshot, groups: [...snapshot.groups].reverse(), memberships: [...snapshot.memberships].reverse() };
    expect(nestingOf(reversed)).toEqual(nestingOf(snapshot));
  });
});

describe("validateSnapshot with maxNestingDepth", () => {
  it("refuses a chain deeper than the limit and accepts one exactly at it", () => {
    const deep = validateSnapshot(chain(33), { maxNestingDepth: 32 });
    expect(deep.valid).toBe(false);
    expect(deep.issues).toEqual([
      {
        severity: "error",
        code: "NESTING_TOO_DEEP",
        ref: "g-0",
        path: "memberships",
        message: 'Group nesting is 33 groups deep starting at "g-0"; the limit is 32',
      },
    ]);
    expect(validateSnapshot(chain(32), { maxNestingDepth: 32 }).valid).toBe(true);
  });

  it("has no limit unless asked, so valid still means buildGraph accepts it", () => {
    const snapshot = chain(500);
    expect(validateSnapshot(snapshot).valid).toBe(true);
    expect(() => buildGraph(snapshot)).not.toThrow();
  });

  it("accepts membership cycles within the limit", () => {
    expect(validateSnapshot(chain(10, { loopBack: true }), { maxNestingDepth: 10 }).valid).toBe(true);
    expect(validateSnapshot(sampleOrg, { maxNestingDepth: 32 })).toMatchObject({ valid: true, errorCount: 0 });
  });

  it("measures only memberships that are themselves valid", () => {
    const snapshot = chain(3);
    const report = validateSnapshot(
      { ...snapshot, memberships: [...snapshot.memberships, { member: "g-2", group: "g-ghost" }] },
      { maxNestingDepth: 3 },
    );
    expect(report.issues.map((i) => i.code)).toEqual(["UNKNOWN_GROUP"]);
  });

  it("rejects a limit that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => validateSnapshot(chain(2), { maxNestingDepth: bad })).toThrow(RangeError);
    }
  });
});

describe("traversal bounds", () => {
  it("rejects explain options outside EXPLAIN_LIMITS", () => {
    const graph = buildGraph(chain(3));
    expect(() => explainAccess(graph, "u-0", "r", { maxDepth: EXPLAIN_LIMITS.maxDepth + 1 })).toThrow(RangeError);
    expect(() => explainAccess(graph, "u-0", "r", { maxDepth: 0 })).toThrow(RangeError);
    expect(() => explainAccess(graph, "u-0", "r", { maxSteps: 1.5 })).toThrow(RangeError);
    expect(() => explainAccess(graph, "u-0", "r", { maxPaths: -1 })).toThrow(RangeError);
    expect(explainAccess(graph, "u-0", "r", { maxPaths: 0 })).toMatchObject({ outcome: "GRANTED", paths: [], totalPaths: 1, truncated: true });
  });

  it("explains a chain longer than the deepest allowed walk without overflowing", () => {
    const graph = buildGraph(chain(5_000));
    const result = explainAccess(graph, "u-0", "r", { maxDepth: EXPLAIN_LIMITS.maxDepth });
    expect(result).toMatchObject({ outcome: "GRANTED", effective: "write", totalPaths: 0, truncated: true });
  });

  it("explains a long cycle exactly when the walk is deep enough", () => {
    const graph = buildGraph(chain(200, { loopBack: true }));
    const result = explainAccess(graph, "u-0", "r", { maxDepth: 256 });
    expect(result).toMatchObject({ outcome: "GRANTED", totalPaths: 1, truncated: false });
    expect(result.paths[0]!.via).toHaveLength(201);
  });

  it("decides and finds on deep chains and cycles in bounded time", () => {
    for (const snapshot of [chain(2_000, { users: 20 }), chain(2_000, { users: 20, loopBack: true })]) {
      const graph = buildGraph(snapshot);
      const started = Date.now();
      const decision = evaluateAccess(graph, "u-7", "r", "write");
      expect(decision).toMatchObject({ decision: "ALLOW", reason: "ALLOWED", decidedBy: [] });
      expect(decision.grants).toMatchObject({ totalPaths: 0, truncated: true });
      expect(decision.explanation).toContain("no path is listed");
      const report = findBroadGrants(graph);
      expect(report.findings.map((f) => f.ruleId)).toEqual(["PG-F001"]);
      expect(report.findings[0]!.evidence).toMatchObject({ principals: 20, groupsTraversed: 2_000, maxDepth: 2_000 });
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  });

  it("refuses a proposal that would nest groups past the limit before evaluating it", () => {
    const snapshot = chain(32);
    const changes = [{ op: "add_membership" as const, member: "g-31", group: "g-0" }];
    expect(simulateChange(snapshot, changes, { maxNestingDepth: 32 }).summary).toBeDefined();

    const deeper = { ...snapshot, groups: [...snapshot.groups, { id: "g-new" }] };
    const extend = [{ op: "add_membership" as const, member: "g-31", group: "g-new" }];
    let error: unknown;
    try {
      simulateChange(deeper, extend, { maxNestingDepth: 32 });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ProposalError);
    expect(error).toMatchObject({ code: "NESTING_TOO_DEEP", index: -1 });
    expect(simulateChange(deeper, extend).summary).toBeDefined();
  });
});
