import { z } from 'zod/v4';
import { CATEGORIES, SOURCE, isPageId } from './source.ts';

export const INDEX_VERSION = 1;
export const MAX_PAGES = 128;
export const MAX_SECTIONS = 2_000;
export const MAX_INDEX_BYTES = 512 * 1024;
export const categorySchema = z.enum(['serial_port', 'software_api']);
const label = z.string().min(1).max(160);
const hash = z.string().regex(/^[\da-f]{64}$/);
const postings = z.array(z.number().int().min(1).max(MAX_SECTIONS * 4 - 1)).min(1).max(MAX_SECTIONS);
const sectionSchema = z.strictObject({ id: label, title: label, depth: z.number().int().min(1).max(6) });
const pageSchema = z.strictObject({ id: label, title: label, category: categorySchema, parent: label.nullable(),
  retrievedAt: z.iso.datetime(), contentHash: hash, sections: z.array(sectionSchema).min(1).max(MAX_SECTIONS) });
export const indexSchema = z.strictObject({
  version: z.literal(INDEX_VERSION), source: z.literal(SOURCE), synchronizedAt: z.iso.datetime(), contentHash: hash,
  pages: z.array(pageSchema).min(4).max(MAX_PAGES),
  terms: z.record(z.string().regex(/^[\da-f]{24}$/), postings),
  symbols: z.record(z.string().regex(/^[a-z_][a-z0-9_.+-]{0,95}$/), postings),
});
export type DocIndex = z.infer<typeof indexSchema>;
export type Page = DocIndex['pages'][number];
export type Heading = Page['sections'][number];
export type IndexedContent = Pick<DocIndex, 'version' | 'source' | 'pages' | 'terms' | 'symbols'>;

export function indexPayload({ version, source, pages, terms, symbols }: IndexedContent) {
  return [version, source, pages.map(({ id, title, category, parent, contentHash, sections }) =>
    [id, title, category, parent, contentHash, sections.map((heading) => [heading.id, heading.title, heading.depth])]),
    Object.entries(terms).sort(byKey), Object.entries(symbols).sort(byKey)];
}

export function byKey(a: [string, unknown], b: [string, unknown]) {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

export function validateHierarchy(index: DocIndex) {
  const pages = new Map<string, Page>();
  const children = new Set<string>();
  let sectionCount = 0;
  for (const page of index.pages) {
    const parent = page.parent && pages.get(page.parent);
    if (!isPageId(page.id, page.category) || pages.has(page.id) || page.retrievedAt > index.synchronizedAt ||
      (page.parent === null ? page.id !== page.category || page.title !== CATEGORIES[page.category] :
        !parent || parent.category !== page.category || page.id === page.category)) {
      throw new Error(`Invalid index hierarchy: ${page.id}`);
    }
    if (page.sections[0].depth !== 1 || page.sections.slice(1).some((heading) => heading.depth === 1) ||
      new Set(page.sections.map(({ id }) => id)).size !== page.sections.length) throw new Error(`Invalid headings: ${page.id}`);
    pages.set(page.id, page);
    if (page.parent) children.add(page.parent);
    sectionCount += page.sections.length;
  }
  if (sectionCount > MAX_SECTIONS || Object.keys(CATEGORIES).some((id) => !pages.has(id) || !children.has(id))) {
    throw new Error('Index is missing a populated category or exceeds the section limit');
  }
  for (const values of [...Object.values(index.terms), ...Object.values(index.symbols)]) {
    let previous = -1;
    for (const value of values) {
      const position = value >> 2;
      if ((value & 3) === 0 || position <= previous || position >= sectionCount) throw new Error('Invalid search postings');
      previous = position;
    }
  }
}

export const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)*/gu) ?? [];
export const names = (s: string) => s.matchAll(/[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*[+-]?/gi);
