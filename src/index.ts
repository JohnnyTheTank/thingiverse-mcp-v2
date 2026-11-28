import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, type Transport } from './config.js';
import { logger } from './logger.js';
import { SERVER_VERSION } from './server.js';

const HELP = `thingiverse-mcp-v2 ${SERVER_VERSION}

Usage: thingiverse-mcp-v2 [--transport stdio|http]

  --transport, -t   stdio (default) for local clients, http for a Streamable HTTP endpoint at /mcp
  --version, -v     print the version
  --help, -h        show this help

Configuration is read from environment variables; see .env.example.`;

async function main() {
  const { values } = parseArgs({
    options: {
      transport: { type: 'string', short: 't', default: process.env.MCP_TRANSPORT ?? 'stdio' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) return void console.log(HELP);
  if (values.version) return void console.log(SERVER_VERSION);
  if (values.transport !== 'stdio' && values.transport !== 'http') {
    throw new ConfigError(`Unknown transport "${values.transport}". Use stdio or http.`);
  }
  const config = loadConfig(values.transport as Transport);
  if (config.transport === 'stdio') {
    const { startStdio } = await import('./transports/stdio.js');
    startStdio(config);
  } else {
    const { startHttp } = await import('./transports/http.js');
    await startHttp(config);
  }
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    console.error(`thingiverse-mcp-v2: ${err.message}`);
  } else {
    logger.fatal({ err }, 'fatal error');
  }
  process.exit(1);
});
