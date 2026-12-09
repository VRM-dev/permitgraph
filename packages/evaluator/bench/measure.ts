/**
 * Times the evaluator's operations on one synthetic organization.
 *
 * Each operation is what the API runs for one request: an import validates
 * and normalizes the snapshot, a lookup builds the graph once (the API caches
 * it per snapshot) and then answers decisions, findings and dry runs on it.
 * The clock is passed in so tests can run this without real timing.
 */
import type { ChangeOperation, ImpactReport } from "../src/proposals.js";
import {
  buildGraph,
  evaluateAccess,
  findBroadGrants,
  measureNesting,
  normalizeSnapshot,
  PERMISSIONS,
  simulateChange,
  validateSnapshot,
} from "../src/index.js";
import type { AccessGraph, GraphSnapshot, Permission } from "../src/index.js";
import type { SyntheticOrg } from "./synthetic-org.js";

/** The nesting limit the API applies to imports and dry runs. */
export const API_NESTING_LIMIT = 32;

export interface MeasureOptions {
  /** Timed runs per operation after one untimed warm-up run, ≥ 1. */
  iterations: number;
  /**
   * Time the `department` dry run once, without a warm-up (default true).
   * On large graphs it compares millions of decisions.
   */
  departmentDryRun?: boolean;
  /** Access decisions sampled for `evaluateAccess`, ≥ 1. */
  decisions: number;
  /** Milliseconds since an arbitrary origin. */
  now: () => number;
}

export interface Timing {
  operation: string;
  /** What one run covers, e.g. "1 snapshot" or "200 decisions". */
  unit: string;
  runs: number;
  medianMs: number;
  maxMs: number;
}

export interface GraphSize {
  principals: number;
  groups: number;
  resources: number;
  memberships: number;
  grants: number;
  policies: number;
  /** Nodes plus edges after normalization. */
  nodes: number;
  edges: number;
  /** Groups on the deepest membership chain (`measureNesting`). */
  nestingDepth: number;
  cycles: number;
  /** `JSON.stringify(snapshot)` in UTF-8 bytes, compared with the API body limit. */
  jsonBytes: number;
}

export interface QueryStats {
  decisions: number;
  outcomes: Record<"ALLOW" | "DENY" | "UNKNOWN", number>;
  /** Per-decision latency over every timed run. */
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface DryRunResult {
  change: ChangeOperation;
  decisions: number;
  records: number;
  affectedPrincipals: number;
}

export interface MeasureResult {
  size: GraphSize;
  timings: Timing[];
  queries: QueryStats;
  findings: { count: number; grantsChecked: number };
  dryRuns: Record<DryRunScenario, DryRunResult>;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  // Nearest rank.
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1]!;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Deterministic sample of (principal, resource, permission) triples. */
export function sampleDecisions(
  snapshot: GraphSnapshot,
  count: number,
): Array<{ subject: string; resource: string; permission: Permission }> {
  const principals = snapshot.principals;
  const resources = snapshot.resources;
  const out: Array<{ subject: string; resource: string; permission: Permission }> = [];
  // Half the samples ask about a resource the principal's team was granted
  // on (likely ALLOW or a policy decision), half about unrelated pairs.
  const grants = snapshot.grants ?? [];
  for (let i = 0; i < count; i++) {
    const permission = PERMISSIONS[i % PERMISSIONS.length]!;
    const subject = principals[(i * 7_919) % principals.length]!.id;
    const resource =
      i % 2 === 0 && grants.length > 0
        ? grants[(i * 104_729) % grants.length]!.resource
        : resources[(i * 15_485_863) % resources.length]!.id;
    out.push({ subject, resource, permission });
  }
  return out;
}

/** Every group `node` reaches, optionally ignoring one membership edge. */
function groupsReached(graph: AccessGraph, node: string, skip?: { member: string; group: string }): Set<string> {
  const seen = new Set<string>([node]);
  const queue = [node];
  for (let i = 0; i < queue.length; i++) {
    const member = queue[i]!;
    for (const group of graph.groupsOf.get(member) ?? []) {
      if (skip && member === skip.member && group === skip.group) continue;
      if (!seen.has(group)) {
        seen.add(group);
        queue.push(group);
      }
    }
  }
  return seen;
}

/** Principals below `edge.member` that lose `edge.group` when the edge is removed. */
function principalsCutOff(graph: AccessGraph, edge: { member: string; group: string }): number {
  let cut = 0;
  for (const principal of graph.principals.keys()) {
    if (!groupsReached(graph, principal).has(edge.member)) continue;
    if (!groupsReached(graph, principal, edge).has(edge.group)) cut++;
  }
  return cut;
}

export type DryRunScenario = "team" | "department";

/**
 * The dry-run change, a membership removal:
 *
 * - `team`: the first membership of a smallest team (deepest level) in its
 *   parent team that cuts at least one principal off from the parent — the
 *   everyday "take this team out of that group" change.
 * - `department`: the membership of a team in a department that cuts the
 *   most principals off from the department — the widest change a single
 *   membership removal makes in the organization.
 *
 * Diamonds and cycles can give every principal another way in; when no
 * candidate cuts anyone off, the first candidate is used.
 */
export function pickDryRunChange(org: SyntheticOrg, scenario: DryRunScenario = "team"): ChangeOperation {
  const depth = org.levels.length;
  const [members, groups] =
    scenario === "department" || depth < 2
      ? [org.levels.slice(1).flat(), org.levels[0]!]
      : [org.levels[depth - 1]!, org.levels[depth - 2]!];
  const memberSet = new Set(members);
  const groupSet = new Set(groups);
  const candidates = org.snapshot.memberships.filter((m) => memberSet.has(m.member) && groupSet.has(m.group));
  if (candidates.length === 0) throw new Error(`the organization has no membership for the ${scenario} scenario`);
  const graph = buildGraph(org.snapshot);
  let best = candidates[0]!;
  let bestCut = 0;
  for (const edge of candidates) {
    const cut = principalsCutOff(graph, edge);
    if (cut > bestCut) {
      best = edge;
      bestCut = cut;
      if (scenario === "team") break;
    }
  }
  return { op: "remove_membership", member: best.member, group: best.group };
}

export function measureOrg(org: SyntheticOrg, options: MeasureOptions): MeasureResult {
  if (!Number.isInteger(options.iterations) || options.iterations < 1) throw new RangeError("iterations must be ≥ 1");
  if (!Number.isInteger(options.decisions) || options.decisions < 1) throw new RangeError("decisions must be ≥ 1");
  const { snapshot } = org;
  const { now } = options;
  const timings: Timing[] = [];

  const time = <T>(operation: string, unit: string, run: () => T): T => {
    let result = run(); // warm-up
    const samples: number[] = [];
    for (let i = 0; i < options.iterations; i++) {
      const start = now();
      result = run();
      samples.push(now() - start);
    }
    timings.push({ operation, unit, runs: samples.length, medianMs: median(samples), maxMs: Math.max(...samples) });
    return result;
  };

  const report = time("validateSnapshot (import check, nesting limit 32)", "1 snapshot", () =>
    validateSnapshot(snapshot, { maxNestingDepth: API_NESTING_LIMIT }),
  );
  if (!report.valid) {
    throw new Error(`synthetic snapshot is invalid: ${report.issues.map((i) => i.code).join(", ")}`);
  }
  const normalized = time("normalizeSnapshot (import hash input)", "1 snapshot", () => normalizeSnapshot(snapshot));
  const graph: AccessGraph = time("buildGraph (index, once per cached snapshot)", "1 snapshot", () => buildGraph(snapshot));
  const nesting = time("measureNesting", "1 snapshot", () => measureNesting(graph.groups.keys(), graph.groupsOf));

  const decisions = sampleDecisions(snapshot, options.decisions);
  const outcomes = { ALLOW: 0, DENY: 0, UNKNOWN: 0 };
  const perDecision: number[] = [];
  const runDecisions = (record: boolean): void => {
    for (const { subject, resource, permission } of decisions) {
      const start = record ? now() : 0;
      const decision = evaluateAccess(graph, subject, resource, permission);
      if (record) {
        perDecision.push(now() - start);
        outcomes[decision.decision]++;
      }
    }
  };
  runDecisions(false);
  const batch: number[] = [];
  for (let i = 0; i < options.iterations; i++) {
    const start = now();
    runDecisions(true);
    batch.push(now() - start);
  }
  timings.push({
    operation: "evaluateAccess",
    unit: `${decisions.length} decisions`,
    runs: batch.length,
    medianMs: median(batch),
    maxMs: Math.max(...batch),
  });
  for (const key of Object.keys(outcomes) as Array<keyof typeof outcomes>) outcomes[key] /= options.iterations;
  perDecision.sort((a, b) => a - b);

  const findings = time("findBroadGrants (default thresholds)", "1 snapshot", () => findBroadGrants(graph));

  const dryRun = (impact: ImpactReport, change: ChangeOperation): DryRunResult => ({
    change,
    decisions: impact.scope.decisions,
    records: impact.totalRecords,
    affectedPrincipals: impact.summary.affectedPrincipals,
  });
  const simulate = (change: ChangeOperation) => () =>
    simulateChange(snapshot, [change], { maxNestingDepth: API_NESTING_LIMIT, maxRecords: 1_000 });

  const teamChange = pickDryRunChange(org, "team");
  const team = dryRun(time("simulateChange (remove a small team from its parent)", "1 proposal", simulate(teamChange)), teamChange);

  let department: DryRunResult = { change: teamChange, decisions: 0, records: 0, affectedPrincipals: 0 };
  if (options.departmentDryRun ?? true) {
    const change = pickDryRunChange(org, "department");
    const start = now();
    const impact = simulate(change)();
    const elapsed = now() - start;
    timings.push({
      operation: "simulateChange (remove the widest team from its department)",
      unit: "1 proposal, 1 run",
      runs: 1,
      medianMs: elapsed,
      maxMs: elapsed,
    });
    department = dryRun(impact, change);
  }

  return {
    size: {
      principals: snapshot.principals.length,
      groups: snapshot.groups.length,
      resources: snapshot.resources.length,
      memberships: snapshot.memberships.length,
      grants: snapshot.grants?.length ?? 0,
      policies: snapshot.policies?.length ?? 0,
      nodes: normalized.nodes.length,
      edges: normalized.edges.length,
      nestingDepth: nesting.depth,
      cycles: nesting.cycles.length,
      jsonBytes: utf8Length(JSON.stringify(snapshot)),
    },
    timings,
    queries: {
      decisions: decisions.length,
      outcomes,
      p50Ms: percentile(perDecision, 0.5),
      p95Ms: percentile(perDecision, 0.95),
      maxMs: perDecision[perDecision.length - 1] ?? 0,
    },
    findings: { count: findings.findings.length, grantsChecked: findings.summary.grantsChecked },
    dryRuns: { team, department },
  };
}
