import { isTag, isText, type AnyNode, type Element } from 'domhandler';
import { DomUtils, parseDocument } from 'htmlparser2';
import { singleLine, tag, tags, text } from './source.ts';

export type Block = { markdown: string; plain: string; code: string[] };
export type Section = { id: string; title: string; depth: number; blocks: Block[] };
const HEADING = /^h[1-6]$/;
const OMIT = new Set(['script', 'style', 'nav', 'template', 'button']);
const escapeMarkdown = (value: string) => value.replace(/[\\`*_[\]<>~]/g, '\\$&');
const whitespace = (value: string) => value.replace(/[\t\n\r\f ]+/g, ' ');

function fenceFor(value: string, minimum: number) {
  let length = minimum;
  for (const match of value.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  return '`'.repeat(length);
}

function inlineCode(value: string) {
  const fence = fenceFor(value, 1);
  const pad = !value.trim() ? '' : /^[ `]|[ `]$/.test(value) ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

// The supported structural markup is mdBook's article HTML, not browser chrome.
export function extract(html: string, url: string): Section[] {
  if (!/<\/main\s*>/i.test(html)) throw new Error('Incomplete Ferrum documentation article');
  const doc = parseDocument(html);
  const mains = DomUtils.findAll((el) => el.name === 'main', doc.children);
  if (mains.length !== 1) throw new Error('Expected one Ferrum documentation article');
  const sections: Section[] = [];
  const seen = new Set<string>();

  function linkTo(raw: string | undefined) {
    if (!raw) return undefined;
    const target = new URL(raw, url);
    if (target.protocol === 'https:' || target.protocol === 'http:' || target.protocol === 'mailto:') {
      return target.href.replace(/[()<>\s]/g, (c) => encodeURIComponent(c).replace('(', '%28').replace(')', '%29'));
    }
    return undefined;
  }

  function inline(node: AnyNode): string {
    if (isText(node)) return escapeMarkdown(whitespace(node.data));
    if (!isTag(node) || OMIT.has(node.name) || 'hidden' in node.attribs) return '';
    const body = () => node.children.map(inline).join('');
    const link = (title: string, href: string | undefined) => href ? `[${title}](${href})` : title;
    switch (node.name) {
      case 'code': case 'kbd': return inlineCode(text(node));
      case 'strong': case 'b': return `**${body().trim()}**`;
      case 'em': case 'i': return `*${body().trim()}*`;
      case 'del': case 's': return `~~${body().trim()}~~`;
      case 'a': return link(body(), linkTo(node.attribs.href));
      case 'img': return link(escapeMarkdown(node.attribs.alt || 'View source image'), linkTo(node.attribs.src));
      case 'br': return '  \n';
      case 'sub': case 'sup': return `<${node.name}>${body()}</${node.name}>`;
      case 'svg': return link(escapeMarkdown(singleLine(text(node)) || 'View source diagram'), url);
      default: return body();
    }
  }

  function render(node: Element): string {
    const body = () => node.children.map(inline).join('').trim();
    switch (node.name) {
      case 'pre': {
        const value = text(node).replace(/\r\n?/g, '\n');
        const language = tag(node, 'code')?.attribs.class?.match(/(?:^|\s)language-([\w+-]+)/)?.[1] ?? '';
        const fence = fenceFor(value, 3);
        return `${fence}${language}\n${value}${value.endsWith('\n') ? '' : '\n'}${fence}`;
      }
      case 'table': {
        const rows = DomUtils.findAll((el) => el.name === 'tr', node.children);
        const cells = rows.map((row) => tags(row).filter((el) => el.name === 'td' || el.name === 'th'));
        if (!cells.length || cells.some((row) => row.length !== cells[0].length || row.some((cell) => cell.attribs.colspan || cell.attribs.rowspan))) {
          throw new Error('Unsupported Ferrum table layout');
        }
        const line = (values: string[]) => `| ${values.join(' | ')} |`;
        const header = cells[0].some((el) => el.name === 'th');
        const align = (cell: Element) => {
          const value = cell.attribs.align ?? cell.attribs.style?.match(/text-align\s*:\s*(left|center|right)/)?.[1];
          return value === 'center' ? ':---:' : value === 'right' ? '---:' : value === 'left' ? ':---' : '---';
        };
        const markdown = cells.map((row) => line(row.map((cell) => cell.children.map(inline).join('').trim()
          .replace(/\|/g, '\\|').replace(/ *\n */g, '<br>'))));
        if (!header) markdown.unshift(line(cells[0].map(() => '')));
        markdown.splice(1, 0, line(cells[0].map(align)));
        return markdown.join('\n');
      }
      case 'ul': case 'ol': {
        const start = Number(node.attribs.start ?? 1);
        return tags(node).filter((item) => item.name === 'li').map((item, index) => {
          const marker = node.name === 'ul' ? '- ' : `${start + index}. `;
          let value = '';
          let paragraph = '';
          function flush() {
            if (paragraph.trim()) value += `${value ? '\n\n' : ''}${paragraph.trim()}`;
            paragraph = '';
          }
          for (const child of item.children) {
            if (isTag(child) && /^(ul|ol|p|pre|table|blockquote)$/.test(child.name)) {
              flush();
              const content = render(child);
              if (content) value += (value ? child.name === 'ul' || child.name === 'ol' ? '\n' : '\n\n' : '') + content;
            } else paragraph += inline(child);
          }
          flush();
          return marker + value.split('\n').map((line, i) => i && line ? ' '.repeat(marker.length) + line : line).join('\n');
        }).join('\n');
      }
      case 'blockquote': return node.children.filter(isTag).map(render).filter(Boolean).join('\n\n').split('\n')
        .map((line) => line ? `> ${line}` : '>').join('\n');
      case 'hr': return '---';
      case 'p': return body().replace(/^(#{1,6} |[-+] |\d+[.)] )/, '\\$1');
      default: return inline(node).trim();
    }
  }

  function visit(node: AnyNode) {
    if (isText(node) && !node.data.trim()) return;
    if (!isTag(node) || OMIT.has(node.name) || 'hidden' in node.attribs) return;
    if (HEADING.test(node.name)) {
      const id = node.attribs.id;
      const title = singleLine(text(node));
      if (!id || !title || seen.has(id) || id.length > 160 || title.length > 160) {
        throw new Error('Missing, invalid or duplicate Ferrum heading');
      }
      const depth = Number(node.name[1]);
      if ((!sections.length && depth !== 1) || (sections.length && depth === 1)) {
        throw new Error('Expected one document title before nested headings');
      }
      sections.push({ id, title, depth, blocks: [] });
      seen.add(id);
      return;
    }
    if (['div', 'section', 'article', 'aside', 'center'].includes(node.name) &&
      tags(node).some((el) => /^(h[1-6]|p|div|section|article|aside|ul|ol|table|pre|blockquote|center)$/.test(el.name))) {
      for (const child of node.children) visit(child);
      return;
    }
    const markdown = render(node);
    if (markdown) {
      const section = sections.at(-1);
      if (!section) throw new Error('Found Ferrum content before page title');
      section.blocks.push({ markdown, plain: singleLine(text(node)),
        code: DomUtils.findAll((el) => el.name === 'code' || el.name === 'kbd', [node]).map(text) });
    }
  }

  for (const child of mains[0].children) visit(child);
  if (!sections.length || sections[0].id === 'document-not-found-404') throw new Error('Missing Ferrum document title');
  return sections;
}

export const sectionMarkdown = (section: Section) =>
  [`${'#'.repeat(section.depth)} ${escapeMarkdown(section.title)}`, ...section.blocks.map(({ markdown }) => markdown)].join('\n\n');

export async function digest(value: string) {
  const bytes = new TextEncoder().encode(value);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const contentHash = (sections: Section[]) => digest(JSON.stringify(sections.map(({ id, depth, title, blocks }) =>
  [id, depth, title, blocks.map(({ markdown, plain, code }) => [markdown, plain, code])])));
