import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { compact, expand, sha256 } from './compact.mjs';
import { decodeScores, encodeScores } from './score-storage.mjs';
import { originalRanking, overlayKey, unpackRanking } from '../match-matrix.js';
import { maintenanceQuery } from './maintenance-lock.mjs';
import { atomicWrite, withPrivateFile } from './atomic-write.mjs';
import { validMemberId as id } from '../omissions.js';

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const ids = values => Array.isArray(values) && values.every(id);
const mapOf = (map, valid) => record(map) && Object.entries(map).every(([owner, value]) => id(owner) && valid(value));

// Maintenance replaces whole snapshots. Refuse incomplete source data rather
// than silently dropping an invalid entry or part of the do-not-list list.
export function parseSnapshot(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new SyntaxError('Invalid directory JSON.'); }
  if (!Array.isArray(doc?.students) || doc.students.some(student =>
    !id(student?.id) || (student.matches !== undefined && !ids(student.matches)) ||
    (student.matchReasons !== undefined && !record(student.matchReasons)) ||
    (student.discord != null && typeof student.discord !== 'string') ||
    (student.intro != null && typeof student.intro !== 'string')) ||
    new Set(doc.students.map(student => student.id)).size !== doc.students.length ||
    (doc.optOut !== undefined && !ids(doc.optOut)) ||
    (doc.demo !== undefined && typeof doc.demo !== 'boolean') ||
    (doc.messageMatches !== undefined && !mapOf(doc.messageMatches, ids)) ||
    (doc.messageMatchReasons !== undefined && !mapOf(doc.messageMatchReasons, record))) {
    throw new SyntaxError('Invalid directory entries, rankings or opt-outs.');
  }
  return doc;
}

export function readScores(file) {
  try {
    const scores = decodeScores(readFileSync(file, 'utf8'));
    if (!record(scores) || Object.keys(scores).some(key => {
      const pair = key.split('|');
      return pair.length !== 2 || !ids(pair) || pair[0] === pair[1];
    })) throw new Error();
    return scores;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Could not read ${file}. The existing score cache was left intact.`);
  }
}

export function writeScores(file, scores) {
  atomicWrite(file, encodeScores(scores));
}

// A manual pull, coverage check or backup sees exactly the published rankings.
// An overlay for an earlier bulk upload must never override a manual push.
function applyPublished(doc, text, where) {
  const exists = maintenanceQuery(where, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='member_matches'");
  if (!exists.length) return doc;
  const key = sha256(text);
  const rows = maintenanceQuery(where, `SELECT member_id, items, directory='${overlayKey(key)}' AS relative
    FROM member_matches WHERE directory IN ('${key}', '${overlayKey(key)}')`);
  return mergePublished(doc, rows);
}

// A missing row inherits the bulk ranking, including for people who were
// added through Discord. An explicit empty row replaces it.
export function mergePublished(doc, rows) {
  if (!rows.length) return doc;
  const members = new Map(doc.students.map(student => [student.id, student]));
  const messages = { ...doc.messageMatches }, reasons = { ...doc.messageMatchReasons };
  for (const row of rows) {
    if (!id(row.member_id)) throw new Error('Invalid published ranking owner.');
    const result = unpackRanking(row.items, row.relative && originalRanking(doc, row.member_id, members));
    const person = members.get(row.member_id);
    if (person) Object.assign(person, result);
    else {
      messages[row.member_id] = result.matches;
      reasons[row.member_id] = result.matchReasons;
    }
  }
  doc.messageMatches = messages;
  doc.messageMatchReasons = reasons;
  return doc;
}

export function snapshotStore(where) {
  const kv = (...args) => execFileSync('npx', ['wrangler', 'kv', 'key', ...args, '--binding', 'DIRECTORY', where], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  function read(key = 'directory', { published = false } = {}) {
    let text;
    try {
      text = kv('get', key, '--text');
    } catch (error) {
      // A missing namespace or misconfigured binding must never look like an empty catalog.
      const message = String(error.stderr || '') + '\n' + String(error.stdout || '');
      if (/^(?:value |key )?not found\s*$/im.test(message) || /\b(?:key|value) not found\b/i.test(message)) return null;
      throw new Error(`Could not read "${key}" from KV.`);
    }
    if (where === '--local' && text.trim() === 'Value not found') return null;
    // Wrangler --text adds a terminal newline. Hash the actual JSON value.
    if (text.endsWith('\n')) text = text.slice(0, -1);
    if (key.startsWith('backup:')) text = expand(text);
    const doc = parseSnapshot(text);
    return published && key === 'directory' ? applyPublished(doc, text, where) : doc;
  }
  function backups() {
    const entries = JSON.parse(kv('list', '--prefix', 'backup:'));
    if (!Array.isArray(entries) || entries.some(entry => typeof entry?.name !== 'string' || !entry.name.startsWith('backup:'))) {
      throw new Error('Unexpected KV backup listing.');
    }
    return entries.map(entry => entry.name);
  }
  function write(key, doc) {
    const text = JSON.stringify(doc);
    const stored = key.startsWith('backup:') ? compact(text) : text;
    const metadata = key === 'directory' ? ['--metadata', JSON.stringify({ sha256: sha256(text) })] : [];
    withPrivateFile(stored, file => kv('put', key, '--path', file, ...metadata));
    if (JSON.stringify(read(key)) !== text) throw new Error(`KV did not verify the replacement of "${key}".`);
  }
  return { read, backups, write };
}
