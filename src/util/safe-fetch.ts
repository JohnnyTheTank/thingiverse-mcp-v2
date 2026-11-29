import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { UserFacingError } from './errors.js';

/**
 * Private, loopback, link-local, CGNAT, documentation, multicast and other non-public ranges.
 *
 * Node's BlockList matches IPv4-mapped IPv6 addresses (`::ffff:10.0.0.1`) against the IPv4 rules
 * and IPv4 addresses against `::ffff:0:0/96`, so that range must NOT be listed here: it would
 * block every IPv4 address.
 */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 96], // unspecified, loopback (::1) and deprecated IPv4-compatible addresses
  ['64:ff9b::', 96], // NAT64, can embed any IPv4 address
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4, can embed any IPv4 address (e.g. 2002:7f00:1::)
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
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

/**
 * Connection-time check: the addresses fetch actually connects to are verified here, so a DNS
 * answer that changes between the pre-check and the connection (DNS rebinding) cannot reach a
 * private address. IP-literal hosts never reach this lookup; `assertPublicHttpsUrl` covers them.
 */
const publicOnlyAgent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err, '', 0);
        const list = addresses as unknown as LookupAddress[];
        if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
          return callback(
            new UnsafeUrlError(`Refusing to fetch ${hostname}: it resolves to a non-public address.`),
            '',
            0,
          );
        }
        if ((options as { all?: boolean }).all)
          return (callback as (e: null, a: LookupAddress[]) => void)(null, list);
        const first = list[0] as LookupAddress;
        callback(null, first.address, first.family);
      });
    },
  },
});

const publicOnlyFetch = ((input: string | URL, init?: RequestInit) =>
  undiciFetch(input, { ...(init as object), dispatcher: publicOnlyAgent })) as unknown as typeof fetch;

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Injected in tests; the default connects only to public addresses. */
  fetch?: typeof fetch;
}

/**
 * Fetches a public https URL with SSRF protection on every redirect hop (checked before the
 * request and again on the address the connection actually uses), a timeout and a hard size cap
 * (checked against Content-Length and while streaming).
 */
export async function safeFetchBytes(
  raw: string | URL,
  opts: SafeFetchOptions,
): Promise<{ bytes: Uint8Array; contentType: string | undefined; finalUrl: URL }> {
  const f = opts.fetch ?? publicOnlyFetch;
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 30_000)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);

  let url = await assertPublicHttpsUrl(raw);
  for (let hop = 0; ; hop++) {
    const res = await f(url, { redirect: 'manual', signal, headers: opts.headers }).catch((err: unknown) => {
      // undici reports connect failures as TypeError('fetch failed', { cause }).
      const cause = (err as { cause?: unknown }).cause;
      throw cause instanceof UnsafeUrlError ? cause : err;
    });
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
