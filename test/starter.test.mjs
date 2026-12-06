// The starter checklist on Home: worked out from what a member did, hidden on request, and folded
// into the first page of the feed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { FEED_PAGE } from '../feed.js';
import { STEPS, hideStarter, starterFor } from '../starter.js';

const origin = 'https://catalog.test';
const student = (id, name) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted: '2026-11-0' + id.slice(-1) });

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: ['41', '42', '43', '44', '45'].map((id) => student(id, 'M' + id)) };
  const env = {
    DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_GUILD_ID: 'guild', SESSION_SECRET: 's'.repeat(40), DB: db,
    DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: { fetch: async (input) => {
      const file = new URL('../public' + new URL(input).pathname, import.meta.url);
      return existsSync(file) ? new Response(readFileSync(file)) : new Response('Not found.', { status: 404 });
    } },
  };
  const cookie = (id) => {
    const payload = Buffer.from(JSON.stringify({ id, name: 'user' + id, sid: randomBytes(24).toString('base64url'), guild: 'guild', role: '', exp: Date.now() + 3600000 })).toString('base64url');
    return 'sqs_session=' + payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  };
  async function request(path, { member = '42', method = 'GET', body, query } = {}) {
    const response = await worker.fetch(new Request(origin + path, { method, headers: {
      'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie(member),
      ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  return { sqlite, db, request };
}

const doneIds = (starter) => starter.steps.filter((step) => step.done).map((step) => step.id);

test('the steps are worked out from what the member did, and the list goes once all are done', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/me/starter');
  assert.equal(first.status, 200);
  const { starter } = first.body;
  assert.equal(starter.total, STEPS.length);
  assert.equal(starter.done, 0);
  const pageUrl = '/profile#' + await profileKey('42');
  const url = Object.fromEntries(starter.steps.map((step) => [step.id, step.url]));
  assert.deepEqual(url, { readme: pageUrl, project: pageUrl, status: '/local#me', shipped: '/launches#new', asked: '/asks#new', subjects: '/', following: '/' });

  await f.request('/api/me/page', { method: 'POST', body: { readme: 'Hello there.', visibility: 'sqs', revision: 0 } });
  await f.request('/api/me/projects', { method: 'POST', body: { title: 'Robot', description: 'Arm.', links: [], requestId: randomUUID() } });
  await f.request('/api/me/status', { method: 'POST', body: { building: 'A robot arm', lookingFor: '', city: '', openToMeet: false, revision: 0 } });
  assert.deepEqual(doneIds((await f.request('/api/me/starter')).body.starter), ['readme', 'project', 'status']);

  await f.request('/api/me/updates', { method: 'POST', body: { text: 'Week one.', requestId: randomUUID() } });
  await f.request('/api/me/asks', { method: 'POST', body: { kind: 'feedback', title: 'Look', body: 'Please.', requestId: randomUUID() } });
  await f.request('/api/me/subjects', { method: 'POST', body: { subjects: ['AI'], revision: 0 } });
  // Two follows are not three.
  for (const id of ['41', '43']) await f.request('/api/me/follows', { method: 'POST', body: { key: await profileKey(id), follow: true } });
  const almost = (await f.request('/api/me/starter')).body.starter;
  assert.equal(almost.done, STEPS.length - 1);
  assert.deepEqual(almost.steps.filter((step) => !step.done).map((step) => step.id), ['following']);
  await f.request('/api/me/follows', { method: 'POST', body: { key: await profileKey('44'), follow: true } });
  assert.equal((await f.request('/api/me/starter')).body.starter, null);
});

test('hiding the list and showing it again; members without an entry get none', async (t) => {
  const f = await fixture(t);
  const hidden = await f.request('/api/me/starter', { method: 'POST', body: { hide: true } });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.body.starter, null);
  assert.equal((await f.request('/api/me/starter')).body.starter, null);
  assert.equal((await f.request('/api/home')).body.starter, null);
  const shown = await f.request('/api/me/starter', { method: 'POST', body: { hide: false } });
  assert.equal(shown.body.starter.total, STEPS.length);
  assert.equal((await f.request('/api/me/starter', { method: 'POST', body: { hide: 'yes' } })).status, 400);

  assert.equal((await f.request('/api/me/starter', { member: '99' })).body.starter, null);
  assert.equal((await f.request('/api/me/starter', { member: '99', method: 'POST', body: { hide: true } })).status, 403);
});

test('a member being erased cannot write a hidden-starter row', async (t) => {
  const f = await fixture(t);
  f.sqlite.prepare("INSERT INTO catalog_omissions (member_id) VALUES ('42')").run();
  await hideStarter(f.db, '42', true);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM starter_hidden').get().n, 0);
  // Without the omission it is written, once.
  await hideStarter(f.db, '43', true);
  await hideStarter(f.db, '43', true);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM starter_hidden').get().n, 1);
  assert.equal(await starterFor(f.db, '43', '/profile#x'), null);
});

test('the checklist comes with the first page of everyone’s posts in the feed, and nowhere else', async (t) => {
  const f = await fixture(t);
  for (const path of ['/api/feed', '/api/home']) {
    const view = await f.request(path);
    assert.equal(view.status, 200);
    assert.equal(view.body.starter.total, STEPS.length);
    assert.equal(view.body.starter.steps.find((step) => step.id === 'status').url, '/local#me');
  }
  assert.equal((await f.request('/api/feed', { query: { scope: 'following' } })).body.starter, null);
  assert.equal((await f.request('/api/me/bookmarks')).body.starter, null);
  for (let i = 0; i < FEED_PAGE + 1; i++) {
    await f.request('/api/me/launches', { member: '44', method: 'POST', body: { title: 'L' + i, body: 'It works.', requestId: randomUUID() } });
  }
  const first = await f.request('/api/feed');
  assert.ok(first.body.next);
  assert.ok(first.body.starter);
  assert.equal((await f.request('/api/feed', { query: { next: String(first.body.next) } })).body.starter, null);
  // No entry, no checklist.
  assert.equal((await f.request('/api/feed', { member: '99' })).body.starter, null);
});
