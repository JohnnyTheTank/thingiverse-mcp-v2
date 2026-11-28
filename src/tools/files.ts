import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { toFile } from '../thingiverse/mappers.js';
import { FileInfo } from '../thingiverse/schemas.js';
import { isInside, sanitizeFileName } from '../util/paths.js';
import { formatBytes, safeFetchBytes } from '../util/safe-fetch.js';
import { guard, ok, READ_ONLY, type ToolDeps, UserFacingError, WRITE } from './common.js';

const FileId = z.number().int().positive().describe('Numeric file id from thingiverse_list_thing_files.');
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

export function registerFileTools({ server, client, config }: ToolDeps) {
  server.registerTool(
    'thingiverse_get_download_url',
    {
      title: 'Get file download URL',
      description:
        'Get a direct download URL for a thing file (counts as a download in the user’s history). ' +
        'The URL is short-lived; hand it to the user or a slicer rather than storing it.',
      inputSchema: z.object({ file_id: FileId }),
      outputSchema: z.object({ file: FileInfo, download_url: z.string() }),
      annotations: READ_ONLY,
    },
    guard('thingiverse_get_download_url', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      const [info, url] = await Promise.all([
        client.get<unknown>(`/files/${a.file_id}/`, { signal }),
        client.resolveDownloadUrl(a.file_id, signal),
      ]);
      return ok({ file: toFile(info), download_url: url });
    }),
  );

  const downloadDir = config.downloadDir;
  if (!downloadDir) return;

  server.registerTool(
    'thingiverse_download_file',
    {
      title: 'Download file to disk',
      description:
        `Download a thing file into the local download folder (${downloadDir}). ` +
        'Existing files are never overwritten; a numeric suffix is added instead.',
      inputSchema: z.object({
        file_id: FileId,
        subfolder: z
          .string()
          .regex(/^[\w-]{1,64}$/)
          .optional()
          .describe('Optional subfolder name inside the download folder, e.g. "benchy".'),
      }),
      outputSchema: z.object({ file: FileInfo, saved_to: z.string(), bytes: z.number() }),
      annotations: { ...WRITE, idempotentHint: false },
    },
    guard('thingiverse_download_file', async (a, ctx) => {
      const signal = ctx.mcpReq.signal;
      const [rawInfo, url] = await Promise.all([
        client.get<unknown>(`/files/${a.file_id}/`, { signal }),
        client.resolveDownloadUrl(a.file_id, signal),
      ]);
      const info = toFile(rawInfo);
      const root = path.resolve(downloadDir);
      const dir = a.subfolder ? path.join(root, a.subfolder) : root;
      if (!isInside(root, dir)) throw new UserFacingError('Invalid subfolder.');
      await mkdir(dir, { recursive: true });

      const { bytes } = await safeFetchBytes(url, {
        maxBytes: MAX_DOWNLOAD_BYTES,
        timeoutMs: 120_000,
        signal,
      });
      const target = await writeExclusive(dir, sanitizeFileName(info.name, `file-${a.file_id}`), bytes);
      const progressToken = ctx.mcpReq._meta?.progressToken;
      if (progressToken !== undefined) {
        await ctx.mcpReq
          .notify({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: 1,
              total: 1,
              message: `Saved ${formatBytes(bytes.byteLength)}`,
            },
          })
          .catch(() => undefined);
      }
      return ok({ file: info, saved_to: target, bytes: bytes.byteLength });
    }),
  );
}

/** Write without clobbering: name.stl, name-1.stl, name-2.stl, … (O_EXCL avoids races). */
async function writeExclusive(dir: string, name: string, bytes: Uint8Array): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const candidate = path.join(dir, i === 0 ? name : `${stem}-${i}${ext}`);
    try {
      const handle = await open(candidate, 'wx');
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new UserFacingError('Could not find a free file name in the download folder.');
}
