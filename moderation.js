import { readBatch } from './d1-reads.js';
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


export const REPORT_KINDS = ['launch', 'launch-update', 'update', 'ask', 'comment', 'ask-comment', 'page', 'vouch', 'guest-reachout', 'guest-opening'];
// Posts guests wrote (guest-board.js). They have no member as their author: `owner` is NULL and
// `guestName` names the guest. A reach-out can be reported only by the member it was sent to.
export const GUEST_KINDS = ['guest-reachout', 'guest-opening'];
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
  launch: "SELECT id, member_id AS owner, title || CASE WHEN tagline <> '' THEN ' — ' || tagline ELSE '' END AS text, id AS launchId FROM member_launches",
  'launch-update': 'SELECT id, member_id AS owner, body AS text, launch_id AS launchId FROM launch_updates',
  update: 'SELECT seq AS id, member_id AS owner, body AS text FROM profile_updates WHERE deleted = 0',
  ask: "SELECT id, member_id AS owner, title || ': ' || body AS text FROM member_asks",
  comment: `SELECT c.id, c.member_id AS owner, c.body AS text, c.launch_id AS launchId, c.launch_update_id AS updateId, c.profile_update_id AS progressId,
    COALESCE(l.member_id, p.member_id) AS pageOwner FROM comments c LEFT JOIN member_launches l ON l.id = c.launch_id
    LEFT JOIN profile_updates p ON p.seq = c.profile_update_id WHERE c.body <> ''`,
  'ask-comment': `SELECT c.id, c.member_id AS owner, c.body AS text, a.member_id AS pageOwner, a.id AS askId
    FROM ask_comments c JOIN member_asks a ON a.id = c.ask_id WHERE c.body <> ''`,
  page: "SELECT member_id AS id, member_id AS owner, readme AS text FROM member_pages WHERE readme <> ''",
  vouch: 'SELECT id, voucher_id AS owner, body AS text, vouchee_id AS pageOwner FROM vouches',
  'guest-reachout': `SELECT r.id, NULL AS owner, r.body AS text, r.member_id AS recipient, g.name AS guestName
    FROM guest_reachouts r JOIN guests g ON g.id = r.guest_id`,
  'guest-opening': `SELECT o.id, NULL AS owner, o.title || ': ' || o.body AS text, g.name AS guestName, o.closed
    FROM guest_openings o JOIN guests g ON g.id = o.guest_id`,
};

function targetQuery(kind) {
  // What guests wrote is shown to moderators as written: it is nobody's "Only you" page.
  if (GUEST_KINDS.includes(kind)) {
    return `SELECT t.*, 0 AS privateExcerpt, (${notHidden(kind, 't.id')}${kind === 'guest-opening' ? ' AND t.closed = 0' : ''}) AS visible
      FROM (${TARGETS[kind]}) t WHERE 1 = 1`;
  }
  const parent = ['vouch', 'comment', 'ask-comment'].includes(kind) ? 'COALESCE(t.pageOwner,t.owner)' : 't.owner';
  const owners = `(t.owner, ${parent})`;
  const tests = [notHidden(kind, 't.id')];
  if (kind === 'launch-update' || kind === 'comment') tests.push(notHidden('launch', 't.launchId'));
  if (kind === 'comment') tests.push(notHidden('launch-update', 't.updateId'), notHidden('update', 't.progressId'));
  if (kind === 'ask-comment') tests.push(notHidden('ask', 't.askId'));
  return `SELECT t.*, EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id IN ${owners} AND p.visibility IS NOT 'sqs') AS privateExcerpt,
    (${tests.join(' AND ')}) AS visible FROM (${TARGETS[kind]}) t
    WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id IN ${owners})`;
}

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
  const row = await db.prepare(targetQuery(kind) + ' AND t.id = ?').bind(kind === 'page' ? target : Number(target)).first();
  return row ? { ...row, kind, id: target } : null;
}

const oneLine = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

// { kind, id, reason, note? } from a signed-in member. The same member reporting the same post
// again changes nothing.
export async function fileReport(db, reporterId, input, now = Date.now(), members = null) {
  if (!reporterId) return { status: 403, message: 'Sign in again to send a report.' };
  if (!REASONS.includes(input.reason)) return { status: 400, message: 'Choose a reason.' };
  if (typeof input.note === 'string' && input.note.length > MAX_REPORT_NOTE) return { status: 400, message: `A note can be up to ${MAX_REPORT_NOTE} characters.` };
  const target = await targetOf(db, input.kind, input.id);
  if (!target || !target.visible || target.privateExcerpt || (members && !GUEST_KINDS.includes(target.kind) && (!members.has(target.owner) || (target.pageOwner && !members.has(target.pageOwner))))) return { status: 404, message: 'That post is no longer there.' };
  if (target.owner === reporterId) return { status: 400, message: 'You cannot report your own post. Edit or delete it instead.' };
  // Only the member a guest wrote to ever saw a reach-out.
  if (target.kind === 'guest-reachout' && target.recipient !== reporterId) return { status: 404, message: 'That post is no longer there.' };
  const open = await db.prepare("SELECT COUNT(*) AS n FROM reports WHERE reporter_id = ? AND status = 'open'").bind(reporterId).first();
  if (Number(open.n) >= MAX_OPEN_REPORTS) return { status: 429, message: 'You have many reports waiting already. A moderator will get to them soon.' };
  // Retrying an open report keeps its ID. Reopening a settled report takes
  // the new autoincrement ID so an old queue cannot dismiss it again.
  const stored = await db.prepare(`INSERT INTO reports (kind, target_id, reporter_id, reason, note, created, status)
    SELECT ?, ?, ?, ?, ?, ?, 'open' WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
    AND EXISTS (SELECT 1 FROM (${targetQuery(target.kind)}) WHERE id = ? AND visible AND NOT privateExcerpt)
    ON CONFLICT(kind, target_id, reporter_id) DO UPDATE SET
      id = CASE WHEN reports.status = 'open' THEN reports.id ELSE excluded.id END,
      reason = CASE WHEN reports.status = 'open' THEN reports.reason ELSE excluded.reason END,
      note = CASE WHEN reports.status = 'open' THEN reports.note ELSE excluded.note END,
      created = CASE WHEN reports.status = 'open' THEN reports.created ELSE excluded.created END, status = 'open'`)
    .bind(target.kind, target.id, reporterId, input.reason, oneLine(input.note, MAX_REPORT_NOTE), now, reporterId, target.kind === 'page' ? target.id : Number(target.id)).run();
  if (!stored.meta.changes) return { status: 404, message: 'That post is no longer there.' };
  return { status: 200, ok: true };
}

const snippet = (text) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 240 ? flat.slice(0, 240).trimEnd() + '…' : flat;
};

// For moderators: open reports grouped by post, the posts hidden now, and the latest actions.
// `describe(target)` returns { author, url } for a post's owner, from the server's own records.
export async function moderationQueue(db, describe) {
  const [{ results: open }, { results: hides }, { results: log }] = await readBatch(db, [
    db.prepare("SELECT id, kind, target_id, reason, note, created FROM reports WHERE status = 'open' ORDER BY created, id"),
    db.prepare('SELECT kind, target_id, reason, created FROM moderation_hides ORDER BY created DESC LIMIT 100'),
    db.prepare('SELECT id, actor_id, action, kind, target_id, note, created FROM moderation_log ORDER BY id DESC LIMIT 50'),
  ]);
  const groups = new Map();
  for (const row of open) {
    const key = row.kind + ':' + row.target_id;
    if (!groups.has(key)) groups.set(key, { kind: row.kind, id: row.target_id, count: 0, reasons: {}, notes: [], first: row.created, last: row.created });
    const group = groups.get(key);
    group.count++;
    group.throughReportId = Math.max(group.throughReportId || 0, row.id);
    group.reasons[row.reason] = (group.reasons[row.reason] || 0) + 1;
    if (row.note && group.notes.length < 5) group.notes.push(row.note);
    group.last = row.created;
  }
  const hidden = new Set(hides.map((row) => row.kind + ':' + row.target_id));

  const targets = new Map();
  const wanted = [...groups.values(), ...hides.map(row => ({ kind: row.kind, id: row.target_id }))];
  const kinds = REPORT_KINDS.filter(kind => wanted.some(item => item.kind === kind));
  const details = kinds.length ? await readBatch(db, kinds.map(kind => {
    const ids = wanted.filter(item => item.kind === kind).map(item => kind === 'page' ? item.id : Number(item.id));
    return db.prepare(targetQuery(kind) + ' AND t.id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids));
  })) : [];
  details.forEach(({ results }, i) => {
    const kind = kinds[i];
    for (const row of results) targets.set(kind + ':' + row.id, { ...row, kind, id: String(row.id) });
  });
  const excerpt = target => target.privateExcerpt ? { text: '', privateExcerpt: true } : { text: snippet(target.text) };
  const reports = [];
  for (const group of [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last)) {
    const target = targets.get(group.kind + ':' + group.id);
    reports.push({ ...group, ...(target ? { ...excerpt(target), ...describe(target) } : { gone: true }), hidden: hidden.has(group.kind + ':' + group.id) });
  }
  const hiddenPosts = [];
  for (const row of hides) {
    const target = targets.get(row.kind + ':' + row.target_id);
    hiddenPosts.push({ kind: row.kind, id: row.target_id, note: row.reason, created: row.created,
      ...(target ? { ...excerpt(target), ...describe(target) } : { gone: true }) });
  }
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
  if (input.action === 'hide') {
    const hiddenTarget = await targetOf(db, kind, id);
    if (!hiddenTarget) return { status: 404, message: 'That post is no longer there.' };
    if (kind === 'guest-reachout') {
      const reported = await db.prepare("SELECT 1 AS yes FROM reports WHERE kind = 'guest-reachout' AND target_id = ? LIMIT 1").bind(id).first();
      if (!reported) return { status: 404, message: 'That post is no longer there.' };
    }
    changed = await db.prepare('INSERT INTO moderation_hides (kind, target_id, hidden_by, reason, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, target_id) DO NOTHING')
      .bind(kind, id, actorId, note, now).run();
    if (changed.meta?.changes) {
      await db.prepare("UPDATE reports SET status = 'actioned' WHERE kind = ? AND target_id = ? AND status = 'open'").bind(kind, id).run();
    }
  } else if (input.action === 'restore') {
    changed = await db.prepare('DELETE FROM moderation_hides WHERE kind = ? AND target_id = ?').bind(kind, id).run();
  } else {
    // All reports open for this post at review time were grouped together.
    // Later reports have larger IDs, even if their timestamps are identical.
    const through = input.throughReportId;
    if (!Number.isSafeInteger(through) || through < 1) return { status: 409, message: 'Reload the reports before dismissing them.' };
    changed = await db.prepare(`UPDATE reports SET status = 'dismissed'
      WHERE kind = ? AND target_id = ? AND status = 'open' AND id <= ?
      AND EXISTS (SELECT 1 FROM reports WHERE id = ? AND kind = ? AND target_id = ? AND status = 'open')`)
      .bind(kind, id, through, through, kind, id).run();
  }
  if (!changed.meta || !changed.meta.changes) return { status: 409, message: 'Someone already did that. Reload to see the latest.' };
  await db.prepare('INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(actorId, input.action, kind, id, note, now).run();
  return { status: 200, ok: true };
}

// For erasure (scripts/forget.mjs): the posts of one member, by kind, as SQL that lists their IDs.
// `member` is an SQL literal for the member ID.
export const ownedTargets = (member) => ({
  launch: `SELECT CAST(id AS TEXT) FROM member_launches WHERE member_id = ${member}`,
  'launch-update': `SELECT CAST(id AS TEXT) FROM launch_updates WHERE member_id = ${member}`,
  update: `SELECT CAST(seq AS TEXT) FROM profile_updates WHERE member_id = ${member}`,
  ask: `SELECT CAST(id AS TEXT) FROM member_asks WHERE member_id = ${member}`,
  comment: `SELECT CAST(id AS TEXT) FROM comments WHERE member_id = ${member} OR launch_id IN (SELECT id FROM member_launches WHERE member_id = ${member}) OR launch_update_id IN (SELECT id FROM launch_updates WHERE member_id = ${member}) OR profile_update_id IN (SELECT seq FROM profile_updates WHERE member_id = ${member})`,
  'ask-comment': `SELECT CAST(id AS TEXT) FROM ask_comments WHERE member_id = ${member} OR ask_id IN (SELECT id FROM member_asks WHERE member_id = ${member})`,
  page: `SELECT ${member}`,
  vouch: `SELECT CAST(id AS TEXT) FROM vouches WHERE voucher_id = ${member}`,
  // Requests guests sent this member: the member is the only one who saw them.
  'guest-reachout': `SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE member_id = ${member}`,
});

// How many reports are waiting, for the moderator's link to the queue.
export async function openReportCount(db) {
  const row = await db.prepare("SELECT COUNT(DISTINCT kind || ':' || target_id) AS n FROM reports WHERE status = 'open'").first();
  return Number(row ? row.n : 0);
}
