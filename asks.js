// Asks & Offers board: short, auto-expiring (14-day) posts where members ask for feedback,
// intros or collaborators, or offer ways they can help the cohort.
// Every write takes the member id from the verified session, never from the browser.

import { commentCount } from './comments.js';
import { hiddenFlag, notHidden } from './moderation.js';
import { linkedUpdate } from './profiles.js';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const missing = { status: 404, message: 'That post is unavailable.' };
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;

export const ASK_KINDS = ['feedback', 'intro', 'collaborator', 'offer', 'other'];
export const ASK_TTL_DAYS = 14;
export const ASK_TTL_MS = ASK_TTL_DAYS * 24 * 60 * 60 * 1000;
export const MAX_ASKS = 50;
export const MAX_OPEN_ASKS = 15;
export const MAX_ASK_TITLE = 140;
export const MAX_ASK_BODY = 2000;
export const MAX_ASK_SEARCH = 80;

// A post a moderator hid is kept from everyone but its author.
const SHOWN = `(a.member_id = ? OR (NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = a.member_id AND g.visibility IS NOT 'sqs')
    AND ${notHidden('ask', 'a.id')}))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = a.member_id)`;

const fold = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const multiLine = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '');

async function cleanAsk(db, memberId, input) {
  const kind = ASK_KINDS.includes(input.kind) ? input.kind : null;
  if (!kind) return { problem: 'Choose a category from the list.' };
  const title = oneLine(input.title);
  if (!title || title.length > MAX_ASK_TITLE) {
    return { problem: `Give the post a title of up to ${MAX_ASK_TITLE} characters.` };
  }
  const body = multiLine(input.body);
  if (!body || body.length > MAX_ASK_BODY) {
    return { problem: `Write the details: 1 to ${MAX_ASK_BODY.toLocaleString('en-US')} characters.` };
  }
  const projectId = input.projectId == null || input.projectId === '' ? null : Number(input.projectId);
  if (projectId !== null) {
    const project = wholeNumber(projectId, 1)
      ? await db.prepare('SELECT id FROM member_projects WHERE id = ? AND member_id = ?').bind(projectId, memberId).first()
      : null;
    if (!project) return { problem: 'That project is no longer on your page. Reload and try again.' };
  }
  return { kind, title, body, projectId };
}

function readAskRow(row, now) {
  const created = Number(row.created);
  const expires = Number(row.expires);
  const resolved = Boolean(Number(row.resolved));
  const expired = expires <= now;
  const daysLeft = expired ? 0 : Math.max(1, Math.ceil((expires - now) / (24 * 60 * 60 * 1000)));
  const base = linkedUpdate({
    id: Number(row.id),
    memberId: row.member_id,
    day: row.day,
    created,
    expires,
    daysLeft,
    expired,
    ...(Number(row.expires) - ASK_TTL_MS > Number(row.created) ? { renewedDay: pacificDate.format(new Date(Number(row.expires) - ASK_TTL_MS)) } : {}),
    resolved,
    kind: row.kind,
    title: row.title,
    body: row.body,
    commentCount: Number(row.commentCount || 0),
    revision: Number(row.revision),
    ...(row.project ? { projectId: Number(row.projectId), project: row.project } : {}),
    ...(Number(row.hidden) ? { hidden: true } : {}),
  });
  return base;
}

const SELECT_ASK = `SELECT a.id, a.member_id, a.day, a.created, a.expires, a.kind, a.title, a.body, a.resolved, a.revision,
  a.project_id AS projectId, p.title AS project,
  ${commentCount('ask', 'a.id')} AS commentCount, ${hiddenFlag('ask', 'a.id')} AS hidden
  FROM member_asks a LEFT JOIN member_projects p ON p.id = a.project_id AND p.member_id = a.member_id`;

// All visible asks and offers for members currently in the directory.
// `onlyMembers` keeps it to posts by those members in the query itself (guests: only members who
// share their asks), and `openOnly` to posts still open.
export async function asksFeed(db, ownId, members, byline, { kind = '', q = '', state = 'open', mine = false, now = Date.now(), onlyMembers = null, openOnly = false, prepareBylines } = {}) {
  const where = [SHOWN];
  const values = [ownId || ''];
  if (onlyMembers) { where.push('a.member_id IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify([...onlyMembers])); }
  if (openOnly) { where.push('a.resolved = 0 AND a.expires > ?'); values.push(now); }
  const { results } = await db.prepare(`${SELECT_ASK} WHERE ${where.join(' AND ')} ORDER BY a.id DESC`).bind(...values).all();
  const visible = (results || []).map((row) => readAskRow(row, now)).filter((item) => members.has(item.memberId));

  const isArchive = state === 'archive';
  const mineOnly = Boolean(mine);
  const wantKind = ASK_KINDS.includes(kind) ? kind : '';
  const words = fold(String(q || '').slice(0, MAX_ASK_SEARCH)).split(' ').filter(Boolean);

  const openItems = visible.filter((item) => !item.resolved && !item.expired);
  const archiveItems = visible.filter((item) => item.resolved || item.expired);

  const pool = isArchive ? archiveItems : openItems;
  const scoped = mineOnly ? pool.filter((item) => item.memberId === ownId) : pool;

  const counts = Object.fromEntries(ASK_KINDS.map((k) => [k, 0]));
  const searched = scoped.filter((item) => {
    if (!words.length) return true;
    const who = byline(item.memberId);
    const hay = fold([item.title, item.body, item.kind, item.project || '', who.author, who.authorDiscord].join(' '));
    return words.every((w) => hay.includes(w));
  });

  for (const item of searched) counts[item.kind]++;
  const filtered = searched.filter(item => !wantKind || item.kind === wantKind);
  if (prepareBylines) await prepareBylines(filtered.map(item => item.memberId));
  const asks = filtered.map(({ memberId, revision, ...item }) => ({
    ...item,
    ...byline(memberId),
    ...(memberId === ownId ? { you: true, revision } : {}),
  }));

  return {
    asks,
    counts,
    openTotal: openItems.length,
    archiveTotal: archiveItems.length,
  };
}

export async function createAsk(db, memberId, input, now = Date.now()) {
  const ask = await cleanAsk(db, memberId, input);
  if (ask.problem) return { status: 400, message: ask.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };

  const existing = await db.prepare(`${SELECT_ASK} WHERE a.member_id = ? AND a.request_id = ?`).bind(memberId, input.requestId).first();
  if (existing) return { status: 200, ask: readAskRow(existing, now) };

  const openRow = await db.prepare('SELECT COUNT(*) AS n FROM member_asks WHERE member_id = ? AND resolved = 0 AND expires > ?').bind(memberId, now).first();
  if (Number(openRow?.n || 0) >= MAX_OPEN_ASKS) {
    return { status: 400, message: `You can have up to ${MAX_OPEN_ASKS} active posts at once. Resolve or delete one first.` };
  }

  const day = pacificDate.format(new Date(now));
  const expires = now + ASK_TTL_MS;
  await db.prepare(
    `INSERT INTO member_asks (member_id, request_id, day, created, expires, kind, title, body, project_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM member_asks WHERE member_id = ? AND resolved = 0 AND expires > ?) < ? AND ${NOT_OMITTED} AND (SELECT COUNT(*) FROM member_asks WHERE member_id = ?) < ?
     ON CONFLICT(member_id, request_id) DO NOTHING`
  ).bind(memberId, input.requestId, day, now, expires, ask.kind, ask.title, ask.body, ask.projectId, memberId, now, MAX_OPEN_ASKS, memberId, memberId, MAX_ASKS).run();

  const saved = await db.prepare(`${SELECT_ASK} WHERE a.member_id = ? AND a.request_id = ?`).bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `You can keep up to ${MAX_ASKS} asks and offers. Delete an old one to post another.` };
  return { status: 200, ask: readAskRow(saved, now) };
}

export async function changeAsk(db, memberId, id, input, deleting, now = Date.now()) {
  const askId = Number(id);
  if (!wholeNumber(askId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;

  if (deleting) {
    const removed = await db.prepare('DELETE FROM member_asks WHERE id = ? AND member_id = ? AND revision = ?').bind(askId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    await db.prepare('DELETE FROM ask_comments WHERE ask_id = ?').bind(askId).run();
    return { status: 200, ok: true };
  }

  const current = await db.prepare('SELECT * FROM member_asks WHERE id = ? AND member_id = ?').bind(askId, memberId).first();
  if (!current) return missing;

  // Quick status actions (resolve/reopen or renew 14d) may omit title/body/kind and reuse current values.
  const merged = {
    kind: input.kind !== undefined ? input.kind : current.kind,
    title: input.title !== undefined ? input.title : current.title,
    body: input.body !== undefined ? input.body : current.body,
    projectId: input.projectId !== undefined ? input.projectId : current.project_id,
  };
  const ask = await cleanAsk(db, memberId, merged);
  if (ask.problem) return { status: 400, message: ask.problem };

  const resolved = input.resolved !== undefined ? (input.resolved ? 1 : 0) : Number(current.resolved);
  const renew = input.renew === true;
  const nextExpires = renew ? now + ASK_TTL_MS : Number(current.expires);
  const nextResolved = renew && input.resolved === undefined ? 0 : resolved;

  const wasOpen = !Number(current.resolved) && Number(current.expires) > now;
  const willBeOpen = !nextResolved && nextExpires > now;
  if (!wasOpen && willBeOpen) {
    const openRow = await db.prepare('SELECT COUNT(*) AS n FROM member_asks WHERE member_id = ? AND resolved = 0 AND expires > ?').bind(memberId, now).first();
    if (Number(openRow?.n || 0) >= MAX_OPEN_ASKS) {
      return { status: 400, message: `You can have up to ${MAX_OPEN_ASKS} active posts at once. Resolve or delete one first.` };
    }
  }

  const saved = await db.prepare(
    `UPDATE member_asks SET kind = ?, title = ?, body = ?, project_id = ?, resolved = ?, expires = ?, revision = revision + 1
     WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED} AND (? OR (SELECT COUNT(*) FROM member_asks WHERE member_id = ? AND resolved = 0 AND expires > ?) < ?)`
  ).bind(ask.kind, ask.title, ask.body, ask.projectId, nextResolved, nextExpires, askId, memberId, input.revision, memberId, Number(wasOpen || !willBeOpen), memberId, now, MAX_OPEN_ASKS).run();
  if (!changed(saved)) return conflict;

  const updated = await db.prepare(`${SELECT_ASK} WHERE a.id = ? AND a.member_id = ?`).bind(askId, memberId).first();
  return { status: 200, ask: readAskRow(updated, now) };
}
