import { describe, expect, it } from "vitest";
import { buildGraph, evaluateAccess } from "../src/index.js";
import type { Grant, GraphSnapshot, Permission, PolicyStatement } from "../src/index.js";

/**
 * Small synthetic organisation for precedence edge cases. All names are made up.
 *
 *   u-dana  ──▶ g-team ──▶ g-dept ──▶ g-org
 *   u-dana  ──▶ g-oncall ──────────▶ g-org   (shorter way to g-org)
 *   u-eli   ──▶ g-team
 *   g-ring-a ⇄ g-ring-b                      (membership cycle)
 *   u-finn  ──▶ g-ring-a
 *   svc-bot    (no memberships)
 */
const base: GraphSnapshot = {
  principals: [
    { id: "u-dana", kind: "user" },
    { id: "u-eli", kind: "user" },
    { id: "u-finn", kind: "user" },
    { id: "svc-bot", kind: "service" },
  ],
  groups: [{ id: "g-team" }, { id: "g-dept" }, { id: "g-org" }, { id: "g-oncall" }, { id: "g-ring-a" }, { id: "g-ring-b" }],
  memberships: [
    { member: "u-dana", group: "g-team" },
    { member: "u-eli", group: "g-team" },
    { member: "g-team", group: "g-dept" },
    { member: "g-dept", group: "g-org" },
    { member: "u-dana", group: "g-oncall" },
    { member: "g-oncall", group: "g-org" },
    { member: "g-ring-a", group: "g-ring-b" },
    { member: "g-ring-b", group: "g-ring-a" },
    { member: "u-finn", group: "g-ring-a" },
  ],
  resources: [
    { id: "repo-core", kind: "repository" },
    { id: "repo-other", kind: "repository" },
  ],
};

function graphWith(policies: PolicyStatement[], grants: Grant[] = []) {
  return buildGraph({ ...base, grants, policies });
}

const allow = (id: string, subject: string, permission: Permission, extra: Partial<PolicyStatement> = {}): PolicyStatement => ({
  id,
  effect: "allow",
  subject,
  resource: "repo-core",
  permission,
  ...extra,
});
const deny = (id: string, subject: string, permission: Permission, extra: Partial<PolicyStatement> = {}): PolicyStatement => ({
  id,
  effect: "deny",
  subject,
  resource: "repo-core",
  permission,
  ...extra,
});
const when = (type: string) => ({ condition: { type } });

describe("permission level boundaries", () => {
  const levels: Permission[] = ["read", "write", "admin"];

  it("an allow covers its level and the weaker ones, never a stronger one", () => {
    for (const granted of levels) {
      const graph = graphWith([allow("a", "u-dana", granted)]);
      for (const asked of levels) {
        const expected = levels.indexOf(asked) <= levels.indexOf(granted) ? "ALLOW" : "DENY";
        expect(evaluateAccess(graph, "u-dana", "repo-core", asked).decision, `allow ${granted}, ask ${asked}`).toBe(expected);
      }
    }
  });

  it("a deny covers its level and the stronger ones, never a weaker one", () => {
    for (const denied of levels) {
      const graph = graphWith([allow("a", "u-dana", "admin"), deny("d", "u-dana", denied)]);
      for (const asked of levels) {
        const blocked = levels.indexOf(asked) >= levels.indexOf(denied);
        expect(evaluateAccess(graph, "u-dana", "repo-core", asked), `deny ${denied}, ask ${asked}`).toMatchObject(
          blocked ? { decision: "DENY", reason: "EXPLICIT_DENY" } : { decision: "ALLOW", reason: "ALLOWED" },
        );
      }
    }
  });

  it("deny read takes away an admin grant entirely", () => {
    const graph = graphWith([deny("d-read", "g-org", "read")], [{ subject: "u-dana", resource: "repo-core", permission: "admin" }]);
    for (const asked of levels) {
      expect(evaluateAccess(graph, "u-dana", "repo-core", asked)).toMatchObject({ decision: "DENY", decidedBy: ["d-read"] });
    }
  });

  it("a deny on admin leaves write allowed when the grant is admin", () => {
    const graph = graphWith([deny("d-admin", "u-dana", "admin")], [{ subject: "u-dana", resource: "repo-core", permission: "admin" }]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "write")).toMatchObject({ decision: "ALLOW", statements: [] });
    expect(evaluateAccess(graph, "u-dana", "repo-core", "admin")).toMatchObject({ decision: "DENY", reason: "EXPLICIT_DENY" });
  });
});

describe("statement subjects and membership", () => {
  it("a deny on a group reaches its members but a deny on a member never reaches the group", () => {
    const graph = graphWith(
      [deny("d-dana", "u-dana", "write"), deny("d-dept", "g-dept", "admin")],
      [{ subject: "g-team", resource: "repo-core", permission: "admin" }],
    );
    // The group itself: only the deny on its parent group applies.
    expect(evaluateAccess(graph, "g-team", "repo-core", "write")).toMatchObject({ decision: "ALLOW", statements: [] });
    expect(evaluateAccess(graph, "g-team", "repo-core", "admin")).toMatchObject({ decision: "DENY", decidedBy: ["d-dept"] });
    // A sibling member is not touched by the deny on u-dana.
    expect(evaluateAccess(graph, "u-eli", "repo-core", "write")).toMatchObject({ decision: "ALLOW" });
    expect(evaluateAccess(graph, "u-dana", "repo-core", "write")).toMatchObject({ decision: "DENY", decidedBy: ["d-dana"] });
  });

  it("a statement on a parent group never applies to the groups above it", () => {
    const graph = graphWith([allow("a-team", "g-team", "read")]);
    expect(evaluateAccess(graph, "g-org", "repo-core", "read").reason).toBe("NO_MATCHING_ALLOW");
    expect(evaluateAccess(graph, "g-dept", "repo-core", "read").reason).toBe("NO_MATCHING_ALLOW");
  });

  it("reports the shortest membership chain when a group is reachable two ways", () => {
    const graph = graphWith([deny("d-org", "g-org", "write")]);
    const result = evaluateAccess(graph, "u-dana", "repo-core", "write");
    expect(result.statements[0]?.via).toEqual(["u-dana", "g-oncall", "g-org"]);
    expect(evaluateAccess(graph, "u-eli", "repo-core", "write").statements[0]?.via).toEqual(["u-eli", "g-team", "g-dept", "g-org"]);
  });

  it("follows a membership cycle once and still finds statements on both groups", () => {
    const graph = graphWith([allow("a-ring-b", "g-ring-b", "write"), deny("d-ring-a", "g-ring-a", "admin")]);
    const write = evaluateAccess(graph, "u-finn", "repo-core", "write");
    expect(write).toMatchObject({ decision: "ALLOW", decidedBy: ["a-ring-b"] });
    expect(write.statements[0]?.via).toEqual(["u-finn", "g-ring-a", "g-ring-b"]);
    expect(evaluateAccess(graph, "u-finn", "repo-core", "admin")).toMatchObject({ decision: "DENY", decidedBy: ["d-ring-a"] });
    // Each group in the cycle is a member of the other, so both statements apply to both.
    expect(evaluateAccess(graph, "g-ring-b", "repo-core", "admin").statements.map((s) => s.id)).toEqual(["d-ring-a"]);
    expect(evaluateAccess(graph, "g-ring-a", "repo-core", "write").decidedBy).toEqual(["a-ring-b"]);
  });

  it("ignores statements on other resources", () => {
    const graph = graphWith([deny("d-other", "u-dana", "read", { resource: "repo-other" }), allow("a-core", "u-dana", "read")]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "read")).toMatchObject({ decision: "ALLOW", decidedBy: ["a-core"] });
    expect(evaluateAccess(graph, "u-dana", "repo-other", "read")).toMatchObject({ decision: "DENY", decidedBy: ["d-other"] });
  });
});

describe("combining statements", () => {
  it("allow and deny on the same subject and level: deny wins", () => {
    const graph = graphWith([allow("a", "u-dana", "write"), deny("d", "u-dana", "write")]);
    const result = evaluateAccess(graph, "u-dana", "repo-core", "write");
    expect(result).toMatchObject({ decision: "DENY", reason: "EXPLICIT_DENY", decidedBy: ["d"] });
    expect(result.statements.map((s) => s.id)).toEqual(["d", "a"]);
  });

  it("an unconditional deny outranks conditional statements, which stay listed", () => {
    const graph = graphWith([
      deny("d-maybe", "u-dana", "write", when("time_window")),
      allow("a-maybe", "u-dana", "write", when("ip_range")),
      deny("d-firm", "g-org", "write"),
    ]);
    const result = evaluateAccess(graph, "u-dana", "repo-core", "write");
    expect(result).toMatchObject({ decision: "DENY", reason: "EXPLICIT_DENY", decidedBy: ["d-firm"] });
    expect(result.statements.map((s) => s.id)).toEqual(["d-firm", "d-maybe", "a-maybe"]);
  });

  it("conditional allow and conditional deny together: UNKNOWN because of the deny", () => {
    const graph = graphWith([allow("a-maybe", "u-dana", "write", when("ip_range")), deny("d-maybe", "g-team", "write", when("time_window"))]);
    const result = evaluateAccess(graph, "u-dana", "repo-core", "write");
    expect(result).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_DENY", decidedBy: ["d-maybe"] });
    expect(result.explanation).toBe(
      'Policy "d-maybe" denies write on "repo-core" to "g-team" (u-dana → g-team) only when its "time_window" condition holds, ' +
        "which PermitGraph does not evaluate.",
    );
  });

  it("a conditional deny is UNKNOWN only at levels an unconditional allow reaches", () => {
    const graph = graphWith([allow("a-firm", "u-dana", "write"), deny("d-maybe", "u-dana", "admin", when("mfa"))]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "admin").reason).toBe("NO_MATCHING_ALLOW");
    const write = evaluateAccess(graph, "u-dana", "repo-core", "write");
    expect(write).toMatchObject({ decision: "ALLOW", reason: "ALLOWED", decidedBy: ["a-firm"] });
    expect(write.statements.map((s) => s.id)).toEqual(["a-firm"]);
    const both = graphWith([allow("a-firm", "u-dana", "admin"), deny("d-maybe", "u-dana", "admin", when("mfa"))]);
    expect(evaluateAccess(both, "u-dana", "repo-core", "admin")).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_DENY" });
  });

  it("several conditional statements: all decide, the first by id explains", () => {
    const graph = graphWith([
      allow("a-z", "u-dana", "read", when("ip_range")),
      allow("a-b", "g-org", "admin", when("ip_range")),
      allow("a-m", "g-team", "write", when("mfa")),
    ]);
    const result = evaluateAccess(graph, "u-dana", "repo-core", "read");
    expect(result).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_ALLOW", decidedBy: ["a-b", "a-m", "a-z"] });
    expect(result.explanation).toContain('Only policy "a-b"');
  });

  it("duplicate conditional statements with different ids are both reported", () => {
    const graph = graphWith([deny("d-2", "u-dana", "write", when("time_window")), deny("d-1", "u-dana", "write", when("time_window"))], [
      { subject: "u-dana", resource: "repo-core", permission: "write" },
    ]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "write").decidedBy).toEqual(["d-1", "d-2"]);
  });

  it("several unconditional denies are all listed in id order", () => {
    const graph = graphWith([deny("d-team", "g-team", "write"), deny("d-dana", "u-dana", "admin"), deny("d-org", "g-org", "read")]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "admin").decidedBy).toEqual(["d-dana", "d-org", "d-team"]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "write").decidedBy).toEqual(["d-org", "d-team"]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "read").decidedBy).toEqual(["d-org"]);
  });

  it("a grant and an allow statement: the grant explains and no statement is credited", () => {
    const graph = graphWith([allow("a", "u-dana", "write")], [{ subject: "g-team", resource: "repo-core", permission: "write" }]);
    const result = evaluateAccess(graph, "u-dana", "repo-core", "write");
    expect(result).toMatchObject({ decision: "ALLOW", decidedBy: [] });
    expect(result.statements.map((s) => s.id)).toEqual(["a"]);
    expect(result.explanation).toBe('"u-dana" has write on "repo-core" through a grant to "g-team" (u-dana → g-team).');
  });

  it("a conditional allow does not matter when a grant already gives the level", () => {
    const graph = graphWith([allow("a-maybe", "u-dana", "admin", when("ip_range"))], [{ subject: "u-dana", resource: "repo-core", permission: "write" }]);
    expect(evaluateAccess(graph, "u-dana", "repo-core", "write")).toMatchObject({ decision: "ALLOW", reason: "ALLOWED", decidedBy: [] });
    expect(evaluateAccess(graph, "u-dana", "repo-core", "admin")).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_ALLOW" });
  });

  it("a subject with no memberships only sees its own statements", () => {
    const graph = graphWith([deny("d-org", "g-org", "read"), allow("a-bot", "svc-bot", "read")]);
    expect(evaluateAccess(graph, "svc-bot", "repo-core", "read")).toMatchObject({ decision: "ALLOW", decidedBy: ["a-bot"] });
  });
});
