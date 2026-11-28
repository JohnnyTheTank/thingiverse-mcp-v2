import { z } from 'zod';
import { toCollection, toThingSummary } from '../thingiverse/mappers.js';
import { Collection, Pagination, ThingSummary } from '../thingiverse/schemas.js';
import { guard, ok, PaginationInput, READ_ONLY, type ToolDeps } from './common.js';

export const CollectionId = z.number().int().positive().describe('Numeric collection id.');

export function registerCollectionTools({ server, client }: ToolDeps) {
  server.registerTool(
    'thingiverse_get_collection',
    {
      title: 'Get collection',
      description: 'Get a collection and (optionally) a page of the things in it.',
      inputSchema: z.object({
        collection_id: CollectionId,
        include_things: z.boolean().default(true),
        ...PaginationInput,
      }),
      outputSchema: z.object({
        collection: Collection,
        things: z.object({ items: z.array(ThingSummary), ...Pagination }).optional(),
      }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_get_collection', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      const [raw, things] = await Promise.all([
        client.get<unknown>(`/collections/${a.collection_id}/`, { signal }),
        a.include_things
          ? client.list<unknown>(`/collections/${a.collection_id}/things`, a.page, a.per_page, { signal })
          : undefined,
      ]);
      return ok({
        collection: toCollection(raw),
        ...(things
          ? {
              things: {
                items: things.items.map(toThingSummary),
                page: things.page,
                per_page: things.perPage,
                next_page: things.nextPage,
              },
            }
          : {}),
      });
    }),
  );
}
