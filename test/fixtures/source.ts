import { TOC, pageUrl } from '../../src/docs/source.ts';

const chapter = (href: string, title: string, children = '') =>
  `<li><span class="chapter-link-wrapper"><a href="${href}"><strong aria-hidden="true">1.</strong> ${title}</a></span>${children ? `<ol class="section">${children}</ol>` : ''}</li>`;

export function toc({ extra = false, nested = true } = {}) {
  return `<ol class="chapter">${chapter('serial_port.html', 'Using a Serial Port',
    chapter('serial_port/framing.html', 'Framing', nested ? chapter('serial_port/framing/encoding.html', 'Encoding') : ''))}${
    chapter('hardware_override.html', 'Hardware', chapter('hardware/rates.html', 'Rates'))}${
    chapter('software_api.html', 'Software API', chapter('software_api/cmd.html', 'Example Command') + (extra ?
      chapter('software_api/other.html', 'Other') : ''))}${chapter('legacy_api.html', 'Legacy API', chapter('legacy_api/old.html', 'Old'))}</ol>`;
}

export const article = (id: string, title: string, body = '') =>
  `<nav>not documentation</nav><main><h1 id="${id}"><a href="#${id}">${title}</a></h1>${body}</main><script>noise()</script>`;

export const command = article('example-command', 'Example Command', `<p><code>fixture.run+</code> sets the mode.</p>
<h2 id="arguments">Arguments</h2><table><thead><tr><th>Name</th><th style="text-align: right">Value</th></tr></thead>
<tbody><tr><td><code>bit_mask</code></td><td><code>a|b</code></td></tr></tbody></table>
<h3 id="example">Example</h3><pre><code class="language-python">    fixture.run+(2)  
    &gt;&gt;&gt; α
</code></pre><h2 id="limits">Limits</h2><p><strong>Warning:</strong> See <a href="../serial_port/framing.html#wire">wire details</a>.</p>`);

export function source({ extra = false, nested = true, change = false, status = 200, onFetch = () => {} }:
  { extra?: boolean; nested?: boolean; change?: boolean; status?: number; onFetch?: (url: string) => void } = {}): typeof fetch {
  const pages = new Map([
    [TOC, toc({ extra, nested })],
    [pageUrl('serial_port'), article('using-a-serial-port', 'Using a Serial Port')],
    [pageUrl('serial_port/framing'), article('framing', 'Framing', '<h2 id="wire">Wire Layout</h2><p>Fixture framing details.</p>')],
    [pageUrl('serial_port/framing/encoding'), article('encoding', 'Encoding', '<p>Encoding example.</p>')],
    [pageUrl('software_api'), article('software-api', 'Software API')],
    [pageUrl('software_api/cmd'), change ? command.replace('sets the mode', 'changes the mode') : command],
    [pageUrl('software_api/other'), article('other', 'Other', '<p>Additional functionality.</p>')],
  ]);
  return async (input) => {
    const url = String(input);
    onFetch(url);
    const html = pages.get(url);
    return new Response(html ?? 'not found', { status: html ? url === pageUrl('software_api/cmd') ? status : 200 : 404,
      headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
}
