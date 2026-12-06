// Playbooks (how-to guides) and bounties (small tasks with a promised reward).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { MAX_OPEN_BOUNTIES } from '../bounties.js';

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
  const inbox = (member) => request('/api/me/notifications', { member });
  const write = (member, extra = {}) => request('/api/me/playbooks', { member, method: 'POST',
    body: { title: 'How I shipped', summary: 'Short version.', body: '## Steps\n\n1. Build\n2. Ship', subjects: ['AI'], requestId: randomUUID(), ...extra } });
  const list = (member, query = {}) => request('/api/playbooks', { member, query });
  const read = (member, id) => request('/api/playbook', { member, query: { id: String(id) } });
  const mark = (member, id, up = true) => request('/api/me/playbooks/' + id + '/helpful', { member, method: 'POST', body: { up } });
  const post = (member, extra = {}) => request('/api/me/bounties', { member, method: 'POST',
    body: { title: 'Review my copy', body: 'Read the hero section.', reward: '$40', requestId: randomUUID(), ...extra } });
  const board = (member, query = {}) => request('/api/bounties', { member, query });
  const offer = (member, id, on = true, note = '') => request('/api/me/bounties/' + id + '/offer', { member, method: 'POST', body: { offer: on, note } });
  const change = (member, id, body) => request('/api/me/bounties/' + id, { member, method: 'PATCH', body });
  const keyOf = (id) => profileKey(id);
  return { sqlite, db, request, inbox, write, list, read, mark, post, board, offer, change, keyOf };
}

const kinds = (notices) => notices.map((item) => item.kind);

test('playbooks: write, list, read in full, edit and delete', async (t) => {
  const f = await fixture(t);
  const made = await f.write('42', { subjects: ['AI', 'Startups'] });
  assert.equal(made.status, 200);
  const { id, revision } = made.body.playbook;
  assert.equal(made.body.playbook.you, true);
  assert.deepEqual(made.body.playbook.subjects, ['AI', 'Startups']);
  const listed = (await f.list('44')).body;
  assert.equal(listed.playbooks.length, 1);
  assert.equal(listed.playbooks[0].author, 'One');
  assert.equal(listed.playbooks[0].memberId, undefined);
  assert.equal(listed.playbooks[0].body, undefined);
  assert.equal(listed.canWrite, true);
  const full = (await f.read('44', id)).body;
  assert.equal(full.playbook.tree[0].t, 'h2');
  assert.equal(full.playbook.body, undefined);
  assert.equal(full.canMark, true);
  assert.equal((await f.read('42', id)).body.canMark, false);
  // Problems come back as messages.
  assert.equal((await f.write('42', { title: '' })).status, 400);
  assert.equal((await f.write('42', { subjects: ['AI', 'Startups', 'Music', 'Art'] })).status, 400);
  assert.equal((await f.write('42', { subjects: ['Not a subject'] })).status, 400);
  assert.equal((await f.write('99')).status, 403);
  // Only the author changes it, and only from the latest revision.
  assert.equal((await f.request('/api/me/playbooks/' + id, { member: '44', method: 'PATCH', body: { title: 'Mine now', body: 'x', subjects: [], revision } })).status, 409);
  const edited = await f.request('/api/me/playbooks/' + id, { member: '42', method: 'PATCH', body: { title: 'How I shipped, again', summary: '', body: 'Plain.', subjects: [], revision } });
  assert.equal(edited.body.playbook.title, 'How I shipped, again');
  assert.equal((await f.request('/api/me/playbooks/' + id, { member: '42', method: 'DELETE', body: { revision } })).status, 409);
  assert.equal((await f.request('/api/me/playbooks/' + id, { member: '42', method: 'DELETE', body: { revision: revision + 1 } })).status, 200);
  assert.equal((await f.read('44', id)).status, 404);
});

test('playbooks: search, subject filter, most helpful first, and helpful marks', async (t) => {
  const f = await fixture(t);
  const robots = (await f.write('42', { title: 'Robot arms on a budget', subjects: ['Robotics'] })).body.playbook;
  const essays = (await f.write('44', { title: 'Application essays', body: 'Cut every sentence that could be anyone else\'s.', subjects: ['Writing'] })).body.playbook;
  assert.deepEqual((await f.list('46', { q: 'anyone else' })).body.playbooks.map((item) => item.id), [essays.id]);
  assert.deepEqual((await f.list('46', { subject: 'Robotics' })).body.playbooks.map((item) => item.id), [robots.id]);
  assert.equal((await f.list('46', { subject: 'Nope' })).status, 400);
  assert.deepEqual((await f.list('46')).body.playbooks.map((item) => item.id), [essays.id, robots.id]);

  const marked = await f.mark('44', robots.id);
  assert.deepEqual(marked.body, { helpful: 1, marked: true });
  await f.mark('44', robots.id);
  await f.mark('46', robots.id);
  assert.equal((await f.mark('42', robots.id)).status, 400);
  assert.deepEqual((await f.list('46', { sort: 'top' })).body.playbooks.map((item) => item.id), [robots.id, essays.id]);
  const seen = (await f.list('44', { sort: 'top' })).body.playbooks[0];
  assert.equal(seen.helpful, 2);
  assert.equal(seen.marked, true);
  // The author hears about it once per playbook; who marked it is never shown.
  const notice = (await f.inbox('42')).body.notices.find((item) => item.kind === 'upvote');
  assert.match(notice.url, /^\/playbooks#\d+$/);
  assert.deepEqual((await f.mark('44', robots.id, false)).body, { helpful: 1, marked: false });
});

test('playbooks follow the page switch and can be reported and hidden', async (t) => {
  const f = await fixture(t);
  const { id } = (await f.write('44')).body.playbook;
  assert.equal((await f.request('/api/me/reports', { member: '46', method: 'POST', body: { kind: 'playbook', id, reason: 'spam' } })).status, 200);
  assert.equal((await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'playbook', id } })).status, 200);
  assert.equal((await f.list('46')).body.playbooks.length, 0);
  assert.equal((await f.read('46', id)).status, 404);
  assert.equal((await f.list('44')).body.playbooks[0].hidden, true);
  await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'restore', kind: 'playbook', id } });
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  assert.equal((await f.list('46')).body.playbooks.length, 0);
  assert.equal((await f.mark('46', id)).status, 404);
  assert.equal((await f.list('44')).body.playbooks.length, 1);
});

test('bounties: offers are private to the poster, who gives it to one member and marks it done', async (t) => {
  const f = await fixture(t);
  const made = await f.post('42', { due: '2026-12-31' });
  assert.equal(made.status, 200);
  let bounty = made.body.bounty;
  assert.equal(bounty.status, 'open');
  assert.equal(bounty.due, '2026-12-31');
  assert.equal((await f.post('42', { reward: '' })).status, 400);
  assert.equal((await f.post('42', { due: 'soon' })).status, 400);

  assert.equal((await f.offer('42', bounty.id)).status, 400);
  assert.equal((await f.offer('44', bounty.id, true, 'I can do it Friday.')).status, 200);
  assert.equal((await f.offer('46', bounty.id)).status, 200);
  assert.deepEqual(kinds((await f.inbox('42')).body.notices).filter((kind) => kind === 'bounty-offer').length > 0, true);
  // Others see a count; each member sees their own offer; only the poster sees who.
  const asThree = (await f.board('46')).body.bounties[0];
  assert.equal(asThree.offers, 2);
  assert.deepEqual(asThree.offered, { note: '' });
  assert.equal(asThree.offerList, undefined);
  const asTwo = (await f.board('44')).body.bounties[0];
  assert.deepEqual(asTwo.offered, { note: 'I can do it Friday.' });
  const asPoster = (await f.board('42')).body.bounties[0];
  assert.deepEqual(asPoster.offerList.map((item) => [item.author, item.note]), [['Two', 'I can do it Friday.'], ['Three', '']]);
  assert.equal(asPoster.offerList[0].key, await f.keyOf('44'));
  assert.equal(asPoster.offerList[0].memberId, undefined);

  // Only someone who offered can be given it.
  assert.equal((await f.change('42', bounty.id, { assign: await f.keyOf(JB), revision: asPoster.revision })).status, 400);
  assert.equal((await f.change('44', bounty.id, { assign: await f.keyOf('44'), revision: asPoster.revision })).status, 404);
  const taken = await f.change('42', bounty.id, { assign: await f.keyOf('44'), revision: asPoster.revision });
  assert.equal(taken.body.bounty.status, 'taken');
  assert.equal(taken.body.bounty.taker.author, 'Two');
  assert.equal((await f.board('46')).body.bounties[0].taker.author, 'Two');
  assert.ok(kinds((await f.inbox('44')).body.notices).includes('bounty-taken'));
  assert.equal((await f.offer('44', bounty.id, false)).status, 400);
  assert.equal((await f.offer('46', bounty.id, true)).status, 400);

  const done = await f.change('42', bounty.id, { status: 'done', revision: taken.body.bounty.revision });
  assert.equal(done.body.bounty.status, 'done');
  assert.ok(kinds((await f.inbox('44')).body.notices).includes('bounty-done'));
  assert.equal((await f.board('46')).body.bounties.length, 0);
  const finished = (await f.board('46', { state: 'finished' })).body.bounties;
  assert.equal(finished[0].status, 'done');
  assert.equal(finished[0].taker.author, 'Two');
  assert.equal((await f.change('42', bounty.id, { title: 'Changed', body: 'x', reward: 'y', revision: done.body.bounty.revision })).status, 400);
});

test('bounties: take back, close, open again, withdraw, edit, delete, and limits', async (t) => {
  const f = await fixture(t);
  const { bounty } = (await f.post('42')).body;
  await f.offer('44', bounty.id);
  const taken = (await f.change('42', bounty.id, { assign: await f.keyOf('44'), revision: bounty.revision })).body.bounty;
  const back = (await f.change('42', bounty.id, { assign: null, revision: taken.revision })).body.bounty;
  assert.equal(back.status, 'open');
  assert.equal(back.taker, undefined);
  assert.equal((await f.offer('44', bounty.id, false)).status, 200);
  assert.equal((await f.board('42')).body.bounties[0].offerList.length, 0);
  const closed = (await f.change('42', bounty.id, { status: 'closed', revision: back.revision })).body.bounty;
  assert.equal(closed.status, 'closed');
  const reopened = (await f.change('42', bounty.id, { status: 'open', revision: closed.revision })).body.bounty;
  const edited = await f.change('42', bounty.id, { title: 'Review my pricing page', body: 'New scope.', reward: 'A coffee', due: '', revision: reopened.revision });
  assert.equal(edited.body.bounty.title, 'Review my pricing page');
  assert.equal((await f.change('42', bounty.id, { title: 'Stale', body: 'x', reward: 'y', revision: reopened.revision })).status, 409);
  assert.equal((await f.request('/api/me/bounties/' + bounty.id, { member: '42', method: 'DELETE', body: { revision: edited.body.bounty.revision } })).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM bounty_offers').get().n, 0);
  for (let i = 0; i < MAX_OPEN_BOUNTIES; i++) assert.equal((await f.post('46')).status, 200);
  assert.equal((await f.post('46')).status, 400);
  assert.equal((await f.board('46', { mine: '1' })).body.bounties.length, MAX_OPEN_BOUNTIES);
  assert.equal((await f.board('44', { mine: '1' })).body.bounties.length, 0);
});

test('bounties follow the page switch and can be reported and hidden', async (t) => {
  const f = await fixture(t);
  const { bounty } = (await f.post('44')).body;
  assert.equal((await f.request('/api/me/reports', { member: '46', method: 'POST', body: { kind: 'bounty', id: bounty.id, reason: 'spam' } })).status, 200);
  assert.equal((await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'bounty', id: bounty.id } })).status, 200);
  assert.equal((await f.board('46')).body.bounties.length, 0);
  assert.equal((await f.offer('46', bounty.id)).status, 404);
  assert.equal((await f.board('44')).body.bounties[0].hidden, true);
  await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'restore', kind: 'bounty', id: bounty.id } });
  await f.request('/api/me/page', { member: '44', method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  assert.equal((await f.board('46')).body.bounties.length, 0);
  assert.equal((await f.board('44')).body.bounties.length, 1);
});

test('playbooks and open bounties show up in the home feed and in search', async (t) => {
  const f = await fixture(t);
  await f.write('44', { title: 'Cold outreach that works' });
  await f.post('46', { title: 'Translate my outreach email' });
  const feed = (await f.request('/api/home', { member: '42' })).body.items;
  assert.deepEqual(feed.map((item) => item.type).sort(), ['bounty', 'playbook']);
  assert.match(feed.find((item) => item.type === 'playbook').url, /^\/playbooks#\d+$/);
  assert.match(feed.find((item) => item.type === 'bounty').url, /^\/bounties#\d+$/);
  const found = (await f.request('/api/search', { member: '42', query: { q: 'outreach' } })).body;
  assert.equal(found.playbooks.length, 1);
  assert.equal(found.bounties.length, 1);
});

test('comments on playbooks and bounties: post, notify, report, and go with the post', async (t) => {
  const f = await fixture(t);
  const guide = (await f.write('44')).body.playbook;
  const { bounty } = (await f.post('44')).body;
  const say = (kind, id, text, member = '42') => f.request('/api/me/comments', { member, method: 'POST', body: { kind, id, text, requestId: randomUUID() } });
  const onGuide = await say('playbook', guide.id, 'This saved me a week. @three should read it.');
  assert.equal(onGuide.status, 200);
  assert.equal(onGuide.body.count, 1);
  assert.equal((await say('bounty', bounty.id, 'Is mobile in scope?')).body.count, 1);
  assert.equal((await f.read('46', guide.id)).body.playbook.commentCount, 1);
  assert.equal((await f.board('46')).body.bounties[0].commentCount, 1);
  const notices = (await f.inbox('44')).body.notices.filter((item) => item.kind === 'comment');
  assert.deepEqual(notices.map((item) => item.url).sort(), ['/bounties#' + bounty.id, '/playbooks#' + guide.id]);
  assert.equal((await f.inbox('46')).body.notices.find((item) => item.kind === 'mention').url, '/playbooks#' + guide.id);
  // A comment can be reported and hidden like any other.
  const id = onGuide.body.comments[0].id;
  assert.equal((await f.request('/api/me/reports', { member: '46', method: 'POST', body: { kind: 'post-comment', id, reason: 'spam' } })).status, 200);
  assert.equal((await f.request('/api/mod/actions', { member: JB, method: 'POST', body: { action: 'hide', kind: 'post-comment', id } })).status, 200);
  assert.equal((await f.read('46', guide.id)).body.playbook.commentCount, 0);
  assert.equal((await f.inbox('42')).body.notices.find((item) => item.kind === 'hidden').url, '/playbooks#' + guide.id);
  // A playbook's comments never show under a bounty with the same number, and go when the post goes.
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM post_comments WHERE kind = 'bounty'").get().n, 1);
  const revision = (await f.read('44', guide.id)).body.playbook.revision;
  await f.request('/api/me/playbooks/' + guide.id, { member: '44', method: 'DELETE', body: { revision } });
  await f.request('/api/me/bounties/' + bounty.id, { member: '44', method: 'DELETE', body: { revision: bounty.revision } });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM post_comments').get().n, 0);
});
