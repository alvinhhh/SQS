// The home feed, follows, saved posts and one search box for the whole site.
//
// The feed is what members already see on the launches, asks and member pages, newest first, in
// one list: launches, launch updates, progress updates and open asks and offers. "Following"
// narrows it to members the reader follows; "Saved" to the posts the reader saved.
//
// Who follows whom and what a member saved are private to that member. A member is told when
// someone follows them (the follower is named, as with any other notification), and only the
// member themself sees how many followers they have.

import { commentCount } from './comments.js';
import { notHidden } from './moderation.js';
import { parseCatalogDay } from './sunday-log.js';

export const FEED_PAGE = 20;
export const FEED_DEPTH = 200;          // how far back each kind of post is read for the feed
export const MAX_FOLLOWS = 500;
export const MAX_BOOKMARKS = 500;
export const BOOKMARK_KINDS = ['launch', 'launch-update', 'update', 'ask', 'playbook', 'bounty'];
export const MIN_SEARCH = 2;
export const MAX_SEARCH = 80;
const SEARCH_EACH = 6;
const EXCERPT = 280;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const RANK = { launch: 0, playbook: 1, 'launch-update': 2, update: 3, ask: 4, bounty: 5 };

const fold = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const excerpt = (text) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT ? flat.slice(0, EXCERPT - 1).trimEnd() + '…' : flat;
};
const dayValue = (day) => parseCatalogDay(day)?.getTime() || 0;
const likeOf = (words) => '%' + words.replace(/[\\%_]/g, '\\$&') + '%';

// What a reader may see of a post by `alias`.member_id: their own, or a post on a page members can
// see, from someone still listed, that no moderator hid. One ? (the reader).
const shown = (alias, kind, id = alias + '.id') => `(${alias}.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = ${alias}.member_id AND g.visibility = 'private'))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = ${alias}.member_id) AND ${notHidden(kind, id)}`;

// ---------- follows ----------

export async function setFollow(db, followerId, followeeId, on, now = Date.now()) {
  if (followerId === followeeId) return { status: 400, message: 'You cannot follow yourself.' };
  if (on) {
    const count = await db.prepare('SELECT COUNT(*) AS n FROM follows WHERE follower_id = ?').bind(followerId).first();
    if (Number(count.n) >= MAX_FOLLOWS) return { status: 409, message: `You can follow up to ${MAX_FOLLOWS} members.` };
    const added = await db.prepare(`INSERT INTO follows (follower_id, followee_id, created) SELECT ?, ?, ? WHERE ${NOT_OMITTED}
      ON CONFLICT(follower_id, followee_id) DO NOTHING`).bind(followerId, followeeId, now, followerId).run();
    return { status: 200, following: true, added: Boolean(added.meta && added.meta.changes) };
  }
  await db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').bind(followerId, followeeId).run();
  return { status: 200, following: false, added: false };
}

export async function isFollowing(db, followerId, followeeId) {
  return Boolean(await db.prepare('SELECT 1 AS yes FROM follows WHERE follower_id = ? AND followee_id = ?').bind(followerId, followeeId).first());
}

export async function followerIds(db, followeeId) {
  const { results } = await db.prepare('SELECT follower_id FROM follows WHERE followee_id = ? ORDER BY created LIMIT 1000').bind(followeeId).all();
  return results.map((row) => row.follower_id);
}

export async function followingIds(db, followerId) {
  const { results } = await db.prepare('SELECT followee_id FROM follows WHERE follower_id = ?').bind(followerId).all();
  return new Set(results.map((row) => row.followee_id));
}

// ---------- saved posts ----------

export function cleanBookmark(input) {
  if (!input || !BOOKMARK_KINDS.includes(input.kind) || !Number.isSafeInteger(input.id) || input.id < 1) return null;
  return { kind: input.kind, id: String(input.id) };
}

export async function setBookmark(db, memberId, input, now = Date.now()) {
  const target = cleanBookmark(input);
  if (!target || typeof input.saved !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  if (input.saved) {
    const count = await db.prepare('SELECT COUNT(*) AS n FROM bookmarks WHERE member_id = ?').bind(memberId).first();
    if (Number(count.n) >= MAX_BOOKMARKS) return { status: 409, message: `You can save up to ${MAX_BOOKMARKS} posts. Remove some first.` };
    await db.prepare(`INSERT INTO bookmarks (member_id, kind, target_id, created) SELECT ?, ?, ?, ? WHERE ${NOT_OMITTED}
      ON CONFLICT(member_id, kind, target_id) DO NOTHING`).bind(memberId, target.kind, target.id, now, memberId).run();
  } else {
    await db.prepare('DELETE FROM bookmarks WHERE member_id = ? AND kind = ? AND target_id = ?').bind(memberId, target.kind, target.id).run();
  }
  return { status: 200, saved: input.saved };
}

async function bookmarksOf(db, memberId) {
  if (!memberId) return new Map();
  const { results } = await db.prepare('SELECT kind, target_id, created FROM bookmarks WHERE member_id = ?').bind(memberId).all();
  return new Map(results.map((row) => [row.kind + ':' + row.target_id, Number(row.created)]));
}

// ---------- the feed ----------

// Every kind of post, read with the same visibility rules. `extra(alias)` narrows each query
// (to followed members, or to saved posts) and `limit` caps how many of each are read.
async function posts(db, reader, { extra = () => ({ sql: '', values: [] }), limit = FEED_DEPTH, now = Date.now() } = {}) {
  // `before`: values for any ? that comes ahead of the reader's in the query.
  const run = async (sql, alias, kind, before = []) => {
    const more = extra(alias, kind);
    const { results } = await db.prepare(sql.replace('/*more*/', more.sql) + ` LIMIT ${Number(limit) | 0}`).bind(...before, reader, ...more.values).all();
    return results;
  };
  const [launches, launchUpdates, progress, asks, playbooks, bounties] = await Promise.all([
    run(`SELECT l.id, l.member_id AS memberId, l.day, l.title, l.tagline AS text,
        (SELECT COUNT(*) FROM launch_votes v WHERE v.launch_id = l.id) AS votes, ${commentCount('launch', 'l.id')} AS comments
      FROM member_launches l WHERE ${shown('l', 'launch')} /*more*/ ORDER BY l.id DESC`, 'l', 'launch'),
    run(`SELECT u.id, u.member_id AS memberId, u.day, l.title, u.body AS text, l.id AS launchId, ${commentCount('launch-update', 'u.id')} AS comments
      FROM launch_updates u JOIN member_launches l ON l.id = u.launch_id AND l.member_id = u.member_id
      WHERE ${shown('u', 'launch-update')} AND ${notHidden('launch', 'l.id')} /*more*/ ORDER BY u.id DESC`, 'u', 'launch-update'),
    run(`SELECT u.seq AS id, u.member_id AS memberId, u.day, u.body AS text, ${commentCount('update', 'u.seq')} AS comments
      FROM profile_updates u WHERE u.deleted = 0 AND ${shown('u', 'update', 'u.seq')} /*more*/ ORDER BY u.seq DESC`, 'u', 'update'),
    run(`SELECT a.id, a.member_id AS memberId, a.day, a.created, a.kind AS askKind, a.title, a.body AS text, ${commentCount('ask', 'a.id')} AS comments
      FROM member_asks a WHERE a.resolved = 0 AND a.expires > ? AND ${shown('a', 'ask')} /*more*/ ORDER BY a.id DESC`, 'a', 'ask', [now]),
    run(`SELECT b.id, b.member_id AS memberId, b.day, b.created, b.title, b.summary AS text, (SELECT COUNT(*) FROM playbook_votes v WHERE v.playbook_id = b.id) AS votes
      FROM member_playbooks b WHERE ${shown('b', 'playbook')} /*more*/ ORDER BY b.id DESC`, 'b', 'playbook'),
    run(`SELECT t.id, t.member_id AS memberId, t.day, t.created, t.title, t.body AS text, t.reward
      FROM member_bounties t WHERE t.status = 'open' AND ${shown('t', 'bounty')} /*more*/ ORDER BY t.id DESC`, 't', 'bounty'),
  ]);
  return [
    ...launches.map((row) => ({ type: 'launch', ...row })),
    ...launchUpdates.map((row) => ({ type: 'launch-update', ...row })),
    ...progress.map((row) => ({ type: 'update', ...row })),
    ...asks.map((row) => ({ type: 'ask', ...row })),
    ...playbooks.map((row) => ({ type: 'playbook', ...row })),
    ...bounties.map((row) => ({ type: 'bounty', ...row })),
  ];
}

function line(row, saved) {
  const item = {
    type: row.type, id: Number(row.id), memberId: row.memberId, day: row.day,
    ...(row.title ? { title: row.title } : {}), text: excerpt(row.text),
    comments: Number(row.comments || 0),
    ...(row.type === 'launch' || row.type === 'playbook' ? { votes: Number(row.votes || 0) } : {}),
    ...(row.reward ? { reward: row.reward } : {}),
    ...(row.launchId ? { launchId: Number(row.launchId) } : {}),
    ...(row.askKind ? { askKind: row.askKind } : {}),
  };
  if (saved.has(row.type + ':' + row.id)) item.saved = true;
  return item;
}

const newestFirst = (a, b) => dayValue(b.day) - dayValue(a.day) || (Number(b.created || 0) - Number(a.created || 0)) || RANK[a.type] - RANK[b.type] || b.id - a.id;

// One page of the feed. `scope`: 'all', 'following' or 'saved'. `next`: how many to skip.
export async function homeFeed(db, readerId, members, { scope = 'all', next = null, now = Date.now() } = {}) {
  const skip = next === null || next === '' ? 0 : Number(next);
  if (!Number.isSafeInteger(skip) || skip < 0 || skip > 4 * FEED_DEPTH) return { status: 400, message: 'That page of the feed could not be found.' };
  if (!['all', 'following', 'saved'].includes(scope)) return { status: 400, message: 'That feed could not be found.' };
  const reader = readerId || '';
  const saved = await bookmarksOf(db, readerId);
  let rows;
  if (scope === 'saved') {
    if (!readerId) return { status: 200, items: [], next: null };
    const byKind = (kind) => [...saved.keys()].filter((key) => key.startsWith(kind + ':')).map((key) => Number(key.slice(kind.length + 1)));
    rows = await posts(db, reader, {
      now, limit: MAX_BOOKMARKS,
      extra: (alias, kind) => {
        const ids = byKind(kind);
        const column = kind === 'update' ? alias + '.seq' : alias + '.id';
        return ids.length ? { sql: ` AND ${column} IN (${ids.map(() => '?').join(',')})`, values: ids } : { sql: ' AND 0', values: [] };
      },
    });
    // Saved posts come in the order they were saved, latest first.
    rows.sort((a, b) => (saved.get(b.type + ':' + b.id) || 0) - (saved.get(a.type + ':' + a.id) || 0));
  } else {
    if (scope === 'following' && !readerId) return { status: 200, items: [], next: null };
    rows = await posts(db, reader, {
      now,
      extra: scope === 'following'
        ? (alias) => ({ sql: ` AND ${alias}.member_id IN (SELECT followee_id FROM follows WHERE follower_id = ?)`, values: [readerId] })
        : undefined,
    });
    rows.sort(newestFirst);
  }
  const listed = rows.filter((row) => members.has(row.memberId));
  const page = listed.slice(skip, skip + FEED_PAGE).map((row) => line(row, saved));
  return { status: 200, items: page, next: skip + FEED_PAGE < listed.length ? skip + FEED_PAGE : null };
}

// ---------- search ----------

// One search over members (names, Discord usernames and subjects), launches, open asks and
// offers, progress updates and projects. Each kind gives its best few; nothing a reader could not
// already find on its own page is returned.
export async function searchAll(db, readerId, members, query, now = Date.now()) {
  const words = String(query || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH);
  if (words.length < MIN_SEARCH) return { status: 400, message: `Type at least ${MIN_SEARCH} letters.` };
  const reader = readerId || '';
  const folded = fold(words).split(' ').filter(Boolean);
  const people = [];
  for (const [id, member] of members) {
    const hay = fold([member.name, member.discord, ...(member.subjects || [])].join(' '));
    if (folded.every((word) => hay.includes(word))) people.push(id);
    if (people.length >= 8) break;
  }
  const like = likeOf(words);
  const has = (...columns) => '(' + columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ') + ')';
  const run = async (sql, count, ...before) => (await db.prepare(sql + ` LIMIT ${SEARCH_EACH * 2}`).bind(...before, reader, ...Array(count).fill(like)).all()).results;
  const saved = await bookmarksOf(db, readerId);
  const [launches, asks, updates, projects, playbooks, bounties] = await Promise.all([
    run(`SELECT 'launch' AS type, l.id, l.member_id AS memberId, l.day, l.title, l.tagline AS text, ${commentCount('launch', 'l.id')} AS comments,
        (SELECT COUNT(*) FROM launch_votes v WHERE v.launch_id = l.id) AS votes
      FROM member_launches l WHERE ${shown('l', 'launch')} AND ${has('l.title', 'l.tagline', 'l.body')} ORDER BY l.id DESC`, 3),
    run(`SELECT 'ask' AS type, a.id, a.member_id AS memberId, a.day, a.kind AS askKind, a.title, a.body AS text, ${commentCount('ask', 'a.id')} AS comments
      FROM member_asks a WHERE a.resolved = 0 AND a.expires > ? AND ${shown('a', 'ask')} AND ${has('a.title', 'a.body')} ORDER BY a.id DESC`, 2, now),
    run(`SELECT 'update' AS type, u.seq AS id, u.member_id AS memberId, u.day, u.body AS text, ${commentCount('update', 'u.seq')} AS comments
      FROM profile_updates u WHERE u.deleted = 0 AND ${shown('u', 'update', 'u.seq')} AND ${has('u.body')} ORDER BY u.seq DESC`, 1),
    run(`SELECT p.id, p.member_id AS memberId, p.title, p.description AS text FROM member_projects p
      WHERE (p.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = p.member_id AND g.visibility = 'private'))
        AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = p.member_id)
        AND ${has('p.title', 'p.description')} ORDER BY p.id DESC`, 2),
    run(`SELECT 'playbook' AS type, b.id, b.member_id AS memberId, b.day, b.title, b.summary AS text, (SELECT COUNT(*) FROM playbook_votes v WHERE v.playbook_id = b.id) AS votes
      FROM member_playbooks b WHERE ${shown('b', 'playbook')} AND ${has('b.title', 'b.summary', 'b.body')} ORDER BY b.id DESC`, 3),
    run(`SELECT 'bounty' AS type, t.id, t.member_id AS memberId, t.day, t.title, t.body AS text, t.reward
      FROM member_bounties t WHERE t.status = 'open' AND ${shown('t', 'bounty')} AND ${has('t.title', 't.body', 't.reward')} ORDER BY t.id DESC`, 3),
  ]);
  const keep = (rows) => rows.filter((row) => members.has(row.memberId)).slice(0, SEARCH_EACH);
  return {
    status: 200,
    query: words,
    members: people,
    launches: keep(launches).map((row) => line(row, saved)),
    asks: keep(asks).map((row) => line(row, saved)),
    updates: keep(updates).map((row) => line(row, saved)),
    playbooks: keep(playbooks).map((row) => line(row, saved)),
    bounties: keep(bounties).map((row) => line(row, saved)),
    projects: keep(projects).map((row) => ({ id: Number(row.id), memberId: row.memberId, title: row.title, text: excerpt(row.text) })),
  };
}
