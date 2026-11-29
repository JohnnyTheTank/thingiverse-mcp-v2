#!/usr/bin/env node
/**
 * Packs the MCPB bundle from a staging folder that holds only what the server needs at runtime:
 * the built `dist/`, the manifest, docs and a production-only `node_modules` (`npm ci --omit=dev`).
 * Packing the repository directly would ship every dev tool (TypeScript, Vitest, Biome, esbuild,
 * …) and their native binaries to every user.
 *
 * Run `npm run build` first (the `pack:mcpb` script does).
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';
const FILES = [
  'manifest.json',
  'package.json',
  'package-lock.json',
  'README.md',
  'LICENSE',
  '.mcpbignore',
  'dist',
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'thingiverse-mcp-v2.mcpb');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
// Windows refuses to spawn .cmd files without a shell. The shell then splits on spaces, so paths
// are quoted there (Windows paths cannot contain `"`); every other argument is a fixed string.
const shell = process.platform === 'win32';
const arg = (p) => (shell ? `"${p}"` : p);

if (!existsSync(path.join(root, 'dist', 'index.js'))) {
  console.error('dist/index.js is missing. Run `npm run build` first.');
  process.exit(1);
}

const stage = mkdtempSync(path.join(tmpdir(), 'thingiverse-mcpb-'));
try {
  for (const f of FILES) cpSync(path.join(root, f), path.join(stage, f), { recursive: true });
  // Production dependencies only, exactly as locked; no install scripts.
  execFileSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: stage,
    stdio: 'inherit',
    shell,
  });
  rmSync(output, { force: true });
  execFileSync(npx, ['-y', MCPB_CLI, 'pack', arg(stage), arg(output)], {
    cwd: root,
    stdio: 'inherit',
    shell,
  });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
