import { baseDirectory } from './directory-store.js';
import { chosenSubjects, includeMessages, savedSubjectReview, selectedBatches, selectedMessagesQuery, withChosenSubjects } from './catalog-storage.js';
import { readBatch } from './d1-reads.js';
import { subjectNames, MAX_SUBJECTS } from './introduction-fields.js';
import { matchProfile } from './scripts/match-score.mjs';
import { JEV_URL, jevAnswers, jevBody, subjectAnswers, subjectBody } from './jev.js';
import { digest, matchMatrix, overlayKey, rankingOverlay } from './match-matrix.js';
import { validMemberId, withoutOmissions } from './omissions.js';
import { introWithout, storedHide } from './public-view.js';
import { rolesFor } from './roles.js';

// The outbox is written in the same D1 transaction as the Discord selection.
// Many quick saves can share a pass: a pass always considers the entire roster.
export function enqueueMatches(db, id, message, bulk) {
  return db.prepare(`INSERT OR REPLACE INTO catalog_meta (key, value)
    SELECT 'match_pending', lower(hex(randomblob(16)))
    WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
      AND NOT EXISTS (SELECT 1 FROM additions WHERE member_id = ? AND hide IS NOT '[]')
      AND (? OR EXISTS (SELECT 1 FROM catalog_messages WHERE member_id = ? AND message_id = ?))`)
    .bind(id, id, Number(bulk), id, message);
}

const pending = "SELECT value FROM catalog_meta WHERE key = 'match_pending'";
export async function wakeMatches(env, checkPending = false) {
  if (!env.MATCH_REFRESH) return;
  if (checkPending && !await env.DB.prepare(pending).first()) return;
  const jobs = env.MATCH_REFRESH;
  const response = await jobs.get(jobs.idFromName('catalog')).fetch('https://matching.internal/wake', { method: 'POST' });
  if (!response.ok) throw new Error('Could not schedule matching.');
}

const revision = "SELECT value FROM catalog_meta WHERE key = 'roster_revision'";
const unlocked = 'NOT EXISTS (SELECT 1 FROM catalog_maintenance WHERE slot = 1)';
const current = `(${revision}) = ? AND (${pending}) = ? AND ${unlocked}`;
const BATCH = 24;
const CONCURRENCY = 4;

export function matchingRoster(doc, messages, omissions, subjects, removals) {
  if (doc.demo || new Set(doc.students.map(person => person.id)).size !== doc.students.length ||
      [...messages, ...omissions, ...subjects, ...removals].some(row => !validMemberId(row.member_id))) {
    throw new Error('Invalid matching inputs.');
  }
  const choices = new Map(removals.map(row => [row.member_id, storedHide(row.hide)]));
  const base = withoutOmissions(doc, omissions.map(row => row.member_id));
  const members = withChosenSubjects(includeMessages(base, messages), chosenSubjects(subjects));
  const excluded = new Set(members.optOut || []);
  return members.students.filter(person => !excluded.has(person.id) && !excluded.has(person.discord)).map(person => {
    // A selected message has no redaction labels. Never use any of it if
    // a privacy choice exists, even when parsing that choice failed.
    const hides = choices.get(person.id);
    if (!hides) return person;
    const safe = { ...person, selectedIntro: undefined, privateSelection: true };
    safe.intro = introWithout(safe, hides);
    return safe;
  });
}

async function askJev(body, key) {
  const response = await fetch(JEV_URL, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    const wait = Math.min(3600, Number(response.headers.get('Retry-After')) || 0);
    throw Object.assign(new Error('Jev request failed.'), { wait, status: response.status });
  }
  return response.json();
}

async function score({ a, b, fill }, key) {
  fill(jevAnswers(await askJev(jevBody(a, b), key)));
}

// Review only pending, visible message sets. Keep previously reviewed labels
// and never write member_subjects, including when the member chose zero tags.
async function reviewOne(db, base, messages, people, subjects, guard, key) {
  const owned = new Set(subjects.map(row => row.member_id));
  const visible = new Map(people.map(person => [person.id, person]));
  const bulk = new Map(base.students.map(person => [person.id, person]));
  for (const [id, batch] of selectedBatches(base, messages)) {
    const person = visible.get(id);
    if (!person || person.privateSelection !== false || owned.has(id) || savedSubjectReview(batch) !== null) continue;
    if (!await db.prepare(`SELECT 1 AS ok WHERE ${current}`).bind(...guard).first()) return true;
    const earlier = savedSubjectReview(batch.slice(0, -1)) || bulk.get(id)?.subjects || [];
    const intro = matchProfile(person).intro;
    const suggestions = earlier.length >= MAX_SUBJECTS || !intro ? [] :
      subjectAnswers(await askJev(subjectBody(intro, subjectNames), key), subjectNames);
    const labels = [...new Set([...earlier, ...suggestions])].slice(0, MAX_SUBJECTS);
    const review = JSON.stringify({ messages: batch.map(row => row.message_id), subjects: labels, source: 'jev' });
    // Updating the review rotates the roster revision. Start the next pass
    // from a fresh snapshot so every score uses the actual published tags.
    await db.prepare(`UPDATE catalog_messages SET tag_review = ?
      WHERE member_id = ? AND message_id = ? AND ${current}
        AND NOT EXISTS (SELECT 1 FROM member_subjects WHERE member_id = ?)
        AND NOT EXISTS (SELECT 1 FROM additions WHERE member_id = ? AND hide IS NOT '[]')`)
      .bind(review, id, batch.at(-1).message_id, ...guard, id, id).run();
    return true;
  }
  return false;
}


// Split large imports below D1's bound-value limit. The entire publication
// (including the pending flag) is one transaction, even for a large roster.
function chunks(rows) {
  const result = [];
  let group = [], length = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length + 1;
    if (group.length && length + size > 512_000) {
      result.push(JSON.stringify(group));
      group = []; length = 0;
    }
    group.push(row);
    length += size;
  }
  if (group.length) result.push(JSON.stringify(group));
  return result;
}

// A warm Durable Object can keep the matrix between consecutive alarms.
// Revoke the reference before awaiting anything. A restart, concurrent
// save or privacy edit always falls back to the durable checkpoint.
export async function refreshMatches(env, state = {}) {
  const db = env.DB;
  const prior = state.active;
  delete state.active;
  const job = await db.prepare(`SELECT value, (${revision}) AS stamp, ${unlocked} AS ready
    FROM catalog_meta WHERE key = 'match_pending'`).first();
  if (!job) return { done: true };
  if (!job.ready) return { wait: 15 };
  if (!env.TYPESAFE_API_KEY) throw new Error('Matching is not configured.');
  const base = await baseDirectory(null, env);
  if (!base.complete) throw new Error('Incomplete matching roster.');
  const { stamp } = job;
  if (!/^[a-f0-9]{32}$/.test(stamp)) throw new Error('Missing roster revision.');
  const guard = [stamp, job.value];
  let matrix, size;
  if (prior && prior.version === base.fingerprint && prior.stamp === stamp && prior.ticket === job.value) {
    ({ matrix, size } = prior);
  } else {
    const [meta, messages, omissions, chosen, hidden] = await readBatch(db, [
      db.prepare(`SELECT 1 WHERE ${current}`).bind(...guard),
      db.prepare(selectedMessagesQuery),
      db.prepare('SELECT member_id FROM catalog_omissions'),
      db.prepare('SELECT member_id, subjects FROM member_subjects'),
      db.prepare("SELECT member_id, hide FROM additions WHERE hide IS NOT '[]'"),
    ]);
    if (!meta.results.length) return { wait: 1 };
    const people = matchingRoster(base.doc, messages.results, omissions.results, chosen.results, hidden.results);
    if (await reviewOne(db, base.doc, messages.results, people, chosen.results, guard, env.TYPESAFE_API_KEY)) return { wait: 1 };
    // Review writes change the input. Load the quadratic cache only once
    // the subjects are final, and keep a durable checkpoint after each batch.
    const [scores] = await readBatch(db, [db.prepare('SELECT slot, marker, data FROM match_scores ORDER BY slot')]);
    matrix = await matchMatrix(people, scores.results);
    size = people.length;
  }
  const gaps = matrix.gaps();
  let error;
  for (let count = 0; count < BATCH && !error; count += CONCURRENCY) {
    const group = [];
    for (let i = 0; i < CONCURRENCY; i++) {
      const next = gaps.next();
      if (next.done) break;
      group.push(next.value);
    }
    if (!group.length) break;
    // Don't continue sending an older view after a concurrent save or removal.
    if (!await db.prepare(`SELECT 1 AS ok WHERE ${current}`).bind(...guard).first()) return { wait: 1 };
    const results = await Promise.allSettled(group.map(pair => score(pair, env.TYPESAFE_API_KEY)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) error = failed.reason || new Error('Missing score.');
  }

  const writes = [
    db.prepare(`DELETE FROM match_scores WHERE slot >= ? AND ${current}`).bind(size, ...guard),
    ...chunks(matrix.changes()).map(data => db.prepare(`INSERT OR REPLACE INTO match_scores(slot, marker, data)
      SELECT value->>'slot', value->>'marker', value->>'data' FROM json_each(?) WHERE ${current}`).bind(data, ...guard)),
  ];
  const complete = !error && gaps.next().done;
  if (complete) {
    // The overlay only applies to this exact bulk directory. It can never
    // overwrite a manual directory push, an edit, or a durable erasure.
    if ((await baseDirectory(null, env)).fingerprint !== base.fingerprint) return { wait: 1 };
    const rows = rankingOverlay(base.doc, matrix.rankings(rolesFor(env)));
    const pages = chunks(rows);
    // The request ticket changes on every save. The reader's version must
    // stay stable across a re-sort that has exactly the same results.
    const generation = await digest(pages.join('\n'));
    // Also prune lists that now match the bulk snapshot again.
    writes.push(db.prepare(`DELETE FROM member_matches WHERE ${current}
      AND member_id NOT IN (SELECT value FROM json_each(?))`).bind(...guard, JSON.stringify(rows.map(([id]) => id))));
    for (const data of pages) writes.push(db.prepare(`INSERT INTO member_matches (member_id, directory, items)
      SELECT value->>0, ?, value->1 FROM json_each(?) WHERE ${current}
      ON CONFLICT(member_id) DO UPDATE SET directory=excluded.directory, items=excluded.items
      WHERE directory IS NOT excluded.directory OR items IS NOT excluded.items`).bind(overlayKey(base.fingerprint), data, ...guard));
    writes.push(db.prepare(`INSERT INTO catalog_meta SELECT 'match_generation', ? WHERE ${current}
        ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value`).bind(generation, ...guard),
      db.prepare(`DELETE FROM catalog_meta WHERE key = 'match_pending' AND ${current}`).bind(...guard));
  }
  const written = await db.batch(writes);
  if (written.length !== writes.length || written.some(row => row.success === false)) throw new Error('Match write failed.');
  if (error) throw error;
  if (!complete && written.at(-1).meta.changes > 0) {
    matrix.committed();
    state.active = { version: base.fingerprint, ticket: job.value, stamp, matrix, size };
  }
  return complete && written.at(-1).meta.changes === 1 ? { done: true } : { wait: 1 };
}

// Only the binding inside this Worker can reach the object. Its alarm stores
// scheduling state, never the interaction token or the introductions.
export class MatchRefresher {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    this.progress = {};
  }

  async fetch() {
    const due = Date.now() + 1000;
    const alarm = await this.storage.getAlarm();
    if (!alarm || alarm > due) await this.storage.setAlarm(due);
    return new Response(null, { status: 204 });
  }

  async alarm() {
    try {
      const result = await refreshMatches(this.env, this.progress);
      if (!result.done) await this.storage.setAlarm(Date.now() + result.wait * 1000);
      await this.storage.delete('failures');
    } catch (error) {
      // Never log the request, response, credentials, member data or SQL.
      const failures = Math.min(8, (await this.storage.get('failures') || 0) + 1);
      const wait = Math.max(error?.wait || 0, Math.min(3600, 15 * 2 ** failures));
      await this.storage.put('failures', failures);
      await this.storage.setAlarm(Date.now() + wait * 1000);
      console.error('Automatic matching delayed.', Number(error?.status) || 0, wait);
    }
  }
}
