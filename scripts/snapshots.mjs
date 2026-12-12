import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { withPrivateFile } from './atomic-write.mjs';

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && value.length > 0 && !value.includes('|') && value.trim() === value;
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
    const scores = JSON.parse(readFileSync(file, 'utf8'));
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

export function snapshotStore(where) {
  const kv = (...args) => execFileSync('npx', ['wrangler', 'kv', 'key', ...args, '--binding', 'DIRECTORY', where], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  function read(key = 'directory') {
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
    return parseSnapshot(text);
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
    withPrivateFile(text, file => kv('put', key, '--path', file));
    if (JSON.stringify(read(key)) !== text) throw new Error(`KV did not verify the replacement of "${key}".`);
  }
  return { read, backups, write };
}
