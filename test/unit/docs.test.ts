import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { URL, pathToFileURL } from 'node:url';
import snapshot from '../../data/index.json' with { type: 'json' };
import { synchronize, validate } from '../../scripts/synchronize.ts';
import { extract, sectionMarkdown } from '../../src/docs/extract.ts';
import type { DocIndex } from '../../src/docs/index.ts';
import { boundedMarkdown, makeDocs } from '../../src/docs/retrieve.ts';
import { makeSearch } from '../../src/docs/search.ts';
import { TOC, discover, fetchHtml, pageUrl } from '../../src/docs/source.ts';
import { command, source, toc } from '../fixtures/source.ts';

async function withSnapshot(run: (path: URL) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'ferrum-sync-'));
  try { await run(new URL('index.json', pathToFileURL(directory + sep))); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('scopes discovery by TOC branches, preserving parents and refusing unexpected URLs', () => {
  const pages = discover(toc());
  assert.deepEqual(pages.map(({ id, parent }) => [id, parent]), [
    ['serial_port', null], ['serial_port/framing', 'serial_port'], ['serial_port/framing/encoding', 'serial_port/framing'],
    ['software_api', null], ['software_api/cmd', 'software_api'],
  ]);
  assert.throws(() => discover(toc().replace('software_api/cmd.html', 'https://elsewhere.example/software_api/cmd.html')), /Unexpected/);
  assert.throws(() => discover(toc().replace('Using a Serial Port', 'missing')), /Missing or incomplete/);
});

test('extracts source-only Markdown, keeping headings, code whitespace, tables, and absolute links', () => {
  const sections = extract(command, pageUrl('software_api/cmd'));
  assert.deepEqual(sections.map(({ id, depth }) => [id, depth]), [
    ['example-command', 1], ['arguments', 2], ['example', 3], ['limits', 2],
  ]);
  const md = sections.map(sectionMarkdown).join('\n');
  assert.match(md, /\| Name \| Value \|\n\| --- \| ---: \|\n\| `bit_mask` \| `a\\\|b` \|/);
  assert.match(md, /```python\n {4}fixture\.run\+\(2\) {2}\n {4}>>> α\n```/);
  assert.match(md, /\*\*Warning:\*\* See \[wire details\]\(https:\/\/docs\.xferrum\.dev\/serial_port\/framing\.html#wire\)/);
  assert.doesNotMatch(md, /not documentation|noise\(\)/);
  assert.throws(() => extract(command.split('</main>')[0], pageUrl('software_api/cmd')), /Incomplete Ferrum/);
});

test('indexes real Ferrum command names and headings with deterministic ranking', async () => {
  const find = makeSearch(snapshot as DocIndex);
  const move = await find('KM.MOVE()');
  assert.equal(move[0].page.id, 'software_api/km_api/mouse/axes/move');
  assert.equal(move[0].match, 'exact-identifier');
  assert.deepEqual(move, await find('km.move()'));
  assert.equal((await find('mouse_proxy.fetch'))[0].page.id, 'software_api/mouse_proxy_api/fetch');
  const plus = await find('km.lock_mx+');
  assert.equal(plus[0].heading.id, 'ignored-characters');
  assert.notDeepEqual(plus, await find('km.lock_mx-'));
  assert.equal(plus[0].match, 'exact-identifier');
  assert.ok((await find('proxy.fet')).some(({ match, page }) => match === 'partial-identifier' && page.id.endsWith('/fetch')));
  const framing = await find('multiple commands per line', 'serial_port');
  assert.equal(framing[0].heading.id, 'multiple-commands-per-line');
  assert.ok(framing.every(({ page }) => page.category === 'serial_port'));
  assert.deepEqual(await find('nonsense_9x49we_unfindable'), []);
});

test('returns only the requested section, or its descendants when requested', () => withSnapshot(async (path) => {
  await synchronize({ path, fetcher: source() });
  const docs = makeDocs(await validate(await readFile(path, 'utf8')), 'test', source());
  const page = await docs.page('software_api/cmd', 0, 4096);
  assert.ok('markdown' in page);
  assert.match(page.markdown, /# Example Command[\s\S]*## Limits/);
  assert.equal(page.sourceUrl, pageUrl('software_api/cmd'));
  const parent = await docs.section(page.id, 'arguments', false, 0, 4096);
  assert.ok('markdown' in parent);
  assert.doesNotMatch(parent.markdown, /Example|Limits/);
  const child = await docs.section(page.id, 'arguments', true, 0, 4096);
  assert.ok('markdown' in child);
  assert.match(child.markdown, /### Example/);
  assert.doesNotMatch(child.markdown, /Limits/);
  assert.match(child.sourceUrl, /#arguments$/);
  await assert.rejects(docs.page('legacy_api', 0, 4096), /Unknown pageId/);
  await assert.rejects(docs.section(page.id, 'not-real', false, 0, 4096), /Unknown sectionId/);
  await assert.rejects(makeDocs(await validate(await readFile(path, 'utf8')), 'test', source({ change: true }))
    .page(page.id, 0, 4096), /live page differs/);
}));

test('handles sync failure without replacing a valid snapshot, then detects updates and removals', () => withSnapshot(async (path) => {
  const visited: string[] = [];
  const initial = await synchronize({ path, fetcher: source({ onFetch: (url) => visited.push(url) }) });
  assert.equal(initial.pageCount, 5);
  assert.equal(visited.filter((url) => url === TOC).length, 2);
  assert.ok(visited.every((url) => !/(legacy|hardware)/.test(url)));
  const old = await readFile(path, 'utf8');
  await assert.rejects(synchronize({ path, fetcher: source({ status: 503 }) }), /Cannot synchronize/);
  await assert.rejects(synchronize({ path, fetcher: source({ nested: false }) }), /review and rerun/);
  let sawToc = false;
  await assert.rejects(synchronize({ path, fetcher: async (url, init) => {
    if (url === TOC && sawToc) return source({ extra: true })(url, init);
    if (url === TOC) sawToc = true;
    return source()(url, init);
  } }), /changed during synchronization/);
  assert.equal(await readFile(path, 'utf8'), old);
  const update = await synchronize({ path, allowRemovals: true, fetcher: source({ extra: true, change: true, nested: false }) });
  assert.deepEqual(update.added, ['software_api/other']);
  assert.deepEqual(update.modified, ['software_api/cmd']);
  assert.deepEqual(update.removed, ['serial_port/framing/encoding']);
  const repeat = await synchronize({ path, fetcher: source({ extra: true, change: true, nested: false }) });
  assert.equal(repeat.contentHash, update.contentHash);
  assert.deepEqual(repeat.modified, []);
  await assert.rejects(validate((await readFile(path, 'utf8')).replace(update.contentHash, '1'.repeat(64))), /hash mismatch/);
}));

test('rejects out-of-scope requests and redirects rather than following them', async () => {
  const url = pageUrl('software_api/cmd');
  await assert.rejects(fetchHtml(pageUrl('legacy_api'), async () => assert.fail('out-of-scope fetch')), /scope/);
  await assert.rejects(fetchHtml(url, async (_, options) => {
    assert.equal(options?.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'https://example.invalid/' } });
  }), /Unexpected HTTP/);
});

test('bounded retrieval can reconstruct oversized multibyte content without breaking characters', () => {
  const original = `${'α\\"😃'.repeat(800)}\n\n${'example\n'.repeat(200)}`;
  const chunks = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const part = boundedMarkdown(original, offset, 256);
    assert.ok(part.markdown.length > 0 && Buffer.byteLength(JSON.stringify(part.markdown)) - 2 <= 256);
    chunks.push(part.markdown);
    offset = part.nextOffset;
  }
  assert.equal(chunks.join(''), original);
  assert.throws(() => boundedMarkdown('😃', 1, 256), /Invalid continuation/);
});
