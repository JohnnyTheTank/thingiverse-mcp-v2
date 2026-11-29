import { hkdfSync, randomUUID } from 'node:crypto';
import { CompactEncrypt, compactDecrypt } from 'jose';

/**
 * Stateless, encrypted tokens (JWE, `dir` + A256GCM). Everything the server needs to remember
 * (OAuth state, auth codes, access/refresh tokens, DCR registrations) travels inside these, so
 * the HTTP server needs no database. Confidentiality matters: they embed the user's Thingiverse
 * token and DCR client secrets, which is why they are encrypted, not just signed.
 */
export type TokenType = 'tv-consent' | 'tv-state' | 'mcp-code' | 'mcp-at' | 'mcp-rt' | 'mcp-client';

export interface Sealed {
  typ: TokenType;
  iat: number;
  exp: number;
  jti: string;
  [key: string]: unknown;
}

export class InvalidSealedToken extends Error {
  override name = 'InvalidSealedToken';
}

export class TokenSealer {
  private readonly key: Uint8Array;

  constructor(
    secret: Uint8Array,
    private readonly issuer: string,
  ) {
    // Domain-separated subkey so AUTH_SECRET is never used directly.
    this.key = new Uint8Array(hkdfSync('sha256', secret, 'thingiverse-mcp-v2', 'jwe-a256gcm-v1', 32));
  }

  async seal(typ: TokenType, claims: Record<string, unknown>, ttlSeconds: number): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const payload: Sealed = { ...claims, typ, iat: now, exp: now + ttlSeconds, jti: randomUUID() };
    return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(payload)))
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ, kid: this.issuer })
      .encrypt(this.key);
  }

  async open<T extends Sealed = Sealed>(token: string, typ: TokenType): Promise<T> {
    let payload: T;
    try {
      const { plaintext, protectedHeader } = await compactDecrypt(token, this.key, {
        keyManagementAlgorithms: ['dir'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      if (protectedHeader.typ !== typ) throw new InvalidSealedToken('wrong token type');
      payload = JSON.parse(new TextDecoder().decode(plaintext)) as T;
    } catch (err) {
      if (err instanceof InvalidSealedToken) throw err;
      throw new InvalidSealedToken('token could not be decrypted');
    }
    if (payload.typ !== typ) throw new InvalidSealedToken('wrong token type');
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) {
      throw new InvalidSealedToken('token expired');
    }
    return payload;
  }
}

/** Best-effort single-use enforcement for auth codes within one process (bounded memory). */
export class ReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(private readonly max = 50_000) {}

  /** Returns false if the id was already used. */
  use(jti: string, exp: number): boolean {
    const now = Math.floor(Date.now() / 1000);
    if (this.seen.size >= this.max) {
      for (const [k, e] of this.seen) if (e < now) this.seen.delete(k);
      if (this.seen.size >= this.max) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, exp);
    return true;
  }
}
