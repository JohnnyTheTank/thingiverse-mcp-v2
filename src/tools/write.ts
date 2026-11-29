import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { toCollection, toComment, toFile, toThingDetail } from '../thingiverse/mappers.js';
import { Collection, Comment, FileInfo, License, ThingDetail } from '../thingiverse/schemas.js';
import { resolveAllowedPath, sanitizeFileName } from '../util/paths.js';
import { assertPublicHttpsUrl, formatBytes, safeFetchBytes } from '../util/safe-fetch.js';
import { CollectionId } from './collections.js';
import {
  ConfirmInput,
  DESTRUCTIVE,
  guard,
  ok,
  PUBLIC,
  requireConfirmation,
  resourceLinkForThing,
  ThingId,
  type ToolDeps,
  UserFacingError,
  WRITE,
  WRITE_IDEMPOTENT,
} from './common.js';

const Tags = z
  .array(z.string().regex(/^[\w-]{2,255}$/, 'Tags are 2-255 letters, digits, "-" or "_".'))
  .max(50)
  .describe('Replaces all tags.');

const ThingFields = {
  description: z.string().max(50_000).optional().describe('Markdown description.'),
  instructions: z.string().max(50_000).optional().describe('Markdown print instructions / settings.'),
  is_wip: z.boolean().optional().describe('Mark as work in progress.'),
  tags: Tags.optional(),
};

export function registerWriteTools(deps: ToolDeps) {
  const { server, client, config } = deps;

  server.registerTool(
    'thingiverse_set_thing_like',
    {
      title: 'Like or unlike a thing',
      description: 'Like (liked: true) or remove your like from (liked: false) a thing.',
      inputSchema: z.object({ thing_id: ThingId, liked: z.boolean() }),
      outputSchema: z.object({ thing_id: z.number(), liked: z.boolean() }),
      annotations: WRITE_IDEMPOTENT,
    },
    guard('thingiverse_set_thing_like', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      if (a.liked) await client.post(`/things/${a.thing_id}/likes`, { signal });
      else await client.delete(`/things/${a.thing_id}/likes`, { signal });
      return ok({ thing_id: a.thing_id, liked: a.liked });
    }),
  );

  server.registerTool(
    'thingiverse_create_collection',
    {
      title: 'Create collection',
      description: 'Create a new collection for the signed-in user.',
      inputSchema: z.object({
        name: z.string().trim().min(1).max(255),
        description: z.string().max(5000).optional(),
      }),
      outputSchema: Collection,
      annotations: WRITE,
    },
    guard('thingiverse_create_collection', async (a, ctx) => {
      const raw = await client.post('/collections/', {
        body: { name: a.name, description: a.description ?? '' },
        signal: ctx.mcpReq.signal,
      });
      return ok(toCollection(raw));
    }),
  );

  server.registerTool(
    'thingiverse_add_to_collection',
    {
      title: 'Add thing to collection',
      description: 'Add a thing to one of your collections, with an optional note.',
      inputSchema: z.object({
        collection_id: CollectionId,
        thing_id: ThingId,
        note: z.string().max(1000).optional().describe('Why you collected it.'),
      }),
      outputSchema: z.object({ collection_id: z.number(), thing_id: z.number(), added: z.boolean() }),
      annotations: WRITE_IDEMPOTENT,
    },
    guard('thingiverse_add_to_collection', async (a, ctx) => {
      await client.post(`/collections/${a.collection_id}/thing/${a.thing_id}`, {
        body: a.note ? { description: a.note } : undefined,
        signal: ctx.mcpReq.signal,
      });
      return ok({ collection_id: a.collection_id, thing_id: a.thing_id, added: true });
    }),
  );

  server.registerTool(
    'thingiverse_remove_from_collection',
    {
      title: 'Remove thing from collection',
      description: 'Remove a thing from one of your collections. The thing itself is not affected.',
      inputSchema: z.object({ collection_id: CollectionId, thing_id: ThingId }),
      outputSchema: z.object({ collection_id: z.number(), thing_id: z.number(), removed: z.boolean() }),
      annotations: DESTRUCTIVE,
    },
    guard('thingiverse_remove_from_collection', async (a, ctx) => {
      await client.delete(`/collections/${a.collection_id}/thing/${a.thing_id}`, {
        signal: ctx.mcpReq.signal,
      });
      return ok({ collection_id: a.collection_id, thing_id: a.thing_id, removed: true });
    }),
  );

  server.registerTool(
    'thingiverse_post_comment',
    {
      title: 'Post a comment',
      description:
        'Post a public comment on a thing or a make, or reply to a comment (reply_to_comment_id). ' +
        'Comments are public and appear under your name, so the user is asked to confirm first.',
      inputSchema: z.object({
        target: z.enum(['thing', 'make']).default('thing'),
        target_id: z.number().int().positive().describe('Thing id or make id.'),
        body: z.string().trim().min(1).max(10_000).describe('Comment text (markdown).'),
        reply_to_comment_id: z.number().int().positive().optional(),
        ...ConfirmInput,
      }),
      outputSchema: Comment,
      annotations: PUBLIC,
    },
    guard('thingiverse_post_comment', async (a, ctx) => {
      const where = a.reply_to_comment_id
        ? `a reply to comment ${a.reply_to_comment_id}`
        : `${a.target} ${a.target_id}`;
      const gate = requireConfirmation(
        deps,
        ctx,
        `Post this public comment on ${where}?\n\n${a.body}`,
        a.confirm,
      );
      if (!gate.proceed) return gate.result;
      const signal = ctx.mcpReq.signal;
      const raw = a.reply_to_comment_id
        ? await client.post(`/comments/${a.reply_to_comment_id}/reply`, { body: { body: a.body }, signal })
        : await client.post(`/${a.target === 'thing' ? 'things' : 'copies'}/${a.target_id}/comments`, {
            body: { body: a.body },
            signal,
          });
      return ok(toComment(raw));
    }),
  );

  server.registerTool(
    'thingiverse_create_thing',
    {
      title: 'Create a thing',
      description:
        'Create a new, unpublished thing (draft). Then add files with thingiverse_upload_file and publish with ' +
        'thingiverse_publish_thing. For a remix, pass the original thing ids in remix_of.',
      inputSchema: z.object({
        name: z.string().trim().min(1).max(255),
        license: License.describe(
          'cc = CC BY, cc-sa = CC BY-SA, cc-nd, cc-nc-sa, cc-nc-nd, pd0 = public domain, gpl, lgpl, bsd.',
        ),
        category: z
          .string()
          .min(1)
          .describe('Full category name, e.g. "3D Printer Parts" (see thingiverse_list_categories).'),
        ...ThingFields,
        remix_of: z.array(ThingId).max(20).optional().describe('Ids of the things this is remixed from.'),
      }),
      outputSchema: ThingDetail,
      annotations: WRITE,
    },
    guard('thingiverse_create_thing', async (a, ctx) => {
      const raw = await client.post('/things/', {
        signal: ctx.mcpReq.signal,
        body: stripUndefined({
          name: a.name,
          license: a.license,
          category: a.category,
          description: a.description,
          instructions: a.instructions,
          is_wip: a.is_wip,
          tags: a.tags,
          ancestors: a.remix_of,
          is_remix: a.remix_of?.length ? true : undefined,
        }),
      });
      const detail = toThingDetail(raw);
      return ok(detail, [resourceLinkForThing(detail.id, detail.name)]);
    }),
  );

  server.registerTool(
    'thingiverse_update_thing',
    {
      title: 'Update a thing',
      description:
        'Update fields of one of your things. Only the fields you pass are changed; tags replace all tags. ' +
        'Changes to a published thing are public immediately, so the user is asked to confirm them.',
      inputSchema: z.object({
        thing_id: ThingId,
        name: z.string().trim().min(1).max(255).optional(),
        license: License.optional(),
        category: z.string().min(1).optional(),
        ...ThingFields,
        ...ConfirmInput,
      }),
      outputSchema: ThingDetail,
      annotations: { ...PUBLIC, idempotentHint: true },
    },
    guard('thingiverse_update_thing', async (a, ctx) => {
      const { thing_id, confirm, ...fields } = a;
      const body = stripUndefined(fields);
      if (Object.keys(body).length === 0) throw new UserFacingError('Pass at least one field to change.');
      const signal = ctx.mcpReq.signal;
      const thing = toThingDetail(await client.get(`/things/${thing_id}`, { signal }));
      if (thing.is_published) {
        const gate = requireConfirmation(
          deps,
          ctx,
          `Change the public thing ${thing_id} ("${thing.name}")? Everyone will see:\n\n${previewFields(body)}`,
          confirm,
        );
        if (!gate.proceed) return gate.result;
      }
      const raw = await client.patch(`/things/${thing_id}`, { body, signal });
      return ok(toThingDetail(raw));
    }),
  );

  server.registerTool(
    'thingiverse_publish_thing',
    {
      title: 'Publish a thing',
      description:
        'Publish one of your draft things so it becomes publicly visible. The user is asked to confirm.',
      inputSchema: z.object({ thing_id: ThingId, ...ConfirmInput }),
      outputSchema: ThingDetail,
      annotations: { ...PUBLIC, idempotentHint: true },
    },
    guard('thingiverse_publish_thing', async (a, ctx) => {
      const gate = requireConfirmation(
        deps,
        ctx,
        `Publish thing ${a.thing_id} publicly on Thingiverse?`,
        a.confirm,
      );
      if (!gate.proceed) return gate.result;
      const raw = await client.post(`/things/${a.thing_id}/publish`, { signal: ctx.mcpReq.signal });
      const detail = toThingDetail(raw && typeof raw === 'object' ? raw : { id: a.thing_id });
      return ok(detail.id ? detail : { ...detail, id: a.thing_id });
    }),
  );

  server.registerTool(
    'thingiverse_delete_thing',
    {
      title: 'Delete a thing',
      description:
        'Permanently delete one of your things, including its files. The user is asked to confirm.',
      inputSchema: z.object({ thing_id: ThingId, ...ConfirmInput }),
      outputSchema: z.object({ thing_id: z.number(), deleted: z.boolean() }),
      annotations: DESTRUCTIVE,
    },
    guard('thingiverse_delete_thing', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      const thing = toThingDetail(await client.get(`/things/${a.thing_id}`, { signal }));
      const gate = requireConfirmation(
        deps,
        ctx,
        `Permanently delete thing ${a.thing_id} ("${thing.name}") and all its files? This cannot be undone.`,
        a.confirm,
      );
      if (!gate.proceed) return gate.result;
      await client.delete(`/things/${a.thing_id}`, { signal });
      return ok({ thing_id: a.thing_id, deleted: true });
    }),
  );

  server.registerTool(
    'thingiverse_delete_file',
    {
      title: 'Delete a file from a thing',
      description: 'Permanently delete one file from one of your things. The user is asked to confirm.',
      inputSchema: z.object({ thing_id: ThingId, file_id: z.number().int().positive(), ...ConfirmInput }),
      outputSchema: z.object({ thing_id: z.number(), file_id: z.number(), deleted: z.boolean() }),
      annotations: DESTRUCTIVE,
    },
    guard('thingiverse_delete_file', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      const file = toFile(await client.get(`/things/${a.thing_id}/files/${a.file_id}`, { signal }));
      const gate = requireConfirmation(
        deps,
        ctx,
        `Permanently delete file "${file.name}" from thing ${a.thing_id}? This cannot be undone.`,
        a.confirm,
      );
      if (!gate.proceed) return gate.result;
      await client.delete(`/things/${a.thing_id}/files/${a.file_id}`, { signal });
      return ok({ thing_id: a.thing_id, file_id: a.file_id, deleted: true });
    }),
  );

  const local = config.transport === 'stdio';
  const sourceHelp = local
    ? 'Give exactly one of: path (a local file inside THINGIVERSE_UPLOAD_DIRS), url (public https) or content_base64.'
    : 'Give exactly one of: url (public https) or content_base64.';

  server.registerTool(
    'thingiverse_upload_file',
    {
      title: 'Upload a file to a thing',
      description:
        `Upload a model file (STL, 3MF, STEP, OBJ, SCAD, …) or image to one of your things. ${sourceHelp} ` +
        `Maximum size ${formatBytes(config.maxUploadBytes)}. ` +
        'The user is asked to confirm uploads to a published thing (they are public at once) and uploads from a URL.',
      inputSchema: z.object({
        thing_id: ThingId,
        ...(local ? { path: z.string().min(1).optional().describe('Absolute local path.') } : {}),
        url: z.url().optional().describe('Public https URL to fetch the file from.'),
        content_base64: z.string().optional().describe('File content, base64-encoded (small files only).'),
        filename: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('File name on Thingiverse incl. extension. Defaults to the source name.'),
        ...ConfirmInput,
      }),
      outputSchema: z.object({
        thing_id: z.number(),
        pending_upload_id: z.number(),
        files: z.array(FileInfo),
      }),
      annotations: PUBLIC,
    },
    guard('thingiverse_upload_file', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      const args = a as typeof a & { path?: string };
      const sources = [args.path, a.url, a.content_base64].filter((s) => s !== undefined);
      if (sources.length !== 1) throw new UserFacingError(sourceHelp);

      // Validate the source before asking anything, so obviously bad input fails fast.
      let real: string | undefined;
      let b64: string | undefined;
      if (args.path !== undefined) {
        real = await resolveAllowedPath(args.path, config.uploadDirs);
      } else if (a.url !== undefined) {
        await assertPublicHttpsUrl(a.url);
      } else {
        b64 = (a.content_base64 ?? '').replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64))
          throw new UserFacingError('content_base64 is not valid base64.');
        if (Math.floor((b64.length * 3) / 4) > config.maxUploadBytes) throw tooLarge(config.maxUploadBytes);
        if (!a.filename) throw new UserFacingError('filename is required with content_base64.');
      }

      // A URL fetch can carry data out in the URL itself, and files on a published thing are public
      // at once, so both need the user's approval (the content may be steered by prompt injection).
      const thing = toThingDetail(await client.get(`/things/${a.thing_id}`, { signal }));
      if (thing.is_published || a.url !== undefined) {
        const source =
          real !== undefined
            ? `the local file ${real}`
            : a.url !== undefined
              ? `${a.url} (the server will download it from ${new URL(a.url).host})`
              : `base64 content (${formatBytes(Math.floor(((b64 ?? '').length * 3) / 4))})`;
        const where = thing.is_published
          ? `the PUBLIC thing ${a.thing_id} ("${thing.name}"), where anyone can download it`
          : `your draft thing ${a.thing_id} ("${thing.name}")`;
        const gate = requireConfirmation(
          deps,
          ctx,
          `Upload ${a.filename ? `"${a.filename}" ` : ''}from ${source} to ${where}?`,
          a.confirm,
        );
        if (!gate.proceed) return gate.result;
      }

      let bytes: Uint8Array;
      let name: string;
      if (real !== undefined) {
        ({ bytes, name } = await readLocalFile(real, config.maxUploadBytes));
      } else if (a.url !== undefined) {
        const res = await safeFetchBytes(a.url, {
          maxBytes: config.maxUploadBytes,
          timeoutMs: 120_000,
          signal,
          fetch: deps.fetch,
        });
        bytes = res.bytes;
        name = safeDecode(path.posix.basename(res.finalUrl.pathname)) || 'upload';
      } else {
        bytes = new Uint8Array(Buffer.from(b64 ?? '', 'base64'));
        name = a.filename ?? 'upload';
      }
      if (bytes.byteLength === 0) throw new UserFacingError('The file is empty.');
      const filename = sanitizeFileName(a.filename ?? name, 'upload');
      if (!path.extname(filename))
        throw new UserFacingError('The file name needs an extension, e.g. "part.stl".');

      const pending = await client.uploadPending(
        new Blob([bytes as Uint8Array<ArrayBuffer>]),
        filename,
        signal,
      );
      if (!pending || typeof pending.id !== 'number') {
        throw new UserFacingError('Thingiverse did not return a pending upload id.');
      }
      await client.post('/files/0/FinalizeFiles', {
        signal,
        body: { pending_uploads: [{ id: pending.id, rank: 0 }], target_id: a.thing_id, target_type: 'thing' },
      });
      const files = await client.get<unknown[]>(`/things/${a.thing_id}/files`, { signal });
      return ok({
        thing_id: a.thing_id,
        pending_upload_id: pending.id,
        files: (Array.isArray(files) ? files : []).map(toFile),
      });
    }),
  );
}

/**
 * Read an already-resolved local file. Type and size checks and the read all use one open handle,
 * opened without following a symlink, and the path must still resolve to that same file, so a
 * path swapped between the allow-list check and the read is refused.
 */
async function readLocalFile(real: string, maxBytes: number): Promise<{ bytes: Uint8Array; name: string }> {
  const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
    throw new UserFacingError('The file changed while it was being checked. Please retry.');
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new UserFacingError('path must point to a file.');
    if (info.size > maxBytes) throw tooLarge(maxBytes);
    const [again, current] = await Promise.all([
      realpath(real).catch(() => undefined),
      stat(real).catch(() => undefined),
    ]);
    if (again !== real || !current || current.ino !== info.ino || current.dev !== info.dev) {
      throw new UserFacingError('The file changed while it was being checked. Please retry.');
    }
    return { bytes: new Uint8Array(await handle.readFile()), name: path.basename(real) };
  } finally {
    await handle.close();
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Short, readable preview of the fields an update will change. */
function previewFields(body: Record<string, unknown>): string {
  return Object.entries(body)
    .map(([k, v]) => {
      const text = Array.isArray(v) ? v.join(', ') : String(v);
      return `${k}: ${text.length > 500 ? `${text.slice(0, 500)}… (${text.length} characters)` : text}`;
    })
    .join('\n');
}

function tooLarge(max: number) {
  return new UserFacingError(
    `The file is larger than the ${formatBytes(max)} upload limit (MAX_UPLOAD_BYTES).`,
  );
}

function stripUndefined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
