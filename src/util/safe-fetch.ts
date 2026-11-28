import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { UserFacingError } from './errors.js';

/** Private, loopback, link-local, CGNAT, multicast and other non-public ranges. */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

export class UnsafeUrlError extends UserFacingError {
  override name = 'UnsafeUrlError';
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** Rejects URLs that are not https or that resolve to a non-public address. */
export async function assertPublicHttpsUrl(raw: string | URL): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError('Not a valid URL.');
  }
  if (url.protocol !== 'https:') throw new UnsafeUrlError('Only https:// URLs are allowed.');
  if (url.username || url.password) throw new UnsafeUrlError('URLs with credentials are not allowed.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new UnsafeUrlError(`Refusing to fetch ${url.hostname}: it resolves to a non-public address.`);
  }
  return url;
}

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/**
 * Fetches a public https URL with SSRF protection on every redirect hop, a timeout and a hard
 * size cap (checked against Content-Length and while streaming).
 *
 * Note: DNS is resolved for the check and again by fetch, so a rebinding attacker with a
 * very short TTL could still race it; the size/time caps bound the impact.
 */
export async function safeFetchBytes(
  raw: string | URL,
  opts: SafeFetchOptions,
): Promise<{ bytes: Uint8Array; contentType: string | undefined; finalUrl: URL }> {
  const f = opts.fetch ?? fetch;
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 30_000)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);

  let url = await assertPublicHttpsUrl(raw);
  for (let hop = 0; ; hop++) {
    const res = await f(url, { redirect: 'manual', signal, headers: opts.headers });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location) throw new UnsafeUrlError('Redirect without a Location header.');
      if (hop >= (opts.maxRedirects ?? 3)) throw new UnsafeUrlError('Too many redirects.');
      url = await assertPublicHttpsUrl(new URL(location, url));
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new UnsafeUrlError(`Fetching ${url.hostname} failed with HTTP ${res.status}.`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      await res.body?.cancel();
      throw new UnsafeUrlError(`The file is larger than the ${formatBytes(opts.maxBytes)} limit.`);
    }
    const bytes = await readCapped(res, opts.maxBytes);
    return { bytes, contentType: res.headers.get('content-type') ?? undefined, finalUrl: url };
  }
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new UnsafeUrlError(`The file is larger than the ${formatBytes(maxBytes)} limit.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
