import { notFound } from "next/navigation";
import { ApiErrorPanel } from "../../../../../../components/api-error";
import { ImpactDiff } from "../../../../../../components/impact-diff";
import { ApiError, apiConfig, createApiClient } from "../../../../../../lib/api";
import { explorerHref, explorerPath } from "../../../../../../lib/explorer-url";
import {
  MAX_TEXT,
  SYNTAX_HELP,
  formatChange,
  parseProposal,
  parseProposalState,
  proposalHref,
  proposalPath,
  type LineError,
} from "../../../../../../lib/proposal-text";
import type { DryRunResult, SnapshotSummary, Workspace } from "../../../../../../lib/types";

interface Props {
  params: Promise<{ workspaceId: string; snapshotId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const EXAMPLE = "# Offboard the contractor\nremove membership p-contractor g-contractors";

/** Proposal preview: type changes, see whose access they change before anything is imported. */
export default async function ProposalPage({ params, searchParams }: Props) {
  const { workspaceId, snapshotId } = await params;
  const state = parseProposalState(await searchParams);
  const base = proposalPath(workspaceId, snapshotId);
  const explorer = explorerPath(workspaceId, snapshotId);
  const api = createApiClient(apiConfig());

  let workspace: Workspace;
  let snapshot: SnapshotSummary | undefined;
  try {
    const [ws, snapshots] = await Promise.all([api.getWorkspace(workspaceId), api.listSnapshots(workspaceId)]);
    workspace = ws;
    snapshot = snapshots.find((s) => s.id === snapshotId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    return <ApiErrorPanel error={error} />;
  }
  if (!snapshot) notFound();

  const parsed = state.text ? parseProposal(state.text) : undefined;
  let lineErrors: LineError[] = parsed?.errors ?? [];
  let result: DryRunResult | undefined;
  let resultError: unknown;
  if (parsed && parsed.errors.length === 0 && parsed.changes.length > 0) {
    try {
      result = await api.dryRunProposal(workspaceId, snapshotId, parsed.changes);
    } catch (error) {
      const index = error instanceof ApiError ? error.details.changeIndex : undefined;
      if (error instanceof ApiError && error.code === "INVALID_PROPOSAL" && typeof index === "number" && parsed.lines[index]) {
        lineErrors = [{ line: parsed.lines[index]!, message: error.message }];
      } else {
        resultError = error;
      }
    }
  }

  const nodeHref = (nodeId: string) => explorerHref(explorer, { node: nodeId });
  const filterHref = (change?: DryRunResult["records"][number]["change"]) => proposalHref(base, { text: state.text, change });

  return (
    <>
      <p className="crumbs">
        <a href="/">Workspaces</a> / <a href={`/workspaces/${encodeURIComponent(workspace.id)}`}>{workspace.name}</a> /{" "}
        <a href={explorer}>{snapshot.label || snapshot.id}</a> /
      </p>
      <h1>Preview a change</h1>
      <p className="muted">
        List memberships, grants and policy statements to add or remove. The snapshot is not changed: the evaluator applies
        the changes to a copy and compares every affected decision before and after.
      </p>

      <form method="get" action={base} className="panel proposal-form">
        <label htmlFor="changes">Changes, one per line</label>
        <textarea
          id="changes"
          name="changes"
          rows={6}
          maxLength={MAX_TEXT}
          defaultValue={state.text ?? ""}
          placeholder={EXAMPLE}
          spellCheck={false}
          aria-describedby="syntax"
          required
        />
        <details id="syntax">
          <summary>Syntax</summary>
          <ul>
            {SYNTAX_HELP.map((line) => (
              <li key={line}>
                <code>{line}</code>
              </li>
            ))}
          </ul>
          <p className="muted">
            Permissions are read, write or admin. Lines starting with <code>#</code> are ignored. Changes apply in order.
          </p>
        </details>
        <button type="submit">Preview</button>
      </form>

      <section className="panel access-panel" aria-live="polite">
        {lineErrors.length > 0 ? (
          <div role="alert">
            <h2>The proposal cannot be applied</h2>
            <ul className="line-errors">
              {lineErrors.map((e) => (
                <li key={`${e.line}:${e.message}`}>
                  Line {e.line}: {e.message}
                </li>
              ))}
            </ul>
          </div>
        ) : resultError ? (
          <ApiErrorPanel error={resultError} />
        ) : result ? (
          <>
            <h2>Changes</h2>
            <ol className="change-list">
              {result.changes.map((c, i) => (
                <li key={i}>
                  <code>{formatChange(c)}</code>
                </li>
              ))}
            </ol>
            <h2>Impact</h2>
            <ImpactDiff result={result} change={state.change} hrefFor={nodeHref} filterHref={filterHref} />
          </>
        ) : state.text ? (
          <p className="muted">The proposal lists no changes.</p>
        ) : (
          <p className="muted">Enter at least one change to preview its impact.</p>
        )}
      </section>
    </>
  );
}
