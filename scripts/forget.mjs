// Removes one person from everything this project stores. This is what a deletion request runs.
//
//   npm run data:forget -- <Discord id>      the id is the safest way to name someone
//   npm run data:forget -- @handle           works when the handle points at exactly one person
//   npm run data:forget -- <id> --local      against the local store that `npm run dev` reads
//
// First verify a durable do-not-list record in D1. Then remove them from:
//   1. the live directory in KV: their entry and their place in everyone else's ranking. Their id
//      goes on the do-not-list list, so a later update cannot add them back.
//   2. every backup of the directory kept in KV.
//   3. the database of members' own additions: the links and contact details they added themselves.
//   4. this computer: the working copy in private/ and the saved Jev scores for pairs they were in.
//
// It cannot reach their own messages on Discord, or anything another company (TypeSafe AI,
// Anthropic) kept while it was processing their intro. It says so when it finishes.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { atomicWrite } from './atomic-write.mjs';
import { parseSnapshot, readScores, snapshotStore } from './snapshots.mjs';
import { validMemberId, withoutOmissions } from '../omissions.js';
import { catalogSchema } from '../catalog-storage.js';
import { ownedTargets } from '../moderation.js';
import { acquireMaintenanceLock, maintenanceQuery } from './maintenance-lock.mjs';

const args = process.argv.slice(2);
const where = args.includes('--local') ? '--local' : '--remote';
const named = args.find((arg) => !arg.startsWith('--'));
if (!validMemberId(named) || named === '@' || named === 'u:') {
  console.error('Usage: npm run data:forget -- <Discord id or @handle> [--local]');
  process.exit(1);
}
const handle = /^\d+$/.test(named) || named.startsWith('u:') ? null : named.replace(/^@/, '').toLowerCase();
const ids = new Set(handle ? [] : [named]);
acquireMaintenanceLock('forget', where);

const d1 = sql => maintenanceQuery(where, sql);
const sqlText = value => "'" + value.replaceAll("'", "''") + "'";
function omit(id) {
  d1('INSERT OR IGNORE INTO catalog_omissions(member_id) VALUES (' + sqlText(id) + ')');
  const rows = d1('SELECT member_id FROM catalog_omissions WHERE member_id = ' + sqlText(id));
  if (rows.length !== 1 || rows[0]?.member_id !== id) throw new Error('Could not verify the do-not-list record.');
}
// A damaged snapshot cannot delay an unambiguous removal. A handle still
// needs every copy to be readable and to agree on a single identity.
if (!handle) omit(named);

const store = snapshotStore(where);
function read(key) {
  try { return store.read(key); } catch { return undefined; }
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
let backupKeys;
try { backupKeys = store.backups(); } catch { backupKeys = null; }
const backups = (backupKeys || []).map(key => ({ key, doc: read(key) ?? undefined }));
const localFile = 'private/directory.json';
let local = null;
if (existsSync(localFile)) {
  try {
    local = parseSnapshot(readFileSync(localFile, 'utf8'));
  } catch {
    local = undefined;
  }
}

// Keep related writes in order in one Wrangler call, then check every result.
// A compound query on D1 can have at most five SELECT terms.
function verifyEmpty(conditions) {
  for (let offset = 0; offset < conditions.length; offset += 5) {
    const group = conditions.slice(offset, offset + 5);
    const rows = d1(group.map(condition => 'SELECT COUNT(*) AS remaining FROM ' + condition).join(' UNION ALL '));
    if (rows.length !== group.length || rows.some(row => row?.remaining !== 0)) {
      throw new Error('D1 removal could not be verified in ' + group.map(condition => condition.split(' ')[0]).join(', '));
    }
  }
}

// A handle is turned into ids by looking at every copy. If it has belonged to more than one
// Discord id, stop: the id is what identifies a person, and guessing would delete the wrong one.
if (handle) {
  if (live === undefined || local === undefined || !backupKeys || backups.some(backup => backup.doc === undefined)) {
    console.error('A stored directory is unreadable. Use a Discord ID to avoid guessing which member to delete.');
    process.exit(1);
  }
  d1(catalogSchema.join('; '));
  const saved = d1('SELECT DISTINCT member_id FROM catalog_messages WHERE username = ' + sqlText(handle) + ' COLLATE NOCASE');
  for (const row of saved) {
    if (!validMemberId(row?.member_id)) {
      throw new Error('Could not verify the saved Discord ID. Rerun with a Discord ID.');
    }
    ids.add(row.member_id);
  }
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
  for (const id of ids) omit(id);
}

// ---------- remove them ----------

const report = ['Verified the do-not-list record in D1.'];
const failures = [];

if (live === undefined) {
  failures.push('The live directory in KV was unreadable and left intact. Check the snapshot and rerun with the Discord ID.');
} else {
  const liveDoc = live || { updated: null, source: { channelUrl: null, lastMessageId: null }, optOut: [], students: [] };
  const hadEntry = liveDoc.students.some(student => ids.has(student.id));
  try {
    if (scrub(liveDoc)) store.write('directory', liveDoc);
    report.push(`Live directory: ${hadEntry ? 'entry removed' : 'they had no entry'}; id is on the do-not-list list.`);
  } catch {
    failures.push('Could not verify the replacement of the live directory in KV. Rerun with the Discord ID.');
  }
}

let cleaned = 0;
const unreadable = [];
for (const backup of backups) {
  if (backup.doc === undefined) {
    unreadable.push(backup.key);
    failures.push(`backup ${backup.key} could not be read`);
  } else if (backup.doc && scrub(backup.doc)) {
    try {
      store.write(backup.key, backup.doc);
      cleaned++;
    } catch {
      failures.push(`Could not verify the replacement of ${backup.key}. Rerun the command.`);
    }
  }
}
if (!backupKeys) failures.push('Could not list the backups in KV. Rerun with the Discord ID.');
else report.push(`Backups in KV: ${backups.length} checked, ${cleaned} rewritten without them.`);

// Block new writes before removing selected messages and posts, including in-flight requests
// from a Worker that still has an older copy of the KV directory.
try {
  d1(catalogSchema.join('; '));
  for (const id of ids) {
    const value = sqlText(id);
    // Check references while the parent posts and vouches still exist. Once
    // those rows are gone, the subqueries could no longer detect a missed removal.
    const targets = ownedTargets(value);
    targets.vouch += ' OR vouchee_id = ' + value;
    const references = [
      `launch_votes WHERE launch_id IN (SELECT id FROM member_launches WHERE member_id = ${value})`,
      `intro_requests WHERE requester_id = ${value} OR connector_id = ${value}`,
      `reports WHERE reporter_id = ${value}`,
      `launch_coauthors WHERE launch_id IN (SELECT id FROM member_launches WHERE member_id = ${value})`,
      `follows WHERE follower_id = ${value} OR followee_id = ${value}`,
    ];
    for (const [kind, owned] of Object.entries(targets)) {
      const tables = ['reports', 'moderation_hides', 'moderation_log'];
      if (['launch', 'launch-update', 'update', 'ask'].includes(kind)) tables.push('bookmarks');
      for (const table of tables) references.push(`${table} WHERE kind = '${kind}' AND target_id IN (${owned})`);
    }
    d1([
      ...references.map(condition => 'DELETE FROM ' + condition),
      `UPDATE moderation_log SET actor_id = '' WHERE actor_id = ${value}`,
      `UPDATE moderation_hides SET hidden_by = '' WHERE hidden_by = ${value}`,
    ].join('; '));
    verifyEmpty([...references, `moderation_log WHERE actor_id = ${value}`, `moderation_hides WHERE hidden_by = ${value}`]);

    // The schema above creates every table. Never silently skip a missing one.
    const tables = [
      'additions', 'member_subjects', 'profile_updates', 'catalog_messages', 'member_projects',
      'launch_votes', 'launch_updates', 'member_launches', 'member_pages', 'comments',
      'network_contacts', 'network_wishlist', 'ask_comments', 'member_asks', 'member_status',
      'member_trips', 'member_avatars', 'bookmarks', 'launch_coauthors', 'starter_hidden',
      'changelog_seen', 'guest_sharing', 'guest_cosigns', 'guest_reachouts', 'opening_interest',
    ];
    const memberRows = [`vouches WHERE voucher_id = ${value} OR vouchee_id = ${value}`,
      ...tables.map(table => `${table} WHERE member_id = ${value}`)];
    // Revoke guest sessions before dropping cosigns and approvals. An erased
    // approval must be NULL so it no longer counts as staff approval.
    d1([
      `DELETE FROM ask_comments WHERE ask_id IN (SELECT id FROM member_asks WHERE member_id = ${value})`,
      `UPDATE guests SET token_version = token_version + 1, token_hash = NULL, token_created = NULL, session_version = NULL, session_until = NULL
        WHERE id IN (SELECT guest_id FROM guest_cosigns WHERE member_id = ${value}) OR approved_by = ${value}`,
      `UPDATE guests SET nominated_by = NULL WHERE nominated_by = ${value}`,
      `UPDATE guests SET approved_by = NULL WHERE approved_by = ${value}`,
      ...memberRows.map(condition => 'DELETE FROM ' + condition),
    ].join('; '));
    verifyEmpty(memberRows);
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
    const cleanup = [];
    for (const table of ['reports', 'moderation_hides', 'moderation_log']) {
      cleanup.push(`DELETE FROM ${table} WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id IN (${unsigned}))`);
      cleanup.push(`DELETE FROM ${table} WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id IN (${unsigned}))`);
    }
    d1([...cleanup,
      `DELETE FROM opening_interest WHERE opening_id IN (SELECT id FROM guest_openings WHERE guest_id IN (${unsigned}))`,
      `DELETE FROM guest_openings WHERE guest_id IN (${unsigned})`,
      `DELETE FROM guest_reachouts WHERE guest_id IN (${unsigned})`,
      `DELETE FROM guests WHERE id IN (${unsigned})`,
    ].join('; '));
    verifyEmpty([
      `guests WHERE nominated_by = ${value} OR approved_by = ${value}`,
      `guests WHERE id IN (${unsigned})`,
      'guest_reachouts WHERE guest_id NOT IN (SELECT id FROM guests)',
      'guest_openings WHERE guest_id NOT IN (SELECT id FROM guests)',
      'opening_interest WHERE opening_id NOT IN (SELECT id FROM guest_openings)',
    ]);
  }
  report.push('Selected introductions, updates, projects, comments, launches with their updates and upvotes, the page and its README, chosen tags, warm-intro network records, asks & offers, live status and trips, the kept Discord profile picture hash, who they follow and who follows them, the posts they saved and saved copies of their posts, vouches they wrote or were given, co-author places on and from their launches, reports they sent and moderation records about their posts, the hidden starter checklist, dismissed changelog record, what they show guests, their guest cosigns, nominations and approvals (and guests nobody cosigns any more), requests guests sent them and their notes on guests\' posts, and member additions removed from D1.');
} catch (error) {
  failures.push('D1 deletion could not be verified' + (error?.message ? ' (' + error.message + ')' : '') + '. Rerun the command with the Discord ID.');
}

try {
  if (local === undefined) throw new Error('Invalid working copy.');
  if (local && scrub(local)) {
    atomicWrite(localFile, JSON.stringify(local, null, 2) + '\n');
    report.push(`${localFile}: removed.`);
  }
} catch {
  failures.push(`Could not rewrite ${localFile}. Check the file and rerun the command.`);
}
let pairs = 0;
for (const name of existsSync('private') ? readdirSync('private') : []) {
  if (!/^mesh-scores.*\.json$/.test(name)) continue;
  const file = 'private/' + name;
  try {
    const scores = readScores(file);
    const affected = Object.keys(scores).filter(key => key.split('|').some(id => ids.has(id)));
    if (!affected.length) continue;
    for (const key of affected) delete scores[key];
    atomicWrite(file, JSON.stringify(scores));
    pairs += affected.length;
  } catch {
    failures.push(`Could not clean ${file}. Check the cache and rerun the command.`);
  }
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
  console.log(`\nThese backups could not be read and were left alone. Check them by hand:\n- ` + unreadable.join('\n- '));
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
