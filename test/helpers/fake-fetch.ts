export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

export type Route = (req: RecordedRequest) => Response | Promise<Response> | undefined;

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  });
}

/** A minimal fetch stub: routes are tried in order, the first non-undefined response wins. */
export function fakeFetch(routes: Route[]) {
  const requests: RecordedRequest[] = [];
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    let body: unknown = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        /* keep raw string */
      }
    }
    const req: RecordedRequest = {
      method: (init.method ?? 'GET').toUpperCase(),
      url,
      headers: new Headers(init.headers),
      body,
    };
    requests.push(req);
    for (const route of routes) {
      const res = await route(req);
      if (res) return res;
    }
    return json({ error: `no route for ${req.method} ${url.pathname}` }, { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, requests };
}

export const on =
  (
    method: string,
    path: string | RegExp,
    handler: (req: RecordedRequest) => Response | Promise<Response>,
  ): Route =>
  (req) => {
    if (req.method !== method) return undefined;
    const match = typeof path === 'string' ? req.url.pathname === path : path.test(req.url.pathname);
    return match ? handler(req) : undefined;
  };
