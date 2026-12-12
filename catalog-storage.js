import { introductionFields, MAX_SUBJECTS, reviewedSubjects, subjectNames } from './introduction-fields.js';
import { linkedUpdate } from './profiles.js';
import { commentCount } from './comments.js';
import { hiddenFlag, notHidden } from './moderation.js';
import { labelProblems } from './scripts/cuts.mjs';
import { validMemberId } from './omissions.js';
import { matchSchema } from './match-schema.js';

// A bulk import is one KV value. Discard an unusable row or optional field,
// but never use a partial opt-out list or fall back to an older directory.
export class InvalidDirectory extends Error {}

export function parseDirectory(text) {
  return parseRoster(text).doc;
}

export function parseRoster(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new InvalidDirectory(); }
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
  if (!record(doc) || !Array.isArray(doc.students)
      || (doc.optOut !== undefined && (!Array.isArray(doc.optOut) || !doc.optOut.every(validMemberId)))
      || (doc.demo !== undefined && typeof doc.demo !== 'boolean')) throw new InvalidDirectory();
  if (typeof doc.source?.channelUrl !== 'string') delete doc.source;
  const size = doc.students.length;
  doc.students = doc.students.filter(student => {
    if (!record(student) || !validMemberId(student.id)) return false;
    if (Number.isInteger(student.grade)) student.grade = String(student.grade);
    for (const key of ['discord', 'name', 'intro', 'location', 'grade', 'posted', 'selectedIntro']) {
      if (student[key] != null && typeof student[key] !== 'string') return false;
    }
    // Check overlapping cuts and every combination, just as on import. Older
    // entries can lack labels altogether. introOf withholds their text on removal.
    if (labelProblems(student, 'Entry').length) return false;
    for (const key of ['subjects', 'matches', 'messageIds']) {
      if (student[key] != null && !strings(student[key])) student[key] = [];
    }
    if (student.links) student.links = Array.isArray(student.links)
      ? student.links.filter(link => typeof link?.url === 'string' && (link.label == null || typeof link.label === 'string')) : [];
    if (student.contact) student.contact = Array.isArray(student.contact)
      ? student.contact.filter(item => typeof item?.value === 'string' && (item.label == null || typeof item.label === 'string')) : [];
    return true;
  });
  for (const [field, valid] of [['messageMatches', strings], ['messageMatchReasons', record]]) {
    if (doc[field]) doc[field] = Object.fromEntries(Object.entries(doc[field]).filter(([, value]) => valid(value)));
  }
  return { doc, complete: doc.students.length === size };
}

export const additionsSchema = "CREATE TABLE IF NOT EXISTS additions (member_id TEXT PRIMARY KEY, links TEXT NOT NULL, contact TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, hide TEXT NOT NULL DEFAULT '[]')";

// Only an absent row means there are no choices on file. A null value on
// an existing row is unreadable, so it must withhold the selected message.
export const selectedMessagesQuery = `SELECT m.*, CASE WHEN a.member_id IS NULL THEN NULL ELSE COALESCE(a.hide, '') END AS removed
  FROM catalog_messages AS m LEFT JOIN additions AS a ON a.member_id = m.member_id ORDER BY m.posted, m.message_id`;

// Selected Discord messages and member posts live outside the bulk directory import.
export const catalogSchema = [
  additionsSchema,
  'CREATE TABLE IF NOT EXISTS revoked_sessions (session_id TEXT PRIMARY KEY, expires INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS catalog_omissions (member_id TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS catalog_messages (message_id TEXT PRIMARY KEY, member_id TEXT NOT NULL, username TEXT NOT NULL, name TEXT NOT NULL, intro TEXT NOT NULL, posted TEXT NOT NULL, tag_review TEXT)',
  'CREATE INDEX IF NOT EXISTS catalog_message_member ON catalog_messages(member_id)',
  'CREATE TABLE IF NOT EXISTS profile_updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0, UNIQUE(member_id, request_id))',
  'CREATE INDEX IF NOT EXISTS profile_update_member ON profile_updates(member_id, seq)',
  // Subject tags a member chose for their own entry. Once a member has chosen, these replace the
  // tags the catalog worked out for them, and no later tagging or import writes over them.
  'CREATE TABLE IF NOT EXISTS member_subjects (member_id TEXT PRIMARY KEY, subjects TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1)',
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
  // People and organizations a member can warm-intro other members to.
  `CREATE TABLE IF NOT EXISTS network_contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL,
    day TEXT NOT NULL, name TEXT NOT NULL, handle TEXT NOT NULL DEFAULT '', org TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'other', warmth TEXT NOT NULL DEFAULT 'warm',
    url TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE(member_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS network_contact_member ON network_contacts(member_id, id)',
  'CREATE INDEX IF NOT EXISTS network_contact_handle ON network_contacts(handle)',
  // People or archetypes a member would like to meet.
  `CREATE TABLE IF NOT EXISTS network_wishlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL,
    day TEXT NOT NULL, target TEXT NOT NULL, handle TEXT NOT NULL DEFAULT '', org TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'other', why TEXT NOT NULL DEFAULT '', fulfilled INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1, UNIQUE(member_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS network_wishlist_member ON network_wishlist(member_id, id)',
  // Private double opt-in warm intro requests and offers between two members.
  `CREATE TABLE IF NOT EXISTS intro_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, day TEXT NOT NULL, updated_day TEXT NOT NULL,
    requester_id TEXT NOT NULL, connector_id TEXT NOT NULL, initiated_by TEXT NOT NULL,
    contact_id INTEGER REFERENCES network_contacts(id) ON DELETE CASCADE,
    wishlist_id INTEGER REFERENCES network_wishlist(id) ON DELETE CASCADE,
    target_label TEXT NOT NULL, blurb TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    response_note TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
    CHECK ((contact_id IS NULL) <> (wishlist_id IS NULL)),
    CHECK (requester_id <> connector_id),
    CHECK (initiated_by IN ('requester', 'connector')),
    CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn')),
    UNIQUE(requester_id, connector_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS intro_request_requester ON intro_requests(requester_id, id)',
  'CREATE INDEX IF NOT EXISTS intro_request_connector ON intro_requests(connector_id, id)',
  // Short, auto-expiring (14-day) asks and offers posted by members.
  `CREATE TABLE IF NOT EXISTS member_asks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL,
    day TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('feedback', 'intro', 'collaborator', 'offer', 'other')),
    title TEXT NOT NULL, body TEXT NOT NULL, project_id INTEGER,
    resolved INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE(member_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS member_ask_owner ON member_asks(member_id, id)',
  'CREATE INDEX IF NOT EXISTS member_ask_active ON member_asks(resolved, expires, id)',
  // Discussions under asks and offers, kept separate from `comments` so live D1 constraints stay untouched.
  `CREATE TABLE IF NOT EXISTS ask_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, request_id TEXT NOT NULL,
    username TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL,
    ask_id INTEGER NOT NULL REFERENCES member_asks(id) ON DELETE CASCADE,
    UNIQUE(member_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS ask_comment_ask ON ask_comments(ask_id, id)',
  // Opt-in live "Now" status and current city for the Radar page (separate from intro location).
  `CREATE TABLE IF NOT EXISTS member_status (
    member_id TEXT PRIMARY KEY,
    building TEXT NOT NULL DEFAULT '',
    looking_for TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    city_key TEXT NOT NULL DEFAULT '',
    open_to_meet INTEGER NOT NULL DEFAULT 0,
    updated INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
  )`,
  'CREATE INDEX IF NOT EXISTS member_status_city ON member_status(city_key)',
  // Opt-in upcoming trips for IRL cohort overlap matching.
  `CREATE TABLE IF NOT EXISTS member_trips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    city TEXT NOT NULL,
    city_key TEXT NOT NULL,
    start_day TEXT NOT NULL,
    end_day TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    UNIQUE(member_id, request_id)
  )`,
  'CREATE INDEX IF NOT EXISTS member_trip_owner ON member_trips(member_id, start_day)',
  'CREATE INDEX IF NOT EXISTS member_trip_city ON member_trips(city_key, end_day)',
  // The hash that names a member's Discord profile picture, kept when they sign in (member-avatars.js).
  'CREATE TABLE IF NOT EXISTS member_avatars (member_id TEXT PRIMARY KEY, profile_key TEXT NOT NULL, avatar TEXT NOT NULL, updated TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS member_avatar_key ON member_avatars(profile_key)',
  // Reports members send about posts, posts moderators have hidden, and what moderators did (moderation.js).
  `CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target_id TEXT NOT NULL, reporter_id TEXT NOT NULL,
    reason TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
    UNIQUE(kind, target_id, reporter_id))`,
  'CREATE INDEX IF NOT EXISTS report_status ON reports(status, created)',
  `CREATE TABLE IF NOT EXISTS moderation_hides (
    kind TEXT NOT NULL, target_id TEXT NOT NULL, hidden_by TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
    PRIMARY KEY (kind, target_id))`,
  // Who follows whom, and the posts each member saved. Both are private to the member who made them.
  'CREATE TABLE IF NOT EXISTS follows (follower_id TEXT NOT NULL, followee_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (follower_id, followee_id), CHECK (follower_id <> followee_id))',
  'CREATE INDEX IF NOT EXISTS follow_followee ON follows(followee_id)',
  // Members named on a launch besides its author, once they accept; and notes vouching for a member.
  "CREATE TABLE IF NOT EXISTS launch_coauthors (launch_id INTEGER NOT NULL REFERENCES member_launches(id) ON DELETE CASCADE, member_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'accepted')), created INTEGER NOT NULL, PRIMARY KEY (launch_id, member_id))",
  'CREATE INDEX IF NOT EXISTS launch_coauthor_member ON launch_coauthors(member_id, status)',
  'CREATE TABLE IF NOT EXISTS vouches (id INTEGER PRIMARY KEY AUTOINCREMENT, voucher_id TEXT NOT NULL, vouchee_id TEXT NOT NULL, body TEXT NOT NULL, day TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE(voucher_id, vouchee_id), CHECK (voucher_id <> vouchee_id))',
  'CREATE INDEX IF NOT EXISTS vouch_vouchee ON vouches(vouchee_id, created)',
  'CREATE TABLE IF NOT EXISTS bookmarks (member_id TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (member_id, kind, target_id))',
  `CREATE TABLE IF NOT EXISTS moderation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL, action TEXT NOT NULL, kind TEXT NOT NULL,
    target_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL)`,
  // Members who hid the starter checklist on Home (see starter.js).
  'CREATE TABLE IF NOT EXISTS starter_hidden (member_id TEXT PRIMARY KEY, created INTEGER NOT NULL)',
  // Which changelog version each signed-in member has dismissed (see changelog.js).
  'CREATE TABLE IF NOT EXISTS changelog_seen (member_id TEXT PRIMARY KEY, version TEXT NOT NULL)',
  // Guests (see guests.js): what each member lets guests see, the guests members nominated, and
  // who cosigns each one. Only a hash of a guest's single-use sign-in link is kept, with when it
  // was made (it runs out after seven days). `token_version` ends every session a guest holds when
  // it changes. `nominated_by` and `approved_by` are cleared to NULL when that member is erased.
  'CREATE TABLE IF NOT EXISTS guest_sharing (member_id TEXT PRIMARY KEY, shares TEXT NOT NULL, age INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS guests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, nominated_by TEXT, request_id TEXT NOT NULL, name TEXT NOT NULL,
    firm TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL CHECK (kind IN ('investor', 'angel', 'hiring', 'mentor')),
    looking TEXT NOT NULL, site TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, approved_by TEXT,
    suspended INTEGER NOT NULL DEFAULT 0, token_hash TEXT, token_created INTEGER, token_version INTEGER NOT NULL DEFAULT 0,
    session_version INTEGER, session_until INTEGER, last_seen INTEGER, UNIQUE(nominated_by, request_id))`,
  'CREATE INDEX IF NOT EXISTS guest_token ON guests(token_hash)',
  'CREATE TABLE IF NOT EXISTS guest_cosigns (guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE, member_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (guest_id, member_id))',
  'CREATE INDEX IF NOT EXISTS guest_cosign_member ON guest_cosigns(member_id)',
  // A guest's request to reach a member, and the member's answer (see guest-board.js). One open
  // request a guest a member; a declined or blocked one keeps that guest from asking again.
  `CREATE TABLE IF NOT EXISTS guest_reachouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE, member_id TEXT NOT NULL,
    request_id TEXT NOT NULL, body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'blocked')), reply TEXT NOT NULL DEFAULT '',
    retracted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, answered INTEGER, UNIQUE(guest_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS guest_reachout_member ON guest_reachouts(member_id, id)',
  'CREATE INDEX IF NOT EXISTS guest_reachout_guest ON guest_reachouts(guest_id, status)',
  "CREATE UNIQUE INDEX IF NOT EXISTS guest_reachout_open ON guest_reachouts(guest_id, member_id) WHERE status = 'open'",
  // What guests offer on the board (a role, investing, mentoring), and members interested in each.
  `CREATE TABLE IF NOT EXISTS guest_openings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE, request_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('role', 'investing', 'mentoring', 'other')), title TEXT NOT NULL, body TEXT NOT NULL,
    created INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, UNIQUE(guest_id, request_id))`,
  'CREATE INDEX IF NOT EXISTS guest_opening_guest ON guest_openings(guest_id, closed)',
  'CREATE TABLE IF NOT EXISTS opening_interest (opening_id INTEGER NOT NULL REFERENCES guest_openings(id) ON DELETE CASCADE, member_id TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (opening_id, member_id))',
  'CREATE INDEX IF NOT EXISTS opening_interest_member ON opening_interest(member_id)',
  ...matchSchema,
];

// Columns added to a table after it was first made. A deleted update keeps its row with the text
// blanked, so sending the same post again cannot bring it back. A page's layout is the order its
// owner put its sections in.
const addedColumns = {
  additions: [['revision', 'INTEGER NOT NULL DEFAULT 1'], ['hide', "TEXT NOT NULL DEFAULT '[]'"]],
  catalog_messages: [['tag_review', 'TEXT']],
  profile_updates: [['revision', 'INTEGER NOT NULL DEFAULT 1'], ['deleted', 'INTEGER NOT NULL DEFAULT 0']],
  member_pages: [['layout', "TEXT NOT NULL DEFAULT ''"]],
  // Guest tables a preview copy may hold from before links were single-use and could run out.
  guests: [['suspended', 'INTEGER NOT NULL DEFAULT 0'], ['token_created', 'INTEGER'], ['session_version', 'INTEGER'], ['session_until', 'INTEGER']],
  guest_reachouts: [['retracted', 'INTEGER NOT NULL DEFAULT 0']],
};

// Bump this version whenever the schema or a migration changes.
export const SCHEMA_VERSION = '4';
export async function ensureCatalog(db) {
  try {
    const row = await db.prepare("SELECT value FROM catalog_meta WHERE key = 'schema_version'").first();
    if (Number(row?.value) >= Number(SCHEMA_VERSION)) return;
  } catch (error) {
    if (!/no such table/i.test(String(error))) throw error;
  }
  await db.prepare('CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  if (db.batch) await db.batch(catalogSchema.map(sql => db.prepare(sql)));
  else for (const sql of catalogSchema) await db.prepare(sql).run();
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
  for (const field of ['contact', 'wishlist']) {
    const column = field + '_id';
    await db.prepare(`UPDATE intro_requests SET status = 'withdrawn', revision = revision + 1
      WHERE status = 'pending' AND ${column} IS NOT NULL AND id NOT IN
      (SELECT MIN(id) FROM intro_requests WHERE status = 'pending' GROUP BY requester_id, connector_id, ${column})`).run();
    await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS intro_pending_${field} ON intro_requests(requester_id, connector_id, ${column})
      WHERE status = 'pending' AND ${column} IS NOT NULL`).run();
  }
  await db.prepare('DROP TABLE IF EXISTS notifications').run();
  await db.prepare('DROP TABLE IF EXISTS notification_settings').run();
  await db.prepare("INSERT OR REPLACE INTO catalog_meta VALUES ('schema_version', ?)").bind(SCHEMA_VERSION).run();
}

export function selectedBatches(base, messages) {
  const filed = new Set(base.students.flatMap(student => student.messageIds || []));
  const omitted = new Set(base.optOut || []);
  const byAuthor = new Map();
  for (const row of messages) {
    if (!validMemberId(row?.member_id)) continue;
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
    const review = privateSelection ? null : savedSubjectReview(batch);
    const fields = privateSelection ? {} : introductionFields(text, review);
    const student = existing || { id, discord: first.username, name: fields.name || first.name,
      age: fields.age ?? null, grade: fields.grade || null, location: fields.location || null,
      posted: first.posted, intro: '', matches: base.messageMatches?.[id] || [], matchReasons: base.messageMatchReasons?.[id] };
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
      subjects: review ??
        [...new Set([...(student.subjects || []), ...(fields.subjects || [])])].slice(0, MAX_SUBJECTS),
      messageIds: [...(student.messageIds || []), ...batch.map(row => row.message_id)],
      privateSelection, selectedIntro: text,
    });
  }
  return { ...base, students: [...students.values()] };
}

// ---------- subject tags members chose themselves ----------

// A list of up to four distinct subjects, in the order given, or null if it is not one. With
// `allowed`, every subject must be on it; without, any short name will do.
export function cleanSubjects(value, allowed = subjectNames) {
  if (!Array.isArray(value) || value.length > MAX_SUBJECTS) return null;
  if (value.some(subject => typeof subject !== 'string' || !subject.trim() || subject.length > 60 ||
      (allowed && !allowed.includes(subject)))) return null;
  return new Set(value).size === value.length ? [...value] : null;
}

// Rows of member_subjects as a Map of Discord id -> subjects. An unreadable row is skipped, so
// that entry keeps the tags the catalog worked out for it.
export function chosenSubjects(rows) {
  const chosen = new Map();
  for (const row of rows || []) {
    let subjects = null;
    try { subjects = cleanSubjects(JSON.parse(row.subjects), null); } catch { /* skipped */ }
    if (subjects) chosen.set(row.member_id, subjects);
  }
  return chosen;
}

// The directory with each member's own choice in place of the tags worked out for them.
export function withChosenSubjects(doc, chosen) {
  if (!chosen || !chosen.size) return doc;
  return { ...doc, students: doc.students.map(student => (chosen.has(student.id) ? { ...student, subjects: chosen.get(student.id) } : student)) };
}

// Works out the bulk introductions' tags again, leaving alone every member who chose their own.
// Returns how many tag sets changed.
export function retagStudents(students, chosen = new Map()) {
  let changed = 0;
  for (const member of students) {
    if (chosen.has(member.id)) continue;
    const next = reviewedSubjects(member.intro, member.subjects || []);
    if (JSON.stringify(next) !== JSON.stringify(member.subjects)) changed++;
    member.subjects = next;
  }
  return changed;
}

// { subjects, revision } from a member for their own entry. Revision 0 means they have not
// chosen before. Subjects come from the catalog's list, or are ones the entry has now (an older
// entry can carry a name that is no longer on the list, and keeping it is not adding it).
// Answers { subjects, revision } or { status, message }.
export async function saveChosenSubjects(db, memberId, input, current = []) {
  const subjects = cleanSubjects(input && input.subjects, [...subjectNames, ...current]);
  if (!subjects) return { status: 400, message: `Choose up to ${MAX_SUBJECTS} different subjects from the catalog’s list.` };
  const revision = Number(input.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) return { status: 409, message: 'Reload your entry before changing its tags.' };
  const result = revision === 0
    ? await db.prepare(`INSERT INTO member_subjects (member_id, subjects, revision)
        SELECT ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
        ON CONFLICT(member_id) DO NOTHING`).bind(memberId, JSON.stringify(subjects), memberId).run()
    : await db.prepare(`UPDATE member_subjects SET subjects = ?, revision = revision + 1 WHERE member_id = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)`)
      .bind(JSON.stringify(subjects), memberId, revision, memberId).run();
  if (Number(result.meta && result.meta.changes) !== 1) {
    return { status: 409, message: 'Your tags changed in another tab. The latest version has been reloaded.' };
  }
  return { status: 200, subjects, revision: revision + 1 };
}

// A page set to "only me" keeps its updates from everyone but its owner, and so does a moderator
// hiding one update.
const SHOWN = `(member_id = ? OR (NOT EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id = profile_updates.member_id AND p.visibility IS NOT 'sqs')
  AND ${notHidden('update', 'profile_updates.seq')}))`;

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
  const { results } = await db.prepare(`SELECT seq AS id, day, body, revision, ${commentCount('update', 'profile_updates.seq')} AS commentCount,
    ${hiddenFlag('update', 'profile_updates.seq')} AS hidden FROM profile_updates WHERE member_id = ? AND deleted = 0 AND ${SHOWN} ORDER BY seq`)
    .bind(memberId, own ? memberId : '').all();
  return results.map(({ hidden, ...update }) => linkedUpdate({ ...update, ...(Number(hidden) ? { hidden: true } : {}) }));
}
