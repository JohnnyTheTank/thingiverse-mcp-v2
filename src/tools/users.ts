import { z } from 'zod';
import { toCollection, toMake, toThingSummary, toUser } from '../thingiverse/mappers.js';
import { Collection, Make, Pagination, ThingSummary, User } from '../thingiverse/schemas.js';
import { guard, ok, PaginationInput, READ_ONLY, type ToolDeps } from './common.js';

export const Username = z
  .string()
  .regex(/^[\w.-]{1,64}$/, 'Usernames contain letters, digits, ".", "_" or "-".')
  .describe('Thingiverse username, or "me" for the authenticated user.');

const ContentKind = z.enum(['things', 'likes', 'favorites', 'collections', 'makes', 'downloads']);
const KIND_PATH: Record<z.infer<typeof ContentKind>, string> = {
  things: 'things',
  likes: 'likes',
  favorites: 'favorites',
  collections: 'collections',
  makes: 'copies',
  downloads: 'downloads',
};

export function registerUserTools({ server, client }: ToolDeps) {
  server.registerTool(
    'thingiverse_get_user',
    {
      title: 'Get user profile',
      description: 'Get a user profile with counts. Use "me" for the signed-in user.',
      inputSchema: z.object({ username: Username.default('me') }),
      outputSchema: User,
      annotations: READ_ONLY,
    },
    guard('thingiverse_get_user', async (a, ctx) => {
      const raw = await client.get<unknown>(`/users/${encodeURIComponent(a.username)}`, {
        signal: ctx.mcpReq.signal,
      });
      return ok(toUser(raw));
    }),
  );

  server.registerTool(
    'thingiverse_list_user_content',
    {
      title: 'List user content',
      description:
        'List what a user designed (things), liked, favorited, collected (collections), made (makes) or downloaded. ' +
        'Downloads are only visible for "me".',
      inputSchema: z.object({
        username: Username.default('me'),
        kind: ContentKind.default('things'),
        ...PaginationInput,
      }),
      outputSchema: z.object({
        username: z.string(),
        kind: ContentKind,
        items: z.array(z.union([ThingSummary, Collection, Make])),
        ...Pagination,
      }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_list_user_content', async (a, ctx) => {
      const p = await client.list<unknown>(
        `/users/${encodeURIComponent(a.username)}/${KIND_PATH[a.kind]}`,
        a.page,
        a.per_page,
        { signal: ctx.mcpReq.signal },
      );
      const map: (raw: unknown) => ThingSummary | Collection | Make =
        a.kind === 'collections' ? toCollection : a.kind === 'makes' ? toMake : toThingSummary;
      return ok({
        username: a.username,
        kind: a.kind,
        items: p.items.map(map),
        page: p.page,
        per_page: p.perPage,
        next_page: p.nextPage,
      });
    }),
  );
}
