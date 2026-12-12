// Exercise the deployed execution model in workerd, including actual SQLite
// Durable Object alarms. All accounts, interactions and outbound services are fictional.
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { ensureCatalog } from '../catalog-storage.js';
import { JEV_URL, dimensions } from '../jev.js';
import { subjectNames } from '../introduction-fields.js';
import { sha256 } from './compact.mjs';

const compiled = await build({
  entryPoints: ['worker.js'], platform: 'neutral', mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker'], bundle: true, write: false, format: 'esm', minify: true, target: 'es2022',
});
const { publicKey, privateKey } = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
const operator = '100000000000000001', author = '100000000000000002', channel = '100000000000000003';
const target = '100000000000000004', guild = '100000000000000005', client = '100000000000000006';
const confirmations = [];
let pairs = 0, labels = 0, redirect = false;
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
  name: 'catalog', modules: true, script: compiled.outputFiles[0].text, compatibilityDate: '2025-09-01',
  durableObjects: { MATCH_REFRESH: { className: 'MatchRefresher', useSQLite: true } },
  d1Databases: ['DB'], kvNamespaces: ['DIRECTORY'],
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
      return Response.json({ user: { id: '1', username: 'fictional' } });
    }
    if (req.url === 'https://discord.com/api/v10/webhooks/' + client + '/fixture/messages/@original') {
      confirmations.push((await req.json()).content);
      return Response.json({});
    }
    assert.equal(req.url, JEV_URL);
    const { questions } = await req.json();
    if (questions.s0) {
      labels++;
      return Response.json({ answers: Object.fromEntries(subjectNames.map((name, i) =>
        ['s' + i, { noul: name === 'Art' ? 1 : 0 }])) });
    }
    pairs++;
    return Response.json({ answers: Object.fromEntries(dimensions.map(n => [n, { score: 2 }])) });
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
  const text = JSON.stringify({ source: { channelUrl: 'https://discord.com/channels/' + guild + '/' + channel },
    students: Array.from({ length: 9 }, (_, i) => ({ id: String(i + 1), name: 'Test', discord: 'fixture' + i,
      intro: 'A fictional introduction.', subjects: ['Art'] })) });
  await kv.put('directory', text, { metadata: { sha256: sha256(text) } });
  redirect = true;
  assert.match((await login()).headers.get('Location'), /denied=failed/);
  redirect = false;
  const auth = await login();
  const headers = { Cookie: cookies(auth), 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin' };
  const directory = async () => (await get('/api/directory', { headers })).json();
  assert.equal((await directory()).total, 9);
  await save();
  assert.deepEqual(confirmations, ['Saved to catalog. Jev matching queued.']);
  const pending = "SELECT value FROM catalog_meta WHERE key='match_pending'";
  async function settle() {
    const deadline = performance.now() + 30000;
    while (await db.prepare(pending).first()) {
      assert.ok(performance.now() < deadline, 'The matching job did not complete.');
      await delay(200);
    }
  }
  await settle();
  assert.equal((await db.prepare('SELECT count(*) AS n FROM member_matches').first()).n, 10);
  const view = await directory();
  assert.equal(view.total, 10);
  assert.equal(view.sort, 'you');
  assert.deepEqual(view.entries.find(entry => entry.discord === 'painter').subjects, ['Art']);
  await save();
  await settle();
  assert.equal(confirmations[1], 'Already in the catalog. Jev matching queued.');
  assert.equal(pairs, 45);
  assert.equal(labels, 1);
  console.log('workerd passed sign-in, Discord saves, work across alarms, and 10 complete matching lists.');
} finally {
  await mf.dispose();
}
