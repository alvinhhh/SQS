// Launches: a member's longer posts. Each has a title, a one-line tagline and a body written in
// the same markdown as a README, and may be about one of the member's projects. Its author can add
// dated updates to it afterwards, and other members can upvote it. A member's launches sit on
// their page, and everyone's are listed together.
//
// The body goes through readme.js exactly as a README does: parsed once when it is saved, kept as
// a tree of plain data, never sent to a browser as HTML.

import { coauthorsOf } from './collab.js';
import { commentCount } from './comments.js';
import { hiddenFlag, notHidden } from './moderation.js';
import { linkedUpdate } from './profiles.js';
import { MAX_README, README_VERSION, renderReadme } from './readme.js';

export const MAX_LAUNCHES = 50;
export const MAX_LAUNCH_UPDATES = 50;
export const MAX_TITLE = 140;
export const MAX_TAGLINE = 260;
const PAGE_SIZE = 20;
export const MAX_SEARCH = 80;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const missing = { status: 404, message: 'This launch is unavailable.' };
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;
// A launch's body may hold videos; a README may not.
const treeOf = (body) => renderReadme(body, { videos: true }).tree;

// Every read of a launch names the reader twice: once to say whether they upvoted it (the first ?
// of SELECTED), once to decide whether they may see it (the ? of SHOWN). A page set to "only me"
// keeps its launches from everyone but its owner.
const select = (more = '') => `SELECT l.id, l.member_id AS memberId, l.day, l.title, l.tagline, l.revision,${more} l.project_id AS projectId, p.title AS project,
  ${commentCount('launch', 'l.id')} AS commentCount,
  (SELECT COUNT(*) FROM launch_votes v WHERE v.launch_id = l.id) AS votes,
  EXISTS (SELECT 1 FROM launch_votes v WHERE v.launch_id = l.id AND v.member_id = ?) AS voted,
  ${hiddenFlag('launch', 'l.id')} AS hidden
  FROM member_launches l LEFT JOIN member_projects p ON p.id = l.project_id AND p.member_id = l.member_id`;
const SELECTED = select();
// A launch a moderator hid is kept from everyone but its author, like a page set to "only me".
const SHOWN = `(l.member_id = ? OR (NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = l.member_id AND g.visibility = 'private')
    AND ${notHidden('launch', 'l.id')}))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = l.member_id)`;

// What a list shows of a launch: everything but its body.
function readLine(row) {
  const { projectId, project, revision, votes, voted, hidden, ...line } = row;
  return { ...line, revision: Number(revision), votes: Number(votes), voted: Boolean(Number(voted)), ...(project ? { projectId, project } : {}),
    // Only its author can be sent a hidden launch, so only they are told.
    ...(Number(hidden) ? { hidden: true } : {}) };
}

// The same lines, each with the dates of its updates, oldest first. Updates a moderator hid are
// left out except for their author (`readerId`).
async function withUpdateDays(db, lines, readerId = '') {
  if (!lines.length) return lines;
  const { results } = await db.prepare(`SELECT launch_id AS launchId, day FROM launch_updates WHERE launch_id IN (SELECT value FROM json_each(?))
    AND (member_id = ? OR ${notHidden('launch-update', 'launch_updates.id')}) ORDER BY id`)
    .bind(JSON.stringify(lines.map((line) => line.id)), readerId || '').all();
  const days = new Map();
  for (const { launchId, day } of results) {
    if (!days.has(launchId)) days.set(launchId, []);
    days.get(launchId).push(day);
  }
  return lines.map((line) => (days.has(line.id) ? { ...line, updateDays: days.get(line.id) } : line));
}

async function launchSummaries(db, lines, reader, includeCoauthors) {
  const [launches, contributors] = await Promise.all([
    withUpdateDays(db, lines, reader),
    includeCoauthors ? coauthorsOf(db, lines.map(line => line.id)) : null,
  ]);
  return { launches, ...(contributors ? { contributors } : {}) };
}

// One member's launches, newest first.
export async function launchesBy(db, memberId, readerId) {
  const { results } = await db.prepare(`${SELECTED} WHERE l.member_id = ? AND (l.member_id = ? OR ${notHidden('launch', 'l.id')}) ORDER BY l.id DESC`)
    .bind(readerId || '', memberId, readerId || '').all();
  return withUpdateDays(db, results.map(readLine), readerId);
}

// A profile shows the member's own launches and up to 50 they co-wrote. Check
// visibility for each original author before fetching any update dates.
export async function profileLaunches(db, memberId, readerId) {
  const reader = readerId || '';
  const { results } = await db.prepare(`${SELECTED} WHERE (l.member_id = ? OR l.id IN (
      SELECT launch_id FROM launch_coauthors WHERE member_id = ? AND status = 'accepted'
      ORDER BY launch_id DESC LIMIT 50))
    AND ${SHOWN} ORDER BY l.id DESC`).bind(reader, memberId, memberId, reader).all();
  return launchSummaries(db, results.map(readLine), reader, true);
}

// Everyone's, a page at a time: newest first, or the most upvoted first. `next` is what the
// page before this one gave: for newest, the id of its last launch; for top, how many to skip.
//
// `q` narrows it to launches with those words in the title, the tagline, the body or the name of
// the project they are about; `authors` adds the launches of members whose names matched (names
// are in the directory, not here, so whoever calls this finds them). `onlyMembers`, when given,
// keeps the list to launches by those members before it is cut into pages (guests: only members
// who share their launches), so no page comes back empty and no cursor points past what is shown.
export async function launchFeed(db, readerId, { sort = 'new', next = null, q = '', authors = [], onlyMembers = null, includeCoauthors = false } = {}) {
  const top = sort === 'top';
  const from = next === null || next === '' ? null : Number(next);
  if (from !== null && (!wholeNumber(from, 1) || (top && from > 5000))) return { status: 400, message: 'That page of launches could not be found.' };
  const reader = readerId || '';
  const where = [SHOWN];
  const values = [reader, reader];
  if (onlyMembers) { where.push('l.member_id IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify([...onlyMembers])); }
  const words = String(q || '').trim().slice(0, MAX_SEARCH);
  if (words) {
    // Literal case-insensitive substring matching avoids D1's 50-byte LIKE pattern limit
    // and keeps % and _ literal.
    const needle = words.toLowerCase();
    const byName = authors.slice(0, 40);
    where.push(`(instr(lower(l.title), ?) > 0 OR instr(lower(l.tagline), ?) > 0 OR instr(lower(l.body), ?) > 0 OR instr(lower(COALESCE(p.title, '')), ?) > 0`
      + (byName.length ? ` OR l.member_id IN (${byName.map(() => '?').join(',')})` : '') + ')');
    values.push(needle, needle, needle, needle, ...byName);
  }
  if (!top && from !== null) { where.push('l.id < ?'); values.push(from); }
  if (top) values.push(from || 0);
  const { results } = await db.prepare(`${SELECTED} WHERE ${where.join(' AND ')} ORDER BY ${top ? 'votes DESC, ' : ''}l.id DESC LIMIT ${PAGE_SIZE + 1}${top ? ' OFFSET ?' : ''}`)
    .bind(...values).all();
  const summary = await launchSummaries(db, results.slice(0, PAGE_SIZE).map(readLine), reader, includeCoauthors);
  const more = results.length > PAGE_SIZE;
  return { status: 200, ...summary, next: !more ? null : top ? (from || 0) + PAGE_SIZE : summary.launches.at(-1).id };
}

// One launch in full, if the reader may see it: its line, its body as a tree, the markdown, and
// the updates its author has added.
export async function launchFor(db, id, readerId, { includeUpdates = true } = {}) {
  const launchId = Number(id);
  if (!wholeNumber(launchId, 1)) return null;
  const row = await db.prepare(`${select(' l.body, l.tree, l.rendered, p.links AS projectLinks,')} WHERE l.id = ? AND ${SHOWN}`)
    .bind(readerId || '', launchId, readerId || '').first();
  if (!row) return null;
  const { body, tree: stored, rendered, projectLinks, ...line } = row;
  // The links of the project it is about: where to find the thing itself.
  let links = [];
  try { links = JSON.parse(projectLinks || '[]'); } catch { /* shown without links */ }
  let tree = null;
  if (Number(rendered) === README_VERSION) {
    try { tree = JSON.parse(stored); } catch { /* rebuilt below */ }
  }
  if (!Array.isArray(tree)) tree = treeOf(body);
  return { ...readLine(line), body, tree, links, updates: includeUpdates ? await launchUpdates(db, launchId, readerId) : [] };
}

// { title, tagline, body, projectId } checked, or { problem } saying why not.
async function cleanLaunch(db, memberId, input) {
  const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
  const tagline = typeof input.tagline === 'string' ? input.tagline.replace(/\s+/g, ' ').trim() : '';
  const body = typeof input.body === 'string' ? input.body.replace(/\r\n?/g, '\n').trimEnd() : null;
  if (!title || title.length > MAX_TITLE) return { problem: `Give the launch a title of up to ${MAX_TITLE} characters.` };
  if (tagline.length > MAX_TAGLINE) return { problem: `A tagline can be up to ${MAX_TAGLINE} characters.` };
  if (body === null || !body.trim() || body.length > MAX_README) {
    return { problem: `Write the launch itself: up to ${MAX_README.toLocaleString('en-US')} characters.` };
  }
  const projectId = input.projectId == null || input.projectId === '' ? null : Number(input.projectId);
  if (projectId !== null) {
    const project = wholeNumber(projectId, 1)
      ? await db.prepare('SELECT id FROM member_projects WHERE id = ? AND member_id = ?').bind(projectId, memberId).first() : null;
    if (!project) return { problem: 'That project is no longer on your page. Reload and try again.' };
  }
  return { title, tagline, body, projectId };
}

// { title, tagline, body, projectId?, requestId }. The request id makes a retry of the same post harmless.
export async function createLaunch(db, memberId, input) {
  const launch = await cleanLaunch(db, memberId, input);
  if (launch.problem) return { status: 400, message: launch.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  await db.prepare(`INSERT INTO member_launches (member_id, request_id, day, title, tagline, body, tree, rendered, project_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM member_launches WHERE member_id = ?) < ?
    ON CONFLICT(member_id, request_id) DO NOTHING`)
    .bind(memberId, input.requestId, pacificDate.format(new Date()), launch.title, launch.tagline, launch.body,
      JSON.stringify(treeOf(launch.body)), README_VERSION, launch.projectId, memberId, memberId, MAX_LAUNCHES).run();
  const saved = await db.prepare('SELECT id FROM member_launches WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `A page can hold up to ${MAX_LAUNCHES} launches. Delete one to post another.` };
  return { status: 200, launch: await launchFor(db, saved.id, memberId) };
}

export async function changeLaunch(db, memberId, id, input, deleting) {
  const launchId = Number(id);
  if (!wholeNumber(launchId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;
  if (deleting) {
    const removed = await db.prepare('DELETE FROM member_launches WHERE id = ? AND member_id = ? AND revision = ?').bind(launchId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    // Its updates, upvotes and co-authors go with it.
    const cleanups = [
      db.prepare('DELETE FROM launch_updates WHERE launch_id = ?').bind(launchId),
      db.prepare('DELETE FROM launch_votes WHERE launch_id = ?').bind(launchId),
      db.prepare('DELETE FROM launch_coauthors WHERE launch_id = ?').bind(launchId),
    ];
    if (db.batch) await db.batch(cleanups);
    else for (const stmt of cleanups) await stmt.run();
    return { status: 200, ok: true };
  }
  const launch = await cleanLaunch(db, memberId, input);
  if (launch.problem) return { status: 400, message: launch.problem };
  // Its posting date stays as it was: an edited launch does not move to the top of the list.
  const saved = await db.prepare(`UPDATE member_launches SET title = ?, tagline = ?, body = ?, tree = ?, rendered = ?, project_id = ?, revision = revision + 1
    WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`)
    .bind(launch.title, launch.tagline, launch.body, JSON.stringify(treeOf(launch.body)), README_VERSION, launch.projectId,
      launchId, memberId, input.revision, memberId).run();
  if (!changed(saved)) return conflict;
  return { status: 200, launch: await launchFor(db, launchId, memberId) };
}

// ---------- upvotes ----------
//
// One a member, on launches other than their own. Who upvoted is stored so it can be taken back
// and counted once; it is never shown, only the count.

// { up: true | false }: sets whether this member upvotes the launch.
export async function voteOnLaunch(db, memberId, id, input) {
  const launchId = Number(id);
  if (!wholeNumber(launchId, 1)) return missing;
  if (typeof input.up !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  const launch = await db.prepare(`SELECT l.member_id AS memberId FROM member_launches l WHERE l.id = ? AND ${SHOWN}`).bind(launchId, memberId).first();
  if (!launch) return missing;
  if (launch.memberId === memberId) return { status: 400, message: 'A launch cannot be upvoted by its own author.' };
  if (input.up) {
    await db.prepare(`INSERT INTO launch_votes (launch_id, member_id) SELECT ?, ? WHERE ${NOT_OMITTED} ON CONFLICT(launch_id, member_id) DO NOTHING`)
      .bind(launchId, memberId, memberId).run();
  } else {
    await db.prepare('DELETE FROM launch_votes WHERE launch_id = ? AND member_id = ?').bind(launchId, memberId).run();
  }
  const now = await db.prepare('SELECT COUNT(*) AS votes, COALESCE(SUM(member_id = ?), 0) AS voted FROM launch_votes WHERE launch_id = ?').bind(memberId, launchId).first();
  return { status: 200, votes: Number(now.votes), voted: Boolean(Number(now.voted)) };
}

// ---------- updates to a launch ----------
//
// Short dated notes its author adds below it, in the way updates are added to an introduction:
// plain text with links, numbered oldest first by whoever shows them.

// An update a moderator hid is left out for everyone but its author (`readerId`).
export async function launchUpdates(db, launchId, readerId = null) {
  const { results } = await db.prepare(`SELECT id, day, body, revision, ${commentCount('launch-update', 'launch_updates.id')} AS commentCount,
    ${hiddenFlag('launch-update', 'launch_updates.id')} AS hidden FROM launch_updates
    WHERE launch_id = ? AND (member_id = ? OR ${notHidden('launch-update', 'launch_updates.id')}) ORDER BY id`).bind(launchId, readerId || '').all();
  return results.map(({ revision, hidden, ...update }) => linkedUpdate({ ...update, revision: Number(revision), ...(Number(hidden) ? { hidden: true } : {}) }));
}

const updateText = (input) => (typeof input.text === 'string' ? input.text.replace(/\r\n?/g, '\n').trim() : '');
const tooLong = { status: 400, message: 'Write an update of 1 to 4,000 characters.' };

// { text, requestId }, on one of the member's own launches.
export async function postLaunchUpdate(db, memberId, id, input) {
  const launchId = Number(id);
  if (!wholeNumber(launchId, 1)) return missing;
  const body = updateText(input);
  if (!body || body.length > 4000) return tooLong;
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  if (!await db.prepare('SELECT id FROM member_launches WHERE id = ? AND member_id = ?').bind(launchId, memberId).first()) return missing;
  await db.prepare(`INSERT INTO launch_updates (launch_id, member_id, request_id, day, body)
    SELECT ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM launch_updates WHERE launch_id = ?) < ?
    ON CONFLICT(member_id, request_id) DO NOTHING`)
    .bind(launchId, memberId, input.requestId, pacificDate.format(new Date()), body, memberId, launchId, MAX_LAUNCH_UPDATES).run();
  const saved = await db.prepare('SELECT launch_id AS launchId, body FROM launch_updates WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `A launch can have up to ${MAX_LAUNCH_UPDATES} updates.` };
  if (saved.launchId !== launchId || saved.body !== body) return { status: 409, message: 'An earlier version was posted. Reload to see it.' };
  return { status: 200, updates: await launchUpdates(db, launchId, memberId) };
}

export async function changeLaunchUpdate(db, memberId, id, input, deleting) {
  const updateId = Number(id);
  if (!wholeNumber(updateId, 1)) return { status: 400, message: 'That update could not be found.' };
  if (!wholeNumber(input.revision, 1)) return conflict;
  const body = deleting ? '' : updateText(input);
  if (!deleting && (!body || body.length > 4000)) return tooLong;
  const found = await db.prepare('SELECT launch_id AS launchId FROM launch_updates WHERE id = ? AND member_id = ?').bind(updateId, memberId).first();
  if (!found) return conflict;
  const result = deleting
    ? await db.prepare('DELETE FROM launch_updates WHERE id = ? AND member_id = ? AND revision = ?').bind(updateId, memberId, input.revision).run()
    : await db.prepare(`UPDATE launch_updates SET body = ?, revision = revision + 1 WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`)
      .bind(body, updateId, memberId, input.revision, memberId).run();
  if (!changed(result)) return conflict;
  return { status: 200, updates: await launchUpdates(db, found.launchId, memberId) };
}
