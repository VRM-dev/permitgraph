import type { GraphSnapshot } from "@permitgraph/evaluator";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { apiClient, page } from "../src/client.js";

/**
 * One reviewer's walkthrough of the running product, in order: create a
 * workspace, import a snapshot, trace a decision, read the findings, preview
 * a change and reproduce its result, then see the same answers in the web
 * app. Every step goes over HTTP to the built API and `next start`, backed
 * by PostgreSQL. Each run creates its own workspace, so the suite can be
 * rerun against the same database.
 */

const OWNER = "u-olivia";
const EDITOR = "u-eddie";
const VIEWER = "u-vera"; // also the identity the web app uses
const OUTSIDER = "u-oscar"; // owns the seeded `globex` workspace only

const staff = Array.from({ length: 12 }, (_, i) => `p-staff-${String(i + 1).padStart(2, "0")}`);

/** Synthetic review org: a nested platform team, a contractors group and a company-wide wiki grant. */
const reviewOrg: GraphSnapshot = {
  principals: [
    { id: "p-dana", kind: "user", displayName: "Dana Example" },
    { id: "p-casey", kind: "user", displayName: "Casey Contractor" },
    { id: "svc-ci", kind: "service", displayName: "CI runner" },
    ...staff.map((id, i) => ({ id, kind: "user" as const, displayName: `Staff member ${i + 1}` })),
  ],
  groups: [
    { id: "g-engineering", displayName: "Engineering" },
    { id: "g-platform", displayName: "Platform" },
    { id: "g-contractors", displayName: "Contractors" },
    { id: "g-staff", displayName: "All staff" },
  ],
  memberships: [
    { member: "p-dana", group: "g-platform" },
    { member: "g-platform", group: "g-engineering" },
    { member: "p-casey", group: "g-contractors" },
    { member: "g-contractors", group: "g-platform" },
    ...staff.map((member) => ({ member, group: "g-staff" })),
  ],
  resources: [
    { id: "repo-api", kind: "repository", displayName: "review/api" },
    { id: "repo-infra", kind: "repository", displayName: "review/infra" },
    { id: "wiki", kind: "wiki", displayName: "Company wiki" },
  ],
  grants: [
    { subject: "g-engineering", resource: "repo-api", permission: "read" },
    { subject: "g-platform", resource: "repo-infra", permission: "write" },
    { subject: "svc-ci", resource: "repo-infra", permission: "admin" },
    { subject: "g-staff", resource: "wiki", permission: "write" },
  ],
  policies: [
    {
      id: "deny-contractors-infra-admin",
      effect: "deny",
      subject: "g-contractors",
      resource: "repo-infra",
      permission: "admin",
      description: "Contractors never administer infrastructure",
    },
  ],
};

/** The same graph with every array reversed: imports must not depend on order. */
function reversed(graph: GraphSnapshot): GraphSnapshot {
  return {
    principals: [...graph.principals].reverse(),
    groups: [...graph.groups].reverse(),
    memberships: [...graph.memberships].reverse(),
    resources: [...graph.resources].reverse(),
    ...(graph.grants ? { grants: [...graph.grants].reverse() } : {}),
    ...(graph.policies ? { policies: [...graph.policies].reverse() } : {}),
  };
}

interface SnapshotSummary {
  id: string;
  label: string;
  contentHash: string;
  counts: Record<string, number>;
}

interface ErrorBody {
  error: { code: string; message: string; [key: string]: unknown };
}

const apiUrl = inject("apiUrl");
const webUrl = inject("webUrl");
const api = apiClient(apiUrl);

let workspaceId = "";
let workspaceName = "";
let snapshot: SnapshotSummary;

const base = () => `/workspaces/${workspaceId}`;
const snap = () => `${base()}/snapshots/${snapshot.id}`;

describe("PermitGraph end to end", () => {
  beforeAll(async () => {
    const slug = `e2e-${Date.now().toString(36)}`;
    workspaceName = `End-to-end review ${slug}`;
    const created = await api.post<{ workspace: { id: string; role: string } }>("/workspaces", OWNER, {
      slug,
      name: workspaceName,
    });
    expect(created.status).toBe(201);
    expect(created.body.workspace.role).toBe("OWNER");
    workspaceId = created.body.workspace.id;
  });

  it("serves health checks without authentication", async () => {
    expect((await api.get("/health", null)).body).toEqual({ status: "ok" });
    expect((await page(webUrl, "/health")).status).toBe(200);
    expect((await api.get("/workspaces", null)).status).toBe(401);
    expect((await api.get("/workspaces", "u-nobody")).status).toBe(401);
  });

  it("lets the owner add an editor and a viewer, and keeps the last owner", async () => {
    expect((await api.put(`${base()}/members/${EDITOR}`, OWNER, { role: "EDITOR" })).status).toBe(200);
    expect((await api.put(`${base()}/members/${VIEWER}`, OWNER, { role: "VIEWER" })).status).toBe(200);
    expect((await api.put(`${base()}/members/${VIEWER}`, EDITOR, { role: "OWNER" })).status).toBe(403);

    const lastOwner = await api.put<ErrorBody>(`${base()}/members/${OWNER}`, OWNER, { role: "VIEWER" });
    expect(lastOwner.status).toBe(409);
    expect(lastOwner.body.error.code).toBe("LAST_OWNER");

    const members = await api.get<{ members: { userId: string; role: string }[] }>(`${base()}/members`, VIEWER);
    expect(members.body.members.map((m) => [m.userId, m.role]).sort()).toEqual([
      [EDITOR, "EDITOR"],
      [OWNER, "OWNER"],
      [VIEWER, "VIEWER"],
    ]);
  });

  it("hides the workspace from non-members", async () => {
    expect((await api.get(base(), OUTSIDER)).status).toBe(404);
    const list = await api.get<{ workspaces: { id: string }[] }>("/workspaces", OUTSIDER);
    expect(list.body.workspaces.map((w) => w.id)).not.toContain(workspaceId);
  });

  it("refuses an invalid graph with every problem listed and stores nothing", async () => {
    // Deliberately invalid, so not typed as a GraphSnapshot: a dangling member and an unknown permission.
    const broken = {
      ...reviewOrg,
      memberships: [...reviewOrg.memberships, { member: "p-ghost", group: "g-platform" }],
      grants: [...(reviewOrg.grants ?? []), { subject: "g-staff", resource: "wiki", permission: "owner" }],
    };
    const report = await api.post<{ report: { valid: boolean; errorCount: number; issues: { code: string; path: string }[] } }>(
      `${base()}/imports/validate`,
      EDITOR,
      { graph: broken },
    );
    expect(report.status).toBe(200);
    expect(report.body.report.valid).toBe(false);
    expect(report.body.report.errorCount).toBe(2);
    expect(report.body.report.issues.map((i) => i.path).sort()).toEqual(["grants[4].permission", "memberships[16].member"]);

    const refused = await api.post<ErrorBody>(`${base()}/snapshots`, EDITOR, { label: "broken", graph: broken });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("INVALID_SNAPSHOT");
    expect(refused.body.error.errorCount).toBe(2);

    const list = await api.get<{ snapshots: unknown[] }>(`${base()}/snapshots`, VIEWER);
    expect(list.body.snapshots).toEqual([]);
  });

  it("lets editors import, not viewers, and hashes the content independently of order", async () => {
    expect((await api.post(`${base()}/snapshots`, VIEWER, { label: "viewer try", graph: reviewOrg })).status).toBe(403);

    const imported = await api.post<{ snapshot: SnapshotSummary }>(`${base()}/snapshots`, EDITOR, {
      label: "review baseline",
      graph: reviewOrg,
    });
    expect(imported.status).toBe(201);
    snapshot = imported.body.snapshot;
    expect(snapshot.counts).toEqual({ principals: 15, groups: 4, memberships: 16, resources: 3, grants: 4 });
    expect(snapshot.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const again = await api.post<{ snapshot: SnapshotSummary }>(`${base()}/snapshots`, EDITOR, {
      label: "review baseline (reordered)",
      graph: reversed(reviewOrg),
    });
    expect(again.status).toBe(201);
    expect(again.body.snapshot.id).not.toBe(snapshot.id);
    expect(again.body.snapshot.contentHash).toBe(snapshot.contentHash);

    const list = await api.get<{ snapshots: SnapshotSummary[] }>(`${base()}/snapshots`, VIEWER);
    expect(list.body.snapshots.map((s) => s.label).sort()).toEqual(["review baseline", "review baseline (reordered)"]);
  });

  it("keeps snapshots inside their workspace", async () => {
    const outsider = await api.get<{ workspaces: { id: string; slug: string }[] }>("/workspaces", OUTSIDER);
    const globex = outsider.body.workspaces.find((w) => w.slug === "globex");
    expect(globex).toBeDefined();
    expect((await api.get(`/workspaces/${globex?.id}/snapshots/${snapshot.id}`, OUTSIDER)).status).toBe(404);
    expect((await api.get(`${snap()}/nodes?q=platform`, OUTSIDER)).status).toBe(404);
  });

  it("finds nodes and their neighbours", async () => {
    const search = await api.get<{ total: number; nodes: { id: string; match: string }[] }>(
      `${snap()}/nodes?q=platform`,
      VIEWER,
    );
    expect(search.status).toBe(200);
    expect(search.body.nodes[0]).toMatchObject({ id: "g-platform", match: "exact" });

    const node = await api.get<{ incoming: { id: string }[]; outgoing: { id: string }[] }>(
      `${snap()}/nodes/g-platform`,
      VIEWER,
    );
    expect(node.body.outgoing.map((e) => e.id).sort()).toEqual([
      "grant:write:g-platform->repo-infra",
      "member_of:g-platform->g-engineering",
    ]);
    expect(node.body.incoming.map((e) => e.id).sort()).toEqual([
      "member_of:g-contractors->g-platform",
      "member_of:p-dana->g-platform",
    ]);
  });

  it("explains how a contractor reaches infrastructure", async () => {
    const access = await api.get<{ outcome: string; effective: string; paths: { nodes: string[] }[] }>(
      `${snap()}/access?subject=p-casey&resource=repo-infra&permission=write`,
      VIEWER,
    );
    expect(access.status).toBe(200);
    expect(access.body.outcome).toBe("GRANTED");
    expect(access.body.effective).toBe("write");
    expect(access.body.paths.map((p) => p.nodes)).toEqual([["p-casey", "g-contractors", "g-platform", "repo-infra"]]);

    const unknown = await api.get<ErrorBody>(`${snap()}/access?subject=p-ghost&resource=repo-infra`, VIEWER);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("UNKNOWN_SUBJECT");
  });

  it("flags the company-wide wiki grant with evidence", async () => {
    const findings = await api.get<{
      findings: { ruleId: string; severity: string; grantEdgeId: string; evidence: { principals: number } }[];
      totalFindings: number;
    }>(`${snap()}/findings`, VIEWER);
    expect(findings.status).toBe(200);
    expect(findings.body.totalFindings).toBe(1);
    expect(findings.body.findings[0]).toMatchObject({
      ruleId: "PG-F001",
      severity: "medium",
      grantEdgeId: "grant:write:g-staff->wiki",
      evidence: { principals: 12 },
    });
  });

  it("previews a change and reproduces its result hash with an import dry run", async () => {
    const change = { op: "remove_membership", member: "p-dana", group: "g-platform" };
    const dryRun = await api.post<{
      resultHash: string;
      summary: Record<string, number>;
      records: { subject: string; resource: string; permission: string; change: string }[];
    }>(`${snap()}/proposals/dry-run`, VIEWER, { changes: [change] });
    expect(dryRun.status).toBe(200);
    expect(dryRun.body.records.map((r) => [r.subject, r.resource, r.permission, r.change])).toEqual([
      ["p-dana", "repo-api", "read", "LOST"],
      ["p-dana", "repo-infra", "read", "LOST"],
      ["p-dana", "repo-infra", "write", "LOST"],
    ]);

    // A reviewer applies the same change by hand and gets the same graph.
    const changed: GraphSnapshot = {
      ...reviewOrg,
      memberships: reviewOrg.memberships.filter((m) => !(m.member === "p-dana" && m.group === "g-platform")),
    };
    const report = await api.post<{ report: { valid: boolean; contentHash: string } }>(
      `${base()}/imports/validate`,
      EDITOR,
      { graph: changed },
    );
    expect(report.body.report.valid).toBe(true);
    expect(report.body.report.contentHash).toBe(dryRun.body.resultHash);

    const missing = await api.post<ErrorBody>(`${snap()}/proposals/dry-run`, VIEWER, {
      changes: [change, change],
    });
    expect(missing.status).toBe(422);
    expect(missing.body.error).toMatchObject({ code: "INVALID_PROPOSAL", reason: "CHANGE_TARGET_MISSING", changeIndex: 1 });
  });

  it("shows the same workspace, snapshot and answers in the web app", async () => {
    const home = await page(webUrl, "/");
    expect(home.status).toBe(200);
    expect(home.html).toContain(workspaceName);

    const workspace = await page(webUrl, base());
    expect(workspace.html).toContain("review baseline");

    const explorer = await page(webUrl, `${snap()}?q=platform&node=g-platform`);
    expect(explorer.status).toBe(200);
    expect(explorer.html).toContain("Platform");
    expect(explorer.html).toContain("Dana Example");

    const access = await page(webUrl, `${snap()}/access?subject=p-casey&resource=repo-infra&permission=write`);
    expect(access.status).toBe(200);
    expect(access.html).toContain("Casey Contractor");
    expect(access.html).toContain("<strong>Granted</strong>");
    expect(access.html).toContain("g-contractors");

    const changes = encodeURIComponent("remove membership p-dana g-platform");
    const proposal = await page(webUrl, `${snap()}/proposals?changes=${changes}`);
    expect(proposal.status).toBe(200);
    expect(proposal.html).toContain("3 lost");
    expect(proposal.html).toContain("Loses access");
    expect(proposal.html).toContain("review/infra");

    const foreign = await page(webUrl, "/workspaces/does-not-exist");
    expect(foreign.status).toBe(404);
  });
});
