import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { contentHash, digest, extract, type Section } from '../src/docs/extract.ts';
import { INDEX_VERSION, MAX_INDEX_BYTES, MAX_PAGES, MAX_SECTIONS, byKey, indexPayload, indexSchema,
  names, validateHierarchy, words, type DocIndex } from '../src/docs/index.ts';
import { SOURCE, TOC, SourceError, discover, fetchHtml, pageUrl } from '../src/docs/source.ts';

export async function validate(raw: string): Promise<DocIndex> {
  if (Buffer.byteLength(raw) > MAX_INDEX_BYTES) throw new Error('Metadata index exceeds the size budget');
  const index = indexSchema.parse(JSON.parse(raw));
  validateHierarchy(index);
  if (await digest(JSON.stringify(indexPayload(index))) !== index.contentHash) throw new Error('Index hash mismatch');
  return index;
}

function rank(map: Map<string, number>, key: string, value: number) {
  if ((map.get(key) ?? 0) < value) map.set(key, value);
}

function keywords(section: Section) {
  const terms = new Map<string, number>();
  const symbols = new Map<string, number>();
  for (const word of words(section.title)) rank(terms, word, 3);
  for (const [i, block] of section.blocks.entries()) {
    const value = i === 0 ? 2 : 1;
    for (const word of words(block.plain)) rank(terms, word, value);
    for (const code of block.code) {
      for (const match of names(code)) {
        const name = match[0].toLowerCase();
        if (name.length <= 96 && (name.includes('.') || name.includes('_') || name.endsWith('+') || name.endsWith('-') ||
          code.trim() === match[0] || /^\s*\(/.test(code.slice(match.index + match[0].length)))) rank(symbols, name, value);
      }
    }
  }
  return { terms, symbols };
}

const file = new URL('../data/index.json', import.meta.url);
const hashTerm = async (word: string) => (await digest(word)).slice(0, 24);
const MAX_RETRY_DELAY = 30_000;

async function download(url: string, fetcher: typeof fetch) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchHtml(url, fetcher);
    } catch (error) {
      if (attempt >= 2 || (error instanceof SourceError && error.status !== 429 && error.status !== 408 &&
        (error.status ?? 0) < 500)) throw error;
      const header = error instanceof SourceError ? error.retryAfter : null;
      const retryAfter = header ? (/^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now()) : NaN;
      if (retryAfter > MAX_RETRY_DELAY) throw error; // honor longer origin backoffs without holding the job open
      await delay(Math.max(Number.isFinite(retryAfter) ? retryAfter : 0, 500 * 2 ** attempt));
    }
  }
}

function changes(previous: DocIndex | undefined, next: DocIndex) {
  const before = new Map(previous?.pages.map((page) => [page.id, page]));
  const after = new Set(next.pages.map(({ id }) => id));
  return {
    added: next.pages.filter(({ id }) => !before.has(id)).map(({ id }) => id),
    modified: next.pages.filter(({ id, title, parent, contentHash }) => {
      const old = before.get(id);
      return old && (old.parent !== parent || old.title !== title || old.contentHash !== contentHash);
    }).map(({ id }) => id),
    removed: [...before.keys()].filter((id) => !after.has(id)),
  };
}

export async function synchronize({ path = file, fetcher = fetch, allowRemovals = false, now = () => new Date() } = {}) {
  const previous = await readFile(path, 'utf8').then(validate, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const refs = discover(await download(TOC, fetcher));
  if (refs.length > MAX_PAGES) throw new Error('Ferrum navigation exceeds page budget');
  const removed = previous?.pages.filter(({ id }) => !refs.some((ref) => ref.id === id)).map(({ id }) => id) ?? [];
  if (removed.length && !allowRemovals) throw new Error(`Navigation removed ${removed.join(', ')}; review and rerun with --allow-removals`);

  const crawled: { retrievedAt: string; contentHash: string; sections: Section[] }[] = [];
  // Complete each bounded batch before moving on. A failed batch never publishes.
  for (let i = 0; i < refs.length; i += 4) {
    const batch = await Promise.allSettled(refs.slice(i, i + 4).map(async ({ id }) => {
      const url = pageUrl(id);
      try {
        const sections = extract(await download(url, fetcher), url);
        return { retrievedAt: now().toISOString(), contentHash: await contentHash(sections), sections };
      } catch (error) {
        throw new Error(`Cannot synchronize ${url}`, { cause: error });
      }
    }));
    for (const item of batch) {
      if (item.status === 'rejected') throw item.reason;
      crawled.push(item.value);
    }
  }
  const freshRefs = discover(await download(TOC, fetcher));
  if (JSON.stringify(refs) !== JSON.stringify(freshRefs)) throw new Error('Navigation changed during synchronization; retry later');

  const terms = new Map<string, number[]>();
  const symbols = new Map<string, number[]>();
  function post(target: Map<string, number[]>, entries: Map<string, number>, ordinal: number) {
    for (const [key, rank] of entries) {
      const encoded = ordinal * 4 + rank;
      const values = target.get(key);
      if (values) values.push(encoded);
      else target.set(key, [encoded]);
    }
  }
  let ordinal = 0;
  const pages = refs.map((ref, i) => {
    const { sections, ...page } = crawled[i];
    return { ...ref, ...page, sections: sections.map((section) => {
      if (ordinal >= MAX_SECTIONS) throw new Error('Ferrum documentation exceeds section budget');
      const { terms: lexical, symbols: technical } = keywords(section);
      post(terms, lexical, ordinal);
      post(symbols, technical, ordinal++);
      return { id: section.id, title: section.title, depth: section.depth };
    }) };
  });
  const hashed = await Promise.all([...terms].map(async ([word, posting]): Promise<[string, number[]]> => [await hashTerm(word), posting]));
  if (new Set(hashed.map(([key]) => key)).size !== hashed.length) throw new Error('Term fingerprint collision');
  const payload = { version: INDEX_VERSION, source: SOURCE, pages,
    terms: Object.fromEntries(hashed.sort(byKey)), symbols: Object.fromEntries([...symbols].sort(byKey)) } as const;
  const next: DocIndex = { ...payload, synchronizedAt: now().toISOString(), contentHash: await digest(JSON.stringify(indexPayload(payload))) };
  const lines = (entries: unknown[]) => entries.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n');
  const record = (entries: DocIndex['terms']) => Object.entries(entries)
    .map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(',\n');
  const { pages: _, terms: __, symbols: ___, ...metadata } = next;
  const output = `${JSON.stringify(metadata, null, 2).slice(0, -2)},\n  "pages": [\n${lines(next.pages)}\n  ],\n` +
    `  "terms": {\n${record(next.terms)}\n  },\n  "symbols": {\n${record(next.symbols)}\n  }\n}\n`;
  await validate(output);
  const temp = new URL(`${path.href}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, output, { flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
  return { pageCount: pages.length, sectionCount: ordinal, bytes: Buffer.byteLength(output), contentHash: next.contentHash,
    synchronizedAt: next.synchronizedAt, ...changes(previous, next) };
}

export const snapshotPath = file;
