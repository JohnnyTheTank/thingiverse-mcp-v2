import { mcpAuthMetadataRouter, requireBearerAuth } from '@modelcontextprotocol/express';
import {
  authorizationHandler,
  clientRegistrationHandler,
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  tokenHandler,
} from '@modelcontextprotocol/server-legacy/auth';
import express, { type RequestHandler } from 'express';
import type { Config } from '../config.js';
import { StatelessClientsStore } from './clients.js';
import { TokenSealer } from './crypto.js';
import { CALLBACK_PATH, CONSENT_PATH, ThingiverseOAuthProvider } from './provider.js';

export interface OAuthSetup {
  router: express.Router;
  requireAuth: RequestHandler;
  provider: ThingiverseOAuthProvider;
}

/**
 * Wires the authorization server endpoints and the resource-server guard:
 *
 * - `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414)
 * - `/authorize` (shows a per-client consent page), `/token` (PKCE S256 enforced), `/register` (DCR fallback)
 * - `/oauth/consent` (the consent form; approval continues to Thingiverse)
 * - `/oauth/thingiverse/callback` (Thingiverse → us)
 * - a bearer guard for `/mcp` that answers 401 with `WWW-Authenticate: Bearer resource_metadata=…`
 */
export function createOAuth(
  config: Config & { oauth: { enabled: true } },
  fetchImpl: typeof fetch = fetch,
): OAuthSetup {
  const issuerUrl = new URL(config.http.publicUrl.origin);
  const sealer = new TokenSealer(config.oauth.secret, issuerUrl.href);
  const clientsStore = new StatelessClientsStore(sealer, fetchImpl);
  const provider = new ThingiverseOAuthProvider(config, clientsStore, sealer, fetchImpl);
  const mcpUrl = new URL(provider.resourceUrl);

  const oauthMetadata = {
    ...createOAuthMetadata({ provider, issuerUrl }),
    // 2026-07-28: Client ID Metadata Documents are the preferred registration mechanism.
    client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  };

  const router = express.Router();
  router.use(
    mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl: mcpUrl,
      resourceName: 'Thingiverse MCP',
    }),
  );
  router.use('/authorize', authorizationHandler({ provider, issuerUrl }));
  router.use('/token', tokenHandler({ provider }));
  router.use(
    '/register',
    clientRegistrationHandler({ clientsStore, clientIdGeneration: false, clientSecretExpirySeconds: 0 }),
  );
  router.post(CONSENT_PATH, express.urlencoded({ extended: false, limit: '32kb' }), provider.consent);
  router.get(CALLBACK_PATH, provider.callback);

  const requireAuth = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });

  return { router, requireAuth, provider };
}
