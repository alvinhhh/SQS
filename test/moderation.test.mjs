// Reports, moderators hiding posts, and the organizer view.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { MAX_OPEN_REPORTS } from '../moderation.js';

const origin = 'https://catalog.test';
const JB = '100000000000000002';      // moderator
const ZELDA = '100000000000000004';    // Academy staff

const student = (id, name, posted) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted });

// Members 42 and 44, the moderator JB, Academy staff Zelda, and 99 who is signed in without an entry.
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [student('42', 'One', '2026-11-01'), student('44', 'Two', '2026-11-02'), student(JB, 'JB', '2026-11-03'), student(ZELDA, 'Zelda', '2026-11-04')] };
  const env = {
    CATALOG_ROLES: JSON.stringify({ [JB]: { flair: 'Contributor', group: 'mod' }, [ZELDA]: { flair: 'Guide', group: 'staff' } }),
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
  const reportIt = (body, member = '42') => request('/api/me/reports', { member, method: 'POST', body });
  const act = (body, member = JB) => request('/api/mod/actions', { member, method: 'POST', body });
  return { sqlite, request, launch, reportIt, act };
}

test('a member reports a post once; their own posts and missing posts cannot be reported', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch();
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam', note: 'An ad.' })).status, 200);
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' })).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 1);
  // Someone signed in without an entry can report too.
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'other' }, '99')).status, 200);
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' }, '44')).status, 400);
  assert.equal((await f.reportIt({ kind: 'launch', id: 999, reason: 'spam' })).status, 404);
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'boring' })).status, 400);
  assert.equal((await f.reportIt({ kind: 'nonsense', id: posted.id, reason: 'spam' })).status, 404);
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' }, null)).status, 401);
});

test('a member can have only so many open reports', async (t) => {
  const f = await fixture(t);
  const insert = f.sqlite.prepare("INSERT INTO reports (kind, target_id, reporter_id, reason, created) VALUES ('launch', ?, '42', 'spam', 0)");
  for (let i = 0; i < MAX_OPEN_REPORTS; i++) insert.run(String(1000 + i));
  const posted = await f.launch();
  assert.equal((await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' })).status, 429);
});

test('moderators and Academy staff act and open the organizer view; members do not', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch();
  assert.equal((await f.act({ action: 'hide', kind: 'launch', id: posted.id }, '42')).status, 403);
  assert.equal((await f.request('/api/organizer', { member: '42' })).status, 403);
  const staff = await f.request('/api/organizer', { member: ZELDA });
  assert.equal(staff.status, 200);
  assert.equal(staff.body.moderator, true);
  assert.deepEqual(staff.body.reports, []);
  assert.equal((await f.act({ action: 'hide', kind: 'launch', id: posted.id }, ZELDA)).status, 200);
  const mod = await f.request('/api/organizer', { member: JB });
  assert.equal(mod.body.moderator, true);
  assert.deepEqual(mod.body.reports, []);
  // The directory tells them; nobody else hears about it.
  assert.equal((await f.request('/api/directory', { member: JB })).body.organizer, true);
  assert.equal((await f.request('/api/directory', { member: ZELDA })).body.organizer, true);
  assert.equal((await f.request('/api/directory', { member: '42' })).body.organizer, undefined);
});

test('the queue groups reports by post and never says who sent them', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch();
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam', note: 'An ad.' });
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'harassment' }, '99');
  const { body } = await f.request('/api/organizer', { member: JB });
  assert.equal(body.reports.length, 1);
  const [item] = body.reports;
  assert.deepEqual([item.kind, item.id, item.count, item.author, item.url, item.hidden], ['launch', String(posted.id), 2, 'Two', '/launches#' + posted.id, false]);
  assert.deepEqual(item.reasons, { spam: 1, harassment: 1 });
  assert.deepEqual(item.notes, ['An ad.']);
  assert.doesNotMatch(JSON.stringify(body), /"42"|"99"|reporter/);
  assert.equal((await f.request('/api/directory', { member: JB })).body.openReports, 1);
});

test('a hidden launch is kept from everyone but its author, and comes back as it was', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch();
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' });
  assert.equal((await f.act({ action: 'hide', kind: 'launch', id: posted.id, note: 'Spam' })).status, 200);
  assert.equal((await f.act({ action: 'hide', kind: 'launch', id: posted.id })).status, 409);

  assert.deepEqual((await f.request('/api/launches', { member: '42' })).body.launches, []);
  assert.equal((await f.request('/api/launch', { member: '42', query: { id: posted.id } })).status, 404);
  const own = (await f.request('/api/launches', { member: '44' })).body.launches;
  assert.deepEqual(own.map((l) => [l.id, l.hidden]), [[posted.id, true]]);
  assert.equal((await f.request('/api/sunday', { member: '44' })).body.launches.length, 0);
  // Reports on it are settled, and the queue lists it as hidden.
  const queue = (await f.request('/api/organizer', { member: JB })).body;
  assert.deepEqual(queue.reports, []);
  assert.deepEqual(queue.hidden.map((h) => [h.kind, h.id, h.note]), [['launch', String(posted.id), 'Spam']]);

  assert.equal((await f.act({ action: 'restore', kind: 'launch', id: posted.id })).status, 200);
  const back = (await f.request('/api/launches', { member: '42' })).body.launches;
  assert.deepEqual(back.map((l) => [l.id, l.title, l.hidden]), [[posted.id, 'Ship it', undefined]]);
  const log = (await f.request('/api/organizer', { member: JB })).body.log;
  assert.deepEqual(log.map((e) => [e.action, e.actor, e.note]), [['restore', 'JB', ''], ['hide', 'JB', 'Spam']]);
});

test('dismissing reports leaves the post up and never settles a newer or reopened report', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch();
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'other' });
  const queue = async () => (await f.request('/api/organizer', { member: JB })).body.reports;
  const dismiss = throughReportId => f.act({ action: 'dismiss', kind: 'launch', id: posted.id, throughReportId });
  const [first] = await queue();
  assert.equal((await dismiss()).status, 409);
  assert.equal((await dismiss(Number.MAX_SAFE_INTEGER)).status, 409);
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' }, '99');
  assert.equal((await dismiss(first.throughReportId)).status, 200);
  assert.equal((await dismiss(first.throughReportId)).status, 409);
  const [second] = await queue();
  assert.deepEqual(second.reasons, { spam: 1 });
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'other' });
  assert.equal((await dismiss(second.throughReportId)).status, 200);
  const [reopened] = await queue();
  assert.deepEqual(reopened.reasons, { other: 1 });
  assert.ok(reopened.throughReportId > second.throughReportId);
  assert.equal((await dismiss(first.throughReportId)).status, 409);
  await f.reportIt({ kind: 'launch', id: posted.id, reason: 'spam' }, '99');
  const [both] = await queue();
  assert.equal(both.count, 2);
  assert.equal((await dismiss(both.throughReportId)).status, 200);
  assert.deepEqual(await queue(), []);
  assert.equal((await f.request('/api/launches', { member: '42' })).body.launches.length, 1);
});

test('hidden comments, asks, progress updates and READMEs', async (t) => {
  const f = await fixture(t);
  const posted = await f.launch();
  const thread = { kind: 'launch', id: posted.id };
  const said = (await f.request('/api/me/comments', { member: '42', method: 'POST', body: { ...thread, text: 'Rude', requestId: randomUUID() } })).body.comments[0];
  await f.act({ action: 'hide', kind: 'comment', id: said.id });
  assert.deepEqual((await f.request('/api/comments', { member: '44', query: thread })).body.comments, []);
  assert.equal((await f.request('/api/launches', { member: '44' })).body.launches[0].commentCount, 0);

  const ask = (await f.request('/api/me/asks', { member: '44', method: 'POST', body: { kind: 'feedback', title: 'Look', body: 'Please.', requestId: randomUUID() } })).body.ask;
  await f.act({ action: 'hide', kind: 'ask', id: ask.id });
  assert.deepEqual((await f.request('/api/asks', { member: '42' })).body.asks, []);
  assert.equal((await f.request('/api/asks', { member: '44' })).body.asks[0].hidden, true);

  await f.request('/api/me/updates', { member: '44', method: 'POST', body: { text: 'Week one.', requestId: randomUUID() } });
  const seq = f.sqlite.prepare("SELECT seq FROM profile_updates WHERE member_id = '44'").get().seq;
  await f.act({ action: 'hide', kind: 'update', id: seq });
  const key = await profileKey('44');
  assert.deepEqual((await f.request('/api/profile', { member: '42', query: { key } })).body.updates, []);
  assert.equal((await f.request('/api/profile', { member: '44', query: { key } })).body.updates[0].hidden, true);

  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '# Hello', visibility: 'sqs', revision: 0 } });
  assert.equal((await f.reportIt({ kind: 'page', id: key, reason: 'inappropriate' })).status, 200);
  const queued = (await f.request('/api/organizer', { member: JB })).body.reports.find((r) => r.kind === 'page');
  assert.deepEqual([queued.id, queued.url], [key, '/profile#' + key]);   // the page key, never the Discord ID
  assert.equal((await f.act({ action: 'hide', kind: 'page', id: key })).status, 200);
  assert.deepEqual((await f.request('/api/profile', { member: '42', query: { key } })).body.page.tree, []);
  const mine = (await f.request('/api/profile', { member: '44', query: { key } })).body.page;
  assert.equal(mine.hidden, true);
  assert.ok(mine.tree.length > 0);
});

test('the organizer view counts only what members can see', async (t) => {
  const f = await fixture(t);
  await f.launch('44', 'Public');
  const hidden = await f.launch('42', 'Hidden');
  await f.act({ action: 'hide', kind: 'launch', id: hidden.id });
  // A page set to "only me" keeps its launches out of the totals too.
  await f.request('/api/me/page', { member: JB, method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  await f.launch(JB, 'Private');
  const { stats } = (await f.request('/api/organizer', { member: ZELDA })).body;
  assert.equal(stats.series.launches.reduce((a, b) => a + b, 0), 1);
  assert.deepEqual(stats.topLaunches.map((l) => [l.title, l.author]), [['Public', 'Two']]);
  assert.deepEqual([stats.members.students, stats.members.team], [3, 1]);
  assert.equal(stats.weeks.length, 8);
  assert.doesNotMatch(JSON.stringify(stats), /"42"|"44"|100000000000000002/);
});

test('the report queue redacts newly private posts and report writes respect omission and hiding', async t => {
  const f = await fixture(t);
  const post = await f.launch();
  const report = { kind: 'launch', id: post.id, reason: 'spam' };
  assert.equal((await f.reportIt(report)).status, 200);
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  assert.equal((await f.reportIt(report, '99')).status, 404);
  const queue = (await f.request('/api/organizer', { member: JB })).body.reports;
  assert.equal(queue[0].text, '');
  assert.equal(queue[0].privateExcerpt, true);
  f.sqlite.exec("UPDATE member_pages SET visibility = 'sqs'");
  await f.act({ action: 'hide', kind: 'launch', id: post.id });
  assert.equal((await f.reportIt(report, '99')).status, 404);
  await f.act({ action: 'restore', kind: 'launch', id: post.id });
  f.sqlite.exec("INSERT INTO catalog_omissions VALUES ('44')");
  assert.equal((await f.reportIt(report, '99')).status, 404);
});

test('searching the directory by a staff name returns a match', async t => {
  const f = await fixture(t);
  const result = await f.request('/api/directory', { query: { q: 'Zelda', sort: 'new' } });
  assert.equal(result.status, 200);
  assert.equal(result.body.matched, 1);
  assert.equal(result.body.entries[0].name, 'Zelda');
  assert.deepEqual(result.body.team, []);
});
