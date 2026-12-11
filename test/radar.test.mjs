import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { profileKey } from '../profile-identity.js';
import {
  MAX_CITY,
  MAX_NOW_TEXT,
  MAX_TRIP_NOTE,
  MAX_TRIPS,
  createTrip,
  daysOverlap,
  normalizeCityKey,
  pacificIsoDay,
  radarFeed,
  saveStatus,
  statusAndTripsFor,
  validIsoDay,
} from '../radar.js';

const origin = 'https://catalog.test';

function addDays(isoDay, delta) {
  const [y, m, d] = isoDay.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

// Four members with catalog entries (42, 44, 46, 48) and one signed-in member without (99).
// Intro locations are intentionally populated to verify they are never auto-copied to Radar.
async function fixture(t, { withDb = true, demo = false } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = withDb ? d1Adapter(sqlite) : null;
  const doc = {
    ...(demo ? { demo: true } : {}),
    optOut: [],
    students: [
      {
        id: '42',
        name: 'Alice',
        discord: 'alice',
        location: 'Boston, MA',
        intro: 'Building autonomous drones from Boston, MA.',
        subjects: ['Robotics', 'Hardware'],
        posted: '2026-11-01',
      },
      {
        id: '44',
        name: 'Bob',
        discord: 'bob',
        location: 'Seattle, WA',
        intro: 'Working on compilers in Seattle.',
        subjects: ['AI', 'Web'],
        posted: '2026-11-02',
      },
      {
        id: '46',
        name: 'Cara',
        discord: 'cara',
        location: 'London',
        intro: 'Product designer and musician in London.',
        subjects: ['Design', 'Music'],
        posted: '2026-11-03',
      },
      {
        id: '48',
        name: 'Dan',
        discord: 'dan',
        intro: 'Biotech tinkerer.',
        subjects: ['Biology'],
        posted: '2026-11-04',
      },
    ],
  };

  const env = {
    DISCORD_CLIENT_ID: 'client',
    DISCORD_CLIENT_SECRET: 'secret',
    DISCORD_GUILD_ID: 'guild',
    SESSION_SECRET: 's'.repeat(40),
    DB: db,
    DIRECTORY: { get: async () => JSON.stringify(doc) },
    ASSETS: {
      fetch: async (input) => {
        const pathname = new URL(input).pathname;
        const fileUrl = new URL('../public' + pathname, import.meta.url);
        if (existsSync(fileUrl)) return new Response(readFileSync(fileUrl));
        if (pathname === '/radar.html') {
          return new Response('<!doctype html><div id="radar"></div><script src="/radar.js"></script>');
        }
        if (pathname === '/radar.js') {
          return new Response('// radar client stub');
        }
        return new Response('Not found', { status: 404 });
      },
    },
  };

  const names = { '42': 'alice', '44': 'bob', '46': 'cara', '48': 'dan', '99': 'outsider' };
  function cookie(memberId) {
    const payload = Buffer.from(JSON.stringify({
      id: memberId,
      name: names[memberId] || 'member',
      sid: randomBytes(24).toString('base64url'),
      guild: 'guild',
      role: '',
      exp: Date.now() + 3600000,
    })).toString('base64url');
    return payload + '.' + createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  }

  const sessions = new Map(Object.keys(names).map((id) => [id, cookie(id)]));

  async function raw(path, { member = '42', method = 'GET', body, query, headers = {} } = {}) {
    return worker.fetch(new Request(origin + path, {
      method,
      headers: {
        'X-Catalog-Page': '1',
        'Sec-Fetch-Site': 'same-origin',
        ...(member ? { Cookie: 'sqs_session=' + sessions.get(member) } : {}),
        ...(query ? { 'X-Catalog-Query': new URLSearchParams(query).toString() } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { waitUntil() {} });
  }

  async function request(path, options) {
    const response = await raw(path, options);
    const isJson = (response.headers.get('Content-Type') || '').includes('application/json');
    return {
      status: response.status,
      headers: response.headers,
      body: isJson ? await response.json() : await response.text(),
    };
  }

  const today = pacificIsoDay();
  return {
    sqlite,
    db,
    doc,
    env,
    today,
    raw,
    request,
    radar: (viewer = '42', query) => request('/api/radar', { member: viewer, query }),
    directory: (viewer = '42', query) => request('/api/directory', { member: viewer, query }),
    profile: async (member = '42', viewer = '42') => request('/api/profile', { member: viewer, query: { key: await profileKey(member) } }),
    page: (body = {}, member = '42') => request('/api/me/page', {
      member,
      method: 'POST',
      body: { readme: '# Hello', visibility: 'sqs', revision: 0, ...body },
    }),
    status: (body = {}, member = '42') => request('/api/me/status', {
      member,
      method: 'POST',
      body: { building: '', lookingFor: '', city: '', openToMeet: false, revision: 0, ...body },
    }),
    addTrip: (body = {}, member = '42') => request('/api/me/trips', {
      member,
      method: 'POST',
      body: {
        city: 'San Francisco, CA',
        startDay: addDays(today, 5),
        endDay: addDays(today, 10),
        note: '',
        requestId: randomUUID(),
        ...body,
      },
    }),
    editTrip: (id, body = {}, member = '42') => request('/api/me/trips/' + id, {
      member,
      method: 'PATCH',
      body,
    }),
    deleteTrip: (id, revision, member = '42') => request('/api/me/trips/' + id, {
      member,
      method: 'DELETE',
      body: { revision },
    }),
  };
}

// ---------- 1. City normalization & date helpers ----------

test('city normalization folds aliases, states, accents, and punctuation into canonical keys', () => {
  assert.equal(normalizeCityKey('SF'), 'san francisco, ca');
  assert.equal(normalizeCityKey('San Francisco, CA'), 'san francisco, ca');
  assert.equal(normalizeCityKey('  san fran  '), 'san francisco, ca');

  assert.equal(normalizeCityKey('NYC'), 'new york, ny');
  assert.equal(normalizeCityKey('New York, NY'), 'new york, ny');
  assert.equal(normalizeCityKey('New York City'), 'new york, ny');
  assert.equal(normalizeCityKey('Manhattan, NY'), 'new york, ny');
  assert.equal(normalizeCityKey('Brooklyn'), 'new york, ny');

  assert.equal(normalizeCityKey('DC'), 'washington dc');
  assert.equal(normalizeCityKey('Washington, D.C.'), 'washington dc');
  assert.equal(normalizeCityKey('LDN'), 'london');
  assert.equal(normalizeCityKey('LA, CA'), 'los angeles, ca');
  assert.equal(normalizeCityKey('ATX'), 'austin');

  // Accents and punctuation folding
  assert.equal(normalizeCityKey('Montréal, QC'), 'montreal, qc');
  assert.equal(normalizeCityKey('São Paulo, Brazil'), 'sao paulo, brazil');
  assert.equal(normalizeCityKey('  San-José,  CA '), 'san jose, ca');
  assert.equal(normalizeCityKey('Zürich'), 'zurich');
  assert.equal(normalizeCityKey('!!!'), '');
  assert.equal(normalizeCityKey('   '), '');
  assert.equal(normalizeCityKey(null), '');
  assert.equal(normalizeCityKey(42), '');
});

test('validIsoDay validates real calendar dates and rejects impossible ones', () => {
  assert.equal(validIsoDay('2026-06-15'), true);
  assert.equal(validIsoDay('2028-02-29'), true); // leap year
  assert.equal(validIsoDay('2020-01-01'), true);
  assert.equal(validIsoDay('2100-12-31'), true);

  for (const bad of [
    '2026-02-30',
    '2026-02-29', // non-leap year
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-06-00',
    '2019-12-31',
    '2101-01-01',
    '2026-6-5',
    '06/15/2026',
    '',
    null,
    20260615,
  ]) {
    assert.equal(validIsoDay(bad), false, `expected invalid: ${JSON.stringify(bad)}`);
  }
});

test('daysOverlap computes exact inclusive overlap windows and null when disjoint', () => {
  assert.deepEqual(
    daysOverlap('2026-06-01', '2026-06-10', '2026-06-05', '2026-06-15'),
    { start: '2026-06-05', end: '2026-06-10', days: 6 },
  );
  // Single-day touching boundary
  assert.deepEqual(
    daysOverlap('2026-06-01', '2026-06-05', '2026-06-05', '2026-06-09'),
    { start: '2026-06-05', end: '2026-06-05', days: 1 },
  );
  // Contained window
  assert.deepEqual(
    daysOverlap('2026-06-01', '2026-06-20', '2026-06-08', '2026-06-10'),
    { start: '2026-06-08', end: '2026-06-10', days: 3 },
  );
  // Disjoint windows
  assert.equal(daysOverlap('2026-06-01', '2026-06-04', '2026-06-05', '2026-06-10'), null);
  assert.equal(daysOverlap('2026-07-01', '2026-07-05', '2026-06-01', '2026-06-30'), null);
});

// ---------- 2. Access control ----------

test('radar page, script, and API routes enforce sign-in, page headers, JSON, and catalog membership', async (t) => {
  const f = await fixture(t);

  // Signed-out page gets login, signed-in gets radar HTML with CSP nonce and no-store
  const signedOutPage = await f.request('/radar', { member: null });
  assert.equal(signedOutPage.status, 200);
  assert.match(signedOutPage.body, /Sign in with Discord/);

  const signedInPage = await f.raw('/radar');
  assert.equal(signedInPage.status, 200);
  const csp = signedInPage.headers.get('Content-Security-Policy') || '';
  assert.match(csp, /script-src[^;]*'nonce-[^']+'/);
  assert.equal(signedInPage.headers.get('Cache-Control'), 'no-store');
  assert.equal(signedInPage.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate');

  // Script requires session
  assert.equal((await f.request('/radar.js', { member: null })).status, 401);
  const scriptRes = await f.raw('/radar.js');
  assert.equal(scriptRes.status, 200);
  assert.match(scriptRes.headers.get('Content-Type') || '', /text\/javascript/);

  // API endpoints require session and same-origin page headers
  assert.equal((await f.request('/api/radar', { member: null })).status, 401);
  assert.equal((await f.request('/api/radar', { headers: { 'X-Catalog-Page': '' } })).status, 403);
  assert.equal((await f.request('/api/radar', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.request('/api/radar', { headers: { Origin: 'https://evil.example' } })).status, 403);

  assert.equal((await f.request('/api/me/status', { method: 'POST', body: {}, headers: { 'X-Catalog-Page': '' } })).status, 403);
  assert.equal((await f.request('/api/me/trips', { method: 'POST', body: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.request('/api/me/status', { method: 'GET' })).status, 405);
  assert.equal((await f.request('/api/me/trips', { method: 'GET' })).status, 405);

  // Non-JSON rejected with 415
  assert.equal((await f.request('/api/me/status', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: { building: 'hi', revision: 0 },
  })).status, 415);
  assert.equal((await f.request('/api/me/trips', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: { city: 'SF' },
  })).status, 415);

  // Signed-in member without catalog entry (99) can read with mine: null, blocked on writes
  const noEntryFeed = await f.radar('99');
  assert.equal(noEntryFeed.status, 200);
  assert.equal(noEntryFeed.body.mine, null);
  assert.equal((await f.status({ building: 'No entry' }, '99')).status, 403);
  assert.equal((await f.addTrip({}, '99')).status, 403);
  assert.equal((await f.editTrip(1, { city: 'NYC', revision: 1 }, '99')).status, 403);
  assert.equal((await f.deleteTrip(1, 1, '99')).status, 403);
});

test('demo mode and missing DB degrade reads and refuse writes', async (t) => {
  const demo = await fixture(t, { demo: true });
  const demoFeed = await demo.radar('42');
  assert.equal(demoFeed.status, 200);
  assert.equal(demoFeed.body.mine, null);
  assert.equal((await demo.status({ building: 'Demo edit' }, '42')).status, 403);
  assert.equal((await demo.addTrip({}, '42')).status, 403);

  const noDb = await fixture(t, { withDb: false });
  const emptyFeed = await noDb.radar('42');
  assert.equal(emptyFeed.status, 200);
  assert.deepEqual(emptyFeed.body, {
    today: '',
    nowItems: [],
    cities: [],
    citySummary: [],
    trips: [],
    overlaps: [],
    myStatus: null,
    myTrips: [], myPastTrips: [],
    totals: { nowCount: 0, cityCount: 0, tripCount: 0, overlapCount: 0 },
    onlyYou: false,
    mine: null,
  });

  assert.equal((await noDb.status({ building: 'No DB' })).status, 503);
  assert.equal((await noDb.addTrip()).status, 503);
  assert.equal((await noDb.editTrip(1, { city: 'NYC', revision: 1 })).status, 503);
  assert.equal((await noDb.deleteTrip(1, 1)).status, 503);

  // In demo mode without D1, profile and directory also degrade cleanly
  const noDbDemo = await fixture(t, { withDb: false, demo: true });
  const noDbProfile = await noDbDemo.profile('42', '42');
  assert.equal(noDbProfile.status, 200);
  assert.equal(noDbProfile.body.status, null);
  assert.deepEqual(noDbProfile.body.trips, []);
  assert.equal((await noDbDemo.directory('42')).status, 200);
});

// ---------- 3. Live "Now" status lifecycle & opt-in guarantee ----------

test('intro location is suggested only to its owner and never automatically shared', async (t) => {
  const f = await fixture(t);
  const feed = await f.radar('42');
  assert.equal(feed.status, 200);
  assert.equal(feed.body.myStatus, null);
  assert.deepEqual(feed.body.nowItems, []);
  assert.deepEqual(feed.body.cities, []);
  assert.deepEqual(feed.body.citySummary, []);
  assert.deepEqual(feed.body.overlaps, []);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_status').get().n, 0);

  const dir = await f.directory('44');
  const alice = dir.body.entries.find((p) => p.name === 'Alice');
  assert.equal(feed.body.mine.introLocation, 'Boston, MA');
  assert.equal((await f.radar('44')).body.mine.introLocation, 'Seattle, WA');
  assert.equal(alice.location, 'Boston, MA');
  assert.equal('now' in alice, false);

  const prof = await f.profile('42', '44');
  assert.equal(prof.body.status, null);
  assert.deepEqual(prof.body.trips, []);
});

test('live Now status supports create, update, revision conflict, validation, openToMeet clearing, and deletion', async (t) => {
  const f = await fixture(t);

  // Validation limits
  assert.equal((await f.status({ building: 'a'.repeat(MAX_NOW_TEXT + 1), revision: 0 })).status, 400);
  assert.equal((await f.status({ lookingFor: 'b'.repeat(MAX_NOW_TEXT + 1), revision: 0 })).status, 400);
  assert.equal((await f.status({ city: 'c'.repeat(MAX_CITY + 1), revision: 0 })).status, 400);
  assert.equal((await f.status({ city: '---', revision: 0 })).status, 400);

  // Clearing when no status exists yet (revision 0) is a clean no-op
  const noopClear = await f.status({ building: '', lookingFor: '', city: '', revision: 0 });
  assert.equal(noopClear.status, 200);
  assert.equal(noopClear.body.memberStatus, null);

  // Create (revision: 0 -> 1); whitespace collapsed to single line
  const created = await f.status({
    building: '  Autonomous\n  glider  ',
    lookingFor: 'PCB review',
    city: 'SF',
    openToMeet: true,
    revision: 0,
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.memberStatus.building, 'Autonomous glider');
  assert.equal(created.body.memberStatus.lookingFor, 'PCB review');
  assert.equal(created.body.memberStatus.city, 'SF');
  assert.equal(created.body.memberStatus.cityKey, 'san francisco, ca');
  assert.equal(created.body.memberStatus.openToMeet, true);
  assert.equal(created.body.memberStatus.revision, 1);
  assert.equal(typeof created.body.memberStatus.updated, 'number');

  // Update (revision: 1 -> 2), including max boundary length
  const updated = await f.status({
    building: 'x'.repeat(MAX_NOW_TEXT),
    lookingFor: 'Co-founder',
    city: 'San Francisco, CA',
    openToMeet: true,
    revision: 1,
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.memberStatus.revision, 2);
  assert.equal(updated.body.memberStatus.building.length, MAX_NOW_TEXT);
  assert.equal(updated.body.memberStatus.cityKey, 'san francisco, ca');

  // Stale revision conflicts return 409 without mutating stored data
  for (const stale of [0, 1, 99, -1, 'bad']) {
    assert.equal((await f.status({ building: 'Stale write', revision: stale })).status, 409);
  }
  assert.equal(f.sqlite.prepare('SELECT revision FROM member_status WHERE member_id = ?').get('42').revision, 2);

  // Another member cannot overwrite 42 even if they pass memberId in body
  assert.equal((await f.status({ building: 'Bob work', memberId: '42', member_id: '42', revision: 0 }, '44')).status, 200);
  assert.equal(f.sqlite.prepare('SELECT building FROM member_status WHERE member_id = ?').get('42').building, 'x'.repeat(MAX_NOW_TEXT));

  // Surfaces on directory (person.now) and profile (status) without leaking memberId or revision to other viewers
  const dirAsBob = await f.directory('44');
  const aliceCard = dirAsBob.body.entries.find((p) => p.name === 'Alice');
  assert.equal(aliceCard.now.building, 'x'.repeat(MAX_NOW_TEXT));
  assert.equal(aliceCard.now.lookingFor, 'Co-founder');
  assert.equal(aliceCard.now.city, 'San Francisco, CA');
  assert.equal(aliceCard.now.cityKey, 'san francisco, ca');
  assert.equal(aliceCard.now.openToMeet, true);
  assert.equal('revision' in aliceCard.now, false);
  assert.equal('memberId' in aliceCard.now, false);

  const profAsOwner = await f.profile('42', '42');
  assert.equal(profAsOwner.body.status.revision, 2);
  assert.equal('memberId' in profAsOwner.body.status, false);

  const profAsBob = await f.profile('42', '44');
  assert.equal(profAsBob.body.status.building, 'x'.repeat(MAX_NOW_TEXT));
  assert.equal('revision' in profAsBob.body.status, false);
  assert.equal('memberId' in profAsBob.body.status, false);

  // Verify no raw Discord ID or memberId leaks anywhere in Radar, directory.now, or profile.status
  const radarAsBob = await f.radar('44');
  const aliceNow = radarAsBob.body.nowItems.find((n) => n.author === 'Alice');
  assert.ok(aliceNow);
  assert.equal('revision' in aliceNow, false);
  assert.equal('you' in aliceNow, false);
  assert.doesNotMatch(
    JSON.stringify(radarAsBob.body) + JSON.stringify(aliceCard.now) + JSON.stringify(profAsBob.body.status),
    /"42"|member_?id/i,
  );

  // Travelers can opt in without sharing a home city.
  const noCity = await f.status({
    building: 'Heads down',
    lookingFor: '',
    city: '',
    openToMeet: true,
    revision: 2,
  });
  assert.equal(noCity.status, 200);
  assert.equal(noCity.body.memberStatus.city, '');
  assert.equal(noCity.body.memberStatus.cityKey, '');
  assert.equal(noCity.body.memberStatus.openToMeet, true);
  assert.equal(noCity.body.memberStatus.revision, 3);

  // Clearing with stale revision -> 409; clearing with current revision deletes row
  assert.equal((await f.status({ building: '', lookingFor: '', city: '', revision: 2 })).status, 409);
  const cleared = await f.status({ building: '', lookingFor: '', city: '', openToMeet: false, revision: 3 });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.memberStatus, null);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_status WHERE member_id = ?').get('42').n, 0);
  assert.equal((await f.profile('42', '42')).body.status, null);
  assert.equal('now' in (await f.directory('44')).body.entries.find((p) => p.name === 'Alice'), false);
});

// ---------- 4. Trips lifecycle ----------

test('trips support idempotent create, validation, MAX_TRIPS cap, edit, delete, and ownership checks', async (t) => {
  const f = await fixture(t);

  // Invalid inputs -> 400
  const badTrips = [
    { city: '   ' },
    { city: 'x'.repeat(MAX_CITY + 1) },
    { city: '!!!' },
    { startDay: '2026-02-30', endDay: '2026-03-02' },
    { startDay: 'not-a-date', endDay: addDays(f.today, 5) },
    { startDay: addDays(f.today, 10), endDay: addDays(f.today, 5) }, // endDay < startDay
    { startDay: addDays(f.today, -5), endDay: addDays(f.today, -1) }, // past endDay on create
    { startDay: addDays(f.today, 1), endDay: addDays(f.today, 182) }, // span 181 > 180
    { note: 'n'.repeat(MAX_TRIP_NOTE + 1) },
    { requestId: 'not-a-uuid' },
    { requestId: '' },
  ];
  for (const bad of badTrips) {
    assert.equal((await f.addTrip(bad)).status, 400, JSON.stringify(bad));
  }

  // Create with UUID requestId is idempotent
  const requestId = randomUUID();
  const created = await f.addTrip({
    city: '  NYC ',
    startDay: addDays(f.today, 5),
    endDay: addDays(f.today, 12),
    note: 'Attending   hackathon',
    requestId,
  });
  assert.equal(created.status, 200);
  const trip = created.body.trip;
  assert.equal(trip.city, 'NYC');
  assert.equal(trip.cityKey, 'new york, ny');
  assert.equal(trip.note, 'Attending hackathon');
  assert.equal(trip.revision, 1);

  const duplicate = await f.addTrip({
    city: 'NYC',
    startDay: addDays(f.today, 5),
    endDay: addDays(f.today, 12),
    note: 'Attending hackathon',
    requestId,
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.trip.id, trip.id);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_trips WHERE member_id = ?').get('42').n, 1);

  // Profile shows trips with revision for owner, without revision for other viewers
  const ownerTrips = (await f.profile('42', '42')).body.trips;
  assert.equal(ownerTrips.length, 1);
  assert.equal(ownerTrips[0].revision, 1);
  const bobViewTrips = (await f.profile('42', '44')).body.trips;
  assert.equal(bobViewTrips.length, 1);
  assert.equal('revision' in bobViewTrips[0], false);
  assert.equal('memberId' in bobViewTrips[0], false);

  // Edit trip: ownership, revision checks, validation, and happy path
  assert.equal((await f.editTrip(trip.id, { city: 'Boston', revision: 1 }, '44')).status, 404);
  assert.equal((await f.editTrip(9999, { city: 'Boston', revision: 1 }, '42')).status, 404);
  assert.equal((await f.editTrip(trip.id, { city: 'Boston', revision: 2 }, '42')).status, 409);
  assert.equal((await f.editTrip(trip.id, { endDay: addDays(f.today, 2), revision: 1 }, '42')).status, 400);

  const edited = await f.editTrip(trip.id, {
    city: 'London',
    endDay: addDays(f.today, 14),
    note: 'Updated note',
    revision: 1,
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.trip.city, 'London');
  assert.equal(edited.body.trip.cityKey, 'london');
  assert.equal(edited.body.trip.startDay, addDays(f.today, 5)); // preserved
  assert.equal(edited.body.trip.endDay, addDays(f.today, 14));
  assert.equal(edited.body.trip.note, 'Updated note');
  assert.equal(edited.body.trip.revision, 2);

  // Enforce MAX_TRIPS (8) upcoming trips cap (already have 1)
  const extraIds = [];
  for (let i = 2; i <= MAX_TRIPS; i += 1) {
    const res = await f.addTrip({
      city: `City ${i}`,
      startDay: addDays(f.today, i * 2),
      endDay: addDays(f.today, i * 2 + 1),
    });
    assert.equal(res.status, 200);
    extraIds.push(res.body.trip.id);
  }
  const overCap = await f.addTrip({
    city: 'Too Many',
    startDay: addDays(f.today, 30),
    endDay: addDays(f.today, 31),
  });
  assert.equal(overCap.status, 400);
  assert.match(overCap.body.message, /up to 8 upcoming trips/);

  // Delete trip: stale revision & other member -> 409; valid -> 200
  assert.equal((await f.deleteTrip(trip.id, 1, '42')).status, 409);
  assert.equal((await f.deleteTrip(trip.id, 2, '44')).status, 409);
  const deleted = await f.deleteTrip(trip.id, 2, '42');
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body, { ok: true });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM member_trips WHERE id = ?').get(trip.id).n, 0);

  // Deleting one frees a slot under MAX_TRIPS
  assert.equal((await f.addTrip({
    city: 'Tokyo',
    startDay: addDays(f.today, 40),
    endDay: addDays(f.today, 45),
  })).status, 200);
});

test('past trips drop out of radarFeed and profile.trips automatically based on Pacific date', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);

  const members = new Map([
    ['42', { name: 'Alice', discord: 'alice', subjects: ['Robotics'] }],
    ['44', { name: 'Bob', discord: 'bob', subjects: ['AI'] }],
  ]);
  const byline = (id) => {
    const m = members.get(id);
    return { author: m.name, authorDiscord: m.discord, subjects: m.subjects };
  };

  // Fixed reference timestamps (20:00 UTC = 13:00 PDT, unambiguously the same calendar date)
  const june1 = Date.UTC(2026, 5, 1, 20, 0, 0);
  const june8 = Date.UTC(2026, 5, 8, 20, 0, 0);
  const june11 = Date.UTC(2026, 5, 11, 20, 0, 0);

  const res = await createTrip(db, '42', {
    city: 'Tokyo',
    startDay: '2026-06-05',
    endDay: '2026-06-10',
    note: 'Summer visit',
    requestId: randomUUID(),
  }, june1);
  assert.equal(res.status, 200);

  // Before trip starts (June 1): upcoming, active: false
  const before = await radarFeed(db, '42', members, byline, { now: june1 });
  assert.equal(before.today, '2026-06-01');
  assert.equal(before.trips.length, 1);
  assert.equal(before.trips[0].active, false);
  assert.equal(before.myTrips.length, 1);
  assert.equal((await statusAndTripsFor(db, '42', true, june1)).trips.length, 1);

  // During trip (June 8): active: true
  const during = await radarFeed(db, '42', members, byline, { now: june8 });
  assert.equal(during.today, '2026-06-08');
  assert.equal(during.trips.length, 1);
  assert.equal(during.trips[0].active, true);

  // After trip ends (June 11): automatically dropped from radarFeed and profile trips
  const after = await radarFeed(db, '42', members, byline, { now: june11 });
  assert.equal(after.today, '2026-06-11');
  assert.deepEqual(after.trips, []);
  assert.deepEqual(after.myTrips, []);
  assert.deepEqual(after.cities, []);
  assert.equal(after.totals.tripCount, 0);
  assert.deepEqual((await statusAndTripsFor(db, '42', true, june11)).trips, []);
});

// ---------- 5. Radar clustering, filtering & automatic cohort overlaps ----------

test('radar groups city aliases into canonical clusters, supports filtering, and computes exact overlaps', async (t) => {
  const f = await fixture(t);

  // Alice: resident in "SF", open to meet
  await f.status({
    building: 'Drone autopilot',
    lookingFor: 'Flight test partner',
    city: 'SF',
    openToMeet: true,
    revision: 0,
  }, '42');
  // Bob: resident in "San Francisco, CA", NOT open to meet
  await f.status({
    building: 'Rust compiler',
    lookingFor: 'Benchmark datasets',
    city: 'San Francisco, CA',
    openToMeet: false,
    revision: 0,
  }, '44');
  // Cara: resident in "NYC", open to meet, visiting "San Francisco" days +5..+12
  await f.status({
    building: 'Synth interface',
    lookingFor: 'Hardware cofounder',
    city: 'NYC',
    openToMeet: true,
    revision: 0,
  }, '46');
  const caraTrip = (await f.addTrip({
    city: 'San Francisco',
    startDay: addDays(f.today, 5),
    endDay: addDays(f.today, 12),
    note: 'Hardware hackathon',
  }, '46')).body.trip;

  // Dan: no live status, visiting "SF, CA" days +8..+15 (overlaps Cara on +8..+12 = 5 days)
  // and a second non-overlapping trip to "San Francisco, CA" days +20..+25
  const danOverlapTrip = (await f.addTrip({
    city: 'SF, CA',
    startDay: addDays(f.today, 8),
    endDay: addDays(f.today, 15),
    note: 'Lab visits',
  }, '48')).body.trip;
  const danLaterTrip = (await f.addTrip({
    city: 'San Francisco, CA',
    startDay: addDays(f.today, 20),
    endDay: addDays(f.today, 25),
    note: 'Biotech summit',
  }, '48')).body.trip;

  // Canonical city cluster for San Francisco merges SF + San Francisco, CA + San Francisco + SF, CA
  const aliceFeed = (await f.radar('42')).body;
  const sfSummary = aliceFeed.citySummary.find((c) => c.cityKey === 'san francisco, ca');
  assert.ok(sfSummary);
  assert.equal(sfSummary.residentCount, 2); // Alice, Bob
  assert.equal(sfSummary.travelerCount, 2); // Cara and Dan (two trips)
  assert.equal(sfSummary.totalCount, 4); // unique members: Alice, Bob, Cara, Dan
  assert.equal(sfSummary.openToMeetCount, 2); // resident and traveler

  const nycSummary = aliceFeed.citySummary.find((c) => c.cityKey === 'new york, ny');
  assert.ok(nycSummary);
  assert.equal(nycSummary.residentCount, 1);
  assert.equal(nycSummary.travelerCount, 0);
  assert.equal(nycSummary.totalCount, 1);
  assert.equal(nycSummary.openToMeetCount, 1);

  // Home-city overlap for Alice (in SF): detects local peer Bob + incoming visitors Cara & Dan
  assert.equal(aliceFeed.overlaps.length, 1);
  const homeOverlap = aliceFeed.overlaps[0];
  assert.equal(homeOverlap.kind, 'home');
  assert.equal(homeOverlap.cityKey, 'san francisco, ca');
  assert.equal(homeOverlap.residentCount, 1);
  assert.deepEqual(homeOverlap.residents.map((r) => r.author), ['Bob']);
  assert.equal(homeOverlap.visitorCount, 3);
  assert.deepEqual(homeOverlap.visitors.map((v) => v.author), ['Cara', 'Dan', 'Dan']);

  // Trip overlap for Cara (visiting SF +5..+12):
  // Detects SF residents (Alice, Bob) and ONLY Dan's overlapping trip (+8..+15), excluding Dan's +20..+25 trip
  const caraFeed = (await f.radar('46')).body;
  assert.equal(caraFeed.overlaps.length, 1);
  const tripOverlap = caraFeed.overlaps[0];
  assert.equal(tripOverlap.kind, 'trip');
  assert.equal(tripOverlap.tripId, caraTrip.id);
  assert.equal(tripOverlap.cityKey, 'san francisco, ca');
  assert.equal(tripOverlap.residentCount, 2);
  assert.deepEqual(tripOverlap.residents.map((r) => r.author).sort(), ['Alice', 'Bob']);
  assert.equal(tripOverlap.travelerCount, 1);
  assert.equal(tripOverlap.travelers[0].id, danOverlapTrip.id);
  assert.equal(tripOverlap.travelers[0].author, 'Dan');
  assert.equal(tripOverlap.travelers[0].overlapStart, addDays(f.today, 8));
  assert.equal(tripOverlap.travelers[0].overlapEnd, addDays(f.today, 12));
  assert.equal(tripOverlap.travelers[0].overlapDays, 5);
  assert.equal(tripOverlap.travelers.some((tr) => tr.id === danLaterTrip.id), false);

  // Filter by city: accepts alias "SF", narrows cities/trips/nowItems while preserving full citySummary
  const sfFiltered = (await f.radar('42', { city: 'SF' })).body;
  assert.deepEqual(sfFiltered.cities.map((c) => c.cityKey), ['san francisco, ca']);
  assert.equal(sfFiltered.trips.every((tr) => tr.cityKey === 'san francisco, ca'), true);
  // Cara appears in SF nowItems too because she has a trip to SF
  assert.deepEqual(sfFiltered.nowItems.map((n) => n.author).sort(), ['Alice', 'Bob', 'Cara']);
  assert.equal(sfFiltered.citySummary.length, 2); // SF and NYC still present in summary pills

  // Filter by q: matches building, lookingFor, city, note, author, and subjects
  assert.deepEqual((await f.radar('42', { q: 'autopilot' })).body.nowItems.map((n) => n.author), ['Alice']); // building
  assert.deepEqual((await f.radar('42', { q: 'cofounder' })).body.nowItems.map((n) => n.author), ['Cara']); // lookingFor
  assert.deepEqual((await f.radar('42', { q: 'nyc' })).body.nowItems.map((n) => n.author), ['Cara']); // city
  assert.deepEqual((await f.radar('42', { q: 'hackathon' })).body.trips.map((tr) => tr.author), ['Cara']); // trip note
  assert.deepEqual((await f.radar('42', { q: 'bob' })).body.nowItems.map((n) => n.author), ['Bob']); // author
  assert.deepEqual((await f.radar('42', { q: 'robotics' })).body.nowItems.map((n) => n.author), ['Alice']); // subject
  assert.deepEqual((await f.radar('42', { q: 'biology' })).body.trips.map((tr) => tr.author), ['Dan', 'Dan']); // subject on trip

  // Filter by meet=1: only members with openToMeet: true
  const meetOnly = (await f.radar('42', { meet: '1' })).body;
  assert.deepEqual(meetOnly.nowItems.map((n) => n.author).sort(), ['Alice', 'Cara']);
  assert.deepEqual(meetOnly.trips.map((tr) => tr.author), ['Cara']); // Dan has no status / not openToMeet
  const sfMeet = meetOnly.cities.find((c) => c.cityKey === 'san francisco, ca');
  assert.deepEqual(sfMeet.residents.map((r) => r.author), ['Alice']);
  assert.deepEqual(sfMeet.travelers.map((tr) => tr.author), ['Cara']);
});

// ---------- 6. Privacy ("Only you") & omissions ----------

test('Only you hides status and trips from other members everywhere while keeping them visible to the author', async (t) => {
  const f = await fixture(t);

  await f.page({ readme: '# Alice', visibility: 'sqs', revision: 0 }, '42');
  await f.status({
    building: 'Stealth hardware',
    lookingFor: 'Machinist',
    city: 'San Francisco, CA',
    openToMeet: true,
    revision: 0,
  }, '42');
  await f.addTrip({
    city: 'Tokyo',
    startDay: addDays(f.today, 5),
    endDay: addDays(f.today, 10),
    note: 'Factory visit',
  }, '42');

  // Bob is also in SF so we can verify overlaps disappear when Alice goes private
  await f.status({
    building: 'Compilers',
    city: 'SF',
    openToMeet: true,
    revision: 0,
  }, '44');

  const snapshot = async (viewer) => {
    const radar = (await f.radar(viewer)).body;
    const dir = (await f.directory(viewer)).body;
    const prof = (await f.profile('42', viewer)).body;
    const aliceEntry = dir.entries.find((p) => p.name === 'Alice');
    return {
      inNow: radar.nowItems.some((n) => n.author === 'Alice'),
      inTrips: radar.trips.some((tr) => tr.author === 'Alice'),
      inCities: radar.cities.some((c) => c.residents.some((r) => r.author === 'Alice') || c.travelers.some((tr) => tr.author === 'Alice')),
      hasDirNow: Boolean(aliceEntry?.now),
      hasProfileStatus: Boolean(prof.status),
      profileTripCount: prof.trips.length,
    };
  };

  const visible = { inNow: true, inTrips: true, inCities: true, hasDirNow: true, hasProfileStatus: true, profileTripCount: 1 };
  const hidden = { inNow: false, inTrips: false, inCities: false, hasDirNow: false, hasProfileStatus: false, profileTripCount: 0 };

  assert.deepEqual(await snapshot('44'), visible);
  assert.equal((await f.radar('42')).body.onlyYou, false);
  assert.equal((await f.radar('44')).body.overlaps.length, 1);

  // Switch Alice's page to "Only you" (private)
  assert.equal((await f.page({ readme: '# Alice', visibility: 'private', revision: 1 }, '42')).status, 200);

  // Other members (44 and 99) cannot see Alice's status or trips anywhere
  assert.deepEqual(await snapshot('44'), hidden);
  assert.deepEqual(await snapshot('99'), hidden);
  assert.deepEqual((await f.radar('44')).body.overlaps, []);

  // Author (42) still sees their own status and trips, flagged with onlyYou: true
  assert.deepEqual(await snapshot('42'), visible);
  const aliceRadar = (await f.radar('42')).body;
  assert.equal(aliceRadar.onlyYou, true);
  assert.equal(aliceRadar.myStatus.building, 'Stealth hardware');
  assert.equal(aliceRadar.myTrips.length, 1);

  // Switching back to SQS restores visibility
  assert.equal((await f.page({ readme: '# Alice', visibility: 'sqs', revision: 2 }, '42')).status, 200);
  assert.deepEqual(await snapshot('44'), visible);
  assert.equal((await f.radar('42')).body.onlyYou, false);
});

test('catalog_omissions hides status and trips everywhere and blocks writes', async (t) => {
  const f = await fixture(t);

  await f.status({
    building: 'Rocket',
    city: 'SF',
    openToMeet: true,
    revision: 0,
  }, '42');
  const trip = (await f.addTrip({
    city: 'London',
    startDay: addDays(f.today, 5),
    endDay: addDays(f.today, 9),
  }, '42')).body.trip;

  await f.status({
    building: 'AI',
    city: 'San Francisco, CA',
    openToMeet: true,
    revision: 0,
  }, '44');

  // Verify visible before omission
  assert.equal((await f.radar('44')).body.nowItems.some((n) => n.author === 'Alice'), true);
  assert.equal((await f.radar('44')).body.trips.some((tr) => tr.author === 'Alice'), true);
  assert.equal((await f.radar('44')).body.overlaps.length, 1);

  // Omit member 42
  f.sqlite.prepare("INSERT INTO catalog_omissions (member_id) VALUES ('42')").run();

  // Hidden on Radar, directory, profile, and overlaps
  const bobRadar = (await f.radar('44')).body;
  assert.equal(bobRadar.nowItems.some((n) => n.author === 'Alice'), false);
  assert.equal(bobRadar.trips.some((tr) => tr.author === 'Alice'), false);
  assert.deepEqual(bobRadar.overlaps, []);
  assert.equal((await f.directory('44')).body.entries.some((p) => p.name === 'Alice'), false);
  assert.equal((await f.profile('42', '44')).status, 404);
  assert.equal((await f.profile('42', '42')).status, 404);

  // Blocked on HTTP writes (403)
  assert.equal((await f.status({ building: 'Blocked', revision: 1 }, '42')).status, 403);
  assert.equal((await f.addTrip({ city: 'Berlin' }, '42')).status, 403);
  assert.equal((await f.editTrip(trip.id, { city: 'Paris', revision: 1 }, '42')).status, 403);
  assert.equal((await f.deleteTrip(trip.id, 1, '42')).status, 403);

  // Blocked directly at the DB layer as well (NOT_OMITTED guard)
  assert.equal((await saveStatus(f.db, '42', { building: 'Direct update', revision: 1 })).status, 409);
  assert.equal((await createTrip(f.db, '42', {
    city: 'Berlin',
    startDay: addDays(f.today, 5),
    endDay: addDays(f.today, 8),
    requestId: randomUUID(),
  })).status, 403);
});

test('qualified city names and non-Latin cities retain their identities', () => {
  assert.notEqual(normalizeCityKey('Portland, ME'), normalizeCityKey('Portland, OR'));
  assert.notEqual(normalizeCityKey('Paris, TX'), normalizeCityKey('Paris, FR'));
  assert.equal(normalizeCityKey('Washington, DC'), 'washington dc');
  assert.equal(normalizeCityKey('San Francisco, California'), 'san francisco, ca');
  assert.equal(normalizeCityKey('New York, NY, USA'), 'new york, ny');
  assert.equal(normalizeCityKey('Toronto'), 'toronto, on');
  assert.equal(normalizeCityKey('Toronto, ON'), 'toronto, on');
  assert.equal(normalizeCityKey('東京'), '東京');
  assert.equal(normalizeCityKey('القاهرة'), 'القاهرة');
});

test('a past trip stays deletable and must fit the active cap to be rescheduled', async t => {
  const f = await fixture(t);
  const trip = (await f.addTrip()).body.trip;
  const past = addDays(f.today, -1);
  assert.equal((await f.editTrip(trip.id, { startDay: past, endDay: past, revision: 1 })).status, 200);
  for (let i = 0; i < MAX_TRIPS; i++) assert.equal((await f.addTrip()).status, 200);
  assert.equal((await f.radar()).body.myPastTrips[0].id, trip.id);
  assert.deepEqual((await f.radar('44')).body.myPastTrips, []);
  assert.equal((await f.editTrip(trip.id, { startDay: f.today, endDay: f.today, revision: 2 })).status, 409);
  assert.equal((await f.deleteTrip(trip.id, 2)).status, 200);
});

test('Local suggestions respect saved cities, removal and unavailable privacy choices', async t => {
  const f = await fixture(t);
  await f.status({ building: 'A thing', lookingFor: 'Feedback', openToMeet: true, revision: 0 });
  // cityOnly saves city without wiping building/lookingFor/openToMeet.
  const citySaved = await f.status({ cityOnly: true, city: 'Sample City', revision: 1 });
  assert.equal(citySaved.status, 200);
  assert.equal(citySaved.body.memberStatus.city, 'Sample City');
  assert.equal(citySaved.body.memberStatus.building, 'A thing');
  assert.equal(citySaved.body.memberStatus.openToMeet, true);
  assert.equal((await f.radar()).body.mine.introLocation, null);
  // Meet-only status appears both on Directory and in Local Now.
  await f.status({ building: '', lookingFor: '', city: '', openToMeet: true, revision: 2 });
  const directory = await f.directory('44');
  assert.equal(directory.body.entries.find(p => p.name === 'Alice').now.openToMeet, true);
  assert.equal((await f.radar('44')).body.nowItems.some(n => n.author === 'Alice'), true);
  f.sqlite.prepare("INSERT INTO additions(member_id, links, contact, hide) VALUES ('42','[]','[]',?)").run('["location"]');
  assert.equal((await f.radar()).body.mine.introLocation, null);
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = sql => {
    if (sql.startsWith('SELECT member_id, hide FROM additions')) throw new Error('Unavailable choices');
    return prepare(sql);
  };
  assert.equal((await f.radar('44')).body.mine.introLocation, null);
});
