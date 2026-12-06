// Playbooks: how-to guides members write for each other ("How I got my first 100 users",
// "What I learned applying to the Academy"). A playbook has a title, a one-line summary, a body in
// Markdown (shown like a README) and up to three of the catalog's subjects. Members mark the ones
// that helped them; the count is shown, never who marked it.
//
// Playbooks follow their author's page switch and can be reported and hidden like any post.

import { notHidden, hiddenFlag } from './moderation.js';
import { notify } from './notifications.js';
import { MAX_README, README_VERSION, renderReadme } from './readme.js';
import { subjectNames } from './introduction-fields.js';
import { commentCount } from './comments.js';

export const MAX_PLAYBOOKS = 30;
export const MAX_PLAYBOOK_TITLE = 140;
export const MAX_PLAYBOOK_SUMMARY = 260;
export const MAX_PLAYBOOK_SUBJECTS = 3;
export const PLAYBOOK_PAGE = 20;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const missing = { status: 404, message: 'This playbook is unavailable.' };
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

// One ? for the reader (did they mark it helpful), one for SHOWN.
const SELECT = `SELECT b.id, b.member_id AS memberId, b.day, b.title, b.summary, b.subjects, b.revision,
  (SELECT COUNT(*) FROM playbook_votes v WHERE v.playbook_id = b.id) AS helpful,
  EXISTS (SELECT 1 FROM playbook_votes v WHERE v.playbook_id = b.id AND v.member_id = ?) AS marked,
  ${commentCount('playbook', 'b.id')} AS commentCount,
  ${hiddenFlag('playbook', 'b.id')} AS hidden
  FROM member_playbooks b`;
const SHOWN = `(b.member_id = ? OR (NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = b.member_id AND g.visibility = 'private')
    AND ${notHidden('playbook', 'b.id')}))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = b.member_id)`;

function readLine(row) {
  let subjects = [];
  try { subjects = JSON.parse(row.subjects || '[]'); } catch { /* shown without */ }
  return {
    id: Number(row.id), memberId: row.memberId, day: row.day, title: row.title, summary: row.summary, subjects,
    helpful: Number(row.helpful || 0), marked: Boolean(Number(row.marked)), commentCount: Number(row.commentCount || 0), revision: Number(row.revision),
    ...(Number(row.hidden) ? { hidden: true } : {}),
  };
}

function cleanPlaybook(input) {
  const title = oneLine(input.title);
  if (!title || title.length > MAX_PLAYBOOK_TITLE) return { problem: `Give the playbook a title of up to ${MAX_PLAYBOOK_TITLE} characters.` };
  const summary = oneLine(input.summary);
  if (summary.length > MAX_PLAYBOOK_SUMMARY) return { problem: `A summary can be up to ${MAX_PLAYBOOK_SUMMARY} characters.` };
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trimEnd() : '';
  if (!body.trim() || body.length > MAX_README) return { problem: `Write the playbook itself: up to ${MAX_README.toLocaleString('en-US')} characters.` };
  const asked = Array.isArray(input.subjects) ? input.subjects : [];
  const subjects = [...new Set(asked.filter((subject) => subjectNames.includes(subject)))];
  if (subjects.length !== asked.length || subjects.length > MAX_PLAYBOOK_SUBJECTS) return { problem: `Choose up to ${MAX_PLAYBOOK_SUBJECTS} subjects from the list.` };
  return { title, summary, body, subjects };
}

// Everyone's, a page at a time: newest first, or most helpful first. `q` looks in the title, the
// summary and the body; `subject` keeps those filed under it. `next`: how many to skip.
export async function playbookList(db, readerId, { sort = 'new', q = '', subject = '', next = null } = {}) {
  const skip = next === null || next === '' ? 0 : Number(next);
  if (!wholeNumber(skip, 0) || skip > 2000) return { status: 400, message: 'That page of playbooks could not be found.' };
  const reader = readerId || '';
  const where = [SHOWN];
  const values = [reader, reader];
  const words = oneLine(q).slice(0, 80);
  if (words) {
    const like = '%' + words.replace(/[\\%_]/g, '\\$&') + '%';
    where.push("(b.title LIKE ? ESCAPE '\\' OR b.summary LIKE ? ESCAPE '\\' OR b.body LIKE ? ESCAPE '\\')");
    values.push(like, like, like);
  }
  if (subject) {
    if (!subjectNames.includes(subject)) return { status: 400, message: 'That subject is not on the list.' };
    where.push('EXISTS (SELECT 1 FROM json_each(b.subjects) s WHERE s.value = ?)');
    values.push(subject);
  }
  const order = sort === 'top' ? 'helpful DESC, b.id DESC' : 'b.id DESC';
  const { results } = await db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${PLAYBOOK_PAGE + 1} OFFSET ${skip}`)
    .bind(...values).all();
  return { status: 200, playbooks: results.slice(0, PLAYBOOK_PAGE).map(readLine), next: results.length > PLAYBOOK_PAGE ? skip + PLAYBOOK_PAGE : null };
}

// One playbook in full, if the reader may see it: its line, its body as a tree, and the Markdown.
export async function playbookFor(db, id, readerId) {
  const playbookId = Number(id);
  if (!wholeNumber(playbookId, 1)) return null;
  const row = await db.prepare(`SELECT b.body, b.tree, b.rendered, s.* FROM member_playbooks b JOIN (${SELECT} WHERE b.id = ? AND ${SHOWN}) s ON s.id = b.id`)
    .bind(readerId || '', playbookId, readerId || '').first();
  if (!row) return null;
  let tree = null;
  if (Number(row.rendered) === README_VERSION) {
    try { tree = JSON.parse(row.tree); } catch { /* rebuilt below */ }
  }
  if (!Array.isArray(tree)) tree = renderReadme(row.body).tree;
  return { ...readLine(row), body: row.body, tree };
}

export async function playbooksBy(db, memberId, readerId) {
  const { results } = await db.prepare(`${SELECT} WHERE b.member_id = ? AND ${SHOWN} ORDER BY b.id DESC`).bind(readerId || '', memberId, readerId || '').all();
  return results.map(readLine);
}

export async function createPlaybook(db, memberId, input, now = Date.now()) {
  const playbook = cleanPlaybook(input);
  if (playbook.problem) return { status: 400, message: playbook.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  const tree = JSON.stringify(renderReadme(playbook.body).tree);
  await db.prepare(`INSERT INTO member_playbooks (member_id, request_id, day, created, updated, title, summary, body, tree, rendered, subjects)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM member_playbooks WHERE member_id = ?) < ?
    ON CONFLICT(member_id, request_id) DO NOTHING`)
    .bind(memberId, input.requestId, pacificDate.format(new Date(now)), now, now, playbook.title, playbook.summary, playbook.body, tree, README_VERSION,
      JSON.stringify(playbook.subjects), memberId, memberId, MAX_PLAYBOOKS).run();
  const saved = await db.prepare('SELECT id FROM member_playbooks WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `You can keep up to ${MAX_PLAYBOOKS} playbooks. Delete an old one to write another.` };
  return { status: 200, playbook: await playbookFor(db, saved.id, memberId) };
}

export async function changePlaybook(db, memberId, id, input, deleting, now = Date.now()) {
  const playbookId = Number(id);
  if (!wholeNumber(playbookId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;
  if (deleting) {
    const removed = await db.prepare('DELETE FROM member_playbooks WHERE id = ? AND member_id = ? AND revision = ?').bind(playbookId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    await db.prepare('DELETE FROM playbook_votes WHERE playbook_id = ?').bind(playbookId).run();
    await db.prepare("DELETE FROM post_comments WHERE kind = 'playbook' AND target_id = ?").bind(playbookId).run();
    return { status: 200, ok: true };
  }
  const playbook = cleanPlaybook(input);
  if (playbook.problem) return { status: 400, message: playbook.problem };
  const saved = await db.prepare(`UPDATE member_playbooks SET title = ?, summary = ?, body = ?, tree = ?, rendered = ?, subjects = ?, updated = ?, revision = revision + 1
    WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`)
    .bind(playbook.title, playbook.summary, playbook.body, JSON.stringify(renderReadme(playbook.body).tree), README_VERSION, JSON.stringify(playbook.subjects), now,
      playbookId, memberId, input.revision, memberId).run();
  if (!changed(saved)) return conflict;
  return { status: 200, playbook: await playbookFor(db, playbookId, memberId) };
}

// Marks a playbook as helpful (`up: true`) or takes the mark back. Not one's own.
export async function markHelpful(db, memberId, id, input) {
  const playbookId = Number(id);
  if (typeof input.up !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  const found = await playbookFor(db, playbookId, memberId);
  if (!found) return missing;
  if (found.memberId === memberId) return { status: 400, message: 'You cannot mark your own playbook.' };
  if (input.up) {
    const added = await db.prepare(`INSERT INTO playbook_votes (playbook_id, member_id) SELECT ?, ? WHERE ${NOT_OMITTED} ON CONFLICT(playbook_id, member_id) DO NOTHING`)
      .bind(playbookId, memberId, memberId).run();
    if (added.meta && added.meta.changes) await notify(db, { memberId: found.memberId, kind: 'upvote', targetKind: 'playbook', targetId: playbookId });
  } else {
    await db.prepare('DELETE FROM playbook_votes WHERE playbook_id = ? AND member_id = ?').bind(playbookId, memberId).run();
  }
  const after = await playbookFor(db, playbookId, memberId);
  return { status: 200, helpful: after.helpful, marked: after.marked };
}
