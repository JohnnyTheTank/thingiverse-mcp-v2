import { z } from 'zod';
import { toCollection, toMake, toThingSummary, toUserSummary } from '../thingiverse/mappers.js';
import { Collection, License, Make, Pagination, ThingSummary, UserSummary } from '../thingiverse/schemas.js';
import { guard, ok, PaginationInput, READ_ONLY, resourceLinkForThing, type ToolDeps } from './common.js';

const SearchType = z.enum(['things', 'users', 'collections', 'makes']);

export function registerSearchTools({ server, client }: ToolDeps) {
  server.registerTool(
    'thingiverse_search',
    {
      title: 'Search Thingiverse',
      description:
        'Full-text search across Thingiverse. Use type "things" (default) to find printable models; ' +
        'filters (sort, category_id, license, has_makes, is_featured, is_derivative, min_downloads) apply to things only. ' +
        'Returns compact summaries; call thingiverse_get_thing for details and files.',
      inputSchema: z.object({
        term: z.string().trim().min(1).max(200).describe('Search query, e.g. "benchy" or "cable clip 20mm".'),
        type: SearchType.default('things'),
        sort: z.enum(['relevant', 'popular', 'makes', 'newest', 'text']).default('relevant'),
        category_id: z.number().int().positive().optional().describe('Limit to a category id (things only).'),
        license: License.optional().describe('Only things with this license.'),
        has_makes: z.boolean().optional().describe('Only things that have at least one make.'),
        is_featured: z.boolean().optional(),
        is_derivative: z.boolean().optional().describe('true = only remixes, false = only originals.'),
        min_downloads: z.number().int().min(0).optional(),
        ...PaginationInput,
      }),
      outputSchema: z.object({
        type: SearchType,
        items: z.array(z.union([ThingSummary, UserSummary, Collection, Make])),
        ...Pagination,
      }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_search', async (a, ctx) => {
      const flag = (v: boolean | undefined) => (v === undefined ? undefined : v ? 1 : 0);
      const page = await client.list<unknown>(`/search/${encodeURIComponent(a.term)}/`, a.page, a.per_page, {
        signal: ctx.mcpReq.signal,
        query: {
          type: a.type,
          ...(a.type === 'things'
            ? {
                sort: a.sort,
                category_id: a.category_id,
                license: a.license,
                has_makes: flag(a.has_makes),
                is_featured: flag(a.is_featured),
                is_derivative: flag(a.is_derivative),
                min_downloads: a.min_downloads,
              }
            : {}),
        },
      });
      const items =
        a.type === 'things'
          ? page.items.map(toThingSummary)
          : a.type === 'users'
            ? page.items.map((u) => toUserSummary(u)).filter((u) => u !== undefined)
            : a.type === 'collections'
              ? page.items.map(toCollection)
              : page.items.map(toMake);
      const links =
        a.type === 'things'
          ? (items as ThingSummary[]).slice(0, 10).map((t) => resourceLinkForThing(t.id, t.name))
          : [];
      return ok(
        {
          type: a.type,
          items,
          page: page.page,
          per_page: page.perPage,
          next_page: page.nextPage,
          ...(page.total !== undefined ? { total: page.total } : {}),
        },
        links,
      );
    }),
  );
}
