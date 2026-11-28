import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import { createServer } from '../server.js';

/**
 * stdio: one connection, one pinned server instance. `serveStdio` negotiates the era: a
 * 2026-07-28 client (per-request `_meta` envelope, `server/discover`) and a 2025-era client
 * (`initialize` handshake) are both served from the same factory.
 */
export function startStdio(config: Config) {
  const token = config.thingiverse.token;
  if (!token) logger.warn('THINGIVERSE_TOKEN is not set: tools are listed, but every tool call will fail');
  const handle = serveStdio(() => createServer({ config, token }), {
    onerror: (err) => logger.error({ err }, 'stdio transport error'),
  });
  logger.info({ readOnly: config.readOnly }, 'thingiverse MCP server listening on stdio');

  const shutdown = async () => {
    await handle.close().catch(() => undefined);
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return handle;
}
