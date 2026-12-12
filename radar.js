import { readBatch } from './d1-reads.js';
// Live "Now" status and City / Travel Radar:
// - Opt-in 1-line "what I'm building" / "what I'm looking for" status
// - Opt-in current city and "open to meet" toggle (separate from intro location)
// - Upcoming trips with automatic cohort overlap matching
// Every write takes the member id from the verified session, never from the browser.

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const NOT_OMITTED = 'NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)';
const conflict = { status: 409, message: 'This changed in another tab. Reload before saving again.' };
const missing = { status: 404, message: 'That trip is unavailable.' };
const changed = (result) => Number(result.meta && result.meta.changes) === 1;
const wholeNumber = (value, least) => Number.isSafeInteger(value) && value >= least;

export const MAX_NOW_TEXT = 160;
export const MAX_CITY = 80;
export const MAX_TRIP_NOTE = 200;
export const MAX_TRIPS = 8;
export const MAX_TRIP_SPAN_DAYS = 180;
export const MAX_RADAR_SEARCH = 80;

const SHOWN_STATUS = `(s.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = s.member_id AND g.visibility IS NOT 'sqs'))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = s.member_id)`;
const SHOWN_TRIP = `(t.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = t.member_id AND g.visibility IS NOT 'sqs'))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = t.member_id)`;

const CITY_ALIASES = new Map([
  ['sf', 'san francisco'],
  ['san fran', 'san francisco'],
  ['nyc', 'new york'],
  ['new york city', 'new york'],
  ['manhattan', 'new york'],
  ['brooklyn', 'new york'],
  ['la', 'los angeles'],
  ['dc', 'washington dc'],
  ['washington d c', 'washington dc'],
  ['philly', 'philadelphia'],
  ['atl', 'atlanta'],
  ['chi', 'chicago'],
  ['ldn', 'london'],
  ['sg', 'singapore'],
  ['hk', 'hong kong'],
  ['to', 'toronto'],
  ['van', 'vancouver'],
  ['sea', 'seattle'],
  ['bos', 'boston'],
  ['atx', 'austin'],
]);

const fold = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
const oneLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

const REGION_ALIASES = new Map([
  ['california', 'ca'], ['new york', 'ny'], ['texas', 'tx'], ['oregon', 'or'], ['maine', 'me'],
  ['massachusetts', 'ma'], ['washington', 'wa'], ['illinois', 'il'], ['pennsylvania', 'pa'],
  ['georgia', 'ga'], ['florida', 'fl'], ['colorado', 'co'], ['virginia', 'va'], ['maryland', 'md'],
  ['ontario', 'on'], ['quebec', 'qc'], ['british columbia', 'bc'], ['alberta', 'ab'],
]);
const TRAILING_COUNTRIES = new Set(['us', 'usa', 'u s', 'u s a', 'united states', 'united states of america', 'canada']);
const DEFAULT_REGIONS = { 'san francisco': 'ca', 'new york': 'ny', 'los angeles': 'ca', toronto: 'on' };

// Preserve explicit regions while grouping aliases for the same place.
export function normalizeCityKey(city) {
  const clean = oneLine(city);
  if (!clean) return '';
  const parts = clean.split(',').map(part => part.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()).filter(Boolean);
  if (!parts.length) return '';
  while (parts.length > 2 && TRAILING_COUNTRIES.has(parts.at(-1))) parts.pop();
  if (parts.length === 2 && TRAILING_COUNTRIES.has(parts[1]) && DEFAULT_REGIONS[CITY_ALIASES.get(parts[0]) || parts[0]]) parts.pop();
  const joined = parts.join(', ');
  if (joined === 'washington, d c' || joined === 'washington, dc') return 'washington dc';
  parts[0] = CITY_ALIASES.get(parts[0]) || parts[0];
  if (parts.length >= 2 && REGION_ALIASES.has(parts[1])) parts[1] = REGION_ALIASES.get(parts[1]);
  const region = DEFAULT_REGIONS[parts[0]];
  if (parts.length === 1 && typeof region === 'string') parts.push(region);
  return parts.join(', ');
}

// Current Pacific calendar date as YYYY-MM-DD so trip active/upcoming cutoffs match SQS day labels.
export function pacificIsoDay(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function validIsoDay(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_DAY.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function dayNumber(isoDay) {
  const [, y, m, d] = ISO_DAY.exec(isoDay);
  return Math.floor(Date.UTC(Number(y), Number(m) - 1, Number(d)) / (24 * 60 * 60 * 1000));
}

export function daysOverlap(aStart, aEnd, bStart, bEnd) {
  const start = aStart > bStart ? aStart : bStart;
  const end = aEnd < bEnd ? aEnd : bEnd;
  if (start > end) return null;
  return { start, end, days: dayNumber(end) - dayNumber(start) + 1 };
}

function readStatusRow(row, own) {
  if (!row) return null;
  return {
    building: row.building || '',
    lookingFor: row.looking_for || '',
    city: row.city || '',
    cityKey: normalizeCityKey(row.city) || '',
    openToMeet: Boolean(Number(row.open_to_meet)),
    updated: Number(row.updated),
    ...(own ? { revision: Number(row.revision) } : {}),
  };
}

function readTripRow(row, own) {
  return {
    id: Number(row.id),
    city: row.city,
    cityKey: normalizeCityKey(row.city),
    startDay: row.start_day,
    endDay: row.end_day,
    note: row.note || '',
    ...(own ? { revision: Number(row.revision) } : {}),
  };
}

// Live status summaries for a page of directory cards (respecting "Only you" and omissions).
export async function statusesFor(db, memberIds, ownId) {
  const found = new Map();
  if (!db || !memberIds.length) return found;
  const marks = memberIds.map(() => '?').join(',');
  const { results } = await db.prepare(
    `SELECT s.member_id, s.building, s.looking_for, s.city, s.city_key, s.open_to_meet, s.updated
     FROM member_status s
     WHERE s.member_id IN (${marks}) AND ${SHOWN_STATUS}`
  ).bind(...memberIds, ownId || '').all();
  for (const row of results || []) {
    const status = readStatusRow(row, false);
    if (status.building || status.lookingFor || status.city || status.openToMeet) {
      found.set(row.member_id, status);
    }
  }
  return found;
}

// Single member's live status and upcoming/active trips for their profile page.
export async function statusAndTripsFor(db, memberId, own, now = Date.now()) {
  const today = pacificIsoDay(now);
  const [{ results: [statusRow] }, { results: tripRows }] = await readBatch(db, [
    db.prepare('SELECT building, looking_for, city, city_key, open_to_meet, updated, revision FROM member_status WHERE member_id = ?')
      .bind(memberId),
    db.prepare('SELECT id, city, city_key, start_day, end_day, note, revision FROM member_trips WHERE member_id = ? AND end_day >= ? ORDER BY start_day ASC, id ASC')
      .bind(memberId, today),
  ]);
  return {
    status: readStatusRow(statusRow, own),
    trips: (tripRows || []).map((row) => readTripRow(row, own)),
  };
}

// Save or clear the signed-in member's live "Now" status + opt-in current city.
export async function saveStatus(db, memberId, input, now = Date.now()) {
  const revision = Number(input.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) return conflict;

  if (input.cityOnly === true) {
    const city = oneLine(input.city);
    if (!city || city.length > MAX_CITY) {
      return { status: 400, message: `Keep the city name to ${MAX_CITY} characters.` };
    }
    const cityKey = normalizeCityKey(city);
    if (!cityKey) return { status: 400, message: 'Enter a valid city name.' };
    const saved = revision === 0
      ? await db.prepare(
        `INSERT INTO member_status (member_id, building, looking_for, city, city_key, open_to_meet, updated, revision)
         SELECT ?, '', '', ?, ?, 0, ?, 1 WHERE ${NOT_OMITTED}
         ON CONFLICT(member_id) DO NOTHING`
      ).bind(memberId, city, cityKey, now, memberId).run()
      : await db.prepare(
        `UPDATE member_status SET city = ?, city_key = ?, updated = ?, revision = revision + 1
         WHERE member_id = ? AND revision = ? AND ${NOT_OMITTED}`
      ).bind(city, cityKey, now, memberId, revision, memberId).run();
    if (!changed(saved)) return conflict;
    const row = await db.prepare(
      'SELECT building, looking_for, city, city_key, open_to_meet, updated, revision FROM member_status WHERE member_id = ?'
    ).bind(memberId).first();
    return { status: 200, memberStatus: readStatusRow(row, true) };
  }

  const building = oneLine(input.building);
  if (building.length > MAX_NOW_TEXT) {
    return { status: 400, message: `Keep what you are building to ${MAX_NOW_TEXT} characters.` };
  }
  const lookingFor = oneLine(input.lookingFor);
  if (lookingFor.length > MAX_NOW_TEXT) {
    return { status: 400, message: `Keep what you are looking for to ${MAX_NOW_TEXT} characters.` };
  }
  const city = oneLine(input.city);
  if (city.length > MAX_CITY) {
    return { status: 400, message: `Keep the city name to ${MAX_CITY} characters.` };
  }
  const cityKey = normalizeCityKey(city);
  if (city && !cityKey) {
    return { status: 400, message: 'Enter a valid city name.' };
  }
  const openToMeet = Boolean(input.openToMeet);

  const empty = !building && !lookingFor && !city && !openToMeet;
  if (empty) {
    if (revision === 0) return { status: 200, memberStatus: null };
    const removed = await db.prepare('DELETE FROM member_status WHERE member_id = ? AND revision = ?')
      .bind(memberId, revision).run();
    if (!changed(removed)) return conflict;
    return { status: 200, memberStatus: null };
  }

  let saved;
  if (revision === 0) {
    saved = await db.prepare(
      `INSERT INTO member_status (member_id, building, looking_for, city, city_key, open_to_meet, updated, revision)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1 WHERE ${NOT_OMITTED}
       ON CONFLICT(member_id) DO NOTHING`
    ).bind(memberId, building, lookingFor, city, cityKey, openToMeet ? 1 : 0, now, memberId).run();
  } else {
    saved = await db.prepare(
      `UPDATE member_status SET building = ?, looking_for = ?, city = ?, city_key = ?, open_to_meet = ?, updated = ?, revision = revision + 1
       WHERE member_id = ? AND revision = ? AND ${NOT_OMITTED}`
    ).bind(building, lookingFor, city, cityKey, openToMeet ? 1 : 0, now, memberId, revision, memberId).run();
  }
  if (!changed(saved)) return conflict;

  const row = await db.prepare(
    'SELECT building, looking_for, city, city_key, open_to_meet, updated, revision FROM member_status WHERE member_id = ?'
  ).bind(memberId).first();
  return { status: 200, memberStatus: readStatusRow(row, true) };
}

function cleanTrip(input, today, isNew) {
  const city = oneLine(input.city);
  if (!city || city.length > MAX_CITY) {
    return { problem: `Enter a city of up to ${MAX_CITY} characters.` };
  }
  const cityKey = normalizeCityKey(city);
  if (!cityKey) return { problem: 'Enter a valid city name.' };
  const startDay = typeof input.startDay === 'string' ? input.startDay.trim() : '';
  const endDay = typeof input.endDay === 'string' ? input.endDay.trim() : '';
  if (!validIsoDay(startDay) || !validIsoDay(endDay)) {
    return { problem: 'Choose valid start and end dates.' };
  }
  if (endDay < startDay) {
    return { problem: 'End date must be on or after the start date.' };
  }
  if (isNew && endDay < today) {
    return { problem: 'End date must be today or later.' };
  }
  if (dayNumber(endDay) - dayNumber(startDay) > MAX_TRIP_SPAN_DAYS) {
    return { problem: `Trips can span at most ${MAX_TRIP_SPAN_DAYS} days.` };
  }
  const note = oneLine(input.note);
  if (note.length > MAX_TRIP_NOTE) {
    return { problem: `Keep the trip note to ${MAX_TRIP_NOTE} characters.` };
  }
  return { city, cityKey, startDay, endDay, note };
}

export async function createTrip(db, memberId, input, now = Date.now()) {
  const today = pacificIsoDay(now);
  const trip = cleanTrip(input, today, true);
  if (trip.problem) return { status: 400, message: trip.problem };
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) {
    return { status: 400, message: 'Reload and try again.' };
  }

  const existing = await db.prepare(
    'SELECT id, city, city_key, start_day, end_day, note, revision FROM member_trips WHERE member_id = ? AND request_id = ?'
  ).bind(memberId, input.requestId).first();
  if (existing) return { status: 200, trip: readTripRow(existing, true) };

  const activeRow = await db.prepare(
    'SELECT COUNT(*) AS n FROM member_trips WHERE member_id = ? AND end_day >= ?'
  ).bind(memberId, today).first();
  if (Number(activeRow?.n || 0) >= MAX_TRIPS) {
    return { status: 400, message: `You can list up to ${MAX_TRIPS} upcoming trips at once. Delete one first.` };
  }

  await db.prepare(
    `INSERT INTO member_trips (member_id, request_id, city, city_key, start_day, end_day, note)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_OMITTED}
     AND (SELECT COUNT(*) FROM member_trips WHERE member_id = ? AND end_day >= ?) < ?
     ON CONFLICT(member_id, request_id) DO NOTHING`
  ).bind(memberId, input.requestId, trip.city, trip.cityKey, trip.startDay, trip.endDay, trip.note, memberId, memberId, today, MAX_TRIPS).run();

  const saved = await db.prepare(
    'SELECT id, city, city_key, start_day, end_day, note, revision FROM member_trips WHERE member_id = ? AND request_id = ?'
  ).bind(memberId, input.requestId).first();
  if (!saved) return { status: 403, message: 'You cannot add trips right now.' };
  return { status: 200, trip: readTripRow(saved, true) };
}

export async function changeTrip(db, memberId, id, input, deleting, now = Date.now()) {
  const tripId = Number(id);
  if (!wholeNumber(tripId, 1)) return missing;
  if (!wholeNumber(input.revision, 1)) return conflict;

  if (deleting) {
    const removed = await db.prepare('DELETE FROM member_trips WHERE id = ? AND member_id = ? AND revision = ?')
      .bind(tripId, memberId, input.revision).run();
    if (!changed(removed)) return conflict;
    return { status: 200, ok: true };
  }

  const current = await db.prepare('SELECT * FROM member_trips WHERE id = ? AND member_id = ?')
    .bind(tripId, memberId).first();
  if (!current) return missing;

  const today = pacificIsoDay(now);
  const trip = cleanTrip({
    city: input.city !== undefined ? input.city : current.city,
    startDay: input.startDay !== undefined ? input.startDay : current.start_day,
    endDay: input.endDay !== undefined ? input.endDay : current.end_day,
    note: input.note !== undefined ? input.note : current.note,
  }, today, false);
  if (trip.problem) return { status: 400, message: trip.problem };

  const saved = await db.prepare(
    `UPDATE member_trips SET city = ?, city_key = ?, start_day = ?, end_day = ?, note = ?, revision = revision + 1
     WHERE id = ? AND member_id = ? AND revision = ? AND ${NOT_OMITTED} AND (? < ? OR (SELECT COUNT(*) FROM member_trips AS other WHERE other.member_id = member_trips.member_id AND other.end_day >= ? AND other.id <> ?) < ?)`
  ).bind(trip.city, trip.cityKey, trip.startDay, trip.endDay, trip.note, tripId, memberId, input.revision, memberId, trip.endDay, today, today, tripId, MAX_TRIPS).run();
  if (!changed(saved)) return conflict;

  const updated = await db.prepare(
    'SELECT id, city, city_key, start_day, end_day, note, revision FROM member_trips WHERE id = ? AND member_id = ?'
  ).bind(tripId, memberId).first();
  return { status: 200, trip: readTripRow(updated, true) };
}

function pickCityLabel(labels) {
  const freq = new Map();
  for (const label of labels) {
    freq.set(label, (freq.get(label) || 0) + 1);
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))[0][0];
}

// Complete Radar payload: Live Now feed, City clusters, upcoming Trips, and viewer Overlaps.
export async function radarFeed(db, ownId, members, byline, { city = '', q = '', openToMeet = false, now = Date.now(), prepareBylines } = {}) {
  const today = pacificIsoDay(now);
  const who = ownId || '';

  const [{ results: statusRows }, { results: tripRows }, { results: pastTrips } = { results: [] }] = await readBatch(db, [
    db.prepare(`SELECT s.member_id, s.building, s.looking_for, s.city, s.city_key, s.open_to_meet, s.updated, s.revision
      FROM member_status s WHERE ${SHOWN_STATUS} ORDER BY s.updated DESC, s.member_id ASC`).bind(who),
    db.prepare(`SELECT t.id, t.member_id, t.city, t.city_key, t.start_day, t.end_day, t.note, t.revision
      FROM member_trips t WHERE t.end_day >= ? AND ${SHOWN_TRIP} ORDER BY t.start_day ASC, t.id ASC`).bind(today, who),
    ...(ownId ? [db.prepare('SELECT * FROM member_trips WHERE member_id = ? AND end_day < ? ORDER BY end_day DESC').bind(ownId, today)] : []),
  ]);

  const statuses = (statusRows || [])
    .filter((row) => members.has(row.member_id))
    .map((row) => ({ memberId: row.member_id, ...readStatusRow(row, row.member_id === ownId) }));

  const trips = (tripRows || [])
    .filter((row) => members.has(row.member_id))
    .map((row) => ({ memberId: row.member_id, ...readTripRow(row, row.member_id === ownId) }));

  const myStatusRow = ownId ? statuses.find((s) => s.memberId === ownId) || null : null;
  const myTripRows = ownId ? trips.filter((t) => t.memberId === ownId) : [];

  // Build canonical city clusters from ALL visible statuses + upcoming trips (before search/filter,
  // so city pills always show true cohort counts).
  const cityBuckets = new Map();
  const bucketFor = (cityKey) => {
    let bucket = cityBuckets.get(cityKey);
    if (!bucket) {
      bucket = { cityKey, labels: [], residents: [], travelers: [], memberIds: new Set() };
      cityBuckets.set(cityKey, bucket);
    }
    return bucket;
  };

  for (const s of statuses) {
    if (!s.cityKey) continue;
    const bucket = bucketFor(s.cityKey);
    bucket.labels.push(s.city);
    bucket.residents.push(s);
    bucket.memberIds.add(s.memberId);
  }
  for (const t of trips) {
    if (!t.cityKey) continue;
    const bucket = bucketFor(t.cityKey);
    bucket.labels.push(t.city);
    bucket.travelers.push(t);
    bucket.memberIds.add(t.memberId);
  }

  if (prepareBylines) await prepareBylines([...statuses, ...trips].map(row => row.memberId));
  const decorateMember = (memberId, extra = {}) => ({
    ...byline(memberId),
    ...(memberId === ownId ? { you: true } : {}),
    ...extra,
  });

  // Compute overlaps for the signed-in viewer:
  // 1) Other members in or visiting the viewer's current city
  // 2) Residents & overlapping travelers in each of the viewer's upcoming trip cities
  const overlaps = [];
  if (ownId) {
    if (myStatusRow?.cityKey) {
      const bucket = cityBuckets.get(myStatusRow.cityKey);
      if (bucket) {
        const localPeers = bucket.residents.filter((r) => r.memberId !== ownId);
        const visitingPeers = bucket.travelers.filter((t) => t.memberId !== ownId);
        if (localPeers.length || visitingPeers.length) {
          overlaps.push({
            kind: 'home',
            cityKey: myStatusRow.cityKey,
            city: pickCityLabel(bucket.labels),
            residentCount: localPeers.length,
            visitorCount: visitingPeers.length,
            residents: localPeers.map((r) => decorateMember(r.memberId, {
              openToMeet: r.openToMeet,
              building: r.building,
              lookingFor: r.lookingFor,
            })),
            visitors: visitingPeers.map((t) => decorateMember(t.memberId, {
              id: t.id,
              startDay: t.startDay,
              endDay: t.endDay,
              note: t.note,
            })),
          });
        }
      }
    }
    for (const myTrip of myTripRows) {
      const bucket = cityBuckets.get(myTrip.cityKey);
      if (!bucket) continue;
      const residents = bucket.residents.filter((r) => r.memberId !== ownId);
      const overlappingTravelers = [];
      for (const other of bucket.travelers) {
        if (other.memberId === ownId) continue;
        const window = daysOverlap(myTrip.startDay, myTrip.endDay, other.startDay, other.endDay);
        if (window) {
          overlappingTravelers.push(decorateMember(other.memberId, {
            id: other.id,
            startDay: other.startDay,
            endDay: other.endDay,
            note: other.note,
            overlapStart: window.start,
            overlapEnd: window.end,
            overlapDays: window.days,
          }));
        }
      }
      if (residents.length || overlappingTravelers.length) {
        overlaps.push({
          kind: 'trip',
          tripId: myTrip.id,
          cityKey: myTrip.cityKey,
          city: pickCityLabel(bucket.labels),
          startDay: myTrip.startDay,
          endDay: myTrip.endDay,
          residentCount: residents.length,
          travelerCount: overlappingTravelers.length,
          residents: residents.map((r) => decorateMember(r.memberId, {
            openToMeet: r.openToMeet,
            building: r.building,
            lookingFor: r.lookingFor,
          })),
          travelers: overlappingTravelers,
        });
      }
    }
  }

  // Filters for the browsing views
  const wantCity = normalizeCityKey(city);
  const words = fold(String(q || '').slice(0, MAX_RADAR_SEARCH)).split(' ').filter(Boolean);
  const matchesQuery = (memberId, texts) => {
    if (!words.length) return true;
    const whoInfo = byline(memberId);
    const hay = fold([...texts, whoInfo.author, whoInfo.authorDiscord, ...(whoInfo.subjects || [])].join(' '));
    return words.every((w) => hay.includes(w));
  };

  const statusByMember = new Map(statuses.map((s) => [s.memberId, s]));
  const tripsByMember = new Map();
  for (const t of trips) {
    const list = tripsByMember.get(t.memberId) || [];
    list.push(t);
    tripsByMember.set(t.memberId, list);
  }

  const nowItems = statuses
    .filter((s) => s.building || s.lookingFor || s.openToMeet)
    .filter((s) => {
      if (openToMeet && !s.openToMeet) return false;
      if (wantCity) {
        const hasTripInCity = (tripsByMember.get(s.memberId) || []).some((t) => t.cityKey === wantCity);
        if (s.cityKey !== wantCity && !hasTripInCity) return false;
      }
      return matchesQuery(s.memberId, [s.building, s.lookingFor, s.city]);
    })
    .map(({ memberId, revision, ...item }) => ({
      ...item,
      ...byline(memberId),
      nextTrip: (tripsByMember.get(memberId) || []).map(({ memberId: _m, revision: _r, ...tr }) => tr)[0] || null,
      ...(memberId === ownId ? { you: true, revision } : {}),
    }));

  const citySummary = [...cityBuckets.values()]
    .map((bucket) => ({
      cityKey: bucket.cityKey,
      city: pickCityLabel(bucket.labels),
      residentCount: bucket.residents.length,
      travelerCount: new Set(bucket.travelers.map(t => t.memberId)).size,
      totalCount: bucket.memberIds.size,
      openToMeetCount: [...bucket.memberIds].filter(id => statusByMember.get(id)?.openToMeet).length,
    }))
    .sort((a, b) => b.totalCount - a.totalCount || b.residentCount - a.residentCount || a.city.localeCompare(b.city));

  const cities = [...cityBuckets.values()]
    .filter((bucket) => !wantCity || bucket.cityKey === wantCity)
    .map((bucket) => {
      const matchedResidents = bucket.residents
        .filter((r) => (!openToMeet || r.openToMeet) && matchesQuery(r.memberId, [r.city, r.building, r.lookingFor]));
      const matchedTravelers = bucket.travelers
        .filter((t) => {
          if (openToMeet) {
            const st = statusByMember.get(t.memberId);
            if (!st?.openToMeet) return false;
          }
          return matchesQuery(t.memberId, [t.city, t.note]);
        });
      const uniqueIds = new Set([...matchedResidents.map((r) => r.memberId), ...matchedTravelers.map((t) => t.memberId)]);
      const residents = matchedResidents.map(({ memberId, revision, ...item }) => ({
        ...item,
        ...byline(memberId),
        ...(memberId === ownId ? { you: true, revision } : {}),
      }));
      const travelers = matchedTravelers.map(({ memberId, revision, ...item }) => ({
        ...item,
        ...byline(memberId),
        ...(memberId === ownId ? { you: true, revision } : {}),
      }));
      return {
        cityKey: bucket.cityKey,
        city: pickCityLabel(bucket.labels),
        residentCount: residents.length,
        travelerCount: new Set(matchedTravelers.map(t => t.memberId)).size,
        totalCount: uniqueIds.size,
        openToMeetCount: [...uniqueIds].filter(id => statusByMember.get(id)?.openToMeet).length,
        residents,
        travelers,
      };
    })
    .filter((bucket) => bucket.residents.length > 0 || bucket.travelers.length > 0)
    .sort((a, b) => b.totalCount - a.totalCount || b.residentCount - a.residentCount || a.city.localeCompare(b.city));

  const visibleTrips = trips
    .filter((t) => {
      if (wantCity && t.cityKey !== wantCity) return false;
      if (openToMeet && !statusByMember.get(t.memberId)?.openToMeet) return false;
      return matchesQuery(t.memberId, [t.city, t.note]);
    })
    .map(({ memberId, revision, ...item }) => ({
      ...item,
      ...byline(memberId),
      active: item.startDay <= today && item.endDay >= today,
      ...(memberId === ownId ? { you: true, revision } : {}),
    }));

  const myStatus = myStatusRow ? (({ memberId: _m, ...rest }) => rest)(myStatusRow) : null;
  const myTrips = myTripRows.map(({ memberId: _m, ...rest }) => rest);

  return {
    today,
    nowItems,
    cities,
    citySummary,
    trips: visibleTrips,
    overlaps,
    myStatus,
    myTrips,
    myPastTrips: pastTrips.map(row => readTripRow(row, true)),
    totals: {
      nowCount: statuses.filter((s) => s.building || s.lookingFor).length,
      cityCount: cityBuckets.size,
      tripCount: trips.length,
      overlapCount: overlaps.length,
    },
  };
}
