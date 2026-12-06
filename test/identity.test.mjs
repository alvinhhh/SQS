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
const ALVIN = '1566207705784262830';
const JB = '1433289711388196874';
const AMIT = '1094305756083388416';
const ZELDA = '917885545105997884';
const GAGAN = '769301199346204692';
const HASH = 'a'.repeat(32);

test('the hardcoded roles: two catalog moderators and three Academy staff, all of whom moderate', () => {
  assert.equal(ROLES.size, 5);
  for (const id of [ALVIN, JB]) {
    assert.equal(isModerator(id), true);
    assert.equal(canOrganize(id), true);
    assert.equal(isStaffEntry({ id }), false);
    assert.equal(flairOf(id).mod, true);
  }
  for (const id of [AMIT, ZELDA, GAGAN]) {
    assert.equal(isModerator(id), true);
    assert.equal(canOrganize(id), true);
    assert.equal(isStaffEntry({ id }), true);
    assert.equal(flairOf(id).staff, true);
  }
  assert.equal(roleOf(ALVIN).flair, 'Creator');
  assert.equal(roleOf(JB).flair, 'Contributor');
  assert.equal(roleOf(AMIT).flair, 'Guide · Server owner');
  assert.equal(roleOf(ZELDA).flair, 'Guide');
  assert.equal(roleOf(GAGAN).flair, 'CEO, The Academy');
  // Everyone else has no role, and the operator's "Academy Staff" badge still marks staff.
  assert.equal(roleOf('42'), null);
  assert.equal(canOrganize('42'), false);
  assert.deepEqual(flairOf('42'), {});
  assert.equal(isStaffEntry({ id: '42', badge: ' academy staff ' }), true);
  assert.equal(isStaffEntry({ id: '42', badge: 'Volunteer' }), false);
});

test('only the local preview replaces the roles, and only with mod or staff groups', () => {
  assert.equal(rolesFor({}), ROLES);
  assert.equal(rolesFor({ PREVIEW_ROLES: 'x' }), ROLES);
  const roles = rolesFor({ PREVIEW_ROLES: { 7: { flair: 'Guide', group: 'staff' }, 8: { flair: 'Root', group: 'admin' } } });
  assert.equal(roleOf('7', roles).flair, 'Guide');
  assert.equal(roleOf('8', roles), null);
});

const student = (id, name, posted, more = {}) => ({ id, name, discord: name.toLowerCase(), intro: 'Hi.', subjects: ['AI'], posted, ...more });

test('Academy staff are listed apart, and ranked like everyone else', () => {
  const peers = ['11', '12', '13', '14', '15', '16'];
  const doc = { students: [
    student('10', 'Viewer', '2026-01-10', { matches: [ZELDA, ...peers, GAGAN] }),
    ...peers.map((id, i) => student(id, 'Peer' + i, '2026-01-0' + (i + 1))),
    student(ZELDA, 'Zelda', '2026-01-09'),
    student(GAGAN, 'Gagan', '2026-01-08'),
    student(JB, 'JB', '2026-01-07'),
  ] };
  const page = listView(doc, { id: '10' }).build();
  assert.deepEqual(page.team.map((p) => [p.name, p.flair, p.staff]), [['Gagan', 'CEO, The Academy', true], ['Zelda', 'Guide', true]]);
  assert.equal(page.total, 8);
  assert.equal(page.teamTotal, 2);
  // "For you": the viewer first, then their ranking, staff included where it puts them. Top 5 too.
  assert.equal(page.sort, 'you');
  assert.deepEqual(page.entries.slice(0, 9).map((p) => p.name), ['Viewer', 'Zelda', 'Peer0', 'Peer1', 'Peer2', 'Peer3', 'Peer4', 'Peer5', 'Gagan']);
  assert.equal(page.entries[1].staff, true);
  assert.deepEqual(page.top5.peers.map((p) => p.name), ['Zelda', 'Peer0', 'Peer1', 'Peer2', 'Peer3']);
  // In the other orders staff are only in the team strip.
  assert.ok(listView(doc, { id: '10' }, { sort: 'new' }).build().entries.every((p) => !p.staff));
  // A moderator stays in the list, with their flair.
  const jb = page.entries.find((p) => p.name === 'JB');
  assert.deepEqual([jb.flair, jb.mod, jb.staff], ['Contributor', true, undefined]);
  // The team is shown once, above the first page.
  assert.deepEqual(listView(doc, { id: '10' }, { page: 1 }).build().team, []);
  // A staff member sees their own entry in the list, where they can edit it.
  const own = listView(doc, { id: ZELDA }).build();
  assert.equal(own.entries[0].name, 'Zelda');
  assert.equal(own.entries[0].you, true);
  assert.deepEqual(own.team.map((p) => p.name), ['Gagan']);
});

test('bylines carry the flair, but never a Discord ID', () => {
  const doc = { students: [student(ZELDA, 'Zelda', '2026-01-01'), student('42', 'One', '2026-01-02')] };
  const members = listedMembers(doc, { id: '42' }, ROLES, new Map([['42', '/avatar/' + 'b'.repeat(64) + '/' + HASH]]));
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
    return response;
  }
  return { sqlite, db, env, request };
}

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
