import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildGraph, normalizeSnapshot } from "@permitgraph/evaluator";
import { sampleOrg } from "../../../packages/evaluator/test/fixtures/sample-org.js";
import { buildApp, USER_HEADER } from "../src/app.js";
import { broadGrantFindings, findingsQuerySchema } from "../src/findings.js";
import { InMemorySnapshotStore } from "../src/memory-snapshot-store.js";
import { InMemoryWorkspaceStore } from "../src/memory-store.js";
import { seed } from "../src/seed.js";
import { SEED_USERS } from "../src/seed-data.js";

describe("broadGrantFindings", () => {
  const normalized = normalizeSnapshot(sampleOrg);
  const access = buildGraph(sampleOrg);
  const query = (q: Record<string, unknown>) => findingsQuerySchema.parse(q);

  it("uses the evaluator defaults and labels every node it names", () => {
    const result = broadGrantFindings(normalized, access, query({}));
    expect(result.options).toEqual({ minPrincipals: 10, minShare: 0.25, adminMinPrincipals: 5, maxSamples: 10 });
    expect(result.totalFindings).toBe(5);
    expect(result.findings).toHaveLength(5);
    const ids = new Set(result.nodes.map((n) => n.id));
    for (const f of result.findings) {
      expect(ids.has(f.grant.subject) && ids.has(f.grant.resource)).toBe(true);
      for (const s of f.evidence.samples) for (const id of s.via) expect(ids.has(id)).toBe(true);
    }
    expect(result.nodes.find((n) => n.id === "repo-handbook")!.label).toBe("example/handbook");
  });

  it("filters findings by rule and severity but keeps the full summary", () => {
    const result = broadGrantFindings(normalized, access, query({ rule: "PG-F001", severity: "low" }));
    expect(result.findings.map((f) => f.ruleId)).toEqual(["PG-F001", "PG-F001", "PG-F001", "PG-F001"]);
    expect(result.totalFindings).toBe(5);
    expect(result.summary.findings).toBe(5);
    expect(broadGrantFindings(normalized, access, query({ severity: "medium" })).findings).toEqual([]);
  });

  it("validates the query", () => {
    expect(query({ minPrincipals: "3", minShare: "0.5", samples: "0" })).toEqual({ minPrincipals: 3, minShare: 0.5, samples: 0 });
    for (const bad of [
      { minPrincipals: "0" },
      { minPrincipals: "2.5" },
      { minShare: "1.1" },
      { minShare: "abc" },
      { samples: "101" },
      { rule: "PG-F999" },
      { severity: "critical" },
      { depth: "2" },
    ]) {
      expect(() => query(bad)).toThrow();
    }
  });
});

describe("findings route", () => {
  let app: FastifyInstance;
  let acmeId: string;
  let acmeSnapshot: string;
  let globexId: string;

  beforeEach(async () => {
    const workspaces = new InMemoryWorkspaceStore(SEED_USERS);
    const snapshots = new InMemorySnapshotStore();
    await seed({ workspaces, snapshots });
    app = buildApp({ store: workspaces, snapshots });
    acmeId = (await workspaces.listWorkspacesForUser("u-olivia"))[0]!.id;
    globexId = (await workspaces.listWorkspacesForUser("u-oscar"))[0]!.id;
    acmeSnapshot = (await snapshots.listSnapshots(acmeId))[0]!.id;
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (userId: string, url: string) => app.inject({ method: "GET", url, headers: { [USER_HEADER]: userId } });
  const url = (query = "", ws = acmeId, sid = acmeSnapshot) => `/workspaces/${ws}/snapshots/${sid}/findings?${query}`;

  it("finds nothing in the small seed graph at the default thresholds", async () => {
    const res = await get("u-vera", url());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      snapshotId: acmeSnapshot,
      findings: [],
      totalFindings: 0,
      summary: { grantsChecked: 4, findings: 0 },
    });
    expect(res.json().rules.map((r: { id: string }) => r.id)).toEqual(["PG-F001", "PG-F002"]);
    expect(res.json().assumptions.length).toBeGreaterThan(0);
  });

  it("lets a viewer apply lower thresholds and read the evidence", async () => {
    const res = await get("u-vera", url("minPrincipals=2&minShare=0.5&adminMinPrincipals=1"));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.findings.map((f: { ruleId: string; severity: string; grantEdgeId: string }) => [f.ruleId, f.severity, f.grantEdgeId])).toEqual([
      ["PG-F002", "high", "grant:admin:svc-deploy->repo-infra"],
      ["PG-F001", "medium", "grant:write:g-platform->repo-infra"],
      ["PG-F001", "low", "grant:read:g-engineering->repo-api"],
    ]);
    const platform = body.findings[1];
    expect(platform.evidence).toMatchObject({ principals: 2, share: 0.5, reliantPrincipals: 2, maxDepth: 2 });
    expect(platform.evidence.samples.map((s: { via: string[] }) => s.via)).toEqual([
      ["p-contractor", "g-contractors", "g-platform"],
      ["p-dana", "g-platform"],
    ]);
    expect(platform.assumptions).toEqual(body.rules.find((r: { id: string }) => r.id === "PG-F001").assumptions);
    expect(body.rules[0].description).toContain("at least 2 principals and at least 50%");
    expect(body.nodes.find((n: { id: string }) => n.id === "p-contractor").label).toBe("Casey Contractor");
  });

  it("returns 400 for invalid thresholds", async () => {
    for (const query of ["minShare=2", "minPrincipals=0", "samples=-1", "rule=nope", "extra=1"]) {
      const res = await get("u-vera", url(query));
      expect(res.statusCode, query).toBe(400);
      expect(res.json().error.code).toBe("BAD_REQUEST");
    }
  });

  it("keeps other workspaces' snapshots out of reach", async () => {
    expect((await get("u-oscar", url())).statusCode).toBe(404);
    const globexSnapshot = url("", acmeId, "missing");
    expect((await get("u-vera", globexSnapshot)).statusCode).toBe(404);
    expect((await get("u-vera", url("", globexId))).statusCode).toBe(404);
  });

  it("needs an identity", async () => {
    const res = await app.inject({ method: "GET", url: url() });
    expect(res.statusCode).toBe(401);
  });
});
