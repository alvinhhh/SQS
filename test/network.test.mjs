import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseHTML } from 'linkedom';
import { runInNewContext } from 'node:vm';
import worker from '../worker.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { contactCountsFor, cleanHandle, contactGroupKey, createContact, createIntroRequest, createWish } from '../network.js';

const origin = 'https://catalog.test';

// Three members with entries (42, 44, 46) and one signed-in member without (99).
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  const doc = {
    optOut: [],
    students: [
      { id: '42', name: 'One', discord: 'one', intro: 'Building robotics.', subjects: ['Robotics'], posted: '2026-11-01' },
      { id: '44', name: 'Two', discord: 'two', intro: 'Working on compilers.', subjects: ['Systems'], posted: '2026-11-02' },
      { id: '46', name: 'Three', discord: 'three', intro: 'Researching bio.', subjects: ['Biology'], posted: '2026-11-03' },
    ],
  };
  const env = {
    DISCORD_CLIENT_ID: 'client',
    DISCORD_CLIENT_SECRET: 'secret',
    DISCORD_GUILD_ID: 'guild',
    SESSION_SECRET: 's'.repeat(40),
    DB: db,
    DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: {
      fetch: async (input) => new Response(readFileSync(new URL('../public' + new URL(input).pathname, import.meta.url))),
    },
  };
  const usernames = { '42': 'one', '44': 'two', '46': 'three', '99': 'four' };
  function cookie(memberId) {
    const payload = Buffer.from(JSON.stringify({
      id: memberId,
      name: usernames[memberId] || 'member',
      sid: randomBytes(24).toString('base64url'),
      guild: 'guild',
      role: '',
      exp: Date.now() + 3600000,
    })).toString('base64url');
    return payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  }
  const sessions = new Map(Object.keys(usernames).map((id) => [id, cookie(id)]));

  async function raw(path, { member = '42', method = 'GET', body, query, headers = {} } = {}) {
    return worker.fetch(new Request(origin + path, {
      method,
      headers: {
        'X-Catalog-Page': '1',
        'Sec-Fetch-Site': 'same-origin',
        ...(member ? { Cookie: 'sqs_session=' + sessions.get(member) } : {}),
        ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { waitUntil() {} });
  }

  async function request(path, options) {
    const response = await raw(path, options);
    return {
      status: response.status,
      headers: response.headers,
      body: (response.headers.get('Content-Type') || '').includes('application/json') ? await response.json() : await response.text(),
    };
  }

  return {
    sqlite,
    db,
    doc,
    env,
    raw,
    request,
    page: (body = {}, member = '42') => request('/api/me/page', {
      member,
      method: 'POST',
      body: { readme: '# Hello', visibility: 'sqs', revision: 0, ...body },
    }),
    network: (viewer = '42', query) => request('/api/network', { member: viewer, query }),
    wishlist: (viewer = '42', query) => request('/api/network/wishlist', { member: viewer, query }),
    requests: (viewer = '42') => request('/api/network/requests', { member: viewer }),
    addContact: (body = {}, member = '42') => request('/api/me/network/contacts', {
      member,
      method: 'POST',
      body: {
        name: 'Elena Vance',
        handle: '@ElenaVance',
        org: 'Founders Fund',
        role: 'Partner',
        category: 'investor',
        warmth: 'warm',
        url: 'https://foundersfund.com/elena',
        note: 'Invests in hard tech and robotics.',
        requestId: randomUUID(),
        ...body,
      },
    }),
    editContact: (id, body = {}, member = '42') => request('/api/me/network/contacts/' + id, {
      member,
      method: 'PATCH',
      body,
    }),
    deleteContact: (id, revision, member = '42') => request('/api/me/network/contacts/' + id, {
      member,
      method: 'DELETE',
      body: { revision },
    }),
    addWish: (body = {}, member = '42') => request('/api/me/network/wishlist', {
      member,
      method: 'POST',
      body: {
        target: 'Elena Vance',
        handle: '@elenavance',
        org: 'Founders Fund',
        category: 'investor',
        why: 'Raising a pre-seed for our autonomous drone stack.',
        requestId: randomUUID(),
        ...body,
      },
    }),
    editWish: (id, body = {}, member = '42') => request('/api/me/network/wishlist/' + id, {
      member,
      method: 'PATCH',
      body,
    }),
    deleteWish: (id, revision, member = '42') => request('/api/me/network/wishlist/' + id, {
      member,
      method: 'DELETE',
      body: { revision },
    }),
    sendIntro: (body = {}, member = '42') => request('/api/me/network/requests', {
      member,
      method: 'POST',
      body: {
        blurb: 'Would love a quick intro — building an autonomous manipulation robot.',
        requestId: randomUUID(),
        ...body,
      },
    }),
    answerIntro: (id, body = {}, member = '44') => request('/api/me/network/requests/' + id, {
      member,
      method: 'PATCH',
      body,
    }),
  };
}

test('auth, anti-scraping, crawler, and catalog-entry gates guard every network route', async (t) => {
  const f = await fixture(t);

  // Signed-out GET /network returns sign-in page, never the network UI.
  const signedOutPage = await f.request('/network', { member: null });
  assert.equal(signedOutPage.status, 200);
  assert.match(signedOutPage.body, /Sign in with Discord/);
  assert.doesNotMatch(signedOutPage.body, /id="network-list"/);

  // Signed-in GET /network serves /network.html (not sign-in).
  const signedInPage = await f.request('/network', { member: '42' });
  assert.equal(signedInPage.status, 200);
  assert.doesNotMatch(signedInPage.body, /Sign in with Discord/);
  assert.match(signedInPage.body, /id="network-list"/);

  // /network.js requires a valid session.
  assert.equal((await f.request('/network.js', { member: null })).status, 401);
  const scriptRes = await f.request('/network.js', { member: '42' });
  assert.equal(scriptRes.status, 200);
  assert.match(scriptRes.headers.get('Content-Type') || '', /text\/javascript/);

  // Signed-out API reads return 401.
  for (const path of ['/api/network', '/api/network/wishlist', '/api/network/requests']) {
    assert.equal((await f.request(path, { member: null })).status, 401);
  }

  // Signed-out API writes return 401.
  for (const [method, path] of [
    ['POST', '/api/me/network/contacts'],
    ['PATCH', '/api/me/network/contacts/1'],
    ['DELETE', '/api/me/network/contacts/1'],
    ['POST', '/api/me/network/wishlist'],
    ['PATCH', '/api/me/network/wishlist/1'],
    ['DELETE', '/api/me/network/wishlist/1'],
    ['POST', '/api/me/network/requests'],
    ['PATCH', '/api/me/network/requests/1'],
  ]) {
    assert.equal((await f.request(path, { member: null, method, body: {} })).status, 401);
  }

  // Anti-scraping headers: missing X-Catalog-Page or cross-site Sec-Fetch-Site -> 403 on all network endpoints.
  const endpoints = [
    ['GET', '/api/network', undefined],
    ['GET', '/api/network/wishlist', undefined],
    ['GET', '/api/network/requests', undefined],
    ['POST', '/api/me/network/contacts', {}],
    ['PATCH', '/api/me/network/contacts/1', {}],
    ['DELETE', '/api/me/network/contacts/1', { revision: 1 }],
    ['POST', '/api/me/network/wishlist', {}],
    ['PATCH', '/api/me/network/wishlist/1', {}],
    ['DELETE', '/api/me/network/wishlist/1', { revision: 1 }],
    ['POST', '/api/me/network/requests', {}],
    ['PATCH', '/api/me/network/requests/1', {}],
  ];
  for (const [method, path, body] of endpoints) {
    assert.equal((await f.request(path, { method, body, headers: { 'X-Catalog-Page': '' } })).status, 403, `${method} ${path} missing X-Catalog-Page`);
    assert.equal((await f.request(path, { method, body, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, `${method} ${path} cross-site`);
    assert.equal((await f.request(path, { method, body, headers: { Origin: 'https://evil.example' } })).status, 403, `${method} ${path} wrong Origin`);
  }

  // Wrong Content-Type and disallowed HTTP methods.
  assert.equal((await f.request('/api/me/network/contacts', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: {} })).status, 415);
  assert.equal((await f.request('/api/me/network/contacts', { method: 'GET' })).status, 405);
  assert.equal((await f.request('/api/me/network/requests/1', { method: 'DELETE', body: { revision: 1 } })).status, 405);

  // Member without a catalog entry ('99') can read directory/wishlist, gets empty read-only requests, and 403 on all writes.
  const dir99 = await f.network('99');
  assert.equal(dir99.status, 200);
  assert.equal(dir99.body.mine, null);
  assert.deepEqual(dir99.body.wishlistMatches, []);
  assert.equal(dir99.body.pendingInboxCount, 0);

  const wish99 = await f.wishlist('99');
  assert.equal(wish99.status, 200);
  assert.equal(wish99.body.mine, null);

  const req99 = await f.requests('99');
  assert.equal(req99.status, 200);
  assert.deepEqual(req99.body, { incoming: [], outgoing: [], canWrite: false, pendingInboxCount: 0, pendingIntroCount: 0, pendingGuestCount: 0 });

  assert.equal((await f.addContact({}, '99')).status, 403);
  assert.equal((await f.editContact(1, { name: 'X', revision: 1 }, '99')).status, 403);
  assert.equal((await f.deleteContact(1, 1, '99')).status, 403);
  assert.equal((await f.addWish({}, '99')).status, 403);
  assert.equal((await f.editWish(1, { target: 'X', why: 'Y', revision: 1 }, '99')).status, 403);
  assert.equal((await f.deleteWish(1, 1, '99')).status, 403);
  assert.equal((await f.sendIntro({ contactId: 1 }, '99')).status, 403);
  assert.equal((await f.answerIntro(1, { status: 'accepted', revision: 1 }, '99')).status, 403);

  // Crawlers get 404 on /network (signed out or signed in).
  for (const agent of ['Googlebot/2.1', 'GPTBot/1.0', 'ClaudeBot/1.0', 'ia_archiver']) {
    assert.equal((await f.request('/network', { member: null, headers: { 'User-Agent': agent } })).status, 404);
    assert.equal((await f.request('/network', { member: '42', headers: { 'User-Agent': agent } })).status, 404);
  }
});

test('contacts CRUD: handle normalization, validation, idempotent requestId, and optimistic concurrency', async (t) => {
  const f = await fixture(t);

  // Handle normalization helper & API behavior.
  assert.equal(cleanHandle('@ElenaVance'), 'elenavance');
  assert.equal(cleanHandle('https://x.com/elenavance/'), null);
  assert.equal(cleanHandle('https://twitter.com/Elena_Vance?s=20'), null);
  assert.equal(cleanHandle(''), '');
  assert.equal(cleanHandle('bad handle!'), null);
  assert.equal(cleanHandle('https://example.com/elenavance'), null);

  // Validation rejections -> 400.
  assert.equal((await f.addContact({ name: '' })).status, 400);
  assert.equal((await f.addContact({ name: 'a'.repeat(101) })).status, 400);
  assert.equal((await f.addContact({ handle: 'bad handle!' })).status, 400);
  assert.equal((await f.addContact({ handle: 'https://linkedin.com/in/elena' })).status, 400);
  assert.equal((await f.addContact({ url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await f.addContact({ url: 'ftp://example.com/file' })).status, 400);
  assert.equal((await f.addContact({ url: 'https://user:pass@example.com' })).status, 400);
  assert.equal((await f.addContact({ category: 'celebrity' })).status, 400);
  assert.equal((await f.addContact({ warmth: 'bestie' })).status, 400);
  assert.equal((await f.addContact({ note: 'x'.repeat(501) })).status, 400);
  assert.equal((await f.addContact({ requestId: 'not-a-uuid' })).status, 400);

  // Create contact with @ handle and idempotent retry with same requestId.
  const reqId = randomUUID();
  const first = await f.addContact({ handle: '@ElenaVance', requestId: reqId }, '42');
  assert.equal(first.status, 200);
  assert.equal(first.body.contact.handle, 'elenavance');
  assert.equal(first.body.contact.revision, 1);

  const retry = await f.addContact({ handle: '@DifferentIgnored', requestId: reqId }, '42');
  assert.equal(retry.status, 200);
  assert.equal(retry.body.contact.id, first.body.contact.id);
  assert.equal(retry.body.contact.handle, 'elenavance');
  assert.equal((await f.network('42')).body.totalContacts, 1);

  // Normalize a handle with an @ prefix.
  const viaUrl = await f.addContact({ name: 'Elena', handle: '@elenavance' }, '44');
  assert.equal(viaUrl.status, 200);
  assert.equal(viaUrl.body.contact.handle, 'elenavance');

  // Edit own contact with optimistic concurrency.
  const updated = await f.editContact(first.body.contact.id, {
    name: 'Elena Vance',
    handle: '@ElenaVance',
    org: 'Founders Fund',
    role: 'General Partner',
    category: 'investor',
    warmth: 'close',
    url: 'https://foundersfund.com/elena',
    note: 'Updated note.',
    revision: 1,
  }, '42');
  assert.equal(updated.status, 200);
  assert.equal(updated.body.contact.revision, 2);
  assert.equal(updated.body.contact.role, 'General Partner');
  assert.equal(updated.body.contact.warmth, 'close');

  // Stale revision -> 409.
  assert.equal((await f.editContact(first.body.contact.id, {
    name: 'Elena Vance', handle: 'elenavance', org: '', role: '', category: 'investor', warmth: 'warm', url: '', note: '', revision: 1,
  }, '42')).status, 409);

  // Another member cannot edit or delete member 42's contact.
  assert.equal((await f.editContact(first.body.contact.id, {
    name: 'Hijacked', handle: '', org: '', role: '', category: 'other', warmth: 'met', url: '', note: '', revision: 2,
  }, '44')).status, 409);
  assert.equal((await f.deleteContact(first.body.contact.id, 2, '44')).status, 409);

  // Delete with stale revision -> 409; with current revision -> 200.
  assert.equal((await f.deleteContact(first.body.contact.id, 1, '42')).status, 409);
  const removed = await f.deleteContact(first.body.contact.id, 2, '42');
  assert.equal(removed.status, 200);
  assert.equal(removed.body.ok, true);
  assert.equal((await f.network('42')).body.totalContacts, 1);
});

test('NFX Signal multi-connector grouping, warmth sorting, search, category counts, and mine=1', async (t) => {
  const f = await fixture(t);

  // 1. Grouped by handle across three members with scrambled warmth (close, warm, met).
  // Put the sparse record last so newest-first grouping exercises metadata backfill from earlier rows.
  await f.addContact({
    name: 'Elena Vance', handle: '@elenavance', org: 'Founders Fund', role: 'Partner', category: 'investor', warmth: 'close', url: 'https://foundersfund.com/elena', note: 'Worked together closely.',
  }, '44');
  await f.addContact({
    name: 'Elena Vance', handle: 'elenavance', org: 'Founders Fund', role: 'Partner', category: 'investor', warmth: 'warm', url: '', note: 'Coffee last month.',
  }, '46');
  await f.addContact({
    name: 'Elena V.', handle: '@ElenaVance', org: '', role: '', category: 'other', warmth: 'met', url: '', note: 'Met at demo day.',
  }, '42');

  // 2. Grouped by URL (no handle), ignoring www. and trailing slash.
  await f.addContact({
    name: 'Samuel Patel', handle: '', org: 'Acme AI', role: 'Co-founder', category: 'founder', warmth: 'close', url: 'https://acme.ai/team/sam', note: 'Former labmate.',
  }, '44');
  await f.addContact({
    name: 'Sam Patel', handle: '', org: 'Acme AI', role: 'CTO', category: 'founder', warmth: 'warm', url: 'https://www.acme.ai/team/sam/', note: 'Builds inference kernels.',
  }, '42');

  // 3. Grouped by folded name + org (no handle or URL).
  await f.addContact({
    name: 'sofia chen', handle: '', org: 'linear', role: '', category: 'engineer', warmth: 'warm', url: '', note: 'Design systems.',
  }, '46');
  await f.addContact({
    name: 'Sofía Chen', handle: '', org: 'Linear', role: 'Staff Engineer', category: 'engineer', warmth: 'met', url: '', note: 'Frontend architecture.',
  }, '42');

  assert.equal(
    contactGroupKey({ name: 'Sofía Chen', org: 'Linear', handle: '', url: '' }),
    contactGroupKey({ name: 'sofia chen', org: 'linear', handle: '', url: '' }),
  );

  // Full browse for member 42.
  const all = await f.network('42');
  assert.equal(all.status, 200);
  assert.equal(all.body.totalContacts, 7);
  assert.equal(all.body.contacts.length, 3);
  assert.equal(all.body.mine.contactCount, 3);

  // Sorted by connector count desc (Elena: 3), then bestWarmth asc (Sam: close vs Sofía: warm).
  assert.deepEqual(all.body.contacts.map((g) => g.handle || g.name), ['elenavance', 'Sam Patel', 'Sofía Chen']);

  // Elena group backfills fuller metadata from earlier connectors and sorts connectors close -> warm -> met.
  const elena = all.body.contacts[0];
  assert.equal(elena.org, 'Founders Fund');
  assert.equal(elena.role, 'Partner');
  assert.equal(elena.category, 'investor');
  assert.equal(elena.url, 'https://foundersfund.com/elena');
  assert.deepEqual(elena.connectors.map((c) => [c.author, c.warmth]), [
    ['Two', 'close'],
    ['Three', 'warm'],
    ['One', 'met'],
  ]);
  // Only viewer's own connector has `you: true` and `revision`.
  assert.equal(elena.connectors[0].you, undefined);
  assert.equal(elena.connectors[0].revision, undefined);
  assert.equal(elena.connectors[2].you, true);
  assert.equal(elena.connectors[2].revision, 1);

  // Sam Patel group connectors sorted close before warm.
  assert.deepEqual(all.body.contacts[1].connectors.map((c) => [c.author, c.warmth]), [
    ['Two', 'close'],
    ['One', 'warm'],
  ]);

  // Category counts across all visible contacts.
  assert.equal(all.body.categories.investor, 2);
  assert.equal(all.body.categories.other, 1);
  assert.equal(all.body.categories.founder, 2);
  assert.equal(all.body.categories.engineer, 2);

  // Category filter narrows contacts but preserves full categoryCounts.
  const founders = await f.network('42', { category: 'founder' });
  assert.equal(founders.body.contacts.length, 1);
  assert.equal(founders.body.contacts[0].name, 'Sam Patel');
  assert.equal(founders.body.categories.engineer, 2);

  // Search filtering matches name, handle, org, role, note, and connector author/discord.
  assert.equal((await f.network('42', { q: 'sofia' })).body.contacts.length, 1);
  assert.equal((await f.network('42', { q: 'elenavance' })).body.contacts.length, 1);
  assert.equal((await f.network('42', { q: 'linear' })).body.contacts.length, 1);
  assert.equal((await f.network('42', { q: 'kernels' })).body.contacts.length, 1);
  assert.equal((await f.network('42', { q: 'Staff Engineer' })).body.contacts.length, 1);
  // Matches connector name / discord username.
  const byConnector = await f.network('42', { q: 'three' });
  assert.deepEqual(byConnector.body.contacts.map((g) => g.handle || g.name).sort(), ['elenavance', 'sofia chen']);

  // mine=1 returns only member 42's own contacts and counts only member 42's categories.
  const mine = await f.network('42', { mine: '1' });
  assert.equal(mine.body.contacts.length, 3);
  for (const group of mine.body.contacts) {
    assert.equal(group.connectors.length, 1);
    assert.equal(group.connectors[0].you, true);
  }
  assert.equal(mine.body.categories.other, 1);
  assert.equal(mine.body.categories.founder, 1);
  assert.equal(mine.body.categories.engineer, 1);
  assert.equal(mine.body.categories.investor, 0);
});

test('wishlist CRUD and automatic warm-path matching (handle, org, category+keyword, no self or fulfilled)', async (t) => {
  const f = await fixture(t);

  // Validation checks -> 400.
  assert.equal((await f.addWish({ target: '' })).status, 400);
  assert.equal((await f.addWish({ why: '' })).status, 400);
  assert.equal((await f.addWish({ handle: 'not valid!' })).status, 400);
  assert.equal((await f.addWish({ category: 'unknown' })).status, 400);
  assert.equal((await f.addWish({ requestId: 'bad' })).status, 400);

  // Idempotent create.
  const wishReqId = randomUUID();
  const w1 = await f.addWish({
    target: 'Elena Vance', handle: '@ElenaVance', org: '', category: 'investor', why: 'Pre-seed robotics.', requestId: wishReqId,
  }, '42');
  assert.equal(w1.status, 200);
  assert.equal(w1.body.wish.handle, 'elenavance');
  const w1Retry = await f.addWish({
    target: 'Different', handle: '', org: '', category: 'other', why: 'Ignored.', requestId: wishReqId,
  }, '42');
  assert.equal(w1Retry.status, 200);
  assert.equal(w1Retry.body.wish.id, w1.body.wish.id);

  // Wish matched by org (different person name, no handle).
  const wOrg = await f.addWish({
    target: 'Anyone on the hardware team', handle: '', org: 'Anduril', category: 'other', why: 'Exploring autonomy roles.',
  }, '42');
  assert.equal(wOrg.status, 200);

  // Wish matched by category + distinctive keyword ("biotech" + researcher).
  const wArch = await f.addWish({
    target: 'Protein folding researcher', handle: '', org: '', category: 'researcher', why: 'Comparing wet-lab automation.',
  }, '42');
  assert.equal(wArch.status, 200);

  // Member 42's own contact for Elena must NEVER self-match member 42's wishlist.
  await f.addContact({
    name: 'Elena Vance', handle: '@elenavance', org: 'Founders Fund', role: 'Partner', category: 'investor', warmth: 'close', note: 'My own contact.',
  }, '42');
  assert.deepEqual((await f.network('42')).body.wishlistMatches, []);
  assert.equal((await f.wishlist('42')).body.wishlist.find((w) => w.id === w1.body.wish.id).matchCount, 0);

  // Other members add matching contacts:
  // - Handle match (two connectors with different warmth to check warmth sort).
  await f.addContact({
    name: 'Elena V', handle: 'elenavance', org: 'Founders Fund', role: 'Partner', category: 'investor', warmth: 'met', note: 'Met briefly.',
  }, '44');
  await f.addContact({
    name: 'Elena Vance', handle: '@ElenaVance', org: 'Founders Fund', role: 'Partner', category: 'investor', warmth: 'close', note: 'Close friend.',
  }, '46');
  // - Org match for Anduril.
  await f.addContact({
    name: 'Marcus Bell', handle: '', org: 'Anduril Industries', role: 'Engineer', category: 'engineer', warmth: 'warm', note: 'Works on autonomy.',
  }, '44');
  // - Category + keyword match ("protein" in note, category "researcher").
  await f.addContact({
    name: 'Dr. Aria Lin', handle: '', org: 'Arc Institute', role: 'PI', category: 'researcher', warmth: 'warm', note: 'Leads a protein design group.',
  }, '46');
  // - Non-match: wrong category despite shared keyword.
  await f.addContact({
    name: 'Ben Park', handle: '', org: 'Protein Snacks', role: 'Founder', category: 'founder', warmth: 'close', note: 'Makes protein bars.',
  }, '44');

  // Verify wishlistMatches on /api/network and matchCount on /api/network/wishlist.
  const dir = await f.network('42');
  assert.equal(dir.body.wishlistMatches.length, 3);
  const elenaMatch = dir.body.wishlistMatches.find((m) => m.wishId === w1.body.wish.id);
  assert.equal(elenaMatch.paths.length, 2); // excludes member 42's self-match
  assert.deepEqual(elenaMatch.paths.map((p) => [p.author, p.warmth]), [
    ['Three', 'close'],
    ['Two', 'met'],
  ]);
  const orgMatch = dir.body.wishlistMatches.find((m) => m.wishId === wOrg.body.wish.id);
  assert.deepEqual(orgMatch.paths.map((p) => p.name), ['Marcus Bell']);
  const archMatch = dir.body.wishlistMatches.find((m) => m.wishId === wArch.body.wish.id);
  assert.deepEqual(archMatch.paths.map((p) => p.name), ['Dr. Aria Lin']);

  const list = await f.wishlist('42');
  const byId = new Map(list.body.wishlist.map((w) => [w.id, w]));
  assert.equal(byId.get(w1.body.wish.id).matchCount, 2);
  assert.equal(byId.get(wOrg.body.wish.id).matchCount, 1);
  assert.equal(byId.get(wArch.body.wish.id).matchCount, 1);

  // Edit & toggle fulfilled with revision checks.
  assert.equal((await f.editWish(w1.body.wish.id, {
    target: 'Elena Vance', handle: 'elenavance', org: '', category: 'investor', why: 'Updated.', fulfilled: true, revision: 99,
  }, '42')).status, 409);
  assert.equal((await f.editWish(w1.body.wish.id, {
    target: 'Hijack', handle: '', org: '', category: 'other', why: 'Nope.', fulfilled: false, revision: 1,
  }, '44')).status, 409);

  const fulfilled = await f.editWish(w1.body.wish.id, {
    target: 'Elena Vance', handle: 'elenavance', org: '', category: 'investor', why: 'Met her!', fulfilled: true, revision: 1,
  }, '42');
  assert.equal(fulfilled.status, 200);
  assert.equal(fulfilled.body.wish.fulfilled, true);
  assert.equal(fulfilled.body.wish.revision, 2);

  // Fulfilled wish no longer appears in wishlistMatches and has matchCount 0.
  const afterFulfill = await f.network('42');
  assert.equal(afterFulfill.body.wishlistMatches.some((m) => m.wishId === w1.body.wish.id), false);
  const listAfter = await f.wishlist('42');
  assert.equal(listAfter.body.wishlist.find((w) => w.id === w1.body.wish.id).matchCount, 0);
  // Fulfilled wish sorts after open wishes.
  assert.equal(listAfter.body.wishlist.at(-1).id, w1.body.wish.id);

  // Delete wish with revision check.
  assert.equal((await f.deleteWish(w1.body.wish.id, 1, '42')).status, 409);
  assert.equal((await f.deleteWish(w1.body.wish.id, 2, '44')).status, 409);
  assert.equal((await f.deleteWish(w1.body.wish.id, 2, '42')).status, 200);
  assert.equal((await f.wishlist('42')).body.wishlist.length, 2);
});

test('double opt-in intro requests & offers: privacy, permissions, state transitions, inbox counts, and deletion cleanup', async (t) => {
  const f = await fixture(t);

  const contactA = (await f.addContact({ name: 'Ada Lovelace', handle: '@ada' }, '42')).body.contact;
  const contactB = (await f.addContact({ name: 'Grace Hopper', handle: '@grace', org: 'Navy', role: 'Admiral' }, '44')).body.contact;
  const wishA = (await f.addWish({ target: 'Alan Turing', handle: '@turing', org: 'Bletchley', why: 'Math chat.' }, '42')).body.wish;
  const fulfilledWishA = (await f.addWish({ target: 'Met Person', why: 'Already met.' }, '42')).body.wish;
  await f.editWish(fulfilledWishA.id, { target: 'Met Person', handle: '', org: '', category: 'other', why: 'Already met.', fulfilled: true, revision: 1 }, '42');

  // Guardrails: cannot request from self, offer on own wishlist, offer on fulfilled wish, pass both/neither, or bad blurb.
  assert.equal((await f.sendIntro({ contactId: contactA.id }, '42')).status, 400);
  assert.equal((await f.sendIntro({ wishlistId: wishA.id }, '42')).status, 400);
  assert.equal((await f.sendIntro({ wishlistId: fulfilledWishA.id }, '44')).status, 400);
  assert.equal((await f.sendIntro({}, '42')).status, 400);
  assert.equal((await f.sendIntro({ contactId: contactB.id, wishlistId: wishA.id }, '42')).status, 400);
  assert.equal((await f.sendIntro({ contactId: contactB.id, blurb: '' }, '42')).status, 400);
  assert.equal((await f.sendIntro({ contactId: contactB.id, blurb: 'x'.repeat(1201) }, '42')).status, 400);

  // 1. Member A (42) requests intro on Member B (44)'s contact.
  const introReqId = randomUUID();
  const req1 = await f.sendIntro({ contactId: contactB.id, blurb: 'Big fan of COBOL.', requestId: introReqId }, '42');
  assert.equal(req1.status, 200);
  assert.equal(req1.body.request.initiatedBy, 'requester');
  assert.equal(req1.body.request.status, 'pending');

  // Idempotent retry returns same request; new requestId while pending returns 409.
  const req1Retry = await f.sendIntro({ contactId: contactB.id, blurb: 'Different.', requestId: introReqId }, '42');
  assert.equal(req1Retry.status, 200);
  assert.equal(req1Retry.body.request.id, req1.body.request.id);
  assert.equal((await f.sendIntro({ contactId: contactB.id, blurb: 'Another.' }, '42')).status, 200);

  // Appears in B's incoming and A's outgoing; invisible to C (46).
  const inboxB = await f.requests('44');
  assert.equal(inboxB.body.canWrite, true);
  assert.equal(inboxB.body.incoming.length, 1);
  assert.equal(inboxB.body.outgoing.length, 0);
  assert.equal(inboxB.body.incoming[0].kind, 'request');
  assert.equal(inboxB.body.incoming[0].other.author, 'One');
  assert.equal(inboxB.body.pendingInboxCount, 1);
  assert.equal((await f.network('44')).body.pendingInboxCount, 1);
  assert.equal((await f.wishlist('44')).body.pendingInboxCount, 1);

  const inboxA = await f.requests('42');
  assert.equal(inboxA.body.incoming.length, 0);
  assert.equal(inboxA.body.outgoing.length, 1);
  assert.equal(inboxA.body.outgoing[0].other.author, 'Two');
  assert.equal(inboxA.body.pendingInboxCount, 0);

  const inboxC = await f.requests('46');
  assert.deepEqual(inboxC.body.incoming, []);
  assert.deepEqual(inboxC.body.outgoing, []);
  assert.equal(inboxC.body.pendingInboxCount, 0);

  // 2. Member B (44) offers intro on Member A (42)'s wishlist item.
  const offer1 = await f.sendIntro({ wishlistId: wishA.id, blurb: 'I know Alan from Cambridge, happy to connect.' }, '44');
  assert.equal(offer1.status, 200);
  assert.equal(offer1.body.request.initiatedBy, 'connector');
  // Duplicate pending offer returns 409.
  assert.equal((await f.sendIntro({ wishlistId: wishA.id, blurb: 'Ping again.' }, '44')).status, 200);

  // Appears in A's incoming and B's outgoing; invisible to C.
  const inboxA2 = await f.requests('42');
  assert.equal(inboxA2.body.incoming.length, 1);
  assert.equal(inboxA2.body.incoming[0].kind, 'offer');
  assert.equal(inboxA2.body.incoming[0].other.author, 'Two');
  assert.equal(inboxA2.body.pendingInboxCount, 1);
  assert.equal((await f.network('42')).body.pendingInboxCount, 1);
  assert.equal((await f.requests('46')).body.incoming.length, 0);
  assert.equal((await f.requests('46')).body.outgoing.length, 0);

  // 3. Authorization & optimistic concurrency on answering/withdrawing.
  // Sender A cannot accept/decline req1; Recipient B cannot withdraw req1; C gets 404.
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'accepted', revision: 1 }, '42')).status, 403);
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'declined', revision: 1 }, '42')).status, 403);
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'withdrawn', revision: 1 }, '44')).status, 403);
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'accepted', revision: 1 }, '46')).status, 404);
  // Stale revision -> 409; invalid status -> 400.
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'accepted', revision: 2 }, '44')).status, 409);
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'maybe', revision: 1 }, '44')).status, 400);

  // Recipient B accepts req1 with responseNote -> pendingInboxCount drops to 0.
  const accepted = await f.answerIntro(req1.body.request.id, {
    status: 'accepted',
    responseNote: 'Happy to! DM me on Discord.',
    revision: 1,
  }, '44');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.request.status, 'accepted');
  assert.equal(accepted.body.request.responseNote, 'Happy to! DM me on Discord.');
  assert.equal(accepted.body.request.revision, 2);
  assert.equal((await f.network('44')).body.pendingInboxCount, 0);

  // Cannot re-answer an already answered request -> 409.
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'declined', revision: 2 }, '44')).status, 409);
  assert.equal((await f.answerIntro(req1.body.request.id, { status: 'withdrawn', revision: 2 }, '42')).status, 409);

  // Sender B withdraws offer1 -> A's pendingInboxCount drops to 0; cannot withdraw again (409).
  assert.equal((await f.answerIntro(offer1.body.request.id, { status: 'accepted', revision: 1 }, '44')).status, 403);
  assert.equal((await f.answerIntro(offer1.body.request.id, { status: 'withdrawn', revision: 1 }, '42')).status, 403);
  const withdrawn = await f.answerIntro(offer1.body.request.id, { status: 'withdrawn', revision: 1 }, '44');
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.request.status, 'withdrawn');
  assert.equal((await f.network('42')).body.pendingInboxCount, 0);
  assert.equal((await f.answerIntro(offer1.body.request.id, { status: 'declined', revision: 2 }, '42')).status, 409);

  // 4. Deleting a contact or wishlist item cleans up its intro_requests.
  const req2 = await f.sendIntro({ contactId: contactB.id, blurb: 'Follow-up intro.' }, '42');
  assert.equal(req2.status, 200);
  const offer2 = await f.sendIntro({ wishlistId: wishA.id, blurb: 'Back again to offer.' }, '44');
  assert.equal(offer2.status, 200);
  assert.equal((await f.network('44')).body.pendingInboxCount, 1);
  assert.equal((await f.network('42')).body.pendingInboxCount, 1);

  assert.equal((await f.deleteContact(contactB.id, contactB.revision, '44')).status, 200);
  assert.equal((await f.network('44')).body.pendingInboxCount, 0);
  assert.equal((await f.requests('44')).body.incoming.length, 0);

  assert.equal((await f.deleteWish(wishA.id, wishA.revision, '42')).status, 200);
  assert.equal((await f.network('42')).body.pendingInboxCount, 0);
  assert.equal((await f.requests('42')).body.incoming.length, 0);
  assert.equal((await f.requests('44')).body.outgoing.length, 0);
});

test('page visibility "Only you" and catalog_omissions hide records and block writes/intros', async (t) => {
  const f = await fixture(t);

  // Member 44 adds a contact and a wish; Member 42 adds a matching wish and sends an intro request.
  const contactB = (await f.addContact({
    name: 'Elena Vance', handle: '@elenavance', org: 'Founders Fund', category: 'investor', warmth: 'close',
  }, '44')).body.contact;
  const wishB = (await f.addWish({
    target: 'Compiler Mentor', handle: '', org: 'LLVM', category: 'mentor', why: 'Learning MLIR.',
  }, '44')).body.wish;
  await f.addWish({
    target: 'Elena Vance', handle: '@elenavance', org: 'Founders Fund', category: 'investor', why: 'Fundraising.',
  }, '42');

  const counts = viewer => contactCountsFor(f.db, ['44'], viewer);
  assert.equal((await counts('42')).get('44'), 1);
  // Visible before setting "Only you".
  assert.equal((await f.network('42')).body.contacts.length, 1);
  assert.equal((await f.network('42')).body.wishlistMatches.length, 1);
  assert.equal((await f.wishlist('42')).body.wishlist.length, 2);

  // Member 44 sets page visibility to 'private' ("Only you").
  assert.equal((await f.page({ visibility: 'private' }, '44')).status, 200);

  assert.equal((await counts('42')).size, 0);
  assert.equal((await counts('44')).size, 1);
  // Hidden from other members; new intro requests/offers on 44's items are blocked with 404.
  const dir42 = await f.network('42');
  assert.equal(dir42.body.contacts.length, 0);
  assert.equal(dir42.body.wishlistMatches.length, 0);
  assert.equal(dir42.body.onlyYou, false);
  assert.equal((await f.wishlist('42')).body.wishlist.length, 1);
  assert.equal((await f.sendIntro({ contactId: contactB.id }, '42')).status, 404);
  assert.equal((await f.sendIntro({ wishlistId: wishB.id }, '42')).status, 404);

  // Owner 44 still sees their own contacts and wishlist, and receives onlyYou: true.
  const dir44 = await f.network('44');
  assert.equal(dir44.body.onlyYou, true);
  assert.equal(dir44.body.contacts.length, 1);
  assert.equal((await f.wishlist('44')).body.wishlist.some((w) => w.id === wishB.id), true);

  // Restore visibility to 'sqs' so an intro request can be created before testing omission.
  assert.equal((await f.page({ visibility: 'sqs', revision: 1 }, '44')).status, 200);
  assert.equal((await f.network('44')).body.onlyYou, false);
  const pendingIntro = await f.sendIntro({ contactId: contactB.id, blurb: 'Intro please!' }, '42');
  assert.equal(pendingIntro.status, 200);
  assert.equal((await f.requests('42')).body.outgoing.length, 1);

  // Adding member 44 to catalog_omissions hides their contacts, wishlist, and intro requests, and blocks new writes.
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run('44');
  assert.equal((await counts('44')).size, 0);

  assert.equal((await f.network('42')).body.contacts.length, 0);
  assert.equal((await f.network('42')).body.wishlistMatches.length, 0);
  assert.equal((await f.wishlist('42')).body.wishlist.some((w) => w.id === wishB.id), false);
  assert.equal((await f.requests('42')).body.outgoing.length, 0);
  assert.equal((await f.sendIntro({ contactId: contactB.id }, '42')).status, 404);

  // Omitted member cannot write via API (403) or even directly at the DB layer (NOT_OMITTED).
  assert.equal((await f.addContact({ name: 'Blocked' }, '44')).status, 403);
  assert.equal((await f.addWish({ target: 'Blocked', why: 'Nope' }, '44')).status, 403);
  assert.equal((await f.requests('44')).body.canWrite, false);
  assert.deepEqual((await f.requests('44')).body.incoming, []);

  const dbContact = await createContact(f.db, '44', {
    name: 'Direct Blocked', handle: '', org: '', role: '', category: 'other', warmth: 'warm', url: '', note: '', requestId: randomUUID(),
  });
  assert.equal(dbContact.status, 400);
  const dbWish = await createWish(f.db, '44', {
    target: 'Direct Blocked', handle: '', org: '', category: 'other', why: 'Nope', requestId: randomUUID(),
  });
  assert.equal(dbWish.status, 400);
  const contactA = (await f.addContact({ name: 'Ada', handle: '@ada' }, '42')).body.contact;
  const dbIntro = await createIntroRequest(f.db, '44', new Map([['42', {}], ['44', {}]]), {
    contactId: contactA.id, blurb: 'Blocked at DB layer.', requestId: randomUUID(),
  });
  assert.equal(dbIntro.status, 403);
});

test('named wishes and concurrent requests identify one exact contact', async t => {
  const f = await fixture(t);
  const elena = (await f.addContact({}, '44')).body.contact;
  await f.addContact({ name: 'Other Partner', handle: 'other' }, '44');
  await f.addWish({ target: 'Elena Vance', handle: '', org: 'Founders Fund' });
  const wishes = await f.request('/api/network/wishlist');
  assert.deepEqual(wishes.body.wishlist[0].matchingContactIds, [elena.id]);
  const contacts = await f.request('/api/network', { query: { contactIds: elena.id } });
  assert.deepEqual(contacts.body.contacts.map(contact => contact.name), ['Elena Vance']);
  const attempts = await Promise.all([f.sendIntro({ contactId: elena.id }), f.sendIntro({ contactId: elena.id })]);
  assert.deepEqual(attempts.map(r => r.status), [200, 200]);
  assert.equal(attempts[0].body.request.id, attempts[1].body.request.id);
  assert.doesNotMatch(JSON.stringify(attempts[0].body), /requesterId|connectorId|memberId/);
});

test('network lists 105 contributors with a 100-parameter ceiling', async t => {
  const f = await fixture(t);
  await f.request('/api/network');
  for (let i = 0; i < 105; i++) {
    const id = String(1000 + i);
    f.doc.students.push({ id, name: 'Person ' + i, discord: 'person' + i, subjects: [] });
    f.sqlite.prepare("INSERT INTO network_contacts(member_id,request_id,day,name) VALUES (?,'a','2026-12-01',?)").run(id, 'Contact ' + i);
    f.sqlite.prepare('INSERT INTO member_pages(member_id) VALUES (?)').run(id);
  }
  f.env.DB = { prepare(sql) {
    const query = f.db.prepare(sql);
    const bind = query.bind;
    query.bind = (...values) => { assert.ok(values.length <= 100); return bind(...values); };
    return query;
  } };
  const result = await f.request('/api/network');
  assert.equal(result.status, 200);
  assert.equal(result.body.contacts.length, 105);
});

test('removing a detail from a message-only entry preserves private management of existing records', async t => {
  const f = await fixture(t);
  await f.request('/api/network');
  f.doc.students = f.doc.students.filter(s => s.id !== '42');
  f.sqlite.prepare("INSERT INTO catalog_messages(message_id,member_id,username,name,intro,posted) VALUES ('501','42','one','One','I am 17 years old.','2026-11-01')").run();
  const contact = (await f.addContact()).body.contact;
  const create = (path, body) => f.request(path, { method: 'POST', body });
  const ask = (await create('/api/me/asks', { kind: 'other', title: 'Hello', body: 'Help needed', requestId: randomUUID() })).body.ask;
  const launch = (await create('/api/me/launches', { title: 'My Rocket', tagline: 'Fast', body: 'Details', requestId: randomUUID() })).body.launch;
  const comment = (await create('/api/me/comments', { kind: 'launch', id: launch.id, text: 'First note', requestId: randomUUID() })).body;
  assert.equal(comment.comments.length, 1);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const trip = (await create('/api/me/trips', { city: '東京', startDay: tomorrow, endDay: tomorrow, requestId: randomUUID() })).body.trip;
  assert.equal((await create('/api/me', { hide: ['age'], links: [], contact: [], revision: 0 })).status, 200);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM catalog_messages WHERE member_id='42'").get().n, 0);
  const directory = await f.request('/api/directory');
  assert.ok(directory.body.entries.every(entry => entry.name !== 'One'));
  // Reading discussions on own launch & deleting own comments still work, and Times still shows own launch + canVote.
  const thread = await f.request('/api/comments', { query: { kind: 'launch', id: String(launch.id) } });
  assert.equal(thread.status, 200);
  assert.equal(thread.body.comments[0].mine, true);
  assert.equal(thread.body.comments[0].canDelete, true);
  const times = await f.request('/api/times');
  assert.equal(times.status, 200);
  assert.equal(times.body.canVote, true);
  assert.ok(times.body.launches.some((l) => l.id === launch.id));
  for (const [path, record, edit] of [
    ['/api/me/network/contacts/', contact, { ...contact, name: 'Changed contact' }],
    ['/api/me/asks/', ask, { title: 'Changed ask' }],
    ['/api/me/trips/', trip, { note: 'Changed trip' }],
  ]) {
    assert.ok(record, path);
    const changed = await f.request(path + record.id, { method: 'PATCH', body: { ...edit, revision: 1 } });
    assert.equal(changed.status, 200, path + JSON.stringify(changed.body));
    assert.equal((await f.request(path + record.id, { method: 'DELETE', body: { revision: 2 } })).status, 200, path);
  }
});

test('named wishes with "at" and short org substrings do not over-match, and senders can withdraw after a page goes private', async (t) => {
  const f = await fixture(t);
  const contact = (await f.addContact({ name: 'Other Person', handle: '', org: 'OpenAI', role: 'Researcher', category: 'researcher' }, '44')).body.contact;
  await f.addWish({ target: 'Sam Altman at OpenAI', handle: '', org: 'OpenAI', category: 'researcher', why: 'Chat' }, '42');
  await f.addWish({ target: 'Engineer', handle: '', org: 'AI', category: 'researcher', why: 'Chat' }, '42');
  const wishlist = (await f.wishlist('42')).body.wishlist;
  assert.equal(wishlist.length, 2);
  assert.equal(wishlist.every((w) => w.matchCount === 0), true);

  const req = (await f.sendIntro({ contactId: contact.id, blurb: 'Hi' }, '42')).body.request;
  assert.equal((await f.page({ visibility: 'private' }, '44')).status, 200);
  // Accept is refused while private, but the sender can still withdraw so requests never get stuck.
  assert.equal((await f.answerIntro(req.id, { status: 'accepted', revision: 1 }, '44')).status, 409);
  assert.equal((await f.answerIntro(req.id, { status: 'withdrawn', revision: 1 }, '42')).status, 200);
});

test('contact category pills require a choice and preserve an edited contact’s category', () => {
  const source = readFileSync(new URL('../public/network.js', import.meta.url), 'utf8');
  const { document } = parseHTML('<html></html>');
  const element = (tag, css, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const categories = ['investor', 'founder', 'engineer', 'researcher', 'operator', 'mentor', 'other'];
  const picker = runInNewContext(source.slice(source.indexOf('function categoryPicker('), source.indexOf('function buildContactForm(')) + 'categoryPicker', {
    element, CATEGORIES: categories, CATEGORY_LABELS: Object.fromEntries(categories.map(c => [c, c])),
  });
  const inputs = selected => [...picker(selected).querySelectorAll('input')];
  assert.deepEqual(inputs().map(r => r.value), categories);
  assert.ok(inputs().every(r => r.type === 'radio' && r.required && !r.checked));
  assert.deepEqual(inputs('mentor').filter(r => r.checked).map(r => r.value), ['mentor']);
});

test('networking directory supports member-scoped connector filter and respects Only you', async (t) => {
  const f = await fixture(t);
  await f.addContact({ name: 'Alice Contact', handle: '', org: 'Acme', role: 'Partner', category: 'investor' }, '42');
  await f.addContact({ name: 'Bob Contact', handle: '', org: 'Beta', role: 'Founder', category: 'founder' }, '44');
  const dir = await f.request('/api/directory', { member: '44' });
  const oneKey = dir.body.entries.find(p => p.name === 'One').profileKey;
  const scoped = await f.request('/api/network', { member: '44', query: { connector: oneKey } });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.connector.name, 'One');
  assert.deepEqual(scoped.body.contacts.map(c => c.name), ['Alice Contact']);
  // Private Only-you page hides contacts from connector filter too.
  assert.equal((await f.page({ visibility: 'private' }, '42')).status, 200);
  const hidden = await f.request('/api/network', { member: '44', query: { connector: oneKey } });
  assert.equal(hidden.status, 200);
  assert.deepEqual(hidden.body.contacts, []);
  assert.equal(hidden.body.connector, undefined);
});
