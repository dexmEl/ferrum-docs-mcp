import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { unstable_dev } from 'wrangler';
import { synchronize } from '../../scripts/synchronize.ts';
import { source } from '../fixtures/source.ts';

const workers: (() => Promise<void>)[] = [];
let endpoint: URL;
let articleEndpoint: URL;
before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ferrum-worker-'));
  const path = pathToFileURL(join(dir, 'index.json'));
  try {
    await synchronize({ path, fetcher: source() });
    const index = JSON.parse(await readFile(path, 'utf8'));
    async function start(vars: Record<string, string>) {
      const worker = await unstable_dev('test/fixtures/worker.ts', { local: true, ip: '127.0.0.1', port: 0, logLevel: 'error', persist: false,
        compatibilityDate: '2026-12-08', experimental: { disableExperimentalWarning: true },
        vars: { FIXTURE_INDEX: index, ...vars } });
      workers.push(() => worker.stop());
      return new URL(`http://127.0.0.1:${worker.port}/ferrum`);
    }
    endpoint = await start({});
    articleEndpoint = await start({ FERRUM_PUBLIC_ARTICLES: 'true' });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, { timeout: 20_000 });
after(async () => { await Promise.all(workers.map((stop) => stop())); });

const json = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

function payload(result: Awaited<ReturnType<Client['callTool']>>) {
  assert.ok(!result.isError);
  const part = result.content?.[0];
  assert.equal(part?.type, 'text');
  return JSON.parse(part.text);
}

for (const mode of ['legacy', 'auto'] as const) {
  test(`anonymous SDK ${mode} client lists and calls each tool in article mode`, async () => {
    const client = new Client({ name: 'ferrum-test', version: '1.0.0' }, { versionNegotiation: { mode } });
    try {
      const transport = new StreamableHTTPClientTransport(articleEndpoint);
      await client.connect(transport);
      assert.equal(transport.sessionId, undefined);
      const tools = await client.listTools();
      assert.deepEqual(tools.tools.map(({ name }) => name).sort(), ['get_metadata', 'get_page', 'get_section', 'list_sections', 'search_docs']);
      assert.ok(tools.tools.every(({ annotations }) => annotations?.readOnlyHint));
      const nav = payload(await client.callTool({ name: 'list_sections' }));
      assert.equal(nav.pages.find(({ id }: { id: string }) => id === 'serial_port/framing/encoding').parentId, 'serial_port/framing');
      assert.equal(payload(await client.callTool({ name: 'get_metadata' })).pageCount, 5);
      const search = payload(await client.callTool({ name: 'search_docs', arguments: { query: 'FIXTURE.RUN+', limit: 1 } }));
      assert.equal(search.results[0].pageId, 'software_api/cmd');
      assert.equal(search.results[0].sectionId, 'example-command');
      assert.match(search.results[0].excerpt, /fixture\.run\+/);
      const page = payload(await client.callTool({ name: 'get_page', arguments: { pageId: 'software_api/cmd' } }));
      assert.match(page.markdown, /```python\n {4}fixture\.run\+/);
      const chunk = payload(await client.callTool({ name: 'get_page', arguments: { pageId: 'software_api/cmd', maxBytes: 256 } }));
      assert.ok(chunk.nextOffset > 0);
      const remaining = payload(await client.callTool({ name: 'get_page', arguments: { pageId: 'software_api/cmd', offset: chunk.nextOffset } }));
      assert.equal(chunk.markdown + remaining.markdown, page.markdown);
      const section = payload(await client.callTool({ name: 'get_section', arguments: { pageId: 'software_api/cmd', sectionId: 'arguments' } }));
      assert.match(section.markdown, /\| `bit_mask` \|/);
      assert.doesNotMatch(section.markdown, /fixture\.run\+/);
      const unknown = await client.callTool({ name: 'get_page', arguments: { pageId: 'legacy_api' } });
      assert.ok(unknown.isError);
      assert.match(JSON.stringify(unknown.content), /Unknown pageId/);
      for (const args of [{ query: 'fixture', limit: 9 }, { query: 'fixture', url: 'https://example.invalid/' }, { query: ' ' }]) {
        const invalid = await client.callTool({ name: 'search_docs', arguments: args }).catch((error: unknown) => error);
        if (invalid instanceof Error) assert.match(invalid.message, /invalid|validation/i);
        else assert.ok((invalid as { isError: boolean }).isError);
      }
    } finally { await client.close(); }
  });
}

test('the Worker returns source links, not text, by default without credentials', async () => {
  const client = new Client({ name: 'ferrum-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint));
    assert.equal((await client.listTools()).tools.length, 5);
    const search = payload(await client.callTool({ name: 'search_docs', arguments: { query: 'fixture.run+', limit: 1 } }));
    assert.equal(search.contentMode, 'source-links');
    assert.equal(search.results[0].sourceUrl, 'https://docs.xferrum.dev/software_api/cmd.html#example-command');
    assert.equal(Object.hasOwn(search.results[0], 'excerpt'), false);
    const page = payload(await client.callTool({ name: 'get_page', arguments: { pageId: 'software_api/cmd' } }));
    assert.equal(page.sourceUrl, 'https://docs.xferrum.dev/software_api/cmd.html');
    assert.equal(Object.hasOwn(page, 'markdown'), false);
    const section = payload(await client.callTool({ name: 'get_section', arguments: { pageId: 'software_api/cmd', sectionId: 'arguments' } }));
    assert.equal(section.sourceUrl, 'https://docs.xferrum.dev/software_api/cmd.html#arguments');
    assert.equal(Object.hasOwn(section, 'markdown'), false);
  } finally { await client.close(); }
});

test('rejects other origins and paths', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...json, origin: 'https://elsewhere.example' }, body })).status, 403);
  assert.equal((await fetch(new URL('/ferrum/mcp', endpoint), { method: 'POST', headers: json, body })).status, 404);
  assert.equal((await fetch(new URL('/unrelated', endpoint), { method: 'POST', headers: json, body })).status, 404);
  const health = await fetch(new URL('/ferrum/health', endpoint));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
});

test('HTTP rejects malformed bodies, arrays, and oversized requests and does not require a session', async () => {
  for (const [body, status] of [['{', 400], ['[{}]', 400], [JSON.stringify({ huge: 'a'.repeat(16384) }), 413]] as const) {
    const response = await fetch(endpoint, { method: 'POST', headers: json, body });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await fetch(endpoint, { method: 'POST', body: '{}' })).status, 415);
  const response = await fetch(endpoint, { method: 'POST', headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.match(await response.text(), /ferrum-docs/);
  for (const method of ['GET', 'DELETE']) {
    for (const version of ['2025-11-25', '2026-07-28']) {
      const response = await fetch(endpoint, { method, headers: { ...json, 'MCP-Protocol-Version': version } });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'POST');
    }
  }
});
