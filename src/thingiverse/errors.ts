/** An error from the Thingiverse API, carrying a message an LLM (and a human) can act on. */
export class ThingiverseApiError extends Error {
  override name = 'ThingiverseApiError';

  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }

  /** Text for a tool error result: what went wrong plus what to do next. */
  toToolText(): string {
    return this.hint ? `${this.message}\nHint: ${this.hint}` : this.message;
  }
}

/**
 * Cloudflare in front of api.thingiverse.com sometimes answers with an interactive bot challenge
 * instead of the API response. It is not an auth problem and must not be worked around; report it.
 */
export function isBotChallenge(headers: Headers | undefined, body: unknown): boolean {
  if (headers?.get('cf-mitigated') === 'challenge') return true;
  return (
    typeof body === 'string' && /<title>\s*Just a moment\.\.\.\s*<\/title>|challenge-platform/i.test(body)
  );
}

export function errorFromResponse(
  status: number,
  path: string,
  body: unknown,
  retryAfter?: number,
  headers?: Headers,
) {
  if (isBotChallenge(headers, body)) {
    return new ThingiverseApiError(
      status,
      `Thingiverse's bot protection (Cloudflare) blocked the request to ${path} (${status}). This is not a token or permission problem.`,
      'Try again later. If it keeps happening, ask Thingiverse support to allow API traffic for your app.',
      retryAfter,
    );
  }
  const apiMessage = extractMessage(body);
  const suffix = apiMessage ? ` Thingiverse says: "${apiMessage}"` : '';
  switch (status) {
    case 400:
      return new ThingiverseApiError(
        status,
        `Thingiverse rejected the request to ${path} (400 Bad Request).${suffix}`,
        'Check the arguments (ids, enum values, required fields) and try again.',
      );
    case 401:
      return new ThingiverseApiError(
        status,
        `Thingiverse authentication failed (401).${suffix}`,
        'The access token is missing, invalid or revoked. Check THINGIVERSE_TOKEN or sign in again.',
      );
    case 403:
      return new ThingiverseApiError(
        status,
        `Access to ${path} is forbidden (403).${suffix}`,
        'The authenticated user may not own this object, or the app is not allowed to do this.',
      );
    case 404:
      return new ThingiverseApiError(
        status,
        `Not found: ${path} (404).${suffix}`,
        'Check the id or username. Use thingiverse_search to find valid ids.',
      );
    case 429:
      return new ThingiverseApiError(
        status,
        'Thingiverse rate limit reached (300 requests per 5 minutes).',
        `Wait ${retryAfter ?? 60} seconds before retrying, and prefer fewer, larger page sizes.`,
        retryAfter,
      );
    default:
      if (status >= 500) {
        return new ThingiverseApiError(
          status,
          `Thingiverse is temporarily unavailable (${status}).${suffix}`,
          'Retry in a moment.',
          retryAfter,
        );
      }
      return new ThingiverseApiError(status, `Thingiverse request to ${path} failed (${status}).${suffix}`);
  }
}

function extractMessage(body: unknown): string | undefined {
  if (typeof body === 'string') {
    // Never echo HTML error pages back to the model.
    if (/^\s*</.test(body)) return undefined;
    return body.slice(0, 300) || undefined;
  }
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    for (const key of ['error', 'message', 'detail']) {
      const v = b[key];
      if (typeof v === 'string' && v) return v.slice(0, 300);
    }
  }
  return undefined;
}
