import {
  normalizeSnapshot,
  PERMISSIONS,
  ProposalError,
  simulateChange,
  toSnapshot,
  type ChangeOperation,
  type GraphNode,
  type GraphSnapshot,
  type ImpactRecord,
  type ImpactReport,
} from "@permitgraph/evaluator";
import { z } from "zod";
import { HttpError } from "./errors.js";
import { policySchema, SNAPSHOT_LIMITS, snapshotHash } from "./snapshots.js";

export const PROPOSAL_LIMITS = { changes: 50, defaultRecords: 200, maxRecords: 1000 } as const;

const nodeId = z.string().min(1).max(200);
const membership = { member: nodeId, group: nodeId };
const grant = { subject: nodeId, resource: nodeId, permission: z.enum(PERMISSIONS) };

export const changeSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("remove_membership"), ...membership }).strict(),
  z.object({ op: z.literal("add_membership"), ...membership }).strict(),
  z.object({ op: z.literal("remove_grant"), ...grant }).strict(),
  z.object({ op: z.literal("add_grant"), ...grant }).strict(),
  z.object({ op: z.literal("remove_policy"), id: nodeId }).strict(),
  z.object({ op: z.literal("add_policy"), policy: policySchema }).strict(),
]);

export const dryRunBody = z
  .object({
    changes: z.array(changeSchema).min(1).max(PROPOSAL_LIMITS.changes),
    maxRecords: z.number().int().min(1).max(PROPOSAL_LIMITS.maxRecords).default(PROPOSAL_LIMITS.defaultRecords),
  })
  .strict();

export type DryRunBody = z.infer<typeof dryRunBody>;

export interface DryRunJson {
  dryRun: true;
  changes: ChangeOperation[];
  /** Content hash an import of the resulting graph would get. */
  resultHash: string;
  scope: ImpactReport["scope"];
  summary: ImpactReport["summary"];
  records: ImpactRecord[];
  totalRecords: number;
  truncated: boolean;
  /** Every subject and resource named in `records`, for labels. */
  nodes: GraphNode[];
}

/**
 * Dry run of a change proposal against one stored snapshot: the evaluator
 * applies the changes to a copy and compares decisions before and after.
 * The snapshot is immutable and nothing is stored. Changes that do not apply
 * are 422 `INVALID_PROPOSAL` with the evaluator's `reason` and `changeIndex`;
 * so are proposals that would nest groups deeper than imports allow
 * (`NESTING_TOO_DEEP`, `changeIndex` -1), refused before any evaluation.
 */
export function dryRunProposal(snapshot: GraphSnapshot, body: DryRunBody): DryRunJson {
  // Zod leaves absent optional keys absent, so the parsed changes match ChangeOperation.
  const changes = body.changes as ChangeOperation[];
  let report: ImpactReport;
  try {
    report = simulateChange(snapshot, changes, {
      maxRecords: body.maxRecords,
      maxNestingDepth: SNAPSHOT_LIMITS.nestingDepth,
    });
  } catch (error) {
    if (error instanceof ProposalError) {
      throw new HttpError(422, "INVALID_PROPOSAL", error.message, { reason: error.code, changeIndex: error.index });
    }
    throw error;
  }

  const normalizedAfter = normalizeSnapshot(report.after);
  const named = new Set(report.records.flatMap((r) => [r.subject, r.resource]));
  return {
    dryRun: true,
    changes,
    resultHash: snapshotHash(toSnapshot(normalizedAfter)),
    scope: report.scope,
    summary: report.summary,
    records: report.records,
    totalRecords: report.totalRecords,
    truncated: report.truncated,
    nodes: normalizedAfter.nodes.filter((n) => named.has(n.id)),
  };
}
