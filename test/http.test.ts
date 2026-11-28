import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createHttpApp } from '../src/transports/http.js';
import { fakeFetch, json, on } from './helpers/fake-fetch.js';

const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start(env: Record<string, string>, tvFetch: typeof fetch) {
  // Bind first to learn the port, so PUBLIC_URL can point at it.
  const probe = await import('node:http').then((http) => http.createServer());
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));

  const config = loadConfig('http', { HOST: '127.0.0.1', PORT: String(port), LOG_LEVEL: 'silent', ...env });
  const { app, handler } = createHttpApp(config, { fetch: tvFetch });
  const server = await new Promise<import('node:http').Server>((r) => {
    const s = app.listen(port, '127.0.0.1', () => r(s));
  });
  servers.push({
    close: () => {
      server.close();
      void handler.close();
    },
  });
  return `http://127.0.0.1:${port}`;
}

async function mcpClient(base: string, token?: string, era: 'modern' | 'legacy' = 'modern') {
  const client = new Client(
    { name: 'test', version: '0' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : {},
    }),
  );
  return client;
}

const api = fakeFetch([
  on('GET', '/users/me', (req) => json({ name: 'maker', auth: req.headers.get('authorization') })),
]);

describe('HTTP transport', () => {
  it('serves /healthz and rejects foreign Host headers (DNS rebinding)', async () => {
    const base = await start({ THINGIVERSE_TOKEN: 't' }, api.fetch);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    // fetch() cannot override Host, so use node:http directly.
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/mcp`, {
        method: 'POST',
        headers: { host: 'evil.example', 'content-type': 'application/json' },
      });
      req.on('response', (res) => resolve(res.statusCode ?? 0)).on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(403);
  });

  it('refuses to bind publicly without authentication', () => {
    const config = loadConfig('http', { HOST: '0.0.0.0', THINGIVERSE_TOKEN: 't', LOG_LEVEL: 'silent' });
    expect(() => createHttpApp(config)).toThrow(/without authentication/);
  });

  it.each(['modern', 'legacy'] as const)('serves MCP with a static token (%s era)', async (era) => {
    const base = await start({ THINGIVERSE_TOKEN: 'static-token' }, api.fetch);
    const client = await mcpClient(base, undefined, era);
    const res = await client.callTool({ name: 'thingiverse_get_user', arguments: {} });
    expect(res.structuredContent).toMatchObject({ username: 'maker' });
    await client.close();
  });

  it('enforces MCP_API_KEY', async () => {
    const base = await start({ THINGIVERSE_TOKEN: 't', MCP_API_KEY: 'k'.repeat(32) }, api.fetch);
    await expect(mcpClient(base)).rejects.toThrow();
    const client = await mcpClient(base, 'k'.repeat(32));
    expect((await client.listTools()).tools.length).toBeGreaterThan(5);
    await client.close();
  });
});

describe('OAuth bridge', () => {
  const env = {
    THINGIVERSE_CLIENT_ID: 'tv-client',
    THINGIVERSE_CLIENT_SECRET: 'tv-secret',
    AUTH_SECRET: randomBytes(32).toString('hex'),
  };
  const tv = fakeFetch([
    on('POST', '/login/oauth/access_token', async (req) => {
      const body = new URLSearchParams(String(req.body));
      if (body.get('code') !== 'tv-code' || body.get('client_secret') !== 'tv-secret') {
        return new Response('bad', { status: 400 });
      }
      return new Response('access_token=tv-user-token&token_type=bearer', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
    }),
    on('POST', '/login/oauth/tokeninfo', () => json({ audience: 'tv-client', user_id: '244' })),
    on('GET', '/users/me', (req) =>
      req.headers.get('authorization') === 'Bearer tv-user-token'
        ? json({ name: 'oauth-user' })
        : json({ error: 'Unauthorized' }, { status: 401 }),
    ),
  ]);

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = 'http://127.0.0.1:9999/callback';

  async function login(base: string) {
    const reg = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        client_name: 'Test',
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    expect(client_id).toMatch(/^dcr\./);

    const authorize = new URL(`${base}/authorize`);
    for (const [k, v] of Object.entries({
      client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: `${base}/mcp`,
    })) {
      authorize.searchParams.set(k, v);
    }
    const toTv = await fetch(authorize, { redirect: 'manual' });
    expect(toTv.status).toBe(302);
    const tvUrl = new URL(toTv.headers.get('location') ?? '');
    expect(tvUrl.origin + tvUrl.pathname).toBe('https://www.thingiverse.com/login/oauth/authorize');
    expect(tvUrl.searchParams.get('client_id')).toBe('tv-client');
    expect(tvUrl.searchParams.get('redirect_uri')).toBe(`${base}/oauth/thingiverse/callback`);

    const cb = await fetch(
      `${base}/oauth/thingiverse/callback?code=tv-code&state=${encodeURIComponent(tvUrl.searchParams.get('state') ?? '')}`,
      { redirect: 'manual' },
    );
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get('location') ?? '');
    expect(back.origin + back.pathname).toBe(redirectUri);
    expect(back.searchParams.get('state')).toBe('xyz');
    expect(back.searchParams.get('iss')).toBe(base);
    const code = back.searchParams.get('code') ?? '';
    expect(code).not.toBe('');
    return { client_id, code };
  }

  const tokenRequest = (base: string, params: Record<string, string>) =>
    fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    });

  it('publishes RFC 9728 / RFC 8414 metadata and challenges unauthenticated requests', async () => {
    const base = await start(env, tv.fetch);
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [`${base}/`] });
    const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(asm).toMatchObject({
      issuer: `${base}/`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(
      /resource_metadata=".*oauth-protected-resource\/mcp"/,
    );
  });

  it('runs the full authorization code + PKCE flow and serves MCP as the Thingiverse user', async () => {
    const base = await start(env, tv.fetch);
    const { client_id, code } = await login(base);

    const bad = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id,
      code,
      code_verifier: 'wrong'.repeat(10),
      redirect_uri: redirectUri,
    });
    expect(bad.status).toBe(400);

    const res = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: `${base}/mcp`,
    });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.access_token).not.toContain('tv-user-token');

    const replay = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });
    expect(replay.status).toBe(400);

    const client = await mcpClient(base, tokens.access_token);
    const me = await client.callTool({ name: 'thingiverse_get_user', arguments: {} });
    expect(me.structuredContent).toMatchObject({ username: 'oauth-user' });
    await client.close();

    const refreshed = await tokenRequest(base, {
      grant_type: 'refresh_token',
      client_id,
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { access_token: string }).access_token).toBeTruthy();
  });

  it('rejects tokens for another resource and garbage bearer tokens', async () => {
    const base = await start(env, tv.fetch);
    const { client_id, code } = await login(base);
    const res = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: 'https://other.example/mcp',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_target');

    await expect(mcpClient(base, 'not-a-token')).rejects.toThrow();
  });
});
