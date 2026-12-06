// Bounties: a small task a member wants done, with what they offer for it ("$40", "a coffee chat",
// "a shout-out in my launch"). The site holds no money: what is offered is a promise between members.
//
// A bounty is open, taken (its poster chose one of the members who offered to do it), done (the
// poster marked it done, crediting whoever took it), or closed (the poster withdrew it). Members
// offer to take an open bounty with an optional note. Who offered, and their notes, are seen only by
// the poster and by each member about their own offer; who took a bounty is shown to everyone.
//
// Bounties follow their poster's page switch and can be reported and hidden like any post.

import { notHidden, hiddenFlag } from './moderation.js';
import { notify } from './notifications.js';
import { commentCount } from './comments.js';

export const BOUNTY_STATES = ['open', 'taken', 'done', 'closed'];
export const MAX_BOUNTIES = 30;
export const MAX_OPEN_BOUNTIES = 10;
export const MAX_BOUNTY_TITLE = 140;
export const MAX_BOUNTY_BODY = 2000;
export const MAX_REWARD = 80;
export const MAX_OFFER_NOTE = 300;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const missing = { status: 404, message: 'This bounty is unavailable.' };
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const multiLine = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '');

const SELECT = `SELECT t.id, t.member_id AS memberId, t.day, t.title, t.body, t.reward, t.due_day AS due, t.status, t.taker_id AS takerId, t.revision,
  (SELECT COUNT(*) FROM bounty_offers o WHERE o.bounty_id = t.id) AS offers,
  ${commentCount('bounty', 't.id')} AS commentCount,
  ${hiddenFlag('bounty', 't.id')} AS hidden
  FROM member_bounties t`;
// One ? (the reader).
const SHOWN = `(t.member_id = ? OR (NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = t.member_id AND g.visibility = 'private')
    AND ${notHidden('bounty', 't.id')}))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = t.member_id)`;

function readLine(row) {
  return {
    id: Number(row.id), memberId: row.memberId, day: row.day, title: row.title, body: row.body, reward: row.reward,
    ...(row.due ? { due: row.due } : {}), status: row.status, ...(row.takerId ? { takerId: row.takerId } : {}),
    offers: Number(row.offers || 0), commentCount: Number(row.commentCount || 0), revision: Number(row.revision), ...(Number(row.hidden) ? { hidden: true } : {}),
  };
}

function cleanBounty(input) {
  const title = oneLine(input.title);
  if (!title || title.length > MAX_BOUNTY_TITLE) return { problem: `Give the bounty a title of up to ${MAX_BOUNTY_TITLE} characters.` };
  const body = multiLine(input.body);
  if (!body || body.length > MAX_BOUNTY_BODY) return { problem: `Say what needs doing: 1 to ${MAX_BOUNTY_BODY.toLocaleString('en-US')} characters.` };
  const reward = oneLine(input.reward);
  if (!reward || reward.length > MAX_REWARD) return { problem: `Say what you offer for it, in up to ${MAX_REWARD} characters.` };
  const due = input.due == null || input.due === '' ? '' : String(input.due);
  if (due && !DAY.test(due)) return { problem: 'Choose a date it is needed by, or leave it empty.' };
  return { title, body, reward, due };
}

// Open (open and taken) or finished (done and closed) bounties from everyone, newest first, with
// what the reader may know about offers: their own offer, or (for their bounties) everyone's.
export async function bountyList(db, readerId, { state = 'open', mine = false } = {}) {
  const reader = readerId || '';
  const states = state === 'finished' ? ['done', 'closed'] : ['open', 'taken'];
  const where = [SHOWN, `t.status IN (${states.map(() => '?').join(',')})`];
  const values = [reader, ...states];
  if (mine && readerId) { where.push('(t.member_id = ? OR t.taker_id = ? OR EXISTS (SELECT 1 FROM bounty_offers o WHERE o.bounty_id = t.id AND o.member_id = ?))'); values.push(reader, reader, reader); }
  const { results } = await db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT 200`).bind(...values).all();
  const lines = results.map(readLine);
  return { status: 200, bounties: await withOffers(db, lines, readerId) };
}

export async function bountyFor(db, id, readerId) {
  const bountyId = Number(id);
  if (!wholeNumber(bountyId, 1)) return null;
  const row = await db.prepare(`${SELECT} WHERE t.id = ? AND ${SHOWN}`).bind(bountyId, readerId || '').first();
  return row ? (await withOffers(db, [readLine(row)], readerId))[0] : null;
}

async function withOffers(db, lines, readerId) {
  if (!lines.length || !readerId) return lines;
  const ids = lines.map((line) => line.id);
  const { results } = await db.prepare(`SELECT bounty_id, member_id, note, created FROM bounty_offers WHERE bounty_id IN (${ids.map(() => '?').join(',')}) ORDER BY created`)
    .bind(...ids).all();
  return lines.map((line) => {
    const offers = results.filter((row) => Number(row.bounty_id) === line.id);
    const mine = offers.find((row) => row.member_id === readerId);
    return {
      ...line,
      ...(mine ? { offered: { note: mine.note } } : {}),
      ...(line.memberId === readerId ? { offerList: offers.map((row) => ({ memberId: row.member_id, note: row.note })) } : {}),
    };
  });
}

export async function createBounty(db, memberId, input, now = Date.now()) {
  const bounty = cleanBounty(input);
  if (bounty.problem) return { status: 400, message: bounty.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  const existing = await db.prepare('SELECT id FROM member_bounties WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!existing) {
    const open = await db.prepare("SELECT COUNT(*) AS n FROM member_bounties WHERE member_id = ? AND status IN ('open', 'taken')").bind(memberId).first();
    if (Number(open.n) >= MAX_OPEN_BOUNTIES) return { status: 400, message: `You can have up to ${MAX_OPEN_BOUNTIES} open bounties. Finish or close one first.` };
    await db.prepare(`INSERT INTO member_bounties (member_id, request_id, day, created, title, body, reward, due_day)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM member_bounties WHERE member_id = ?) < ?
      ON CONFLICT(member_id, request_id) DO NOTHING`)
      .bind(memberId, input.requestId, pacificDate.format(new Date(now)), now, bounty.title, bounty.body, bounty.reward, bounty.due, memberId, memberId, MAX_BOUNTIES).run();
  }
  const saved = await db.prepare('SELECT id FROM member_bounties WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `You can keep up to ${MAX_BOUNTIES} bounties. Delete an old one to post another.` };
  return { status: 200, bounty: await bountyFor(db, saved.id, memberId) };
}

// The poster edits it ({ title, body, reward, due }), gives it to one of the members who offered
// ({ assign: memberId } or null to take it back), marks it done ({ status: 'done' }), closes or
// reopens it ({ status: 'closed' | 'open' }), or deletes it. Every change names the revision it saw.
export async function changeBounty(db, memberId, id, input, deleting, now = Date.now()) {
  const bountyId = Number(id);
  if (!wholeNumber(bountyId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;
  if (deleting) {
    const removed = await db.prepare('DELETE FROM member_bounties WHERE id = ? AND member_id = ? AND revision = ?').bind(bountyId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    await db.prepare('DELETE FROM bounty_offers WHERE bounty_id = ?').bind(bountyId).run();
    await db.prepare("DELETE FROM post_comments WHERE kind = 'bounty' AND target_id = ?").bind(bountyId).run();
    return { status: 200, ok: true };
  }
  const current = await db.prepare('SELECT * FROM member_bounties WHERE id = ? AND member_id = ?').bind(bountyId, memberId).first();
  if (!current) return missing;
  let { status, taker_id: takerId } = current;
  let fields = { title: current.title, body: current.body, reward: current.reward, due: current.due_day };
  let tell = null;

  if (input.assign !== undefined) {
    if (input.assign === null) {
      if (status !== 'taken') return { status: 400, message: 'Nobody has this bounty.' };
      status = 'open'; takerId = null;
    } else {
      if (status !== 'open') return { status: 400, message: 'Only an open bounty can be given to someone.' };
      const offer = await db.prepare('SELECT 1 AS yes FROM bounty_offers WHERE bounty_id = ? AND member_id = ?').bind(bountyId, String(input.assign)).first();
      if (!offer) return { status: 400, message: 'Choose one of the members who offered to take it.' };
      status = 'taken'; takerId = String(input.assign);
      tell = { memberId: takerId, kind: 'bounty-taken' };
    }
  } else if (input.status !== undefined) {
    if (input.status === 'done') {
      if (status !== 'taken') return { status: 400, message: 'Give the bounty to someone before marking it done.' };
      status = 'done';
      tell = { memberId: takerId, kind: 'bounty-done' };
    } else if (input.status === 'closed') {
      if (!['open', 'taken'].includes(status)) return { status: 400, message: 'This bounty is already finished.' };
      status = 'closed'; takerId = null;
    } else if (input.status === 'open') {
      if (status !== 'closed') return { status: 400, message: 'Only a closed bounty can be opened again.' };
      const open = await db.prepare("SELECT COUNT(*) AS n FROM member_bounties WHERE member_id = ? AND status IN ('open', 'taken')").bind(memberId).first();
      if (Number(open.n) >= MAX_OPEN_BOUNTIES) return { status: 400, message: `You can have up to ${MAX_OPEN_BOUNTIES} open bounties. Finish or close one first.` };
      status = 'open';
    } else {
      return { status: 400, message: 'Reload and try again.' };
    }
  } else {
    if (!['open', 'taken'].includes(status)) return { status: 400, message: 'A finished bounty cannot be changed.' };
    const bounty = cleanBounty(input);
    if (bounty.problem) return { status: 400, message: bounty.problem };
    fields = bounty;
  }
  const saved = await db.prepare(`UPDATE member_bounties SET title = ?, body = ?, reward = ?, due_day = ?, status = ?, taker_id = ?, revision = revision + 1
    WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`)
    .bind(fields.title, fields.body, fields.reward, fields.due, status, takerId, bountyId, memberId, input.revision, memberId).run();
  if (!changed(saved)) return conflict;
  if (tell && tell.memberId) await notify(db, { ...tell, actorId: memberId, targetKind: 'bounty', targetId: bountyId, now });
  return { status: 200, bounty: await bountyFor(db, bountyId, memberId) };
}

// A member offers to take an open bounty ({ offer: true, note }) or takes the offer back.
export async function offerOnBounty(db, memberId, id, input, now = Date.now()) {
  const found = await bountyFor(db, id, memberId);
  if (!found) return missing;
  if (typeof input.offer !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  if (found.memberId === memberId) return { status: 400, message: 'This is your own bounty.' };
  if (input.offer) {
    if (found.status !== 'open') return { status: 400, message: 'This bounty is no longer open.' };
    const note = oneLine(input.note);
    if (note.length > MAX_OFFER_NOTE) return { status: 400, message: `A note can be up to ${MAX_OFFER_NOTE} characters.` };
    const added = await db.prepare(`INSERT INTO bounty_offers (bounty_id, member_id, note, created) SELECT ?, ?, ?, ? WHERE ${NOT_OMITTED}
      ON CONFLICT(bounty_id, member_id) DO UPDATE SET note = excluded.note`).bind(found.id, memberId, note, now, memberId).run();
    if (!found.offered && added.meta && added.meta.changes) {
      await notify(db, { memberId: found.memberId, kind: 'bounty-offer', actorId: memberId, targetKind: 'bounty', targetId: found.id, now });
    }
  } else {
    if (found.takerId === memberId) return { status: 400, message: 'You have this bounty. Ask its poster to take it back.' };
    await db.prepare('DELETE FROM bounty_offers WHERE bounty_id = ? AND member_id = ?').bind(found.id, memberId).run();
  }
  return { status: 200, bounty: await bountyFor(db, found.id, memberId) };
}
