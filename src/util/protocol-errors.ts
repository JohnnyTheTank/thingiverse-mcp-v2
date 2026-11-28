import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { ThingiverseApiError } from '../thingiverse/errors.js';

/**
 * For resources and prompts, which have no `isError` result: turn Thingiverse API errors into
 * protocol errors with a readable message. A missing object is Invalid Params (-32602), as the
 * 2026-07-28 revision requires for resources that do not exist.
 */
export async function withApiErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ThingiverseApiError) {
      const code = err.status === 404 ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError;
      throw new ProtocolError(code, err.toToolText());
    }
    throw err;
  }
}
