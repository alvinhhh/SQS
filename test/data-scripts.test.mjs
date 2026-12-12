import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { ensureCatalog } from '../catalog-storage.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../test-support/wrangler.mjs';

const DATA = fileURLToPath(new URL('../scripts/data.mjs', import.meta.url));
const MESH = fileURLToPath(new URL('../scripts/mesh.mjs', import.meta.url));
const FORGET = fileURLToPath(new URL('../scripts/forget.mjs', import.meta.url));
const TAGS = fileURLToPath(new URL('../scripts/subject-review.mjs', import.meta.url));
const DIRECTORY = { updated: '2026-11-28', source: {}, optOut: [], students: [{ id: '1', name: 'One', intro: 'Hello', subjects: ['Art', 'Music', 'Film'] }] };

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'sqs-data-'));
  mkdirSync(join(root, 'private'));
  const run = (script, args, extra) => runCommand(root, script, args, extra);
  return { root, run, state: (value) => writeFileSync(join(root, 'kv-state.json'), JSON.stringify(value)), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('tag review withholds saved messages on unreadable removals and respects an intervening change', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'db.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  await ensureCatalog(d1Adapter(db));
  db.exec(`DROP TABLE additions;
    CREATE TABLE additions (member_id TEXT PRIMARY KEY, hide TEXT);
    INSERT INTO additions VALUES ('1', NULL);
    INSERT INTO catalog_messages VALUES ('101', '1', 'first', 'First', 'Hidden words', '2026-10-01', NULL),
      ('102', '2', 'second', 'Second', 'Visible words', '2026-10-02', NULL)`);
  writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify(DIRECTORY));
  const review = (args = [], options = {}) => box.run(TAGS, args, { REAL_SQLITE: file, ...options });
  const listed = await review();
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Visible words/);
  assert.doesNotMatch(listed.stdout, /Hidden words/);
  const changed = await review(['102', 'Music'], { d1Reply(sql, reply) {
    if (sql.includes('FROM catalog_messages AS m')) db.exec("INSERT INTO additions VALUES ('2', NULL)");
    return reply;
  } });
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /no longer available/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM catalog_messages WHERE tag_review IS NOT NULL').get().n, 0);
  db.exec("UPDATE additions SET member_id = '1 ' WHERE member_id = '1'");
  const padded = await review();
  assert.equal(padded.status, 1);
  assert.equal(padded.stdout, '');
});

test('a first local push initializes removal choices, but a lost table blocks later pushes', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'db.sqlite');
  const path = join(box.root, 'private/directory.json');
  writeFileSync(path, JSON.stringify(DIRECTORY));
  const push = () => box.run(DATA, ['push', '--local'], { REAL_SQLITE: file });
  const first = await push();
  assert.equal(first.status, 0, first.stderr);
  const db = new DatabaseSync(file);
  try { db.exec('DROP TABLE additions'); } finally { db.close(); }
  writeFileSync(path, JSON.stringify({ ...DIRECTORY, updated: 'changed' }));
  const next = await push();
  assert.equal(next.status, 1);
  assert.match(next.stderr, /Could not read what members have removed/);
  const stored = JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8'));
  assert.deepEqual(JSON.parse(stored.directory), DIRECTORY);
});

test('a push aborts instead of replacing corrupt stored JSON', async () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify(DIRECTORY));
    box.state({ directory: '{broken' });
    const result = await box.run(DATA, ['push']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not readable as JSON.*Nothing was changed/s);
    assert.equal(JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8')).directory, '{broken');
    assert.equal(existsSync(join(box.root, 'private/.maintenance.lock')), false);
  } finally { box.cleanup(); }
});

test('a busy store blocks publication, and omitted members stay out of stale snapshots and backups', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const path = join(box.root, 'private/directory.json');
  const old = JSON.stringify(DIRECTORY);
  writeFileSync(path, old);
  box.state({ directory: old });
  const busy = await box.run(DATA, ['push'], { BUSY: '1' });
  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, /holds the D1 lock/);
  assert.equal(readFileSync(path, 'utf8'), old);
  const saved = await box.run(DATA, ['push'], { OMITTED: '["1"]' });
  assert.equal(saved.status, 0, saved.stderr);
  const stores = JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8'));
  assert.ok(Object.keys(stores).some(key => key.startsWith('backup:')));
  for (const snapshot of [...Object.values(stores), readFileSync(path, 'utf8')]) {
    assert.deepEqual(JSON.parse(snapshot).students, []);
    assert.deepEqual(JSON.parse(snapshot).optOut, ['1']);
  }
});

test('a push accepts fewer tags and refuses more than four', async () => {
  const box = sandbox();
  try {
    const students = [{ ...DIRECTORY.students[0], subjects: ['Art', 'Music'] },
      { id: '2', name: 'Two', intro: 'Hi', subjects: ['Art', 'Music', 'Film', 'Writing', 'History'] }];
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify({ ...DIRECTORY, students }));
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const result = await box.run(DATA, ['push']);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /One\):/);
    assert.match(result.stderr, /Two\): give up to 4 subject tags \(has 5\)/);
    assert.equal(JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8')).directory, JSON.stringify(DIRECTORY));
  } finally { box.cleanup(); }
});

test('a failed backup upload removes its temporary private copy', async () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify({ ...DIRECTORY, updated: 'new' }));
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const result = await box.run(DATA, ['push'], { FAIL_BACKUP: '1' });
    assert.notEqual(result.status, 0);
    assert.deepEqual(readdirSync(join(box.root, 'private')), ['directory.json']);
    assert.equal(existsSync(join(box.root, 'private/.maintenance.lock')), false);
  } finally { box.cleanup(); }
});

test('an incomplete erasure exits unsuccessfully and clears local Wrangler snapshots', async () => {
  const box = sandbox();
  try {
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const snapshot = join(box.root, '.wrangler/state/v3/kv/blobs/copy');
    mkdirSync(join(snapshot, '..'), { recursive: true });
    writeFileSync(snapshot, JSON.stringify(DIRECTORY));
    const result = await box.run(FORGET, ['1'], { FAIL_D1: '1' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Deletion incomplete for 1 \(remote\)/);
    assert.doesNotMatch(result.stdout, /^Forgot 1/m);
    assert.match(result.stderr, /Deletion was not completed.*D1/s);
    assert.equal(existsSync(join(box.root, '.wrangler/state')), false);
    assert.equal(existsSync(join(box.root, 'private/.maintenance.lock')), false);
  } finally { box.cleanup(); }
});

test('pull, push and the removals command delete what a member removed, from every stored copy', async () => {
  const box = sandbox();
  try {
    const person = { id: '42', name: 'Maya', age: 17, location: 'Toronto', subjects: ['Art', 'Music', 'Film'], intro: "I'm Maya, 17, from Toronto.",
      cuts: { age: [[', 17', '']], location: [[', from Toronto', '']] } };
    const withHer = JSON.stringify({ ...DIRECTORY, students: [...DIRECTORY.students, person] });
    const REMOVALS = JSON.stringify([{ results: [{ member_id: '42', hide: '["age"]' }], success: true }]);
    const kv = () => JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8'));
    const local = () => readFileSync(join(box.root, 'private/directory.json'), 'utf8');

    // A pull never brings the removed words onto this computer.
    box.state({ directory: withHer });
    assert.equal((await box.run(DATA, ['pull'], { REMOVALS })).status, 0);
    assert.doesNotMatch(local(), /17/);
    assert.match(local(), /I'm Maya, from Toronto\./);

    // A push from a copy that still has them deletes them first, and from the backup it makes too.
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify({ ...JSON.parse(withHer), updated: '2026-11-29' }));
    const pushed = await box.run(DATA, ['push'], { REMOVALS });
    assert.equal(pushed.status, 0, pushed.stderr);
    const after = kv();
    // Only what is stored: a backup key carries the time, which can contain "17".
    assert.doesNotMatch(JSON.stringify(Object.values(after)), /17/);
    assert.equal(Object.keys(after).filter((key) => key.startsWith('backup:')).length, 1);
    assert.doesNotMatch(local(), /17/);
    const stored = JSON.parse(after.directory).students.find((student) => student.id === '42');
    assert.deepEqual([stored.age, stored.location, stored.cuts, stored.texts], [null, 'Toronto', undefined, { location: "I'm Maya." }]);

    // The command on its own cleans what is stored and every backup, old ones included.
    box.state({ directory: withHer, 'backup:2026-01-01T00:00:00Z': withHer, 'backup:2026-02-01T00:00:00Z': JSON.stringify(DIRECTORY) });
    writeFileSync(join(box.root, 'private/directory.json'), withHer);
    const cleaned = await box.run(DATA, ['removals'], { REMOVALS });
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.match(cleaned.stdout, /1 member has removed something\. Rewrote 1 entry in the stored directory, 1 backup, and 1 entry/);
    assert.doesNotMatch(JSON.stringify(Object.values(kv())), /17/);
    assert.doesNotMatch(local(), /17/);
    assert.equal(existsSync(join(box.root, 'private/.removals.json')), false);

    // If the record of removals cannot be read, nothing is pulled or pushed.
    writeFileSync(join(box.root, 'private/directory.json'), withHer);
    const blind = await box.run(DATA, ['push'], { FAIL_D1: '1' });
    assert.notEqual(blind.status, 0);
    assert.match(blind.stderr, /Could not read what members have removed/);
  } finally { box.cleanup(); }
});


test('full erasure deletes and verifies project metadata and both update types', async t => {
  const box = sandbox();
  try {
    const doc = { ...DIRECTORY, students: [...DIRECTORY.students, { id: '2', matches: ['1'], matchReasons: { '1': 'Same narrow focus' } }],
      messageMatches: { '3': ['1'] }, messageMatchReasons: { '1': {}, '3': { '1': 'Shared pastime' } } };
    box.state({ directory: JSON.stringify(doc) });
    const result = await box.run(FORGET, ['1'], { SQL_LOG: '1' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    t.diagnostic(`Erasure without backups: 129 → ${result.calls} Wrangler calls`);
    assert.ok(result.calls <= 30);
    const clean = JSON.parse(JSON.parse(readFileSync(join(box.root, 'kv-state.json'))).directory);
    assert.deepEqual(clean.students[0].matchReasons, {});
    assert.deepEqual(clean.messageMatchReasons, { '3': {} });
    const queries = readFileSync(join(box.root, 'd1-sql.log'), 'utf8');
    assert.match(queries, /INSERT OR IGNORE INTO catalog_omissions/);
    assert.match(queries, /DELETE FROM member_projects WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM member_projects/);
    assert.match(queries, /DELETE FROM profile_updates WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM comments WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM comments/);
    assert.match(queries, /DELETE FROM member_launches WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM member_subjects WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM member_subjects/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM member_launches/);
    assert.match(queries, /DELETE FROM launch_votes WHERE launch_id IN \(SELECT id FROM member_launches WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM launch_votes WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM launch_updates WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM intro_requests WHERE requester_id = '1' OR connector_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM intro_requests WHERE requester_id = '1' OR connector_id = '1'/);
    assert.match(queries, /DELETE FROM network_contacts WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM network_contacts/);
    assert.match(queries, /DELETE FROM network_wishlist WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM network_wishlist/);
    assert.match(result.stdout, /projects, comments, launches with their updates and upvotes, the page and its README, chosen tags, warm-intro network records.*removed from D1/);
    assert.match(queries, /DELETE FROM ask_comments WHERE ask_id IN \(SELECT id FROM member_asks WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM ask_comments WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM ask_comments/);
    assert.match(queries, /DELETE FROM member_asks WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM member_asks/);
    assert.match(result.stdout, /projects, comments, launches with their updates and upvotes, the page and its README, chosen tags, warm-intro network records, asks & offers.*removed from D1/);
    assert.match(queries, /DELETE FROM member_status WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM member_status/);
    assert.match(queries, /DELETE FROM member_trips WHERE member_id = '1'/);
    assert.match(queries, /SELECT COUNT\(\*\) AS remaining FROM member_trips/);
    assert.match(queries, /DELETE FROM member_avatars WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM reports WHERE reporter_id = '1'/);
    assert.match(queries, /DELETE FROM follows WHERE follower_id = '1' OR followee_id = '1'/);
    assert.match(queries, /DELETE FROM bookmarks WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM vouches WHERE voucher_id = '1' OR vouchee_id = '1'/);
    assert.match(queries, /DELETE FROM launch_coauthors WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM launch_coauthors WHERE launch_id IN \(SELECT id FROM member_launches WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM bookmarks WHERE kind = 'launch' AND target_id IN/);
    assert.match(queries, /DELETE FROM moderation_hides WHERE kind = 'launch' AND target_id IN \(SELECT CAST\(id AS TEXT\) FROM member_launches WHERE member_id = '1'\)/);
    assert.match(result.stdout, /projects, comments, launches with their updates and upvotes, the page and its README, chosen tags, warm-intro network records, asks & offers, live status and trips.*removed from D1/);
    // Starter, guests and the guest board.
    for (const table of ['starter_hidden', 'changelog_seen', 'guest_sharing', 'guest_cosigns', 'guest_reachouts', 'opening_interest']) {
      assert.match(queries, new RegExp(`DELETE FROM ${table} WHERE member_id = '1'`));
      assert.match(queries, new RegExp(`SELECT COUNT\\(\\*\\) AS remaining FROM ${table} WHERE member_id = '1'`));
    }
    assert.match(queries, /UPDATE guests SET nominated_by = NULL WHERE nominated_by = '1'/);
    assert.match(queries, /UPDATE guests SET approved_by = NULL WHERE approved_by = '1'/);
    assert.doesNotMatch(queries, /approved_by = ''|nominated_by = ''/);
    assert.match(queries, /DELETE FROM guests WHERE id IN \(SELECT id FROM guests WHERE NOT EXISTS/);
    assert.match(queries, /DELETE FROM reports WHERE kind = 'guest-reachout' AND target_id IN \(SELECT CAST\(id AS TEXT\) FROM guest_reachouts WHERE member_id = '1'\)/);
    assert.match(result.stdout, /hidden starter checklist, dismissed changelog record, what they show guests, their guest cosigns/);
    // Cloudflare D1 allows at most 5 SELECT terms in a compound query.
    for (const line of queries.split('\n').filter((sql) => sql.includes('UNION ALL'))) {
      assert.ok(line.split('UNION ALL').length - 1 <= 4, line);
    }
  } finally { box.cleanup(); }
});

test('erasure covers the starter checklist, guests and the guest board, and never leaves an approval standing', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  box.state({ directory: JSON.stringify(DIRECTORY) });
  const file = join(box.root, 'test.sqlite');
  const sql = new DatabaseSync(file);
  t.after(() => sql.close());
  await ensureCatalog(d1Adapter(sql));
  sql.exec(`
    INSERT INTO starter_hidden VALUES ('1', 1), ('2', 1);
    INSERT INTO changelog_seen VALUES ('1', '2026-12-06'), ('2', '2026-12-06');
    INSERT INTO guest_sharing VALUES ('1', '["page","reach"]', 1, 1), ('2', '["page"]', 0, 1);
    -- Guest 1: nominated and approved by the departing member, cosigned by them and by 2. It stays, without their name.
    INSERT INTO guests (id, nominated_by, request_id, name, kind, looking, created, approved_by, token_hash, token_created, token_version)
      VALUES (1, '1', 'a', 'Kept Guest', 'investor', 'x', 1, '1', 'hash', 1, 3);
    -- Guest 2: cosigned only by the departing member. It goes, with everything it wrote.
    INSERT INTO guests (id, nominated_by, request_id, name, kind, looking, created) VALUES (2, '1', 'b', 'Gone Guest', 'mentor', 'x', 1);
    INSERT INTO guest_cosigns VALUES (1, '1', 1), (1, '2', 1), (2, '1', 1);
    INSERT INTO guest_reachouts (id, guest_id, member_id, request_id, body, created) VALUES (1, 1, '1', 'r1', 'to one', 1), (2, 1, '2', 'r2', 'to two', 1), (3, 2, '3', 'r3', 'from gone', 1);
    INSERT INTO guest_openings (id, guest_id, request_id, kind, title, body, created) VALUES (1, 1, 'o1', 'role', 'kept', 'x', 1), (2, 2, 'o2', 'role', 'gone', 'x', 1);
    INSERT INTO opening_interest VALUES (1, '1', 'mine', 1), (1, '2', 'theirs', 1), (2, '3', 'on gone', 1);
    INSERT INTO reports (kind, target_id, reporter_id, reason, created) VALUES ('guest-reachout', '1', '3', 'spam', 1), ('guest-opening', '2', '3', 'spam', 1), ('guest-opening', '1', '3', 'spam', 1);
    INSERT INTO moderation_hides (kind, target_id, hidden_by, created) VALUES ('guest-opening', '2', '3', 1);
  `);
  const result = await box.run(FORGET, ['1'], { REAL_SQLITE: file });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const all = (query) => sql.prepare(query).all().map((row) => ({ ...row }));
  assert.deepEqual(all('SELECT member_id FROM starter_hidden'), [{ member_id: '2' }]);
  assert.deepEqual(all('SELECT member_id FROM changelog_seen'), [{ member_id: '2' }]);
  assert.deepEqual(all('SELECT member_id FROM guest_sharing'), [{ member_id: '2' }]);
  const kept = all('SELECT id, nominated_by, approved_by, token_hash, token_version FROM guests');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, 1);
  // NULL, never '': an erased approval must not count as one.
  assert.equal(kept[0].nominated_by, null);
  assert.equal(kept[0].approved_by, null);
  assert.equal(all("SELECT COUNT(*) AS n FROM guests WHERE approved_by IS NOT NULL")[0].n, 0);
  // Every session the guest held is ended.
  assert.equal(kept[0].token_hash, null);
  assert.ok(kept[0].token_version > 3);
  assert.deepEqual(all('SELECT guest_id, member_id FROM guest_cosigns'), [{ guest_id: 1, member_id: '2' }]);
  assert.deepEqual(all('SELECT id FROM guest_reachouts ORDER BY id'), [{ id: 2 }]);
  assert.deepEqual(all('SELECT id FROM guest_openings'), [{ id: 1 }]);
  assert.deepEqual(all('SELECT opening_id, member_id FROM opening_interest'), [{ opening_id: 1, member_id: '2' }]);
  assert.deepEqual(all('SELECT kind, target_id FROM reports'), [{ kind: 'guest-opening', target_id: '1' }]);
  assert.equal(all('SELECT COUNT(*) AS n FROM moderation_hides')[0].n, 0);
});

test('erasure removes moderation records for every discussion under the departing member’s posts', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  box.state({ directory: JSON.stringify(DIRECTORY) });
  const file = join(box.root, 'test.sqlite');
  const sql = new DatabaseSync(file);
  t.after(() => sql.close());
  await ensureCatalog(d1Adapter(sql));
  sql.exec(`
    INSERT INTO member_launches(member_id,request_id,day,title) VALUES ('1','a','2026-12-01','launch');
    INSERT INTO launch_updates(launch_id,member_id,request_id,day,body) VALUES(1,'1','a','2026-12-01','update');
    INSERT INTO profile_updates(member_id,request_id,day,body) VALUES('1','a','2026-12-01','progress');
    INSERT INTO member_asks(member_id,request_id,day,created,expires,kind,title,body) VALUES('1','a','2026-12-01',1,2,'other','ask','help');
    INSERT INTO comments(member_id,request_id,username,body,created,launch_id,launch_update_id,profile_update_id)
      VALUES ('2','a','two','comment',1,1,NULL,NULL),('2','b','two','comment',1,1,1,NULL),('2','c','two','comment',1,NULL,NULL,1);
    INSERT INTO ask_comments(member_id,request_id,username,body,created,ask_id) VALUES('2','a','two','reply',1,1);
  `);
  for (const [kind, id] of [['comment', '1'], ['comment', '2'], ['comment', '3'], ['ask-comment', '1']]) {
    sql.prepare("INSERT INTO reports(kind,target_id,reporter_id,reason,created) VALUES(?,?,'3','spam',1)").run(kind,id);
    sql.prepare("INSERT INTO moderation_hides(kind,target_id,hidden_by,created) VALUES(?,?,'3',1)").run(kind,id);
    sql.prepare("INSERT INTO moderation_log(actor_id,action,kind,target_id,created) VALUES('3','hide',?,?,1)").run(kind,id);
  }
  const result = await box.run(FORGET, ['1'], { REAL_SQLITE: file });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  for (const table of ['comments', 'ask_comments', 'reports', 'moderation_hides', 'moderation_log']) {
    assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
});

test('push and check enforce full ranking and tag-review coverage across bulk and saved members', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'test.sqlite');
  const sql = new DatabaseSync(file);
  t.after(() => sql.close());
  await ensureCatalog(d1Adapter(sql));
  sql.exec(`INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted, tag_review)
    VALUES ('100', '3', 'three', 'Three', 'I build robots.', '2026-12-09', NULL)`);

  const ranked = {
    updated: '2026-12-10',
    source: {},
    optOut: [],
    students: [
      { id: '1', name: 'One', intro: 'Hello', subjects: ['Art', 'Music', 'Film'], matches: ['2', '3'] },
      { id: '2', name: 'Two', intro: 'World', subjects: ['Art', 'Music', 'Film'], matches: ['1', '3'] },
    ],
  };
  const path = join(box.root, 'private/directory.json');
  writeFileSync(path, JSON.stringify(ranked));
  box.state({ directory: JSON.stringify(ranked) });

  const missing = await box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /1 member has no match list/);
  assert.match(missing.stderr, /1 saved introduction still needs subject review/);

  const badCheck = await box.run(DATA, ['check'], { REAL_SQLITE: file });
  assert.notEqual(badCheck.status, 0);
  assert.match(badCheck.stdout, /Coverage: 2\/3 members have 2 valid peers \(1 unranked, 0 short, 0 invalid, 0 stale, 1 unreviewed\)/);

  const duped = { ...ranked, students: [{ ...ranked.students[0], matches: ['2', '2'] }, ranked.students[1]], messageMatches: { '3': ['1', '2'] } };
  writeFileSync(path, JSON.stringify(duped));
  const dupResult = await box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(dupResult.status, 0);
  assert.match(dupResult.stderr, /contains duplicate ids/);

  sql.exec(`UPDATE catalog_messages SET tag_review = '{"messages":["100"],"subjects":["Robotics"]}' WHERE message_id = '100'`);
  const complete = { ...ranked, messageMatches: { '3': ['1', '2'] } };
  writeFileSync(path, JSON.stringify(complete));
  const ok = await box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Coverage: 3\/3 members have 2 valid peers \(0 unranked, 0 short, 0 invalid, 0 stale, 0 unreviewed\)/);

  // Wiping all rankings over a previously ranked directory must fail coverage.
  const wiped = { ...ranked, students: ranked.students.map(({ matches, ...s }) => s) };
  writeFileSync(path, JSON.stringify(wiped));
  const wipeResult = await box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(wipeResult.status, 0);
  assert.match(wipeResult.stderr, /3 members have no match list/);

  // A stale messageMatches owner whose saved message was deleted must fail coverage.
  sql.exec(`DELETE FROM catalog_messages WHERE member_id = '3'`);
  writeFileSync(path, JSON.stringify(complete));
  const staleResult = await box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(staleResult.status, 0);
  assert.match(staleResult.stderr, /1 stale saved-message ranking owner/);

  sql.exec(`INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted, tag_review)
    VALUES ('100', '3', 'three', 'Three', 'I build robots.', '2026-12-09', '{"messages":["100"],"subjects":["Robotics"]}')`);
  const goodCheck = await box.run(DATA, ['check'], { REAL_SQLITE: file });
  assert.equal(goodCheck.status, 0, goodCheck.stderr);
  assert.match(goodCheck.stdout, /Coverage: 3\/3 members have 2 valid peers/);
});

test('publication accepts ranked labels and rejects unrelated peers, owners and raw scores', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'test.sqlite');
  const sql = new DatabaseSync(file);
  t.after(() => sql.close());
  await ensureCatalog(d1Adapter(sql));
  sql.exec(`INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted, tag_review)
    VALUES ('200', '2', 'two', 'Two', 'I play piano.', '2026-12-09', '{"messages":["200"],"subjects":["Music"]}')`);
  box.state({});
  const doc = { ...DIRECTORY, students: [{ ...DIRECTORY.students[0], matches: ['2'], matchReasons: { '2': 'Could help your work' } }],
    messageMatches: { '2': ['1'] }, messageMatchReasons: { '2': { '1': 'Shared pastime' } } };
  function push() {
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify(doc));
    return box.run(DATA, ['push', '--local'], { REAL_SQLITE: file });
  }
  const valid = await push();
  assert.equal(valid.status, 0, valid.stderr);
  doc.students[0].matchReasons['2'] = 1;
  doc.messageMatchReasons['3'] = {};
  doc.messageMatchReasons['2']['4'] = 'Shared pastime';
  const invalid = await push();
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid saved-message reason owner/);
  assert.equal(invalid.stderr.match(/Invalid match reasons/g).length, 2);
});

test('non-array stored hide JSON fails closed in maintenance removals', async () => {
  const { removalsFrom } = await import('../scripts/removals.mjs');
  const map = removalsFrom(JSON.stringify([{ results: [{ member_id: '42', hide: '{}' }], success: true }]));
  assert.deepEqual(map.get('42'), ['age', 'grade', 'location']);
});

test('a lost lock acknowledgement releases only its token and a failed unlock is reported', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'test.sqlite');
  const sql = new DatabaseSync(file);
  t.after(() => sql.close());
  const run = d1Reply => box.run(DATA, ['pull'], { REAL_SQLITE: file, d1Reply });
  const lock = () => sql.prepare('SELECT token FROM catalog_maintenance').get()?.token;
  const local = join(box.root, 'private/.maintenance.lock');
  const lost = await run((query, result) => query.startsWith('INSERT INTO catalog_maintenance') ? '' : result);
  assert.equal(lost.status, 1);
  assert.equal(lock(), undefined);
  assert.equal(existsSync(local), false);

  sql.exec("INSERT INTO catalog_maintenance VALUES (1, 'other', CURRENT_TIMESTAMP)");
  assert.equal((await run()).status, 1);
  assert.equal(lock(), 'other');
  sql.exec('DELETE FROM catalog_maintenance');
  const failed = await run((query, result) => query.startsWith('DELETE FROM catalog_maintenance') ? '[{"success":false}]' : result);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not release/);
  assert.equal(existsSync(local), false);
  assert.equal((await run()).status, 0);
});

test('corrupt snapshots, omissions and removal responses cannot replace a good working copy', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const path = join(box.root, 'private/directory.json');
  writeFileSync(path, 'unchanged');
  const member = DIRECTORY.students[0];
  for (const snapshot of [
    null, { students: {} }, { students: [null] }, { students: [member, member] },
    { ...DIRECTORY, optOut: [' '] }, { ...DIRECTORY, messageMatches: { '2': '1' } },
    { ...DIRECTORY, students: [{ ...member, matches: {} }] },
  ]) {
    box.state({ directory: JSON.stringify(snapshot) });
    const result = await box.run(DATA, ['pull']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not readable as JSON/);
    assert.equal(readFileSync(path, 'utf8'), 'unchanged');
  }
  box.state({ directory: JSON.stringify(DIRECTORY) });
  for (const options of [{ OMITTED: '[null]' }, { REMOVALS: '' }, { REMOVALS: '[{"results":[{"hide":"[]"}]}]' },
    { REMOVALS: '[{"success":false,"results":[]},{"results":[]}]' }, { REMOVALS: '[{"results":[]},{"results":[]}]' }]) {
    const result = await box.run(DATA, ['pull'], options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /omission|what members have removed/);
    assert.equal(readFileSync(path, 'utf8'), 'unchanged');
  }
  assert.deepEqual(readdirSync(join(box.root, 'private')), ['directory.json']);
});

test('malformed removal choices hide all fields but unusable labels stop the copy', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const path = join(box.root, 'private/directory.json');
  const options = { REMOVALS: JSON.stringify([{ results: [{ member_id: '1', hide: null }] }]) };
  const student = { ...DIRECTORY.students[0], age: 23, grade: 'senior', location: 'City', intro: 'Hello, 23, senior, City.',
    cuts: { age: [[', 23', '']], grade: [[', senior', '']], location: [[', City', '']] } };
  const state = () => box.state({ directory: JSON.stringify({ ...DIRECTORY, students: [student] }) });
  state();
  const pull = () => box.run(DATA, ['pull'], options);
  const clean = await pull();
  assert.equal(clean.status, 0, clean.stderr);
  const kept = readFileSync(path, 'utf8');
  assert.equal(JSON.parse(kept).students[0].intro, 'Hello.');
  assert.doesNotMatch(kept, /23|senior|City/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const cuts of [{ ...student.cuts, age: [['missing', '']] }, {}, { age: 5 }]) {
    student.cuts = cuts;
    state();
    const invalid = await pull();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /invalid redaction labels/);
    assert.equal(readFileSync(path, 'utf8'), kept);
  }
});

test('the removals sweep reports damaged backups and local copies and verifies KV rewrites', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const path = join(box.root, 'private/directory.json');
  writeFileSync(path, '{broken');
  const snapshot = JSON.stringify(DIRECTORY);
  box.state({ directory: snapshot, 'backup:a': 'null', 'backup:b': snapshot, 'backup:c': snapshot });
  const result = await box.run(DATA, ['removals'], { OMITTED: '["1"]', DROP_WRITE: 'backup:b' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /private\/directory.json/);
  assert.match(result.stderr, /backup:a[\s\S]*backup:b/);
  assert.deepEqual(readdirSync(join(box.root, 'private')), ['directory.json']);
  assert.equal(readFileSync(path, 'utf8'), '{broken');
  const stored = JSON.parse(readFileSync(join(box.root, 'kv-state.json')));
  assert.equal(stored['backup:a'], 'null');
  assert.equal(stored['backup:b'], snapshot);
  for (const key of ['directory', 'backup:c']) assert.deepEqual(JSON.parse(stored[key]).students, []);
});

test('erasure refuses ambiguous handles and reports every unreadable copy while cleaning the rest by ID', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const dir = join(box.root, 'private');
  const working = join(dir, 'directory.json');
  const scores = join(dir, 'mesh-scores.json');
  const other = join(dir, 'mesh-scores.other.json');
  const snapshot = JSON.stringify({ students: [{ id: '1', discord: 'fictional' }] });
  box.state({ directory: snapshot, 'backup:bad': '{}', 'backup:ok': snapshot });
  writeFileSync(working, 'null');
  writeFileSync(scores, JSON.stringify({ '1|2': {}, '3|1': {}, '11|2': {} }));
  writeFileSync(other, '{broken');
  const refused = await box.run(FORGET, ['@fictional']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /avoid guessing/);
  assert.equal(JSON.parse(readFileSync(join(box.root, 'kv-state.json'))).directory, snapshot);
  const result = await box.run(FORGET, ['1']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Deletion incomplete/);
  assert.doesNotMatch(result.stdout, /^Forgot /m);
  for (const name of ['backup:bad', 'directory.json', 'mesh-scores.other.json']) assert.ok(result.stderr.includes(name));
  assert.equal(readFileSync(other, 'utf8'), '{broken');
  assert.equal(readFileSync(working, 'utf8'), 'null');
  assert.deepEqual(JSON.parse(readFileSync(scores)), { '11|2': {} });
  const stored = JSON.parse(readFileSync(join(box.root, 'kv-state.json')));
  for (const key of ['directory', 'backup:ok']) assert.deepEqual(JSON.parse(stored[key]), { students: [], optOut: ['1'] });
  assert.equal(stored['backup:bad'], '{}');
  assert.deepEqual(readdirSync(dir).sort(), ['directory.json', 'mesh-scores.json', 'mesh-scores.other.json']);
});

test('a broken live ranking blocks handle lookup but cannot delay a verified ID omission', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'db.sqlite');
  const working = join(box.root, 'private/directory.json');
  const good = JSON.stringify({ students: [{ id: '1', discord: 'one' }] });
  const broken = JSON.stringify({ students: [{ id: '1', discord: 'one' }, { id: '2', matches: null }] });
  box.state({ directory: broken, 'backup:prior': good });
  writeFileSync(working, good);
  const run = name => box.run(FORGET, [name], { REAL_SQLITE: file });
  const refused = await run('@one');
  assert.match(refused.stderr, /avoid guessing/);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const omissions = () => db.prepare('SELECT member_id FROM catalog_omissions').all().map(row => row.member_id);
  assert.deepEqual(omissions(), []);
  await ensureCatalog(d1Adapter(db));
  db.exec("INSERT INTO additions VALUES ('1', '[]', '[]', 1, '[]')");
  const result = await run('1');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Deletion incomplete/);
  assert.match(result.stderr, /live directory in KV was unreadable/);
  assert.deepEqual(omissions(), ['1']);
  assert.equal(db.prepare('SELECT count(*) AS total FROM additions').get().total, 0);
  const state = () => JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8'));
  assert.equal(state().directory, broken);
  for (const copy of [state()['backup:prior'], readFileSync(working, 'utf8')]) {
    assert.deepEqual(JSON.parse(copy), { students: [], optOut: ['1'] });
  }
  box.state({ directory: good });
  const retried = await run('1');
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(JSON.parse(state().directory), { students: [], optOut: ['1'] });
  assert.deepEqual(omissions(), ['1']);
});

test('a missing D1 verification row fails erasure even when the other counts are zero', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  box.state({ directory: JSON.stringify(DIRECTORY) });
  const result = await box.run(FORGET, ['1'], { d1Reply(sql, reply) {
    if (!sql.includes('SELECT COUNT(*) AS remaining FROM member_pages')) return reply;
    const parts = JSON.parse(reply);
    parts[0].results.pop();
    return JSON.stringify(parts);
  } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /D1 deletion could not be verified.*member_pages/);
  assert.match(result.stdout, /Deletion incomplete/);
});

test('matching never overwrites corrupt caches and writes successful snapshots privately', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const dir = join(box.root, 'private');
  const path = join(dir, 'directory.json');
  const cache = join(dir, 'mesh-scores.json');
  writeFileSync(path, JSON.stringify(DIRECTORY));
  for (const broken of ['[]', 'null', '{broken', '{"unexpected":{}}']) {
    writeFileSync(cache, broken);
    const result = await box.run(MESH, []);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /score cache was left intact/);
    assert.equal(readFileSync(cache, 'utf8'), broken);
    assert.equal(readFileSync(path, 'utf8'), JSON.stringify(DIRECTORY));
  }
  writeFileSync(cache, '{"1|2":{}}');
  const valid = await box.run(MESH, []);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(readFileSync(cache)), {});
  assert.deepEqual(JSON.parse(readFileSync(path)).students[0].matches, []);
  for (const file of [path, cache]) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ['directory.json', 'mesh-scores.json']);
});

test('manual pulls and coverage use the published matches only for the exact directory', async t => {
  const box = sandbox();
  t.after(box.cleanup);
  const file = join(box.root, 'db.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  await ensureCatalog(d1Adapter(db));
  const { sha256 } = await import('../scripts/compact.mjs');
  const doc = JSON.stringify({ students: [...DIRECTORY.students, { id: '2', name: 'Two', intro: 'Music.', subjects: [] }] });
  box.state({ directory: doc + '\n' });
  for (const [id, peer] of [['1', '2'], ['2', '1']]) {
    db.prepare('INSERT INTO member_matches VALUES (?, ?, ?)').run(id, sha256(doc), JSON.stringify([[peer, 1]]));
  }
  const run = cmd => box.run(DATA, [cmd], { REAL_SQLITE: file });
  const check = await run('check');
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Coverage: 2\/2/);
  assert.equal((await run('pull')).status, 0);
  const working = () => JSON.parse(readFileSync(join(box.root, 'private/directory.json'), 'utf8'));
  assert.deepEqual(working().students[0].matchReasons, { 2: 'Same narrow focus' });
  box.state({ directory: doc.replace('Two', 'Updated') });
  assert.equal((await run('pull')).status, 0);
  assert.equal(working().students[0].matches, undefined);
});

test('large archives round trip exactly, reject corruption and stay erasable', async t => {
  const { compact, expand } = await import('../scripts/compact.mjs');
  const { readScores, writeScores } = await import('../scripts/snapshots.mjs');
  const box = sandbox();
  t.after(box.cleanup);
  const doc = JSON.stringify({ ...DIRECTORY, extra: 'Music and art. 🎼 '.repeat(4500) });
  const encoded = compact(doc);
  assert.ok(encoded.length < doc.length / 10);
  assert.equal(expand(encoded), doc);
  assert.throws(() => expand(encoded.replace(/"sha256":"[^"]+"/, '"sha256":"bad"')), /checksum/);
  box.state({ directory: JSON.stringify(DIRECTORY), 'backup:first': encoded });
  const file = join(box.root, 'private/mesh-scores.json');
  const scores = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => ['1|' + (i + 2), { topic: .5, ground: .8 }]));
  writeScores(file, scores);
  assert.deepEqual(readScores(file), scores);
  const result = await box.run(FORGET, ['1']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readScores(file), {});
  const snapshots = JSON.parse(readFileSync(join(box.root, 'kv-state.json')));
  assert.deepEqual(JSON.parse(expand(snapshots['backup:first'])).students, []);
});

test('lossless score columns preserve every thousandth, detect damage, and allow selective erasure', async t => {
  const { readScores, writeScores } = await import('../scripts/snapshots.mjs');
  const { encodeScores, decodeScores } = await import('../scripts/score-storage.mjs');
  const { dimensions } = await import('../jev.js');
  const box = sandbox();
  t.after(box.cleanup);
  box.state({ directory: JSON.stringify(DIRECTORY) });
  const file = join(box.root, 'private/mesh-scores.json');
  const scores = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [
    (i % 3 ? '2' : '1') + '|' + (i + 3), {
      print: i.toString(16).padStart(16, '0'),
      ...Object.fromEntries(dimensions.map((key, j) => [key, ((i + j) % 1001) / 1000])),
    },
  ]));
  writeScores(file, scores);
  const packed = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(packed).format, 'sqs-scores-1');
  assert.ok(packed.length < JSON.stringify(scores).length / 5);
  assert.equal(JSON.stringify(readScores(file)), JSON.stringify(scores));
  assert.throws(() => decodeScores(packed.replace(/"sha256":"[^"]+"/, '"sha256":"bad"')), /checksum/);
  const nonstandard = structuredClone(scores);
  nonstandard['1|3'].topic = 1 / 3;
  assert.deepEqual(decodeScores(encodeScores(nonstandard)), nonstandard);
  const result = await box.run(FORGET, ['1']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readScores(file), Object.fromEntries(Object.entries(scores).filter(([key]) => !key.startsWith('1|'))));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
