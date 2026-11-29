import { describe, expect, it, vi } from 'vitest';

// The pre-check (dns/promises) is told the host is public; the connection-time lookup (node:dns)
// still resolves for real. This simulates a DNS rebinding answer that changes between the two.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.215.14', family: 4 }]),
}));

const { isBlockedAddress, safeFetchBytes, UnsafeUrlError } = await import('../src/util/safe-fetch.js');

describe('isBlockedAddress', () => {
  it.each([
    '93.184.215.14',
    '140.82.112.3',
    '8.8.8.8',
    '::ffff:8.8.8.8',
    '2606:4700::1111',
    '2a00:1450:4001:80b::200e',
  ])('allows public %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.178.1',
    '169.254.169.254',
    '100.64.0.1',
    '192.0.2.5',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '::1',
    '::',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001:db8::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    'fd00::1',
    'fe80::1',
    'ff02::1',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });
});

describe('safeFetchBytes', () => {
  it('re-checks the address it connects to, so DNS rebinding cannot reach private hosts', async () => {
    // Pre-check sees a public address (mocked); the real connection would go to 127.0.0.1.
    const err = await safeFetchBytes('https://localhost:4443/secret', {
      maxBytes: 1024,
      timeoutMs: 5000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as Error).message).toMatch(/non-public address/);
  });

  it('rejects private IP literals and non-https URLs before connecting', async () => {
    await expect(safeFetchBytes('https://10.0.0.1/x', { maxBytes: 1 })).rejects.toThrow(/non-public/);
    await expect(safeFetchBytes('http://example.com/x', { maxBytes: 1 })).rejects.toThrow(/https/);
  });
});
