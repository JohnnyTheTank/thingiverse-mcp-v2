import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/server-legacy/auth';
import { z } from 'zod';
import { logger } from '../logger.js';
import { safeFetchBytes } from '../util/safe-fetch.js';
import { InvalidSealedToken, type TokenSealer } from './crypto.js';

type ClientInfo = Awaited<ReturnType<OAuthRegisteredClientsStore['getClient']>> & {};

const DCR_PREFIX = 'dcr.';
const CIMD_CACHE_MS = 5 * 60_000;
const DCR_TTL_SECONDS = 60 * 60 * 24 * 365;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Redirect targets a client may name in its metadata document: https, http on loopback (native
 * apps), or a private-use scheme of a native app. Never script-like or local-file schemes.
 */
export function isAcceptableRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  return !['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:'].includes(
    url.protocol,
  );
}

const CimdDocument = z.looseObject({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  client_uri: z.string().optional(),
  logo_uri: z.string().optional(),
  redirect_uris: z
    .array(z.string().refine(isAcceptableRedirectUri, 'Unsupported redirect_uri'))
    .min(1)
    .max(20),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  scope: z.string().optional(),
});

/**
 * Client registry without a database:
 *
 * - **Client ID Metadata Documents** (the 2026-07-28 default): the client_id is an https URL;
 *   its JSON metadata document is fetched (SSRF-guarded, cached briefly) and must name itself.
 * - **Dynamic Client Registration** (deprecated in 2026-07-28, kept for older clients): the
 *   registration is sealed into the returned client_id, so nothing is stored server-side.
 */
export class StatelessClientsStore implements OAuthRegisteredClientsStore {
  private readonly cimdCache = new Map<string, { at: number; client: ClientInfo }>();

  constructor(
    private readonly sealer: TokenSealer,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getClient(clientId: string): Promise<ClientInfo | undefined> {
    if (clientId.startsWith('https://')) return this.getCimdClient(clientId);
    if (clientId.startsWith(DCR_PREFIX)) {
      try {
        const sealed = await this.sealer.open(clientId.slice(DCR_PREFIX.length), 'mcp-client');
        return { ...(sealed.client as ClientInfo), client_id: clientId };
      } catch (err) {
        if (err instanceof InvalidSealedToken) return undefined;
        throw err;
      }
    }
    return undefined;
  }

  async registerClient(client: Omit<ClientInfo, 'client_id' | 'client_id_issued_at'>): Promise<ClientInfo> {
    const issuedAt = Math.floor(Date.now() / 1000);
    const sealed = await this.sealer.seal(
      'mcp-client',
      { client: { ...client, client_id_issued_at: issuedAt } },
      DCR_TTL_SECONDS,
    );
    return { ...client, client_id: DCR_PREFIX + sealed, client_id_issued_at: issuedAt } as ClientInfo;
  }

  private async getCimdClient(clientId: string): Promise<ClientInfo | undefined> {
    const cached = this.cimdCache.get(clientId);
    if (cached && Date.now() - cached.at < CIMD_CACHE_MS) return cached.client;
    try {
      const { bytes } = await safeFetchBytes(clientId, {
        maxBytes: 64 * 1024,
        timeoutMs: 5000,
        maxRedirects: 0,
        headers: { accept: 'application/json' },
        fetch: this.fetchImpl,
      });
      const doc = CimdDocument.parse(JSON.parse(new TextDecoder().decode(bytes)));
      if (doc.client_id !== clientId) {
        logger.warn({ clientId }, 'client metadata document does not name itself');
        return undefined;
      }
      if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== 'none') {
        // Only public clients are supported via CIMD (no private_key_jwt).
        logger.warn({ clientId, method: doc.token_endpoint_auth_method }, 'unsupported CIMD auth method');
        return undefined;
      }
      const client: ClientInfo = {
        client_id: clientId,
        client_name: doc.client_name,
        client_uri: doc.client_uri,
        logo_uri: doc.logo_uri,
        redirect_uris: doc.redirect_uris,
        grant_types: doc.grant_types ?? ['authorization_code', 'refresh_token'],
        response_types: doc.response_types ?? ['code'],
        token_endpoint_auth_method: 'none',
        scope: doc.scope,
      } as ClientInfo;
      if (this.cimdCache.size > 1000) this.cimdCache.clear();
      this.cimdCache.set(clientId, { at: Date.now(), client });
      return client;
    } catch (err) {
      logger.warn({ clientId, err: (err as Error).message }, 'could not load client metadata document');
      return undefined;
    }
  }
}
