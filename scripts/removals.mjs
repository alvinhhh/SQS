// Makes members' removals permanent in a copy of the directory.
//
// When a member removes their age, school year or location on the site, the site stops showing
// it at once and keeps a record of the removal (in D1, with their additions). This is what then
// deletes the words themselves: from the stored directory, from its backups and from the working
// copy on this computer. data.mjs runs it on every pull and push, and `npm run data:removals`
// runs it on its own.
//
// For each person with removals, their entry is rewritten:
//   - the intro loses the words that stated what was removed;
//   - "age" and "location" are emptied if those were removed;
//   - "cuts" (the labels, which quote the removed words) is dropped;
//   - what can still be removed later is kept as "texts": the intro as it would read with each
//     remaining combination gone too.
// The record of the removal stays where it is, so a later sync cannot bring the words back.
import { execFileSync } from 'node:child_process';
import { HIDEABLE, hideableOn, introWithout } from '../public-view.js';
import { combinations } from './cuts.mjs';

// removals: Map of Discord id -> kinds removed. Changes `doc` in place and returns how many
// entries it rewrote.
export function applyRemovals(doc, removals) {
  let rewritten = 0;
  if (!doc || !Array.isArray(doc.students) || !removals || !removals.size) return rewritten;
  for (const student of doc.students) {
    if (!student) continue;
    const gone = HIDEABLE.filter((kind) => (removals.get(student.id) || []).includes(kind));
    // Only what the entry still holds needs doing. (selectedIntro is not part of the stored copy.)
    const stored = { ...student, selectedIntro: undefined };
    const holds = hideableOn(stored);
    const due = gone.filter((kind) => holds.includes(kind));
    if (!due.length) continue;

    const remaining = holds.filter((kind) => !gone.includes(kind) && labelled(student, kind));
    const texts = {};
    for (const together of combinations(remaining)) texts[together.join('+')] = introWithout(stored, [...due, ...together]);
    student.intro = introWithout(stored, due);
    if (due.includes('age')) student.age = null;
    if (due.includes('grade')) delete student.grade;
    if (due.includes('location')) student.location = null;
    delete student.cuts;
    if (Object.keys(texts).length) student.texts = texts; else delete student.texts;
    rewritten++;
  }
  return rewritten;
}

// Whether the words for a kind are marked, so that it could be taken out of the intro later.
function labelled(student, kind) {
  return Boolean((student.cuts && Array.isArray(student.cuts[kind]) && student.cuts[kind].length)
    || (student.texts && typeof student.texts[kind] === 'string'));
}

// Reads `wrangler d1 execute --json` output for "SELECT member_id, hide FROM additions ..." into
// the Map that applyRemovals takes. An unreadable choice counts as everything removed.
export function removalsFrom(output) {
  const removals = new Map();
  const text = String(output || '').trim();
  if (!text) return removals;
  const parsed = JSON.parse(text);
  const rows = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((part) => (part && part.results) || []);
  for (const row of rows) {
    let kinds;
    try { kinds = JSON.parse(row.hide); } catch { kinds = HIDEABLE; }
    if (!Array.isArray(kinds)) kinds = HIDEABLE;
    kinds = HIDEABLE.filter((kind) => kinds.includes(kind));
    if (row.member_id && kinds.length) removals.set(String(row.member_id), kinds);
  }
  return removals;
}

// What members have removed from their own entries, as a Map of Discord id -> kinds. It is kept
// in D1 with their additions. where: '--remote' or '--local'. If it cannot be read this throws, and
// nothing should go ahead: a copy made without it could carry words someone asked to have deleted.
export function readRemovals(where) {
  let output;
  try {
    output = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', where, '--json', '--command', "SELECT member_id, hide FROM additions WHERE hide != '[]'"], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const said = String(error.stderr) + String(error.stdout);
    if (/no such (table|column)/i.test(said)) return new Map();   // nobody has added or removed anything yet
    throw new Error('Could not read what members have removed, so nothing was changed:\n' + (error.stderr || error.message));
  }
  try {
    return removalsFrom(output);
  } catch (error) {
    throw new Error(`Could not read what members have removed, so nothing was changed: ${error.message}`);
  }
}
