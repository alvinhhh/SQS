import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chosenSubjects } from '../catalog-storage.js';

function lockPath() {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  if (git.status === 0) return join(git.stdout.trim(), 'sqs-catalog-maintenance.lock');
  mkdirSync('private', { recursive: true });
  return resolve('private/.maintenance.lock');
}

export function maintenanceQuery(where, sql) {
  const output = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, '--json', '--command', sql], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  });
  const reply = JSON.parse(output).at(-1);
  if (reply?.success === false || !Array.isArray(reply?.results)) throw new Error('Unexpected maintenance database response.');
  return reply.results;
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
    ? 'SELECT m.*, a.hide AS removed FROM catalog_messages m LEFT JOIN additions a ON a.member_id = m.member_id ORDER BY m.posted, m.message_id'
    : 'SELECT *, NULL AS removed FROM catalog_messages ORDER BY posted, message_id';
  return maintenanceQuery(where, sql);
}

export function readOmissions(where) {
  return maintenanceQuery(where, 'SELECT member_id FROM catalog_omissions ORDER BY member_id').map(row => row.member_id);
}

// Directory pushes and erasures both replace the whole KV document. Only one may run at a time,
// or a process that started from an older copy could restore a deleted entry or opt-out.
export function acquireMaintenanceLock(action, where) {
  const lockFile = lockPath();
  let descriptor;
  try {
    descriptor = openSync(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      let owner = '';
      try { owner = readFileSync(lockFile, 'utf8').trim(); } catch { /* the lock still exists */ }
      throw new Error(`Another directory maintenance command is already running${owner ? ` (${owner})` : ''}. If it was killed, check ${lockFile}.`);
    }
    throw error;
  }

  writeFileSync(descriptor, `${action}; pid ${process.pid}; ${new Date().toISOString()}\n`);
  let released = false;
  let storeToken;
  const signalHandlers = new Map();
  const release = () => {
    if (released) return;
    released = true;
    process.off('exit', release);
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    try { closeSync(descriptor); } catch { /* already closed */ }
    try {
      if (storeToken) {
        maintenanceQuery(where, `DELETE FROM catalog_maintenance WHERE slot = 1 AND token = '${storeToken}'`);
      }
    } catch {
      process.exitCode = 1;
      console.error('Could not release the catalog maintenance lock in D1. Check the lock before retrying.');
    } finally {
      rmSync(lockFile, { force: true });
    }
  };
  process.once('exit', release);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const handler = () => { release(); process.exit(code); };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }
  // The local lock protects shared working files. The D1 row serializes all clients of the
  // same store, including independent clones and machines. A crashed owner fails closed.
  if (where) {
    const token = randomUUID();
    try {
      maintenanceQuery(where, `CREATE TABLE IF NOT EXISTS catalog_omissions (member_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS catalog_maintenance (slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL, started TEXT NOT NULL)`);
      const rows = maintenanceQuery(where, `INSERT INTO catalog_maintenance(slot, token, started) VALUES (1, '${token}', CURRENT_TIMESTAMP)
        ON CONFLICT(slot) DO NOTHING RETURNING token`);
      if (rows[0]?.token !== token) throw new Error('Another catalog maintenance command holds the D1 lock.');
      storeToken = token;
    } catch (error) {
      release();
      throw error;
    }
  }
  return release;
}
