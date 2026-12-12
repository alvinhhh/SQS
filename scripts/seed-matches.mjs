// One-time migration of the operator's existing scores. No API calls to Jev.
// Without --write, report coverage only. Always source the roster from KV + D1.
import { execFileSync } from 'node:child_process';
import { withPrivateFile } from './atomic-write.mjs';
import { acquireMaintenanceLock, maintenanceQuery, readOmissions, readSavedMessages } from './maintenance-lock.mjs';
import { readScores, snapshotStore } from './snapshots.mjs';
import { fingerprint, pairKey, validAnswer } from './score-cache.mjs';
import { matchMatrix } from '../match-matrix.js';
import { matchingRoster } from '../match-refresh.js';

const where = process.argv.includes('--local') ? '--local' : '--remote';
const write = process.argv.includes('--write');
if (write) acquireMaintenanceLock('initialize automatic matching', where);
const query = sql => maintenanceQuery(where, sql);
const revision = "SELECT value FROM catalog_meta WHERE key='roster_revision'";
const stamp = write && query(revision)[0]?.value;
if (write && (!/^[0-9a-f]{32}$/.test(stamp) || query('SELECT 1 FROM match_scores LIMIT 1').length)) {
  throw new Error('Apply the D1 migration first. Only an empty score table can be initialized.');
}
const doc = snapshotStore(where).read();
if (!doc || doc.demo) throw new Error('Missing live catalog.');
const people = matchingRoster(doc, readSavedMessages(where), readOmissions(where).map(member_id => ({ member_id })),
  query('SELECT member_id, subjects FROM member_subjects'), query("SELECT member_id, hide FROM additions WHERE hide IS NOT '[]'"));
const scores = readScores('private/mesh-scores.json');
const matrix = await matchMatrix(people);
let reused = 0, missing = 0;
for (const { a, b, fill } of matrix.gaps()) {
  const answer = scores[pairKey(a, b)];
  if (!validAnswer(answer, fingerprint(a, b))) { missing++; continue; }
  fill(answer);
  reused++;
}
const rows = matrix.changes();
console.log(JSON.stringify({ members: people.length, reused, missing, bytes: rows.reduce((sum, r) => sum + r.data.length, 0) }));
if (write) {
  if (!reused) throw new Error('No matching scores to seed.');
  const sql = rows.map(({ slot, marker, data }) =>
    `INSERT INTO match_scores SELECT ${slot},'${marker}','${data}' WHERE (${revision})='${stamp}';`).join('\n');
  try {
    withPrivateFile(sql, file => execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, '--yes', '--file', file], {
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    }));
  } catch {
    throw new Error('Could not initialize the score table. Check its row count before retrying.');
  }
  const stored = query('SELECT slot, marker, data FROM match_scores ORDER BY slot');
  if (rows.length !== stored.length || rows.some(({ slot, marker, data }) =>
    stored[slot]?.marker !== marker || stored[slot]?.data !== data)) throw new Error('Score verification failed.');
  console.log('Verified the derived scores.');
}
