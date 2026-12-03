import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp, USER_HEADER } from "../src/app.js";
import { InMemorySnapshotStore } from "../src/memory-snapshot-store.js";
import { InMemoryWorkspaceStore } from "../src/memory-store.js";
import { seed } from "../src/seed.js";
import { SEED_USERS } from "../src/seed-data.js";

describe("proposal dry runs", () => {
  let app: FastifyInstance;
  let snapshots: InMemorySnapshotStore;
  let acmeId: string;
  let acmeSnapshot: string;
  let globexId: string;

  beforeEach(async () => {
    const workspaces = new InMemoryWorkspaceStore(SEED_USERS);
    snapshots = new InMemorySnapshotStore();
    await seed({ workspaces, snapshots });
    app = buildApp({ store: workspaces, snapshots });
    acmeId = (await workspaces.listWorkspacesForUser("u-olivia"))[0]!.id;
    globexId = (await workspaces.listWorkspacesForUser("u-oscar"))[0]!.id;
    acmeSnapshot = (await snapshots.listSnapshots(acmeId))[0]!.id;
  });

  afterEach(async () => {
    await app.close();
  });

  const url = (ws = acmeId, sid = acmeSnapshot) => `/workspaces/${ws}/snapshots/${sid}/proposals/dry-run`;
  const post = (userId: string | undefined, payload: unknown, target = url()) =>
    app.inject({ method: "POST", url: target, payload: payload as object, headers: userId ? { [USER_HEADER]: userId } : {} });

  const brief = (records: Array<{ change: string; subject: string; permission: string; resource: string }>) =>
    records.map((r) => `${r.change} ${r.subject} ${r.permission} ${r.resource}`);

  it("lets a viewer see what removing a contractor's membership would take away", async () => {
    const before = await snapshots.findSnapshot(acmeId, acmeSnapshot);
    const res = await post("u-vera", { changes: [{ op: "remove_membership", member: "p-contractor", group: "g-contractors" }] });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      snapshotId: acmeSnapshot,
      dryRun: true,
      scope: { principals: 1, resources: 3, decisions: 9 },
      summary: { LOST: 5, GAINED: 0, RETAINED: 0, NOW_UNKNOWN: 0, NO_LONGER_UNKNOWN: 0, affectedPrincipals: 1 },
      totalRecords: 5,
      truncated: false,
    });
    expect(brief(body.records)).toEqual([
      "LOST p-contractor read repo-api",
      "LOST p-contractor read repo-infra",
      "LOST p-contractor write repo-infra",
      "LOST p-contractor read repo-web",
      "LOST p-contractor write repo-web",
    ]);
    expect(body.records[4].before).toMatchObject({ decision: "ALLOW", reason: "ALLOWED" });
    expect(body.records[4].after).toMatchObject({ decision: "DENY", reason: "NO_MATCHING_ALLOW" });
    expect(body.nodes.map((n: { id: string; label: string }) => `${n.id}=${n.label}`)).toEqual([
      "p-contractor=Casey Contractor",
      "repo-api=acme/api",
      "repo-infra=acme/infra",
      "repo-web=acme/web",
    ]);
    expect(body.resultHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body.resultHash).not.toBe(before!.contentHash);

    // Nothing was stored or changed.
    expect(await snapshots.listSnapshots(acmeId)).toHaveLength(1);
    expect(await snapshots.findSnapshot(acmeId, acmeSnapshot)).toEqual(before);
  });

  it("reports access kept through another grant and gives the hash an import would get", async () => {
    const changes = [
      { op: "remove_grant", subject: "g-contractors", resource: "repo-web", permission: "write" },
      { op: "add_grant", subject: "g-engineering", resource: "repo-web", permission: "read" },
    ];
    const res = await post("u-eddie", { changes });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(brief(body.records)).toEqual([
      // The contractor still reads the web repo, now through Engineering's new grant.
      "RETAINED p-contractor read repo-web",
      "LOST p-contractor write repo-web",
      "GAINED p-dana read repo-web",
      "GAINED p-lee read repo-web",
    ]);
    expect(body.changes).toEqual(changes);

    // Importing the resulting graph gives the same content hash.
    const stored = await snapshots.findSnapshot(acmeId, acmeSnapshot);
    const graph = {
      ...stored!.graph,
      grants: [
        ...stored!.graph.grants!.filter((g) => !(g.subject === "g-contractors" && g.resource === "repo-web")),
        { subject: "g-engineering", resource: "repo-web", permission: "read" },
      ],
    };
    const imported = await app.inject({
      method: "POST",
      url: `/workspaces/${acmeId}/snapshots`,
      payload: { label: "after proposal", graph },
      headers: { [USER_HEADER]: "u-eddie" },
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().snapshot.contentHash).toBe(body.resultHash);
  });

  it("evaluates policy statements in snapshots and proposals", async () => {
    const stored = await snapshots.findSnapshot(acmeId, acmeSnapshot);
    const graph = {
      ...stored!.graph,
      policies: [
        {
          id: "allow-lee-infra-write-on-call",
          effect: "allow",
          subject: "p-lee",
          resource: "repo-infra",
          permission: "write",
          condition: { type: "on_call_rota", rota: "infra" },
          description: "Lee may push infra fixes while on call",
        },
      ],
    };
    const imported = await app.inject({
      method: "POST",
      url: `/workspaces/${acmeId}/snapshots`,
      payload: { label: "with policies", graph },
      headers: { [USER_HEADER]: "u-eddie" },
    });
    expect(imported.statusCode).toBe(201);
    const sid = imported.json().snapshot.id;
    const full = await app.inject({ method: "GET", url: `/workspaces/${acmeId}/snapshots/${sid}`, headers: { [USER_HEADER]: "u-vera" } });
    expect(full.json().snapshot.graph.policies).toEqual(graph.policies);

    const res = await post(
      "u-vera",
      {
        changes: [
          { op: "remove_policy", id: "allow-lee-infra-write-on-call" },
          {
            op: "add_policy",
            policy: { id: "deny-contractors-web-write", effect: "deny", subject: "g-contractors", resource: "repo-web", permission: "write" },
          },
        ],
      },
      url(acmeId, sid),
    );
    expect(res.statusCode).toBe(200);
    expect(brief(res.json().records)).toEqual([
      "LOST p-contractor write repo-web",
      "NO_LONGER_UNKNOWN p-lee read repo-infra",
      "NO_LONGER_UNKNOWN p-lee write repo-infra",
    ]);
  });

  it("rejects invalid policy statements on import with their path", async () => {
    const stored = await snapshots.findSnapshot(acmeId, acmeSnapshot);
    const graph = {
      ...stored!.graph,
      policies: [{ id: "p1", effect: "maybe", subject: "p-lee", resource: "repo-api", permission: "read", condition: { type: "" } }],
    };
    const res = await app.inject({
      method: "POST",
      url: `/workspaces/${acmeId}/imports/validate`,
      payload: { graph },
      headers: { [USER_HEADER]: "u-eddie" },
    });
    expect(res.statusCode).toBe(200);
    const issues = res.json().report.issues.map((i: { code: string; path: string }) => `${i.code} ${i.path}`);
    expect(issues).toEqual(["INVALID_EFFECT policies[0].effect", "INVALID_CONDITION policies[0].condition"]);
  });

  it("answers 422 with the reason and index of the change that does not apply", async () => {
    const res = await post("u-vera", {
      changes: [
        { op: "remove_membership", member: "p-contractor", group: "g-contractors" },
        { op: "remove_membership", member: "p-contractor", group: "g-contractors" },
      ],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: "INVALID_PROPOSAL", reason: "CHANGE_TARGET_MISSING", changeIndex: 1 });

    const unknown = await post("u-vera", { changes: [{ op: "add_grant", subject: "p-hana", resource: "repo-api", permission: "read" }] });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().error).toMatchObject({ reason: "INVALID_CHANGE", changeIndex: 0 });
  });

  it("returns 400 for malformed proposals", async () => {
    const bodies = [
      {},
      { changes: [] },
      { changes: [{ op: "rename_group", group: "g-platform" }] },
      { changes: [{ op: "add_grant", subject: "p-lee", resource: "repo-api", permission: "owner" }] },
      { changes: [{ op: "remove_policy", id: "x", extra: true }] },
      { changes: Array.from({ length: 51 }, () => ({ op: "remove_policy", id: "x" })) },
      { changes: [{ op: "remove_policy", id: "x" }], maxRecords: 0 },
    ];
    for (const payload of bodies) {
      const res = await post("u-vera", payload);
      expect(res.statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
      expect(res.json().error.code).toBe("BAD_REQUEST");
    }
  });

  it("caps the listed records", async () => {
    const res = await post("u-vera", {
      changes: [{ op: "remove_membership", member: "p-contractor", group: "g-contractors" }],
      maxRecords: 2,
    });
    expect(res.json()).toMatchObject({ totalRecords: 5, truncated: true });
    expect(res.json().records).toHaveLength(2);
  });

  it("keeps snapshots inside their workspace and requires an identity", async () => {
    const payload = { changes: [{ op: "remove_policy", id: "x" }] };
    expect((await post("u-oscar", payload)).statusCode).toBe(404);
    const cross = await post("u-oscar", payload, url(globexId, acmeSnapshot));
    expect(cross.statusCode).toBe(404);
    expect(cross.json().error.code).toBe("NOT_FOUND");
    expect((await post(undefined, payload)).statusCode).toBe(401);
  });
});
