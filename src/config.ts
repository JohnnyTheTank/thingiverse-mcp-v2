import { z } from 'zod';

const booleanish = z
  .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const csv = z
  .string()
  .optional()
  .transform((v) =>
    v
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  );

const EnvSchema = z.object({
  THINGIVERSE_TOKEN: optionalString,
  THINGIVERSE_API_URL: z.url().default('https://api.thingiverse.com'),
  THINGIVERSE_WEB_URL: z.url().default('https://www.thingiverse.com'),
  THINGIVERSE_READ_ONLY: booleanish,
  THINGIVERSE_DOWNLOAD_DIR: optionalString,
  THINGIVERSE_UPLOAD_DIRS: csv,
  THINGIVERSE_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  THINGIVERSE_CLIENT_ID: optionalString,
  THINGIVERSE_CLIENT_SECRET: optionalString,

  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  PUBLIC_URL: optionalString.pipe(z.url().optional()),
  ALLOWED_HOSTS: csv,
  ALLOWED_ORIGINS: csv,
  AUTH_SECRET: optionalString,
  MCP_API_KEY: optionalString,
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 60 * 24 * 30),
  MAX_SESSION_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 60 * 24 * 90),
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(50 * 1024 * 1024),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof EnvSchema>;

export type Transport = 'stdio' | 'http';

export interface Config {
  transport: Transport;
  thingiverse: {
    token: string | undefined;
    apiUrl: string;
    webUrl: string;
    timeoutMs: number;
    clientId: string | undefined;
    clientSecret: string | undefined;
  };
  readOnly: boolean;
  downloadDir: string | undefined;
  /** Folders local uploads may read from (stdio only). */
  uploadDirs: string[];
  maxUploadBytes: number;
  http: {
    host: string;
    port: number;
    publicUrl: URL;
    allowedHosts: string[];
    allowedOrigins: string[];
    apiKey: string | undefined;
  };
  oauth:
    | {
        enabled: true;
        clientId: string;
        clientSecret: string;
        secret: Uint8Array;
        accessTokenTtlSeconds: number;
        refreshTokenTtlSeconds: number;
        /** Refreshing stops this long after the Thingiverse sign-in; the user then signs in again. */
        maxSessionSeconds: number;
      }
    | { enabled: false };
  logLevel: Env['LOG_LEVEL'];
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function decodeSecret(raw: string): Uint8Array {
  const isHex = /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0;
  const bytes = isHex ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64url');
  if (bytes.length < 32) {
    throw new ConfigError(
      'AUTH_SECRET must be at least 32 bytes (64 hex chars or 43 base64url chars). Generate one with: openssl rand -hex 32',
    );
  }
  return new Uint8Array(bytes.subarray(0, 32));
}

export function loadConfig(transport: Transport, env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new ConfigError(`Invalid environment configuration:\n${issues}`);
  }
  const e = parsed.data;

  const publicUrl = new URL(
    e.PUBLIC_URL ?? `http://${e.HOST === '0.0.0.0' ? 'localhost' : e.HOST}:${e.PORT}`,
  );

  const oauthRequested = Boolean(e.THINGIVERSE_CLIENT_ID || e.THINGIVERSE_CLIENT_SECRET);
  let oauth: Config['oauth'] = { enabled: false };
  if (transport === 'http' && oauthRequested) {
    if (!e.THINGIVERSE_CLIENT_ID || !e.THINGIVERSE_CLIENT_SECRET) {
      throw new ConfigError('OAuth mode needs both THINGIVERSE_CLIENT_ID and THINGIVERSE_CLIENT_SECRET.');
    }
    if (!e.AUTH_SECRET) {
      throw new ConfigError('OAuth mode needs AUTH_SECRET (generate with: openssl rand -hex 32).');
    }
    if (
      publicUrl.protocol !== 'https:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)
    ) {
      throw new ConfigError('PUBLIC_URL must use https in OAuth mode (http is only allowed for localhost).');
    }
    oauth = {
      enabled: true,
      clientId: e.THINGIVERSE_CLIENT_ID,
      clientSecret: e.THINGIVERSE_CLIENT_SECRET,
      secret: decodeSecret(e.AUTH_SECRET),
      accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlSeconds: e.REFRESH_TOKEN_TTL_SECONDS,
      maxSessionSeconds: e.MAX_SESSION_SECONDS,
    };
  }

  // A missing token is not fatal: the server still starts and lists its tools (so clients and
  // directory checks can inspect it), and every tool call explains how to get a token.

  return {
    transport,
    thingiverse: {
      token: e.THINGIVERSE_TOKEN,
      apiUrl: e.THINGIVERSE_API_URL.replace(/\/+$/, ''),
      webUrl: e.THINGIVERSE_WEB_URL.replace(/\/+$/, ''),
      timeoutMs: e.THINGIVERSE_TIMEOUT_MS,
      clientId: e.THINGIVERSE_CLIENT_ID,
      clientSecret: e.THINGIVERSE_CLIENT_SECRET,
    },
    readOnly: e.THINGIVERSE_READ_ONLY,
    downloadDir: transport === 'stdio' ? e.THINGIVERSE_DOWNLOAD_DIR : undefined,
    uploadDirs: transport === 'stdio' ? e.THINGIVERSE_UPLOAD_DIRS : [],
    maxUploadBytes: e.MAX_UPLOAD_BYTES,
    http: {
      host: e.HOST,
      port: e.PORT,
      publicUrl,
      allowedHosts: e.ALLOWED_HOSTS,
      allowedOrigins: e.ALLOWED_ORIGINS,
      apiKey: e.MCP_API_KEY,
    },
    oauth,
    logLevel: e.LOG_LEVEL,
  };
}
