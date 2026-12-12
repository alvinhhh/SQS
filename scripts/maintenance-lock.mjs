import fs from 'node:fs';
import { clearInterruptedWrites } from './atomic-write.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chosenSubjects } from '../catalog-storage.js';

function lockPath() {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  if (git.status === 0 && git.stdout.trim()) return join(git.stdout.trim(), 'sqs-catalog-maintenance.lock');
  if (fs.existsSync('.git')) throw new Error('Could not locate the shared Git maintenance lock.');
  fs.mkdirSync('private', { recursive: true });
  return resolve('private/.maintenance.lock');
}

export function maintenanceResults(output) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { throw new Error('Unreadable maintenance database response.'); }
  const parts = Array.isArray(parsed) ? parsed : [parsed];
  if (!parts.length || parts.some(part => (part?.success !== undefined && part.success !== true) || part?.error || !Array.isArray(part?.results))) {
    throw new Error('Unexpected maintenance database response.');
  }
  return parts.map(part => part.results);
}

export function maintenanceQuery(where, sql) {
  const output = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, '--json', '--command', sql], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
  const results = maintenanceResults(output);
  if (results.length !== 1 && /^\s*(SELECT|INSERT)\b/i.test(sql)) throw new Error('Unexpected maintenance database response.');
  return results.at(-1);
}

// Subject tags members chose for their own entries, as a Map of Discord id -> subjects. Empty
// until the site has made the table.
export function readChosenSubjects(where) {
  const exists = maintenanceQuery(where, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member_subjects'");
  if (!exists.length) return new Map();
  return chosenSubjects(maintenanceQuery(where, 'SELECT member_id, subjects FROM member_subjects'));
}

export function readSavedMessages(where) {
  const exists = maintenanceQuery(where, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'catalog_messages'");
  if (!exists.length) return [];
  const hasAdditions = maintenanceQuery(where, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'additions'");
  const sql = hasAdditions.length
    ? "SELECT m.*, CASE WHEN a.member_id IS NULL THEN NULL ELSE COALESCE(a.hide, '') END AS removed FROM catalog_messages m LEFT JOIN additions a ON a.member_id = m.member_id ORDER BY m.posted, m.message_id"
    : 'SELECT *, NULL AS removed FROM catalog_messages ORDER BY posted, message_id';
  return maintenanceQuery(where, sql);
}

export function readOmissions(where) {
  return maintenanceQuery(where, 'SELECT member_id FROM catalog_omissions ORDER BY member_id').map(row => {
    if (typeof row?.member_id !== 'string' || !row.member_id.trim() || row.member_id !== row.member_id.trim()) {
      throw new Error('An omission has no valid member ID.');
    }
    return row.member_id;
  });
}

// Directory pushes and erasures both replace the whole KV document. Only one may run at a time,
// or a process that started from an older copy could restore a deleted entry or opt-out.
export function acquireMaintenanceLock(action, where) {
  const lockFile = lockPath();
  let descriptor;
  try {
    descriptor = fs.openSync(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      let owner = '';
      try { owner = fs.readFileSync(lockFile, 'utf8').trim(); } catch { /* the lock still exists */ }
      throw new Error(`Another directory maintenance command is already running${owner ? ` (${owner})` : ''}. If it was killed, check ${lockFile}.`);
    }
    throw error;
  }

  let released = false;
  let storeToken;
  const signalHandlers = new Map();
  const release = () => {
    if (released) return;
    released = true;
    process.off('exit', release);
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    try {
      if (storeToken) {
        maintenanceQuery(where, `DELETE FROM catalog_maintenance WHERE slot = 1 AND token = '${storeToken}'`);
      }
    } catch {
      process.exitCode = 1;
      console.error('Could not release the catalog maintenance lock in D1. Check the lock before retrying.');
    }
    try {
      // A replaced lock belongs to another process. Keep the descriptor open
      // during the comparison so its inode cannot be recycled.
      const ours = fs.fstatSync(descriptor);
      const current = fs.lstatSync(lockFile, { throwIfNoEntry: false });
      if (current && ours.dev === current.dev && ours.ino === current.ino) fs.rmSync(lockFile);
    } catch {
      process.exitCode = 1;
      console.error(`Could not release the local maintenance lock. Check ${lockFile} before retrying.`);
    } finally {
      fs.closeSync(descriptor);
    }
  };
  process.once('exit', release);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const handler = () => { release(); process.exit(code); };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
  try {
    fs.writeFileSync(descriptor, `${action}; pid ${process.pid}; ${new Date().toISOString()}\n`);
    clearInterruptedWrites();
    // D1 serializes clients across independent clones and machines.
    if (where) {
      maintenanceQuery(where, `CREATE TABLE IF NOT EXISTS catalog_omissions (member_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS catalog_maintenance (slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL, started TEXT NOT NULL)`);
      // The insert might commit even if its response is lost. Release only our token.
      storeToken = randomUUID();
      const rows = maintenanceQuery(where, `INSERT INTO catalog_maintenance(slot, token, started) VALUES (1, '${storeToken}', CURRENT_TIMESTAMP)
        ON CONFLICT(slot) DO NOTHING RETURNING token`);
      if (rows.length !== 1 || rows[0]?.token !== storeToken) {
        if (!rows.length) storeToken = null;
        throw new Error('Another catalog maintenance command holds the D1 lock.');
      }
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}
