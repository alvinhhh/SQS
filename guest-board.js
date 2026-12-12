// What guests and members say to each other, always with the member choosing what to reveal.
//
// Reach-outs: a guest asks to reach a member who allows it ('reach' and 'page' in what they show
// guests). The member accepts with a reply saying how to reach them (only that guest sees it, and
// the member can take it back at any time), declines, or blocks. A declined or blocked guest cannot
// ask that member again. Every rule is checked in the same statement that writes the request.
//
// Openings: a guest posts what they offer (a role, investing, mentoring) on the board members read.
// A member who is interested says so with a note saying how to reach them; only that guest sees the
// note, other members see only how many are interested, and the member can delete their note at any
// time, even after the guest closed the post.

import { ACTIVE } from './guests.js';
import { notHidden } from './moderation.js';

export const OPENING_KINDS = ['role', 'investing', 'mentoring', 'other'];
export const MAX_REACH_BODY = 600;
export const MAX_REPLY = 300;
export const MAX_OPEN_REACHOUTS = 10;
export const MAX_OPENINGS = 3;
export const MAX_OPENING_TITLE = 100;
export const MAX_OPENING_BODY = 1500;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const wholeNumber = (value) => Number.isSafeInteger(value) && value > 0;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : '');
const text = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim() : '');
const changed = (result) => Boolean(result && result.meta && Number(result.meta.changes));
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const GUEST_IN = (column) => `EXISTS (SELECT 1 FROM guests g WHERE g.id = ${column} AND ${ACTIVE})`;
const retry = { status: 400, message: 'Reload and try again.' };
const gone = { status: 404, message: 'This request is already answered or gone.' };

// ---------- reach-outs ----------

function readReachout(row) {
  return { id: Number(row.id), guestId: Number(row.guest_id), memberId: row.member_id, body: row.body, status: row.status,
    ...(row.reply ? { reply: row.reply } : {}), ...(Number(row.retracted) ? { retracted: true } : {}),
    created: Number(row.created), ...(row.answered ? { answered: Number(row.answered) } : {}) };
}

// A guest asks to reach a member. One statement checks everything: the guest is in, the member is
// not erased, their page is not "Only you", they let guests see their page and ask to reach them,
// the guest has fewer than MAX_OPEN_REACHOUTS unanswered requests, and this member never declined
// or blocked them. The partial unique index keeps one open request a guest a member.
export async function createReachout(db, guestId, memberId, input, now = Date.now()) {
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return retry;
  const body = text(input.body);
  if (!body || body.length > MAX_REACH_BODY) return { status: 400, message: `Say who you are and why, in up to ${MAX_REACH_BODY} characters.` };
  const already = await db.prepare('SELECT * FROM guest_reachouts WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
  if (already) return already.member_id === memberId ? { status: 200, reachout: readReachout(already) } : retry;
  const added = await db.prepare(`INSERT INTO guest_reachouts (guest_id, member_id, request_id, body, created)
    SELECT ?, ?, ?, ?, ? WHERE ${GUEST_IN('?')} AND ${NOT_OMITTED}
      AND NOT EXISTS (SELECT 1 FROM member_pages p WHERE p.member_id = ? AND p.visibility IS NOT 'sqs')
      AND EXISTS (SELECT 1 FROM guest_sharing s WHERE s.member_id = ?
        AND CASE WHEN json_valid(s.shares) THEN json_type(s.shares) = 'array'
          AND NOT EXISTS (SELECT 1 FROM json_each(s.shares) WHERE type != 'text' OR value NOT IN ('page','launches','asks','reach'))
          AND EXISTS (SELECT 1 FROM json_each(s.shares) WHERE value = 'reach')
          AND EXISTS (SELECT 1 FROM json_each(s.shares) WHERE value = 'page') ELSE 0 END)
      AND (SELECT COUNT(*) FROM guest_reachouts WHERE guest_id = ? AND status = 'open') < ${MAX_OPEN_REACHOUTS}
      AND NOT EXISTS (SELECT 1 FROM guest_reachouts WHERE guest_id = ? AND member_id = ? AND status IN ('declined', 'blocked'))
    ON CONFLICT DO NOTHING`)
    .bind(guestId, memberId, input.requestId, body, now, guestId, memberId, memberId, memberId, guestId, guestId, memberId).run();
  if (!changed(added)) {
    const raced = await db.prepare('SELECT * FROM guest_reachouts WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
    if (raced) return raced.member_id === memberId ? { status: 200, reachout: readReachout(raced) } : retry;
    const open = await db.prepare(`SELECT
        (SELECT COUNT(*) FROM guest_reachouts WHERE guest_id = ? AND member_id = ? AND status = 'open') AS same,
        (SELECT COUNT(*) FROM guest_reachouts WHERE guest_id = ? AND status = 'open') AS total`).bind(guestId, memberId, guestId).first();
    if (Number(open.same)) return { status: 409, message: 'You already asked this member. Wait for their answer.' };
    if (Number(open.total) >= MAX_OPEN_REACHOUTS) return { status: 429, message: `You can have up to ${MAX_OPEN_REACHOUTS} unanswered requests. Wait for some answers first.` };
    return { status: 404, message: 'This member does not take requests from you.' };
  }
  const row = await db.prepare('SELECT * FROM guest_reachouts WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
  return { status: 200, reachout: readReachout(row), created: true };
}

// The guest takes back a request nobody has answered yet, unless it has been reported or hidden.
// Checks ownership before review state (no cross-guest oracle) and enforces evidence preservation atomically.
export async function withdrawReachout(db, guestId, id) {
  const reachoutId = Number(id);
  if (!wholeNumber(reachoutId)) return retry;
  const owned = await db.prepare("SELECT id FROM guest_reachouts WHERE id = ? AND guest_id = ? AND status = 'open'").bind(reachoutId, guestId).first();
  if (!owned) return gone;
  const target = String(reachoutId);
  const result = await db.prepare(`DELETE FROM guest_reachouts WHERE id = ? AND guest_id = ? AND status = 'open'
    AND NOT EXISTS (SELECT 1 FROM reports WHERE kind = 'guest-reachout' AND target_id = ?)
    AND NOT EXISTS (SELECT 1 FROM moderation_hides WHERE kind = 'guest-reachout' AND target_id = ?)`).bind(reachoutId, guestId, target, target).run();
  if (changed(result)) return { status: 200, removed: true };
  const still = await db.prepare("SELECT id FROM guest_reachouts WHERE id = ? AND guest_id = ? AND status = 'open'").bind(reachoutId, guestId).first();
  return still ? { status: 409, message: 'This request cannot be withdrawn while under review.' } : gone;
}

const reachoutById = async (db, id) => readReachout(await db.prepare('SELECT * FROM guest_reachouts WHERE id = ?').bind(Number(id)).first());

// The member answers: { accept: true, reply } with how to reach them, { accept: false } to decline,
// or { accept: false, block: true } to block. Declining and blocking both keep the guest from
// asking this member again. Upgrading declined->blocked preserves the original answered timestamp.
export async function answerReachout(db, memberId, id, input, now = Date.now()) {
  if (!wholeNumber(Number(id)) || typeof input.accept !== 'boolean') return retry;
  if (input.block !== undefined && typeof input.block !== 'boolean') return retry;
  if (input.accept && input.block) return retry;
  const reply = input.accept ? text(input.reply) : '';
  if (input.accept && (!reply || reply.length > MAX_REPLY)) return { status: 400, message: `Say how they can reach you, in up to ${MAX_REPLY} characters.` };
  const status = input.accept ? 'accepted' : input.block ? 'blocked' : 'declined';
  const result = await db.prepare(`UPDATE guest_reachouts SET status = ?, reply = ?, answered = COALESCE(answered, ?) WHERE id = ? AND member_id = ?
    AND (status = 'open' OR (? = 'blocked' AND status = 'declined')) AND ${NOT_OMITTED}`)
    .bind(status, reply, now, Number(id), memberId, status, memberId).run();
  if (!changed(result)) return gone;
  return { status: 200, reachout: await reachoutById(db, id) };
}

// The member takes back what they told a guest. The guest sees only that it was taken back.
export async function retractReply(db, memberId, id) {
  if (!wholeNumber(Number(id))) return retry;
  const result = await db.prepare("UPDATE guest_reachouts SET reply = '', retracted = 1 WHERE id = ? AND member_id = ? AND status = 'accepted'")
    .bind(Number(id), memberId).run();
  if (!changed(result)) return gone;
  return { status: 200, reachout: await reachoutById(db, id) };
}

// Requests to a member: active non-hidden requests PLUS any accepted requests whose reply has not
// yet been retracted (even if the guest is suspended/unapproved or the reach-out was hidden), so
// members never lose the control to retract private contact details.
export async function reachoutsTo(db, memberId) {
  const { results } = await db.prepare(`SELECT r.*, g.name, g.firm, g.kind FROM guest_reachouts r JOIN guests g ON g.id = r.guest_id
    WHERE r.member_id = ? AND ((${ACTIVE} AND ${notHidden('guest-reachout', 'r.id')}) OR (r.status = 'accepted' AND r.retracted = 0))
    ORDER BY r.status = 'open' DESC, r.id DESC LIMIT 100`).bind(memberId).all();
  return results.map((row) => ({ ...readReachout(row), guest: { name: row.name, firm: row.firm, kind: row.kind } }));
}

export async function reachoutsFrom(db, guestId) {
  const { results } = await db.prepare('SELECT * FROM guest_reachouts WHERE guest_id = ? ORDER BY id DESC LIMIT 50').bind(guestId).all();
  return results.map(readReachout);
}

// ---------- openings ----------

function readOpening(row) {
  return { id: Number(row.id), guestId: Number(row.guest_id), kind: row.kind, title: row.title, body: row.body,
    created: Number(row.created), closed: Boolean(Number(row.closed)), interested: Number(row.interested || 0),
    ...(Number(row.hidden) ? { hidden: true } : {}), ...(row.note ? { note: row.note } : {}) };
}

// A guest posts to the board: at most MAX_OPENINGS open at once, checked as it is written.
export async function createOpening(db, guestId, input, now = Date.now()) {
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return retry;
  if (!OPENING_KINDS.includes(input.kind)) return { status: 400, message: 'Choose what you are offering.' };
  const title = oneLine(input.title);
  if (!title || title.length > MAX_OPENING_TITLE) return { status: 400, message: `Give it a title of up to ${MAX_OPENING_TITLE} characters.` };
  const body = text(input.body);
  if (!body || body.length > MAX_OPENING_BODY) return { status: 400, message: `Describe it in up to ${MAX_OPENING_BODY.toLocaleString('en-US')} characters.` };
  await db.prepare(`INSERT INTO guest_openings (guest_id, request_id, kind, title, body, created)
    SELECT ?, ?, ?, ?, ?, ? WHERE ${GUEST_IN('?')} AND (SELECT COUNT(*) FROM guest_openings WHERE guest_id = ? AND closed = 0) < ${MAX_OPENINGS}
    ON CONFLICT(guest_id, request_id) DO NOTHING`).bind(guestId, input.requestId, input.kind, title, body, now, guestId, guestId).run();
  const saved = await db.prepare('SELECT * FROM guest_openings WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
  if (!saved) return { status: 400, message: `You can have up to ${MAX_OPENINGS} open posts. Close one first.` };
  return { status: 200, opening: readOpening(saved) };
}

// The guest closes a post (it leaves the board) or deletes it with the interest in it.
// Evidence preservation is enforced atomically in SQL: if any report or hide exists, closing
// replaces deletion so evidence stays in the moderation queue.
export async function closeOpening(db, guestId, id, remove = false) {
  const openingId = Number(id);
  if (!wholeNumber(openingId)) return retry;
  if (remove) {
    const owned = await db.prepare('SELECT id FROM guest_openings WHERE id = ? AND guest_id = ?').bind(openingId, guestId).first();
    if (!owned) return { status: 404, message: 'This post is gone.' };
    const target = String(openingId);
    const flaggedSql = `(EXISTS (SELECT 1 FROM reports WHERE kind = 'guest-opening' AND target_id = ?)
      OR EXISTS (SELECT 1 FROM moderation_hides WHERE kind = 'guest-opening' AND target_id = ?))`;
    const statements = [
      db.prepare(`UPDATE guest_openings SET closed = 1 WHERE id = ? AND guest_id = ? AND ${flaggedSql}`).bind(openingId, guestId, target, target),
      db.prepare(`DELETE FROM opening_interest WHERE opening_id = ? AND EXISTS (SELECT 1 FROM guest_openings WHERE id = ? AND guest_id = ?) AND NOT ${flaggedSql}`)
        .bind(openingId, openingId, guestId, target, target),
      db.prepare(`DELETE FROM guest_openings WHERE id = ? AND guest_id = ? AND NOT ${flaggedSql}`).bind(openingId, guestId, target, target),
    ];
    let results;
    if (db.batch) results = await db.batch(statements);
    else { results = []; for (const statement of statements) results.push(await statement.run()); }
    if (changed(results[2])) return { status: 200, removed: true };
    if (changed(results[0])) return { status: 200, closed: true };
    const still = await db.prepare('SELECT id FROM guest_openings WHERE id = ? AND guest_id = ?').bind(openingId, guestId).first();
    return still ? { status: 200, closed: true } : { status: 404, message: 'This post is gone.' };
  }
  const result = await db.prepare('UPDATE guest_openings SET closed = 1 WHERE id = ? AND guest_id = ?').bind(openingId, guestId).run();
  return changed(result) ? { status: 200, closed: true } : { status: 404, message: 'This post is gone.' };
}

// The board members read: open posts no moderator hid, from guests who are in, with the reader's
// own note. Each carries its guest's id for the caller to check against the directory.
export async function openingBoard(db, memberId) {
  const { results } = await db.prepare(`SELECT o.*, g.name, g.firm, g.kind AS guestKind,
      (SELECT COUNT(*) FROM opening_interest i WHERE i.opening_id = o.id) AS interested,
      (SELECT note FROM opening_interest i WHERE i.opening_id = o.id AND i.member_id = ?) AS note
    FROM guest_openings o JOIN guests g ON g.id = o.guest_id
    WHERE o.closed = 0 AND ${ACTIVE} AND ${notHidden('guest-opening', 'o.id')} ORDER BY o.id DESC LIMIT 100`).bind(memberId || '').all();
  return results.map((row) => ({ ...readOpening(row), guest: { name: row.name, firm: row.firm, kind: row.guestKind } }));
}

// The posts a member said they are interested in, closed/hidden ones too, so they can always delete
// their note. Moderator-hidden opening titles are blanked.
export async function interestOf(db, memberId) {
  if (!memberId) return [];
  const { results } = await db.prepare(`SELECT o.id, o.title, o.closed, i.note, i.created,
      NOT ${notHidden('guest-opening', 'o.id')} AS hidden
    FROM opening_interest i JOIN guest_openings o ON o.id = i.opening_id WHERE i.member_id = ? ORDER BY i.created DESC LIMIT 100`).bind(memberId).all();
  return results.map((row) => ({
    id: Number(row.id), title: Number(row.hidden) ? 'Hidden post' : row.title,
    closed: Boolean(Number(row.closed)), note: row.note, created: Number(row.created),
  }));
}

// A guest's own posts, each with the members interested in it and their notes.
export async function openingsOf(db, guestId) {
  const { results } = await db.prepare(`SELECT o.*, (SELECT COUNT(*) FROM opening_interest i WHERE i.opening_id = o.id) AS interested,
    NOT ${notHidden('guest-opening', 'o.id')} AS hidden FROM guest_openings o WHERE o.guest_id = ? ORDER BY o.closed, o.id DESC LIMIT 100`).bind(guestId).all();
  const openings = results.map(readOpening);
  if (!openings.length) return openings;
  const { results: notes } = await db.prepare(`SELECT opening_id, member_id, note, created FROM opening_interest
    WHERE opening_id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = opening_interest.member_id) ORDER BY created`)
    .bind(JSON.stringify(openings.map((o) => o.id))).all();
  const byOpening = new Map();
  for (const row of notes) {
    const key = Number(row.opening_id);
    if (!byOpening.has(key)) byOpening.set(key, []);
    byOpening.get(key).push({ memberId: row.member_id, note: row.note, created: Number(row.created) });
  }
  for (const opening of openings) opening.interest = byOpening.get(opening.id) || [];
  return openings;
}

// A member says they are interested ({ interested: true, note }) or deletes their note
// ({ interested: false }). Deleting always works, even once the post is closed or its guest is out.
export async function setInterest(db, memberId, id, input, now = Date.now()) {
  const openingId = Number(id);
  const on = typeof input.interested === 'boolean' ? input.interested : input.on;
  if (!wholeNumber(openingId) || typeof on !== 'boolean') return retry;
  if (!on) {
    await db.prepare('DELETE FROM opening_interest WHERE opening_id = ? AND member_id = ?').bind(openingId, memberId).run();
    return { status: 200, interested: false };
  }
  const note = text(input.note);
  if (!note || note.length > MAX_REPLY) return { status: 400, message: `Say why, and how they can reach you, in up to ${MAX_REPLY} characters.` };
  const saved = await db.prepare(`INSERT INTO opening_interest (opening_id, member_id, note, created)
    SELECT o.id, ?, ?, ? FROM guest_openings o WHERE o.id = ? AND o.closed = 0 AND ${GUEST_IN('o.guest_id')}
      AND ${notHidden('guest-opening', 'o.id')} AND ${NOT_OMITTED}
    ON CONFLICT(opening_id, member_id) DO UPDATE SET note = excluded.note`).bind(memberId, note, now, openingId, memberId).run();
  if (!changed(saved)) return { status: 404, message: 'This post is closed or gone.' };
  return { status: 200, interested: true, note };
}
