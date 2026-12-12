import { isTag, type AnyNode, type Element, type ParentNode } from 'domhandler';
import { DomUtils, parseDocument } from 'htmlparser2';

export const SOURCE = 'https://docs.xferrum.dev/';
export const TOC = `${SOURCE}toc.html`;
export const CATEGORIES = {
  serial_port: 'Using a Serial Port',
  software_api: 'Software API',
} as const;
export type Category = keyof typeof CATEGORIES;
export type PageRef = { id: string; title: string; category: Category; parent: string | null };

export const pageUrl = (id: string) => `${SOURCE}${id}.html`;
export const sectionUrl = (id: string, anchor: string) => `${pageUrl(id)}#${encodeURIComponent(anchor)}`;
export const tags = (node: ParentNode) => node.children.filter(isTag);
export const tag = (node: ParentNode, name: string) => tags(node).find((el) => el.name === name);
export const text = (node: AnyNode) => DomUtils.textContent(node);
export const singleLine = (value: string) => value.replace(/[\t\n\r\f ]+/g, ' ').trim();
export const isPageId = (id: string, category: Category) =>
  (id === category || id.startsWith(`${category}/`)) && /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(id);

function chapterLink(li: Element) {
  const wrapper = tag(li, 'span');
  return tag(li, 'a') ?? (wrapper && tag(wrapper, 'a'));
}

function chapterTitle(link: Element) {
  return singleLine(link.children.filter((child) => !isTag(child) || child.attribs['aria-hidden'] !== 'true')
    .map(text).join(''));
}

export function discover(html: string): PageRef[] {
  const doc = parseDocument(html);
  const lists = DomUtils.findAll((el) => el.name === 'ol' && el.attribs.class?.split(/\s+/).includes('chapter'), doc.children);
  if (lists.length !== 1) throw new Error('Ferrum navigation does not contain one chapter list');
  const chapterItems = (list: Element) => tags(list).filter((el) => el.name === 'li');
  const entries: PageRef[] = [];
  const seen = new Set<string>();

  function visit(li: Element, category: Category, parent: string | null) {
    const link = chapterLink(li);
    if (!link?.attribs.href) throw new Error(`Missing page link under ${parent ?? category}`);
    const url = new URL(link.attribs.href, TOC);
    const id = url.pathname.slice(1, -5);
    if (url.origin !== new URL(SOURCE).origin || url.href !== pageUrl(id) || !isPageId(id, category) ||
      (parent === null) !== (id === category)) throw new Error(`Unexpected Ferrum chapter URL under ${category}`);
    const title = chapterTitle(link);
    if (seen.has(id) || !title || title.length > 160) throw new Error(`Missing or duplicate chapter metadata: ${id}`);
    seen.add(id);
    entries.push({ id, title, category, parent });
    const sublists = tags(li).filter((el) => el.name === 'ol');
    for (const list of sublists) for (const child of chapterItems(list)) visit(child, category, id);
  }

  const roots = chapterItems(lists[0]);
  for (const category of Object.keys(CATEGORIES) as Category[]) {
    const matches = roots.filter((li) => {
      const link = chapterLink(li);
      return link && chapterTitle(link) === CATEGORIES[category];
    });
    if (matches.length !== 1 || !tag(matches[0], 'ol') || chapterItems(tag(matches[0], 'ol') as Element).length === 0) {
      throw new Error(`Missing or incomplete Ferrum category: ${category}`);
    }
    visit(matches[0], category, null);
  }
  return entries;
}

export class SourceError extends Error {
  readonly status?: number;
  readonly retryAfter?: string | null;

  constructor(url: string, message: string, status?: number, retryAfter?: string | null) {
    super(`${message}: ${url}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const MAX_SOURCE_BYTES = 512 * 1024;

export async function fetchHtml(url: string, fetcher: typeof fetch = fetch): Promise<string> {
  const requested = new URL(url);
  if (requested.origin !== new URL(SOURCE).origin || requested.username || requested.password ||
    requested.hash || requested.search || (url !== TOC && !Object.keys(CATEGORIES).some((category) =>
      isPageId(requested.pathname.slice(1, -5), category as Category) && requested.pathname.endsWith('.html')))) {
    throw new SourceError(url, 'URL outside Ferrum documentation scope');
  }
  const response = await fetcher(url, {
    redirect: 'manual', signal: AbortSignal.timeout(7_000), headers: { accept: 'text/html' },
  });
  if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new SourceError(url, 'Unexpected HTTP response', response.status, response.headers.get('retry-after'));
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SourceError(url, 'Missing page body');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let size = 0;
  let html = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return html + decoder.decode();
      size += value.byteLength;
      if (size > MAX_SOURCE_BYTES) throw new SourceError(url, 'HTML exceeds origin size limit');
      html += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
