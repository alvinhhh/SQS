import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { parseHTML } from 'linkedom';
import { subjectNames, subjectVersion } from '../introduction-fields.js';
import { buildAssets } from '../scripts/build-assets.mjs';
import { firstRead } from '../scripts/first-read.mjs';
import { requestJSON } from '../public/catalog-client.js';
import { workload } from '../test-support/catalog-workload.mjs';
import worker from '../worker.js';

const pages = ['/', '/feed', '/profile', '/times', '/network', '/guests', '/asks', '/local', '/launches', '/organizer'];

test('member HTML ships a usable header, nonced bootstrap and content-addressed code only', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sqs-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = join(root, 'site');
  await buildAssets(site);
  const files = readdirSync(site);
  const output = file => readFileSync(join(site, file));
  const sample = await workload({ assets: pathToFileURL(site + '/') });
  t.after(sample.close);
  const anonymous = path => worker.fetch(new Request(new URL(path, 'http://localhost')), sample.env);
  const hashes = new Map();
  for (const file of files) {
    const hash = file.match(/\.([\da-f]{20})\.(js|css)$/)?.[1];
    if (!hash) continue;
    const bytes = output(file);
    assert.equal(createHash('sha256').update(bytes).digest('hex').slice(0, 20), hash);
    const response = await sample.request('/' + file);
    assert.match(response.headers.get('Cache-Control'), /private, max-age=31536000, immutable/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    if (!file.startsWith('guest.')) assert.equal((await anonymous('/' + file)).status, 401, file);
    hashes.set('/' + file, gzipSync(bytes).length);
  }
  assert.ok(hashes.size >= 21);
  for (const path of pages) {
    const response = await sample.request(path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const html = await response.text();
    const { document } = parseHTML(html);
    const nonce = response.headers.get('Content-Security-Policy').match(/'nonce-([^']+)'/)[1];
    for (const script of document.querySelectorAll('script')) assert.equal(script.getAttribute('nonce'), nonce);
    assert.equal(document.querySelectorAll('nav.topnav').length, 1, path);
    assert.equal(document.querySelectorAll('.nav-primary a').length, 5, path);
    assert.equal(document.querySelectorAll('#theme').length, 1, path);
    assert.ok(document.querySelector('.page-content') && document.querySelector('.page > footer'), path);
    assert.ok(html.indexOf('sqsFirstRead') > 0 && html.indexOf('sqsFirstRead') < html.indexOf('rel="stylesheet"'));
    const resources = [...document.querySelectorAll('link[rel="stylesheet"],link[rel="modulepreload"],script[src]')]
      .map(el => el.getAttribute('href') || el.getAttribute('src'));
    const posts = ['/launches', '/profile', '/times'].includes(path);
    assert.equal(resources.length, path === '/' ? 3 : posts ? 5 : 4);
    assert.equal(resources.some(url => url.startsWith('/catalog-posts.')), posts);
    for (const resource of resources) assert.ok(hashes.has(resource), resource);
    const bytes = gzipSync(html).length;
    if (path === '/') {
      const preload = document.querySelector('link[rel="preload"][as="style"]');
      assert.equal(preload.getAttribute('href'), document.querySelector('link[rel="stylesheet"]').getAttribute('href'));
      assert.ok(document.querySelector('head style').textContent.includes('.topnav'));
      assert.ok(html.indexOf('</header>') < html.indexOf('rel="stylesheet"'));
      assert.ok(html.indexOf('rel="stylesheet"') < html.indexOf('id="list"'));
      assert.ok(bytes < 4000, 'directory markup and header CSS: ' + bytes);
      assert.ok(bytes + resources.reduce((sum, url) => sum + hashes.get(url), 0) < 23000, 'directory code and markup');
    }
    assert.doesNotMatch(await (await anonymous(path)).text(), /sqsFirstRead/);
  }
  for (const path of ['/privacy', '/guest']) {
    const response = await anonymous(path);
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /sqsFirstRead/);
  }
  assert.equal((await sample.request('/catalog-client.js')).headers.get('Cache-Control'), 'no-store');
  const legacy = await import('data:text/javascript;base64,' + output('catalog-client.js').toString('base64'));
  for (const name of ['renderTree', 'voteControl', 'requestJSON', 'layoutNav']) assert.equal(typeof legacy[name], 'function');
  assert.match(output('catalog-posts.js').toString(), /^export \* from "\/catalog-posts\./);
  assert.equal((await sample.api('/api/directory')).headers.get('Cache-Control'), 'no-store');
});

function begin(page, hash = '', storage = {}) {
  const calls = [];
  const document = { documentElement: { dataset: {} } };
  const context = { location: { hash }, document, sessionStorage: { getItem: name => storage[name] },
    URLSearchParams, AbortController, setTimeout, clearTimeout,
    fetch: (path, init) => {
      calls.push({ path, ...init });
      return Promise.resolve(Response.json({ navigation: { canUse: true }, entries: [] }));
    },
  };
  runInNewContext(firstRead(page), context);
  return { early: context.sqsFirstRead, calls, state: document.documentElement.dataset };
}

test('only clients with the matching subject revision reuse bundled tag choices', async t => {
  const sample = await workload({ published: true });
  t.after(sample.close);
  const choices = async tags => (await (await sample.api('/api/directory', { tags })).json()).subjectChoices;
  assert.equal(await choices(subjectVersion), true);
  assert.deepEqual(await choices('old'), subjectNames);
  assert.deepEqual(await choices(''), subjectNames);
});

test('bootstrap fetches only the initial route and puts searches and keys in headers', () => {
  for (const [page, hash, path, query, storage] of [
    ['index', '#s=Film&sort=az', 'directory', 's=Film&sort=az'],
    ['index', '#sort=invalid', 'directory', ''],
    ['home', '#saved', 'home', 'scope=saved'],
    ['home', '', 'search', 'q=topic+words', { 'sqs-search': ' topic words ' }],
    ['home', '#q=small+team', 'search', 'q=small+team'],
    ['launches', '', 'launches', 'sort=new&q='],
    ['launches', '#7-comments', 'launch', 'id=7&discussion=1'],
    ['profile', '#' + 'a'.repeat(64), 'profile', 'key=' + 'a'.repeat(64)],
    ['sunday', '#2026-12-06', 'sunday', 'week=2026-12-06'],
    ['asks', '#archive', 'asks', 'state=archive'],
    ['network', '', 'network', ''],
    ['radar', '', 'radar', ''],
    ['guests', '', 'guests', ''],
    ['organizer', '', 'organizer', ''],
  ]) {
    const { early, calls } = begin(page, hash, storage);
    clearTimeout(early?.timer);
    assert.equal(calls.length, 1, page);
    const [call] = calls;
    assert.equal(call.path, '/api/' + path);
    assert.equal(call.headers['X-Catalog-Query'], query);
    assert.equal(call.headers['X-Catalog-Start'], '1');
    assert.equal(call.headers['X-Catalog-Page'], '1');
    assert.equal(call.credentials, 'same-origin');
  }
  for (const args of [['profile', '#bad'], ['launches', '#new'], ['index', '', { 'sqs-return': '/feed' }],
    ['network', '', { 'sqs-network-connector': 'yes' }], ['asks', '#new']]) {
    assert.equal(begin(...args).calls.length, 0);
  }
});

test('a matching response is consumed once, and navigation, edits and cancellation cannot resurrect it', async t => {
  t.after(() => { delete globalThis.sqsFirstRead; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ fresh: true }));
  const first = begin('index', '#sort=az');
  globalThis.sqsFirstRead = first.early;
  const result = await requestJSON('/api/directory', { query: { sort: 'az' } });
  assert.deepEqual(result.navigation, { canUse: true });
  assert.deepEqual(await first.early.navigation, result.navigation);
  assert.equal('reading' in first.state, false);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await requestJSON('/api/directory', { query: { sort: 'az' } })).fresh, true);
  for (const change of [{ query: { sort: 'new' } }, { method: 'POST', body: {} }]) {
    const { early } = begin('index');
    globalThis.sqsFirstRead = early;
    assert.equal((await requestJSON('/api/directory', change)).fresh, true);
    assert.equal(early.controller.signal.aborted, true);
    assert.equal(await early.navigation, null);
    assert.equal(globalThis.sqsFirstRead, undefined);
  }
  const { early } = begin('index');
  globalThis.sqsFirstRead = early;
  const controller = new AbortController();
  const pending = requestJSON('/api/directory', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(early.controller.signal.aborted, true);
  assert.equal(await early.navigation, null);
});

test('early typing supersedes the original result without needing a separate navigation request', async t => {
  t.after(() => { delete globalThis.sqsFirstRead; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ navigation: { myPage: 'replacement' } }));
  for (const [page, path] of [['home', '/api/search'], ['index', '/api/directory']]) {
    const { early } = begin(page);
    globalThis.sqsFirstRead = early;
    const latest = await requestJSON(path, { query: { q: 'search input' } });
    const [url, init] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url, path);
    assert.equal(init.headers['X-Catalog-Start'], '1');
    assert.equal(early.controller.signal.aborted, true);
    assert.deepEqual(await early.navigation, latest.navigation);
    assert.equal(globalThis.sqsFirstRead, undefined);
  }
});

test('the first read carries matching navigation, feed metadata and search results without a second feed', async t => {
  const sample = await workload();
  t.after(sample.close);
  const initial = async (path, query = {}) => (await sample.request('/api/' + path, {
    'X-Catalog-Page': '1', 'X-Catalog-Start': '1', 'X-Catalog-Query': new URLSearchParams(query).toString(),
  })).json();
  const nav = await (await sample.api('/api/me/nav')).json();
  const feed = await initial('home');
  const search = await initial('search', { q: 'robotics' });
  assert.ok(search.members.length);
  assert.equal(search.canFollow, true);
  assert.equal(search.following, feed.following);
  assert.equal(search.latest, feed.latest);
  const issue = await (await sample.api('/api/sunday')).json();
  assert.equal(feed.latest, issue.issue.weekLabel);
  for (const result of [search, feed, await initial('profile', { key: sample.key }), await initial('network'),
    await initial('directory'), await initial('launches'), await initial('asks'), await initial('sunday'),
    await initial('radar'), await initial('guests')]) assert.deepEqual(result.navigation, nav);
  assert.equal((await (await sample.api('/api/search', { q: 'robotics' })).json()).navigation, undefined);
});
