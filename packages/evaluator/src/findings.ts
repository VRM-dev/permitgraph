import type { AccessGraph } from "./graph.js";
import { PERMISSIONS } from "./model.js";
import type { Grant, Permission, PrincipalKind } from "./model.js";
import { grantEdgeId } from "./normalize.js";

/**
 * Broad-grant findings: grants that reach many principals, with the evidence
 * a reviewer needs to decide whether that is intended. A finding is a prompt
 * to look, never a verdict; every one names the rule that raised it and the
 * assumptions that rule depends on.
 */

export type FindingSeverity = "high" | "medium" | "low";

export type FindingRuleId = "PG-F001" | "PG-F002";

export type FindingAssumptionId =
  | "SNAPSHOT_MEMBERSHIP_ONLY"
  | "THRESHOLDS_ARE_CONFIGURABLE"
  | "CONDITIONS_NOT_EVALUATED"
  | "USAGE_NOT_KNOWN"
  | "ALLOW_STATEMENTS_NOT_CHECKED";

export interface FindingAssumption {
  id: FindingAssumptionId;
  text: string;
}

export interface FindingRule {
  id: FindingRuleId;
  /** Short name used in lists. */
  name: string;
  /** What the rule flags, with the thresholds in force. */
  description: string;
  assumptions: FindingAssumptionId[];
}

export const FINDING_ASSUMPTIONS: readonly FindingAssumption[] = [
  {
    id: "SNAPSHOT_MEMBERSHIP_ONLY",
    text:
      "The audience is counted from the snapshot's membership edges, followed transitively. " +
      "Identities or nested groups the snapshot does not list are not counted.",
  },
  {
    id: "THRESHOLDS_ARE_CONFIGURABLE",
    text: "\"Broad\" means the thresholds given with the report; they are a starting point, not an organisation's policy.",
  },
  {
    id: "CONDITIONS_NOT_EVALUATED",
    text:
      "Deny statements with conditions are counted separately and never assumed to apply, " +
      "because PermitGraph does not evaluate conditions.",
  },
  {
    id: "USAGE_NOT_KNOWN",
    text:
      "The snapshot has no record of who uses the access, so a broad grant may be intended " +
      "(e.g. a handbook everyone reads). A reviewer decides.",
  },
  {
    id: "ALLOW_STATEMENTS_NOT_CHECKED",
    text: "Only grants are checked; allow policy statements that reach many principals are not reported by these rules.",
  },
];

export interface FindingOptions {
  /** A grant is broad when it reaches at least this many principals (default 10). */
  minPrincipals?: number | undefined;
  /** …and at least this share of all principals in the snapshot, 0–1 (default 0.25). */
  minShare?: number | undefined;
  /** An admin grant is flagged when it reaches at least this many principals (default 5). */
  adminMinPrincipals?: number | undefined;
  /** Principals listed as samples per finding, 0–100 (default 10). */
  maxSamples?: number | undefined;
}

export interface ResolvedFindingOptions {
  minPrincipals: number;
  minShare: number;
  adminMinPrincipals: number;
  maxSamples: number;
}

export const DEFAULT_FINDING_OPTIONS: ResolvedFindingOptions = {
  minPrincipals: 10,
  minShare: 0.25,
  adminMinPrincipals: 5,
  maxSamples: 10,
};

/** One principal the grant reaches, with the shortest membership chain to the grant's subject. */
export interface AudienceSample {
  principal: string;
  kind: PrincipalKind;
  /** Principal first, grant subject last (just the principal for a direct grant). */
  via: string[];
  /** True when another grant on the same resource gives the principal this permission or more. */
  coveredElsewhere: boolean;
}

export interface FindingEvidence {
  /** Principals the grant reaches through memberships. */
  principals: number;
  users: number;
  services: number;
  /** principals ÷ all principals in the snapshot, rounded to 4 decimals. */
  share: number;
  totalPrincipals: number;
  /** Groups between the principals and the grant subject, the subject included when it is a group. */
  groupsTraversed: number;
  /** Longest of the shortest membership chains, in edges (0 for a direct grant). */
  maxDepth: number;
  /**
   * Principals with no other grant on the resource at this permission or
   * more: they would lose it if the grant were removed (grants only).
   */
  reliantPrincipals: number;
  /** Principals another grant on the resource already covers. */
  coveredElsewhere: number;
  /** Principals an unconditional deny statement on the resource keeps from using this permission. */
  deniedByPolicy: number;
  /** Principals a conditional deny statement might keep from using it (not evaluated). */
  conditionallyDenied: number;
  /** Up to `maxSamples` principals, reliant ones first, then by id. */
  samples: AudienceSample[];
}

export interface Finding {
  /** Stable id: rule id and the grant's edge id. */
  id: string;
  ruleId: FindingRuleId;
  severity: FindingSeverity;
  grant: Grant;
  /** Edge id of the grant in the normalized graph. */
  grantEdgeId: string;
  /** One sentence a reviewer can read on its own. */
  summary: string;
  evidence: FindingEvidence;
  /** Ids from `FindingReport.assumptions` this finding depends on (its rule's). */
  assumptions: FindingAssumptionId[];
}

export interface FindingReport {
  options: ResolvedFindingOptions;
  /** The rules that ran, with descriptions filled in with the thresholds. */
  rules: FindingRule[];
  assumptions: FindingAssumption[];
  /** Highest severity first, then widest audience, then by id. */
  findings: Finding[];
  summary: {
    grantsChecked: number;
    findings: number;
    bySeverity: Record<FindingSeverity, number>;
    byRule: Record<FindingRuleId, number>;
  };
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

const BROAD_SEVERITY: Record<Permission, FindingSeverity> = { admin: "high", write: "medium", read: "low" };

function describeRules(o: ResolvedFindingOptions): FindingRule[] {
  return [
    {
      id: "PG-F001",
      name: "Broad audience",
      description:
        `A grant reaches at least ${o.minPrincipals} principals and at least ${formatShare(o.minShare)} of all principals ` +
        `through group membership. Severity follows the permission: admin high, write medium, read low.`,
      assumptions: ["SNAPSHOT_MEMBERSHIP_ONLY", "THRESHOLDS_ARE_CONFIGURABLE", "USAGE_NOT_KNOWN", "ALLOW_STATEMENTS_NOT_CHECKED"],
    },
    {
      id: "PG-F002",
      name: "Admin for many",
      description: `An admin grant reaches at least ${o.adminMinPrincipals} principals. Severity high.`,
      assumptions: ["SNAPSHOT_MEMBERSHIP_ONLY", "THRESHOLDS_ARE_CONFIGURABLE", "USAGE_NOT_KNOWN", "ALLOW_STATEMENTS_NOT_CHECKED"],
    },
  ];
}

export function resolveFindingOptions(options: FindingOptions = {}): ResolvedFindingOptions {
  const d = DEFAULT_FINDING_OPTIONS;
  const o: ResolvedFindingOptions = {
    minPrincipals: options.minPrincipals ?? d.minPrincipals,
    minShare: options.minShare ?? d.minShare,
    adminMinPrincipals: options.adminMinPrincipals ?? d.adminMinPrincipals,
    maxSamples: options.maxSamples ?? d.maxSamples,
  };
  checkInteger("minPrincipals", o.minPrincipals, 1, Number.MAX_SAFE_INTEGER);
  checkInteger("adminMinPrincipals", o.adminMinPrincipals, 1, Number.MAX_SAFE_INTEGER);
  checkInteger("maxSamples", o.maxSamples, 0, 100);
  if (typeof o.minShare !== "number" || !Number.isFinite(o.minShare) || o.minShare < 0 || o.minShare > 1) {
    throw new RangeError(`minShare must be a number from 0 to 1, got ${String(o.minShare)}`);
  }
  return o;
}

/**
 * Checks every grant in the graph against the broad-grant rules. Pure and
 * deterministic: the same graph and options give the same report, whatever
 * the order of the snapshot's arrays. Policy statements only feed the
 * `deniedByPolicy`/`conditionallyDenied` evidence.
 */
export function findBroadGrants(graph: AccessGraph, options: FindingOptions = {}): FindingReport {
  const o = resolveFindingOptions(options);
  const rules = describeRules(o);
  const ruleById = new Map(rules.map((r) => [r.id, r]));
  const totalPrincipals = graph.principals.size;
  const audiences = new Map<string, Map<string, string[]>>();
  const audienceOf = (subject: string) => {
    let audience = audiences.get(subject);
    if (!audience) {
      audience = reachedPrincipals(graph, subject);
      audiences.set(subject, audience);
    }
    return audience;
  };
  // Audience facts that only depend on the subject, shared by its grants.
  const stats = new Map<string, AudienceStats>();
  const statsOf = (subject: string) => {
    let s = stats.get(subject);
    if (!s) {
      s = audienceStats(graph, audienceOf(subject));
      stats.set(subject, s);
    }
    return s;
  };

  const findings: Finding[] = [];
  let grantsChecked = 0;
  const resources = [...graph.grantsOn.keys()].sort(compare);
  for (const resource of resources) {
    const grants = [...graph.grantsOn.get(resource)!].sort(compareGrants);
    for (const grant of grants) {
      grantsChecked += 1;
      const audience = audienceOf(grant.subject);
      const count = audience.size;
      const share = totalPrincipals === 0 ? 0 : count / totalPrincipals;
      const matched: Array<{ ruleId: FindingRuleId; severity: FindingSeverity }> = [];
      if (count >= o.minPrincipals && share >= o.minShare) {
        matched.push({ ruleId: "PG-F001", severity: BROAD_SEVERITY[grant.permission] });
      }
      if (grant.permission === "admin" && count >= o.adminMinPrincipals) {
        matched.push({ ruleId: "PG-F002", severity: "high" });
      }
      if (matched.length === 0) continue;

      const evidence = buildEvidence(graph, grant, audience, grants, audienceOf, statsOf, totalPrincipals, o.maxSamples);
      const edgeId = grantEdgeId(grant.subject, grant.resource, grant.permission);
      for (const { ruleId, severity } of matched) {
        findings.push({
          id: `${ruleId}:${edgeId}`,
          ruleId,
          severity,
          grant: { ...grant },
          grantEdgeId: edgeId,
          summary: summarize(ruleId, grant, evidence),
          evidence,
          assumptions: [...ruleById.get(ruleId)!.assumptions],
        });
      }
    }
  }

  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      b.evidence.principals - a.evidence.principals ||
      compare(a.id, b.id),
  );

  const bySeverity: Record<FindingSeverity, number> = { high: 0, medium: 0, low: 0 };
  const byRule: Record<FindingRuleId, number> = { "PG-F001": 0, "PG-F002": 0 };
  for (const f of findings) {
    bySeverity[f.severity] += 1;
    byRule[f.ruleId] += 1;
  }

  return {
    options: o,
    rules,
    assumptions: FINDING_ASSUMPTIONS.map((a) => ({ ...a })),
    findings,
    summary: { grantsChecked, findings: findings.length, bySeverity, byRule },
  };
}

interface AudienceStats {
  users: number;
  services: number;
  maxDepth: number;
  groupsTraversed: number;
}

function audienceStats(graph: AccessGraph, audience: ReadonlyMap<string, string[]>): AudienceStats {
  let users = 0;
  let services = 0;
  let maxDepth = 0;
  const groups = new Set<string>();
  for (const [principal, via] of audience) {
    if (graph.principals.get(principal)!.kind === "service") services += 1;
    else users += 1;
    maxDepth = Math.max(maxDepth, via.length - 1);
    for (const node of via) if (graph.groups.has(node)) groups.add(node);
  }
  return { users, services, maxDepth, groupsTraversed: groups.size };
}

/** Adds every principal in both audiences to `target`, walking the smaller one. */
function addShared(
  target: Set<string>,
  audience: ReadonlyMap<string, string[]>,
  other: ReadonlyMap<string, string[]>,
): void {
  const [small, large] = other.size < audience.size ? [other, audience] : [audience, other];
  for (const principal of small.keys()) if (large.has(principal)) target.add(principal);
}

function buildEvidence(
  graph: AccessGraph,
  grant: Grant,
  audience: Map<string, string[]>,
  grantsOnResource: readonly Grant[],
  audienceOf: (subject: string) => Map<string, string[]>,
  statsOf: (subject: string) => AudienceStats,
  totalPrincipals: number,
  maxSamples: number,
): FindingEvidence {
  const level = PERMISSIONS.indexOf(grant.permission);

  const covered = new Set<string>();
  for (const other of grantsOnResource) {
    if (other === grant || PERMISSIONS.indexOf(other.permission) < level) continue;
    addShared(covered, audience, audienceOf(other.subject));
  }

  // A deny covers its level and the stronger ones, so it blocks this grant's
  // permission when its own level is the same or weaker.
  const denied = new Set<string>();
  const maybeDenied = new Set<string>();
  for (const statement of graph.policiesOn.get(grant.resource) ?? []) {
    if (statement.effect !== "deny" || PERMISSIONS.indexOf(statement.permission) > level) continue;
    addShared(statement.condition === undefined ? denied : maybeDenied, audience, audienceOf(statement.subject));
  }
  for (const principal of denied) maybeDenied.delete(principal);

  const { users, services, maxDepth, groupsTraversed } = statsOf(grant.subject);

  // The audience is in principal id order, so reliant principals in that
  // order followed by covered ones is the sample order without sorting.
  const samples: AudienceSample[] = [];
  for (const wantCovered of [false, true]) {
    for (const [principal, via] of audience) {
      if (samples.length >= maxSamples) break;
      if (covered.has(principal) !== wantCovered) continue;
      samples.push({ principal, kind: graph.principals.get(principal)!.kind, via, coveredElsewhere: wantCovered });
    }
  }

  return {
    principals: audience.size,
    users,
    services,
    share: totalPrincipals === 0 ? 0 : Math.round((audience.size / totalPrincipals) * 10_000) / 10_000,
    totalPrincipals,
    groupsTraversed,
    maxDepth,
    reliantPrincipals: audience.size - covered.size,
    coveredElsewhere: covered.size,
    deniedByPolicy: denied.size,
    conditionallyDenied: maybeDenied.size,
    samples,
  };
}

/**
 * Every principal that `subject` reaches downwards through membership,
 * each with a shortest chain from the principal up to `subject`. Members
 * are visited in id order, so chains do not depend on input order, and
 * membership cycles are visited once.
 */
function reachedPrincipals(graph: AccessGraph, subject: string): Map<string, string[]> {
  const reached = new Map<string, string[]>();
  if (graph.principals.has(subject)) {
    reached.set(subject, [subject]);
    return reached;
  }
  // chain from the node up to the subject
  const chains = new Map<string, string[]>([[subject, [subject]]]);
  const queue = [subject];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    const chain = chains.get(node)!;
    const members = [...(graph.membersOf.get(node) ?? [])].sort(compare);
    for (const member of members) {
      if (chains.has(member)) continue;
      const memberChain = [member, ...chain];
      chains.set(member, memberChain);
      if (graph.principals.has(member)) reached.set(member, memberChain);
      else queue.push(member);
    }
  }
  return new Map([...reached.entries()].sort(([a], [b]) => compare(a, b)));
}

function summarize(ruleId: FindingRuleId, grant: Grant, e: FindingEvidence): string {
  const who = `"${grant.subject}"`;
  const reach = `${e.principals} principal${e.principals === 1 ? "" : "s"} (${formatShare(e.share)} of ${e.totalPrincipals})`;
  const reliance =
    e.reliantPrincipals === e.principals
      ? "none of them has another grant for it"
      : e.reliantPrincipals === 0
        ? "every one of them has another grant for it"
        : `${e.reliantPrincipals} of them have no other grant for it`;
  const head =
    ruleId === "PG-F002"
      ? `Admin on "${grant.resource}" granted to ${who} reaches ${reach}`
      : `${capitalize(grant.permission)} on "${grant.resource}" granted to ${who} reaches ${reach}`;
  return `${head}; ${reliance}.`;
}

function formatShare(share: number): string {
  return `${Math.round(share * 1000) / 10}%`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function checkInteger(name: string, value: unknown, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}, got ${String(value)}`);
  }
}

function compareGrants(a: Grant, b: Grant): number {
  return compare(a.subject, b.subject) || PERMISSIONS.indexOf(a.permission) - PERMISSIONS.indexOf(b.permission);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
