// Moves the directory between Workers KV (what the live site reads) and
// private/directory.json (a local working copy that git ignores).
//
//   npm run data:pull       KV -> private/directory.json
//   npm run data:push       private/directory.json -> KV, after checking it and backing up what was there
//   npm run data:removals   deletes what members have removed (age, school year, location) from the
//                           stored directory and every backup of it. Pull and push do this as well,
//                           for the copy they handle.
//
// Add "-- --local" to use the local store that `npm run dev` reads instead of production.
import { MATCH_REASONS } from '../match-reasons.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { acquireMaintenanceLock, readChosenSubjects, readOmissions, readSavedMessages } from './maintenance-lock.mjs';
import { withoutOmissions } from '../omissions.js';
import { coverageOf, coverageProblems } from './coverage.mjs';
import { cutProblems } from './cuts.mjs';
import { applyRemovals, readRemovals as removalsIn } from './removals.mjs';

const FILE = 'private/directory.json';
const [command, ...flags] = process.argv.slice(2);
const where = flags.includes('--local') ? '--local' : '--remote';
const readRemovals = () => removalsIn(where);

function kv(...args) {
  return execFileSync('npx', ['wrangler', 'kv', 'key', ...args, '--binding', 'DIRECTORY', where], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// The stored directory as text, or null when nothing has been stored yet.
function readStored() {
  let text;
  try {
    text = kv('get', 'directory', '--text');
  } catch (error) {
    if (/not found/i.test(String(error.stderr) + String(error.stdout))) return null;
    throw new Error('Could not read from KV:\n' + (error.stderr || error.message));
  }
  try {
    JSON.parse(text);
    return text;
  } catch (error) {
    throw new Error(`The existing directory in KV is not readable as JSON. Nothing was changed: ${error.message}`);
  }
}

function problemsIn(directory) {
  if (!directory || !Array.isArray(directory.students)) return ['"students" must be a list'];
  const problems = [];
  const channelUrl = directory.source && directory.source.channelUrl;
  if (channelUrl && !/^https:\/\/discord\.com\/channels\/\d+\/\d+\/?$/.test(channelUrl)) {
    problems.push('"source.channelUrl" must look like https://discord.com/channels/<server id>/<channel id>');
  }
  const seen = new Set();
  const everyId = new Set(directory.students.map((student) => student && student.id));
  for (const id of Object.keys(directory.messageMatches || {})) {
    if (!/^\d+$/.test(id) || everyId.has(id)) problems.push('Invalid saved-message ranking owner');
    everyId.add(id);
  }
  for (const [id, matches] of Object.entries(directory.messageMatches || {})) {
    if (!Array.isArray(matches) || new Set(matches).size !== matches.length || matches.some(peer => !everyId.has(peer) || peer === id)) {
      problems.push('Invalid saved-message ranking');
    }
  }
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  function validateReasons(reasons, matches) {
    if (!record(reasons) || Object.entries(reasons).some(([id, label]) =>
      !Array.isArray(matches) || !matches.includes(id) || !MATCH_REASONS.includes(label))) problems.push('Invalid match reasons');
  }
  if (directory.messageMatchReasons !== undefined) {
    if (!record(directory.messageMatchReasons)) problems.push('Invalid saved-message reason map');
    else for (const [id, reasons] of Object.entries(directory.messageMatchReasons)) {
      if (!Object.hasOwn(directory.messageMatches || {}, id)) problems.push('Invalid saved-message reason owner');
      validateReasons(reasons, directory.messageMatches?.[id]);
    }
  }
  directory.students.forEach((student, index) => {
    const who = `students[${index}]${student && student.name ? ` (${student.name})` : ''}`;
    if (!student || typeof student !== 'object') return problems.push(`${who}: not an object`);
    if (student.matchReasons !== undefined) validateReasons(student.matchReasons, student.matches);
    for (const field of ['id', 'name', 'intro']) {
      if (typeof student[field] !== 'string' || !student[field].trim()) problems.push(`${who}: "${field}" is missing`);
    }
    if (seen.has(student.id)) problems.push(`${who}: id "${student.id}" appears twice`);
    seen.add(student.id);
    if (student.age != null && !(Number.isInteger(student.age) && student.age > 0 && student.age < 120)) {
      problems.push(`${who}: "age" must be a whole number or null`);
    }
    if (!Array.isArray(student.subjects) || student.subjects.some((subject) => typeof subject !== 'string')) {
      problems.push(`${who}: "subjects" must be a list of strings`);
    } else if (!directory.demo && student.subjects.length > 4) {
      problems.push(`${who}: give up to 4 subject tags (has ${student.subjects.length})`);
    }
    for (const link of student.links || []) {
      if (!link || !/^https?:\/\//i.test(link.url || '')) problems.push(`${who}: every link needs an http(s) "url"`);
    }
    for (const item of student.contact || []) {
      if (!item || typeof item.value !== 'string' || !item.value) problems.push(`${who}: every contact needs a "value"`);
    }
    if (Array.isArray(student.matches) && new Set(student.matches).size !== student.matches.length) {
      problems.push(`${who}: "matches" contains duplicate ids`);
    }
    for (const match of student.matches || []) {
      if (typeof match !== 'string' || !everyId.has(match) || match === student.id) {
        problems.push(`${who}: "matches" must list the ids of other people in the file`);
        break;
      }
    }
    if (student.badge != null && (typeof student.badge !== 'string' || !student.badge.trim() || student.badge.length > 40)) {
      problems.push(`${who}: "badge" must be a short label of at most 40 characters`);
    }
    const ids = student.messageIds;
    if (ids != null && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string' && /^\d+$/.test(id)))) {
      problems.push(`${who}: "messageIds" must be a list of Discord message ids, as strings`);
    }
    problems.push(...cutProblems(student, who, Boolean(directory.demo)));
  });
  return problems;
}

if (['pull', 'push', 'removals'].includes(command)) acquireMaintenanceLock(`data ${command}`, where);
if (command === 'pull') {
  const stored = readStored();
  if (!stored) {
    console.log('Nothing is stored yet, so there is nothing to pull. The site is showing public/demo.json.');
    process.exit(0);
  }
  mkdirSync('private', { recursive: true });
  const pulled = withoutOmissions(JSON.parse(stored), readOmissions(where));
  // The working copy never holds what a member has removed, so nothing made from it can either.
  const rewritten = applyRemovals(pulled, readRemovals());
  writeFileSync(FILE, JSON.stringify(pulled, null, 2) + '\n');
  console.log(`Pulled ${pulled.students.length} students into ${FILE}${rewritten ? `, deleting what ${rewritten} of them removed from their entr${rewritten === 1 ? 'y' : 'ies'}` : ''}`);
} else if (command === 'push') {
  let directory;
  try {
    directory = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (error) {
    console.error(`Could not read ${FILE}: ${error.message}`);
    process.exit(1);
  }
  // What members removed since this copy was made is deleted from it before anything else.
  const removals = readRemovals();
  const previous = readStored();
  const excluded = [...readOmissions(where), ...(previous ? JSON.parse(previous).optOut || [] : []), ...(directory.optOut || [])];
  const scrubbed = withoutOmissions(directory, excluded);
  const hadOmissions = scrubbed !== directory;
  directory = scrubbed;
  const rewritten = applyRemovals(directory, removals);
  if (rewritten || hadOmissions) {
    writeFileSync(FILE, JSON.stringify(directory, null, 2) + '\n');
    console.log('Applied current erasures to the working copy.');
  }
  const problems = problemsIn(directory);
  const rankedDoc = (doc) => Boolean(doc && (
    (Array.isArray(doc.students) && doc.students.some((student) => Array.isArray(student?.matches) && student.matches.length > 0))
    || Object.keys(doc.messageMatches || {}).length > 0
  ));
  const previousDoc = previous ? JSON.parse(previous) : null;
  let coverage = null;
  if (!directory.demo && (rankedDoc(directory) || rankedDoc(previousDoc))) {
    coverage = coverageOf(directory, readSavedMessages(where), readChosenSubjects(where));
    problems.push(...coverageProblems(coverage, { strictShort: false }));
  }
  if (problems.length) {
    console.error(`Not pushed. Fix these in ${FILE} first:\n- ` + problems.join('\n- '));
    process.exit(1);
  }

  if (where === '--remote' && (directory.demo || directory.students.some((student) => String(student.id).startsWith('demo-')))) {
    console.error(`Not pushed. ${FILE} holds demo entries, and with demo data the site treats the first entry as the viewer's own. Real data only.`);
    process.exit(1);
  }
  if (where === '--remote') {
    const unstable = directory.students.filter((student) => !/^\d+$/.test(String(student.id || '')));
    if (unstable.length) {
      console.error(`Not pushed. ${unstable.length} entr${unstable.length === 1 ? 'y does' : 'ies do'} not have a stable numeric Discord id. Link them before publishing.`);
      process.exit(1);
    }
  }

  if (previous && JSON.stringify(JSON.parse(previous)) !== JSON.stringify(directory)) {
    const backupKey = 'backup:' + new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const backupFile = 'private/.previous.json';
    // The backup must not keep what the new version no longer has because a member removed it.
    const earlier = withoutOmissions(JSON.parse(previous), excluded);
    applyRemovals(earlier, removals);
    writeFileSync(backupFile, JSON.stringify(earlier));
    try {
      kv('put', backupKey, '--path', backupFile);
    } finally {
      rmSync(backupFile, { force: true });
    }
    console.log(`Kept the previous version as "${backupKey}"`);
  }
  kv('put', 'directory', '--path', FILE);
  console.log(`Pushed ${directory.students.length} ${directory.students.length === 1 ? 'student' : 'students'} (${where.slice(2)})`);
  if (coverage) {
    console.log(coverage.summary);
    if (coverage.short.length) {
      console.warn(`Warning: ${coverage.short.length} member${coverage.short.length === 1 ? ' has' : 's have'} fewer than ${coverage.expected} matches (${coverage.short.map((item) => `${item.id}:${item.count}`).join(', ')})`);
    }
  }
} else if (command === 'check') {
  const stored = readStored();
  if (!stored) {
    console.log('Nothing is stored yet.');
    process.exit(0);
  }
  const live = withoutOmissions(JSON.parse(stored), readOmissions(where));
  const report = coverageOf(live, readSavedMessages(where), readChosenSubjects(where));
  console.log(report.summary);
  const issues = coverageProblems(report);
  if (issues.length) {
    console.error('Coverage check failed:\n- ' + issues.join('\n- '));
    process.exit(1);
  }
} else if (command === 'removals') {
  const removals = readRemovals();
  const excluded = readOmissions(where);
  const rewrite = (key, text) => {
    const original = JSON.parse(text);
    const doc = withoutOmissions(original, excluded);
    const rewritten = applyRemovals(doc, removals);
    if (!rewritten && doc === original) return 0;
    const file = 'private/.removals.json';
    mkdirSync('private', { recursive: true });
    writeFileSync(file, JSON.stringify(doc));
    try {
      kv('put', key, '--path', file);
    } finally {
      rmSync(file, { force: true });
    }
    return rewritten || 1;
  };
  const stored = readStored();
  const live = stored ? rewrite('directory', stored) : 0;
  let backups = 0;
  const unreadable = [];
  for (const { name } of JSON.parse(kv('list', '--prefix', 'backup:'))) {
    try {
      if (rewrite(name, kv('get', name, '--text'))) backups++;
    } catch (error) {
      unreadable.push(name);
    }
  }
  // The working copy on this computer, if there is one.
  let local = 0;
  try {
    const original = JSON.parse(readFileSync(FILE, 'utf8'));
    const copy = withoutOmissions(original, excluded);
    local = applyRemovals(copy, removals);
    if (local || copy !== original) writeFileSync(FILE, JSON.stringify(copy, null, 2) + '\n');
  } catch {
    // No working copy, or not readable: nothing to rewrite here.
  }
  console.log(`${removals.size} member${removals.size === 1 ? ' has' : 's have'} removed something. Rewrote ${live} entr${live === 1 ? 'y' : 'ies'} in the stored directory, ${backups} backup${backups === 1 ? '' : 's'}, and ${local} entr${local === 1 ? 'y' : 'ies'} in ${FILE}.`);
  if (unreadable.length) {
    console.error(`These backups could not be read or rewritten. Check them by hand:\n- ` + unreadable.join('\n- '));
    process.exit(1);
  }
} else {
  console.error('Usage: node scripts/data.mjs <pull|push|check|removals> [--local]');
  process.exit(1);
}
