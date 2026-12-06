// Guests: investors, angels, people hiring and mentors from outside SQS, let in on members' word.
//
// A member nominates a guest (their name, firm, what kind of guest, what they look for). That is the
// first cosign. The guest gets in once a moderator or Academy staff member approves them, or once a
// second member cosigns. Any cosigner can take their cosign back at any time, and a moderator can
// take back an approval or remove the guest; a guest nobody cosigns any more is deleted.
//
// Guests never sign in with Discord. A cosigner (or a moderator) makes a private sign-in link and
// sends it to the guest themselves. Only a hash of it is kept; making a new link ends every session
// the old one started.
//
// Members choose what guests see: nothing unless they turn it on, and then only the kinds of post
// they pick (`shares`), with their age only if they also choose that (`age`). Guests can ask to reach
// a member only if the member turned on 'reach'.

export const GUEST_KINDS = ['investor', 'angel', 'hiring', 'mentor'];
import { purgeGuest } from './guest-board.js';

// 'reach': guests may ask to reach the member (see guest-board.js).
export const SHARE_KINDS = ['page', 'launches', 'asks', 'playbooks', 'reach'];
export const MAX_COSIGNS = 5;
export const MAX_GUEST_NAME = 80;
export const MAX_GUEST_FIRM = 80;
export const MAX_GUEST_LOOKING = 400;
export const MAX_GUEST_SITE = 200;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const wholeNumber = (value) => Number.isSafeInteger(value) && value > 0;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const missing = { status: 404, message: 'This guest is unavailable.' };

const COSIGNS = '(SELECT COUNT(*) FROM guest_cosigns c WHERE c.guest_id = g.id)';
// A guest is let in while someone still cosigns them and they are approved or have two cosigns.
export const ACTIVE = `(${COSIGNS} >= 1 AND (g.approved_by IS NOT NULL OR ${COSIGNS} >= 2))`;

async function sha256(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- what a member shares with guests ----------

export async function guestSharing(db, memberId) {
  const row = await db.prepare('SELECT shares, age FROM guest_sharing WHERE member_id = ?').bind(memberId).first();
  let shares = [];
  try { shares = JSON.parse((row && row.shares) || '[]'); } catch { /* shared nothing */ }
  return { shares: SHARE_KINDS.filter((kind) => shares.includes(kind)), age: Boolean(row && Number(row.age)) };
}

// { shares: ['page', 'launches', ...], age: true | false }. Sharing nothing deletes the row.
export async function saveGuestSharing(db, memberId, input, now = Date.now()) {
  const asked = Array.isArray(input.shares) ? input.shares : null;
  if (!asked || asked.some((kind) => !SHARE_KINDS.includes(kind)) || typeof input.age !== 'boolean') return { status: 400, message: 'Reload and try again.' };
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

// Member IDs that share `kind` with guests, from pages not set to "Only you".
export async function sharingMembers(db, kind) {
  const { results } = await db.prepare(`SELECT s.member_id AS memberId, s.age FROM guest_sharing s, json_each(s.shares) k
    WHERE k.value = ? AND NOT EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id = s.member_id AND p.visibility = 'private')
      AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = s.member_id)`).bind(kind).all();
  return new Map(results.map((row) => [row.memberId, { age: Boolean(Number(row.age)) }]));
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
  if (site.length > MAX_GUEST_SITE || (site && !/^https:\/\/[^\s/]+\.[^\s]+$/i.test(site))) return { problem: 'Give a web address that starts with https://, or leave it empty.' };
  return { name, firm, kind: input.kind, looking, site };
}

function readGuest(row, readerId) {
  let cosigners = [];
  try { cosigners = JSON.parse(row.cosigners || '[]'); } catch { /* none */ }
  return {
    id: Number(row.id), name: row.name, firm: row.firm, kind: row.kind, looking: row.looking, site: row.site,
    created: Number(row.created), cosigners, approved: row.approved_by !== null, active: Boolean(Number(row.active)),
    ...(row.nominated_by === readerId ? { nominated: true } : {}),
    ...(readerId && cosigners.includes(readerId) ? { cosigned: true } : {}),
    ...(row.last_seen ? { lastSeen: Number(row.last_seen) } : {}),
  };
}

const GUEST_SELECT = `SELECT g.*, ${ACTIVE} AS active,
  (SELECT json_group_array(c.member_id) FROM (SELECT member_id FROM guest_cosigns WHERE guest_id = g.id ORDER BY created) c) AS cosigners
  FROM guests g`;

// Every guest, for members: who they are, who cosigned them, and whether they are in.
export async function guestList(db, readerId) {
  const { results } = await db.prepare(`${GUEST_SELECT} ORDER BY ${ACTIVE} ASC, g.id DESC`).all();
  return results.map((row) => readGuest(row, readerId));
}

export async function guestFor(db, id, readerId = '') {
  if (!wholeNumber(Number(id))) return null;
  const row = await db.prepare(`${GUEST_SELECT} WHERE g.id = ?`).bind(Number(id)).first();
  return row ? readGuest(row, readerId) : null;
}

const cosignCount = async (db, memberId) => Number((await db.prepare('SELECT COUNT(*) AS n FROM guest_cosigns WHERE member_id = ?').bind(memberId).first()).n);

export async function nominateGuest(db, memberId, input, now = Date.now()) {
  const guest = cleanGuest(input);
  if (guest.problem) return { status: 400, message: guest.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  const already = await db.prepare('SELECT id FROM guests WHERE nominated_by = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (already) return { status: 200, guest: await guestFor(db, already.id, memberId) };
  if (await cosignCount(db, memberId) >= MAX_COSIGNS) return { status: 400, message: `You can cosign up to ${MAX_COSIGNS} guests. Take back a cosign first.` };
  const inserted = await db.prepare(`INSERT INTO guests (nominated_by, request_id, name, firm, kind, looking, site, created)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} ON CONFLICT(nominated_by, request_id) DO NOTHING`)
    .bind(memberId, input.requestId, guest.name, guest.firm, guest.kind, guest.looking, guest.site, now, memberId).run();
  const saved = await db.prepare('SELECT id FROM guests WHERE nominated_by = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 403, message: 'A catalog entry is required to nominate a guest.' };
  if (inserted.meta && inserted.meta.changes) {
    await db.prepare('INSERT OR IGNORE INTO guest_cosigns (guest_id, member_id, created) VALUES (?, ?, ?)').bind(saved.id, memberId, now).run();
  }
  return { status: 200, guest: await guestFor(db, saved.id, memberId) };
}

// A member adds (`on: true`) or takes back their cosign. A guest left with no cosigns is deleted.
// Returns `became` when this cosign let the guest in.
export async function cosignGuest(db, memberId, id, on, now = Date.now()) {
  const before = await guestFor(db, id, memberId);
  if (!before) return missing;
  if (on) {
    if (before.cosigned) return { status: 200, guest: before };
    if (await cosignCount(db, memberId) >= MAX_COSIGNS) return { status: 400, message: `You can cosign up to ${MAX_COSIGNS} guests. Take back a cosign first.` };
    await db.prepare(`INSERT OR IGNORE INTO guest_cosigns (guest_id, member_id, created) SELECT ?, ?, ? WHERE ${NOT_OMITTED}`).bind(before.id, memberId, now, memberId).run();
  } else {
    await db.prepare('DELETE FROM guest_cosigns WHERE guest_id = ? AND member_id = ?').bind(before.id, memberId).run();
    if (await removeIfUnsigned(db, before.id)) return { status: 200, removed: true };
  }
  const after = await guestFor(db, before.id, memberId);
  return { status: 200, guest: after, ...(after.active && !before.active ? { became: true } : {}) };
}

// A moderator or staff member approves a guest, or takes the approval back.
export async function approveGuest(db, moderatorId, id, on) {
  const before = await guestFor(db, id, moderatorId);
  if (!before) return missing;
  await db.prepare('UPDATE guests SET approved_by = ? WHERE id = ?').bind(on ? moderatorId : null, before.id).run();
  const after = await guestFor(db, before.id, moderatorId);
  return { status: 200, guest: after, ...(after.active && !before.active ? { became: true } : {}) };
}

// A moderator removes a guest: their record, cosigns and sessions go.
export async function removeGuest(db, id) {
  const guest = await guestFor(db, id);
  if (!guest) return missing;
  await db.prepare('DELETE FROM guest_cosigns WHERE guest_id = ?').bind(guest.id).run();
  await db.prepare('DELETE FROM guests WHERE id = ?').bind(guest.id).run();
  await purgeGuest(db, guest.id);
  return { status: 200, removed: true };
}

export async function removeIfUnsigned(db, guestId) {
  const left = await db.prepare('DELETE FROM guests WHERE id = ? AND NOT EXISTS (SELECT 1 FROM guest_cosigns WHERE guest_id = ?)').bind(guestId, guestId).run();
  if (!(left.meta && left.meta.changes)) return false;
  await purgeGuest(db, guestId);
  return true;
}

// ---------- signing in ----------

// A new sign-in link for a guest who is in, made by one of their cosigners or a moderator. The old
// link stops working and every session it started ends. The token is returned once and kept only as a hash.
export async function makeSignInLink(db, memberId, id, moderator = false) {
  const guest = await guestFor(db, id, memberId);
  if (!guest) return missing;
  if (!guest.cosigned && !moderator) return { status: 403, message: 'Only a member who cosigns this guest can make their link.' };
  if (!guest.active) return { status: 400, message: 'This guest is not in yet. They need a second cosign or a moderator’s approval.' };
  const token = randomToken();
  await db.prepare('UPDATE guests SET token_hash = ?, token_version = token_version + 1 WHERE id = ?').bind(await sha256(token), guest.id).run();
  return { status: 200, token };
}

// The guest behind a sign-in link, if they are still in: { id, version }.
export async function guestForToken(db, token) {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  const row = await db.prepare(`SELECT g.id, g.token_version AS version FROM guests g WHERE g.token_hash = ? AND ${ACTIVE}`).bind(await sha256(token)).first();
  return row ? { id: Number(row.id), version: Number(row.version) } : null;
}

// The guest a session belongs to, if they are still in and their link has not changed since.
export async function guestForSession(db, id, version, now = Date.now()) {
  if (!wholeNumber(Number(id))) return null;
  const row = await db.prepare(`SELECT g.id, g.name, g.firm, g.kind, g.looking, g.token_version AS version, g.last_seen,
    (SELECT json_group_array(c.member_id) FROM (SELECT member_id FROM guest_cosigns WHERE guest_id = g.id ORDER BY created) c) AS cosigners
    FROM guests g WHERE g.id = ? AND ${ACTIVE}`).bind(Number(id)).first();
  if (!row || Number(row.version) !== Number(version)) return null;
  // Seen at most once an hour, so reading the site does not write on every request.
  if (!row.last_seen || now - Number(row.last_seen) > 3600000) await db.prepare('UPDATE guests SET last_seen = ? WHERE id = ?').bind(now, row.id).run();
  let cosigners = [];
  try { cosigners = JSON.parse(row.cosigners || '[]'); } catch { /* none */ }
  return { id: Number(row.id), name: row.name, firm: row.firm, kind: row.kind, looking: row.looking, cosigners };
}
