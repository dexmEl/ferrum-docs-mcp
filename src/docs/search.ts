import { digest, type Section } from './extract.ts';
import { names, words, type DocIndex, type Heading, type Page } from './index.ts';
import type { Category } from './source.ts';

export type Location = { page: Page; heading: Heading };
export type Match = 'exact-identifier' | 'partial-identifier' | 'keywords';
export type Candidate = Location & { score: number; match: Match };

function exactQuery(query: string) {
  // A call pasted into search still prefers its command name. A bare name
  // keeps punctuation (including directional + and -, which are distinct).
  return query.toLowerCase().match(/^([a-z_][a-z0-9_.+-]*)(?:\([\s\S]*\))?$/)?.[1];
}

export function makeSearch(index: DocIndex) {
  const locations = index.pages.flatMap((page) => page.sections.map((heading) => ({ page, heading })));
  const symbols = Object.entries(index.symbols);
  const lookup = (table: DocIndex['terms'], key: string) => Object.hasOwn(table, key) ? table[key] : undefined;

  return async (query: string, category?: Category): Promise<Candidate[]> => {
    const identifier = exactQuery(query);
    const terms = [...new Set(words(query))].slice(0, 16);
    const matches = new Map<number, { lexical: number; coverage: number; technical: number; exact: boolean }>();
    function slot(encoded: number) {
      const ordinal = encoded >> 2;
      if (category && locations[ordinal].page.category !== category) return;
      let entry = matches.get(ordinal);
      if (!entry) {
        entry = { lexical: 0, coverage: 0, technical: 0, exact: false };
        matches.set(ordinal, entry);
      }
      return entry;
    }
    const keys = await Promise.all(terms.map(async (term) => (await digest(term)).slice(0, 24)));
    for (const key of keys) {
      const postings = lookup(index.terms, key);
      if (!postings) continue;
      // Titles beat body occurrences; generic words contribute less than rare words.
      const rarity = Math.max(1, 10 - Math.floor(Math.log2(postings.length)));
      for (const posting of postings) {
        const row = slot(posting);
        if (!row) continue;
        row.lexical += (posting & 3) * rarity;
        row.coverage++;
      }
    }
    if (identifier) {
      const exact = lookup(index.symbols, identifier);
      for (const posting of exact ?? []) {
        const row = slot(posting);
        if (!row) continue;
        row.exact = true;
        row.technical = 1_000 + 100 * (posting & 3);
      }
      if (identifier.length >= 3) {
        for (const [symbol, postings] of symbols) {
          const offset = symbol.indexOf(identifier);
          if (symbol === identifier || offset < 0) continue;
          for (const posting of postings) {
            const row = slot(posting);
            if (!row || row.exact) continue;
            row.technical = Math.max(row.technical, 300 + 30 * (posting & 3) + (offset === 0 ? 12 : 0));
          }
        }
      }
    }
    const results: (Candidate & { ordinal: number })[] = [];
    for (const [ordinal, row] of matches) {
      const location = locations[ordinal];
      // Avoid a generic one-word hit for a multiword query unless nothing more
      // specific exists. Integer score bands keep exact > partial > keywords.
      const lexical = Math.min(220, row.lexical + 4 * row.coverage + (row.coverage === terms.length ? 12 : 0));
      results.push({ ...location, ordinal, score: row.technical + lexical + (location.heading.depth === 1 ? 3 : 0),
        match: row.exact ? 'exact-identifier' : row.technical ? 'partial-identifier' : 'keywords' });
    }
    return results.sort((a, b) => b.score - a.score || a.ordinal - b.ordinal);
  };
}

const EXCERPT_CHARS = 360;
export function excerpt(section: Section, query: string, match: Match) {
  const identifier = exactQuery(query);
  const tokens = new Set(words(query));
  let best = { content: section.title, score: -1, position: 0 };
  for (const block of section.blocks) {
    if (!block.plain) continue;
    const lower = block.plain.toLowerCase();
    const lexical = [...tokens].filter((token) => lower.includes(token));
    const technical = identifier && match !== 'keywords' && [...names(lower)].find(([name]) =>
      match === 'exact-identifier' ? name === identifier : name.includes(identifier));
    const score = (technical ? 100 : 0) + lexical.length;
    if (best.score < score) best = { content: block.plain, score,
      position: technical ? technical.index : lexical.length ? lower.indexOf(lexical[0]) : 0 };
  }
  if (best.content.length <= EXCERPT_CHARS) return best.content;
  const start = Math.min(Math.max(0, best.position - 90), best.content.length - EXCERPT_CHARS);
  // Iterate code points so neither side creates an unpaired surrogate.
  return `${start ? '…' : ''}${Array.from(best.content.slice(start).replace(/^[\uDC00-\uDFFF]/, '')).slice(0, EXCERPT_CHARS - 2).join('')}…`;
}
