import { evaluateAccess } from "./decide.js";
import { buildGraph, policyProblems } from "./graph.js";
import type { AccessGraph } from "./graph.js";
import { PERMISSIONS } from "./model.js";
import { measureNesting } from "./nesting.js";
import type { Grant, GraphSnapshot, MembershipEdge, NodeKind, Permission, PolicyStatement } from "./model.js";
import type { AccessDecision, Decision, DecisionReason } from "./decide.js";

/**
 * One edit in a change proposal. Proposals only change edges and policy
 * statements; the nodes of the snapshot stay as they are.
 */
export type ChangeOperation =
  | { op: "remove_membership"; member: string; group: string }
  | { op: "add_membership"; member: string; group: string }
  | { op: "remove_grant"; subject: string; resource: string; permission: Permission }
  | { op: "add_grant"; subject: string; resource: string; permission: Permission }
  | { op: "remove_policy"; id: string }
  | { op: "add_policy"; policy: PolicyStatement };

export const CHANGE_OPERATIONS = [
  "remove_membership",
  "add_membership",
  "remove_grant",
  "add_grant",
  "remove_policy",
  "add_policy",
] as const satisfies ReadonlyArray<ChangeOperation["op"]>;

export type ProposalErrorCode =
  /** The proposal lists no changes. */
  | "EMPTY_PROPOSAL"
  /** A removal names a membership, grant or policy that is not there (at that point of the proposal). */
  | "CHANGE_TARGET_MISSING"
  /** An addition repeats a membership, grant or policy id that is already there. */
  | "CHANGE_ALREADY_PRESENT"
  /** An addition would make the snapshot invalid (unknown ids, permission, effect, condition). */
  | "INVALID_CHANGE"
  /** The resulting snapshot nests groups deeper than `SimulateOptions.maxNestingDepth`. */
  | "NESTING_TOO_DEEP";

export class ProposalError extends Error {
  readonly code: ProposalErrorCode;
  /** Index of the offending change, or -1 for the proposal as a whole. */
  readonly index: number;

  constructor(code: ProposalErrorCode, index: number, message: string) {
    super(message);
    this.name = "ProposalError";
    this.code = code;
    this.index = index;
  }
}

/**
 * Applies `changes` in order to a copy of `snapshot` and returns the
 * resulting snapshot; the input is never modified. Each change is checked
 * against the state left by the changes before it, so a proposal can remove
 * a grant and add a narrower one in the same list. Throws `ProposalError`
 * naming the first change that does not apply.
 */
export function applyChanges(snapshot: GraphSnapshot, changes: readonly ChangeOperation[]): GraphSnapshot {
  if (changes.length === 0) throw new ProposalError("EMPTY_PROPOSAL", -1, "A proposal needs at least one change");
  // Rejects invalid snapshots up front, so problems below come from the changes.
  const graph = buildGraph(snapshot);
  const kinds = new Map<string, NodeKind>();
  for (const id of [...graph.principals.keys(), ...graph.groups.keys(), ...graph.resources.keys()]) kinds.set(id, graph.kindOf(id)!);
  const kindOf = (id: string): NodeKind | undefined => kinds.get(id);

  const memberships = new Map<string, MembershipEdge>();
  for (const m of snapshot.memberships) memberships.set(membershipKey(m), { member: m.member, group: m.group });
  const grants = new Map<string, Grant>();
  for (const g of snapshot.grants ?? []) grants.set(grantKey(g), { subject: g.subject, resource: g.resource, permission: g.permission });
  const policies = new Map<string, PolicyStatement>();
  for (const p of graph.policies.values()) policies.set(p.id, p);

  changes.forEach((change, index) => {
    const at = `Change ${index + 1} (${change.op})`;
    switch (change.op) {
      case "remove_membership": {
        if (!memberships.delete(membershipKey(change))) {
          throw new ProposalError("CHANGE_TARGET_MISSING", index, `${at}: "${change.member}" is not a direct member of "${change.group}"`);
        }
        return;
      }
      case "add_membership": {
        if (kindOf(change.group) !== "group") {
          throw new ProposalError("INVALID_CHANGE", index, `${at}: "${change.group}" is not a group in this snapshot`);
        }
        const memberKind = kindOf(change.member);
        if (memberKind !== "principal" && memberKind !== "group") {
          throw new ProposalError("INVALID_CHANGE", index, `${at}: "${change.member}" is not a principal or group in this snapshot`);
        }
        if (change.member === change.group) {
          throw new ProposalError("INVALID_CHANGE", index, `${at}: a group cannot be a member of itself`);
        }
        const key = membershipKey(change);
        if (memberships.has(key)) {
          throw new ProposalError("CHANGE_ALREADY_PRESENT", index, `${at}: "${change.member}" is already a direct member of "${change.group}"`);
        }
        memberships.set(key, { member: change.member, group: change.group });
        return;
      }
      case "remove_grant": {
        if (!grants.delete(grantKey(change))) {
          throw new ProposalError(
            "CHANGE_TARGET_MISSING",
            index,
            `${at}: "${change.subject}" holds no direct ${change.permission} grant on "${change.resource}"`,
          );
        }
        return;
      }
      case "add_grant": {
        const subjectKind = kindOf(change.subject);
        if (subjectKind !== "principal" && subjectKind !== "group") {
          throw new ProposalError("INVALID_CHANGE", index, `${at}: "${change.subject}" is not a principal or group in this snapshot`);
        }
        if (kindOf(change.resource) !== "resource") {
          throw new ProposalError("INVALID_CHANGE", index, `${at}: "${change.resource}" is not a resource in this snapshot`);
        }
        if (!(PERMISSIONS as readonly string[]).includes(change.permission)) {
          throw new ProposalError("INVALID_CHANGE", index, `${at}: unsupported permission "${String(change.permission)}"`);
        }
        const key = grantKey(change);
        if (grants.has(key)) {
          throw new ProposalError(
            "CHANGE_ALREADY_PRESENT",
            index,
            `${at}: "${change.subject}" already holds ${change.permission} on "${change.resource}"`,
          );
        }
        grants.set(key, { subject: change.subject, resource: change.resource, permission: change.permission });
        return;
      }
      case "remove_policy": {
        if (!policies.delete(change.id)) {
          throw new ProposalError("CHANGE_TARGET_MISSING", index, `${at}: there is no policy "${change.id}"`);
        }
        return;
      }
      case "add_policy": {
        const problems = policyProblems(change.policy, kinds, policies);
        const first = problems[0];
        if (first) {
          const code = first.code === "DUPLICATE_POLICY_ID" ? "CHANGE_ALREADY_PRESENT" : "INVALID_CHANGE";
          throw new ProposalError(code, index, `${at}: ${first.message}`);
        }
        policies.set(change.policy.id, change.policy);
        return;
      }
      default: {
        const op = (change as { op?: unknown }).op;
        throw new ProposalError("INVALID_CHANGE", index, `Change ${index + 1}: unsupported operation "${String(op)}"`);
      }
    }
  });

  const result: GraphSnapshot = {
    principals: snapshot.principals,
    groups: snapshot.groups,
    memberships: [...memberships.values()],
    resources: snapshot.resources,
    ...(snapshot.grants !== undefined || grants.size > 0 ? { grants: [...grants.values()] } : {}),
    ...(snapshot.policies !== undefined || policies.size > 0 ? { policies: [...policies.values()] } : {}),
  };
  // Every change was checked above; this is a guard against a missed case.
  buildGraph(result);
  return result;
}

/**
 * How access to one permission level changed:
 *
 * - `LOST`: allowed before, denied after.
 * - `GAINED`: denied before, allowed after.
 * - `RETAINED`: allowed before and after, but some of the grant paths or
 *   allow statements behind it are gone or new, so access now rests on
 *   other evidence (e.g. an alternate grant).
 * - `NOW_UNKNOWN`: allowed or denied before, UNKNOWN after (a conditional
 *   statement now decides).
 * - `NO_LONGER_UNKNOWN`: UNKNOWN before, allowed or denied after.
 */
export type ImpactChange = "LOST" | "GAINED" | "RETAINED" | "NOW_UNKNOWN" | "NO_LONGER_UNKNOWN";

export const IMPACT_CHANGES = ["LOST", "GAINED", "RETAINED", "NOW_UNKNOWN", "NO_LONGER_UNKNOWN"] as const satisfies readonly ImpactChange[];

export interface DecisionSummary {
  decision: Decision;
  reason: DecisionReason;
  explanation: string;
}

export interface ImpactRecord {
  /** A principal (user or service account). */
  subject: string;
  resource: string;
  permission: Permission;
  change: ImpactChange;
  before: DecisionSummary;
  after: DecisionSummary;
}

export interface ImpactReport {
  /** The snapshot the changes produce (the stored snapshot is never modified). */
  after: GraphSnapshot;
  /** What was compared: principals and resources the changes can reach, and decisions evaluated twice. */
  scope: { principals: number; resources: number; decisions: number };
  /** Totals per change kind, always complete, plus distinct principals with any record. */
  summary: Record<ImpactChange, number> & { affectedPrincipals: number };
  /** Ordered by subject, resource, then permission (weakest first); capped at `maxRecords`. */
  records: ImpactRecord[];
  totalRecords: number;
  truncated: boolean;
}

export interface SimulateOptions {
  /** Most records listed. Default 500. */
  maxRecords?: number;
  /**
   * Refuse proposals whose resulting snapshot nests groups deeper than this
   * (see `measureNesting`), before any decision is evaluated. Unset means
   * no limit.
   */
  maxNestingDepth?: number;
}

/**
 * Dry run of a change proposal: applies `changes` to a copy of `snapshot`
 * and compares every access decision the changes can affect, one record per
 * principal, resource and permission level whose outcome or evidence
 * changed. Distinguishes access lost from access retained through another
 * path. Nothing is stored or modified.
 *
 * Only pairs the changes can reach are evaluated: a principal whose
 * transitive groups changed is compared on the resources those groups hold
 * grants or statements on, and a principal that reaches the subject of a
 * changed grant or statement (before or after) is compared on that resource.
 */
export function simulateChange(
  snapshot: GraphSnapshot,
  changes: readonly ChangeOperation[],
  options: SimulateOptions = {},
): ImpactReport {
  const maxRecords = options.maxRecords ?? 500;
  const after = applyChanges(snapshot, changes);
  const beforeGraph = buildGraph(snapshot);
  const afterGraph = buildGraph(after);
  if (options.maxNestingDepth !== undefined) {
    const nesting = measureNesting(afterGraph.groups.keys(), afterGraph.groupsOf);
    if (nesting.depth > options.maxNestingDepth) {
      throw new ProposalError(
        "NESTING_TOO_DEEP",
        -1,
        `After these changes group nesting is ${nesting.depth} groups deep starting at "${nesting.deepestStart}"; the limit is ${options.maxNestingDepth}`,
      );
    }
  }

  const touched = touchedSubjectsByResource(changes, beforeGraph);
  const heldBefore = resourcesHeldBy(beforeGraph);
  const heldAfter = resourcesHeldBy(afterGraph);
  const pairs = new Map<string, Set<string>>();
  const resourcesInScope = new Set<string>();
  for (const principal of [...beforeGraph.principals.keys()].sort(compare)) {
    const reachBefore = closure(beforeGraph, principal);
    const reachAfter = closure(afterGraph, principal);
    const resources = new Set<string>();
    for (const node of reachBefore) if (!reachAfter.has(node)) for (const r of heldBefore.get(node) ?? []) resources.add(r);
    for (const node of reachAfter) if (!reachBefore.has(node)) for (const r of heldAfter.get(node) ?? []) resources.add(r);
    for (const [resource, subjects] of touched) {
      for (const subject of subjects) {
        if (reachBefore.has(subject) || reachAfter.has(subject)) {
          resources.add(resource);
          break;
        }
      }
    }
    if (resources.size > 0) {
      pairs.set(principal, resources);
      for (const r of resources) resourcesInScope.add(r);
    }
  }

  const records: ImpactRecord[] = [];
  let decisions = 0;
  for (const [subject, resources] of pairs) {
    for (const resource of [...resources].sort(compare)) {
      for (const permission of PERMISSIONS) {
        decisions++;
        const record = compareDecision(
          evaluateAccess(beforeGraph, subject, resource, permission, EVIDENCE),
          evaluateAccess(afterGraph, subject, resource, permission, EVIDENCE),
        );
        if (record) records.push(record);
      }
    }
  }

  const summary = { LOST: 0, GAINED: 0, RETAINED: 0, NOW_UNKNOWN: 0, NO_LONGER_UNKNOWN: 0, affectedPrincipals: 0 };
  const affected = new Set<string>();
  for (const r of records) {
    summary[r.change]++;
    affected.add(r.subject);
  }
  summary.affectedPrincipals = affected.size;

  return {
    after,
    scope: { principals: pairs.size, resources: resourcesInScope.size, decisions },
    summary,
    records: records.slice(0, maxRecords),
    totalRecords: records.length,
    truncated: records.length > maxRecords,
  };
}

/** resource id -> subjects of grants or statements the changes add or remove on it. */
function touchedSubjectsByResource(changes: readonly ChangeOperation[], before: AccessGraph): Map<string, Set<string>> {
  const touched = new Map<string, Set<string>>();
  const add = (resource: string, subject: string) => {
    const set = touched.get(resource);
    if (set) set.add(subject);
    else touched.set(resource, new Set([subject]));
  };
  for (const change of changes) {
    if (change.op === "add_grant" || change.op === "remove_grant") add(change.resource, change.subject);
    else if (change.op === "add_policy") add(change.policy.resource, change.policy.subject);
    else if (change.op === "remove_policy") {
      const policy = before.policies.get(change.id);
      if (policy) add(policy.resource, policy.subject);
    }
  }
  return touched;
}

/** The node and every group it reaches through memberships. */
function closure(graph: AccessGraph, node: string): Set<string> {
  const seen = new Set<string>([node]);
  const queue = [node];
  for (let i = 0; i < queue.length; i++) {
    for (const group of graph.groupsOf.get(queue[i]!) ?? []) {
      if (!seen.has(group)) {
        seen.add(group);
        queue.push(group);
      }
    }
  }
  return seen;
}

/** subject id -> resources it holds a grant or a statement on directly. */
function resourcesHeldBy(graph: AccessGraph): Map<string, Set<string>> {
  const held = new Map<string, Set<string>>();
  const add = (subject: string, resource: string) => {
    const set = held.get(subject);
    if (set) set.add(resource);
    else held.set(subject, new Set([resource]));
  };
  for (const [subject, grants] of graph.grantsHeldBy) for (const g of grants) add(subject, g.resource);
  for (const p of graph.policies.values()) add(p.subject, p.resource);
  return held;
}

/** Enough paths to tell whether the evidence changed on realistic graphs. */
const EVIDENCE = { maxPaths: 200 } as const;

/**
 * One record when the decision or, for access kept, its evidence changed;
 * null otherwise. Evidence is the set of grant paths plus the allow
 * statements that decided the outcome.
 */
function compareDecision(before: AccessDecision, after: AccessDecision): ImpactRecord | null {
  const change = classify(before, after);
  if (change === null) return null;
  return {
    subject: before.subject,
    resource: before.resource,
    permission: before.permission,
    change,
    before: summarize(before),
    after: summarize(after),
  };
}

function classify(before: AccessDecision, after: AccessDecision): ImpactChange | null {
  const b = before.decision;
  const a = after.decision;
  if (b === a) {
    if (b !== "ALLOW") return null;
    return sameEvidence(before, after) ? null : "RETAINED";
  }
  if (a === "UNKNOWN") return "NOW_UNKNOWN";
  if (b === "UNKNOWN") return "NO_LONGER_UNKNOWN";
  return a === "ALLOW" ? "GAINED" : "LOST";
}

function sameEvidence(before: AccessDecision, after: AccessDecision): boolean {
  if (before.grants.totalPaths !== after.grants.totalPaths) return false;
  if (before.grants.truncated !== after.grants.truncated) return false;
  const keys = (d: AccessDecision) => [
    ...d.grants.paths.map((p) => `path:${p.via.join(">")}>${p.grant.resource}:${p.grant.permission}`),
    ...d.statements.filter((s) => s.effect === "allow" && !s.conditional).map((s) => `policy:${s.id}`),
  ];
  const a = new Set(keys(after));
  const listed = keys(before);
  return listed.length === a.size && listed.every((k) => a.has(k));
}

function summarize(d: AccessDecision): DecisionSummary {
  return { decision: d.decision, reason: d.reason, explanation: d.explanation };
}

function membershipKey(m: { member: string; group: string }): string {
  return `${m.member}\u0000${m.group}`;
}

function grantKey(g: { subject: string; resource: string; permission: string }): string {
  return `${g.subject}\u0000${g.resource}\u0000${g.permission}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
