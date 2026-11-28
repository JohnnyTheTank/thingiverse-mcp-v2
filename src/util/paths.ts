import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { UserFacingError } from './errors.js';

/** Make a server-provided file name safe to use as a single path segment. */
export function sanitizeFileName(name: string, fallback = 'download'): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const cleaned = base
    .normalize('NFKC')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 200)
    .trim();
  return cleaned || fallback;
}

/** True when `candidate` is `root` or inside it. Both must be absolute and resolved. */
export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied path for reading, following symlinks, and require it to lie inside one
 * of the allowed roots and not inside a hidden (dot) directory.
 */
export async function resolveAllowedPath(input: string, roots: string[]): Promise<string> {
  if (roots.length === 0) {
    throw new UserFacingError(
      'Local file uploads are disabled. Set THINGIVERSE_UPLOAD_DIRS to the folders you want to allow.',
    );
  }
  const real = await realpath(path.resolve(input)).catch(() => {
    throw new UserFacingError(`File not found: ${input}`);
  });
  const realRoots = await Promise.all(
    roots.map((r) => realpath(path.resolve(r)).catch(() => path.resolve(r))),
  );
  const root = realRoots.find((r) => isInside(r, real));
  if (!root) {
    throw new UserFacingError(`Path is outside the allowed upload folders (${roots.join(', ')}): ${input}`);
  }
  if (
    path
      .relative(root, real)
      .split(path.sep)
      .some((seg) => seg.startsWith('.'))
  ) {
    throw new UserFacingError('Files in hidden folders or hidden files cannot be uploaded.');
  }
  return real;
}
