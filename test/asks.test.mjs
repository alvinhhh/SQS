import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { ASK_KINDS, ASK_TTL_MS, MAX_ASKS, MAX_ASK_BODY, MAX_ASK_TITLE, MAX_OPEN_ASKS, asksFeed, changeAsk, createAsk } from '../asks.js';

const origin = 'https://catalog.test';
const DAY_MS = 24 * 60 * 60 * 1000;

const STUB_ASSETS = {
  '/asks.html': '<!doctype html><html><body><div id="list"></div><script>/* asks */</script></body></html>',
  '/asks.js': '// asks client\n',
};

// Three members with catalog entries (42, 44, 46) and one signed-in member without (99).
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  const doc = {
    optOut: [],
    students: [
      { id: '42', name: 'One', discord: 'one', intro: 'Building robots.', subjects: ['Robotics', 'Hardware'], posted: '2026-11-01' },
      { id: '44', name: 'Two', discord: 'two', intro: 'Designing interfaces.', subjects: ['Design'], posted: '2026-11-02' },
      { id: '46', name: 'Three', discord: 'three', intro: 'Exploring ML.', subjects: ['AI'], posted: '2026-11-03' },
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
      fetch: async (input) => {
        const pathname = new URL(input).pathname;
        const file = new URL('../public' + pathname, import.meta.url);
        if (existsSync(file)) return new Response(readFileSync(file));
        if (Object.hasOwn(STUB_ASSETS, pathname)) return new Response(STUB_ASSETS[pathname]);
        return new Response('Not found.', { status: 404 });
      },
    },
  };
  const names = { '42': 'one', '44': 'two', '46': 'three', '99': 'visitor' };
  function cookie(memberId) {
    const payload = Buffer.from(JSON.stringify({
      id: memberId,
      name: names[memberId],
      sid: randomBytes(24).toString('base64url'),
      guild: 'guild',
      role: '',
      exp: Date.now() + 3600000,
    })).toString('base64url');
    return payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  }
  const sessions = new Map(Object.keys(names).map((id) => [id, cookie(id)]));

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
    page: (body = {}, member = '42') => request('/api/me/page', { member, method: 'POST', body: { readme: '# Hello', visibility: 'sqs', revision: 0, ...body } }),
    project: (body = {}, member = '42') => request('/api/me/projects', { member, method: 'POST', body: { title: 'Solar Rover', description: 'Autonomous rover.', links: [], requestId: randomUUID(), ...body } }),
    create: (body = {}, member = '42') => request('/api/me/asks', {
      member,
      method: 'POST',
      body: {
        kind: 'feedback',
        title: 'Looking for PCB review',
        body: 'Would love eyes on our schematic https://example.org/pcb',
        requestId: randomUUID(),
        ...body,
      },
    }),
    patch: (id, body, member = '42') => request('/api/me/asks/' + id, { member, method: 'PATCH', body }),
    remove: (id, body, member = '42') => request('/api/me/asks/' + id, { member, method: 'DELETE', body }),
    feed: (viewer = '42', query) => request('/api/asks', { member: viewer, query }),
    comments: (query, viewer = '42') => request('/api/comments', { member: viewer, query }),
    writeComment: (body, member = '44', method = 'POST') => request('/api/me/comments', { member, method, body }),
  };
}

test('asks page, script, and API enforce sign-in, page-only header, and entry ownership', async (t) => {
  const f = await fixture(t);

  // Signed-out visitors get the login page for /asks, and 401 for the script and APIs.
  const signedOutPage = await f.request('/asks', { member: null });
  assert.equal(signedOutPage.status, 200);
  assert.match(signedOutPage.body, /Sign in with Discord/);
  assert.equal((await f.request('/asks.js', { member: null })).status, 401);
  assert.equal((await f.request('/api/asks', { member: null })).status, 401);
  assert.equal((await f.create({}, null)).status, 401);

  // Signed-in members get the page and script with security headers.
  const signedInPage = await f.raw('/asks');
  assert.equal(signedInPage.status, 200);
  assert.match(signedInPage.headers.get('Content-Type'), /text\/html/);
  assert.equal(signedInPage.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate');
  assert.equal(signedInPage.headers.get('Cache-Control'), 'no-store');
  const policy = signedInPage.headers.get('Content-Security-Policy');
  const scriptSrc = /script-src ([^;]+)/.exec(policy)[1];
  assert.match(scriptSrc, /'nonce-/);
  assert.doesNotMatch(scriptSrc, /unsafe-inline/);

  const scriptRes = await f.raw('/asks.js');
  assert.equal(scriptRes.status, 200);
  assert.match(scriptRes.headers.get('Content-Type'), /text\/javascript/);

  // Same-origin page header checks on read and write endpoints.
  assert.equal((await f.request('/api/asks', { headers: { 'X-Catalog-Page': '' } })).status, 403);
  assert.equal((await f.request('/api/asks', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.request('/api/asks', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request('/api/me/asks', { method: 'POST', headers: { 'X-Catalog-Page': '' }, body: {} })).status, 403);
  assert.equal((await f.request('/api/me/asks', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: {} })).status, 415);
  assert.equal((await f.request('/api/me/asks', { method: 'GET' })).status, 405);

  // Seed one ask so PATCH/DELETE checks hit an existing record.
  const ask = (await f.create()).body.ask;

  // A signed-in member without a catalog entry can read the board, but cannot write.
  const visitorFeed = await f.feed('99');
  assert.equal(visitorFeed.status, 200);
  assert.equal(visitorFeed.body.asks.length, 1);
  assert.equal(visitorFeed.body.mine, null);
  assert.equal(visitorFeed.body.onlyYou, false);
  assert.equal((await f.create({}, '99')).status, 403);
  assert.equal((await f.patch(ask.id, { resolved: true, revision: 1 }, '99')).status, 403);
  assert.equal((await f.remove(ask.id, { revision: 1 }, '99')).status, 403);

  // Demo directory blocks all writes and returns mine: null.
  f.doc.demo = true;
  const demoFeed = await f.feed('42');
  assert.equal(demoFeed.status, 200);
  assert.equal(demoFeed.body.mine, null);
  assert.equal((await f.create({}, '42')).status, 403);
  assert.equal((await f.patch(ask.id, { resolved: true, revision: 1 }, '42')).status, 403);
  assert.equal((await f.remove(ask.id, { revision: 1 }, '42')).status, 403);
  delete f.doc.demo;

  // Missing DB degrades gracefully on reads and returns 503 on writes.
  const savedDb = f.env.DB;
  f.env.DB = null;
  const noDbFeed = await f.feed('42');
  assert.equal(noDbFeed.status, 200);
  assert.deepEqual(noDbFeed.body.asks, []);
  assert.equal(noDbFeed.body.openTotal, 0);
  assert.equal(noDbFeed.body.archiveTotal, 0);
  assert.equal(noDbFeed.body.mine, null);
  assert.equal((await f.create({}, '42')).status, 503);
  f.env.DB = savedDb;
});

test('full CRUD lifecycle, validation, idempotency, concurrency, and no raw ID leakage', async (t) => {
  const f = await fixture(t);

  // Validation failures on POST /api/me/asks.
  for (const bad of [
    { kind: 'bogus' },
    { kind: '' },
    { kind: null },
    { title: '   ' },
    { title: 'x'.repeat(MAX_ASK_TITLE + 1) },
    { body: '   ' },
    { body: 'x'.repeat(MAX_ASK_BODY + 1) },
    { requestId: 'not-a-uuid' },
    { requestId: '' },
  ]) {
    assert.equal((await f.create(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }

  // Create ask with whitespace normalization, URL linkification, and ignored spoofed memberId.
  const requestId = randomUUID();
  const created = await f.create({
    kind: 'feedback',
    title: '  Review   my   PCB  ',
    body: 'Schematic at https://example.org/pcb\r\nThanks!',
    requestId,
    memberId: '44',
    member_id: '44',
  });
  assert.equal(created.status, 200);
  const mine = created.body.ask;
  assert.equal(mine.kind, 'feedback');
  assert.equal(mine.title, 'Review my PCB');
  assert.equal(mine.body, 'Schematic at https://example.org/pcb\nThanks!');
  assert.deepEqual(mine.links, [{ start: 13, end: 36, href: 'https://example.org/pcb' }]);
  assert.equal(mine.author, 'One');
  assert.equal(mine.authorDiscord, 'one');
  assert.deepEqual(mine.subjects, ['Robotics', 'Hardware']);
  assert.equal(mine.daysLeft, 14);
  assert.equal(mine.expired, false);
  assert.equal(mine.resolved, false);
  assert.equal(mine.commentCount, 0);
  assert.equal(mine.you, true);
  assert.equal(mine.revision, 1);
  assert.match(mine.day, /^\d{1,2}\/\d{1,2}\/\d{2}$/);
  assert.equal(mine.profileUrl, '/profile#' + await profileKey('42'));
  assert.equal('memberId' in mine || 'member_id' in mine, false);
  assert.doesNotMatch(JSON.stringify(created.body), /"42"|member_?id/i);

  // Idempotent repeat with the same requestId returns the existing post without duplicating.
  const repeat = await f.create({ kind: 'feedback', title: 'Review my PCB', body: 'Same', requestId });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.ask.id, mine.id);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_asks').get().n, 1);

  // Save a public page for member 42, and add a post from member 44.
  await f.page({}, '42');
  const other = (await f.create({ kind: 'offer', title: 'Happy to review Figma mocks', body: 'Send a link!' }, '44')).body.ask;

  // GET /api/asks lists newest first, exposes revision/you only on caller's own posts, and never leaks IDs.
  const listFor42 = (await f.feed('42')).body;
  assert.equal(listFor42.openTotal, 2);
  assert.equal(listFor42.archiveTotal, 0);
  assert.deepEqual(listFor42.counts, { feedback: 1, intro: 0, collaborator: 0, offer: 1, other: 0 });
  assert.deepEqual(listFor42.choices, { kinds: ASK_KINDS });
  assert.equal(listFor42.onlyYou, false);
  assert.deepEqual(listFor42.mine, { profileUrl: '/profile#' + await profileKey('42'), projects: [] });
  assert.deepEqual(listFor42.asks.map((a) => a.id), [other.id, mine.id]);

  const seenOther = listFor42.asks[0];
  const seenMine = listFor42.asks[1];
  assert.equal(seenOther.author, 'Two');
  assert.equal(seenOther.authorDiscord, 'two');
  assert.equal('you' in seenOther || 'revision' in seenOther || 'memberId' in seenOther, false);
  assert.equal(seenOther.profileUrl, '/profile#' + await profileKey('44'));
  assert.equal(seenMine.you, true);
  assert.equal(seenMine.revision, 1);
  assert.equal(seenMine.profileUrl, '/profile#' + await profileKey('42'));
  assert.doesNotMatch(JSON.stringify(listFor42), /"42"|"44"|member_?id/i);

  // PATCH /api/me/asks/:id edits fields and increments revision.
  assert.equal((await f.patch(mine.id, { title: 'Edited', revision: 99 })).status, 409);
  assert.equal((await f.patch(mine.id, { title: 'Edited' })).status, 409);
  assert.equal((await f.patch(mine.id, { title: 'Hijack', revision: 1 }, '44')).status, 404);
  assert.equal((await f.patch(mine.id, { kind: 'bad', revision: 1 })).status, 400);

  const edited = await f.patch(mine.id, {
    kind: 'collaborator',
    title: 'Looking for PCB co-builder',
    body: 'Updated details https://example.org/v2',
    revision: 1,
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.ask.kind, 'collaborator');
  assert.equal(edited.body.ask.title, 'Looking for PCB co-builder');
  assert.equal(edited.body.ask.body, 'Updated details https://example.org/v2');
  assert.equal(edited.body.ask.revision, 2);

  // Toggling resolved: true without resending title/body/kind moves the post to archive.
  const resolved = await f.patch(mine.id, { resolved: true, revision: 2 });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.ask.resolved, true);
  assert.equal(resolved.body.ask.title, 'Looking for PCB co-builder');
  assert.equal(resolved.body.ask.revision, 3);

  const afterResolve = (await f.feed('42')).body;
  assert.equal(afterResolve.openTotal, 1);
  assert.equal(afterResolve.archiveTotal, 1);
  assert.deepEqual(afterResolve.asks.map((a) => a.id), [other.id]);

  // Renewing extends expiry by 14 days and reopens the resolved post.
  const beforeExpires = resolved.body.ask.expires;
  const renewed = await f.patch(mine.id, { renew: true, revision: 3 });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.ask.resolved, false);
  assert.equal(renewed.body.ask.expired, false);
  assert.equal(renewed.body.ask.daysLeft, 14);
  assert.ok(renewed.body.ask.expires >= beforeExpires);
  assert.equal(renewed.body.ask.revision, 4);
  assert.equal((await f.feed('42')).body.openTotal, 2);

  // DELETE /api/me/asks/:id enforces revision and ownership, and removes ask_comments.
  await f.writeComment({ kind: 'ask', id: mine.id, text: 'Count me in', requestId: randomUUID() }, '44');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM ask_comments WHERE ask_id = ?').get(mine.id).n, 1);
  assert.equal((await f.remove(mine.id, { revision: 3 })).status, 409);
  assert.equal((await f.remove(mine.id, {})).status, 409);
  assert.equal((await f.remove(mine.id, { revision: 4 }, '44')).status, 409);

  const deleted = await f.remove(mine.id, { revision: 4 });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body, { ok: true });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_asks WHERE id = ?').get(mine.id).n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM ask_comments WHERE ask_id = ?').get(mine.id).n, 0);
  assert.deepEqual((await f.feed('42')).body.asks.map((a) => a.id), [other.id]);
});

test('filtering by kind, text search, mine=1, and state=archive', async (t) => {
  const f = await fixture(t);
  const project = (await f.project({ title: 'Solar Rover' }, '42')).body.projects[0];

  const a1 = (await f.create({ kind: 'feedback', title: 'Café telemetry dashboard', body: 'Need UX critique', projectId: project.id }, '42')).body.ask;
  const a2 = (await f.create({ kind: 'intro', title: 'Looking for robotics mentors', body: 'In hardware' }, '42')).body.ask;
  const a3 = (await f.create({ kind: 'offer', title: 'Offering Figma teardown', body: 'DM anytime' }, '44')).body.ask;
  const a4 = (await f.create({ kind: 'other', title: 'Old resolved post', body: 'All set now' }, '42')).body.ask;
  await f.patch(a4.id, { resolved: true, revision: 1 }, '42');

  // Kind filter keeps counts across the scoped open pool.
  const onlyOffers = (await f.feed('42', { kind: 'offer' })).body;
  assert.deepEqual(onlyOffers.asks.map((a) => a.id), [a3.id]);
  assert.deepEqual(onlyOffers.counts, { feedback: 1, intro: 1, collaborator: 0, offer: 1, other: 0 });
  assert.equal(onlyOffers.openTotal, 3);
  assert.equal(onlyOffers.archiveTotal, 1);

  // Text search matches title (case & accent folded), body, author name, author Discord, and project title.
  const titles = async (query, viewer = '42') => (await f.feed(viewer, query)).body.asks.map((a) => a.id);
  assert.deepEqual(await titles({ q: 'cafe' }), [a1.id]);                 // title with diacritic folding
  assert.deepEqual(await titles({ q: 'critique' }), [a1.id]);             // body
  assert.deepEqual(await titles({ q: 'solar rover' }), [a1.id]);          // linked project
  assert.deepEqual(await titles({ q: 'two' }), [a3.id]);                  // author name / discord
  assert.deepEqual(await titles({ q: 'one robotics' }), [a2.id]);         // multi-word AND across author + title
  assert.deepEqual(await titles({ q: 'one figma' }), []);                 // words split across different posts
  assert.deepEqual(await titles({ kind: 'intro', q: 'hardware' }), [a2.id]);
  assert.deepEqual(await titles({ kind: 'unknown-kind' }), [a3.id, a2.id, a1.id]);

  // mine=1 scopes both asks and counts to caller's own posts.
  const mineOpen = (await f.feed('42', { mine: '1' })).body;
  assert.deepEqual(mineOpen.asks.map((a) => a.id), [a2.id, a1.id]);
  assert.deepEqual(mineOpen.counts, { feedback: 1, intro: 1, collaborator: 0, offer: 0, other: 0 });
  assert.equal(mineOpen.openTotal, 3);
  assert.equal(mineOpen.archiveTotal, 1);

  // state=archive shows resolved/expired posts, and combines with mine=1.
  const archived = (await f.feed('44', { state: 'archive' })).body;
  assert.deepEqual(archived.asks.map((a) => a.id), [a4.id]);
  assert.equal(archived.openTotal, 3);
  assert.equal(archived.archiveTotal, 1);
  assert.deepEqual((await f.feed('44', { state: 'archive', mine: '1' })).body.asks, []);
  assert.deepEqual((await f.feed('42', { state: 'archive', mine: '1' })).body.asks.map((a) => a.id), [a4.id]);
});

test('linking own project works, linking another member’s project fails, and deleting the project preserves the ask', async (t) => {
  const f = await fixture(t);
  const ownProject = (await f.project({ title: 'Solar Rover' }, '42')).body.projects[0];
  const otherProject = (await f.project({ title: 'Other App' }, '44')).body.projects[0];

  // Linking another member's project or an invalid project ID returns 400.
  for (const badProjectId of [otherProject.id, 999, 0, -1, 'abc']) {
    assert.equal((await f.create({ projectId: badProjectId }, '42')).status, 400, String(badProjectId));
  }

  // Linking own project succeeds and shows projectId/project in create response and feed.
  const made = await f.create({ title: 'Need motor driver advice', projectId: ownProject.id }, '42');
  assert.equal(made.status, 200);
  assert.equal(made.body.ask.projectId, ownProject.id);
  assert.equal(made.body.ask.project, 'Solar Rover');

  const feedBefore = (await f.feed('44')).body;
  assert.equal(feedBefore.asks[0].projectId, ownProject.id);
  assert.equal(feedBefore.asks[0].project, 'Solar Rover');

  // Cannot PATCH to another member's project either.
  assert.equal((await f.patch(made.body.ask.id, { projectId: otherProject.id, revision: 1 }, '42')).status, 400);

  // Deleting the project clears project_id on the ask without deleting the ask.
  const delProject = await f.request('/api/me/projects/' + ownProject.id, { member: '42', method: 'DELETE', body: { revision: 1 } });
  assert.equal(delProject.status, 200);
  assert.deepEqual(delProject.body.projects, []);

  // A new project created afterwards gets a fresh ID and never inherits the old ask.
  const replacement = (await f.project({ title: 'Brand New Project' }, '42')).body.projects[0];
  assert.notEqual(replacement.id, ownProject.id);

  const feedAfter = (await f.feed('44')).body;
  assert.equal(feedAfter.asks.length, 1);
  assert.equal(feedAfter.asks[0].id, made.body.ask.id);
  assert.equal(feedAfter.asks[0].title, 'Need motor driver advice');
  assert.equal('projectId' in feedAfter.asks[0] || 'project' in feedAfter.asks[0], false);
  assert.equal(f.sqlite.prepare('SELECT project_id FROM member_asks WHERE id = ?').get(made.body.ask.id).project_id, null);
});

test('14-day auto-expiry, renew, and open/total post caps', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);

  const members = new Map([
    ['42', { name: 'One', discord: 'one', subjects: ['Robotics'] }],
    ['44', { name: 'Two', discord: 'two', subjects: ['Design'] }],
  ]);
  const byline = (id) => ({
    author: members.get(id).name,
    authorDiscord: members.get(id).discord,
    subjects: members.get(id).subjects,
  });

  const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const made = await createAsk(db, '42', {
    kind: 'feedback',
    title: 'Early demo feedback',
    body: 'Try it out.',
    requestId: randomUUID(),
  }, t0);
  assert.equal(made.status, 200);
  assert.equal(made.ask.daysLeft, 14);
  assert.equal(made.ask.expired, false);
  assert.equal(made.ask.expires, t0 + ASK_TTL_MS);

  // Midway through the 14-day window.
  const mid = await asksFeed(db, '42', members, byline, { now: t0 + 7 * DAY_MS });
  assert.equal(mid.openTotal, 1);
  assert.equal(mid.archiveTotal, 0);
  assert.equal(mid.asks[0].daysLeft, 7);
  assert.equal(mid.asks[0].expired, false);

  // At expires <= now, the post moves automatically from open to archive.
  const tExpired = t0 + ASK_TTL_MS;
  const openAfter = await asksFeed(db, '42', members, byline, { state: 'open', now: tExpired });
  assert.equal(openAfter.openTotal, 0);
  assert.equal(openAfter.archiveTotal, 1);
  assert.deepEqual(openAfter.asks, []);

  const archiveAfter = await asksFeed(db, '42', members, byline, { state: 'archive', now: tExpired });
  assert.equal(archiveAfter.asks.length, 1);
  assert.equal(archiveAfter.asks[0].expired, true);
  assert.equal(archiveAfter.asks[0].daysLeft, 0);

  // Renewing brings it back to open with a fresh 14-day window.
  const tRenew = tExpired + 60_000;
  const renewed = await changeAsk(db, '42', made.ask.id, { renew: true, revision: 1 }, false, tRenew);
  assert.equal(renewed.status, 200);
  assert.equal(renewed.ask.expired, false);
  assert.equal(renewed.ask.resolved, false);
  assert.equal(renewed.ask.daysLeft, 14);
  assert.equal(renewed.ask.expires, tRenew + ASK_TTL_MS);

  const openAgain = await asksFeed(db, '42', members, byline, { state: 'open', now: tRenew });
  assert.equal(openAgain.openTotal, 1);
  assert.equal(openAgain.archiveTotal, 0);

  // Enforce MAX_OPEN_ASKS (15) on create and when reopening/renewing closed or expired posts.
  const extraIds = [];
  for (let i = 1; i < MAX_OPEN_ASKS; i++) {
    const res = await createAsk(db, '42', {
      kind: 'other',
      title: `Open ask ${i}`,
      body: 'Details',
      requestId: randomUUID(),
    }, tRenew + i * 1000);
    assert.equal(res.status, 200);
    extraIds.push(res.ask.id);
  }
  const overOpen = await createAsk(db, '42', {
    kind: 'other',
    title: 'Sixteenth open ask',
    body: 'Too many',
    requestId: randomUUID(),
  }, tRenew + 20_000);
  assert.equal(overOpen.status, 400);
  assert.match(overOpen.message, /15/);

  // Another member has their own cap.
  assert.equal((await createAsk(db, '44', {
    kind: 'offer',
    title: 'Member 44 ask',
    body: 'Allowed',
    requestId: randomUUID(),
  }, tRenew + 20_000)).status, 200);

  // Resolving one lets us create a new open ask, and reopening/renewing the resolved one while at 15 is blocked.
  const closed = await changeAsk(db, '42', made.ask.id, { resolved: true, revision: 2 }, false, tRenew + 30_000);
  assert.equal(closed.status, 200);
  const replacement = await createAsk(db, '42', {
    kind: 'other',
    title: 'Replacement open ask',
    body: 'Fits now',
    requestId: randomUUID(),
  }, tRenew + 40_000);
  assert.equal(replacement.status, 200);

  const cantReopen = await changeAsk(db, '42', made.ask.id, { resolved: false, revision: 3 }, false, tRenew + 50_000);
  assert.equal(cantReopen.status, 400);
  assert.match(cantReopen.message, /15/);
  const cantRenewClosed = await changeAsk(db, '42', made.ask.id, { renew: true, revision: 3 }, false, tRenew + 50_000);
  assert.equal(cantRenewClosed.status, 400);
  assert.match(cantRenewClosed.message, /15/);

  // Renewing an expired post while already holding 15 open posts is also blocked.
  const tLater = tRenew + 15 * DAY_MS;
  const expiredTargetId = extraIds[0]; // expired at tRenew + 1000 + 14d < tLater
  for (let i = 0; i < MAX_OPEN_ASKS; i++) {
    const res = await createAsk(db, '42', {
      kind: 'other',
      title: `Fresh wave ${i}`,
      body: 'Details',
      requestId: randomUUID(),
    }, tLater + i * 1000);
    assert.equal(res.status, 200);
  }
  const cantRenewExpired = await changeAsk(db, '42', expiredTargetId, { renew: true, revision: 1 }, false, tLater + 30_000);
  assert.equal(cantRenewExpired.status, 400);
  assert.match(cantRenewExpired.message, /15/);

  // Enforce MAX_ASKS (50) total cap even when existing asks are resolved.
  const sqliteCap = new DatabaseSync(':memory:');
  t.after(() => sqliteCap.close());
  const dbCap = d1Adapter(sqliteCap);
  await ensureCatalog(dbCap);
  const insert = sqliteCap.prepare(
    "INSERT INTO member_asks (member_id, request_id, day, created, expires, kind, title, body, resolved) VALUES ('42', ?, '12/1/26', ?, ?, 'other', 'Old', 'Body', 1)"
  );
  for (let i = 0; i < MAX_ASKS; i++) insert.run(`old-${i}`, t0, t0 + ASK_TTL_MS);
  const overTotal = await createAsk(dbCap, '42', {
    kind: 'other',
    title: 'Fifty-first',
    body: 'Too many total',
    requestId: randomUUID(),
  }, t0);
  assert.equal(overTotal.status, 400);
  assert.match(overTotal.message, /50/);
});

test('comments on asks follow session identity, owner/author deletion rules, and cascade on ask deletion', async (t) => {
  const f = await fixture(t);
  const ask = (await f.create({ title: 'Need beta testers' }, '42')).body.ask;
  const target = { kind: 'ask', id: ask.id };

  // Visitor without catalog entry can read, cannot post, cannot delete.
  assert.equal((await f.writeComment({ ...target, text: 'Hi', requestId: randomUUID() }, '99')).status, 403);
  const emptyForVisitor = await f.comments(target, '99');
  assert.equal(emptyForVisitor.status, 200);
  assert.deepEqual(emptyForVisitor.body.comments, []);
  assert.equal(emptyForVisitor.body.canPost, false);

  // Member 44 posts a comment; server derives username from session and ignores spoofed fields.
  const reqId = randomUUID();
  const posted = await f.writeComment({
    ...target,
    text: 'Happy to test this weekend!',
    requestId: reqId,
    username: 'imposter',
    memberId: '42',
  }, '44');
  assert.equal(posted.status, 200);
  assert.equal(posted.body.count, 1);
  assert.equal(posted.body.comments[0].username, 'two');
  assert.equal(posted.body.comments[0].mine, true);
  assert.equal(posted.body.comments[0].canDelete, true);
  assert.equal('member_id' in posted.body.comments[0], false);

  // Idempotent retry vs. mismatched text conflict.
  assert.equal((await f.writeComment({ ...target, text: 'Happy to test this weekend!', requestId: reqId }, '44')).body.count, 1);
  assert.equal((await f.writeComment({ ...target, text: 'Different words', requestId: reqId }, '44')).status, 409);

  // Member 46 posts a second comment; GET /api/comments and feed commentCount both reflect 2.
  const second = await f.writeComment({ ...target, text: 'Me too!', requestId: randomUUID() }, '46');
  assert.equal(second.status, 200);
  const c44 = second.body.comments[0];
  const c46 = second.body.comments[1];
  assert.deepEqual(second.body.comments.map((c) => [c.username, c.body]), [
    ['two', 'Happy to test this weekend!'],
    ['three', 'Me too!'],
  ]);
  assert.equal((await f.comments(target, '42')).body.count, 2);
  assert.equal((await f.feed('44')).body.asks[0].commentCount, 2);

  // Third unrelated member (46) cannot delete 44's comment; 46 sees canDelete: false on c44.
  assert.equal(c44.canDelete, false);
  assert.equal(c46.canDelete, true);
  assert.equal((await f.writeComment({ ...target, commentId: c44.id }, '46', 'DELETE')).status, 404);

  // Comment author (44) deletes their own comment; text and username are cleared.
  const deletedByAuthor = await f.writeComment({ ...target, commentId: c44.id }, '44', 'DELETE');
  assert.equal(deletedByAuthor.status, 200);
  assert.equal(deletedByAuthor.body.count, 1);
  assert.equal(f.sqlite.prepare('SELECT username || body AS content FROM ask_comments WHERE id = ?').get(c44.id).content, '');
  assert.equal((await f.feed('42')).body.asks[0].commentCount, 1);

  // Ask owner (42) can delete member 46's comment on their ask.
  const ownerView = (await f.comments(target, '42')).body;
  assert.equal(ownerView.comments[0].canDelete, true);
  const deletedByOwner = await f.writeComment({ ...target, commentId: c46.id }, '42', 'DELETE');
  assert.equal(deletedByOwner.status, 200);
  assert.equal(deletedByOwner.body.count, 0);
  assert.equal((await f.feed('42')).body.asks[0].commentCount, 0);

  // Deleting the ask removes all rows in ask_comments for that ask.
  await f.writeComment({ ...target, text: 'One more reply', requestId: randomUUID() }, '44');
  assert.ok(f.sqlite.prepare('SELECT COUNT(*) AS n FROM ask_comments WHERE ask_id = ?').get(ask.id).n >= 1);
  assert.equal((await f.remove(ask.id, { revision: 1 }, '42')).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM ask_comments WHERE ask_id = ?').get(ask.id).n, 0);
});

test('asks and ask comments respect Only you privacy and catalog omissions', async (t) => {
  const f = await fixture(t);
  await f.page({ visibility: 'sqs' }, '42');
  const ask42 = (await f.create({ title: 'Private-able ask' }, '42')).body.ask;
  const ask44 = (await f.create({ title: 'Public ask from Two' }, '44')).body.ask;

  // Cross-comments on each other's asks.
  await f.writeComment({ kind: 'ask', id: ask42.id, text: 'Reply on One', requestId: randomUUID() }, '44');
  await f.writeComment({ kind: 'ask', id: ask44.id, text: 'Reply from One', requestId: randomUUID() }, '42');

  assert.equal((await f.feed('42')).body.onlyYou, false);
  assert.equal((await f.feed('44')).body.asks.some((a) => a.id === ask42.id), true);
  assert.equal((await f.comments({ kind: 'ask', id: ask42.id }, '44')).status, 200);

  // Switching member 42's page to "Only you" (visibility = 'private') hides their asks & ask comments from others.
  assert.equal((await f.page({ visibility: 'private', revision: 1 }, '42')).status, 200);

  const feedFor44 = (await f.feed('44')).body;
  assert.deepEqual(feedFor44.asks.map((a) => a.id), [ask44.id]);
  assert.equal((await f.feed('99')).body.asks.some((a) => a.id === ask42.id), false);
  assert.equal((await f.comments({ kind: 'ask', id: ask42.id }, '44')).status, 404);
  assert.equal((await f.comments({ kind: 'ask', id: ask42.id }, '99')).status, 404);
  assert.equal((await f.writeComment({ kind: 'ask', id: ask42.id, text: 'Blocked', requestId: randomUUID() }, '44')).status, 404);

  // Author still sees their own asks, gets onlyYou: true, and can still read/post comments on their own ask.
  const feedFor42 = (await f.feed('42')).body;
  assert.equal(feedFor42.onlyYou, true);
  assert.equal(feedFor42.asks.some((a) => a.id === ask42.id), true);
  assert.equal((await f.comments({ kind: 'ask', id: ask42.id }, '42')).status, 200);
  assert.equal((await f.writeComment({ kind: 'ask', id: ask42.id, text: 'Self note', requestId: randomUUID() }, '42')).status, 200);

  // Switching back to SQS restores visibility.
  assert.equal((await f.page({ visibility: 'sqs', revision: 2 }, '42')).status, 200);
  assert.equal((await f.feed('42')).body.onlyYou, false);
  assert.equal((await f.feed('44')).body.asks.some((a) => a.id === ask42.id), true);
  assert.equal((await f.comments({ kind: 'ask', id: ask42.id }, '44')).status, 200);

  // Adding member 42 to catalog_omissions hides their asks and comments and blocks all writes.
  f.sqlite.prepare('INSERT INTO catalog_omissions (member_id) VALUES (?)').run('42');
  assert.deepEqual((await f.feed('44')).body.asks.map((a) => a.id), [ask44.id]);
  assert.equal((await f.feed('42')).body.asks.some((a) => a.id === ask42.id), false);
  assert.equal((await f.comments({ kind: 'ask', id: ask42.id }, '44')).status, 404);
  assert.equal((await f.comments({ kind: 'ask', id: ask44.id }, '44')).body.count, 0);
  assert.equal((await f.feed('44')).body.asks[0].commentCount, 0);

  // Omitted member cannot post or edit via HTTP or directly against D1 helpers.
  assert.equal((await f.create({ title: 'Should fail' }, '42')).status, 403);
  assert.equal((await f.patch(ask42.id, { title: 'Should fail', revision: 1 }, '42')).status, 403);
  assert.equal((await createAsk(f.db, '42', { kind: 'other', title: 'Direct', body: 'Blocked', requestId: randomUUID() })).status, 400);
  assert.equal((await changeAsk(f.db, '42', ask42.id, { title: 'Direct edit', revision: 1 }, false)).status, 409);

  // Removing a member from the directory hides their asks and discussions too.
  f.doc.students = f.doc.students.filter((s) => s.id !== '44');
  assert.deepEqual((await f.feed('46')).body.asks, []);
  assert.equal((await f.comments({ kind: 'ask', id: ask44.id }, '46')).status, 404);
});

test('concurrent submissions cannot both take the fifteenth active ask', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 14; i++) assert.equal((await f.create()).status, 200);
  const attempts = await Promise.all([f.create(), f.create()]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 400]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_asks').get().n, 15);
});
