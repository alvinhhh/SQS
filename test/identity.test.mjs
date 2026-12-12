// Role flairs, the Academy team, and Discord profile pictures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { ROLES, canOrganize, flairOf, isModerator, isStaffEntry, roleOf, rolesFor } from '../roles.js';
import { listView, listedMembers } from '../public-view.js';
import { saveAvatar } from '../member-avatars.js';

const origin = 'https://catalog.test';
const ALVIN = '100000000000000001';
const JB = '100000000000000002';
const AMIT = '100000000000000003';
const ZELDA = '100000000000000004';
const GAGAN = '100000000000000005';
const HASH = 'a'.repeat(32);

const configured = rolesFor({ CATALOG_ROLES: JSON.stringify({
  [ALVIN]: { flair: 'Creator', group: 'mod' }, [JB]: { flair: 'Contributor', group: 'mod' },
  [AMIT]: { flair: 'Guide · Server owner', group: 'staff' }, [ZELDA]: { flair: 'Guide', group: 'staff' },
  [GAGAN]: { flair: 'CEO, The Academy', group: 'staff' }
}) });

test('configured roles: two catalog moderators and three Academy staff, all of whom moderate', () => {
  assert.equal(ROLES.size, 0);
  for (const id of [ALVIN, JB]) {
    assert.equal(isModerator(id, configured), true);
    assert.equal(canOrganize(id, configured), true);
    assert.equal(isStaffEntry({ id }, configured), false);
    assert.equal(flairOf(id, configured).mod, true);
  }
  for (const id of [AMIT, ZELDA, GAGAN]) {
    assert.equal(isModerator(id, configured), true);
    assert.equal(canOrganize(id, configured), true);
    assert.equal(isStaffEntry({ id }, configured), true);
    assert.equal(flairOf(id, configured).staff, true);
  }
  assert.equal(roleOf(ALVIN, configured).flair, 'Creator');
  assert.equal(roleOf(JB, configured).flair, 'Contributor');
  assert.equal(roleOf(AMIT, configured).flair, 'Guide · Server owner');
  assert.equal(roleOf(ZELDA, configured).flair, 'Guide');
  assert.equal(roleOf(GAGAN, configured).flair, 'CEO, The Academy');
  // Everyone else has no role, and the operator's "Academy Staff" badge still marks staff.
  assert.equal(roleOf('42'), null);
  assert.equal(canOrganize('42'), false);
  assert.deepEqual(flairOf('42'), {});
  assert.equal(isStaffEntry({ id: '42', badge: ' academy staff ' }), true);
  assert.equal(isStaffEntry({ id: '42', badge: 'Volunteer' }), false);
});

test('only the local preview replaces the roles, and only with mod or staff groups', () => {
  assert.equal(rolesFor({}), ROLES);
  assert.equal(rolesFor({ CATALOG_ROLES: 'malformed' }).size, 0);
  assert.equal(rolesFor({ PREVIEW_ROLES: 'x' }), ROLES);
  const roles = rolesFor({ PREVIEW_ROLES: { 7: { flair: 'Guide', group: 'staff' }, 8: { flair: 'Root', group: 'admin' } } });
  assert.equal(roleOf('7', roles).flair, 'Guide');
  assert.equal(roleOf('8', roles), null);
});

const student = (id, name, posted, more = {}) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted, ...more });

test('Academy staff appear in the main directory with their flairs and are ranked like everyone else', () => {
  const peers = ['11', '12', '13', '14', '15', '16'];
  const doc = { students: [
    student('10', 'Viewer', '2026-01-10', { matches: [ZELDA, ...peers, GAGAN] }),
    ...peers.map((id, i) => student(id, 'Peer' + i, '2026-01-0' + (i + 1))),
    student(ZELDA, 'Zelda', '2026-01-09'),
    student(GAGAN, 'Gagan', '2026-01-08'),
    student(JB, 'JB', '2026-01-07'),
  ] };
  const page = listView(doc, { id: '10' }, {}, new Map(), configured).build();
  assert.deepEqual(page.team, []);
  assert.equal(listView(doc, { id: '10' }, { q: 'Zelda', sort: 'new' }, new Map(), configured).build().matched, 1);
  assert.equal(page.total, 10);
  // "For you": the viewer first, then their ranking, staff included where it puts them. Top 5 too.
  assert.equal(page.sort, 'you');
  assert.deepEqual(page.entries.slice(0, 9).map((p) => p.name), ['Viewer', 'Zelda', 'Peer0', 'Peer1', 'Peer2', 'Peer3', 'Peer4', 'Peer5', 'Gagan']);
  assert.equal(page.entries[1].staff, true);
  assert.equal(page.entries[1].flair, 'Guide');
  assert.deepEqual(page.top5.peers.map((p) => p.name), ['Zelda', 'Peer0', 'Peer1', 'Peer2', 'Peer3']);
  // In the other orders staff stay right in the register with their flair.
  const newest = listView(doc, { id: '10' }, { sort: 'new' }, new Map(), configured).build().entries;
  assert.ok(newest.some((p) => p.name === 'Zelda' && p.staff && p.flair === 'Guide'));
  assert.ok(newest.some((p) => p.name === 'Gagan' && p.staff && p.flair === 'CEO, The Academy'));
  // A moderator stays in the list, with their flair.
  const jb = page.entries.find((p) => p.name === 'JB');
  assert.deepEqual([jb.flair, jb.mod, jb.staff], ['Contributor', true, undefined]);
  // A staff member sees their own entry in the list, where they can edit it.
  const own = listView(doc, { id: ZELDA }, {}, new Map(), configured).build();
  assert.equal(own.entries[0].name, 'Zelda');
  assert.equal(own.entries[0].you, true);
  assert.deepEqual(own.team, []);
});

test('bylines carry the flair, but never a Discord ID', () => {
  const doc = { students: [student(ZELDA, 'Zelda', '2026-01-01'), student('42', 'One', '2026-01-02')] };
  const members = listedMembers(doc, { id: '42' }, configured, new Map([['42', '/avatar/' + 'b'.repeat(64) + '/' + HASH]]));
  assert.deepEqual(members.get(ZELDA).identity, { flair: 'Guide', staff: true });
  assert.deepEqual(members.get('42').identity, { avatar: '/avatar/' + 'b'.repeat(64) + '/' + HASH });
  assert.doesNotMatch(JSON.stringify([...members.values()]), new RegExp(ZELDA));
});

// Two members with entries (42 and the moderator JB) and one signed-in member without (99).
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { optOut: [], students: [student('42', 'One', '2026-11-01'), student(JB, 'JB', '2026-11-02')] };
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
  async function request(path, { member = '42', method = 'GET', body, query, accept } = {}) {
    const response = await worker.fetch(new Request(origin + path, { method, headers: {
      'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin',
      ...(member ? { Cookie: cookie(member) } : {}),
      ...(accept ? { Accept: accept } : {}),
      ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
    return response;
  }
  return { sqlite, db, doc, env, request };
}

test('the Contributor badge follows a member across the catalog without granting a role', async (t) => {
  const f = await fixture(t);
  f.doc.students[0].badge = 'Contributor';
  f.doc.students[1].badge = 'Another badge';
  const directory = await (await f.request('/api/directory', { query: { q: 'contributor' } })).json();
  assert.equal(directory.matched, 1);
  assert.equal(directory.entries[0].name, 'One');
  assert.equal(directory.entries[0].flair, 'Contributor');
  assert.equal(directory.entries[0].mod, undefined);
  assert.equal(directory.entries[0].staff, undefined);
  assert.equal(directory.organizer, undefined);
  assert.equal((await f.request('/api/organizer')).status, 403);

  const key = await profileKey('42');
  const profile = await (await f.request('/api/profile', { member: JB, query: { key } })).json();
  assert.equal(profile.person.flair, 'Contributor');
  const posted = await f.request('/api/me/launches', { method: 'POST', body: { title: 'Ship', body: 'It works.', requestId: randomUUID() } });
  const { launch } = await posted.json();
  assert.equal(launch.authorFlair, 'Contributor');
  assert.equal(launch.authorMod, undefined);
  const comment = await f.request('/api/me/comments', { method: 'POST', body: { kind: 'launch', id: launch.id, text: 'Thanks', requestId: randomUUID() } });
  const [mine] = (await comment.json()).comments;
  assert.equal(mine.authorFlair, 'Contributor');
  assert.equal(mine.authorMod, undefined);
  f.doc.students[0].badge = 'Another badge';
  f.doc.students[1].badge = 'Contributor';
  const people = listedMembers(f.doc, { id: '42' }, new Map([[JB, { group: 'mod', flair: 'Guide' }]]));
  assert.deepEqual(people.get('42').identity, {});
  assert.deepEqual(people.get(JB).identity, { flair: 'Guide', mod: true });
});

// Fakes Discord's sign-in for an account with the given ID and profile picture.
function fakeDiscord(t, user, pictures = {}) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === 'https://discord.com/api/v10/oauth2/token') return Response.json({ access_token: 'token' });
    if (url === 'https://discord.com/api/v10/users/@me/guilds/guild/member') return Response.json({ user, pending: false, roles: [] });
    if (url in pictures) return new Response(pictures[url], { headers: { 'Content-Type': 'image/png' } });
    throw new Error('Unexpected request to ' + url);
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}

async function signIn(f) {
  const start = await worker.fetch(new Request(origin + '/auth/login'), f.env);
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const stateCookie = start.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  return worker.fetch(new Request(`${origin}/auth/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: stateCookie } }), f.env);
}

test('signing in keeps the picture hash of a member with an entry, and forgets it when removed', async (t) => {
  const f = await fixture(t);
  fakeDiscord(t, { id: '42', username: 'one', avatar: HASH });
  assert.equal((await signIn(f)).status, 302);
  const row = f.sqlite.prepare('SELECT member_id, profile_key, avatar FROM member_avatars').get();
  assert.deepEqual({ ...row }, { member_id: '42', profile_key: await profileKey('42'), avatar: HASH });

  // Back to Discord's default picture: nothing is kept.
  globalThis.fetch = async (input) => String(input).endsWith('/oauth2/token') ? Response.json({ access_token: 'token' })
    : Response.json({ user: { id: '42', username: 'one', avatar: null }, pending: false, roles: [] });
  await signIn(f);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_avatars').get().n, 0);
});

test('nothing is kept for someone without an entry, and a bad hash is never kept', async (t) => {
  const f = await fixture(t);
  fakeDiscord(t, { id: '99', username: 'visitor', avatar: HASH });
  assert.equal((await signIn(f)).status, 302);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_avatars').get().n, 0);
  await saveAvatar(f.db, '42', await profileKey('42'), '../../evil');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_avatars').get().n, 0);
});

test('a picture is served through the proxy, to signed-in members only, for the current hash only', async (t) => {
  const f = await fixture(t);
  const key = await profileKey('42');
  await saveAvatar(f.db, '42', key, HASH);
  const discord = `https://cdn.discordapp.com/avatars/42/${HASH}.png?size=128`;
  const calls = fakeDiscord(t, {}, { [discord]: new Uint8Array([1, 2, 3]) });

  const listed = await (await f.request('/api/directory')).json();
  const one = listed.entries.find((p) => p.name === 'One');
  assert.equal(one.avatar, `/avatar/${key}/${HASH}`);
  assert.equal(listed.entries.find((p) => p.name === 'JB').avatar, undefined);
  assert.doesNotMatch(JSON.stringify(listed), /cdn\.discordapp/);

  const picture = await f.request(one.avatar, { member: '99' });
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get('Content-Type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await picture.arrayBuffer())], [1, 2, 3]);
  assert.equal(calls.at(-1).url, discord);
  assert.equal(calls.at(-1).init.headers.Cookie, undefined);

  assert.equal((await f.request(one.avatar, { member: null })).status, 401);
  assert.equal((await f.request(`/avatar/${key}/${'b'.repeat(32)}`)).status, 404);
  assert.equal((await f.request(`/avatar/${'c'.repeat(64)}/${HASH}`)).status, 404);
  // Left out of the catalog: the picture goes too.
  f.sqlite.prepare("INSERT INTO catalog_omissions VALUES ('42')").run();
  assert.equal((await f.request(`/avatar/${key}/${HASH}`)).status, 404);
});

test('launch bylines and comments carry the author\'s flair and picture', async (t) => {
  const f = await fixture(t);
  const key = await profileKey(JB);
  await saveAvatar(f.db, JB, key, HASH);
  const posted = await f.request('/api/me/launches', { member: JB, method: 'POST', body: { title: 'Ship', body: 'It works.', requestId: randomUUID() } });
  assert.equal(posted.status, 200);
  const { launch } = await posted.json();
  assert.deepEqual([launch.authorFlair, launch.authorMod, launch.authorAvatar], ['Contributor', true, `/avatar/${key}/${HASH}`]);

  const feed = await (await f.request('/api/launches')).json();
  assert.equal(feed.launches[0].authorFlair, 'Contributor');
  assert.doesNotMatch(JSON.stringify(feed), new RegExp(JB));

  const comment = await f.request('/api/me/comments', { member: JB, method: 'POST', body: { kind: 'launch', id: launch.id, text: 'Thanks', requestId: randomUUID() } });
  const [mine] = (await comment.json()).comments;
  assert.deepEqual([mine.authorFlair, mine.authorAvatar], ['Contributor', `/avatar/${key}/${HASH}`]);
  const other = await f.request('/api/me/comments', { member: '42', method: 'POST', body: { kind: 'launch', id: launch.id, text: 'Nice', requestId: randomUUID() } });
  const plain = (await other.json()).comments.at(-1);
  assert.equal(plain.authorFlair, undefined);
  assert.ok(!('member_id' in plain));
});

test('an avatar negotiates WebP once, falls back to the same PNG, and respects format opt-outs', async t => {
  const f = await fixture(t);
  const key = await profileKey('42');
  const url = '/avatar/' + key + '/' + HASH;
  await saveAvatar(f.db, '42', key, HASH);
  let support = true;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (address, { signal }) => {
    const webp = address.endsWith('.webp?size=128');
    requests.push({ webp, signal });
    if (webp && !support) return new Response(null, { status: 404 });
    return new Response('picture', { headers: { 'Content-Type': webp ? 'image/webp' : 'image/png' } });
  });
  const first = await f.request(url, { accept: 'image/avif,image/webp,*/*' });
  assert.equal(first.headers.get('Content-Type'), 'image/webp');
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  assert.equal(await first.text(), 'picture');
  support = false;
  const next = await f.request(url, { accept: 'image/webp' });
  assert.equal(next.headers.get('Content-Type'), 'image/png');
  assert.equal(requests[1].signal, requests[2].signal);
  await f.request(url, { accept: 'image/webp;q=0, image/png' });
  await saveAvatar(f.db, '42', key, 'a_' + HASH);
  await f.request('/avatar/' + key + '/a_' + HASH, { accept: 'image/webp' });
  assert.deepEqual(requests.map(r => r.webp), [true, true, false, false, false]);
});
