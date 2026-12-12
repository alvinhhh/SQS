// Guests: investors, angels, people hiring and mentors from outside SQS, nominated by members and
// admitted only after a moderator or Academy staff member approves them.
//
// A member nominates a guest (their name, firm, what kind of guest, what they look for). The
// nomination and its first cosign are written together, so there is never a guest nobody cosigns.
// Additional members can cosign as endorsements, but every guest requires moderator or Academy
// staff approval before they can enter. Only cosigns from members still in the catalog count. Any
// cosigner can take their cosign back at any time; a moderator can take back an approval, suspend
// the guest or remove them. A guest nobody cosigns any more is deleted with everything they wrote.
//
// Guests never sign in with Discord. A cosigner (or a moderator) makes a private sign-in link and
// sends it to the guest themselves. The link works once, and only for seven days. Only a hash of it
// is kept. Every session a guest holds carries `token_version`; making a new link, signing out,
// losing approval, being suspended or dropping below the cosigns needed all change it, which ends
// every session at once, including copies of the cookie.
//
// Members choose what guests see: nothing unless they turn it on, and then only the kinds of post
// they pick (`shares`), with their age only if they also choose that (`age`) and have not removed it
// from their entry. Guests can ask to reach a member only if the member turned on 'reach', which
// needs 'page' too: a guest is never asked to write to someone whose page they cannot see.

import { canOrganize } from './roles.js';

export const GUEST_KINDS = ['investor', 'angel', 'hiring', 'mentor'];
export const SHARE_KINDS = ['page', 'launches', 'asks', 'reach'];
export const MAX_COSIGNS = 5;
export const MAX_GUESTS_LISTED = 200;
export const LINK_DAYS = 7;
export const LINK_MS = LINK_DAYS * 24 * 60 * 60 * 1000;
export const MAX_GUEST_NAME = 80;
export const MAX_GUEST_FIRM = 80;
export const MAX_GUEST_LOOKING = 400;
export const MAX_GUEST_SITE = 200;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const wholeNumber = (value) => Number.isSafeInteger(value) && value > 0;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : '');
const changed = (result) => Boolean(result && result.meta && Number(result.meta.changes));
const missing = { status: 404, message: 'This guest is unavailable.' };

// Cosigns that count: from members who have not been erased. Members who left the directory are
// left out by the caller too (see admitted), which this SQL cannot see.
const COSIGNS = `(SELECT COUNT(*) FROM guest_cosigns c WHERE c.guest_id = g.id
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = c.member_id))`;
const APPROVED = `(g.approved_by IS NOT NULL AND g.approved_by <> ''
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = g.approved_by))`;
// A guest is let in only while they are not suspended, someone still cosigns them, and a
// moderator or Academy staff member (who has not been erased) has approved them. Uses alias `g`.
export const ACTIVE = `(g.suspended = 0 AND ${COSIGNS} >= 1 AND ${APPROVED})`;
const COSIGNERS = `(SELECT json_group_array(c.member_id) FROM (SELECT member_id FROM guest_cosigns WHERE guest_id = g.id
  AND member_id NOT IN (SELECT member_id FROM catalog_omissions) ORDER BY created) c)`;
// Whether the guest holds a way in: a link not yet used or run out, or a session still current.
// Two ?: the oldest a link may be made, and now.
// Never NULL, so `NOT HAS_LINK` means what it says.
const HAS_LINK = `(COALESCE(g.token_hash IS NOT NULL AND g.token_created > ?, 0) OR COALESCE(g.session_version = g.token_version AND g.session_until > ?, 0))`;
// Ending every session and every unused link a guest holds.
const ENDED = 'token_version = token_version + 1, token_hash = NULL, token_created = NULL, session_version = NULL, session_until = NULL';

export async function sha256(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function batch(db, statements) {
  if (db.batch) return db.batch(statements);
  const results = [];
  for (const statement of statements) results.push(await statement.run());
  return results;
}

// ---------- how guests name members ----------

const memberKeys = new Map();
function memberKeyFor(secret) {
  if (!memberKeys.has(secret)) {
    memberKeys.set(secret, crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  }
  return memberKeys.get(secret);
}

// The key a guest sees for a member: keyed with the site's secret and kept apart from every other
// use of it, so it is neither the member's page key nor anything a guest can turn into a Discord ID.
export async function guestMemberKey(memberId, secret) {
  const signature = await crypto.subtle.sign('HMAC', await memberKeyFor(secret), new TextEncoder().encode('guest-member:' + memberId));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---------- what a member shares with guests ----------

// Do not salvage a partial grant from a malformed permission or cosigner list.
function readList(text, allowed) {
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list) && list.every(allowed)) return list;
  } catch { /* deny access */ }
  return [];
}

const readCosigners = text => readList(text, id => typeof id === 'string' && id.length > 0);
const readShares = text => {
  const shares = readList(text, kind => SHARE_KINDS.includes(kind));
  return SHARE_KINDS.filter(kind => shares.includes(kind) && (kind !== 'reach' || shares.includes('page')));
};

export async function guestSharing(db, memberId) {
  const row = await db.prepare('SELECT shares, age FROM guest_sharing WHERE member_id = ?').bind(memberId).first();
  const shares = readShares(row?.shares);
  return { shares, age: shares.length > 0 && Number(row.age) === 1 };
}

// { shares: ['page', 'launches', ...], age: true | false }. Sharing nothing deletes the row.
// Letting guests ask to reach you needs your page shared with them too.
export async function saveGuestSharing(db, memberId, input, now = Date.now()) {
  const asked = Array.isArray(input.shares) ? input.shares : null;
  if (!asked || asked.some((kind) => !SHARE_KINDS.includes(kind)) || typeof input.age !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  if (asked.includes('reach') && !asked.includes('page')) {
    return { status: 400, message: 'Show guests your page to let them ask to reach you.' };
  }
  const shares = SHARE_KINDS.filter((kind) => asked.includes(kind));
  if (!shares.length) {
    await db.prepare('DELETE FROM guest_sharing WHERE member_id = ?').bind(memberId).run();
  } else {
    await db.prepare(`INSERT INTO guest_sharing (member_id, shares, age, updated) SELECT ?, ?, ?, ? WHERE ${NOT_OMITTED}
      ON CONFLICT(member_id) DO UPDATE SET shares = excluded.shares, age = excluded.age, updated = excluded.updated`)
      .bind(memberId, JSON.stringify(shares), input.age ? 1 : 0, now, memberId).run();
  }
  return { status: 200, sharing: await guestSharing(db, memberId) };
}

// Everything members share with guests, in one query: [{ memberId, shares, age }], from pages not
// set to "Only you" and members not erased. `reach` is dropped where `page` is missing.
export async function sharingRows(db) {
  const { results } = await db.prepare(`SELECT s.member_id AS memberId, s.shares, s.age FROM guest_sharing s
    WHERE NOT EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id = s.member_id AND p.visibility IS NOT 'sqs')
      AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = s.member_id)`).all();
  return (results || []).map((row) => {
    const shares = readShares(row.shares);
    return { memberId: row.memberId, shares, age: shares.includes('page') && Number(row.age) === 1 };
  });
}

// ---------- nominating, cosigning and approving ----------

function cleanGuest(input) {
  const name = oneLine(input.name);
  if (!name || name.length > MAX_GUEST_NAME) return { problem: `Give the guest's name, up to ${MAX_GUEST_NAME} characters.` };
  const firm = oneLine(input.firm);
  if (firm.length > MAX_GUEST_FIRM) return { problem: `A firm or company can be up to ${MAX_GUEST_FIRM} characters.` };
  if (!GUEST_KINDS.includes(input.kind)) return { problem: 'Choose what kind of guest this is.' };
  const looking = oneLine(input.looking);
  if (!looking || looking.length > MAX_GUEST_LOOKING) return { problem: `Say what they are looking for, up to ${MAX_GUEST_LOOKING} characters.` };
  const site = oneLine(input.site);
  if (site) {
    let parsed = null;
    try { parsed = new URL(site); } catch { parsed = null; }
    if (site.length > MAX_GUEST_SITE || !parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname.includes('.')) {
      return { problem: 'Give a web address that starts with https://, or leave it empty.' };
    }
  }
  return { name, firm, kind: input.kind, looking, site };
}

function readGuest(row, readerId) {
  const cosigners = readCosigners(row.cosigners);
  return {
    id: Number(row.id), name: row.name, firm: row.firm, kind: row.kind, looking: row.looking, site: row.site,
    created: Number(row.created), cosigners, approved: Boolean(Number(row.approved_valid)),
    approvedBy: row.approved_by || null,
    suspended: Boolean(Number(row.suspended)), hasLink: Boolean(Number(row.has_link)),
    ...(readerId && row.nominated_by === readerId ? { nominated: true } : {}),
    ...(readerId && cosigners.includes(readerId) ? { cosigned: true } : {}),
    ...(row.last_seen ? { lastSeen: Number(row.last_seen) } : {}),
  };
}

// Whether a guest is in: not suspended, approved by a current moderator/staff member (who is not
// omitted or opted out), and still cosigned by at least one listed member (`members`).
export function admitted(guest, members = null, roles = null, optOut = null) {
  if (!guest || guest.suspended || !guest.approved || !Array.isArray(guest.cosigners)) return false;
  if (roles && !canOrganize(guest.approvedBy, roles)) return false;
  if (optOut && optOut.has(guest.approvedBy)) return false;
  const listed = members ? guest.cosigners.filter((id) => members.has(id)).length : guest.cosigners.length;
  return listed >= 1;
}

const GUEST_SELECT = `SELECT g.id, g.nominated_by, g.name, g.firm, g.kind, g.looking, g.site, g.created, g.approved_by,
  (${APPROVED}) AS approved_valid, g.suspended, g.last_seen,
  ${HAS_LINK} AS has_link, ${COSIGNERS} AS cosigners FROM guests g`;

// The latest guests, for members: who they are, who cosigned them, and whether they are in.
export async function guestList(db, readerId, now = Date.now()) {
  const { results } = await db.prepare(`${GUEST_SELECT} ORDER BY g.id DESC LIMIT ${MAX_GUESTS_LISTED}`).bind(now - LINK_MS, now).all();
  return results.map((row) => readGuest(row, readerId));
}

export async function guestFor(db, id, readerId = '', now = Date.now()) {
  if (!wholeNumber(Number(id))) return null;
  const row = await db.prepare(`${GUEST_SELECT} WHERE g.id = ?`).bind(now - LINK_MS, now, Number(id)).first();
  return row ? readGuest(row, readerId) : null;
}

const underCap = `(SELECT COUNT(*) FROM guest_cosigns WHERE member_id = ?) < ${MAX_COSIGNS}`;
const capped = { status: 400, message: `You can cosign up to ${MAX_COSIGNS} guests. Take back a cosign first.` };

// The nomination and the nominator's cosign are one write: both or neither.
export async function nominateGuest(db, memberId, input, now = Date.now()) {
  const guest = cleanGuest(input);
  if (guest.problem) return { status: 400, message: guest.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  const already = await db.prepare('SELECT id FROM guests WHERE nominated_by = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (already) return { status: 200, guest: await guestFor(db, already.id, memberId, now) };
  await batch(db, [
    db.prepare(`INSERT INTO guests (nominated_by, request_id, name, firm, kind, looking, site, created)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND ${underCap} ON CONFLICT(nominated_by, request_id) DO NOTHING`)
      .bind(memberId, input.requestId, guest.name, guest.firm, guest.kind, guest.looking, guest.site, now, memberId, memberId),
    db.prepare(`INSERT INTO guest_cosigns (guest_id, member_id, created) SELECT id, ?, ? FROM guests
      WHERE nominated_by = ? AND request_id = ? AND ${NOT_OMITTED} AND ${underCap} ON CONFLICT(guest_id, member_id) DO NOTHING`)
      .bind(memberId, now, memberId, input.requestId, memberId, memberId),
    // Should the cosign not have gone in, the guest does not stay either.
    db.prepare('DELETE FROM guests WHERE nominated_by = ? AND request_id = ? AND NOT EXISTS (SELECT 1 FROM guest_cosigns c WHERE c.guest_id = guests.id)')
      .bind(memberId, input.requestId),
  ]);
  const saved = await db.prepare('SELECT id FROM guests WHERE nominated_by = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) {
    const omitted = await db.prepare('SELECT 1 AS omitted FROM catalog_omissions WHERE member_id = ?').bind(memberId).first();
    return omitted ? { status: 403, message: 'A catalog entry is required to nominate a guest.' } : capped;
  }
  return { status: 200, guest: await guestFor(db, saved.id, memberId, now), created: true };
}

// Whether any report, hide or moderation log references this guest's reach-outs or openings.
const GUEST_FLAGGED = (idSql) => `(
  EXISTS (SELECT 1 FROM reports WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id = ${idSql}))
  OR EXISTS (SELECT 1 FROM moderation_hides WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id = ${idSql}))
  OR EXISTS (SELECT 1 FROM moderation_log WHERE kind = 'guest-reachout' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id = ${idSql}))
  OR EXISTS (SELECT 1 FROM reports WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id = ${idSql}))
  OR EXISTS (SELECT 1 FROM moderation_hides WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id = ${idSql}))
  OR EXISTS (SELECT 1 FROM moderation_log WHERE kind = 'guest-opening' AND target_id IN (SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id = ${idSql}))
)`;

// The statements that delete a guest and everything they left behind: reports, hides and moderation
// log rows about what they wrote, their board posts with the interest in them, and their reach-outs.
// With `onlyUnsigned`, each one does nothing unless nobody cosigns the guest any more AND (when
// `preserveFlagged` is true) no moderation evidence exists for their posts.
export function purgeGuest(db, guestId, onlyUnsigned = false, preserveFlagged = false, actorId = null) {
  const unsigned = onlyUnsigned ? ' AND NOT EXISTS (SELECT 1 FROM guest_cosigns WHERE guest_id = ?)' : '';
  const safe = preserveFlagged ? ` AND NOT ${GUEST_FLAGGED('?')}` : '';
  const actor = actorId ? ` AND ${NOT_OMITTED}` : '';
  const extra = [...(onlyUnsigned ? [guestId] : []), ...(preserveFlagged ? [guestId, guestId, guestId, guestId, guestId, guestId] : []), ...(actorId ? [actorId] : [])];
  const bind = (statement, ...values) => statement.bind(...values, ...extra);
  const reachouts = 'SELECT CAST(id AS TEXT) FROM guest_reachouts WHERE guest_id = ?';
  const openings = 'SELECT CAST(id AS TEXT) FROM guest_openings WHERE guest_id = ?';
  return [
    ...['reports', 'moderation_hides', 'moderation_log'].flatMap((table) => [
      bind(db.prepare(`DELETE FROM ${table} WHERE kind = 'guest-reachout' AND target_id IN (${reachouts})${unsigned}${safe}${actor}`), guestId),
      bind(db.prepare(`DELETE FROM ${table} WHERE kind = 'guest-opening' AND target_id IN (${openings})${unsigned}${safe}${actor}`), guestId),
    ]),
    bind(db.prepare(`DELETE FROM opening_interest WHERE opening_id IN (SELECT id FROM guest_openings WHERE guest_id = ?)${unsigned}${safe}${actor}`), guestId),
    bind(db.prepare(`DELETE FROM guest_openings WHERE guest_id = ?${unsigned}${safe}${actor}`), guestId),
    bind(db.prepare(`DELETE FROM guest_reachouts WHERE guest_id = ?${unsigned}${safe}${actor}`), guestId),
    bind(db.prepare(`DELETE FROM guests WHERE id = ?${unsigned}${safe}${actor}`), guestId),
  ];
}

// A member adds (`on: true`) or takes back their cosign. If taking back a cosign drops the guest
// below what lets them in (or comes from the original nominator), every session ends immediately.
// A guest left with no cosigns is deleted unless moderation evidence exists for their posts, in
// which case they are suspended and preserved for moderators.
export async function cosignGuest(db, memberId, id, on, now = Date.now()) {
  const before = await guestFor(db, id, memberId, now);
  if (!before) return missing;
  if (on) {
    if (before.cosigned) return { status: 200, guest: before };
    const added = await db.prepare(`INSERT INTO guest_cosigns (guest_id, member_id, created)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM guests WHERE id = ?) AND ${NOT_OMITTED} AND ${underCap}
      ON CONFLICT(guest_id, member_id) DO NOTHING`).bind(before.id, memberId, now, before.id, memberId, memberId).run();
    if (!changed(added)) {
      const current = await guestFor(db, before.id, memberId, now);
      if (current && current.cosigned) return { status: 200, guest: current };
      return capped;
    }
  } else {
    if (!before.cosigned) return { status: 200, guest: before };
    await batch(db, [
      db.prepare('DELETE FROM guest_cosigns WHERE guest_id = ? AND member_id = ?').bind(before.id, memberId),
      db.prepare(`UPDATE guests SET suspended = CASE WHEN (SELECT COUNT(*) FROM guest_cosigns c WHERE c.guest_id = guests.id) = 0 THEN 1 ELSE suspended END,
        ${ENDED} WHERE id IN (SELECT g.id FROM guests g WHERE g.id = ? AND (NOT ${ACTIVE} OR g.nominated_by = ?))`).bind(before.id, memberId),
      ...purgeGuest(db, before.id, true, true),
    ]);
    const after = await guestFor(db, before.id, memberId, now);
    if (!after) return { status: 200, removed: true };
    return { status: 200, guest: after };
  }
  return { status: 200, guest: await guestFor(db, before.id, memberId, now) };
}

const isOmitted = async (db, memberId) => Boolean(await db.prepare('SELECT 1 AS yes FROM catalog_omissions WHERE member_id = ?').bind(memberId).first());

// A moderator or staff member approves a guest, or takes the approval back (which signs them out).
// Mutation and audit-log entry commit atomically in one batch.
export async function approveGuest(db, moderatorId, id, on, now = Date.now()) {
  if (await isOmitted(db, moderatorId)) return { status: 403, message: 'This action is unavailable.' };
  const before = await guestFor(db, id, moderatorId, now);
  if (!before) return missing;
  if (on && before.approved && before.approvedBy === moderatorId) return { status: 200, guest: before };
  if (!on && !before.approved) return { status: 200, guest: before };
  const log = db.prepare(`INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created)
    SELECT ?, ?, 'guest', CAST(id AS TEXT), '', ? FROM guests WHERE id = ? AND ${on ? 'approved_by = ?' : 'approved_by IS NULL'}`);
  if (on) {
    const [done] = await batch(db, [
      db.prepare(`UPDATE guests SET approved_by = ? WHERE id = ? AND ${NOT_OMITTED}`).bind(moderatorId, before.id, moderatorId),
      log.bind(moderatorId, 'approve', now, before.id, moderatorId),
    ]);
    if (!changed(done)) return { status: 403, message: 'This action is unavailable.' };
  } else {
    const [done] = await batch(db, [
      db.prepare(`UPDATE guests SET approved_by = NULL, ${ENDED} WHERE id = ? AND ${NOT_OMITTED}`).bind(before.id, moderatorId),
      log.bind(moderatorId, 'unapprove', now, before.id),
    ]);
    if (!changed(done)) return { status: 403, message: 'This action is unavailable.' };
  }
  return { status: 200, guest: await guestFor(db, before.id, moderatorId, now) };
}

// A moderator or staff member suspends a guest, or lifts suspension. Either way every session and
// unused link they hold ends. Mutation and audit log commit atomically in one batch.
export async function suspendGuest(db, moderatorId, id, suspended, now = Date.now()) {
  if (typeof suspended !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  if (await isOmitted(db, moderatorId)) return { status: 403, message: 'This action is unavailable.' };
  const before = await guestFor(db, id, moderatorId, now);
  if (!before) return missing;
  if (before.suspended === suspended) return { status: 200, guest: before };
  const flag = suspended ? 1 : 0;
  const [done] = await batch(db, [
    db.prepare(`UPDATE guests SET suspended = ?, ${ENDED} WHERE id = ? AND ${NOT_OMITTED}`).bind(flag, before.id, moderatorId),
    db.prepare(`INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created)
      SELECT ?, ?, 'guest', CAST(id AS TEXT), '', ? FROM guests WHERE id = ? AND suspended = ?`)
      .bind(moderatorId, suspended ? 'suspend' : 'unsuspend', now, before.id, flag),
  ]);
  if (!changed(done)) return { status: 403, message: 'This action is unavailable.' };
  return { status: 200, guest: await guestFor(db, before.id, moderatorId, now) };
}

// A moderator removes a guest: their record, cosigns, sessions and everything they wrote go,
// with actor omission checked on every statement and logged atomically in the same batch.
export async function removeGuest(db, moderatorId, id, now = Date.now()) {
  if (await isOmitted(db, moderatorId)) return { status: 403, message: 'This action is unavailable.' };
  if (!wholeNumber(Number(id))) return missing;
  const guest = await db.prepare('SELECT id FROM guests WHERE id = ?').bind(Number(id)).first();
  if (!guest) return missing;
  const guestId = Number(guest.id);
  const results = await batch(db, [
    db.prepare(`INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created)
      SELECT ?, 'remove', 'guest', CAST(id AS TEXT), '', ? FROM guests WHERE id = ? AND ${NOT_OMITTED}`).bind(moderatorId, now, guestId, moderatorId),
    db.prepare(`DELETE FROM guest_cosigns WHERE guest_id = ? AND ${NOT_OMITTED}`).bind(guestId, moderatorId),
    ...purgeGuest(db, guestId, false, false, moderatorId),
  ]);
  if (!changed(results.at(-1))) return { status: 403, message: 'This action is unavailable.' };
  return { status: 200, removed: true };
}

// ---------- signing in ----------

// A new sign-in link for a guest who is in. Only a non-omitted moderator/staff member, or the
// original nominator (while still actively cosigning), may mint a link. Audited in the same batch.
export async function makeSignInLink(db, id, actorId, moderator = false, now = Date.now()) {
  if (!actorId || await isOmitted(db, actorId)) return { status: 403, message: 'This action is unavailable.' };
  const token = randomToken();
  const hash = await sha256(token);
  const issuerCheck = moderator
    ? ` AND ${NOT_OMITTED}`
    : ` AND g.nominated_by = ? AND EXISTS (SELECT 1 FROM guest_cosigns c WHERE c.guest_id = g.id AND c.member_id = ? AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = c.member_id))`;
  const binds = [hash, now, Number(id), ...(moderator ? [actorId] : [actorId, actorId])];
  const [made] = await batch(db, [
    db.prepare(`UPDATE guests SET token_hash = ?, token_created = ?, token_version = token_version + 1,
      session_version = NULL, session_until = NULL WHERE id IN (SELECT g.id FROM guests g WHERE g.id = ? AND ${ACTIVE}${issuerCheck})`).bind(...binds),
    db.prepare(`INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created)
      SELECT ?, 'link', 'guest', CAST(id AS TEXT), '', ? FROM guests WHERE id = ? AND token_hash = ?`).bind(actorId, now, Number(id), hash),
  ]);
  return changed(made) ? { status: 200, token } : { status: 400, message: 'This guest is not in. They need moderator or staff approval.' };
}

// The guest a link belongs to, if it is unused, not run out, and the guest is in.
export async function guestByToken(db, token, now = Date.now()) {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  const row = await db.prepare(`SELECT g.id, g.approved_by, (${APPROVED}) AS approved_valid, g.suspended, ${COSIGNERS} AS cosigners FROM guests g
    WHERE g.token_hash = ? AND g.token_created > ? AND ${ACTIVE}`).bind(await sha256(token), now - LINK_MS).first();
  if (!row) return null;
  const cosigners = readCosigners(row.cosigners);
  return { id: Number(row.id), approved: Boolean(Number(row.approved_valid)), approvedBy: row.approved_by || null, suspended: Boolean(Number(row.suspended)), cosigners };
}

// Uses a link up: only one request can, and only while it is unused, not run out, and the guest is
// in. Answers { id, version } for the session, or null.
export async function redeemToken(db, token, sessionUntil, now = Date.now()) {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  const hash = await sha256(token);
  const row = await db.prepare(`UPDATE guests SET token_hash = NULL, token_created = NULL, session_version = token_version, session_until = ?
    WHERE token_hash = ? AND id IN (SELECT g.id FROM guests g WHERE g.token_hash = ? AND g.token_created > ? AND ${ACTIVE})
    RETURNING id, token_version AS version`).bind(sessionUntil, hash, hash, now - LINK_MS).first();
  return row ? { id: Number(row.id), version: Number(row.version) } : null;
}

// The guest a session belongs to, if they are still in and hold a redeemed, unexpired session.
export async function activeGuest(db, id, version, now = Date.now()) {
  if (!wholeNumber(Number(id)) || !Number.isSafeInteger(Number(version))) return null;
  const row = await db.prepare(`SELECT g.id, g.name, g.firm, g.kind, g.looking, g.approved_by, (${APPROVED}) AS approved_valid, g.suspended, g.last_seen, ${COSIGNERS} AS cosigners
    FROM guests g WHERE g.id = ? AND g.token_version = ? AND g.session_version = g.token_version AND g.session_until > ? AND ${ACTIVE}`)
    .bind(Number(id), Number(version), now).first();
  if (!row) return null;
  // Seen at most once an hour, so reading the site does not write on every request.
  if (!row.last_seen || now - Number(row.last_seen) > 3600000) await db.prepare('UPDATE guests SET last_seen = ? WHERE id = ?').bind(now, row.id).run();
  const cosigners = readCosigners(row.cosigners);
  return { id: Number(row.id), name: row.name, firm: row.firm, kind: row.kind, looking: row.looking,
    approved: Boolean(Number(row.approved_valid)), approvedBy: row.approved_by || null, suspended: Boolean(Number(row.suspended)), cosigners };
}

// Signing out ends every session of this guest, so a copied cookie stops working too.
export async function endGuestSessions(db, id, version) {
  await db.prepare('UPDATE guests SET token_version = token_version + 1, session_version = NULL, session_until = NULL WHERE id = ? AND token_version = ?')
    .bind(Number(id), Number(version)).run();
}

// What waits for a member: open requests from admitted guests (excluding hidden ones), and admitted
// guests they nominated who hold no way to sign in. Directory- and role-aware when provided.
export async function pendingGuestCount(db, memberId, { members = null, roles = null, optOut = null, now = Date.now() } = {}) {
  if (!db || !memberId) return 0;
  const { results } = await db.prepare(`SELECT g.id, g.approved_by, (${APPROVED}) AS approved_valid, g.suspended, ${COSIGNERS} AS cosigners,
      (SELECT COUNT(*) FROM guest_reachouts r WHERE r.guest_id = g.id AND r.member_id = ? AND r.status = 'open'
        AND NOT EXISTS (SELECT 1 FROM moderation_hides h WHERE h.kind = 'guest-reachout' AND h.target_id = CAST(r.id AS TEXT))) AS open_reachouts,
      (g.nominated_by = ? AND EXISTS (SELECT 1 FROM guest_cosigns c WHERE c.guest_id = g.id AND c.member_id = ?) AND NOT ${HAS_LINK}) AS needs_link
    FROM guests g WHERE ${ACTIVE} AND (
      EXISTS (SELECT 1 FROM guest_reachouts r WHERE r.guest_id = g.id AND r.member_id = ? AND r.status = 'open'
        AND NOT EXISTS (SELECT 1 FROM moderation_hides h WHERE h.kind = 'guest-reachout' AND h.target_id = CAST(r.id AS TEXT)))
      OR (g.nominated_by = ? AND EXISTS (SELECT 1 FROM guest_cosigns c WHERE c.guest_id = g.id AND c.member_id = ?) AND NOT ${HAS_LINK})
    )`).bind(memberId, memberId, memberId, now - LINK_MS, now, memberId, memberId, memberId, now - LINK_MS, now).all();
  let total = 0;
  for (const row of results || []) {
    const cosigners = readCosigners(row.cosigners);
    const guest = { cosigners, suspended: Boolean(Number(row.suspended)), approved: Boolean(Number(row.approved_valid)), approvedBy: row.approved_by || null };
    if (!admitted(guest, members, roles, optOut)) continue;
    total += Number(row.open_reachouts || 0) + (Number(row.needs_link) ? 1 : 0);
  }
  return total;
}

// Of the given guests, the ids of those who are in now, counting only listed cosigners and current approvers.
export async function admittedGuestIds(db, ids, members, roles = null, optOut = null) {
  const wanted = [...new Set(ids.map(Number).filter(wholeNumber))];
  if (!wanted.length) return new Set();
  const { results } = await db.prepare(`SELECT g.id, g.approved_by, (${APPROVED}) AS approved_valid, g.suspended, ${COSIGNERS} AS cosigners FROM guests g
    WHERE g.id IN (SELECT value FROM json_each(?)) AND ${ACTIVE}`).bind(JSON.stringify(wanted)).all();
  const admittedIds = new Set();
  for (const row of results) {
    const cosigners = readCosigners(row.cosigners);
    const guest = { cosigners, suspended: Boolean(Number(row.suspended)), approved: Boolean(Number(row.approved_valid)), approvedBy: row.approved_by || null };
    if (admitted(guest, members, roles, optOut)) admittedIds.add(Number(row.id));
  }
  return admittedIds;
}
