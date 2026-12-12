// SQS Catalog: a members-only directory.
//
// Nothing is served until the visitor signs in with Discord and Discord confirms
// they are a member of the server. The directory itself lives in Workers KV, never
// in this repository.

import { ageFor, attachAvatars, indexSnapshot, bylineIdentity, cleanAdditions, cleanHide, detailView, listView, listedMembers, memberProfile, ownEntryId, ownIntroLinks, ownRemovable, ownSummary, storedHide, versionOf } from './public-view.js';

import { groupedReads, readBatch } from './d1-reads.js';
import { InvalidDirectory, chosenSubjects, ensureCatalog, includeMessages, saveChosenSubjects, selectedMessagesQuery, updateDates, updatesFor, withChosenSubjects } from './catalog-storage.js';
import { subjectNames, subjectVersion } from './introduction-fields.js';
export { MatchRefresher } from './match-refresh.js';
import { wakeMatches } from './match-refresh.js';
import { originalRanking, overlayKey, unpackRanking } from './match-matrix.js';
import { baseDirectory } from './directory-store.js';
import { discordCommand } from './discord-command.js';
import { SECTIONS, changeProject, changeUpdate, createProject, pageFor, postUpdate, projectsFor, savePage } from './profiles.js';
import { MAX_SEARCH, changeLaunch, changeLaunchUpdate, createLaunch, launchFeed, launchFor, launchesBy, launchUpdates, profileLaunches, postLaunchUpdate, voteOnLaunch } from './launch-posts.js';
import { ASK_KINDS, asksFeed, changeAsk, createAsk } from './asks.js';
import { MAX_CITY, changeTrip, createTrip, normalizeCityKey, pacificIsoDay, radarFeed, saveStatus, statusAndTripsFor, statusesFor } from './radar.js';
import { latestWeekLabel, pacificTodayDate, sundayIssue, sundayWeekOf } from './sunday-log.js';
import { profileIndex } from './profile-identity.js';
import { commentsFor } from './comments.js';
import { validMemberId, withoutOmissions } from './omissions.js';
import { guestImagePath, guestImageRequest, memberImagePath, memberImageRequest, pictureRef, servePicture } from './image-proxy.js';
import { AVATAR_ROUTE, allAvatars, avatarAddress, avatarOwnerQuery, avatarPath, saveAvatar } from './member-avatars.js';
import { canOrganize, isModerator, rolesFor } from './roles.js';
import { REASONS, REPORT_KINDS, fileReport, moderate, moderationQueue, openReportCount } from './moderation.js';
import { organizerStats } from './organizer.js';
import { followingIds, followerIds, homeFeed, isFollowing, searchAll, setBookmark, setFollow } from './feed.js';
import { answerCoauthor, coauthorsOf, deleteVouch, dismissVouch, saveVouch, setCoauthor, vouchesFor } from './collab.js';
import { notHidden } from './moderation.js';
import { MAX_README, renderReadme, withProxiedImages } from './readme.js';
import { GUEST_KINDS, LINK_DAYS, MAX_COSIGNS, SHARE_KINDS, activeGuest, admitted, admittedGuestIds, approveGuest, cosignGuest,
  endGuestSessions, guestByToken, guestFor, guestList, guestMemberKey, guestSharing, makeSignInLink, nominateGuest, pendingGuestCount,
  redeemToken, removeGuest, saveGuestSharing, sharingRows, suspendGuest } from './guests.js';
import { OPENING_KINDS, answerReachout, closeOpening, createOpening, createReachout, interestOf, openingBoard, openingsOf, reachoutsFrom,
  reachoutsTo, retractReply, setInterest, withdrawReachout } from './guest-board.js';
import { hideStarter, starterFor } from './starter.js';
import { dismissChangelog, unseenChangelog } from './changelog.js';
import { CATEGORIES, WARMTHS, categoryCounts, changeContact, changeWish, contactMatchesWish, createContact, createIntroRequest,
  contactCountsFor, createWish, groupContacts, pendingInboxCount, requestsFor, updateIntroRequest, visibleContacts, visibleWishlist, wishlistPathsFor } from './network.js';

const SESSION_COOKIE = 'sqs_session';
const STATE_COOKIE = 'sqs_oauth_state';
const SESSION_SECONDS = 24 * 60 * 60; // Membership and role are re-checked when this runs out.
const DISCORD_API = 'https://discord.com/api/v10';
const REQUIRED = ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_GUILD_ID', 'SESSION_SECRET'];

// Sent with every response, and repeated in each page's robots tag.
const ROBOTS = 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate';

// Search engines, web archives and AI crawlers that say who they are get "Not found." for every
// address but robots.txt, so there is nothing to list, cache or archive even for the ones that
// ignore robots.txt and noindex. The second pattern catches the long tail ("Kagibot/1.0") and is
// case-sensitive so a phone model such as CUBOT is not mistaken for one. Discord's link-preview
// fetcher is let through so a pasted link still shows its card (it only sees the sign-in page).
// Archives that pose as an ordinary browser (archive.today does) cannot be told apart here; like
// anyone signed out, they only ever get the sign-in page.
const NAMED_CRAWLER = new RegExp([
  'googlebot', 'google-inspectiontool', 'googleother', 'storebot-google', 'adsbot-google', 'mediapartners-google',
  'bingbot', 'bingpreview', 'msnbot', 'adidxbot', 'slurp', 'duckduckbot', 'duckassistbot', 'baiduspider',
  'yandex\\.com/bots', 'sogou.*spider', 'applebot', 'petalbot', 'seznambot', 'qwantbot', 'qwantify', 'mojeekbot',
  'yeti/', 'coccocbot', 'teoma', 'ask jeeves', 'exabot', 'archive\\.org', 'ia_archiver', 'wayback', 'heritrix',
  'arquivo', 'archive\\.(?:today|is|ph|li|vn|fo|md)', 'ccbot', 'gptbot', 'chatgpt-user', 'oai-searchbot',
  'claudebot', 'claude-user', 'claude-searchbot', 'anthropic-ai', 'perplexitybot', 'perplexity-user', 'bytespider',
  'amazonbot', 'diffbot', 'youbot', 'cohere-ai', 'meta-external', 'facebookbot', 'imagesiftbot', 'timpibot',
  'semrushbot', 'ahrefsbot', 'mj12bot', 'dotbot', 'dataforseobot', 'blexbot',
].join('|'), 'i');
const SOME_CRAWLER = /[a-z](?:bot|crawler|spider)\/|\b(?:crawler|spider)\b/;
const isCrawler = (agent) => !/discordbot/i.test(agent) && (NAMED_CRAWLER.test(agent) || SOME_CRAWLER.test(agent));

export default {
  async fetch(request, env, ctx) {
    let response;
    try {
      response = await route(request, env, ctx);
    } catch (error) {
      if (error instanceof InvalidDirectory) {
        console.error('The directory or its removal records are unreadable.');
        response = json({ message: 'The directory is unavailable. Try again later.' }, 503);
      } else {
        console.error(error);
        response = new Response('Something went wrong.', { status: 500 });
      }
    }
    return withSecurityHeaders(response);
  },
  // Hourly Local upkeep.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(upkeep(env, controller.scheduledTime || Date.now()).catch((error) => console.error(error)));
  },
};


async function route(request, env, ctx) {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length || String(env.SESSION_SECRET).length < 32) {
    const problem = missing.length ? `missing ${missing.join(', ')}` : 'SESSION_SECRET is shorter than 32 characters';
    return new Response(`Not configured: ${problem}.`, { status: 500 });
  }
  const url = new URL(request.url);
  // Everything is read-only except saving additions and deliberately ending a session.
  const saving = request.method === 'POST'
    && ['/api/me', '/api/me/subjects', '/api/me/updates', '/api/me/page', '/api/me/projects', '/api/me/launches',
      '/api/me/readme-preview', '/api/me/network/contacts', '/api/me/network/wishlist', '/api/me/network/requests', '/api/me/asks', '/api/me/status', '/api/me/trips',
      '/api/me/reports', '/api/mod/actions', '/api/me/follows', '/api/me/bookmarks', '/api/me/coauthors', '/api/me/vouches',
      '/api/me/starter', '/api/me/changelog', '/api/me/guests', '/api/me/guest-sharing', '/api/guest/enter', '/api/guest/logout', '/api/guest/act'].includes(url.pathname);
  const updatingNetwork = ['PATCH', 'DELETE'].includes(request.method) ? /^\/api\/me\/network\/(contacts|wishlist)\/([1-9]\d{0,15})$/.exec(url.pathname) : null;
  const updatingIntro = request.method === 'PATCH' ? /^\/api\/me\/network\/requests\/([1-9]\d{0,15})$/.exec(url.pathname) : null;
  // One update, project, launch, launch update, ask/offer or trip of the member's own, changed or deleted.
  const updating = ['PATCH', 'DELETE'].includes(request.method) ? /^\/api\/me\/(updates|projects|launches|launch-updates|asks|trips)\/([1-9]\d{0,15})$/.exec(url.pathname) : null;
  // Something done to one launch: an upvote given or taken back, or an update added to it.
  const acting = request.method === 'POST' ? /^\/api\/me\/launches\/([1-9]\d{0,15})\/(vote|updates|coauthors)$/.exec(url.pathname) : null;
  const writingComment = ['POST', 'DELETE'].includes(request.method) && url.pathname === '/api/me/comments';
  const loggingOut = request.method === 'POST' && url.pathname === '/auth/logout';
  const interaction = request.method === 'POST' && url.pathname === '/discord/interactions';
  if (request.method !== 'GET' && !saving && !updating && !updatingNetwork && !updatingIntro && !acting && !writingComment && !loggingOut && !interaction) {
    return new Response('Method not allowed.', { status: 405 });
  }
  if (url.pathname !== '/robots.txt' && isCrawler(request.headers.get('User-Agent') || '')) {
    return new Response('Not found.', { status: 404 });
  }

  // Discord accepts only the exact redirect address registered for the app, so every local
  // alias is sent to the one name that gets registered: localhost.
  if (['127.0.0.1', '0.0.0.0', '[::1]'].includes(url.hostname)) {
    url.hostname = 'localhost';
    return redirect(url.toString());
  }
  // Everywhere but a developer's own machine, the site is only served over https.
  if (url.protocol === 'http:' && url.hostname !== 'localhost') {
    url.protocol = 'https:';
    return redirect(url.toString(), [], 308);
  }
  if (writingComment) return profileWrite(request, env, 'comment');
  if (updatingNetwork) return profileWrite(request, env, updatingNetwork[1] === 'contacts' ? 'contact' : 'wish', updatingNetwork[2]);
  if (updatingIntro) return profileWrite(request, env, 'intro-request', updatingIntro[1]);
  if (updating) return profileWrite(request, env, { updates: 'update', projects: 'project', launches: 'launch', 'launch-updates': 'launch-update', asks: 'ask', trips: 'trip' }[updating[1]], updating[2]);
  if (acting && acting[2] === 'coauthors') return coauthorInvite(request, env, Number(acting[1]));
  if (acting) return profileWrite(request, env, acting[2] === 'vote' ? 'vote' : 'new-launch-update', acting[1]);
  if (url.pathname.startsWith('/img/')) return image(request, env, ctx);
  if (url.pathname.startsWith('/gimg/')) return guestImage(request, env, ctx);
  const avatarAsked = AVATAR_ROUTE.exec(url.pathname);
  if (avatarAsked) return avatar(request, env, ctx, avatarAsked[1], avatarAsked[2]);
  const code = /^\/(catalog-client|catalog-posts|guest|index|home|launches|asks|profile|sunday|radar|network|guests|organizer)\.[a-f0-9]{20}\.(css|js)$/.exec(url.pathname);
  if (code) {
    if (code[1] !== 'guest' && !await readSession(request, env)
        && (!['catalog-client', 'catalog-posts'].includes(code[1]) || !await liveGuest(request, env))) return new Response(null, { status: 401 });
    const asset = await env.ASSETS.fetch(new URL(url.pathname, request.url));
    const type = code[2] === 'js' ? 'text/javascript' : 'text/css';
    return new Response(asset.body, { status: asset.status, headers: {
      'Content-Type': type + '; charset=utf-8',
      'Cache-Control': asset.ok ? 'private, max-age=31536000, immutable' : 'no-store',
    } });
  }
  switch (url.pathname) {
    case '/':
      return page(request, env, (await readSession(request, env)) ? '/index.html' : '/login.html');
    case '/embed.png':
      // The picture for link previews. Public, like the sign-in page it belongs to.
      return picture(request, env, '/embed.png');
    case '/api/directory':
      return directory(request, env);
    case '/api/entry':
      return entry(request, env);
    case '/profile':
      return page(request, env, (await readSession(request, env)) ? '/profile.html' : '/login.html');
    case '/launches':
      return page(request, env, (await readSession(request, env)) ? '/launches.html' : '/login.html');
    case '/times':
    case '/sunday':
      return page(request, env, (await readSession(request, env)) ? '/sunday.html' : '/login.html');
    case '/local':
    case '/radar':
      return page(request, env, (await readSession(request, env)) ? '/radar.html' : '/login.html');
    case '/network':
      return page(request, env, (await readSession(request, env)) ? '/network.html' : '/login.html');
    case '/asks':
      return page(request, env, (await readSession(request, env)) ? '/asks.html' : '/login.html');
    case '/organizer':
      return page(request, env, (await readSession(request, env)) ? '/organizer.html' : '/login.html');
    case '/feed':
    case '/home':
      return page(request, env, (await readSession(request, env)) ? '/home.html' : '/login.html');
    case '/guests':
      return page(request, env, (await readSession(request, env)) ? '/guests.html' : '/login.html');
    case '/guest':
      // The guests' own page. It holds nothing until a guest signs in with their link.
      return page(request, env, '/guest.html');
    case '/guest.js':
      return script(request, env, url.pathname);
    case '/catalog-client.js':
    case '/catalog-posts.js':
      // The guests' page draws READMEs with it too, for a guest whose session is live.
      if (!await readSession(request, env) && !await liveGuest(request, env)) return new Response(null, { status: 401 });
      return script(request, env, url.pathname);
    case '/guests.js':
    case '/profile.js':
    case '/launches.js':
    case '/network.js':
    case '/asks.js':
    case '/radar.js':
    case '/sunday.js':
    case '/organizer.js':
    case '/home.js':
      if (!await readSession(request, env)) return new Response(null, { status: 401 });
      return script(request, env, url.pathname);
    case '/comments.css':
    case '/nav.css':
    case '/identity.css': {
      if (!await readSession(request, env) && !await liveGuest(request, env)) return new Response(null, { status: 401 });
      const asset = await env.ASSETS.fetch(new URL(url.pathname, request.url));
      return new Response(asset.body, { status: asset.status, headers: { 'Content-Type': 'text/css; charset=utf-8' } });
    }
    case '/api/comments':
      return readComments(request, env);
    case '/api/organizer':
      return organizer(request, env);
    case '/api/me/nav':
      return navigation(request, env);
    case '/api/feed':
    case '/api/home':
      return home(request, env);
    case '/api/search':
      return search(request, env);
    case '/api/me/starter':
      return starter(request, env, saving);
    case '/api/me/changelog':
      return saving ? changelogDismiss(request, env) : new Response(null, { status: 405 });
    case '/api/guests':
      return guestsPage(request, env);
    case '/api/me/guests':
      return saving ? guestAction(request, env) : new Response(null, { status: 405 });
    case '/api/me/guest-sharing':
      return saving ? saveSharing(request, env) : new Response(null, { status: 405 });
    case '/api/guest/enter':
      return saving ? guestEnter(request, env, url) : new Response(null, { status: 405 });
    case '/api/guest/logout':
      return saving ? guestLogout(request, env, url) : new Response(null, { status: 405 });
    case '/api/guest/act':
      return saving ? guestAct(request, env) : new Response(null, { status: 405 });
    case '/api/guest/me':
      return guestMe(request, env);
    case '/api/guest/view':
      return guestView(request, env);
    case '/api/guest/item':
      return guestItem(request, env);
    case '/api/me/follows':
      return saving ? follow(request, env) : followList(request, env);
    case '/api/me/bookmarks':
      return saving ? bookmark(request, env) : home(request, env, 'saved');
    case '/api/me/coauthors':
      return saving ? coauthorAnswer(request, env) : new Response(null, { status: 405 });
    case '/api/me/vouches':
      return saving ? vouch(request, env) : new Response(null, { status: 405 });
    case '/api/me/reports':
      return saving ? report(request, env) : new Response(null, { status: 405 });
    case '/api/mod/actions':
      return saving ? modAction(request, env) : new Response(null, { status: 405 });
    case '/api/profile':
      return profile(request, env);
    case '/api/launches':
      return launches(request, env);
    case '/api/launch':
      return launch(request, env);
    case '/api/network':
      return networkDirectory(request, env);
    case '/api/network/wishlist':
      return networkWishlist(request, env);
    case '/api/network/requests':
      return networkRequests(request, env);
    case '/api/me/network/contacts':
      return saving ? profileWrite(request, env, 'new-contact') : new Response(null, { status: 405 });
    case '/api/me/network/wishlist':
      return saving ? profileWrite(request, env, 'new-wish') : new Response(null, { status: 405 });
    case '/api/me/network/requests':
      return saving ? profileWrite(request, env, 'new-intro-request') : new Response(null, { status: 405 });
    case '/api/asks':
      return asks(request, env);
    case '/api/times':
    case '/api/sunday':
      return sunday(request, env);
    case '/api/me/launches':
      return saving ? profileWrite(request, env, 'new-launch') : new Response(null, { status: 405 });
    case '/api/me/asks':
      return saving ? profileWrite(request, env, 'new-ask') : new Response(null, { status: 405 });
    case '/api/radar':
      return radar(request, env);
    case '/api/me/status':
      return saving ? profileWrite(request, env, 'status') : new Response(null, { status: 405 });
    case '/api/me/trips':
      return saving ? profileWrite(request, env, 'new-trip') : new Response(null, { status: 405 });
    case '/api/me/page':
      return saving ? profileWrite(request, env, 'page') : new Response(null, { status: 405 });
    case '/api/me/readme-preview':
      return saving ? profileWrite(request, env, 'preview') : new Response(null, { status: 405 });
    case '/api/me/projects':
      return saving ? profileWrite(request, env, 'new-project') : new Response(null, { status: 405 });
    case '/api/me':
      return saving ? saveMine(request, env) : new Response('Method not allowed.', { status: 405 });
    case '/api/me/subjects':
      return saving ? saveSubjects(request, env) : new Response('Method not allowed.', { status: 405 });
    case '/api/me/updates':
      return saving ? profileWrite(request, env, 'post') : new Response(null, { status: 405 });
    case '/discord/interactions':
      return interaction ? discordCommand(request, env, baseDirectory, database, limitedText, ctx) : new Response(null, { status: 405 });
    case '/privacy':
      // Readable without signing in, so people can see it before they do.
      return page(request, env, '/privacy.html');
    case '/auth/login':
      return login(url, env);
    case '/auth/callback':
      return callback(request, url, env);
    case '/auth/logout':
      return loggingOut ? logout(request, env, url) : new Response('Method not allowed.', { status: 405 });
    case '/robots.txt':
      // Crawlers cannot get past sign-in anyway; this tells the polite ones not to try. Discord's
      // link-preview fetcher is let in so a pasted link can show its card (it only ever sees the
      // sign-in page). The big search engines are let in on purpose: one kept out by robots.txt
      // can still list the bare address if it is linked somewhere public, while one let in gets
      // "Not found." and noindex everywhere, so it drops the address altogether.
      return new Response('User-agent: Discordbot\nUser-agent: Googlebot\nUser-agent: Bingbot\nUser-agent: DuckDuckBot\n' +
        'User-agent: Applebot\nUser-agent: YandexBot\nAllow: /\n\nUser-agent: *\nDisallow: /\n', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    default:
      return new Response('Not found.', { status: 404 });
  }
}

// ---------- pages and data ----------

async function page(request, env, path) {
  const asset = await env.ASSETS.fetch(new URL(path, request.url));
  // Link-preview tags need full addresses, so the page says __ORIGIN__ and gets this site's own.
  const nonce = randomToken();
  const html = (await asset.text()).replaceAll('__ORIGIN__', new URL(request.url).origin)
    .replace(/<script(?=[\s>])/g, '<script nonce="' + nonce + '"');
  return new Response(html, {
    status: asset.status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': contentSecurityPolicy(nonce) },
  });
}

async function picture(request, env, path) {
  const asset = await env.ASSETS.fetch(new URL(path, request.url));
  return new Response(asset.body, { status: asset.status, headers: { 'Content-Type': 'image/png' } });
}

async function script(request, env, path) {
  const asset = await env.ASSETS.fetch(new URL(path, request.url));
  return new Response(asset.body, { status: asset.status, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
}

// Both data routes share the same three checks, in this order.
async function allow(request, env, limiter, what) {
  const session = await readSession(request, env);
  if (!session) return { refusal: json({ error: 'sign_in_required' }, 401) };

  // Only the catalog page's own request is answered: not the address typed into a browser,
  // not another site, and not a script that has not bothered to imitate the page.
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  const origin = request.headers.get('Origin');
  if (request.headers.get('X-Catalog-Page') !== '1' || (fetchSite && fetchSite !== 'same-origin')
      || (origin && origin !== new URL(request.url).origin)) {
    return { refusal: json({ error: 'page_only' }, 403) };
  }

  // Each member gets an allowance per minute. Going over it is the one thing logged about a
  // visitor, so that a scraper can be traced to a Discord account.
  if (limiter) {
    const { success } = await limiter.limit({ key: `${what}:${session.id || 'unknown'}` });
    if (!success) {
      console.log(`Rate limit reached by Discord user ${session.id || 'unknown'} (${what})`);
      return { refusal: json({ error: 'slow_down' }, 429, { 'Retry-After': '60' }) };
    }
  }
  // What is being asked for travels in a header, not in the address, so searches and the entries
  // someone opens never show up in anything that records addresses.
  const asked = new URLSearchParams(request.headers.get('X-Catalog-Query') || '');
  const viewer = { id: session.id, username: session.name };
  // Start optional navigation reads while the requested page loads its
  // roster. A missing changelog must not make the rest of the page fail.
  if (request.method === 'GET' && request.headers.get('X-Catalog-Start') === '1' && env.DB) {
    const organizer = canOrganize(viewer.id, rolesFor(env));
    const nav = groupedReads(env.DB);
    viewer.initial = {
      organizer,
      reports: organizer ? openReportCount(nav).catch(() => 0) : 0,
      changelog: unseenChangelog(nav, viewer.id).catch(() => null),
    };
  }
  return { viewer, asked };
}

// A member's first read can supply the same navigation as /api/me/nav.
// A missing entry may still have a retained page. Let the dedicated route
// resolve that uncommon case and any failed first read.
async function pageData(viewer, doc, data) {
  if (!viewer.initial) return json(data);
  const ownId = !doc.demo && ownEntryId(doc, viewer);
  const excluded = [viewer.id, viewer.username].some(id => doc.optOut?.includes(id));
  if (!ownId && !excluded && !doc.demo) return json(data);
  const { organizer, reports, changelog } = viewer.initial;
  const keys = ownId && await profileIndex(doc, [ownId]);
  data.navigation = {
    canUse: Boolean(ownId), myPage: ownId ? '/profile#' + keys.byMember.get(ownId) : null,
    organizer, openReports: await reports, changelog: excluded || doc.demo ? null : await changelog,
  };
  return json(data);
}

let selectedDirectory;
async function ownerDirectory(request, env, viewer) {
  const base = await storedDirectory(request, env);
  const { doc } = base;
  if (doc.demo || ownEntryId(doc, viewer) || !env.DB || [viewer.id, viewer.username].some(id => doc.optOut?.includes(id))) return base;
  const db = env.DB;
  const retained = await db.prepare(`WITH self(id) AS (SELECT ?)
    SELECT 1 AS retained FROM self WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = self.id)
    AND (EXISTS (SELECT 1 FROM additions WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM network_contacts WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM network_wishlist WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM intro_requests WHERE requester_id = self.id OR connector_id = self.id)
      OR EXISTS (SELECT 1 FROM member_asks WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM member_status WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM member_trips WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM follows WHERE follower_id = self.id)
      OR EXISTS (SELECT 1 FROM bookmarks WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM vouches WHERE voucher_id = self.id OR vouchee_id = self.id)
      OR EXISTS (SELECT 1 FROM launch_coauthors WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM member_launches WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM member_projects WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM profile_updates WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM member_pages WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM guest_sharing WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM guest_cosigns WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM guest_reachouts WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM opening_interest WHERE member_id = self.id)
      OR EXISTS (SELECT 1 FROM starter_hidden WHERE member_id = self.id))`).bind(viewer.id).first();
  if (!retained) return base;
  const self = { id: viewer.id, name: viewer.username, discord: viewer.username, subjects: [] };
  return { ...base, canonicalDoc: doc, doc: { ...doc, students: [...doc.students, self] } };
}

async function storedDirectory(request, env) {
  return (await currentRoster(request, env, false))[0];
}

const removalsQuery = "SELECT member_id, hide FROM additions WHERE hide != '[]' OR hide IS NULL";

function directoryAndChoices(request, env, viewerId) {
  return currentRoster(request, env, true, viewerId);
}

// A warm isolate can ask D1 for the revision and KV for its digest in
// parallel. Use the small D1 snapshot only for the exact same base. On
// either change discard it, including all privacy choices and rankings.
async function currentRoster(request, env, choices, viewerId = null) {
  const previous = selectedDirectory && selectedDirectory.db === env.DB ? selectedDirectory : null;
  const current = baseDirectory(request, env);
  const check = previous && readRoster(previous.base, env.DB, choices, viewerId, false)
    .then(batch => ({ batch }), error => ({ error }));
  const base = await current;
  if (base.doc.demo) return [base, choices && await hiddenChoices(env)];
  const db = await database(env);
  if (!db.batch) return [(await rosterSnapshot(base, db))[0], choices && await hiddenChoices(env)];
  const warm = previous?.base === base && await check;
  try {
    if (warm?.error) throw warm.error;
    return await rosterSnapshot(base, db, choices, viewerId, previous, warm?.batch);
  } catch (error) {
    if (!choices || error instanceof InvalidDirectory) throw error;
    // Missing choices never mean consent. Every other input still has to succeed.
    console.error('Could not read the directory with removal choices. Hiding removable fields.');
    return [(await rosterSnapshot(base, db, false, viewerId))[0], null];
  }
}

async function readRoster(base, db, choices, viewerId, full) {
  return readBatch(db, [
    viewerId ? db.prepare(`SELECT value AS stamp, items AS ranking, directory = ? AS relative,
      (SELECT value FROM catalog_meta WHERE key = 'match_generation') AS generation
      FROM catalog_meta LEFT JOIN member_matches ON member_id = ? AND directory IN (?, ?)
      WHERE key = 'roster_revision'`).bind(overlayKey(base.fingerprint), viewerId, base.fingerprint, overlayKey(base.fingerprint))
      : db.prepare(`SELECT value AS stamp, (SELECT value FROM catalog_meta WHERE key = 'match_generation') AS generation
        FROM catalog_meta WHERE key = 'roster_revision'`),
    ...(choices ? [db.prepare(removalsQuery)] : []),
    ...(full ? [
      db.prepare(selectedMessagesQuery),
      db.prepare(`SELECT member_id, subjects, revision, 0 AS omitted FROM member_subjects
        UNION ALL SELECT member_id, NULL, NULL, 1 FROM catalog_omissions ORDER BY member_id`),
    ] : []),
  ]);
}

async function rosterSnapshot(base, db, choices = false, viewerId = null, previous = null, batch = null) {
  if (!db.batch) {
    const [messages, omissions, subjects] = await readBatch(db, [
      db.prepare(selectedMessagesQuery),
      db.prepare('SELECT member_id FROM catalog_omissions ORDER BY member_id'),
      db.prepare('SELECT member_id, subjects, revision FROM member_subjects ORDER BY member_id'),
    ]);
    return [mergeRoster(base, messages.results, omissions.results, subjects.results)];
  }
  let value;
  if (batch && batch[0].results[0]?.stamp === previous.stamp) {
    value = previous.value;
  } else {
    batch = await readRoster(base, db, choices, viewerId, true);
    const stamp = batch[0].results[0]?.stamp;
    if (!/^[a-f0-9]{32}$/.test(stamp)) throw new InvalidDirectory();
    const messages = batch.at(-2).results, overrides = batch.at(-1).results;
    value = mergeRoster(base, messages, overrides.filter(r => r.omitted), overrides.filter(r => !r.omitted));
    selectedDirectory = { db, base, stamp, value };
  }
  const row = batch[0].results[0];
  const hidden = choices && batch[1];
  const version = row.generation ? value.version + '-' + row.generation.slice(0, 12) : value.version;
  // A position refers to the immutable bulk list, before any roster edits.
  if (row.relative) base.rankingOwners ??= new Map(base.doc.students.map(person => [person.id, person]));
  const original = row.relative && originalRanking(base.doc, viewerId, base.rankingOwners);
  return [{ ...value, version, ranking: row.ranking ? unpackRanking(row.ranking, original) : null }, hidden && choicesFrom(hidden)];
}

function mergeRoster(base, messages, omissions, chosen) {
  if (!messages.length && !omissions.length && !chosen.length) return base;
  if (omissions.some(row => !validMemberId(row?.member_id))) throw new InvalidDirectory();
  const ids = omissions.map(row => row.member_id);
  const doc = withChosenSubjects(includeMessages(withoutOmissions(base.doc, ids), messages), chosenSubjects(chosen));
  const subjectRevisions = new Map(chosen.map(row => [row.member_id, Number(row.revision)]));
  const records = JSON.stringify([messages, ids, chosen]);
  return { version: base.version + '-' + versionOf(records), doc: indexSnapshot(doc), subjectRevisions };
}

// ---------- what members add to their own entries ----------
//
// Links and contact details a member adds themselves live in a small D1 table, one row per member,
// apart from the directory. A sync of the directory never touches them, and two members saving at
// the same moment cannot overwrite each other. Nothing about when or how often someone edits is kept.

const readyDatabases = new WeakMap();
async function database(env) {
  if (!env.DB) throw new Error('D1 is not configured.');
  let ready = readyDatabases.get(env.DB);
  if (!ready) {
    ready = ensureCatalog(env.DB);
    readyDatabases.set(env.DB, ready);
    ready.catch(() => readyDatabases.delete(env.DB));
  }
  await ready;
  return env.DB;
}

function storedAdditions(text, field) {
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list) && list.every(item => (field === 'url' && typeof item === 'string') ||
        (typeof item?.[field] === 'string' && (item.label == null || typeof item.label === 'string')))) return list;
  } catch { /* omit just this field */ }
  return [];
}

// What the given members added, as a Map of Discord id -> { links, contact }. If the store cannot
// be read, entries are shown without additions rather than not at all.
async function additionsFor(db, memberIds) {
  const found = new Map();
  if (!db || !memberIds.length) return found;
  try {
    const { results } = await db.prepare(`SELECT member_id, links, contact, revision, hide FROM additions WHERE member_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(memberIds)).all();
    for (const row of results || []) {
      const links = storedAdditions(row.links, 'url');
      const contact = storedAdditions(row.contact, 'value');
      found.set(row.member_id, { links, contact, revision: Number(row.revision) || 1, hide: storedHide(row.hide) });
    }
  } catch (error) {
    console.error('Could not read members\' additions:', error);
  }
  return found;
}

// Who has removed their age, school year or location: a Map of Discord id -> kinds removed.
// Unlike additions, this fails closed. If it cannot be read the answer is null, and the view then
// hides all of those for everyone rather than show one that somebody turned off.
function choicesFrom({ results, success }) {
  if (success === false || !Array.isArray(results)) return null;
  const found = new Map();
  for (const row of results) {
    if (!validMemberId(row?.member_id)) return null;
    found.set(row.member_id, storedHide(row.hide));
  }
  return found;
}

async function hiddenChoices(env) {
  if (!env.DB) return new Map();
  try {
    // A lookup by exact ID alone cannot detect a padded or otherwise
    // unidentifiable removal record, including on guest pages.
    return choicesFrom(await env.DB.prepare(removalsQuery).all());
  } catch (error) {
    console.error('Could not read what members hide; hiding every age, school year and location for this request:', error);
    return null;
  }
}

async function sharedProfileUrls(db, identities, memberIds) {
  const urls = new Map();
  if (!db || !memberIds.length) return urls;
  const { results } = await db.prepare(`SELECT value AS member_id FROM json_each(?) ids
    WHERE NOT EXISTS (SELECT 1 FROM member_pages WHERE member_id = ids.value AND visibility IS NOT 'sqs')
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ids.value)`).bind(JSON.stringify(memberIds)).all();
  for (const { member_id } of results) {
    const key = identities.byMember.get(member_id);
    if (key) urls.set(member_id, '/profile#' + key);
  }
  return urls;
}

// One page of summaries: who matches the search, in the order asked for.
async function directory(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;

  const [{ version, doc, subjectRevisions, ranking }, choices] = await directoryAndChoices(request, env, viewer.id);
  const roles = rolesFor(env);
  const list = listView(doc, viewer, {
    q: asked.get('q'),
    subject: asked.get('s'),
    sort: asked.get('sort'),
    page: asked.get('page'),
  }, choices, roles, ranking);
  const ids = [...list.memberIds, ...list.teamIds];
  const db = groupedReads(env.DB);
  const ownId = ownEntryId(doc, viewer);
  const canEdit = Boolean(db && ownId);
  const organizing = canOrganize(viewer.id, roles);
  const identities = await profileIndex(doc, ownId ? [...ids, ownId] : ids);
  const [additions, avatars, shared, dates, counts, statuses, followRows, openReports] = await Promise.all([
    additionsFor(db, ids),
    avatarPaths(doc, db, ids, identities),
    sharedProfileUrls(db, identities, ids),
    updateDates(db, ids, ownId).catch(() => { console.error('Could not load progress update dates.'); return null; }),
    db && !doc.demo ? contactCountsFor(db, ids, ownId).catch(() => new Map()) : new Map(),
    db && !doc.demo ? statusesFor(db, ids, ownId).catch(() => new Map()) : new Map(),
    canEdit && !doc.demo && ids.length ? db.prepare(`SELECT followee_id FROM follows WHERE follower_id = ?
      AND followee_id IN (SELECT value FROM json_each(?))`).bind(ownId, JSON.stringify(ids)).all().catch(() => null) : null,
    viewer.initial?.reports ?? (organizing && isModerator(viewer.id, roles) && db ? openReportCount(db).catch(() => 0) : 0),
  ]);
  const following = followRows && new Set(followRows.results.map(row => row.followee_id));
  const page = list.build(additions, avatars);
  [...page.entries, ...page.team].forEach((person, i) => {
    const id = ids[i];
    const url = shared.get(id);
    if (url) person.catalogProfileUrl = url;
    if (!dates) person.more = true;
    else if (dates.get(id)?.length) person.updateDates = dates.get(id);
    if (counts.get(id) > 0) person.networkContactCount = counts.get(id);
    if (statuses.has(id)) person.now = statuses.get(id);
    if (following && !person.you && id !== ownId && url) {
      person.profileKey = identities.byMember.get(id);
      person.following = following.has(id);
    }
    if (canEdit && !doc.demo && person.you) person.subjectRevision = subjectRevisions?.get(id) || 0;
  });
  const editProfileUrl = canEdit && !doc.demo ? '/profile#' + identities.byMember.get(ownId) : null;
  // Bundled clients already have this exact list. Older tabs and the
  // source preview continue to receive the full set from the server.
  const subjectChoices = canEdit && !doc.demo ? (asked.get('tags') === subjectVersion || subjectNames) : null;
  return pageData(viewer, doc, { version, canEdit, editProfileUrl, subjectChoices, ...(organizing ? { organizer: true, openReports } : {}), ...page });
}

async function resolveProfile(doc, key) {
  if (!/^[0-9a-f]{64}$/.test(key || '')) return null;
  return (await profileIndex(doc)).byKey.get(key) || null;
}

// A member's page: who they are, their README, their projects, their launches, and their
// introduction with the updates they have added to it. The page has its own switch: set to
// "only me", everything the member wrote on it is kept from other members, while their entry in
// the directory stays as it was.
async function profile(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  const unavailable = () => json({ message: 'This profile is unavailable.' }, 404);
  const context = await readerContext(request, env, viewer);
  const { doc, db, members, identities, ownId } = context;
  const memberId = identities.byKey.get(asked.get('key'));
  if (!memberId || !members.has(memberId)) return unavailable();
  const [additions, choices, omitted, page, hidden] = await Promise.all([
    additionsFor(db, [memberId]),
    hiddenChoices({ DB: db }),
    db && db.prepare('SELECT member_id FROM catalog_omissions WHERE member_id = ?').bind(memberId).first(),
    db && pageFor(db, memberId),
    db && db.prepare("SELECT 1 AS hidden FROM moderation_hides WHERE kind = 'page' AND target_id = ?").bind(memberId).first(),
  ]);
  if (omitted) return unavailable();
  const person = memberProfile(doc, viewer, memberId, choices, additions.get(memberId), rolesFor(env));
  if (!person) return unavailable();
  if (!db) return json({ person, canEdit: false, page: { tree: [], layout: [...SECTIONS] }, projects: [], launches: [], updates: [], status: null, trips: [] });

  const own = Boolean(person.you);
  const shown = own || page.visibility !== 'private';
  const ownerKey = identities.byMember.get(memberId);
  // Do not fetch private sections for other readers. Only the author sees a hidden README.
  const [tree, counts, live, projects, { launches: lines, contributors }, rows, updates, following] = await Promise.all([
    shown && (own || !hidden) && ownerKey ? proxied(page.tree, env, { owner: ownerKey, kind: 'page' }) : [],
    shown ? contactCountsFor(db, [memberId], own ? memberId : null).catch(() => new Map()) : new Map(),
    shown ? statusAndTripsFor(db, memberId, own) : { status: null, trips: [] },
    shown ? projectsFor(db, memberId) : [],
    shown ? profileLaunches(db, memberId, ownId) : { launches: [], contributors: new Map() },
    shown ? vouchesFor(db, memberId, ownId) : [],
    shown ? updatesFor(db, memberId, own) : [],
    shown ? followState(context, memberId, own) : {},
  ]);
  const authored = lines.filter(row => row.memberId === memberId).map(({ memberId, ...line }) => line);
  const others = lines.filter(row => row.memberId !== memberId && members.has(row.memberId))
    .map(({ memberId: author, revision, voted, ...line }) => ({ ...line, coauthored: true, author: members.get(author).name }));
  const launches = [...authored, ...others];
  const writers = rows.filter(row => members.has(row.memberId));
  const ids = new Set([memberId, ...writers.map(row => row.memberId), ...coauthorIds(contributors)]);
  const { byline, shared, avatars } = await presentationFor(context, ids);
  if (avatars.has(memberId)) person.avatar = avatars.get(memberId);
  const vouches = writers.map(({ memberId: writer, ...row }) => ({ ...row, ...byline(writer), ...(writer === ownId ? { you: true } : {}) }));
  return pageData(viewer, doc, {
    person,
    canEdit: own && !doc.demo,
    page: own ? { tree, layout: page.layout, readme: page.readme, visibility: page.visibility, revision: page.revision, ...(hidden ? { hidden: true } : {}) } : { tree, layout: page.layout },
    projects,
    launches: withCoauthors(launches, contributors, context, shared),
    vouches,
    ...(shown ? { canVouch: Boolean(ownId && !own), ...(own ? { canDismiss: true } : {}) } : {}),
    updates,
    ...(shown ? { networkContactCount: counts.get(memberId) || 0 } : {}),
    status: live.status,
    trips: live.trips,
    ...following,
  });
}

async function followState({ db, ownId, members }, memberId, own) {
  if (!ownId) return {};
  if (own) {
    const [followers, following] = await Promise.all([followerIds(db, memberId), followingIds(db, memberId)]);
    return {
      followers: followers.filter((id) => members.has(id)).length,
      followingCount: [...following].filter((id) => members.has(id)).length,
    };
  }
  return { following: await isFollowing(db, ownId, memberId) };
}

async function readComments(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'This discussion is unavailable.' }, 404);
  const { doc } = await ownerDirectory(request, env, viewer);
  const members = listedMembers(doc, viewer, rolesFor(env));
  const db = groupedReads(env.DB);
  const { status, ...result } = await commentsFor(db, members,
    doc.demo ? null : ownEntryId(doc, viewer), viewer.username, 'GET', Object.fromEntries(asked), {
      loadAuthors: async ids => attachAvatars(members, await avatarPaths(doc, db, ids)),
    });
  return json(result, status);
}

// ---------- who someone is: role flairs and Discord profile pictures ----------

// Map of member ID -> the page's address for their profile picture, for listed members who have one.
async function avatarPaths(doc, db, ids = null, identities = null) {
  const paths = new Map();
  if (!db || doc.demo || ids?.length === 0) return paths;
  const hashes = await allAvatars(db, ids).catch(() => new Map());
  identities ||= await profileIndex(doc, hashes.keys());
  for (const [id, hash] of hashes) {
    const key = identities.byMember.get(id);
    if (key) paths.set(id, avatarPath(key, hash));
  }
  return paths;
}

// Byline fields for everyone listed, with their flair and picture.
async function membersFor(doc, viewer, env, ids = null) {
  return listedMembers(doc, viewer, rolesFor(env), await avatarPaths(doc, env.DB, ids));
}

// A member's Discord profile picture, fetched through the image proxy. Only for signed-in members
// with a live unrevoked session, and only a listed member's current picture.
async function avatar(request, env, ctx, key, hash) {
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  // Verify the signature before the read, then check the current avatar,
  // omissions and revocation in one database snapshot.
  const { session, rows } = await sessionRead(request, env, db => avatarOwnerQuery(db, key, hash));
  if (!session) return new Response(null, { status: 401 });
  if (!env.DB) return new Response(null, { status: 404 });
  const limiter = env.IMAGE_LIMITER;
  if (limiter && !(await limiter.limit({ key: 'image:' + (session.id || 'unknown') })).success) {
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  }
  const memberId = rows?.[0]?.member_id;
  if (!memberId) return new Response(null, { status: 404 });
  const address = avatarAddress(memberId, hash, request.headers.get('Accept') || '');
  const options = { ctx, cacheControl: 'no-store', signal: AbortSignal.timeout(10000) };
  const picture = await servePicture(request, address, options);
  if (picture.status !== 502 || !address.includes('.webp?') || options.signal.aborted) return picture;
  return servePicture(request, avatarAddress(memberId, hash), options);
}

// ---------- reports, moderation and the organizer view ----------

async function readJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return { problem: json({ message: 'Send it as JSON.' }, 415) };
  const raw = await limitedText(request, 8 * 1024);
  if (raw === null) return { problem: json({ message: 'That is too much to send.' }, 413) };
  try {
    const input = JSON.parse(raw);
    if (input && typeof input === 'object' && !Array.isArray(input)) return { input };
  } catch { /* answered below */ }
  return { problem: json({ message: 'Could not read that.' }, 400) };
}

// A page is reported and moderated by its page key, never by the member's Discord ID.
async function withPageMember(doc, input) {
  if (input.kind !== 'page') return input;
  const memberId = await resolveProfile(doc, String(input.id || ''));
  return memberId ? { ...input, id: memberId } : { ...input, id: null };
}

// Any signed-in member can report a post. Who sent a report is kept for counting each member once
// and for erasure; moderators are never shown it.
async function report(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Reporting is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await storedDirectory(request, env);
  if (doc.demo) return json({ message: 'Demo entries cannot be reported.' }, 403);
  const { status, ...body } = await fileReport(await database(env), viewer.id, await withPageMember(doc, input), Date.now(), listedMembers(doc, viewer, rolesFor(env)));
  return json(body, status);
}

// Where a moderator can see a post, and whose it is, from the server's own records.
function describer(doc, members, identities) {
  const profileOf = (memberId) => (identities.byMember.has(memberId) ? '/profile#' + identities.byMember.get(memberId) : null);
  return (target) => {
    const author = members.get(target.owner)?.name || 'Someone no longer listed';
    let url = null;
    if (target.kind === 'launch' || target.kind === 'launch-update') url = '/launches#' + target.launchId;
    else if (target.kind === 'comment') url = target.launchId ? '/launches#' + target.launchId + '-comments' : profileOf(target.pageOwner);
    else if (target.kind === 'update' || target.kind === 'page') url = profileOf(target.owner);
    else if (target.kind === 'vouch') url = profileOf(target.pageOwner);
    else if (target.kind === 'guest-reachout') return { author: target.guestName || 'A guest', url: '/guests#requests' };
    else if (target.kind === 'guest-opening') return { author: target.guestName || 'A guest', url: '/guests#board' };
    else url = '/asks';
    return { author, ...(url ? { url } : {}) };
  };
}

// The organizer view: community totals for staff and moderators, and the report queue for moderators.
async function organizer(request, env) {
  const { refusal, viewer } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const roles = rolesFor(env);
  if (!canOrganize(viewer.id, roles)) return json({ message: 'The organizer view is for Academy staff and moderators.' }, 403);
  const { doc } = await storedDirectory(request, env);
  const members = listedMembers(doc, viewer, roles);
  const db = !doc.demo && env.DB;
  const moderator = isModerator(viewer.id, roles);
  const identities = moderator && db ? await profileIndex(doc) : null;
  const [stats, queue] = await Promise.all([
    organizerStats(db, members).catch(error => { console.error('Organizer statistics unavailable', error); return null; }),
    moderator && db ? moderationQueue(db, describer(doc, members, identities)) : null,
  ]);
  const statsFlag = stats ? {} : { statsError: true };
  if (!queue) return pageData(viewer, doc, { stats, ...statsFlag, moderator, reasons: REASONS });
  // Posts are named to the page by kind and number; a README by its page key.
  const keyed = (item) => (item.kind === 'page' ? { ...item, id: identities.byMember.get(item.id) || '' } : item);
  const actorName = (id) => members.get(id)?.name || roles.get(id)?.flair || 'A moderator';
  return pageData(viewer, doc, {
    stats, ...statsFlag, moderator, reasons: REASONS, kinds: REPORT_KINDS,
    reports: queue.reports.map(keyed),
    hidden: queue.hidden.map(keyed),
    log: queue.log.map(({ actor_id, target_id, id, ...row }) => keyed({ ...row, id: target_id, logId: id, actor: actorName(actor_id) })),
  });
}

async function modAction(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!isModerator(viewer.id, rolesFor(env))) return json({ message: 'Only moderators can do that.' }, 403);
  if (!env.DB) return json({ message: 'Moderation is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await storedDirectory(request, env);
  const { status, ...body } = await moderate(await database(env), viewer.id, await withPageMember(doc, input));
  return json(body, status);
}

// ---------- home feed, search, follows and saved posts ----------

// Name, flair, picture and page link for each post's author, as on the launches and asks pages.
function bylineMaker(members, shared) {
  return (memberId) => {
    const member = members.get(memberId);
    return {
      author: member.name,
      authorDiscord: member.discord,
      ...bylineIdentity(member),
      ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    };
  };
}

// Where a feed line leads: the launch, the asks board, or the author's page.
function feedLine({ memberId, ...item }, byline, ownId) {
  const by = byline(memberId);
  const url = item.type === 'launch' ? '/launches#' + item.id
    : item.type === 'launch-update' ? '/launches#' + item.launchId
      : item.type === 'ask' ? '/asks'
        : by.profileUrl || null;
  return { ...item, ...by, ...(url ? { url } : {}), ...(memberId === ownId ? { you: true } : {}) };
}

async function readerDirectory(request, env, viewer) {
  const { doc, canonicalDoc = doc } = await ownerDirectory(request, env, viewer);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  return { doc, canonicalDoc, ownId, db: env.DB };
}

async function readerContext(request, env, viewer) {
  const reader = await readerDirectory(request, env, viewer);
  const members = listedMembers(reader.doc, viewer, rolesFor(env));
  return { ...reader, db: groupedReads(reader.db), members, identities: await profileIndex(reader.doc) };
}

// Only enrich bylines that the response needs. The member map belongs to this
// request, unlike the shared document and profile key index.
async function presentationFor({ doc, db, members, identities }, ids = members.keys()) {
  const wanted = [...new Set(ids)].filter(id => members.has(id));
  const [avatars, shared] = await Promise.all([
    avatarPaths(doc, db, wanted, identities),
    sharedProfileUrls(db, identities, wanted),
  ]);
  attachAvatars(members, avatars);
  return { avatars, shared, byline: bylineMaker(members, shared) };
}

// The home feed: everyone's posts, the posts of members the reader follows, or the reader's saved posts.
async function home(request, env, defaultScope = null) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ items: [], next: null, scope: 'all', canFollow: false, following: 0, starter: null });
  const context = await readerContext(request, env, viewer);
  const { ownId, db, members, identities } = context;
  const scope = defaultScope || asked.get('scope') || 'all';
  const first = scope === 'all' && !asked.get('next') && ownId;
  const [{ status, ...result }, follows, steps, latest] = await Promise.all([
    homeFeed(db, ownId, members, { scope, next: asked.get('next') }),
    ownId ? followingIds(db, ownId) : null,
    first ? starterFor(db, ownId, '/profile#' + identities.byMember.get(ownId)) : null,
    viewer.initial ? latestWeekLabel(db, ownId, members).catch(() => null) : undefined,
  ]);
  if (status !== 200) return json(result, status);
  const following = follows?.size || 0;
  const { byline } = await presentationFor(context, result.items.map(item => item.memberId));
  return pageData(viewer, context.doc, { items: result.items.map((item) => feedLine(item, byline, ownId)), next: result.next, scope, canFollow: Boolean(ownId), following, starter: steps, latest });
}

// The starter checklist on Home (GET), or hiding it or showing it again (POST { hide: boolean }).
async function starter(request, env, saving) {
  const { refusal, viewer } = await allow(request, env, saving ? env.DETAIL_LIMITER : env.RATE_LIMITER, saving ? 'edit' : 'list');
  if (refusal) return refusal;
  if (!env.DB) return saving ? json({ message: 'Saving is unavailable.' }, 503) : json({ starter: null });
  const { ownId, db, doc } = await readerDirectory(request, env, viewer);
  if (!ownId) return saving ? json({ message: 'You need a catalog entry of your own for this.' }, 403) : json({ starter: null });
  if (saving) {
    const { problem, input } = await readJson(request);
    if (problem) return problem;
    if (typeof input.hide !== 'boolean') return json({ message: 'Reload and try again.' }, 400);
    await hideStarter(db, ownId, input.hide);
  }
  return json({ starter: await starterFor(db, ownId, '/profile#' + (await profileIndex(doc)).byMember.get(ownId)) });
}

// One search box for members, launches, asks and offers, progress updates and projects.
async function search(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ query: '', members: [], launches: [], asks: [], updates: [], projects: [] });
  const context = await readerContext(request, env, viewer);
  const { ownId, db, members } = context;
  const [{ status, ...result }, follows, latest] = await Promise.all([
    searchAll(db, ownId, members, asked.get('q') || ''),
    viewer.initial && ownId ? followingIds(db, ownId).catch(() => null) : null,
    viewer.initial ? latestWeekLabel(db, ownId, members).catch(() => null) : undefined,
  ]);
  if (status !== 200) return json(result, status);
  const authors = [...result.launches, ...result.asks, ...result.updates, ...result.projects].map(item => item.memberId);
  const { byline } = await presentationFor(context, [...result.members, ...authors]);
  const line = (item) => feedLine(item, byline, ownId);
  return pageData(viewer, context.doc, {
    ...(viewer.initial && (!ownId || follows) ? { canFollow: Boolean(ownId), following: follows?.size || 0 } : {}),
    latest, query: result.query,
    members: result.members.map((memberId) => {
      const member = members.get(memberId);
      const by = byline(memberId);
      // The page key names a member to invite as a co-author. It is given only where the page link
      // already is (pages members can see), so search shows nothing new.
      return { name: member.name, discord: member.discord, subjects: (member.subjects || []).slice(0, 4), ...bylineIdentity(member),
        ...(by.profileUrl ? { key: by.profileUrl.slice('/profile#'.length) } : {}),
        ...(by.profileUrl ? { profileUrl: by.profileUrl } : {}), ...(memberId === ownId ? { you: true } : {}) };
    }),
    launches: result.launches.map(line),
    asks: result.asks.map(line),
    updates: result.updates.map(line),
    projects: result.projects.map((item) => feedLine({ ...item, type: 'project' }, byline, ownId)),
  });
}

async function followList(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  const empty = { following: [], followers: 0 };
  if (!env.DB) return json(empty);
  const context = await readerContext(request, env, viewer);
  const { ownId, db, members } = context;
  if (!ownId) return json(empty);
  const [following, followers] = await Promise.all([followingIds(db, ownId), followerIds(db, ownId)]);
  const { byline } = await presentationFor(context, following);
  // Who follows whom is private: return who the reader follows (keys only where a page is shared)
  // and only the count of currently listed followers.
  const list = [...following].filter((id) => members.has(id)).map((id) => {
    const by = byline(id);
    return { ...by, ...(by.profileUrl ? { key: by.profileUrl.slice('/profile#'.length) } : {}) };
  });
  return json({ following: list, followers: followers.filter((id) => members.has(id)).length });
}

// Follow or unfollow a member, named by their page key.
async function follow(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await ownerDirectory(request, env, viewer);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!ownId) return json({ message: 'You need a catalog entry of your own to follow members.' }, 403);
  if (typeof input.follow !== 'boolean') return json({ message: 'Reload and try again.' }, 400);
  const memberId = await resolveProfile(doc, input.key);
  const members = listedMembers(doc, viewer, rolesFor(env));
  if (!memberId || !members.has(memberId)) return json({ message: 'This member is unavailable.' }, 404);
  const db = await database(env);
  const { status, added, ...result } = await setFollow(db, ownId, memberId, input.follow);
  return json(result, status);
}

// Save a post for later, or stop saving it. Only the member who saved it ever sees it.
async function bookmark(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await ownerDirectory(request, env, viewer);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!ownId) return json({ message: 'You need a catalog entry of your own to save posts.' }, 403);
  const { status, ...result } = await setBookmark(await database(env), ownId, input);
  return json(result, status);
}


// ---------- co-authors and vouches ----------

// Adds who co-wrote each launch: accepted co-authors for everyone; for the author, invitations
// still waiting too; for an invited member, that they are invited (`detail`: one launch in full).
function coauthorIds(found, invited = false) {
  return [...found.values()].flat().filter(row => row.status === 'accepted' || (invited && row.status === 'invited')).map(row => row.memberId);
}

function withCoauthors(lines, found, { members, identities, ownId }, shared, detail = false) {
  const person = (memberId) => {
    const member = members.get(memberId);
    return { name: member.name, ...bylineIdentity(member), ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
      ...(detail && identities.byMember.has(memberId) ? { key: identities.byMember.get(memberId) } : {}) };
  };
  return lines.map((line) => {
    const rows = (found.get(Number(line.id)) || []).filter((row) => members.has(row.memberId));
    const accepted = rows.filter((row) => row.status === 'accepted');
    const extra = {};
    if (accepted.length) extra.coauthors = accepted.map((row) => ({ ...person(row.memberId), ...(row.memberId === ownId ? { you: true } : {}) }));
    if (detail && line.you) extra.invited = rows.filter((row) => row.status === 'invited').map((row) => person(row.memberId));
    const mine = rows.find((row) => row.memberId === ownId);
    if (detail && mine) extra.coauthor = mine.status;
    return { ...line, ...extra };
  });
}

async function launchOwnerInput(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return { refusal };
  if (!env.DB) return { refusal: json({ message: 'Saving is unavailable.' }, 503) };
  const { problem, input } = await readJson(request);
  if (problem) return { refusal: problem };
  const reader = await readerDirectory(request, env, viewer);
  if (!reader.ownId) return { refusal: json({ message: 'You need a catalog entry of your own for this.' }, 403) };
  return { viewer, input, ...reader };
}

// The author invites a member by page key ({ key, invite: true }) or takes them off ({ key, invite: false }).
async function coauthorInvite(request, env, launchId) {
  const { refusal, viewer, input, doc, ownId, db } = await launchOwnerInput(request, env);
  if (refusal) return refusal;
  if (typeof input.invite !== 'boolean') return json({ message: 'Reload and try again.' }, 400);
  const memberId = await resolveProfile(doc, input.key);
  const members = listedMembers(doc, viewer, rolesFor(env));
  if (!memberId || !members.has(memberId)) return json({ message: 'This member is unavailable.' }, 404);
  const { status, ...result } = await setCoauthor(db, ownId, launchId, memberId, input.invite);
  if (status !== 200) return json(result, status);
  const identities = await profileIndex(doc);
  const contributors = await coauthorsOf(db, [launchId]);
  const { shared } = await presentationFor({ doc, db, members, identities }, coauthorIds(contributors, true));
  const [line] = withCoauthors([{ id: launchId, you: true }], contributors, { members, identities, ownId }, shared, true);
  return json({ coauthors: line.coauthors || [], invited: line.invited || [] });
}

// The invited member answers: { launchId, accept: true } to be named, false to decline or leave.
async function coauthorAnswer(request, env) {
  const { refusal, input, ownId, db } = await launchOwnerInput(request, env);
  if (refusal) return refusal;
  const { status, ...result } = await answerCoauthor(db, ownId, Number(input.launchId), input.accept);
  return json(result, status);
}

// { key, text } writes or changes the reader's vouch; { key, remove: true } deletes it;
// { id, dismiss: true } takes a vouch off the reader's own page.
async function vouch(request, env) {
  const { refusal, viewer, input, doc, ownId, db } = await launchOwnerInput(request, env);
  if (refusal) return refusal;
  if (input.dismiss === true) {
    const { status, ...result } = await dismissVouch(db, ownId, Number(input.id));
    return json(result, status);
  }
  const memberId = await resolveProfile(doc, input.key);
  const members = listedMembers(doc, viewer, rolesFor(env));
  if (!memberId || !members.has(memberId)) return json({ message: 'This member is unavailable.' }, 404);
  const { status, ...result } = input.remove === true ? await deleteVouch(db, ownId, memberId) : await saveVouch(db, ownId, memberId, input);
  return json(result, status);
}

// Shared navigation includes the member's own page, and
// for staff and moderators the organizer link (with how many reports wait, for moderators).
async function navigation(request, env) {
  const { refusal, viewer } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const { doc } = await ownerDirectory(request, env, viewer);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  const roles = rolesFor(env);
  const organizing = canOrganize(viewer.id, roles);
  const db = env.DB;
  const optedOut = [viewer.id, viewer.username].some((id) => doc.optOut?.includes(id));
  const [identities, openReports, changelog] = await Promise.all([
    ownId ? profileIndex(doc, [ownId]) : null,
    organizing && db ? openReportCount(db) : 0,
    !doc.demo && !optedOut && db ? unseenChangelog(db, viewer.id).catch(() => null) : null,
  ]);
  return json({
    canUse: Boolean(ownId && db),
    myPage: ownId && identities.byMember.has(ownId) ? '/profile#' + identities.byMember.get(ownId) : null,
    organizer: organizing, openReports, changelog,
  });
}

// { version } marks the current member changelog dismissed until the next release version.
async function changelogDismiss(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await storedDirectory(request, env);
  if (doc.demo || [viewer.id, viewer.username].some((id) => doc.optOut?.includes(id))) {
    return json({ message: 'This action is unavailable.' }, 403);
  }
  const { status, ...result } = await dismissChangelog(await database(env), viewer.id, input.version);
  return json(result, status);
}

// Prune stale Local statuses and trips.
async function upkeep(env, now = Date.now()) {
  if (!env.DB) return {};
  const db = await database(env);
  const month = 30 * 24 * 60 * 60 * 1000;
  // Independent, idempotent jobs. A failure in one must not roll the others back.
  const jobs = [
    ['expired sessions', 'DELETE FROM revoked_sessions WHERE expires <= ?', now],
    ['stale statuses', "UPDATE member_status SET building = '', looking_for = '', revision = revision + 1 WHERE updated < ? AND (building <> '' OR looking_for <> '')", now - month],
    ['old trips', 'DELETE FROM member_trips WHERE end_day < ?', pacificIsoDay(now - month)],
  ];
  if (env.MATCH_REFRESH) {
    try { await wakeMatches(env, true); } catch { console.error('Could not resume automatic matching.'); }
  }
  await Promise.all(jobs.map(async ([name, sql, cutoff]) => {
    try {
      const result = await db.prepare(sql).bind(cutoff).run();
      if (!result || result.success === false) throw new Error('No successful D1 result');
    } catch (error) {
      console.error(`Catalog upkeep failed for ${name}.`, error);
    }
  }));
}

// ---------- launches ----------

// Byline fields come from the current directory even for launches written before a handle changed.
function bylined({ memberId, revision, ...line }, members, shared, ownId) {
  const { name, discord, subjects } = members.get(memberId);
  return { ...line, author: name, authorDiscord: discord, ...bylineIdentity(members.get(memberId)), subjects: subjects.slice(0, 4), ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    ...(memberId === ownId ? { you: true, revision } : {}) };
}

// The same, with its body: the tree for everyone, the markdown only for its author.
async function launchInFull({ body, tree, ...line }, env, members, identities, ownId, shared = null) {
  const own = line.memberId === ownId;
  shared ||= await sharedProfileUrls(env.DB, identities, [line.memberId]);
  const ownerKey = identities.byMember.get(line.memberId);
  return { ...bylined(line, members, shared, ownId),
    tree: ownerKey ? await proxied(tree, env, { owner: ownerKey, kind: 'launches', item: Number(line.id) }) : [],
    ...(own ? { body } : {}),
    // Only its author can change an update, so only they are told which version each is.
    updates: own ? line.updates : line.updates.map(({ revision, ...update }) => update) };
}

// Everyone's launches, newest or most upvoted first, a page at a time.
async function launches(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ launches: [], next: null, mine: null });
  const context = await readerContext(request, env, viewer);
  const { db, members, identities, ownId } = context;
  const q = (asked.get('q') || '').trim().slice(0, MAX_SEARCH);
  const authors = q ? [...members].filter(([, member]) => member.name.toLowerCase().includes(q.toLowerCase())).map(([id]) => id) : [];
  const [{ status, message, launches: found, next, contributors }, projects] = await Promise.all([
    launchFeed(db, ownId, { sort: asked.get('sort'), next: asked.get('next'), q, authors, includeCoauthors: true }),
    ownId ? projectsFor(db, ownId) : [],
  ]);
  if (status !== 200) return json({ message }, status);
  const visible = found.filter(line => members.has(line.memberId));
  const { shared } = await presentationFor(context, [...visible.map(line => line.memberId), ...coauthorIds(contributors)]);
  const lines = visible.map(line => bylined(line, members, shared, ownId));
  return pageData(viewer, context.doc, {
    launches: withCoauthors(lines, contributors, context, shared),
    next,
    mine: ownId ? { profileUrl: '/profile#' + identities.byMember.get(ownId),
      projects: projects.map(({ id, title }) => ({ id, title })) } : null,
  });
}

// One launch, in full.
async function launch(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  const unavailable = () => json({ message: 'This launch is unavailable.' }, 404);
  if (!env.DB) return unavailable();
  const context = await readerContext(request, env, viewer);
  const { db, members, identities, ownId } = context;
  const found = await launchFor(db, asked.get('id'), ownId, { includeUpdates: false });
  if (!found || !members.has(found.memberId)) return unavailable();
  const own = found.memberId === ownId;
  // A launch is the only view where discussion opens automatically. Keep
  // this optional so a failed discussion cannot make the launch unavailable.
  const [contributors, projects, onlyYou, updates, discussion] = await Promise.all([
    coauthorsOf(db, [found.id]),
    own ? projectsFor(db, ownId) : [],
    own && privatePage(db, ownId),
    launchUpdates(db, found.id, ownId),
    asked.get('discussion') === '1'
      ? commentsFor(db, members, ownId, viewer.username, 'GET', { kind: 'launch', id: found.id }, {
        launch: found,
        loadAuthors: async ids => attachAvatars(members, await avatarPaths(context.doc, db, ids, identities)),
      }).catch(() => null)
      : null,
  ]);
  const { shared } = await presentationFor(context, [found.memberId, ...coauthorIds(contributors, own)]);
  const line = await launchInFull({ ...found, updates }, env, members, identities, ownId, shared);
  const [full] = withCoauthors([line], contributors, context, shared, true);
  return pageData(viewer, context.doc, { launch: full, ...(discussion?.status === 200 ? { discussion } : {}), ...(own
    ? { projects: projects.map(({ id, title }) => ({ id, title })), onlyYou }
    : { canVote: Boolean(ownId) }) });
}

async function privatePage(db, ownId) {
  if (!ownId) return false;
  const page = await db.prepare('SELECT visibility FROM member_pages WHERE member_id = ?').bind(ownId).first();
  return Boolean(page && page.visibility !== 'sqs');
}

// ---------- warm-intro network ----------

function networkByline(members, shared) {
  return (memberId) => {
    const member = members.get(memberId);
    if (!member) return { author: 'A member', authorDiscord: '' };
    return {
      author: member.name,
      authorDiscord: member.discord,
      ...bylineIdentity(member),
      ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    };
  };
}

function guestCountFor({ db, ownId, canonicalDoc }, env) {
  if (!ownId) return 0;
  const roles = rolesFor(env);
  return pendingGuestCount(db, ownId, { roles, members: listedMembers(canonicalDoc, {}, roles), optOut: new Set(canonicalDoc.optOut || []) });
}

async function networkLists(request, env, viewer, directory) {
  const context = await readerContext(request, env, viewer);
  const { db, ownId, members } = context;
  const [allContacts, allWishlist, inboxCount, guestCount, onlyYou] = await Promise.all([
    visibleContacts(db, ownId, members),
    visibleWishlist(db, ownId, members),
    ownId ? pendingInboxCount(db, ownId, members) : 0,
    guestCountFor(context, env),
    directory && privatePage(db, ownId),
  ]);
  const ids = (directory ? [...allContacts, ...allWishlist] : allWishlist).map(row => row.memberId);
  const { shared } = await presentationFor(context, ids);
  const byline = networkByline(members, shared);
  return { ...context, allContacts, allWishlist, inboxCount, guestCount, onlyYou, shared, byline };
}

async function networkDirectory(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const empty = { contacts: [], categories: Object.fromEntries(CATEGORIES.map((c) => [c, 0])), totalContacts: 0,
    wishlistMatches: [], pendingInboxCount: 0, pendingIntroCount: 0, pendingGuestCount: 0, onlyYou: false, mine: null, choices: { categories: CATEGORIES, warmths: WARMTHS } };
  if (!env.DB) return json(empty);
  const { doc, ownId, members, identities, allContacts, allWishlist, inboxCount, guestCount, onlyYou, shared, byline }
    = await networkLists(request, env, viewer, true);
  const ownWishlist = ownId ? allWishlist.filter(w => w.memberId === ownId) : [];

  const mineOnly = asked.get('mine') === '1' && Boolean(ownId);
  const selectedIds = asked.has('contactIds') ? new Set(asked.get('contactIds').split(',').map(Number)) : null;
  const connectorKey = asked.get('connector') || '';
  const connectorId = identities.byKey.get(connectorKey);
  const connectorAllowed = Boolean(connectorId && members.has(connectorId) && (connectorId === ownId || shared.has(connectorId)));
  let scopedContacts = selectedIds ? allContacts.filter(contact => selectedIds.has(contact.id)) : allContacts;
  if (connectorKey) scopedContacts = connectorAllowed ? scopedContacts.filter(contact => contact.memberId === connectorId) : [];
  const contacts = groupContacts(scopedContacts, byline, {
    q: asked.get('q') || '',
    category: asked.get('category') || '',
    mine: mineOnly,
    ownId,
  });
  const baseForCounts = mineOnly ? allContacts.filter((c) => c.memberId === ownId) : connectorKey ? scopedContacts : allContacts;
  return pageData(viewer, doc, {
    contacts,
    ...(connectorAllowed ? { connector: { name: members.get(connectorId).name } } : {}),
    categories: categoryCounts(baseForCounts),
    totalContacts: allContacts.length,
    wishlistMatches: ownId ? wishlistPathsFor(ownWishlist, allContacts, byline) : [],
    pendingInboxCount: inboxCount,
    pendingIntroCount: inboxCount,
    pendingGuestCount: guestCount,
    onlyYou,
    mine: ownId && !doc.demo ? {
      ...(identities.byMember.has(ownId) ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : {}),
      contactCount: allContacts.filter((c) => c.memberId === ownId).length,
      wishlistCount: ownWishlist.length,
    } : null,
    choices: { categories: CATEGORIES, warmths: WARMTHS },
  });
}

async function networkWishlist(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ wishlist: [], categories: Object.fromEntries(CATEGORIES.map((c) => [c, 0])), pendingInboxCount: 0, pendingIntroCount: 0, pendingGuestCount: 0, mine: null });
  const { doc, ownId, identities, allContacts, allWishlist, inboxCount, guestCount, byline }
    = await networkLists(request, env, viewer, false);

  const mineOnly = asked.get('mine') === '1' && Boolean(ownId);
  const category = CATEGORIES.includes(asked.get('category')) ? asked.get('category') : '';
  const words = String(asked.get('q') || '').trim().toLowerCase().slice(0, 80).split(/\s+/).filter(Boolean);
  const baseForCounts = mineOnly ? allWishlist.filter((w) => w.memberId === ownId) : allWishlist;
  const filtered = baseForCounts.filter((wish) => {
    if (category && wish.category !== category) return false;
    if (!words.length) return true;
    const who = byline(wish.memberId);
    const hay = [wish.target, wish.handle, wish.org, wish.category, wish.why, who.author, who.authorDiscord].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });

  const wishlist = filtered.map((wish) => {
    const own = wish.memberId === ownId;
    const matchingContactIds = wish.fulfilled ? [] : allContacts.filter((c) => contactMatchesWish(c, wish)).map(c => c.id);
    return {
      id: wish.id,
      day: wish.day,
      target: wish.target,
      handle: wish.handle,
      org: wish.org,
      category: wish.category,
      why: wish.why,
      fulfilled: wish.fulfilled,
      matchCount: matchingContactIds.length, matchingContactIds,
      ...byline(wish.memberId),
      ...(own ? { you: true, revision: wish.revision } : {}),
    };
  });

  return json({
    wishlist,
    categories: categoryCounts(baseForCounts),
    pendingInboxCount: inboxCount,
    pendingIntroCount: inboxCount,
    pendingGuestCount: guestCount,
    mine: ownId && !doc.demo && identities.byMember.has(ownId) ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : null,
  });
}

async function networkRequests(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  if (!env.DB) return json({ incoming: [], outgoing: [], canWrite: false, pendingInboxCount: 0, pendingIntroCount: 0, pendingGuestCount: 0 });
  const context = await readerContext(request, env, viewer);
  const { db, ownId, members } = context;
  if (!ownId) return json({ incoming: [], outgoing: [], canWrite: false, pendingInboxCount: 0, pendingIntroCount: 0, pendingGuestCount: 0 });
  const [{ incoming, outgoing }, guestCount] = await Promise.all([
    requestsFor(db, ownId, members, async ids => networkByline(members, (await presentationFor(context, ids)).shared)),
    guestCountFor(context, env),
  ]);
  const pending = incoming.filter((item) => item.status === 'pending').length;
  return json({ incoming, outgoing, canWrite: true, pendingInboxCount: pending, pendingIntroCount: pending, pendingGuestCount: guestCount });
}

// The boards can search names before they know which bylines they'll show.
// Photos and page links are fetched once the matching authors are known.
async function boardContext(request, env, viewer) {
  const context = await readerContext(request, env, viewer);
  const { members } = context;
  let author = bylineMaker(members, new Map());
  const byline = id => ({ ...author(id), subjects: members.get(id).subjects.slice(0, 4) });
  const prepareBylines = async ids => { author = (await presentationFor(context, ids)).byline; };
  return { ...context, byline, prepareBylines };
}

// ---------- live "now" status & travel radar ----------

// Live "Now" feed, opt-in city clusters, upcoming trips, and viewer overlaps.
async function radar(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) {
    return json({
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
  }
  const { doc, db, ownId, members, identities, byline, prepareBylines } = await boardContext(request, env, viewer);
  const [feed, onlyYou] = await Promise.all([
    radarFeed(db, ownId, members, byline, {
      city: asked.get('city') || '',
      q: asked.get('q') || '',
      openToMeet: asked.get('meet') === '1',
      prepareBylines,
    }),
    privatePage(db, ownId),
  ]);
  const mine = ownId && !doc.demo && members.has(ownId) && identities.byMember.has(ownId)
    ? { profileUrl: '/profile#' + identities.byMember.get(ownId), introLocation: null } : null;
  if (mine && !feed.myStatus?.city) {
    const choices = await hiddenChoices(env);
    if (choices && !choices.get(ownId)?.includes('location')) {
      const candidate = (memberProfile(doc, viewer, ownId, choices)?.location || '').trim();
      if (candidate && candidate.length <= MAX_CITY && normalizeCityKey(candidate)) mine.introLocation = candidate;
    }
  }
  return pageData(viewer, doc, {
    ...feed,
    onlyYou,
    mine,
  });
}

// ---------- sunday ship log ----------

// One weekly Sidequest Sundays issue auto-compiled from existing launches and updates.
async function sunday(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) {
    const meta = sundayWeekOf(pacificTodayDate());
    return json({
      issue: { ...meta, totalIssues: 0, prevWeek: null, nextWeek: null },
      stats: { launchCount: 0, launchUpdateCount: 0, progressUpdateCount: 0, totalUpdates: 0, builderCount: 0, upvoteCount: 0, commentCount: 0 },
      launches: [],
      launchUpdates: [],
      progressUpdates: [],
      builders: [],
      issues: [],
      onlyYou: false,
      mine: null,
    });
  }
  const { doc, db, ownId, members, identities, byline, prepareBylines } = await boardContext(request, env, viewer);
  const [{ status, ...result }, onlyYou] = await Promise.all([
    sundayIssue(db, ownId, members, byline, {
      week: asked.get('week') || '',
      profileUrl: (id) => (identities.byMember.has(id) ? '/profile#' + identities.byMember.get(id) : null),
      prepareBylines,
    }),
    privatePage(db, ownId),
  ]);
  if (status !== 200) return json(result, status);
  return pageData(viewer, doc, {
    ...result,
    canVote: Boolean(ownId && !doc.demo),
    onlyYou,
    mine: ownId && !doc.demo && identities.byMember.has(ownId) ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : null,
  });
}

// ---------- asks & offers ----------

async function askBylined(ask, env, members, identities, ownId) {
  const shared = await sharedProfileUrls(env.DB, identities, [ask.memberId]);
  return bylined(ask, members, shared, ownId);
}

// Open or archived asks and offers from members currently in the directory.
async function asks(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) {
    return json({
      asks: [],
      counts: Object.fromEntries(ASK_KINDS.map((k) => [k, 0])),
      openTotal: 0,
      archiveTotal: 0,
      onlyYou: false,
      mine: null,
      choices: { kinds: ASK_KINDS },
    });
  }
  const { doc, db, ownId, members, identities, byline, prepareBylines } = await boardContext(request, env, viewer);
  const [feed, projects, onlyYou] = await Promise.all([
    asksFeed(db, ownId, members, byline, {
      prepareBylines,
      kind: asked.get('kind') || '',
      q: asked.get('q') || '',
      state: asked.get('state') || 'open',
      mine: asked.get('mine') === '1',
    }),
    ownId ? projectsFor(db, ownId) : [],
    privatePage(db, ownId),
  ]);
  return pageData(viewer, doc, {
    ...feed,
    onlyYou,
    mine: ownId && !doc.demo ? {
      ...(identities.byMember.has(ownId) ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : {}),
      projects: projects.map(({ id, title }) => ({ id, title })),
    } : null,
    choices: { kinds: ASK_KINDS },
  });
}

const proxied = (tree, env, scope) => withProxiedImages(tree, (address) => memberImagePath(address, scope, env.SESSION_SECRET));

// Everything a member changes on their own page comes through here. Whose page it is comes from
// their session, never from what was sent.
async function profileWrite(request, env, action, id) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ message: 'Send changes as JSON.' }, 415);
  }
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { doc } = await ownerDirectory(request, env, viewer);
  const memberId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!memberId) return json({ message: 'You need a catalog entry of your own to make changes.' }, 403);
  const raw = await limitedText(request, 64 * 1024);
  if (raw === null) return json({ message: 'That is too much to save.' }, 413);
  let input;
  try { input = JSON.parse(raw); } catch { return json({ message: 'Could not read these changes.' }, 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ message: 'Could not read these changes.' }, 400);

  const db = await database(env);
  const deleting = request.method === 'DELETE';
  let result;
  switch (action) {
    case 'comment':
      result = await commentsFor(db, await membersFor(doc, viewer, env), memberId, viewer.username, request.method, input);
      break;
    case 'preview': {
      // Shows a README (or the body of a launch, where videos play) as it would look, without saving it.
      if (typeof input.readme !== 'string' || input.readme.length > MAX_README) return json({ message: 'That is too long to show.' }, 400);
      const ownerKey = (await profileIndex(doc)).byMember.get(memberId);
      return json({ tree: ownerKey ? await proxied((await renderReadme(input.readme, { videos: input.videos === true })).tree, env, { owner: ownerKey, kind: 'preview' }) : [] });
    }
    case 'page':
      result = await savePage(db, memberId, input);
      if (result.page) {
        const ownerKey = (await profileIndex(doc)).byMember.get(memberId);
        result.page.tree = ownerKey ? await proxied(result.page.tree, env, { owner: ownerKey, kind: 'page' }) : [];
      }
      break;
    case 'new-project': result = await createProject(db, memberId, input); break;
    case 'project': result = await changeProject(db, memberId, id, input, deleting); break;
    case 'new-launch':
    case 'launch':
      result = action === 'new-launch' ? await createLaunch(db, memberId, input) : await changeLaunch(db, memberId, id, input, deleting);
      if (result.launch) result.launch = await launchInFull(result.launch, env, await membersFor(doc, viewer, env, [memberId]), await profileIndex(doc), memberId);
      break;
    case 'new-ask':
    case 'ask':
      result = action === 'new-ask' ? await createAsk(db, memberId, input) : await changeAsk(db, memberId, id, input, deleting);
      if (result.ask) result.ask = await askBylined(result.ask, env, await membersFor(doc, viewer, env, [memberId]), await profileIndex(doc), memberId);
      break;
    case 'status': result = await saveStatus(db, memberId, input); break;
    case 'new-trip': result = await createTrip(db, memberId, input); break;
    case 'trip': result = await changeTrip(db, memberId, id, input, deleting); break;
    case 'vote': result = await voteOnLaunch(db, memberId, id, input); break;
    case 'new-launch-update': result = await postLaunchUpdate(db, memberId, id, input); break;
    case 'launch-update': result = await changeLaunchUpdate(db, memberId, id, input, deleting); break;
    case 'new-contact': result = await createContact(db, memberId, input); break;
    case 'contact': result = await changeContact(db, memberId, id, input, deleting); break;
    case 'new-wish': result = await createWish(db, memberId, input); break;
    case 'wish': result = await changeWish(db, memberId, id, input, deleting); break;
    case 'new-intro-request': result = await createIntroRequest(db, memberId, listedMembers(doc, viewer, rolesFor(env)), input); break;
    case 'intro-request': result = await updateIntroRequest(db, memberId, id, input, listedMembers(doc, viewer, rolesFor(env))); break;
    case 'post':
    case 'update':
      result = action === 'post' ? await postUpdate(db, memberId, input) : await changeUpdate(db, memberId, id, input, deleting);
      // Updates are shown oldest first with the introduction, numbered by their place in the list.
      if (result.status === 200) result.updates = await updatesFor(db, memberId, true);
      break;
  }
  for (const field of ['contact', 'wish']) {
    if (!result[field]) continue;
    const { memberId: owner, ...details } = result[field];
    const members = listedMembers(doc, viewer, rolesFor(env));
    const { shared } = await presentationFor({ doc, db, members, identities: await profileIndex(doc) }, [owner]);
    result[field] = { ...details, ...networkByline(members, shared)(owner), you: true };
  }
  if (result.request) {
    const { requesterId, connectorId, ...safe } = result.request;
    const otherId = requesterId === memberId ? connectorId : requesterId;
    const members = listedMembers(doc, viewer, rolesFor(env));
    const { shared } = await presentationFor({ doc, db, members, identities: await profileIndex(doc) }, [otherId]);
    const other = networkByline(members, shared)(otherId);
    result.request = { ...safe, other, ...(safe.status === 'accepted' ? { otherDiscord: other.authorDiscord } : {}) };
  }
  const { status, ...body } = result;
  return json(body, status);
}

// A picture from a member's README, launch or unsaved preview, fetched by this site on the
// reader's behalf. Rechecks live session revocation, omissions, page visibility ("Only you"),
// moderation hides, and that the item still contains the picture on every request. Served no-store.
async function image(request, env, ctx) {
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const session = await readSession(request, env);
  if (!session) return new Response(null, { status: 401 });
  const signed = await memberImageRequest(new URL(request.url).pathname, env.SESSION_SECRET);
  if (!signed || !env.DB) return new Response(null, { status: 404 });
  const limiter = env.IMAGE_LIMITER;
  if (limiter && !(await limiter.limit({ key: 'image:' + (session.id || 'unknown') })).success) {
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  }
  const viewer = { id: session.id, username: session.name };
  const { doc } = await ownerDirectory(request, env, viewer);
  const memberId = await resolveProfile(doc, signed.owner);
  if (!memberId || !listedMembers(doc, viewer, rolesFor(env)).has(memberId)) return new Response(null, { status: 404 });
  const db = env.DB;
  const own = !doc.demo && ownEntryId(doc, viewer) === memberId;
  if (signed.kind === 'preview' && !own) return new Response(null, { status: 404 });
  const [omitted, page, hidden, launch] = await Promise.all([
    db.prepare('SELECT 1 FROM catalog_omissions WHERE member_id = ?').bind(memberId).first(),
    signed.kind === 'page' && pageFor(db, memberId),
    signed.kind === 'page' && !own && db.prepare("SELECT 1 AS hidden FROM moderation_hides WHERE kind = 'page' AND target_id = ?").bind(memberId).first(),
    signed.kind === 'launches' && launchFor(db, signed.item, own ? memberId : '', { includeUpdates: false }),
  ]);
  if (omitted || hidden || (!own && page?.visibility === 'private')) return new Response(null, { status: 404 });
  let resolved = null;
  if (signed.kind === 'preview') resolved = signed.url;
  else if (page) resolved = await treePictureForRef(page.tree, signed.ref, env.SESSION_SECRET);
  else if (launch?.memberId === memberId) resolved = await treePictureForRef(launch.tree, signed.ref, env.SESSION_SECRET);
  if (!resolved) return new Response(null, { status: 404 });
  return servePicture(request, resolved, { ctx, cacheControl: 'no-store' });
}

// One person's full intro and contact details, on request and counted separately.
async function entry(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;

  const key = asked.get('key') || '';
  if (!/^\d{1,6}$/.test(key)) return json({ error: 'not_found' }, 404);
  const [{ version, doc }, choices] = await directoryAndChoices(request, env);
  // The page's list is out of date: it has to reload before a position means anything.
  if (asked.get('v') !== version) return json({ error: 'stale' }, 409);
  const detail = detailView(doc, viewer, Number(key), choices);
  if (!detail) return json({ error: 'not_found' }, 404);
  const db = groupedReads(env.DB);
  const [additions, updates] = await Promise.all([
    additionsFor(db, [detail.memberId]),
    updatesFor(db, detail.memberId, detail.memberId === ownEntryId(doc, viewer)),
  ]);
  const response = detail.build(additions.get(detail.memberId));
  if (updates.length) response.updates = updates;
  return json(response);
}

// A member replaces the links and contact details they added to their own entry, and may remove
// their age, school year or location. The body is the complete new set of additions plus what to
// remove: { links: [address, ...], contact: [{ label, value }, ...], hide: ['age', 'grade', 'location'] }.
// Removing is one-way: "hide" only ever adds to what is already removed. Only the signed-in
// member's own entry can be changed; whose entry that is comes from their session, never the body.
async function saveMine(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ error: 'not_available' }, 501);

  const { doc } = await storedDirectory(request, env);
  const memberId = ownEntryId(doc, viewer);
  if (!memberId) return json({ error: 'no_entry', message: 'You need an entry of your own before you can add to it.' }, 403);

  const text = await limitedText(request, 8000);
  if (text == null) return json({ error: 'too_long', message: 'That is too much to save.' }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'unreadable', message: 'That could not be read.' }, 400);
  }
  // The links from their introduction are not theirs to change here; they only limit how many can be added.
  const checked = cleanAdditions(body, ownIntroLinks(doc, viewer));
  if (checked.error) return json({ error: 'not_accepted', message: checked.error }, 400);
  const revision = Number(body.revision);
  if (!Number.isInteger(revision) || revision < 0) {
    return json({ error: 'revision_required', message: 'Reload your entry before changing it.' }, 409);
  }

  const db = await database(env);
  const { links, contact } = checked.value;
  // A removal is permanent. What a member sends can add to what they have removed, never take
  // any of it back, and only things their entry actually has can be removed.
  const stored = revision > 0 ? await db.prepare('SELECT hide FROM additions WHERE member_id = ?').bind(memberId).first() : null;
  const removed = stored ? storedHide(stored.hide) : [];
  const removable = ownRemovable(doc, viewer);
  const asked = (cleanHide(body.hide) || []).filter((kind) => removable.includes(kind));
  const hide = cleanHide([...removed, ...asked]);
  let result = null;
  let nextRevision = 0;
  if (links.length || contact.length || hide.length) {
    if (revision === 0) {
      result = await db.prepare(`INSERT INTO additions (member_id, links, contact, hide, revision)
        SELECT ?, ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)
        ON CONFLICT(member_id) DO NOTHING`)
        .bind(memberId, JSON.stringify(links), JSON.stringify(contact), JSON.stringify(hide), memberId).run();
      nextRevision = 1;
    } else {
      result = await db.prepare(`UPDATE additions SET links = ?, contact = ?, hide = ?, revision = revision + 1 WHERE member_id = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM catalog_omissions WHERE member_id = ?)`)
        .bind(JSON.stringify(links), JSON.stringify(contact), JSON.stringify(hide), memberId, revision, memberId).run();
      nextRevision = revision + 1;
    }
  } else if (revision > 0) {
    // Removing everything removes the row, so nothing is kept about someone who added nothing.
    result = await db.prepare('DELETE FROM additions WHERE member_id = ? AND revision = ?').bind(memberId, revision).run();
  }
  if (result && Number(result.meta && result.meta.changes) !== 1) {
    return json({ error: 'stale', message: 'Your entry changed in another tab. The latest version has been reloaded.' }, 409);
  }
  // Messages the member saved from Discord are kept as they were written, with nothing marked in
  // them, so they cannot be searched for what was just removed. They are deleted instead. This
  // comes after the removal is recorded: from that point they are no longer shown either way.
  if (hide.length > removed.length) {
    await db.prepare('DELETE FROM catalog_messages WHERE member_id = ?').bind(memberId).run();
  }
  return json(ownSummary(doc, viewer, { ...checked.value, hide }, nextRevision));
}

// A member replaces the subject tags on their own entry: { subjects: [up to four], revision }.
// From then on their choice is shown instead of the tags the catalog worked out, and no later
// tagging or import changes it. Whose entry it is comes from the session, never the body.
async function saveSubjects(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ error: 'not_available' }, 501);
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ message: 'Send changes as JSON.' }, 415);
  }
  const { doc } = await storedDirectory(request, env);
  const memberId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!memberId) return json({ error: 'no_entry', message: 'You need an entry of your own before you can choose its tags.' }, 403);
  const text = await limitedText(request, 2000);
  if (text == null) return json({ message: 'That is too much to save.' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ message: 'That could not be read.' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ message: 'That could not be read.' }, 400);
  const current = doc.students.find((student) => student.id === memberId)?.subjects || [];
  const { status, ...result } = await saveChosenSubjects(await database(env), memberId, body, current);
  return json(result, status);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

// Stop reading as soon as an edit exceeds the limit. Checking after request.text() would already
// have buffered an arbitrarily large body in the Worker.
async function limitedText(request, maxBytes) {
  const stated = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(stated) && stated > maxBytes) {
    if (request.body) await request.body.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

// ---------- Discord sign-in ----------

function login(url, env) {
  // If Discord answers "Invalid OAuth2 redirect_uri", this exact address is missing from the
  // app's OAuth2 > Redirects list in the Discord developer portal.
  console.log(`Sign-in started. Redirect address sent to Discord: ${url.origin}/auth/callback`);
  const state = randomToken();
  const authorize = new URL('https://discord.com/oauth2/authorize');
  authorize.search = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    response_type: 'code',
    redirect_uri: url.origin + '/auth/callback',
    // The only thing we ask Discord for: the visitor's membership in servers they belong to.
    scope: 'guilds.members.read',
    state,
    prompt: 'none',
  }).toString();
  return redirect(authorize.toString(), [cookie(STATE_COOKIE, state, 600, url)]);
}

async function callback(request, url, env) {
  const clearState = cookie(STATE_COOKIE, '', 0, url);
  const deny = (reason) => redirect('/?denied=' + reason, [clearState]);

  if (url.searchParams.get('error')) return deny('cancelled');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const expectedState = readCookie(request, STATE_COOKIE);
  if (!code || !state || !expectedState || state !== expectedState) return deny('failed');

  let member;
  try {
    const tokenResponse = await fetch(DISCORD_API + '/oauth2/token', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: url.origin + '/auth/callback',
      }).toString(),
    });
    if (!tokenResponse.ok) return deny('failed');
    const token = (await tokenResponse.json())?.access_token;
    if (typeof token !== 'string' || !token.trim()) return deny('failed');

    const memberResponse = await fetch(
      `${DISCORD_API}/users/@me/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/member`,
      { headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal: AbortSignal.timeout(8000) },
    );
    if (memberResponse.status === 403 || memberResponse.status === 404) return deny('not_member');
    if (!memberResponse.ok) return deny('failed');
    member = await memberResponse.json();
  } catch {
    // Network errors, timeouts and malformed replies must clear state without issuing a session.
    return deny('failed');
  }
  if (typeof member?.user?.id !== 'string' || !/^\d{1,25}$/.test(member.user.id)
      || typeof member.user.username !== 'string' || !member.user.username.trim()) return deny('failed');
  if (member.pending) return deny('pending');
  const requiredRoles = allowedRoleIds(env);
  if (requiredRoles.length && (!Array.isArray(member.roles) || !requiredRoles.some(id => member.roles.includes(id)))) return deny('no_role');

  // A member with an entry: keep the hash of their Discord profile picture so it can be shown with
  // their name. Signing in never fails because of this.
  try {
    const memberId = member.user && String(member.user.id || '');
    if (memberId && env.DB) {
      const { doc } = await storedDirectory(request, env);
      if (!doc.demo && ownEntryId(doc, { id: memberId })) {
        await saveAvatar(await database(env), memberId, (await profileIndex(doc, [memberId])).byMember.get(memberId), member.user.avatar);
      }
    }
  } catch (error) {
    console.error('Could not keep the profile picture.');
  }

  // The Discord token is not kept: it was only needed for the one check above.
  // The session carries who they are (to find their own entry) and what was checked (so that
  // changing the required server or role ends every session issued under the old rule).
  const session = await sealSession(
    {
      id: member.user && member.user.id,
      name: member.user && member.user.username,
      sid: randomToken(),
      guild: env.DISCORD_GUILD_ID,
      role: roleRule(env),
      exp: Date.now() + SESSION_SECONDS * 1000,
    },
    env,
  );
  return redirect('/', [clearState, cookie(SESSION_COOKIE, session, SESSION_SECONDS, url)]);
}

// ---------- guests ----------
//
// Members nominate and cosign guests (investors, angels, people hiring, mentors) on /guests. A guest
// who is in signs in with a single-use link instead of Discord, gets a cookie of their own (never the
// member cookie: every member route still treats them as signed out), and reads /guest: only what
// members chose to show guests, and nothing about anyone else. Every guest request checks the guest
// against the database and the directory as they are now, never just the cookie.

const GUEST_COOKIE = 'sqs_guest';
const GUEST_SECONDS = 7 * 24 * 60 * 60;

// Guest sign-in and sign-out come only from the page itself: this site's Origin, the page's header,
// and a browser saying the request is same-origin. All three must be there.
function fromOwnPage(request) {
  return request.headers.get('X-Catalog-Page') === '1' && request.headers.get('Sec-Fetch-Site') === 'same-origin'
    && request.headers.get('Origin') === new URL(request.url).origin;
}

async function sealGuest(data, env) {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(data)));
  // Signed over a different text than a member session, so neither cookie can pass for the other.
  const signature = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode('guest:' + payload));
  return payload + '.' + toBase64Url(new Uint8Array(signature));
}

// What a guest cookie says, if this site signed it and it has not run out. Says nothing about
// whether the guest is still in: guestForSession decides that.
async function readGuestCookie(request, env) {
  const [payload, signature] = (readCookie(request, GUEST_COOKIE) || '').split('.');
  if (!payload || !signature) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await sessionKey(env), fromBase64Url(signature), new TextEncoder().encode('guest:' + payload));
    if (!valid) return null;
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return data.kind === 'guest' && Number.isSafeInteger(data.g) && data.g > 0 && Number.isSafeInteger(data.v) && data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

// The guest behind a request, checked live: the cookie is genuine, the guest is in now (not
// suspended, approved by a current moderator or Academy staff member, and cosigned by a listed
// member), and nothing has ended their sessions since the cookie was made.
async function guestForSession(db, request, env, data) {
  if (!data || !db) return null;
  const guest = await activeGuest(db, data.g, data.v);
  if (!guest) return null;
  const { doc } = await storedDirectory(request, env);
  if (doc.demo) return null;
  const roles = rolesFor(env);
  const members = listedMembers(doc, {}, roles);
  const optOut = new Set(doc.optOut || []);
  return admitted(guest, members, roles, optOut) ? { guest, doc, members } : null;
}

// Whether a request carries a live guest session (for the shared scripts and styles). The allowance
// is counted before the database is read.
async function liveGuest(request, env) {
  const cookieData = env.DB ? await readGuestCookie(request, env) : null;
  if (!cookieData) return false;
  if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: 'guest-asset:' + cookieData.g })).success) return false;
  return Boolean(await guestForSession(await database(env), request, env, cookieData));
}

// The checks for a guest's own requests: the page's own request (all three signs for a change), an
// allowance per minute counted before the database is read, and a guest still let in.
async function allowGuest(request, env, limiter, what) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  const origin = request.headers.get('Origin');
  const pageOnly = request.method === 'GET'
    ? request.headers.get('X-Catalog-Page') === '1' && (!fetchSite || fetchSite === 'same-origin') && (!origin || origin === new URL(request.url).origin)
    : fromOwnPage(request);
  if (!pageOnly) return { refusal: json({ error: 'page_only' }, 403) };
  const cookieData = await readGuestCookie(request, env);
  if (!cookieData || !env.DB) return { refusal: json({ error: 'sign_in_required' }, 401) };
  if (limiter) {
    const { success } = await limiter.limit({ key: `guest-${what}:${cookieData.g}` });
    if (!success) {
      console.log(`Rate limit reached by guest ${cookieData.g} (${what})`);
      return { refusal: json({ error: 'slow_down' }, 429, { 'Retry-After': '60' }) };
    }
  }
  const db = await database(env);
  const session = await guestForSession(db, request, env, cookieData);
  if (!session) return { refusal: json({ error: 'sign_in_required' }, 401) };
  return { ...session, db, asked: new URLSearchParams(request.headers.get('X-Catalog-Query') || '') };
}

// { token } from the sign-in link: uses it up and answers with a guest cookie, if the guest is in.
async function guestEnter(request, env, url) {
  if (!fromOwnPage(request)) return json({ error: 'page_only' }, 403);
  if (env.DETAIL_LIMITER) {
    const { success } = await env.DETAIL_LIMITER.limit({ key: 'guest-enter:' + (request.headers.get('CF-Connecting-IP') || 'unknown') });
    if (!success) return json({ message: 'Wait a minute and try again.' }, 429, { 'Retry-After': '60' });
  }
  if (!env.DB) return json({ message: 'Signing in is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const refused = () => json({ message: 'This link no longer works. Ask the member who sent it for a new one.' }, 404);
  const db = await database(env);
  const found = await guestByToken(db, input.token);
  if (!found) return refused();
  const { doc } = await storedDirectory(request, env);
  const roles = rolesFor(env);
  if (doc.demo || !admitted(found, listedMembers(doc, {}, roles), roles, new Set(doc.optOut || []))) return refused();
  const expires = Date.now() + GUEST_SECONDS * 1000;
  const session = await redeemToken(db, input.token, expires);
  if (!session || session.id !== found.id) return refused();
  const sealed = await sealGuest({ kind: 'guest', g: session.id, v: session.version, sid: randomToken(), exp: expires }, env);
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(GUEST_COOKIE, sealed, GUEST_SECONDS, url) } });
}

// Signing out ends every session the guest holds, so a copy of the cookie stops working too.
async function guestLogout(request, env, url) {
  if (!fromOwnPage(request)) return json({ error: 'page_only' }, 403);
  if (env.DETAIL_LIMITER) {
    const { success } = await env.DETAIL_LIMITER.limit({ key: 'guest-logout:' + (request.headers.get('CF-Connecting-IP') || 'unknown') });
    if (!success) return json({ message: 'Wait a minute and try again.' }, 429, { 'Retry-After': '60' });
  }
  const data = await readGuestCookie(request, env);
  if (data) {
    if (!env.DB) return json({ message: 'Signing out is unavailable for a moment.' }, 503);
    try {
      await endGuestSessions(await database(env), data.g, data.v);
    } catch (error) {
      console.error('Could not end the guest session:', error);
      return json({ message: 'Signing out is unavailable for a moment.' }, 503);
    }
  }
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(GUEST_COOKIE, '', 0, url) } });
}

// A guest-safe display name: never falls back to a member's raw Discord username (even with @).
function guestSafeName(member) {
  const name = String(member?.name || '').trim();
  const handle = String(member?.discord || '').trim();
  const norm = (s) => s.replace(/^@+/, '').toLowerCase();
  if (!name || (handle && norm(name) === norm(handle))) return 'SQS member';
  return name;
}

// Who may be shown to guests, for each kind of post: listed members who turned that kind on, read
// in one query. Guests name members only by their guest key.
async function guestReach(env, db, doc, members) {
  const rows = (await sharingRows(db)).filter((row) => members.has(row.memberId));
  const sharing = Object.fromEntries(SHARE_KINDS.map((kind) => [kind, new Map()]));
  const keys = new Map();
  const byKey = new Map();
  const signed = await Promise.all(rows.map(row => guestMemberKey(row.memberId, env.SESSION_SECRET)));
  rows.forEach((row, i) => {
    for (const kind of row.shares) sharing[kind].set(row.memberId, { age: row.age });
    keys.set(row.memberId, signed[i]);
    byKey.set(signed[i], row.memberId);
  });
  // A guest's byline: the guest-safe name, and the member's guest key only if they show guests their page.
  const byline = (memberId) => ({
    author: guestSafeName(members.get(memberId)),
    ...(sharing.page.has(memberId) ? { authorKey: keys.get(memberId) } : {}),
  });
  const memberFor = (key, kind) => {
    const memberId = /^[0-9a-f]{64}$/.test(String(key || '')) ? byKey.get(key) : null;
    return memberId && sharing[kind].has(memberId) ? memberId : null;
  };
  return { doc, members, sharing, keys, byline, memberFor };
}

// A tree whose pictures guests fetch through /gimg/, signed over whose they are and what they belong to.
const guestTree = (tree, env, owner, kind, item = null) =>
  withProxiedImages(tree, (address) => guestImagePath(address, { owner, kind, item }, env.SESSION_SECRET));

// What a launch line shows a guest: no upvote state, revision, comment count or Discord handle.
const guestLaunchLine = ({ memberId, revision, voted, commentCount, hidden, ...line }) => line;

// Who the guest is and who let them in.
async function guestMe(request, env) {
  const { refusal, guest, members } = await allowGuest(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  return json({ guest: { name: guest.name, firm: guest.firm, kind: guest.kind,
    cosigners: guest.cosigners.filter((id) => members.has(id)).map((id) => guestSafeName(members.get(id))) } });
}

// Everything guests may read: people, launches, open asks, and the guest's own requests and posts.
async function guestView(request, env) {
  const { refusal, guest, db, doc, members, asked } = await allowGuest(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const tab = asked.get('tab') || 'people';
  const [{ sharing, byline }, requests, posts] = await Promise.all([
    guestReach(env, db, doc, members),
    tab === 'mine' ? reachoutsFrom(db, guest.id) : [],
    tab === 'mine' ? openingsOf(db, guest.id) : [],
  ]);
  if (tab === 'people') {
    const people = [...sharing.page.keys()].map((memberId) => ({ ...byline(memberId), subjects: members.get(memberId).subjects.slice(0, 4),
      ...(sharing.reach.has(memberId) ? { canReach: true } : {}) }))
      .sort((a, b) => a.author.localeCompare(b.author));
    return json({ people });
  }
  if (tab === 'launches') {
    // Only members who share launches, filtered in the query before it is cut into pages.
    const { status, message, launches: found, next } = await launchFeed(db, '', {
      sort: asked.get('sort') === 'top' ? 'top' : 'new', next: asked.get('next'), onlyMembers: [...sharing.launches.keys()] });
    if (status !== 200) return json({ message }, status);
    return json({ next, launches: found.filter((line) => sharing.launches.has(line.memberId))
      .map((line) => {
        const clean = guestLaunchLine(line);
        if (!sharing.page.has(line.memberId)) { delete clean.project; delete clean.projectId; }
        return { ...clean, ...byline(line.memberId) };
      }) });
  }
  if (tab === 'asks') {
    const feed = await asksFeed(db, null, sharing.asks, byline, { state: 'open', openOnly: true, onlyMembers: [...sharing.asks.keys()] });
    return json({ asks: feed.asks.map(({ commentCount, you, revision, hidden, project, projectId, ...ask }) => ({
      ...ask, ...(ask.authorKey && project ? { project, projectId } : {}),
    })) });
  }
  if (tab === 'mine') {
    // The guest's own requests and posts. Members who left the directory are not named.
    const named = (memberId) => (members.has(memberId) ? byline(memberId) : { author: 'A former member' });
    const reachouts = requests.map(({ guestId, memberId, status, ...reachout }) => ({
      ...reachout, status: status === 'blocked' ? 'declined' : status, ...named(memberId),
    }));
    const openings = posts.map(({ guestId, interest, ...opening }) => ({ ...opening,
      interest: interest.filter((row) => members.has(row.memberId)).map(({ memberId, ...row }) => ({ ...row, ...byline(memberId) })) }));
    return json({ reachouts, openings, openingKinds: OPENING_KINDS });
  }
  return json({ message: 'Reload and try again.' }, 400);
}

// What a guest does: { action: 'reach', key, body, requestId } asks to reach a member who allows it;
// 'withdraw' { id } takes back an unanswered request; 'open' { kind, title, body, requestId } posts
// on the board; 'close' and 'delete' { id } take a post off it.
async function guestAct(request, env) {
  const { refusal, guest, db, doc, members } = await allowGuest(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  let result;
  if (input.action === 'reach') {
    const { memberFor } = await guestReach(env, db, doc, members);
    const memberId = memberFor(input.key, 'reach');
    if (!memberId) return json({ message: 'This member does not take requests from guests.' }, 404);
    result = await createReachout(db, guest.id, memberId, input);
    if (result.reachout) {
      const masked = result.reachout.status === 'blocked' ? 'declined' : result.reachout.status;
      result = { status: 200, reachout: { id: result.reachout.id, status: masked } };
    }
  } else if (input.action === 'withdraw') result = await withdrawReachout(db, guest.id, input.id);
  else if (input.action === 'open') {
    result = await createOpening(db, guest.id, input);
    if (result.opening) result = { status: 200, opening: { id: result.opening.id } };
  } else if (input.action === 'close' || input.action === 'delete') result = await closeOpening(db, guest.id, input.id, input.action === 'delete');
  else return json({ message: 'Reload and try again.' }, 400);
  const { status, ...rest } = result;
  return json(rest, status);
}

// One person's page or one launch in full, if its member shows that to guests.
async function guestItem(request, env) {
  const { refusal, db, doc, members, asked } = await allowGuest(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  const { sharing, keys, byline, memberFor } = await guestReach(env, db, doc, members);
  const kind = asked.get('kind');
  const unavailable = () => json({ message: 'This is unavailable.' }, 404);
  if (kind === 'person') {
    const memberId = memberFor(asked.get('key') || asked.get('id'), 'page');
    if (!memberId) return unavailable();
    const [page, pageHidden] = await Promise.all([
      pageFor(db, memberId),
      db.prepare("SELECT 1 AS hidden FROM moderation_hides WHERE kind = 'page' AND target_id = ?").bind(memberId).first(),
    ]);
    if (page.visibility === 'private') return unavailable();
    // Age requires both current opt-in and a readable removal choice.
    const showAge = sharing.page.get(memberId).age;
    const [choices, launches, projects, tree] = await Promise.all([
      showAge ? hiddenChoices(env) : null,
      sharing.launches.has(memberId) ? launchesBy(db, memberId, '') : [],
      projectsFor(db, memberId),
      pageHidden ? [] : guestTree(page.tree, env, keys.get(memberId), 'page'),
    ]);
    const age = showAge ? ageFor(doc, memberId, choices) : null;
    return json({ person: {
      ...byline(memberId), subjects: members.get(memberId).subjects, ...(age !== null ? { age } : {}), ...(sharing.reach.has(memberId) ? { canReach: true } : {}),
      tree,
      projects: projects.map(({ revision, ...project }) => project),
      launches: launches.map(guestLaunchLine),
    } });
  }
  if (kind === 'launch') {
    const found = await launchFor(db, asked.get('id'), '');
    if (!found || !sharing.launches.has(found.memberId)) return unavailable();
    const { body, tree, updates, ...line } = found;
    const clean = guestLaunchLine(line);
    if (!sharing.page.has(found.memberId)) { delete clean.project; delete clean.projectId; delete clean.links; }
    return json({ launch: { ...clean, ...byline(found.memberId),
      tree: await guestTree(tree, env, keys.get(found.memberId), 'launches', Number(found.id)),
      updates: updates.map(({ revision, commentCount, hidden, ...update }) => update) } });
  }
  return unavailable();
}

// Resolves a keyed HMAC picture ref against an authorized README or launch tree.
async function treePictureForRef(tree, ref, secret) {
  for (const node of tree || []) {
    if (typeof node === 'string') continue;
    const candidate = node.t === 'img' && node.a?.src ? node.a.src : node.t === 'video' && node.a?.poster ? node.a.poster : null;
    if (candidate && await pictureRef(candidate, secret) === ref) return candidate;
    const nested = await treePictureForRef(node.c, ref, secret);
    if (nested) return nested;
  }
  return null;
}

// A picture in something a member shows guests. In this order: a live guest session, the signed
// opaque ref, then that the member still shows guests this kind of post, that the page is not
// "Only you", that no moderator hid it, and that it still holds the picture. Served with no-store.
async function guestImage(request, env, ctx) {
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const cookieData = await readGuestCookie(request, env);
  if (!cookieData || !env.DB) return new Response(null, { status: 401 });
  const limiter = env.IMAGE_LIMITER;
  if (limiter && !(await limiter.limit({ key: 'gimage:' + cookieData.g })).success) {
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  }
  const db = await database(env);
  const session = await guestForSession(db, request, env, cookieData);
  if (!session) return new Response(null, { status: 401 });
  const signed = await guestImageRequest(new URL(request.url).pathname, env.SESSION_SECRET);
  if (!signed) return new Response(null, { status: 404 });
  const { memberFor } = await guestReach(env, db, session.doc, session.members);
  const memberId = memberFor(signed.owner, signed.kind);
  if (!memberId) return new Response(null, { status: 404 });
  let tree = null;
  if (signed.kind === 'page') {
    const [hidden, page] = await Promise.all([
      db.prepare("SELECT 1 AS hidden FROM moderation_hides WHERE kind = 'page' AND target_id = ?").bind(memberId).first(),
      pageFor(db, memberId),
    ]);
    if (hidden || page.visibility === 'private') return new Response(null, { status: 404 });
    tree = page.tree;
  } else {
    const found = await launchFor(db, signed.item, '', { includeUpdates: false });
    if (!found || found.memberId !== memberId) return new Response(null, { status: 404 });
    tree = found.tree;
  }
  const resolved = await treePictureForRef(tree, signed.ref, env.SESSION_SECRET);
  if (!resolved) return new Response(null, { status: 404 });
  return servePicture(request, resolved, { ctx, cacheControl: 'no-store' });
}

// ---------- guests, as members see them ----------

// A guest as the list shows them. Cosigners who left the directory are not named or counted. When
// the guest last read the site and suspension are for cosigners and moderators; `needsLink` is
// shown only to someone who can mint a link (the original nominator or a moderator).
function guestShown(guest, members, moderator, roles, optOut) {
  const { cosigners, lastSeen, hasLink, suspended, approvedBy, approved, ...rest } = guest;
  const listed = cosigners.filter((id) => members.has(id));
  const approvedNow = Boolean(approved && (!roles || canOrganize(approvedBy, roles)) && (!optOut || !optOut.has(approvedBy)));
  const active = admitted(guest, members, roles, optOut);
  const close = guest.cosigned || moderator;
  const canLink = Boolean((guest.nominated && guest.cosigned) || moderator);
  return { ...rest, approved: approvedNow, active, cosigners: listed.map((id) => members.get(id).name), cosignCount: listed.length,
    ...(close ? { suspended } : {}),
    ...(canLink ? { needsLink: active && !hasLink } : {}),
    ...(close && lastSeen ? { lastSeen } : {}) };
}

// The list of guests, what the reader shares with guests, the board, and the requests guests sent
// the reader.
async function guestsPage(request, env) {
  const { refusal, viewer } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const roles = rolesFor(env);
  const choices = { kinds: GUEST_KINDS, shareKinds: SHARE_KINDS, maxCosigns: MAX_COSIGNS, openingKinds: OPENING_KINDS, linkDays: LINK_DAYS };
  if (!env.DB) return json({ guests: [], sharing: null, canNominate: false, moderator: canOrganize(viewer.id, roles), ...choices, board: [], reachouts: [], interest: [], pendingGuestCount: 0 });
  const { doc, canonicalDoc, ownId, db: database } = await readerDirectory(request, env, viewer);
  const db = groupedReads(database);
  const members = listedMembers(canonicalDoc, {}, roles);
  const optOut = new Set(canonicalDoc.optOut || []);
  const listedSelf = Boolean(ownId && !doc.demo && members.has(ownId));
  const [omitted, guests, board, reachouts, sharing, interest, guestCount] = await Promise.all([
    canOrganize(viewer.id, roles) && db.prepare('SELECT 1 FROM catalog_omissions WHERE member_id = ?').bind(viewer.id).first(),
    guestList(db, ownId || ''),
    openingBoard(db, ownId),
    ownId ? reachoutsTo(db, ownId) : [],
    ownId ? guestSharing(db, ownId) : null,
    ownId ? interestOf(db, ownId) : [],
    listedSelf ? pendingGuestCount(db, ownId, { members, roles, optOut }) : 0,
  ]);
  const moderator = canOrganize(viewer.id, roles) && !omitted;
  const inNow = await admittedGuestIds(db, [...board, ...reachouts].map((item) => item.guestId), members, roles, optOut);
  return pageData(viewer, doc, {
    guests: guests.map((guest) => guestShown(guest, members, moderator, roles, optOut)),
    sharing,
    canNominate: listedSelf, moderator, ...choices,
    board: board.filter((opening) => inNow.has(opening.guestId)).map(({ guestId, ...opening }) => opening),
    reachouts: reachouts.filter((item) => inNow.has(item.guestId) || (item.status === 'accepted' && !item.retracted)).map(({ guestId, memberId, ...item }) => item),
    // Posts the reader noted interest in, closed/hidden ones too, so the note can always be deleted.
    interest,
    pendingGuestCount: guestCount,
  });
}

// What the reader shows guests: { shares: ['page', 'launches', 'asks', 'reach'], age: true | false }.
async function saveSharing(request, env) {
  const { refusal, input, ownId, db, canonicalDoc } = await launchOwnerInput(request, env);
  if (refusal) return refusal;
  // Unlisted retained-only members may turn sharing off (shares: []), but not turn sharing on.
  if (Array.isArray(input.shares) && input.shares.length) {
    if (!listedMembers(canonicalDoc, {}, rolesFor(env)).has(ownId)) {
      return json({ message: 'You need a catalog entry of your own for this.' }, 403);
    }
  }
  const { status, ...result } = await saveGuestSharing(db, ownId, input);
  return json(result, status);
}

const reachoutShown = ({ guestId, memberId, ...reachout }) => reachout;

// { action: 'nominate', name, firm, kind, looking, site, requestId } | { action, id } where action is
// cosign, uncosign or link for members; approve, unapprove, remove and suspend ({ suspended }) for
// moderators and staff; answer ({ accept, reply?, block? }) and retract-reply for a request a guest
// sent the reader; interest ({ interested, note? }) for a post on the board.
async function guestAction(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc, canonicalDoc, ownId, db } = await readerDirectory(request, env, viewer);
  const roles = rolesFor(env);
  const members = listedMembers(canonicalDoc, {}, roles);
  const optOut = new Set(canonicalDoc.optOut || []);
  const moderator = canOrganize(viewer.id, roles) && !(await db.prepare('SELECT 1 FROM catalog_omissions WHERE member_id = ?').bind(viewer.id).first());
  const shown = ({ status, ...result }) => json(result.guest ? { ...result, guest: guestShown(result.guest, members, moderator, roles, optOut) } : result, status);
  const action = String(input.action || '');
  if (['approve', 'unapprove', 'remove', 'suspend'].includes(action)) {
    if (!moderator) return json({ message: 'Only moderators and Academy staff can do this.' }, 403);
    const result = action === 'remove' ? await removeGuest(db, viewer.id, input.id)
      : action === 'suspend' ? await suspendGuest(db, viewer.id, input.id, input.suspended)
        : await approveGuest(db, viewer.id, input.id, action === 'approve');
    return shown(result);
  }
  if (action === 'link') {
    const guest = await guestFor(db, input.id, ownId || '');
    if (!guest) return json({ message: 'This guest is unavailable.' }, 404);
    const nominator = Boolean(ownId && !doc.demo && guest.nominated && guest.cosigned);
    if (!nominator && !moderator) return json({ message: 'Only the member who nominated this guest or a moderator can make their link.' }, 403);
    if (!admitted(guest, members, roles, optOut)) return json({ message: 'This guest is not in. They need moderator or staff approval.' }, 400);
    const result = await makeSignInLink(db, guest.id, moderator ? viewer.id : ownId, moderator);
    if (result.status !== 200) return json({ message: result.message }, result.status);
    const path = '/guest#t=' + result.token;
    return json({ url: path, link: new URL(request.url).origin + path, expiresDays: LINK_DAYS });
  }
  if (!ownId || doc.demo) return json({ message: 'You need a catalog entry of your own for this.' }, 403);
  const listedSelf = members.has(ownId);
  if (action === 'nominate' || action === 'cosign') {
    if (!listedSelf) return json({ message: 'You need a catalog entry of your own for this.' }, 403);
    return shown(action === 'nominate' ? await nominateGuest(db, ownId, input) : await cosignGuest(db, ownId, input.id, true));
  }
  if (action === 'uncosign') return shown(await cosignGuest(db, ownId, input.id, false));
  if (action === 'answer' || action === 'retract-reply') {
    if (action === 'answer' && !listedSelf) return json({ message: 'You need a catalog entry of your own for this.' }, 403);
    const { status, reachout, ...rest } = action === 'answer' ? await answerReachout(db, ownId, input.id, input) : await retractReply(db, ownId, input.id);
    return json(reachout ? { reachout: reachoutShown(reachout) } : rest, status);
  }
  if (action === 'interest') {
    const wantOn = typeof input.interested === 'boolean' ? input.interested : input.on;
    const openingId = Number(input.id);
    if (!Number.isSafeInteger(openingId) || openingId <= 0) return json({ message: 'Reload and try again.' }, 400);
    if (wantOn === true) {
      if (!listedSelf) return json({ message: 'You need a catalog entry of your own for this.' }, 403);
      const opening = await db.prepare('SELECT guest_id FROM guest_openings WHERE id = ?').bind(openingId).first();
      if (!opening || !(await admittedGuestIds(db, [opening.guest_id], members, roles, optOut)).has(Number(opening.guest_id))) {
        return json({ message: 'This post is closed or gone.' }, 404);
      }
    }
    const { status, ...rest } = await setInterest(db, ownId, openingId, input);
    return json(rest, status);
  }
  return json({ message: 'Reload and try again.' }, 400);
}

// ---------- sessions: a signed cookie plus a revocation list ----------

async function sealSession(data, env) {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(data)));
  const signature = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode(payload));
  return payload + '.' + toBase64Url(new Uint8Array(signature));
}

const allowedRoleIds = (env) => String(env.DISCORD_ROLE_ID || '').split(',').map((id) => id.trim()).filter(Boolean);
const roleRule = (env) => [...new Set(allowedRoleIds(env))].sort().join(',');

async function signedSession(request, env) {
  const [payload, signature] = (readCookie(request, SESSION_COOKIE) || '').split('.');
  if (!payload || !signature) return null;
  try {
    const valid = await crypto.subtle.verify(
      'HMAC',
      await sessionKey(env),
      fromBase64Url(signature),
      new TextEncoder().encode(payload),
    );
    if (!valid) return null;
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    const sameRule = data.guild === env.DISCORD_GUILD_ID && (data.role || '') === roleRule(env);
    if (!sameRule || data.exp <= Date.now() || !/^[A-Za-z0-9_-]{20,64}$/.test(String(data.sid || ''))) return null;
    return data;
  } catch {
    return null;
  }
}

async function readSession(request, env) {
  return (await sessionRead(request, env)).session;
}

async function sessionRead(request, env, select) {
  const session = await signedSession(request, env);
  if (!session || !env.DB) return { session };
  try {
    const db = await database(env);
    const query = db.prepare('SELECT session_id FROM revoked_sessions WHERE session_id = ? AND expires > ?')
      .bind(session.sid, Date.now());
    const [revoked, extra] = select ? await readBatch(db, [query, select(db)]) : [await query.all()];
    if (revoked?.success === false || !Array.isArray(revoked?.results) || revoked.results.length) return { session: null };
    return { session, rows: extra?.results };
  } catch {
    return { session: null };
  }
}

async function logout(request, env, url) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('X-Catalog-Page') !== '1' || (fetchSite && fetchSite !== 'same-origin')) {
    return json({ error: 'page_only' }, 403);
  }
  const session = await signedSession(request, env);
  if (session) {
    if (!env.DB) return json({ error: 'not_available', message: 'Sign out is temporarily unavailable.' }, 503);
    try {
      const db = await database(env);
      await db.prepare('INSERT INTO revoked_sessions (session_id, expires) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET expires = excluded.expires')
        .bind(session.sid, session.exp).run();
      // Expired revocations no longer serve a purpose. Cleanup is deliberately best-effort.
      try { await db.prepare('DELETE FROM revoked_sessions WHERE expires <= ?').bind(Date.now()).run(); } catch { /* next logout can retry */ }
    } catch (error) {
      console.error('Could not revoke session:', error);
      return json({ error: 'not_available', message: 'Sign out is temporarily unavailable.' }, 503);
    }
  }
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(SESSION_COOKIE, '', 0, url) } });
}

const signingKeys = new WeakMap();
function sessionKey(env) {
  const existing = signingKeys.get(env);
  if (existing?.source === env.SESSION_SECRET) return existing.key;
  const key = crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  signingKeys.set(env, { source: env.SESSION_SECRET, key });
  key.catch(() => signingKeys.delete(env));
  return key;
}

// ---------- small helpers ----------

function cookie(name, value, maxAge, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function redirect(location, cookies = [], status = 302) {
  const headers = new Headers({ Location: location });
  for (const value of cookies) headers.append('Set-Cookie', value);
  return new Response(null, { status, headers });
}

function randomToken() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
}

function withSecurityHeaders(response) {
  const out = new Response(response.body, response);
  // Only fingerprinted code and explicitly cacheable pictures may opt into caching.
  if (!out.headers.has('Cache-Control')) out.headers.set('Cache-Control', 'no-store');
  out.headers.set('X-Robots-Tag', ROBOTS);
  out.headers.set('X-Content-Type-Options', 'nosniff');
  out.headers.set('X-Frame-Options', 'DENY');
  out.headers.set('Referrer-Policy', 'no-referrer');
  // Tells browsers to use https for this address from now on.
  out.headers.set('Strict-Transport-Security', 'max-age=31536000');
  if (!out.headers.has('Content-Security-Policy')) out.headers.set('Content-Security-Policy', contentSecurityPolicy());
  return out;
}

function contentSecurityPolicy(nonce) {
  const scripts = nonce ? "'self' 'nonce-" + nonce + "'" : "'self'";
  // The only frames are the two video players a launch can hold, and only once a reader presses play.
  return "default-src 'none'; script-src " + scripts + "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
    + "connect-src 'self'; frame-src https://www.youtube-nocookie.com https://drive.google.com; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}
