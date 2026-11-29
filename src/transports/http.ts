import { timingSafeEqual } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { createOAuth } from '../auth/router.js';
import { type Config, ConfigError } from '../config.js';
import { logger } from '../logger.js';
import { createServer, SERVER_VERSION } from '../server.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export interface HttpAppOptions {
  /** Injected for tests: fetch used for Thingiverse API and OAuth calls. */
  fetch?: typeof fetch;
}

/**
 * Streamable HTTP endpoint at `/mcp`, stateless per the 2026-07-28 revision: no sessions, no GET
 * stream; every request builds a fresh server from the factory. 2025-era clients are served by
 * the SDK's stateless legacy fallback from the same factory.
 */
export function createHttpApp(config: Config, opts: HttpAppOptions = {}) {
  const { host, allowedHosts, allowedOrigins, apiKey, publicUrl } = config.http;
  const isLoopback = LOOPBACK.has(host);
  if (!isLoopback && !config.oauth.enabled && !apiKey) {
    throw new ConfigError(
      `Refusing to expose ${host}:${config.http.port} without authentication. Configure OAuth or set MCP_API_KEY.`,
    );
  }
  // Base64 uploads arrive inside the JSON-RPC body (base64 adds ~33%).
  const maxBody = Math.ceil(config.maxUploadBytes * 1.4) + 1024 * 1024;

  const app = createMcpExpressApp({
    host,
    allowedHosts: allowedHosts.length ? allowedHosts : isLoopback ? undefined : [publicUrl.hostname],
    ...(allowedOrigins.length ? { allowedOrigins } : {}),
    jsonLimit: `${maxBody}b`,
  });
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', version: SERVER_VERSION });
  });

  let auth: RequestHandler;
  if (config.oauth.enabled) {
    const oauth = createOAuth(config as Config & { oauth: { enabled: true } }, opts.fetch);
    app.use(oauth.router);
    auth = oauth.requireAuth;
  } else if (apiKey) {
    auth = apiKeyAuth(apiKey);
  } else {
    auth = (_req, _res, next) => next();
  }

  const handler = createMcpHandler(
    ({ authInfo }) => {
      const userToken = authInfo?.extra?.thingiverseToken;
      const token = typeof userToken === 'string' ? userToken : config.thingiverse.token;
      return createServer({ config, token, fetch: opts.fetch });
    },
    {
      maxRequestBodySize: maxBody,
      // Mostly malformed client requests (answered with 4xx); keep them out of the error log.
      onerror: (err) => logger.warn({ err: err.message }, 'mcp request rejected'),
    },
  );
  const node = toNodeHandler(handler, {
    maxRequestBodySize: maxBody,
    onerror: (err) => logger.error({ err }, 'mcp adapter error'),
  });

  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // Per Thingiverse user when known: client ids are chosen by the client (CIMD/DCR), so keying
    // on them alone would let one user spread requests over many self-made clients.
    keyGenerator: (req) => {
      const auth = (
        req as Request & { auth?: { clientId?: string; extra?: { thingiverseUserId?: unknown } } }
      ).auth;
      const userId = auth?.extra?.thingiverseUserId;
      if (typeof userId === 'string' && userId) return `user:${userId}`;
      if (auth?.clientId) return `client:${auth.clientId}`;
      return ipKeyGenerator(req.ip ?? '0.0.0.0');
    },
  });

  app.all('/mcp', auth, limiter, (req, res) => void node(req, res, req.body));

  return { app, handler };
}

function apiKeyAuth(apiKey: string): RequestHandler {
  const expected = Buffer.from(apiKey);
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? '';
    const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.setHeader('WWW-Authenticate', 'Bearer realm="thingiverse-mcp-v2"');
    res.status(401).json({ error: 'invalid_token', error_description: 'Missing or invalid API key.' });
  };
}

export async function startHttp(config: Config) {
  const { app, handler } = createHttpApp(config);
  const server: HttpServer = await new Promise((resolve, reject) => {
    const s = app.listen(config.http.port, config.http.host, () => resolve(s));
    s.once('error', reject);
  });
  if (!config.oauth.enabled && !config.thingiverse.token) {
    logger.warn('THINGIVERSE_TOKEN is not set: tools are listed, but every tool call will fail');
  }
  server.requestTimeout = 5 * 60_000;
  server.headersTimeout = 60_000;
  logger.info(
    {
      url: new URL('/mcp', config.http.publicUrl).href,
      auth: config.oauth.enabled ? 'oauth' : config.http.apiKey ? 'api-key' : 'none (loopback only)',
      readOnly: config.readOnly,
    },
    'thingiverse MCP server listening (Streamable HTTP)',
  );

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000).unref();
    server.close();
    await handler.close().catch(() => undefined);
    clearTimeout(force);
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  return server;
}
