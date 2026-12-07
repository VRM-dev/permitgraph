import { describe, expect, it } from "vitest";
import doc from "../../../docs/evaluator/conformance.md?raw";
import { buildGraph, evaluateAccess, GraphError, normalizeSnapshot, toSnapshot, validateSnapshot } from "../src/index.js";
import type { AccessDecision, Decision, DecisionReason, GraphSnapshot, PolicyStatement } from "../src/index.js";
import { conformanceCases, conformanceOrg, rejectedForms, unsupportedConditions } from "./fixtures/conformance-cases.js";
import type { ConformanceCase } from "./fixtures/conformance-cases.js";
import { reorder } from "./fixtures/sample-org.js";

const DECISION_OF: Record<DecisionReason, Decision> = {
  EXPLICIT_DENY: "DENY",
  CONDITIONAL_DENY: "UNKNOWN",
  ALLOWED: "ALLOW",
  CONDITIONAL_ALLOW: "UNKNOWN",
  NO_MATCHING_ALLOW: "DENY",
};

function snapshotFor(c: Pick<ConformanceCase, "policies">): GraphSnapshot {
  return { ...conformanceOrg, policies: c.policies };
}

function ask(snapshot: GraphSnapshot, c: ConformanceCase): AccessDecision {
  return evaluateAccess(buildGraph(snapshot), c.subject, c.resource, c.permission);
}

function shuffled(snapshot: GraphSnapshot, seed: number): GraphSnapshot {
  return {
    principals: reorder(snapshot.principals, seed),
    groups: reorder(snapshot.groups, seed + 1),
    memberships: reorder(snapshot.memberships, seed + 2),
    resources: reorder(snapshot.resources, seed + 3),
    grants: reorder(snapshot.grants ?? [], seed + 4),
    policies: reorder(snapshot.policies ?? [], seed + 5),
  };
}

/**
 * Every way the conditional statements could turn out: each one either holds
 * (kept without its condition) or does not (left out). The decision the
 * evaluator may report without UNKNOWN is the one all of these agree on.
 */
function resolutions(policies: readonly PolicyStatement[]): PolicyStatement[][] {
  const conditional = policies.filter((p) => p.condition !== undefined);
  const fixed = policies.filter((p) => p.condition === undefined);
  const out: PolicyStatement[][] = [];
  for (let mask = 0; mask < 1 << conditional.length; mask++) {
    const holding = conditional.filter((_, i) => (mask >> i) & 1).map(({ condition: _condition, ...rest }) => rest);
    out.push([...fixed, ...holding]);
  }
  return out;
}

function docRows(heading: string): string[][] {
  const start = doc.indexOf(`## ${heading}`);
  expect(start, `doc section "${heading}"`).toBeGreaterThanOrEqual(0);
  const next = doc.indexOf("\n## ", start + 3);
  const section = doc.slice(start, next < 0 ? undefined : next);
  return section
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|\s*-/.test(line))
    .slice(1)
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim().replace(/^`|`$/g, "")),
    );
}

describe("evaluateAccess conformance cases", () => {
  it("fixture snapshots are valid and case ids are unique", () => {
    for (const c of conformanceCases) expect(validateSnapshot(snapshotFor(c)).valid, c.id).toBe(true);
    expect(new Set(conformanceCases.map((c) => c.id)).size).toBe(conformanceCases.length);
  });

  it.each(conformanceCases.map((c) => [`${c.id} ${c.title}`, c] as const))("%s", (_name, c) => {
    const result = ask(snapshotFor(c), c);
    expect({ decision: result.decision, reason: result.reason, decidedBy: result.decidedBy }).toEqual({
      decision: c.decision,
      reason: c.reason,
      decidedBy: c.decidedBy,
    });
    expect(result.explanation.length).toBeGreaterThan(0);
  });
});

describe("evaluateAccess invariants over every case", () => {
  it.each(conformanceCases.map((c) => [c.id, c] as const))("%s: reason, decidedBy and UNKNOWN are consistent", (_id, c) => {
    const result = ask(snapshotFor(c), c);
    expect(result.decision).toBe(DECISION_OF[result.reason]);
    const decided = result.statements.filter((s) => result.decidedBy.includes(s.id));
    expect(decided).toHaveLength(result.decidedBy.length);
    // UNKNOWN is decided by conditional statements only; ALLOW/DENY never are.
    for (const s of decided) expect(s.conditional).toBe(result.decision === "UNKNOWN");
    if (result.decision === "UNKNOWN") {
      expect(result.explanation).toContain("does not evaluate");
      for (const s of decided) expect(result.explanation).toContain(s.conditionType);
    }
  });

  it.each(conformanceCases.map((c) => [c.id, c] as const))("%s: UNKNOWN exactly when the conditions could change the answer", (_id, c) => {
    const result = ask(snapshotFor(c), c);
    const outcomes = new Set(resolutions(c.policies).map((policies) => ask({ ...conformanceOrg, policies }, c).decision));
    for (const outcome of outcomes) expect(outcome).not.toBe("UNKNOWN");
    expect(result.decision).toBe(outcomes.size === 1 ? [...outcomes][0] : "UNKNOWN");
  });

  it.each(conformanceCases.map((c) => [c.id, c] as const))("%s: input order and normalization do not change the result", (_id, c) => {
    const expected = ask(snapshotFor(c), c);
    for (const seed of [3, 17, 101]) expect(ask(shuffled(snapshotFor(c), seed), c)).toEqual(expected);
    expect(ask(toSnapshot(normalizeSnapshot(snapshotFor(c))), c)).toEqual(expected);
  });
});

describe("unsupported condition forms", () => {
  const allowCase = conformanceCases.find((c) => c.id === "CF-13")!;
  const denyCase = conformanceCases.find((c) => c.id === "CF-11")!;

  it.each(unsupportedConditions.map((u) => [u.form, u] as const))("%s: a conditional allow is UNKNOWN", (_form, { condition }) => {
    const policies = [{ ...allowCase.policies[0]!, condition }];
    const result = ask({ ...conformanceOrg, policies }, allowCase);
    expect(result).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_ALLOW", decidedBy: [policies[0]!.id] });
    expect(result.statements[0]).toMatchObject({ conditional: true, conditionType: condition.type });
  });

  it.each(unsupportedConditions.map((u) => [u.form, u] as const))("%s: a conditional deny against a grant is UNKNOWN", (_form, { condition }) => {
    const policies = [{ ...denyCase.policies[0]!, condition }];
    const result = ask({ ...conformanceOrg, policies }, denyCase);
    expect(result).toMatchObject({ decision: "UNKNOWN", reason: "CONDITIONAL_DENY", decidedBy: [policies[0]!.id] });
  });

  it.each(unsupportedConditions.map((u) => [u.form, u] as const))("%s: kept unchanged through normalization", (_form, { condition }) => {
    const policies = [{ ...allowCase.policies[0]!, condition }];
    const round = toSnapshot(normalizeSnapshot({ ...conformanceOrg, policies }));
    expect(round.policies?.[0]?.condition).toEqual(condition);
  });

  it("a conditional statement that cannot change the answer does not make it UNKNOWN", () => {
    for (const { condition } of unsupportedConditions) {
      // u-bob already writes repo-app through g-eng; a conditional allow adds nothing.
      const policies: PolicyStatement[] = [{ id: "allow-bob-app-write", effect: "allow", subject: "u-bob", resource: "repo-app", permission: "write", condition }];
      expect(evaluateAccess(buildGraph({ ...conformanceOrg, policies }), "u-bob", "repo-app", "write").decision).toBe("ALLOW");
    }
  });
});

describe("rejected statement forms", () => {
  it.each(rejectedForms.map((r) => [r.form, r] as const))("%s", (_form, { statement, code, field }) => {
    const snapshot = { ...conformanceOrg, policies: [statement as unknown as PolicyStatement] };
    const report = validateSnapshot(snapshot);
    expect(report.valid).toBe(false);
    expect(report.issues.map((i) => [i.code, i.path])).toEqual([[code, `policies[0].${field}`]]);
    expect(() => buildGraph(snapshot)).toThrow(GraphError);
    try {
      buildGraph(snapshot);
    } catch (error) {
      expect((error as GraphError).code).toBe(code);
    }
  });
});

describe("docs/evaluator/conformance.md", () => {
  it("lists every conformance case with its decision and reason", () => {
    expect(docRows("Conformance cases")).toEqual(conformanceCases.map((c) => [c.id, c.title, c.decision, c.reason]));
  });

  it("lists every unsupported condition form", () => {
    expect(docRows("Unsupported conditions")).toEqual(unsupportedConditions.map((u) => [u.form, u.condition.type, "UNKNOWN"]));
  });

  it("lists every rejected statement form with its error code", () => {
    expect(docRows("Rejected statement forms")).toEqual(rejectedForms.map((r) => [r.form, r.field, r.code]));
  });
});
