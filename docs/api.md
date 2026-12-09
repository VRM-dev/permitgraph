# API reference

The PermitGraph API is a JSON-over-HTTP Fastify service (`apps/api`). This
page lists every route, who may call it, what it takes and what it can
answer. `apps/api/test/api-docs.test.ts` keeps the three tables below equal
to the routes the app registers, the role rules in `src/roles.ts` and the
error codes the source can produce. Longer explanations with response
examples are in the [API README](../apps/api/README.md); the decision rules
behind the answers are in [evaluator/](evaluator/).

## Conventions

- **Identity.** There is no sign-in yet. Every route except `/health` needs
  the `x-permitgraph-user` header holding the id of an existing user;
  missing or unknown ids are `401 UNAUTHENTICATED`. Don't expose the API
  beyond a trusted network (see [operations.md](operations.md)).
- **Tenancy.** Everything below `/workspaces/:workspaceId` is only visible to
  members of that workspace. Non-members get `404 NOT_FOUND`, never `403`,
  so workspace and snapshot ids reveal nothing across tenants.
- **Bodies.** Requests and responses are JSON. Unknown body fields are
  rejected (`400 BAD_REQUEST`). Snapshot bodies may be up to 8 MiB, others
  1 MiB; larger bodies are `413 PAYLOAD_TOO_LARGE` with `limitBytes`.
- **Errors.** Every error has one shape:
  `{ "error": { "code": "…", "message": "…", …details } }`.
- **Immutability.** Snapshots are never changed or deleted. Dry runs
  (`imports/validate`, `proposals/dry-run`) and reads (search, access,
  findings) store nothing.
- **Determinism.** For one stored snapshot, every read returns the same
  answer each time; the content hash depends on the graph, not on the order
  of its arrays.

## Roles

<!-- roles:start -->
| Action | OWNER | EDITOR | VIEWER |
|---|---|---|---|
| `workspace:read` | yes | yes | yes |
| `snapshot:import` | yes | yes | no |
| `members:manage` | yes | no | no |
<!-- roles:end -->

## Endpoints

`Action` is the role action the route checks; `—` means none (but still
signed in, except `/health`).

<!-- endpoints:start -->
| Method | Path | Action | Success | Request | Errors besides 400/401/404 |
|---|---|---|---|---|---|
| GET | `/health` | — | 200 `{ status: "ok" }` | No header needed | — |
| GET | `/workspaces` | — | 200 `{ workspaces }` with the caller's `role` | — | — |
| POST | `/workspaces` | — | 201 `{ workspace }`, caller is OWNER | `{ slug, name }` | 409 `SLUG_TAKEN` |
| GET | `/workspaces/:workspaceId` | `workspace:read` | 200 `{ workspace }` | — | — |
| GET | `/workspaces/:workspaceId/members` | `workspace:read` | 200 `{ members }` | — | — |
| PUT | `/workspaces/:workspaceId/members/:userId` | `members:manage` | 200 `{ member }` | `{ role }` | 403 `FORBIDDEN`, 409 `LAST_OWNER` |
| POST | `/workspaces/:workspaceId/snapshots` | `snapshot:import` | 201 `{ snapshot }` (summary) | `{ label, graph }` | 403 `FORBIDDEN`, 413 `PAYLOAD_TOO_LARGE`, 422 `INVALID_SNAPSHOT` |
| POST | `/workspaces/:workspaceId/imports/validate` | `snapshot:import` | 200 `{ report }` | `{ graph }` | 403 `FORBIDDEN`, 413 `PAYLOAD_TOO_LARGE` |
| GET | `/workspaces/:workspaceId/snapshots` | `workspace:read` | 200 `{ snapshots }`, newest first | — | — |
| GET | `/workspaces/:workspaceId/snapshots/:snapshotId` | `workspace:read` | 200 `{ snapshot }` with `graph` | — | — |
| GET | `/workspaces/:workspaceId/snapshots/:snapshotId/nodes` | `workspace:read` | 200 `{ total, limit, offset, nodes }` | `q`, `kind`, `type`, `limit` ≤100, `offset` | — |
| GET | `/workspaces/:workspaceId/snapshots/:snapshotId/nodes/:nodeId` | `workspace:read` | 200 `{ node, incoming, outgoing, neighbours }` | — | — |
| GET | `/workspaces/:workspaceId/snapshots/:snapshotId/access` | `workspace:read` | 200 `{ outcome, effective, paths, totalPaths, truncated, nodes }` | `subject`, `resource`, `permission`, `limit` ≤50 | 404 `UNKNOWN_SUBJECT`, 404 `UNKNOWN_RESOURCE` |
| GET | `/workspaces/:workspaceId/snapshots/:snapshotId/findings` | `workspace:read` | 200 `{ options, rules, assumptions, findings, summary, totalFindings, nodes }` | `minPrincipals`, `minShare`, `adminMinPrincipals`, `samples` ≤100, `rule`, `severity` | — |
| POST | `/workspaces/:workspaceId/snapshots/:snapshotId/proposals/dry-run` | `workspace:read` | 200 `{ resultHash, scope, summary, records, totalRecords, truncated, nodes }` | `{ changes (1–50), maxRecords? ≤1000 }` | 422 `INVALID_PROPOSAL` |
<!-- endpoints:end -->

## Error codes

<!-- errors:start -->
| Status | Code | When | Extra fields |
|---|---|---|---|
| 400 | `BAD_REQUEST` | Body, path or query fails validation; malformed JSON; wrong content type | — |
| 401 | `UNAUTHENTICATED` | `x-permitgraph-user` missing or not a known user | — |
| 403 | `FORBIDDEN` | Member whose role lacks the route's action | — |
| 404 | `NOT_FOUND` | Workspace, snapshot, node or user doesn't exist or isn't visible to the caller | — |
| 404 | `UNKNOWN_SUBJECT` | Access query names a subject that isn't in the snapshot | — |
| 404 | `UNKNOWN_RESOURCE` | Access query names a resource that isn't in the snapshot | — |
| 409 | `SLUG_TAKEN` | Another workspace already uses the slug | — |
| 409 | `LAST_OWNER` | The change would leave the workspace without an owner | — |
| 413 | `PAYLOAD_TOO_LARGE` | Body larger than the route's limit | `limitBytes` |
| 422 | `INVALID_SNAPSHOT` | The graph has errors (dangling edges, duplicate ids, unknown permissions, nesting deeper than 32) | `errorCount`, `warningCount`, `issues[{ code, ref, path }]`, `truncated` |
| 422 | `INVALID_PROPOSAL` | A change doesn't apply to the snapshot | `reason`, `changeIndex` |
| 500 | `INTERNAL` | Unexpected failure; details only in the server log | — |
<!-- errors:end -->

## Reproducing a decision and an impact diff

A reviewer can check any answer from the API by hand. This is what the
end-to-end suite (`e2e/`) does against the built API and web app:

1. **Same graph, same hash.** Import the graph, then import it again with its
   arrays in another order: both snapshots get the same `contentHash`.
2. **Trace a decision.**
   `GET …/access?subject=p-casey&resource=repo-infra&permission=write`
   returns `GRANTED` with the chain
   `p-casey → g-contractors → g-platform → repo-infra`; each step is an edge
   id that `GET …/nodes/:nodeId` lists for the node it starts from.
3. **Preview a change.** `POST …/proposals/dry-run` with
   `{ "changes": [{ "op": "remove_membership", "member": "p-dana", "group": "g-platform" }] }`
   lists the decisions that change (here Dana loses `read` on `repo-api` and
   `read`/`write` on `repo-infra`) and the `resultHash` of the resulting graph.
4. **Reproduce the result.** Remove the same membership from the graph
   yourself and send it to `POST …/imports/validate`: the report's
   `contentHash` equals the dry run's `resultHash`, so the preview was run on
   exactly that graph.

## End-to-end tests

`e2e/` walks through the product over HTTP: workspace and roles, tenancy,
refused and accepted imports, search, access paths, findings, a dry run
reproduced as above, and the same answers in the server-rendered web pages.
It needs PostgreSQL and the built apps:

```sh
docker compose up -d postgres
export DATABASE_URL=postgresql://permitgraph:permitgraph@127.0.0.1:5432/permitgraph
pnpm e2e        # pnpm build, then the suite
```

The suite applies the migrations, runs the idempotent demo seed, starts
`apps/api/dist/server.js` and `next start` on free local ports and stops
them afterwards. Each run creates its own `e2e-…` workspace, so it can be
repeated against the same database. It is not part of `pnpm test`; CI runs it
in the `e2e` job.
