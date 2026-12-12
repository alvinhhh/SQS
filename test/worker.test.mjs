// Tests for the sign-in gate. Discord is faked; nothing here touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { servePicture } from '../image-proxy.js';

const ORIGIN = 'https://catalog.test';
const GUILD = '100000000000000010';
const ROLE = '100000000000000011';
const REAL_DIRECTORY = JSON.stringify({
  updated: '2026-11-28',
  source: { channelUrl: 'https://discord.com/channels/111/222', lastMessageId: '999' },
  optOut: ['3', 'left_by_handle'],
  students: [
    { id: '1', name: 'Older', discord: 'older', age: 17, intro: 'first', subjects: ['Physics'], posted: '2026-09-01', messageIds: ['501', '502'],
      links: [{ label: 'GitHub', url: 'https://example.com/a' }, { label: 'Bad', url: 'javascript:alert(1)' }],
      contact: [{ label: 'Email', value: 'older@example.com' }],
      matches: ['2'] },
    { id: '2', name: 'Newer', discord: 'newer', intro: 'second', subjects: [], posted: '2026-11-01', messageIds: [] },
    { id: '3', name: 'Opted Out', discord: 'gone', intro: 'should never leave the server', posted: '2026-10-01' },
    { id: '4', name: 'Also Out', discord: 'left_by_handle', intro: 'should never leave the server', posted: '2026-10-02' },
  ],
});

function makeEnv(overrides = {}) {
  const assets = {
    '/index.html': '<h1>directory page</h1>',
    '/login.html': '<h1>sign-in page</h1>',
    '/privacy.html': '<h1>privacy page</h1>',
    '/embed.png': 'PNG-BYTES',
    '/demo.json': '{"demo":true,"students":[]}',
  };
  return {
    DISCORD_CLIENT_ID: 'client-id',
    DISCORD_CLIENT_SECRET: 'client-secret',
    DISCORD_GUILD_ID: GUILD,
    SESSION_SECRET: 's'.repeat(40),
    DB: fakeDb(),
    ASSETS: {
      fetch: async (url) => {
        const body = assets[new URL(url).pathname];
        return new Response(body ?? 'missing', { status: body ? 200 : 404 });
      },
    },
    DIRECTORY: { get: async (key) => (key === 'directory' ? REAL_DIRECTORY : null) },
    ...overrides,
  };
}

// Each OAuth `code` stands for a different kind of Discord account.
const ACCOUNTS = {
  member: { status: 200, body: { user: { id: '42', username: 'maya' }, pending: false, roles: ['700', ROLE] } },
  rogue: { status: 200, body: { user: { id: '45', username: 'rogue_member' }, pending: false, roles: ['1578407771467153529'] } },
  norole: { status: 200, body: { user: { id: '44', username: 'visitor' }, pending: false, roles: ['700'] } },
  pending: { status: 200, body: { user: { id: '43', username: 'newbie' }, pending: true } },
  stranger: { status: 404, body: { message: 'Unknown Guild', code: 10004 } },
  ratelimited: { status: 429, body: { message: 'You are being rate limited.' } },
};

function fakeDiscord(t) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = String(input);
    calls.push(url);
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (url === 'https://discord.com/api/v10/oauth2/token') {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('client_id'), 'client-id');
      assert.equal(form.get('client_secret'), 'client-secret');
      assert.equal(form.get('redirect_uri'), ORIGIN + '/auth/callback');
      if (form.get('code') === 'bad-code') return reply(400, { error: 'invalid_grant' });
      return reply(200, { access_token: 'token:' + form.get('code') });
    }
    if (url === `https://discord.com/api/v10/users/@me/guilds/${GUILD}/member`) {
      const account = ACCOUNTS[init.headers.Authorization.replace('Bearer token:', '')];
      return reply(account.status, account.body);
    }
    throw new Error('Unexpected request to ' + url);
  });
  return calls;
}

// A request as the catalog page makes it. Pass `headers` to imitate something else.
// For the data routes, a "?query" written on the path is sent the way the page sends it: in the
// X-Catalog-Query header, never in the address.
function get(env, path, cookies = '', headers = { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin' }) {
  const [address, query] = path.startsWith('/api/') ? path.split('?') : [path];
  return worker.fetch(new Request(ORIGIN + address, {
    headers: { ...headers, ...(query ? { 'X-Catalog-Query': query } : {}), ...(cookies ? { Cookie: cookies } : {}) },
  }), env);
}

// Sends what the page sends when a member saves additions to their own entry.
function post(env, path, body, cookies = '', headers = { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin' }) {
  if (path === '/api/me' && body && typeof body === 'object' && !Array.isArray(body) && !Object.hasOwn(body, 'revision')) {
    const row = env.DB && env.DB.rows && env.DB.rows.get('42');
    body = { ...body, revision: row ? Number(row.revision) || 1 : 0 };
  }
  return worker.fetch(new Request(ORIGIN + path, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', ...(cookies ? { Cookie: cookies } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), env);
}

// A stand-in for the D1 table that holds what members add to their own entries.
function fakeDb() {
  const rows = new Map();
  const revoked = new Map();
  const db = {
    rows,
    revoked,
    unreadable: false,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...given) { values = given; return statement; },
        async run() {
          let changes = 0;
          if (sql.startsWith('INSERT INTO additions')) {
            if (!rows.has(values[0])) {
              rows.set(values[0], { member_id: values[0], links: values[1], contact: values[2], hide: values[3], revision: 1 });
              changes = 1;
            }
          } else if (sql.startsWith('UPDATE additions')) {
            const [links, contact, hide, memberId, expected] = values;
            const row = rows.get(memberId);
            if (row && (Number(row.revision) || 1) === expected) {
              rows.set(memberId, { member_id: memberId, links, contact, hide, revision: expected + 1 });
              changes = 1;
            }
          } else if (sql.startsWith('DELETE FROM additions')) {
            const row = rows.get(values[0]);
            if (row && (values.length === 1 || (Number(row.revision) || 1) === values[1])) {
              rows.delete(values[0]);
              changes = 1;
            }
          } else if (sql.startsWith('INSERT INTO revoked_sessions')) {
            revoked.set(values[0], values[1]);
            changes = 1;
          } else if (sql.startsWith('DELETE FROM revoked_sessions')) {
            for (const [id, expires] of revoked) if (expires <= values[0]) { revoked.delete(id); changes++; }
          }
          return { success: true, meta: { changes } };
        },
        // The stored hide choice of one member, as saveMine reads it when a save does not state one.
        async first() {
          const row = rows.get(values[0]);
          return row ? { hide: row.hide || '[]' } : null;
        },
        async all() {
          if (sql.startsWith('SELECT followee_id FROM follows')) return { results: [] };
          if (sql.includes('FROM catalog_messages') || sql.includes('FROM profile_updates') || sql.includes('FROM member_pages')) return { results: [] };
          if (sql.startsWith('PRAGMA table_info')) {
            return { results: ['member_id', 'links', 'contact', 'revision', 'hide'].map((name) => ({ name })) };
          }
          // Everyone who hides something. `db.unreadable = true` imitates the database being down.
          if (sql.includes("WHERE hide != '[]'")) {
            if (db.unreadable) throw new Error('D1 is unavailable');
            return { results: [...rows.values()].filter((row) => row.hide && row.hide !== '[]').map((row) => ({ member_id: row.member_id, hide: row.hide })) };
          }
          if (sql.includes('FROM revoked_sessions')) {
            return { results: revoked.has(values[0]) && revoked.get(values[0]) > values[1] ? [{ session_id: values[0] }] : [] };
          }
          if (sql.includes('json_each(?)')) values = JSON.parse(values[0]);
          return { results: values.filter((id) => rows.has(id)).map((id) => rows.get(id)) };
        },
      };
      return statement;
    },
  };
  return db;
}

function cookiesFrom(response) {
  return response.headers.getSetCookie()
    .map((line) => line.split(';')[0])
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

// Runs the whole sign-in round trip for the given kind of account.
async function signIn(env, code) {
  const start = await get(env, '/auth/login');
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const response = await get(env, `/auth/callback?code=${code}&state=${encodeURIComponent(state)}`, cookiesFrom(start));
  return { response, cookies: cookiesFrom(response) };
}

test('signed-out visitors only ever get the sign-in page', async () => {
  const env = makeEnv();
  const home = await get(env, '/');
  assert.equal(await home.text(), '<h1>sign-in page</h1>');

  for (const path of ['/api/directory', '/api/entry?key=0&v=x']) {
    const api = await get(env, path);
    assert.equal(api.status, 401, path);
    assert.doesNotMatch(await api.text(), /Older|Newer|first|second/, path);
  }
});

test('a pasted link gets a preview card built from the sign-in page, and nothing more', async () => {
  const assets = { '/login.html': '<meta property="og:image" content="__ORIGIN__/embed.png"><h1>sign-in page</h1>', '/embed.png': 'PNG-BYTES' };
  const env = makeEnv({ ASSETS: { fetch: async (url) => new Response(assets[new URL(url).pathname] ?? 'missing', { status: assets[new URL(url).pathname] ? 200 : 404 }) } });
  const asDiscord = (path) => worker.fetch(new Request(ORIGIN + path, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' } }), env);

  const page = await asDiscord('/');
  assert.match(await page.text(), /content="https:\/\/catalog\.test\/embed\.png"/);
  const image = await asDiscord('/embed.png');
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('Content-Type'), 'image/png');
  // The preview fetcher is treated like any signed-out visitor.
  assert.equal((await asDiscord('/api/directory')).status, 401);
});

test('the privacy policy can be read without signing in', async () => {
  const response = await get(makeEnv(), '/privacy');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<h1>privacy page</h1>');
});

test('files are not reachable directly', async () => {
  const env = makeEnv();
  for (const path of ['/index.html', '/demo.json', '/login.html', '/privacy.html', '/worker.js', '/.dev.vars', '/private/directory.json']) {
    assert.equal((await get(env, path)).status, 404, path);
  }
});

test('the sign-in link asks Discord only for server membership', async () => {
  const start = await get(makeEnv(), '/auth/login');
  assert.equal(start.status, 302);
  const target = new URL(start.headers.get('Location'));
  assert.equal(target.origin + target.pathname, 'https://discord.com/oauth2/authorize');
  assert.equal(target.searchParams.get('client_id'), 'client-id');
  assert.equal(target.searchParams.get('scope'), 'guilds.members.read');
  assert.equal(target.searchParams.get('redirect_uri'), ORIGIN + '/auth/callback');
  assert.match(start.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
});

test('local aliases are sent to localhost, the one address registered with Discord', async () => {
  const env = makeEnv();
  for (const [from, to] of [
    ['http://127.0.0.1:8787/', 'http://localhost:8787/'],
    ['http://127.0.0.1:8787/auth/login', 'http://localhost:8787/auth/login'],
    ['http://[::1]:8787/?denied=failed', 'http://localhost:8787/?denied=failed'],
  ]) {
    const response = await worker.fetch(new Request(from), env);
    assert.equal(response.status, 302, from);
    assert.equal(response.headers.get('Location'), to);
    assert.deepEqual(response.headers.getSetCookie(), []);
  }

  const start = await worker.fetch(new Request('http://localhost:8787/auth/login'), env);
  const target = new URL(start.headers.get('Location'));
  assert.equal(target.searchParams.get('redirect_uri'), 'http://localhost:8787/auth/callback');
});

test('plain http is sent to https, except on a developer\'s own machine', async () => {
  const env = makeEnv();
  const insecure = await worker.fetch(new Request('http://catalog.test/auth/login?x=1'), env);
  assert.equal(insecure.status, 308);
  assert.equal(insecure.headers.get('Location'), 'https://catalog.test/auth/login?x=1');
  assert.deepEqual(insecure.headers.getSetCookie(), []);

  const local = await worker.fetch(new Request('http://localhost:8787/'), env);
  assert.equal(local.status, 200);
  assert.match((await get(env, '/')).headers.get('Strict-Transport-Security'), /max-age=31536000/);
});

test('a server member gets in and sees the directory', async (t) => {
  fakeDiscord(t);
  const env = makeEnv();
  const { response, cookies } = await signIn(env, 'member');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), '/');
  assert.match(cookies, /^sqs_session=/);

  assert.equal(await (await get(env, '/', cookies)).text(), '<h1>directory page</h1>');
  const api = await get(env, '/api/directory', cookies);
  assert.equal(api.status, 200);
  assert.equal(api.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual((await api.json()).entries.map((person) => person.name), ['Newer', 'Older']);
});

test('the list goes out as summaries, trimmed to what the page shows', async (t) => {
  fakeDiscord(t);
  const env = makeEnv();
  const { cookies } = await signIn(env, 'member');
  const text = await (await get(env, '/api/directory', cookies)).text();
  const data = JSON.parse(text);

  // People who opted out, by id or by handle, are removed on the server.
  assert.doesNotMatch(text, /Opted Out|Also Out|should never leave/);
  // No sync bookkeeping, opt-out list, dates or rankings, and no Discord id outside a profile address.
  assert.doesNotMatch(text, /optOut|lastMessageId|posted|2026-|"id"|messageIds|matches/);
  // Contact details are not in the list at all, only whether someone has any.
  assert.doesNotMatch(text, /older@example\.com/);

  assert.equal(data.total, 2);
  assert.equal(data.matched, 2);
  assert.deepEqual(data.subjects, [['Physics', 1]]);
  assert.deepEqual(data.entries[1], {
    key: 1,
    name: 'Older',
    discord: 'older',
    age: 17,
    location: null,
    subjects: ['Physics'],
    excerpt: 'first',
    more: false,
    hit: false,
    links: [{ label: 'GitHub', url: 'https://example.com/a' }],
    introUrl: 'https://discord.com/channels/111/222/501',
    profileUrl: 'https://discord.com/users/1',
    hasContact: true,
  });
  assert.equal(data.entries[0].introUrl, null);
  assert.equal(data.entries[0].profileUrl, 'https://discord.com/users/2');
  assert.equal(data.entries[0].hasContact, false);
});

test('an entry links to the person\'s Discord profile, except your own and ones filed without an id', async (t) => {
  fakeDiscord(t);
  const env = makeEnv({ DIRECTORY: { get: async () => JSON.stringify({ students: [
    { id: '42', name: 'Maya', discord: 'maya', intro: 'x', posted: '2026-11-03' },
    { id: '314159265358979323', name: 'Kenji', discord: 'kenji', intro: 'x', posted: '2026-11-02' },
    { id: 'u:nohandle', name: 'Lukas', discord: 'lukas', intro: 'x', posted: '2026-11-01' },
  ] }) } });
  const { cookies } = await signIn(env, 'member'); // Discord id 42
  const text = await (await get(env, '/api/directory?sort=new', cookies)).text();
  const entries = JSON.parse(text).entries;
  assert.deepEqual(entries.map((person) => [person.name, person.profileUrl]), [
    ['Maya', null], ['Kenji', 'https://discord.com/users/314159265358979323'], ['Lukas', null],
  ]);
  // The viewer's own id is nowhere in what they are sent.
  assert.doesNotMatch(text, /"42"|users\/42/);
});

test('a member is sent the first five of their own ranking for the picture, as names and handles', async (t) => {
  fakeDiscord(t);
  const person = (id, name, extra = {}) => ({ id, name, discord: name.toLowerCase(), intro: 'x', posted: '2026-11-01', ...extra });
  const others = ['Ada', 'Ben', 'Cy', 'Dee', 'Eve', 'Fay', 'Gus'].map((name, i) => person(String(100 + i), name, { matches: ['42'] }));
  const withRanking = (matches, optOut = []) => makeEnv({ DIRECTORY: { get: async () => JSON.stringify({
    optOut, students: [person('42', 'Maya', { discord: 'mayabuilds', matches }), ...others],
  }) } });
  const top5 = async (env, cookies, query = '') => (await (await get(env, '/api/directory' + query, cookies)).json()).top5;

  // Best first; themselves, people who opted out and ids that are not listed are passed over.
  const env = withRanking(['106', '42', '103', '999', '100', '105', '101', '104', '102'], ['105']);
  const { cookies } = await signIn(env, 'member'); // Discord id 42
  const expected = {
    you: 'mayabuilds',
    peers: [{ name: 'Gus', discord: 'gus' }, { name: 'Dee', discord: 'dee' }, { name: 'Ada', discord: 'ada' }, { name: 'Ben', discord: 'ben' }, { name: 'Eve', discord: 'eve' }],
  };
  assert.deepEqual(await top5(env, cookies), expected);
  // It is the same five whatever is being searched for or however the list is ordered.
  assert.deepEqual(await top5(env, cookies, '?sort=az&q=ada'), expected);

  // A ranking of fewer than five makes no picture.
  const short = withRanking(['100', '101', '102', '103']);
  assert.equal(await top5(short, (await signIn(short, 'member')).cookies), null);

  // Someone without an entry has no ranking, and so nothing to make one from.
  const visitor = await signIn(env, 'norole'); // Discord id 44, no entry
  assert.equal(await top5(env, visitor.cookies), null);
});

test('a full intro and contact details are fetched one person at a time', async (t) => {
  fakeDiscord(t);
  const long = 'Opening paragraph that is long enough to stand as the excerpt on its own, because it runs comfortably past the minimum length that the cut needs to leave it alone.';
  const rest = 'A second paragraph that only arrives on request, with the word zebra in it and plenty more text besides to be worth hiding.';
  const doc = { students: [
    { id: '1', name: 'Long', intro: long + '\n\n' + rest, posted: '2026-02-01', contact: [{ label: 'Email', value: 'long@example.com' }] },
    { id: '2', name: 'Short', intro: 'Brief.', posted: '2026-01-01' },
  ] };
  const env = makeEnv({ DIRECTORY: { get: async () => JSON.stringify(doc) } });
  const { cookies } = await signIn(env, 'member');

  const list = await (await get(env, '/api/directory', cookies)).json();
  assert.equal(list.entries[0].excerpt, long);
  assert.equal(list.entries[0].more, true);
  assert.equal(list.entries[1].more, false);
  assert.doesNotMatch(JSON.stringify(list), /zebra|long@example/);

  const detail = await get(env, `/api/entry?key=0&v=${list.version}`, cookies);
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), { intro: long + '\n\n' + rest, contact: [{ label: 'Email', value: 'long@example.com' }] });

  // Searching covers the hidden part too, and says so, without sending it.
  const search = await (await get(env, '/api/directory?q=zebra', cookies)).json();
  assert.deepEqual(search.entries.map((person) => [person.name, person.hit]), [['Long', true]]);
  assert.doesNotMatch(JSON.stringify(search), /zebra/);
  // Contact details cannot be found by searching.
  assert.equal((await (await get(env, '/api/directory?q=long%40example', cookies)).json()).matched, 0);

  // A position only means something for the version of the list it came from.
  assert.equal((await get(env, '/api/entry?key=0&v=outdated', cookies)).status, 409);
  for (const key of ['7', '-1', 'abc', '']) {
    assert.equal((await get(env, `/api/entry?key=${key}&v=${list.version}`, cookies)).status, 404, key);
  }
});

test('an entry can carry a label such as Academy Staff, which is shown and searchable', async (t) => {
  fakeDiscord(t);
  const doc = { students: [
    { id: '1', name: 'Organizer', intro: 'x', subjects: ['Education'], badge: 'Academy Staff', posted: '2026-01-02' },
    { id: '2', name: 'Member', intro: 'I asked the staff a question', subjects: ['Education'], posted: '2026-01-01' },
    { id: '3', name: 'Odd', intro: 'x', badge: 42, posted: '2025-12-31' },
  ] };
  const env = makeEnv({ DIRECTORY: { get: async () => JSON.stringify(doc) } });
  const { cookies } = await signIn(env, 'member');
  const load = async (query = '') => (await get(env, '/api/directory' + query, cookies)).json();

  const all = await load();
  // Academy staff appear in the main directory with their badge and staff flag (no separate team strip).
  assert.deepEqual(all.entries.map((person) => [person.name, person.badge, person.staff]), [
    ['Organizer', 'Academy Staff', true], ['Member', undefined, undefined], ['Odd', undefined, undefined],
  ]);
  assert.deepEqual(all.team, []);
  assert.equal(all.total, 3);
  // Searching for the label finds the people who carry it, and still finds ordinary uses of the word.
  const label = await load('?q=academy%20staff');
  assert.deepEqual(label.entries.map((person) => person.name), ['Organizer']);
  const word = await load('?q=staff');
  assert.deepEqual(word.entries.map((person) => person.name), ['Organizer', 'Member']);
  // It is a label, not a subject: it never shows up in the subject index.
  assert.deepEqual(all.subjects, [['Education', 2]]);
});

test('a search written into the address is ignored: it has to come from the page', async (t) => {
  fakeDiscord(t);
  const env = makeEnv();
  const { cookies } = await signIn(env, 'member');
  const request = new Request(ORIGIN + '/api/directory?q=older', { headers: { 'X-Catalog-Page': '1', Cookie: cookies } });
  assert.equal((await (await worker.fetch(request, env)).json()).matched, 2);
  assert.equal((await (await get(env, '/api/directory?q=older', cookies)).json()).matched, 1);
});

test('a change to the stored directory shows on the very next request', async (t) => {
  fakeDiscord(t);
  let stored = JSON.stringify({ students: [{ id: '1', name: 'Before', intro: 'x' }] });
  const env = makeEnv({ DIRECTORY: { get: async () => stored } });
  const { cookies } = await signIn(env, 'member');
  const names = async () => (await (await get(env, '/api/directory', cookies)).json()).entries.map((person) => person.name);

  assert.deepEqual(await names(), ['Before']);
  assert.deepEqual(await names(), ['Before']);
  // Someone is removed and put on the do-not-list list.
  stored = JSON.stringify({ optOut: ['1'], students: [{ id: '1', name: 'Before', intro: 'x' }, { id: '2', name: 'After', intro: 'y' }] });
  assert.deepEqual(await names(), ['After']);
});

test('the list comes a page at a time, filtered and ordered on the server', async (t) => {
  fakeDiscord(t);
  const students = Array.from({ length: 45 }, (_, i) => ({
    id: String(100 + i),
    name: 'Person ' + String(i).padStart(2, '0'),
    intro: i % 2 ? 'likes chess' : 'likes rowing',
    subjects: [i % 3 ? 'Maths' : 'Art'],
    posted: '2026-01-' + String(i + 1).padStart(2, '0'),
  }));
  const env = makeEnv({ DIRECTORY: { get: async () => JSON.stringify({ students }) } });
  const { cookies } = await signIn(env, 'member');
  const load = async (query) => (await get(env, '/api/directory' + query, cookies)).json();

  const first = await load('');
  assert.equal(first.entries.length, 20);
  assert.equal(first.more, true);
  assert.equal(first.total, 45);
  assert.equal(first.entries[0].name, 'Person 44'); // newest first
  const third = await load('?page=2');
  assert.deepEqual([third.entries.length, third.more, third.entries.at(-1).name], [5, false, 'Person 00']);

  const chess = await load('?q=CHESS&s=Art&sort=az');
  assert.equal(chess.matched, 7); // odd (chess) and a multiple of three (Art): 3, 9, 15, 21, 27, 33, 39
  assert.equal(chess.total, 45);
  assert.deepEqual(chess.entries.slice(0, 2).map((person) => person.name), ['Person 03', 'Person 09']);
  assert.ok(chess.entries.every((person) => person.subjects.includes('Art')));
  assert.equal((await load('?q=nothing-matches-this')).matched, 0);
});

test('data is only handed to the catalog page itself', async (t) => {
  fakeDiscord(t);
  const env = makeEnv();
  const { cookies } = await signIn(env, 'member');
  const { version } = await (await get(env, '/api/directory', cookies)).json();

  const attempts = {
    'address typed into the browser': { 'Sec-Fetch-Site': 'none' },
    'a plain script with a copied cookie': {},
    'another website': { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'cross-site' },
  };
  for (const path of ['/api/directory', `/api/entry?key=1&v=${version}`]) {
    for (const [name, headers] of Object.entries(attempts)) {
      const response = await get(env, path, cookies, headers);
      assert.equal(response.status, 403, `${path}: ${name}`);
      assert.doesNotMatch(await response.text(), /Older|Newer|first|older@/, `${path}: ${name}`);
    }
    // Browsers too old to send Sec-Fetch-Site still work.
    assert.equal((await get(env, path, cookies, { 'X-Catalog-Page': '1' })).status, 200, path);
  }
});

test('each member has a per-minute allowance, counted separately for the list and for details', async (t) => {
  fakeDiscord(t);
  const log = t.mock.method(console, 'log', () => {});
  const counts = {};
  const limiter = (allowed) => ({ limit: async ({ key }) => ({ success: (counts[key] = (counts[key] || 0) + 1) <= allowed }) });
  const env = makeEnv({ RATE_LIMITER: limiter(3), DETAIL_LIMITER: limiter(2) });
  const { cookies } = await signIn(env, 'member');
  const { version } = await (await get(env, '/api/directory', cookies)).json();

  for (let i = 0; i < 2; i++) assert.equal((await get(env, '/api/directory', cookies)).status, 200);
  const blocked = await get(env, '/api/directory', cookies);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '60');
  assert.doesNotMatch(await blocked.text(), /Older|Newer/);

  // Details have their own allowance, so a full list allowance does not block reading one more intro.
  for (let i = 0; i < 2; i++) assert.equal((await get(env, `/api/entry?key=1&v=${version}`, cookies)).status, 200);
  const blockedDetail = await get(env, `/api/entry?key=1&v=${version}`, cookies);
  assert.equal(blockedDetail.status, 429);
  assert.doesNotMatch(await blockedDetail.text(), /older@example/);

  // Counted per Discord account, and going over is logged with that account.
  assert.deepEqual(Object.keys(counts).sort(), ['detail:42', 'list:42']);
  const logged = log.mock.calls.map((call) => call.arguments[0]);
  assert.ok(logged.some((line) => /Rate limit reached by Discord user 42 \(list\)/.test(line)));
  assert.ok(logged.some((line) => /Rate limit reached by Discord user 42 \(detail\)/.test(line)));

  // Requests that are refused for other reasons do not use up the allowance.
  await get(env, '/api/directory');
  await get(env, '/api/directory', cookies, {});
  assert.equal(counts['list:42'], 4);
});

test('crawlers are told to stay out', async () => {
  const response = await get(makeEnv(), '/robots.txt');
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /User-agent: \*\nDisallow: \/\n$/);
  // The big search engines may look, only to find nothing, so they drop even a bare address.
  assert.match(text, /User-agent: Googlebot\n(?:User-agent: \w+\n)*Allow: \/\n/);
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate');
});

test('search engines, archives and AI crawlers find nothing at any address', async () => {
  const env = makeEnv();
  const as = (agent, path) => worker.fetch(new Request(ORIGIN + path, { headers: { 'User-Agent': agent } }), env);
  const crawlers = [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0 Safari/537.36',
    'DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)',
    'Mozilla/5.0 (compatible; archive.org_bot; Wayback Machine Live Record; +http://archive.org/details/archive.org_bot)',
    'Mozilla/2.0 (compatible; Ask Jeeves/Teoma; +http://about.ask.com/en/docs/about/webmasters.shtml)',
    'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)',
    'CCBot/2.0 (https://commoncrawl.org/faq/)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.1; +https://openai.com/gptbot)',
    'Mozilla/5.0 (compatible; Kagibot/1.0)',
  ];
  for (const agent of crawlers) {
    for (const path of ['/', '/privacy', '/embed.png', '/api/directory']) {
      const response = await as(agent, path);
      assert.equal(response.status, 404, `${agent} ${path}`);
      assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
    }
    assert.equal((await as(agent, '/robots.txt')).status, 200, agent);
  }
  // People's browsers, including a phone whose model name ends in "bot", still get the sign-in page.
  for (const agent of [
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    'Mozilla/5.0 (Linux; Android 13; CUBOT KINGKONG 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
  ]) assert.equal(await (await as(agent, '/')).text(), '<h1>sign-in page</h1>', agent);
});

test('someone who is not in the server is turned away', async (t) => {
  fakeDiscord(t);
  const env = makeEnv();
  const { response, cookies } = await signIn(env, 'stranger');
  assert.equal(response.headers.get('Location'), '/?denied=not_member');
  assert.equal(cookies, '');
  assert.equal((await get(env, '/api/directory', cookies)).status, 401);
});

test('someone who has not finished joining is turned away', async (t) => {
  fakeDiscord(t);
  const { response, cookies } = await signIn(makeEnv(), 'pending');
  assert.equal(response.headers.get('Location'), '/?denied=pending');
  assert.equal(cookies, '');
});

test('when a role is required, members without it are turned away', async (t) => {
  fakeDiscord(t);
  const env = makeEnv({ DISCORD_ROLE_ID: ROLE });

  const without = await signIn(env, 'norole');
  assert.equal(without.response.headers.get('Location'), '/?denied=no_role');
  assert.equal(without.cookies, '');

  const withRole = await signIn(env, 'member');
  assert.equal(withRole.response.headers.get('Location'), '/');
  assert.equal((await get(env, '/api/directory', withRole.cookies)).status, 200);

  // Multiple comma-separated roles (e.g. Sidequester + Rogue) let in members with either role.
  const multi = makeEnv({ DISCORD_ROLE_ID: `${ROLE},1578407771467153529` });
  assert.equal((await signIn(multi, 'norole')).response.headers.get('Location'), '/?denied=no_role');
  const sidequester = await signIn(multi, 'member');
  assert.equal(sidequester.response.headers.get('Location'), '/');
  assert.equal((await get(multi, '/api/directory', sidequester.cookies)).status, 200);
  const rogue = await signIn(multi, 'rogue');
  assert.equal(rogue.response.headers.get('Location'), '/');
  assert.equal((await get(multi, '/api/directory', rogue.cookies)).status, 200);
  // Canonical role rule ignores ordering and whitespace, while removing a role revokes sessions.
  assert.equal((await get(makeEnv({ DISCORD_ROLE_ID: `1578407771467153529, ${ROLE}` }), '/api/directory', rogue.cookies)).status, 200);
  assert.equal((await get(makeEnv({ DISCORD_ROLE_ID: ROLE }), '/api/directory', rogue.cookies)).status, 401);

  // With no role configured, being in the server is enough.
  const open = await signIn(makeEnv(), 'norole');
  assert.equal(open.response.headers.get('Location'), '/');
});

test('changing the required role ends sessions issued under the old rule', async (t) => {
  fakeDiscord(t);
  const before = await signIn(makeEnv(), 'norole');
  assert.equal((await get(makeEnv(), '/api/directory', before.cookies)).status, 200);
  assert.equal((await get(makeEnv({ DISCORD_ROLE_ID: ROLE }), '/api/directory', before.cookies)).status, 401);

  const after = await signIn(makeEnv({ DISCORD_ROLE_ID: ROLE }), 'member');
  assert.equal((await get(makeEnv({ DISCORD_ROLE_ID: '999' }), '/api/directory', after.cookies)).status, 401);
});

test('the viewer is told which entry is theirs, decided by Discord id', async (t) => {
  fakeDiscord(t);
  const directoryWith = (students, extra = {}) => ({
    DIRECTORY: { get: async () => JSON.stringify({ students, ...extra }) },
  });
  const load = async (env) => {
    const { cookies } = await signIn(env, 'member'); // Discord id 42, handle "maya"
    const text = await (await get(env, '/api/directory', cookies)).text();
    assert.doesNotMatch(text, /"id"|"42"/);
    return JSON.parse(text);
  };
  const marked = (data) => data.entries.filter((person) => person.you).map((person) => person.name);

  // Their entry is found by id even though they have since renamed themselves, and it leads the list.
  const byId = await load(makeEnv(directoryWith([
    { id: '7', name: 'Someone Else', discord: 'else', intro: 'x', posted: '2026-02-01' },
    { id: '42', name: 'Maya', discord: 'old_handle', intro: 'x', posted: '2026-01-01' },
  ])));
  assert.deepEqual(byId.entries.map((person) => person.name), ['Maya', 'Someone Else']);
  assert.deepEqual(marked(byId), ['Maya']);
  assert.equal(byId.listed, true);

  // A handle never claims an entry that belongs to another id: someone else used to be called "maya".
  const reused = await load(makeEnv(directoryWith([{ id: '7', name: 'Previous Maya', discord: 'maya', intro: 'x' }])));
  assert.deepEqual(marked(reused), []);
  assert.equal(reused.listed, false);
  const both = await load(makeEnv(directoryWith([
    { id: '7', name: 'Previous Maya', discord: 'maya', intro: 'x', posted: '2026-02-01' },
    { id: '42', name: 'Real Maya', discord: 'maya_new', intro: 'x', posted: '2026-01-01' },
  ])));
  assert.deepEqual(marked(both), ['Real Maya']);

  // An entry filed without a stable Discord id stays read-only, even when its handle matches.
  const legacy = await load(makeEnv(directoryWith([{ id: 'u:maya', name: 'Maya', discord: 'Maya', intro: 'x' }])));
  assert.deepEqual(marked(legacy), []);
  assert.equal(legacy.listed, false);

  // Someone who opted out has no entry, and so nothing marked.
  const out = await load(makeEnv(directoryWith([{ id: '42', name: 'Maya', intro: 'x' }], { optOut: ['42'] })));
  assert.deepEqual([out.total, out.listed], [0, false]);

  // Demo data has nobody real in it, so its first entry stands in.
  const demo = await load(makeEnv(directoryWith([{ id: 'demo-01', name: 'First', intro: 'x' }, { id: 'demo-02', name: 'Second', intro: 'x' }], { demo: true })));
  assert.deepEqual(marked(demo), ['First']);
});

test('the viewer gets the list in their own ranking, and nobody else can', async (t) => {
  fakeDiscord(t);
  const doc = {
    optOut: ['9'],
    students: [
      { id: '5', name: 'Unranked', intro: 'x', posted: '2026-01-05' },
      { id: '7', name: 'Second Best', intro: 'x', posted: '2026-01-04', matches: ['42', '8'] },
      { id: '8', name: 'Best', intro: 'x', posted: '2026-01-03', matches: ['7'] },
      { id: '9', name: 'Opted Out', intro: 'x', posted: '2026-01-02' },
      // Ranked best first. Entries that point at an opted-out person, at themselves or at nobody are dropped.
      { id: '42', name: 'Maya', intro: 'x', posted: '2026-01-01',
        matchReasons: { '8': 'Same narrow focus', '7': 'Fits who you want to meet' }, matches: ['9', '8', '42', 'nobody', '7'] },
    ],
  };
  const env = makeEnv({ DIRECTORY: { get: async () => JSON.stringify(doc) } });
  const names = async (code, query = '') => {
    const { cookies } = await signIn(env, code);
    const data = await (await get(env, '/api/directory' + query, cookies)).json();
    assert.ok(data.entries.every(person => !('matches' in person) && !('matchReasons' in person)));
    assert.deepEqual(data.entries.filter(person => person.matchReason).map(person => [person.name, person.matchReason]),
      code === 'member' && data.sort === 'you' ? [['Best', 'Same narrow focus']] : []);
    return [data.sort, data.canRank, ...data.entries.map((person) => person.name)];
  };

  // Discord id 42: themselves, then their ranking, then everyone else newest first.
  assert.deepEqual(await names('member'), ['you', true, 'Maya', 'Best', 'Second Best', 'Unranked']);
  assert.deepEqual(await names('member', '?sort=new'), ['new', true, 'Maya', 'Unranked', 'Second Best', 'Best']);
  await names('member', '?sort=az');
  // Someone with no entry gets no ranking, and cannot ask for one.
  assert.deepEqual(await names('norole'), ['new', false, 'Unranked', 'Second Best', 'Best', 'Maya']);
  assert.deepEqual(await names('norole', '?sort=you'), ['new', false, 'Unranked', 'Second Best', 'Best', 'Maya']);
});

test('Discord errors never let anyone in', async (t) => {
  fakeDiscord(t);
  for (const code of ['ratelimited', 'bad-code']) {
    const { response, cookies } = await signIn(makeEnv(), code);
    assert.equal(response.headers.get('Location'), '/?denied=failed', code);
    assert.equal(cookies, '', code);
  }
});

test('a callback without the matching state is rejected before calling Discord', async (t) => {
  const calls = fakeDiscord(t);
  const env = makeEnv();
  const start = await get(env, '/auth/login');

  const wrongState = await get(env, '/auth/callback?code=member&state=forged', cookiesFrom(start));
  assert.equal(wrongState.headers.get('Location'), '/?denied=failed');
  const noCookie = await get(env, '/auth/callback?code=member&state=forged');
  assert.equal(noCookie.headers.get('Location'), '/?denied=failed');
  const cancelled = await get(env, '/auth/callback?error=access_denied', cookiesFrom(start));
  assert.equal(cancelled.headers.get('Location'), '/?denied=cancelled');
  assert.deepEqual(calls, []);
});

test('forged, tampered and foreign sessions are rejected', async (t) => {
  fakeDiscord(t);
  const env = makeEnv();
  const { cookies } = await signIn(env, 'member');
  const [payload, signature] = cookies.replace('sqs_session=', '').split('.');

  const forgedPayload = btoa(JSON.stringify({ id: '1', guild: GUILD, exp: Date.now() + 1e9 })).replace(/=+$/, '');
  const attempts = {
    'forged payload, old signature': `sqs_session=${forgedPayload}.${signature}`,
    'no signature': `sqs_session=${payload}`,
    'empty signature': `sqs_session=${payload}.`,
    garbage: 'sqs_session=not-a-session',
  };
  for (const [name, cookie] of Object.entries(attempts)) {
    assert.equal((await get(env, '/api/directory', cookie)).status, 401, name);
  }

  // A session signed with another secret, or issued for another server, is worthless here.
  assert.equal((await get(makeEnv({ SESSION_SECRET: 'x'.repeat(40) }), '/api/directory', cookies)).status, 401);
  assert.equal((await get(makeEnv({ DISCORD_GUILD_ID: '999' }), '/api/directory', cookies)).status, 401);
});

test('sessions expire after a day, forcing a fresh membership and role check', async (t) => {
  fakeDiscord(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-28T12:00:00Z') });
  const env = makeEnv();
  const { cookies } = await signIn(env, 'member');
  assert.match((await signIn(env, 'member')).response.headers.getSetCookie().at(-1), /Max-Age=86400/);

  t.mock.timers.tick(23 * 60 * 60 * 1000);
  assert.equal((await get(env, '/api/directory', cookies)).status, 200);
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  assert.equal((await get(env, '/api/directory', cookies)).status, 401);
  assert.equal(await (await get(env, '/', cookies)).text(), '<h1>sign-in page</h1>');
});

test('signing out is a same-page POST that revokes the existing session', async (t) => {
  fakeDiscord(t);
  const env = withDb();
  const { cookies } = await signIn(env, 'member');

  assert.equal((await get(env, '/auth/logout', cookies)).status, 405);
  assert.equal((await post(env, '/auth/logout', {}, cookies, { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const out = await post(env, '/auth/logout', {}, cookies);
  assert.equal(out.status, 204);
  assert.match(out.headers.getSetCookie()[0], /^sqs_session=; .*Max-Age=0/);
  // A copy made before logout is no longer accepted.
  assert.equal((await get(env, '/api/directory', cookies)).status, 401);
  assert.equal(env.DB.revoked.size, 1);
});

test('the demo entries show until real data is synced', async (t) => {
  fakeDiscord(t);
  const demo = JSON.stringify({ demo: true, students: [{ id: 'demo-01', name: 'Demo Person', intro: 'x' }] });
  const env = makeEnv({
    DIRECTORY: { get: async () => null },
    ASSETS: { fetch: async (url) => new Response(new URL(url).pathname === '/demo.json' ? demo : '<h1>page</h1>') },
  });
  const { cookies } = await signIn(env, 'member');
  const data = await (await get(env, '/api/directory', cookies)).json();
  assert.equal(data.demo, true);
  assert.deepEqual(data.entries.map((person) => person.name), ['Demo Person']);
});

test('a misconfigured deployment fails closed', async () => {
  for (const broken of [{ SESSION_SECRET: '' }, { SESSION_SECRET: 'short' }, { DISCORD_GUILD_ID: undefined }, { DISCORD_CLIENT_SECRET: undefined }]) {
    const response = await get(makeEnv(broken), '/');
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /directory page|sign-in page/);
  }
});

// ---------- members adding links and contact details to their own entries ----------

const TWO_PEOPLE = JSON.stringify({ students: [
  { id: '42', name: 'Maya', discord: 'maya', intro: 'x', posted: '2026-01-02', links: [{ label: 'GitHub', url: 'https://github.com/maya' }] },
  { id: '7', name: 'Other', discord: 'other', intro: 'y', posted: '2026-01-01' },
] });
const withDb = (overrides = {}) => { const DB = fakeDb(); return makeEnv({ DB, DIRECTORY: { get: async () => TWO_PEOPLE }, ...overrides }); };

test('a member can add links and contact details to their own entry, and only their own', async (t) => {
  fakeDiscord(t);
  const env = withDb();
  const { cookies } = await signIn(env, 'member'); // Discord id 42
  const list = async (who = cookies) => (await get(env, '/api/directory', who)).json();

  const before = await list();
  assert.equal(before.canEdit, true);
  assert.deepEqual(before.entries[0].added, { links: [], contact: [] });
  assert.equal('added' in before.entries[1], false);

  // The body names someone else's id. It is ignored: the entry comes from the session.
  const saved = await post(env, '/api/me', {
    id: '7', member_id: '7',
    links: ['linkedin.com/in/maya', 'https://github.com/maya/'],
    contact: [{ label: 'Email', value: 'maya@example.com' }],
  }, cookies);
  assert.equal(saved.status, 200);
  const reply = await saved.json();
  // The link they already had from their intro is not shown twice.
  assert.deepEqual(reply.links.map((link) => link.label), ['GitHub', 'LinkedIn']);
  assert.equal(reply.hasContact, true);
  assert.deepEqual([...env.DB.rows.keys()], ['42']);

  const after = await list();
  assert.deepEqual(after.entries[0].links.map((link) => link.url), ['https://github.com/maya', 'https://linkedin.com/in/maya']);
  assert.equal(after.entries[0].hasContact, true);
  assert.equal(after.entries[0].added.contact[0].value, 'maya@example.com');
  assert.deepEqual(after.entries[1].links, []);
  assert.doesNotMatch(JSON.stringify(after), /maya@example\.com.*maya@example\.com.*maya@example\.com/);

  // Another signed-in member sees the link, gets the contact detail on request, and cannot see or change what was added.
  const visitor = await signIn(env, 'norole'); // Discord id 44, no entry
  const theirs = await list(visitor.cookies);
  assert.equal(theirs.canEdit, false);
  const maya = theirs.entries.find((person) => person.name === 'Maya');
  assert.deepEqual(maya.links.map((link) => link.label), ['GitHub', 'LinkedIn']);
  assert.equal('added' in maya, false);
  assert.doesNotMatch(JSON.stringify(theirs), /maya@example\.com/);
  const detail = await (await get(env, `/api/entry?key=${maya.key}&v=${theirs.version}`, visitor.cookies)).json();
  assert.deepEqual(detail.contact, [{ label: 'Email', value: 'maya@example.com' }]);
  assert.equal((await post(env, '/api/me', { links: ['example.com'] }, visitor.cookies)).status, 403);
  assert.deepEqual([...env.DB.rows.keys()], ['42']);

  // Saving an empty set removes the row altogether.
  assert.equal((await post(env, '/api/me', { links: [], contact: [] }, cookies)).status, 200);
  assert.equal(env.DB.rows.size, 0);
  assert.deepEqual((await list()).entries[0].links.map((link) => link.label), ['GitHub']);
});

test('what a member tries to add is checked before it is kept', async (t) => {
  fakeDiscord(t);
  const env = withDb();
  const { cookies } = await signIn(env, 'member');
  const refused = {
    'a script address': { links: ['javascript:alert(1)'] },
    'a data address': { links: ['data:text/html,hi'] },
    'an address with a password in it': { links: ['https://user:pass@example.com'] },
    'a word that is not an address': { links: ['hello'] },
    'too many links': { links: Array.from({ length: 7 }, (_, i) => `example.com/${i}`) },
    'too many contact details': { contact: Array.from({ length: 6 }, (_, i) => ({ label: 'Other', value: 'v' + i })) },
    'a contact kind that does not exist': { contact: [{ label: '<b>Admin</b>', value: 'x' }] },
    'an email that is not one': { contact: [{ label: 'Email', value: 'not an email' }] },
    'an email that supplies compose fields': { contact: [{ label: 'Email', value: 'maya@example.com?subject=surprise' }] },
    'a contact detail that is far too long': { contact: [{ label: 'Other', value: 'x'.repeat(101) }] },
    'a list instead of an object': ['example.com'],
  };
  for (const [name, body] of Object.entries(refused)) {
    const response = await post(env, '/api/me', body, cookies);
    assert.equal(response.status, 400, name);
    assert.ok((await response.json()).message, name);
  }
  assert.equal((await post(env, '/api/me', '{not json', cookies)).status, 400);
  assert.equal((await post(env, '/api/me', { links: ['example.com/' + 'x'.repeat(9000)] }, cookies)).status, 413);
  const declaredHuge = await worker.fetch(new Request(ORIGIN + '/api/me', {
    method: 'POST',
    headers: { Cookie: cookies, 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'Content-Length': '9000000' },
    body: JSON.stringify({ revision: 0, links: [] }),
  }), env);
  assert.equal(declaredHuge.status, 413);
  assert.equal(env.DB.rows.size, 0);

  // What is kept is tidied: a missing "https://" is added, and line breaks cannot be smuggled in.
  await post(env, '/api/me', { links: ['  Example.com/Me  '], contact: [{ label: 'Telegram', value: '@maya\nEmail: fake@example.com' }] }, cookies);
  const row = env.DB.rows.get('42');
  assert.deepEqual(JSON.parse(row.links), [{ label: 'example.com', url: 'https://example.com/Me' }]);
  assert.doesNotMatch(JSON.parse(row.contact)[0].value, /\n/);
});

test('an older tab cannot restore a contact detail changed in a newer tab', async (t) => {
  fakeDiscord(t);
  const env = withDb();
  const { cookies } = await signIn(env, 'member');
  const first = await post(env, '/api/me', {
    revision: 0,
    links: ['first.example'],
    contact: [{ label: 'Email', value: 'maya@example.com' }],
  }, cookies);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).editRevision, 1);

  // Both tabs started from revision 1. One removes the address; the stale tab then tries to put
  // its old snapshot back while adding an unrelated link.
  const removed = await post(env, '/api/me', { revision: 1, links: ['first.example'], contact: [] }, cookies);
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).editRevision, 2);
  const stale = await post(env, '/api/me', {
    revision: 1,
    links: ['first.example', 'second.example'],
    contact: [{ label: 'Email', value: 'maya@example.com' }],
  }, cookies);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'stale');
  assert.deepEqual(JSON.parse(env.DB.rows.get('42').contact), []);
  assert.deepEqual(JSON.parse(env.DB.rows.get('42').links).map((link) => link.url), ['https://first.example/']);

  const missing = await post(env, '/api/me', { revision: undefined, links: ['other.example'] }, cookies);
  assert.equal(missing.status, 409);
});

test('an entry has at most six links, and the ones from the introduction cannot be removed', async (t) => {
  fakeDiscord(t);
  const intro = (n) => Array.from({ length: n }, (_, i) => ({ label: 'Site', url: `https://intro.example/${i}` }));
  const withIntroLinks = (n) => withDb({ DIRECTORY: { get: async () => JSON.stringify({ students: [{ id: '42', name: 'Maya', intro: 'x', links: intro(n) }] }) } });
  const own = async (env, cookies) => (await (await get(env, '/api/directory', cookies)).json()).entries[0];

  // Four links from the introduction leave room for two.
  const env = withIntroLinks(4);
  const { cookies } = await signIn(env, 'member');
  assert.equal((await own(env, cookies)).linkRoom, 2);
  const tooMany = await post(env, '/api/me', { links: ['a.example', 'b.example', 'c.example'] }, cookies);
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).message, /up to 6 links in all.*room for 2/);
  assert.equal(env.DB.rows.size, 0);

  const two = await post(env, '/api/me', { links: ['a.example', 'b.example'] }, cookies);
  assert.equal(two.status, 200);
  assert.equal((await two.json()).linkRoom, 0);
  let entry = await own(env, cookies);
  assert.equal(entry.links.length, 6);
  assert.deepEqual(entry.links.slice(0, 4).map((link) => link.url), intro(4).map((link) => link.url));

  // Sending a link the introduction already has uses up no room and is not kept as an addition.
  await post(env, '/api/me', { links: ['a.example', 'https://INTRO.example/0/', 'b.example'] }, cookies);
  assert.deepEqual(JSON.parse(env.DB.rows.get('42').links).map((link) => link.url), ['https://a.example/', 'https://b.example/']);

  // Nothing a member can send removes or replaces a link from their introduction.
  for (const body of [{ links: [] }, { links: [], contact: [] }, { links: ['z.example'], remove: ['https://intro.example/0'] }, { links: [{ url: 'https://intro.example/0', remove: true }] }]) {
    await post(env, '/api/me', body, cookies);
    entry = await own(env, cookies);
    assert.deepEqual(entry.links.slice(0, 4).map((link) => link.url), intro(4).map((link) => link.url), JSON.stringify(body));
  }

  // Additions saved before the introduction gained links: only as many as there is room for are
  // shown, the introduction's links are all still there, and the member can save again.
  const grown = withIntroLinks(5);
  const later = await signIn(grown, 'member');
  grown.DB.rows.set('42', { member_id: '42', links: JSON.stringify([{ label: 'a', url: 'https://a.example/' }, { label: 'b', url: 'https://b.example/' }, { label: 'c', url: 'https://c.example/' }]), contact: JSON.stringify([{ label: 'Email', value: 'maya@example.com' }]) });
  entry = await own(grown, later.cookies);
  assert.deepEqual(entry.links.map((link) => link.url), [...intro(5).map((link) => link.url), 'https://a.example/']);
  assert.deepEqual([entry.added.links.length, entry.linkRoom, entry.hasContact], [1, 0, true]);
  const resaved = await post(grown, '/api/me', { links: entry.added.links.map((link) => link.url), contact: [...entry.added.contact, { label: 'Telegram', value: '@maya' }] }, later.cookies);
  assert.equal(resaved.status, 200);

  // An introduction that already fills the entry leaves no room for more links.
  const full = withIntroLinks(6);
  const session = await signIn(full, 'member');
  const refused = await post(full, '/api/me', { links: ['a.example'] }, session.cookies);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).message, /already gives your entry/);
  const mine = await own(full, session.cookies);
  assert.deepEqual([mine.links.length, mine.linkRoom], [6, 0]);
  // Contact details can still be added.
  assert.equal((await post(full, '/api/me', { contact: [{ label: 'Email', value: 'maya@example.com' }] }, session.cookies)).status, 200);
});

test('an introduction with more than six links keeps profiles and sites before single pages', async (t) => {
  fakeDiscord(t);
  const links = [
    'https://blog.example/posts/first', 'https://github.com/maya', 'https://shop.example/item/9', 'https://maya.example/',
    'https://paper.example/abs/1', 'https://x.com/maya', 'https://instagram.com/maya', 'https://docs.example/guide', 'https://club.example',
  ].map((url) => ({ label: 'Site', url }));
  const env = withDb({ DIRECTORY: { get: async () => JSON.stringify({ students: [{ id: '42', name: 'Maya', intro: 'x', links }] }) } });
  const { cookies } = await signIn(env, 'member');
  const entry = (await (await get(env, '/api/directory', cookies)).json()).entries[0];
  // Five profiles and front pages, then the first single page, in the order they were written.
  assert.deepEqual(entry.links.map((link) => link.url), [
    'https://blog.example/posts/first', 'https://github.com/maya', 'https://maya.example/',
    'https://x.com/maya', 'https://instagram.com/maya', 'https://club.example',
  ]);
  assert.equal(entry.linkRoom, 0);
  assert.equal((await post(env, '/api/me', { links: ['a.example'] }, cookies)).status, 400);

  // Seven that are all profiles or sites: the first six written.
  const many = Array.from({ length: 7 }, (_, i) => ({ label: 'Site', url: `https://site${i}.example/` }));
  const other = withDb({ DIRECTORY: { get: async () => JSON.stringify({ students: [{ id: '42', name: 'Maya', intro: 'x', links: many }] }) } });
  const second = await signIn(other, 'member');
  const shown = (await (await get(other, '/api/directory', second.cookies)).json()).entries[0].links;
  assert.deepEqual(shown.map((link) => link.url), many.slice(0, 6).map((link) => link.url));
});

test('saving is refused for anyone who is not a signed-in member using the page', async (t) => {
  fakeDiscord(t);
  const env = withDb({ DETAIL_LIMITER: { limit: async ({ key }) => ({ success: !(key === 'edit:42' && ++env.edits > 2) }) } });
  env.edits = 0;
  const { cookies } = await signIn(env, 'member');
  const body = { links: ['example.com'] };

  assert.equal((await post(env, '/api/me', body)).status, 401);
  assert.equal((await post(env, '/api/me', body, cookies, {})).status, 403);
  assert.equal((await post(env, '/api/me', body, cookies, { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await get(env, '/api/me', cookies)).status, 405);
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    assert.equal((await worker.fetch(new Request(ORIGIN + '/api/me', { method, headers: { Cookie: cookies, 'X-Catalog-Page': '1' } }), env)).status, 405, method);
  }
  assert.equal((await worker.fetch(new Request(ORIGIN + '/api/directory', { method: 'POST', headers: { Cookie: cookies, 'X-Catalog-Page': '1' } }), env)).status, 405);
  assert.equal(env.DB.rows.size, 0);

  // Saves are rate limited per member like everything else.
  assert.equal((await post(env, '/api/me', body, cookies)).status, 200);
  assert.equal((await post(env, '/api/me', body, cookies)).status, 200);
  assert.equal((await post(env, '/api/me', body, cookies)).status, 429);
});

test('additions need somewhere to be kept, a real entry, and survive bad stored rows', async (t) => {
  fakeDiscord(t);
  // A real directory must be able to read its authoritative erasure records.
  const plain = makeEnv({ DB: null, DIRECTORY: { get: async () => TWO_PEOPLE } });
  const first = await signIn(plain, 'member');
  assert.equal((await get(plain, '/api/directory', first.cookies)).status, 500);
  assert.equal((await post(plain, '/api/me', { links: ['example.com'] }, first.cookies)).status, 501);

  // Demo data: the first entry only stands in for the viewer, so it cannot be added to.
  const demo = withDb({ DIRECTORY: { get: async () => JSON.stringify({ demo: true, students: [{ id: 'demo-01', name: 'Demo', intro: 'x' }] }) } });
  const second = await signIn(demo, 'member');
  assert.equal((await (await get(demo, '/api/directory', second.cookies)).json()).canEdit, false);
  assert.equal((await post(demo, '/api/me', { links: ['example.com'] }, second.cookies)).status, 403);

  // A stored row that cannot be read, or that no longer passes the checks, is shown as nothing added.
  const env = withDb();
  env.DB.rows.set('42', { member_id: '42', links: '{broken', contact: '[]' });
  env.DB.rows.set('7', { member_id: '7', links: JSON.stringify([{ label: 'Bad', url: 'javascript:alert(1)' }]), contact: '[]' });
  const third = await signIn(env, 'member');
  const data = await (await get(env, '/api/directory', third.cookies)).json();
  assert.deepEqual(data.entries.map((person) => person.links.length), [1, 0]);

  // If the store itself fails, the catalog still loads.
  const failing = withDb();
  const prepare = failing.DB.prepare.bind(failing.DB);
  failing.DB.prepare = (sql) => {
    if (sql.startsWith('SELECT member_id, links')) throw new Error('additions are down');
    return prepare(sql);
  };
  t.mock.method(console, 'error', () => {});
  const fourth = await signIn(failing, 'member');
  assert.equal((await get(failing, '/api/directory', fourth.cookies)).status, 200);
});

const sqlite = await import('node:sqlite').catch(() => null);

// Run the SQL used by the Worker against SQLite, the storage engine behind D1.
function memoryDatabase(t) {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  return { prepare(sql) {
    const statement = db.prepare(sql);
    let bindings = [];
    return {
      bind(...values) { bindings = values; return this; },
      async all() { return { results: statement.all(...bindings) }; },
      async first() { return statement.get(...bindings) || null; },
      async run() { return { meta: { changes: statement.run(...bindings).changes } }; },
    };
  } };
}

test('erasure takes precedence over an outstanding additions save and a stale directory', { skip: !sqlite }, async t => {
  fakeDiscord(t);
  const db = memoryDatabase(t);
  const env = makeEnv({ DB: db, DIRECTORY: { get: async () => TWO_PEOPLE } });
  const { cookies } = await signIn(env, 'member');
  const before = await (await get(env, '/api/directory', cookies)).json();
  assert.equal(before.canEdit, true);
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    if (sql.startsWith('INSERT INTO additions')) {
      prepare('INSERT INTO catalog_omissions(member_id) VALUES (?)').bind('42').run();
    }
    return prepare(sql);
  };
  assert.equal((await post(env, '/api/me', { links: ['https://example.org'], revision: 0 }, cookies)).status, 409);
  assert.equal((await prepare('SELECT COUNT(*) AS n FROM additions').first()).n, 0);
  const after = await (await get(env, '/api/directory', cookies)).json();
  assert.equal(after.canEdit, false);
  assert.equal(after.entries.length, before.entries.length - 1);
  assert.notEqual(after.version, before.version);
  assert.equal((await get(env, '/api/entry?key=0&v=' + before.version, cookies)).status, 409);
  assert.equal((await post(env, '/api/me', { links: ['https://example.org'] }, cookies)).status, 403);
});

test('progress updates retain posting order and survive retries and directory refreshes', { skip: !sqlite }, async t => {
  fakeDiscord(t);
  let text = TWO_PEOPLE;
  const env = makeEnv({ DB: memoryDatabase(t), DIRECTORY: { get: async () => text } });
  const { cookies } = await signIn(env, 'member');
  const viewer = (await signIn(env, 'norole')).cookies;
  const path = '/api/me/updates';
  const body = { text: '  First note.\nSecond line. ', requestId: crypto.randomUUID(), memberId: '7', day: '1/1/90' };
  assert.equal((await post(env, path, body)).status, 401);
  assert.equal((await post(env, path, body, viewer)).status, 403);
  assert.equal((await post(env, path, { ...body, text: '   ' }, cookies)).status, 400);
  assert.equal((await post(env, path, { ...body, text: 'x'.repeat(4001) }, cookies)).status, 400);
  for (const request of [body, body, { text: 'Last note', requestId: crypto.randomUUID() }]) {
    assert.equal((await post(env, path, request, cookies)).status, 200);
  }
  const refreshed = JSON.parse(text);
  refreshed.students.find(s => s.id === '42').intro = 'Refreshed from Discord';
  text = JSON.stringify(refreshed);
  const listing = await (await get(env, '/api/directory', viewer)).json();
  const entry = listing.entries.find(e => e.updateDates);
  assert.equal(entry.name, 'Maya');
  assert.equal(entry.updateDates.length, 2);
  assert.match(entry.updateDates[0], /^\d{1,2}\/\d{1,2}\/\d{2}$/);
  assert.notEqual(entry.updateDates[0], body.day);
  assert.ok(!JSON.stringify(listing).includes('Last note'));
  const detail = await (await get(env, '/api/entry?key=' + entry.key + '&v=' + listing.version, viewer)).json();
  assert.equal(detail.intro, 'Refreshed from Discord');
  assert.deepEqual(detail.updates.map(u => u.body), ['First note.\nSecond line.', 'Last note']);
});

test('web links are identified in existing and new updates without changing profile links', { skip: !sqlite }, async t => {
  fakeDiscord(t);
  const directory = JSON.parse(TWO_PEOPLE);
  const member = directory.students[0];
  const profileUrl = 'https://example.org/about';
  member.intro = 'My portfolio: ' + profileUrl;
  member.links = [{ label: 'Portfolio', url: profileUrl }];
  const env = makeEnv({ DB: memoryDatabase(t), DIRECTORY: { get: async () => JSON.stringify(directory) } });
  const { cookies } = await signIn(env, 'member');
  await get(env, '/api/directory', cookies);
  await env.DB.prepare('INSERT INTO profile_updates (member_id, request_id, day, body) VALUES (?, ?, ?, ?)')
    .bind(member.id, crypto.randomUUID(), '7/1/26', 'Portfolio: ' + profileUrl).run();

  const docs = 'https://example.net/docs_(guide)?q=one#ref';
  const body = '🧭 Read (' + docs + '), then www.example.com.\nAgain: www.example.com. Contact hello@example.org.';
  const response = await post(env, '/api/me/updates', { text: body, requestId: crypto.randomUUID() }, cookies);
  assert.equal(response.status, 200);
  const { updates } = await response.json();
  assert.deepEqual(updates.map(update => update.links.map(({ start, end, href }) => [update.body.slice(start, end), href])), [
    [[profileUrl, profileUrl]],
    [[docs, docs], ['www.example.com', 'https://www.example.com'], ['www.example.com', 'https://www.example.com']],
  ]);
  assert.equal(updates[1].body, body);

  const listing = await (await get(env, '/api/directory', cookies)).json();
  const entry = listing.entries.find(person => person.you);
  assert.deepEqual(entry.links, member.links);
  const detail = await (await get(env, '/api/entry?key=' + entry.key + '&v=' + listing.version, cookies)).json();
  assert.equal(detail.intro, member.intro);
  assert.deepEqual(detail.updates, updates);
});

test('a selected introduction is published once, grouped by author and restricted to the configured account and channel', { skip: !sqlite }, async t => {
  const operator = '10000000000000001', author = '10000000000000002', channel = '10000000000000003';
  const { publicKey, privateKey } = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const database = new sqlite.DatabaseSync(':memory:');
  t.after(() => database.close());
  const env = makeEnv({ DB: d1Adapter(database), CATALOG_IMPORTER_ID: operator,
    DISCORD_PUBLIC_KEY: Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('hex'),
    DIRECTORY: { get: async () => JSON.stringify({ students: [], optOut: [], source: { channelUrl: 'https://discord.com/channels/' + GUILD + '/' + channel } }) },
  });
  const target = '10000000000000004';
  const msg = { id: target, channel_id: channel, type: 0, author: { id: author, username: 'fictional', global_name: 'Fictional' },
    content: "I'm Ellis, 18, based in Oslo. I like ceramics and robotics. https://example.org", timestamp: '2026-07-01T00:00:00Z' };
  const action = { application_id: env.DISCORD_CLIENT_ID, type: 2, token: 'fixture', guild_id: GUILD, channel_id: channel,
    authorizing_integration_owners: { '1': operator }, member: { user: { id: operator }, roles: [] },
    data: { name: 'Save to catalog', type: 3, target_id: target, resolved: { messages: { [target]: msg } } },
  };
  fakeDiscord(t);
  const viewer = (await signIn(env, 'member')).cookies;
  const replies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://discord.com/api/v10/webhooks/client-id/fixture/messages/@original');
    replies.push(JSON.parse(init.body).content);
    return new Response('{}');
  });
  async function sendAction(data) {
    const raw = JSON.stringify(data);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(timestamp + raw));
    const pending = [];
    const response = await worker.fetch(new Request(ORIGIN + '/discord/interactions', { method: 'POST', body: raw,
      headers: { 'X-Signature-Ed25519': Buffer.from(signature).toString('hex'), 'X-Signature-Timestamp': timestamp },
    }), env, { waitUntil(task) { pending.push(task); } });
    await Promise.all(pending);
    return response.json();
  }
  assert.equal((await post(env, '/discord/interactions', action)).status, 401);
  assert.deepEqual(await sendAction({ type: 1, application_id: env.DISCORD_CLIENT_ID }), { type: 1 });
  assert.equal((await sendAction({ ...action, member: { user: { id: author } } })).type, 4);
  await sendAction({ ...action, channel_id: 'elsewhere' });
  assert.match(replies.pop(), /introductions channel/);
  assert.deepEqual(await sendAction(action), { type: 5, data: { flags: 64 } });
  assert.equal(replies.pop(), 'Saved to catalog.');
  await sendAction(action);
  assert.equal(replies.pop(), 'Already in the catalog.');
  let wakes = 0;
  env.MATCH_REFRESH = { idFromName: name => name, get(key) {
    assert.equal(key, 'catalog');
    return { fetch: async (_url, options) => {
      assert.deepEqual(options, { method: 'POST' });
      wakes++;
      if (wakes === 1) throw new Error('Temporarily offline');
      return new Response(null, { status: 204 });
    } };
  } };
  const pending = () => database.prepare("SELECT value FROM catalog_meta WHERE key='match_pending'").get()?.value;
  await sendAction(action);
  assert.equal(replies.pop(), 'Already in the catalog. Jev matching delayed. It will retry automatically.');
  const waiting = pending();
  assert.ok(waiting);
  const next = '10000000000000005';
  const second = { ...msg, id: next, content: 'I also sculpt.', timestamp: '2026-07-02T00:00:00Z' };
  await sendAction({ ...action, data: { ...action.data, target_id: next, resolved: { messages: { [next]: second } } } });
  assert.equal(replies.pop(), 'Saved to catalog. Jev matching queued.');
  assert.equal(wakes, 2);
  assert.notEqual(pending(), waiting);
  const list = await (await get(env, '/api/directory?q=sculpt', viewer)).json();
  assert.equal(list.total, 1);
  const topicPage = await (await get(env, '/api/directory?s=Robotics', viewer)).json();
  assert.equal(topicPage.matched, 1);
  const filed = topicPage.entries[0];
  assert.deepEqual([filed.name, filed.age, filed.location], ['Ellis', 18, 'Oslo']);
  assert.equal('networkContactCount' in filed, false);
  assert.equal(filed.links[0].url, 'https://example.org/');
  assert.equal(list.entries[0].excerpt, msg.content + '\n\n' + second.content);
  assert.equal(list.entries[0].introUrl, 'https://discord.com/channels/' + GUILD + '/' + channel + '/' + target);
  await env.DB.prepare("INSERT INTO additions(member_id, links, contact, hide) VALUES (?, '[]', '[]', ?)").bind(author, '["location"]').run();
  const hidden = await (await get(env, '/api/directory?q=sculpt', viewer)).json();
  assert.equal(hidden.matched, 0);
  assert.equal((await get(env, '/api/entry?key=' + list.entries[0].key + '&v=' + list.version, viewer)).status, 409);
  const detail = await (await get(env, '/api/entry?key=' + list.entries[0].key + '&v=' + hidden.version, viewer)).json();
  assert.equal(detail.intro, '');
  const later = { ...second, id: '10000000000000006', content: 'Another introduction.' };
  await sendAction({ ...action, data: { ...action.data, target_id: later.id, resolved: { messages: { [later.id]: later } } } });
  assert.match(replies.pop(), /was not imported/);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM catalog_messages').first()).n, 2);
  await env.DB.prepare('INSERT INTO catalog_omissions(member_id) VALUES (?)').bind(author).run();
  await env.DB.prepare('DELETE FROM catalog_messages WHERE member_id = ?').bind(author).run();
  await sendAction(action);
  assert.equal(replies.pop(), 'This entry is unavailable.');
  assert.equal((await (await get(env, '/api/directory', viewer)).json()).total, 0);

  assert.equal(wakes, 2, 'declined and omitted introductions never start a matching job');
  // The deferred webhook can time out after the acknowledgement. Its URL is secret.
  const logged = t.mock.method(console, 'error', () => {});
  let delivery;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    delivery = init;
    throw new DOMException(url, 'TimeoutError');
  });
  assert.equal((await sendAction(action)).type, 5);
  assert.equal(delivery.method, 'PATCH');
  assert.equal(delivery.redirect, 'manual');
  assert.ok(delivery.signal instanceof AbortSignal);
  assert.equal(logged.mock.callCount(), 1);
  assert.deepEqual(logged.mock.calls[0].arguments, ['Could not deliver the catalog command result.']);
});

test('a member can remove their age, school year and location for good', { skip: !sqlite }, async (t) => {
  fakeDiscord(t);
  const rest = 'A second paragraph that only arrives on request, with plenty more text in it besides so that it is worth keeping behind the Read more button for this test.';
  const opening = 'Hey, I am Maya, 17, a junior, from Toronto. I build small tools for my school and write about what I learn along the way, mostly for fun, and I would like to meet people who do the same.';
  const students = [
    { id: '42', name: 'Maya', discord: 'maya', age: 17, location: 'Toronto, Canada', posted: '2026-11-03', intro: opening + '\n\n' + rest,
      cuts: { age: [[', 17', '']], grade: [[', a junior', '']], location: [[', from Toronto', '']] } },
    { id: '7', name: 'Kenji', discord: 'kenji', age: 16, location: 'Osaka', posted: '2026-11-02', intro: 'I am Kenji, 16, in Osaka.',
      cuts: { age: [[', 16', '']], location: [[', in Osaka', '']] } },
    { id: '8', name: 'Lukas', discord: 'lukas', posted: '2026-11-01', intro: 'I am Lukas and I like maps.' },
  ];
  const env = makeEnv({ DB: memoryDatabase(t), DIRECTORY: { get: async () => JSON.stringify({ students }) } });
  const maya = await signIn(env, 'member');     // Discord id 42
  const other = await signIn(env, 'norole');    // Discord id 44, no entry
  const list = async (cookies, query = '') => (await get(env, '/api/directory' + query, cookies)).json();
  const entryOf = async (cookies, name, query = '?sort=new') => (await list(cookies, query)).entries.find((person) => person.name === name);
  const fullIntro = async (cookies, name) => {
    const data = await list(cookies, '?sort=new');
    const person = data.entries.find((entry) => entry.name === name);
    return (await (await get(env, `/api/entry?key=${person.key}&v=${data.version}`, cookies)).json()).intro;
  };
  const stored = async () => (await env.DB.prepare('SELECT hide FROM additions WHERE member_id = ?').bind('42').first() || {}).hide;

  // Nothing removed to begin with. Only your own entry says what can be removed.
  let mine = await entryOf(maya.cookies, 'Maya');
  assert.deepEqual([mine.age, mine.location, mine.hide, mine.canHide], [17, 'Toronto, Canada', [], ['age', 'grade', 'location']]);
  assert.equal((await entryOf(maya.cookies, 'Kenji')).canHide, undefined);
  assert.equal((await entryOf(other.cookies, 'Maya')).hide, undefined);

  // Removing the age takes it from under the name and takes the words out of the intro, for everyone.
  const saved = await post(env, '/api/me', { links: [], contact: [], hide: ['age', 'name', 'discord'], revision: 0 }, maya.cookies);
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).hide, ['age']);
  for (const cookies of [maya.cookies, other.cookies]) {
    const seen = await entryOf(cookies, 'Maya');
    assert.deepEqual([seen.age, seen.location], [null, 'Toronto, Canada']);
    assert.match(seen.excerpt, /^Hey, I am Maya, a junior, from Toronto\. I build small tools/);
    assert.doesNotMatch(await fullIntro(cookies, 'Maya'), /17/);
  }
  mine = await entryOf(maya.cookies, 'Maya');
  assert.deepEqual([mine.hide, mine.canHide, mine.editRevision], [['age'], ['grade', 'location'], 1]);
  // Their own entry says where the words that can still be removed stand, in the opening and in the whole intro.
  const wordsAt = (text, marks) => marks.map((mark) => mark.kind + ':' + text.slice(mark.from, mark.to));
  assert.deepEqual(wordsAt(mine.excerpt, mine.excerptMarks), ['grade:a junior', 'location:from Toronto']);
  assert.deepEqual(wordsAt(await fullIntro(maya.cookies, 'Maya'), mine.marks), ['grade:a junior', 'location:from Toronto']);
  assert.equal((await entryOf(other.cookies, 'Maya')).marks, undefined);
  // And how the sentence would read after each removal still open to them.
  assert.deepEqual(mine.previews, { grade: 'Hey, I am Maya, from Toronto.', location: 'Hey, I am Maya, a junior.' });
  assert.equal((await entryOf(other.cookies, 'Maya')).previews, undefined);
  // Nobody else's entry is touched, and the removed age is not found by search.
  assert.deepEqual([(await entryOf(other.cookies, 'Kenji')).age, (await entryOf(other.cookies, 'Kenji')).excerpt], [16, 'I am Kenji, 16, in Osaka.']);
  assert.equal((await list(other.cookies, '?q=toronto')).matched, 1);
  assert.equal((await list(other.cookies, '?q=17')).matched, 0);

  // There is no way back: sending an empty list, or leaving it out, removes nothing from what is removed.
  for (const body of [{ links: [], contact: [], hide: [], revision: 1 }, { links: ['a.example'], contact: [], revision: 2 }]) {
    const again = await post(env, '/api/me', body, maya.cookies);
    assert.equal(again.status, 200);
    assert.deepEqual((await again.json()).hide, ['age']);
  }
  assert.equal(await stored(), '["age"]');
  assert.equal((await entryOf(other.cookies, 'Maya')).age, null);

  // School year and location go the same way, and add to what is already removed.
  assert.equal((await post(env, '/api/me', { links: ['a.example'], contact: [], hide: ['location'], revision: 3 }, maya.cookies)).status, 200);
  assert.equal(await stored(), '["age","location"]');
  let seen = await entryOf(other.cookies, 'Maya');
  assert.deepEqual([seen.age, seen.location], [null, null]);
  assert.match(seen.excerpt, /^Hey, I am Maya, a junior\. I build small tools/);
  assert.equal((await list(other.cookies, '?q=toronto')).matched, 0);
  assert.equal((await post(env, '/api/me', { links: ['a.example'], contact: [], hide: ['grade'], revision: 4 }, maya.cookies)).status, 200);
  assert.equal(await stored(), '["age","grade","location"]');
  assert.match(await fullIntro(other.cookies, 'Maya'), /^Hey, I am Maya\. I build small tools[^]*Read more button for this test\.$/);
  assert.deepEqual((await entryOf(maya.cookies, 'Maya')).canHide, []);
  assert.equal((await list(other.cookies, '?q=junior')).matched, 0);
  assert.equal((await list(other.cookies, '?q=maya')).matched, 1);

  // Taking the last link away does not delete the record of what was removed.
  assert.equal((await post(env, '/api/me', { links: [], contact: [], hide: [], revision: 5 }, maya.cookies)).status, 200);
  assert.equal(await stored(), '["age","grade","location"]');

  // Something an entry does not have cannot be marked as removed.
  const plain = makeEnv({ DB: memoryDatabase(t), DIRECTORY: { get: async () => JSON.stringify({ students: [{ id: '42', name: 'Maya', intro: 'Hello there.' }] }) } });
  const session = await signIn(plain, 'member');
  assert.deepEqual((await (await get(plain, '/api/directory', session.cookies)).json()).entries[0].canHide, []);
  assert.deepEqual((await (await post(plain, '/api/me', { links: [], contact: [], hide: ['age', 'grade'], revision: 0 }, session.cookies)).json()).hide, []);
  assert.equal((await plain.DB.prepare('SELECT COUNT(*) AS n FROM additions').first()).n, 0);
});

test('if what members removed cannot be read, every age, school year and location is left out', async (t) => {
  fakeDiscord(t);
  const students = [{ id: '7', name: 'Kenji', discord: 'kenji', age: 16, location: 'Osaka', posted: '2026-11-02', intro: 'I am Kenji, 16, a sophomore, in Osaka.',
    cuts: { age: [[', 16', '']], grade: [[', a sophomore', '']], location: [[', in Osaka', '']] } }];
  const env = withDb({ DIRECTORY: { get: async () => JSON.stringify({ students }) } });
  const { cookies } = await signIn(env, 'member');
  const kenji = async () => (await (await get(env, '/api/directory', cookies)).json()).entries[0];
  assert.deepEqual([(await kenji()).age, (await kenji()).excerpt], [16, 'I am Kenji, 16, a sophomore, in Osaka.']);
  env.DB.unreadable = true;
  const hidden = await kenji();
  assert.deepEqual([hidden.age, hidden.location, hidden.excerpt], [null, null, 'I am Kenji.']);
  assert.equal((await (await get(env, '/api/directory?q=osaka', cookies)).json()).matched, 0);
  // Owner's own entry on a fail-closed read must not report fake removals in `hide`.
  const ownEnv = withDb({ DIRECTORY: { get: async () => JSON.stringify({ students: [{ ...students[0], id: '42' }] }) } });
  const ownSession = await signIn(ownEnv, 'member');
  ownEnv.DB.unreadable = true;
  const ownEntry = (await (await get(ownEnv, '/api/directory', ownSession.cookies)).json()).entries[0];
  assert.deepEqual([ownEntry.age, ownEntry.hide, ownEntry.canHide], [null, [], []]);
  env.DB.unreadable = false;
  assert.equal((await kenji()).age, 16);
});

test('removing a detail also deletes the messages a member saved from Discord, which are not labelled', { skip: !sqlite }, async (t) => {
  fakeDiscord(t);
  const students = [{ id: '42', name: 'Maya', discord: 'maya', age: 17, posted: '2026-11-03', intro: 'I am Maya, 17.', cuts: { age: [[', 17', '']] } }];
  const env = makeEnv({ DB: memoryDatabase(t), DIRECTORY: { get: async () => JSON.stringify({ students, optOut: [] }) } });
  const { cookies } = await signIn(env, 'member');
  const mine = async () => (await (await get(env, '/api/directory', cookies)).json()).entries[0];
  await mine();   // sets the tables up
  await env.DB.prepare('INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted) VALUES (?, ?, ?, ?, ?, ?)')
    .bind('900', '42', 'maya', 'Maya', 'Also: I turned 17 in March.', '2026-11-04').run();
  await env.DB.prepare('INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted) VALUES (?, ?, ?, ?, ?, ?)')
    .bind('901', '7', 'kenji', 'Kenji', 'Someone else entirely.', '2026-11-04').run();
  let entry = await mine();
  assert.equal(entry.savedMessages, true);
  assert.match(entry.excerpt, /I turned 17 in March/);

  // A save that removes nothing leaves them alone.
  assert.equal((await post(env, '/api/me', { links: ['a.example'], contact: [], hide: [], revision: 0 }, cookies)).status, 200);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM catalog_messages').first()).n, 2);

  assert.equal((await post(env, '/api/me', { links: ['a.example'], contact: [], hide: ['age'], revision: 1 }, cookies)).status, 200);
  const left = await env.DB.prepare('SELECT member_id FROM catalog_messages').all();
  assert.deepEqual(left.results.map((row) => row.member_id), ['7']);
  entry = await mine();
  assert.deepEqual([entry.age, entry.excerpt, entry.savedMessages], [null, 'I am Maya.', undefined]);
});

test('cold sign-in, network and hourly upkeep fit the initialized D1 free-plan budget', { skip: !sqlite }, async t => {
  fakeDiscord(t);
  const db = memoryDatabase(t);
  const { ensureCatalog } = await import('../catalog-storage.js');
  await ensureCatalog(db);
  let queries = 0;
  const env = makeEnv({ DB: { prepare(sql) {
    assert.ok(++queries <= 50, sql);
    return db.prepare(sql);
  } }, DIRECTORY: { get: async () => TWO_PEOPLE } });
  await ensureCatalog(env.DB);
  assert.equal(queries, 1);
  const { cookies } = await signIn(env, 'member');
  assert.equal((await get(env, '/api/network', cookies)).status, 200);
  await db.prepare("INSERT INTO member_status(member_id, building, updated) VALUES ('42','old',0)").run();
  let job;
  await worker.scheduled({ cron: '0 * * * *' }, env, { waitUntil(promise) { job = promise; } });
  await job;
  assert.equal((await db.prepare("SELECT building FROM member_status WHERE member_id = '42'").first()).building, '');
  assert.ok(queries < 35, String(queries));
});

test('OAuth timeouts and unreadable or incomplete Discord responses clear state without a session', async t => {
  const observed = [];
  const deadlines = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('late', 'TimeoutError')));
  let stage, reply;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    observed.push(init);
    if (stage === 'member' && url.endsWith('/token')) return Response.json({ access_token: 'fixture' });
    if (reply === 'timeout') init.signal.throwIfAborted();
    return new Response(reply);
  });
  for ([stage, reply] of [['token', 'timeout'], ['member', 'timeout'], ['token', '<html>'], ['member', '{'],
    ['token', '{"access_token":{}}'], ['member', '{}'], ['member', '{"user":{"id":"42"}}']]) {
    observed.length = 0;
    const { response, cookies } = await signIn(makeEnv(), 'member');
    assert.equal(response.headers.get('Location'), '/?denied=failed');
    assert.equal(cookies, '');
    assert.match(response.headers.getSetCookie()[0], /sqs_oauth_state=;.*Max-Age=0/);
    assert.equal(observed.length, stage === 'member' ? 2 : 1);
    assert.ok(observed.every(init => init.signal instanceof AbortSignal && init.redirect === 'manual'));
  }
  assert.ok(deadlines.mock.calls.every(({ arguments: [ms] }) => ms > 0 && ms <= 10000));
});

test('a bad redirect or timeout yields 502 and a valid redirect shares the original image deadline', async t => {
  const request = new Request(ORIGIN + '/img/test');
  const calls = [];
  let location;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, signal: init.signal });
    if (url.endsWith('/second')) return new Response('bytes', { headers: { 'Content-Type': 'image/png' } });
    if (location === 'timeout') throw new DOMException('late', 'TimeoutError');
    return new Response(null, { status: 302, headers: location === null ? {} : { Location: location } });
  });
  const load = () => servePicture(request, 'https://cdn.example.org/first', { cacheControl: 'no-store' });
  for (location of ['https://[bad', 'https://invalid.example:xyz/', '', null, 'timeout']) {
    calls.length = 0;
    assert.equal((await load()).status, 502);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].signal instanceof AbortSignal);
  }
  calls.length = 0;
  location = '/second';
  const result = await load();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.equal(calls[1].url, 'https://cdn.example.org/second');
  assert.equal(calls[0].signal, calls[1].signal);
});

test('hourly cleanup logs each failed job and still runs the other jobs', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const { ensureCatalog } = await import('../catalog-storage.js');
  const db = memoryDatabase(t);
  await ensureCatalog(db);
  const jobs = ['revoked_sessions', 'member_status', 'member_trips'];
  for (const [index, failed] of jobs.entries()) {
    await db.prepare("INSERT OR REPLACE INTO revoked_sessions VALUES ('old', 1)").run();
    await db.prepare("INSERT OR REPLACE INTO member_status(member_id, building, updated) VALUES ('42', 'old', 1)").run();
    await db.prepare("INSERT OR REPLACE INTO member_trips(id, member_id, request_id, city, city_key, start_day, end_day) VALUES (1, '42', 'a', 'Town', 'town', '2020-01-01', '2020-01-02')").run();
    const env = makeEnv({ DB: { prepare(sql) {
      if (!sql.includes(failed)) return db.prepare(sql);
      if (index === 0) throw new Error('prepare failed');
      return { bind() { return this; }, async run() {
        if (index === 1) throw new Error('write failed');
        return { success: false };
      } };
    } } });
    let job;
    await worker.scheduled({ scheduledTime: Date.now() }, env, { waitUntil(work) { job = work; } });
    await job;
    assert.equal(logged.mock.callCount(), index + 1);
    assert.match(logged.mock.calls[index].arguments[0], [/expired sessions/, /stale statuses/, /old trips/][index]);
    assert.equal(Boolean(await db.prepare('SELECT 1 FROM revoked_sessions').first()), index === 0);
    assert.equal((await db.prepare('SELECT building FROM member_status').first()).building, index === 1 ? 'old' : '');
    assert.equal(Boolean(await db.prepare('SELECT 1 FROM member_trips').first()), index === 2);
  }
});

test('bad optional KV fields stay local to their row and a corrupt directory or opt-out list never reuses a cached roster', async t => {
  fakeDiscord(t);
  const logged = t.mock.method(console, 'error', () => {});
  let stored = JSON.stringify({ students: [
    null, { id: {}, name: 'Invalid' }, { id: '1', name: 'Invalid cuts', cuts: { age: [null] } },
    { id: '2', intro: 'Bad labels', texts: false }, { id: '3', intro: 'Bad labels', texts: {}, cuts: {} },
    { id: '4', intro: 'Bad labels', cuts: { age: [['absent', '']] } },
    { id: '5', intro: 'Bad labels', cuts: { age: [['Bad']] } }, { id: '6', intro: 'Bad labels', cuts: { unknown: [] } },
    { id: '7', name: 'Other', intro: 'Test', grade: 11, matches: {}, links: [null], contact: 'no', subjects: 'bad' },
    { id: '42', name: 'Member', intro: 'Test', subjects: ['Art'] },
  ], messageMatches: { 7: null }, messageMatchReasons: { 7: null }, optOut: ['88'] });
  const env = makeEnv({ DIRECTORY: { get: async () => stored } });
  const { cookies } = await signIn(env, 'member');
  const list = () => get(env, '/api/directory', cookies);
  const valid = stored;
  const entries = (await (await list()).json()).entries;
  assert.deepEqual(entries.map(row => row.name), ['Member', 'Other']);
  assert.deepEqual(entries[1].subjects, []);
  assert.equal(entries[1].grade, '11');
  for (stored of ['', '{"sensitive-fragment"', '{}', '{"students":{},"optOut":[]}', '{"students":[],"optOut":[null]}',
    '{"students":[],"optOut":[" "]}', '{"students":[],"optOut":"7"}', '{"students":[],"demo":"false"}']) {
    const response = await list();
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /Member|Other|sensitive-fragment/);
  }
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map(call => call.arguments)), /sensitive-fragment/);
  stored = valid;
  assert.deepEqual((await (await list()).json()).entries, entries);
});

test('invalid stored removals hide every field on reads and stay hidden across an unrelated edit', async t => {
  fakeDiscord(t);
  const db = memoryDatabase(t);
  const doc = { students: [{ id: '42', name: 'Member', age: 18, location: 'Town', grade: 'Senior',
    intro: 'Hello, 18, Senior, Town.', cuts: { age: [[', 18', '']], location: [[', Town', '']], grade: [[', Senior', '']] } }] };
  const env = makeEnv({ DB: db, DIRECTORY: { get: async () => JSON.stringify(doc) } });
  const { cookies } = await signIn(env, 'member');
  for (const hide of ['{', '{}', 'null', '["bad"]', '[null]', '']) {
    await db.prepare("INSERT OR REPLACE INTO additions VALUES ('42', '{', '[]', 1, ?)").bind(hide).run();
    const list = await (await get(env, '/api/directory', cookies)).json();
    const row = list.entries[0];
    assert.deepEqual([row.age, row.grade, row.location, row.excerpt, row.editRevision], [null, undefined, null, 'Hello.', 1]);
    assert.equal((await (await get(env, '/api/directory?q=Town', cookies)).json()).matched, 0);
    const save = await post(env, '/api/me', { links: ['https://example.org'], contact: [], hide: [], revision: 1 }, cookies);
    assert.equal(save.status, 200);
    assert.deepEqual(JSON.parse((await db.prepare('SELECT hide FROM additions').first()).hide), ['age', 'grade', 'location']);
    assert.equal((await (await get(env, '/api/directory', cookies)).json()).entries[0].excerpt, 'Hello.');
  }
});

test('incomplete D1 reads cannot grant a live session or release hidden fields', async t => {
  fakeDiscord(t);
  t.mock.method(console, 'error', () => {});
  const env = makeEnv();
  const { cookies } = await signIn(env, 'member');
  const prepare = env.DB.prepare;
  let failed = 'SELECT member_id, hide FROM additions';
  env.DB.prepare = sql => sql.startsWith(failed) ? {
    bind() { return this; }, async all() { return { success: false, results: [] }; },
  } : prepare(sql);
  const rows = (await (await get(env, '/api/directory', cookies)).json()).entries;
  assert.ok(rows.every(row => !row.age));
  failed = 'SELECT session_id FROM revoked_sessions';
  assert.equal((await get(env, '/api/directory', cookies)).status, 401);
});

test('a removal made while KV is pending takes effect on this read and malformed omissions block all rows', async t => {
  fakeDiscord(t);
  t.mock.method(console, 'error', () => {});
  const db = memoryDatabase(t);
  const text = JSON.stringify({ students: [{ id: '42', name: 'Member', intro: 'Hello, 18.', age: 18, cuts: { age: [[', 18', '']] } }] });
  const env = makeEnv({ DB: db, DIRECTORY: { get: async () => text } });
  const { cookies } = await signIn(env, 'member');
  const page = await (await get(env, '/api/directory', cookies)).json();
  assert.equal(page.entries[0].age, 18);
  for (const path of ['/api/directory', '/api/entry?key=0&v=' + page.version]) {
    await db.prepare('DELETE FROM additions').run();
    const started = Promise.withResolvers(), pending = Promise.withResolvers();
    env.DIRECTORY.get = () => { started.resolve(); return pending.promise; };
    const reading = get(env, path, cookies);
    await started.promise;
    await db.prepare(`INSERT INTO additions VALUES ('42', '[]', '[]', 1, '["age"]')`).run();
    pending.resolve(text);
    const data = await (await reading).json();
    assert.equal(data.entries ? data.entries[0].excerpt : data.intro, 'Hello.');
  }
  for (const id of ['42 ', '\t42', '', ' ']) {
    await db.prepare('DELETE FROM catalog_omissions').run();
    await db.prepare('INSERT INTO catalog_omissions VALUES (?)').bind(id).run();
    assert.equal((await get(env, '/api/directory', cookies)).status, 503);
  }
});

test('a cached picture stays a stream with fresh response headers and downstream cancellation', async t => {
  const old = globalThis.caches;
  t.after(() => { if (old === undefined) delete globalThis.caches; else globalThis.caches = old; });
  const request = new Request(ORIGIN + '/img/test');
  let pulls = 0, cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { if (++pulls > 2) controller.close(); else controller.enqueue(new Uint8Array([1, 2, 3])); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  globalThis.caches = { default: { match: async () => new Response(stream, { headers: {
    'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=86400', 'X-Origin': 'discard',
  } }) } };
  const picture = await servePicture(request, 'https://cdn.example.org/picture', { cacheControl: 'no-store' });
  assert.equal(pulls, 0);
  assert.equal(picture.headers.get('Content-Type'), 'image/webp');
  assert.equal(picture.headers.get('Cache-Control'), 'no-store');
  assert.equal(picture.headers.get('X-Origin'), null);
  assert.match(picture.headers.get('Content-Security-Policy'), /sandbox/);
  const reader = picture.body.getReader();
  assert.deepEqual([...(await reader.read()).value], [1, 2, 3]);
  assert.equal(pulls, 1);
  await reader.cancel();
  assert.equal(cancelled, true);
});
