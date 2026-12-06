// What guests and members say to each other, always with the member choosing what to reveal.
//
// Reach-outs: a guest asks to reach a member who allows it ('reach' in what they show guests). The
// member accepts with a reply saying how to reach them (only that guest sees it), or declines.
//
// Openings: a guest posts what they offer (a role, investing, mentoring) on the board members read.
// A member who is interested says so with a note saying how to reach them; only that guest sees the
// note, and other members see only how many are interested.

export const OPENING_KINDS = ['role', 'investing', 'mentoring', 'other'];
export const MAX_REACH_BODY = 600;
export const MAX_REPLY = 300;
export const MAX_OPEN_REACHOUTS = 10;
export const MAX_OPEN_OPENINGS = 3;
export const MAX_OPENING_TITLE = 100;
export const MAX_OPENING_BODY = 1500;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const wholeNumber = (value) => Number.isSafeInteger(value) && value > 0;
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const text = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '');
const changed = (result) => Boolean(result.meta && result.meta.changes);
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const retry = { status: 400, message: 'Reload and try again.' };

// ---------- reach-outs ----------

function readReachout(row) {
  return { id: Number(row.id), guestId: Number(row.guest_id), memberId: row.member_id, body: row.body, status: row.status,
    ...(row.reply ? { reply: row.reply } : {}), created: Number(row.created), ...(row.answered ? { answered: Number(row.answered) } : {}) };
}

// A guest asks to reach a member. `allowed` says the member lets guests ask (the caller checks).
export async function createReachout(db, guestId, memberId, input, now = Date.now()) {
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return retry;
  const body = text(input.body);
  if (!body || body.length > MAX_REACH_BODY) return { status: 400, message: `Say who you are and why, in up to ${MAX_REACH_BODY} characters.` };
  const already = await db.prepare('SELECT * FROM guest_reachouts WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
  if (already) return { status: 200, reachout: readReachout(already) };
  if (await db.prepare("SELECT 1 AS open FROM guest_reachouts WHERE guest_id = ? AND member_id = ? AND status = 'open'").bind(guestId, memberId).first()) {
    return { status: 400, message: 'You already asked this member. Wait for their answer.' };
  }
  const open = Number((await db.prepare("SELECT COUNT(*) AS n FROM guest_reachouts WHERE guest_id = ? AND status = 'open'").bind(guestId).first()).n);
  if (open >= MAX_OPEN_REACHOUTS) return { status: 400, message: `You can have up to ${MAX_OPEN_REACHOUTS} unanswered requests. Wait for some answers first.` };
  const added = await db.prepare(`INSERT INTO guest_reachouts (guest_id, member_id, request_id, body, created) SELECT ?, ?, ?, ?, ? WHERE ${NOT_OMITTED}
    ON CONFLICT(guest_id, request_id) DO NOTHING`).bind(guestId, memberId, input.requestId, body, now, memberId).run();
  if (!changed(added)) return { status: 404, message: 'This member is unavailable.' };
  const row = await db.prepare('SELECT * FROM guest_reachouts WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
  return { status: 200, reachout: readReachout(row), created: true };
}

// The guest takes back a request nobody has answered yet.
export async function withdrawReachout(db, guestId, id) {
  const result = await db.prepare("DELETE FROM guest_reachouts WHERE id = ? AND guest_id = ? AND status = 'open'").bind(Number(id), guestId).run();
  return changed(result) ? { status: 200, removed: true } : { status: 404, message: 'This request is already answered or gone.' };
}

// The member answers: { accept: true, reply } with how to reach them, or { accept: false }.
export async function answerReachout(db, memberId, id, input, now = Date.now()) {
  if (!wholeNumber(Number(id)) || typeof input.accept !== 'boolean') return retry;
  const reply = input.accept ? text(input.reply) : '';
  if (input.accept && (!reply || reply.length > MAX_REPLY)) return { status: 400, message: `Say how they can reach you, in up to ${MAX_REPLY} characters.` };
  const result = await db.prepare("UPDATE guest_reachouts SET status = ?, reply = ?, answered = ? WHERE id = ? AND member_id = ? AND status = 'open'")
    .bind(input.accept ? 'accepted' : 'declined', reply, now, Number(id), memberId).run();
  if (!changed(result)) return { status: 404, message: 'This request is already answered or gone.' };
  return { status: 200, reachout: readReachout(await db.prepare('SELECT * FROM guest_reachouts WHERE id = ?').bind(Number(id)).first()) };
}

// Requests to a member from guests who are still in, newest first.
export async function reachoutsTo(db, memberId, activeSql) {
  const { results } = await db.prepare(`SELECT r.*, g.name, g.firm, g.kind FROM guest_reachouts r JOIN guests g ON g.id = r.guest_id
    WHERE r.member_id = ? AND ${activeSql} ORDER BY r.status = 'open' DESC, r.id DESC LIMIT 50`).bind(memberId).all();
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
    ...(row.mine !== undefined ? { mine: Boolean(Number(row.mine)) } : {}), ...(row.note ? { note: row.note } : {}) };
}

export async function createOpening(db, guestId, input, now = Date.now()) {
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return retry;
  if (!OPENING_KINDS.includes(input.kind)) return { status: 400, message: 'Choose what you are offering.' };
  const title = oneLine(input.title);
  if (!title || title.length > MAX_OPENING_TITLE) return { status: 400, message: `Give it a title of up to ${MAX_OPENING_TITLE} characters.` };
  const body = text(input.body);
  if (!body || body.length > MAX_OPENING_BODY) return { status: 400, message: `Describe it in up to ${MAX_OPENING_BODY.toLocaleString('en-US')} characters.` };
  const already = await db.prepare('SELECT * FROM guest_openings WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first();
  if (already) return { status: 200, opening: readOpening(already) };
  const open = Number((await db.prepare('SELECT COUNT(*) AS n FROM guest_openings WHERE guest_id = ? AND closed = 0').bind(guestId).first()).n);
  if (open >= MAX_OPEN_OPENINGS) return { status: 400, message: `You can have up to ${MAX_OPEN_OPENINGS} open posts. Close one first.` };
  await db.prepare('INSERT INTO guest_openings (guest_id, request_id, kind, title, body, created) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(guest_id, request_id) DO NOTHING')
    .bind(guestId, input.requestId, input.kind, title, body, now).run();
  return { status: 200, opening: readOpening(await db.prepare('SELECT * FROM guest_openings WHERE guest_id = ? AND request_id = ?').bind(guestId, input.requestId).first()) };
}

// The guest closes a post (it leaves the board) or deletes it with the interest in it.
export async function closeOpening(db, guestId, id, remove = false) {
  const openingId = Number(id);
  if (!wholeNumber(openingId)) return retry;
  if (remove) {
    const result = await db.prepare('DELETE FROM guest_openings WHERE id = ? AND guest_id = ?').bind(openingId, guestId).run();
    if (!changed(result)) return { status: 404, message: 'This post is gone.' };
    await db.prepare('DELETE FROM opening_interest WHERE opening_id = ?').bind(openingId).run();
    return { status: 200, removed: true };
  }
  const result = await db.prepare('UPDATE guest_openings SET closed = 1 WHERE id = ? AND guest_id = ?').bind(openingId, guestId).run();
  return changed(result) ? { status: 200, closed: true } : { status: 404, message: 'This post is gone.' };
}

// The board members read: open posts from guests who are still in, with the reader's own note.
export async function openingBoard(db, memberId, activeSql) {
  const { results } = await db.prepare(`SELECT o.*, g.name, g.firm, g.kind AS guestKind,
      (SELECT COUNT(*) FROM opening_interest i WHERE i.opening_id = o.id) AS interested,
      (SELECT note FROM opening_interest i WHERE i.opening_id = o.id AND i.member_id = ?) AS note
    FROM guest_openings o JOIN guests g ON g.id = o.guest_id WHERE o.closed = 0 AND ${activeSql} ORDER BY o.id DESC LIMIT 100`).bind(memberId || '').all();
  return results.map((row) => ({ ...readOpening(row), guest: { name: row.name, firm: row.firm, kind: row.guestKind } }));
}

// A guest's own posts, each with the members interested in it and their notes.
export async function openingsOf(db, guestId) {
  const { results } = await db.prepare(`SELECT o.*, (SELECT COUNT(*) FROM opening_interest i WHERE i.opening_id = o.id) AS interested
    FROM guest_openings o WHERE o.guest_id = ? ORDER BY o.closed, o.id DESC`).bind(guestId).all();
  const openings = results.map(readOpening);
  if (!openings.length) return openings;
  const { results: notes } = await db.prepare(`SELECT opening_id, member_id, note, created FROM opening_interest
    WHERE opening_id IN (${openings.map(() => '?').join(',')}) ORDER BY created`).bind(...openings.map((opening) => opening.id)).all();
  for (const opening of openings) {
    opening.interest = notes.filter((row) => Number(row.opening_id) === opening.id)
      .map((row) => ({ memberId: row.member_id, note: row.note, created: Number(row.created) }));
  }
  return openings;
}

// A member says they are interested ({ on: true, note }) or takes it back.
export async function setInterest(db, memberId, id, input, activeSql, now = Date.now()) {
  const openingId = Number(id);
  if (!wholeNumber(openingId) || typeof input.on !== 'boolean') return retry;
  const opening = await db.prepare(`SELECT o.id, o.guest_id FROM guest_openings o JOIN guests g ON g.id = o.guest_id WHERE o.id = ? AND o.closed = 0 AND ${activeSql}`)
    .bind(openingId).first();
  if (!opening) return { status: 404, message: 'This post is closed or gone.' };
  if (!input.on) {
    await db.prepare('DELETE FROM opening_interest WHERE opening_id = ? AND member_id = ?').bind(openingId, memberId).run();
    return { status: 200, interested: false };
  }
  const note = text(input.note);
  if (!note || note.length > MAX_REPLY) return { status: 400, message: `Say why, and how they can reach you, in up to ${MAX_REPLY} characters.` };
  await db.prepare(`INSERT INTO opening_interest (opening_id, member_id, note, created) SELECT ?, ?, ?, ? WHERE ${NOT_OMITTED}
    ON CONFLICT(opening_id, member_id) DO UPDATE SET note = excluded.note`).bind(openingId, memberId, note, now, memberId).run();
  return { status: 200, interested: true, note };
}

// Everything a guest left behind, when they are removed.
export async function purgeGuest(db, guestId) {
  await db.prepare('DELETE FROM opening_interest WHERE opening_id IN (SELECT id FROM guest_openings WHERE guest_id = ?)').bind(guestId).run();
  await db.prepare('DELETE FROM guest_openings WHERE guest_id = ?').bind(guestId).run();
  await db.prepare('DELETE FROM guest_reachouts WHERE guest_id = ?').bind(guestId).run();
}
