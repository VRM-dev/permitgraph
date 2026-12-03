import { PERMISSIONS, POLICY_EFFECTS } from "./model.js";
import type {
  Grant,
  Group,
  GraphSnapshot,
  MembershipEdge,
  NodeKind,
  PolicyStatement,
  Principal,
  Resource,
} from "./model.js";

export type GraphErrorCode =
  | "DUPLICATE_ID"
  | "UNKNOWN_MEMBER"
  | "UNKNOWN_GROUP"
  | "UNKNOWN_SUBJECT"
  | "UNKNOWN_RESOURCE"
  | "INVALID_PERMISSION"
  | "DUPLICATE_POLICY_ID"
  | "INVALID_EFFECT"
  | "INVALID_CONDITION";

export class GraphError extends Error {
  readonly code: GraphErrorCode;
  readonly ref: string;

  constructor(code: GraphErrorCode, ref: string, message: string) {
    super(message);
    this.name = "GraphError";
    this.code = code;
    this.ref = ref;
  }
}

/**
 * Indexed, read-only view of a snapshot. Node ids are unique across
 * principals, groups and resources so that edges are never ambiguous.
 */
export interface AccessGraph {
  readonly principals: ReadonlyMap<string, Principal>;
  readonly groups: ReadonlyMap<string, Group>;
  readonly resources: ReadonlyMap<string, Resource>;
  /** group id -> ids of its direct members, in input order */
  readonly membersOf: ReadonlyMap<string, readonly string[]>;
  /** member id -> ids of the groups it belongs to directly, in input order */
  readonly groupsOf: ReadonlyMap<string, readonly string[]>;
  /** resource id -> grants on it, duplicates removed, in input order */
  readonly grantsOn: ReadonlyMap<string, readonly Grant[]>;
  /** subject id -> grants it holds directly, duplicates removed, in input order */
  readonly grantsHeldBy: ReadonlyMap<string, readonly Grant[]>;
  /** policy id -> statement */
  readonly policies: ReadonlyMap<string, PolicyStatement>;
  /** resource id -> policy statements on it, in input order */
  readonly policiesOn: ReadonlyMap<string, readonly PolicyStatement[]>;
  kindOf(id: string): NodeKind | undefined;
}

export function buildGraph(snapshot: GraphSnapshot): AccessGraph {
  const kinds = new Map<string, NodeKind>();

  function register<T extends { id: string }>(items: readonly T[], kind: NodeKind): Map<string, T> {
    const index = new Map<string, T>();
    for (const item of items) {
      const existing = kinds.get(item.id);
      if (existing !== undefined) {
        throw new GraphError("DUPLICATE_ID", item.id, `Id "${item.id}" is used by more than one node (${existing}, ${kind})`);
      }
      kinds.set(item.id, kind);
      index.set(item.id, item);
    }
    return index;
  }

  const principals = register(snapshot.principals, "principal");
  const groups = register(snapshot.groups, "group");
  const resources = register(snapshot.resources, "resource");

  const membersOf = new Map<string, string[]>();
  const groupsOf = new Map<string, string[]>();
  const seen = new Set<string>();

  for (const edge of snapshot.memberships) {
    validateEdge(edge, kinds);
    const key = `${edge.member}\u0000${edge.group}`;
    if (seen.has(key)) continue;
    seen.add(key);
    append(membersOf, edge.group, edge.member);
    append(groupsOf, edge.member, edge.group);
  }

  const grantsOn = new Map<string, Grant[]>();
  const grantsHeldBy = new Map<string, Grant[]>();
  const seenGrants = new Set<string>();

  for (const grant of snapshot.grants ?? []) {
    validateGrant(grant, kinds);
    const key = `${grant.subject}\u0000${grant.resource}\u0000${grant.permission}`;
    if (seenGrants.has(key)) continue;
    seenGrants.add(key);
    const copy: Grant = { subject: grant.subject, resource: grant.resource, permission: grant.permission };
    append(grantsOn, grant.resource, copy);
    append(grantsHeldBy, grant.subject, copy);
  }

  const policies = new Map<string, PolicyStatement>();
  const policiesOn = new Map<string, PolicyStatement[]>();
  for (const statement of snapshot.policies ?? []) {
    validatePolicy(statement, kinds, policies);
    const copy = copyPolicy(statement);
    policies.set(copy.id, copy);
    append(policiesOn, copy.resource, copy);
  }

  return {
    principals,
    groups,
    resources,
    membersOf,
    groupsOf,
    grantsOn,
    grantsHeldBy,
    policies,
    policiesOn,
    kindOf: (id) => kinds.get(id),
  };
}

function validateEdge(edge: MembershipEdge, kinds: ReadonlyMap<string, NodeKind>): void {
  if (kinds.get(edge.group) !== "group") {
    throw new GraphError("UNKNOWN_GROUP", edge.group, `Membership of "${edge.member}" points to unknown group "${edge.group}"`);
  }
  const memberKind = kinds.get(edge.member);
  if (memberKind !== "principal" && memberKind !== "group") {
    throw new GraphError("UNKNOWN_MEMBER", edge.member, `Group "${edge.group}" lists unknown member "${edge.member}"`);
  }
}

function validateGrant(grant: Grant, kinds: ReadonlyMap<string, NodeKind>): void {
  const subjectKind = kinds.get(grant.subject);
  if (subjectKind !== "principal" && subjectKind !== "group") {
    throw new GraphError("UNKNOWN_SUBJECT", grant.subject, `Grant on "${grant.resource}" names unknown subject "${grant.subject}"`);
  }
  if (kinds.get(grant.resource) !== "resource") {
    throw new GraphError("UNKNOWN_RESOURCE", grant.resource, `Grant to "${grant.subject}" points to unknown resource "${grant.resource}"`);
  }
  if (!(PERMISSIONS as readonly string[]).includes(grant.permission)) {
    throw new GraphError(
      "INVALID_PERMISSION",
      grant.permission,
      `Grant to "${grant.subject}" on "${grant.resource}" has unsupported permission "${grant.permission}"`,
    );
  }
}

function validatePolicy(
  statement: PolicyStatement,
  kinds: ReadonlyMap<string, NodeKind>,
  seen: ReadonlyMap<string, PolicyStatement>,
): void {
  const problem = policyProblems(statement, kinds, seen)[0];
  if (problem) throw new GraphError(problem.code, problem.ref, problem.message);
}

/**
 * Every problem with one policy statement, in field order. Shared with
 * `validateSnapshot` so both agree on what is valid.
 */
export function policyProblems(
  statement: PolicyStatement,
  kinds: ReadonlyMap<string, NodeKind>,
  seenIds: { has(id: string): boolean },
): Array<{ code: GraphErrorCode; ref: string; field: string; message: string }> {
  const problems: Array<{ code: GraphErrorCode; ref: string; field: string; message: string }> = [];
  if (seenIds.has(statement.id)) {
    problems.push({ code: "DUPLICATE_POLICY_ID", ref: statement.id, field: "id", message: `Policy id "${statement.id}" is used more than once` });
  }
  if (!(POLICY_EFFECTS as readonly string[]).includes(statement.effect)) {
    problems.push({
      code: "INVALID_EFFECT",
      ref: String(statement.effect),
      field: "effect",
      message: `Policy "${statement.id}" has unsupported effect "${String(statement.effect)}"`,
    });
  }
  const subjectKind = kinds.get(statement.subject);
  if (subjectKind !== "principal" && subjectKind !== "group") {
    problems.push({
      code: "UNKNOWN_SUBJECT",
      ref: statement.subject,
      field: "subject",
      message: `Policy "${statement.id}" names unknown subject "${statement.subject}"`,
    });
  }
  if (kinds.get(statement.resource) !== "resource") {
    problems.push({
      code: "UNKNOWN_RESOURCE",
      ref: statement.resource,
      field: "resource",
      message: `Policy "${statement.id}" points to unknown resource "${statement.resource}"`,
    });
  }
  if (!(PERMISSIONS as readonly string[]).includes(statement.permission)) {
    problems.push({
      code: "INVALID_PERMISSION",
      ref: String(statement.permission),
      field: "permission",
      message: `Policy "${statement.id}" has unsupported permission "${String(statement.permission)}"`,
    });
  }
  const { condition } = statement;
  if (
    condition !== undefined &&
    (condition === null || typeof condition !== "object" || Array.isArray(condition) || typeof condition.type !== "string" || condition.type === "")
  ) {
    problems.push({
      code: "INVALID_CONDITION",
      ref: statement.id,
      field: "condition",
      message: `Policy "${statement.id}" has a condition without a "type"`,
    });
  }
  return problems;
}

function copyPolicy(statement: PolicyStatement): PolicyStatement {
  return {
    id: statement.id,
    effect: statement.effect,
    subject: statement.subject,
    resource: statement.resource,
    permission: statement.permission,
    ...(statement.condition !== undefined ? { condition: structuredCopy(statement.condition) } : {}),
    ...(statement.description !== undefined ? { description: statement.description } : {}),
  };
}

/** Plain-data deep copy, so later edits to the input cannot change the graph. */
function structuredCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function append<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
