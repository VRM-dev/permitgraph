/**
 * JSON shapes returned by the PermitGraph API (see apps/api/README.md).
 * Kept here instead of importing the evaluator so the UI only depends on
 * the HTTP contract.
 */

export type NodeKind = "principal" | "group" | "resource";
export const NODE_KINDS: readonly NodeKind[] = ["principal", "group", "resource"];

export type Permission = "read" | "write" | "admin";

export interface GraphNode {
  id: string;
  kind: NodeKind;
  /** `user`/`service`, `group`, or the resource kind such as `repository`. */
  type: string;
  label: string;
}

export interface MemberOfEdge {
  id: string;
  kind: "member_of";
  from: string;
  to: string;
}

export interface GrantEdge {
  id: string;
  kind: "grant";
  from: string;
  to: string;
  permission: Permission;
}

export type GraphEdge = MemberOfEdge | GrantEdge;

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  createdAt: string;
  role?: "OWNER" | "EDITOR" | "VIEWER";
}

export interface SnapshotCounts {
  principals: number;
  groups: number;
  memberships: number;
  resources: number;
  grants: number;
}

export interface SnapshotSummary {
  id: string;
  label: string;
  contentHash: string;
  counts: SnapshotCounts;
  importedBy: string;
  createdAt: string;
}

export interface NodeHit extends GraphNode {
  match?: "exact" | "prefix" | "contains";
}

export interface NodeSearchResult {
  snapshotId: string;
  nodes: NodeHit[];
  total: number;
  limit: number;
  offset: number;
}

export interface NodeNeighbourhood {
  snapshotId: string;
  node: GraphNode;
  outgoing: GraphEdge[];
  incoming: GraphEdge[];
  neighbours: GraphNode[];
}

export const PERMISSIONS: readonly Permission[] = ["read", "write", "admin"];

export interface AccessPath {
  /** Permission granted at the end of the path. */
  permission: Permission;
  /** Node ids from the subject to the resource. */
  nodes: string[];
  /** Membership edges in order, then the grant edge. */
  edges: GraphEdge[];
}

export interface AccessExplanation {
  snapshotId: string;
  subject: GraphNode;
  resource: GraphNode;
  permission?: Permission;
  /** Strongest permission reachable through any path, or null for none. */
  effective: Permission | null;
  outcome: "GRANTED" | "NOT_GRANTED";
  paths: AccessPath[];
  totalPaths: number;
  truncated: boolean;
  /** Every node on the listed paths, for labels. */
  nodes: GraphNode[];
}

export type PolicyEffect = "allow" | "deny";

export interface PolicyStatement {
  id: string;
  effect: PolicyEffect;
  subject: string;
  resource: string;
  permission: Permission;
  condition?: { type: string };
  description?: string;
}

/** One edit in a change proposal, as the dry-run route accepts it. */
export type ChangeOperation =
  | { op: "remove_membership"; member: string; group: string }
  | { op: "add_membership"; member: string; group: string }
  | { op: "remove_grant"; subject: string; resource: string; permission: Permission }
  | { op: "add_grant"; subject: string; resource: string; permission: Permission }
  | { op: "remove_policy"; id: string }
  | { op: "add_policy"; policy: PolicyStatement };

export type Decision = "ALLOW" | "DENY" | "UNKNOWN";
export type DecisionReason = "EXPLICIT_DENY" | "CONDITIONAL_DENY" | "ALLOWED" | "CONDITIONAL_ALLOW" | "NO_MATCHING_ALLOW";

export type ImpactChange = "LOST" | "GAINED" | "RETAINED" | "NOW_UNKNOWN" | "NO_LONGER_UNKNOWN";
export const IMPACT_CHANGES: readonly ImpactChange[] = ["LOST", "GAINED", "RETAINED", "NOW_UNKNOWN", "NO_LONGER_UNKNOWN"];

export interface DecisionSummary {
  decision: Decision;
  reason: DecisionReason;
  explanation: string;
}

export interface ImpactRecord {
  subject: string;
  resource: string;
  permission: Permission;
  change: ImpactChange;
  before: DecisionSummary;
  after: DecisionSummary;
}

export interface DryRunResult {
  snapshotId: string;
  dryRun: true;
  changes: ChangeOperation[];
  /** Content hash an import of the resulting graph would get. */
  resultHash: string;
  scope: { principals: number; resources: number; decisions: number };
  summary: Record<ImpactChange, number> & { affectedPrincipals: number };
  records: ImpactRecord[];
  totalRecords: number;
  truncated: boolean;
  /** Every subject and resource named in `records`, for labels. */
  nodes: GraphNode[];
}
