import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { WORKSPACE_ROLES } from "../src/domain.js";
import { InMemorySnapshotStore } from "../src/memory-snapshot-store.js";
import { InMemoryWorkspaceStore } from "../src/memory-store.js";
import { ACTIONS, can } from "../src/roles.js";

/** Keeps docs/api.md equal to the routes, role rules and error codes in the source. */

const docsUrl = new URL("../../../docs/api.md", import.meta.url);
const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
const doc = readFileSync(docsUrl, "utf8");

/** Rows of the Markdown table between `<!-- name:start -->` and `<!-- name:end -->`, header and divider dropped. */
function table(name: string): string[][] {
  const match = new RegExp(`<!-- ${name}:start -->\\n([\\s\\S]*?)<!-- ${name}:end -->`).exec(doc);
  if (!match?.[1]) throw new Error(`table ${name} not found in docs/api.md`);
  return match[1]
    .trim()
    .split("\n")
    .slice(2)
    .map((line) =>
      line
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim()),
    );
}

const unquote = (cell: string) => cell.replace(/^`|`$/g, "");

/** Documented routes the app actually answers. */
async function existingRoutes(): Promise<string[]> {
  const routes: string[] = [];
  const app = buildApp({ store: new InMemoryWorkspaceStore(), snapshots: new InMemorySnapshotStore() });
  await app.ready();
  for (const [method, path] of documentedRoutes()) {
    if (app.hasRoute({ method: method as "GET", url: path })) routes.push(`${method} ${path}`);
  }
  await app.close();
  return routes;
}

function documentedRoutes(): [string, string][] {
  return table("endpoints").map((row) => [row[0] ?? "", unquote(row[1] ?? "")]);
}

describe("docs/api.md", () => {
  it("documents exactly the registered routes", async () => {
    const documented = documentedRoutes().map(([method, path]) => `${method} ${path}`);
    expect(new Set(documented).size).toBe(documented.length);

    // Every documented route exists…
    expect(await existingRoutes()).toEqual(documented);

    // …and every route declared in app.ts is documented.
    const registered: string[] = [];
    const source = readFileSync(`${srcDir}app.ts`, "utf8");
    for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)) {
      registered.push(`${match[1]?.toUpperCase()} ${match[2]}`);
    }
    expect([...registered].sort()).toEqual([...documented].sort());
  });

  it("lists the action each route checks", () => {
    const source = readFileSync(`${srcDir}app.ts`, "utf8");
    for (const row of table("endpoints")) {
      const [method, rawPath, action] = row;
      const path = unquote(rawPath ?? "");
      const declaration = new RegExp(`app\\.${method?.toLowerCase()}\\(\\s*"${path.replace(/[/:-]/g, "\\$&")}"`);
      const start = declaration.exec(source)?.index ?? -1;
      expect(start, `${method} ${path} in app.ts`).toBeGreaterThanOrEqual(0);
      const next = source.indexOf("\n  app.", start + 1);
      const handler = source.slice(start, next < 0 ? undefined : next);
      const checked = /authorize\([^)]*"([a-z:]+)"\)/.exec(handler)?.[1];
      // Snapshot reads go through readGraph, which checks `workspace:read`.
      const viaReadGraph = handler.includes("readGraph(") ? "workspace:read" : undefined;
      expect(checked ?? viaReadGraph ?? "—", `${method} ${path}`).toBe(unquote(action ?? ""));
    }
  });

  it("states the role matrix from src/roles.ts", () => {
    const rows = table("roles");
    expect(rows.map((row) => unquote(row[0] ?? ""))).toEqual([...ACTIONS]);
    for (const row of rows) {
      const action = unquote(row[0] ?? "") as (typeof ACTIONS)[number];
      WORKSPACE_ROLES.forEach((role, i) => {
        expect(row[i + 1], `${role} ${action}`).toBe(can(role, action) ? "yes" : "no");
      });
    }
  });

  it("lists every error code the API can return, with its status", () => {
    const fromSource = new Set<string>();
    for (const file of readdirSync(srcDir).filter((f) => f.endsWith(".ts"))) {
      const source = readFileSync(`${srcDir}${file}`, "utf8");
      for (const m of source.matchAll(/HttpError\(\s*(\d{3}),\s*"([A-Z_]+)"/g)) fromSource.add(`${m[1]} ${m[2]}`);
      for (const m of source.matchAll(/status\((\d{3})\)\s*\.send\(envelope\("([A-Z_]+)"/g)) fromSource.add(`${m[1]} ${m[2]}`);
    }
    // Fastify's own client errors (malformed JSON, wrong content type) share the validation code.
    fromSource.add("400 BAD_REQUEST");

    const documented = table("errors").map((row) => `${row[0]} ${unquote(row[1] ?? "")}`);
    expect([...documented].sort()).toEqual([...fromSource].sort());
  });
});
