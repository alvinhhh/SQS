import { bylineIdentity } from './public-view.js';
import { notHidden } from './moderation.js';
import { mentionedIn, notify } from './notifications.js';

// The launch ID on a launch-update comment also ties its lifetime to the whole launch.
const targets = {
  launch: {
    table: 'comments',
    column: 'launch_id',
    source: 'SELECT member_id AS owner, id AS launchId FROM member_launches WHERE id = ?',
  },
  'launch-update': {
    table: 'comments',
    column: 'launch_update_id',
    source: `SELECT l.member_id AS owner, l.id AS launchId FROM launch_updates u
      JOIN member_launches l ON l.id = u.launch_id AND l.member_id = u.member_id WHERE u.id = ?`,
  },
  update: {
    table: 'comments',
    column: 'profile_update_id',
    source: 'SELECT member_id AS owner, NULL AS launchId FROM profile_updates WHERE seq = ? AND deleted = 0',
  },
  ask: {
    table: 'ask_comments',
    column: 'ask_id',
    source: 'SELECT member_id AS owner, NULL AS launchId FROM member_asks WHERE id = ?',
  },
  playbook: {
    table: 'post_comments',
    column: 'target_id',
    source: 'SELECT member_id AS owner, NULL AS launchId FROM member_playbooks WHERE id = ?',
  },
  bounty: {
    table: 'post_comments',
    column: 'target_id',
    source: 'SELECT member_id AS owner, NULL AS launchId FROM member_bounties WHERE id = ?',
  },
};
// The kind a moderator hides a comment as, by the table it is in.
const HIDE_KINDS = { comments: 'comment', ask_comments: 'ask-comment', post_comments: 'post-comment' };
// A comment a moderator hid is left out for everyone, as a deleted one is.
const visibleAuthor = (table) => `c.body <> '' AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = c.member_id)
  AND ${notHidden(HIDE_KINDS[table], 'c.id')}`;
const missing = { status: 404, message: 'This discussion is unavailable.' };
const validId = n => Number.isSafeInteger(n) && n > 0;
const pageSize = 30;

function match(kind, id) {
  return 'c.' + targets[kind].column + ' = ' + id + (kind === 'launch' ? ' AND c.launch_update_id IS NULL' : '')
    + (targets[kind].table === 'post_comments' ? ` AND c.kind = '${kind}'` : '');
}

export function commentCount(kind, id) {
  return `(SELECT COUNT(*) FROM ${targets[kind].table} c WHERE ${match(kind, id)} AND ${visibleAuthor(targets[kind].table)})`;
}

// A second check in each mutation makes a privacy change or erasure effective even for an
// already-open composer. The parent owner and the comment byline both come from the server.
export async function commentsFor(db, members, reader, username, method, params) {
  const { kind } = params;
  const id = Number(params.id);
  if (typeof kind !== 'string' || !Object.hasOwn(targets, kind) || !validId(id)) return missing;
  const before = method === 'GET' && params.before != null ? Number(params.before) : null;
  if (before !== null && !validId(before)) return missing;
  const { table, source } = targets[kind];
  const visible = `SELECT * FROM (${source}) t WHERE NOT EXISTS
    (SELECT 1 FROM catalog_omissions o WHERE o.member_id = t.owner)
    AND (t.owner = ? OR (NOT EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id = t.owner AND p.visibility = 'private')
      AND ${notHidden(kind, String(id))}))`;
  const who = reader || '';
  const parent = await db.prepare(visible).bind(id, who).first();
  if (!parent || !members.has(parent.owner)) return missing;
  const allowed = visible + ' AND t.owner = ?';
  const scope = [id, who, parent.owner];
  const thread = match(kind, '?');
  if (method !== 'GET') {
    if (!reader || !username) return { status: 403, message: 'A catalog entry is required to comment.' };
    const permitted = allowed + ' AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
    if (method === 'POST') {
      const body = typeof params.text === 'string' ? params.text.trim() : '';
      if (!body || body.length > 1000) return { status: 400, message: 'Write a comment of up to 1,000 characters.' };
      if (typeof params.requestId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(params.requestId)) return { status: 400, message: 'Reload and try again.' };
      let inserted;
      if (table === 'post_comments') {
        inserted = await db.prepare(`INSERT INTO post_comments (member_id, request_id, username, body, created, kind, target_id)
          SELECT ?, ?, ?, ?, ?, ?, ? FROM (${permitted}) WHERE 1
          ON CONFLICT(member_id, request_id) DO NOTHING`)
          .bind(reader, params.requestId, username, body, Date.now(), kind, id, ...scope, reader).run();
      } else if (kind === 'ask') {
        inserted = await db.prepare(`INSERT INTO ask_comments (member_id, request_id, username, body, created, ask_id)
          SELECT ?, ?, ?, ?, ?, ? FROM (${permitted}) WHERE 1
          ON CONFLICT(member_id, request_id) DO NOTHING`)
          .bind(reader, params.requestId, username, body, Date.now(), id, ...scope, reader).run();
      } else {
        inserted = await db.prepare(`INSERT INTO comments (member_id, request_id, username, body, created, launch_id, launch_update_id, profile_update_id)
          SELECT ?, ?, ?, ?, ?, launchId, ?, ? FROM (${permitted}) WHERE 1
          ON CONFLICT(member_id, request_id) DO NOTHING`)
          .bind(reader, params.requestId, username, body, Date.now(), kind === 'launch-update' ? id : null,
            kind === 'update' ? id : null, ...scope, reader).run();
      }
      const saved = await db.prepare(`SELECT c.id FROM ${table} c WHERE ${thread} AND c.member_id = ? AND c.request_id = ? AND c.body = ?`)
        .bind(id, reader, params.requestId, body).first();
      if (!saved) return { status: 409, message: 'This discussion changed. Reload before posting.' };
      // A new comment (not a retry of the same one) tells the post's author, and anyone it mentions.
      if (inserted.meta && inserted.meta.changes) {
        const about = { targetKind: kind, targetId: id, meta: parent.launchId ? { launchId: Number(parent.launchId) } : null };
        await notify(db, { memberId: parent.owner, kind: 'comment', actorId: reader, ...about });
        for (const mentioned of mentionedIn(body, members)) {
          if (mentioned !== parent.owner) await notify(db, { memberId: mentioned, kind: 'mention', actorId: reader, ...about });
        }
      }
    } else {
      if (!validId(params.commentId)) return missing;
      const removed = await db.prepare(`UPDATE ${table} AS c SET body = '', username = '' WHERE c.id = ? AND ${thread}
        AND c.body <> '' AND EXISTS (${permitted} AND (t.owner = ? OR c.member_id = ?))`)
        .bind(params.commentId, id, ...scope, reader, reader, reader).run();
      if (!removed.meta.changes) return missing;
    }
  }
  const { results } = await db.prepare(`SELECT c.id, c.member_id, c.username, c.body, c.created, c.member_id = ? AS mine
    FROM ${table} c WHERE ${thread} AND ${visibleAuthor(table)} AND EXISTS (${allowed})
    ${before ? 'AND c.id < ?' : ''} ORDER BY c.id DESC LIMIT ${pageSize + 1}`)
    .bind(who, id, ...scope, ...(before ? [before] : [])).all();
  const count = await db.prepare(`SELECT ${commentCount(kind, '?')} AS n FROM (${allowed})`).bind(id, ...scope).first();
  if (!count) return missing;
  // The member ID stays here; the flair and picture of whoever wrote it go out with the comment.
  const comments = results.slice(0, pageSize).reverse().map(({ mine, member_id: author, ...row }) =>
    ({ ...row, ...(row.body ? bylineIdentity(members.get(author)) : {}), mine: Boolean(mine), canDelete: Boolean(mine) || reader === parent.owner }));
  return { status: 200, comments, count: count.n, canPost: Boolean(reader && username),
    before: results.length > pageSize ? comments[0].id : null };
}
