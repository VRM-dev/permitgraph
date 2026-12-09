// Liveness for the container health check. It does not call the API, so a
// slow or restarting API never marks the web server unhealthy.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
