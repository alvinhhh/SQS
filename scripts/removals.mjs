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
import { HIDEABLE, hideableOn, introWithout, missingLabel, storedHide } from '../public-view.js';
import { validMemberId } from '../omissions.js';
import { maintenanceQuery, maintenanceResults } from './maintenance-lock.mjs';
import { combinations, cutProblems } from './cuts.mjs';

// removals: Map of Discord id -> kinds removed. Changes `doc` in place and returns how many
// entries it rewrote.
export function applyRemovals(doc, removals) {
  let rewritten = 0;
  if (!doc || !Array.isArray(doc.students) || !removals || !removals.size) return rewritten;
  for (const student of doc.students) {
    if (!student) continue;
    const gone = HIDEABLE.filter((kind) => (removals.get(student.id) || []).includes(kind));
    if (!gone.length) continue;
    // Only what the entry still holds needs doing. (selectedIntro is not part of the stored copy.)
    const stored = { ...student, selectedIntro: undefined };
    if (cutProblems(stored, 'Entry', Boolean(doc.demo)).length ||
        (stored.intro && gone.some(kind => missingLabel(stored, kind))) ||
        (stored.age != null && !Number.isInteger(stored.age)) || student.selectedIntro != null) {
      throw new Error('Cannot safely remove words from an entry with invalid redaction labels.');
    }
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
  return Boolean((student.cuts && Array.isArray(student.cuts[kind]))
    || (student.texts && typeof student.texts[kind] === 'string'));
}

// Reads `wrangler d1 execute --json` output for "SELECT member_id, hide FROM additions ..." into
// the Map that applyRemovals takes. An unreadable choice counts as everything removed.
export function removalsFrom(output) {
  return removalsForRows(maintenanceResults(output).flat());
}

function removalsForRows(rows) {
  const removals = new Map();
  for (const row of rows) {
    const id = row?.member_id;
    if (!validMemberId(id)) throw new Error('Unidentified removal record.');
    const kinds = storedHide(row.hide);
    if (kinds.length) removals.set(id, [...new Set([...(removals.get(id) || []), ...kinds])]);
  }
  return removals;
}

// What members have removed from their own entries, as a Map of Discord id -> kinds. It is kept
// in D1 with their additions. where: '--remote' or '--local'. If it cannot be read this throws, and
// nothing should go ahead: a copy made without it could carry words someone asked to have deleted.
export function readRemovals(where) {
  try {
    return removalsForRows(maintenanceQuery(where, "SELECT member_id, hide FROM additions WHERE hide != '[]' OR hide IS NULL"));
  } catch (error) {
    throw new Error('Could not read what members have removed, so nothing was changed.', { cause: error });
  }
}
