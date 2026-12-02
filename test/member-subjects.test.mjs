// Members choosing the subject tags on their own entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { chosenSubjects, cleanSubjects, includeMessages, retagStudents, withChosenSubjects } from '../catalog-storage.js';
import { subjectNames } from '../introduction-fields.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';

const origin = 'https://catalog.test';

// Two members with entries (42 and 44) and one signed-in member without (99).
function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const doc = { optOut: [], students: [
    { id: '42', name: 'One', discord: 'one', intro: 'I build robots and study physics.', subjects: ['Robotics', 'Physics'], posted: '2026-11-01' },
    { id: '44', name: 'Two', discord: 'two', intro: 'I make music.', subjects: ['Music'], posted: '2026-11-02' },
  ] };
  const env = { DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_GUILD_ID: 'guild',
    SESSION_SECRET: 's'.repeat(40), DB: d1Adapter(sqlite), DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: { fetch: async (input) => new Response(readFileSync(new URL('../public' + new URL(input).pathname, import.meta.url))) } };
  const cookie = (memberId) => {
    const payload = Buffer.from(JSON.stringify({ id: memberId, name: 'm' + memberId, sid: randomBytes(24).toString('base64url'), guild: 'guild', role: '', exp: Date.now() + 3600000 })).toString('base64url');
    return payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  };
  const sessions = new Map(['42', '44', '99'].map((id) => [id, cookie(id)]));
  async function request(path, { member = '42', method = 'GET', body, query, headers = {} } = {}) {
    const response = await worker.fetch(new Request(origin + path, { method,
      headers: { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', Cookie: 'sqs_session=' + sessions.get(member),
        ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }), env, { waitUntil() {} });
    return { status: response.status, body: (response.headers.get('Content-Type') || '').includes('application/json') ? await response.json() : await response.text() };
  }
  const list = (viewer = '42', query) => request('/api/directory', { member: viewer, query });
  const tagsOf = async (name, viewer = '44') => (await list(viewer)).body.entries.find((p) => p.name === name).subjects;
  const choose = (subjects, revision, member = '42') => request('/api/me/subjects', { member, method: 'POST', body: { subjects, revision } });
  return { sqlite, doc, env, request, list, tagsOf, choose };
}

test('a member replaces the tags on their own entry, and everyone sees their choice', async (t) => {
  const f = fixture(t);
  const before = (await f.list()).body;
  const own = before.entries.find((p) => p.you);
  assert.deepEqual([own.subjects, own.subjectRevision], [['Robotics', 'Physics'], 0]);
  assert.deepEqual(before.subjectChoices, subjectNames);

  const saved = await f.choose(['AI', 'Robotics', 'Startups'], 0);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { subjects: ['AI', 'Robotics', 'Startups'], revision: 1 });

  // In the list, the filters and their counts, the entry, the page, and the byline on a launch.
  assert.deepEqual(await f.tagsOf('One'), ['AI', 'Robotics', 'Startups']);
  const listed = (await f.list('44')).body;
  assert.deepEqual(new Map(listed.subjects).get('AI'), 1);
  assert.equal(new Map(listed.subjects).has('Physics'), false);
  assert.deepEqual((await f.list('44', { s: 'Startups' })).body.entries.map((p) => p.name), ['One']);
  assert.deepEqual((await f.list('44', { s: 'Physics' })).body.entries, []);
  const page = await f.request('/api/profile', { member: '44', query: { key: await profileKey('42') } });
  assert.deepEqual(page.body.person.subjects, ['AI', 'Robotics', 'Startups']);
  assert.equal((await f.list()).body.entries.find((p) => p.you).subjectRevision, 1);

  // Removing goes as far as none at all.
  assert.deepEqual((await f.choose(['AI'], 1)).body, { subjects: ['AI'], revision: 2 });
  assert.deepEqual((await f.choose([], 2)).body, { subjects: [], revision: 3 });
  assert.deepEqual(await f.tagsOf('One'), []);
  // Another member's entry is untouched.
  assert.deepEqual(await f.tagsOf('Two'), ['Music']);
});

test('only up to four distinct subjects from the catalog’s list are accepted', async (t) => {
  const f = fixture(t);
  for (const subjects of [['AI', 'Music', 'Art', 'Film', 'Physics'], ['AI', 'AI'], ['Basket weaving'], ['ai'], [' AI'], 'AI', null, [7], [{}]]) {
    const refused = await f.choose(subjects, 0);
    assert.equal(refused.status, 400, JSON.stringify(subjects));
  }
  assert.equal((await f.request('/api/me/subjects', { method: 'POST', body: 'not json' })).status, 400);
  assert.equal((await f.request('/api/me/subjects', { method: 'POST', body: ['AI'] })).status, 400);
  assert.equal((await f.request('/api/me/subjects', { method: 'POST', body: { subjects: ['AI'], revision: 0 }, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.request('/api/me/subjects', { method: 'POST', body: { subjects: ['AI'], revision: 0, pad: 'x'.repeat(3000) } })).status, 413);
  assert.equal((await f.choose(['AI'], -1)).status, 409);
  assert.equal((await f.choose(['AI'], 1.5)).status, 409);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_subjects').get().n, 0);
  assert.deepEqual(await f.tagsOf('One'), ['Robotics', 'Physics']);
});

test('only a member with an entry changes tags, only their own, and not over a newer change', async (t) => {
  const f = fixture(t);
  assert.equal((await f.choose(['AI'], 0, '99')).status, 403);
  // Whatever the body says, the session decides whose entry it is.
  assert.equal((await f.request('/api/me/subjects', { member: '44', method: 'POST', body: { subjects: ['Art'], revision: 0, member_id: '42', memberId: '42' } })).status, 200);
  assert.deepEqual(await f.tagsOf('One', '42'), ['Robotics', 'Physics']);
  assert.deepEqual(await f.tagsOf('Two', '42'), ['Art']);
  // Two tabs: the second save, made from the old revision, is refused.
  assert.equal((await f.choose(['AI'], 0)).status, 200);
  assert.equal((await f.choose(['Film'], 0)).status, 409);
  assert.equal((await f.choose(['Film'], 7)).status, 409);
  assert.deepEqual(await f.tagsOf('One'), ['AI']);
  // A request that did not come from the page itself, or without signing in, is turned away.
  assert.equal((await f.request('/api/me/subjects', { method: 'POST', body: { subjects: ['AI'], revision: 1 }, headers: { 'X-Catalog-Page': '' } })).status, 403);
  assert.equal((await f.request('/api/me/subjects', { method: 'GET' })).status, 405);
  // Demo data has nobody real behind it.
  f.doc.demo = true;
  assert.equal((await f.choose(['Art'], 1)).status, 403);
  assert.equal((await f.list()).body.subjectChoices, null);
});

test('a tag an entry already has can be kept even if it is not on the list, but not added', async (t) => {
  const f = fixture(t);
  f.doc.students[0].subjects = ['Machine Learning', 'Physics'];
  f.doc.students[1].subjects = ['Machine Learning'];
  assert.deepEqual((await f.choose(['Machine Learning'], 0)).body, { subjects: ['Machine Learning'], revision: 1 });
  assert.deepEqual(await f.tagsOf('One'), ['Machine Learning']);
  // Once it is gone it cannot come back, and nobody else can take it up.
  assert.equal((await f.choose([], 1)).status, 200);
  assert.equal((await f.choose(['Machine Learning'], 2)).status, 400);
  assert.equal((await f.choose(['Machine Learning', 'AI'], 0, '44')).status, 200);
  assert.equal((await f.choose(['Climate Science'], 1, '44')).status, 400);
});

test('a member removed from the catalog cannot bring their tags back', async (t) => {
  const f = fixture(t);
  assert.equal((await f.choose(['AI'], 0)).status, 200);
  f.sqlite.prepare("INSERT INTO catalog_omissions VALUES ('42')").run();
  f.sqlite.prepare("DELETE FROM member_subjects WHERE member_id = '42'").run();
  assert.notEqual((await f.choose(['Art'], 0)).status, 200);
  assert.notEqual((await f.choose(['Art'], 1)).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_subjects').get().n, 0);
});

test('re-tagging and saved Discord introductions never change tags a member chose', () => {
  const students = [
    { id: '42', intro: 'I build robots and write about philosophy.', subjects: ['Music'] },
    { id: '44', intro: 'I build robots and write about philosophy.', subjects: ['Music'] },
  ];
  const chosen = chosenSubjects([{ member_id: '42', subjects: '["Music"]' }, { member_id: '44', subjects: 'not json' },
    { member_id: '45', subjects: '["Art","Art"]' }, { member_id: '46', subjects: '["A","B","C","D","E"]' }, { member_id: '47', subjects: '{}' }]);
  assert.deepEqual([...chosen], [['42', ['Music']]]); // unreadable rows are ignored
  assert.equal(retagStudents(students, chosen), 1);
  assert.deepEqual(students[0].subjects, ['Music']);
  assert.ok(students[1].subjects.includes('Robotics') && students[1].subjects.includes('Philosophy'));

  // A message saved from Discord later on adds tags for everyone else, but not over a choice.
  const base = { students: [{ id: '42', name: 'One', subjects: ['Music'], messageIds: [] }] };
  const messages = [{ message_id: '9001', member_id: '42', username: 'one', name: 'One', intro: 'Now I do research on robots and AI.', posted: '2026-12-01' }];
  assert.notDeepEqual(includeMessages(base, messages).students[0].subjects, ['Music']);
  assert.deepEqual(withChosenSubjects(includeMessages(base, messages), chosen).students[0].subjects, ['Music']);
  assert.equal(withChosenSubjects(base, new Map()), base);
  assert.equal(cleanSubjects(['AI', 'Robotics', 'Music', 'Art']).length, 4);
});
