// Guests: members nominate and cosign people from outside SQS, who sign in with a single-use link
// and see only what members chose to show guests. Every security rule has a test here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { activeGuest, admitted, guestFor, MAX_COSIGNS, guestMemberKey, saveGuestSharing } from '../guests.js';
import { createReachout, MAX_OPEN_REACHOUTS, MAX_OPENINGS } from '../guest-board.js';

const origin = 'https://catalog.test';
// Members One (age 16), Two (age 17), Three, Four, and the moderator Mo.
const ONE = '200000000000000042';
const TWO = '200000000000000044';
const THREE = '200000000000000046';
const FOUR = '200000000000000048';
const MOD = '200000000000000050';
const IDS = [ONE, TWO, THREE, FOUR, MOD];
const HANDLES = ['one_handle', 'two_handle', 'three_handle', 'four_handle', 'mo_handle'];
const student = (id, name, discord, posted, extra = {}) => ({ id, name, discord, intro: 'Hi.', subjects: ['AI'], posted, ...extra });
const PICTURE = 'https://images.example.com/robot.png';

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [
    student(ONE, 'One', HANDLES[0], '2026-11-01', { age: 16 }), student(TWO, 'Two', HANDLES[1], '2026-11-02', { age: 17 }),
    student(THREE, 'Three', HANDLES[2], '2026-11-03'), student(FOUR, 'Four', HANDLES[3], '2026-11-04'), student(MOD, 'Mo', HANDLES[4], '2026-11-05')] };
  const env = {
    CATALOG_ROLES: JSON.stringify({ [MOD]: { flair: 'Moderator', group: 'mod' } }),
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
  async function request(path, { member = ONE, cookie, method = 'GET', body, query, headers = {} } = {}) {
    const all = { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', Origin: origin,
      ...(cookie ? { Cookie: cookie } : member ? { Cookie: memberCookie(member) } : {}),
      ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers };
    for (const [name, value] of Object.entries(all)) if (value === null) delete all[name];
    const response = await worker.fetch(new Request(origin + path, { method, headers: all,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, setCookie: response.headers.get('Set-Cookie'), body: parsed, text };
  }
  const act = (member, body) => request('/api/me/guests', { member, method: 'POST', body });
  const nominate = (member, extra = {}) => act(member, { action: 'nominate', requestId: randomUUID(), name: 'Dana Reyes', firm: 'Northbeam',
    kind: 'investor', looking: 'Pre-seed tools for students.', site: 'https://example.com', ...extra });
  const share = (member, shares, age = false) => request('/api/me/guest-sharing', { member, method: 'POST', body: { shares, age } });
  const tokenOf = (url) => url.split('#t=')[1];
  async function enter(url, headers = {}) {
    const entered = await request('/api/guest/enter', { member: null, method: 'POST', body: { token: tokenOf(url) }, headers });
    return { status: entered.status, cookie: entered.setCookie && /sqs_guest=[^;]+/.test(entered.setCookie) ? entered.setCookie.split(';')[0] : null, body: entered.body };
  }
  const asGuest = (cookie, path, query) => request(path, { cookie, query });
  const guestAct = (cookie, body) => request('/api/guest/act', { cookie, method: 'POST', body });
  const guestRow = (id) => sqlite.prepare('SELECT * FROM guests WHERE id = ?').get(id);
  return { sqlite, db, env, doc, request, act, nominate, share, enter, asGuest, guestAct, memberCookie, tokenOf, guestRow };
}

// A guest nominated by One, cosigned by Two, and approved by MOD, with a sign-in link and cookie.
async function guestIn(f) {
  const made = await f.nominate(ONE);
  await f.act(TWO, { action: 'cosign', id: made.body.guest.id });
  await f.act(MOD, { action: 'approve', id: made.body.guest.id });
  const link = (await f.act(ONE, { action: 'link', id: made.body.guest.id })).body;
  const { cookie } = await f.enter(link.url);
  return { id: made.body.guest.id, link, cookie };
}

const count = (f, table) => f.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

// ---------- admission ----------

test('nomination and cosigns do not admit a guest until a moderator approves them', async (t) => {
  const f = await fixture(t);
  const made = await f.nominate(ONE);
  assert.equal(made.status, 200);
  const guest = made.body.guest;
  assert.equal(guest.active, false);
  assert.deepEqual(guest.cosigners, ['One']);
  assert.equal(guest.nominated, true);
  assert.equal(count(f, 'guest_cosigns'), 1);
  // Not approved yet: no link can be made for them.
  assert.equal((await f.act(ONE, { action: 'link', id: guest.id })).status, 400);
  assert.equal((await f.act(ONE, { action: 'nominate', requestId: 'not-a-uuid', name: 'X', kind: 'investor', looking: 'y' })).status, 400);

  // Even a second member cosign does NOT admit the guest without moderator approval.
  const cosigned = await f.act(TWO, { action: 'cosign', id: guest.id });
  assert.equal(cosigned.status, 200);
  assert.equal(cosigned.body.guest.active, false);
  assert.deepEqual(cosigned.body.guest.cosigners, ['One', 'Two']);
  assert.equal((await f.act(ONE, { action: 'link', id: guest.id })).status, 400);

  // Moderator approval admits the guest.
  const approved = await f.act(MOD, { action: 'approve', id: guest.id });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.guest.active, true);
  assert.equal(approved.body.guest.approved, true);
  // Neither a non-cosigner nor a later endorsement-only cosigner can mint a sign-in link.
  assert.equal((await f.act(THREE, { action: 'link', id: guest.id })).status, 403);
  assert.equal((await f.act(TWO, { action: 'link', id: guest.id })).status, 403);
  const listed = (await f.request('/api/guests', { member: THREE })).body;
  assert.equal(listed.guests[0].active, true);
  assert.equal(listed.guests[0].needsLink, undefined);
  assert.equal(listed.moderator, false);
  assert.deepEqual(listed.shareKinds, ['page', 'launches', 'asks', 'reach']);

  // Only the original nominator (and moderators) sees that the guest still needs a link.
  assert.equal((await f.request('/api/guests', { member: ONE })).body.guests[0].needsLink, true);
  assert.equal((await f.request('/api/guests', { member: TWO })).body.guests[0].needsLink, undefined);
  assert.equal((await f.request('/api/guests', { member: ONE })).body.pendingGuestCount, 1);
  assert.equal((await f.request('/api/network', { member: ONE })).body.pendingGuestCount, 1);
  assert.equal((await f.request('/api/network/wishlist', { member: ONE })).body.pendingGuestCount, 1);
  assert.equal((await f.request('/api/network/requests', { member: ONE })).body.pendingGuestCount, 1);
  const link = await f.act(ONE, { action: 'link', id: guest.id });
  assert.equal(link.status, 200);
  assert.match(link.body.url, /^\/guest#t=[A-Za-z0-9_-]{43}$/);
  assert.equal(link.body.expiresDays, 7);
  assert.equal((await f.request('/api/guests', { member: ONE })).body.guests[0].needsLink, false);
  assert.equal((await f.request('/api/network', { member: ONE })).body.pendingGuestCount, 0);
  // Only a hash is kept.
  assert.notEqual(f.guestRow(guest.id).token_hash, f.tokenOf(link.body.url));
});

test('a member can cosign at most five guests, checked in the same write', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < MAX_COSIGNS; i++) assert.equal((await f.nominate(ONE, { name: 'Guest ' + i })).status, 200);
  const sixth = await f.nominate(ONE, { name: 'Sixth' });
  assert.equal(sixth.status, 400);
  // Neither half of the sixth nomination stayed.
  assert.equal(count(f, 'guests'), MAX_COSIGNS);
  assert.equal(count(f, 'guest_cosigns'), MAX_COSIGNS);
  const other = await f.nominate(TWO, { name: 'Other' });
  assert.equal((await f.act(ONE, { action: 'cosign', id: other.body.guest.id })).status, 400);
  // Taking a cosign back makes room again.
  assert.equal((await f.act(ONE, { action: 'uncosign', id: 1 })).body.removed, true);
  assert.equal((await f.act(ONE, { action: 'cosign', id: other.body.guest.id })).status, 200);
});

test('an erased member cannot nominate, and leaves no half-written guest', async (t) => {
  const f = await fixture(t);
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run(THREE);
  const refused = await f.nominate(THREE);
  assert.equal(refused.status, 403);
  assert.equal(count(f, 'guests'), 0);
  assert.equal(count(f, 'guest_cosigns'), 0);
});

test('a moderator approves a guest with one cosign, takes it back, and every action is logged', async (t) => {
  const f = await fixture(t);
  const { body: { guest } } = await f.nominate(ONE);
  assert.equal((await f.act(TWO, { action: 'approve', id: guest.id })).status, 403);
  const approved = await f.act(MOD, { action: 'approve', id: guest.id });
  assert.equal(approved.body.guest.active, true);
  assert.equal(approved.body.guest.approved, true);
  const { url } = (await f.act(MOD, { action: 'link', id: guest.id })).body;
  const { cookie } = await f.enter(url);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
  const before = f.guestRow(guest.id).token_version;

  const unapproved = await f.act(MOD, { action: 'unapprove', id: guest.id });
  assert.equal(unapproved.body.guest.active, false);
  assert.ok(f.guestRow(guest.id).token_version > before);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  // Approved again, the old session stays ended.
  await f.act(MOD, { action: 'approve', id: guest.id });
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);

  assert.equal((await f.act(MOD, { action: 'suspend', id: guest.id, suspended: true })).status, 200);
  assert.equal((await f.act(MOD, { action: 'remove', id: guest.id })).status, 200);
  assert.equal(count(f, 'guests'), 0);
  const log = f.sqlite.prepare("SELECT action FROM moderation_log WHERE kind = 'guest' ORDER BY id").all().map((row) => row.action);
  assert.deepEqual(log, ['approve', 'link', 'unapprove', 'approve', 'suspend', 'remove']);
});

test('a suspension overrides two cosigns at once, and ends every session and unused link', async (t) => {
  const f = await fixture(t);
  const { id, cookie } = await guestIn(f);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
  assert.equal((await f.act(ONE, { action: 'suspend', id, suspended: true })).status, 403);
  const suspended = await f.act(MOD, { action: 'suspend', id, suspended: true });
  assert.equal(suspended.status, 200);
  assert.equal(suspended.body.guest.active, false);
  assert.equal(suspended.body.guest.suspended, true);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.act(ONE, { action: 'link', id })).status, 400);
  // A link made before a suspension does not work after it.
  await f.act(MOD, { action: 'suspend', id, suspended: false });
  const spare = (await f.act(ONE, { action: 'link', id })).body.url;
  await f.act(MOD, { action: 'suspend', id, suspended: true });
  assert.equal(f.guestRow(id).token_hash, null);
  assert.equal((await f.enter(spare)).status, 404);
  // Lifted: in again, but only with a new link.
  await f.act(MOD, { action: 'suspend', id, suspended: false });
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  const fresh = await f.enter((await f.act(ONE, { action: 'link', id })).body.url);
  assert.equal((await f.asGuest(fresh.cookie, '/api/guest/me')).status, 200);
});

test('cosigns and approvals from erased or unlisted members do not count toward letting a guest in', async (t) => {
  const f = await fixture(t);
  const made = await f.nominate(ONE);
  const id = made.body.guest.id;
  await f.act(MOD, { action: 'approve', id });
  const { cookie } = await f.enter((await f.act(ONE, { action: 'link', id })).body.url);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
  // Sole cosigner is erased: approval alone does not keep the guest in.
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run(ONE);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.act(MOD, { action: 'link', id })).status, 400);
  f.sqlite.prepare('DELETE FROM catalog_omissions').run();
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
  // Approving moderator is erased: guest loses access immediately.
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run(MOD);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.act(ONE, { action: 'link', id })).status, 400);
  f.sqlite.prepare('DELETE FROM catalog_omissions').run();
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
  // Sole cosigner left the directory: the same.
  const one = f.doc.students.splice(0, 1)[0];
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.act(MOD, { action: 'link', id })).status, 400);
  assert.equal((await f.request('/api/guests', { member: TWO })).body.guests[0].active, false);
  f.doc.students.splice(0, 0, one);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);
});

// ---------- links and sessions ----------

test('a sign-in link works once, runs out after seven days, and only from the page itself', async (t) => {
  const f = await fixture(t);
  const made = await f.nominate(ONE);
  await f.act(TWO, { action: 'cosign', id: made.body.guest.id });
  await f.act(MOD, { action: 'approve', id: made.body.guest.id });
  const { url } = (await f.act(ONE, { action: 'link', id: made.body.guest.id })).body;
  // Without the page's Origin, header or Sec-Fetch-Site, nothing happens and the link stays good.
  assert.equal((await f.enter(url, { Origin: null })).status, 403);
  assert.equal((await f.enter(url, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await f.enter(url, { 'Sec-Fetch-Site': null })).status, 403);
  assert.equal((await f.enter(url, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await f.enter(url, { 'X-Catalog-Page': null })).status, 403);
  const first = await f.enter(url);
  assert.equal(first.status, 204);
  assert.ok(first.cookie);
  // Used up: a second try fails.
  assert.equal((await f.enter(url)).status, 404);
  assert.equal(f.guestRow(made.body.guest.id).token_hash, null);

  const late = (await f.act(ONE, { action: 'link', id: made.body.guest.id })).body.url;
  f.sqlite.prepare('UPDATE guests SET token_created = ? WHERE id = ?').run(Date.now() - 8 * 24 * 60 * 60 * 1000, made.body.guest.id);
  assert.equal((await f.enter(late)).status, 404);
  // A new link ended the session the first one started.
  assert.equal((await f.asGuest(first.cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.request('/api/guest/enter', { member: null, method: 'POST', body: { token: 'short' } })).status, 404);
});

test('signing out ends the session everywhere, so a copied cookie dies too', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  const copy = cookie;
  assert.equal((await f.asGuest(copy, '/api/guest/me')).status, 200);
  assert.equal((await f.request('/api/guest/logout', { cookie, method: 'POST', body: {}, headers: { Origin: null } })).status, 403);
  const out = await f.request('/api/guest/logout', { cookie, method: 'POST', body: {} });
  assert.equal(out.status, 204);
  assert.match(out.setCookie, /sqs_guest=;.*Max-Age=0/);
  assert.equal((await f.asGuest(copy, '/api/guest/me')).status, 401);
});

test('losing approval ends sessions for good, and removing the last cosign deletes the guest', async (t) => {
  const f = await fixture(t);
  const { id, cookie } = await guestIn(f);
  const before = f.guestRow(id).token_version;
  // Unapproving ends sessions immediately even with two cosigners still attached.
  await f.act(MOD, { action: 'unapprove', id });
  assert.ok(f.guestRow(id).token_version > before);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  // Approved again: active again, but the old cookie stays dead.
  assert.equal((await f.act(MOD, { action: 'approve', id })).body.guest.active, true);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  // Removing all cosigns deletes the guest even when approved.
  await f.act(TWO, { action: 'uncosign', id });
  assert.equal((await f.act(ONE, { action: 'uncosign', id })).body.removed, true);
  assert.equal(f.guestRow(id), undefined);
});

test('rate limits are counted before the database is read', async (t) => {
  const f = await fixture(t);
  const { link, cookie, id } = await guestIn(f);
  const spare = (await f.act(ONE, { action: 'link', id })).body.url;
  let reads = 0;
  const prepare = f.env.DB.prepare;
  f.env.DB = { ...f.env.DB, prepare(sql) { reads++; return prepare(sql); }, batch: f.env.DB.batch };
  f.env.DETAIL_LIMITER = { limit: async () => ({ success: false }) };
  f.env.RATE_LIMITER = { limit: async () => ({ success: false }) };
  f.env.IMAGE_LIMITER = { limit: async () => ({ success: false }) };
  // A new DB object: its readiness check is the only read allowed, and it is not reached.
  assert.equal((await f.enter(spare)).status, 429);
  assert.equal((await f.request('/api/guest/logout', { cookie, method: 'POST', body: {} })).status, 429);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 429);
  assert.equal((await f.asGuest(cookie, '/gimg/1/' + 'a'.repeat(43) + '/abc')).status, 429);
  assert.equal(reads, 0);
  assert.ok(link);
});

// ---------- what guests can and cannot reach ----------

test('the guest cookie opens no member route, and the member cookie no guest route', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  for (const path of ['/api/home', '/api/directory', '/api/profile', '/api/launches', '/api/asks', '/api/guests', '/api/network', '/api/me/starter']) {
    assert.equal((await f.request(path, { cookie })).status, 401, path);
  }
  assert.equal((await f.request('/api/me/guests', { cookie, method: 'POST', body: { action: 'nominate' } })).status, 401);
  // A guest cookie's value under the member cookie's name is not a member session.
  const disguised = 'sqs_session=' + cookie.slice('sqs_guest='.length);
  assert.equal((await f.request('/api/home', { cookie: disguised })).status, 401);
  assert.equal((await f.request('/api/guest/me', { member: ONE })).status, 401);
  // Shared scripts and styles: a live guest session, but not member-only scripts.
  assert.equal((await f.request('/catalog-client.js', { cookie })).status, 200);
  assert.equal((await f.request('/nav.css', { cookie })).status, 200);
  assert.equal((await f.request('/guests.js', { cookie })).status, 401);
  assert.equal((await f.request('/home.js', { cookie })).status, 401);
  assert.equal((await f.request('/catalog-client.js', { member: null })).status, 401);
  await f.request('/api/guest/logout', { cookie, method: 'POST', body: {} });
  assert.equal((await f.request('/catalog-client.js', { cookie })).status, 401);
});

test('guests name members by an opaque key, and see no Discord handles, pictures or comments', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  for (const [index, id] of IDS.entries()) {
    f.sqlite.prepare("INSERT INTO member_avatars VALUES (?, ?, ?, '2026-12-01')").run(id, await profileKey(id), 'a'.repeat(31) + index);
  }
  await f.share(TWO, ['page', 'launches', 'asks', 'reach']);
  await f.request('/api/me/page', { member: TWO, method: 'POST', body: { readme: 'I build robots.', visibility: 'sqs', revision: 0 } });
  const launch = (await f.request('/api/me/launches', { member: TWO, method: 'POST', body: { title: 'Robot arm', body: 'It works.', requestId: randomUUID() } })).body.launch;
  await f.request('/api/me/comments', { member: THREE, method: 'POST', body: { kind: 'launch', id: launch.id, text: 'Secret comment', requestId: randomUUID() } });
  await f.request('/api/me/asks', { member: TWO, method: 'POST', body: { kind: 'feedback', title: 'Look at my demo', body: 'Please.', requestId: randomUUID() } });

  const people = (await f.asGuest(cookie, '/api/guest/view', { tab: 'people' })).body.people;
  assert.equal(people.length, 1);
  const key = people[0].authorKey;
  assert.equal(key, await guestMemberKey(TWO, f.env.SESSION_SECRET));
  assert.notEqual(key, await profileKey(TWO));
  assert.equal(people[0].canReach, true);
  const views = [
    await f.asGuest(cookie, '/api/guest/view', { tab: 'people' }),
    await f.asGuest(cookie, '/api/guest/view', { tab: 'launches' }),
    await f.asGuest(cookie, '/api/guest/view', { tab: 'asks' }),
    await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' }),
    await f.asGuest(cookie, '/api/guest/me'),
    await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key }),
    await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(launch.id) }),
  ];
  for (const view of views) {
    assert.equal(view.status, 200, view.text);
    for (const id of IDS) assert.doesNotMatch(view.text, new RegExp(id));
    for (const handle of HANDLES) assert.doesNotMatch(view.text, new RegExp(handle));
    for (const id of IDS) assert.doesNotMatch(view.text, new RegExp(await profileKey(id)));
    assert.doesNotMatch(view.text, /avatar|authorDiscord|commentCount|Secret comment|voted|revision/i);
  }
  assert.equal(views[1].body.launches.length, 1);
  assert.equal(views[2].body.asks.length, 1);
  // The page key does not open a person; nor does another member's guest key who shares nothing.
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key: await profileKey(TWO) })).status, 404);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key: await guestMemberKey(THREE, f.env.SESSION_SECRET) })).status, 404);
});

test('guests read launches a page at a time from sharing members only, with no empty pages', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  await f.share(TWO, ['launches']);
  for (let i = 0; i < 2; i++) await f.request('/api/me/launches', { member: TWO, method: 'POST', body: { title: 'Shared ' + i, body: 'x', requestId: randomUUID() } });
  for (let i = 0; i < 25; i++) await f.request('/api/me/launches', { member: THREE, method: 'POST', body: { title: 'Unshared ' + i, body: 'x', requestId: randomUUID() } });
  const first = (await f.asGuest(cookie, '/api/guest/view', { tab: 'launches' })).body;
  assert.deepEqual(first.launches.map((line) => line.title), ['Shared 1', 'Shared 0']);
  assert.equal(first.next, null);
  // A launch from a member who shares nothing cannot be opened, even by number.
  const hidden = f.sqlite.prepare("SELECT id FROM member_launches WHERE member_id = ? LIMIT 1").get(THREE).id;
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(hidden) })).status, 404);
  // Hidden launch updates leave the dates too.
  const shared = f.sqlite.prepare("SELECT id FROM member_launches WHERE member_id = ? LIMIT 1").get(TWO).id;
  await f.request('/api/me/launches/' + shared + '/updates', { member: TWO, method: 'POST', body: { text: 'Update', requestId: randomUUID() } });
  const updateId = f.sqlite.prepare('SELECT id FROM launch_updates').get().id;
  const withDays = (await f.asGuest(cookie, '/api/guest/view', { tab: 'launches' })).body.launches.find((line) => line.id === shared);
  assert.equal(withDays.updateDays.length, 1);
  await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'hide', kind: 'launch-update', id: updateId } });
  const without = (await f.asGuest(cookie, '/api/guest/view', { tab: 'launches' })).body.launches.find((line) => line.id === shared);
  assert.equal(without.updateDays, undefined);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(shared) })).body.launch.updates.length, 0);
});

test('a member’s age reaches guests only when chosen, and never once removed from the entry', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  await f.share(ONE, ['page'], false);
  const key = await guestMemberKey(ONE, f.env.SESSION_SECRET);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person.age, undefined);
  await f.share(ONE, ['page'], true);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person.age, 16);
  f.sqlite.prepare("INSERT INTO additions VALUES (?, '[]', '[]', 1, ?)").run(ONE + ' ', '["age"]');
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person.age, undefined);
  f.sqlite.prepare('DELETE FROM additions WHERE member_id = ?').run(ONE + ' ');
  const removed = await f.request('/api/me', { member: ONE, method: 'POST', body: { links: [], contact: [], hide: ['age'], revision: 0 } });
  assert.equal(removed.status, 200, removed.text);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).body.person.age, undefined);
  // "Only you" takes the page away from guests altogether.
  await f.request('/api/me/page', { member: ONE, method: 'POST', body: { readme: '', visibility: 'private', revision: 0 } });
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).status, 404);
  assert.equal((await f.asGuest(cookie, '/api/guest/view', { tab: 'people' })).body.people.length, 0);
});

// ---------- pictures ----------

test('guest pictures go through /gimg/, checked live against the session, sharing and moderation', async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } }));
  const { cookie, id } = await guestIn(f);
  await f.share(TWO, ['page']);
  await f.request('/api/me/page', { member: TWO, method: 'POST', body: { readme: `![robot](${PICTURE})`, visibility: 'sqs', revision: 0 } });
  const key = await guestMemberKey(TWO, f.env.SESSION_SECRET);
  const person = await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key });
  const src = /"src":"(\/gimg\/[^"]+)"/.exec(person.text)?.[1];
  assert.ok(src, person.text);
  assert.doesNotMatch(person.text, /\/img\//);
  assert.equal((await f.asGuest(cookie, src)).status, 200);

  // No session, a member session, or a tampered address: nothing.
  assert.equal((await f.request(src, { member: null })).status, 401);
  assert.equal((await f.request(src, { member: TWO })).status, 401);
  assert.equal((await f.asGuest(cookie, src.replace(/\/([A-Za-z0-9_-])([A-Za-z0-9_-]{42})\//, (m, a, b) => '/' + (a === 'A' ? 'B' : 'A') + b + '/'))).status, 404);

  // The member stops sharing their page: the same address stops working.
  await f.share(TWO, ['launches']);
  assert.equal((await f.asGuest(cookie, src)).status, 404);
  await f.share(TWO, ['page']);
  assert.equal((await f.asGuest(cookie, src)).status, 200);
  // A moderator hides the README.
  await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'hide', kind: 'page', id: await profileKey(TWO) } });
  assert.equal((await f.asGuest(cookie, src)).status, 404);
  await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'restore', kind: 'page', id: await profileKey(TWO) } });
  assert.equal((await f.asGuest(cookie, src)).status, 200);
  // "Only you".
  await f.request('/api/me/page', { member: TWO, method: 'POST', body: { readme: `![robot](${PICTURE})`, visibility: 'private', revision: 1 } });
  assert.equal((await f.asGuest(cookie, src)).status, 404);
  await f.request('/api/me/page', { member: TWO, method: 'POST', body: { readme: `![robot](${PICTURE})`, visibility: 'sqs', revision: 2 } });
  assert.equal((await f.asGuest(cookie, src)).status, 200);
  // The guest is suspended: their session is gone before anything else is looked at.
  await f.act(MOD, { action: 'suspend', id, suspended: true });
  assert.equal((await f.asGuest(cookie, src)).status, 401);
});

test('launch pictures for guests follow the launch and its sharing', async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }));
  const { cookie } = await guestIn(f);
  await f.share(TWO, ['launches']);
  const launch = (await f.request('/api/me/launches', { member: TWO, method: 'POST', body: { title: 'Arm', body: `![arm](${PICTURE})`, requestId: randomUUID() } })).body.launch;
  const full = await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(launch.id) });
  const src = /"src":"(\/gimg\/[^"]+)"/.exec(full.text)?.[1];
  assert.ok(src, full.text);
  assert.equal((await f.asGuest(cookie, src)).status, 200);
  await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'hide', kind: 'launch', id: launch.id } });
  assert.equal((await f.asGuest(cookie, src)).status, 404);
});

test('/img/ and /avatar/ stay for members only', async (t) => {
  const f = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }));
  const { cookie } = await guestIn(f);
  await f.request('/api/me/page', { member: TWO, method: 'POST', body: { readme: `![robot](${PICTURE})`, visibility: 'sqs', revision: 0 } });
  const page = await f.request('/api/profile', { member: THREE, query: { key: await profileKey(TWO) } });
  const src = /"src":"(\/img\/[^"]+)"/.exec(page.text)?.[1];
  assert.ok(src);
  assert.equal((await f.request(src, { member: THREE })).status, 200);
  assert.equal((await f.request(src, { cookie })).status, 401);
  f.sqlite.prepare("INSERT INTO member_avatars VALUES (?, ?, ?, '2026-12-01')").run(TWO, await profileKey(TWO), 'b'.repeat(32));
  const avatar = '/avatar/' + await profileKey(TWO) + '/' + 'b'.repeat(32);
  assert.equal((await f.request(avatar, { cookie })).status, 401);
  assert.equal((await f.request(avatar, { member: THREE })).status, 200);
});

// ---------- reach-outs ----------

test('letting guests reach you needs your page shared, and every rule holds as the request is written', async (t) => {
  const f = await fixture(t);
  const { cookie, id } = await guestIn(f);
  assert.equal((await f.share(TWO, ['reach'])).status, 400);
  assert.equal((await f.share(TWO, ['page', 'reach'])).status, 200);
  const key = await guestMemberKey(TWO, f.env.SESSION_SECRET);
  const reach = (body = 'Hi, I invest in robots.') => f.guestAct(cookie, { action: 'reach', key, body, requestId: randomUUID() });

  // Two at once: only one open request gets in.
  const both = await Promise.all([reach(), reach()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(count(f, 'guest_reachouts'), 1);
  assert.equal((await f.request('/api/guests', { member: TWO })).body.pendingGuestCount, 1);
  assert.equal((await f.request('/api/network', { member: TWO })).body.pendingGuestCount, 1);

  // Declined: the guest cannot ask this member again.
  const reachoutId = f.sqlite.prepare('SELECT id FROM guest_reachouts').get().id;
  const declined = await f.act(TWO, { action: 'answer', id: reachoutId, accept: false });
  assert.equal(declined.body.reachout.status, 'declined');
  assert.equal((await reach('Please reconsider.')).status, 404);
  assert.equal(count(f, 'guest_reachouts'), 1);

  // A member who stops sharing their page cannot be reached even if 'reach' is still stored.
  await f.share(THREE, ['page', 'reach']);
  f.sqlite.prepare(`UPDATE guest_sharing SET shares = '["reach"]' WHERE member_id = ?`).run(THREE);
  const three = await guestMemberKey(THREE, f.env.SESSION_SECRET);
  assert.equal((await f.guestAct(cookie, { action: 'reach', key: three, body: 'Hi', requestId: randomUUID() })).status, 404);

  // At most ten open requests.
  for (let i = 0; i < MAX_OPEN_REACHOUTS; i++) {
    f.sqlite.prepare("INSERT INTO guest_reachouts (guest_id, member_id, request_id, body, created) VALUES (?, ?, ?, 'x', 1)").run(id, 'm' + i, 'r' + i);
  }
  await f.share(FOUR, ['page', 'reach']);
  const four = await guestMemberKey(FOUR, f.env.SESSION_SECRET);
  assert.equal((await f.guestAct(cookie, { action: 'reach', key: four, body: 'Hi', requestId: randomUUID() })).status, 429);
  // And the partial unique index stands behind the check.
  assert.throws(() => f.sqlite.prepare("INSERT INTO guest_reachouts (guest_id, member_id, request_id, body, created) VALUES (?, 'm0', 'again', 'x', 1)").run(id));
});

test('a member accepts with a reply, can always take the reply back, and can block', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  await f.share(TWO, ['page', 'reach']);
  await f.share(THREE, ['page', 'reach']);
  const reach = async (memberId) => f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(memberId, f.env.SESSION_SECRET), body: 'Hi', requestId: randomUUID() });
  const asked = await reach(TWO);
  const shown = (await f.request('/api/guests', { member: TWO })).body.reachouts;
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].guest, { name: 'Dana Reyes', firm: 'Northbeam', kind: 'investor' });
  assert.equal(shown[0].guestId, undefined);
  assert.equal((await f.act(TWO, { action: 'answer', id: asked.body.reachout.id, accept: true, reply: '' })).status, 400);
  // Only the member it was sent to can answer.
  assert.equal((await f.act(THREE, { action: 'answer', id: asked.body.reachout.id, accept: true, reply: 'me@x.test' })).status, 404);
  const accepted = await f.act(TWO, { action: 'answer', id: asked.body.reachout.id, accept: true, reply: 'two@example.test' });
  assert.equal(accepted.body.reachout.reply, 'two@example.test');
  let mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body.reachouts;
  assert.equal(mine[0].reply, 'two@example.test');
  assert.equal(mine[0].author, 'Two');

  assert.equal((await f.act(THREE, { action: 'retract-reply', id: asked.body.reachout.id })).status, 404);
  const retracted = await f.act(TWO, { action: 'retract-reply', id: asked.body.reachout.id });
  assert.equal(retracted.status, 200);
  assert.equal(retracted.body.reachout.retracted, true);
  mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body.reachouts;
  assert.equal(mine[0].reply, undefined);
  assert.equal(mine[0].retracted, true);
  assert.doesNotMatch(JSON.stringify(mine), /two@example/);

  const toThree = await reach(THREE);
  const blocked = await f.act(THREE, { action: 'answer', id: toThree.body.reachout.id, accept: false, block: true });
  assert.equal(blocked.body.reachout.status, 'blocked');
  assert.equal((await reach(THREE)).status, 404);
});

// ---------- the board ----------

test('openings: at most three, and a member’s interest note can be deleted even after the post closes', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  const open = (title) => f.guestAct(cookie, { action: 'open', kind: 'role', title, body: 'Hiring an intern.', requestId: randomUUID() });
  const posted = [];
  for (let i = 0; i < MAX_OPENINGS; i++) posted.push((await open('Role ' + i)).body.opening.id);
  assert.equal((await open('One too many')).status, 400);
  assert.equal(count(f, 'guest_openings'), MAX_OPENINGS);

  const board = (await f.request('/api/guests', { member: THREE })).body.board;
  assert.equal(board.length, MAX_OPENINGS);
  assert.equal(board[0].guestId, undefined);
  const target = posted[0];
  assert.equal((await f.act(THREE, { action: 'interest', id: target, interested: true, note: 'three@example.test' })).status, 200);
  let mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body.openings.find((o) => o.id === target);
  assert.equal(mine.interest[0].note, 'three@example.test');
  assert.equal(mine.interest[0].author, 'Three');
  // Another member sees only how many are interested.
  const seen = (await f.request('/api/guests', { member: FOUR })).body.board.find((o) => o.id === target);
  assert.equal(seen.interested, 1);
  assert.equal(seen.note, undefined);

  assert.equal((await f.guestAct(cookie, { action: 'close', id: target })).status, 200);
  // Closed: no new interest, but the note is still listed for its writer and can be deleted.
  assert.equal((await f.act(FOUR, { action: 'interest', id: target, interested: true, note: 'four' })).status, 404);
  assert.equal((await f.request('/api/guests', { member: THREE })).body.interest[0].closed, true);
  assert.equal((await f.act(THREE, { action: 'interest', id: target, interested: false })).status, 200);
  assert.equal(count(f, 'opening_interest'), 0);
  mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body.openings.find((o) => o.id === target);
  assert.deepEqual(mine.interest, []);
  // Closing made room for another.
  assert.equal((await open('Next role')).status, 200);
});

// ---------- reports and moderation ----------

test('members report guest reach-outs and openings; moderators see and hide them', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  await f.share(TWO, ['page', 'reach']);
  const asked = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(TWO, f.env.SESSION_SECRET), body: 'Buy my course!', requestId: randomUUID() });
  const opening = await f.guestAct(cookie, { action: 'open', kind: 'other', title: 'Spam', body: 'Click here.', requestId: randomUUID() });
  const report = (member, kind, id) => f.request('/api/me/reports', { member, method: 'POST', body: { kind, id, reason: 'spam' } });

  // Only the member it was sent to saw the reach-out, so only they can report it.
  assert.equal((await report(THREE, 'guest-reachout', asked.body.reachout.id)).status, 404);
  assert.equal((await report(TWO, 'guest-reachout', asked.body.reachout.id)).status, 200);
  assert.equal((await report(THREE, 'guest-opening', opening.body.opening.id)).status, 200);

  const queue = (await f.request('/api/organizer', { member: MOD })).body;
  const kinds = queue.reports.map((r) => r.kind).sort();
  assert.deepEqual(kinds, ['guest-opening', 'guest-reachout']);
  for (const item of queue.reports) {
    assert.equal(item.author, 'Dana Reyes');
    assert.ok(item.url.startsWith('/guests#'));
  }
  assert.ok(queue.kinds.includes('guest-reachout'));

  assert.equal((await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'hide', kind: 'guest-opening', id: opening.body.opening.id } })).status, 200);
  assert.equal((await f.request('/api/guests', { member: THREE })).body.board.length, 0);
  assert.equal((await f.act(THREE, { action: 'interest', id: opening.body.opening.id, interested: true, note: 'x' })).status, 404);
  // The guest still sees their own post, marked hidden.
  assert.equal((await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body.openings[0].hidden, true);
});

test('removing a guest deletes everything they left, including reports about it', async (t) => {
  const f = await fixture(t);
  const { cookie, id } = await guestIn(f);
  await f.share(TWO, ['page', 'reach']);
  const asked = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(TWO, f.env.SESSION_SECRET), body: 'Hi', requestId: randomUUID() });
  const opening = await f.guestAct(cookie, { action: 'open', kind: 'role', title: 'Role', body: 'x', requestId: randomUUID() });
  await f.act(THREE, { action: 'interest', id: opening.body.opening.id, interested: true, note: 'me' });
  await f.request('/api/me/reports', { member: TWO, method: 'POST', body: { kind: 'guest-reachout', id: asked.body.reachout.id, reason: 'spam' } });
  assert.equal((await f.act(MOD, { action: 'remove', id })).status, 200);
  for (const table of ['guests', 'guest_cosigns', 'guest_reachouts', 'guest_openings', 'opening_interest', 'reports']) assert.equal(count(f, table), 0, table);
});

test('saving what you share refuses kinds that do not exist and erased members', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.share(TWO, ['playbooks'])).status, 400);
  assert.equal((await f.share(TWO, ['page'], 'yes')).status, 400);
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run(TWO);
  await saveGuestSharing(f.db, TWO, { shares: ['page'], age: false });
  assert.equal(count(f, 'guest_sharing'), 0);
});

test('guests cannot erase evidence of reported posts, blocked status stays masked, hidden reach-outs clear badges, and /gimg/ hides upstream URLs with no-store', async (t) => {
  const f = await fixture(t);
  const { cookie } = await guestIn(f);
  await f.share(TWO, ['page', 'reach']);
  // Credentialed site URL is rejected.
  const badSite = await f.act(TWO, { action: 'nominate', name: 'Bad', firm: '', kind: 'mentor', looking: 'Help', site: 'https://user:pass@evil.example/', requestId: randomUUID() });
  assert.equal(badSite.status, 400);

  // Reported opening cannot be deleted (closed instead) and reported reach-out cannot be withdrawn.
  const asked = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(TWO, f.env.SESSION_SECRET), body: 'Spam!', requestId: randomUUID() });
  const opening = await f.guestAct(cookie, { action: 'open', kind: 'other', title: 'Bad post', body: 'Details', requestId: randomUUID() });
  assert.equal((await f.request('/api/me/reports', { member: TWO, method: 'POST', body: { kind: 'guest-reachout', id: asked.body.reachout.id, reason: 'spam' } })).status, 200);
  assert.equal((await f.request('/api/me/reports', { member: THREE, method: 'POST', body: { kind: 'guest-opening', id: opening.body.opening.id, reason: 'spam' } })).status, 200);
  assert.equal((await f.guestAct(cookie, { action: 'withdraw', id: asked.body.reachout.id })).status, 409);
  const del = await f.guestAct(cookie, { action: 'delete', id: opening.body.opening.id });
  assert.equal(del.status, 200);
  assert.equal(del.body.closed, true);
  assert.equal(count(f, 'reports'), 2);

  // Hiding the reach-out clears pendingGuestCount.
  assert.equal((await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'hide', kind: 'guest-reachout', id: asked.body.reachout.id } })).status, 200);
  assert.equal((await f.request('/api/guests', { member: TWO })).body.pendingGuestCount, 0);

  // Blocking a guest masks status as 'declined' on the guest's side.
  await f.share(THREE, ['page', 'reach']);
  const asked2 = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(THREE, f.env.SESSION_SECRET), body: 'Hey', requestId: randomUUID() });
  assert.equal((await f.act(THREE, { action: 'answer', id: asked2.body.reachout.id, accept: false, block: true })).status, 200);
  const mine = (await f.asGuest(cookie, '/api/guest/view', { tab: 'mine' })).body;
  const matched = mine.reachouts.find((r) => r.id === asked2.body.reachout.id);
  assert.equal(matched.status, 'declined');

  // Guest image paths carry opaque SHA-256 refs (never the upstream URL) and respond with Cache-Control: no-store.
  const imgUrl = 'https://secret-host.example/private-bucket/pic.png';
  await f.request('/api/me/page', { member: TWO, method: 'POST', body: { readme: `![pic](${imgUrl})`, visibility: 'sqs', revision: 0 } });
  const page = (await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key: await guestMemberKey(TWO, f.env.SESSION_SECRET) })).body;
  const gimg = page.person.tree[0].c[0].a.src;
  assert.match(gimg, /^\/gimg\//);
  const decodedPayload = Buffer.from(gimg.split('/')[4], 'base64url').toString('utf8');
  assert.ok(!decodedPayload.includes('secret-host.example'), 'upstream URL must not appear in /gimg/ payload');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { status: 200, headers: { 'Content-Type': 'image/png' } });
  try {
    const res = await worker.fetch(new Request('https://catalog.test' + gimg, { headers: { Cookie: cookie } }), f.env, { waitUntil() {} });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  } finally { globalThis.fetch = origFetch; }
});

test('Round 2 hardening: no cosign-to-hijack, role-loss revocation, omitted mods refused, evidence survives uncosign, launch detail hides unshared projects, blocked retry masked, retraction survives suspension', async (t) => {
  const f = await fixture(t);
  const { id, cookie } = await guestIn(f);

  // 1. Random member cosigning an already-approved guest CANNOT mint a link.
  assert.equal((await f.act(THREE, { action: 'cosign', id })).status, 200);
  assert.equal((await f.act(THREE, { action: 'link', id })).status, 403);
  assert.equal((await f.act(THREE, { action: 'uncosign', id })).status, 200);

  // 2. Approving moderator losing CATALOG_ROLES immediately ends guest access.
  const origRoles = f.env.CATALOG_ROLES;
  f.env.CATALOG_ROLES = JSON.stringify({});
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  assert.equal((await f.act(ONE, { action: 'link', id })).status, 400);
  f.env.CATALOG_ROLES = origRoles;
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 200);

  // 3. Omitted moderator cannot suspend, remove, or link a guest.
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run(MOD);
  assert.equal((await f.act(MOD, { action: 'suspend', id, suspended: true })).status, 403);
  assert.equal((await f.act(MOD, { action: 'remove', id })).status, 403);
  assert.equal((await f.act(MOD, { action: 'link', id })).status, 403);
  f.sqlite.prepare('DELETE FROM catalog_omissions').run();

  // 4. Launch detail strips project, projectId, and links when page sharing is off.
  const proj = await f.request('/api/me/projects', { member: TWO, method: 'POST', body: { title: 'Secret Project', description: 'Private', links: ['https://secret.example/'], requestId: randomUUID() } });
  const launch = await f.request('/api/me/launches', { member: TWO, method: 'POST', body: { title: 'Public Launch', tagline: 'Shipped', body: 'Hello world', projectId: proj.body.projects[0].id, requestId: randomUUID() } });
  await f.share(TWO, ['launches']);
  const detail = (await f.asGuest(cookie, '/api/guest/item', { kind: 'launch', id: String(launch.body.launch.id) })).body;
  assert.equal(detail.launch.project, undefined);
  assert.equal(detail.launch.projectId, undefined);
  assert.equal(detail.launch.links, undefined);

  // 5. Blocked status stays masked on idempotent requestId replay, and declined->blocked preserves answered timestamp.
  await f.share(THREE, ['page', 'reach']);
  const reqUuid = randomUUID();
  const asked = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(THREE, f.env.SESSION_SECRET), body: 'Reach out', requestId: reqUuid });
  await f.act(THREE, { action: 'answer', id: asked.body.reachout.id, accept: false });
  const answeredAt = f.sqlite.prepare('SELECT answered FROM guest_reachouts WHERE id = ?').get(asked.body.reachout.id).answered;
  await f.act(THREE, { action: 'answer', id: asked.body.reachout.id, accept: false, block: true });
  assert.equal(f.sqlite.prepare('SELECT answered FROM guest_reachouts WHERE id = ?').get(asked.body.reachout.id).answered, answeredAt);
  const replayed = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(THREE, f.env.SESSION_SECRET), body: 'Reach out', requestId: reqUuid });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.body.reachout.status, 'declined');

  // 6. Accepted reply remains visible to member for retraction even after guest is suspended; hidden opening title is masked.
  await f.share(TWO, ['page', 'reach']);
  const asked2 = await f.guestAct(cookie, { action: 'reach', key: await guestMemberKey(TWO, f.env.SESSION_SECRET), body: 'Chat?', requestId: randomUUID() });
  await f.act(TWO, { action: 'answer', id: asked2.body.reachout.id, accept: true, reply: 'email me at two@example.com' });
  const opening = await f.guestAct(cookie, { action: 'open', kind: 'other', title: 'Secret Offensive Title', body: 'Body', requestId: randomUUID() });
  await f.act(THREE, { action: 'interest', id: opening.body.opening.id, interested: true, note: 'my note' });
  await f.request('/api/me/reports', { member: THREE, method: 'POST', body: { kind: 'guest-opening', id: opening.body.opening.id, reason: 'spam' } });
  await f.request('/api/mod/actions', { member: MOD, method: 'POST', body: { action: 'hide', kind: 'guest-opening', id: opening.body.opening.id } });
  const interestAfterHide = (await f.request('/api/guests', { member: THREE })).body.interest;
  assert.equal(interestAfterHide[0].title, 'Hidden post');

  // 7. Last cosigner withdrawing does NOT destroy open report/hide evidence; guest is suspended & signed out, member still sees accepted reply to retract it.
  await f.act(TWO, { action: 'uncosign', id });
  const lastOut = await f.act(ONE, { action: 'uncosign', id });
  assert.equal(lastOut.status, 200);
  assert.equal(lastOut.body.removed, undefined);
  assert.equal(lastOut.body.guest.active, false);
  assert.equal(f.guestRow(id).suspended, 1);
  assert.equal(count(f, 'reports'), 1);
  assert.equal((await f.asGuest(cookie, '/api/guest/me')).status, 401);
  const memberReachouts = (await f.request('/api/guests', { member: TWO })).body.reachouts;
  assert.ok(memberReachouts.some((r) => r.id === asked2.body.reachout.id && r.reply === 'email me at two@example.com'));
  assert.equal((await f.act(TWO, { action: 'retract-reply', id: asked2.body.reachout.id })).status, 200);
});

test('Final clean-pass hardening: invalid interest id returns 400, ex-nominator uncosign replay is a no-op, stale approval can be replaced, @handle is masked, and retained-only members cannot nominate', async (t) => {
  const f = await fixture(t);
  const { id, cookie } = await guestIn(f);

  // Invalid interest opening id returns 400 (never binds NaN to D1).
  assert.equal((await f.act(TWO, { action: 'interest', id: 'not-a-number', interested: true, note: 'hi' })).status, 400);
  assert.equal((await f.act(TWO, { action: 'interest', id: null, interested: true, note: 'hi' })).status, 400);

  // Ex-nominator who already withdrew cannot replay uncosign to kill a live guest session.
  await f.act(ONE, { action: 'uncosign', id });
  const fresh = await f.enter((await f.act(MOD, { action: 'link', id })).body.url);
  assert.equal((await f.asGuest(fresh.cookie, '/api/guest/me')).status, 200);
  const replay = await f.act(ONE, { action: 'uncosign', id });
  assert.equal(replay.status, 200);
  assert.equal((await f.asGuest(fresh.cookie, '/api/guest/me')).status, 200);

  // When an approving moderator loses their role, another moderator sees approved=false and can directly re-approve.
  f.env.CATALOG_ROLES = JSON.stringify({ [THREE]: { flair: 'Moderator', group: 'mod' } });
  const beforeReapprove = (await f.request('/api/guests', { member: THREE })).body.guests.find((g) => g.id === id);
  assert.equal(beforeReapprove.approved, false);
  assert.equal(beforeReapprove.active, false);
  const reapproved = await f.act(THREE, { action: 'approve', id });
  assert.equal(reapproved.status, 200);
  assert.equal(reapproved.body.guest.approved, true);
  assert.equal(reapproved.body.guest.active, true);
  const fresh2 = await f.enter((await f.act(THREE, { action: 'link', id })).body.url);
  assert.equal((await f.asGuest(fresh2.cookie, '/api/guest/me')).status, 200);

  // @-prefixed display name matching Discord handle is masked as 'SQS member'.
  f.doc.students.find((s) => s.id === TWO).name = '@two_handle';
  await f.share(TWO, ['page']);
  const people = (await f.asGuest(fresh2.cookie, '/api/guest/view', { tab: 'people' })).body.people;
  assert.equal(people[0].author, 'SQS member');

  // A retained-only unlisted member can clear sharing/retract, but cannot nominate or cosign.
  const idx = f.doc.students.findIndex((s) => s.id === TWO);
  const [removedMember] = f.doc.students.splice(idx, 1);
  assert.equal((await f.request('/api/guests', { member: TWO })).body.canNominate, false);
  assert.equal((await f.nominate(TWO, { name: 'Blocked' })).status, 403);
  assert.equal((await f.share(TWO, ['page'])).status, 403);
  assert.equal((await f.share(TWO, [])).status, 200);
  f.doc.students.splice(idx, 0, removedMember);
  assert.ok(cookie);
});

test('corrupt sharing grants no access, including when a reach-out is written', async t => {
  const f = await fixture(t);
  const { cookie, id } = await guestIn(f);
  await f.share(ONE, ['page', 'reach'], true);
  await f.share(TWO, ['page']);
  const key = await guestMemberKey(ONE, f.env.SESSION_SECRET);
  for (const raw of ['{', 'null', '{"x":"page","y":"reach"}', '["page","reach",false]', '["page","reach","bad"]']) {
    f.sqlite.prepare('UPDATE guest_sharing SET shares = ? WHERE member_id = ?').run(raw, ONE);
    const people = await f.asGuest(cookie, '/api/guest/view');
    assert.equal(people.status, 200);
    assert.deepEqual(people.body.people.map(row => row.author), ['Two']);
    assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).status, 404);
    const attempt = await createReachout(f.db, id, ONE, { body: 'Example', requestId: randomUUID() });
    assert.equal(attempt.status, 404);
    assert.equal(count(f, 'guest_reachouts'), 0);
  }
  f.sqlite.prepare(`UPDATE guest_sharing SET shares = '["page"]', age = 2 WHERE member_id = ?`).run(ONE);
  const item = await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key });
  assert.equal(item.body.person.age, undefined);
  f.sqlite.prepare("INSERT INTO member_pages(member_id, visibility) VALUES (?, 'broken')").run(ONE);
  assert.equal((await f.asGuest(cookie, '/api/guest/item', { kind: 'person', key })).status, 404);
});

test('bad cosigner aggregates confer neither cosigner privileges nor guest admission', async () => {
  for (const raw of ['{', '{}', 'null', JSON.stringify(ONE), JSON.stringify([ONE, null])]) {
    const db = { prepare() { return { bind() { return this; }, async first() {
      return { id: 1, last_seen: Date.now(), approved_valid: 1, approved_by: MOD, cosigners: raw };
    } }; } };
    const row = await guestFor(db, 1, ONE);
    assert.deepEqual(row.cosigners, []);
    assert.equal(row.cosigned, undefined);
    assert.equal(admitted(await activeGuest(db, 1, 1), new Map([[ONE, {}]])), false);
  }
});
