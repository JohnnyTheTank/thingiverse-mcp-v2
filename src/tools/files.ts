import { execFile } from 'node:child_process';
import { mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { toFile } from '../thingiverse/mappers.js';
import { FileInfo } from '../thingiverse/schemas.js';
import { isInside, sanitizeFileName } from '../util/paths.js';
import { formatBytes, safeFetchBytes } from '../util/safe-fetch.js';
import { guard, ok, READ_ONLY, type ToolDeps, UserFacingError, WRITE } from './common.js';

const FileId = z.number().int().positive().describe('Numeric file id from thingiverse_list_thing_files.');
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

/** Extensions that run code when opened; anyone can upload such files to Thingiverse. */
const EXECUTABLE_EXTENSIONS = new Set([
  '.app',
  '.bat',
  '.bin',
  '.cmd',
  '.com',
  '.command',
  '.cpl',
  '.dmg',
  '.exe',
  '.hta',
  '.jar',
  '.js',
  '.jse',
  '.lnk',
  '.msi',
  '.pkg',
  '.ps1',
  '.py',
  '.scr',
  '.sh',
  '.vbe',
  '.vbs',
  '.ws',
  '.wsf',
]);

export function registerFileTools({ server, client, config, fetch }: ToolDeps) {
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
      outputSchema: z.object({
        file: FileInfo,
        saved_to: z.string(),
        bytes: z.number(),
        warning: z.string().optional(),
      }),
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
      const wanted = a.subfolder ? path.join(root, a.subfolder) : root;
      if (!isInside(root, wanted)) throw new UserFacingError('Invalid subfolder.');
      await mkdir(wanted, { recursive: true });
      // A pre-existing symlink as subfolder must not lead out of the download folder.
      const [realRoot, dir] = await Promise.all([realpath(root), realpath(wanted)]);
      if (!isInside(realRoot, dir))
        throw new UserFacingError('The subfolder points outside the download folder.');

      const { bytes } = await safeFetchBytes(url, {
        maxBytes: MAX_DOWNLOAD_BYTES,
        timeoutMs: 120_000,
        signal,
        fetch,
      });
      const target = await writeExclusive(dir, sanitizeFileName(info.name, `file-${a.file_id}`), bytes);
      await markAsDownloaded(target);
      const warning = EXECUTABLE_EXTENSIONS.has(path.extname(target).toLowerCase())
        ? `This file can run code when opened (${path.extname(target)}). Anyone can upload files to Thingiverse; tell the user not to open it unless they trust its source.`
        : undefined;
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
      return ok({ file: info, saved_to: target, bytes: bytes.byteLength, ...(warning ? { warning } : {}) });
    }),
  );
}

/**
 * Mark the file as downloaded from the internet, as browsers do, so the OS checks it before it is
 * first opened (macOS Gatekeeper via com.apple.quarantine, Windows SmartScreen via Mark of the Web).
 * Best effort: a failure here never fails the download.
 */
async function markAsDownloaded(file: string): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};thingiverse-mcp-v2;`;
      await new Promise<void>((resolve) => {
        execFile('xattr', ['-w', 'com.apple.quarantine', value, file], { timeout: 5000 }, () => resolve());
      });
    } else if (process.platform === 'win32') {
      await writeFile(
        `${file}:Zone.Identifier`,
        '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://www.thingiverse.com/\r\n',
      );
    }
  } catch {
    /* best effort */
  }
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
