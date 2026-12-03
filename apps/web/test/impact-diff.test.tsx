import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImpactDiff, impactHeadline, visibleRecords } from "../src/components/impact-diff";
import type { DryRunResult, ImpactRecord } from "../src/lib/types";

const lost: ImpactRecord = {
  subject: "p-contractor",
  resource: "repo-web",
  permission: "write",
  change: "LOST",
  before: { decision: "ALLOW", reason: "ALLOWED", explanation: "Contractors grants write on acme/web." },
  after: { decision: "DENY", reason: "NO_MATCHING_ALLOW", explanation: "Nothing grants write on acme/web." },
};
const retained: ImpactRecord = {
  ...lost,
  permission: "read",
  change: "RETAINED",
  before: { decision: "ALLOW", reason: "ALLOWED", explanation: "Contractors grants read." },
  after: { decision: "ALLOW", reason: "ALLOWED", explanation: "Everyone grants read." },
};

function result(overrides: Partial<DryRunResult> = {}): DryRunResult {
  return {
    snapshotId: "s1",
    dryRun: true,
    changes: [{ op: "remove_membership", member: "p-contractor", group: "g-contractors" }],
    resultHash: "sha256:abc",
    scope: { principals: 1, resources: 1, decisions: 3 },
    summary: { LOST: 1, GAINED: 0, RETAINED: 1, NOW_UNKNOWN: 0, NO_LONGER_UNKNOWN: 0, affectedPrincipals: 1 },
    records: [lost, retained],
    totalRecords: 2,
    truncated: false,
    nodes: [
      { id: "p-contractor", kind: "principal", type: "user", label: "Casey <Contractor>" },
      { id: "repo-web", kind: "resource", type: "repository", label: "acme/web" },
    ],
    ...overrides,
  };
}

const hrefFor = (id: string) => `/x?node=${id}`;
const filterHref = (change?: string) => (change ? `/p?change=${change}` : "/p");

describe("impactHeadline", () => {
  it("names the affected principals and each kind of change", () => {
    expect(impactHeadline(result())).toBe("1 principal affected: 1 lost, 1 kept through other evidence.");
  });

  it("says when nothing changes", () => {
    const none = result({ records: [], totalRecords: 0, summary: { ...result().summary, LOST: 0, RETAINED: 0, affectedPrincipals: 0 } });
    expect(impactHeadline(none)).toBe("No decision changes: 3 decisions compared before and after.");
  });
});

describe("visibleRecords", () => {
  it("filters by change and keeps API order", () => {
    expect(visibleRecords([lost, retained])).toEqual([lost, retained]);
    expect(visibleRecords([lost, retained], "RETAINED")).toEqual([retained]);
    expect(visibleRecords([lost, retained], "GAINED")).toEqual([]);
  });
});

describe("ImpactDiff", () => {
  it("shows before and after side by side with labels, links and explanations", () => {
    const html = renderToStaticMarkup(<ImpactDiff result={result()} hrefFor={hrefFor} filterHref={filterHref} />);
    expect(html).toContain("Casey &lt;Contractor&gt;");
    expect(html).toContain('href="/x?node=repo-web"');
    expect(html).toContain("Loses access");
    expect(html).toContain("decision-allow");
    expect(html).toContain("decision-deny");
    expect(html).toContain("Nothing grants write on acme/web.");
    expect(html).toContain("sha256:abc");
    expect(html).toContain('href="/p?change=LOST"');
  });

  it("lists only the filtered change and links back to all records", () => {
    const html = renderToStaticMarkup(<ImpactDiff result={result()} change="RETAINED" hrefFor={hrefFor} filterHref={filterHref} />);
    expect(html).not.toContain("Nothing grants write");
    expect(html).toContain("Everyone grants read.");
    expect(html).toContain('href="/p"');
    expect(html).toContain("<strong");
  });

  it("notes when the API cut the record list", () => {
    const html = renderToStaticMarkup(
      <ImpactDiff result={result({ records: [lost], totalRecords: 40, truncated: true })} hrefFor={hrefFor} filterHref={filterHref} />,
    );
    expect(html).toContain("Showing the first 1 of 40 records");
  });

  it("says nobody's access changes for an empty report", () => {
    const html = renderToStaticMarkup(
      <ImpactDiff result={result({ records: [], totalRecords: 0 })} hrefFor={hrefFor} filterHref={filterHref} />,
    );
    expect(html).toContain("access changes.");
    expect(html).not.toContain("<table");
  });
});
