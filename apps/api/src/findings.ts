import {
  findBroadGrants,
  type AccessGraph,
  type Finding,
  type FindingReport,
  type GraphNode,
  type NormalizedGraph,
} from "@permitgraph/evaluator";
import { z } from "zod";

export const FINDING_LIMITS = { maxPrincipals: 1_000_000, maxSamples: 100 } as const;

export const findingsQuerySchema = z
  .object({
    minPrincipals: z.coerce.number().int().min(1).max(FINDING_LIMITS.maxPrincipals).optional(),
    minShare: z.coerce.number().min(0).max(1).optional(),
    adminMinPrincipals: z.coerce.number().int().min(1).max(FINDING_LIMITS.maxPrincipals).optional(),
    samples: z.coerce.number().int().min(0).max(FINDING_LIMITS.maxSamples).optional(),
    rule: z.enum(["PG-F001", "PG-F002"]).optional(),
    severity: z.enum(["high", "medium", "low"]).optional(),
  })
  .strict();

export type FindingsQuery = z.infer<typeof findingsQuerySchema>;

export interface FindingsJson extends FindingReport {
  /** Findings before the `rule`/`severity` filters; `summary` always counts all of them. */
  totalFindings: number;
  /** Every grant subject, resource and sample principal named in `findings`, for labels. */
  nodes: GraphNode[];
}

/**
 * Broad-grant findings for one snapshot. Thresholds come from the query
 * (evaluator defaults otherwise) and are echoed in `options` and in the rule
 * descriptions, so a report always says what "broad" meant when it ran.
 * Reading findings changes nothing.
 */
export function broadGrantFindings(normalized: NormalizedGraph, access: AccessGraph, query: FindingsQuery): FindingsJson {
  const report = findBroadGrants(access, {
    minPrincipals: query.minPrincipals,
    minShare: query.minShare,
    adminMinPrincipals: query.adminMinPrincipals,
    maxSamples: query.samples,
  });
  const findings = report.findings.filter(
    (f: Finding) => (!query.rule || f.ruleId === query.rule) && (!query.severity || f.severity === query.severity),
  );
  const named = new Set(
    findings.flatMap((f) => [f.grant.subject, f.grant.resource, ...f.evidence.samples.flatMap((s) => s.via)]),
  );
  return {
    ...report,
    findings,
    totalFindings: report.findings.length,
    nodes: normalized.nodes.filter((n) => named.has(n.id)),
  };
}
