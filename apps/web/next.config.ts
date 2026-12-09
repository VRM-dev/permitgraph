import path from "node:path";
import type { NextConfig } from "next";

// The container image builds a self-contained server (`.next/standalone`);
// local `next dev` / `next start` keep the default output. `next build` runs
// in apps/web, so the monorepo root is two levels up.
const standalone = process.env.PERMITGRAPH_WEB_STANDALONE === "1";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The repository runs ESLint once from the root (`pnpm lint`).
  eslint: { ignoreDuringBuilds: true },
  ...(standalone && {
    output: "standalone" as const,
    outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
  }),
};

export default config;
