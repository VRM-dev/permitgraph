import type { DecisionSummary, DryRunResult, GraphNode, ImpactChange, ImpactRecord } from "../lib/types";
import { IMPACT_CHANGES } from "../lib/types";
import { KindBadge } from "./badges";

type HrefFor = (nodeId: string) => string;

export const CHANGE_LABELS: Record<ImpactChange, string> = {
  LOST: "Loses access",
  GAINED: "Gains access",
  RETAINED: "Keeps access another way",
  NOW_UNKNOWN: "Becomes unknown",
  NO_LONGER_UNKNOWN: "No longer unknown",
};

const REASON_LABELS: Record<DecisionSummary["reason"], string> = {
  EXPLICIT_DENY: "explicit deny",
  CONDITIONAL_DENY: "conditional deny",
  ALLOWED: "allowed",
  CONDITIONAL_ALLOW: "conditional allow",
  NO_MATCHING_ALLOW: "nothing allows it",
};

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** One-line answer for the reviewer: does the proposal change anyone's access? */
export function impactHeadline(result: DryRunResult): string {
  const { summary } = result;
  if (result.totalRecords === 0) {
    return `No decision changes: ${plural(result.scope.decisions, "decision")} compared before and after.`;
  }
  const parts: string[] = [];
  if (summary.LOST) parts.push(`${summary.LOST} lost`);
  if (summary.GAINED) parts.push(`${summary.GAINED} gained`);
  if (summary.NOW_UNKNOWN) parts.push(`${summary.NOW_UNKNOWN} now unknown`);
  if (summary.NO_LONGER_UNKNOWN) parts.push(`${summary.NO_LONGER_UNKNOWN} no longer unknown`);
  if (summary.RETAINED) parts.push(`${summary.RETAINED} kept through other evidence`);
  return `${plural(summary.affectedPrincipals, "principal")} affected: ${parts.join(", ")}.`;
}

/** Records to list: every record, or only those with `change`, in API order. */
export function visibleRecords(records: readonly ImpactRecord[], change?: ImpactChange): ImpactRecord[] {
  return change ? records.filter((r) => r.change === change) : [...records];
}

function NodeCell({ id, nodes, hrefFor }: { id: string; nodes: ReadonlyMap<string, GraphNode>; hrefFor: HrefFor }) {
  const node = nodes.get(id);
  return (
    <span className="diff-node">
      <a href={hrefFor(id)}>{node?.label ?? id}</a>
      {node && <KindBadge node={node} />}
    </span>
  );
}

function DecisionCell({ value }: { value: DecisionSummary }) {
  return (
    <>
      <span className={`badge decision decision-${value.decision.toLowerCase()}`}>{value.decision}</span>{" "}
      <span className="muted">{REASON_LABELS[value.reason]}</span>
      <div className="explanation">{value.explanation}</div>
    </>
  );
}

interface Props {
  result: DryRunResult;
  /** Show only records with this change. */
  change?: ImpactChange | undefined;
  hrefFor: HrefFor;
  /** Link that shows only `change`, or every record when `change` is undefined. */
  filterHref: (change?: ImpactChange) => string;
}

/**
 * Before/after diff of a proposal: totals per kind of change, then one row
 * per principal, resource and permission level whose decision or evidence
 * changed, with the evaluator's explanation on both sides.
 */
export function ImpactDiff({ result, change, hrefFor, filterHref }: Props) {
  const nodes = new Map(result.nodes.map((n) => [n.id, n]));
  const rows = visibleRecords(result.records, change);
  return (
    <div className="impact">
      <p className={`verdict ${result.summary.LOST || result.summary.NOW_UNKNOWN ? "verdict-not-granted" : "verdict-granted"}`}>
        {impactHeadline(result)}
      </p>
      <p className="muted">
        Compared {plural(result.scope.decisions, "decision")} for {plural(result.scope.principals, "principal")} on{" "}
        {plural(result.scope.resources, "resource")}. Resulting snapshot hash <code>{result.resultHash}</code>.
      </p>

      <nav className="change-filter" aria-label="Filter by change">
        {change ? <a href={filterHref()}>All ({result.totalRecords})</a> : <strong>All ({result.totalRecords})</strong>}
        {IMPACT_CHANGES.map((c) =>
          c === change ? (
            <strong key={c} className={`change change-${c.toLowerCase()}`}>
              {CHANGE_LABELS[c]} ({result.summary[c]})
            </strong>
          ) : (
            <a key={c} href={filterHref(c)} className={`change change-${c.toLowerCase()}`}>
              {CHANGE_LABELS[c]} ({result.summary[c]})
            </a>
          ),
        )}
      </nav>

      {result.truncated && (
        <p className="muted" role="note">
          Showing the first {result.records.length} of {result.totalRecords} records; the totals above count all of them.
        </p>
      )}

      {rows.length === 0 ? (
        <p className="muted">{result.totalRecords === 0 ? "Nobody's access changes." : "No listed records of this kind."}</p>
      ) : (
        <div className="table-scroll">
          <table className="diff-table">
            <thead>
              <tr>
                <th scope="col">Principal</th>
                <th scope="col">Resource</th>
                <th scope="col">Level</th>
                <th scope="col">Change</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.subject}\u0000${r.resource}\u0000${r.permission}`} className={`row-${r.change.toLowerCase()}`}>
                  <td>
                    <NodeCell id={r.subject} nodes={nodes} hrefFor={hrefFor} />
                  </td>
                  <td>
                    <NodeCell id={r.resource} nodes={nodes} hrefFor={hrefFor} />
                  </td>
                  <td>
                    <span className={`badge badge-perm-${r.permission}`}>{r.permission}</span>
                  </td>
                  <td>
                    <span className={`change change-${r.change.toLowerCase()}`}>{CHANGE_LABELS[r.change]}</span>
                  </td>
                  <td>
                    <DecisionCell value={r.before} />
                  </td>
                  <td>
                    <DecisionCell value={r.after} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
