# Traversal bounds, cycles and oversized imports

PermitGraph reads snapshots it did not produce, so every walk over the graph
has a bound and every import limit is checked before anything is stored.
`packages/evaluator/test/bounds.test.ts` and the "oversized and deeply nested
imports" block of `apps/api/test/imports.test.ts` check what this page says.

## Membership cycles

Cycles (`g-a` in `g-b`, `g-b` in `g-a`, or a group in itself) are valid
snapshot data and are imported as given. Every traversal keeps a visited set:

| Walk | Where | How cycles are handled |
|---|---|---|
| Groups a subject reaches | `explainAccess`, `evaluateAccess`, `simulateChange` | Breadth-first, each group once |
| Principals a grant reaches | `findBroadGrants` | Breadth-first over members, each node once, shortest chain kept |
| Access paths listed as evidence | `explainAccess` | Depth-first over simple chains: a group already on the chain is skipped |
| Nesting depth | `measureNesting` | Cycles collapsed into one component (iterative Tarjan) |

`measureNesting` also lists each cycle as its sorted group ids.

## Nesting depth

`measureNesting(groupIds, groupsOf)` returns the largest number of groups on
one membership chain. A chain through a cycle counts every group of that
cycle, so the value is an upper bound on any chain the evaluator builds. It
runs in linear time without recursion (20,000-group chains and cycles are in
the tests).

`validateSnapshot(snapshot, { maxNestingDepth })` adds the error
`NESTING_TOO_DEEP` (path `memberships`, ref = the group where the deepest
chain starts) when the bound is exceeded. Without the option there is no
limit, and a valid report still means exactly that `buildGraph` accepts the
snapshot. `simulateChange(…, { maxNestingDepth })` refuses a proposal whose
result would be too deep with `ProposalError` `NESTING_TOO_DEEP`
(`index` -1) before any decision is evaluated.

## Path search

`explainAccess` lists simple chains up to `maxDepth` groups and `maxSteps`
extensions; `effective` and `outcome` come from plain reachability and stay
exact when the list is cut (`truncated: true`). Options outside
`EXPLAIN_LIMITS` throw a `RangeError`:

| Option | Default | Allowed |
|---|---|---|
| `maxPaths` | 20 | 0–1,000 |
| `maxDepth` | 32 | 1–256 (also bounds the recursion) |
| `maxSteps` | 10,000 | 1–1,000,000 |

When access is granted but no path was listed (the grant is further away than
the search goes, or `maxPaths` is 0), `evaluateAccess` still answers `ALLOW`
and says in its explanation that no path is listed. Before this it failed on
such chains.

## API import limits

| Check | Limit | Result | Stored |
|---|---|---|---|
| Body size | 8 MiB | `413 PAYLOAD_TOO_LARGE` with `limitBytes` | nothing |
| Principals, groups, resources | 10,000 each | `400 BAD_REQUEST` | nothing |
| Memberships / grants / policies | 50,000 / 100,000 / 10,000 | `400 BAD_REQUEST` | nothing |
| Group nesting | 32 groups | `422 INVALID_SNAPSHOT`, issue `NESTING_TOO_DEEP` | nothing |
| Proposal result nesting | 32 groups | `422 INVALID_PROPOSAL`, `reason` `NESTING_TOO_DEEP` | nothing (dry run) |

The nesting limit equals the default path depth, so access paths on an
imported snapshot are never cut short by nesting alone. Snapshots are
immutable and checked as a whole before the insert, so a refused import
leaves no partial snapshot behind.
