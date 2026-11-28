import { z } from 'zod';
import type { ThingiverseClient } from '../thingiverse/client.js';
import {
  toCategory,
  toComment,
  toFile,
  toImage,
  toMake,
  toThingDetail,
  toThingSummary,
} from '../thingiverse/mappers.js';
import {
  Comment,
  FileInfo,
  ImageInfo,
  Make,
  Pagination,
  pageOf,
  ThingDetail,
  ThingSummary,
} from '../thingiverse/schemas.js';
import {
  guard,
  ok,
  PaginationInput,
  READ_ONLY,
  resourceLinkForThing,
  ThingId,
  type ToolDeps,
} from './common.js';

const Include = z.enum(['files', 'images', 'categories']);

/** Fetch a thing plus optional sub-resources in parallel. Shared by the tool and the resource template. */
export async function fetchThingDetail(
  client: ThingiverseClient,
  id: number,
  include: readonly z.infer<typeof Include>[],
  maxTextLength: number,
  signal?: AbortSignal,
): Promise<ThingDetail> {
  const [thing, files, images, categories] = await Promise.all([
    client.get<unknown>(`/things/${id}`, { signal }),
    include.includes('files') ? client.get<unknown[]>(`/things/${id}/files`, { signal }) : undefined,
    include.includes('images') ? client.get<unknown[]>(`/things/${id}/images`, { signal }) : undefined,
    include.includes('categories')
      ? client.get<unknown[]>(`/things/${id}/categories`, { signal })
      : undefined,
  ]);
  const detail = toThingDetail(thing, { maxTextLength });
  if (Array.isArray(files)) detail.files = files.map(toFile);
  if (Array.isArray(images)) detail.images = images.map(toImage);
  if (Array.isArray(categories)) detail.categories = categories.map(toCategory);
  return detail;
}

export function registerThingTools({ server, client }: ToolDeps) {
  server.registerTool(
    'thingiverse_get_thing',
    {
      title: 'Get thing details',
      description:
        'Get details for one thing: description, print instructions/settings, license, stats and tags. ' +
        'Use include to also fetch its files, images or categories in the same call.',
      inputSchema: z.object({
        thing_id: ThingId,
        include: z.array(Include).max(3).default(['files']).describe('Sub-resources to include.'),
        max_text_length: z
          .number()
          .int()
          .min(200)
          .max(50_000)
          .default(4000)
          .describe('Truncate description/instructions/details to this many characters.'),
      }),
      outputSchema: ThingDetail,
      annotations: READ_ONLY,
    },
    guard('thingiverse_get_thing', async (a, ctx) => {
      const detail = await fetchThingDetail(
        client,
        a.thing_id,
        a.include,
        a.max_text_length,
        ctx.mcpReq.signal,
      );
      return ok(detail, [resourceLinkForThing(detail.id, detail.name)]);
    }),
  );

  server.registerTool(
    'thingiverse_list_thing_files',
    {
      title: 'List thing files',
      description:
        'List the downloadable files (STL, 3MF, STEP, …) of a thing with sizes. ' +
        'Use thingiverse_get_download_url with a file id to get a download link.',
      inputSchema: z.object({ thing_id: ThingId }),
      outputSchema: z.object({ thing_id: z.number(), files: z.array(FileInfo) }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_list_thing_files', async (a, ctx) => {
      const files = await client.get<unknown[]>(`/things/${a.thing_id}/files`, { signal: ctx.mcpReq.signal });
      return ok({ thing_id: a.thing_id, files: (Array.isArray(files) ? files : []).map(toFile) });
    }),
  );

  server.registerTool(
    'thingiverse_list_thing_images',
    {
      title: 'List thing images',
      description: 'List the images of a thing with display and thumbnail URLs.',
      inputSchema: z.object({ thing_id: ThingId }),
      outputSchema: z.object({ thing_id: z.number(), images: z.array(ImageInfo) }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_list_thing_images', async (a, ctx) => {
      const images = await client.get<unknown[]>(`/things/${a.thing_id}/images`, {
        signal: ctx.mcpReq.signal,
      });
      return ok({ thing_id: a.thing_id, images: (Array.isArray(images) ? images : []).map(toImage) });
    }),
  );

  server.registerTool(
    'thingiverse_list_thing_makes',
    {
      title: 'List makes of a thing',
      description: 'List makes (prints other users posted) of a thing. Useful to judge printability.',
      inputSchema: z.object({ thing_id: ThingId, ...PaginationInput }),
      outputSchema: pageOf(Make),
      annotations: READ_ONLY,
    },
    guard('thingiverse_list_thing_makes', async (a, ctx) => {
      const p = await client.list<unknown>(`/things/${a.thing_id}/copies`, a.page, a.per_page, {
        signal: ctx.mcpReq.signal,
      });
      return ok({ items: p.items.map(toMake), page: p.page, per_page: p.perPage, next_page: p.nextPage });
    }),
  );

  server.registerTool(
    'thingiverse_list_thing_comments',
    {
      title: 'List comments of a thing',
      description: 'List comments on a thing (newest first, unthreaded; parent_id links replies).',
      inputSchema: z.object({ thing_id: ThingId, ...PaginationInput }),
      outputSchema: pageOf(Comment),
      annotations: READ_ONLY,
    },
    guard('thingiverse_list_thing_comments', async (a, ctx) => {
      const p = await client.list<unknown>(`/things/${a.thing_id}/comments`, a.page, a.per_page, {
        signal: ctx.mcpReq.signal,
      });
      return ok({ items: p.items.map(toComment), page: p.page, per_page: p.perPage, next_page: p.nextPage });
    }),
  );

  server.registerTool(
    'thingiverse_get_thing_remixes',
    {
      title: 'Get remix relations',
      description:
        'Navigate the remix tree: "ancestors" are the things this one was remixed from, ' +
        '"derivatives" are remixes made from it.',
      inputSchema: z.object({
        thing_id: ThingId,
        direction: z.enum(['ancestors', 'derivatives']).default('derivatives'),
        ...PaginationInput,
      }),
      outputSchema: z.object({
        thing_id: z.number(),
        direction: z.enum(['ancestors', 'derivatives']),
        items: z.array(ThingSummary),
        ...Pagination,
      }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_get_thing_remixes', async (a, ctx) => {
      const p = await client.list<unknown>(`/things/${a.thing_id}/${a.direction}`, a.page, a.per_page, {
        signal: ctx.mcpReq.signal,
      });
      return ok({
        thing_id: a.thing_id,
        direction: a.direction,
        items: p.items.map(toThingSummary),
        page: p.page,
        per_page: p.perPage,
        next_page: p.nextPage,
      });
    }),
  );
}
