import { introductionFields, MAX_SUBJECTS } from './introduction-fields.js';
import { linkedUpdate } from './projects.js';
import { legacyUpdateFilter, updateColumns } from './update-schema.js';

// Selected Discord messages and member posts live outside the bulk directory import.
export const catalogSchema = [
  'CREATE TABLE IF NOT EXISTS catalog_omissions (member_id TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS catalog_messages (message_id TEXT PRIMARY KEY, member_id TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL, intro TEXT NOT NULL, posted TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS catalog_message_member ON catalog_messages(member_id)',
  'CREATE TABLE IF NOT EXISTS profile_updates (seq INTEGER PRIMARY KEY, member_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(member_id, request_id))',
  'CREATE INDEX IF NOT EXISTS profile_update_member ON profile_updates(member_id, seq)',
];

export function includeMessages(base, messages) {
  if (!messages.length) return base;
  const students = new Map(base.students.map(student => [student.id, student]));
  const filed = new Set(base.students.flatMap(student => student.messageIds || []));
  const omitted = new Set(base.optOut || []);
  const byAuthor = new Map();
  for (const row of messages) {
    if (filed.has(row.message_id) || omitted.has(row.member_id) || omitted.has(row.username)) continue;
    filed.add(row.message_id);
    const batch = byAuthor.get(row.member_id) || [];
    batch.push(row);
    byAuthor.set(row.member_id, batch);
  }
  for (const [id, batch] of byAuthor) {
    const first = batch[0];
    const existing = students.get(id);
    const text = batch.map(row => row.intro).join('\n\n');
    // A selected message has no hand-reviewed redaction labels. Keep its derived
    // fields behind the same privacy boundary as its full text.
    const privateSelection = batch.some(row => row.removed != null && row.removed !== '[]');
    const fields = privateSelection ? {} : introductionFields(text);
    const student = existing || { id, discord: first.username, name: fields.name || first.name,
      age: fields.age ?? null, grade: fields.grade || null, location: fields.location || null,
      posted: first.posted, intro: '' };
    const links = [...(student.links || [])];
    for (const link of fields.links || []) {
      if (!links.some(item => item.url.replace(/\/$/, '') === link.url.replace(/\/$/, ''))) links.push(link);
    }
    const contact = [...(student.contact || [])];
    for (const item of fields.contact || []) {
      if (!contact.some(old => old.value.toLowerCase() === item.value.toLowerCase())) contact.push(item);
    }
    students.set(id, {
      ...student, links, contact,
      // Reviewed tags come first, so a later message only fills the free places.
      subjects: [...new Set([...(student.subjects || []), ...(fields.subjects || [])])].slice(0, MAX_SUBJECTS),
      messageIds: [...(student.messageIds || []), ...batch.map(row => row.message_id)],
      selectedIntro: text,
    });
  }
  return { ...base, students: [...students.values()] };
}

export async function updateDates(db, memberIds) {
  const dates = new Map();
  if (!db || !memberIds.length) return dates;
  const marks = memberIds.map(() => '?').join(',');
  const columns = await updateColumns(db);
  const { results } = await db.prepare('SELECT member_id, day FROM profile_updates WHERE member_id IN (' + marks + ')' + legacyUpdateFilter(columns) + ' ORDER BY seq')
    .bind(...memberIds).all();
  for (const { member_id, day } of results) {
    if (!dates.has(member_id)) dates.set(member_id, []);
    dates.get(member_id).push(day);
  }
  return dates;
}

export async function updatesFor(db, memberId) {
  if (!db) return [];
  const columns = await updateColumns(db);
  const fields = columns.has('revision') ? 'seq AS id, day, body, revision' : 'day, body';
  const { results } = await db.prepare(`SELECT ${fields} FROM profile_updates WHERE member_id = ?${legacyUpdateFilter(columns)} ORDER BY seq`).bind(memberId).all();
  return results.map(linkedUpdate);
}
