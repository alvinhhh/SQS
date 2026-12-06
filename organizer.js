// The organizer view: how the community is doing, in totals.
//
// It is for Academy staff and the catalog's moderators (roles.js). Everything here is counted from
// what any signed-in member can already see: nothing from a page set to "only me", nothing a
// moderator hid, nobody who left the catalog, and no private intro requests. It names people only
// where members already see their names (the authors of the most upvoted launches).

import { notHidden } from './moderation.js';
import { pacificTodayDate, parseCatalogDay, sundayWeekOf } from './sunday-log.js';
import { pacificIsoDay, radarFeed } from './radar.js';
import { ASK_KINDS } from './asks.js';
import { CATEGORIES, visibleContacts, visibleWishlist } from './network.js';

export const WEEKS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

const PUBLIC_PAGE = (alias) => `NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = ${alias} AND g.visibility = 'private')
  AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = ${alias})`;

// The Sunday that ends each of the last `count` weeks, oldest first, with each week's label.
function lastWeeks(now, count) {
  const today = pacificTodayDate(now);
  const weeks = [];
  for (let back = count - 1; back >= 0; back--) {
    const meta = sundayWeekOf(new Date(today.getTime() - back * 7 * DAY_MS));
    weeks.push({ week: meta.week, label: meta.label });
  }
  return weeks;
}

const weekOfDay = (day) => {
  const parsed = parseCatalogDay(day);
  return parsed ? sundayWeekOf(parsed).week : null;
};
const weekOfTime = (time) => weekOfDay(pacificIsoDay(Number(time)));

// members: Map of member ID -> listed member (public-view.js listedMembers), so people who are not
// listed are never counted.
export async function organizerStats(db, members, { now = Date.now() } = {}) {
  const weeks = lastWeeks(now, WEEKS);
  const series = Object.fromEntries(['launches', 'launchUpdates', 'progressUpdates', 'asks', 'comments'].map((name) => [name, weeks.map(() => 0)]));
  const place = new Map(weeks.map((w, i) => [w.week, i]));
  const active = new Set();
  const since30 = now - 30 * DAY_MS;
  const recentDay = (week) => week && place.has(week) && place.get(week) >= WEEKS - 5;   // about the last month
  const count = (name, week, memberId) => {
    if (!place.has(week)) return;
    series[name][place.get(week)]++;
    if (recentDay(week)) active.add(memberId);
  };

  const listed = [...members.entries()];
  const students = listed.filter(([, member]) => !member.identity?.staff);
  const subjects = {};
  for (const [, member] of students) for (const name of member.subjects || []) subjects[name] = (subjects[name] || 0) + 1;

  if (!db) return emptyStats(weeks, students.length, listed.length - students.length, subjects);

  const { results: launches } = await db.prepare(`SELECT l.id, l.member_id, l.day, l.title,
      (SELECT COUNT(*) FROM launch_votes v WHERE v.launch_id = l.id) AS votes
    FROM member_launches l WHERE ${PUBLIC_PAGE('l.member_id')} AND ${notHidden('launch', 'l.id')}`).all();
  const shownLaunches = launches.filter((row) => members.has(row.member_id));
  for (const row of shownLaunches) count('launches', weekOfDay(row.day), row.member_id);

  const { results: launchUpdates } = await db.prepare(`SELECT u.member_id, u.day FROM launch_updates u
    WHERE ${PUBLIC_PAGE('u.member_id')} AND ${notHidden('launch-update', 'u.id')} AND ${notHidden('launch', 'u.launch_id')}`).all();
  for (const row of launchUpdates) if (members.has(row.member_id)) count('launchUpdates', weekOfDay(row.day), row.member_id);

  const { results: progress } = await db.prepare(`SELECT u.member_id, u.day FROM profile_updates u
    WHERE u.deleted = 0 AND ${PUBLIC_PAGE('u.member_id')} AND ${notHidden('update', 'u.seq')}`).all();
  for (const row of progress) if (members.has(row.member_id)) count('progressUpdates', weekOfDay(row.day), row.member_id);

  const { results: asks } = await db.prepare(`SELECT a.member_id, a.created, a.expires, a.kind, a.resolved FROM member_asks a
    WHERE ${PUBLIC_PAGE('a.member_id')} AND ${notHidden('ask', 'a.id')}`).all();
  const openAsks = Object.fromEntries(ASK_KINDS.map((kind) => [kind, 0]));
  let resolvedAsks = 0;
  for (const row of asks) {
    if (!members.has(row.member_id)) continue;
    count('asks', weekOfTime(row.created), row.member_id);
    if (Number(row.resolved)) resolvedAsks++;
    else if (Number(row.expires) > now && Object.hasOwn(openAsks, row.kind)) openAsks[row.kind]++;
  }

  // A comment counts when members can read it: its post is on a page members can see and neither
  // the comment nor its post was hidden.
  const { results: comments } = await db.prepare(`SELECT c.member_id, c.created FROM comments c
    LEFT JOIN member_launches l ON l.id = c.launch_id LEFT JOIN profile_updates p ON p.seq = c.profile_update_id
    WHERE c.body <> '' AND ${notHidden('comment', 'c.id')} AND ${PUBLIC_PAGE('COALESCE(l.member_id, p.member_id)')}
      AND (c.launch_id IS NULL OR ${notHidden('launch', 'c.launch_id')})
      AND (c.launch_update_id IS NULL OR ${notHidden('launch-update', 'c.launch_update_id')})
      AND (c.profile_update_id IS NULL OR ${notHidden('update', 'c.profile_update_id')})
    UNION ALL SELECT c.member_id, c.created FROM ask_comments c JOIN member_asks a ON a.id = c.ask_id
    WHERE c.body <> '' AND ${notHidden('ask-comment', 'c.id')} AND ${notHidden('ask', 'a.id')} AND ${PUBLIC_PAGE('a.member_id')}`).all();
  for (const row of comments) if (members.has(row.member_id)) count('comments', weekOfTime(row.created), row.member_id);

  const contacts = await visibleContacts(db, null, members);
  const wishlist = await visibleWishlist(db, null, members);
  const byCategory = (items) => Object.fromEntries(CATEGORIES.map((c) => [c, items.filter((item) => item.category === c).length]));

  const radar = await radarFeed(db, null, members, () => ({}), { now });

  const { results: pages } = await db.prepare(`SELECT p.member_id FROM member_pages p WHERE p.readme <> '' AND p.visibility = 'sqs'
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = p.member_id) AND ${notHidden('page', 'p.member_id')}`).all();

  const recent = shownLaunches.filter((row) => {
    const parsed = parseCatalogDay(row.day);
    return parsed && parsed.getTime() >= since30 - DAY_MS;
  });
  const topLaunches = recent.sort((a, b) => Number(b.votes) - Number(a.votes) || b.id - a.id).slice(0, 5)
    .map((row) => ({ id: Number(row.id), title: row.title, author: members.get(row.member_id).name, votes: Number(row.votes) }));

  return {
    weeks,
    series,
    members: {
      students: students.length,
      team: listed.length - students.length,
      withPages: pages.filter((row) => members.has(row.member_id)).length,
      activeLastMonth: active.size,
    },
    subjects: topSubjects(subjects),
    asks: { open: openAsks, resolved: resolvedAsks },
    network: { contacts: contacts.length, contactCategories: byCategory(contacts), wishes: wishlist.length,
      wishesOpen: wishlist.filter((wish) => !wish.fulfilled).length, wishCategories: byCategory(wishlist) },
    radar: { nowCount: radar.totals.nowCount, cityCount: radar.totals.cityCount, tripCount: radar.totals.tripCount,
      cities: radar.citySummary.slice(0, 8).map(({ city, totalCount, residentCount, travelerCount }) => ({ city, totalCount, residentCount, travelerCount })) },
    topLaunches,
  };
}

const topSubjects = (subjects) => Object.entries(subjects).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12);

function emptyStats(weeks, students, team, subjects) {
  return {
    weeks,
    series: Object.fromEntries(['launches', 'launchUpdates', 'progressUpdates', 'asks', 'comments'].map((name) => [name, weeks.map(() => 0)])),
    members: { students, team, withPages: 0, activeLastMonth: 0 },
    subjects: topSubjects(subjects),
    asks: { open: Object.fromEntries(ASK_KINDS.map((kind) => [kind, 0])), resolved: 0 },
    network: { contacts: 0, contactCategories: Object.fromEntries(CATEGORIES.map((c) => [c, 0])), wishes: 0, wishesOpen: 0,
      wishCategories: Object.fromEntries(CATEGORIES.map((c) => [c, 0])) },
    radar: { nowCount: 0, cityCount: 0, tripCount: 0, cities: [] },
    topLaunches: [],
  };
}
