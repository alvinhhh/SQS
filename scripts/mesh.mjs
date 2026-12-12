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
// Jev receives the subject tags and bulk-imported intro text for each pair, labelled only
// "first" and "second". Names, handles, ages, locations, links and contact details are not sent
// as fields (an intro can of course mention them).
//
// Every pair is scored once. Answers are kept in private/ (which git ignores), so later runs only
// pay for pairs where somebody is new or has changed their intro.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { atomicWrite } from './atomic-write.mjs';
import { parseSnapshot, readScores } from './snapshots.mjs';
import { basename, resolve } from 'node:path';
import { acquireMaintenanceLock, readChosenSubjects, readOmissions, readSavedMessages } from './maintenance-lock.mjs';
import { withoutOmissions } from '../omissions.js';
import { coverageOf, coverageProblems } from './coverage.mjs';
import { applyRemovals, readRemovals } from './removals.mjs';
import { includeMessages, retagStudents, withChosenSubjects } from '../catalog-storage.js';
import { rolesFor } from '../roles.js';
import { matchProfile as profile, rankMatches } from './match-score.mjs';

const API_URL = process.env.TYPESAFE_API_URL || 'https://api.typesafe.ai/v1/systemone';
const MODEL = process.env.JEV_MODEL || 'jev-latest';
const KEEP = 25;        // how many people to rank for each person
const FLOOR = 0.12;     // below this there is nothing connecting two people, so no ranking at all
const PARALLEL = 8;     // requests in flight at once
const RUBRIC = 2;       // bump when the questions below change, so every pair is scored again

// Six questions per pair, one thing each, because Jev judges one dimension at a time.
// Each level describes a situation and carries the worth we give it (0 to 1). Jev returns how
// likely each level is; a pair's value on a question is the worth of its levels weighted by that.
//
// Two of the questions are asked in both directions, because wanting to meet someone is not
// symmetric: A may be exactly who B is looking for while B is not who A asked for.
const level = (worth, text) => ({ worth, text });
const wants = (who, other) => ({
  instructions: `Whether the ${other} person is someone the ${who} person says they want to meet, hear from or work with.`,
  levels: [
    level(0, `The ${who} person does not say what kind of people, topics or help they are looking for.`),
    level(0, `The ${who} person says who or what they want to hear about, and the ${other} person does not fit it.`),
    level(0.5, `The ${other} person loosely fits what the ${who} person says they want to hear about.`),
    level(1, `The ${other} person clearly fits: they do or care about exactly what the ${who} person asks to hear from people about.`),
  ],
});
const helps = (who, other) => ({
  instructions: `Whether the ${other} person could help with what the ${who} person is trying to build, research or learn.`,
  levels: [
    level(0, `Nothing the ${other} person does relates to what the ${who} person is trying to do.`),
    level(0.3, `The ${other} person has general experience that touches what the ${who} person is trying to do.`),
    level(0.75, `The ${other} person has direct experience or skills in the specific thing the ${who} person is building, researching or trying to learn.`),
    level(1, `The ${other} person offers, in their own words, the kind of help, feedback or collaboration the ${who} person asks for.`),
  ],
});
const QUESTIONS = {
  // How specific the overlap is. A shared interest in AI or startups says almost nothing in a
  // group where most people have it, so it sits near the bottom on purpose.
  topic: {
    instructions: 'How specific the overlap is between what the first person and the second person work on or care about.',
    levels: [
      level(0, 'Nothing they mention overlaps.'),
      level(0.1, 'They only share something very common among young builders, such as an interest in AI, startups, coding or building things in general.'),
      level(0.4, 'They work in the same broad field, such as both in robotics or both in biology, but on unrelated problems.'),
      level(0.75, 'They work on related problems in the same field, so each would understand the details of the other\'s work.'),
      level(1, 'They are working on, or absorbed by, the same narrow topic, technique or kind of product.'),
    ],
  },
  firstWants: wants('first', 'second'),
  secondWants: wants('second', 'first'),
  firstHelped: helps('first', 'second'),
  secondHelped: helps('second', 'first'),
  // Something outside their projects that would make talking easy.
  ground: {
    instructions: 'Whether they share a pastime outside their projects, such as a sport, an instrument, a game or a hobby.',
    levels: [
      level(0, 'They mention no pastime or personal interest in common.'),
      level(0.4, 'They mention loosely similar pastimes, such as both playing some sport or both liking music.'),
      level(1, 'They mention the same specific pastime, such as the same sport, the same instrument or the same game.'),
    ],
  },
};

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
const dimensions = Object.keys(QUESTIONS);
function scored(pair) {
  const answer = cache[pair.key];
  return answer?.print === pair.print && dimensions.every(name =>
    Number.isFinite(answer[name]) && answer[name] >= 0 && answer[name] <= 1);
}

const pairKey = (a, b) => `${a.id}|${b.id}`;
const fingerprint = (a, b) =>
  createHash('sha256').update(JSON.stringify([RUBRIC, profile(a), profile(b)])).digest('hex').slice(0, 16);

// Every unordered pair once, always with the smaller id as "first" so the saved answer is stable.
const pairs = [];
for (let i = 0; i < people.length; i++) {
  for (let j = i + 1; j < people.length; j++) {
    const [a, b] = people[i].id < people[j].id ? [people[i], people[j]] : [people[j], people[i]];
    pairs.push({ a, b, key: pairKey(a, b), print: fingerprint(a, b) });
  }
}
const todo = pairs.filter(pair => !scored(pair));
console.log(`${people.length} people, ${pairs.length} pairs: ${todo.length} to score, ${pairs.length - todo.length} already scored.`);
if (dryRun) process.exit(0);

if (todo.length && !process.env.TYPESAFE_API_KEY) {
  console.error('TYPESAFE_API_KEY is not set. Put it in .env (which git ignores) or in the environment.');
  process.exit(1);
}

// ---------- asking Jev ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const questions = Object.fromEntries(Object.entries(QUESTIONS).map(([name, q]) => [
  name, { type: 'score', instructions: q.instructions, criteria: q.levels.map((l) => l.text) },
]));
let tokens = 0;

async function askAbout(pair) {
  const body = JSON.stringify({ model: MODEL, state: { first: profile(pair.a), second: profile(pair.b) }, questions });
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
      throw new Error(`Jev answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const reply = await response.json();
    tokens += (reply.usage && reply.usage.input_tokens) || 0;
    const answers = reply.answers || {};
    const values = {};
    for (const [name, q] of Object.entries(QUESTIONS)) {
      const answer = answers[name];
      if (!Number.isFinite(answer?.score)) throw new Error(`Jev's answer has nothing for "${name}".`);
      const likely = answer.probabilities;
      let value;
      if (likely && Object.keys(likely).length) {
        // The worth of each level, weighted by how likely Jev thinks that level is.
        value = q.levels.reduce((sum, l, i) => sum + l.worth * (Number(likely[i]) || 0), 0);
      } else {
        // No breakdown: read the worth off the returned position on the scale.
        const at = Math.min(q.levels.length - 1, Math.max(0, answer.score));
        const low = Math.floor(at), high = Math.ceil(at);
        value = q.levels[low].worth + (q.levels[high].worth - q.levels[low].worth) * (at - low);
      }
      values[name] = Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
    }
    return values;
  }
}

function saveCache() {
  mkdirSync('private', { recursive: true });
  atomicWrite(CACHE_FILE, JSON.stringify(cache));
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
const current = new Set(pairs.map((pair) => pair.key));
for (const key of Object.keys(cache)) if (!current.has(key)) delete cache[key];
saveCache();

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
