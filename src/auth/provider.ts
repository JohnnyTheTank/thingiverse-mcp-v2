import type { AuthInfo } from '@modelcontextprotocol/server';
import {
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  type OAuthServerProvider,
} from '@modelcontextprotocol/server-legacy/auth';
import type { Request, Response } from 'express';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import type { StatelessClientsStore } from './clients.js';
import {
  bindingMatches,
  browserBinding,
  CONSENT_PAGE_CSP,
  consentCookieName,
  renderConsentPage,
  setBindingCookie,
} from './consent.js';
import { InvalidSealedToken, ReplayGuard, type Sealed, type TokenSealer } from './crypto.js';

type Client = Parameters<OAuthServerProvider['authorize']>[0];
type AuthorizeParams = Parameters<OAuthServerProvider['authorize']>[1];
type Tokens = Awaited<ReturnType<OAuthServerProvider['exchangeAuthorizationCode']>>;

/** The MCP client's authorization request, carried through consent and the Thingiverse round trip. */
interface AuthRequest {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state?: string;
  resource: string;
  scopes?: string[];
}

interface StateClaims extends Sealed, AuthRequest {}

interface ConsentClaims extends Sealed {
  request: AuthRequest;
  binding: string;
}

interface CodeClaims extends Sealed {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  tv: string;
  user_id?: string;
  /** When the user signed in at Thingiverse (seconds); caps how long refreshing works. */
  auth_time: number;
  scopes?: string[];
}

interface TokenClaims extends Sealed {
  client_id: string;
  resource: string;
  tv: string;
  user_id?: string;
  /** Missing on tokens issued before the session cap existed; their clock starts at their own `iat`. */
  auth_time?: number;
}

export const CALLBACK_PATH = '/oauth/thingiverse/callback';
export const CONSENT_PATH = '/oauth/consent';
const STATE_TTL = 10 * 60;
const CONSENT_TTL = 10 * 60;
const CODE_TTL = 2 * 60;

/**
 * OAuth 2.1 authorization server for MCP clients that delegates the actual login to Thingiverse
 * ("third-party authorization flow").
 *
 * Thingiverse speaks a plain OAuth2 web flow (no PKCE, no resource indicators, no metadata), so
 * MCP clients never talk to it directly. Instead this server issues its own short-lived access
 * tokens, bound to the MCP resource URL, that carry the user's Thingiverse token encrypted inside.
 */
export class ThingiverseOAuthProvider implements OAuthServerProvider {
  /** The final redirect to the client comes from our callback, which appends `iss` itself. */
  readonly authorizationResponseIssParameterSupported = true;
  private readonly codes = new ReplayGuard();
  private readonly consents = new ReplayGuard();

  constructor(
    private readonly config: Config & { oauth: { enabled: true } },
    readonly clientsStore: StatelessClientsStore,
    private readonly sealer: TokenSealer,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get issuer(): string {
    return this.config.http.publicUrl.href.replace(/\/$/, '');
  }

  get resourceUrl(): string {
    return new URL('/mcp', this.config.http.publicUrl).href;
  }

  get callbackUrl(): string {
    return new URL(CALLBACK_PATH, this.config.http.publicUrl).href;
  }

  private checkResource(resource: URL | string | undefined): string {
    const expected = this.resourceUrl;
    if (resource === undefined) return expected;
    const got = typeof resource === 'string' ? resource : resource.href;
    if (got.replace(/\/$/, '') !== expected.replace(/\/$/, '')) {
      throw new InvalidTargetError(`This authorization server only issues tokens for ${expected}`);
    }
    return expected;
  }

  private get secureCookies(): boolean {
    return this.config.http.publicUrl.protocol === 'https:';
  }

  /**
   * First leg: show our own consent page naming the client and its redirect target. Only an
   * approval on that page (see `consent`) sends the browser on to Thingiverse.
   */
  async authorize(client: Client, params: AuthorizeParams, res: Response): Promise<void> {
    const resource = this.checkResource(params.resource);
    const cookieName = consentCookieName(this.secureCookies);
    const binding = browserBinding(res.req, cookieName);
    const request: AuthRequest = {
      client_id: client.client_id,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      state: params.state,
      resource,
      scopes: params.scopes,
    };
    const consentToken = await this.sealer.seal('tv-consent', { request, binding }, CONSENT_TTL);
    setBindingCookie(res, cookieName, binding, this.secureCookies);
    res.setHeader('Content-Security-Policy', CONSENT_PAGE_CSP);
    res
      .status(200)
      .type('html')
      .send(
        renderConsentPage({
          clientName: client.client_name,
          clientId: client.client_id,
          redirectUri: params.redirectUri,
          consentToken,
          action: new URL(CONSENT_PATH, this.config.http.publicUrl).pathname,
        }),
      );
  }

  /** Express handler for the consent form (POST, urlencoded). */
  readonly consent = async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    const reject = (status: number, text: string) => void res.status(status).type('text/plain').send(text);

    const origin = req.headers.origin;
    if (origin && origin !== 'null' && origin !== this.config.http.publicUrl.origin) {
      return reject(403, 'Cross-site consent submissions are not allowed.');
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const raw = typeof body.consent === 'string' ? body.consent : '';
    let ct: ConsentClaims;
    try {
      ct = await this.sealer.open<ConsentClaims>(raw, 'tv-consent');
    } catch {
      return reject(400, 'Invalid or expired sign-in attempt. Please start again from your MCP client.');
    }
    if (!bindingMatches(req, consentCookieName(this.secureCookies), ct.binding)) {
      return reject(
        400,
        'This approval did not come from the page shown in this browser. Please start again from your MCP client.',
      );
    }
    if (!this.consents.use(ct.jti, ct.exp)) {
      return reject(
        400,
        'This sign-in attempt was already answered. Please start again from your MCP client.',
      );
    }

    if (body.decision !== 'allow') {
      this.redirectBack(res, ct.request, {
        error: 'access_denied',
        error_description: 'The user denied access.',
      });
      return;
    }
    const state = await this.sealer.seal('tv-state', { ...ct.request }, STATE_TTL);
    const url = new URL('/login/oauth/authorize', this.config.thingiverse.webUrl);
    url.searchParams.set('client_id', this.config.oauth.clientId);
    url.searchParams.set('redirect_uri', this.callbackUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    res.redirect(303, url.href);
  };

  /** Final redirect to the MCP client, with its state and our issuer (RFC 9207). */
  private redirectBack(
    res: Response,
    st: { redirect_uri: string; state?: string },
    params: Record<string, string | undefined>,
  ) {
    const url = new URL(st.redirect_uri);
    for (const [k, v] of Object.entries({ ...params, state: st.state, iss: this.issuer })) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
    res.redirect(302, url.href);
  }

  /** Express handler for Thingiverse's redirect back to us. */
  readonly callback = async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    const rawState = typeof req.query.state === 'string' ? req.query.state : '';
    let st: StateClaims;
    try {
      st = await this.sealer.open<StateClaims>(rawState, 'tv-state');
    } catch {
      res
        .status(400)
        .type('text/plain')
        .send('Invalid or expired sign-in attempt. Please start again from your MCP client.');
      return;
    }
    const back = (params: Record<string, string | undefined>) => this.redirectBack(res, st, params);

    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    if (!code) {
      back({ error: 'access_denied', error_description: 'The Thingiverse sign-in was cancelled.' });
      return;
    }
    try {
      const tv = await this.exchangeWithThingiverse(code);
      const userId = await this.validateThingiverseToken(tv);
      const mcpCode = await this.sealer.seal(
        'mcp-code',
        {
          client_id: st.client_id,
          redirect_uri: st.redirect_uri,
          code_challenge: st.code_challenge,
          resource: st.resource,
          scopes: st.scopes,
          tv,
          user_id: userId,
          auth_time: Math.floor(Date.now() / 1000),
        },
        CODE_TTL,
      );
      back({ code: mcpCode });
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'thingiverse oauth callback failed');
      back({ error: 'server_error', error_description: 'Signing in with Thingiverse failed.' });
    }
  };

  async challengeForAuthorizationCode(client: Client, authorizationCode: string): Promise<string> {
    const code = await this.openCode(authorizationCode);
    if (code.client_id !== client.client_id)
      throw new InvalidGrantError('Authorization code was issued to another client');
    return code.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: Client,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<Tokens> {
    // PKCE is verified by the SDK's token handler (skipLocalPkceValidation is false).
    const code = await this.openCode(authorizationCode);
    if (code.client_id !== client.client_id)
      throw new InvalidGrantError('Authorization code was issued to another client');
    if (redirectUri !== undefined && redirectUri !== code.redirect_uri)
      throw new InvalidGrantError('redirect_uri mismatch');
    const boundResource = this.checkResource(resource ?? code.resource);
    if (!this.codes.use(code.jti, code.exp))
      throw new InvalidGrantError('Authorization code was already used');
    return this.issueTokens(client.client_id, boundResource, code.tv, code.user_id, code.auth_time);
  }

  async exchangeRefreshToken(
    client: Client,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<Tokens> {
    let rt: TokenClaims;
    try {
      rt = await this.sealer.open<TokenClaims>(refreshToken, 'mcp-rt');
    } catch {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (rt.client_id !== client.client_id)
      throw new InvalidGrantError('Refresh token was issued to another client');
    const boundResource = this.checkResource(resource ?? rt.resource);
    // Stateless refresh tokens cannot be revoked one by one, so a session has a hard end.
    const authTime = rt.auth_time ?? rt.iat;
    if (Math.floor(Date.now() / 1000) >= authTime + this.config.oauth.maxSessionSeconds) {
      throw new InvalidGrantError('The session has ended. Please sign in with Thingiverse again.');
    }
    return this.issueTokens(client.client_id, boundResource, rt.tv, rt.user_id, authTime);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let at: TokenClaims;
    try {
      at = await this.sealer.open<TokenClaims>(token, 'mcp-at');
    } catch (err) {
      throw new InvalidTokenError(err instanceof InvalidSealedToken ? err.message : 'Invalid access token');
    }
    return {
      token,
      clientId: at.client_id,
      scopes: [],
      expiresAt: at.exp,
      resource: new URL(at.resource),
      extra: { thingiverseToken: at.tv, thingiverseUserId: at.user_id },
    };
  }

  private async openCode(raw: string): Promise<CodeClaims> {
    try {
      return await this.sealer.open<CodeClaims>(raw, 'mcp-code');
    } catch {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
  }

  private async issueTokens(
    clientId: string,
    resource: string,
    tv: string,
    userId: string | undefined,
    authTime: number,
  ): Promise<Tokens> {
    const { accessTokenTtlSeconds, refreshTokenTtlSeconds, maxSessionSeconds } = this.config.oauth;
    const remaining = Math.max(1, authTime + maxSessionSeconds - Math.floor(Date.now() / 1000));
    const accessTtl = Math.min(accessTokenTtlSeconds, remaining);
    const claims = { client_id: clientId, resource, tv, user_id: userId, auth_time: authTime };
    return {
      access_token: await this.sealer.seal('mcp-at', claims, accessTtl),
      token_type: 'Bearer',
      expires_in: accessTtl,
      refresh_token: await this.sealer.seal('mcp-rt', claims, Math.min(refreshTokenTtlSeconds, remaining)),
    };
  }

  private async exchangeWithThingiverse(code: string): Promise<string> {
    const res = await this.fetchImpl(new URL('/login/oauth/access_token', this.config.thingiverse.webUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        client_id: this.config.oauth.clientId,
        client_secret: this.config.oauth.clientSecret,
        code,
        redirect_uri: this.callbackUrl,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Thingiverse token exchange failed (${res.status})`);
    let token: string | null = null;
    try {
      token = (JSON.parse(text) as { access_token?: string }).access_token ?? null;
    } catch {
      token = new URLSearchParams(text).get('access_token');
    }
    if (!token) throw new Error('Thingiverse token exchange returned no access_token');
    return token;
  }

  /** Confused-deputy check: the token must have been issued to *our* Thingiverse app. */
  private async validateThingiverseToken(token: string): Promise<string | undefined> {
    const res = await this.fetchImpl(new URL('/login/oauth/tokeninfo', this.config.thingiverse.webUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ access_token: token }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Thingiverse tokeninfo failed (${res.status})`);
    const info = (await res.json()) as { audience?: unknown; user_id?: unknown };
    if (String(info.audience) !== this.config.oauth.clientId) {
      throw new Error('Thingiverse token was issued to a different app');
    }
    return info.user_id === undefined ? undefined : String(info.user_id);
  }
}
