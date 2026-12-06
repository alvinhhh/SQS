// In-site notifications: a member's inbox.
//
// A notification says that something happened to one of the member's own things: a comment on
// their post, a mention, an upvote, an intro request or its answer, a post about to leave the open
// board, a post a moderator hid, the week's ship log, a new follower, a launch from someone they follow,
// an invitation to co-author a launch or its answer, a vouch, or news about a bounty. It holds what kind it is, what it is
// about (by kind and number), who did it when that is already visible to the member, and when.
// The words of posts are not copied: titles are looked up when the inbox is read.
//
// Unread notifications about the same thing are folded into one with a count ("3 new comments").
// Nothing here is sent outside the site: there is no email and no Discord bot.

export const NOTICE_KINDS = ['comment', 'mention', 'upvote', 'intro-request', 'intro-answer', 'ask-expiring', 'hidden', 'digest', 'follow', 'followed-launch', 'coauthor-invite', 'coauthor-answer', 'vouch', 'bounty-offer', 'bounty-taken', 'bounty-done', 'guest-in', 'guest-reachout'];
export const INBOX_SIZE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';

// Adds a notification for `memberId`. `once`: only if there has never been one about this thing
// (for reminders and the weekly digest). A failure here never stops what caused it.
export async function notify(db, { memberId, kind, actorId = null, targetKind, targetId, meta = null, once = false, now = Date.now() }) {
  if (!db || !memberId || memberId === actorId || !NOTICE_KINDS.includes(kind)) return false;
  const target = String(targetId);
  const extra = meta ? JSON.stringify(meta) : null;
  try {
    if (once) {
      const seen = await db.prepare('SELECT 1 AS seen FROM notifications WHERE member_id = ? AND kind = ? AND target_kind = ? AND target_id = ?')
        .bind(memberId, kind, targetKind, target).first();
      if (seen) return false;
    } else {
      const folded = await db.prepare(`UPDATE notifications SET count = count + 1, actor_id = ?, created = ?, meta = COALESCE(?, meta)
        WHERE member_id = ? AND kind = ? AND target_kind = ? AND target_id = ? AND read = 0`)
        .bind(actorId, now, extra, memberId, kind, targetKind, target).run();
      if (folded.meta && folded.meta.changes) return true;
    }
    const added = await db.prepare(`INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, meta, created)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED}`)
      .bind(memberId, kind, actorId, targetKind, target, extra, now, memberId).run();
    return Boolean(added.meta && added.meta.changes);
  } catch (error) {
    console.error('Could not add a notification.');
    return false;
  }
}

// The newest notifications, newest first.
export async function noticesFor(db, memberId, limit = INBOX_SIZE) {
  const { results } = await db.prepare(`SELECT id, kind, actor_id, target_kind, target_id, meta, count, read, created
    FROM notifications WHERE member_id = ? ORDER BY created DESC, id DESC LIMIT ${Number(limit) | 0}`).bind(memberId).all();
  return results.map((row) => {
    let meta = null;
    try { meta = row.meta ? JSON.parse(row.meta) : null; } catch { /* shown without it */ }
    return { id: Number(row.id), kind: row.kind, actorId: row.actor_id, targetKind: row.target_kind, targetId: row.target_id,
      meta, count: Number(row.count), read: Boolean(Number(row.read)), created: Number(row.created) };
  });
}

export async function unreadCount(db, memberId) {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE member_id = ? AND read = 0').bind(memberId).first();
  return Number(row ? row.n : 0);
}

// Marks everything up to and including notification `upTo` as read (all of them when it is absent).
export async function markRead(db, memberId, upTo = null) {
  if (upTo === null) {
    await db.prepare('UPDATE notifications SET read = 1 WHERE member_id = ? AND read = 0').bind(memberId).run();
  } else {
    await db.prepare('UPDATE notifications SET read = 1 WHERE member_id = ? AND read = 0 AND id <= ?').bind(memberId, upTo).run();
  }
}

// Whether the member gets the weekly ship log in their inbox. On unless they turned it off.
export async function digestWanted(db, memberId) {
  const row = await db.prepare('SELECT digest FROM notification_settings WHERE member_id = ?').bind(memberId).first();
  return row ? Boolean(Number(row.digest)) : true;
}

export async function setDigest(db, memberId, on) {
  await db.prepare(`INSERT INTO notification_settings (member_id, digest) SELECT ?, ? WHERE ${NOT_OMITTED}
    ON CONFLICT(member_id) DO UPDATE SET digest = excluded.digest`).bind(memberId, on ? 1 : 0, memberId).run();
}

// Who is mentioned in a comment: "@handle" for a listed member's Discord username.
export function mentionedIn(text, members) {
  const handles = new Set([...String(text || '').matchAll(/(^|[^\w@])@([a-z0-9_.]{2,32})/gi)].map((match) => match[2].toLowerCase()));
  if (!handles.size) return [];
  const found = [];
  for (const [id, member] of members) {
    if (member.discord && handles.has(String(member.discord).toLowerCase())) found.push(id);
  }
  return found.slice(0, 5);
}

// ---------- scheduled upkeep (worker.js runs this every hour) ----------

// Read notifications go after 90 days and unread ones after 180.
export async function pruneNotices(db, now = Date.now()) {
  const gone = await db.prepare('DELETE FROM notifications WHERE (read = 1 AND created < ?) OR created < ?').bind(now - 90 * DAY_MS, now - 180 * DAY_MS).run();
  return Number(gone.meta?.changes || 0);
}

// One reminder for each open ask or offer that leaves the open board within two days.
export async function askReminders(db, members, notHiddenAsk, now = Date.now()) {
  const { results } = await db.prepare(`SELECT a.id, a.member_id FROM member_asks a WHERE a.resolved = 0 AND a.expires > ? AND a.expires <= ?
    AND ${notHiddenAsk}`).bind(now, now + 2 * DAY_MS).all();
  let sent = 0;
  for (const row of results) {
    if (members.has(row.member_id) && await notify(db, { memberId: row.member_id, kind: 'ask-expiring', targetKind: 'ask', targetId: row.id, once: true, now })) sent++;
  }
  return sent;
}

// The week's ship log, once, to every listed member who wants it, when the week had any posts.
export async function weeklyDigest(db, members, week, stats, now = Date.now()) {
  if (!stats || !(stats.launchCount + stats.totalUpdates)) return 0;
  const meta = { launches: stats.launchCount, updates: stats.totalUpdates, builders: stats.builderCount };
  const { results: off } = await db.prepare('SELECT member_id FROM notification_settings WHERE digest = 0').all();
  const skip = new Set(off.map((row) => row.member_id));
  let sent = 0;
  for (const memberId of members.keys()) {
    if (skip.has(memberId)) continue;
    if (await notify(db, { memberId, kind: 'digest', targetKind: 'week', targetId: week, meta, once: true, now })) sent++;
  }
  return sent;
}
