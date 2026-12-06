// One-time login changelog: shown until dismissed for the current version, then gone until next release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { CHANGELOG } from '../changelog.js';

const origin = 'https://catalog.test';
const ONE = '300000000000000001';
const TWO = '300000000000000002';

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [{ id: ONE, name: 'Maya', discord: 'maya', intro: 'Hi.', subjects: ['AI'], posted: '2026-11-01' }] };
  const env = {
    DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_GUILD_ID: 'guild',
    SESSION_SECRET: 's'.repeat(40), DB: db,
    DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: { fetch: async () => new Response('Not found.', { status: 404 }) },
  };
  const cookie = (id) => {
    const payload = Buffer.from(JSON.stringify({ id, name: 'u' + id, sid: randomBytes(24).toString('base64url'), guild: 'guild', role: '', exp: Date.now() + 3600000 })).toString('base64url');
    return 'sqs_session=' + payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  };
  const call = async (path, { member = ONE, method = 'GET', body } = {}) => {
    const headers = { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', Origin: origin, Cookie: cookie(member) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await worker.fetch(new Request(origin + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), env, { waitUntil() {} });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { sqlite, db, env, doc, call };
}

test('changelog is returned on /api/me/nav until dismissed, works for new members without an intro, and reappears on a newer version', async (t) => {
  const f = await fixture(t);

  // Member with an entry and member without an entry (e.g. brand-new Rogue) both see it once.
  const firstOne = await f.call('/api/me/nav', { member: ONE });
  assert.equal(firstOne.status, 200);
  assert.equal(firstOne.body.changelog.version, CHANGELOG.version);
  assert.ok(firstOne.body.changelog.items.length >= 4);

  const firstTwo = await f.call('/api/me/nav', { member: TWO });
  assert.equal(firstTwo.status, 200);
  assert.equal(firstTwo.body.changelog.version, CHANGELOG.version);

  // Unknown version is rejected; GET is 405.
  assert.equal((await f.call('/api/me/changelog', { member: ONE, method: 'GET' })).status, 405);
  assert.equal((await f.call('/api/me/changelog', { member: ONE, method: 'POST', body: { version: 'wrong' } })).status, 400);

  // Dismissing persists for that member only.
  const dismissed = await f.call('/api/me/changelog', { member: ONE, method: 'POST', body: { version: CHANGELOG.version } });
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.body.dismissed, true);
  assert.equal((await f.call('/api/me/nav', { member: ONE })).body.changelog, null);
  assert.equal((await f.call('/api/me/nav', { member: TWO })).body.changelog.version, CHANGELOG.version);

  // An older seen version in D1 causes the current version to show again (simulating next release).
  f.sqlite.prepare('UPDATE changelog_seen SET version = ? WHERE member_id = ?').run('2026-01-01', ONE);
  assert.equal((await f.call('/api/me/nav', { member: ONE })).body.changelog.version, CHANGELOG.version);

  // Erased/omitted members do not see the changelog and get 403 on dismiss (writing no row).
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run(TWO);
  assert.equal((await f.call('/api/me/nav', { member: TWO })).body.changelog, null);
  assert.equal((await f.call('/api/me/changelog', { member: TWO, method: 'POST', body: { version: CHANGELOG.version } })).status, 403);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM changelog_seen WHERE member_id = ?').get(TWO).n, 0);

  // Directory optOut members (by ID or username) also do not see or persist the changelog.
  f.sqlite.prepare('DELETE FROM catalog_omissions').run();
  const THREE = '300000000000000003';
  f.doc.optOut.push(THREE);
  assert.equal((await f.call('/api/me/nav', { member: THREE })).body.changelog, null);
  assert.equal((await f.call('/api/me/changelog', { member: THREE, method: 'POST', body: { version: CHANGELOG.version } })).status, 403);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM changelog_seen WHERE member_id = ?').get(THREE).n, 0);
});
