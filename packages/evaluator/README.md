# @permitgraph/evaluator

Standalone graph evaluator for PermitGraph. It takes a snapshot of principals,
groups, membership edges and resources as plain data and answers access
questions about it. It has no runtime dependencies and does no I/O, so the API,
the web app and tests all use the same logic.

```ts
import { buildGraph, checkDirectMembership } from "@permitgraph/evaluator";

const graph = buildGraph(snapshot); // throws GraphError on duplicate ids or dangling edges
graph.groupsOf.get("u-contractor"); // direct groups of a principal

checkDirectMembership(graph, "u-alice", "g-engineering");
// { member: "u-alice", group: "g-engineering", outcome: "MEMBER",
//   edge: { member: "u-alice", group: "g-engineering" } }
```

`checkDirectMembership` only looks at edges listed in the snapshot. Access
inherited through nested groups is reported as `NOT_MEMBER` by this query.
Unknown ids throw `GraphError` (`UNKNOWN_MEMBER` / `UNKNOWN_GROUP`) instead
of returning `NOT_MEMBER`.

### Grants and normalization

A snapshot may also list `grants` (`{ subject, resource, permission }`, with
`permission` one of `read` < `write` < `admin`). The subject is a principal or
a group; `buildGraph` rejects unknown subjects (`UNKNOWN_SUBJECT`), targets
that are not resources (`UNKNOWN_RESOURCE`) and other permissions
(`INVALID_PERMISSION`). `grants` is optional, so older snapshots stay valid.

`normalizeSnapshot(snapshot)` returns one sorted `nodes` list and one sorted
`edges` list (`member_of` and `grant` edges) with duplicates removed and
stable edge ids such as `member_of:g-contractors->g-engineering` or
`grant:write:g-contractors->repo-web`. The same graph gives the same result
whatever order its arrays were in, and `toSnapshot` turns it back into a
snapshot (`normalizeSnapshot(toSnapshot(n))` equals `n`).

`validateSnapshot(snapshot)` checks the whole snapshot and returns a report
instead of throwing: `valid`, error and warning counts, and every issue with
its `code`, `ref` and `path` (e.g. `grants[3].permission`), errors first and
capped by `maxIssues` (default 100). It is valid exactly when `buildGraph`
accepts the snapshot. Duplicate memberships and grants are warnings
(`DUPLICATE_MEMBERSHIP`, `DUPLICATE_GRANT`), since normalization drops them.

### Access paths

`explainAccess(graph, subject, resource, { permission? })` explains how a
principal or group reaches a resource. Membership is transitive and a higher
permission includes the lower ones. It returns `effective` (strongest
permission reached, or `null`), `outcome` (`GRANTED` / `NOT_GRANTED` for the
requested permission, or for any access) and `paths`: each with `via` (subject
→ … → grant holder), the `memberships` followed and the `grant`, strongest
first, then shortest. Membership cycles are not followed twice. `maxPaths`
(20), `maxDepth` (32) and `maxSteps` (10 000) bound the listing and set
`truncated`; `effective` and `outcome` come from plain reachability and stay
exact. Unknown ids throw `UNKNOWN_SUBJECT` / `UNKNOWN_RESOURCE`.

### Policy statements and decisions

A snapshot may also list `policies`: `{ id, effect: "allow" | "deny",
subject, resource, permission, condition?, description? }`. A statement
applies to its subject and every transitive member of it. An allow covers its
level and the weaker ones (allow `write` also allows `read`); a deny covers
its level and the stronger ones (deny `write` also denies `admin`, not
`read`). `buildGraph` and `validateSnapshot` reject repeated ids
(`DUPLICATE_POLICY_ID`), other effects (`INVALID_EFFECT`), unknown subjects
and resources, other permissions and conditions without a `type`
(`INVALID_CONDITION`).

`evaluateAccess(graph, subject, resource, permission)` returns `ALLOW`,
`DENY` or `UNKNOWN`, with a `reason`, a one-sentence `explanation`, the
statements that `decidedBy` it, every matching statement (with the
membership chain that reaches it) and the grant evidence from
`explainAccess`. Precedence, first match wins:

| # | Situation | Decision | `reason` |
| --- | --- | --- | --- |
| 1 | An unconditional deny applies | DENY | `EXPLICIT_DENY` |
| 2 | A conditional deny applies and something else would allow (or might) | UNKNOWN | `CONDITIONAL_DENY` |
| 3 | A grant or an unconditional allow gives the permission | ALLOW | `ALLOWED` |
| 4 | Only conditional allows could give it | UNKNOWN | `CONDITIONAL_ALLOW` |
| 5 | Nothing gives it | DENY | `NO_MATCHING_ALLOW` |

Conditions are never evaluated. A conditional statement only matters when
its condition could change the answer, and then the result is `UNKNOWN`
instead of a guess: a conditional deny on access nobody has anyway is still
`DENY`. `UNKNOWN` means "the snapshot does not say"; it is never reported as
`DENY`, because a reviewer must not read missing policy data as a refusal.

`docs/evaluator/conformance.md` lists the conformance cases (CF-01 to
CF-20), the condition forms that are kept but never evaluated, and the
statement forms an import refuses; `test/conformance.test.ts` checks the
evaluator and that page against the same fixture.

`docs/evaluator/bounds.md` covers how every traversal handles membership
cycles, `measureNesting` and the `maxNestingDepth` option of
`validateSnapshot`/`simulateChange`, the `EXPLAIN_LIMITS` on path search, and
the API's import limits.

`docs/evaluator/performance.md` records graph sizes, run times and known
limits on synthetic organizations up to the API import limits. Reproduce it
with `pnpm --filter @permitgraph/evaluator bench` (`bench/run.ts`; the
deterministic generator is `bench/synthetic-org.ts`).

### Change proposals

`applyChanges(snapshot, changes)` returns a copy of the snapshot with
memberships, grants and policy statements added or removed
(`remove_membership`, `add_membership`, `remove_grant`, `add_grant`,
`remove_policy`, `add_policy`). Changes apply in order, each against the
state the earlier ones left. The first one that does not apply throws a
`ProposalError` with its `index` and a `code`: `EMPTY_PROPOSAL`,
`CHANGE_TARGET_MISSING` (removing something that is not there, including an
inherited membership that is not a direct edge), `CHANGE_ALREADY_PRESENT` or
`INVALID_CHANGE` (unknown ids, permission, effect or condition).

`simulateChange(snapshot, changes, { maxRecords? })` is the dry run: it
compares `evaluateAccess` before and after for every principal, resource and
permission level the changes can reach, and returns one record per level
whose outcome or evidence changed: `LOST`, `GAINED`, `RETAINED` (still
allowed, but the grant paths or allow statements behind it changed, e.g. an
alternate grant now carries it), `NOW_UNKNOWN` and `NO_LONGER_UNKNOWN`, each
with the before and after decision. `summary` totals are complete even when
`records` is capped (default 500). Only principals are reported; a principal
is compared on the resources held by groups it joins or leaves and on the
resource of any changed grant or statement whose subject it reaches.

### Broad-grant findings

`findBroadGrants(graph, options?)` checks every grant against two rules and
returns a report with the rules (descriptions filled in with the thresholds
used), the assumptions they rest on and the findings:

| Rule | Name | Flags | Severity |
|---|---|---|---|
| `PG-F001` | Broad audience | A grant reaching at least `minPrincipals` (10) principals and at least `minShare` (0.25) of all principals | admin high, write medium, read low |
| `PG-F002` | Admin for many | An admin grant reaching at least `adminMinPrincipals` (5) principals | high |

Each finding has a stable `id` (`<rule>:<grant edge id>`), its `ruleId`, the
ids of the assumptions that rule depends on, a one-sentence `summary` and
`evidence`: principals reached (users/services, share of the snapshot), groups
traversed, deepest membership chain, how many principals rely on this grant
alone and how many another grant on the resource already covers, how many an
unconditional deny statement blocks and how many a conditional one might
block (conditions are not evaluated), and up to `maxSamples` (10) principals
with their shortest membership chain, reliant ones first. Findings are sorted
by severity, then audience size, and do not depend on the snapshot's array
order. A finding is a prompt for review, not a verdict: the snapshot has no
usage data, so a broad grant may be intended.

Tests use two synthetic snapshots: `test/fixtures/tiny-org.ts` and the
40-identity `test/fixtures/sample-org.ts` (34 users, 6 service accounts,
nested groups and grants on six repositories). `test/policy-precedence.test.ts`
layers policy statements on the sample and holds the golden cases for every
decision and reason.

```sh
pnpm --filter @permitgraph/evaluator test
pnpm --filter @permitgraph/evaluator typecheck
```

The root `pnpm lint` enforces the no-I/O rule: code under `src/` may not
import Node built-ins or use `fetch`, `process`, timers, `Math.random` or
`Date.now`. CI runs lint, typecheck, tests and build on every push to `main`
and on pull requests.
