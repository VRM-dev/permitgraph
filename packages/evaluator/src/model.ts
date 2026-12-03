/**
 * Snapshot input model. Everything the evaluator reasons about is passed in
 * explicitly; the package never reads files, databases or the network.
 */

export type PrincipalKind = "user" | "service";

export interface Principal {
  id: string;
  kind: PrincipalKind;
  displayName?: string;
}

export interface Group {
  id: string;
  displayName?: string;
}

/** `member` (a principal or a group) belongs directly to `group`. */
export interface MembershipEdge {
  member: string;
  group: string;
}

export interface Resource {
  id: string;
  kind: string;
  displayName?: string;
}

/** Permission levels, weakest first. A higher level includes the lower ones. */
export const PERMISSIONS = ["read", "write", "admin"] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** `subject` (a principal or a group) holds `permission` on `resource`. */
export interface Grant {
  subject: string;
  resource: string;
  permission: Permission;
}

export const POLICY_EFFECTS = ["allow", "deny"] as const;
export type PolicyEffect = (typeof POLICY_EFFECTS)[number];

/**
 * A condition attached to a policy statement, e.g. `{ type: "ip_range", ... }`.
 * The evaluator does not evaluate conditions: a statement with one may or
 * may not apply, so it can only lead to UNKNOWN (see `evaluateAccess`).
 */
export interface PolicyCondition {
  type: string;
  [key: string]: unknown;
}

/**
 * Policy statement layered on top of grants. It applies to `subject` and,
 * through transitive membership, to every member of it.
 *
 * - `allow` gives `permission` (and the weaker levels) like a grant does.
 * - `deny` forbids `permission` and every stronger level: denying `write`
 *   also denies `admin` but leaves `read` alone.
 */
export interface PolicyStatement {
  id: string;
  effect: PolicyEffect;
  subject: string;
  resource: string;
  permission: Permission;
  condition?: PolicyCondition;
  description?: string;
}

export interface GraphSnapshot {
  principals: readonly Principal[];
  groups: readonly Group[];
  memberships: readonly MembershipEdge[];
  resources: readonly Resource[];
  /** Optional so snapshots imported before grants existed stay valid. */
  grants?: readonly Grant[];
  /** Optional policy statements; snapshots without them are grant-only. */
  policies?: readonly PolicyStatement[];
}

export type NodeKind = "principal" | "group" | "resource";
