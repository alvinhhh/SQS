import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { groupedReads, readBatch } from '../d1-reads.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { memberImagePath } from '../image-proxy.js';
import { workload } from '../test-support/catalog-workload.mjs';
import { baseDirectory } from '../directory-store.js';
import { digest } from '../match-matrix.js';

// Resolve all calls issued before the next turn together. A dependent query must wait
// for another turn. Count SQL statements separately from D1 calls (a batch is one call).
function measured(db) {
  let pending, trace;
  const start = () => { trace = { sql: [], calls: 0, rounds: 0, avatars: [] }; };
  start();
  async function send(queries, run) {
    trace.calls++;
    trace.sql.push(...queries);
    if (!pending) {
      trace.rounds++;
      pending = new Promise(resolve => setImmediate(() => { pending = null; resolve(); }));
    }
    await pending;
    const result = await run();
    queries.forEach((q, i) => {
      if (/FROM member_avatars\b/.test(q.sql)) {
        trace.avatars.push(...(Array.isArray(result) ? result[i] : result).results.map(row => row.member_id));
      }
    });
    return result;
  }
  const wrapped = {
    prepare(sql) {
      const statement = db.prepare(sql);
      const info = { sql, params: 0 };
      return {
        statement, info,
        bind(...args) { info.params = args.length; statement.bind(...args); return this; },
        all: () => send([info], () => statement.all()),
        first: () => send([info], () => statement.first()),
        run: () => send([info], () => statement.run()),
      };
    },
    batch: queries => send(queries.map(q => q.info), () => db.batch(queries.map(q => q.statement))),
  };
  return { db: wrapped, start, result: () => trace };
}

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { students: Array.from({ length: 128 }, (_, i) => ({
    id: String(i + 1), name: 'Builder ' + (i + 1), discord: 'fixture' + i, subjects: [], posted: '2026-11-02', intro: 'Test entry.',
  })) };
  const insert = sqlite.prepare('INSERT INTO member_avatars VALUES (?, ?, ?, ?)');
  for (const { id } of doc.students) insert.run(id, await profileKey(id), 'a'.repeat(32), '2026-11-02');
  sqlite.exec(`
    INSERT INTO member_subjects VALUES ('1', '["Robotics"]', 3);
    INSERT INTO member_pages (member_id, readme) VALUES ('1', '![Test](https://example.org/image.png)');
    INSERT INTO member_launches (member_id, request_id, day, title) VALUES ('1', 'a', '11/2/26', 'Builder One'), ('2', 'b', '11/2/26', 'Builder Two');
    INSERT INTO launch_coauthors VALUES (1, '3', 'accepted', 1), (2, '1', 'accepted', 2);
    INSERT INTO vouches (voucher_id, vouchee_id, body, day, created, updated) VALUES ('4', '1', 'Nice work', '11/2/26', 1, 1);
    INSERT INTO network_contacts (member_id, request_id, day, name) VALUES ('2', 'c', '11/2/26', 'The contact');
    INSERT INTO network_wishlist (member_id, request_id, day, target) VALUES ('1', 'd', '11/2/26', 'The contact');
    INSERT INTO intro_requests (request_id, day, updated_day, requester_id, connector_id, initiated_by, contact_id, target_label, blurb)
      VALUES ('e', '11/2/26', '11/2/26', '1', '2', 'requester', 1, 'The contact', 'Hello');
    INSERT INTO guest_sharing VALUES ('1', '["page", "launches"]', 0, 1);
  `);
  const exp = Date.now() + 3600000;
  sqlite.prepare(`INSERT INTO guests (nominated_by, request_id, name, kind, looking, created, approved_by, token_version, session_version, session_until, last_seen)
    VALUES ('2', 'f', 'Guest', 'mentor', 'Tools', 1, '1', 1, 1, ?, ?)`).run(exp, Date.now());
  sqlite.exec("INSERT INTO guest_cosigns VALUES (1, '2', 1)");
  const meter = measured(db);
  const env = { DB: meter.db, SESSION_SECRET: 's'.repeat(40), DIRECTORY: { get: async () => JSON.stringify(doc) },
    DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_GUILD_ID: 'guild',
    PREVIEW_ROLES: { 1: { group: 'mod', flair: 'Moderator' } } };
  const cookie = (body, guest = false) => {
    const data = Buffer.from(JSON.stringify({ ...body, exp })).toString('base64url');
    const sig = createHmac('sha256', env.SESSION_SECRET).update((guest ? 'guest:' : '') + data).digest('base64url');
    return (guest ? 'sqs_guest=' : 'sqs_session=') + data + '.' + sig;
  };
  const memberCookie = cookie({ id: '1', name: 'fixture0', sid: 'x'.repeat(24), guild: 'guild' });
  const guestCookie = cookie({ kind: 'guest', g: 1, v: 1 }, true);
  const request = async (path, query = {}) => {
    meter.start();
    const response = await worker.fetch(new Request('https://catalog.test' + path, { headers: {
      Cookie: path.startsWith('/api/guest/') ? guestCookie : memberCookie, 'X-Catalog-Page': '1',
      'X-Catalog-Query': new URLSearchParams(query).toString(), 'Sec-Fetch-Site': 'same-origin',
    } }), env);
    assert.equal(response.status, 200, path);
    return { ...meter.result(), body: path.startsWith('/api/') ? await response.json() : await response.text() };
  };
  const { body: directory } = await request('/api/directory'); // Warm schema and member keys.
  return { request, directory, env, sqlite, doc };
}

test('hot route D1 read budgets, including session checks and directory overrides', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('png', { headers: { 'Content-Type': 'image/png' } }));
  const { request, directory, env } = await fixture(t);
  const key = await profileKey('1');
  const picture = await memberImagePath('https://example.org/image.png', { owner: key, kind: 'page' }, env.SESSION_SECRET);
  // Previous SQL/rounds at 9f69247, then current ceilings (SQL, calls, rounds, avatar rows).
  const routes = [
    ['/api/directory', {}, 14, 14, 11, 3, 3, 20],
    ['/api/entry', { key: directory.entries[0].key, v: directory.version }, 7, 7, 5, 3, 3, 0],
    ['/api/profile', { key }, 29, 27, 20, 7, 6, 3],
    ['/api/launches', {}, 11, 11, 8, 5, 5, 3],
    ['/api/launch', { id: 1 }, 12, 12, 9, 5, 5, 2],
    ['/api/home', {}, 13, 10, 11, 5, 4, 2],
    ['/api/search', { q: 'Builder' }, 11, 8, 9, 4, 4, 8],
    ['/api/network', {}, 11, 11, 9, 4, 4, 2],
    ['/api/network/wishlist', {}, 10, 10, 8, 4, 4, 1],
    ['/api/network/requests', {}, 9, 9, 6, 4, 4, 1],
    ['/api/asks', {}, 9, 9, 5, 3, 3, 0],
    ['/api/radar', {}, 11, 11, 7, 5, 4, 0],
    ['/api/sunday', {}, 13, 9, 11, 6, 5, 2],
    ['/api/organizer', {}, 18, 18, 15, 7, 3, 0],
    ['/api/me/nav', {}, 6, 6, 4, 4, 3, 0],
    ['/api/guests', {}, 16, 16, 9, 3, 3, 0],
    ['/api/guest/view', { tab: 'mine' }, 7, 7, 5, 5, 3, 0],
    [picture, {}, 6, 6, 4, 4, 3, 0],
  ];
  for (const [path, query, oldSql, oldRounds, maxSql, maxCalls, maxRounds, maxAvatars] of routes) {
    const { sql, calls, rounds, avatars, body } = await request(path, query);
    const label = path === picture ? '/img/' : path;
    t.diagnostic(`${label} SQL ${oldSql}→${sql.length}, calls ${calls}, rounds ${oldRounds}→${rounds}, avatar rows ${avatars.length}`);
    assert.ok(sql.length <= maxSql && calls <= maxCalls && rounds <= maxRounds && avatars.length <= maxAvatars, label);
    assert.ok(rounds < oldRounds && sql.length <= oldSql, label);
    assert.equal(sql.filter(q => q.sql.includes('roster_revision')).length, 1, label);
    assert.equal(sql.filter(q => q.sql.includes('FROM catalog_messages')).length, 0, label);
    if (label === '/api/directory') {
      assert.equal(body.entries[0].subjectRevision, 3);
      assert.ok(body.entries.every(entry => entry.avatar));
    }
    if (label === '/api/profile') {
      assert.deepEqual(avatars.sort(), ['1', '3', '4']);
      assert.ok(body.person.avatar && body.vouches[0].authorAvatar && body.launches[0].coauthors[0].authorAvatar);
      assert.equal(body.launches[1].coauthored, true);
    }
    if (label === '/api/organizer') assert.ok(body.stats);
    if (label === '/api/network/requests') assert.ok(body.outgoing[0].other.authorAvatar);
    assert.ok(sql.every(q => q.params <= 100 && q.sql.split(/\bUNION ALL\b/i).length <= 5));
  }
});

test('the merged directory and its identity index are reused only while every override and the base match', async t => {
  const { request, directory, sqlite, doc } = await fixture(t);
  const digest = t.mock.method(crypto.subtle, 'digest');
  const listing = async () => (await request('/api/directory')).body;
  assert.deepEqual(await listing(), directory);
  assert.equal(digest.mock.callCount(), 0);
  sqlite.exec(`UPDATE member_subjects SET subjects = '["Art"]', revision = 4`);
  const changed = await listing();
  assert.notEqual(changed.version, directory.version);
  assert.equal(changed.entries[0].subjectRevision, 4);
  assert.ok(digest.mock.callCount() > 0);
  sqlite.exec("INSERT INTO catalog_messages VALUES ('an-id', '129', 'fresh', 'New', 'Hello!', '2026-11-05', NULL)");
  const saved = await listing();
  assert.equal(saved.total, 129);
  sqlite.exec(`INSERT INTO additions VALUES ('129', '[]', '[]', 1, '["age"]')`);
  const hidden = await listing();
  assert.notEqual(hidden.version, saved.version);
  assert.doesNotMatch(JSON.stringify(hidden), /Hello!/);
  sqlite.exec("INSERT INTO catalog_omissions VALUES ('129')");
  assert.equal((await listing()).total, 128);
  doc.students[0].name = 'Edited';
  assert.equal((await listing()).entries[0].name, 'Edited');
  sqlite.exec('DELETE FROM catalog_messages; DELETE FROM catalog_omissions; DELETE FROM member_subjects');
  const cleared = await listing();
  assert.equal(cleared.entries[0].subjectRevision, 0);
  assert.deepEqual(cleared.entries[0].subjects, []);
  doc.optOut = ['2'];
  assert.equal((await listing()).total, 127);
});

test('the roster and privacy choices use one snapshot, and a failed choice read cannot restore fields', async t => {
  const { request, sqlite, doc, env } = await fixture(t);
  Object.assign(doc.students[0], { age: 18, location: 'Town', intro: 'Hello, 18, Town.',
    cuts: { age: [[', 18', '']], location: [[', Town', '']] } });
  const original = env.DB.batch;
  let updated = false;
  env.DB.batch = async queries => {
    if (!updated && queries.some(q => q.info.sql.includes('FROM catalog_messages'))) {
      // Let any independent read finish before this roster is taken.
      await new Promise(resolve => setImmediate(resolve));
      sqlite.exec(`UPDATE member_subjects SET revision = 4;
        INSERT INTO additions VALUES ('1', '[]', '[]', 1, '["age","location"]')`);
      updated = true;
    }
    return original(queries);
  };
  const { body } = await request('/api/directory');
  const row = body.entries[0];
  assert.deepEqual([row.subjectRevision, row.age, row.location, row.excerpt], [4, null, null, 'Hello.']);
  const detail = await request('/api/entry', { key: row.key, v: body.version });
  assert.equal(detail.body.intro, 'Hello.');
  t.mock.method(console, 'error', () => {});
  let failed = false;
  env.DB.batch = async queries => {
    if (queries.some(q => q.info.sql.startsWith('SELECT member_id, hide FROM additions'))) {
      failed = true;
      throw new Error('Unavailable choices');
    }
    return original(queries);
  };
  sqlite.exec('DELETE FROM additions');
  assert.equal((await request('/api/directory')).body.entries[0].excerpt, 'Hello.');
  assert.ok(failed);
});

test('ambiguous cuts, absent labels and padded removal IDs never release private text', async t => {
  const { request, sqlite, doc } = await fixture(t);
  const key = await profileKey('1');
  const person = doc.students[0];
  Object.assign(person, { age: 18, location: 'Town', intro: 'I am 18 in Town.',
    cuts: { age: [['18 in', '']], location: [['in Town', '']] } });
  sqlite.exec(`INSERT INTO additions VALUES ('1', '[]', '[]', 1, '["age","location"]')`);
  assert.equal((await request('/api/directory')).body.total, 127);
  assert.equal((await request('/api/directory', { q: 'Town' })).body.matched, 0);
  person.cuts = { age: [['18', '']] };
  const list = (await request('/api/directory')).body;
  assert.equal(list.total, 128);
  const row = list.entries[0];
  assert.equal(row.excerpt, '');
  assert.equal((await request('/api/directory', { q: 'Town' })).body.matched, 0);
  assert.equal((await request('/api/entry', { key: row.key, v: list.version })).body.intro, '');
  assert.equal((await request('/api/profile', { key })).body.person.intro, '');
  person.cuts = { age: [[' 18', '']], location: [[' in Town', '']] };
  sqlite.exec("UPDATE additions SET member_id = '1 '");
  for (const view of [(await request('/api/directory')).body.entries[0], (await request('/api/profile', { key })).body.person]) {
    assert.deepEqual([view.age, view.location, view.intro ?? view.excerpt], [null, null, 'I am.']);
  }
});

test('SELECT batches preserve bindings and ordering, roll back failures and reject incomplete results', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  sqlite.exec('CREATE TABLE items(id INTEGER PRIMARY KEY)');
  const [insert, select] = await db.batch([
    db.prepare('INSERT INTO items VALUES (?)').bind(3),
    db.prepare('SELECT id FROM items WHERE id = ?').bind(3),
  ]);
  assert.equal(insert.meta.changes, 1);
  assert.equal(select.results[0].id, 3);
  await assert.rejects(db.batch([db.prepare('INSERT INTO items VALUES (4)'), db.prepare('INSERT INTO items VALUES (3)')]));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM items').get().n, 1);
  for (const reply of [[], [{}], [{ results: [], success: false }]]) {
    await assert.rejects(readBatch({ batch: async () => reply }, [db.prepare('SELECT id FROM items')]), /Incomplete/);
  }
});

test('only authors on the current board or profile need avatar rows', async t => {
  const { request, sqlite } = await fixture(t);
  const now = Date.now();
  sqlite.prepare(`INSERT INTO member_asks(member_id, request_id, day, created, expires, kind, title, body)
    VALUES ('3', 'g', '11/2/26', ?, ?, 'intro', 'Intro', 'Request')`).run(now, now + 86400000);
  sqlite.prepare("INSERT INTO member_status(member_id, building, updated) VALUES ('4', 'Example', ?)").run(now);
  const asks = await request('/api/asks');
  assert.deepEqual(asks.avatars, ['3']);
  assert.ok(asks.body.asks[0].authorAvatar);
  assert.deepEqual((await request('/api/asks', { q: 'missing' })).avatars, []);
  const radar = await request('/api/radar');
  assert.deepEqual(radar.avatars, ['4']);
  assert.ok(radar.body.nowItems[0].authorAvatar);
  const other = await request('/api/profile', { key: await profileKey('8') });
  assert.deepEqual(other.avatars, ['8']);
  sqlite.exec("INSERT INTO member_pages (member_id, visibility) VALUES ('2', 'private')");
  const hidden = await request('/api/profile', { key: await profileKey('2') });
  assert.deepEqual(hidden.avatars, ['2']);
  assert.deepEqual(hidden.body.launches, []);
  assert.ok(!hidden.sql.some(q => q.sql.includes('FROM member_launches')));
});

test('verified KV bodies are consumed once and updated choices still reload between matching searches', async t => {
  const reads = [];
  const sample = await workload({ count: 83, onRead: event => reads.push(event) });
  t.after(sample.close);
  const search = async () => (await sample.api('/api/directory', { q: 'member0 city' })).json();
  const first = await search();
  assert.ok(first.entries.some(e => e.discord === 'member0' && e.location === 'City 0'));
  assert.equal(reads.filter(r => r.body).length, 1);
  reads.length = 0;
  assert.deepEqual(await search(), first);
  const sql = reads.flatMap(r => r.statements || []);
  assert.equal(reads.filter(r => r.kv === 0).length, 1);
  assert.equal(reads.filter(r => r.body).length, 0);
  assert.equal(sql.filter(query => query.includes('FROM catalog_messages')).length, 0);
  assert.ok(sql.some(query => query.includes('revoked_sessions')));
  assert.ok(sql.some(query => query.includes('member_id, hide FROM additions')));
  assert.ok(reads.filter(r => r.result).reduce((sum, r) => sum + JSON.stringify(r.result).length, 0) < 4096);
  const id = JSON.parse(sample.raw).students[0].id;
  sample.sqlite.prepare('UPDATE additions SET hide=? WHERE member_id=?').run('["location"]', id);
  reads.length = 0;
  const changed = await search();
  assert.ok(!changed.entries.some(e => e.discord === 'member0'));
  assert.equal(reads.filter(r => r.body).length, 0);
  assert.equal(reads.filter(r => r.statements?.some(sql => sql.includes('FROM catalog_messages'))).length, 1);
});

test('a changed KV base discards the concurrent D1 read, including earlier privacy choices', async t => {
  let resolve;
  const firstSnapshot = new Promise(done => { resolve = done; });
  let waiting = false, snapshots = 0;
  const sample = await workload({ count: 83, published: true, onRead(event) {
    if (waiting && event.statements?.some(sql => sql.includes('roster_revision'))) {
      snapshots++;
      resolve();
    }
  } });
  t.after(sample.close);
  const list = async () => (await sample.api('/api/directory')).json();
  const original = await list();
  assert.equal(original.entries[0].location, 'City 0');
  const doc = JSON.parse(sample.raw);
  doc.students[0].name = 'Updated roster';
  const text = JSON.stringify(doc), sha256 = await digest(text);
  sample.env.DIRECTORY.getWithMetadata = async () => {
    // Hold the KV change until D1 has returned the warm snapshot.
    await firstSnapshot;
    sample.sqlite.prepare('UPDATE additions SET hide=? WHERE member_id=?').run('["location"]', doc.students[0].id);
    return { metadata: { sha256 }, value: new Response(text).body };
  };
  waiting = true;
  const next = await list();
  assert.equal(snapshots, 2);
  assert.notEqual(next.version, original.version);
  assert.equal(next.entries[0].name, 'Updated roster');
  assert.ok(!JSON.stringify(next.entries[0]).includes('City 0'));
});

test('an avatar checks the owner, omissions and revocation together before reading the image', async t => {
  const calls = [];
  const sample = await workload({ count: 52, onRead: e => { if (e.statements) calls.push(e.statements); } });
  t.after(sample.close);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('photo', { headers: { 'Content-Type': 'image/png' } }));
  const data = await (await sample.api('/api/directory')).json();
  const avatar = data.entries.find(entry => entry.you).avatar;
  assert.ok(avatar);
  calls.length = 0;
  assert.equal(await (await sample.request(avatar)).text(), 'photo');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2);
  assert.match(calls[0][0], /revoked_sessions/);
  assert.match(calls[0][1], /member_avatars[\s\S]*catalog_omissions/);

  sample.env.IMAGE_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await sample.request(avatar)).status, 429);
  delete sample.env.IMAGE_LIMITER;
  sample.sqlite.prepare('INSERT INTO revoked_sessions VALUES (?, ?)').run('t'.repeat(24), Date.now() + 60000);
  assert.equal((await sample.request(avatar)).status, 401);
  sample.sqlite.exec('DELETE FROM revoked_sessions');
  const batch = sample.env.DB.batch;
  sample.env.DB.batch = async statements => (await batch(statements)).slice(1);
  assert.equal((await sample.request(avatar)).status, 401);
  assert.equal(fetch.mock.callCount(), 1);
});

test('KV fingerprints cover original UTF-8 bytes and malformed input never becomes a replacement name', async () => {
  const text = JSON.stringify({ students: [{ id: '1', name: 'Zoë 👋' }] });
  const bytes = new TextEncoder().encode(text);
  let sha256 = await digest(bytes);
  assert.equal(sha256, await digest(text));
  const env = { DIRECTORY: { async getWithMetadata() {
    return { metadata: { sha256 }, value: new Response(bytes).body };
  } } };
  assert.equal((await baseDirectory(null, env)).doc.students[0].name, 'Zoë 👋');
  bytes[bytes.indexOf(0xc3)] = 0xff;
  sha256 = await digest(bytes);
  await assert.rejects(baseDirectory(null, env));
});

test('a changed KV digest must verify, outages never serve the previous roster and legacy values stay readable', async () => {
  const doc = { students: [{ id: 'test', name: 'First' }] };
  let sha256 = await digest(JSON.stringify(doc));
  const env = { DIRECTORY: { async getWithMetadata() {
    return { metadata: sha256 ? { sha256 } : null, value: new Response(JSON.stringify(doc)).body };
  } } };
  const first = await baseDirectory(null, env);
  assert.equal(first.doc.students[0].name, 'First');
  doc.students[0].name = 'Second';
  sha256 = 'a'.repeat(64);
  await assert.rejects(baseDirectory(null, env));
  sha256 = await digest(JSON.stringify(doc));
  const second = await baseDirectory(null, env);
  assert.notEqual(first.version, second.version);
  assert.equal(second.doc.students[0].name, 'Second');
  sha256 = null;
  doc.students[0].name = 'Legacy';
  assert.equal((await baseDirectory(null, env)).doc.students[0].name, 'Legacy');
  env.DIRECTORY.getWithMetadata = async () => { throw new Error('Offline'); };
  await assert.rejects(baseDirectory(null, env), /Offline/);
});

test('independent reads share one batch and optional failures do not mask required results', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite), batch = t.mock.method(db, 'batch');
  const reads = groupedReads(db);
  const [a, b] = await Promise.all([reads.prepare('SELECT ? AS a').bind(4).first(), reads.prepare('SELECT ? AS b').bind(2).all()]);
  assert.equal(batch.mock.callCount(), 1);
  assert.equal(a.a + b.results[0].b, 6);
  const [optional, required] = await Promise.allSettled([
    reads.prepare('SELECT * FROM missing').all(), reads.prepare('SELECT 7 AS n').first(),
  ]);
  assert.equal(optional.status, 'rejected');
  assert.equal(required.value.n, 7);
  assert.throws(() => reads.prepare('DELETE FROM missing'), /read query/);
});

test('launch discussion matches the standalone read, including identity and moderation changes', async t => {
  const sample = await workload({ count: 43 });
  t.after(sample.close);
  const discussion = async () => (await (await sample.api('/api/launch', { id: 1, discussion: 1 })).json()).discussion;
  const first = await discussion();
  const standalone = await (await sample.api('/api/comments', { id: 1, kind: 'launch' })).json();
  assert.deepEqual(first, { status: 200, ...standalone });
  assert.equal(first.comments.length, 3);
  assert.ok(first.comments.every(row => row.authorAvatar && !row.member_id));
  sample.sqlite.exec("UPDATE comments SET body = '' WHERE id = 1; DELETE FROM member_avatars");
  const changed = await discussion();
  assert.equal(changed.count, 2);
  assert.ok(changed.comments.every(row => !row.authorAvatar));
  assert.equal((await (await sample.api('/api/launch', { id: 1 })).json()).discussion, undefined);
});
