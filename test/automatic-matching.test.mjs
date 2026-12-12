import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { ensureCatalog } from '../catalog-storage.js';
import { JEV_URL, dimensions, jevAnswers, subjectAnswers } from '../jev.js';
import { subjectNames } from '../introduction-fields.js';
import { digest, matchMatrix, overlayKey, packRanking, rankingOverlay, unpackRanking } from '../match-matrix.js';
import { enqueueMatches, refreshMatches, wakeMatches, MatchRefresher } from '../match-refresh.js';
import { rankMatches } from '../scripts/match-score.mjs';
import { mergePublished } from '../scripts/snapshots.mjs';
import { workload } from '../test-support/catalog-workload.mjs';

const answers = { topic: .918, firstWants: .771, secondWants: .258, firstHelped: .625, secondHelped: .86, ground: .33 };
const reply = () => Response.json({ answers: Object.fromEntries(dimensions.map(name => [name, { score: 2 }])) });
const members = n => Array.from({ length: n }, (_, index) => ({
  id: String(index + 1), discord: 'test' + index, name: 'Test ' + index,
  intro: 'Projects in robotics ' + index, subjects: ['Robotics'],
}));

async function fixture(t, size = 4) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const doc = { students: members(size) };
  const env = { DB: db, DIRECTORY: { get: async () => JSON.stringify(doc) }, TYPESAFE_API_KEY: 'test' };
  const queue = () => sqlite.exec("INSERT OR REPLACE INTO catalog_meta VALUES ('match_pending',lower(hex(randomblob(16))))");
  const count = table => sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
  const saved = id => sqlite.prepare('SELECT * FROM member_matches WHERE member_id=?').get(id);
  const pending = () => sqlite.prepare("SELECT value FROM catalog_meta WHERE key='match_pending'").get()?.value;
  return { env, doc, sqlite, queue, pending, count, saved };
}

test('compact directional results reproduce all manual scores, labels, ties and staff penalties', async () => {
  const people = members(14);
  people[0].badge = 'Academy Staff';
  const roles = new Map([['2', { group: 'staff' }]]);
  const inputs = (a, b) => ({ ...answers, topic: ((Number(a.id) + Number(b.id)) % 9) / 9 });
  const original = await matchMatrix(people);
  for (const gap of original.gaps()) gap.fill(inputs(gap.a, gap.b));
  const saved = original.changes();
  assert.doesNotMatch(JSON.stringify(saved), /Projects|Robotics|topic|Wants|Helped/);
  const second = await matchMatrix([...people].reverse(), saved);
  assert.deepEqual([...second.gaps()], []);
  assert.deepEqual(second.changes(), []);
  assert.deepEqual(second.rankings(roles), rankMatches(people, inputs, roles));
  for (const row of second.rankings(roles).values()) {
    assert.deepEqual(unpackRanking(JSON.stringify(packRanking(row))), {
      matches: row.map(entry => entry.id),
      matchReasons: Object.fromEntries(row.filter(entry => entry.reason).map(entry => [entry.id, entry.reason])),
    });
  }
  people[6].subjects = ['Biology'];
  const edited = await matchMatrix(people, saved);
  assert.equal([...edited.gaps()].length, 13);
  assert.throws(() => edited.rankings(roles), /incomplete/);
  const inserted = await matchMatrix([...people, { id: '11a', subjects: [], intro: 'New' }], saved);
  assert.equal([...inserted.gaps()].length, 27);
  const shortened = await matchMatrix(people.filter((_, i) => i !== 6), saved);
  assert.equal([...shortened.gaps()].length, 0);
  saved[1].data = '';
  await assert.rejects(matchMatrix(people, saved), /Incomplete/);
});

test('packed scores preserve fractional ties across reloads, with lossless fallback for extra precision', async () => {
  const people = members(42);
  let seed = 345;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed % 1001) / 1000;
  };
  const scores = await matchMatrix(people);
  for (const pair of scores.gaps()) pair.fill(Object.fromEntries(dimensions.map(k => [k, next()])));
  const packed = scores.changes();
  assert.ok(packed.every(row => row.data.startsWith('~')));
  assert.ok(packed.reduce((sum, row) => sum + row.data.length, 0) < 9500);
  const restored = await matchMatrix(people, packed);
  assert.deepEqual(restored.rankings(), scores.rankings());
  const unusual = await matchMatrix(people.slice(0, 2));
  for (const gap of unusual.gaps()) gap.fill({ ...answers, topic: 0.123456789 });
  assert.ok(!unusual.changes()[1].data.startsWith('~'));
  assert.deepEqual((await matchMatrix(people.slice(0, 2), unusual.changes())).rankings(), unusual.rankings());
  packed[1].data = '~' + Buffer.alloc(8, 0xfe).toString('base64');
  await assert.rejects(matchMatrix(people, packed), /Invalid/);
});

test('one durable request refreshes the entire roster and only changed inputs call Jev', async t => {
  const { env, doc, queue, count, saved, pending, sqlite } = await fixture(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    assert.equal(url, JEV_URL);
    assert.equal(init.redirect, 'manual');
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body.questions), dimensions);
    for (const person of Object.values(body.state)) assert.deepEqual(Object.keys(person).sort(), ['intro', 'subjects']);
    return reply();
  });
  queue();
  assert.deepEqual(await refreshMatches(env), { done: true });
  assert.equal(calls, 6);
  assert.equal(pending(), undefined);
  assert.equal(count('member_matches'), 4);
  assert.equal(unpackRanking(saved('1').items).matches.length, 3);
  assert.equal(saved('1').directory, overlayKey(await digest(JSON.stringify(doc))));
  sqlite.exec(`CREATE TEMP TABLE edits(id TEXT);
    CREATE TEMP TRIGGER changed AFTER UPDATE ON member_matches BEGIN INSERT INTO edits VALUES(new.member_id); END;
    CREATE TEMP TRIGGER added AFTER INSERT ON member_matches BEGIN INSERT INTO edits VALUES(new.member_id); END;`);
  queue();
  await refreshMatches(env);
  assert.equal(calls, 6);
  assert.equal(count('edits'), 0);
  sqlite.exec(`INSERT INTO member_subjects VALUES ('3','["Music"]',1)`);
  queue();
  await refreshMatches(env);
  assert.equal(calls, 9);
  doc.students.push({ id: '5', subjects: ['Art'], intro: 'Pottery.' });
  queue();
  await refreshMatches(env);
  assert.equal(calls, 13);
  assert.equal(count('member_matches'), 5);
  assert.ok(unpackRanking(saved('1').items).matches.includes('5'));
  sqlite.exec("INSERT INTO catalog_omissions VALUES ('3')");
  assert.equal(count('match_scores'), 0);
  assert.equal(count('member_matches'), 0);
});

test('re-sorting keeps only different lists and leaves unchanged page versions usable', async t => {
  const { env, doc, queue, count, sqlite, saved } = await fixture(t);
  const run = async () => {
    queue();
    assert.deepEqual(await refreshMatches(env), { done: true });
    return sqlite.prepare("SELECT value FROM catalog_meta WHERE key = 'match_generation'").get().value;
  };
  const api = t.mock.method(globalThis, 'fetch', reply);
  const initial = await run();
  assert.equal(count('member_matches'), 4);
  assert.equal(await run(), initial);
  const original = doc.students.map(person => unpackRanking(saved(person.id).items));
  for (const [index, person] of doc.students.entries()) Object.assign(person, structuredClone(original[index]));
  const unchanged = await run();
  assert.notEqual(unchanged, initial);
  assert.equal(count('member_matches'), 0);
  assert.equal(await run(), unchanged);
  doc.students[0].matches.reverse();
  doc.students[1].matchReasons = {};
  const changed = await run();
  assert.equal(count('member_matches'), 2);
  assert.deepEqual(JSON.parse(saved('1').items), [2, 1, 0]);
  for (const i of [0, 1]) assert.deepEqual(unpackRanking(saved(doc.students[i].id).items, doc.students[i]), original[i]);
  assert.equal(await run(), changed);
  for (const i of [0, 1]) Object.assign(doc.students[i], original[i]);
  assert.equal(await run(), unchanged);
  assert.equal(count('member_matches'), 0);
  assert.equal(api.mock.callCount(), 6);
});

test('sparse publications preserve saved-only owners and distinguish an empty ranking from a missing one', () => {
  const first = unpackRanking('[["3",1]]');
  const doc = {
    students: [{ id: '1', ...first }],
    messageMatches: { 2: first.matches, 3: ['2'] }, messageMatchReasons: { 2: first.matchReasons, 3: {} },
  };
  const same = [{ id: '3', reason: first.matchReasons[3] }];
  const rows = rankingOverlay(doc, new Map([['1', same], ['2', same], ['3', []], ['4', []]]));
  assert.deepEqual(rows, [['3', []], ['4', []]]);
  const merged = mergePublished(doc, rows.map(([member_id, items]) => ({ member_id, items: JSON.stringify(items) })));
  assert.deepEqual(merged.students[0], { id: '1', ...first });
  assert.deepEqual(merged.messageMatches, { 2: ['3'], 3: [], 4: [] });
  assert.deepEqual(merged.messageMatchReasons, { 2: first.matchReasons, 3: {}, 4: {} });
});

test('a new introduction gets at most four initial subjects and member choices always prevail', async t => {
  const { env, queue, sqlite, count } = await fixture(t, 2);
  sqlite.exec(`
    INSERT INTO catalog_messages VALUES ('3', '3','writer','Writer','Writing essays.','2026-11-01',NULL);
    INSERT INTO catalog_messages VALUES ('4', '4','reader','Reader','Reading.','2026-11-02',NULL);
    INSERT INTO member_subjects VALUES ('4','[]',1);
  `);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { state, questions } = JSON.parse(init.body);
    calls.push(state);
    if (!questions.s0) return reply();
    assert.deepEqual(state, { intro: 'Writing essays.' });
    return Response.json({ answers: Object.fromEntries(subjectNames.map((name, i) =>
      ['s' + i, { noul: name === 'Writing' ? 1 : i < 6 ? .82 : .04 }])) });
  });
  queue();
  assert.deepEqual(await refreshMatches(env), { wait: 1 });
  const reviews = sqlite.prepare('SELECT tag_review FROM catalog_messages ORDER BY member_id').all();
  const review = JSON.parse(reviews[0].tag_review);
  assert.equal(review.subjects.length, 4);
  assert.equal(review.subjects[0], 'Writing');
  assert.equal(reviews[1].tag_review, null);
  await refreshMatches(env);
  assert.equal(calls.length, 7);
  assert.equal(count('member_matches'), 4);
  const inputs = calls.slice(1).flatMap(Object.values);
  assert.ok(inputs.filter(p => p.intro === 'Reading.').every(p => !p.subjects.length));
  assert.ok(inputs.filter(p => p.intro === 'Writing essays.').every(p => p.subjects[0] === 'Writing'));
});

test('a tag choice between Jev and the review write wins', async t => {
  const { env, queue, sqlite } = await fixture(t, 1);
  sqlite.exec("INSERT INTO catalog_messages VALUES ('9','9','n','N','A film.','2026-09-02',NULL)");
  queue();
  t.mock.method(globalThis, 'fetch', async () => {
    sqlite.exec("INSERT INTO member_subjects VALUES ('9','[]',1)");
    return Response.json({ answers: Object.fromEntries(subjectNames.map((_, i) => ['s' + i, { noul: 1 }])) });
  });
  await refreshMatches(env);
  assert.equal(sqlite.prepare('SELECT tag_review FROM catalog_messages').get().tag_review, null);
});

test('no removed text, selected messages with removals, omitted members, names or private fields reach Jev', async t => {
  const { env, doc, queue, sqlite, count } = await fixture(t);
  Object.assign(doc.students[0], { intro: 'I am 18 in Town.', age: 18, location: 'Town', cuts: {
    age: [['I am 18', 'I live']], location: [[' in Town', '']],
  }, contact: [{ value: 'hidden' }], badge: 'Contributor' });
  doc.optOut = ['4'];
  sqlite.exec(`INSERT INTO catalog_omissions VALUES ('3');
    INSERT INTO additions VALUES ('1', '[]', '[]', 1, '["age","location"]');
    INSERT INTO catalog_messages VALUES ('1','1','A','A','Private selection.','2026-09-01',NULL);`);
  let sent;
  t.mock.method(globalThis, 'fetch', async (url, init) => { sent = JSON.parse(init.body).state; return reply(); });
  queue();
  await refreshMatches(env);
  assert.deepEqual(sent.first, { subjects: ['Robotics'], intro: 'I live.' });
  assert.doesNotMatch(JSON.stringify(sent), /18|Town|hidden|Private|test|Contributor|robotics [23]/);
  assert.equal(count('member_matches'), 2);
  sqlite.exec("INSERT INTO additions VALUES ('2 ', '[]', '[]', 1, '[]'||'bad')");
  queue();
  await assert.rejects(refreshMatches(env), /Invalid matching inputs/);
});

test('partial work survives rate limiting and no partial ranking becomes visible', async t => {
  const { env, queue, count, pending, doc, saved } = await fixture(t, 9);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 2) return new Response('busy', { status: 429, headers: { 'Retry-After': '55' } });
    return reply();
  });
  queue();
  await assert.rejects(refreshMatches(env), error => error.wait === 55);
  assert.ok(pending());
  assert.equal(count('member_matches'), 0);
  assert.deepEqual(await refreshMatches(env), { wait: 1 });
  assert.equal(count('member_matches'), 0);
  assert.deepEqual(await refreshMatches(env), { done: true });
  assert.equal(calls, 37);
  assert.equal(count('member_matches'), 9);
  const old = saved('1');
  doc.students.forEach(p => { p.intro += '!'; });
  queue();
  assert.deepEqual(await refreshMatches(env), { wait: 1 });
  assert.deepEqual(saved('1'), old);
});

test('new saves, changed bulk snapshots and erasures prevent stale in-flight publication', async t => {
  const { env, queue, pending, sqlite, count, doc } = await fixture(t, 3);
  let change;
  t.mock.method(globalThis, 'fetch', async () => {
    change?.();
    change = null;
    return reply();
  });
  for (change of [queue, () => { doc.students[0].intro += ' Edit'; },
    () => sqlite.exec("INSERT INTO catalog_omissions VALUES ('2')")]) {
    queue();
    assert.deepEqual(await refreshMatches(env), { wait: 1 });
    assert.equal(count('member_matches'), 0);
    assert.equal(count('match_scores'), 0);
    assert.ok(pending());
  }
  await refreshMatches(env);
  assert.equal(count('member_matches'), 2);
});

test('a busy maintenance lock delays the job, refused saves do not queue, and alarms recover safely', async t => {
  const { env, pending, sqlite, count } = await fixture(t, 2);
  const enqueue = async () => enqueueMatches(env.DB, '2', '2', false).run();
  await enqueue();
  assert.ok(!pending());
  sqlite.exec(`INSERT INTO catalog_messages VALUES ('2','2','A','A','Film.','2026-09-01',NULL);
    INSERT INTO additions VALUES ('2','[]','[]',1,'["age"]');
    INSERT INTO catalog_maintenance VALUES (1,'cli','now')`);
  await enqueue();
  assert.ok(!pending());
  sqlite.exec(`DELETE FROM additions; INSERT INTO member_subjects VALUES ('2','["Film"]',1)`);
  await enqueue();
  const old = pending();
  assert.ok(old);
  await enqueue();
  assert.notEqual(pending(), old);
  let when;
  const storage = new Map();
  storage.put = storage.set;
  storage.setAlarm = due => { when = due; };
  storage.getAlarm = () => when;
  const object = new MatchRefresher({ storage }, env);
  env.MATCH_REFRESH = { idFromName: n => n, get: id => { assert.equal(id, 'catalog'); return object; } };
  await wakeMatches(env, true);
  assert.ok(when >= Date.now());
  await object.alarm();
  assert.ok(when > Date.now() + 13000);
  sqlite.exec('DELETE FROM catalog_maintenance');
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('busy', { status: 503 }));
  await object.alarm();
  assert.ok(when > Date.now() + 28000);
  assert.ok(pending());
  t.mock.method(globalThis, 'fetch', async () => reply());
  await object.alarm();
  assert.equal(count('member_matches'), 2);
  assert.equal(storage.size, 0);
  assert.ok(!pending());
});

test('loaded directory uses only its viewer’s live list and exact bulk snapshot', async t => {
  const sample = await workload({ count: 40 });
  t.after(sample.close);
  const first = await (await sample.api('/api/directory')).json();
  const bulk = JSON.parse(sample.raw);
  const own = bulk.students[0].id, peer = bulk.students[7];
  const insert = sample.sqlite.prepare('INSERT INTO member_matches VALUES (?, ?, ?)');
  insert.run(own, await digest(sample.raw.toString()), JSON.stringify([[peer.id, 1]]));
  const next = await (await sample.api('/api/directory')).json();
  assert.equal(next.entries[1].discord, peer.discord);
  assert.equal(next.entries[1].matchReason, 'Same narrow focus');
  assert.ok(!JSON.stringify(next).includes(own));
  const position = bulk.students[0].matches.findIndex(id => bulk.students.some(item => item.id === id && item !== peer));
  const id = bulk.students[0].matches[position];
  sample.sqlite.prepare('UPDATE member_matches SET directory=?,items=?')
    .run(overlayKey(await digest(sample.raw.toString())), JSON.stringify([position, [peer.id, 1]]));
  const mixed = await (await sample.api('/api/directory')).json();
  assert.equal(mixed.entries[1].discord, bulk.students.find(item => item.id === id).discord);
  assert.equal(mixed.entries[1].matchReason, bulk.students[0].matchReasons[id]);
  assert.equal(mixed.entries[2].discord, peer.discord);
  assert.equal(mixed.entries[2].matchReason, 'Same narrow focus');
  sample.sqlite.exec("UPDATE member_matches SET directory='other'");
  assert.deepEqual(await (await sample.api('/api/directory')).json(), first);
});

test('published positions require a valid base and cannot silently lose reasons', () => {
  const original = { matches: ['2', '3'], matchReasons: { 2: 'Same narrow focus' } };
  assert.deepEqual(unpackRanking('[1,["4",0],0]', original),
    { matches: ['3', '4', '2'], matchReasons: original.matchReasons });
  assert.throws(() => unpackRanking('[0]'), /Invalid/);
  assert.throws(() => unpackRanking('[0]', { ...original, matchReasons: { 2: 'unknown' } }), /Invalid/);
  for (const row of ['[2]', '[-1]', '[1.5]', '[0,0]', '[0,["2",0]]', '[["3",99]]', '[{}]', '[null]']) {
    assert.throws(() => unpackRanking(row, original), /Invalid/);
  }
});

test('invalid model responses cannot be turned into scores or labels', () => {
  assert.throws(() => jevAnswers({ answers: {} }), /nothing/);
  assert.throws(() => jevAnswers({ answers: { topic: { score: 1, probabilities: [1, 3] } } }), /probabilities/);
  assert.throws(() => subjectAnswers({}, ['AI']), /subject/);
  assert.deepEqual(subjectAnswers({ answers: { s0: { noul: 0.01 } } }, ['AI']), []);
});

test('a warm alarm reuses the matrix once, while a restart or roster edit uses durable work', async t => {
  const { env, queue, count, sqlite } = await fixture(t, 15);
  const prepare = env.DB.prepare;
  let matrixReads = 0, calls = 0;
  env.DB.prepare = sql => {
    if (sql.includes('FROM match_scores ORDER BY slot')) matrixReads++;
    return prepare(sql);
  };
  t.mock.method(globalThis, 'fetch', async () => { calls++; return reply(); });
  queue();
  let state = {};
  for (let i = 0; i < 2; i++) assert.deepEqual(await refreshMatches(env, state), { wait: 1 });
  assert.equal(matrixReads, 1);
  assert.equal(calls, 48);
  state = {}; // The object was evicted between alarms.
  await refreshMatches(env, state);
  assert.equal(matrixReads, 2);
  assert.equal(calls, 72);
  sqlite.exec(`INSERT INTO member_subjects VALUES('1', '["Art"]', 1)`);
  assert.deepEqual(await refreshMatches(env, state), { wait: 1 });
  assert.equal(matrixReads, 3);
  assert.equal(count('member_matches'), 0);
  assert.deepEqual(await refreshMatches(env, state), { done: true });
  assert.equal(matrixReads, 3);
  assert.equal(count('member_matches'), 15);
  assert.deepEqual(state, {});
  const prior = calls;
  queue();
  assert.deepEqual(await refreshMatches(env, state), { done: true });
  assert.equal(calls, prior);
});

test('a warm alarm cannot publish from a removed or partially readable roster', async t => {
  const { env, doc, queue, sqlite, pending, count } = await fixture(t, 8);
  const state = {};
  let removed = false;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (removed) assert.doesNotMatch(init.body, /Projects in robotics 0/);
    return reply();
  });
  queue();
  assert.deepEqual(await refreshMatches(env, state), { wait: 1 });
  sqlite.exec("INSERT INTO catalog_omissions VALUES ('1')");
  removed = true;
  assert.deepEqual(await refreshMatches(env, state), { done: true });
  assert.equal(count('member_matches'), 7);
  queue();
  doc.students.push({ id: 'bad', intro: {} });
  await assert.rejects(refreshMatches(env, state), /Incomplete/);
  assert.ok(pending());
  assert.equal(count('member_matches'), 7);
});
