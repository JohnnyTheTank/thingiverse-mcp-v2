import { z } from 'zod';
import type { ThingiverseClient } from '../thingiverse/client.js';
import { toCategory, toThingSummary } from '../thingiverse/mappers.js';
import { Category, Pagination, ThingSummary } from '../thingiverse/schemas.js';
import { guard, ok, PaginationInput, READ_ONLY, type ToolDeps, UserFacingError } from './common.js';

const BrowseList = z.enum(['featured', 'newest', 'popular', 'verified', 'category', 'tag']);

export async function fetchCategories(
  client: ThingiverseClient,
  withChildren: boolean,
  signal?: AbortSignal,
): Promise<Category[]> {
  const raw = await client.get<unknown[]>('/categories', {
    signal,
    query: withChildren ? { return: 'complete' } : undefined,
  });
  return (Array.isArray(raw) ? raw : []).map(toCategory);
}

export function registerBrowseTools({ server, client }: ToolDeps) {
  server.registerTool(
    'thingiverse_browse',
    {
      title: 'Browse things',
      description:
        'Browse curated or recent things without a search term: featured, newest, popular, verified, ' +
        'or all things in a category (needs category_slug, see thingiverse_list_categories) or with a tag (needs tag).',
      inputSchema: z.object({
        list: BrowseList.default('popular'),
        category_slug: z
          .string()
          .regex(/^[\w-]+$/)
          .optional()
          .describe('Required when list is "category".'),
        tag: z
          .string()
          .regex(/^[\w-]{2,255}$/)
          .optional()
          .describe('Required when list is "tag".'),
        ...PaginationInput,
      }),
      outputSchema: z.object({ list: BrowseList, items: z.array(ThingSummary), ...Pagination }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_browse', async (a, ctx) => {
      let path: string;
      if (a.list === 'category') {
        if (!a.category_slug) throw new UserFacingError('list "category" needs category_slug.');
        path = `/categories/${encodeURIComponent(a.category_slug)}/things`;
      } else if (a.list === 'tag') {
        if (!a.tag) throw new UserFacingError('list "tag" needs tag.');
        path = `/tags/${encodeURIComponent(a.tag)}/things`;
      } else {
        path = `/${a.list}`;
      }
      const p = await client.list<unknown>(path, a.page, a.per_page, { signal: ctx.mcpReq.signal });
      return ok({
        list: a.list,
        items: p.items.map(toThingSummary),
        page: p.page,
        per_page: p.perPage,
        next_page: p.nextPage,
        ...(p.total !== undefined ? { total: p.total } : {}),
      });
    }),
  );

  server.registerTool(
    'thingiverse_list_categories',
    {
      title: 'List categories',
      description:
        'List Thingiverse categories with their slugs (for thingiverse_browse) and optionally subcategories.',
      inputSchema: z.object({
        include_children: z.boolean().default(false).describe('Also return subcategories.'),
      }),
      outputSchema: z.object({ categories: z.array(Category) }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_list_categories', async (a, ctx) => {
      return ok({ categories: await fetchCategories(client, a.include_children, ctx.mcpReq.signal) });
    }),
  );
}
