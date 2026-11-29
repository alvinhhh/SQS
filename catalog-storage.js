import { find as findLinks } from 'linkifyjs';
import { introductionFields, MAX_SUBJECTS } from './introduction-fields.js';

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
  const { results } = await db.prepare('SELECT member_id, day FROM profile_updates WHERE member_id IN (' + marks + ') ORDER BY seq')
    .bind(...memberIds).all();
  for (const { member_id, day } of results) {
    if (!dates.has(member_id)) dates.set(member_id, []);
    dates.get(member_id).push(day);
  }
  return dates;
}

export async function updatesFor(db, memberId) {
  if (!db) return [];
  const { results } = await db.prepare('SELECT day, body FROM profile_updates WHERE member_id = ? ORDER BY seq').bind(memberId).all();
  return results.map(update => {
    const links = findLinks(update.body, 'url', { defaultProtocol: 'https' })
      .filter(link => /^https?:\/\//i.test(link.href))
      .map(({ start, end, href }) => ({ start, end, href }));
    return links.length ? { ...update, links } : update;
  });
}

const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });

export async function appendUpdate(db, memberId, post) {
  const body = typeof post?.text === 'string' ? post.text.trim() : '';
  if (!body || body.length > 4000) return { status: 400, message: 'Write an update of 1 to 4,000 characters.' };
  if (typeof post.requestId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(post.requestId)) {
    return { status: 400, message: 'Reload your entry and try again.' };
  }
  await db.prepare(`INSERT INTO profile_updates (member_id, request_id, day, body)
    SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
    ON CONFLICT(member_id, request_id) DO NOTHING`)
    .bind(memberId, post.requestId, pacificDate.format(new Date()), body, memberId).run();
  const saved = await db.prepare('SELECT body FROM profile_updates WHERE member_id = ? AND request_id = ?').bind(memberId, post.requestId).first();
  if (!saved) return { status: 403, message: 'This entry is unavailable.' };
  if (saved.body !== body) return { status: 409, message: 'An earlier version was posted. Reload to see it.' };
  return { status: 200, updates: await updatesFor(db, memberId) };
}
