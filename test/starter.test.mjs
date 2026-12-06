// The starter checklist on Home.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';

const origin = 'https://catalog.test';
const student = (id, name) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted: '2026-11-0' + id.slice(-1) });

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: ['41', '42', '43', '44', '45'].map((id, index) => student(id, 'Member' + index)) };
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
  async function request(path, { member = '42', method = 'GET', body } = {}) {
    const response = await worker.fetch(new Request(origin + path, { method, headers: {
      'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie(member),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  const starter = (member = '42') => request('/api/me/starter', { member });
  const done = async (member = '42') => (await starter(member)).body.starter.steps.filter((step) => step.done).map((step) => step.id);
  return { request, starter, done };
}

test('the starter list ticks steps off from what the member did, and goes once all are done', async (t) => {
  const f = await fixture(t);
  const first = (await f.starter()).body.starter;
  assert.deepEqual(first.steps.map((step) => step.id), ['readme', 'project', 'status', 'shipped', 'asked', 'subjects', 'following']);
  assert.equal(first.done, 0);
  assert.equal(first.total, 7);
  assert.equal(first.steps[0].url, '/profile#' + await profileKey('42'));

  await f.request('/api/me/page', { method: 'POST', body: { readme: '# Hi', visibility: 'sqs', revision: 0 } });
  await f.request('/api/me/projects', { method: 'POST', body: { title: 'Rover', description: '', links: [], requestId: randomUUID() } });
  await f.request('/api/me/status', { method: 'POST', body: { building: 'A rover', lookingFor: '', city: '', openToMeet: false, revision: 0 } });
  assert.deepEqual(await f.done(), ['readme', 'project', 'status']);

  await f.request('/api/me/updates', { method: 'POST', body: { text: 'Wheels turn.', requestId: randomUUID() } });
  await f.request('/api/me/asks', { method: 'POST', body: { kind: 'feedback', title: 'Look at my rover', body: 'Please.', requestId: randomUUID() } });
  await f.request('/api/me/subjects', { method: 'POST', body: { subjects: ['AI'], revision: 0 } });
  for (const id of ['41', '43']) await f.request('/api/me/follows', { method: 'POST', body: { key: await profileKey(id), follow: true } });
  assert.deepEqual(await f.done(), ['readme', 'project', 'status', 'shipped', 'asked', 'subjects']);
  await f.request('/api/me/follows', { method: 'POST', body: { key: await profileKey('44'), follow: true } });
  assert.equal((await f.starter()).body.starter, null);
});

test('a member can hide the starter list and bring it back', async (t) => {
  const f = await fixture(t);
  const hidden = await f.request('/api/me/starter', { method: 'POST', body: { hide: true } });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.body.starter, null);
  assert.equal((await f.starter()).body.starter, null);
  assert.equal((await f.starter('43')).body.starter.done, 0);
  const back = await f.request('/api/me/starter', { method: 'POST', body: { hide: false } });
  assert.equal(back.body.starter.total, 7);
  assert.equal((await f.request('/api/me/starter', { method: 'POST', body: { hide: 'yes' } })).status, 400);
  // Signed in without an entry: nothing to show, and nothing to hide.
  assert.equal((await f.starter('99')).body.starter, null);
  assert.equal((await f.request('/api/me/starter', { member: '99', method: 'POST', body: { hide: true } })).status, 403);
});
