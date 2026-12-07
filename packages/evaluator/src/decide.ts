import { explainAccess } from "./access-paths.js";
import type { AccessExplanation, ExplainOptions } from "./access-paths.js";
import { GraphError } from "./graph.js";
import type { AccessGraph } from "./graph.js";
import { PERMISSIONS } from "./model.js";
import type { Permission, PolicyEffect, PolicyStatement } from "./model.js";

export type Decision = "ALLOW" | "DENY" | "UNKNOWN";

/**
 * Why a decision was reached, in precedence order:
 *
 * 1. `EXPLICIT_DENY` (DENY): an unconditional deny statement applies.
 * 2. `CONDITIONAL_DENY` (UNKNOWN): a deny statement with a condition may
 *    apply, and without it access would be allowed or unknown.
 * 3. `ALLOWED` (ALLOW): a grant or an unconditional allow statement gives
 *    the permission.
 * 4. `CONDITIONAL_ALLOW` (UNKNOWN): only allow statements with conditions
 *    could give the permission.
 * 5. `NO_MATCHING_ALLOW` (DENY): nothing gives the permission (default deny).
 */
export type DecisionReason = "EXPLICIT_DENY" | "CONDITIONAL_DENY" | "ALLOWED" | "CONDITIONAL_ALLOW" | "NO_MATCHING_ALLOW";

/** A policy statement that applies to the subject, resource and permission asked about. */
export interface MatchedStatement {
  id: string;
  effect: PolicyEffect;
  /** The statement's subject (the subject itself or a group it belongs to). */
  subject: string;
  permission: Permission;
  /** True when the statement has a condition the evaluator did not evaluate. */
  conditional: boolean;
  /** Condition type, when there is one. */
  conditionType?: string;
  /** Shortest membership chain from the subject to the statement's subject, both included. */
  via: string[];
}

export interface AccessDecision {
  subject: string;
  resource: string;
  permission: Permission;
  decision: Decision;
  reason: DecisionReason;
  /** One sentence a reviewer can read without knowing the precedence rules. */
  explanation: string;
  /** Ids of the statements that decided the outcome (empty when grants or the default decided it). */
  decidedBy: string[];
  /** Every matching statement: denies first, then allows, unconditional before conditional, then by id. */
  statements: MatchedStatement[];
  /** Grant evidence for the same question, as `explainAccess` reports it. */
  grants: AccessExplanation;
}

export type EvaluateOptions = Omit<ExplainOptions, "permission">;

function rank(permission: Permission): number {
  return PERMISSIONS.indexOf(permission);
}

/**
 * Decides whether `subject` (a principal or group) holds `permission` on
 * `resource`, combining grants with the snapshot's policy statements.
 *
 * Statements apply to their subject and every transitive member of it. An
 * allow statement for a level covers the weaker levels; a deny statement for
 * a level covers the stronger ones. Deny overrides allow. Conditions are
 * never evaluated: a conditional statement only matters when it could change
 * the answer, and then the decision is UNKNOWN rather than a guess.
 *
 * Unknown ids and permissions throw a `GraphError`.
 */
export function evaluateAccess(
  graph: AccessGraph,
  subject: string,
  resource: string,
  permission: Permission,
  options: EvaluateOptions = {},
): AccessDecision {
  if (!(PERMISSIONS as readonly string[]).includes(permission)) {
    throw new GraphError("INVALID_PERMISSION", String(permission), `Unsupported permission "${String(permission)}"`);
  }
  // Also checks the subject and resource ids.
  const grants = explainAccess(graph, subject, resource, { ...options, permission });

  const chains = membershipChains(graph, subject);
  const wanted = rank(permission);
  const statements: MatchedStatement[] = [];
  for (const statement of graph.policiesOn.get(resource) ?? []) {
    const via = chains.get(statement.subject);
    if (via === undefined || !covers(statement, wanted)) continue;
    statements.push({
      id: statement.id,
      effect: statement.effect,
      subject: statement.subject,
      permission: statement.permission,
      conditional: statement.condition !== undefined,
      ...(statement.condition !== undefined ? { conditionType: statement.condition.type } : {}),
      via,
    });
  }
  statements.sort(compareStatements);

  const firm = (effect: PolicyEffect) => statements.filter((s) => s.effect === effect && !s.conditional);
  const maybe = (effect: PolicyEffect) => statements.filter((s) => s.effect === effect && s.conditional);
  const denies = firm("deny");
  const maybeDenies = maybe("deny");
  const allows = firm("allow");
  const maybeAllows = maybe("allow");
  const granted = grants.outcome === "GRANTED";

  const base = { subject, resource, permission, statements, grants };
  const what = `${permission} on "${resource}"`;

  if (denies.length > 0) {
    const d = denies[0]!;
    return {
      ...base,
      decision: "DENY",
      reason: "EXPLICIT_DENY",
      decidedBy: denies.map((s) => s.id),
      explanation: `Policy "${d.id}" denies ${d.permission} on "${resource}" to "${d.subject}"${through(d.via)}; deny overrides every allow.`,
    };
  }

  const allowedWithoutConditions = granted || allows.length > 0;
  if (maybeDenies.length > 0 && (allowedWithoutConditions || maybeAllows.length > 0)) {
    const d = maybeDenies[0]!;
    return {
      ...base,
      decision: "UNKNOWN",
      reason: "CONDITIONAL_DENY",
      decidedBy: maybeDenies.map((s) => s.id),
      explanation:
        `Policy "${d.id}" denies ${what} to "${d.subject}"${through(d.via)} only when its "${d.conditionType}" condition holds, ` +
        `which PermitGraph does not evaluate.`,
    };
  }

  if (allowedWithoutConditions) {
    const path = grants.paths[0];
    // A grant can be reachable while no path is listed: the walk stops at
    // `maxDepth`/`maxSteps` (and lists none with `maxPaths: 0`).
    const explanation = path
      ? `"${subject}" has ${path.grant.permission} on "${resource}" through a grant to "${path.grant.subject}"${through(path.via)}.`
      : granted
        ? `"${subject}" has ${grants.effective} on "${resource}" through a grant; its membership chain is longer than the path search follows, so no path is listed.`
        : `Policy "${allows[0]!.id}" allows ${allows[0]!.permission} on "${resource}" to "${allows[0]!.subject}"${through(allows[0]!.via)}.`;
    return {
      ...base,
      decision: "ALLOW",
      reason: "ALLOWED",
      decidedBy: granted ? [] : allows.map((s) => s.id),
      explanation,
    };
  }

  if (maybeAllows.length > 0) {
    const a = maybeAllows[0]!;
    return {
      ...base,
      decision: "UNKNOWN",
      reason: "CONDITIONAL_ALLOW",
      decidedBy: maybeAllows.map((s) => s.id),
      explanation:
        `Only policy "${a.id}" could give ${what}, and only when its "${a.conditionType}" condition holds, ` +
        `which PermitGraph does not evaluate.`,
    };
  }

  return {
    ...base,
    decision: "DENY",
    reason: "NO_MATCHING_ALLOW",
    decidedBy: [],
    explanation: `No grant or allow statement gives "${subject}" ${what}, so access is denied by default.`,
  };
}

/** Allow covers its level and the weaker ones; deny covers its level and the stronger ones. */
function covers(statement: PolicyStatement, wanted: number): boolean {
  const level = rank(statement.permission);
  return statement.effect === "allow" ? level >= wanted : level <= wanted;
}

/**
 * Every node `subject` reaches through memberships (itself included), each
 * with a shortest chain. Neighbours are visited in id order so the chain
 * does not depend on the snapshot's array order.
 */
function membershipChains(graph: AccessGraph, subject: string): Map<string, string[]> {
  const chains = new Map<string, string[]>([[subject, [subject]]]);
  const queue = [subject];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    const chain = chains.get(node)!;
    const groups = [...(graph.groupsOf.get(node) ?? [])].sort(compare);
    for (const group of groups) {
      if (chains.has(group)) continue;
      chains.set(group, [...chain, group]);
      queue.push(group);
    }
  }
  return chains;
}

function through(via: readonly string[]): string {
  return via.length > 1 ? ` (${via.join(" → ")})` : "";
}

function compareStatements(a: MatchedStatement, b: MatchedStatement): number {
  if (a.effect !== b.effect) return a.effect === "deny" ? -1 : 1;
  if (a.conditional !== b.conditional) return a.conditional ? 1 : -1;
  return compare(a.id, b.id);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
