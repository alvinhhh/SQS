// With no arguments, show the active introductions still needing editorial tags.
// To save a review, pass its comma-separated message IDs followed by up to four subject names.
import { readFileSync } from 'node:fs';
import { includeMessages, savedSubjectReview, selectedBatches, selectedMessagesQuery } from '../catalog-storage.js';
import { parseSnapshot } from './snapshots.mjs';
import { readRemovals } from './removals.mjs';
import { MAX_SUBJECTS, subjectNames } from '../introduction-fields.js';
import { withoutOmissions } from '../omissions.js';
import { acquireMaintenanceLock, maintenanceQuery, readChosenSubjects, readOmissions } from './maintenance-lock.mjs';

const [source, ...subjects] = process.argv.slice(2);
const where = '--remote';
if (source) acquireMaintenanceLock('review subject tags', where);
const base = withoutOmissions(parseSnapshot(readFileSync('private/directory.json', 'utf8')), readOmissions(where));
const removals = readRemovals(where);
const rows = maintenanceQuery(where, selectedMessagesQuery);
// A member who chose their own tags has nothing to review: their choice stands.
const chosen = readChosenSubjects(where);
const batches = [...selectedBatches(base, rows)].filter(([id, batch]) =>
  !chosen.has(id) && !removals.has(id) && batch.every(row => row.removed == null || row.removed === '[]'));
const key = batch => batch.map(row => row.message_id).join(',');
if (!source) {
  const roster = new Map(includeMessages(base, rows).students.map(student => [student.id, student]));
  const pending = batches.filter(([, batch]) => savedSubjectReview(batch) === null);
  console.log(JSON.stringify(pending.map(([id, batch]) => ({
    messages: key(batch), subjects: roster.get(id).subjects,
    intro: [roster.get(id).intro, ...batch.map(row => row.intro)].filter(Boolean).join('\n\n'),
  })), null, 2));
} else {
  const found = batches.find(([, batch]) => key(batch) === source);
  if (!found) throw new Error('The selected messages changed. Read the pending introductions again.');
  if (subjects.length > MAX_SUBJECTS || new Set(subjects).size !== subjects.length ||
      subjects.some(subject => !subjectNames.includes(subject))) throw new Error('Choose up to four distinct catalog subjects.');
  const [id, batch] = found;
  const messages = batch.map(row => row.message_id);
  if (![id, ...messages].every(value => /^\d+$/.test(value))) throw new Error('Invalid Discord identifier.');
  const review = JSON.stringify({ messages, subjects }).replaceAll("'", "''");
  const written = maintenanceQuery(where, `UPDATE catalog_messages SET tag_review = '${review}'
    WHERE member_id = '${id}' AND message_id = '${messages.at(-1)}'
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = '${id}')
    AND NOT EXISTS (SELECT 1 FROM additions WHERE member_id = '${id}' AND hide IS NOT '[]')
    RETURNING message_id`);
  if (written.length !== 1) throw new Error('The selected introduction is no longer available for review.');
  console.log('Saved reviewed subject tags.');
}
