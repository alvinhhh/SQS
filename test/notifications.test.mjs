// The in-site inbox and the scheduled upkeep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { DIGEST_CRON } from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { mentionedIn, notify } from '../notifications.js';

const origin = 'https://catalog.test';
const JB = '1433289711388196874';      // moderator
const DAY = 24 * 60 * 60 * 1000;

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
  return { sqlite, db, request, launch, comment, inbox, upkeep };
}

test('a comment tells the post author, folds while unread, and names the commenter', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44', 'Robot arm');
  assert.equal((await f.comment('launch', posted.id, 'Nice!')).status, 200);
  assert.equal((await f.comment('launch', posted.id, 'Again!', '46')).status, 200);
  // The author's own comment does not notify them.
  assert.equal((await f.comment('launch', posted.id, 'Thanks', '44')).status, 200);

  const view = await f.inbox();
  assert.equal(view.status, 200);
  assert.equal(view.body.canUse, true);
  assert.equal(view.body.unread, 1);
  assert.equal(view.body.notices.length, 1);
  const [notice] = view.body.notices;
  assert.equal(notice.kind, 'comment');
  assert.equal(notice.count, 2);
  assert.equal(notice.title, 'Robot arm');
  assert.equal(notice.url, '/launches#' + posted.id + '-comments');
  assert.equal(notice.actor.name, 'Three');
  assert.equal((await f.request('/api/me/notifications', { member: '44', query: { only: 'count' } })).body.unread, 1);

  // Once read, the next comment starts a new notification.
  const marked = await f.request('/api/me/notifications', { member: '44', method: 'POST', body: { read: notice.id } });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.unread, 0);
  await f.comment('launch', posted.id, 'One more', '42');
  const after = await f.inbox();
  assert.equal(after.body.notices.length, 2);
  assert.equal(after.body.notices[0].read, false);
  assert.equal(after.body.notices[1].read, true);
});

test('@mentions reach listed members by Discord username, at most five', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44');
  await f.comment('launch', posted.id, 'Hey @three, look. And @nobody. email@three is not a mention.');
  const three = await f.inbox('46');
  assert.equal(three.body.notices.length, 1);
  assert.equal(three.body.notices[0].kind, 'mention');
  assert.equal(three.body.notices[0].actor.name, 'One');
  const members = new Map(Array.from({ length: 8 }, (_, i) => ['m' + i, { discord: 'user' + i }]));
  assert.equal(mentionedIn('@user0 @user1 @user2 @user3 @user4 @user5 @user6', members).length, 5);
  assert.deepEqual(mentionedIn('mail@user0', members), []);
});

test('upvotes never say who gave them', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44');
  for (const member of ['42', '46']) {
    assert.equal((await f.request('/api/me/launches/' + posted.id + '/vote', { member, method: 'POST', body: { up: true } })).status, 200);
  }
  // Taking a vote back and giving it again does not add another.
  await f.request('/api/me/launches/' + posted.id + '/vote', { member: '42', method: 'POST', body: { up: false } });
  const view = await f.inbox();
  const [notice] = view.body.notices;
  assert.equal(notice.kind, 'upvote');
  assert.equal(notice.count, 2);
  assert.equal(notice.actor, undefined);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'upvote' AND actor_id IS NOT NULL").get().n, 0);
});

test('a moderator hiding a post tells its author, without naming the moderator', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44');
  assert.equal((await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'launch', id: posted.id } })).status, 200);
  const view = await f.inbox();
  const [notice] = view.body.notices;
  assert.equal(notice.kind, 'hidden');
  assert.equal(notice.actor, undefined);
  // The author still sees their own title.
  assert.equal(notice.title, 'Ship it');
});

test('titles are not shown for posts the reader can no longer see', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44', 'Secret plans');
  await notify(f.db, { memberId: '42', kind: 'mention', actorId: '44', targetKind: 'launch', targetId: posted.id, meta: { launchId: posted.id } });
  assert.equal((await f.inbox('42')).body.notices[0].title, 'Secret plans');
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  assert.equal((await f.inbox('42')).body.notices[0].title, undefined);
});

test('members without an entry have no inbox, and nobody else reads yours', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44');
  await f.comment('launch', posted.id, 'Hi');
  const none = await f.inbox('99');
  assert.equal(none.body.canUse, false);
  assert.deepEqual(none.body.notices, []);
  assert.equal((await f.request('/api/me/notifications', { member: '99', method: 'POST', body: { read: 'all' } })).status, 403);
  assert.equal((await f.inbox('42')).body.notices.length, 0);
  // Another member's notification ids do not mark anything of theirs.
  await f.request('/api/me/notifications', { member: '42', method: 'POST', body: { read: 'all' } });
  assert.equal((await f.inbox('44')).body.unread, 1);
  assert.equal((await f.request('/api/me/notifications', { member: null })).status, 401);
});

test('omitted members get nothing', async (t) => {
  const f = await fixture(t);
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run('46');
  assert.equal(await notify(f.db, { memberId: '46', kind: 'comment', actorId: '42', targetKind: 'launch', targetId: 1 }), false);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 0);
});

test('intro requests and their answers reach the other side', async (t) => {
  const f = await fixture(t);
  const contact = (await f.request('/api/me/network/contacts', { member: '44', method: 'POST', body: { name: 'Grace Hopper', handle: '@grace', category: 'founder', warmth: 'warm', requestId: randomUUID() } })).body.contact;
  const sent = await f.request('/api/me/network/requests', { member: '42', method: 'POST', body: { contactId: contact.id, blurb: 'Please.', requestId: randomUUID() } });
  assert.equal(sent.status, 200);
  const asked = (await f.inbox('44')).body.notices[0];
  assert.equal(asked.kind, 'intro-request');
  assert.equal(asked.url, '/network#requests');
  assert.match(asked.title, /^Grace Hopper/);
  assert.equal(asked.actor.name, 'One');
  assert.equal((await f.request('/api/me/network/requests/' + sent.body.request.id, { member: '44', method: 'PATCH', body: { status: 'accepted', revision: 1 } })).status, 200);
  const answer = (await f.inbox('42')).body.notices[0];
  assert.equal(answer.kind, 'intro-answer');
  assert.equal(answer.meta.status, 'accepted');
});

test('the weekly ship log can be turned off', async (t) => {
  const f = await fixture(t);
  await f.launch('44');
  const off = await f.request('/api/me/notifications', { member: '46', method: 'POST', body: { digest: false } });
  assert.equal(off.body.digest, false);
  await f.upkeep(Date.now(), DIGEST_CRON);
  const digest = (await f.inbox('42')).body.notices.find((item) => item.kind === 'digest');
  assert.ok(digest);
  assert.equal(digest.meta.launches, 1);
  assert.match(digest.url, /^\/sunday#\d{4}-\d{2}-\d{2}$/);
  assert.equal((await f.inbox('46')).body.notices.length, 0);
  // Once a week only.
  await f.upkeep(Date.now(), DIGEST_CRON);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = '42' AND kind = 'digest'").get().n, 1);
  // The hourly run never sends it.
  f.sqlite.prepare("DELETE FROM notifications WHERE kind = 'digest'").run();
  await f.upkeep();
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'digest'").get().n, 0);
});

test('hourly upkeep: reminders once, old notifications pruned, stale radar cleared', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  const ask = (await f.request('/api/me/asks', { member: '44', method: 'POST', body: { kind: 'feedback', title: 'Look', body: 'Please.', requestId: randomUUID() } })).body.ask;
  f.sqlite.prepare('UPDATE member_asks SET expires = ? WHERE id = ?').run(now + DAY, ask.id);
  const add = f.sqlite.prepare("INSERT INTO notifications (member_id, kind, target_kind, target_id, read, created) VALUES ('42', 'upvote', 'launch', ?, ?, ?)");
  add.run('1', 1, now - 100 * DAY);   // read, old: goes
  add.run('2', 0, now - 100 * DAY);   // unread, not yet 180 days: stays
  add.run('3', 0, now - 200 * DAY);   // unread, very old: goes
  f.sqlite.prepare("INSERT INTO member_status (member_id, building, looking_for, city, city_key, open_to_meet, updated) VALUES ('42', 'Old', 'Stuff', 'SF', 'san francisco', 1, ?), ('46', 'New', '', '', '', 0, ?)")
    .run(now - 40 * DAY, now - DAY);
  const day = (offset) => new Date(now + offset * DAY).toISOString().slice(0, 10);
  f.sqlite.prepare("INSERT INTO member_trips (member_id, request_id, city, city_key, start_day, end_day) VALUES ('42', 'a', 'NYC', 'new york', ?, ?), ('42', 'b', 'NYC', 'new york', ?, ?)")
    .run(day(-50), day(-40), day(-5), day(-2));

  await f.upkeep(now);
  await f.upkeep(now + 60 * 60 * 1000);
  const reminders = f.sqlite.prepare("SELECT member_id FROM notifications WHERE kind = 'ask-expiring'").all();
  assert.deepEqual(reminders.map((row) => row.member_id), ['44']);
  assert.deepEqual(f.sqlite.prepare("SELECT target_id FROM notifications WHERE member_id = '42' ORDER BY target_id").all().map((row) => row.target_id), ['2']);
  const status = f.sqlite.prepare("SELECT building, looking_for, city FROM member_status WHERE member_id = '42'").get();
  assert.deepEqual({ ...status }, { building: '', looking_for: '', city: 'SF' });
  assert.equal(f.sqlite.prepare("SELECT building FROM member_status WHERE member_id = '46'").get().building, 'New');
  assert.deepEqual(f.sqlite.prepare('SELECT request_id FROM member_trips').all().map((row) => row.request_id), ['b']);
  const notice = (await f.inbox('44')).body.notices[0];
  assert.equal(notice.kind, 'ask-expiring');
  assert.equal(notice.url, '/asks');
  assert.equal(notice.title, 'Look');
});

test('the shared navigation gets the unread count, the member page and the organizer link', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch('44');
  await f.comment('launch', posted.id, 'Hi');
  const member = await f.request('/api/me/nav', { member: '44' });
  assert.equal(member.status, 200);
  assert.equal(member.body.canUse, true);
  assert.equal(member.body.unread, 1);
  assert.match(member.body.myPage, /^\/profile#[0-9a-f]{64}$/);
  assert.equal(member.body.organizer, undefined);
  const mod = await f.request('/api/me/nav', { member: JB });
  assert.equal(mod.body.organizer, true);
  assert.equal(mod.body.openReports, 0);
  const none = await f.request('/api/me/nav', { member: '99' });
  assert.deepEqual(none.body, { canUse: false, unread: 0, myPage: null });
  assert.equal((await f.request('/api/me/nav', { member: null })).status, 401);
});
