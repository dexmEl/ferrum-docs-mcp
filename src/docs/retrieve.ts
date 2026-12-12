import { contentHash, extract, sectionMarkdown, type Section } from './extract.ts';
import { INDEX_VERSION, type DocIndex, type Page } from './index.ts';
import { excerpt, makeSearch } from './search.ts';
import { CATEGORIES, fetchHtml, pageUrl, sectionUrl, type Category } from './source.ts';

const MAX_SEARCH_PAGES = 8;
const MAX_SEARCH_RESULTS = 8;
export const MAX_MARKDOWN_BYTES = 12_000;
export const MAX_TOOL_BYTES = 24 * 1024;
const encoder = new TextEncoder();
const jsonBytes = (value: string) => encoder.encode(JSON.stringify(value)).byteLength - 2;
export class DocsError extends Error {}

export function boundedMarkdown(markdown: string, offset: number, maxBytes: number) {
  if (offset > markdown.length || (offset && /[\uDC00-\uDFFF]/.test(markdown[offset] ?? ''))) {
    throw new DocsError('Invalid continuation offset. Use nextOffset from the previous result.');
  }
  // Walk complete lines, with a code-point fallback for an oversized line.
  // Count JSON escaping as well as UTF-8 so the response stays within budget.
  let end = offset;
  let bytes = 0;
  let lineBoundary = offset;
  let blockBoundary = offset;
  for (const line of markdown.slice(offset).matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const [value] = line;
    const size = jsonBytes(value);
    if (bytes + size > maxBytes) {
      if (end === offset) {
        for (const character of value) {
          bytes += jsonBytes(character);
          if (bytes > maxBytes) break;
          end += character.length;
        }
      }
      break;
    }
    end += value.length;
    bytes += size;
    lineBoundary = end;
    if (value === '\n') blockBoundary = end;
  }
  if (end < markdown.length && lineBoundary > offset && blockBoundary > offset && blockBoundary - offset >= (end - offset) / 2) {
    end = blockBoundary;
  }
  return { markdown: markdown.slice(offset, end), offset, nextOffset: end < markdown.length ? end : null };
}

function ref({ id, title, category, parent }: Page) {
  return { id, title, category, parentId: parent, sourceUrl: pageUrl(id) };
}

export function makeDocs(index: DocIndex, serverVersion: string, fetcher?: typeof fetch) {
  const pages = new Map(index.pages.map((page) => [page.id, page]));
  const rank = makeSearch(index);
  const categories = (Object.keys(CATEGORIES) as Category[]).map((id) => ({ id, title: CATEGORIES[id], sourceUrl: pageUrl(id) }));

  function resolve(id: string) {
    const page = pages.get(id);
    if (!page) throw new DocsError('Unknown pageId. Use list_sections or search_docs to find an indexed page.');
    return page;
  }

  async function load(page: Page) {
    const url = pageUrl(page.id);
    let sections: Section[];
    try {
      sections = extract(await fetchHtml(url, fetcher), url);
    } catch {
      throw new DocsError(`The Ferrum source is temporarily unavailable: ${url}`);
    }
    if (await contentHash(sections) !== page.contentHash) {
      throw new DocsError(`The live page differs from the synchronized index; refresh the index before retrying: ${url}`);
    }
    return sections;
  }

  function navigation(category: Category | undefined, offset: number) {
    const items = category ? index.pages.filter((page) => page.category === category) : index.pages;
    if (offset > items.length) throw new DocsError('Invalid navigation offset. Use nextOffset from the previous result.');
    // Parent IDs preserve the official hierarchy across bounded responses.
    const pageRefs = items.slice(offset, offset + 64).map(ref);
    while (encoder.encode(JSON.stringify(pageRefs)).byteLength > MAX_TOOL_BYTES - 2_000) pageRefs.pop();
    return { categories: category ? categories.filter(({ id }) => id === category) : categories,
      pages: pageRefs, nextOffset: offset + pageRefs.length < items.length ? offset + pageRefs.length : null };
  }

  async function search(query: string, category: Category | undefined, limit: number, includeContent: boolean) {
    const results = [];
    const unavailable: { pageId: string; sourceUrl: string; reason: string }[] = [];
    const seen = new Set<string>();
    const ranked = await rank(query, category);
    // Keep one result per page, then fill sequentially in ranked order using
    // up to four concurrent origin requests. Never fetch unbounded fallbacks.
    const candidates = ranked.filter(({ page }) => !seen.has(page.id) && seen.add(page.id)).slice(0, MAX_SEARCH_PAGES);
    if (!includeContent) return {
      results: candidates.slice(0, limit).map(({ page, heading, score, match }) => ({
        pageId: page.id, sectionId: heading.id, pageTitle: page.title, heading: heading.title,
        sourceUrl: sectionUrl(page.id, heading.id), score, match,
      })),
      contentMode: 'source-links',
      ...(!ranked.length ? { message: 'No matches in the synchronized Ferrum index.' } : {}),
    };
    seen.clear();
    for (let i = 0; i < candidates.length && results.length < limit; ) {
      const batch = candidates.slice(i, i + Math.min(4, limit - results.length));
      i += batch.length;
      for (const candidate of await Promise.all(batch.map(async (entry) => {
        const { page, heading, score, match } = entry;
        try {
          const section = (await load(page)).find(({ id }) => id === heading.id);
          if (!section) throw new DocsError('Heading not found at the origin; refresh the index.');
          return { pageId: page.id, sectionId: heading.id, pageTitle: page.title, heading: heading.title,
            sourceUrl: sectionUrl(page.id, heading.id), score, match, excerpt: excerpt(section, query, match) };
        } catch (error) {
          unavailable.push({ pageId: page.id, sourceUrl: pageUrl(page.id), reason: (error as DocsError).message });
          return undefined;
        }
      }))) {
        if (!candidate || seen.has(candidate.excerpt)) continue;
        seen.add(candidate.excerpt);
        results.push(candidate);
      }
    }
    // Async completion order is not relevance order.
    unavailable.sort((a, b) => candidates.findIndex(({ page }) => page.id === a.pageId) -
      candidates.findIndex(({ page }) => page.id === b.pageId));
    return { results, unavailable, ...(!ranked.length ? { message: 'No matches in the synchronized Ferrum index.' } : {}) };
  }

  async function page(id: string, offset: number, maxBytes: number, includeContent = true) {
    const entry = resolve(id);
    if (!includeContent) return { ...ref(entry), contentMode: 'source-links' };
    const sections = await load(entry);
    return { ...ref(entry), retrievedAt: entry.retrievedAt, contentHash: entry.contentHash,
      ...boundedMarkdown(sections.map(sectionMarkdown).join('\n\n'), offset, maxBytes) };
  }

  async function section(id: string, sectionId: string, includeNested: boolean, offset: number, maxBytes: number, includeContent = true) {
    const entry = resolve(id);
    const index = entry.sections.findIndex((heading) => heading.id === sectionId);
    if (index < 0) throw new DocsError('Unknown sectionId for this page. Use an ID returned by search_docs or the source URL fragment.');
    if (!includeContent) return { pageId: id, sectionId, heading: entry.sections[index].title,
      sourceUrl: sectionUrl(id, sectionId), contentMode: 'source-links' };
    const sections = await load(entry);
    const heading = sections[index];
    let end = index + 1;
    while (includeNested && end < sections.length && sections[end].depth > heading.depth) end++;
    return { pageId: id, sectionId, heading: heading.title, sourceUrl: sectionUrl(id, sectionId),
      retrievedAt: entry.retrievedAt, contentHash: entry.contentHash,
      ...boundedMarkdown(sections.slice(index, end).map(sectionMarkdown).join('\n\n'), offset, maxBytes) };
  }

  return { navigation, search, page, section, metadata: () => ({ source: index.source, synchronizedAt: index.synchronizedAt,
    pageCount: pages.size, categories, indexVersion: INDEX_VERSION, contentHash: index.contentHash, serverVersion }) };
}
export { MAX_SEARCH_RESULTS };
