import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { MAX_IMAGES, MAX_VIDEOS, README_TAGS, renderReadme, videoAddress } from '../readme.js';
import { imageAddress } from '../image-proxy.js';
import { linkedText, renderTree } from '../public/catalog-client.js';
import { previewBanner, previewRequestAllowed } from '../scripts/preview-http.mjs';

function browser(t) {
  const { window } = parseHTML('<!doctype html><html><body></body></html>');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: window.document });
  t.after(() => (previous ? Object.defineProperty(globalThis, 'document', previous) : delete globalThis.document));
  return window.document;
}

// Every tag, attribute name and attribute value anywhere in a tree.
function census(tree, found = { tags: new Set(), attributes: new Set(), values: [] }) {
  for (const node of tree) {
    if (typeof node === 'string') continue;
    found.tags.add(node.t);
    for (const [name, value] of Object.entries(node.a)) { found.attributes.add(name); found.values.push(String(value)); }
    census(node.c, found);
  }
  return found;
}
const words = (tree) => tree.map((node) => (typeof node === 'string' ? node : words(node.c))).join('');

test('markdown becomes the tree a GitHub README would: headings, lists, tables, code, tasks', async () => {
  const { tree, images } = await renderReadme([
    '# Title', '', 'Some **bold**, _italic_, ~~struck~~ and `code`.', '',
    '- [x] done', '- [ ] to do', '', '1. one', '2. two', '',
    '| a | b |', '| --- | :-: |', '| 1 | 2 |', '', '> quoted', '', '```js', "const tag = '<b>';", '```', '',
    '![alt words](https://pics.example/a.png "a title")', '', 'https://auto.example/link',
  ].join('\n'));
  assert.equal(images, 1);
  assert.deepEqual(tree[0], { t: 'h1', a: {}, c: ['Title'] });
  const found = census(tree);
  for (const tag of ['h1', 'p', 'strong', 'em', 'del', 'code', 'ul', 'ol', 'li', 'check', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'blockquote', 'pre', 'img', 'a']) {
    assert.ok(found.tags.has(tag), 'missing ' + tag);
  }
  assert.match(JSON.stringify(tree), /"const tag = '<b>';\\n"/); // code stays as the characters typed
  assert.match(JSON.stringify(tree), /\{"t":"img","a":\{"src":"https:\/\/pics\.example\/a\.png","alt":"alt words","title":"a title"\},"c":\[\]\}/);
  assert.match(JSON.stringify(tree), /\{"t":"th","a":\{"align":"center"\},"c":\["b"\]\}/);
  assert.match(JSON.stringify(tree), /"href":"https:\/\/auto\.example\/link"/);
});

test('the HTML a GitHub README leans on is kept: alignment, picture sizes, details, kbd', async () => {
  const { tree } = await renderReadme('<h1 align="center">Hi</h1>\n<p align="center"><img src="https://pics.example/b.png" width="120" height="40" align="right"></p>\n<details open><summary>More</summary>\n\nInside <kbd>Ctrl</kbd> <sub>2</sub><sup>3</sup>\n\n</details>\n<center>mid</center>');
  assert.deepEqual(tree[0], { t: 'h1', a: { align: 'center' }, c: ['Hi'] });
  assert.deepEqual(tree[1].c[0].a, { align: 'right', src: 'https://pics.example/b.png', width: '120', height: '40' });
  assert.equal(tree[2].t, 'details');
  assert.equal(tree[2].a.open, true);
  assert.deepEqual(census(tree).tags.has('kbd') && census(tree).tags.has('summary'), true);
  assert.deepEqual(tree.at(-1), { t: 'div', a: { align: 'center' }, c: ['mid'] });
});

test('nothing outside the short list of tags and attributes survives, whatever is typed', async () => {
  const hostile = [
    '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<svg onload=alert(1)><script>alert(2)</script></svg>',
    '<iframe src="https://evil.example"></iframe>', '<style>body{display:none}</style>', '<a href="javascript:alert(1)">js</a>',
    '<a href="data:text/html,<script>alert(1)</script>">data</a>', '<a href="vbscript:x">vb</a>', '[md](javascript:alert(1))',
    '<p style="position:fixed;inset:0" class="you" id="list" onclick="alert(1)">styled</p>', '<form action="https://evil.example"><input name=q><button>go</button></form>',
    '<object data="x"></object><embed src="x">', '<meta http-equiv="refresh" content="0;url=https://evil.example">', '<base href="https://evil.example/">',
    '<link rel="stylesheet" href="https://evil.example/x.css">', '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
    '<img src="https://pics.example/ok.png" srcset="https://evil.example/t.png 2x" onload="alert(1)" style="x" class="y">',
    '<video src="https://evil.example/v.mp4" autoplay></video><audio src="https://evil.example/a.mp3"></audio>',
    '<textarea autofocus onfocus=alert(1)></textarea>', '<input type="text" value="phish">', '<a href="https://ok.example" target="_top" onclick="alert(1)" ping="https://evil.example">ok</a>',
    '<div><div><div>'.repeat(40) + 'deep', '<img src="https://pics.example/ok.png" width="99999" height="10em">',
    '<td colspan="5000">cell</td>', '<ol start="-5"><li>x</li></ol>', '<details ontoggle=alert(1)><summary>s</summary>x</details>',
  ].join('\n\n');
  const { tree } = await renderReadme(hostile);
  const found = census(tree);
  for (const tag of found.tags) assert.ok(README_TAGS.includes(tag), 'unexpected tag ' + tag);
  for (const name of found.attributes) assert.ok(['align', 'href', 'src', 'alt', 'title', 'width', 'height', 'start', 'colspan', 'rowspan', 'open', 'checked'].includes(name), 'unexpected attribute ' + name);
  const text = JSON.stringify(tree);
  assert.doesNotMatch(text, /alert|javascript:|vbscript:|data:text|evil\.example|onerror|onload|onclick|position:fixed|display:none|srcset|phish/);
  for (const value of found.values.filter((v) => /^[a-z]+:/i.test(v))) assert.match(value, /^(https:\/\/pics\.example\/|https:\/\/ok\.example\/)/);
  assert.match(words(tree), /styled/); // the words stay, the styling goes
  assert.match(words(tree), /deep/);
});

test('pictures must be ordinary public https addresses, and a README has a limit of them', async () => {
  for (const bad of ['http://pics.example/a.png', 'https://127.0.0.1/a.png', 'https://[::1]/a.png', 'https://localhost/a.png', 'https://intranet/a.png',
    'https://printer.local/a.png', 'https://db.internal/a.png', 'https://user:pw@pics.example/a.png', 'https://pics.example:8443/a.png',
    'data:image/png;base64,AAAA', 'file:///etc/passwd', '/img/1/x/y', '//pics.example/a.png', 'javascript:alert(1)', '', null, 'x'.repeat(3000)]) {
    assert.equal(imageAddress(bad), null, String(bad));
  }
  assert.equal(imageAddress('https://sqs.example/embed.png', 'sqs.example'), null); // never this site itself
  assert.equal(imageAddress('https://Pics.Example/a.png#frag').href, 'https://pics.example/a.png');
  const refused = await renderReadme('![kept words](http://pics.example/a.png) ![](https://10.0.0.1/a.png)');
  assert.equal(refused.images, 0);
  assert.equal(words(refused.tree).trim(), 'kept words');

  const many = await renderReadme(Array.from({ length: MAX_IMAGES + 5 }, (_, n) => `![p${n}](https://pics.example/${n}.png)`).join(' '));
  assert.equal(many.images, MAX_IMAGES);
  assert.match(words(many.tree), new RegExp('p' + (MAX_IMAGES + 4)));
  assert.equal((await renderReadme('')).tree.length, 0);
  assert.equal((await renderReadme('   \n')).tree.length, 0);
  assert.ok(JSON.stringify((await renderReadme('> '.repeat(500) + 'x')).tree).length < 5000);
});

test('the page builds a README from the tree and from nothing else', (t) => {
  const document = browser(t);
  const src = '/img/3000/' + 'A'.repeat(43) + '/aHR0cHM6Ly9waWNzLmV4YW1wbGUvYS5wbmc';
  const tree = [
    { t: 'h1', a: { align: 'center' }, c: ['Hi <b>there</b>'] },
    { t: 'p', a: {}, c: [{ t: 'a', a: { href: 'https://ok.example/' }, c: ['ok'] }, { t: 'a', a: { href: 'javascript:alert(1)' }, c: ['js'] },
      { t: 'img', a: { src, alt: 'pic', width: '120', align: 'right' }, c: [] },
      { t: 'img', a: { src: 'https://evil.example/track.png', alt: 'outside' }, c: [] },
      { t: 'img', a: { src: '/api/directory', alt: 'inside' }, c: [] }] },
    { t: 'script', a: { src: 'https://evil.example/x.js' }, c: ['alert(1)'] },
    { t: 'iframe', a: { src: 'https://evil.example' }, c: [] },
    { t: 'p', a: { onclick: 'alert(1)', style: 'position:fixed', id: 'list' }, c: ['plain'] },
    { t: 'ul', a: {}, c: [{ t: 'li', a: {}, c: [{ t: 'check', a: { checked: true }, c: [] }, ' done'] }] },
    { t: 'td', a: { colspan: 2, rowspan: 'x' }, c: ['cell'] },
    null, 7, { c: ['no tag'] },
  ];
  const host = document.createElement('div');
  host.append(renderTree(tree));
  assert.equal(host.querySelectorAll('script, iframe, style').length, 0);
  assert.equal(host.querySelector('h1').textContent, 'Hi <b>there</b>'); // text, not markup
  assert.equal(host.querySelector('h1 b'), null);
  assert.equal(host.querySelector('h1').className, 'center');
  const links = [...host.querySelectorAll('a')];
  assert.deepEqual(links.map((a) => [a.getAttribute('href'), a.target, a.rel]), [['https://ok.example/', '_blank', 'noopener noreferrer nofollow']]);
  const pictures = [...host.querySelectorAll('img')];
  assert.deepEqual(pictures.map((img) => [img.getAttribute('src'), img.alt, img.getAttribute('width'), img.className]), [[src, 'pic', '120', 'right']]);
  assert.match(host.textContent, /outside/); // a picture from anywhere else is only its words
  assert.match(host.textContent, /inside/);
  const plain = [...host.querySelectorAll('p')].at(-1);
  assert.deepEqual([plain.getAttribute('onclick'), plain.getAttribute('style'), plain.getAttribute('id')], [null, null, null]);
  assert.equal(host.querySelector('li').className, 'task');
  assert.equal(host.querySelector('input').disabled, true);
  assert.equal(host.querySelector('td').getAttribute('colspan'), '2');
  assert.equal(host.querySelector('td').getAttribute('rowspan'), null);
  assert.equal(renderTree('not a tree').childNodes.length, 0);
});

test('only YouTube videos and Google Drive files are videos, and a launch has a limit of them', async () => {
  const kinds = (address) => { const video = videoAddress(address); return video ? video.kind + ':' + video.id + (video.start ? '@' + video.start : '') : null; };
  assert.equal(kinds('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'youtube:dQw4w9WgXcQ');
  assert.equal(kinds('https://youtu.be/dQw4w9WgXcQ?t=45'), 'youtube:dQw4w9WgXcQ@45');
  assert.equal(kinds('https://m.youtube.com/shorts/dQw4w9WgXcQ'), 'youtube:dQw4w9WgXcQ');
  assert.equal(kinds('https://www.youtube.com/embed/dQw4w9WgXcQ?start=1h2m3s'), 'youtube:dQw4w9WgXcQ@3723');
  assert.equal(kinds('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/preview'), 'drive:1AbCdEfGhIjKlMnOpQrStUvWxYz');
  assert.equal(kinds('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUvWxYz'), 'drive:1AbCdEfGhIjKlMnOpQrStUvWxYz');
  for (const address of ['http://youtu.be/dQw4w9WgXcQ', 'https://youtu.be/tooshort', 'https://youtu.be/dQw4w9WgXcQ"><script>', 'https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ',
    'https://evil.example/watch?v=dQw4w9WgXcQ', 'https://user:pw@youtu.be/dQw4w9WgXcQ', 'https://www.youtube.com/playlist?list=PL123', 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz',
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz', 'javascript:alert(1)', '', null]) {
    assert.equal(videoAddress(address), null, String(address));
  }
  const many = (await renderReadme(Array(8).fill('https://youtu.be/dQw4w9WgXcQ').join('\n\n'), { videos: true })).tree;
  assert.deepEqual(many.map((node) => node.t), [...Array(MAX_VIDEOS).fill('video'), 'p', 'p']); // the rest stay links
});

test('the page builds a player only from a known kind and a well-formed id, and only when pressed', (t) => {
  const document = browser(t);
  const made = (a) => { const host = document.createElement('div'); host.append(renderTree([{ t: 'video', a, c: [] }])); return host; };
  for (const a of [{ kind: 'vimeo', id: 'dQw4w9WgXcQ' }, { kind: 'youtube', id: 'x" onload="alert(1)' }, { kind: 'youtube', id: '../../evil' }, { kind: 'drive', id: 'short' }, {}]) {
    assert.equal(made(a).innerHTML, '', JSON.stringify(a));
  }
  const poster = '/img/2900/' + 'a'.repeat(43) + '/aHR0cHM';
  const youtube = made({ kind: 'youtube', id: 'dQw4w9WgXcQ', start: 90, poster, src: 'https://evil.example/' });
  assert.equal(youtube.querySelector('iframe'), null); // nothing from YouTube yet
  assert.equal(youtube.querySelector('img').getAttribute('src'), poster);
  assert.equal(made({ kind: 'youtube', id: 'dQw4w9WgXcQ', poster: 'https://i.ytimg.com/vi/x/hqdefault.jpg' }).querySelector('img'), null); // stills only from this site
  assert.equal(youtube.querySelector('figcaption a').getAttribute('href'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s');
  youtube.querySelector('button').dispatchEvent(new document.defaultView.Event('click'));
  const player = youtube.querySelector('iframe');
  assert.equal(player.getAttribute('src'), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&start=90');
  assert.equal(player.getAttribute('sandbox'), 'allow-scripts allow-same-origin allow-popups allow-presentation');
  assert.equal(youtube.querySelector('button'), null);
  const drive = made({ kind: 'drive', id: '1AbCdEfGhIjKlMnOpQrStUvWxYz' });
  drive.querySelector('button').dispatchEvent(new document.defaultView.Event('click'));
  assert.equal(drive.querySelector('iframe').getAttribute('src'), 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/preview');
});

test('an update is text with links, never markup', (t) => {
  const document = browser(t);
  const host = document.createElement('p');
  const body = '<img src=x onerror=alert(1)> see https://ok.example/x and more';
  host.append(linkedText({ body, links: [{ start: 33, end: 53, href: 'https://ok.example/x' }, { start: 0, end: 4, href: 'javascript:alert(1)' }] }));
  assert.equal(host.querySelector('img'), null);
  assert.equal(host.textContent.includes('<img src=x onerror=alert(1)>'), true);
  assert.deepEqual([...host.querySelectorAll('a')].map((a) => a.getAttribute('href')), ['https://ok.example/x']);
});

test('the local preview refuses foreign origins, DNS-rebinding hosts and cross-site requests', () => {
  const origin = 'http://localhost:8787';
  assert.equal(previewRequestAllowed({ host: 'localhost:8787' }, origin), true);
  assert.equal(previewRequestAllowed({ host: 'evil.example:8787' }, origin), false);
  assert.equal(previewRequestAllowed({ host: 'localhost:8787', origin: 'https://evil.example' }, origin), false);
  assert.equal(previewRequestAllowed({ host: 'localhost:8787', 'sec-fetch-site': 'cross-site' }, origin), false);
  assert.match(previewBanner([{ id: '1', name: '<b>x</b>' }], '1', 'n'), /&lt;b&gt;x&lt;\/b&gt;/);
});
