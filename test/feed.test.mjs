// The home feed, follows, saved posts and the one search box.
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

const origin = 'https://catalog.test';
const JB = '100000000000000002';      // moderator

const student = (id, name, posted) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted });

// Members 42 (One), 44 (Two) and 46 (Three), the moderator JB, and 99 who is signed in without an entry.
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [student('42', 'One', '2026-11-01'), student('44', 'Two', '2026-11-02'), student('46', 'Three', '2026-11-03'), student(JB, 'JB', '2026-11-04')] };
  const env = {
    CATALOG_ROLES: JSON.stringify({ [JB]: { flair: 'Contributor', group: 'mod' } }),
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
  return { sqlite, db, request, launch, comment, upkeep, follow, feed, save, search, keyOf };
}


const kinds = (view) => view.body.items.map((item) => item.type + ':' + (item.title || item.text));

test('the feed shows launches, launch updates, progress updates and open asks, by the same rules as their pages', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44', 'Robot arm');
  await f.request('/api/me/launches/' + posted.id + '/updates', { member: '44', method: 'POST', body: { text: 'Now with a gripper.', requestId: randomUUID() } });
  await f.request('/api/me/updates', { member: '46', method: 'POST', body: { text: 'Week one done.', requestId: randomUUID() } });
  const ask = (await f.request('/api/me/asks', { member: '42', method: 'POST', body: { kind: 'feedback', title: 'Look at my demo', body: 'Please.', requestId: randomUUID() } })).body.ask;
  const view = await f.feed('46');
  assert.equal(view.status, 200);
  assert.equal(view.body.canFollow, true);
  assert.deepEqual(kinds(view).sort(), ['ask:Look at my demo', 'launch-update:Robot arm', 'launch:Robot arm', 'update:Week one done.']);
  const launch = view.body.items.find((item) => item.type === 'launch');
  assert.equal(launch.author, 'Two');
  assert.equal(launch.url, '/launches#' + posted.id);
  assert.equal(view.body.items.find((item) => item.type === 'launch-update').url, '/launches#' + posted.id);
  assert.equal(view.body.items.find((item) => item.type === 'ask').url, '/asks');
  assert.equal(view.body.items.find((item) => item.type === 'update').you, true);
  assert.equal(launch.memberId, undefined);

  // A resolved ask leaves; a page set to "Only you" keeps its posts from everyone else; so does a hide.
  f.sqlite.prepare("UPDATE member_asks SET resolved = 1 WHERE id = ?").run(ask.id);
  await f.request('/api/me/page', { member: '46', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'launch-update', id: view.body.items.find((item) => item.type === 'launch-update').id } });
  assert.deepEqual(kinds(await f.feed('42')), ['launch:Robot arm']);
  // Their own posts still show to the member whose page is private.
  assert.ok(kinds(await f.feed('46')).includes('update:Week one done.'));
});

test('the feed comes a page at a time', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < FEED_PAGE + 3; i++) await f.launch('44', 'Launch ' + i);
  const first = await f.feed('42');
  assert.equal(first.body.items.length, FEED_PAGE);
  assert.equal(first.body.next, FEED_PAGE);
  const second = await f.feed('42', { next: String(first.body.next) });
  assert.equal(second.body.items.length, 3);
  assert.equal(second.body.next, null);
  assert.equal((await f.feed('42', { next: 'x' })).status, 400);
  assert.equal((await f.feed('42', { scope: 'everything' })).status, 400);
});

test('following: by page key, never yourself, told once, and private to the follower', async (t) => {
  const f = await fixture(t);
  await f.launch('44', 'From Two');
  await f.launch('46', 'From Three');
  assert.equal((await f.feed('42', { scope: 'following' })).body.items.length, 0);
  const followed = await f.follow('42', '44');
  assert.equal(followed.status, 200);
  assert.equal(followed.body.following, true);
  await f.follow('42', '44');
  assert.deepEqual(kinds(await f.feed('42', { scope: 'following' })), ['launch:From Two']);

  // The page shows the follower whether they follow; its owner sees only a count.
  const page = await f.request('/api/profile', { member: '42', query: { key: await f.keyOf('44') } });
  assert.equal(page.body.following, true);
  assert.equal(page.body.followers, undefined);
  const own = await f.request('/api/profile', { member: '44', query: { key: await f.keyOf('44') } });
  assert.equal(own.body.followers, 1);
  assert.equal(own.body.following, undefined);

  assert.equal((await f.follow('42', '42')).status, 400);
  assert.equal((await f.request('/api/me/follows', { member: '42', method: 'POST', body: { key: 'f'.repeat(64), follow: true } })).status, 404);
  assert.equal((await f.follow('99', '44')).status, 403);
  assert.equal((await f.request('/api/me/follows', { member: '42', method: 'POST', body: { key: await f.keyOf('44'), follow: 'yes' } })).status, 400);

  const unfollowed = await f.follow('42', '44', false);
  assert.equal(unfollowed.body.following, false);
  assert.equal((await f.feed('42', { scope: 'following' })).body.items.length, 0);
});

test('saved posts: only the member who saved them sees them', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44', 'Keep this');
  await f.launch('44', 'Not this');
  assert.equal((await f.save('42', 'launch', posted.id)).body.saved, true);
  await f.save('42', 'launch', posted.id);
  const saved = await f.feed('42', { scope: 'saved' });
  assert.deepEqual(kinds(saved), ['launch:Keep this']);
  assert.equal(saved.body.items[0].saved, true);
  assert.equal((await f.feed('42')).body.items.find((item) => item.title === 'Keep this').saved, true);
  assert.equal((await f.feed('46', { scope: 'saved' })).body.items.length, 0);
  assert.equal((await f.feed('46')).body.items.find((item) => item.title === 'Keep this').saved, undefined);
  assert.equal((await f.save('42', 'comment', 1)).status, 400);
  assert.equal((await f.save('42', 'launch', -1)).status, 400);
  assert.equal((await f.save('99', 'launch', posted.id)).status, 403);
  // A saved post that becomes hidden drops out of the list.
  await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'launch', id: posted.id } });
  assert.equal((await f.feed('42', { scope: 'saved' })).body.items.length, 0);
  await f.save('42', 'launch', posted.id, false);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM bookmarks').get().n, 0);
});

test('search finds members, launches, asks, updates and projects that the reader may see', async (t) => {
  const f = await fixture(t);
  await f.launch('44', 'Rocket telemetry');
  await f.request('/api/me/asks', { member: '46', method: 'POST', body: { kind: 'feedback', title: 'Rocket nozzle feedback', body: 'Please.', requestId: randomUUID() } });
  await f.request('/api/me/updates', { member: '42', method: 'POST', body: { text: 'Printed a rocket fin.', requestId: randomUUID() } });
  await f.request('/api/me/projects', { member: '44', method: 'POST', body: { title: 'Rocketry club', description: 'Weekends.', links: [], requestId: randomUUID() } });
  const found = await f.search('rocket');
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.launches.map((item) => item.title), ['Rocket telemetry']);
  assert.deepEqual(found.body.asks.map((item) => item.title), ['Rocket nozzle feedback']);
  assert.deepEqual(found.body.updates.map((item) => item.text), ['Printed a rocket fin.']);
  assert.deepEqual(found.body.projects.map((item) => item.title), ['Rocketry club']);
  assert.deepEqual((await f.search('three')).body.members.map((item) => item.name), ['Three']);
  assert.deepEqual((await f.search('ai')).body.members.length, 4);
  // % and _ mean themselves, and a search needs two letters.
  assert.equal((await f.search('%%')).body.launches.length, 0);
  assert.equal((await f.search('r')).status, 400);
  // "Only you" keeps a member's posts out of other members' searches.
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  const after = await f.search('rocket');
  assert.equal(after.body.launches.length, 0);
  assert.equal(after.body.projects.length, 0);
  assert.equal((await f.search('rocket', '44')).body.launches.length, 1);
  assert.equal((await f.request('/api/search', { member: null, query: { q: 'rocket' } })).status, 401);
});

test('members can read their own following list, private follower count, and bookmarked feed', async t => {
  const f = await fixture(t);
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: 'Shared', visibility: 'sqs', revision: 0 } });
  await f.follow('42', '44');
  await f.follow('46', '42');
  const launch = await f.launch('44', 'Saved');
  await f.save('42', 'launch', launch.id);
  const graph = (await f.request('/api/me/follows')).body;
  assert.deepEqual(graph.following.map(row => row.key), [await f.keyOf('44')]);
  // Follower identities stay private — only the count of listed followers is returned.
  assert.equal(graph.followers, 1);
  assert.deepEqual((await f.request('/api/me/bookmarks')).body.items.map(row => row.title), ['Saved']);
  f.sqlite.exec("INSERT INTO catalog_omissions VALUES ('46')");
  assert.equal((await f.request('/api/me/follows')).body.followers, 0);
});

test('long 80-character search queries work without hitting D1 LIKE byte limits', async (t) => {
  const f = await fixture(t);
  const longPhrase = 'a'.repeat(55) + ' telemetry';
  await f.launch('44', longPhrase);
  const globalFound = await f.search(longPhrase);
  assert.equal(globalFound.status, 200);
  assert.deepEqual(globalFound.body.launches.map((l) => l.title), [longPhrase]);
  const launchFound = await f.request('/api/launches', { query: { q: longPhrase } });
  assert.equal(launchFound.status, 200);
  assert.deepEqual(launchFound.body.launches.map((l) => l.title), [longPhrase]);
});
