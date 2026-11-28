import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { type Config, loadConfig } from '../../src/config.js';
import { createServer } from '../../src/server.js';

export function testConfig(
  overrides: Record<string, string> = {},
  transport: 'stdio' | 'http' = 'stdio',
): Config {
  return loadConfig(transport, { THINGIVERSE_TOKEN: 'test-token', LOG_LEVEL: 'silent', ...overrides });
}

export interface HarnessOptions {
  config?: Config;
  thingiverseFetch: typeof fetch;
  era?: 'modern' | 'legacy';
  /** 'http' goes through createMcpHandler (stateless); 'stdio' through serveStdio over an in-memory pipe. */
  via?: 'http' | 'stdio';
  /** Thingiverse token handed to the server; `null` simulates a server started without one. */
  token?: string | null;
  elicitation?: (params: { message: string }) => {
    action: 'accept' | 'decline' | 'cancel';
    content?: unknown;
  };
}

/**
 * Connects a real MCP client to the server through `createMcpHandler` (the Streamable HTTP entry),
 * in-process. `era: 'modern'` pins 2026-07-28; `legacy` speaks the 2025 initialize handshake.
 */
export async function connect(opts: HarnessOptions) {
  const config = opts.config ?? testConfig();
  const token =
    opts.token === null ? undefined : (opts.token ?? `token-${Math.random().toString(36).slice(2)}`);
  const factory = () => createServer({ config, token, fetch: opts.thingiverseFetch });

  const client = new Client(
    { name: 'test-client', version: '0.0.0' },
    {
      capabilities: opts.elicitation ? { elicitation: { form: {} } } : {},
      ...(opts.era === 'legacy' ? {} : { versionNegotiation: { mode: { pin: '2026-07-28' } } }),
    },
  );
  if (opts.elicitation) {
    const answer = opts.elicitation;
    client.setRequestHandler(
      'elicitation/create',
      async (req) => answer(req.params as { message: string }) as never,
    );
  }
  if (opts.via === 'stdio') {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(factory, { transport: serverSide as never });
    await client.connect(clientSide);
    return {
      client,
      async close() {
        await client.close();
        await handle.close();
      },
    };
  }
  const handler = createMcpHandler(factory);
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  return {
    client,
    async close() {
      await client.close();
      await handler.close();
    },
  };
}
