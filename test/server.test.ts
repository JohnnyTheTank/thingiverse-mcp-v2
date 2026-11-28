import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { fakeFetch, json, on, type RecordedRequest } from './helpers/fake-fetch.js';
import { connect, testConfig } from './helpers/harness.js';

const THING = {
  id: 763622,
  name: '#3DBenchy',
  public_url: 'https://www.thingiverse.com/thing:763622',
  creator: { id: 1, name: 'CreativeTools', public_url: 'https://www.thingiverse.com/CreativeTools' },
  like_count: 100,
  is_published: 1,
  license: 'cc-nd',
  description: 'The jolly 3D printing torture-test.',
  tags: [{ name: 'benchy' }, { name: 'calibration' }],
};
const FILES = [{ id: 1, name: '3DBenchy.stl', size: 11_285_384, formatted_size: '10.8 MB' }];

function thingiverse(extra: Parameters<typeof fakeFetch>[0] = []) {
  return fakeFetch([
    ...extra,
    on('GET', '/search/benchy/', () => json({ total: 1, hits: [THING] })),
    on('GET', '/things/763622', () => json(THING)),
    on('GET', '/things/763622/files', () => json(FILES)),
    on('GET', '/things/404', () => json({ error: 'Not Found' }, { status: 404 })),
    on('DELETE', '/things/763622', () => new Response(null, { status: 204 })),
  ]);
}

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe.each(['modern', 'legacy'] as const)('MCP server over Streamable HTTP (%s era)', (era) => {
  it('negotiates the expected protocol era', async () => {
    const h = await connect({ era, thingiverseFetch: thingiverse().fetch });
    close = h.close;
    expect(h.client.getProtocolEra()).toBe(era);
    if (era === 'modern') expect(h.client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
  });

  it('lists tools in a deterministic order with annotations and output schemas', async () => {
    const h = await connect({ era, thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name);
    expect(names[0]).toBe('thingiverse_search');
    expect(names).toContain('thingiverse_upload_file');
    expect(names).not.toContain('thingiverse_download_file'); // no THINGIVERSE_DOWNLOAD_DIR
    for (const t of tools) {
      expect(t.name).toMatch(/^thingiverse_[a-z_]+$/);
      expect(t.outputSchema, t.name).toBeDefined();
      expect(t.annotations?.openWorldHint, t.name).toBe(true);
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean');
    }
    const del = tools.find((t) => t.name === 'thingiverse_delete_thing');
    expect(del?.annotations?.destructiveHint).toBe(true);
  });

  it('returns structured search results that match the output schema', async () => {
    const tv = thingiverse();
    const h = await connect({ era, thingiverseFetch: tv.fetch });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_search',
      arguments: { term: 'benchy', per_page: 5 },
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      type: 'things',
      total: 1,
      next_page: null,
      items: [{ id: 763622, name: '#3DBenchy', creator: { username: 'CreativeTools' } }],
    });
    const req = tv.requests.find((r: RecordedRequest) => r.url.pathname === '/search/benchy/');
    expect(req?.url.searchParams.get('type')).toBe('things');
    expect(req?.url.searchParams.get('per_page')).toBe('5');
    expect(res.content).toContainEqual(
      expect.objectContaining({ type: 'resource_link', uri: 'thingiverse://thing/763622' }),
    );
  });

  it('includes files in get_thing', async () => {
    const h = await connect({ era, thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const res = await h.client.callTool({ name: 'thingiverse_get_thing', arguments: { thing_id: 763622 } });
    expect(res.structuredContent).toMatchObject({
      id: 763622,
      license: 'cc-nd',
      tags: ['benchy', 'calibration'],
      is_published: true,
      files: [{ id: 1, name: '3DBenchy.stl', size_bytes: 11_285_384 }],
    });
  });

  it('reports API errors as actionable tool errors, not protocol errors', async () => {
    const h = await connect({ era, thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const res = await h.client.callTool({ name: 'thingiverse_get_thing', arguments: { thing_id: 404 } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/Not found.*thingiverse_search/s);
  });

  it('rejects invalid input via schema validation', async () => {
    const h = await connect({ era, thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_search',
      arguments: { term: 'x', per_page: 1000 },
    });
    expect(res.isError).toBe(true);
  });

  it('serves thing resources and the summarize prompt', async () => {
    const h = await connect({
      era,
      thingiverseFetch: thingiverse([on('GET', '/things/763622/images', () => json([]))]).fetch,
    });
    close = h.close;
    const { resourceTemplates } = await h.client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain('thingiverse://thing/{id}');
    const read = await h.client.readResource({ uri: 'thingiverse://thing/763622' });
    expect(JSON.parse((read.contents[0] as { text: string }).text)).toMatchObject({ id: 763622 });
    const prompt = await h.client.getPrompt({ name: 'summarize_thing', arguments: { thing_id: '763622' } });
    expect(prompt.messages[0]?.content).toMatchObject({ type: 'resource' });
  });
});

// Elicitation needs a client the server can reach: 2026-07-28 MRTR works everywhere; on 2025-era
// connections the SDK shim needs a stateful channel, which stdio has and stateless HTTP lacks.
describe.each([
  ['modern', 'http'],
  ['modern', 'stdio'],
  ['legacy', 'stdio'],
] as const)('confirmation via elicitation (%s era, %s)', (era, via) => {
  it('asks for confirmation via elicitation before deleting, and deletes on accept', async () => {
    const tv = thingiverse();
    const prompts: string[] = [];
    const h = await connect({
      era,
      via,
      thingiverseFetch: tv.fetch,
      elicitation: ({ message }) => {
        prompts.push(message);
        return { action: 'accept', content: { confirm: true } };
      },
    });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_delete_thing',
      arguments: { thing_id: 763622 },
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ thing_id: 763622, deleted: true });
    expect(prompts[0]).toMatch(/Permanently delete thing 763622 \("#3DBenchy"\)/);
    expect(tv.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  it('does not delete when the user declines, even with confirm: true', async () => {
    const tv = thingiverse();
    const h = await connect({
      era,
      via,
      thingiverseFetch: tv.fetch,
      elicitation: () => ({ action: 'decline' }),
    });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_delete_thing',
      arguments: { thing_id: 763622, confirm: true },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/declined/);
    expect(tv.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);
  });
});

describe('without a Thingiverse token', () => {
  it('starts, lists everything, and explains the missing token on tool calls', async () => {
    const tv = thingiverse();
    const h = await connect({ thingiverseFetch: tv.fetch, token: null });
    close = h.close;
    const { tools } = await h.client.listTools();
    expect(tools.length).toBeGreaterThan(20);
    expect((await h.client.listPrompts()).prompts.length).toBe(2);
    const res = await h.client.callTool({ name: 'thingiverse_search', arguments: { term: 'benchy' } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/No Thingiverse access token.*THINGIVERSE_TOKEN/s);
    expect(tv.requests).toHaveLength(0);
  });

  it('loads config without a token', () => {
    expect(loadConfig('stdio', { LOG_LEVEL: 'silent' }).thingiverse.token).toBeUndefined();
    expect(loadConfig('http', { LOG_LEVEL: 'silent' }).thingiverse.token).toBeUndefined();
  });
});

describe('resource errors', () => {
  it('maps a missing thing to Invalid Params with a readable message', async () => {
    const h = await connect({ thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const err = await h.client
      .readResource({ uri: 'thingiverse://thing/404' })
      .catch((e: Error & { code?: number }) => e);
    expect((err as { code?: number }).code).toBe(-32602);
    expect((err as Error).message).toMatch(/Not found/);
  });
});

describe('confirmation without elicitation support', () => {
  it.each(['modern', 'legacy'] as const)('requires confirm: true (%s era)', async (era) => {
    const tv = thingiverse();
    const h = await connect({ era, thingiverseFetch: tv.fetch });
    close = h.close;
    const first = await h.client.callTool({
      name: 'thingiverse_delete_thing',
      arguments: { thing_id: 763622 },
    });
    expect(first.isError).toBe(true);
    expect(JSON.stringify(first.content)).toMatch(/confirm: true/);
    expect(tv.requests.filter((r) => r.method === 'DELETE')).toHaveLength(0);

    const second = await h.client.callTool({
      name: 'thingiverse_delete_thing',
      arguments: { thing_id: 763622, confirm: true },
    });
    expect(second.isError).toBeFalsy();
    expect(tv.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });
});

describe('read-only mode', () => {
  it('does not register write tools', async () => {
    const h = await connect({
      config: testConfig({ THINGIVERSE_READ_ONLY: 'true' }),
      thingiverseFetch: thingiverse().fetch,
    });
    close = h.close;
    const { tools } = await h.client.listTools();
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });
});

describe('upload', () => {
  it('uploads base64 content as a pending upload and finalizes it on the thing', async () => {
    const tv = thingiverse([
      on('POST', '/files/0/uploadFile', () => json({ id: 42 })),
      on('POST', '/files/0/FinalizeFiles', () => json({ ok: true })),
    ]);
    const h = await connect({ thingiverseFetch: tv.fetch });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_upload_file',
      arguments: {
        thing_id: 763622,
        content_base64: Buffer.from('solid x\nendsolid x\n').toString('base64'),
        filename: 'x.stl',
      },
    });
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ thing_id: 763622, pending_upload_id: 42 });
    const finalize = tv.requests.find((r) => r.url.pathname === '/files/0/FinalizeFiles');
    expect(finalize?.body).toEqual({
      pending_uploads: [{ id: 42, rank: 0 }],
      target_id: 763622,
      target_type: 'thing',
    });
  });

  it('refuses local paths outside THINGIVERSE_UPLOAD_DIRS', async () => {
    const h = await connect({ thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_upload_file',
      arguments: { thing_id: 763622, path: '/etc/passwd' },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/uploads are disabled|outside the allowed/);
  });

  it('refuses URLs pointing at private addresses', async () => {
    const h = await connect({ thingiverseFetch: thingiverse().fetch });
    close = h.close;
    const res = await h.client.callTool({
      name: 'thingiverse_upload_file',
      arguments: { thing_id: 763622, url: 'https://127.0.0.1/secret.stl' },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/non-public address/);
  });
});
