/** Minimal JSON client for the walkthrough: one call per request, nothing cached. */

export const USER_HEADER = "x-permitgraph-user";

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
}

export function apiClient(baseUrl: string) {
  async function call<T = Record<string, unknown>>(
    method: string,
    path: string,
    user: string | null,
    body?: unknown,
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (user) headers[USER_HEADER] = user;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as T };
  }

  return {
    get: <T = Record<string, unknown>>(path: string, user: string | null) => call<T>("GET", path, user),
    post: <T = Record<string, unknown>>(path: string, user: string | null, body: unknown) =>
      call<T>("POST", path, user, body),
    put: <T = Record<string, unknown>>(path: string, user: string | null, body: unknown) =>
      call<T>("PUT", path, user, body),
  };
}

/** Fetches a server-rendered page and returns its HTML with React's text separators removed. */
export async function page(baseUrl: string, path: string): Promise<{ status: number; html: string }> {
  const response = await fetch(`${baseUrl}${path}`);
  const html = (await response.text()).replaceAll("<!-- -->", "");
  return { status: response.status, html };
}
