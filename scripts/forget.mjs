// Removes one person from everything this project stores. This is what a deletion request runs.
//
//   npm run data:forget -- <Discord id>      the id is the safest way to name someone
//   npm run data:forget -- @handle           works when the handle points at exactly one person
//   npm run data:forget -- <id> --local      against the local store that `npm run dev` reads
//
// In this order it removes them from:
//   1. the live directory in KV: their entry and their place in everyone else's ranking. Their id
//      goes on the do-not-list list, so a later update cannot add them back.
//   2. every backup of the directory kept in KV.
//   3. the database of members' own additions: the links and contact details they added themselves.
//   4. this computer: the working copy in private/ and the saved Jev scores for pairs they were in.
//
// It cannot reach their own messages on Discord, or anything another company (TypeSafe AI,
// Anthropic) kept while it was processing their intro. It says so when it finishes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { withoutOmissions } from '../omissions.js';
import { catalogSchema } from '../catalog-storage.js';
import { ownedTargets } from '../moderation.js';
import { acquireMaintenanceLock } from './maintenance-lock.mjs';

const args = process.argv.slice(2);
const where = args.includes('--local') ? '--local' : '--remote';
const named = args.find((arg) => !arg.startsWith('--'));
if (!named) {
  console.error('Usage: npm run data:forget -- <Discord id or @handle> [--local]');
  process.exit(1);
}
const handle = /^\d+$/.test(named) || named.startsWith('u:') ? null : named.replace(/^@/, '').toLowerCase();
const ids = new Set(handle ? [] : [named]);
acquireMaintenanceLock('forget', where);

function kv(...parts) {
  return execFileSync('npx', ['wrangler', 'kv', 'key', ...parts, '--binding', 'DIRECTORY', where], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function read(key) {
  try {
    return JSON.parse(kv('get', key, '--text'));
  } catch (error) {
    if (/not found/i.test(String(error.stderr) + String(error.stdout))) return null;
    if (error instanceof SyntaxError) return undefined; // stored, but not readable as JSON
    throw new Error(`Could not read "${key}" from KV:\n${error.stderr || error.message}`);
  }
}

function write(key, doc) {
  mkdirSync('private', { recursive: true });
  const file = 'private/.forget.json';
  writeFileSync(file, JSON.stringify(doc));
  try {
    kv('put', key, '--path', file);
    const stored = read(key);
    if (!stored || JSON.stringify(stored) !== JSON.stringify(doc)) throw new Error(`KV did not verify the replacement of "${key}".`);
  } finally {
    rmSync(file, { force: true });
  }
}

const matchesHandle = (student) => handle && String(student.discord || '').toLowerCase() === handle;

// Takes the person out of one copy of the directory. Returns true if anything changed.
function scrub(doc) {
  if (!doc || !Array.isArray(doc.students)) return false;
  const clean = withoutOmissions(doc, ids);
  if (clean === doc) return false;
  Object.assign(doc, clean);
  return true;
}

// ---------- find every copy ----------

const live = read('directory');
const backupKeys = JSON.parse(kv('list', '--prefix', 'backup:')).map((entry) => entry.name);
const backups = backupKeys.map((key) => ({ key, doc: read(key) }));
const localFile = 'private/directory.json';
let local = null;
if (existsSync(localFile)) {
  try {
    local = JSON.parse(readFileSync(localFile, 'utf8'));
  } catch {
    console.error(`${localFile} is not readable as JSON. Fix or delete it, then run this again.`);
    process.exit(1);
  }
}

function d1(sql) {
  const result = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, '--json', '--command', sql], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(result).at(-1).results;
}
const sqlText = value => "'" + value.replaceAll("'", "''") + "'";

// A handle is turned into ids by looking at every copy. If it has belonged to more than one
// Discord id, stop: the id is what identifies a person, and guessing would delete the wrong one.
if (handle) {
  d1(catalogSchema.join('; '));
  const saved = d1('SELECT DISTINCT member_id FROM catalog_messages WHERE username = ' + sqlText(handle) + ' COLLATE NOCASE');
  for (const row of saved) ids.add(row.member_id);
  for (const doc of [live, local, ...backups.map((backup) => backup.doc)]) {
    for (const student of (doc && doc.students) || []) if (student && matchesHandle(student)) ids.add(student.id);
  }
  if (ids.size > 1) {
    console.error(`@${handle} has belonged to more than one Discord id (${[...ids].join(', ')}). Run this again with the id of the person who asked.`);
    process.exit(1);
  }
  if (!ids.size) {
    console.error(`Nobody called @${handle} is in the directory, its backups or the local copy. If they should be kept out of future updates, run this again with their Discord id.`);
    process.exit(1);
  }
}

// ---------- remove them ----------

const report = [];
const failures = [];

if (live === undefined) {
  console.error('The live directory in KV is not readable as JSON, so nothing was changed. Fix that first.');
  process.exit(1);
}
for (const id of ids) {
  d1('INSERT OR IGNORE INTO catalog_omissions(member_id) VALUES (' + sqlText(id) + ')');
}
const liveDoc = live || { updated: null, source: { channelUrl: null, lastMessageId: null }, optOut: [], students: [] };
const hadEntry = (liveDoc.students || []).some((student) => student && ids.has(student.id));
if (scrub(liveDoc)) write('directory', liveDoc);
report.push(`Live directory: ${hadEntry ? 'entry removed' : 'they had no entry'}; id is on the do-not-list list.`);

let cleaned = 0;
const unreadable = [];
for (const backup of backups) {
  if (backup.doc === undefined) {
    unreadable.push(backup.key);
    failures.push(`backup ${backup.key} is not readable as JSON`);
  } else if (backup.doc && scrub(backup.doc)) {
    write(backup.key, backup.doc);
    cleaned++;
  }
}
report.push(`Backups in KV: ${backups.length} checked, ${cleaned} rewritten without them.`);

// Block new writes before removing selected messages and posts, including in-flight requests
// from a Worker that still has an older copy of the KV directory.
try {
  d1(catalogSchema.join('; '));
  for (const id of ids) {
    const value = sqlText(id);
    // Upvotes other members gave to this member's launches go with the launches.
    d1('DELETE FROM launch_votes WHERE launch_id IN (SELECT id FROM member_launches WHERE member_id = ' + value + ')');
    // Private intro requests involving this member (as requester or connector) are removed on erasure.
    d1('DELETE FROM intro_requests WHERE requester_id = ' + value + ' OR connector_id = ' + value);
    const [introCheck] = d1('SELECT COUNT(*) AS remaining FROM intro_requests WHERE requester_id = ' + value + ' OR connector_id = ' + value);
    if (introCheck.remaining !== 0) throw new Error('D1 removal could not be verified in intro_requests');
    // Reports this member sent, and every report, hide and log line about one of their posts. A
    // moderator's own name is taken off the actions they took, which stay in the log.
    for (const [kind, owned] of Object.entries(ownedTargets(value))) {
      for (const table of ['reports', 'moderation_hides', 'moderation_log']) d1(`DELETE FROM ${table} WHERE kind = '${kind}' AND target_id IN (${owned})`);
    }
    d1('DELETE FROM reports WHERE reporter_id = ' + value);
    d1("UPDATE moderation_log SET actor_id = '' WHERE actor_id = " + value);
    d1("UPDATE moderation_hides SET hidden_by = '' WHERE hidden_by = " + value);
    const [reportCheck] = d1('SELECT COUNT(*) AS remaining FROM reports WHERE reporter_id = ' + value);
    if (reportCheck.remaining !== 0) throw new Error('D1 removal could not be verified in reports');
    // Vouches written about this member (with any reports about them), and co-author places on
    // their launches; their own vouches and co-author places go below, with their other rows.
    for (const table of ['reports', 'moderation_hides', 'moderation_log']) d1(`DELETE FROM ${table} WHERE kind = 'vouch' AND target_id IN (SELECT CAST(id AS TEXT) FROM vouches WHERE vouchee_id = ${value})`);
    d1('DELETE FROM vouches WHERE voucher_id = ' + value + ' OR vouchee_id = ' + value);
    d1('DELETE FROM launch_coauthors WHERE launch_id IN (SELECT id FROM member_launches WHERE member_id = ' + value + ')');
    // Follows either way, and other members' saved copies of this member's posts.
    d1('DELETE FROM follows WHERE follower_id = ' + value + ' OR followee_id = ' + value);
    for (const [kind, owned] of Object.entries(ownedTargets(value))) {
      if (['launch', 'launch-update', 'update', 'ask'].includes(kind)) d1(`DELETE FROM bookmarks WHERE kind = '${kind}' AND target_id IN (${owned})`);
    }
    const targets = ownedTargets(value);
    const checks = [
      `SELECT 1 FROM follows WHERE follower_id = ${value} OR followee_id = ${value}`,
      `SELECT 1 FROM vouches WHERE voucher_id = ${value} OR vouchee_id = ${value}`,
      `SELECT 1 FROM moderation_log WHERE actor_id = ${value}`,
      `SELECT 1 FROM moderation_hides WHERE hidden_by = ${value}`,
      `SELECT 1 FROM launch_coauthors WHERE launch_id IN (${targets.launch})`,
    ];
    for (const [kind, owned] of Object.entries(targets)) {
      for (const table of ['reports', 'moderation_hides', 'moderation_log', 'bookmarks']) {
        checks.push(`SELECT 1 FROM ${table} WHERE kind = '${kind}' AND target_id IN (${owned})`);
      }
    }
    // Cloudflare D1 caps compound queries at 5 SELECT terms; verify in chunks of at most 5.
    for (let offset = 0; offset < checks.length; offset += 5) {
      const [related] = d1('SELECT COUNT(*) AS remaining FROM (' + checks.slice(offset, offset + 5).join(' UNION ALL ') + ')');
      if (related.remaining !== 0) throw new Error('Related D1 records remain');
    }
    // Comments other members left on this member's asks & offers go with the posts.
    d1('DELETE FROM ask_comments WHERE ask_id IN (SELECT id FROM member_asks WHERE member_id = ' + value + ')');
    // Guests this member cosigns are signed out everywhere (they may no longer be in once the cosign
    // goes), and the member's name comes off every nomination and approval. NULL, never '': an
    // erased approval must not still count as one.
    d1('UPDATE guests SET token_version = token_version + 1, token_hash = NULL, token_created = NULL, session_version = NULL, session_until = NULL'
      + ' WHERE id IN (SELECT guest_id FROM guest_cosigns WHERE member_id = ' + value + ') OR approved_by = ' + value);
    d1('UPDATE guests SET nominated_by = NULL WHERE nominated_by = ' + value);
    d1('UPDATE guests SET approved_by = NULL WHERE approved_by = ' + value);
    const tables = d1("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('additions','member_subjects','profile_updates','catalog_messages','member_projects','launch_votes','launch_updates','member_launches','member_pages','comments','network_contacts','network_wishlist','ask_comments','member_asks','member_status','member_trips','member_avatars','bookmarks','launch_coauthors','starter_hidden','changelog_seen','guest_sharing','guest_cosigns','guest_reachouts','opening_interest')");
    for (const { name } of tables) {
      d1('DELETE FROM ' + name + ' WHERE member_id = ' + value);
      const [check] = d1('SELECT COUNT(*) AS remaining FROM ' + name + ' WHERE member_id = ' + value);
      if (check.remaining !== 0) throw new Error('D1 removal could not be verified in ' + name);
    }
    // A guest nobody cosigns any more is deleted, with what they wrote and what was said about it,
    // EXCEPT suspended guests deliberately retained because open/active moderation evidence exists
    // for their posts (so erasing an unrelated member never deletes unrelated moderation evidence).
    const retainedEvidence = `(guests.suspended = 1 AND (
      EXISTS (SELECT 1 FROM reports WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id = guests.id))
      OR EXISTS (SELECT 1 FROM reports WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id = guests.id))
      OR EXISTS (SELECT 1 FROM moderation_hides WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id = guests.id))
      OR EXISTS (SELECT 1 FROM moderation_hides WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id = guests.id))
    ))`;
    const unsigned = `SELECT id FROM guests WHERE NOT EXISTS (SELECT 1 FROM guest_cosigns c WHERE c.guest_id = guests.id) AND NOT ${retainedEvidence}`;
    for (const table of ['reports', 'moderation_hides', 'moderation_log']) {
      d1(`DELETE FROM ${table} WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id IN (${unsigned}))`);
      d1(`DELETE FROM ${table} WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id IN (${unsigned}))`);
    }
    d1(`DELETE FROM opening_interest WHERE opening_id IN (SELECT id FROM guest_openings WHERE guest_id IN (${unsigned}))`);
    d1(`DELETE FROM guest_openings WHERE guest_id IN (${unsigned})`);
    d1(`DELETE FROM guest_reachouts WHERE guest_id IN (${unsigned})`);
    d1(`DELETE FROM guests WHERE id IN (${unsigned})`);
    const guestChecks = [
      `SELECT 1 FROM guests WHERE nominated_by = ${value} OR approved_by = ${value}`,
      `SELECT 1 FROM guests WHERE id IN (${unsigned})`,
      'SELECT 1 FROM guest_reachouts WHERE guest_id NOT IN (SELECT id FROM guests)',
      'SELECT 1 FROM guest_openings WHERE guest_id NOT IN (SELECT id FROM guests)',
      'SELECT 1 FROM opening_interest WHERE opening_id NOT IN (SELECT id FROM guest_openings)',
      `SELECT 1 FROM guest_cosigns WHERE member_id = ${value}`,
      `SELECT 1 FROM starter_hidden WHERE member_id = ${value}`,
      `SELECT 1 FROM changelog_seen WHERE member_id = ${value}`,
    ];
    // At most 5 SELECT terms a compound query, as above.
    for (let offset = 0; offset < guestChecks.length; offset += 5) {
      const [related] = d1('SELECT COUNT(*) AS remaining FROM (' + guestChecks.slice(offset, offset + 5).join(' UNION ALL ') + ')');
      if (related.remaining !== 0) throw new Error('Guest records about them remain in D1');
    }
  }
  report.push('Selected introductions, updates, projects, comments, launches with their updates and upvotes, the page and its README, chosen tags, warm-intro network records, asks & offers, live status and trips, the kept Discord profile picture hash, who they follow and who follows them, the posts they saved and saved copies of their posts, vouches they wrote or were given, co-author places on and from their launches, reports they sent and moderation records about their posts, the hidden starter checklist, dismissed changelog record, what they show guests, their guest cosigns, nominations and approvals (and guests nobody cosigns any more), requests guests sent them and their notes on guests\' posts, and member additions removed from D1.');
} catch (error) {
  failures.push('D1 deletion could not be verified' + (error?.message ? ' (' + error.message + ')' : '') + '. Rerun the command with the Discord ID.');
}

if (local && scrub(local)) {
  writeFileSync(localFile, JSON.stringify(local, null, 2) + '\n');
  report.push(`${localFile}: removed.`);
}
let pairs = 0;
for (const name of existsSync('private') ? readdirSync('private') : []) {
  if (!/^mesh-scores.*\.json$/.test(name)) continue;
  const file = 'private/' + name;
  const scores = JSON.parse(readFileSync(file, 'utf8'));
  for (const key of Object.keys(scores)) {
    if (key.split('|').some((id) => ids.has(id))) {
      delete scores[key];
      pairs++;
    }
  }
  writeFileSync(file, JSON.stringify(scores));
}
report.push(`Saved Jev scores on this computer: ${pairs} pairs removed.`);

// Production erasure also removes every local Wrangler emulator snapshot. These are disposable
// development copies; the next local run starts from the fictional demo data until data is pushed.
if (where === '--remote' && existsSync('.wrangler/state')) {
  rmSync('.wrangler/state', { recursive: true, force: true });
  report.push('Local Wrangler emulator snapshots: removed.');
}

console.log(`${failures.length ? 'Deletion incomplete for' : 'Forgot'} ${[...ids].join(', ')} (${where.slice(2)}).\n- ` + report.join('\n- '));
if (unreadable.length) {
  console.log(`\nThese backups could not be read as JSON and were left alone. Check them by hand:\n- ` + unreadable.join('\n- '));
}
console.log(`
The site stops showing them within about a minute, as Cloudflare's copies refresh.
Not covered, because this project does not hold it:
- their own messages in Discord
- whatever TypeSafe AI kept from scoring requests (ask TypeSafe to delete it, or turn on zero data retention)
- whatever the assistant that files intros kept in its own records of that work
- Cloudflare's own recoverable history of the additions database, which runs out by itself (7 days on the free plan, 30 on paid)`);
if (failures.length) {
  console.error(`\nDeletion was not completed:\n- ` + failures.join('\n- '));
  process.exitCode = 1;
}
