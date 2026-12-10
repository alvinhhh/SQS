// Co-authors on launches, and vouches between members.
//
// Co-authors: the author of a launch can invite up to five other members to be named on it. An
// invited member is named only after they accept, and can leave again at any time; the author can
// take anyone off. A co-author is named on the launch and it is listed on their page too. Only the
// author can edit the launch or add updates to it.
//
// Vouches: a member can write a short note on another member's page saying what they are good at
// or what working with them was like. One a pair; the writer can change or delete theirs, and the
// member whose page it is can take any vouch off it. A vouch follows the page's switch: on a page
// set to "Only you" only its owner sees them. Vouches can be reported and hidden like any post.

import { notHidden } from './moderation.js';

export const MAX_COAUTHORS = 5;
export const MAX_VOUCH = 400;
export const MAX_VOUCHES_GIVEN = 100;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const missingLaunch = { status: 404, message: 'This launch is unavailable.' };

// ---------- co-authors ----------

async function ownLaunch(db, ownerId, launchId) {
  if (!Number.isSafeInteger(launchId) || launchId < 1) return null;
  return db.prepare('SELECT id, title FROM member_launches WHERE id = ? AND member_id = ?').bind(launchId, ownerId).first();
}

// The author invites (`invite: true`) or takes off (`invite: false`) a member.
export async function setCoauthor(db, ownerId, launchId, memberId, invite, now = Date.now()) {
  const launch = await ownLaunch(db, ownerId, launchId);
  if (!launch) return missingLaunch;
  if (memberId === ownerId) return { status: 400, message: 'You are already its author.' };
  if (!invite) {
    await db.prepare('DELETE FROM launch_coauthors WHERE launch_id = ? AND member_id = ?').bind(launchId, memberId).run();
    return { status: 200, coauthors: await coauthorRows(db, launchId) };
  }
  const count = await db.prepare('SELECT COUNT(*) AS n FROM launch_coauthors WHERE launch_id = ?').bind(launchId).first();
  const already = await db.prepare('SELECT status FROM launch_coauthors WHERE launch_id = ? AND member_id = ?').bind(launchId, memberId).first();
  if (!already && Number(count.n) >= MAX_COAUTHORS) return { status: 409, message: `A launch can name up to ${MAX_COAUTHORS} co-authors.` };
  if (!already) {
    const added = await db.prepare(`INSERT INTO launch_coauthors (launch_id, member_id, status, created) SELECT ?, ?, 'invited', ? WHERE ${NOT_OMITTED} AND ${NOT_OMITTED}
      AND NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id = ? AND visibility = 'private')
      AND (SELECT COUNT(*) FROM launch_coauthors WHERE launch_id = ?) < ?
      ON CONFLICT(launch_id, member_id) DO NOTHING`).bind(launchId, memberId, now, memberId, ownerId, memberId, launchId, MAX_COAUTHORS).run();
    if (!added.meta.changes && !await db.prepare('SELECT 1 FROM launch_coauthors WHERE launch_id = ? AND member_id = ?').bind(launchId, memberId).first()) {
      return { status: 409, message: 'This invitation could not be saved. Reload the launch.' };
    }
  }
  return { status: 200, coauthors: await coauthorRows(db, launchId) };
}

// The invited member accepts, or declines (or, once accepted, leaves).
export async function answerCoauthor(db, memberId, launchId, accept, now = Date.now()) {
  if (!Number.isSafeInteger(launchId) || launchId < 1 || typeof accept !== 'boolean') return { status: 400, message: 'Reload and try again.' };
  const row = await db.prepare('SELECT c.status, l.member_id AS owner FROM launch_coauthors c JOIN member_launches l ON l.id = c.launch_id WHERE c.launch_id = ? AND c.member_id = ?')
    .bind(launchId, memberId).first();
  if (!row) return { status: 404, message: 'This invitation is no longer there.' };
  if (accept) {
    const saved = await db.prepare(`UPDATE launch_coauthors SET status = 'accepted' WHERE launch_id = ? AND member_id = ?
        AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id IN (?, ?))
        AND NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id = ? AND visibility = 'private')
        AND ${notHidden('launch', 'launch_coauthors.launch_id')}`).bind(launchId, memberId, memberId, row.owner, row.owner).run();
    if (!saved.meta.changes) return missingLaunch;
    return { status: 200, coauthor: 'accepted' };
  }
  await db.prepare('DELETE FROM launch_coauthors WHERE launch_id = ? AND member_id = ?').bind(launchId, memberId).run();
  return { status: 200, coauthor: null };
}

async function coauthorRows(db, launchId) {
  const { results } = await db.prepare('SELECT member_id, status FROM launch_coauthors WHERE launch_id = ? ORDER BY created').bind(launchId).all();
  return results.map((row) => ({ memberId: row.member_id, status: row.status }));
}

// For a list of launches: Map of launch id → [{ memberId, status }], in the order they were invited.
export async function coauthorsOf(db, launchIds) {
  const ids = [...new Set(launchIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const found = new Map();
  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const marks = chunk.map(() => '?').join(',');
    const { results } = await db.prepare(`SELECT launch_id, member_id, status FROM launch_coauthors
      WHERE launch_id IN (${marks}) AND NOT EXISTS
        (SELECT 1 FROM catalog_omissions o WHERE o.member_id = launch_coauthors.member_id)
      ORDER BY created`).bind(...chunk).all();
    for (const row of results) {
      const id = Number(row.launch_id);
      if (!found.has(id)) found.set(id, []);
      found.get(id).push({ memberId: row.member_id, status: row.status });
    }
  }
  return found;
}

// The launches a member co-wrote and accepted, newest first.
export async function coauthoredIds(db, memberId) {
  const { results } = await db.prepare("SELECT launch_id FROM launch_coauthors WHERE member_id = ? AND status = 'accepted' ORDER BY launch_id DESC LIMIT 50")
    .bind(memberId).all();
  return results.map((row) => Number(row.launch_id));
}

// ---------- vouches ----------

const vouchText = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : '');

// Writes or rewrites the reader's vouch for `voucheeId`.
export async function saveVouch(db, voucherId, voucheeId, input, now = Date.now()) {
  if (voucherId === voucheeId) return { status: 400, message: 'You cannot vouch for yourself.' };
  const body = vouchText(input.text);
  if (!body || body.length > MAX_VOUCH) return { status: 400, message: `Write a vouch of up to ${MAX_VOUCH} characters.` };
  const page = await db.prepare("SELECT 1 AS hidden FROM member_pages WHERE member_id = ? AND visibility = 'private'").bind(voucheeId).first();
  if (page) return { status: 403, message: 'This member’s page is set to “Only you”.' };
  const existing = await db.prepare('SELECT id FROM vouches WHERE voucher_id = ? AND vouchee_id = ?').bind(voucherId, voucheeId).first();
  if (existing) {
    const saved = await db.prepare(`UPDATE vouches SET body = ?, updated = ? WHERE id = ? AND ${NOT_OMITTED} AND ${NOT_OMITTED}
      AND NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id = ? AND visibility = 'private')`)
      .bind(body, now, existing.id, voucherId, voucheeId, voucheeId).run();
    if (!saved.meta.changes) return { status: 403, message: 'This entry is unavailable.' };
    return { status: 200, saved: true };
  }
  const count = await db.prepare('SELECT COUNT(*) AS n FROM vouches WHERE voucher_id = ?').bind(voucherId).first();
  if (Number(count.n) >= MAX_VOUCHES_GIVEN) return { status: 409, message: `You can vouch for up to ${MAX_VOUCHES_GIVEN} members.` };
  const added = await db.prepare(`INSERT INTO vouches (voucher_id, vouchee_id, body, day, created, updated) SELECT ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED} AND ${NOT_OMITTED} AND NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id = ? AND visibility = 'private') AND (SELECT COUNT(*) FROM vouches WHERE voucher_id = ?) < ?
    ON CONFLICT(voucher_id, vouchee_id) DO NOTHING`).bind(voucherId, voucheeId, body, pacificDate.format(new Date(now)), now, now, voucherId, voucheeId, voucheeId, voucherId, MAX_VOUCHES_GIVEN).run();
  if (!(added.meta && added.meta.changes)) return { status: 403, message: 'This entry is unavailable.' };
  return { status: 200, saved: true };
}

// The writer deletes theirs.
export async function deleteVouch(db, voucherId, voucheeId) {
  await db.prepare('DELETE FROM vouches WHERE voucher_id = ? AND vouchee_id = ?').bind(voucherId, voucheeId).run();
  return { status: 200, saved: false };
}

// The member whose page it is takes a vouch off it.
export async function dismissVouch(db, voucheeId, id) {
  if (!Number.isSafeInteger(id) || id < 1) return { status: 400, message: 'Reload and try again.' };
  const gone = await db.prepare('DELETE FROM vouches WHERE id = ? AND vouchee_id = ?').bind(id, voucheeId).run();
  return gone.meta && gone.meta.changes ? { status: 200, dismissed: true } : { status: 404, message: 'This vouch is no longer there.' };
}

// The vouches on a member's page that the reader may see, newest first: hidden ones only to their
// writer, and none from members who left. The caller checks the page's switch first.
export async function vouchesFor(db, voucheeId, readerId) {
  const { results } = await db.prepare(`SELECT v.id, v.voucher_id, v.body, v.day, CASE WHEN ${notHidden('vouch', 'v.id')} THEN 0 ELSE 1 END AS hidden
    FROM vouches v WHERE v.vouchee_id = ?
      AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = v.voucher_id)
      AND (v.voucher_id = ? OR ${notHidden('vouch', 'v.id')})
    ORDER BY v.created DESC LIMIT 200`).bind(voucheeId, readerId || '').all();
  return results.map((row) => ({ id: Number(row.id), memberId: row.voucher_id, text: row.body, day: row.day, ...(Number(row.hidden) ? { hidden: true } : {}) }));
}
