import { completable } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { fetchCategories } from '../tools/browse.js';
import type { ToolDeps } from '../tools/common.js';
import { fetchThingDetail } from '../tools/things.js';
import { withApiErrors } from '../util/protocol-errors.js';

export function registerPrompts({ server, client }: ToolDeps) {
  server.registerPrompt(
    'find_printable_model',
    {
      title: 'Find a printable model',
      description:
        'Search Thingiverse for a model that fits your requirements and compare the best candidates.',
      argsSchema: z.object({
        need: z.string().min(3).describe('What you want to print, e.g. "wall mount for a Bosch drill".'),
        constraints: z
          .string()
          .optional()
          .describe('Printer, material, size limits, supports or no supports, license needs, …'),
        category: completable(z.string().optional().describe('Optional category slug.'), async (value) => {
          const cats = await fetchCategories(client, false).catch(() => []);
          const v = (value ?? '').toLowerCase();
          return cats
            .map((c) => c.slug)
            .filter((s): s is string => Boolean(s?.includes(v)))
            .slice(0, 30);
        }),
      }),
    },
    ({ need, constraints, category }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Find a Thingiverse model for: ${need}.`,
              constraints ? `Constraints: ${constraints}.` : '',
              category ? `Prefer the category "${category}".` : '',
              '',
              'Steps:',
              '1. Use thingiverse_search with 2-3 differently phrased queries (sort "popular" and "relevant").',
              '2. Shortlist up to 5 candidates. For each, call thingiverse_get_thing (include files) and look at',
              '   print settings, license, file formats, like and make counts.',
              '3. For the top 2, check thingiverse_list_thing_makes to confirm people printed it successfully.',
              '4. Answer with a comparison table (name, link, license, files, makes, notes) and a clear recommendation.',
            ]
              .filter((l) => l !== '')
              .join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'summarize_thing',
    {
      title: 'Summarize a thing',
      description: 'Summarize a thing: what it is, print settings, files, license and notable remixes.',
      argsSchema: z.object({
        thing_id: z.string().regex(/^\d+$/, 'A numeric thing id.').describe('Thing id, e.g. "763622".'),
      }),
    },
    async ({ thing_id }, ctx) => {
      const id = Number(thing_id);
      const detail = await withApiErrors(() =>
        fetchThingDetail(client, id, ['files'], 8000, ctx.mcpReq.signal),
      );
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'resource',
              resource: {
                uri: `thingiverse://thing/${id}`,
                mimeType: 'application/json',
                text: JSON.stringify(detail, null, 2),
              },
            },
          },
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                'Summarize this Thingiverse thing for someone about to print it: purpose, recommended print ' +
                'settings (layer height, infill, supports, material), which files to print, license terms ' +
                '(can it be remixed or sold?), and caveats. If it is a remix, mention the original. ' +
                'Use thingiverse_get_thing_remixes if notable remixes would help.',
            },
          },
        ],
      };
    },
  );
}
