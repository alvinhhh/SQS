// Reports from members, and what moderators do about them.
//
// Any signed-in member can report a post they can see. A report holds the kind of post, which one,
// a reason from a short list, an optional note, who sent it and when. Moderators (roles.js) see
// the reports grouped by post, with the reasons and notes but never who sent them, and can hide a
// post, bring a hidden post back, or dismiss the reports. Every one of those actions is written to
// a log that moderators can read.
//
// A hidden post is kept from every member but its author, who sees that a moderator hid it. Nothing
// is deleted: restoring a post shows it again as it was.

import { notify } from './notifications.js';

export const REPORT_KINDS = ['launch', 'launch-update', 'update', 'ask', 'comment', 'ask-comment', 'page', 'vouch', 'playbook', 'bounty', 'post-comment'];
export const REASONS = ['spam', 'harassment', 'personal-info', 'inappropriate', 'other'];
export const MAX_REPORT_NOTE = 500;
export const MAX_ACTION_NOTE = 300;
export const MAX_OPEN_REPORTS = 30;   // open reports one member can have at a time

// SQL that is true when a post of `kind`, whose ID is the expression `column`, is not hidden.
// `kind` is always one of REPORT_KINDS, written here, never taken from a request.
export const notHidden = (kind, column) =>
  `NOT EXISTS (SELECT 1 FROM moderation_hides h WHERE h.kind = '${kind}' AND h.target_id = CAST(${column} AS TEXT))`;
export const hiddenFlag = (kind, column) =>
  `EXISTS (SELECT 1 FROM moderation_hides h WHERE h.kind = '${kind}' AND h.target_id = CAST(${column} AS TEXT))`;

// What a report can point at: who wrote it, its words, and where it is shown.
const TARGETS = {
  launch: 'SELECT member_id AS owner, title || CASE WHEN tagline <> \'\' THEN \' — \' || tagline ELSE \'\' END AS text, id AS launchId FROM member_launches WHERE id = ?',
  'launch-update': 'SELECT member_id AS owner, body AS text, launch_id AS launchId FROM launch_updates WHERE id = ?',
  update: 'SELECT member_id AS owner, body AS text FROM profile_updates WHERE seq = ? AND deleted = 0',
  ask: 'SELECT member_id AS owner, title || \': \' || body AS text FROM member_asks WHERE id = ?',
  comment: `SELECT c.member_id AS owner, c.body AS text, COALESCE(c.launch_id, (SELECT u.launch_id FROM launch_updates u WHERE u.id = c.launch_update_id)) AS launchId,
    (SELECT u.member_id FROM profile_updates u WHERE u.seq = c.profile_update_id) AS pageOwner FROM comments c WHERE c.id = ? AND c.body <> ''`,
  'ask-comment': 'SELECT member_id AS owner, body AS text FROM ask_comments WHERE id = ? AND body <> \'\'',
  'post-comment': "SELECT member_id AS owner, body AS text, kind AS postKind, target_id AS postId FROM post_comments WHERE id = ? AND body <> ''",
  page: 'SELECT member_id AS owner, readme AS text FROM member_pages WHERE member_id = ? AND readme <> \'\'',
  vouch: 'SELECT voucher_id AS owner, body AS text, vouchee_id AS pageOwner FROM vouches WHERE id = ?',
  playbook: "SELECT member_id AS owner, title || ': ' || summary AS text FROM member_playbooks WHERE id = ?",
  bounty: "SELECT member_id AS owner, title || ' (' || reward || '): ' || body AS text FROM member_bounties WHERE id = ?",
};

const wholeNumber = (value) => Number.isSafeInteger(value) && value > 0;
// A page is reported by its owner's member ID (the server finds it from the page key); everything
// else by its own number.
export function cleanTarget(kind, id) {
  if (!REPORT_KINDS.includes(kind)) return null;
  if (kind === 'page') return /^\d{1,25}$/.test(String(id || '')) ? String(id) : null;
  const number = Number(id);
  return wholeNumber(number) ? String(number) : null;
}

export async function targetOf(db, kind, id) {
  const target = cleanTarget(kind, id);
  if (!target) return null;
  const row = await db.prepare(TARGETS[kind]).bind(kind === 'page' ? target : Number(target)).first();
  return row ? { kind, id: target, ...row } : null;
}

const oneLine = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

// { kind, id, reason, note? } from a signed-in member. The same member reporting the same post
// again changes nothing.
export async function fileReport(db, reporterId, input, now = Date.now()) {
  if (!reporterId) return { status: 403, message: 'Sign in again to send a report.' };
  if (!REASONS.includes(input.reason)) return { status: 400, message: 'Choose a reason.' };
  if (typeof input.note === 'string' && input.note.length > MAX_REPORT_NOTE) return { status: 400, message: `A note can be up to ${MAX_REPORT_NOTE} characters.` };
  const target = await targetOf(db, input.kind, input.id);
  if (!target) return { status: 404, message: 'That post is no longer there.' };
  if (target.owner === reporterId) return { status: 400, message: 'You cannot report your own post. Edit or delete it instead.' };
  const open = await db.prepare("SELECT COUNT(*) AS n FROM reports WHERE reporter_id = ? AND status = 'open'").bind(reporterId).first();
  if (Number(open.n) >= MAX_OPEN_REPORTS) return { status: 429, message: 'You have many reports waiting already. A moderator will get to them soon.' };
  await db.prepare(`INSERT INTO reports (kind, target_id, reporter_id, reason, note, created, status) VALUES (?, ?, ?, ?, ?, ?, 'open')
    ON CONFLICT(kind, target_id, reporter_id) DO UPDATE SET reason = excluded.reason, note = excluded.note, created = excluded.created, status = 'open'
    WHERE reports.status <> 'open'`)
    .bind(target.kind, target.id, reporterId, input.reason, oneLine(input.note, MAX_REPORT_NOTE), now).run();
  return { status: 200, ok: true };
}

const snippet = (text) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 240 ? flat.slice(0, 240).trimEnd() + '…' : flat;
};

// For moderators: open reports grouped by post, the posts hidden now, and the latest actions.
// `describe(target)` returns { author, url } for a post's owner, from the server's own records.
export async function moderationQueue(db, describe) {
  const { results: open } = await db.prepare(`SELECT kind, target_id, reason, note, created FROM reports WHERE status = 'open' ORDER BY created`).all();
  const groups = new Map();
  for (const row of open) {
    const key = row.kind + ':' + row.target_id;
    if (!groups.has(key)) groups.set(key, { kind: row.kind, id: row.target_id, count: 0, reasons: {}, notes: [], first: row.created, last: row.created });
    const group = groups.get(key);
    group.count++;
    group.reasons[row.reason] = (group.reasons[row.reason] || 0) + 1;
    if (row.note && group.notes.length < 5) group.notes.push(row.note);
    group.last = row.created;
  }
  const { results: hides } = await db.prepare('SELECT kind, target_id, reason, created FROM moderation_hides ORDER BY created DESC LIMIT 100').all();
  const hidden = new Set(hides.map((row) => row.kind + ':' + row.target_id));

  const reports = [];
  for (const group of [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last)) {
    const target = await targetOf(db, group.kind, group.id);
    reports.push({ ...group, ...(target ? { text: snippet(target.text), ...describe(target) } : { gone: true }), hidden: hidden.has(group.kind + ':' + group.id) });
  }
  const hiddenPosts = [];
  for (const row of hides) {
    const target = await targetOf(db, row.kind, row.target_id);
    hiddenPosts.push({ kind: row.kind, id: row.target_id, note: row.reason, created: row.created,
      ...(target ? { text: snippet(target.text), ...describe(target) } : { gone: true }) });
  }
  const { results: log } = await db.prepare('SELECT id, actor_id, action, kind, target_id, note, created FROM moderation_log ORDER BY id DESC LIMIT 50').all();
  return { reports, hidden: hiddenPosts, log };
}

// { action: 'hide' | 'restore' | 'dismiss', kind, id, note? } from a moderator. The caller checks
// that `actorId` is a moderator.
export async function moderate(db, actorId, input, now = Date.now()) {
  if (!['hide', 'restore', 'dismiss'].includes(input.action)) return { status: 400, message: 'Unknown action.' };
  const kind = input.kind;
  const id = cleanTarget(kind, input.id);
  if (!id) return { status: 404, message: 'That post is no longer there.' };
  if (typeof input.note === 'string' && input.note.length > MAX_ACTION_NOTE) return { status: 400, message: `A note can be up to ${MAX_ACTION_NOTE} characters.` };
  const note = oneLine(input.note, MAX_ACTION_NOTE);
  let changed;
  let hiddenTarget = null;
  if (input.action === 'hide') {
    hiddenTarget = await targetOf(db, kind, id);
    if (!hiddenTarget) return { status: 404, message: 'That post is no longer there.' };
    changed = await db.prepare('INSERT INTO moderation_hides (kind, target_id, hidden_by, reason, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, target_id) DO NOTHING')
      .bind(kind, id, actorId, note, now).run();
    await db.prepare("UPDATE reports SET status = 'actioned' WHERE kind = ? AND target_id = ? AND status = 'open'").bind(kind, id).run();
  } else if (input.action === 'restore') {
    changed = await db.prepare('DELETE FROM moderation_hides WHERE kind = ? AND target_id = ?').bind(kind, id).run();
  } else {
    changed = await db.prepare("UPDATE reports SET status = 'dismissed' WHERE kind = ? AND target_id = ? AND status = 'open'").bind(kind, id).run();
  }
  if (!changed.meta || !changed.meta.changes) return { status: 409, message: 'Someone already did that. Reload to see the latest.' };
  await db.prepare('INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(actorId, input.action, kind, id, note, now).run();
  // The author is told their post was hidden; not by whom.
  if (hiddenTarget) {
    await notify(db, { memberId: hiddenTarget.owner, kind: 'hidden', targetKind: kind, targetId: id,
      meta: hiddenTarget.launchId ? { launchId: Number(hiddenTarget.launchId) } : null, now });
  }
  return { status: 200, ok: true };
}

// For erasure (scripts/forget.mjs): the posts of one member, by kind, as SQL that lists their IDs.
// `member` is an SQL literal for the member ID.
export const ownedTargets = (member) => ({
  launch: `SELECT CAST(id AS TEXT) FROM member_launches WHERE member_id = ${member}`,
  'launch-update': `SELECT CAST(id AS TEXT) FROM launch_updates WHERE member_id = ${member}`,
  update: `SELECT CAST(seq AS TEXT) FROM profile_updates WHERE member_id = ${member}`,
  ask: `SELECT CAST(id AS TEXT) FROM member_asks WHERE member_id = ${member}`,
  comment: `SELECT CAST(id AS TEXT) FROM comments WHERE member_id = ${member}`,
  'ask-comment': `SELECT CAST(id AS TEXT) FROM ask_comments WHERE member_id = ${member}`,
  'post-comment': `SELECT CAST(id AS TEXT) FROM post_comments WHERE member_id = ${member}`,
  page: `SELECT ${member}`,
  vouch: `SELECT CAST(id AS TEXT) FROM vouches WHERE voucher_id = ${member}`,
  playbook: `SELECT CAST(id AS TEXT) FROM member_playbooks WHERE member_id = ${member}`,
  bounty: `SELECT CAST(id AS TEXT) FROM member_bounties WHERE member_id = ${member}`,
});

// How many reports are waiting, for the moderator's link to the queue.
export async function openReportCount(db) {
  const row = await db.prepare("SELECT COUNT(DISTINCT kind || ':' || target_id) AS n FROM reports WHERE status = 'open'").first();
  return Number(row ? row.n : 0);
}
