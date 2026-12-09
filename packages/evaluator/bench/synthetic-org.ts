/**
 * Deterministic synthetic organizations for benchmarks and scale tests.
 *
 * The same options always give the same snapshot (a seeded PRNG, no clock,
 * no `Math.random`), so a benchmark run can be repeated on another machine
 * and the graph sizes recorded in `docs/evaluator/performance.md` stay
 * reproducible. Every generated snapshot is valid: ids are unique across
 * kinds and every edge points at a node that exists.
 *
 * Shape: departments (root groups) split into nested teams down to
 * `nestingDepth` levels, some teams belonging to a second parent (diamonds)
 * and a few membership cycles; users sit in one to three teams, service
 * accounts in one; resources get grants from teams and departments, a few
 * direct grants, company-wide read grants and allow/deny statements, some of
 * them conditional.
 */
import type {
  Grant,
  GraphSnapshot,
  Group,
  MembershipEdge,
  Permission,
  PolicyStatement,
  Principal,
  Resource,
} from "../src/model.js";

export interface SyntheticOrgOptions {
  seed: number;
  users: number;
  services: number;
  groups: number;
  resources: number;
  /** Levels of groups below and including the departments, 1–30. */
  nestingDepth: number;
  /** Share of non-root groups that also belong to a second parent, 0–1. */
  diamondShare: number;
  /** Membership cycles added between a team and one of its ancestors. */
  cycles: number;
  /** Average grants per resource (from groups and principals), ≥ 0. */
  grantsPerResource: number;
  /** Share of resources with policy statements, 0–1. */
  policyShare: number;
}

export interface SyntheticOrg {
  options: SyntheticOrgOptions;
  snapshot: GraphSnapshot;
  /** Group ids per level, departments first. */
  levels: string[][];
}

export const SYNTHETIC_SIZES = {
  small: {
    seed: 11,
    users: 1_000,
    services: 100,
    groups: 150,
    resources: 300,
    nestingDepth: 4,
    diamondShare: 0.05,
    cycles: 2,
    grantsPerResource: 3,
    policyShare: 0.1,
  },
  medium: {
    seed: 22,
    users: 5_000,
    services: 500,
    groups: 700,
    resources: 2_000,
    nestingDepth: 6,
    diamondShare: 0.05,
    cycles: 4,
    grantsPerResource: 3,
    policyShare: 0.1,
  },
  /**
   * Up to the API import limits for principals and groups (10,000 each)
   * while staying under the membership (50,000) and grant (100,000) limits
   * and the 8 MiB body limit.
   */
  large: {
    seed: 33,
    users: 9_000,
    services: 1_000,
    groups: 2_500,
    resources: 6_000,
    nestingDepth: 8,
    diamondShare: 0.05,
    cycles: 8,
    grantsPerResource: 4,
    policyShare: 0.1,
  },
} as const satisfies Record<string, SyntheticOrgOptions>;

export type SyntheticSize = keyof typeof SYNTHETIC_SIZES;

/** mulberry32: small, fast and good enough for test data. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function check(name: string, value: number, min: number, max: number, integer = true): void {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new RangeError(`${name} must be ${integer ? "an integer " : ""}from ${min} to ${max}, got ${String(value)}`);
  }
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

const RESOURCE_KINDS = ["repository", "bucket", "database", "service"] as const;

export function generateSyntheticOrg(options: SyntheticOrgOptions): SyntheticOrg {
  check("seed", options.seed, 0, 2 ** 32 - 1);
  check("users", options.users, 1, 1_000_000);
  check("services", options.services, 0, 1_000_000);
  check("nestingDepth", options.nestingDepth, 1, 30);
  check("groups", options.groups, options.nestingDepth, 1_000_000);
  check("resources", options.resources, 1, 1_000_000);
  check("diamondShare", options.diamondShare, 0, 1, false);
  check("cycles", options.cycles, 0, 1_000);
  check("grantsPerResource", options.grantsPerResource, 0, 100, false);
  check("policyShare", options.policyShare, 0, 1, false);

  const random = prng(options.seed);
  const int = (n: number): number => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const width = String(Math.max(options.users, options.services, options.groups, options.resources)).length;

  const principals: Principal[] = [];
  for (let i = 0; i < options.users; i++) {
    principals.push({ id: `u-${pad(i, width)}`, kind: "user", displayName: `User ${i}` });
  }
  for (let i = 0; i < options.services; i++) {
    principals.push({ id: `svc-${pad(i, width)}`, kind: "service", displayName: `Service account ${i}` });
  }

  // Groups per level grow geometrically: few departments, many small teams.
  const depth = options.nestingDepth;
  const weights = Array.from({ length: depth }, (_, level) => 2 ** level);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const perLevel = weights.map((w) => Math.max(1, Math.floor((options.groups * w) / totalWeight)));
  perLevel[depth - 1]! += options.groups - perLevel.reduce((a, b) => a + b, 0);
  if (perLevel[depth - 1]! < 1) throw new RangeError("groups is too small for nestingDepth");

  const groups: Group[] = [];
  const levels: string[][] = [];
  const memberships: MembershipEdge[] = [];
  const parentOf = new Map<string, string>();
  let groupIndex = 0;
  for (let level = 0; level < depth; level++) {
    const ids: string[] = [];
    for (let i = 0; i < perLevel[level]!; i++) {
      const id = `g-${pad(groupIndex++, width)}`;
      groups.push({ id, displayName: level === 0 ? `Department ${i}` : `Team ${groupIndex - 1}` });
      ids.push(id);
      if (level > 0) {
        const above = levels[level - 1]!;
        const parent = pick(above);
        parentOf.set(id, parent);
        memberships.push({ member: id, group: parent });
        if (above.length > 1 && random() < options.diamondShare) {
          let second = pick(above);
          if (second === parent) second = above[(above.indexOf(parent) + 1) % above.length]!;
          memberships.push({ member: id, group: second });
        }
      }
    }
    levels.push(ids);
  }

  // A cycle: an ancestor two or more levels up joins a team below it.
  const deepest = levels[depth - 1]!;
  const seenCycle = new Set<string>();
  for (let i = 0; i < options.cycles && depth >= 3; i++) {
    const team = pick(deepest);
    const grandparent = parentOf.get(parentOf.get(team)!)!;
    const key = `${grandparent}>${team}`;
    if (seenCycle.has(key)) continue;
    seenCycle.add(key);
    memberships.push({ member: grandparent, group: team });
  }

  // Users join one to three teams (mostly the deepest level), services one.
  const teams = levels.slice(1).flat();
  for (const principal of principals) {
    const count = principal.kind === "service" ? 1 : 1 + (random() < 0.5 ? 1 : 0) + (random() < 0.15 ? 1 : 0);
    const joined = new Set<string>();
    for (let i = 0; i < count; i++) {
      const pool = random() < 0.8 || teams.length === 0 ? deepest : teams;
      const group = pick(pool);
      if (joined.has(group)) continue;
      joined.add(group);
      memberships.push({ member: principal.id, group });
    }
  }

  const resources: Resource[] = [];
  for (let i = 0; i < options.resources; i++) {
    const kind = RESOURCE_KINDS[i % RESOURCE_KINDS.length]!;
    resources.push({ id: `res-${pad(i, width)}`, kind, displayName: `${kind} ${i}` });
  }

  // Grants: mostly teams, some departments, a few direct principal grants.
  // Read is the most common level, admin the rarest.
  const level = (): Permission => {
    const r = random();
    return r < 0.6 ? "read" : r < 0.9 ? "write" : "admin";
  };
  const grants: Grant[] = [];
  const grantKeys = new Set<string>();
  const addGrant = (subject: string, resource: string, permission: Permission): void => {
    const key = `${subject}|${resource}|${permission}`;
    if (grantKeys.has(key)) return;
    grantKeys.add(key);
    grants.push({ subject, resource, permission });
  };
  const departments = levels[0]!;
  for (const resource of resources) {
    const count = Math.floor(options.grantsPerResource) + (random() < options.grantsPerResource % 1 ? 1 : 0);
    for (let i = 0; i < count; i++) {
      const r = random();
      const subject = r < 0.75 ? pick(teams.length > 0 ? teams : departments) : r < 0.9 ? pick(departments) : pick(principals).id;
      addGrant(subject, resource.id, level());
    }
  }
  // Company-wide read on a handful of resources, so findings have work to do.
  for (let i = 0; i < Math.min(5, resources.length); i++) {
    const resource = resources[int(resources.length)]!.id;
    for (const department of departments) addGrant(department, resource, "read");
  }

  // Policy statements on a share of resources: allow or deny for a team,
  // a third of them conditional (the evaluator answers UNKNOWN for those).
  const policies: PolicyStatement[] = [];
  const conditionTypes = ["ip_range", "time_window", "mfa_age"] as const;
  for (const resource of resources) {
    if (random() >= options.policyShare) continue;
    const effect = random() < 0.5 ? "deny" : "allow";
    const statement: PolicyStatement = {
      id: `pol-${pad(policies.length, width)}`,
      effect,
      subject: pick(teams.length > 0 ? teams : departments),
      resource: resource.id,
      permission: effect === "deny" ? (random() < 0.5 ? "write" : "admin") : level(),
    };
    if (random() < 1 / 3) statement.condition = { type: pick(conditionTypes) };
    policies.push(statement);
  }

  return { options, snapshot: { principals, groups, memberships, resources, grants, policies }, levels };
}

export function generateSyntheticSize(size: SyntheticSize): SyntheticOrg {
  return generateSyntheticOrg(SYNTHETIC_SIZES[size]);
}
