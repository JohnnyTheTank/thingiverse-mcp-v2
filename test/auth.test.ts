import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isAcceptableRedirectUri, StatelessClientsStore } from '../src/auth/clients.js';
import { type Sealed, TokenSealer } from '../src/auth/crypto.js';
import { ThingiverseOAuthProvider } from '../src/auth/provider.js';
import { type Config, loadConfig } from '../src/config.js';
import { fakeFetch, json, on } from './helpers/fake-fetch.js';

const DAY = 24 * 60 * 60;

function setup(cimd?: unknown) {
  const config = loadConfig('http', {
    HOST: '127.0.0.1',
    LOG_LEVEL: 'silent',
    THINGIVERSE_CLIENT_ID: 'tv-client',
    THINGIVERSE_CLIENT_SECRET: 'tv-secret',
    AUTH_SECRET: randomBytes(32).toString('hex'),
  }) as Config & { oauth: { enabled: true } };
  const sealer = new TokenSealer(config.oauth.secret, 'test');
  const tv = fakeFetch([on('GET', '/cimd.json', () => json(cimd))]);
  const store = new StatelessClientsStore(sealer, tv.fetch);
  const provider = new ThingiverseOAuthProvider(config, store, sealer);
  return { config, sealer, store, provider };
}

describe('CIMD redirect_uris', () => {
  it.each([
    ['https://app.example/cb', true],
    ['http://127.0.0.1:3334/cb', true],
    ['http://localhost/cb', true],
    ['http://[::1]:8080/cb', true],
    ['com.example.app:/oauth', true],
    ['http://evil.example/cb', false],
    ['javascript:alert(1)', false],
    ['data:text/html,hi', false],
    ['file:///etc/passwd', false],
    ['https://app.example/cb#frag', false],
    ['not a url', false],
  ])('%s → %s', (uri, ok) => {
    expect(isAcceptableRedirectUri(uri)).toBe(ok);
  });

  it('rejects a metadata document with a script redirect_uri', async () => {
    const id = 'https://93.184.215.14/cimd.json';
    const { store } = setup({ client_id: id, redirect_uris: ['javascript:alert(document.cookie)'] });
    expect(await store.getClient(id)).toBeUndefined();
  });

  it('accepts a metadata document with an https redirect_uri', async () => {
    const id = 'https://93.184.215.14/cimd.json';
    const { store } = setup({ client_id: id, client_name: 'App', redirect_uris: ['https://app.example/cb'] });
    expect(await store.getClient(id)).toMatchObject({
      client_id: id,
      redirect_uris: ['https://app.example/cb'],
    });
  });
});

describe('session lifetime', () => {
  const client = { client_id: 'dcr.x', redirect_uris: ['https://app.example/cb'] } as never;

  async function refreshToken(sealer: TokenSealer, resource: string, authTime?: number) {
    return sealer.seal(
      'mcp-rt',
      {
        client_id: 'dcr.x',
        resource,
        tv: 'tv-token',
        user_id: '1',
        ...(authTime ? { auth_time: authTime } : {}),
      },
      30 * DAY,
    );
  }

  it('stops refreshing after MAX_SESSION_SECONDS (default 90 days)', async () => {
    const { sealer, provider } = setup();
    const now = Math.floor(Date.now() / 1000);
    const old = await refreshToken(sealer, provider.resourceUrl, now - 91 * DAY);
    await expect(provider.exchangeRefreshToken(client, old)).rejects.toThrow(/session has ended/);
  });

  it('keeps refreshing inside the session, without extending it', async () => {
    const { sealer, provider } = setup();
    const now = Math.floor(Date.now() / 1000);
    const rt = await refreshToken(sealer, provider.resourceUrl, now - 89 * DAY);
    const tokens = await provider.exchangeRefreshToken(client, rt);
    const next = await sealer.open<Sealed & { auth_time: number }>(tokens.refresh_token ?? '', 'mcp-rt');
    expect(next.auth_time).toBe(now - 89 * DAY);
    // About one day of session is left, so the new refresh token must not outlive it.
    expect(next.exp).toBeLessThanOrEqual(now + DAY + 5);
  });

  it('accepts refresh tokens from before the session cap and starts their clock', async () => {
    const { sealer, provider } = setup();
    const rt = await refreshToken(sealer, provider.resourceUrl);
    const tokens = await provider.exchangeRefreshToken(client, rt);
    const next = await sealer.open<Sealed & { auth_time: number }>(tokens.refresh_token ?? '', 'mcp-rt');
    expect(next.auth_time).toBeGreaterThan(0);
  });
});
