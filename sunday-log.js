import { pacificIsoDay } from './calendar-day.js';
import { readBatch } from './d1-reads.js';
// Sunday Ship Log: auto-compiles each Monday-to-Sunday week's existing launches,
// launch updates, and progress updates into a weekly Sidequest Sundays issue.
// Read-only over existing D1 tables; zero new storage tables.

import { commentCount } from './comments.js';
import { notHidden } from './moderation.js';
import { linkedUpdate } from './profiles.js';

const SHORT_DAY = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const SHOWN_LAUNCH = `(l.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = l.member_id AND g.visibility IS NOT 'sqs'))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = l.member_id)`;
const SHOWN_UPDATE = `(u.member_id = ? OR NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = u.member_id AND g.visibility IS NOT 'sqs'))
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = u.member_id)`;

const pad2 = (n) => String(n).padStart(2, '0');
const toIso = (date) => `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;

function makeUtcDate(year, month, day) {
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

// Parses "M/D/YY" (pacificDate format stored in D1) or "YYYY-MM-DD" into a UTC Date.
export function parseCatalogDay(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const iso = ISO_DAY.exec(trimmed);
  if (iso) return makeUtcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const short = SHORT_DAY.exec(trimmed);
  if (short) {
    const rawYear = Number(short[3]);
    const year = short[3].length === 2 ? 2000 + rawYear : rawYear;
    return makeUtcDate(year, Number(short[1]), Number(short[2]));
  }
  return null;
}

// Given any valid date, returns the Monday-to-Sunday week keyed by its ending Sunday (YYYY-MM-DD).
export function sundayWeekOf(date) {
  const dow = date.getUTCDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const toSunday = dow === 0 ? 0 : 7 - dow;
  const sunday = new Date(date.getTime() + toSunday * 24 * 60 * 60 * 1000);
  const monday = new Date(sunday.getTime() - 6 * 24 * 60 * 60 * 1000);
  const sm = MONTHS[monday.getUTCMonth()];
  const em = MONTHS[sunday.getUTCMonth()];
  const sd = monday.getUTCDate();
  const ed = sunday.getUTCDate();
  const sy = monday.getUTCFullYear();
  const ey = sunday.getUTCFullYear();
  let label;
  if (sy !== ey) label = `${sm} ${sd}, ${sy} – ${em} ${ed}, ${ey}`;
  else if (sm === em) label = `${sm} ${sd} – ${ed}, ${ey}`;
  else label = `${sm} ${sd} – ${em} ${ed}, ${ey}`;
  return {
    week: toIso(sunday),
    startDay: toIso(monday),
    endDay: toIso(sunday),
    label,
    weekLabel: label,
    sundayLabel: `${em} ${ed}, ${ey}`,
  };
}

export function pacificTodayDate(now = Date.now()) {
  const [year, month, day] = pacificIsoDay(now).split('-').map(Number);
  return makeUtcDate(year, month, day);
}

function emptyIssue(meta, totalIssues = 0) {
  return {
    issue: {
      ...meta,
      totalIssues,
      prevWeek: null,
      nextWeek: null,
    },
    stats: {
      launchCount: 0,
      launchUpdateCount: 0,
      progressUpdateCount: 0,
      totalUpdates: 0,
      builderCount: 0,
      upvoteCount: 0,
      commentCount: 0,
    },
    launches: [],
    launchUpdates: [],
    progressUpdates: [],
    builders: [],
  };
}

function issueDays(db, who) {
  return readBatch(db, [
    db.prepare(`SELECT l.member_id AS memberId, l.day, COUNT(*) AS n FROM member_launches l
       WHERE ${SHOWN_LAUNCH} AND ${notHidden('launch', 'l.id')}
       GROUP BY l.member_id, l.day`).bind(who),
    db.prepare(`SELECT u.member_id AS memberId, u.day, COUNT(*) AS n FROM launch_updates u
       JOIN member_launches l ON l.id = u.launch_id AND l.member_id = u.member_id
       WHERE ${SHOWN_LAUNCH} AND ${notHidden('launch', 'l.id')} AND ${notHidden('launch-update', 'u.id')}
       GROUP BY u.member_id, u.day`).bind(who),
    db.prepare(`SELECT u.member_id AS memberId, u.day, COUNT(*) AS n FROM profile_updates u
       WHERE u.deleted = 0 AND ${SHOWN_UPDATE} AND ${notHidden('update', 'u.seq')}
       GROUP BY u.member_id, u.day`).bind(who),
  ]);
}

// The home page needs only the date, never the body or images of an issue.
export async function latestWeekLabel(db, ownId, members) {
  const archive = await issueDays(db, ownId || '');
  let latest = null;
  for (const group of archive) {
    for (const row of group.results) {
      if (!members.has(row.memberId)) continue;
      const day = parseCatalogDay(row.day);
      if (day && (!latest || day > latest)) latest = day;
    }
  }
  return latest ? sundayWeekOf(latest).weekLabel : null;
}

// Compiles the weekly Sunday Ship Log issue and archive index from existing tables.
export async function sundayIssue(db, ownId, members, byline, { week = '', now = Date.now(), profileUrl = () => null, prepareBylines } = {}) {
  const who = ownId || '';

  const archive = await issueDays(db, who);
  const buckets = new Map();
  const bucketFor = (dayText) => {
    const parsed = parseCatalogDay(dayText);
    if (!parsed) return null;
    const meta = sundayWeekOf(parsed);
    let bucket = buckets.get(meta.week);
    if (!bucket) {
      bucket = { meta, days: new Set(), launchCount: 0, updateCount: 0, launches: [], launchUpdates: [], progressUpdates: [], memberIds: new Set() };
      buckets.set(meta.week, bucket);
    }
    return bucket;
  };

  for (const [index, group] of archive.entries()) {
    for (const row of group.results) {
      if (!members.has(row.memberId)) continue;
      const bucket = bucketFor(row.day);
      if (!bucket) continue;
      bucket.days.add(row.day);
      bucket.memberIds.add(row.memberId);
      if (index === 0) bucket.launchCount += row.n;
      else bucket.updateCount += row.n;
    }
  }
  const requested = week ? parseCatalogDay(week) : null;
  if (week && !requested) return { status: 400, message: 'That issue date could not be read.' };
  const selected = requested ? sundayWeekOf(requested).week : [...buckets.keys()].sort().at(-1);
  const days = JSON.stringify([...(buckets.get(selected)?.days || [])]);

  const [launchesRes, launchUpdatesRes, progressUpdatesRes] = await readBatch(db, [
    db.prepare(
      `SELECT l.id, l.member_id AS memberId, l.day, l.title, l.tagline, l.project_id AS projectId, p.title AS project,
        ${commentCount('launch', 'l.id')} AS commentCount,
        ask.id AS askId, ask.title AS askTitle, ask.kind AS askKind,
        (SELECT COUNT(*) FROM launch_votes v WHERE v.launch_id = l.id) AS votes,
        EXISTS (SELECT 1 FROM launch_votes v WHERE v.launch_id = l.id AND v.member_id = ?) AS voted
       FROM member_launches l
       LEFT JOIN member_projects p ON p.id = l.project_id AND p.member_id = l.member_id
       LEFT JOIN member_asks ask ON ask.id = (SELECT a.id FROM member_asks a
          WHERE a.member_id = l.member_id AND a.project_id = l.project_id AND a.resolved = 0 AND a.expires > ?
          AND ${notHidden('ask', 'a.id')} ORDER BY a.id DESC LIMIT 1)
       WHERE ${SHOWN_LAUNCH} AND ${notHidden('launch', 'l.id')}
       AND l.day IN (SELECT value FROM json_each(?))
       ORDER BY l.id DESC`
    ).bind(who, now, who, days),
    db.prepare(
      `SELECT u.id, u.launch_id AS launchId, l.title AS launchTitle, u.member_id AS memberId, u.day, u.body,
        ${commentCount('launch-update', 'u.id')} AS commentCount
       FROM launch_updates u
       JOIN member_launches l ON l.id = u.launch_id AND l.member_id = u.member_id
       WHERE ${SHOWN_LAUNCH} AND ${notHidden('launch', 'l.id')} AND ${notHidden('launch-update', 'u.id')}
       AND u.day IN (SELECT value FROM json_each(?))
       ORDER BY u.id DESC`
    ).bind(who, days),
    db.prepare(
      `SELECT u.seq AS id, u.member_id AS memberId, u.day, u.body,
        ${commentCount('update', 'u.seq')} AS commentCount
       FROM profile_updates u
       WHERE u.deleted = 0 AND ${SHOWN_UPDATE} AND ${notHidden('update', 'u.seq')}
       AND u.day IN (SELECT value FROM json_each(?))
       ORDER BY u.seq DESC`
    ).bind(who, days),
  ]);

  for (const row of launchesRes.results || []) {
    if (!members.has(row.memberId)) continue;
    const bucket = bucketFor(row.day);
    if (!bucket) continue;
    bucket.launches.push({
      id: Number(row.id),
      memberId: row.memberId,
      day: row.day,
      title: row.title,
      tagline: row.tagline || '',
      ...(row.askId ? { openAsk: { id: Number(row.askId), title: row.askTitle, kind: row.askKind } } : {}),
      votes: Number(row.votes || 0),
      voted: Boolean(Number(row.voted)),
      commentCount: Number(row.commentCount || 0),
      ...(row.project ? { projectId: Number(row.projectId), project: row.project } : {}),
    });
    bucket.memberIds.add(row.memberId);
  }

  for (const row of launchUpdatesRes.results || []) {
    if (!members.has(row.memberId)) continue;
    const bucket = bucketFor(row.day);
    if (!bucket) continue;
    bucket.launchUpdates.push(linkedUpdate({
      id: Number(row.id),
      launchId: Number(row.launchId),
      launchTitle: row.launchTitle,
      memberId: row.memberId,
      day: row.day,
      body: row.body,
      commentCount: Number(row.commentCount || 0),
    }));
    bucket.memberIds.add(row.memberId);
  }

  for (const row of progressUpdatesRes.results || []) {
    if (!members.has(row.memberId)) continue;
    const bucket = bucketFor(row.day);
    if (!bucket) continue;
    bucket.progressUpdates.push(linkedUpdate({
      id: Number(row.id),
      memberId: row.memberId,
      day: row.day,
      body: row.body,
      commentCount: Number(row.commentCount || 0),
    }));
    bucket.memberIds.add(row.memberId);
  }

  // Chronological order for archive navigation.
  const ordered = [...buckets.values()].sort((a, b) => a.meta.week.localeCompare(b.meta.week));

  const issues = [...ordered].reverse().map((b) => ({
    week: b.meta.week,
    label: b.meta.label, weekLabel: b.meta.label,
    sundayLabel: b.meta.sundayLabel,
    launchCount: b.launchCount,
    updateCount: b.updateCount,
    builderCount: b.memberIds.size,
  }));

  // Resolve requested week (if valid) or default to latest active issue (or current week if none).
  let selectedKey = null;
  let requestedMeta = null;
  if (week) {
    const parsed = parseCatalogDay(week);
    if (!parsed) return { status: 400, message: 'That issue date could not be read.' };
    requestedMeta = sundayWeekOf(parsed);
    selectedKey = requestedMeta.week;
  } else if (ordered.length) {
    selectedKey = ordered.at(-1).meta.week;
  } else {
    requestedMeta = sundayWeekOf(pacificTodayDate(now));
    return { status: 200, ...emptyIssue(requestedMeta, 0), issues: [] };
  }

  const bucket = buckets.get(selectedKey);
  if (!bucket) {
    const prev = ordered.filter((b) => b.meta.week < selectedKey).at(-1)?.meta.week || null;
    const next = ordered.find((b) => b.meta.week > selectedKey)?.meta.week || null;
    const empty = emptyIssue(requestedMeta, ordered.length);
    empty.issue.prevWeek = prev;
    empty.issue.nextWeek = next;
    return { status: 200, ...empty, issues };
  }

  const index = ordered.findIndex((b) => b.meta.week === selectedKey);
  const prevWeek = index > 0 ? ordered[index - 1].meta.week : null;
  const nextWeek = index < ordered.length - 1 ? ordered[index + 1].meta.week : null;

  if (prepareBylines) await prepareBylines(bucket.memberIds);
  const stripAndByline = ({ memberId, ...item }) => ({
    ...item,
    ...byline(memberId),
    ...(memberId === ownId ? { you: true } : {}),
  });

  const launches = [...bucket.launches]
    .sort((a, b) => b.votes - a.votes || b.id - a.id)
    .map(stripAndByline);
  const launchUpdates = bucket.launchUpdates.map(stripAndByline);
  const progressUpdates = bucket.progressUpdates.map((item) => {
    const url = profileUrl(item.memberId);
    return { ...(url ? { profileUrl: url } : {}), ...stripAndByline(item) };
  });

  // Deduplicated builder roster for this issue.
  const builderStats = new Map();
  const bump = (memberId, field) => {
    let entry = builderStats.get(memberId);
    if (!entry) {
      entry = { memberId, launchCount: 0, updateCount: 0 };
      builderStats.set(memberId, entry);
    }
    entry[field]++;
  };
  for (const item of bucket.launches) bump(item.memberId, 'launchCount');
  for (const item of bucket.launchUpdates) bump(item.memberId, 'updateCount');
  for (const item of bucket.progressUpdates) bump(item.memberId, 'updateCount');

  const builders = [...builderStats.values()]
    .map(({ memberId, launchCount, updateCount }) => ({
      ...byline(memberId),
      launchCount,
      updateCount,
      ...(memberId === ownId ? { you: true } : {}),
    }))
    .sort((a, b) => (b.launchCount + b.updateCount) - (a.launchCount + a.updateCount)
      || b.launchCount - a.launchCount
      || a.author.localeCompare(b.author));

  const upvoteCount = bucket.launches.reduce((sum, l) => sum + l.votes, 0);
  const totalComments =
    bucket.launches.reduce((sum, l) => sum + l.commentCount, 0) +
    bucket.launchUpdates.reduce((sum, u) => sum + u.commentCount, 0) +
    bucket.progressUpdates.reduce((sum, u) => sum + u.commentCount, 0);

  return {
    status: 200,
    issue: {
      ...bucket.meta,
      totalIssues: ordered.length,
      prevWeek,
      nextWeek,
    },
    stats: {
      launchCount: launches.length,
      launchUpdateCount: launchUpdates.length,
      progressUpdateCount: progressUpdates.length,
      totalUpdates: launchUpdates.length + progressUpdates.length,
      builderCount: builders.length,
      upvoteCount,
      commentCount: totalComments,
    },
    launches,
    launchUpdates,
    progressUpdates,
    builders,
    issues,
  };
}
