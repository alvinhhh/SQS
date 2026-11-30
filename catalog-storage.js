import { introductionFields, MAX_SUBJECTS } from './introduction-fields.js';
import { linkedUpdate } from './profiles.js';
import { commentCount } from './comments.js';

// Selected Discord messages and member posts live outside the bulk directory import.
export const catalogSchema = [
  'CREATE TABLE IF NOT EXISTS catalog_omissions (member_id TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS catalog_messages (message_id TEXT PRIMARY KEY, member_id TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL, intro TEXT NOT NULL, posted TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS catalog_message_member ON catalog_messages(member_id)',
  'CREATE TABLE IF NOT EXISTS profile_updates (seq INTEGER PRIMARY KEY, member_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(member_id, request_id))',
  'CREATE INDEX IF NOT EXISTS profile_update_member ON profile_updates(member_id, seq)',
  // A member's page: their README as they typed it, the same README as a tree ready to show
  // (see readme.js), and who may see the page.
  "CREATE TABLE IF NOT EXISTS member_pages (member_id TEXT PRIMARY KEY, readme TEXT NOT NULL DEFAULT '', tree TEXT NOT NULL DEFAULT '[]', rendered INTEGER NOT NULL DEFAULT 0, visibility TEXT NOT NULL DEFAULT 'sqs', revision INTEGER NOT NULL DEFAULT 1, layout TEXT NOT NULL DEFAULT '')",
  // AUTOINCREMENT: a deleted project's number is never given to a later one.
  "CREATE TABLE IF NOT EXISTS member_projects (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', links TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1, UNIQUE(member_id, request_id))",
  'CREATE INDEX IF NOT EXISTS member_project_owner ON member_projects(member_id, id)',
  // A launch: a titled post with a body kept the way a README is, markdown beside its tree.
  "CREATE TABLE IF NOT EXISTS member_launches (id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, title TEXT NOT NULL, tagline TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', tree TEXT NOT NULL DEFAULT '[]', rendered INTEGER NOT NULL DEFAULT 0, project_id INTEGER, revision INTEGER NOT NULL DEFAULT 1, UNIQUE(member_id, request_id))",
  'CREATE INDEX IF NOT EXISTS member_launch_owner ON member_launches(member_id, id)',
  // Who upvoted which launch: one row a member a launch, so a count is a count of rows.
  'CREATE TABLE IF NOT EXISTS launch_votes (launch_id INTEGER NOT NULL, member_id TEXT NOT NULL, PRIMARY KEY (launch_id, member_id))',
  'CREATE INDEX IF NOT EXISTS launch_vote_member ON launch_votes(member_id)',
  // The dated notes an author adds to a launch after posting it.
  'CREATE TABLE IF NOT EXISTS launch_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, launch_id INTEGER NOT NULL, member_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, UNIQUE(member_id, request_id))',
  'CREATE INDEX IF NOT EXISTS launch_update_launch ON launch_updates(launch_id, id)',
  `CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL,
    username TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL,
    launch_id INTEGER REFERENCES member_launches(id) ON DELETE CASCADE,
    launch_update_id INTEGER REFERENCES launch_updates(id) ON DELETE CASCADE,
    profile_update_id INTEGER REFERENCES profile_updates(seq) ON DELETE CASCADE,
    CHECK ((launch_id IS NULL) <> (profile_update_id IS NULL)),
    CHECK (launch_update_id IS NULL OR launch_id IS NOT NULL), UNIQUE(member_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS comment_launch ON comments(launch_id, launch_update_id, id)',
  'CREATE INDEX IF NOT EXISTS comment_launch_update ON comments(launch_update_id, id)',
  'CREATE INDEX IF NOT EXISTS comment_profile_update ON comments(profile_update_id, id)',
  `CREATE TRIGGER IF NOT EXISTS erase_profile_update_comments AFTER UPDATE OF deleted ON profile_updates
    WHEN NEW.deleted = 1 BEGIN DELETE FROM comments WHERE profile_update_id = NEW.seq; END`,
];

// Columns added to a table after it was first made. A deleted update keeps its row with the text
// blanked, so sending the same post again cannot bring it back. A page's layout is the order its
// owner put its sections in.
const addedColumns = {
  catalog_messages: [['tag_review', 'TEXT']],
  profile_updates: [['revision', 'INTEGER NOT NULL DEFAULT 1'], ['deleted', 'INTEGER NOT NULL DEFAULT 0']],
  member_pages: [['layout', "TEXT NOT NULL DEFAULT ''"]],
};

// Creates whatever is missing. Safe to run on every start: nothing here changes or removes data.
export async function ensureCatalog(db) {
  for (const sql of catalogSchema) await db.prepare(sql).run();
  for (const [table, columns] of Object.entries(addedColumns)) {
    const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();
    const have = new Set((results || []).map((column) => column.name));
    for (const [name, definition] of columns) {
      if (have.has(name)) continue;
      try {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`).run();
      } catch (error) {
        // Another new Worker instance may have added the same column first.
        if (!/duplicate column/i.test(String(error && error.message))) throw error;
      }
    }
  }
}

export function selectedBatches(base, messages) {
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
  return byAuthor;
}

export function savedSubjectReview(batch) {
  const review = batch.at(-1)?.tag_review;
  if (!review) return null;
  try {
    const saved = JSON.parse(review);
    if (!Array.isArray(saved?.messages) || saved.messages.length !== batch.length ||
        !batch.every((row, index) => row.message_id === saved.messages[index])) return null;
    return Array.isArray(saved.subjects) && saved.subjects.length <= MAX_SUBJECTS &&
      saved.subjects.every(s => typeof s === 'string' && s.trim()) ? saved.subjects : null;
  } catch { return null; }
}

export function includeMessages(base, messages) {
  if (!messages.length) return base;
  const students = new Map(base.students.map(student => [student.id, student]));
  for (const [id, batch] of selectedBatches(base, messages)) {
    const first = batch[0];
    const existing = students.get(id);
    const text = batch.map(row => row.intro).join('\n\n');
    // A selected message has no hand-reviewed redaction labels. Keep its derived
    // fields behind the same privacy boundary as its full text.
    const privateSelection = batch.some(row => row.removed != null && row.removed !== '[]');
    const fields = privateSelection ? {} : introductionFields(text);
    const student = existing || { id, discord: first.username, name: fields.name || first.name,
      age: fields.age ?? null, grade: fields.grade || null, location: fields.location || null,
      posted: first.posted, intro: '', matches: base.messageMatches?.[id] || [] };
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
      // A review covers the full set of selected messages. A new message reopens the review.
      subjects: (!privateSelection && savedSubjectReview(batch)) ||
        [...new Set([...(student.subjects || []), ...(fields.subjects || [])])].slice(0, MAX_SUBJECTS),
      messageIds: [...(student.messageIds || []), ...batch.map(row => row.message_id)],
      selectedIntro: text,
    });
  }
  return { ...base, students: [...students.values()] };
}

// A page set to "only me" keeps its updates from everyone but its owner.
const SHOWN = "(member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id = profile_updates.member_id AND p.visibility = 'private'))";

// The posting dates of each member's updates, oldest first. `ownId` is the reader's own entry.
export async function updateDates(db, memberIds, ownId = null) {
  const dates = new Map();
  if (!db || !memberIds.length) return dates;
  const marks = memberIds.map(() => '?').join(',');
  const { results } = await db.prepare(`SELECT member_id, day FROM profile_updates WHERE member_id IN (${marks}) AND deleted = 0 AND ${SHOWN} ORDER BY seq`)
    .bind(...memberIds, ownId || '').all();
  for (const { member_id, day } of results) {
    if (!dates.has(member_id)) dates.set(member_id, []);
    dates.get(member_id).push(day);
  }
  return dates;
}

// One member's updates, oldest first, as their entry in the directory shows them.
export async function updatesFor(db, memberId, own = false) {
  if (!db) return [];
  const { results } = await db.prepare(`SELECT seq AS id, day, body, revision, ${commentCount('update', 'profile_updates.seq')} AS commentCount FROM profile_updates WHERE member_id = ? AND deleted = 0 AND ${SHOWN} ORDER BY seq`)
    .bind(memberId, own ? memberId : '').all();
  return results.map(linkedUpdate);
}
