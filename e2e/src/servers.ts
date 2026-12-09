import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GlobalSetupContext } from "vitest/node";

/**
 * Global setup for the end-to-end run. Against the PostgreSQL database in
 * `DATABASE_URL` it applies the migrations, runs the demo seed, then starts
 * the built API (`apps/api/dist/server.js`) and the built web app
 * (`next start`) on free local ports. Tests get both base URLs through
 * `inject("apiUrl")` / `inject("webUrl")`.
 *
 * Nothing here builds code: run `pnpm build` first (`pnpm e2e` does).
 */

declare module "vitest" {
  export interface ProvidedContext {
    apiUrl: string;
    webUrl: string;
  }
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const apiDir = `${root}apps/api/`;
const webDir = `${root}apps/web/`;

/** The web app reads the API as this demo user; the walkthrough adds them to its workspace. */
export const WEB_USER = "u-vera";

interface Running {
  name: string;
  child: ChildProcess;
  output: string[];
}

const running: Running[] = [];

export default async function setup({ provide }: GlobalSetupContext) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set: point it at an empty or already migrated PostgreSQL database.");
  }
  for (const file of [`${apiDir}dist/server.js`, `${apiDir}dist/seed-db.js`, `${webDir}.next/BUILD_ID`]) {
    if (!existsSync(file)) throw new Error(`${file} is missing: run \`pnpm build\` first.`);
  }

  const env = { ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: "production" };
  await runOnce("migrate", [packageFile("prisma", "build/index.js", apiDir), "migrate", "deploy"], apiDir, env);
  await runOnce("seed", [`${apiDir}dist/seed-db.js`], apiDir, env);

  const apiPort = await freePort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  start("api", [`${apiDir}dist/server.js`], apiDir, { ...env, PORT: String(apiPort), HOST: "127.0.0.1" });
  await waitForHealth("api", `${apiUrl}/health`);

  const webPort = await freePort();
  const webUrl = `http://127.0.0.1:${webPort}`;
  start("web", [packageFile("next", "dist/bin/next", webDir), "start", "--hostname", "127.0.0.1", "--port", String(webPort)], webDir, {
    ...env,
    PERMITGRAPH_API_URL: apiUrl,
    PERMITGRAPH_USER: WEB_USER,
  });
  await waitForHealth("web", `${webUrl}/health`);

  provide("apiUrl", apiUrl);
  provide("webUrl", webUrl);

  return async () => {
    await Promise.all(running.map(stop));
  };
}

/** Path of a file inside a package, found the way the app depending on it would find it. */
function packageFile(name: string, file: string, fromDir: string): string {
  const manifest = createRequire(join(fromDir, "package.json")).resolve(`${name}/package.json`);
  return join(dirname(manifest), file);
}

function runOnce(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const output: string[] = [];
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${name} exited with ${code}:\n${output.join("")}`));
    });
  });
}

function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const output: string[] = [];
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  running.push({ name, child, output });
}

async function waitForHealth(name: string, url: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  const server = running.find((r) => r.name === name);
  while (Date.now() < deadline) {
    if (server && server.child.exitCode !== null) break;
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await Promise.all(running.map(stop));
  throw new Error(`${name} did not become healthy at ${url}:\n${server?.output.join("").slice(-4000) ?? ""}`);
}

function stop({ child }: Running): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}
