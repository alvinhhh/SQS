// Exercise the deployed execution model in workerd, including actual SQLite
// Durable Object alarms. All accounts, interactions and outbound services are fictional.
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { ensureCatalog } from '../catalog-storage.js';
import { JEV_URL, dimensions, jevAnswers } from '../jev.js';
import { subjectNames } from '../introduction-fields.js';
import { sha256 } from './compact.mjs';
import { buildAssets } from './build-assets.mjs';
import { matchMatrix, overlayKey, packRanking } from '../match-matrix.js';
import { mergePublished } from './snapshots.mjs';

const scale = process.argv.includes('--scale');
const count = scale ? 169 : 9;
const folder = mkdtempSync(join(tmpdir(), 'sqs-workerd-'));
const site = join(folder, 'site');
await buildAssets(site);
const answers = Object.fromEntries(dimensions.map(n => [n, { score: 2 }]));
const hash = 'a'.repeat(32);

const compiled = await build({
  entryPoints: ['worker.js'], platform: 'neutral', mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker'], bundle: true, write: false, format: 'esm', minify: true, target: 'es2022',
});
const { publicKey, privateKey } = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const operator = '100000000000000001', author = '100000000000000002', channel = '100000000000000003';
const target = '100000000000000004', guild = '100000000000000005', client = '100000000000000006';
const confirmations = [];
let pairs = 0, labels = 0, pictures = 0, redirect = false;
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
  name: 'catalog', modules: true, script: compiled.outputFiles[0].text, compatibilityDate: '2025-09-01',
  durableObjects: { MATCH_REFRESH: { className: 'MatchRefresher', useSQLite: true } },
  d1Databases: ['DB'], kvNamespaces: ['DIRECTORY'],
  serviceBindings: { ASSETS: async req => {
    const file = new URL(req.url).pathname.slice(1);
    assert.match(file, /^[a-z0-9.-]+$/);
    return new Response(readFileSync(join(site, file)));
  } },
  bindings: {
    SESSION_SECRET: randomBytes(32).toString('hex'), DISCORD_CLIENT_ID: client, DISCORD_GUILD_ID: guild,
    TYPESAFE_API_KEY: 'fictional', DISCORD_CLIENT_SECRET: 'fictional', CATALOG_IMPORTER_ID: operator,
    DISCORD_PUBLIC_KEY: Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('hex'),
  },
  async outboundService(req) {
    if (req.url === 'https://discord.com/api/v10/oauth2/token') {
      if (redirect) return Response.redirect('https://example.org');
      return Response.json({ access_token: 'fixture' });
    }
    if (req.url === 'https://discord.com/api/v10/users/@me/guilds/' + guild + '/member') {
      return Response.json({ user: { id: '1', username: 'fictional', avatar: hash } });
    }
    if (req.url === 'https://discord.com/api/v10/webhooks/' + client + '/fixture/messages/@original') {
      confirmations.push((await req.json()).content);
      return Response.json({});
    }
    if (req.url === 'https://cdn.discordapp.com/avatars/1/' + hash + '.webp?size=128') {
      pictures++;
      return new Response('test picture', { headers: { 'Content-Type': 'image/webp' } });
    }
    assert.equal(req.url, JEV_URL);
    const { questions } = await req.json();
    if (questions.s0) {
      labels++;
      return Response.json({ answers: Object.fromEntries(subjectNames.map((name, i) =>
        ['s' + i, { noul: name === 'Art' ? 1 : 0 }])) });
    }
    pairs++;
    return Response.json({ answers });
  },
}] }));

const cookies = res => res.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
const get = (path, init) => mf.dispatchFetch('http://localhost' + path, { redirect: 'manual', ...init });
async function login() {
  const start = await get('/auth/login');
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  return get('/auth/callback?code=fixture&state=' + encodeURIComponent(state), { headers: { Cookie: cookies(start) } });
}

async function save() {
  const message = { id: target, channel_id: channel, type: 0, author: { id: author, username: 'painter' },
    content: 'I paint landscapes.', timestamp: '2026-07-01T00:00:00Z' };
  const body = JSON.stringify({ application_id: client, type: 2, token: 'fixture', guild_id: guild, channel_id: channel,
    authorizing_integration_owners: { 1: operator }, member: { user: { id: operator }, roles: [] },
    data: { name: 'Save to catalog', type: 3, target_id: target, resolved: { messages: { [target]: message } } },
  });
  const time = String(Math.floor(Date.now() / 1000));
  const signature = await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(time + body));
  const before = confirmations.length;
  const response = await get('/discord/interactions', { method: 'POST', body, headers: {
    'X-Signature-Ed25519': Buffer.from(signature).toString('hex'), 'X-Signature-Timestamp': time,
  } });
  assert.deepEqual(await response.json(), { type: 5, data: { flags: 64 } });
  const deadline = performance.now() + 8000;
  while (confirmations.length === before) {
    assert.ok(performance.now() < deadline, 'The confirmation did not arrive.');
    await delay(40);
  }
}

try {
  const db = await mf.getD1Database('DB');
  await ensureCatalog(db);
  const kv = await mf.getKVNamespace('DIRECTORY');
  const students = Array.from({ length: count }, (_, i) => ({ id: String(i + 1), name: 'Test', discord: 'fixture' + i,
    intro: 'A fictional introduction.'.repeat(scale ? 32 : 1), subjects: ['Art'] }));
  const doc = { source: { channelUrl: 'https://discord.com/channels/' + guild + '/' + channel }, students };
  const values = jevAnswers({ answers });
  const complete = rankings => [...rankings].map(([member_id, row]) => ({ member_id, items: JSON.stringify(packRanking(row)) }));
  if (scale) {
    const matrix = await matchMatrix(students);
    for (const entry of matrix.gaps()) entry.fill(values);
    await db.batch(matrix.changes().map(row => db.prepare('INSERT INTO match_scores VALUES (?,?,?)')
      .bind(row.slot, row.marker, row.data)));
    mergePublished(doc, complete(matrix.rankings()));
  }
  const text = JSON.stringify(doc);
  await kv.put('directory', text, { metadata: { sha256: sha256(text) } });
  redirect = true;
  assert.match((await login()).headers.get('Location'), /denied=failed/);
  redirect = false;
  const auth = await login();
  const headers = { Cookie: cookies(auth), 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin' };
  const directory = async () => (await get('/api/directory', { headers })).json();
  const start = await get('/', { headers });
  const html = await start.text();
  assert.ok(html.includes('sqsFirstRead'));
  assert.equal(start.headers.get('Cache-Control'), 'no-store');
  for (const [, path] of html.matchAll(/(?:href|src)="(\/[a-z-]+\.[a-f0-9]{20}\.(?:js|css))"/g)) {
    const response = await get(path, { headers });
    assert.match(response.headers.get('Cache-Control'), /immutable/);
    assert.equal((await get(path)).status, 401);
  }
  const first = await directory();
  assert.equal(first.total, count);
  for (const route of ['home', 'search', 'launches', 'asks', 'sunday', 'network', 'radar', 'guests', 'profile']) {
    const query = route === 'profile' ? 'key=' + first.editProfileUrl.split('#')[1] : route === 'search' ? 'q=art' : '';
    const response = await get('/api/' + route, { headers: { ...headers, 'X-Catalog-Start': '1', 'X-Catalog-Query': query } });
    assert.equal(response.status, 200, route);
    assert.equal((await response.json()).navigation.myPage, first.editProfileUrl, route);
  }
  const preview = await get('/api/me/readme-preview', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ readme: '# An example\n\n**Rendered**' }),
  });
  assert.equal(preview.status, 200);
  assert.deepEqual((await preview.json()).tree[0], { t: 'h1', a: {}, c: ['An example'] });
  const avatar = first.entries.find(row => row.you).avatar;
  assert.ok(avatar);
  for (let i = 0; i < 2; i++) {
    const response = await get(avatar, { headers: { ...headers, Accept: 'image/webp' } });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(await response.text(), 'test picture');
  }
  assert.equal(pictures, 1);
  await save();
  assert.deepEqual(confirmations, ['Saved to catalog. Jev matching queued.']);
  const pending = "SELECT value FROM catalog_meta WHERE key='match_pending'";
  async function settle() {
    const deadline = performance.now() + 60000;
    while (await db.prepare(pending).first()) {
      assert.ok(performance.now() < deadline, 'The matching job did not complete.');
      await delay(200);
    }
  }
  await settle();
  const published = (await db.prepare('SELECT member_id, items, directory FROM member_matches').all()).results;
  assert.ok(published.every(row => row.directory === overlayKey(sha256(text))));
  const expected = await matchMatrix([...students, { id: author }]);
  for (const entry of expected.gaps()) entry.fill(values);
  const lists = complete(expected.rankings());
  const restored = mergePublished(structuredClone(doc), published.map(row => ({ ...row, relative: true })));
  assert.deepEqual(restored, mergePublished(structuredClone(doc), lists));
  if (scale) {
    assert.ok(published.some(row => JSON.parse(row.items).some(Number.isInteger)));
    assert.ok(published.reduce((n, row) => n + row.items.length, 0) < lists.reduce((n, row) => n + row.items.length, 0) / 2);
  }
  const view = await directory();
  assert.equal(view.total, count + 1);
  assert.equal(view.sort, 'you');
  const painter = await (await get('/api/directory', { headers: { ...headers, 'X-Catalog-Query': 'q=painter' } })).json();
  assert.deepEqual(painter.entries.find(entry => entry.discord === 'painter').subjects, ['Art']);
  await save();
  await settle();
  assert.deepEqual(await directory(), view, 'repeated save changed a directory that was already up to date');
  assert.equal(confirmations[1], 'Already in the catalog. Jev matching queued.');
  assert.equal(pairs, scale ? count : 45);
  assert.equal(labels, 1);
  console.log(`workerd passed pages, pictures and Discord saves. ${count + 1} published lists, ${pairs} new pairs.`);
} finally {
  await mf.dispose();
  rmSync(folder, { recursive: true, force: true });
}
