import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { ensureCatalog } from '../catalog-storage.js';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const DATA = fileURLToPath(new URL('../scripts/data.mjs', import.meta.url));
const FORGET = fileURLToPath(new URL('../scripts/forget.mjs', import.meta.url));
const DIRECTORY = { updated: '2026-11-28', source: {}, optOut: [], students: [{ id: '1', name: 'One', intro: 'Hello', subjects: ['Art', 'Music', 'Film'] }] };

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'sqs-data-'));
  const bin = join(root, 'bin');
  mkdirSync(join(root, 'private'), { recursive: true });
  mkdirSync(bin);
  const npx = join(bin, 'npx');
  writeFileSync(npx, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const stateFile = 'kv-state.json';
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
if (args[0] !== 'wrangler') process.exit(2);
if (args[1] === 'kv') {
  const action = args[3];
  if (action === 'get') {
    const key = args[4];
    if (!(key in state)) { console.error('not found'); process.exit(1); }
    process.stdout.write(state[key]);
  } else if (action === 'list') {
    const prefix = args[args.indexOf('--prefix') + 1] || '';
    process.stdout.write(JSON.stringify(Object.keys(state).filter((key) => key.startsWith(prefix)).map((name) => ({ name }))));
  } else if (action === 'put') {
    const key = args[4];
    if (process.env.FAIL_BACKUP && key.startsWith('backup:')) { console.error('backup upload error'); process.exit(1); }
    state[key] = fs.readFileSync(args[args.indexOf('--path') + 1], 'utf8');
    save();
  } else process.exit(2);
  process.exit(0);
}
if (args[1] === 'd1') {
  const sql = args[args.indexOf('--command') + 1] || '';
  const reply = rows => { process.stdout.write(JSON.stringify([{ results: rows, success: true }])); process.exit(0); };
  if (process.env.REAL_SQLITE) {
    const db = new (require('node:sqlite').DatabaseSync)(process.env.REAL_SQLITE);
    if (/^SELECT| RETURNING /i.test(sql)) reply(db.prepare(sql).all());
    db.exec(sql);
    reply([]);
  }
  if (sql.includes('CREATE TABLE IF NOT EXISTS catalog_maintenance') || sql.startsWith('DELETE FROM catalog_maintenance')) reply([]);
  if (sql.startsWith('INSERT INTO catalog_maintenance')) reply(process.env.BUSY ? [] : [{token:sql.split("'")[1]}]);
  if (sql.startsWith('SELECT member_id FROM catalog_omissions')) reply(JSON.parse(process.env.OMITTED || '[]').map(member_id => ({member_id})));
  if (process.env.FAIL_D1 && !sql.startsWith('INSERT OR IGNORE INTO catalog_omissions')) { console.error('D1 unavailable error'); process.exit(1); }
  if (process.env.PROJECT_TABLE) {
    fs.appendFileSync('d1-sql.log', sql + '\\n');
    if (/FROM sqlite_master/.test(sql)) { process.stdout.write(JSON.stringify([{results:[{name:'member_subjects'},{name:'member_projects'},{name:'launch_votes'},{name:'launch_updates'},{name:'comments'},{name:'member_launches'},{name:'profile_updates'},{name:'network_contacts'},{name:'network_wishlist'},{name:'ask_comments'},{name:'member_asks'},{name:'member_status'},{name:'member_trips'},{name:'member_avatars'},{name:'bookmarks'},{name:'launch_coauthors'},{name:'starter_hidden'},{name:'changelog_seen'},{name:'guest_sharing'},{name:'guest_cosigns'},{name:'guest_reachouts'},{name:'opening_interest'}]}])); process.exit(0); }
    if (/^SELECT COUNT/.test(sql)) { process.stdout.write(JSON.stringify([{results:[{remaining:0}]}])); process.exit(0); }
    process.stdout.write(JSON.stringify([{results:[]}])); process.exit(0);
  }
  if (/^SELECT COUNT/.test(sql)) reply([{ count: 0 }]);
  // What members have removed from their entries, when a test supplies it.
  if (/FROM additions WHERE hide/.test(sql) && process.env.REMOVALS) { process.stdout.write(process.env.REMOVALS); process.exit(0); }
  reply([]);
}
process.exit(2);
`);
  chmodSync(npx, 0o755);
  const run = (script, args, extra = {}) => spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH, ...extra },
  });
  return { root, run, state: (value) => writeFileSync(join(root, 'kv-state.json'), JSON.stringify(value)), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a push aborts instead of replacing corrupt stored JSON', () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify(DIRECTORY));
    box.state({ directory: '{broken' });
    const result = box.run(DATA, ['push']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not readable as JSON.*Nothing was changed/s);
    assert.equal(JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8')).directory, '{broken');
    assert.equal(existsSync(join(box.root, 'private/.maintenance.lock')), false);
  } finally { box.cleanup(); }
});

test('a busy store blocks publication, and omitted members stay out of stale snapshots and backups', t => {
  const box = sandbox();
  t.after(box.cleanup);
  const path = join(box.root, 'private/directory.json');
  const old = JSON.stringify(DIRECTORY);
  writeFileSync(path, old);
  box.state({ directory: old });
  const busy = box.run(DATA, ['push'], { BUSY: '1' });
  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, /holds the D1 lock/);
  assert.equal(readFileSync(path, 'utf8'), old);
  const saved = box.run(DATA, ['push'], { OMITTED: '["1"]' });
  assert.equal(saved.status, 0, saved.stderr);
  const stores = JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8'));
  assert.ok(Object.keys(stores).some(key => key.startsWith('backup:')));
  for (const snapshot of [...Object.values(stores), readFileSync(path, 'utf8')]) {
    assert.deepEqual(JSON.parse(snapshot).students, []);
    assert.deepEqual(JSON.parse(snapshot).optOut, ['1']);
  }
});

test('a push accepts fewer tags and refuses more than four', () => {
  const box = sandbox();
  try {
    const students = [{ ...DIRECTORY.students[0], subjects: ['Art', 'Music'] },
      { id: '2', name: 'Two', intro: 'Hi', subjects: ['Art', 'Music', 'Film', 'Writing', 'History'] }];
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify({ ...DIRECTORY, students }));
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const result = box.run(DATA, ['push']);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /One\):/);
    assert.match(result.stderr, /Two\): give up to 4 subject tags \(has 5\)/);
    assert.equal(JSON.parse(readFileSync(join(box.root, 'kv-state.json'), 'utf8')).directory, JSON.stringify(DIRECTORY));
  } finally { box.cleanup(); }
});

test('a failed backup upload removes its temporary private copy', () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify({ ...DIRECTORY, updated: 'new' }));
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const result = box.run(DATA, ['push'], { FAIL_BACKUP: '1' });
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(box.root, 'private/.previous.json')), false);
    assert.equal(existsSync(join(box.root, 'private/.maintenance.lock')), false);
  } finally { box.cleanup(); }
});

test('an incomplete erasure exits unsuccessfully and clears local Wrangler snapshots', () => {
  const box = sandbox();
  try {
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const snapshot = join(box.root, '.wrangler/state/v3/kv/blobs/copy');
    mkdirSync(join(snapshot, '..'), { recursive: true });
    writeFileSync(snapshot, JSON.stringify(DIRECTORY));
    const result = box.run(FORGET, ['1'], { FAIL_D1: '1' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Deletion incomplete for 1 \(remote\)/);
    assert.doesNotMatch(result.stdout, /^Forgot 1/m);
    assert.match(result.stderr, /Deletion was not completed.*D1/s);
    assert.equal(existsSync(join(box.root, '.wrangler/state')), false);
    assert.equal(existsSync(join(box.root, 'private/.maintenance.lock')), false);
  } finally { box.cleanup(); }
});

test('pull, push and the removals command delete what a member removed, from every stored copy', () => {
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
    assert.equal(box.run(DATA, ['pull'], { REMOVALS }).status, 0);
    assert.doesNotMatch(local(), /17/);
    assert.match(local(), /I'm Maya, from Toronto\./);

    // A push from a copy that still has them deletes them first, and from the backup it makes too.
    writeFileSync(join(box.root, 'private/directory.json'), JSON.stringify({ ...JSON.parse(withHer), updated: '2026-11-29' }));
    const pushed = box.run(DATA, ['push'], { REMOVALS });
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
    const cleaned = box.run(DATA, ['removals'], { REMOVALS });
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.match(cleaned.stdout, /1 member has removed something\. Rewrote 1 entry in the stored directory, 1 backup, and 1 entry/);
    assert.doesNotMatch(JSON.stringify(Object.values(kv())), /17/);
    assert.doesNotMatch(local(), /17/);
    assert.equal(existsSync(join(box.root, 'private/.removals.json')), false);

    // If the record of removals cannot be read, nothing is pulled or pushed.
    writeFileSync(join(box.root, 'private/directory.json'), withHer);
    const blind = box.run(DATA, ['push'], { FAIL_D1: '1' });
    assert.notEqual(blind.status, 0);
    assert.match(blind.stderr, /Could not read what members have removed/);
  } finally { box.cleanup(); }
});


test('full erasure deletes and verifies project metadata and both update types', () => {
  const box = sandbox();
  try {
    const doc = { ...DIRECTORY, students: [...DIRECTORY.students, { id: '2', matches: ['1'], matchReasons: { '1': 'Same narrow focus' } }],
      messageMatches: { '3': ['1'] }, messageMatchReasons: { '1': {}, '3': { '1': 'Shared pastime' } } };
    box.state({ directory: JSON.stringify(doc) });
    const result = box.run(FORGET, ['1'], { PROJECT_TABLE: '1' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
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
  const result = box.run(FORGET, ['1'], { REAL_SQLITE: file });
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
  const result = box.run(FORGET, ['1'], { REAL_SQLITE: file });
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

  const missing = box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /1 member has no match list/);
  assert.match(missing.stderr, /1 saved introduction still needs subject review/);

  const badCheck = box.run(DATA, ['check'], { REAL_SQLITE: file });
  assert.notEqual(badCheck.status, 0);
  assert.match(badCheck.stdout, /Coverage: 2\/3 members have 2 valid peers \(1 unranked, 0 short, 0 invalid, 0 stale, 1 unreviewed\)/);

  const duped = { ...ranked, students: [{ ...ranked.students[0], matches: ['2', '2'] }, ranked.students[1]], messageMatches: { '3': ['1', '2'] } };
  writeFileSync(path, JSON.stringify(duped));
  const dupResult = box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(dupResult.status, 0);
  assert.match(dupResult.stderr, /contains duplicate ids/);

  sql.exec(`UPDATE catalog_messages SET tag_review = '{"messages":["100"],"subjects":["Robotics"]}' WHERE message_id = '100'`);
  const complete = { ...ranked, messageMatches: { '3': ['1', '2'] } };
  writeFileSync(path, JSON.stringify(complete));
  const ok = box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Coverage: 3\/3 members have 2 valid peers \(0 unranked, 0 short, 0 invalid, 0 stale, 0 unreviewed\)/);

  // Wiping all rankings over a previously ranked directory must fail coverage.
  const wiped = { ...ranked, students: ranked.students.map(({ matches, ...s }) => s) };
  writeFileSync(path, JSON.stringify(wiped));
  const wipeResult = box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(wipeResult.status, 0);
  assert.match(wipeResult.stderr, /3 members have no match list/);

  // A stale messageMatches owner whose saved message was deleted must fail coverage.
  sql.exec(`DELETE FROM catalog_messages WHERE member_id = '3'`);
  writeFileSync(path, JSON.stringify(complete));
  const staleResult = box.run(DATA, ['push'], { REAL_SQLITE: file });
  assert.notEqual(staleResult.status, 0);
  assert.match(staleResult.stderr, /1 stale saved-message ranking owner/);

  sql.exec(`INSERT INTO catalog_messages (message_id, member_id, username, name, intro, posted, tag_review)
    VALUES ('100', '3', 'three', 'Three', 'I build robots.', '2026-12-09', '{"messages":["100"],"subjects":["Robotics"]}')`);
  const goodCheck = box.run(DATA, ['check'], { REAL_SQLITE: file });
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
  const valid = push();
  assert.equal(valid.status, 0, valid.stderr);
  doc.students[0].matchReasons['2'] = 1;
  doc.messageMatchReasons['3'] = {};
  doc.messageMatchReasons['2']['4'] = 'Shared pastime';
  const invalid = push();
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid saved-message reason owner/);
  assert.equal(invalid.stderr.match(/Invalid match reasons/g).length, 2);
});

test('non-array stored hide JSON fails closed in maintenance removals', async () => {
  const { removalsFrom } = await import('../scripts/removals.mjs');
  const map = removalsFrom(JSON.stringify([{ results: [{ member_id: '42', hide: '{}' }], success: true }]));
  assert.deepEqual(map.get('42'), ['age', 'grade', 'location']);
});
