import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import { parseCatalogDay, sundayWeekOf, sundayIssue } from '../sunday-log.js';

const origin = 'https://catalog.test';
const ASSET_FALLBACKS = {
  '/sunday.html': '<!doctype html><html><head><title>Sunday Ship Log</title></head><body><main id="sunday"></main><script src="/sunday.js"></script></body></html>',
  '/sunday.js': '// sunday.js stub\n',
};

async function fixture(t, { withDb = true, demo = false } = {}) {
  const sqlite = withDb ? new DatabaseSync(':memory:') : null;
  if (sqlite) t.after(() => sqlite.close());
  const db = sqlite ? d1Adapter(sqlite) : null;
  if (db) await ensureCatalog(db);

  const doc = {
    ...(demo ? { demo: true } : {}),
    optOut: [],
    students: [
      { id: '42', name: 'One', discord: 'one', intro: 'Building robots.', subjects: ['Robotics', 'Hardware'], posted: '2026-11-01' },
      { id: '44', name: 'Two', discord: 'two', intro: 'Designing tools.', subjects: ['Web', 'Design', 'Music', 'Art', 'Extra'], posted: '2026-11-02' },
      { id: '46', name: 'Three', discord: 'three', intro: 'Working on ML.', subjects: ['AI'], posted: '2026-11-03' },
    ],
  };

  const env = {
    DISCORD_CLIENT_ID: 'client',
    DISCORD_CLIENT_SECRET: 'secret',
    DISCORD_GUILD_ID: 'guild',
    SESSION_SECRET: 's'.repeat(40),
    ...(db ? { DB: db } : {}),
    DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: {
      fetch: async (input) => {
        const pathname = new URL(input).pathname;
        const fileUrl = new URL('../public' + pathname, import.meta.url);
        if (existsSync(fileUrl)) return new Response(readFileSync(fileUrl));
        if (Object.hasOwn(ASSET_FALLBACKS, pathname)) return new Response(ASSET_FALLBACKS[pathname]);
        return new Response('Not found', { status: 404 });
      },
    },
  };

  const names = { '42': 'one', '44': 'two', '46': 'three', '99': 'outsider' };
  function cookie(memberId) {
    const payload = Buffer.from(JSON.stringify({
      id: memberId,
      name: names[memberId] || 'member',
      sid: randomBytes(24).toString('base64url'),
      guild: 'guild',
      role: '',
      exp: Date.now() + 3600000,
    })).toString('base64url');
    return payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  }

  const sessions = new Map(['42', '44', '46', '99'].map((id) => [id, cookie(id)]));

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
      body: (response.headers.get('Content-Type') || '').includes('application/json')
        ? await response.json()
        : await response.text(),
    };
  }

  return {
    sqlite,
    db,
    doc,
    env,
    raw,
    request,
    sunday: (viewer = '42', query) => request('/api/sunday', { member: viewer, query }),
    page: (body = {}, member = '42') => request('/api/me/page', {
      member,
      method: 'POST',
      body: { readme: '# Hello', visibility: 'sqs', revision: 0, ...body },
    }),
  };
}

// Seeds two active weeks with an empty week between them:
// - Week 1 (2026-11-22, Nov 16 – 22, 2026): 1 launch (with project, 1 vote, 1 comment), 1 progress update (1 comment)
// - Gap week (2026-11-29, Nov 23 – 29, 2026): only a deleted progress update (must not create an issue)
// - Week 2 (2026-12-06, Nov 30 – Dec 6, 2026): 3 launches (votes 1, 2, 1; 3 comments), 2 launch updates (1 comment),
//   2 active progress updates + 1 deleted progress update (1 comment)
function seedTwoWeeks(sqlite) {
  const projectId = Number(sqlite.prepare(
    'INSERT INTO member_projects (member_id, request_id, title, description) VALUES (?, ?, ?, ?)'
  ).run('42', randomUUID(), 'Walker', 'A legged robot.').lastInsertRowid);

  // Member 42 has a shared SQS page; 44 and 46 do not yet.
  sqlite.prepare(
    "INSERT INTO member_pages (member_id, readme, tree, rendered, visibility, revision) VALUES ('42', '# One', '[]', 1, 'sqs', 1)"
  ).run();

  const insertLaunch = sqlite.prepare(
    'INSERT INTO member_launches (member_id, request_id, day, title, tagline, body, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const l1 = Number(insertLaunch.run('42', randomUUID(), '11/17/26', 'Week 1 Bot', 'First prototype', 'Walks slowly.', projectId).lastInsertRowid);
  const l2 = Number(insertLaunch.run('42', randomUUID(), '11/30/26', 'Alpha Synth', 'Tiny synth', 'Makes sound.', null).lastInsertRowid);
  const l3 = Number(insertLaunch.run('44', randomUUID(), '12/2/26', 'Beta Canvas', 'Collaborative board', 'Draw together.', null).lastInsertRowid);
  const l4 = Number(insertLaunch.run('46', randomUUID(), '12/6/26', 'Gamma CLI', 'Fast helper', 'Runs quickly.', null).lastInsertRowid);

  const insertVote = sqlite.prepare('INSERT INTO launch_votes (launch_id, member_id) VALUES (?, ?)');
  insertVote.run(l1, '44'); // Week 1: l1 -> 1 vote
  insertVote.run(l2, '44'); // Week 2: l2 -> 1 vote
  insertVote.run(l3, '42'); // Week 2: l3 -> 2 votes
  insertVote.run(l3, '46');
  insertVote.run(l4, '42'); // Week 2: l4 -> 1 vote (higher id than l2 -> ranks ahead of l2)

  const insertLaunchUpdate = sqlite.prepare(
    'INSERT INTO launch_updates (launch_id, member_id, request_id, day, body) VALUES (?, ?, ?, ?, ?)'
  );
  // Launch update on Week 1 launch, posted in Week 2 -> appears in Week 2 with launchTitle 'Week 1 Bot'
  const lu1 = Number(insertLaunchUpdate.run(l1, '42', randomUUID(), '12/3/26', 'Shipped v2 legs https://one.example/v2').lastInsertRowid);
  const lu2 = Number(insertLaunchUpdate.run(l3, '44', randomUUID(), '12/5/26', 'Export to SVG works now').lastInsertRowid);

  const insertProgress = sqlite.prepare(
    'INSERT INTO profile_updates (member_id, request_id, day, body, deleted) VALUES (?, ?, ?, ?, ?)'
  );
  const pu1 = Number(insertProgress.run('44', randomUUID(), '11/20/26', 'Built landing page https://two.example/landing', 0).lastInsertRowid);
  // Deleted update sitting alone in the gap week (11/25/26 -> 2026-11-29) must not create an issue.
  insertProgress.run('42', randomUUID(), '11/25/26', '', 1);
  const pu2 = Number(insertProgress.run('42', randomUUID(), '12/1/26', 'Finished PCB layout https://one.example/pcb', 0).lastInsertRowid);
  // Deleted update in Week 2 must be excluded from progressUpdates, stats, and builders.
  const puDeleted = Number(insertProgress.run('42', randomUUID(), '12/4/26', 'Should never show', 1).lastInsertRowid);
  const pu4 = Number(insertProgress.run('46', randomUUID(), '12/5/26', 'Benchmarked parser at 2ms', 0).lastInsertRowid);

  const insertComment = sqlite.prepare(
    'INSERT INTO comments (member_id, request_id, username, body, created, launch_id, launch_update_id, profile_update_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  // Week 1 comments (2 total)
  insertComment.run('44', randomUUID(), 'two', 'Awesome bot!', 1000, l1, null, null);
  insertComment.run('42', randomUUID(), 'one', 'Clean page!', 1001, null, null, pu1);
  // Week 2 comments (5 total: 3 on launches, 1 on launch updates, 1 on progress updates)
  insertComment.run('44', randomUUID(), 'two', 'Sounds great', 2000, l2, null, null);
  insertComment.run('42', randomUUID(), 'one', 'Love the canvas', 2001, l3, null, null);
  insertComment.run('46', randomUUID(), 'three', 'Super smooth', 2002, l3, null, null);
  insertComment.run('44', randomUUID(), 'two', 'v2 looks sturdy', 2003, l1, lu1, null);
  insertComment.run('46', randomUUID(), 'three', 'Nice routing', 2004, null, null, pu2);

  return { projectId, l1, l2, l3, l4, lu1, lu2, pu1, pu2, puDeleted, pu4 };
}

// ---------- 1. Date & week bucketing unit tests ----------

test('parseCatalogDay parses M/D/YY, M/D/YYYY, and YYYY-MM-DD and rejects invalid dates', () => {
  const iso = (d) => d && d.toISOString().slice(0, 10);
  assert.equal(iso(parseCatalogDay('11/28/26')), '2026-11-28');
  assert.equal(iso(parseCatalogDay('11/29/26')), '2026-11-29');
  assert.equal(iso(parseCatalogDay('11/23/26')), '2026-11-23');
  assert.equal(iso(parseCatalogDay('11/20/26')), '2026-11-20');
  assert.equal(iso(parseCatalogDay(' 1/5/26 ')), '2026-01-05');
  assert.equal(iso(parseCatalogDay('2/29/2028')), '2028-02-29');
  assert.equal(iso(parseCatalogDay('2026-11-29')), '2026-11-29');
  assert.equal(iso(parseCatalogDay(' 2026-12-06 ')), '2026-12-06');

  for (const bad of [
    '2026-02-30',
    '2/29/26',
    '13/01/26',
    '0/10/26',
    '2019-12-31',
    '2101-01-01',
    'not-a-date',
    '',
    '   ',
    null,
    undefined,
    20261129,
  ]) {
    assert.equal(parseCatalogDay(bad), null, String(bad));
  }
});

test('sundayWeekOf maps Monday through Sunday to the same Sunday issue and formats labels cleanly', () => {
  // Every day from Mon 2026-11-23 through Sun 2026-11-29 maps to the 2026-11-29 Sunday issue.
  const expectedSameMonth = {
    week: '2026-11-29',
    startDay: '2026-11-23',
    endDay: '2026-11-29',
    label: 'Nov 23 – 29, 2026', weekLabel: 'Nov 23 – 29, 2026',
    sundayLabel: 'Nov 29, 2026',
  };
  for (const day of [
    '11/23/26', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '11/28/26', '11/29/26',
  ]) {
    assert.deepEqual(sundayWeekOf(parseCatalogDay(day)), expectedSameMonth, day);
  }

  // Friday 11/20/26 belongs to the previous week ending Sun 2026-11-22.
  assert.deepEqual(sundayWeekOf(parseCatalogDay('11/20/26')), {
    week: '2026-11-22',
    startDay: '2026-11-16',
    endDay: '2026-11-22',
    label: 'Nov 16 – 22, 2026', weekLabel: 'Nov 16 – 22, 2026',
    sundayLabel: 'Nov 22, 2026',
  });

  // Cross-month week (Mon Nov 30 – Sun Dec 6, 2026).
  assert.deepEqual(sundayWeekOf(parseCatalogDay('2026-12-02')), {
    week: '2026-12-06',
    startDay: '2026-11-30',
    endDay: '2026-12-06',
    label: 'Nov 30 – Dec 6, 2026', weekLabel: 'Nov 30 – Dec 6, 2026',
    sundayLabel: 'Dec 6, 2026',
  });

  // Cross-year week (Mon Dec 28, 2026 – Sun Jan 3, 2027).
  const expectedCrossYear = {
    week: '2027-01-03',
    startDay: '2026-12-28',
    endDay: '2027-01-03',
    label: 'Dec 28, 2026 – Jan 3, 2027', weekLabel: 'Dec 28, 2026 – Jan 3, 2027',
    sundayLabel: 'Jan 3, 2027',
  };
  assert.deepEqual(sundayWeekOf(parseCatalogDay('2026-12-28')), expectedCrossYear);
  assert.deepEqual(sundayWeekOf(parseCatalogDay('2027-01-01')), expectedCrossYear);
  assert.deepEqual(sundayWeekOf(parseCatalogDay('2027-01-03')), expectedCrossYear);
});

test('sundayIssue handles empty stores, invalid week parameters, and unparseable stored days', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);

  // An unparseable stored day is silently skipped rather than crashing compilation.
  sqlite.prepare(
    "INSERT INTO profile_updates (member_id, request_id, day, body, deleted) VALUES ('42', ?, 'bad-day', 'Ignored', 0)"
  ).run(randomUUID());

  const members = new Map([['42', { name: 'One', discord: 'one', subjects: ['Robotics'] }]]);
  const byline = (id) => ({ author: members.get(id).name, authorDiscord: members.get(id).discord, subjects: members.get(id).subjects });

  // Fixed timestamp: Thu Nov 26, 2026 12:00 PST (20:00 UTC) -> week 2026-11-29.
  const empty = await sundayIssue(db, '42', members, byline, { now: Date.UTC(2026, 10, 26, 20, 0, 0) });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.issue, {
    week: '2026-11-29',
    startDay: '2026-11-23',
    endDay: '2026-11-29',
    label: 'Nov 23 – 29, 2026', weekLabel: 'Nov 23 – 29, 2026',
    sundayLabel: 'Nov 29, 2026',

    totalIssues: 0,
    prevWeek: null,
    nextWeek: null,
  });
  assert.deepEqual(empty.stats, {
    launchCount: 0,
    launchUpdateCount: 0,
    progressUpdateCount: 0,
    totalUpdates: 0,
    builderCount: 0,
    upvoteCount: 0,
    commentCount: 0,
  });
  assert.deepEqual([empty.launches, empty.launchUpdates, empty.progressUpdates, empty.builders, empty.issues], [[], [], [], [], []]);

  const invalid = await sundayIssue(db, '42', members, byline, { week: '2026-02-30' });
  assert.equal(invalid.status, 400);
});

// ---------- 2. Access control ----------

test('sunday page, script, and API enforce sign-in, page-only headers, and query validation', async (t) => {
  const f = await fixture(t);

  // Signed-out /sunday gets the login page; signed-in /sunday gets the app page with security headers.
  const signedOutPage = await f.request('/sunday', { member: null });
  assert.equal(signedOutPage.status, 200);
  assert.match(signedOutPage.body, /Sign in with Discord/);

  const signedInPage = await f.raw('/sunday');
  assert.equal(signedInPage.status, 200);
  const policy = signedInPage.headers.get('Content-Security-Policy');
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  assert.ok(nonce);
  assert.match(await signedInPage.text(), new RegExp('<script nonce="' + nonce + '"'));
  assert.equal(signedInPage.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate');
  assert.equal(signedInPage.headers.get('Cache-Control'), 'no-store');

  // /sunday.js requires sign-in.
  assert.equal((await f.request('/sunday.js', { member: null })).status, 401);
  const scriptRes = await f.request('/sunday.js');
  assert.equal(scriptRes.status, 200);
  assert.match(scriptRes.headers.get('Content-Type'), /text\/javascript/);

  // /api/sunday requires sign-in and same-origin page headers.
  assert.equal((await f.request('/api/sunday', { member: null })).status, 401);
  assert.equal((await f.request('/api/sunday', { headers: { 'X-Catalog-Page': '' } })).status, 403);
  assert.equal((await f.request('/api/sunday', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.request('/api/sunday', { headers: { Origin: 'https://evil.example' } })).status, 403);

  // Invalid week query strings are rejected with 400.
  for (const week of ['not-a-date', '2026-02-30', '13/40/26', '2019-01-01']) {
    assert.equal((await f.sunday('42', { week })).status, 400, week);
  }
});

test('sunday API handles missing DB, demo directories, and unlisted viewers cleanly', async (t) => {
  // Missing DB returns an empty issue with status 200.
  const noDb = await fixture(t, { withDb: false });
  const emptyRes = await noDb.sunday('42');
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.body.issue.totalIssues, 0);
  assert.equal(emptyRes.body.issue.totalIssues, 0);
  assert.equal(emptyRes.body.issue.prevWeek, null);
  assert.equal(emptyRes.body.issue.nextWeek, null);
  assert.deepEqual(emptyRes.body.stats, {
    launchCount: 0,
    launchUpdateCount: 0,
    progressUpdateCount: 0,
    totalUpdates: 0,
    builderCount: 0,
    upvoteCount: 0,
    commentCount: 0,
  });
  assert.deepEqual([emptyRes.body.launches, emptyRes.body.launchUpdates, emptyRes.body.progressUpdates, emptyRes.body.builders, emptyRes.body.issues], [[], [], [], [], []]);
  assert.equal(emptyRes.body.onlyYou, false);
  assert.equal(emptyRes.body.mine, null);

  // Demo directory gives mine: null even when viewer matches an entry.
  const demo = await fixture(t, { demo: true });
  const demoRes = await demo.sunday('42');
  assert.equal(demoRes.status, 200);
  assert.equal(demoRes.body.mine, null);

  // Unlisted signed-in member ('99') gets mine: null; listed member ('42') gets their profileUrl.
  const normal = await fixture(t);
  assert.equal((await normal.sunday('99')).body.mine, null);
  assert.deepEqual((await normal.sunday('42')).body.mine, {
    profileUrl: '/profile#' + await profileKey('42'),
  });
});

// ---------- 3. Issue compilation, ordering & navigation ----------

test('sunday API compiles issues, ranks launches, auto-links updates, counts stats, deduplicates builders, and never leaks member IDs', async (t) => {
  const f = await fixture(t);
  const seeded = seedTwoWeeks(f.sqlite);

  const res = await f.sunday('44');
  assert.equal(res.status, 200);
  const data = res.body;

  // Defaults to the latest non-empty issue (#2 of 2).
  assert.deepEqual(data.issue, {
    week: '2026-12-06',
    startDay: '2026-11-30',
    endDay: '2026-12-06',
    label: 'Nov 30 – Dec 6, 2026', weekLabel: 'Nov 30 – Dec 6, 2026',
    sundayLabel: 'Dec 6, 2026',

    totalIssues: 2,
    prevWeek: '2026-11-22',
    nextWeek: null,
  });

  // Exact stats (deleted progress update excluded).
  assert.deepEqual(data.stats, {
    launchCount: 3,
    launchUpdateCount: 2,
    progressUpdateCount: 2,
    totalUpdates: 4,
    builderCount: 3,
    upvoteCount: 4,
    commentCount: 5,
  });

  // Launches ranked by votes DESC, id DESC (l3: 2 votes, l4: 1 vote id 4, l2: 1 vote id 2).
  assert.deepEqual(
    data.launches.map((l) => [l.id, l.title, l.votes, l.commentCount, l.author, l.authorDiscord, Boolean(l.you)]),
    [
      [seeded.l3, 'Beta Canvas', 2, 2, 'Two', 'two', true],
      [seeded.l4, 'Gamma CLI', 1, 0, 'Three', 'three', false],
      [seeded.l2, 'Alpha Synth', 1, 1, 'One', 'one', false],
    ]
  );
  // Subjects are capped at 4; profileUrl is set only for members with a saved SQS page ('42').
  assert.deepEqual(data.launches[0].subjects, ['Web', 'Design', 'Music', 'Art']);
  assert.equal('profileUrl' in data.launches[0], false);
  assert.equal(data.launches[2].profileUrl, '/profile#' + await profileKey('42'));

  // Launch updates ordered newest first (id DESC) with auto-linked URLs and parent launch title.
  assert.deepEqual(
    data.launchUpdates.map((u) => [u.id, u.launchId, u.launchTitle, u.body, u.commentCount, Boolean(u.you)]),
    [
      [seeded.lu2, seeded.l3, 'Beta Canvas', 'Export to SVG works now', 0, true],
      [seeded.lu1, seeded.l1, 'Week 1 Bot', 'Shipped v2 legs https://one.example/v2', 1, false],
    ]
  );
  assert.equal('links' in data.launchUpdates[0], false);
  assert.deepEqual(data.launchUpdates[1].links, [
    { start: 16, end: 38, href: 'https://one.example/v2' },
  ]);

  // Progress updates exclude deleted = 1 and auto-link URLs.
  assert.deepEqual(
    data.progressUpdates.map((u) => [u.id, u.body, u.commentCount]),
    [
      [seeded.pu4, 'Benchmarked parser at 2ms', 0],
      [seeded.pu2, 'Finished PCB layout https://one.example/pcb', 1],
    ]
  );
  assert.equal(data.progressUpdates.some((u) => u.id === seeded.puDeleted), false);
  assert.equal('links' in data.progressUpdates[0], false);
  assert.deepEqual(data.progressUpdates[1].links, [
    { start: 20, end: 43, href: 'https://one.example/pcb' },
  ]);

  // Deduplicated builder roster sorted by total activity DESC, launchCount DESC, author ASC.
  assert.deepEqual(
    data.builders.map((b) => [b.author, b.authorDiscord, b.launchCount, b.updateCount, Boolean(b.you), Boolean(b.profileUrl)]),
    [
      ['One', 'one', 1, 2, false, true],
      ['Three', 'three', 1, 1, false, false],
      ['Two', 'two', 1, 1, true, false],
    ]
  );

  // Archive index lists active issues newest first (gap week with only deleted update is absent).
  assert.deepEqual(data.issues, [
    { week: '2026-12-06', label: 'Nov 30 – Dec 6, 2026', weekLabel: 'Nov 30 – Dec 6, 2026', sundayLabel: 'Dec 6, 2026', launchCount: 3, updateCount: 4, builderCount: 3 },
    { week: '2026-11-22', label: 'Nov 16 – 22, 2026', weekLabel: 'Nov 16 – 22, 2026', sundayLabel: 'Nov 22, 2026', launchCount: 1, updateCount: 1, builderCount: 2 },
  ]);

  // Never leaks memberId or raw Discord member IDs anywhere in the payload.
  for (const item of [...data.launches, ...data.launchUpdates, ...data.progressUpdates, ...data.builders]) {
    assert.equal('memberId' in item, false);
  }
  assert.doesNotMatch(JSON.stringify(data), /"42"|"44"|"46"|member_?id/i);
});

test('sunday API snaps any day in a week to its Sunday issue and links empty weeks to nearest active issues', async (t) => {
  const f = await fixture(t);
  const seeded = seedTwoWeeks(f.sqlite);

  // Requesting Wednesday 2026-11-18 (or M/D/YY 11/18/26) snaps to Week 1 (2026-11-22).
  for (const queryWeek of ['2026-11-18', '11/18/26']) {
    const res = await f.sunday('42', { week: queryWeek });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.issue, {
      week: '2026-11-22',
      startDay: '2026-11-16',
      endDay: '2026-11-22',
      label: 'Nov 16 – 22, 2026', weekLabel: 'Nov 16 – 22, 2026',
      sundayLabel: 'Nov 22, 2026',

      totalIssues: 2,
      prevWeek: null,
      nextWeek: '2026-12-06',
    });
    assert.deepEqual(res.body.stats, {
      launchCount: 1,
      launchUpdateCount: 0,
      progressUpdateCount: 1,
      totalUpdates: 1,
      builderCount: 2,
      upvoteCount: 1,
      commentCount: 2,
    });
    // Launch carries its linked projectId and project title.
    assert.equal(res.body.launches[0].id, seeded.l1);
    assert.equal(res.body.launches[0].projectId, seeded.projectId);
    assert.equal(res.body.launches[0].project, 'Walker');
    assert.equal(res.body.launches[0].you, true);
    assert.deepEqual(res.body.progressUpdates[0].links, [
      { start: 19, end: 46, href: 'https://two.example/landing' },
    ]);
  }

  // Empty week between active issues (Wed 2026-11-25 -> Sun 2026-11-29) links both ways.
  const gap = await f.sunday('42', { week: '2026-11-25' });
  assert.equal(gap.status, 200);
  assert.deepEqual(gap.body.issue, {
    week: '2026-11-29',
    startDay: '2026-11-23',
    endDay: '2026-11-29',
    label: 'Nov 23 – 29, 2026', weekLabel: 'Nov 23 – 29, 2026',
    sundayLabel: 'Nov 29, 2026',

    totalIssues: 2,
    prevWeek: '2026-11-22',
    nextWeek: '2026-12-06',
  });
  assert.deepEqual([gap.body.launches, gap.body.launchUpdates, gap.body.progressUpdates, gap.body.builders], [[], [], [], []]);
  assert.equal(gap.body.issues.length, 2);

  // Empty week before all active issues points nextWeek to #1.
  const before = await f.sunday('42', { week: '2026-11-08' });
  assert.equal(before.status, 200);
  assert.equal(before.body.issue.prevWeek, null);
  assert.equal(before.body.issue.nextWeek, '2026-11-22');

  // Empty week after all active issues points prevWeek to #2.
  const after = await f.sunday('42', { week: '2026-12-13' });
  assert.equal(after.status, 200);
  assert.equal(after.body.issue.prevWeek, '2026-12-06');
  assert.equal(after.body.issue.nextWeek, null);
});

// ---------- 4. Privacy & omissions ----------

test('a page set to Only you hides its launches and updates from other members in the Sunday Ship Log', async (t) => {
  const f = await fixture(t);
  seedTwoWeeks(f.sqlite);

  // Initially public: member 44 sees member 42's items; author 42 has onlyYou: false.
  assert.equal((await f.sunday('42')).body.onlyYou, false);
  assert.equal((await f.sunday('44')).body.builders.some((b) => b.author === 'One'), true);

  // Member 42 switches page visibility to 'private' ("Only you").
  const switched = await f.page({ readme: '# One', visibility: 'private', revision: 1 }, '42');
  assert.equal(switched.status, 200);

  // Other members ('44' and unlisted '99') no longer see any of member 42's items.
  for (const viewer of ['44', '99']) {
    const view = (await f.sunday(viewer)).body;
    assert.equal(view.onlyYou, false);
    assert.deepEqual(view.launches.map((l) => l.author), ['Two', 'Three']);
    assert.deepEqual(view.launchUpdates.map((u) => u.author), ['Two']);
    assert.deepEqual(view.progressUpdates.map((u) => u.author), ['Three']);
    assert.deepEqual(view.builders.map((b) => b.author), ['Three', 'Two']);
    assert.deepEqual(view.stats, {
      launchCount: 2,
      launchUpdateCount: 1,
      progressUpdateCount: 1,
      totalUpdates: 2,
      builderCount: 2,
      upvoteCount: 3,
      commentCount: 2,
    });
    // Week 1 also drops member 42's launch, leaving only member 44's progress update.
    const w1 = (await f.sunday(viewer, { week: '2026-11-22' })).body;
    assert.deepEqual(w1.launches, []);
    assert.deepEqual(w1.progressUpdates.map((u) => u.author), ['Two']);
  }

  // The author ('42') still sees all of their own items and is told onlyYou: true.
  const authorView = (await f.sunday('42')).body;
  assert.equal(authorView.onlyYou, true);
  assert.equal(authorView.launches.some((l) => l.author === 'One' && l.you), true);
  assert.equal(authorView.launchUpdates.some((u) => u.author === 'One' && u.you), true);
  assert.equal(authorView.progressUpdates.some((u) => u.author === 'One' && u.you), true);
  assert.equal(authorView.builders.some((b) => b.author === 'One' && b.you), true);
  assert.equal(authorView.stats.launchCount, 3);
  assert.equal(authorView.stats.totalUpdates, 4);

  // Switching back to 'sqs' restores visibility for everyone.
  assert.equal((await f.page({ readme: '# One', visibility: 'sqs', revision: 2 }, '42')).status, 200);
  assert.equal((await f.sunday('42')).body.onlyYou, false);
  assert.equal((await f.sunday('44')).body.stats.launchCount, 3);
  assert.equal((await f.sunday('44')).body.builders.some((b) => b.author === 'One'), true);
});

test('catalog_omissions and directory removals hide a member from the Sunday Ship Log completely', async (t) => {
  const f = await fixture(t);
  seedTwoWeeks(f.sqlite);

  // Adding member 42 to catalog_omissions hides all of 42's launches, launch updates, and progress updates.
  f.sqlite.prepare("INSERT INTO catalog_omissions (member_id) VALUES ('42')").run();
  for (const viewer of ['44', '42']) {
    const view = (await f.sunday(viewer)).body;
    assert.equal(view.launches.some((l) => l.author === 'One'), false);
    assert.equal(view.launchUpdates.some((u) => u.author === 'One'), false);
    assert.equal(view.progressUpdates.some((u) => u.author === 'One'), false);
    assert.equal(view.builders.some((b) => b.author === 'One'), false);
  }
  const w1AfterOmit = (await f.sunday('44', { week: '2026-11-22' })).body;
  assert.deepEqual(w1AfterOmit.launches, []);
  assert.deepEqual(w1AfterOmit.progressUpdates.map((u) => u.author), ['Two']);

  // Clear omission so 42 returns, then remove 44 from doc.students.
  f.sqlite.prepare('DELETE FROM catalog_omissions').run();
  assert.equal((await f.sunday('46')).body.builders.some((b) => b.author === 'One'), true);

  f.doc.students = f.doc.students.filter((s) => s.id !== '44');
  const afterRemoval = (await f.sunday('42')).body;
  assert.equal(afterRemoval.launches.some((l) => l.author === 'Two'), false);
  assert.equal(afterRemoval.launchUpdates.some((u) => u.author === 'Two'), false);
  assert.equal(afterRemoval.progressUpdates.some((u) => u.author === 'Two'), false);
  assert.equal(afterRemoval.builders.some((b) => b.author === 'Two'), false);
  assert.deepEqual(afterRemoval.launches.map((l) => l.title), ['Gamma CLI', 'Alpha Synth']);

  // Week 1 now has only 42's launch (44's progress update is gone).
  const w1AfterRemoval = (await f.sunday('42', { week: '2026-11-22' })).body;
  assert.deepEqual(w1AfterRemoval.launches.map((l) => l.title), ['Week 1 Bot']);
  assert.deepEqual(w1AfterRemoval.progressUpdates, []);
  assert.deepEqual(w1AfterRemoval.builders.map((b) => b.author), ['One']);
});

test('the Times links project asks, progress discussions, and live launch upvotes', async t => {
  const f = await fixture(t);
  const { projectId } = seedTwoWeeks(f.sqlite);
  f.sqlite.prepare(`INSERT INTO member_asks(member_id,request_id,day,created,expires,kind,title,body,project_id)
    VALUES ('42','q','11/17/26',0,?,'feedback','Review the design','Details',?)`).run(Date.now() + 86400000, projectId);
  const issue = await f.request('/api/times', { member: '46', query: { week: '2026-11-22' } });
  assert.equal(issue.status, 200);
  assert.equal(issue.body.canVote, true);
  assert.equal(issue.body.launches[0].voted, false);
  const beforeVotes = issue.body.launches[0].votes;
  assert.deepEqual(issue.body.launches[0].openAsk, { id: 1, title: 'Review the design', kind: 'feedback' });
  assert.equal(issue.body.progressUpdates[0].commentCount, 1);
  assert.match(issue.body.progressUpdates[0].profileUrl, /^\/profile#/);

  // Upvoting through the Launches vote endpoint updates both /api/times and /api/launches.
  const launchId = issue.body.launches[0].id;
  const voted = await f.request('/api/me/launches/' + launchId + '/vote', { member: '46', method: 'POST', body: { up: true } });
  assert.equal(voted.status, 200);
  const after = await f.request('/api/times', { member: '46', query: { week: '2026-11-22' } });
  assert.equal(after.body.launches[0].voted, true);
  assert.equal(after.body.launches[0].votes, beforeVotes + 1);
  const unvoted = await f.request('/api/me/launches/' + launchId + '/vote', { member: '46', method: 'POST', body: { up: false } });
  assert.equal(unvoted.status, 200);
  const reverted = await f.request('/api/times', { member: '46', query: { week: '2026-11-22' } });
  assert.equal(reverted.body.launches[0].voted, false);
  assert.equal(reverted.body.launches[0].votes, beforeVotes);
});
