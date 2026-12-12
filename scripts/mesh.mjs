// Works out, for every person, who they are most likely to want to meet, using the Jev API
// (TypeSafe AI). The site then shows each signed-in member those people first.
//
//   npm run data:mesh                       ranks private/directory.json
//   npm run data:mesh -- public/demo.json   ranks any other file with the same shape
//   npm run data:mesh -- --retag            also reviews bulk subject tags
//   npm run data:mesh -- --dry-run          only says how many pairs it would score
//
// Needs TYPESAFE_API_KEY, in the environment or in a .env file next to package.json.
//
// Jev receives the subject tags and eligible introduction text for each pair, labelled only
// "first" and "second". Names, handles, ages, locations, links and contact details are not sent
// as fields (an intro can of course mention them).
//
// Every pair is scored once. Answers are kept in private/ (which git ignores), so later runs only
// pay for pairs where somebody is new or has changed their intro.
import { fingerprint, pairKey, validAnswer } from './score-cache.mjs';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { atomicWrite } from './atomic-write.mjs';
import { parseSnapshot, readScores, writeScores } from './snapshots.mjs';
import { basename, resolve } from 'node:path';
import { acquireMaintenanceLock, readChosenSubjects, readOmissions, readSavedMessages } from './maintenance-lock.mjs';
import { withoutOmissions } from '../omissions.js';
import { coverageOf, coverageProblems } from './coverage.mjs';
import { applyRemovals, readRemovals } from './removals.mjs';
import { includeMessages, retagStudents, withChosenSubjects } from '../catalog-storage.js';
import { rolesFor } from '../roles.js';
import { rankMatches } from './match-score.mjs';
import { JEV_MODEL, JEV_URL, jevBody, jevAnswers } from '../jev.js';

const API_URL = process.env.TYPESAFE_API_URL || JEV_URL;
const MODEL = process.env.JEV_MODEL || JEV_MODEL;
const KEEP = 25;        // how many people to rank for each person
const FLOOR = 0.12;     // below this there is nothing connecting two people, so no ranking at all
const PARALLEL = 8;     // requests in flight at once
// ---------- setup ----------

if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && !(match[1] in process.env)) process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const file = args.find((arg) => !arg.startsWith('--')) || 'private/directory.json';
const realDirectory = resolve(file) === resolve('private/directory.json');
if (!dryRun) acquireMaintenanceLock('matching', realDirectory ? '--remote' : null);
// Answers are kept per ranked file, so ranking the demo data never discards the real ones.
const CACHE_FILE = realDirectory ? 'private/mesh-scores.json' : `private/mesh-scores.${basename(file, '.json')}.json`;

let directory;
try {
  directory = parseSnapshot(readFileSync(file, 'utf8'));
} catch (error) {
  console.error(`Could not read ${file}: ${error.message}`);
  process.exit(1);
}
// Nothing a member has removed from their entry is sent for scoring: it is deleted from the
// working copy first. (Only for the real directory; other files have no members behind them.)
if (realDirectory) {
  let rewritten = 0;
  try {
    const original = directory;
    directory = withoutOmissions(original, readOmissions('--remote'));
    rewritten = applyRemovals(directory, readRemovals('--remote')) || Number(directory !== original);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (rewritten && !dryRun) {
    atomicWrite(file, JSON.stringify(directory, null, 2) + '\n');
    console.log(`Deleted what ${rewritten} member${rewritten === 1 ? '' : 's'} removed from their entr${rewritten === 1 ? 'y' : 'ies'} before scoring.`);
  }
}
// Tags a member chose for their own entry are theirs: re-tagging leaves them alone, and they are
// the tags sent for scoring.
const chosen = realDirectory ? readChosenSubjects('--remote') : new Map();
if (args.includes('--retag')) {
  const changed = retagStudents(directory.students, chosen);
  const own = directory.students.filter((member) => chosen.has(member.id)).length;
  console.log(`Reviewed ${directory.students.length - own} bulk introductions (${own} members chose their own tags). ${changed} tag sets changed.`);
}
const messages = realDirectory ? readSavedMessages('--remote') : [];
const roster = withChosenSubjects(includeMessages(directory, messages), chosen);
const optOut = new Set(directory.optOut || []);
const roles = rolesFor(process.env);
const people = (roster.students || []).filter((s) => s && s.id && !optOut.has(s.id) && !optOut.has(s.discord));

const cache = readScores(CACHE_FILE);
// Every unordered pair once, always with the smaller id as "first" so the saved answer is stable.
const todo = [];
const current = new Set();
for (let i = 0; i < people.length; i++) {
  for (let j = i + 1; j < people.length; j++) {
    const [a, b] = people[i].id < people[j].id ? [people[i], people[j]] : [people[j], people[i]];
    const key = pairKey(a, b), print = fingerprint(a, b);
    current.add(key);
    if (!validAnswer(cache[key], print)) todo.push({ a, b, key, print });
  }
}
console.log(`${people.length} people, ${current.size} pairs: ${todo.length} to score, ${current.size - todo.length} already scored.`);
if (dryRun) process.exit(0);

if (todo.length && !process.env.TYPESAFE_API_KEY) {
  console.error('TYPESAFE_API_KEY is not set. Put it in .env (which git ignores) or in the environment.');
  process.exit(1);
}

// ---------- asking Jev ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let tokens = 0;

async function askAbout(pair) {
  const body = jevBody(pair.a, pair.b, MODEL);
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetch(API_URL, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (attempt >= 5) throw new Error(`Could not reach Jev: ${error.message}`);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      if (attempt >= 5) throw new Error(`Jev kept answering ${response.status}.`);
      const wait = Number(response.headers.get('Retry-After')) * 1000 || 500 * 2 ** attempt;
      await sleep(Math.min(wait, 60_000));
      continue;
    }
    if (!response.ok) {
      throw new Error(`Jev answered ${response.status}.`);
    }
    const reply = await response.json();
    tokens += (reply.usage && reply.usage.input_tokens) || 0;
    return jevAnswers(reply);
  }
}

function saveCache() {
  mkdirSync('private', { recursive: true });
  writeScores(CACHE_FILE, cache);
}

let nextPair = 0;
let done = 0;
let failure = null;
async function worker() {
  while (nextPair < todo.length && !failure) {
    const pair = todo[nextPair++];
    try {
      cache[pair.key] = { print: pair.print, ...(await askAbout(pair)) };
    } catch (error) {
      failure = error;
      return;
    }
    done++;
    if (done % 200 === 0) {
      try { saveCache(); } catch (error) { failure = error; return; }
      console.log(`  ${done} scored, ${todo.length - done} to go`);
    }
  }
}
await Promise.all(Array.from({ length: PARALLEL }, worker));
if (failure) {
  if (done) saveCache();
  console.error(`Stopped after ${done} pairs: ${failure.message}\nNothing was written to ${file}. Answers so far are kept, so a rerun picks up where this stopped.`);
  process.exit(1);
}

// ---------- ranking ----------

// Drop saved answers for pairs that no longer exist, then give each person their ranking.
let pruned = false;
for (const key of Object.keys(cache)) {
  if (current.has(key)) continue;
  delete cache[key];
  pruned = true;
}
if (pruned || done % 200 || !existsSync(CACHE_FILE) || (statSync(CACHE_FILE).mode & 0o077)) saveCache();

// How much "me" is likely to want to meet "other". The saved answer calls the smaller id "first".
const rankings = rankMatches(people, (me, other) =>
  cache[me.id < other.id ? pairKey(me, other) : pairKey(other, me)], roles, { floor: FLOOR, keep: KEEP });
const bulk = new Map(directory.students.map(person => [person.id, person]));
const messageMatches = {};
const messageMatchReasons = {};
let withMatches = 0;
for (const [id, row] of rankings) {
  const matches = row.map(entry => entry.id);
  const matchReasons = Object.fromEntries(row.filter(entry => entry.reason).map(entry => [entry.id, entry.reason]));
  if (bulk.has(id)) Object.assign(bulk.get(id), { matches, matchReasons });
  else {
    messageMatches[id] = matches;
    messageMatchReasons[id] = matchReasons;
  }
  if (matches.length) withMatches++;
}
if (Object.keys(messageMatches).length) Object.assign(directory, { messageMatches, messageMatchReasons });
else {
  delete directory.messageMatches;
  delete directory.messageMatchReasons;
}
atomicWrite(file, JSON.stringify(directory, null, 2) + '\n', realDirectory ? 0o600 : statSync(file).mode & 0o777);
console.log(`Scored ${done} pairs${tokens ? ` using ${tokens.toLocaleString('en-US')} input tokens` : ''}. ${withMatches} of ${people.length} people now have a ranking, written to ${file}.`);
if (realDirectory) {
  const report = coverageOf(directory, messages, chosen, { target: KEEP });
  console.log(report.summary);
  const issues = coverageProblems(report, { strictShort: false });
  if (report.short.length) {
    console.warn(`Note: ${report.short.length} member${report.short.length === 1 ? ' has' : 's have'} fewer than ${report.expected} matches above the ${FLOOR} score floor (${report.short.map((item) => `${item.id}:${item.count}`).join(', ')}).`);
  }
  if (issues.length) {
    console.error('Warning — refresh coverage incomplete:\n- ' + issues.join('\n- '));
    process.exitCode = 1;
  }
}
