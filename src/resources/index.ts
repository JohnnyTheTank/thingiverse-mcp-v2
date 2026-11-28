import { ProtocolError, ProtocolErrorCode, ResourceTemplate } from '@modelcontextprotocol/server';
import { toCollection, toThingSummary, toUser } from '../thingiverse/mappers.js';
import { fetchCategories } from '../tools/browse.js';
import type { ToolDeps } from '../tools/common.js';
import { fetchThingDetail } from '../tools/things.js';
import { withApiErrors } from '../util/protocol-errors.js';

const json = (uri: URL, data: unknown) => ({
  contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
});

function intVar(value: string | string[] | undefined, name: string): number {
  const v = Array.isArray(value) ? value[0] : value;
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n <= 0) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid ${name}: ${String(v)}`);
  }
  return n;
}

function strVar(value: string | string[] | undefined, name: string, pattern: RegExp): string {
  const v = Array.isArray(value) ? value[0] : value;
  if (!v || !pattern.test(v))
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid ${name}: ${String(v)}`);
  return v;
}

export function registerResources({ server, client }: ToolDeps) {
  // Category names are global and change rarely, so shared caches may keep them for an hour.
  server.registerResource(
    'categories',
    'thingiverse://categories',
    {
      title: 'Thingiverse categories',
      description: 'All categories with slugs and subcategories.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 60 * 60 * 1000, cacheScope: 'public' },
    },
    (uri, ctx) =>
      withApiErrors(async () => json(uri, await fetchCategories(client, true, ctx.mcpReq.signal))),
  );

  server.registerResource(
    'thing',
    new ResourceTemplate('thingiverse://thing/{id}', { list: undefined }),
    {
      title: 'Thing',
      description: 'A thing with its files and images, as JSON.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 60_000, cacheScope: 'private' },
    },
    (uri, vars, ctx) =>
      withApiErrors(async () =>
        json(
          uri,
          await fetchThingDetail(
            client,
            intVar(vars.id, 'id'),
            ['files', 'images'],
            20_000,
            ctx.mcpReq.signal,
          ),
        ),
      ),
  );

  server.registerResource(
    'user',
    new ResourceTemplate('thingiverse://user/{username}', { list: undefined }),
    {
      title: 'User profile',
      description: 'A Thingiverse user profile, as JSON.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 5 * 60_000, cacheScope: 'private' },
    },
    (uri, vars, ctx) =>
      withApiErrors(async () => {
        const name = strVar(vars.username, 'username', /^[\w.-]{1,64}$/);
        return json(
          uri,
          toUser(await client.get(`/users/${encodeURIComponent(name)}`, { signal: ctx.mcpReq.signal })),
        );
      }),
  );

  server.registerResource(
    'collection',
    new ResourceTemplate('thingiverse://collection/{id}', { list: undefined }),
    {
      title: 'Collection',
      description: 'A collection with its first 50 things, as JSON.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 60_000, cacheScope: 'private' },
    },
    (uri, vars, ctx) =>
      withApiErrors(async () => {
        const id = intVar(vars.id, 'id');
        const signal = ctx.mcpReq.signal;
        const [raw, things] = await Promise.all([
          client.get(`/collections/${id}/`, { signal }),
          client.list(`/collections/${id}/things`, 1, 50, { signal }),
        ]);
        return json(uri, { ...toCollection(raw), things: things.items.map(toThingSummary) });
      }),
  );

  server.registerResource(
    'category',
    new ResourceTemplate('thingiverse://category/{slug}', {
      list: undefined,
      complete: {
        slug: async (value) => {
          const cats = await fetchCategories(client, true).catch(() => []);
          const slugs = cats.flatMap((c) => [c.slug, ...(c.children ?? []).map((ch) => ch.slug)]);
          const needle = value.toLowerCase();
          return slugs.filter((s): s is string => Boolean(s?.toLowerCase().includes(needle))).slice(0, 50);
        },
      },
    }),
    {
      title: 'Category',
      description: 'The newest things in a category, as JSON.',
      mimeType: 'application/json',
      cacheHint: { ttlMs: 5 * 60_000, cacheScope: 'public' },
    },
    (uri, vars, ctx) =>
      withApiErrors(async () => {
        const slug = strVar(vars.slug, 'slug', /^[\w-]+$/);
        const page = await client.list(`/categories/${encodeURIComponent(slug)}/things`, 1, 30, {
          signal: ctx.mcpReq.signal,
        });
        return json(uri, { slug, things: page.items.map(toThingSummary) });
      }),
  );
}
