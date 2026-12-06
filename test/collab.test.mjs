// Co-authors on launches, and vouches between members.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { MAX_COAUTHORS } from '../collab.js';

const origin = 'https://catalog.test';
const JB = '1433289711388196874';      // moderator

const student = (id, name, posted) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted });

// Members 42 (One), 44 (Two) and 46 (Three), the moderator JB, and 99 who is signed in without an entry.
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [student('42', 'One', '2026-11-01'), student('44', 'Two', '2026-11-02'), student('46', 'Three', '2026-11-03'), student(JB, 'JB', '2026-11-04')] };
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
      'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin',
      ...(member ? { Cookie: cookie(member) } : {}),
      ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  const launch = async (member = '44', title = 'Ship it') =>
    (await request('/api/me/launches', { member, method: 'POST', body: { title, body: 'It works.', requestId: randomUUID() } })).body.launch;
  const comment = (kind, id, text, member = '42') => request('/api/me/comments', { member, method: 'POST', body: { kind, id, text, requestId: randomUUID() } });
  const inbox = (member = '44') => request('/api/me/notifications', { member });
  const upkeep = async (now = Date.now(), cron = '0 * * * *') => {
    const jobs = [];
    await worker.scheduled({ scheduledTime: now, cron }, env, { waitUntil(promise) { jobs.push(promise); } });
    await Promise.all(jobs);
  };
  const keyOf = (id) => profileKey(id);
  const follow = async (member, target, on = true) => request('/api/me/follows', { member, method: 'POST', body: { key: await keyOf(target), follow: on } });
  const feed = (member = '42', query = {}) => request('/api/home', { member, query });
  const save = (member, kind, id, saved = true) => request('/api/me/bookmarks', { member, method: 'POST', body: { kind, id, saved } });
  const search = (q, member = '42') => request('/api/search', { member, query: { q } });
  const invite = async (member, launchId, target, on = true) => request('/api/me/launches/' + launchId + '/coauthors', { member, method: 'POST', body: { key: await keyOf(target), invite: on } });
  const answer = (member, launchId, accept) => request('/api/me/coauthors', { member, method: 'POST', body: { launchId, accept } });
  const page = async (member, of) => request('/api/profile', { member, query: { key: await keyOf(of) } });
  const vouch = async (member, of, body) => request('/api/me/vouches', { member, method: 'POST', body: { key: await keyOf(of), ...body } });
  return { sqlite, db, request, launch, comment, inbox, upkeep, follow, feed, save, search, keyOf, invite, answer, page, vouch };
}



const names = (launch) => (launch.coauthors || []).map((person) => person.name);
const detail = (f, member, id) => f.request('/api/launch', { member, query: { id: String(id) } });

test('a co-author is named only after accepting, on the launch and on both pages', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44', 'Robot arm');
  const invited = await f.invite('44', posted.id, '42');
  assert.equal(invited.status, 200);
  assert.deepEqual(invited.body.coauthors, []);
  assert.deepEqual(invited.body.invited.map((person) => person.name), ['One']);
  // The invitation goes to the inbox; nobody else sees it yet.
  const notice = (await f.inbox('42')).body.notices.find((item) => item.kind === 'coauthor-invite');
  assert.equal(notice.actor.name, 'Two');
  assert.equal(notice.title, 'Robot arm');
  assert.equal((await detail(f, '46', posted.id)).body.launch.coauthors, undefined);
  assert.equal((await detail(f, '42', posted.id)).body.launch.coauthor, 'invited');
  assert.equal((await detail(f, '46', posted.id)).body.launch.invited, undefined);

  assert.equal((await f.answer('42', posted.id, true)).body.coauthor, 'accepted');
  assert.deepEqual(names((await detail(f, '46', posted.id)).body.launch), ['One']);
  assert.deepEqual(names((await f.request('/api/launches', { member: '46' })).body.launches[0]), ['One']);
  const onTheirPage = (await f.page('46', '42')).body.launches;
  assert.equal(onTheirPage.length, 1);
  assert.equal(onTheirPage[0].coauthored, true);
  assert.equal(onTheirPage[0].author, 'Two');
  assert.deepEqual(names((await f.page('46', '44')).body.launches[0]), ['One']);
  assert.equal((await f.inbox('44')).body.notices.find((item) => item.kind === 'coauthor-answer').actor.name, 'One');

  // Leaving takes them off again.
  assert.equal((await f.answer('42', posted.id, false)).body.coauthor, null);
  assert.equal((await detail(f, '46', posted.id)).body.launch.coauthors, undefined);
  assert.equal((await f.page('46', '42')).body.launches.length, 0);
});

test('only the author invites or removes, up to five, never themselves', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44');
  assert.equal((await f.invite('46', posted.id, '42')).status, 404);
  assert.equal((await f.invite('44', posted.id, '44')).status, 400);
  assert.equal((await f.invite('99', posted.id, '42')).status, 403);
  assert.equal((await f.request('/api/me/launches/' + posted.id + '/coauthors', { member: '44', method: 'POST', body: { key: 'f'.repeat(64), invite: true } })).status, 404);
  assert.equal((await f.answer('46', posted.id, true)).status, 404);
  await f.invite('44', posted.id, '42');
  await f.answer('42', posted.id, true);
  const removed = await f.invite('44', posted.id, '42', false);
  assert.deepEqual(removed.body.coauthors, []);
  for (let i = 0; i < MAX_COAUTHORS; i++) f.sqlite.prepare("INSERT INTO launch_coauthors (launch_id, member_id, status, created) VALUES (?, ?, 'invited', 1)").run(posted.id, 'x' + i);
  assert.equal((await f.invite('44', posted.id, '46')).status, 409);
  // Deleting the launch takes its co-authors with it.
  const revision = (await detail(f, '44', posted.id)).body.launch.revision;
  await f.request('/api/me/launches/' + posted.id, { member: '44', method: 'DELETE', body: { revision } });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM launch_coauthors').get().n, 0);
});

test('vouches: one a pair, on the page, removable by either side', async (t) => {
  const f = await fixture(t);
  const written = await f.vouch('42', '44', { text: 'Ships fast and explains clearly.' });
  assert.equal(written.status, 200);
  await f.vouch('42', '44', { text: 'Ships fast, explains clearly, and listens.' });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM vouches').get().n, 1);
  const seen = await f.page('46', '44');
  assert.equal(seen.body.vouches.length, 1);
  assert.equal(seen.body.vouches[0].text, 'Ships fast, explains clearly, and listens.');
  assert.equal(seen.body.vouches[0].author, 'One');
  assert.equal(seen.body.vouches[0].memberId, undefined);
  assert.equal(seen.body.canVouch, true);
  assert.equal(seen.body.canDismiss, undefined);
  assert.equal((await f.page('42', '44')).body.vouches[0].you, true);
  const own = await f.page('44', '44');
  assert.equal(own.body.canVouch, false);
  assert.equal(own.body.canDismiss, true);
  const notices = (await f.inbox('44')).body.notices.filter((item) => item.kind === 'vouch');
  assert.equal(notices.length, 1);
  assert.match(notices[0].url, /^\/profile#[0-9a-f]{64}$/);

  assert.equal((await f.vouch('44', '44', { text: 'Me!' })).status, 400);
  assert.equal((await f.vouch('46', '44', { text: '' })).status, 400);
  assert.equal((await f.vouch('46', '44', { text: 'x'.repeat(401) })).status, 400);
  assert.equal((await f.vouch('99', '44', { text: 'Hi' })).status, 403);

  // Their owner takes one off; a writer deletes their own.
  await f.vouch('46', '44', { text: 'Great teammate.' });
  const id = (await f.page('44', '44')).body.vouches.find((vouch) => vouch.author === 'Three').id;
  assert.equal((await f.request('/api/me/vouches', { member: '42', method: 'POST', body: { id, dismiss: true } })).status, 404);
  assert.equal((await f.request('/api/me/vouches', { member: '44', method: 'POST', body: { id, dismiss: true } })).status, 200);
  await f.vouch('42', '44', { remove: true });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM vouches').get().n, 0);
});

test('vouches follow the page switch and can be reported and hidden', async (t) => {
  const f = await fixture(t);
  await f.vouch('42', '44', { text: 'Rude words.' });
  const id = (await f.page('46', '44')).body.vouches[0].id;
  assert.equal((await f.request('/api/me/reports', { member: '46', method: 'POST', body: { kind: 'vouch', id, reason: 'harassment' } })).status, 200);
  assert.equal((await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'vouch', id } })).status, 200);
  assert.equal((await f.page('46', '44')).body.vouches.length, 0);
  assert.equal((await f.page('44', '44')).body.vouches.length, 0);
  assert.equal((await f.page('42', '44')).body.vouches[0].hidden, true);
  // "Only you": nobody else sees them, and nobody can add one.
  await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'restore', kind: 'vouch', id } });
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  const closed = await f.page('46', '44');
  assert.deepEqual(closed.body.vouches, []);
  assert.equal(closed.body.canVouch, undefined);
  assert.equal((await f.vouch('46', '44', { text: 'Hi' })).status, 403);
  assert.equal((await f.page('44', '44')).body.vouches.length, 1);
});

test('member search gives a page key only where the page link is already shown', async (t) => {
  const f = await fixture(t);
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: 'Hi', visibility: 'sqs', revision: 0 } });
  await f.request('/api/me/page', { member: '46', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  const found = (await f.search('ai')).body.members;
  assert.equal(found.find((person) => person.name === 'Two').key, await f.keyOf('44'));
  assert.equal(found.find((person) => person.name === 'Three').key, undefined);
});
