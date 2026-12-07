import type { FindingRuleId, GraphSnapshot, Grant, MembershipEdge, PolicyStatement } from "../../src/index.js";

/**
 * Synthetic organisations for the broad-grant rules at their default
 * thresholds (10 principals and 25% for PG-F001, 5 principals for PG-F002).
 * All names are made up.
 *
 * `nearMisses` look broad at a glance (many groups, many edges, many grants,
 * a cycle, a diamond, a wide allow statement) but reach too few distinct
 * principals: a correct analyzer stays silent on every one of them.
 * `boundaries` sit exactly on a threshold, so the near misses cannot pass
 * just because the rules never fire.
 */
export interface FindingCase {
  name: string;
  /** Why someone might expect a finding here, and why there is none (or which one there is). */
  why: string;
  snapshot: GraphSnapshot;
  /** Expected findings as `<rule>:<grant edge id>`, in report order. */
  expected: string[];
}

interface Org {
  /** `count` users named `<prefix>-01`…, all members of `group` when given. */
  users: Array<{ prefix: string; count: number; group?: string }>;
  groups?: string[];
  memberships?: MembershipEdge[];
  resources?: string[];
  grants?: Grant[];
  policies?: PolicyStatement[];
}

function org(spec: Org): GraphSnapshot {
  const principals = [];
  const memberships: MembershipEdge[] = [];
  for (const { prefix, count, group } of spec.users) {
    for (let i = 1; i <= count; i += 1) {
      const id = `${prefix}-${String(i).padStart(2, "0")}`;
      principals.push({ id, kind: "user" as const });
      if (group) memberships.push({ member: id, group });
    }
  }
  return {
    principals,
    groups: (spec.groups ?? []).map((id) => ({ id })),
    memberships: [...memberships, ...(spec.memberships ?? [])],
    resources: (spec.resources ?? ["repo"]).map((id) => ({ id, kind: "repository" })),
    grants: spec.grants ?? [],
    ...(spec.policies ? { policies: spec.policies } : {}),
  };
}

const id = (rule: FindingRuleId, permission: string, subject: string, resource = "repo") =>
  `${rule}:grant:${permission}:${subject}->${resource}`;

const chainOfGroups = (n: number) => Array.from({ length: n }, (_, i) => `g-level-${String(i + 1).padStart(2, "0")}`);

export const nearMisses: FindingCase[] = [
  {
    name: "deep empty group tree",
    why: "The grant crosses 30 nested groups, but groups are not principals: only 3 users are reached.",
    snapshot: org({
      users: [{ prefix: "u-deep", count: 3, group: "g-level-30" }],
      groups: chainOfGroups(30),
      memberships: chainOfGroups(30)
        .slice(1)
        .map((group, i) => ({ member: group, group: chainOfGroups(30)[i]! })),
      grants: [{ subject: "g-level-01", resource: "repo", permission: "admin" }],
    }),
    expected: [],
  },
  {
    name: "diamond membership",
    why: "Each of 4 users is in two teams that both sit in g-top, so there are 8 chains but only 4 principals (admin needs 5).",
    snapshot: org({
      users: [{ prefix: "u-dual", count: 4, group: "g-team-a" }],
      groups: ["g-top", "g-team-a", "g-team-b"],
      memberships: [
        { member: "g-team-a", group: "g-top" },
        { member: "g-team-b", group: "g-top" },
        ...["01", "02", "03", "04"].map((n) => ({ member: `u-dual-${n}`, group: "g-team-b" })),
      ],
      grants: [{ subject: "g-top", resource: "repo", permission: "admin" }],
    }),
    expected: [],
  },
  {
    name: "membership cycle",
    why: "g-ring-a and g-ring-b contain each other; walking the cycle must not count the 4 users again.",
    snapshot: org({
      users: [{ prefix: "u-ring", count: 4, group: "g-ring-b" }],
      groups: ["g-ring-a", "g-ring-b"],
      memberships: [
        { member: "g-ring-a", group: "g-ring-b" },
        { member: "g-ring-b", group: "g-ring-a" },
      ],
      grants: [{ subject: "g-ring-a", resource: "repo", permission: "admin" }],
    }),
    expected: [],
  },
  {
    name: "grant to a small group inside a big one",
    why: "g-oncall (3 users) is a member of g-everyone (30 users); a grant to g-oncall reaches its members, never its parent's.",
    snapshot: org({
      users: [
        { prefix: "u-staff", count: 27, group: "g-everyone" },
        { prefix: "u-oncall", count: 3, group: "g-oncall" },
      ],
      groups: ["g-everyone", "g-oncall"],
      memberships: [{ member: "g-oncall", group: "g-everyone" }],
      grants: [{ subject: "g-oncall", resource: "repo", permission: "admin" }],
    }),
    expected: [],
  },
  {
    name: "many direct grants",
    why: "12 users each hold their own read grant: the resource is open to many, but every grant reaches one principal.",
    snapshot: org({
      users: [{ prefix: "u-direct", count: 12 }],
      grants: Array.from({ length: 12 }, (_, i) => ({
        subject: `u-direct-${String(i + 1).padStart(2, "0")}`,
        resource: "repo",
        permission: "read" as const,
      })),
    }),
    expected: [],
  },
  {
    name: "large group in a larger organisation",
    why: "g-sales has 12 users, above the 10-principal mark, but that is 20% of 60, below the 25% share.",
    snapshot: org({
      users: [
        { prefix: "u-sales", count: 12, group: "g-sales" },
        { prefix: "u-other", count: 48 },
      ],
      groups: ["g-sales"],
      grants: [{ subject: "g-sales", resource: "repo", permission: "write" }],
    }),
    expected: [],
  },
  {
    name: "one short of both thresholds",
    why: "9 of 9 principals is 100% but under 10 principals; an admin grant to 4 is under 5.",
    snapshot: org({
      users: [
        { prefix: "u-nine", count: 9, group: "g-nine" },
        { prefix: "u-four", count: 4, group: "g-four" },
      ],
      groups: ["g-nine", "g-four"],
      memberships: [],
      resources: ["repo", "repo-ops"],
      grants: [
        { subject: "g-nine", resource: "repo", permission: "read" },
        { subject: "g-four", resource: "repo-ops", permission: "admin" },
      ],
    }),
    expected: [],
  },
  {
    name: "wide allow statement, no grants",
    why: "An allow policy reaches all 30 users, but these rules check grants only (ALLOW_STATEMENTS_NOT_CHECKED).",
    snapshot: org({
      users: [{ prefix: "u-all", count: 30, group: "g-all" }],
      groups: ["g-all"],
      policies: [{ id: "allow-all-admin", effect: "allow", subject: "g-all", resource: "repo", permission: "admin" }],
    }),
    expected: [],
  },
  {
    name: "many small grants on one resource",
    why: "Six teams of 3 each hold write on the same repo: 18 users can write, but no single grant reaches 10 (findings are per grant).",
    snapshot: org({
      users: ["a", "b", "c", "d", "e", "f"].map((t) => ({ prefix: `u-team-${t}`, count: 3, group: `g-team-${t}` })),
      groups: ["a", "b", "c", "d", "e", "f"].map((t) => `g-team-${t}`),
      grants: ["a", "b", "c", "d", "e", "f"].map((t) => ({
        subject: `g-team-${t}`,
        resource: "repo",
        permission: "write" as const,
      })),
    }),
    expected: [],
  },
];

export const boundaries: FindingCase[] = [
  {
    name: "exactly 10 principals and 25%",
    why: "Both PG-F001 thresholds are inclusive.",
    snapshot: org({
      users: [
        { prefix: "u-ten", count: 10, group: "g-ten" },
        { prefix: "u-rest", count: 30 },
      ],
      groups: ["g-ten"],
      grants: [{ subject: "g-ten", resource: "repo", permission: "read" }],
    }),
    expected: [id("PG-F001", "read", "g-ten")],
  },
  {
    name: "exactly 5 admins through a cycle and a diamond",
    why: "The PG-F002 threshold is inclusive; one more user in the cycle case above is enough.",
    snapshot: org({
      users: [{ prefix: "u-ring", count: 5, group: "g-ring-b" }],
      groups: ["g-ring-a", "g-ring-b", "g-side"],
      memberships: [
        { member: "g-ring-a", group: "g-ring-b" },
        { member: "g-ring-b", group: "g-ring-a" },
        { member: "g-side", group: "g-ring-a" },
        { member: "u-ring-01", group: "g-side" },
      ],
      grants: [{ subject: "g-ring-a", resource: "repo", permission: "admin" }],
    }),
    expected: [id("PG-F002", "admin", "g-ring-a")],
  },
  {
    name: "broad grant everyone is denied",
    why: "An unconditional deny makes the grant unusable, but findings cover grants: it is reported with deniedByPolicy so a reviewer can close it.",
    snapshot: org({
      users: [{ prefix: "u-all", count: 12, group: "g-all" }],
      groups: ["g-all"],
      grants: [{ subject: "g-all", resource: "repo", permission: "read" }],
      policies: [{ id: "deny-all-read", effect: "deny", subject: "g-all", resource: "repo", permission: "read" }],
    }),
    expected: [id("PG-F001", "read", "g-all")],
  },
  {
    name: "broad grant fully covered by another",
    why: "Every reached user also holds write through g-writers, so removing the read grant changes nothing; it is still reported, with reliantPrincipals 0.",
    snapshot: org({
      users: [{ prefix: "u-all", count: 12, group: "g-all" }],
      groups: ["g-all", "g-writers"],
      memberships: [{ member: "g-all", group: "g-writers" }],
      grants: [
        { subject: "g-all", resource: "repo", permission: "read" },
        { subject: "g-writers", resource: "repo", permission: "write" },
      ],
    }),
    expected: [id("PG-F001", "write", "g-writers"), id("PG-F001", "read", "g-all")],
  },
];
