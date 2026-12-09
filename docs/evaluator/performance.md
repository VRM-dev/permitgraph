# Performance on larger graphs

How long the evaluator takes on synthetic organizations up to the API import
limits, measured with `packages/evaluator/bench/`. The numbers below are one
run on one machine; they show how the work grows with graph size, not a
guarantee for other hardware.

## Reproduce

```sh
pnpm install
pnpm --filter @permitgraph/evaluator bench                        # small, medium, large
pnpm --filter @permitgraph/evaluator bench -- medium --iterations 10 --json bench.json
```

Options: sizes to run (`small`, `medium`, `large`; all by default),
`--iterations N` timed runs per operation after one warm-up (default 5),
`--decisions N` sampled access decisions (default 300), `--json FILE` to
also write the raw results. The full run takes about two minutes, almost all
of it the large department dry run.

## Synthetic organizations

`bench/synthetic-org.ts` builds the graphs from a seed, so every run and
every machine gets the same snapshot. Departments (root groups) split into
nested teams; 5 % of teams also belong to a second parent (diamonds); a few
ancestors join a team below them (membership cycles); users sit in one to
three teams, service accounts in one. Resources get about 3–4 grants each
(mostly teams, some departments, some direct), five resources get read for
every department, and 10 % of resources carry an allow or deny statement, a
third of them conditional. `test/synthetic-org.test.ts` checks that the
generator is deterministic, every snapshot is valid and the large one stays
inside the API import limits.

| Graph | small | medium | large | API limit |
|---|---:|---:|---:|---:|
| Principals | 1,100 (11 %) | 5,500 (55 %) | 10,000 (100 %) | 10,000 |
| Groups | 150 (2 %) | 700 (7 %) | 2,500 (25 %) | 10,000 |
| Resources | 300 (3 %) | 2,000 (20 %) | 6,000 (60 %) | 10,000 |
| Memberships | 1,855 (4 %) | 9,480 (19 %) | 18,396 (37 %) | 50,000 |
| Grants | 947 (1 %) | 6,044 (6 %) | 23,994 (24 %) | 100,000 |
| Policy statements | 33 (0 %) | 172 (2 %) | 611 (6 %) | 10,000 |
| Normalized nodes + edges | 4,352 | 23,724 | 60,890 | – |
| Nesting depth (groups) | 6 (19 %) | 8 (25 %) | 10 (31 %) | 32 |
| Membership cycles | 2 | 4 | 7 | – |
| Snapshot JSON (KiB) | 214 (3 %) | 1,198 (15 %) | 3,261 (40 %) | 8,192 |

Nesting depth is above the number of levels because a group in a cycle
counts every group of that cycle (see [bounds](bounds.md)).

## Results

Node 22.23.5 on Linux x64, AMD Ryzen 9 5950X (4 threads available),
2026-12-09. Median of 5 timed runs after one warm-up, slowest run in
brackets.

| Operation | small | medium | large |
|---|---:|---:|---:|
| `validateSnapshot` (import check, nesting limit 32), 1 snapshot | 1.9 (2.0) | 6.8 (11.9) | 23.3 (26.3) |
| `normalizeSnapshot` (import hash input), 1 snapshot | 5.3 (6.1) | 21.7 (25.0) | 79.0 (91.7) |
| `buildGraph` (index, once per cached snapshot), 1 snapshot | 2.1 (2.8) | 7.0 (11.8) | 38.4 (64.1) |
| `measureNesting`, 1 snapshot | 0.593 (1.9) | 0.784 (2.5) | 3.4 (6.2) |
| `evaluateAccess`, 300 decisions | 4.5 (6.2) | 4.5 (7.2) | 13.9 (14.1) |
| `evaluateAccess`, one decision p50 / p95 | 0.012 / 0.030 | 0.012 / 0.030 | 0.037 / 0.087 |
| `findBroadGrants` (default thresholds), 1 snapshot | 7.5 (8.6) | 64.4 (69.8) | 267 (415) |
| `simulateChange`, remove a small team from its parent | 31.0 (45.7) | 236 (239) | 673 (757) |
| `simulateChange`, remove the widest team from its department (1 run) | 120 | 5,632 | 110,849 |

All times in milliseconds.

| Result | small | medium | large |
|---|---:|---:|---:|
| Sampled decisions ALLOW / DENY / UNKNOWN | 26 / 274 / 0 | 12 / 288 / 0 | 15 / 285 / 0 |
| Findings (grants checked) | 84 (947) | 773 (6,044) | 4,007 (23,994) |
| Small-team dry run: decisions compared / changed records / principals affected | 1,752 / 816 / 21 | 6,120 / 3,040 / 20 | 8,364 / 3,926 / 10 |
| Department dry run: decisions compared / changed records / principals affected | 9,234 / 3,762 / 171 | 236,280 / 115,294 / 895 | 2,007,807 / 1,026,426 / 1,669 |

## What the numbers say

- **Imports** (validate + normalize + hash) stay around a tenth of a second
  at the principal limit. The API checks body size and node counts before
  any of this runs.
- **Single decisions** stay well under a millisecond: the explorer, access
  inspector and decision endpoints are bound by HTTP, not by the evaluator.
  The API caches the built graph per snapshot, so `buildGraph` runs once.
- **Findings** used to take 6.3 s on the large graph: the evidence for
  every finding re-walked the whole audience of its subject and sorted it
  for samples. Audience totals are now computed once per subject, shared
  principals are counted by walking the smaller audience, and samples are
  taken in one pass over the already sorted audience — 267 ms, with
  byte-identical reports on all three graphs and four option sets.
- **Dry runs** grow with principals reached × resources their lost or gained
  groups hold × three levels, each compared twice with evidence. A small
  team stays under a second; taking the widest team out of a department on
  the large graph compares two million decisions and takes almost two
  minutes.

## Known limits

- The dry-run endpoint has no time or decision budget yet. A
  department-wide change on a graph near the import limits runs for minutes
  and blocks the API process meanwhile. Until there is a budget, keep such
  previews to small and medium graphs.
- `findBroadGrants` builds evidence for every finding; with very low
  thresholds (every grant a finding) its cost follows the number of
  findings times their audience size.
- Times are single-threaded; the evaluator does not use workers.
- Not measured: the API and database (HTTP parsing, JSONB storage), the web
  app's rendering, memory use.
