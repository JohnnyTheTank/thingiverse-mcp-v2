import { pino } from 'pino';

/**
 * Logs go to stderr only: on stdio, stdout carries protocol messages exclusively.
 * MCP protocol logging (`notifications/message`) is deprecated as of 2026-07-28 (SEP-2577),
 * so it is intentionally not used.
 */
export const logger = pino(
  {
    name: 'thingiverse-mcp-v2',
    level: process.env.LOG_LEVEL ?? 'info',
    redact: {
      paths: [
        'token',
        'accessToken',
        'access_token',
        'authorization',
        '*.authorization',
        'headers.authorization',
      ],
      censor: '[redacted]',
    },
  },
  pino.destination({ fd: 2, sync: false }),
);

export type Logger = typeof logger;
