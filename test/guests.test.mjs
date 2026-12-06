// Guests: members nominate and cosign people from outside SQS, who sign in with a private link and
// see only what members chose to show guests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { MAX_COSIGNS } from '../guests.js';

const origin = 'https://catalog.test';
const JB = '1433289711388196874';      // moderator

const student = (id, name, posted, extra = {}) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted, ...extra });

// Members 42 (One, age 16), 44 (Two, age 17), 46 (Three) and 48 (Four), and the moderator JB.
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [student('42', 'One', '2026-11-01', { age: 16 }), student('44', 'Two', '2026-11-02', { age: 17 }),
    student('46', 'Three', '2026-11-03'), student('48', 'Four', '2026-11-04'), student(JB, 'JB', '2026-11-05')] };
  const env = {
    DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_GUILD_ID: 'guild', SESSION_SECRET: 's'.repeat(40), DB: db,
    DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: { fetch: async (input) => {
      const file = new URL('../public' + new URL(input).pathname, import.meta.url);
      return existsSync(file) ? new Response(readFileSync(file)) : new Response('Not found.', { status: 404 });
    } },
  };
  const memberCookie = (id) => {
    const payload = Buffer.from(JSON.stringify({ id, name: 'user' + id, sid: randomBytes(24).toString('base64url'), guild: 'guild', role: '', exp: Date.now() + 3600000 })).toString('base64url');
    return 'sqs_session=' + payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  };
  async function request(path, { member = '42', cookie, method = 'GET', body, query } = {}) {
    const response = await worker.fetch(new Request(origin + path, { method, headers: {
      'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin',
      ...(cookie ? { Cookie: cookie } : member ? { Cookie: memberCookie(member) } : {}),
      ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
    return { status: response.status, setCookie: response.headers.get('Set-Cookie'), body: await response.json().catch(() => null) };
  }
  const act = (member, body) => request('/api/me/guests', { member, method: 'POST', body });
  const nominate = (member, extra = {}) => act(member, { action: 'nominate', requestId: randomUUID(), name: 'Dana Reyes', firm: 'Northbeam',
    kind: 'investor', looking: 'Pre-seed tools for students.', site: 'https://example.com', ...extra });
  const share = (member, shares, age = false) => request('/api/me/guest-sharing', { member, method: 'POST', body: { shares, age } });
  // Signs a guest in with a link, and answers their cookie.
  async function enter(link) {
    const token = link.split('#')[1];
    const entered = await request('/api/guest/enter', { member: null, method: 'POST', body: { token } });
    return { status: entered.status, cookie: entered.setCookie ? entered.setCookie.split(';')[0] : null, body: entered.body };
  }
  const asGuest = (cookie, path, query) => request(path, { cookie, query });
  return { sqlite, db, env, doc, request, act, nominate, share, enter, asGuest, memberCookie };
}

// A guest let in by 42 and 44, with a sign-in link made by 42, and that guest's cookie.
async function guestIn(f) {
  const made = await f.nominate('42');
  await f.act('44', { action: 'cosign', id: made.body.guest.id });
  const { link } = (await f.act('42', { action: 'link', id: made.body.guest.id })).body;
  const { cookie } = await f.enter(link);
  return { id: made.body.guest.id, link, cookie };
}

test('a guest gets in with a second cosign, and the cosigners are told', async (t) => {
  const f = await fixture(t);
  const made = await f.nominate('42');
  assert.equal(made.status, 200);
  const guest = made.body.guest;
  assert.equal(guest.active, false);
  assert.deepEqual(guest.cosigners, ['One']);
  assert.equal(guest.nominated, true);
  // Not in yet: no link can be made for them.
  assert.equal((await f.act('42', { action: 'link', id: guest.id })).status, 400);
  // The same request sent twice makes one guest.
  const again = await f.act('42', { action: 'nominate', requestId: 'not-a-uuid', name: 'X', kind: 'investor', looking: 'y' });
  assert.equal(again.status, 400);

  const cosigned = await f.act('44', { action: 'cosign', id: guest.id });
  assert.equal(cosigned.status, 200);
  assert.equal(cosigned.body.guest.active, true);
  assert.deepEqual(cosigned.body.guest.cosigners, ['One', 'Two']);
  const notices = (await f.request('/api/me/notifications', { member: '42' })).body.notices;
  assert.equal(notices[0].kind, 'guest-in');
  assert.equal(notices[0].url, '/guests#' + guest.id);
  assert.equal(notices[0].title, 'Dana Reyes');

  const listed = (await f.request('/api/guests', { member: '46' })).body;
  assert.equal(listed.guests.length, 1);
  assert.equal(listed.guests[0].active, true);
  assert.equal(listed.moderator, false);
  assert.equal(listed.guests[0].lastSeen, undefined);
  // Members who do not cosign the guest cannot make their link.
  assert.equal((await f.act('46', { action: 'link', id: guest.id })).status, 403);
});

test('a moderator can approve a guest with one cosign, take it back, and remove them', async (t) => {
  const f = await fixture(t);
  const { body: { guest } } = await f.nominate('42');
  assert.equal((await f.act('44', { action: 'approve', id: guest.id })).status, 403);
  const approved = await f.act(JB, { action: 'approve', id: guest.id });
  assert.equal(approved.body.guest.active, true);
  assert.equal(approved.body.guest.approved, true);
  assert.equal((await f.request('/api/guests', { member: JB })).body.moderator, true);
  const { link } = (await f.act(JB, { action: 'link', id: guest.id })).body;
  const { cookie } = await f.enter(link);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);

  const unapproved = await f.act(JB, { action: 'unapprove', id: guest.id });
  assert.equal(unapproved.body.guest.active, false);
  // Out again: the session ends on the next request.
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);

  assert.equal((await f.act(JB, { action: 'remove', id: guest.id })).status, 200);
  assert.equal((await f.request('/api/guests')).body.guests.length, 0);
  const log = f.sqlite.prepare("SELECT action FROM moderation_log WHERE kind = 'guest' ORDER BY id").all().map((row) => row.action);
  assert.deepEqual(log, ['approve', 'unapprove', 'remove']);
});

test('taking back cosigns lets a guest out, and the last one removes them', async (t) => {
  const f = await fixture(t);
  const { id, cookie } = await guestIn(f);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
  const back = await f.act('44', { action: 'uncosign', id });
  assert.equal(back.body.guest.active, false);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  const last = await f.act('42', { action: 'uncosign', id });
  assert.equal(last.body.removed, true);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM guests').get().n, 0);
});

test('each member cosigns a limited number of guests', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < MAX_COSIGNS; i++) assert.equal((await f.nominate('42', { name: 'Guest ' + i })).status, 200);
  const over = await f.nominate('42', { name: 'One too many' });
  assert.equal(over.status, 400);
  assert.match(over.body.message, /up to 5/);
  assert.equal((await f.nominate('42', { name: 'Bad', kind: 'friend' })).status, 400);
  assert.equal((await f.nominate('44', { name: 'Bad', site: 'http://insecure.example' })).status, 400);
});

test('guests see only what members chose to show them', async (t) => {
  const f = await fixture(t);
  // 42 shows everything with their age; 44 shows only launches and no age; 46 shows nothing.
  assert.deepEqual((await f.share('42', ['page', 'launches', 'asks', 'playbooks'], true)).body.sharing, { shares: ['page', 'launches', 'asks', 'playbooks'], age: true });
  await f.share('44', ['launches']);
  await f.request('/api/me/page', { member: '42', method: 'POST', body: { readme: '# Hello guests', visibility: 'sqs', revision: 0 } });
  for (const member of ['42', '44', '46']) {
    await f.request('/api/me/launches', { member, method: 'POST', body: { title: 'Launch by ' + member, tagline: 'Tag', body: 'Body text', requestId: randomUUID() } });
    await f.request('/api/me/asks', { member, method: 'POST', body: { kind: 'feedback', title: 'Ask by ' + member, body: 'Please help', requestId: randomUUID() } });
    await f.request('/api/me/playbooks', { member, method: 'POST', body: { title: 'Playbook by ' + member, summary: 'S', body: 'B', subjects: ['AI'], requestId: randomUUID() } });
  }
  const { cookie } = await guestIn(f);

  const people = (await f.asGuest(cookie, '/api/guest/view', { tab: 'people' })).body.people;
  assert.deepEqual(people.map((person) => person.author), ['One']);
  const key = await profileKey('42');
  assert.equal(people[0].authorKey, key);
  assert.equal(people[0].authorDiscord, undefined);

  const launches = (await f.asGuest(cookie, '/api/guest/view', { tab: 'launches' })).body.launches;
  assert.deepEqual(launches.map((line) => line.title).sort(), ['Launch by 42', 'Launch by 44']);
  // Two shows launches but not their page, so their name is not a link.
  assert.equal(launches.find((line) => line.author === 'Two').authorKey, undefined);
  assert.equal(launches[0].memberId, undefined);
  const asks = (await f.asGuest(cookie, '/api/guest/view', { tab: 'asks' })).body.asks;
  assert.deepEqual(asks.map((line) => line.title), ['Ask by 42']);
  assert.equal(asks[0].authorDiscord, undefined);
  const books = (await f.asGuest(cookie, '/api/guest/view', { tab: 'playbooks' })).body.playbooks;
  assert.deepEqual(books.map((line) => line.title), ['Playbook by 42']);

  const person = (await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person;
  assert.equal(person.author, 'One');
  assert.equal(person.age, 16);
  assert.equal(person.tree[0].t, 'h1');
  assert.deepEqual(person.launches.map((line) => line.title), ['Launch by 42']);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key: await profileKey('44') })).status, 404);
  const ofThree = f.sqlite.prepare("SELECT id FROM member_launches WHERE member_id = '46'").get().id;
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(ofThree) })).status, 404);
  const ofTwo = f.sqlite.prepare("SELECT id FROM member_launches WHERE member_id = '44'").get().id;
  const launch = (await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(ofTwo) })).body.launch;
  assert.equal(launch.title, 'Launch by 44');
  assert.equal(launch.body, undefined);

  // Age goes once the member turns it off, or removes it from their entry.
  await f.share('42', ['page'], false);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person.age, undefined);
  await f.share('42', ['page'], true);
  assert.equal((await f.request('/api/me', { member: '42', method: 'POST', body: { links: [], contact: [], hide: ['age'], revision: 0 } })).status, 200);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person.age, undefined);
  // A page set to "Only you" shows guests nothing, whatever the member shares.
  await f.request('/api/me/page', { member: '42', method: 'POST', body: { readme: '# Hello guests', visibility: 'private', revision: 1 } });
  assert.deepEqual((await f.asGuest(cookie, '/api/guest/view', { tab: 'people' })).body.people, []);
  // Sharing nothing deletes the row.
  await f.share('42', []);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM guest_sharing WHERE member_id = '42'").get().n, 0);
});

test('guest and member cookies cannot stand in for each other', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  // A guest is signed out everywhere members read.
  for (const path of ['/api/directory', '/api/launches', '/api/guests', '/api/me/nav', '/api/home']) {
    assert.equal((await f.request(path, { cookie })).status, 401, path);
  }
  assert.equal((await f.request('/launches.js', { cookie })).status, 401);
  // The guest's cookie value under the member cookie's name is refused, and the other way round.
  const value = cookie.split('=').slice(1).join('=');
  assert.equal((await f.request('/api/directory', { cookie: 'sqs_session=' + value })).status, 401);
  const memberValue = f.memberCookie('42').split('=').slice(1).join('=');
  assert.equal((await f.request('/api/guest/me', { cookie: 'sqs_guest=' + memberValue })).status, 401);
  // The guests' page and its script are served to anyone; the shared client only to a session.
  assert.equal((await f.request('/guest', { member: null })).status, 200);
  assert.equal((await f.request('/catalog-client.js', { member: null })).status, 401);
  assert.equal((await f.request('/catalog-client.js', { cookie })).status, 200);
  // Guest routes answer only the page's own requests.
  const response = await worker.fetch(new Request(origin + '/api/guest/me', { headers: { Cookie: cookie } }), f.env, { waitUntil() {} });
  assert.equal(response.status, 403);
});

test('a new link ends the old link and every session it started', async (t) => {
  const f = await fixture(t);
  const { id, link, cookie } = await guestIn(f);
  const me = (await f.asGuest(cookie, '/api/guest/me')).body.guest;
  assert.deepEqual(me, { name: 'Dana Reyes', firm: 'Northbeam', kind: 'investor', cosigners: ['One', 'Two'] });
  // The token is kept only as a hash.
  const row = f.sqlite.prepare('SELECT token_hash FROM guests WHERE id = ?').get(id);
  assert.notEqual(row.token_hash, link.split('#')[1]);
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);

  const fresh = (await f.act('44', { action: 'link', id })).body.link;
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.enter(link)).status, 404);
  const entered = await f.enter(fresh);
  assert.equal(entered.status, 204);
  assert.match(entered.cookie, /^sqs_guest=/);
  assert.equal((await f.asGuest(entered.cookie, '/api/guest/me')).status, 200);
  assert.equal((await f.enter('/guest#short')).status, 404);
});

// ---------- reaching members and the board ----------

const guestAct = (f, cookie, body) => f.request('/api/guest/act', { cookie, method: 'POST', body });

test('a guest can ask to reach only members who allow it, and sees only what the member writes back', async (t) => {
  const f = await fixture(t);
  await f.share('42', ['page']);
  await f.share('44', ['page', 'reach']);
  const { cookie } = await guestIn(f);
  const people = (await f.asGuest(cookie, '/api/guest/view', { tab: 'people' })).body.people;
  assert.deepEqual(people.map((person) => [person.author, Boolean(person.canReach)]), [['One', false], ['Two', true]]);

  const refused = await guestAct(f, cookie, { action: 'reach', key: await profileKey('42'), body: 'Hello', requestId: randomUUID() });
  assert.equal(refused.status, 404);
  const sent = await guestAct(f, cookie, { action: 'reach', key: await profileKey('44'), body: 'I invest in student tools.', requestId: randomUUID() });
  assert.equal(sent.status, 200);
  assert.equal((await guestAct(f, cookie, { action: 'reach', key: await profileKey('44'), body: 'Again', requestId: randomUUID() })).status, 400);

  const notices = (await f.request('/api/me/notifications', { member: '44' })).body.notices;
  assert.equal(notices[0].kind, 'guest-reachout');
  assert.equal(notices[0].url, '/guests#requests');
  assert.equal(notices[0].title, 'Dana Reyes');
  const asked = (await f.request('/api/guests', { member: '44' })).body.reachouts;
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].guest, { name: 'Dana Reyes', firm: 'Northbeam', kind: 'investor' });
  assert.equal(asked[0].memberId, undefined);
  assert.equal((await f.request('/api/guests', { member: '46' })).body.reachouts.length, 0);

  // Only the member asked can answer, and accepting needs a reply.
  assert.equal((await f.act('46', { action: 'answer', id: asked[0].id, accept: true, reply: 'x' })).status, 404);
  assert.equal((await f.act('44', { action: 'answer', id: asked[0].id, accept: true, reply: '' })).status, 400);
  const answered = await f.act('44', { action: 'answer', id: asked[0].id, accept: true, reply: 'Email two@example.com' });
  assert.equal(answered.body.reachout.status, 'accepted');
  const mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body;
  assert.equal(mine.reachouts[0].author, 'Two');
  assert.equal(mine.reachouts[0].reply, 'Email two@example.com');
  assert.equal(mine.reachouts[0].memberId, undefined);
  // An answered request can no longer be withdrawn.
  assert.equal((await guestAct(f, cookie, { action: 'withdraw', id: asked[0].id })).status, 404);
});

test('guests post to the board; members say they are interested and only that guest sees the notes', async (t) => {
  const f = await fixture(t);
  const { id, cookie } = await guestIn(f);
  const posted = await guestAct(f, cookie, { action: 'open', kind: 'role', title: 'Summer intern', body: 'Ship a feature with us.', requestId: randomUUID() });
  assert.equal(posted.status, 200);
  for (let i = 0; i < 2; i++) await guestAct(f, cookie, { action: 'open', kind: 'investing', title: 'Post ' + i, body: 'B', requestId: randomUUID() });
  assert.equal((await guestAct(f, cookie, { action: 'open', kind: 'other', title: 'Fourth', body: 'B', requestId: randomUUID() })).status, 400);

  const board = (await f.request('/api/guests', { member: '46' })).body.board;
  assert.equal(board.length, 3);
  const intern = board.find((opening) => opening.title === 'Summer intern');
  assert.deepEqual(intern.guest, { name: 'Dana Reyes', firm: 'Northbeam', kind: 'investor' });
  assert.equal(intern.guestId, undefined);
  assert.equal((await f.act('46', { action: 'interest', id: intern.id, on: true, note: '' })).status, 400);
  assert.equal((await f.act('46', { action: 'interest', id: intern.id, on: true, note: 'I shipped a robot. three@example.com' })).status, 200);
  assert.equal((await f.act('48', { action: 'interest', id: intern.id, on: true, note: 'Me too.' })).status, 200);

  // Other members see how many, never who or what they wrote.
  const seen = (await f.request('/api/guests', { member: '48' })).body.board.find((opening) => opening.id === intern.id);
  assert.equal(seen.interested, 2);
  assert.equal(seen.note, 'Me too.');
  assert.equal(JSON.stringify(seen).includes('robot'), false);

  const mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body.openings.find((opening) => opening.id === intern.id);
  assert.deepEqual(mine.interest.map((row) => [row.author, row.note]), [['Three', 'I shipped a robot. three@example.com'], ['Four', 'Me too.']]);
  assert.equal(mine.interest[0].memberId, undefined);

  assert.equal((await f.act('48', { action: 'interest', id: intern.id, on: false })).status, 200);
  assert.equal((await guestAct(f, cookie, { action: 'close', id: intern.id })).status, 200);
  assert.equal((await f.request('/api/guests', { member: '46' })).body.board.some((opening) => opening.id === intern.id), false);
  assert.equal((await f.act('46', { action: 'interest', id: intern.id, on: true, note: 'Late' })).status, 404);

  // A guest who is out leaves the board, and a removed guest takes their posts and requests along.
  await f.act('44', { action: 'uncosign', id });
  assert.equal((await f.request('/api/guests', { member: '46' })).body.board.length, 0);
  await f.act('42', { action: 'uncosign', id });
  for (const table of ['guest_openings', 'opening_interest', 'guest_reachouts']) {
    assert.equal(f.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
});
