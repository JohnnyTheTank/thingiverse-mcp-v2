import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '../logger.js';
import { errorFromResponse, isBotChallenge, ThingiverseApiError } from './errors.js';
import { bucketFor } from './rate-limiter.js';

export type Query = Record<string, string | number | boolean | undefined | null>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  signal?: AbortSignal;
}

export interface Page<T> {
  items: T[];
  page: number;
  perPage: number;
  nextPage: number | null;
  total?: number;
}

export interface ThingiverseClientOptions {
  /** Access token. Without one, every request fails with an actionable error instead of calling the API. */
  token: string | undefined;
  apiUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
  userAgent?: string;
}

const RETRYABLE = new Set([429, 502, 503, 504]);

export class ThingiverseClient {
  private readonly token: string | undefined;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly bucketKey: string;

  constructor(opts: ThingiverseClientOptions) {
    this.token = opts.token;
    this.apiUrl = (opts.apiUrl ?? 'https://api.thingiverse.com').replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.fetchImpl = opts.fetch ?? fetch;
    this.userAgent = opts.userAgent ?? 'thingiverse-mcp-v2';
    this.bucketKey = createHash('sha256')
      .update(opts.token ?? 'anonymous')
      .digest('hex')
      .slice(0, 32);
  }

  get<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.json<T>('GET', path, opts);
  }

  post<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.json<T>('POST', path, opts);
  }

  patch<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.json<T>('PATCH', path, opts);
  }

  delete<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.json<T>('DELETE', path, opts);
  }

  /** GET a paginated list. Handles both bare arrays and `{ total, hits }` search envelopes. */
  async list<T>(path: string, page: number, perPage: number, opts: RequestOptions = {}): Promise<Page<T>> {
    const res = await this.request('GET', path, {
      ...opts,
      query: { ...opts.query, page, per_page: perPage },
    });
    const body = await parseBody(res);
    let items: T[];
    let total: number | undefined;
    if (Array.isArray(body)) {
      items = body as T[];
    } else if (body && typeof body === 'object' && Array.isArray((body as { hits?: unknown }).hits)) {
      const b = body as { hits: T[]; total?: number };
      items = b.hits;
      total = typeof b.total === 'number' ? b.total : undefined;
    } else {
      items = [];
    }
    const nextFromLink = nextPageFromLink(res.headers.get('link'));
    let nextPage: number | null;
    if (nextFromLink !== undefined) nextPage = nextFromLink;
    else if (total !== undefined) nextPage = page * perPage < total ? page + 1 : null;
    else nextPage = items.length >= perPage ? page + 1 : null;
    return { items, page, perPage, nextPage, ...(total !== undefined ? { total } : {}) };
  }

  /** Upload a file as a multipart "pending upload". */
  async uploadPending(file: Blob, filename: string, signal?: AbortSignal): Promise<{ id: number }> {
    const form = new FormData();
    form.append('file', file, filename);
    const res = await this.request('POST', '/files/0/uploadFile', { body: form, signal }, false);
    return (await parseBody(res)) as { id: number };
  }

  /**
   * Resolve a tracked download URL without following the redirect, so the bearer token is never
   * sent to the CDN.
   */
  async resolveDownloadUrl(fileId: number, signal?: AbortSignal): Promise<string> {
    const res = await this.request('GET', `/files/${fileId}/download`, { signal }, true, 'manual');
    const location = res.headers.get('location');
    if (location) return new URL(location, this.apiUrl).href;
    const body = await parseBody(res);
    if (typeof body === 'string' && /^https?:\/\//.test(body.trim())) return body.trim();
    if (body && typeof body === 'object') {
      for (const key of ['download_url', 'url', 'public_url']) {
        const v = (body as Record<string, unknown>)[key];
        if (typeof v === 'string') return v;
      }
    }
    throw new ThingiverseApiError(502, `Thingiverse did not return a download location for file ${fileId}.`);
  }

  private async json<T>(method: string, path: string, opts: RequestOptions): Promise<T> {
    const res = await this.request(method, path, opts);
    return (await parseBody(res)) as T;
  }

  private async request(
    method: string,
    path: string,
    opts: RequestOptions,
    retryNetworkErrors = method === 'GET',
    redirect: RequestInit['redirect'] = 'follow',
  ): Promise<Response> {
    if (!this.token) throw missingTokenError();
    const url = new URL(this.apiUrl + (path.startsWith('/') ? path : `/${path}`));
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: 'application/json',
      'user-agent': this.userAgent,
    };
    let body: RequestInit['body'];
    if (opts.body instanceof FormData) {
      body = opts.body;
    } else if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    for (let attempt = 0; ; attempt++) {
      const wait = bucketFor(this.bucketKey).take();
      if (wait > 0) {
        if (wait > this.timeoutMs) {
          throw new ThingiverseApiError(
            429,
            'Client-side rate limit reached (300 requests per 5 minutes).',
            `Wait about ${Math.ceil(wait / 1000)} seconds before making more Thingiverse requests.`,
            Math.ceil(wait / 1000),
          );
        }
        await sleep(wait, undefined, { signal: opts.signal });
      }

      const signals = [AbortSignal.timeout(this.timeoutMs)];
      if (opts.signal) signals.push(opts.signal);

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body,
          redirect,
          signal: AbortSignal.any(signals),
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
        if (retryNetworkErrors && attempt < this.maxRetries) {
          await sleep(backoff(attempt), undefined, { signal: opts.signal });
          continue;
        }
        throw new ThingiverseApiError(
          isTimeout ? 504 : 503,
          isTimeout
            ? `Thingiverse did not answer within ${this.timeoutMs} ms (${method} ${path}).`
            : `Could not reach Thingiverse (${method} ${path}): ${(err as Error).message}`,
          'Retry in a moment.',
        );
      }

      if (res.ok || (redirect === 'manual' && res.status >= 300 && res.status < 400)) return res;

      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      const canRetry = RETRYABLE.has(res.status) && (method === 'GET' || res.status === 429);
      if (canRetry && attempt < this.maxRetries) {
        const delay = retryAfter !== undefined ? retryAfter * 1000 : backoff(attempt);
        if (delay <= this.timeoutMs) {
          logger.debug({ status: res.status, path, attempt, delay }, 'retrying Thingiverse request');
          await res.body?.cancel();
          await sleep(delay, undefined, { signal: opts.signal });
          continue;
        }
      }
      const resBody = await parseBody(res).catch(() => undefined);
      const error = errorFromResponse(res.status, path, resBody, retryAfter, res.headers);
      if (isBotChallenge(res.headers, resBody)) {
        logger.warn(
          { path, status: res.status, rayId: error.rayId },
          'Thingiverse request blocked by Cloudflare',
        );
      }
      throw error;
    }
  }
}

function backoff(attempt: number): number {
  const base = 500 * 2 ** attempt;
  return base + Math.floor(Math.random() * base * 0.5);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds));
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

export function nextPageFromLink(link: string | null): number | null | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (m?.[1]) {
      const page = new URL(m[1], 'https://x').searchParams.get('page');
      return page ? Number(page) : null;
    }
  }
  return null;
}

async function parseBody(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('json') || /^[[{]/.test(text.trimStart())) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

export const MISSING_TOKEN_MESSAGE =
  'No Thingiverse access token is configured, so the Thingiverse API cannot be called.';

function missingTokenError(): ThingiverseApiError {
  return new ThingiverseApiError(
    401,
    MISSING_TOKEN_MESSAGE,
    'Set THINGIVERSE_TOKEN to the access token of a Thingiverse app (create one at https://www.thingiverse.com/apps/create), then restart the server.',
  );
}
