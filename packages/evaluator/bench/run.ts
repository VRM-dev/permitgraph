/**
 * Benchmark CLI: `pnpm --filter @permitgraph/evaluator bench [size…] [--iterations N] [--decisions N] [--json FILE]`.
 *
 * Generates each synthetic organization (small, medium, large by default),
 * times the evaluator's operations on it and prints a Markdown report with
 * graph sizes, run times and how the graph compares with the API limits.
 */
import { writeFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { performance } from "node:perf_hooks";
import { measureOrg } from "./measure.js";
import type { MeasureResult } from "./measure.js";
import { generateSyntheticSize, SYNTHETIC_SIZES } from "./synthetic-org.js";
import type { SyntheticSize } from "./synthetic-org.js";

/** API import limits (`SNAPSHOT_LIMITS` in apps/api/src/snapshots.ts). */
const API_LIMITS = {
  principals: 10_000,
  groups: 10_000,
  resources: 10_000,
  memberships: 50_000,
  grants: 100_000,
  policies: 10_000,
  jsonBytes: 8 * 1024 * 1024,
  nestingDepth: 32,
} as const;

interface Args {
  sizes: SyntheticSize[];
  iterations: number;
  decisions: number;
  json: string | undefined;
}

function parseArgs(argv: readonly string[]): Args {
  const sizes: SyntheticSize[] = [];
  let iterations = 5;
  let decisions = 300;
  let json: string | undefined;
  const number = (flag: string, value: string | undefined): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a positive integer`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "--iterations") iterations = number(arg, argv[++i]);
    else if (arg === "--decisions") decisions = number(arg, argv[++i]);
    else if (arg === "--json") json = argv[++i];
    else if (arg in SYNTHETIC_SIZES) sizes.push(arg as SyntheticSize);
    else throw new Error(`Unknown argument "${arg}" (sizes: ${Object.keys(SYNTHETIC_SIZES).join(", ")})`);
  }
  return { sizes: sizes.length > 0 ? sizes : (Object.keys(SYNTHETIC_SIZES) as SyntheticSize[]), iterations, decisions, json };
}

const ms = (value: number): string => (value >= 100 ? value.toFixed(0) : value >= 1 ? value.toFixed(1) : value.toFixed(3));
const n = (value: number): string => value.toLocaleString("en-US");
const share = (value: number, limit: number): string => `${Math.round((value / limit) * 100)} %`;

function render(results: Array<{ size: SyntheticSize; result: MeasureResult }>, args: Args): string {
  const lines: string[] = [];
  const cpu = cpus()[0]?.model ?? "unknown CPU";
  lines.push(`Node ${process.version}, ${platform()} ${arch()}, ${cpu} (${cpus().length} threads)`);
  lines.push(`${args.iterations} timed runs per operation after one warm-up, ${args.decisions} sampled decisions`);
  lines.push("");
  lines.push("| Graph | " + results.map((r) => r.size).join(" | ") + " | API limit |");
  lines.push("|---|" + results.map(() => "---:|").join("") + "---:|");
  const row = (label: string, pick: (r: MeasureResult) => number, limit?: number, format = n): void => {
    const cells = results.map(({ result }) => {
      const value = pick(result);
      return limit === undefined ? format(value) : `${format(value)} (${share(value, limit)})`;
    });
    lines.push(`| ${label} | ${cells.join(" | ")} | ${limit === undefined ? "–" : format(limit)} |`);
  };
  row("Principals", (r) => r.size.principals, API_LIMITS.principals);
  row("Groups", (r) => r.size.groups, API_LIMITS.groups);
  row("Resources", (r) => r.size.resources, API_LIMITS.resources);
  row("Memberships", (r) => r.size.memberships, API_LIMITS.memberships);
  row("Grants", (r) => r.size.grants, API_LIMITS.grants);
  row("Policy statements", (r) => r.size.policies, API_LIMITS.policies);
  row("Normalized nodes + edges", (r) => r.size.nodes + r.size.edges);
  row("Nesting depth (groups)", (r) => r.size.nestingDepth, API_LIMITS.nestingDepth);
  row("Membership cycles", (r) => r.size.cycles);
  row("Snapshot JSON (KiB)", (r) => Math.round(r.size.jsonBytes / 1024), API_LIMITS.jsonBytes / 1024);
  lines.push("");

  lines.push("| Operation (median ms, max in brackets) | " + results.map((r) => r.size).join(" | ") + " |");
  lines.push("|---|" + results.map(() => "---:|").join(""));
  const operations = results[0]!.result.timings.map((t) => t.operation);
  for (const [index, operation] of operations.entries()) {
    const unit = results[0]!.result.timings[index]!.unit;
    const cells = results.map(({ result }) => {
      const t = result.timings[index]!;
      return `${ms(t.medianMs)} (${ms(t.maxMs)})`;
    });
    lines.push(`| ${operation}, ${unit} | ${cells.join(" | ")} |`);
  }
  lines.push(
    "| evaluateAccess, one decision p50 / p95 | " +
      results.map(({ result }) => `${ms(result.queries.p50Ms)} / ${ms(result.queries.p95Ms)}`).join(" | ") +
      " |",
  );
  lines.push("");

  lines.push("| Result | " + results.map((r) => r.size).join(" | ") + " |");
  lines.push("|---|" + results.map(() => "---:|").join(""));
  lines.push(
    "| Sampled decisions ALLOW / DENY / UNKNOWN | " +
      results.map(({ result }) => `${result.queries.outcomes.ALLOW} / ${result.queries.outcomes.DENY} / ${result.queries.outcomes.UNKNOWN}`).join(" | ") +
      " |",
  );
  lines.push("| Findings (grants checked) | " + results.map(({ result }) => `${n(result.findings.count)} (${n(result.findings.grantsChecked)})`).join(" | ") + " |");
  for (const [scenario, label] of [
    ["team", "Small-team dry run"],
    ["department", "Department dry run"],
  ] as const) {
    lines.push(
      `| ${label}: decisions compared / changed records / principals affected | ` +
        results
          .map(({ result }) => {
            const d = result.dryRuns[scenario];
            return `${n(d.decisions)} / ${n(d.records)} / ${n(d.affectedPrincipals)}`;
          })
          .join(" | ") +
        " |",
    );
  }
  return lines.join("\n");
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const results: Array<{ size: SyntheticSize; result: MeasureResult }> = [];
  for (const size of args.sizes) {
    const started = performance.now();
    const org = generateSyntheticSize(size);
    const generatedMs = performance.now() - started;
    process.stderr.write(`${size}: generated in ${ms(generatedMs)} ms, measuring…\n`);
    const result = measureOrg(org, { iterations: args.iterations, decisions: args.decisions, now: () => performance.now() });
    results.push({ size, result });
  }
  process.stdout.write(render(results, args) + "\n");
  if (args.json !== undefined) {
    writeFileSync(
      args.json,
      JSON.stringify({ node: process.version, iterations: args.iterations, decisions: args.decisions, results }, null, 2) + "\n",
    );
  }
}

main();
