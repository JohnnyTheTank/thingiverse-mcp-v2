import {
  acceptedContent,
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import type { ThingiverseClient } from '../thingiverse/client.js';
import { ThingiverseApiError } from '../thingiverse/errors.js';
import { UserFacingError } from '../util/errors.js';

export { UserFacingError };

export interface ToolDeps {
  server: McpServer;
  client: ThingiverseClient;
  config: Config;
  /** Injected by tests only; downloads and URL uploads otherwise use the public-only fetch. */
  fetch?: typeof fetch;
}

/** Annotation presets. Every tool talks to an external service, so `openWorldHint` is always true. */
export const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;
export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
export const WRITE_IDEMPOTENT = { ...WRITE, idempotentHint: true } as const;
/**
 * Public or overwriting actions (comments, publishing, edits and uploads that can reach a public
 * thing). Marked destructive on purpose: clients put destructive tools in front of the user for
 * approval, and that approval is the only human checkpoint on clients without elicitation, where
 * the model could otherwise pass `confirm: true` on its own.
 */
export const PUBLIC = { ...WRITE, destructiveHint: true } as const;
export const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const PaginationInput = {
  page: z.number().int().min(1).default(1).describe('1-based page number.'),
  per_page: z.number().int().min(1).max(100).default(20).describe('Results per page (1-100).'),
};

export const ThingId = z.number().int().positive().describe('Numeric Thingiverse thing id, e.g. 763622.');

/** A successful tool result: structured data plus a JSON text block for clients without structured output. */
export function ok<T extends Record<string, unknown>>(
  data: T,
  extra: CallToolResult['content'] = [],
): CallToolResult & { structuredContent: T } {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }, ...extra],
    structuredContent: data,
  };
}

/** A tool-level error: reported to the model (isError) so it can correct itself, not as a protocol error. */
export function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

export function resourceLinkForThing(id: number, name: string): CallToolResult['content'][number] {
  return {
    type: 'resource_link',
    uri: `thingiverse://thing/${id}`,
    name: `thing-${id}`,
    title: name,
    mimeType: 'application/json',
  };
}

/**
 * Wraps a tool handler: known API errors become actionable `isError` results; anything else is
 * logged and reported generically so internals never leak to the client.
 */
export function guard<A, R extends CallToolResult | ReturnType<typeof inputRequired>>(
  name: string,
  fn: (args: A, ctx: ServerContext) => Promise<R>,
): (args: A, ctx: ServerContext) => Promise<R | CallToolResult> {
  return async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (err) {
      if (err instanceof ThingiverseApiError) return fail(err.toToolText());
      if (err instanceof UserFacingError) return fail(err.message);
      if (ctx.mcpReq.signal.aborted) return fail('The request was cancelled.');
      logger.error({ err, tool: name }, 'tool failed');
      return fail(`Unexpected error in ${name}. Please retry; if it persists, check the server logs.`);
    }
  };
}

/** Whether the requesting client can answer elicitation (2026-07-28 per-request envelope, or the 2025-era handshake). */
export function clientSupportsElicitation(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const modern = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined;
  if (modern) return Boolean(modern.elicitation);
  return Boolean(server.server.getClientCapabilities()?.elicitation);
}

const ConfirmSchema = z.object({
  confirm: z.boolean().describe('Set to true to proceed.'),
});

export const ConfirmInput = {
  confirm: z
    .boolean()
    .optional()
    .describe(
      'Only needed when the client cannot show a confirmation dialog: set to true after the user explicitly approved this action.',
    ),
};

export type Confirmation =
  | { proceed: true }
  | { proceed: false; result: CallToolResult | ReturnType<typeof inputRequired> };

/**
 * Human-in-the-loop confirmation for destructive or public actions.
 *
 * - Clients with elicitation get an `input_required` result (2026-07-28 multi-round-trip; on
 *   2025-era connections the SDK shim turns it into an `elicitation/create` request). The model
 *   cannot bypass this by passing `confirm: true`.
 * - Other clients must pass `confirm: true`; their own tool-approval UI (driven by
 *   `destructiveHint`) is the human checkpoint.
 */
export function requireConfirmation(
  deps: ToolDeps,
  ctx: ServerContext,
  message: string,
  confirmArg: boolean | undefined,
): Confirmation {
  if (clientSupportsElicitation(deps.server, ctx)) {
    const answer = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
    if (answer.kind === 'elicit' && answer.action !== 'accept') {
      return { proceed: false, result: fail('The user declined the action. Nothing was changed.') };
    }
    const accepted = acceptedContent(ctx.mcpReq.inputResponses, 'confirm', ConfirmSchema);
    if (accepted?.confirm === true) return { proceed: true };
    if (accepted) {
      return { proceed: false, result: fail('The user did not confirm the action. Nothing was changed.') };
    }
    return {
      proceed: false,
      result: inputRequired({
        inputRequests: { confirm: inputRequired.elicit({ message, requestedSchema: ConfirmSchema }) },
      }),
    };
  }
  if (confirmArg === true) return { proceed: true };
  return {
    proceed: false,
    result: fail(
      `Confirmation required: ${message}\nAsk the user to approve this exact action, then call the tool again with confirm: true.`,
    ),
  };
}
