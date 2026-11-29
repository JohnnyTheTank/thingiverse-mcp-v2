import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { nextPageFromLink, ThingiverseClient } from '../src/thingiverse/client.js';
import { ThingiverseApiError } from '../src/thingiverse/errors.js';
import { TokenBucket } from '../src/thingiverse/rate-limiter.js';
import { fakeFetch, json, on } from './helpers/fake-fetch.js';

const client = (f: typeof fetch, extra: Partial<ConstructorParameters<typeof ThingiverseClient>[0]> = {}) =>
  // A unique token per test keeps the shared per-token rate-limit buckets independent.
  new ThingiverseClient({ token: `t-${randomUUID()}`, fetch: f, timeoutMs: 5_000, ...extra });

describe('ThingiverseClient', () => {
  it('sends the bearer token in the Authorization header, never in the query', async () => {
    const { fetch, requests } = fakeFetch([on('GET', '/things/1', () => json({ id: 1 }))]);
    const c = new ThingiverseClient({ token: 'secret-token', fetch });
    await c.get('/things/1');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer secret-token');
    expect(requests[0]?.url.searchParams.has('access_token')).toBe(false);
  });

  it('drops empty query values', async () => {
    const { fetch, requests } = fakeFetch([on('GET', '/search/x', () => json([]))]);
    await client(fetch).get('/search/x', { query: { a: 'b', empty: '', nope: undefined } });
    expect(requests[0]?.url.search).toBe('?a=b');
  });

  it('retries GETs on 503 and then succeeds', async () => {
    let calls = 0;
    const { fetch } = fakeFetch([
      on('GET', '/things/2', () => (++calls < 2 ? new Response('down', { status: 503 }) : json({ id: 2 }))),
    ]);
    await expect(client(fetch).get('/things/2')).resolves.toEqual({ id: 2 });
    expect(calls).toBe(2);
  });

  it('honours Retry-After on 429', async () => {
    let calls = 0;
    const { fetch } = fakeFetch([
      on('GET', '/things/3', () =>
        ++calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '0' } }) : json({ id: 3 }),
      ),
    ]);
    await expect(client(fetch).get('/things/3')).resolves.toEqual({ id: 3 });
  });

  it('does not retry non-idempotent POSTs on 503', async () => {
    let calls = 0;
    const { fetch } = fakeFetch([
      on('POST', '/things/', () => {
        calls++;
        return new Response('', { status: 503 });
      }),
    ]);
    await expect(client(fetch).post('/things/', { body: { name: 'x' } })).rejects.toBeInstanceOf(
      ThingiverseApiError,
    );
    expect(calls).toBe(1);
  });

  it('maps 404 to an actionable error', async () => {
    const { fetch } = fakeFetch([
      on('GET', '/things/999', () => json({ error: 'Not found' }, { status: 404 })),
    ]);
    const err = await client(fetch)
      .get<never>('/things/999')
      .catch((e: ThingiverseApiError) => e);
    expect(err).toBeInstanceOf(ThingiverseApiError);
    expect(err.status).toBe(404);
    expect(err.toToolText()).toMatch(/thingiverse_search/);
    expect(err.toToolText()).toMatch(/Not found/);
    expect(err.rayId).toBeUndefined();
    expect(err.toToolText()).not.toMatch(/Ray ID/);
  });

  it('reports Cloudflare bot challenges clearly and never echoes the HTML page', async () => {
    const { fetch } = fakeFetch([
      on(
        'GET',
        '/popular',
        () =>
          new Response('<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>', {
            status: 403,
            headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
          }),
      ),
    ]);
    const err = await client(fetch)
      .get<never>('/popular')
      .catch((e: ThingiverseApiError) => e);
    expect(err.toToolText()).toMatch(/bot protection \(Cloudflare\)/);
    expect(err.toToolText()).not.toMatch(/<html|DOCTYPE/i);
  });

  it('includes the Cloudflare Ray ID and a UTC timestamp from the cf-ray header', async () => {
    const { fetch } = fakeFetch([
      on(
        'GET',
        '/popular',
        () =>
          new Response('<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>', {
            status: 403,
            headers: {
              'content-type': 'text/html',
              'cf-mitigated': 'challenge',
              'cf-ray': '8f1a2b3c4d5e6f70-FRA',
            },
          }),
      ),
    ]);
    const err = await client(fetch)
      .get<never>('/popular')
      .catch((e: ThingiverseApiError) => e);
    expect(err.rayId).toBe('8f1a2b3c4d5e6f70-FRA');
    expect(err.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(err.toToolText()).toMatch(
      /Cloudflare Ray ID: 8f1a2b3c4d5e6f70-FRA \(\d{4}-.*Z\)\. Include it when contacting Thingiverse support\./,
    );
  });

  it('falls back to the Ray ID printed on the challenge page', async () => {
    const page =
      '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>' +
      '<div>Ray ID: <code>9a0b1c2d3e4f5a6b</code></div></body></html>';
    const { fetch } = fakeFetch([
      on(
        'GET',
        '/newest',
        () => new Response(page, { status: 403, headers: { 'content-type': 'text/html' } }),
      ),
    ]);
    const err = await client(fetch)
      .get<never>('/newest')
      .catch((e: ThingiverseApiError) => e);
    expect(err.rayId).toBe('9a0b1c2d3e4f5a6b');
    expect(err.toToolText()).not.toMatch(/<html|<code/i);
  });

  it('ignores malformed cf-ray values', async () => {
    const { fetch } = fakeFetch([
      on(
        'GET',
        '/popular',
        () =>
          new Response('<title>Just a moment...</title>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge', 'cf-ray': '<script>alert(1)</script>' },
          }),
      ),
    ]);
    const err = await client(fetch)
      .get<never>('/popular')
      .catch((e: ThingiverseApiError) => e);
    expect(err.rayId).toBeUndefined();
    expect(err.toToolText()).not.toMatch(/script|Ray ID:/);
  });

  it('drops HTML bodies from ordinary error messages', async () => {
    const { fetch } = fakeFetch([
      on('GET', '/things/5', () => new Response('<html><body>Forbidden</body></html>', { status: 403 })),
    ]);
    const err = await client(fetch)
      .get<never>('/things/5')
      .catch((e: ThingiverseApiError) => e);
    expect(err.toToolText()).not.toMatch(/<html/);
  });

  it('paginates arrays using the Link header', async () => {
    const { fetch } = fakeFetch([
      on('GET', '/users/bob/things', () =>
        json([{ id: 1 }, { id: 2 }], {
          headers: { link: '<https://api.thingiverse.com/users/bob/things?page=3&per_page=2>; rel="next"' },
        }),
      ),
    ]);
    const page = await client(fetch).list('/users/bob/things', 2, 2);
    expect(page.items).toHaveLength(2);
    expect(page.nextPage).toBe(3);
  });

  it('paginates search envelopes using total', async () => {
    const { fetch } = fakeFetch([
      on('GET', '/search/benchy/', () => json({ total: 5, hits: [{ id: 1 }, { id: 2 }] })),
    ]);
    const c = client(fetch);
    expect((await c.list('/search/benchy/', 1, 2)).nextPage).toBe(2);
    expect((await c.list('/search/benchy/', 3, 2)).nextPage).toBeNull();
  });

  it('resolves download URLs without following the redirect', async () => {
    const { fetch, requests } = fakeFetch([
      on(
        'GET',
        '/files/7/download',
        () => new Response(null, { status: 302, headers: { location: 'https://cdn.thingiverse.com/x.stl' } }),
      ),
    ]);
    await expect(client(fetch).resolveDownloadUrl(7)).resolves.toBe('https://cdn.thingiverse.com/x.stl');
    expect(requests).toHaveLength(1);
  });

  it('turns network failures into a ThingiverseApiError after retries', async () => {
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const err = await client(failing, { maxRetries: 1 })
      .get<never>('/things/1')
      .catch((e: ThingiverseApiError) => e);
    expect(err).toBeInstanceOf(ThingiverseApiError);
    expect(err.message).toMatch(/Could not reach Thingiverse/);
  });
});

describe('nextPageFromLink', () => {
  it('returns undefined without a header and null without a next relation', () => {
    expect(nextPageFromLink(null)).toBeUndefined();
    expect(nextPageFromLink('<https://x/y?page=1>; rel="prev"')).toBeNull();
  });
});

describe('TokenBucket', () => {
  it('allows a burst up to capacity, then asks the caller to wait', () => {
    let now = 0;
    const bucket = new TokenBucket(2, 1 / 1000, () => now);
    expect(bucket.take()).toBe(0);
    expect(bucket.take()).toBe(0);
    expect(bucket.take()).toBe(1000);
    now += 2000;
    expect(bucket.take()).toBe(0);
  });
});
