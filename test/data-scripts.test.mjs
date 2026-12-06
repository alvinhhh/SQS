import test from 'node:test';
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
  if (sql.includes('CREATE TABLE IF NOT EXISTS catalog_maintenance') || sql.startsWith('DELETE FROM catalog_maintenance')) reply([]);
  if (sql.startsWith('INSERT INTO catalog_maintenance')) reply(process.env.BUSY ? [] : [{token:sql.split("'")[1]}]);
  if (sql.startsWith('SELECT member_id FROM catalog_omissions')) reply(JSON.parse(process.env.OMITTED || '[]').map(member_id => ({member_id})));
  if (process.env.FAIL_D1 && !sql.startsWith('INSERT OR IGNORE INTO catalog_omissions')) { console.error('D1 unavailable error'); process.exit(1); }
  if (process.env.PROJECT_TABLE) {
    fs.appendFileSync('d1-sql.log', sql + '\\n');
    if (/FROM sqlite_master/.test(sql)) { process.stdout.write(JSON.stringify([{results:[{name:'member_subjects'},{name:'member_projects'},{name:'launch_votes'},{name:'launch_updates'},{name:'comments'},{name:'member_launches'},{name:'profile_updates'},{name:'network_contacts'},{name:'network_wishlist'},{name:'ask_comments'},{name:'member_asks'},{name:'member_status'},{name:'member_trips'},{name:'member_avatars'},{name:'notifications'},{name:'notification_settings'},{name:'bookmarks'},{name:'launch_coauthors'},{name:'playbook_votes'},{name:'member_playbooks'},{name:'bounty_offers'},{name:'member_bounties'},{name:'post_comments'},{name:'guest_sharing'},{name:'guest_cosigns'},{name:'guest_reachouts'},{name:'opening_interest'},{name:'starter_hidden'}]}])); process.exit(0); }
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
    box.state({ directory: JSON.stringify(DIRECTORY) });
    const result = box.run(FORGET, ['1'], { PROJECT_TABLE: '1' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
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
    assert.match(queries, /DELETE FROM notifications WHERE actor_id = '1'/);
    assert.match(queries, /DELETE FROM notifications WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM notification_settings WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM follows WHERE follower_id = '1' OR followee_id = '1'/);
    assert.match(queries, /DELETE FROM bookmarks WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM vouches WHERE voucher_id = '1' OR vouchee_id = '1'/);
    assert.match(queries, /DELETE FROM launch_coauthors WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM launch_coauthors WHERE launch_id IN \(SELECT id FROM member_launches WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM bookmarks WHERE kind = 'launch' AND target_id IN/);
    assert.match(queries, /DELETE FROM bookmarks WHERE kind = 'playbook' AND target_id IN/);
    assert.match(queries, /DELETE FROM playbook_votes WHERE playbook_id IN \(SELECT id FROM member_playbooks WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM playbook_votes WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM member_playbooks WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM bounty_offers WHERE bounty_id IN \(SELECT id FROM member_bounties WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM bounty_offers WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM member_bounties WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM post_comments WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM post_comments WHERE \(kind = 'playbook' AND target_id IN \(SELECT id FROM member_playbooks WHERE member_id = '1'\)\) OR \(kind = 'bounty'/);
    assert.match(queries, /UPDATE member_bounties SET taker_id = NULL, status = CASE WHEN status = 'taken' THEN 'open' ELSE status END, revision = revision \+ 1 WHERE taker_id = '1'/);
    assert.match(queries, /DELETE FROM guest_sharing WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM guest_cosigns WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM guests WHERE NOT EXISTS \(SELECT 1 FROM guest_cosigns c WHERE c.guest_id = guests.id\)/);
    assert.match(queries, /UPDATE guests SET nominated_by = '' WHERE nominated_by = '1'/);
    assert.match(queries, /DELETE FROM guest_reachouts WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM starter_hidden WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM opening_interest WHERE member_id = '1'/);
    assert.match(queries, /DELETE FROM guest_openings WHERE guest_id NOT IN \(SELECT id FROM guests\)/);
    assert.match(queries, /UPDATE guests SET approved_by = '' WHERE approved_by = '1'/);
    assert.match(queries, /DELETE FROM moderation_hides WHERE kind = 'bounty' AND target_id IN \(SELECT CAST\(id AS TEXT\) FROM member_bounties WHERE member_id = '1'\)/);
    assert.match(queries, /DELETE FROM moderation_hides WHERE kind = 'launch' AND target_id IN \(SELECT CAST\(id AS TEXT\) FROM member_launches WHERE member_id = '1'\)/);
    assert.match(result.stdout, /projects, comments, launches with their updates and upvotes, the page and its README, chosen tags, warm-intro network records, asks & offers, live status and trips.*removed from D1/);
  } finally { box.cleanup(); }
});
