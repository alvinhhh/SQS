// Warm-intro network graph: people and organizations members can introduce others to,
// who members want to meet (wishlist), and private double opt-in intro requests and offers.
// Every write takes the member id from the verified session, never from the browser.


const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const missing = { status: 404, message: 'That item is unavailable.' };
const pacificDate = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: '2-digit' });
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;

export const CATEGORIES = ['investor', 'founder', 'engineer', 'researcher', 'operator', 'mentor', 'other'];
export const WARMTHS = ['close', 'warm', 'met'];
export const MAX_CONTACTS = 100;
export const MAX_WISHLIST = 30;
export const MAX_OPEN_REQUESTS = 50;
export const MAX_NETWORK_SEARCH = 80;

const WARMTH_RANK = { close: 0, warm: 1, met: 2 };

const SHOWN_OWNER = (alias) => `(${alias}.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = ${alias}.member_id AND g.visibility IS NOT 'sqs'))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = ${alias}.member_id)`;

// Lowercase and strip accents so "Sofía" and "sofia" group and match together.
const fold = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

// Accepts "@handle" or "handle" and returns a lowercase handle without "@".
export function cleanHandle(value) {
  let raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  raw = raw.replace(/^@+/, '');
  if (!/^[a-zA-Z0-9_]{1,30}$/.test(raw)) return null;
  return raw.toLowerCase();
}

function cleanUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  let url = null;
  try { url = raw.length <= 2048 ? new URL(raw) : null; } catch { /* refused below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url.href;
}

const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const multiLine = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '');

// Stable key used to group multiple SQS connectors who know the same outside person.
export function contactGroupKey(contact) {
  if (contact.handle) return 'h:' + contact.handle.toLowerCase();
  if (contact.url) {
    try {
      const u = new URL(contact.url);
      return 'u:' + u.hostname.replace(/^www\./, '').toLowerCase() + u.pathname.replace(/\/+$/, '').toLowerCase();
    } catch { /* fall back to name/org */ }
  }
  return 'n:' + fold(contact.name) + '|' + fold(contact.org);
}

// ---------- validation ----------

function cleanContact(input) {
  const name = oneLine(input.name);
  if (!name || name.length > 100) return { problem: 'Give a name (up to 100 characters).' };
  const handle = cleanHandle(input.handle);
  if (handle === null) return { problem: 'Use a plain handle (letters, numbers or underscores) or leave it blank.' };
  const org = oneLine(input.org);
  if (org.length > 100) return { problem: 'Organization can be up to 100 characters.' };
  const role = oneLine(input.role);
  if (role.length > 100) return { problem: 'Role can be up to 100 characters.' };
  const category = CATEGORIES.includes(input.category) ? input.category : (input.category == null || input.category === '' ? 'other' : null);
  if (!category) return { problem: 'Choose a category from the list.' };
  const warmth = WARMTHS.includes(input.warmth) ? input.warmth : (input.warmth == null || input.warmth === '' ? 'warm' : null);
  if (!warmth) return { problem: 'Choose how well you know them.' };
  const url = cleanUrl(input.url);
  if (url === null) return { problem: 'Use a complete link starting with https:// or http://.' };
  const note = multiLine(input.note);
  if (note.length > 500) return { problem: 'Keep the context note to 500 characters or fewer.' };
  return { name, handle, org, role, category, warmth, url, note };
}

function cleanWish(input) {
  const target = oneLine(input.target);
  if (!target || target.length > 120) return { problem: 'Say who or what kind of person you want to meet (up to 120 characters).' };
  const handle = cleanHandle(input.handle);
  if (handle === null) return { problem: 'Use a plain handle (letters, numbers or underscores) or leave it blank.' };
  const org = oneLine(input.org);
  if (org.length > 100) return { problem: 'Organization can be up to 100 characters.' };
  const category = CATEGORIES.includes(input.category) ? input.category : (input.category == null || input.category === '' ? 'other' : null);
  if (!category) return { problem: 'Choose a category from the list.' };
  const why = multiLine(input.why);
  if (!why || why.length > 600) return { problem: 'Add a short note on why you want to meet (up to 600 characters).' };
  const fulfilled = input.fulfilled === true ? 1 : 0;
  return { target, handle, org, category, why, fulfilled };
}

// ---------- reading & matching ----------

function readContactRow(row) {
  return {
    id: Number(row.id),
    memberId: row.member_id,
    day: row.day,
    name: row.name,
    handle: row.handle || '',
    org: row.org || '',
    role: row.role || '',
    category: row.category || 'other',
    warmth: row.warmth || 'warm',
    url: row.url || '',
    note: row.note || '',
    revision: Number(row.revision),
  };
}

function readWishRow(row) {
  return {
    id: Number(row.id),
    memberId: row.member_id,
    day: row.day,
    target: row.target,
    handle: row.handle || '',
    org: row.org || '',
    category: row.category || 'other',
    why: row.why || '',
    fulfilled: Boolean(Number(row.fulfilled)),
    revision: Number(row.revision),
  };
}

function readRequestRow(row) {
  return {
    id: Number(row.id),
    day: row.day,
    updatedDay: row.updated_day,
    requesterId: row.requester_id,
    connectorId: row.connector_id,
    initiatedBy: row.initiated_by,
    contactId: row.contact_id == null ? null : Number(row.contact_id),
    wishlistId: row.wishlist_id == null ? null : Number(row.wishlist_id),
    targetLabel: row.target_label,
    blurb: row.blurb,
    status: row.status,
    responseNote: row.response_note || '',
    revision: Number(row.revision),
  };
}

// Significant tokens (length >= 3) for loose matching between wishlist entries and contacts.
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'who', 'any', 'someone', 'people', 'person', 'from', 'into', 'that', 'this', 'about', 'looking', 'meet', 'intro']);
function tokensOf(...parts) {
  const words = fold(parts.join(' ')).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

// Returns true when a network contact is a strong warm-path candidate for a wishlist entry.
export function contactMatchesWish(contact, wish) {
  if (contact.memberId === wish.memberId) return false;
  if (wish.handle) return wish.handle.toLowerCase() === contact.handle?.toLowerCase();
  const wishTarget = fold(wish.target);
  const contactName = fold(contact.name);
  if (wishTarget === contactName || (wishTarget && wishTarget === fold(contact.org))) return true;
  const generic = /\b(anyone|someone|people|team|engineer|developer|founder|mentor|researcher|designer|investor|partner|recruiter|director|manager|lead|professor|staff)\b/i;
  if (wishTarget !== fold(wish.org) && !generic.test(wishTarget)) return false;
  const wishOrg = fold(wish.org);
  const contactOrg = fold(contact.org);
  const orgMatch = wishOrg && contactOrg && (contactOrg === wishOrg || (wishOrg.length >= 3 && contactOrg.length >= 3 && (contactOrg.includes(wishOrg) || wishOrg.includes(contactOrg))));
  if (orgMatch) {
    if (wish.category === 'other' || contact.category === wish.category) return true;
  }
  // Archetype match: same non-'other' category + at least one distinctive shared word.
  if (wish.category !== 'other' && contact.category === wish.category) {
    const wishTokens = tokensOf(wish.target, wish.org);
    const contactTokens = tokensOf(contact.name, contact.org, contact.role, contact.note);
    for (const token of wishTokens) {
      if (contactTokens.has(token)) return true;
    }
  }
  return false;
}

export async function contactCountsFor(db, memberIds, ownId) {
  if (!memberIds.length) return new Map();
  const { results } = await db.prepare(
    `SELECT c.member_id, COUNT(*) AS total FROM network_contacts c
     WHERE ${SHOWN_OWNER('c')} AND c.member_id IN (SELECT value FROM json_each(?))
     GROUP BY c.member_id`
  ).bind(ownId || '', JSON.stringify(memberIds)).all();
  return new Map(results.map(row => [row.member_id, row.total]));
}

// All visible contacts for members currently in the directory.
export async function visibleContacts(db, readerId, members) {
  const { results } = await db.prepare(
    `SELECT c.* FROM network_contacts c WHERE ${SHOWN_OWNER('c')} ORDER BY c.id DESC`
  ).bind(readerId || '').all();
  return results.map(readContactRow).filter((c) => members.has(c.memberId));
}

// All visible wishlist items for members currently in the directory.
export async function visibleWishlist(db, readerId, members) {
  const { results } = await db.prepare(
    `SELECT w.* FROM network_wishlist w WHERE ${SHOWN_OWNER('w')} ORDER BY w.fulfilled ASC, w.id DESC`
  ).bind(readerId || '').all();
  return results.map(readWishRow).filter((w) => members.has(w.memberId));
}

// Group flat contacts into NFX Signal-style target cards with all SQS connectors listed together.
export function groupContacts(contacts, byline, { q = '', category = '', mine = false, ownId = null } = {}) {
  const words = fold(String(q || '').slice(0, MAX_NETWORK_SEARCH)).split(' ').filter(Boolean);
  const cat = CATEGORIES.includes(category) ? category : '';

  const filtered = contacts.filter((contact) => {
    if (mine && contact.memberId !== ownId) return false;
    if (cat && contact.category !== cat) return false;
    if (!words.length) return true;
    const member = byline(contact.memberId);
    const hay = fold([
      contact.name, contact.handle, contact.org, contact.role, contact.category, contact.warmth, contact.note,
      member.author, member.authorDiscord,
    ].join(' '));
    return words.every((w) => hay.includes(w));
  });

  const groups = new Map();
  for (const contact of filtered) {
    const key = contactGroupKey(contact);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        name: contact.name,
        handle: contact.handle,
        org: contact.org,
        role: contact.role,
        category: contact.category,
        url: contact.url,
        bestWarmth: WARMTH_RANK[contact.warmth] ?? 2,
        latestId: contact.id,
        connectors: [],
      };
      groups.set(key, group);
    } else {
      // Fill in missing metadata from another connector's fuller record.
      if (!group.handle && contact.handle) group.handle = contact.handle;
      if (!group.org && contact.org) group.org = contact.org;
      if (!group.role && contact.role) group.role = contact.role;
      if (!group.url && contact.url) group.url = contact.url;
      if (group.category === 'other' && contact.category !== 'other') group.category = contact.category;
      group.bestWarmth = Math.min(group.bestWarmth, WARMTH_RANK[contact.warmth] ?? 2);
      group.latestId = Math.max(group.latestId, contact.id);
    }
    const own = contact.memberId === ownId;
    group.connectors.push({
      id: contact.id,
      day: contact.day,
      warmth: contact.warmth,
      note: contact.note,
      ...byline(contact.memberId),
      ...(own ? {
        you: true,
        revision: contact.revision,
        name: contact.name,
        handle: contact.handle,
        org: contact.org,
        role: contact.role,
        category: contact.category,
        url: contact.url,
      } : {}),
    });
  }

  const list = [...groups.values()];
  for (const group of list) {
    group.connectors.sort((a, b) => (WARMTH_RANK[a.warmth] ?? 2) - (WARMTH_RANK[b.warmth] ?? 2) || b.id - a.id);
  }
  // Most-connected targets first when browsing, then closest warmth, then newest.
  list.sort((a, b) => b.connectors.length - a.connectors.length || a.bestWarmth - b.bestWarmth || b.latestId - a.latestId);
  return list.map(({ bestWarmth, latestId, ...group }) => group);
}

// Count contacts per category (across all visible contacts, before category filter).
export function categoryCounts(contacts) {
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  for (const c of contacts) {
    const key = CATEGORIES.includes(c.category) ? c.category : 'other';
    counts[key]++;
  }
  return counts;
}

// Surface warm paths matching the viewer's own open wishlist items.
export function wishlistPathsFor(ownWishlist, allContacts, byline) {
  const matches = [];
  for (const wish of ownWishlist) {
    if (wish.fulfilled) continue;
    const paths = allContacts.filter((c) => contactMatchesWish(c, wish));
    if (!paths.length) continue;
    paths.sort((a, b) => (WARMTH_RANK[a.warmth] ?? 2) - (WARMTH_RANK[b.warmth] ?? 2) || b.id - a.id);
    matches.push({
      wishId: wish.id,
      target: wish.target,
      handle: wish.handle,
      org: wish.org,
      paths: paths.slice(0, 5).map((c) => ({
        contactId: c.id,
        name: c.name,
        handle: c.handle,
        org: c.org,
        role: c.role,
        warmth: c.warmth,
        note: c.note,
        ...byline(c.memberId),
      })),
    });
  }
  return matches;
}

// Count pending incoming intro requests/offers awaiting the signed-in member's decision.
export async function pendingInboxCount(db, ownId, members) {
  if (!db || !ownId) return 0;
  const { results } = await db.prepare(
    `SELECT requester_id, connector_id, initiated_by FROM intro_requests
     WHERE status = 'pending' AND ((connector_id = ? AND initiated_by = 'requester') OR (requester_id = ? AND initiated_by = 'connector'))`
  ).bind(ownId, ownId).all();
  return results.filter((row) => members.has(row.requester_id) && members.has(row.connector_id)).length;
}

// All private intro requests and offers for the signed-in member.
export async function requestsFor(db, ownId, members, bylinesFor) {
  if (!db || !ownId) return { incoming: [], outgoing: [] };
  const { results } = await db.prepare(
    `SELECT * FROM intro_requests WHERE (requester_id = ? OR connector_id = ?) AND NOT EXISTS
       (SELECT 1 FROM catalog_omissions WHERE member_id IN (requester_id, connector_id)) ORDER BY (status = 'pending') DESC, id DESC LIMIT 100`
  ).bind(ownId, ownId).all();
  const byline = await bylinesFor(results.map(row => row.requester_id === ownId ? row.connector_id : row.requester_id));
  const incoming = [];
  const outgoing = [];
  for (const row of results) {
    const req = readRequestRow(row);
    if (!members.has(req.requesterId) || !members.has(req.connectorId)) continue;
    const isIncoming = (req.initiatedBy === 'requester' && req.connectorId === ownId)
      || (req.initiatedBy === 'connector' && req.requesterId === ownId);
    const otherId = req.requesterId === ownId ? req.connectorId : req.requesterId;
    const item = {
      id: req.id,
      day: req.day,
      updatedDay: req.updatedDay,
      kind: req.initiatedBy === 'requester' ? 'request' : 'offer',
      contactId: req.contactId,
      wishlistId: req.wishlistId,
      targetLabel: req.targetLabel,
      blurb: req.blurb,
      status: req.status,
      responseNote: req.responseNote,
      revision: req.revision,
      other: byline(otherId),
      ...(req.status === 'accepted' ? { otherDiscord: members.get(otherId).discord } : {}),
    };
    if (isIncoming) incoming.push(item);
    else outgoing.push(item);
  }
  return { incoming, outgoing };
}

// ---------- writes: contacts ----------

export async function createContact(db, memberId, input) {
  const c = cleanContact(input);
  if (c.problem) return { status: 400, message: c.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  await db.prepare(
    `INSERT INTO network_contacts (member_id, request_id, day, name, handle, org, role, category, warmth, url, note)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM network_contacts WHERE member_id = ?) < ?
     ON CONFLICT(member_id, request_id) DO NOTHING`
  ).bind(memberId, input.requestId, pacificDate.format(new Date()), c.name, c.handle, c.org, c.role, c.category, c.warmth, c.url, c.note, memberId, memberId, MAX_CONTACTS).run();
  const saved = await db.prepare('SELECT * FROM network_contacts WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `You can list up to ${MAX_CONTACTS} contacts in your network.` };
  return { status: 200, contact: readContactRow(saved) };
}

export async function changeContact(db, memberId, id, input, deleting) {
  const contactId = Number(id);
  if (!wholeNumber(contactId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;
  if (deleting) {
    const removed = await db.prepare('DELETE FROM network_contacts WHERE id = ? AND member_id = ? AND revision = ?').bind(contactId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    await db.prepare('DELETE FROM intro_requests WHERE contact_id = ?').bind(contactId).run();
    return { status: 200, ok: true };
  }
  const c = cleanContact(input);
  if (c.problem) return { status: 400, message: c.problem };
  const saved = await db.prepare(
    `UPDATE network_contacts SET name = ?, handle = ?, org = ?, role = ?, category = ?, warmth = ?, url = ?, note = ?, revision = revision + 1
     WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`
  ).bind(c.name, c.handle, c.org, c.role, c.category, c.warmth, c.url, c.note, contactId, memberId, input.revision, memberId).run();
  if (!changed(saved)) return conflict;
  const row = await db.prepare('SELECT * FROM network_contacts WHERE id = ? AND member_id = ?').bind(contactId, memberId).first();
  return { status: 200, contact: readContactRow(row) };
}

// ---------- writes: wishlist ----------

export async function createWish(db, memberId, input) {
  const w = cleanWish(input);
  if (w.problem) return { status: 400, message: w.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  await db.prepare(
    `INSERT INTO network_wishlist (member_id, request_id, day, target, handle, org, category, why, fulfilled)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0
     WHERE ${NOT_OMITTED} AND (SELECT COUNT(*) FROM network_wishlist WHERE member_id = ?) < ?
     ON CONFLICT(member_id, request_id) DO NOTHING`
  ).bind(memberId, input.requestId, pacificDate.format(new Date()), w.target, w.handle, w.org, w.category, w.why, memberId, memberId, MAX_WISHLIST).run();
  const saved = await db.prepare('SELECT * FROM network_wishlist WHERE member_id = ? AND request_id = ?').bind(memberId, input.requestId).first();
  if (!saved) return { status: 400, message: `You can list up to ${MAX_WISHLIST} people you want to meet.` };
  return { status: 200, wish: readWishRow(saved) };
}

export async function changeWish(db, memberId, id, input, deleting) {
  const wishId = Number(id);
  if (!wholeNumber(wishId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;
  if (deleting) {
    const removed = await db.prepare('DELETE FROM network_wishlist WHERE id = ? AND member_id = ? AND revision = ?').bind(wishId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    await db.prepare('DELETE FROM intro_requests WHERE wishlist_id = ?').bind(wishId).run();
    return { status: 200, ok: true };
  }
  const w = cleanWish(input);
  if (w.problem) return { status: 400, message: w.problem };
  const saved = await db.prepare(
    `UPDATE network_wishlist SET target = ?, handle = ?, org = ?, category = ?, why = ?, fulfilled = ?, revision = revision + 1
     WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED}`
  ).bind(w.target, w.handle, w.org, w.category, w.why, w.fulfilled, wishId, memberId, input.revision, memberId).run();
  if (!changed(saved)) return conflict;
  const row = await db.prepare('SELECT * FROM network_wishlist WHERE id = ? AND member_id = ?').bind(wishId, memberId).first();
  return { status: 200, wish: readWishRow(row) };
}

// ---------- writes: double opt-in intro requests & offers ----------

function targetSummary(name, handle, org, role) {
  const bits = [name];
  if (handle) bits.push('@' + handle);
  const sub = [role, org].filter(Boolean).join(' @ ');
  if (sub) bits.push('— ' + sub);
  return bits.join(' ').slice(0, 220);
}

// { contactId?, wishlistId?, blurb, requestId }
export async function createIntroRequest(db, memberId, members, input) {
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) return { status: 400, message: 'Reload and try again.' };
  const blurb = multiLine(input.blurb);
  if (!blurb || blurb.length > 1200) return { status: 400, message: 'Write a short blurb of 1 to 1,200 characters.' };

  const hasContact = input.contactId != null && input.contactId !== '';
  const hasWish = input.wishlistId != null && input.wishlistId !== '';
  if (hasContact === hasWish) return { status: 400, message: 'Choose a contact or wishlist entry.' };

  let requesterId, connectorId, initiatedBy, contactId = null, wishlistId = null, targetLabel;

  if (hasContact) {
    contactId = Number(input.contactId);
    if (!wholeNumber(contactId, 1)) return missing;
    const contact = await db.prepare(
      `SELECT * FROM network_contacts c WHERE c.id = ? AND ${SHOWN_OWNER('c')}`
    ).bind(contactId, memberId).first();
    if (!contact || !members.has(contact.member_id)) return missing;
    if (contact.member_id === memberId) return { status: 400, message: 'You cannot request an intro from yourself.' };
    requesterId = memberId;
    connectorId = contact.member_id;
    initiatedBy = 'requester';
    targetLabel = targetSummary(contact.name, contact.handle, contact.org, contact.role);
  } else {
    wishlistId = Number(input.wishlistId);
    if (!wholeNumber(wishlistId, 1)) return missing;
    const wish = await db.prepare(
      `SELECT * FROM network_wishlist w WHERE w.id = ? AND ${SHOWN_OWNER('w')}`
    ).bind(wishlistId, memberId).first();
    if (!wish || !members.has(wish.member_id)) return missing;
    if (wish.member_id === memberId) return { status: 400, message: 'You cannot offer an intro on your own wishlist.' };
    if (Number(wish.fulfilled)) return { status: 400, message: 'That member already marked this intro as met.' };
    requesterId = wish.member_id;
    connectorId = memberId;
    initiatedBy = 'connector';
    targetLabel = targetSummary(wish.target, wish.handle, wish.org, '');
  }

  // Idempotent retry returns the existing row cleanly.
  const existingRetry = await db.prepare(
    'SELECT * FROM intro_requests WHERE requester_id = ? AND connector_id = ? AND request_id = ?'
  ).bind(requesterId, connectorId, input.requestId).first();
  if (existingRetry) return { status: 200, request: readRequestRow(existingRetry) };

  // Avoid duplicate pending requests on the exact same contact or wishlist entry.
  const duplicate = contactId != null
    ? await db.prepare("SELECT * FROM intro_requests WHERE requester_id = ? AND connector_id = ? AND contact_id = ? AND status = 'pending'").bind(requesterId, connectorId, contactId).first()
    : await db.prepare("SELECT * FROM intro_requests WHERE requester_id = ? AND connector_id = ? AND wishlist_id = ? AND status = 'pending'").bind(requesterId, connectorId, wishlistId).first();
  if (duplicate) return { status: 200, request: readRequestRow(duplicate) };

  const openCount = await db.prepare(
    "SELECT COUNT(*) AS n FROM intro_requests WHERE ((initiated_by = 'requester' AND requester_id = ?) OR (initiated_by = 'connector' AND connector_id = ?)) AND status = 'pending'"
  ).bind(memberId, memberId).first();
  if (Number(openCount?.n || 0) >= MAX_OPEN_REQUESTS) {
    return { status: 400, message: `You can have up to ${MAX_OPEN_REQUESTS} pending intro requests at once.` };
  }

  const today = pacificDate.format(new Date());
  await db.prepare(
    `INSERT INTO intro_requests (request_id, day, updated_day, requester_id, connector_id, initiated_by, contact_id, wishlist_id, target_label, blurb)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${NOT_OMITTED} AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
     AND NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id IN (?, ?) AND visibility IS NOT 'sqs')
     AND (SELECT COUNT(*) FROM intro_requests WHERE status = 'pending' AND
       ((initiated_by = 'requester' AND requester_id = ?) OR (initiated_by = 'connector' AND connector_id = ?))) < ?
     AND (EXISTS (SELECT 1 FROM network_contacts WHERE id = ? AND member_id = ?) OR
          EXISTS (SELECT 1 FROM network_wishlist WHERE id = ? AND member_id = ? AND fulfilled = 0))
     ON CONFLICT DO NOTHING`
  ).bind(input.requestId, today, today, requesterId, connectorId, initiatedBy, contactId, wishlistId, targetLabel, blurb, requesterId, connectorId, requesterId, connectorId, memberId, memberId, MAX_OPEN_REQUESTS, contactId, connectorId, wishlistId, requesterId).run();

  const saved = await db.prepare(`SELECT * FROM intro_requests WHERE requester_id = ? AND connector_id = ?
    AND (request_id = ? OR (status = 'pending' AND (contact_id = ? OR wishlist_id = ?))) ORDER BY request_id = ? DESC LIMIT 1`)
    .bind(requesterId, connectorId, input.requestId, contactId, wishlistId, input.requestId).first();
  if (!saved) return { status: 403, message: 'This intro request could not be sent.' };
  return { status: 200, request: readRequestRow(saved) };
}

// { status: 'accepted' | 'declined' | 'withdrawn', responseNote?, revision }
export async function updateIntroRequest(db, memberId, id, input, members = null) {
  const reqId = Number(id);
  if (!wholeNumber(reqId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;
  const nextStatus = input.status;
  if (!['accepted', 'declined', 'withdrawn'].includes(nextStatus)) {
    return { status: 400, message: 'Choose accept, decline or withdraw.' };
  }
  const responseNote = multiLine(input.responseNote || '');
  if (responseNote.length > 600) return { status: 400, message: 'Keep your reply to 600 characters or fewer.' };

  const row = await db.prepare('SELECT * FROM intro_requests WHERE id = ?').bind(reqId).first();
  if (!row || (members && (!members.has(row.requester_id) || !members.has(row.connector_id)))) return missing;

  const isSender = (row.initiated_by === 'requester' && row.requester_id === memberId)
    || (row.initiated_by === 'connector' && row.connector_id === memberId);
  const isRecipient = (row.initiated_by === 'requester' && row.connector_id === memberId)
    || (row.initiated_by === 'connector' && row.requester_id === memberId);

  if (!isSender && !isRecipient) return missing;
  if (row.status !== 'pending') return { status: 409, message: 'This intro request has already been answered.' };
  if (nextStatus === 'withdrawn' && !isSender) return { status: 403, message: 'Only the person who sent this can withdraw it.' };
  if (nextStatus !== 'withdrawn' && !isRecipient) return { status: 403, message: 'Only the person asked can accept or decline it.' };

  const saved = await db.prepare(
    `UPDATE intro_requests SET status = ?, response_note = ?, updated_day = ?, revision = revision + 1
     WHERE id = ? AND status = 'pending' AND revision = ? AND ${NOT_OMITTED}
     AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id IN (requester_id, connector_id))
     AND (? = 'withdrawn' OR NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id IN (requester_id, connector_id) AND visibility IS NOT 'sqs'))`
  ).bind(nextStatus, nextStatus === 'withdrawn' ? '' : responseNote, pacificDate.format(new Date()), reqId, input.revision, memberId, nextStatus).run();
  if (!changed(saved)) return conflict;
  const updated = await db.prepare('SELECT * FROM intro_requests WHERE id = ?').bind(reqId).first();
  return { status: 200, request: readRequestRow(updated) };
}
