import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileIndex, profileKey } from '../profile-identity.js';

const origin = 'https://catalog.test';
const OLD_UPDATES = 'CREATE TABLE profile_updates (seq INTEGER PRIMARY KEY, member_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(member_id, request_id))';

// Two members with entries (42 and 44) and one signed-in member without (99). The database starts
// as the live one is today: updates without the newer columns, and one update already posted.
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(OLD_UPDATES);
  sqlite.prepare('INSERT INTO profile_updates (member_id, request_id, day, body) VALUES (?, ?, ?, ?)')
    .run('42', 'old-note', '11/1/26', 'An earlier note. https://example.org/old');
  const db = d1Adapter(sqlite);
  const doc = { optOut: [], students: [
    { id: '42', name: 'One', discord: 'one', intro: 'My original introduction.', subjects: ['Robotics'], posted: '2026-11-01',
      contact: [{ label: 'Email', value: 'one@example.org' }] },
    { id: '44', name: 'Two', discord: 'two', intro: 'Another introduction.', subjects: [], posted: '2026-11-02' },
  ] };
  const env = { DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_GUILD_ID: 'guild',
    SESSION_SECRET: 's'.repeat(40), DB: db, DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: { fetch: async (input) => new Response(readFileSync(new URL('../public' + new URL(input).pathname, import.meta.url))) } };
  function cookie(memberId) {
    const payload = Buffer.from(JSON.stringify({ id: memberId, name: memberId === '42' ? 'one' : 'two', sid: randomBytes(24).toString('base64url'), guild: 'guild', role: '', exp: Date.now() + 3600000 })).toString('base64url');
    return payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  }
  const sessions = new Map(['42', '44', '46', '99'].map((id) => [id, cookie(id)])); // 46 has an entry only in tests that add one
  async function raw(path, { member = '42', method = 'GET', body, query, headers = {} } = {}) {
    return worker.fetch(new Request(origin + path, { method,
      headers: { 'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin',
        ...(member ? { Cookie: 'sqs_session=' + sessions.get(member) } : {}),
        ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { waitUntil() {} });
  }
  async function request(path, options) {
    const response = await raw(path, options);
    return { status: response.status, headers: response.headers,
      body: (response.headers.get('Content-Type') || '').includes('application/json') ? await response.json() : await response.text() };
  }
  const f = { sqlite, db, doc, env, raw, request,
    profile: async (member = '42', viewer = '42') => request('/api/profile', { member: viewer, query: { key: await profileKey(member) } }),
    page: (body = {}, member = '42') => request('/api/me/page', { member, method: 'POST', body: { readme: '# Hello', visibility: 'sqs', revision: 0, ...body } }),
    project: (body = {}, member = '42') => request('/api/me/projects', { member, method: 'POST', body: { title: 'A useful robot', description: 'Building in public.', links: ['https://docs.google.com/document/d/example'], requestId: randomUUID(), ...body } }),
    post: (body = {}, member = '42') => request('/api/me/updates', { member, method: 'POST', body: { text: 'First milestone https://example.org/demo', requestId: randomUUID(), ...body } }),
    launch: (body = {}, member = '42') => request('/api/me/launches', { member, method: 'POST', body: { title: 'Robot, launched', tagline: 'It walks.', body: '# It walks\n\nSee for yourself.', requestId: randomUUID(), ...body } }),
    feed: (viewer = '42', query) => request('/api/launches', { member: viewer, query }),
    one: (id, viewer = '42') => request('/api/launch', { member: viewer, query: { id: String(id) } }),
    vote: (id, up, member = '44') => request('/api/me/launches/' + id + '/vote', { member, method: 'POST', body: { up } }),
    note: (id, body = {}, member = '42') => request('/api/me/launches/' + id + '/updates', { member, method: 'POST', body: { text: 'Now with wheels https://example.org/wheels', requestId: randomUUID(), ...body } }),
  };
  return f;
}

const flat = (tree) => JSON.stringify(tree);

test('an existing database gains what pages need on first use, and keeps its updates', async (t) => {
  const f = await fixture(t);
  const view = await f.profile();
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.updates.map((u) => [u.day, u.body]), [['11/1/26', 'An earlier note. https://example.org/old']]);
  assert.deepEqual(view.body.updates[0].links, [{ start: 17, end: 40, href: 'https://example.org/old' }]);
  const columns = f.sqlite.prepare('PRAGMA table_info(profile_updates)').all().map((c) => c.name);
  assert.deepEqual(columns, ['seq', 'member_id', 'request_id', 'day', 'body', 'revision', 'deleted']);
  await ensureCatalog(f.db); // running it again changes nothing
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM profile_updates').get().n, 1);
});

test('pages and their data need a signed-in member and the page itself asking', async (t) => {
  const f = await fixture(t);
  const signedOut = await f.request('/profile', { member: null });
  assert.match(signedOut.body, /Sign in with Discord/);
  assert.doesNotMatch(signedOut.body, /id="readme"/);
  assert.equal((await f.request('/api/profile', { member: null })).status, 401);
  assert.equal((await f.request('/api/profile', { headers: { 'X-Catalog-Page': '' } })).status, 403);
  assert.equal((await f.request('/api/profile', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.request('/api/profile', { query: { key: 'a'.repeat(64) } })).status, 404);
  assert.match((await f.request('/launches', { member: null })).body, /Sign in with Discord/);
  assert.match((await f.request('/launches')).body, /id="list"/);
  for (const path of ['/api/launches', '/api/launch']) {
    assert.equal((await f.request(path, { member: null })).status, 401);
    assert.equal((await f.request(path, { headers: { 'X-Catalog-Page': '' } })).status, 403);
  }
  for (const path of ['/profile.js', '/catalog-client.js', '/launches.js']) {
    assert.equal((await f.request(path, { member: null })).status, 401);
    assert.equal((await f.request(path)).status, 200);
  }
  // A signed-in member with no entry of their own can read pages but has none to write.
  assert.equal((await f.profile('42', '99')).status, 200);
  assert.equal((await f.page({}, '99')).status, 403);
  assert.equal((await f.project({}, '99')).status, 403);
  assert.equal((await f.post({}, '99')).status, 403);
  assert.equal((await f.launch({}, '99')).status, 403);
  assert.equal((await f.feed('99')).body.mine, null);
  assert.equal((await f.request('/api/me/page', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: {} })).status, 415);
});

test('a profile shows the entry but never the contact details', async (t) => {
  const f = await fixture(t);
  const view = (await f.profile('42', '44')).body;
  assert.equal(view.person.name, 'One');
  assert.equal(view.person.intro, 'My original introduction.');
  assert.equal(view.canEdit, false);
  assert.equal('contact' in view.person, false);
  assert.doesNotMatch(JSON.stringify(view), /one@example\.org/);
  assert.equal((await f.profile()).body.canEdit, true);
});

test('a README is saved as markdown, shown as a tree, and its pictures come from this site', async (t) => {
  const f = await fixture(t);
  const readme = '# Hello <script>alert(1)</script>\n\n<p align="center"><img src="https://pics.example/banner.png" width="300" onerror="alert(1)"></p>\n\n[site](https://one.example) [no](javascript:alert(1))';
  const saved = await f.page({ readme });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.page.revision, 1);

  const mine = (await f.profile()).body.page;
  assert.equal(mine.readme, readme);
  assert.equal(mine.visibility, 'sqs');
  const theirs = (await f.profile('42', '44')).body.page;
  assert.deepEqual(Object.keys(theirs), ['tree', 'layout']); // the markdown and settings stay with the owner
  const text = flat(theirs.tree);
  assert.doesNotMatch(text, /script|alert|onerror|javascript|pics\.example/);
  assert.match(text, /"href":"https:\/\/one\.example\/"/);
  const src = theirs.tree[1].c[0].a.src;
  assert.match(src, /^\/img\/\d+\/[\w-]{43}\/[\w-]+$/);
  assert.equal(theirs.tree[1].a.align, 'center');
  assert.equal(theirs.tree[1].c[0].a.width, '300');

  assert.equal((await f.page({ readme: 'x'.repeat(10001), revision: 1 })).status, 400);
  assert.equal((await f.page({ visibility: 'everyone', revision: 1 })).status, 400);
  assert.equal((await f.page({ readme: 'stale', revision: 0 })).status, 409);
  assert.equal((await f.page({ readme: 'stale', revision: 7 })).status, 409);
  assert.equal((await f.profile()).body.page.readme, readme);
  // Another member's save lands on their own page, whatever they send.
  assert.equal((await f.page({ readme: 'Mine', member_id: '42', memberId: '42' }, '44')).status, 200);
  assert.equal((await f.profile()).body.page.readme, readme);

  const preview = await f.request('/api/me/readme-preview', { method: 'POST', body: { readme: '**bold**' } });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.tree, [{ t: 'p', a: {}, c: [{ t: 'strong', a: {}, c: ['bold'] }] }]);
  assert.equal((await f.profile()).body.page.readme, readme); // a preview saves nothing
});

test('a member chooses the order of their page, and everyone sees it in that order', async (t) => {
  const f = await fixture(t);
  const usual = ['readme', 'projects', 'launches', 'intro'];
  assert.deepEqual((await f.profile('42', '44')).body.page.layout, usual);
  const order = ['launches', 'intro', 'projects', 'readme'];
  const saved = await f.page({ readme: '# Hello', layout: order });
  assert.deepEqual(saved.body.page.layout, order);
  assert.deepEqual((await f.profile('42', '44')).body.page.layout, order);
  assert.deepEqual((await f.profile('44', '42')).body.page.layout, usual); // one page only

  // Saving something else without naming an order keeps the one chosen.
  assert.equal((await f.page({ readme: '# Changed', revision: 1 })).status, 200);
  assert.deepEqual((await f.profile()).body.page.layout, order);
  assert.equal(f.sqlite.prepare('SELECT readme FROM member_pages WHERE member_id = ?').get('42').readme, '# Changed');

  // Updates are part of the introduction now, not a section of their own.
  for (const layout of [['readme'], ['readme', 'readme', 'projects', 'launches'], ['readme', 'projects', 'updates', 'intro'],
    ['readme', 'projects', 'launches', 'intro', 'intro'], 'launches,intro,projects,readme;DROP', 7, null, {}]) {
    assert.equal((await f.page({ readme: '# Changed', layout, revision: 2 })).status, 400, JSON.stringify(layout));
  }
  assert.deepEqual((await f.profile()).body.page.layout, order);
});

test('a page set to only me hides its README, projects, launches and updates from other members everywhere', async (t) => {
  const f = await fixture(t);
  await f.page({ readme: 'Secret plans' });
  await f.project();
  await f.post();
  const launchId = (await f.launch()).body.launch.id;
  const everywhere = async (viewer) => {
    const profile = (await f.profile('42', viewer)).body;
    const list = (await f.request('/api/directory', { member: viewer })).body;
    const entry = list.entries.find((p) => p.name === 'One');
    const detail = (await f.request('/api/entry', { member: viewer, query: { key: String(entry.key), v: list.version } })).body;
    return { tree: profile.page.tree.length, projects: profile.projects.length, updates: profile.updates.length, launches: profile.launches.length,
      dates: (entry.updateDates || []).length, inEntry: (detail.updates || []).length,
      listed: (await f.feed(viewer)).body.launches.length, read: (await f.one(launchId, viewer)).status };
  };
  const all = { tree: 1, projects: 1, updates: 2, launches: 1, dates: 2, inEntry: 2, listed: 1, read: 200 };
  const none = { tree: 0, projects: 0, updates: 0, launches: 0, dates: 0, inEntry: 0, listed: 0, read: 404 };
  assert.deepEqual(await everywhere('44'), all);
  assert.equal((await f.one(launchId)).body.onlyYou, false);
  assert.equal((await f.page({ readme: 'Secret plans', visibility: 'private', revision: 1 })).status, 200);
  assert.deepEqual(await everywhere('44'), none);
  assert.deepEqual(await everywhere('99'), none);
  assert.deepEqual(await everywhere('42'), all);
  assert.equal((await f.one(launchId)).body.onlyYou, true); // and the author is told why nobody else sees it
  // The entry itself is unchanged.
  assert.equal((await f.profile('42', '44')).body.person.intro, 'My original introduction.');
  assert.equal((await f.page({ readme: 'Secret plans', visibility: 'sqs', revision: 2 })).status, 200);
  assert.deepEqual(await everywhere('44'), all);
});

test('projects are listed by their owner only, checked, and limited', async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const made = await f.project({ requestId });
  assert.equal(made.status, 200);
  assert.deepEqual(made.body.projects.map((p) => [p.title, p.links[0].url, p.revision]), [['A useful robot', 'https://docs.google.com/document/d/example', 1]]);
  assert.equal((await f.project({ requestId })).body.projects.length, 1); // the same request sent twice is one project
  const id = made.body.projects[0].id;

  for (const bad of [{ title: ' ' }, { title: 'x'.repeat(121) }, { links: ['javascript:alert(1)'] }, { links: ['https://user:pw@example.org/'] },
    { links: Array(7).fill('https://example.org/') }, { links: 'https://example.org' }, { requestId: 'nope' }]) {
    assert.equal((await f.project(bad)).status, 400, JSON.stringify(bad));
  }
  const change = (member, body, method = 'PATCH') => f.request('/api/me/projects/' + id, { member, method, body });
  assert.equal((await change('44', { title: 'Taken', description: '', links: [], revision: 1 })).status, 409);
  assert.equal((await change('44', { revision: 1 }, 'DELETE')).status, 409);
  assert.equal((await change('42', { title: 'Renamed', description: '', links: [], revision: 2 })).status, 409);
  const renamed = await change('42', { title: 'Renamed', description: 'New words', links: [], revision: 1 });
  assert.deepEqual(renamed.body.projects.map((p) => [p.title, p.description, p.revision]), [['Renamed', 'New words', 2]]);
  assert.deepEqual((await f.profile('42', '44')).body.projects.map((p) => p.title), ['Renamed']);

  for (let n = 1; n < 12; n += 1) assert.equal((await f.project({ title: 'Project ' + n })).status, 200);
  assert.equal((await f.project({ title: 'One too many' })).status, 400);
});

test('project URLs are checked after encoding and existing long links survive unrelated edits', async t => {
  const f = await fixture(t);
  const unicode = 'https://example.org/' + '星'.repeat(250);
  const encoded = new URL(unicode).href;
  assert.ok(unicode.length < 2048 && encoded.length > 2048);
  for (const address of [unicode, encoded]) {
    const refused = await f.project({ links: [address] });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /2,048/);
  }
  const bounded = 'https://example.org/' + 'a'.repeat(2028);
  const project = (await f.project({ links: [bounded] })).body.projects[0];
  assert.equal(project.links[0].url, bounded);
  const stored = JSON.stringify([{ label: 'Original', url: encoded }, { label: 'Malformed', url: 'no URL' }]);
  f.sqlite.prepare('UPDATE member_projects SET links = ? WHERE id = ?').run(stored, project.id);
  assert.deepEqual((await f.profile()).body.projects[0].links.map(link => link.url), [encoded]);
  const patch = body => f.request('/api/me/projects/' + project.id, {
    method: 'PATCH', body: { title: 'Renamed', description: '', revision: 1, ...body },
  });
  const titleOnly = await patch({});
  assert.equal(titleOnly.status, 200);
  assert.equal(titleOnly.body.projects[0].links[0].url, encoded);
  assert.equal(f.sqlite.prepare('SELECT links FROM member_projects WHERE id = ?').get(project.id).links, stored);
  assert.equal((await patch({ revision: 2, links: [encoded + 'x'] })).status, 400);
  const edit = await patch({ revision: 2, links: [encoded, bounded] });
  assert.equal(edit.status, 200);
  assert.deepEqual(edit.body.projects[0].links.map(link => link.url), [encoded, bounded]);
  assert.deepEqual((await patch({ revision: 3, links: [] })).body.projects[0].links, []);
});

test('updates sit with the introduction oldest first, and deleting one closes the gap', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post({ text: ' ' })).status, 400);
  assert.equal((await f.post({ text: 'x'.repeat(4001) })).status, 400);

  const requestId = randomUUID();
  const second = await f.post({ text: 'Robot walks', requestId });
  assert.deepEqual(Object.keys(second.body.update).sort(), ['body', 'day', 'id', 'revision']);
  assert.match(second.body.update.day, /^\d{1,2}\/\d{1,2}\/\d{2}$/);
  // Every change answers with the whole list: a number is a place in it.
  assert.deepEqual(second.body.updates.map((u) => u.body), ['An earlier note. https://example.org/old', 'Robot walks']);
  assert.equal((await f.post({ text: 'Robot walks', requestId })).body.update.id, second.body.update.id);
  assert.equal((await f.post({ text: 'Different words', requestId })).status, 409);
  await f.post({ text: 'Robot runs' });

  // The page and the directory entry show the same list in the same order.
  const onPage = (await f.profile('42', '44')).body.updates;
  assert.deepEqual(onPage.map((u) => u.body), ['An earlier note. https://example.org/old', 'Robot walks', 'Robot runs']);
  const list = (await f.request('/api/directory', { member: '44' })).body;
  const entry = list.entries.find((p) => p.name === 'One');
  const inEntry = (await f.request('/api/entry', { member: '44', query: { key: String(entry.key), v: list.version } })).body.updates;
  assert.deepEqual(inEntry, onPage);
  assert.deepEqual(entry.updateDates, onPage.map((u) => u.day));

  const id = second.body.update.id;
  const change = (member, body, method = 'PATCH') => f.request('/api/me/updates/' + id, { member, method, body });
  assert.equal((await change('44', { text: 'Not mine', revision: 1 })).status, 409);
  assert.equal((await change('44', { revision: 1 }, 'DELETE')).status, 409);
  const edited = await change('42', { text: 'Robot walks, slowly', revision: 1 });
  assert.deepEqual([edited.body.update.body, edited.body.update.revision, edited.body.update.day], ['Robot walks, slowly', 2, second.body.update.day]);
  assert.deepEqual(edited.body.updates.map((u) => u.body), ['An earlier note. https://example.org/old', 'Robot walks, slowly', 'Robot runs']);
  assert.equal((await change('42', { text: 'Stale', revision: 1 })).status, 409);

  const gone = await change('42', { revision: 2 }, 'DELETE');
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.body.updates.map((u) => u.body), ['An earlier note. https://example.org/old', 'Robot runs']);
  // Its words are gone from the database, and sending the post again cannot bring it back.
  assert.equal(f.sqlite.prepare('SELECT body FROM profile_updates WHERE seq = ?').get(id).body, '');
  assert.equal((await f.post({ text: 'Robot walks', requestId })).status, 409);
  assert.equal((await change('42', { text: 'Back again', revision: 3 })).status, 409);
  assert.equal((await f.profile()).body.updates.length, 2);
});

test('a launch has a title, a tagline and a body kept like a README', async (t) => {
  const f = await fixture(t);
  await f.page();
  const projectId = (await f.project()).body.projects[0].id;
  const theirs = (await f.project({}, '44')).body.projects[0].id;
  for (const bad of [{ title: ' ' }, { title: 'x'.repeat(141) }, { tagline: 'x'.repeat(261) }, { body: ' ' }, { body: 'x'.repeat(10001) }, { body: 7 },
    { projectId: theirs }, { projectId: 999 }, { requestId: 'nope' }]) {
    assert.equal((await f.launch(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }

  const requestId = randomUUID();
  const body = '# It walks <script>alert(1)</script>\n\n![robot](https://pics.example/robot.png)\n\n[demo](https://one.example) [no](javascript:alert(1))';
  const made = await f.launch({ title: '  Robot,   launched ', body, projectId, requestId });
  assert.equal(made.status, 200);
  const mine = made.body.launch;
  assert.deepEqual([mine.title, mine.tagline, mine.project, mine.author, mine.you, mine.revision, mine.body],
    ['Robot, launched', 'It walks.', 'A useful robot', 'One', true, 1, body]);
  assert.match(mine.day, /^\d{1,2}\/\d{1,2}\/\d{2}$/);
  assert.equal(mine.profileUrl, '/profile#' + await profileKey('42'));
  assert.equal((await f.launch({ body, projectId, requestId })).body.launch.id, mine.id); // sent twice, one launch
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_launches').get().n, 1);

  // Another member reads its rendered tree and author username, without the raw account ID.
  const read = await f.one(mine.id, '44');
  assert.equal(read.status, 200);
  const theirsToRead = read.body.launch;
  assert.equal(theirsToRead.authorDiscord, 'one');
  assert.deepEqual(Object.keys(read.body), ['launch', 'canVote']);
  assert.equal('body' in theirsToRead || 'revision' in theirsToRead || 'you' in theirsToRead || 'memberId' in theirsToRead, false);
  const text = flat(theirsToRead.tree);
  assert.doesNotMatch(text, /script|alert|javascript|pics\.example/);
  assert.match(text, /"href":"https:\/\/one\.example\/"/);
  assert.match(text, /"src":"\/img\/\d+\/[\w-]{43}\/[\w-]+"/);
  assert.doesNotMatch(JSON.stringify(read.body) + JSON.stringify((await f.feed('44')).body), /"42"|member_?id/i);
  // The launch carries its author's subjects, and the links of the project it is about.
  assert.deepEqual([theirsToRead.subjects, theirsToRead.links], [['Robotics'], [{ label: 'docs.google.com', url: 'https://docs.google.com/document/d/example' }]]);
  // Its author also gets what the form needs.
  assert.deepEqual((await f.one(mine.id)).body.projects, [{ id: projectId, title: 'A useful robot' }]);

  // On the author's page, and under the project it is about.
  const onPage = (await f.profile('42', '44')).body.launches;
  assert.deepEqual(onPage.map((l) => [l.id, l.title, l.tagline, l.project, l.projectId]), [[mine.id, 'Robot, launched', 'It walks.', 'A useful robot', projectId]]);
  assert.equal('memberId' in onPage[0] || 'body' in onPage[0] || 'tree' in onPage[0], false);

  const change = (member, input, method = 'PATCH') => f.request('/api/me/launches/' + mine.id, { member, method, body: input });
  const next = { title: 'Robot, relaunched', tagline: '', body: 'Now it runs.', projectId: null };
  assert.equal((await change('44', { ...next, revision: 1 })).status, 409);
  assert.equal((await change('44', { revision: 1 }, 'DELETE')).status, 409);
  assert.equal((await change('42', { ...next, revision: 2 })).status, 409);
  assert.equal((await change('42', { ...next, title: '', revision: 1 })).status, 400);
  const edited = await change('42', { ...next, revision: 1 });
  assert.deepEqual([edited.body.launch.title, edited.body.launch.tagline, edited.body.launch.revision, edited.body.launch.day, 'project' in edited.body.launch],
    ['Robot, relaunched', '', 2, mine.day, false]);
  assert.deepEqual(edited.body.launch.tree, [{ t: 'p', a: {}, c: ['Now it runs.'] }]);

  assert.equal((await change('42', { revision: 2 }, 'DELETE')).status, 200);
  assert.equal((await f.one(mine.id)).status, 404);
  assert.deepEqual((await f.feed()).body.launches, []);
  for (const id of ['0', '-1', '1.5', 'x', '1 OR 1=1', '']) assert.equal((await f.one(id)).status, 404, id);
});

test('everyone’s launches are listed together, newest first, a page at a time', async (t) => {
  const f = await fixture(t);
  await f.page({}, '44');
  const first = (await f.launch({ title: 'From One' })).body.launch;
  const second = (await f.launch({ title: 'From Two' }, '44')).body.launch;
  const listed = (await f.feed('99')).body;
  assert.deepEqual(listed.launches.map((l) => [l.id, l.title, l.author, l.authorDiscord, l.profileUrl]), [
    [second.id, 'From Two', 'Two', 'two', '/profile#' + await profileKey('44')],
    [first.id, 'From One', 'One', 'one', '/profile#' + await profileKey('42')]]);
  assert.equal(listed.launches.some((l) => 'you' in l || 'revision' in l || 'tree' in l || 'body' in l), false);
  assert.equal(listed.next, null);
  // The reader's own are marked, and they are told where they can write one.
  const mine = (await f.feed('44')).body;
  assert.deepEqual(mine.launches.map((l) => Boolean(l.you)), [true, false]);
  assert.deepEqual(mine.mine, { profileUrl: '/profile#' + await profileKey('44'), projects: [] });

  for (let n = 3; n <= 23; n += 1) assert.equal((await f.launch({ title: 'Launch ' + n })).status, 200);
  const page = (await f.feed('44')).body;
  assert.equal(page.launches.length, 20);
  assert.equal(page.launches[0].title, 'Launch 23');
  const older = (await f.feed('44', { next: String(page.next) })).body;
  assert.deepEqual(older.launches.map((l) => l.title), ['Launch 3', 'From Two', 'From One']);
  assert.equal(older.next, null);
  for (const next of ['0', '-1', '1.5', 'x', '1 OR 1=1']) assert.equal((await f.feed('44', { next })).status, 400, next);
  assert.equal((await f.feed('44', { sort: 'top', next: '5001' })).status, 400);

  // A member who has left the directory takes their launches with them.
  f.doc.students = f.doc.students.filter((p) => p.id !== '44');
  assert.equal((await f.feed('42')).body.launches.some((l) => l.title === 'From Two'), false);
  assert.equal((await f.one(second.id)).status, 404);
});

test('members upvote launches other than their own, once each, and the list can be ordered by it', async (t) => {
  const f = await fixture(t);
  f.doc.students.push({ id: '46', name: 'Three', discord: 'three', intro: 'A third introduction.', subjects: [], posted: '2026-11-03' });
  const a = (await f.launch({ title: 'A' })).body.launch;
  const b = (await f.launch({ title: 'B' })).body.launch;
  const c = (await f.launch({ title: 'C' }, '44')).body.launch;
  assert.deepEqual([a.votes, a.voted], [0, false]);

  assert.deepEqual((await f.vote(a.id, true)).body, { votes: 1, voted: true });
  assert.deepEqual((await f.vote(a.id, true)).body, { votes: 1, voted: true }); // pressing twice is one upvote
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM launch_votes').get().n, 1);
  // Not your own; not without an entry of your own; not a launch that is not there; not a half-made request.
  assert.equal((await f.vote(a.id, true, '42')).status, 400);
  assert.equal((await f.vote(a.id, true, '99')).status, 403);
  assert.equal((await f.vote(999, true)).status, 404);
  assert.equal((await f.vote(a.id, 'yes')).status, 400);
  assert.equal((await f.request('/api/me/launches/' + a.id + '/vote', { member: '44', method: 'GET' })).status, 404);

  // Each reader is told the count and whether one of them is theirs, never whose the others are.
  assert.deepEqual((await f.one(a.id, '44')).body.launch.voted, true);
  const author = (await f.one(a.id)).body;
  assert.deepEqual([author.launch.votes, author.launch.voted, 'canVote' in author], [1, false, false]);
  assert.deepEqual([(await f.one(a.id, '44')).body.canVote, (await f.one(a.id, '99')).body.canVote], [true, false]);
  assert.doesNotMatch(JSON.stringify(author), /"44"/);
  assert.deepEqual((await f.profile('42', '44')).body.launches.map((l) => [l.title, l.votes, l.voted]), [['B', 0, false], ['A', 1, true]]);

  // Newest first by default; most upvoted first when asked, newest first among equals.
  await f.vote(c.id, true, '42'); await f.vote(c.id, true, '46'); // C: 2, A: 1, B: 0
  assert.deepEqual((await f.feed('46')).body.launches.map((l) => [l.title, l.votes, l.voted]), [['C', 2, true], ['B', 0, false], ['A', 1, false]]);
  assert.deepEqual((await f.feed('46', { sort: 'top' })).body.launches.map((l) => l.title), ['C', 'A', 'B']);

  // Taking it back, and what goes with a launch when it is deleted.
  assert.deepEqual((await f.vote(a.id, false)).body, { votes: 0, voted: false });
  assert.deepEqual((await f.vote(a.id, false)).body, { votes: 0, voted: false });
  assert.equal((await f.request('/api/me/launches/' + c.id, { member: '44', method: 'DELETE', body: { revision: 1 } })).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM launch_votes').get().n, 0);

  // A launch on a page set to "only me" cannot be upvoted by anyone else.
  await f.page({ visibility: 'private' });
  assert.equal((await f.vote(b.id, true)).status, 404);
});

test('launches are found by their words, their project and their author’s name', async (t) => {
  const f = await fixture(t);
  const projectId = (await f.project({ title: 'Greenhouse' })).body.projects[0].id;
  await f.launch({ title: 'A robot that waters plants', tagline: 'Thirsty no more', body: 'It uses a moisture sensor.', projectId });
  await f.launch({ title: '100% done_ish', tagline: '', body: 'Nothing about gardens.' });
  await f.launch({ title: 'Star tracker', tagline: 'For clear nights', body: 'A barn-door mount.' }, '44');
  const found = async (q, sort) => (await f.feed('99', { q, ...(sort ? { sort } : {}) })).body.launches.map((l) => l.title);
  assert.deepEqual(await found('ROBOT'), ['A robot that waters plants']);            // title, whatever the case
  assert.deepEqual(await found('clear nights'), ['Star tracker']);                   // tagline
  assert.deepEqual(await found('moisture'), ['A robot that waters plants']);         // body
  assert.deepEqual(await found('greenhouse'), ['A robot that waters plants']);       // the project it is about
  assert.deepEqual(await found('two'), ['Star tracker']);                            // its author's name
  assert.deepEqual(await found('one', 'top'), ['100% done_ish', 'A robot that waters plants']);
  assert.deepEqual(await found('nothing like this'), []);
  // What is typed is looked for as it is: % and _ are not wildcards, and nothing is run.
  assert.deepEqual(await found('%'), ['100% done_ish']);
  assert.deepEqual(await found('done_'), ['100% done_ish']);
  assert.deepEqual(await found('done_x'), []);
  assert.deepEqual(await found("'; DROP TABLE member_launches; --"), []);
  assert.equal((await found('  ')).length, 3);
  assert.equal((await found('x'.repeat(500))).length, 0);
  // A search does not reach behind a page set to "only me".
  await f.page({ visibility: 'private' });
  assert.deepEqual(await found('robot'), []);
  assert.deepEqual((await f.feed('42', { q: 'robot' })).body.launches.map((l) => l.title), ['A robot that waters plants']);
});

test('the most upvoted come a page at a time too', async (t) => {
  const f = await fixture(t);
  const ids = [];
  for (let n = 1; n <= 22; n += 1) ids.push((await f.launch({ title: 'Launch ' + n })).body.launch.id);
  await f.vote(ids[0], true);
  const first = (await f.feed('44', { sort: 'top' })).body;
  assert.equal(first.launches.length, 20);
  assert.deepEqual([first.launches[0].title, first.launches[1].title, first.next], ['Launch 1', 'Launch 22', 20]);
  const rest = (await f.feed('44', { sort: 'top', next: String(first.next) })).body;
  assert.deepEqual([rest.launches.map((l) => l.title), rest.next], [['Launch 3', 'Launch 2'], null]);
});

test('an author adds dated updates to a launch, and only the author', async (t) => {
  const f = await fixture(t);
  const launch = (await f.launch()).body.launch;
  const theirs = (await f.launch({}, '44')).body.launch;
  assert.deepEqual(launch.updates, []);
  assert.equal((await f.note(launch.id, {}, '44')).status, 404);  // not their launch
  assert.equal((await f.note(theirs.id)).status, 404);
  assert.equal((await f.note(999)).status, 404);
  assert.equal((await f.note(launch.id, { text: ' ' })).status, 400);
  assert.equal((await f.note(launch.id, { text: 'x'.repeat(4001) })).status, 400);
  assert.equal((await f.note(launch.id, { requestId: 'nope' })).status, 400);

  const requestId = randomUUID();
  const first = await f.note(launch.id, { requestId });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.updates.map((u) => [u.body, u.revision, u.links[0].href]), [['Now with wheels https://example.org/wheels', 1, 'https://example.org/wheels']]);
  assert.match(first.body.updates[0].day, /^\d{1,2}\/\d{1,2}\/\d{2}$/);
  assert.equal((await f.note(launch.id, { requestId })).body.updates.length, 1); // sent twice, one update
  assert.equal((await f.note(launch.id, { requestId, text: 'Other words' })).status, 409);
  assert.equal((await f.note(theirs.id, { requestId }, '44')).status, 200); // another member's request ids are their own
  const second = await f.note(launch.id, { text: 'And a bell' });
  assert.deepEqual(second.body.updates.map((u) => u.body), ['Now with wheels https://example.org/wheels', 'And a bell']);

  // Readers get them with the launch, oldest first, and their dates in the lists.
  const read = (await f.one(launch.id, '44')).body.launch;
  assert.deepEqual(read.updates.map((u) => [u.body, 'revision' in u]), [['Now with wheels https://example.org/wheels', false], ['And a bell', false]]);
  const day = first.body.updates[0].day;
  assert.deepEqual((await f.feed('44')).body.launches.map((l) => l.updateDays), [[day], [day, day]]);
  assert.deepEqual((await f.profile('42', '44')).body.launches[0].updateDays, [day, day]);

  const id = first.body.updates[0].id;
  const change = (member, body, method = 'PATCH') => f.request('/api/me/launch-updates/' + id, { member, method, body });
  assert.equal((await change('44', { text: 'Not mine', revision: 1 })).status, 409);
  assert.equal((await change('44', { revision: 1 }, 'DELETE')).status, 409);
  assert.equal((await change('42', { text: ' ', revision: 1 })).status, 400);
  const edited = await change('42', { text: 'Now with four wheels', revision: 1 });
  assert.deepEqual(edited.body.updates.map((u) => [u.body, u.revision, u.day]), [['Now with four wheels', 2, day], ['And a bell', 1, day]]);
  assert.equal((await change('42', { text: 'Stale', revision: 1 })).status, 409);
  assert.deepEqual((await change('42', { revision: 2 }, 'DELETE')).body.updates.map((u) => u.body), ['And a bell']);

  // They go when the launch does.
  assert.equal((await f.request('/api/me/launches/' + launch.id, { method: 'DELETE', body: { revision: 1 } })).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM launch_updates WHERE launch_id = ?').get(launch.id).n, 0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM launch_updates').get().n, 1);
});

test('a video address on its own line in a launch becomes a player that loads nothing until pressed', async (t) => {
  const f = await fixture(t);
  const body = 'Watch it walk:\n\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s\n\nhttps://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?usp=sharing\n\n[a named link](https://youtu.be/dQw4w9WgXcQ) stays a link, and so does https://youtu.be/dQw4w9WgXcQ in a sentence.';
  const tree = (await f.launch({ body })).body.launch.tree;
  assert.deepEqual(tree.map((node) => node.t), ['p', 'video', 'video', 'p']);
  assert.deepEqual([tree[1].a.kind, tree[1].a.id, tree[1].a.start], ['youtube', 'dQw4w9WgXcQ', 90]);
  assert.match(tree[1].a.poster, /^\/img\/\d+\/[\w-]{43}\/[\w-]+$/); // the still comes through this site
  assert.deepEqual(tree[2].a, { kind: 'drive', id: '1AbCdEfGhIjKlMnOpQrStUvWxYz' });
  assert.doesNotMatch(flat(tree.slice(1, 3)), /https?:/); // only ids are kept; the page builds the player's address

  // A README has no players, and the preview shows a launch as it will be.
  const page = await f.page({ readme: 'https://youtu.be/dQw4w9WgXcQ' });
  assert.deepEqual(page.body.page.tree.map((node) => node.t), ['p']);
  const preview = (readme, videos) => f.request('/api/me/readme-preview', { method: 'POST', body: { readme, videos } });
  assert.deepEqual((await preview('https://youtu.be/dQw4w9WgXcQ', true)).body.tree.map((node) => node.t), ['video']);
  assert.deepEqual((await preview('https://youtu.be/dQw4w9WgXcQ')).body.tree.map((node) => node.t), ['p']);
  // Frames are allowed from those two players and nowhere else.
  assert.match((await f.raw('/launches')).headers.get('Content-Security-Policy'), /frame-src https:\/\/www\.youtube-nocookie\.com https:\/\/drive\.google\.com;/);
});

test('a page holds a limited number of launches', async (t) => {
  const f = await fixture(t);
  await f.profile(); // makes the tables
  const insert = f.sqlite.prepare("INSERT INTO member_launches (member_id, request_id, day, title, body) VALUES ('42', ?, '11/1/26', 'Filler', 'x')");
  for (let n = 0; n < 50; n += 1) insert.run('filler-' + n);
  const refused = await f.launch();
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /up to 50 launches/);
  assert.equal((await f.launch({}, '44')).status, 200);
  // A launch whose stored tree is from an older renderer is rebuilt from its markdown when read.
  const id = f.sqlite.prepare("SELECT id FROM member_launches WHERE request_id = 'filler-0'").get().id;
  assert.deepEqual((await f.one(id)).body.launch.tree, [{ t: 'p', a: {}, c: ['x'] }]);
});

test('deleting a project keeps the launches about it, and a later project cannot inherit them', async (t) => {
  const f = await fixture(t);
  const project = (await f.project()).body.projects[0];
  const launch = (await f.launch({ projectId: project.id })).body.launch;
  assert.equal(launch.project, 'A useful robot');
  const gone = await f.request('/api/me/projects/' + project.id, { method: 'DELETE', body: { revision: 1 } });
  assert.deepEqual(gone.body.projects, []);
  const next = (await f.project({ title: 'Something else' })).body.projects[0];
  assert.notEqual(next.id, project.id);
  const kept = (await f.one(launch.id)).body.launch;
  assert.equal(kept.title, 'Robot, launched');
  assert.equal('project' in kept || 'projectId' in kept, false);
});

test('member names link to listed profiles by default and the owner always has an editor', async (t) => {
  const f = await fixture(t);
  const url = '/profile#' + await profileKey('42');
  const id = (await f.launch()).body.launch.id;
  const directory = async (member) => (await f.request('/api/directory', { member })).body;
  const directoryLink = async (viewer) => (await directory(viewer)).entries.find(p => p.name === 'One').catalogProfileUrl;
  const links = async (viewer) => [await directoryLink(viewer), (await f.feed(viewer)).body.launches[0]?.profileUrl,
    (await f.one(id, viewer)).body.launch?.profileUrl];
  assert.deepEqual(await links('44'), [url, url, url]);
  assert.equal((await directory('42')).editProfileUrl, url);
  assert.equal((await directory('99')).editProfileUrl, null);
  const searchOne = async () => (await f.request('/api/search', { member: '44', query: { q: 'One' } })).body.members.find(p => p.name === 'One');
  const key = await profileKey('42');
  assert.equal((await searchOne()).key, key);
  const card = async () => (await directory('44')).entries.find(p => p.name === 'One');
  assert.equal((await card()).profileKey, key);
  assert.equal((await card()).following, false);
  await f.request('/api/me/follows', { method: 'POST', member: '44', body: { key, follow: true } });
  assert.equal((await card()).following, true);
  await f.page();
  assert.deepEqual(await links('44'), [url, url, url]);
  await f.page({ revision: 1, visibility: 'private' });
  const hidden = (await directory('44')).entries.find(p => p.name === 'One');
  for (const field of ['catalogProfileUrl', 'profileKey', 'following']) assert.equal(field in hidden, false);
  assert.equal('key' in await searchOne(), false);
  assert.deepEqual(await links('42'), [undefined, undefined, undefined]);
  assert.equal((await directory('42')).editProfileUrl, url);
  await f.page({ revision: 2, visibility: 'sqs' });
  assert.deepEqual(await links('44'), [url, url, url]);
});

test('pages follow the member through renames, respect what they removed, and go when they opt out', async (t) => {
  const f = await fixture(t);
  await f.page(); await f.project(); await f.post();
  const launch = (await f.launch()).body.launch;
  const address = (await f.request('/api/directory')).body.entries.find((p) => p.you).catalogProfileUrl;
  assert.equal(address, '/profile#' + await profileKey('42'));
  f.doc.students[0].name = 'Renamed'; f.doc.students[0].discord = 'new_handle'; f.doc.students.reverse();
  const view = (await f.profile()).body;
  assert.deepEqual([view.person.name, view.projects.length, view.updates.length, view.launches.length], ['Renamed', 1, 2, 1]);
  assert.deepEqual((await f.feed('44')).body.launches.map((l) => [l.author, l.authorDiscord]), [['Renamed', 'new_handle']]);
  assert.equal((await f.one(launch.id, '44')).body.launch.authorDiscord, 'new_handle');
  assert.equal((await f.request('/api/directory')).body.entries.find((p) => p.you).catalogProfileUrl, address);

  const one = f.doc.students.find((p) => p.id === '42');
  for (const missing of [undefined, null, '']) {
    one.discord = missing;
    assert.equal((await f.feed('44')).body.launches[0].authorDiscord, null);
    assert.equal((await f.one(launch.id, '44')).body.launch.authorDiscord, null);
  }
  one.age = 17; one.intro = 'I am 17. Building things.'; one.cuts = { age: [['I am 17. ', '']] };
  f.sqlite.prepare("INSERT INTO additions (member_id, links, contact, hide) VALUES ('42', '[]', '[]', '[\"age\"]')").run();
  const hidden = (await f.profile('42', '44')).body;
  assert.equal(hidden.person.age, null);
  assert.doesNotMatch(hidden.person.intro, /17/);

  f.sqlite.prepare("INSERT INTO catalog_omissions VALUES ('42')").run();
  assert.equal((await f.profile()).status, 404);
  assert.notEqual((await f.page({ revision: 1 })).status, 200);
  assert.notEqual((await f.project()).status, 200);
  assert.equal((await f.post()).status, 403);
  assert.notEqual((await f.launch()).status, 200);
  assert.deepEqual((await f.feed('44')).body.launches, []);
  f.sqlite.prepare('DELETE FROM catalog_omissions').run();
  f.doc.optOut.push('42');
  assert.equal((await f.profile()).status, 404);
});

test('pages get a fresh script nonce and allow pictures only from this site', async (t) => {
  const f = await fixture(t);
  const first = await f.raw('/profile');
  const second = await f.raw('/profile');
  const policy = first.headers.get('Content-Security-Policy');
  const scripts = /script-src ([^;]+)/.exec(policy)[1];
  assert.doesNotMatch(scripts, /unsafe-inline/);
  assert.match(await first.text(), new RegExp('<script nonce="' + /'nonce-([^']+)'/.exec(scripts)[1] + '"'));
  assert.notEqual(policy, second.headers.get('Content-Security-Policy'));
  assert.match(policy, /img-src 'self' data:;/);
  assert.equal(first.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate');
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
});

test('concurrent profile lookups share one index per directory', async () => {
  const doc = { students: [{ id: '42' }, { id: '44' }] };
  const first = profileIndex(doc);
  assert.equal(profileIndex(doc), first);
  const index = await first;
  assert.equal(index.byKey.get(index.byMember.get('42')), '42');
  assert.notEqual(profileIndex({ students: doc.students }), first);
});

// ---------- pictures ----------

async function pictureAddress(f, markdown) {
  await f.page({ readme: markdown });
  return (await f.profile('42', '44')).body.page.tree[0].c[0].a.src;
}

function stubFetch(t, answer) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => { calls.push({ url: String(url), options }); return answer(String(url)); };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}

test('a picture is fetched by the site with nothing about the reader attached', async (t) => {
  const f = await fixture(t);
  const src = await pictureAddress(f, '![cat](https://pics.example/cat.png?size=2)');
  const calls = stubFetch(t, () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png; charset=binary', 'Set-Cookie': 'track=1' } }));

  assert.equal((await f.raw(src, { member: null })).status, 401);
  assert.equal(calls.length, 0);
  const response = await f.raw(src, { member: '44', headers: { Referer: origin + '/profile', 'X-Forwarded-For': '203.0.113.9' } });
  assert.equal(response.status, 200);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.equal(response.headers.get('Set-Cookie'), null);
  assert.match(response.headers.get('Content-Security-Policy'), /sandbox/);
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://pics.example/cat.png?size=2');
  assert.equal(calls[0].options.redirect, 'manual');
  const sent = Object.fromEntries(Object.entries(calls[0].options.headers).map(([name, value]) => [name.toLowerCase(), value]));
  assert.deepEqual(Object.keys(sent).sort(), ['accept', 'user-agent']);
  assert.doesNotMatch(JSON.stringify(sent), /sqs|catalog|203\.0\.113|session/i);
});

test('only addresses the site signed are fetched, and only while the signature is current', async (t) => {
  const f = await fixture(t);
  const src = await pictureAddress(f, '![cat](https://pics.example/cat.png)');
  const calls = stubFetch(t, () => new Response('x', { headers: { 'Content-Type': 'image/png' } }));
  const [, , period, signature, data] = src.split('/');
  const other = Buffer.from('https://internal.example/secret.png').toString('base64url');
  for (const forged of [
    `/img/${period}/${signature}/${other}`,                        // another address under the same signature
    `/img/${period}/${'A'.repeat(43)}/${data}`,                    // a made-up signature
    `/img/${Number(period) - 2}/${signature}/${data}`,             // an old week
    `/img/${Number(period) + 1}/${signature}/${data}`,             // a week that has not come
    `/img/${period}/${signature}/${data}/extra`, '/img/', '/img/x/y/z',
  ]) assert.equal((await f.raw(forged)).status, 404, forged);
  assert.equal(calls.length, 0);
  assert.equal((await f.raw(src, { method: 'POST', body: {} })).status, 405);
  assert.equal((await f.raw(src)).status, 200);
});

test('a picture address that redirects somewhere it should not, or is not a picture, is refused', async (t) => {
  const f = await fixture(t);
  const src = await pictureAddress(f, '![cat](https://pics.example/cat.png)');
  const answers = {
    'https://pics.example/cat.png': () => new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/admin' } }),
  };
  const calls = stubFetch(t, (url) => (answers[url] || (() => new Response('nope', { status: 500 })))());
  assert.equal((await f.raw(src)).status, 502);
  assert.deepEqual(calls.map((c) => c.url), ['https://pics.example/cat.png']); // the private address was never asked

  for (const location of ['http://pics.example/plain.png', 'https://localhost/x.png', 'https://catalog.test/api/directory', 'https://user:pw@pics.example/x.png', 'https://pics.example:8443/x.png', 'file:///etc/passwd']) {
    calls.length = 0;
    answers['https://pics.example/cat.png'] = () => new Response(null, { status: 301, headers: { Location: location } });
    assert.equal((await f.raw(src)).status, 502, location);
    assert.equal(calls.length, 1, location);
  }

  answers['https://pics.example/cat.png'] = () => new Response(null, { status: 302, headers: { Location: '/moved.png' } });
  answers['https://pics.example/moved.png'] = () => new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', { headers: { 'Content-Type': 'image/svg+xml' } });
  const svg = await f.raw(src);
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('Content-Type'), 'image/svg+xml');
  assert.equal(svg.headers.get('Content-Security-Policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");

  answers['https://pics.example/cat.png'] = () => new Response(null, { status: 302, headers: { Location: 'https://pics.example/cat.png' } });
  calls.length = 0;
  assert.equal((await f.raw(src)).status, 502);
  assert.equal(calls.length, 4); // gives up on a loop

  for (const wrong of [
    () => new Response('<html><script>alert(1)</script></html>', { headers: { 'Content-Type': 'text/html' } }),
    () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('x', {}),
    () => new Response(new Uint8Array(8), { headers: { 'Content-Type': 'image/png', 'Content-Length': String(6 * 1024 * 1024) } }),
    () => new Response(new Uint8Array(5 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'image/png' } }),
    () => new Response(null, { status: 404 }),
    () => { throw new Error('network'); },
  ]) {
    answers['https://pics.example/cat.png'] = wrong;
    assert.equal((await f.raw(src)).status, 502);
  }
});

test('fetching pictures is rationed per member', async (t) => {
  const f = await fixture(t);
  const src = await pictureAddress(f, '![cat](https://pics.example/cat.png)');
  stubFetch(t, () => new Response('x', { headers: { 'Content-Type': 'image/png' } }));
  const keys = [];
  f.env.IMAGE_LIMITER = { limit: async ({ key }) => { keys.push(key); return { success: keys.length < 2 }; } };
  assert.equal((await f.raw(src, { member: '44' })).status, 200);
  assert.equal((await f.raw(src, { member: '44' })).status, 429);
  assert.deepEqual(keys, ['image:44', 'image:44']);
});

test('previously issued /img/ and /avatar/ URLs stop working after Only you, edits, hides, omissions, or logout', async (t) => {
  const f = await fixture(t);
  stubFetch(t, () => new Response(new Uint8Array([9, 8, 7]), { headers: { 'Content-Type': 'image/png' } }));

  // 1. README image stops working for readers immediately on "Only you", while owner still sees it.
  const pageSrc = await pictureAddress(f, '![cat](https://pics.example/cat.png)');
  assert.equal((await f.raw(pageSrc, { member: '44' })).status, 200);
  await f.page({ readme: '![cat](https://pics.example/cat.png)', visibility: 'private', revision: 1 });
  assert.equal((await f.raw(pageSrc, { member: '44' })).status, 404);
  assert.equal((await f.raw(pageSrc, { member: '42' })).status, 200);

  // 2. Removing the picture from the README invalidates the previously issued URL even after reopening.
  await f.page({ readme: 'Plain text only.', visibility: 'sqs', revision: 2 });
  assert.equal((await f.raw(pageSrc, { member: '44' })).status, 404);
  assert.equal((await f.raw(pageSrc, { member: '42' })).status, 404);

  // 3. Moderator-hiding a page blocks its README image for readers.
  await f.page({ readme: '![dog](https://pics.example/dog.png)', visibility: 'sqs', revision: 3 });
  const freshSrc = (await f.profile('42', '44')).body.page.tree[0].c[0].a.src;
  assert.equal((await f.raw(freshSrc, { member: '44' })).status, 200);
  f.sqlite.prepare("INSERT INTO moderation_hides (kind, target_id, hidden_by, reason, created) VALUES ('page', '42', 'mod', 'test', 1)").run();
  assert.equal((await f.raw(freshSrc, { member: '44' })).status, 404);
  assert.equal((await f.raw(freshSrc, { member: '42' })).status, 200);
  f.sqlite.prepare("DELETE FROM moderation_hides WHERE kind = 'page'").run();

  // 4. Launch image respects "Only you" and deletion.
  const posted = await f.launch({ body: '![ship](https://pics.example/ship.png)' });
  const launchSrc = posted.body.launch.tree[0].c[0].a.src;
  assert.equal((await f.raw(launchSrc, { member: '44' })).status, 200);
  await f.page({ readme: '![dog](https://pics.example/dog.png)', visibility: 'private', revision: 4 });
  assert.equal((await f.raw(launchSrc, { member: '44' })).status, 404);
  assert.equal((await f.raw(launchSrc, { member: '42' })).status, 200);
  await f.page({ readme: '![dog](https://pics.example/dog.png)', visibility: 'sqs', revision: 5 });

  // 5. Unsaved preview image is readable ONLY by its author.
  const preview = await f.request('/api/me/readme-preview', { method: 'POST', body: { readme: '![draft](https://pics.example/draft.png)' } });
  const previewSrc = preview.body.tree[0].c[0].a.src;
  assert.equal((await f.raw(previewSrc, { member: '42' })).status, 200);
  assert.equal((await f.raw(previewSrc, { member: '44' })).status, 404);

  // 6. Logout revocation immediately blocks copied cookies on /img/ and /avatar/.
  const key42 = (await f.request('/api/me/nav', { member: '42' })).body.myPage.slice('/profile#'.length);
  f.sqlite.prepare("INSERT INTO member_avatars VALUES ('42', ?, ?, '2026-12-10')").run(key42, 'a'.repeat(32));
  const avatarUrl = `/avatar/${key42}/${'a'.repeat(32)}`;
  assert.equal((await f.raw(freshSrc, { member: '99' })).status, 200);
  assert.equal((await f.raw(avatarUrl, { member: '99' })).status, 200);
  assert.equal((await f.raw('/auth/logout', { member: '99', method: 'POST' })).status, 204);
  assert.equal((await f.raw(freshSrc, { member: '99' })).status, 401);
  assert.equal((await f.raw(avatarUrl, { member: '99' })).status, 401);

  // 7. Omission immediately invalidates all member images.
  f.sqlite.prepare("INSERT INTO catalog_omissions (member_id) VALUES ('42')").run();
  assert.equal((await f.raw(freshSrc, { member: '44' })).status, 404);
  assert.equal((await f.raw(launchSrc, { member: '44' })).status, 404);
});

test('comment threads use signed Discord usernames, stay flat and follow their parent’s audience', async t => {
  const f = await fixture(t);
  const { launch } = (await f.launch()).body;
  const update = (await f.note(launch.id)).body.updates[0];
  const parents = [{ kind: 'launch', id: launch.id }, { kind: 'launch-update', id: update.id }, { kind: 'update', id: 1 }];
  const write = (body, member = '44', method = 'POST') => f.request('/api/me/comments', { method, member, body });
  const read = (query, member = '44') => f.request('/api/comments', { member, query });
  const posts = [];
  for (const parent of parents) {
    const payload = { ...parent, text: 'First ' + parent.kind, requestId: randomUUID(), username: 'imposter', memberId: '42' };
    assert.equal((await write(payload, '99')).status, 403);
    assert.equal((await read(parent, null)).status, 401);
    const response = await write(payload);
    assert.equal(response.status, 200);
    const [comment] = response.body.comments;
    assert.equal(comment.username, 'two');
    assert.equal(comment.mine, true);
    assert.ok(!('member_id' in comment));
    assert.equal((await write(payload)).body.count, 1);
    assert.equal((await write({ ...payload, text: 'other' })).status, 409);
    const second = await write({ ...parent, text: '@two Reply', requestId: randomUUID() }, '42');
    assert.deepEqual(second.body.comments.map(c => [c.body, c.username]), [[payload.text, 'two'], ['@two Reply', 'one']]);
    assert.equal(second.body.comments[0].canDelete, true);
    const stranger = await read(parent, '99');
    assert.equal(stranger.body.comments[0].canDelete, false);
    assert.equal(stranger.body.canPost, false);
    posts.push({ parent, commentId: second.body.comments[1].id, payload, first: comment.id });
  }
  assert.equal((await f.feed()).body.launches[0].commentCount, 2);
  assert.equal((await f.one(launch.id)).body.launch.updates[0].commentCount, 2);
  assert.equal((await f.profile()).body.updates[0].commentCount, 2);
  assert.equal((await write({ ...parents[0], commentId: posts[0].commentId }, '44', 'DELETE')).status, 404);
  assert.equal((await write({ ...parents[0], commentId: posts[2].first }, '42', 'DELETE')).status, 404);
  for (const { parent, payload, first } of posts) {
    const removed = await write({ ...parent, commentId: first }, '42', 'DELETE');
    assert.equal(removed.body.count, 1);
    assert.equal((await write(payload)).status, 409);
    assert.equal(f.sqlite.prepare('SELECT username || body AS content FROM comments WHERE id = ?').get(first).content, '');
  }
  await f.page({ visibility: 'private' });
  for (const parent of parents) {
    assert.equal((await read(parent)).status, 404);
    assert.equal((await write({ ...parent, text: 'Closed', requestId: randomUUID() })).status, 404);
    assert.equal((await read(parent, '42')).body.count, 1);
  }
  const profileId = parents[2].id;
  assert.equal((await f.request('/api/me/updates/' + profileId, { method: 'DELETE', body: { revision: 1 } })).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM comments WHERE profile_update_id = ?').get(profileId).n, 0);
  assert.equal((await f.request('/api/me/launches/' + launch.id, { method: 'DELETE', body: { revision: 1 } })).status, 200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM comments').get().n, 0);
});

test('comments paginate in posting order and a removed commenter disappears from counts and threads', async t => {
  const f = await fixture(t);
  const { launch } = (await f.launch()).body;
  const target = { kind: 'launch', id: launch.id };
  const read = query => f.request('/api/comments', { query });
  const insert = f.sqlite.prepare('INSERT INTO comments (member_id, request_id, username, body, created, launch_id) VALUES (?,?,?,?,?,?)');
  for (let i = 1; i <= 35; i++) insert.run('44', String(i), 'two', String(i), Date.now(), launch.id);
  const newest = (await read(target)).body;
  assert.equal(newest.count, 35);
  assert.deepEqual(newest.comments.map(c => c.body), Array.from({ length: 30 }, (_, i) => String(i + 6)));
  const older = (await read({ ...target, before: newest.before })).body;
  assert.deepEqual(older.comments.map(c => c.body), ['1', '2', '3', '4', '5']);
  assert.equal(older.before, null);
  f.sqlite.prepare('INSERT INTO catalog_omissions VALUES (?)').run('44');
  assert.equal((await read(target)).body.count, 0);
  assert.equal((await f.feed()).body.launches[0].commentCount, 0);
  assert.equal((await f.request('/api/me/comments', { member: '44', method: 'POST', body: { ...target, text: 'Hello', requestId: randomUUID() } })).status, 403);
});

test('profile and directory contact counts follow page visibility and removal', async t => {
  const f = await fixture(t);
  await f.profile();
  f.sqlite.exec("INSERT INTO network_contacts(member_id, request_id, day, name) VALUES ('42','sample','2026-01-01','Sample')");
  const entry = async member => (await f.request('/api/directory', { member })).body.entries.find(p => p.name === 'One');
  assert.equal((await f.profile('42', '44')).body.networkContactCount, 1);
  assert.equal((await entry('44')).networkContactCount, 1);
  await f.page({ visibility: 'private' });
  const privateProfile = await f.profile('42', '44');
  assert.equal(privateProfile.body.networkContactCount, undefined);
  assert.equal('following' in privateProfile.body, false);
  const oneKey = (await f.request('/api/me/nav', { member: '42' })).body.myPage.slice('/profile#'.length);
  assert.equal((await f.request('/api/me/follows', { member: '44', method: 'POST', body: { key: oneKey, follow: true } })).status, 409);
  assert.equal((await entry('44')).networkContactCount, undefined);
  assert.equal((await entry('42')).networkContactCount, 1);
  f.sqlite.exec("INSERT INTO catalog_omissions(member_id) VALUES ('42')");
  assert.equal((await f.profile()).status, 404);
  assert.equal(await entry('44'), undefined);
});

test('broken cached trees, links, selections and tag choices do not take down a profile or launch', async t => {
  const f = await fixture(t);
  await f.page({ readme: '# Rebuilt page' });
  const project = (await f.project()).body.projects[0];
  const posted = (await f.launch({ body: '# Rebuilt launch', projectId: project.id })).body.launch;
  f.sqlite.exec(`
    INSERT INTO catalog_messages VALUES ('77', '44', 'two', 'Two', 'Hello', '2026-11-03', '{');
    INSERT INTO member_subjects VALUES ('42', 'null', 2), ('44', '["Art"]', 2);
    INSERT INTO additions VALUES ('42', '["bad"]', '{}', 1, '[]');
  `);
  for (const invalid of ['{', 'null', '[null]', '[{"t":"p","a":{},"c":{}}]', '[{"t":"img","a":{},"c":[]}]',
    '[{"t":"video","c":[]}]', '[{"t":"a","a":{"href":"javascript:bad"},"c":[]}]']) {
    f.sqlite.prepare('UPDATE member_pages SET tree = ?').run(invalid);
    f.sqlite.prepare('UPDATE member_launches SET tree = ?').run(invalid);
    f.sqlite.prepare('UPDATE member_projects SET links = ?').run(invalid);
    const view = await f.profile();
    assert.equal(view.status, 200);
    assert.match(flat(view.body.page.tree), /Rebuilt page/);
    assert.deepEqual(view.body.projects[0].links, []);
    assert.deepEqual(view.body.person.subjects, ['Robotics']);
    const launch = (await f.one(posted.id)).body.launch;
    assert.match(flat(launch.tree), /Rebuilt launch/);
    assert.deepEqual(launch.links, []);
  }
  assert.deepEqual((await f.profile('44')).body.person.subjects, ['Art']);
});

test('unrecognized page visibility withholds private sections, including feeds and network listings', async t => {
  const f = await fixture(t);
  await f.page({ readme: '# Hidden' });
  await f.project();
  const launch = (await f.launch()).body.launch;
  f.sqlite.exec(`UPDATE member_pages SET visibility = 'broken';
    INSERT INTO network_contacts(member_id, request_id, day, name) VALUES ('42', 'bad', '11/1/26', 'Hidden contact')`);
  const view = await f.profile('42', '44');
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.page.tree, []);
  assert.deepEqual(view.body.projects, []);
  assert.equal((await f.one(launch.id, '44')).status, 404);
  assert.deepEqual((await f.request('/api/home', { member: '44' })).body.items, []);
  assert.deepEqual((await f.request('/api/network', { member: '44' })).body.contacts, []);
  assert.equal((await f.profile()).body.page.visibility, 'private');
});
