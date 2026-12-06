// SQS Catalog: a members-only directory.
//
// Nothing is served until the visitor signs in with Discord and Discord confirms
// they are a member of the server. The directory itself lives in Workers KV, never
// in this repository.

import { HIDEABLE, ageFor, bylineIdentity, cleanAdditions, cleanHide, detailView, listView, listedMembers, memberProfile, ownEntryId, ownIntroLinks, ownRemovable, ownSummary, versionOf } from './public-view.js';

import { chosenSubjects, ensureCatalog, includeMessages, saveChosenSubjects, updateDates, updatesFor, withChosenSubjects } from './catalog-storage.js';
import { subjectNames } from './introduction-fields.js';
import { discordCommand } from './discord-command.js';
import { SECTIONS, changeProject, changeUpdate, createProject, linkedUpdate, pageFor, postUpdate, projectsFor, savePage } from './profiles.js';
import { ACTIVE as GUEST_ACTIVE, GUEST_KINDS, MAX_COSIGNS, SHARE_KINDS, approveGuest, cosignGuest, guestForSession, guestForToken, guestList, guestSharing,
  makeSignInLink, nominateGuest, removeGuest, saveGuestSharing, sharingMembers } from './guests.js';
import { hideStarter, starterFor } from './starter.js';
import { OPENING_KINDS, answerReachout, closeOpening, createOpening, createReachout, openingBoard, openingsOf, reachoutsFrom, reachoutsTo,
  setInterest, withdrawReachout } from './guest-board.js';
import { MAX_SEARCH, changeLaunch, changeLaunchUpdate, createLaunch, launchFeed, launchFor, launchesBy, postLaunchUpdate, voteOnLaunch } from './launch-posts.js';
import { ASK_KINDS, asksFeed, changeAsk, createAsk } from './asks.js';
import { changeTrip, createTrip, radarFeed, saveStatus, statusAndTripsFor, statusesFor } from './radar.js';
import { pacificTodayDate, sundayIssue, sundayWeekOf } from './sunday-log.js';
import { profileIndex } from './profile-identity.js';
import { commentsFor } from './comments.js';
import { withoutOmissions } from './omissions.js';
import { proxiedImagePath, serveImage } from './image-proxy.js';
import { AVATAR_ROUTE, allAvatars, avatarAddress, avatarOwner, avatarPath, saveAvatar } from './member-avatars.js';
import { canOrganize, isModerator, rolesFor } from './roles.js';
import { REASONS, REPORT_KINDS, fileReport, moderate, moderationQueue, openReportCount } from './moderation.js';
import { organizerStats } from './organizer.js';
import { askReminders, digestWanted, markRead, noticesFor, notify, pruneNotices, setDigest, unreadCount, weeklyDigest } from './notifications.js';
import { followerIds, homeFeed, isFollowing, searchAll, setBookmark, setFollow } from './feed.js';
import { bountyFor, bountyList, changeBounty, createBounty, offerOnBounty } from './bounties.js';
import { changePlaybook, createPlaybook, markHelpful, playbookFor, playbookList } from './playbooks.js';
import { answerCoauthor, coauthoredIds, coauthorsOf, deleteVouch, dismissVouch, saveVouch, setCoauthor, vouchesFor } from './collab.js';
import { notHidden } from './moderation.js';
import { MAX_README, renderReadme, withProxiedImages } from './readme.js';
import { CATEGORIES, WARMTHS, categoryCounts, changeContact, changeWish, contactMatchesWish, createContact, createIntroRequest,
  createWish, groupContacts, pendingInboxCount, requestsFor, updateIntroRequest, visibleContacts, visibleWishlist, wishlistPathsFor } from './network.js';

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
      console.error(error);
      response = new Response('Something went wrong.', { status: 500 });
    }
    return withSecurityHeaders(response);
  },
  // Scheduled upkeep (the crons are in wrangler.jsonc): every hour, and the weekly digest late on Sunday.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(upkeep(env, controller.scheduledTime || Date.now(), controller.cron === DIGEST_CRON).catch((error) => console.error(error)));
  },
};

export const DIGEST_CRON = '0 2 * * 1';   // 02:00 UTC on Monday: Sunday evening in California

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
      '/api/me/reports', '/api/mod/actions', '/api/me/notifications', '/api/me/follows', '/api/me/bookmarks', '/api/me/coauthors', '/api/me/vouches', '/api/me/playbooks', '/api/me/bounties',
      '/api/me/guests', '/api/me/guest-sharing', '/api/guest/enter', '/api/guest/logout', '/api/guest/act', '/api/me/starter'].includes(url.pathname);
  const updatingNetwork = ['PATCH', 'DELETE'].includes(request.method) ? /^\/api\/me\/network\/(contacts|wishlist)\/([1-9]\d{0,15})$/.exec(url.pathname) : null;
  const updatingIntro = request.method === 'PATCH' ? /^\/api\/me\/network\/requests\/([1-9]\d{0,15})$/.exec(url.pathname) : null;
  // One update, project, launch, launch update, ask/offer or trip of the member's own, changed or deleted.
  const updating = ['PATCH', 'DELETE'].includes(request.method) ? /^\/api\/me\/(updates|projects|launches|launch-updates|asks|trips|playbooks|bounties)\/([1-9]\d{0,15})$/.exec(url.pathname) : null;
  // Something done to one launch: an upvote given or taken back, or an update added to it.
  const marking = request.method === 'POST' ? /^\/api\/me\/(playbooks|bounties)\/([1-9]\d{0,15})\/(helpful|offer)$/.exec(url.pathname) : null;
  const acting = request.method === 'POST' ? /^\/api\/me\/launches\/([1-9]\d{0,15})\/(vote|updates|coauthors)$/.exec(url.pathname) : null;
  const writingComment = ['POST', 'DELETE'].includes(request.method) && url.pathname === '/api/me/comments';
  const loggingOut = request.method === 'POST' && url.pathname === '/auth/logout';
  const interaction = request.method === 'POST' && url.pathname === '/discord/interactions';
  if (request.method !== 'GET' && !saving && !updating && !updatingNetwork && !updatingIntro && !acting && !marking && !writingComment && !loggingOut && !interaction) {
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
  if (updating) return profileWrite(request, env, { updates: 'update', projects: 'project', launches: 'launch', 'launch-updates': 'launch-update', asks: 'ask', trips: 'trip', playbooks: 'playbook', bounties: 'bounty' }[updating[1]], updating[2]);
  if (marking) return profileWrite(request, env, marking[3], marking[2]);
  if (acting && acting[2] === 'coauthors') return coauthorInvite(request, env, Number(acting[1]));
  if (acting) return profileWrite(request, env, acting[2] === 'vote' ? 'vote' : 'new-launch-update', acting[1]);
  if (url.pathname.startsWith('/img/')) return image(request, env, ctx);
  const avatarAsked = AVATAR_ROUTE.exec(url.pathname);
  if (avatarAsked) return avatar(request, env, ctx, avatarAsked[1], avatarAsked[2]);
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
    case '/sunday':
      return page(request, env, (await readSession(request, env)) ? '/sunday.html' : '/login.html');
    case '/radar':
      return page(request, env, (await readSession(request, env)) ? '/radar.html' : '/login.html');
    case '/network':
      return page(request, env, (await readSession(request, env)) ? '/network.html' : '/login.html');
    case '/asks':
      return page(request, env, (await readSession(request, env)) ? '/asks.html' : '/login.html');
    case '/playbooks':
      return page(request, env, (await readSession(request, env)) ? '/playbooks.html' : '/login.html');
    case '/bounties':
      return page(request, env, (await readSession(request, env)) ? '/bounties.html' : '/login.html');
    case '/organizer':
      return page(request, env, (await readSession(request, env)) ? '/organizer.html' : '/login.html');
    case '/inbox':
      return page(request, env, (await readSession(request, env)) ? '/inbox.html' : '/login.html');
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
      // Guests' page uses its README drawing too.
      if (!await readSession(request, env) && !await readGuestCookie(request, env)) return new Response(null, { status: 401 });
      return script(request, env, url.pathname);
    case '/profile.js':
    case '/launches.js':
    case '/network.js':
    case '/asks.js':
    case '/playbooks.js':
    case '/bounties.js':
    case '/radar.js':
    case '/sunday.js':
    case '/organizer.js':
    case '/inbox.js':
    case '/home.js':
    case '/guests.js':
      if (!await readSession(request, env)) return new Response(null, { status: 401 });
      return script(request, env, url.pathname);
    case '/comments.css':
    case '/identity.css':
    case '/nav.css': {
      if (!await readSession(request, env)) return new Response(null, { status: 401 });
      const asset = await env.ASSETS.fetch(new URL(url.pathname, request.url));
      return new Response(asset.body, { status: asset.status, headers: { 'Content-Type': 'text/css; charset=utf-8' } });
    }
    case '/api/comments':
      return readComments(request, env);
    case '/api/organizer':
      return organizer(request, env);
    case '/api/me/notifications':
      return inbox(request, env, saving);
    case '/api/me/nav':
      return navigation(request, env);
    case '/api/home':
      return home(request, env);
    case '/api/me/starter':
      return starter(request, env, saving);
    case '/api/search':
      return search(request, env);
    case '/api/me/follows':
      return saving ? follow(request, env) : new Response(null, { status: 405 });
    case '/api/me/bookmarks':
      return saving ? bookmark(request, env) : new Response(null, { status: 405 });
    case '/api/me/coauthors':
      return saving ? coauthorAnswer(request, env) : new Response(null, { status: 405 });
    case '/api/guests':
      return guestsPage(request, env);
    case '/api/me/guests':
      return saving ? guestAction(request, env) : new Response(null, { status: 405 });
    case '/api/me/guest-sharing':
      return saving ? saveSharing(request, env) : new Response(null, { status: 405 });
    case '/api/guest/enter':
      return saving ? guestEnter(request, env, url) : new Response(null, { status: 405 });
    case '/api/guest/logout':
      return saving ? guestLogout(request, url) : new Response(null, { status: 405 });
    case '/api/guest/act':
      return saving ? guestAct(request, env) : new Response(null, { status: 405 });
    case '/api/guest/me':
      return guestMe(request, env);
    case '/api/guest/view':
      return guestView(request, env);
    case '/api/guest/item':
      return guestItem(request, env);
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
    case '/api/playbooks':
      return playbooks(request, env);
    case '/api/playbook':
      return playbook(request, env);
    case '/api/bounties':
      return bounties(request, env);
    case '/api/sunday':
      return sunday(request, env);
    case '/api/me/launches':
      return saving ? profileWrite(request, env, 'new-launch') : new Response(null, { status: 405 });
    case '/api/me/asks':
      return saving ? profileWrite(request, env, 'new-ask') : new Response(null, { status: 405 });
    case '/api/me/playbooks':
      return saving ? profileWrite(request, env, 'new-playbook') : new Response(null, { status: 405 });
    case '/api/me/bounties':
      return saving ? profileWrite(request, env, 'new-bounty') : new Response(null, { status: 405 });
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
  return { viewer: { id: session.id, username: session.name }, asked };
}

// Reading the stored directory into memory is most of the work in a request, so the parsed copy
// is kept between requests for as long as the stored text is unchanged. The fingerprint is taken
// from the text on every request, so an update or a removal is picked up at once.
let parsed = { version: null, doc: null };

async function baseDirectory(request, env) {
  let text = await env.DIRECTORY.get('directory');
  // Nothing synced yet: fall back to the fictional demo entries.
  if (!text) text = await (await env.ASSETS.fetch(new URL('/demo.json', request.url))).text();
  const version = versionOf(text);
  if (parsed.version !== version) parsed = { version, doc: JSON.parse(text) };
  return parsed;
}

let selectedDirectory;
async function storedDirectory(request, env) {
  const base = await baseDirectory(request, env);
  if (base.doc.demo) return base;
  const db = await database(env);
  const { results } = await db.prepare(`SELECT m.*, a.hide AS removed FROM catalog_messages AS m
    LEFT JOIN additions AS a ON a.member_id = m.member_id ORDER BY m.posted, m.message_id`).all();
  const omissions = await db.prepare('SELECT member_id FROM catalog_omissions ORDER BY member_id').all();
  // Tags members chose themselves replace the ones worked out for them, wherever an entry is shown.
  const chosen = await db.prepare('SELECT member_id, subjects FROM member_subjects ORDER BY member_id').all();
  if (!results.length && !omissions.results.length && !chosen.results.length) { selectedDirectory = undefined; return base; }
  const ids = omissions.results.map(row => row.member_id);
  const records = JSON.stringify([results, ids, chosen.results]);
  if (selectedDirectory?.base === base && selectedDirectory.records === records) return selectedDirectory.value;
  const doc = withChosenSubjects(includeMessages(withoutOmissions(base.doc, ids), results), chosenSubjects(chosen.results));
  const value = { version: base.version + '-' + versionOf(records), doc };
  selectedDirectory = { base, records, value };
  return value;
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
    ready = (async () => {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS additions (member_id TEXT PRIMARY KEY, links TEXT NOT NULL, contact TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, hide TEXT NOT NULL DEFAULT '[]')").run();
      const columns = await env.DB.prepare('PRAGMA table_info(additions)').all();
      const missing = (name) => !(columns.results || []).some((column) => column.name === name);
      for (const [name, definition] of [['revision', 'INTEGER NOT NULL DEFAULT 1'], ['hide', "TEXT NOT NULL DEFAULT '[]'"]]) {
        if (!missing(name)) continue;
        try {
          await env.DB.prepare(`ALTER TABLE additions ADD COLUMN ${name} ${definition}`).run();
        } catch (error) {
          // Another new Worker instance may have completed the same one-time migration first.
          if (!/duplicate column/i.test(String(error && error.message))) throw error;
        }
      }
      await ensureCatalog(env.DB);
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS revoked_sessions (session_id TEXT PRIMARY KEY, expires INTEGER NOT NULL)').run();
    })();
    readyDatabases.set(env.DB, ready);
    ready.catch(() => readyDatabases.delete(env.DB));
  }
  await ready;
  return env.DB;
}

// What the given members added, as a Map of Discord id -> { links, contact }. If the store cannot
// be read, entries are shown without additions rather than not at all.
async function additionsFor(env, memberIds) {
  const found = new Map();
  if (!env.DB || !memberIds.length) return found;
  try {
    const db = await database(env);
    const marks = memberIds.map(() => '?').join(', ');
    const { results } = await db.prepare(`SELECT member_id, links, contact, revision, hide FROM additions WHERE member_id IN (${marks})`).bind(...memberIds).all();
    for (const row of results || []) {
      try {
        found.set(row.member_id, { links: JSON.parse(row.links), contact: JSON.parse(row.contact), revision: Number(row.revision) || 1, hide: cleanHide(JSON.parse(row.hide || '[]')) || [] });
      } catch {
        // An unreadable row is treated as nothing added.
      }
    }
  } catch (error) {
    console.error('Could not read members\' additions:', error);
  }
  return found;
}

// Who has removed their age, school year or location: a Map of Discord id -> kinds removed.
// Unlike additions, this fails closed. If it cannot be read the answer is null, and the view then
// hides all of those for everyone rather than show one that somebody turned off.
async function hiddenChoices(env) {
  const found = new Map();
  if (!env.DB) return found;
  try {
    const db = await database(env);
    const { results } = await db.prepare("SELECT member_id, hide FROM additions WHERE hide != '[]'").all();
    for (const row of results || []) {
      let kinds = null;
      try { kinds = cleanHide(JSON.parse(row.hide)); } catch { /* unreadable: treated as hiding everything */ }
      found.set(row.member_id, kinds || HIDEABLE);
    }
    return found;
  } catch (error) {
    console.error('Could not read what members hide; hiding every age, school year and location for this request:', error);
    return null;
  }
}

// Link names only after the member has saved a page for SQS readers.
async function sharedProfileUrls(db, identities, memberIds) {
  const urls = new Map();
  if (!db || !memberIds.length) return urls;
  const marks = memberIds.map(() => '?').join(',');
  const { results } = await db.prepare(`SELECT p.member_id FROM member_pages p
    WHERE p.visibility = 'sqs' AND p.member_id IN (${marks})
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = p.member_id)`).bind(...memberIds).all();
  for (const row of results) urls.set(row.member_id, '/profile#' + identities.byMember.get(row.member_id));
  return urls;
}

// One page of summaries: who matches the search, in the order asked for.
async function directory(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;

  const { version, doc } = await storedDirectory(request, env);
  const list = listView(doc, viewer, {
    q: asked.get('q'),
    subject: asked.get('s'),
    sort: asked.get('sort'),
    page: asked.get('page'),
  }, await hiddenChoices(env), rolesFor(env));
  // Everyone on this page: the list's entries, then the Academy team shown above the first page.
  const ids = [...list.memberIds, ...list.teamIds];
  const additions = await additionsFor(env, ids);
  // A member can add to their entry only if they have one of their own and there is somewhere to keep it.
  const ownId = ownEntryId(doc, viewer);
  const canEdit = Boolean(env.DB && ownId);
  const page = list.build(additions, await avatarPaths(doc, env));
  const people = [...page.entries, ...page.team];
  const identities = await profileIndex(doc);
  const shared = await sharedProfileUrls(env.DB, identities, ids);
  people.forEach((person, index) => {
    const url = shared.get(ids[index]);
    if (url) person.catalogProfileUrl = url;
  });
  const dates = await updateDates(env.DB, ids, ownId).catch(() => {
    console.error('Could not load progress update dates.');
    return null;
  });
  people.forEach((person, i) => {
    if (!dates) { person.more = true; return; }
    const days = dates.get(ids[i]);
    if (days?.length) person.updateDates = days;
  });
  if (env.DB && !doc.demo) {
    const statuses = await statusesFor(await database(env), ids, ownId).catch(() => new Map());
    people.forEach((person, i) => {
      const live = statuses.get(ids[i]);
      if (live) person.now = live;
    });
  }
  const editProfileUrl = canEdit && !doc.demo ? '/profile#' + identities.byMember.get(ownId) : null;
  // A member can choose their own subject tags, from the catalog's list. The revision says
  // whether they have chosen before (0: the tags are still the ones worked out for them).
  let subjectChoices = null;
  if (canEdit && !doc.demo) {
    subjectChoices = subjectNames;
    const own = page.entries.find((person) => person.you);
    if (own) {
      const row = await (await database(env)).prepare('SELECT revision FROM member_subjects WHERE member_id = ?').bind(ownId).first();
      own.subjectRevision = row ? Number(row.revision) : 0;
    }
  }
  // Staff and moderators get a link to the organizer view; moderators also see how many posts wait.
  const roles = rolesFor(env);
  const organizing = canOrganize(viewer.id, roles);
  const openReports = organizing && isModerator(viewer.id, roles) && env.DB ? await openReportCount(await database(env)).catch(() => 0) : 0;
  return json({ version, canEdit, editProfileUrl, subjectChoices, ...(organizing ? { organizer: true, openReports } : {}), ...page });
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
  const { doc } = await storedDirectory(request, env);
  const memberId = await resolveProfile(doc, asked.get('key'));
  if (!memberId) return unavailable();
  const additions = await additionsFor(env, [memberId]);
  const person = memberProfile(doc, viewer, memberId, await hiddenChoices(env), additions.get(memberId), rolesFor(env), await avatarPaths(doc, env));
  if (!person) return unavailable();
  if (!env.DB) return json({ person, canEdit: false, page: { tree: [], layout: [...SECTIONS] }, projects: [], launches: [], updates: [], status: null, trips: [] });
  const db = await database(env);
  if (await db.prepare('SELECT member_id FROM catalog_omissions WHERE member_id = ?').bind(memberId).first()) return unavailable();

  const own = Boolean(person.you);
  const page = await pageFor(db, memberId);
  const shown = own || page.visibility !== 'private';
  // A README a moderator hid is shown to its author only, with a note saying so.
  const pageHidden = Boolean(await db.prepare("SELECT 1 AS hidden FROM moderation_hides WHERE kind = 'page' AND target_id = ?").bind(memberId).first());
  const tree = shown && (own || !pageHidden) ? await proxied(page.tree, env) : [];
  const live = shown ? await statusAndTripsFor(db, memberId, own) : { status: null, trips: [] };
  return json({
    person,
    canEdit: own && !doc.demo,
    // The markdown itself and the page's settings go only to the member whose page it is.
    page: own ? { tree, layout: page.layout, readme: page.readme, visibility: page.visibility, revision: page.revision, ...(pageHidden ? { hidden: true } : {}) } : { tree, layout: page.layout },
    projects: shown ? await projectsFor(db, memberId) : [],
    // Their own launches, then the ones they co-wrote (with whose they are).
    launches: shown ? await pageLaunches(db, doc, viewer, env, memberId) : [],
    ...(shown ? await pageVouches(db, doc, viewer, env, memberId, own) : { vouches: [] }),
    // Oldest first, as the entry in the directory shows them.
    updates: await updatesFor(db, memberId, own),
    status: live.status,
    trips: live.trips,
    // Following: whether the reader follows this member; on their own page, how many follow them.
    ...(await followState(db, doc, viewer, memberId, own)),
  });
}

async function followState(db, doc, viewer, memberId, own) {
  const readerId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!readerId) return {};
  if (own) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM follows WHERE followee_id = ?').bind(memberId).first();
    return { followers: Number(row ? row.n : 0) };
  }
  return { following: await isFollowing(db, readerId, memberId) };
}

async function readComments(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'This discussion is unavailable.' }, 404);
  const { doc } = await storedDirectory(request, env);
  const { status, ...result } = await commentsFor(await database(env), await membersFor(doc, viewer, env),
    doc.demo ? null : ownEntryId(doc, viewer), viewer.username, 'GET', Object.fromEntries(asked));
  return json(result, status);
}

// ---------- who someone is: role flairs and Discord profile pictures ----------

// Map of member ID -> the page's address for their profile picture, for listed members who have one.
async function avatarPaths(doc, env) {
  const paths = new Map();
  if (!env.DB || doc.demo) return paths;
  const [hashes, identities] = await Promise.all([
    database(env).then(allAvatars).catch(() => new Map()),
    profileIndex(doc),
  ]);
  for (const [id, hash] of hashes) {
    const key = identities.byMember.get(id);
    if (key) paths.set(id, avatarPath(key, hash));
  }
  return paths;
}

// Byline fields for everyone listed, with their flair and picture.
async function membersFor(doc, viewer, env) {
  return listedMembers(doc, viewer, rolesFor(env), await avatarPaths(doc, env));
}

// A member's Discord profile picture, fetched through the image proxy. Only for signed-in members,
// and only a member's current picture: an old or made-up address gets "Not found". Pages only ever
// hold addresses for people who are listed (see avatarPaths), and scripts/forget.mjs deletes the row.
async function avatar(request, env, ctx, key, hash) {
  const session = await readSession(request, env, false);
  if (!session) return new Response(null, { status: 401 });
  if (!env.DB) return new Response(null, { status: 404 });
  const memberId = await avatarOwner(await database(env), key, hash).catch(() => null);
  if (!memberId) return new Response(null, { status: 404 });
  const path = await proxiedImagePath(avatarAddress(memberId, hash), env.SESSION_SECRET);
  return image(new Request(new URL(path, request.url), { headers: request.headers }), env, ctx);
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
  const { status, ...body } = await fileReport(await database(env), viewer.id, await withPageMember(doc, input));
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
    else if (target.kind === 'playbook') url = '/playbooks#' + target.id;
    else if (target.kind === 'bounty') url = '/bounties#' + target.id;
    else if (target.kind === 'post-comment') url = (target.postKind === 'bounty' ? '/bounties#' : '/playbooks#') + target.postId;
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
  const members = await membersFor(doc, viewer, env);
  const db = env.DB && !doc.demo ? await database(env) : null;
  const stats = await organizerStats(db, members);
  const moderator = isModerator(viewer.id, roles);
  if (!moderator || !db) return json({ stats, moderator, reasons: REASONS });
  const identities = await profileIndex(doc);
  const queue = await moderationQueue(db, describer(doc, members, identities));
  // Posts are named to the page by kind and number; a README by its page key.
  const keyed = (item) => (item.kind === 'page' ? { ...item, id: identities.byMember.get(item.id) || '' } : item);
  const actorName = (id) => members.get(id)?.name || roles.get(id)?.flair || 'A moderator';
  return json({
    stats, moderator, reasons: REASONS, kinds: REPORT_KINDS,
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
    : item.type === 'playbook' ? '/playbooks#' + item.id
      : item.type === 'bounty' ? '/bounties#' + item.id
    : item.type === 'launch-update' ? '/launches#' + item.launchId
      : item.type === 'ask' ? '/asks'
        : by.profileUrl || null;
  return { ...item, ...by, ...(url ? { url } : {}), ...(memberId === ownId ? { you: true } : {}) };
}

async function readerContext(request, env, viewer) {
  const { doc } = await storedDirectory(request, env);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  const db = await database(env);
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const byline = bylineMaker(members, await allSharedProfileUrls(db, identities));
  return { doc, ownId, db, members, byline, identities };
}

// The starter checklist on Home (GET), or hiding it or showing it again (POST { hide }).
async function starter(request, env, saving) {
  const { refusal, viewer } = await allow(request, env, saving ? env.DETAIL_LIMITER : env.RATE_LIMITER, saving ? 'edit' : 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ starter: null });
  const { ownId, db, identities } = await readerContext(request, env, viewer);
  if (!ownId) return saving ? json({ message: 'You need a catalog entry of your own for this.' }, 403) : json({ starter: null });
  if (saving) {
    const { problem, input } = await readJson(request);
    if (problem) return problem;
    if (typeof input.hide !== 'boolean') return json({ message: 'Reload and try again.' }, 400);
    await hideStarter(db, ownId, input.hide);
  }
  return json({ starter: await starterFor(db, ownId, '/profile#' + identities.byMember.get(ownId)) });
}

// The home feed: everyone's posts, the posts of members the reader follows, or the reader's saved posts.
async function home(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ items: [], next: null, scope: 'all', canFollow: false, following: 0 });
  const { ownId, db, members, byline } = await readerContext(request, env, viewer);
  const scope = asked.get('scope') || 'all';
  const { status, ...result } = await homeFeed(db, ownId, members, { scope, next: asked.get('next') });
  if (status !== 200) return json(result, status);
  const following = ownId ? Number((await db.prepare('SELECT COUNT(*) AS n FROM follows WHERE follower_id = ?').bind(ownId).first()).n) : 0;
  return json({ items: result.items.map((item) => feedLine(item, byline, ownId)), next: result.next, scope, canFollow: Boolean(ownId), following });
}

// One search box for members, launches, asks and offers, progress updates and projects.
async function search(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ query: '', members: [], launches: [], asks: [], updates: [], playbooks: [], bounties: [], projects: [] });
  const { ownId, db, members, byline } = await readerContext(request, env, viewer);
  const { status, ...result } = await searchAll(db, ownId, members, asked.get('q') || '');
  if (status !== 200) return json(result, status);
  const line = (item) => feedLine(item, byline, ownId);
  return json({
    query: result.query,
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
    playbooks: result.playbooks.map(line),
    bounties: result.bounties.map(line),
    projects: result.projects.map((item) => feedLine({ ...item, type: 'project' }, byline, ownId)),
  });
}

// Follow or unfollow a member, named by their page key.
async function follow(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await storedDirectory(request, env);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!ownId) return json({ message: 'You need a catalog entry of your own to follow members.' }, 403);
  if (typeof input.follow !== 'boolean') return json({ message: 'Reload and try again.' }, 400);
  const memberId = await resolveProfile(doc, input.key);
  const members = await membersFor(doc, viewer, env);
  if (!memberId || !members.has(memberId)) return json({ message: 'This member is unavailable.' }, 404);
  const db = await database(env);
  const { status, added, ...result } = await setFollow(db, ownId, memberId, input.follow);
  if (added) await notify(db, { memberId, kind: 'follow', actorId: ownId, targetKind: 'member', targetId: ownId });
  return json(result, status);
}

// Save a post for later, or stop saving it. Only the member who saved it ever sees it.
async function bookmark(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc } = await storedDirectory(request, env);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!ownId) return json({ message: 'You need a catalog entry of your own to save posts.' }, 403);
  const { status, ...result } = await setBookmark(await database(env), ownId, input);
  return json(result, status);
}

// A new launch on a page members can see tells the members who follow its author.
async function tellFollowers(db, memberId, launchId) {
  const page = await pageFor(db, memberId);
  if (page.visibility === 'private') return;
  for (const followerId of await followerIds(db, memberId)) {
    await notify(db, { memberId: followerId, kind: 'followed-launch', actorId: memberId, targetKind: 'launch', targetId: launchId, once: true });
  }
}

// ---------- playbooks and bounties ----------

async function playbookShown({ memberId, body, tree, revision, ...line }, env, doc, viewer, ownId) {
  const members = await membersFor(doc, viewer, env);
  const byline = bylineMaker(members, await allSharedProfileUrls(env.DB, await profileIndex(doc)));
  return { ...line, ...byline(memberId), ...(tree ? { tree: await proxied(tree, env) } : {}),
    ...(memberId === ownId ? { you: true, revision, ...(body !== undefined ? { body } : {}) } : {}) };
}

// Everyone's playbooks, newest or most helpful first, a page at a time.
async function playbooks(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ playbooks: [], next: null, canWrite: false, subjects: subjectNames });
  const { doc, ownId, db, members, byline } = await readerContext(request, env, viewer);
  const { status, ...result } = await playbookList(db, ownId, { sort: asked.get('sort') || 'new', q: asked.get('q') || '', subject: asked.get('subject') || '', next: asked.get('next') });
  if (status !== 200) return json(result, status);
  return json({
    playbooks: result.playbooks.filter((line) => members.has(line.memberId))
      .map(({ memberId, revision, ...line }) => ({ ...line, ...byline(memberId), ...(memberId === ownId ? { you: true } : {}) })),
    next: result.next, canWrite: Boolean(ownId && !doc.demo), subjects: subjectNames,
  });
}

// One playbook in full.
async function playbook(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'This playbook is unavailable.' }, 404);
  const { doc, ownId, db, members } = await readerContext(request, env, viewer);
  const found = await playbookFor(db, asked.get('id'), ownId);
  if (!found || !members.has(found.memberId)) return json({ message: 'This playbook is unavailable.' }, 404);
  return json({ playbook: await playbookShown(found, env, doc, viewer, ownId), canMark: Boolean(ownId) && found.memberId !== ownId, subjects: subjectNames });
}

// Names for a bounty's poster and taker, and for its poster the members who offered (by page key,
// which is what choosing one sends back).
async function bountiesShown(lines, env, doc, viewer, ownId) {
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const byline = bylineMaker(members, await allSharedProfileUrls(env.DB, identities));
  const person = (memberId) => ({ ...byline(memberId), ...(memberId === ownId ? { you: true } : {}) });
  return lines.filter((line) => members.has(line.memberId)).map(({ memberId, takerId, offerList, revision, ...line }) => ({
    ...linkedUpdate(line), ...byline(memberId),
    ...(takerId && members.has(takerId) ? { taker: person(takerId) } : {}),
    ...(memberId === ownId ? { you: true, revision,
      offerList: (offerList || []).filter((offer) => members.has(offer.memberId))
        .map((offer) => ({ ...person(offer.memberId), key: identities.byMember.get(offer.memberId), note: offer.note })) } : {}),
  }));
}

// Open or finished bounties.
async function bounties(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ bounties: [], canWrite: false });
  const { doc, ownId, db } = await readerContext(request, env, viewer);
  const { bounties: found } = await bountyList(db, ownId, { state: asked.get('state') === 'finished' ? 'finished' : 'open', mine: asked.get('mine') === '1' });
  return json({ bounties: await bountiesShown(found, env, doc, viewer, ownId), canWrite: Boolean(ownId && !doc.demo) });
}

// ---------- co-authors and vouches ----------

// Adds who co-wrote each launch: accepted co-authors for everyone; for the author, invitations
// still waiting too; for an invited member, that they are invited (`detail`: one launch in full).
async function withCoauthors(db, lines, members, identities, ownId, detail = false) {
  if (!lines.length) return lines;
  const found = await coauthorsOf(db, lines.map((line) => line.id));
  const shared = await allSharedProfileUrls(db, identities);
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

// A member's page lists their own launches and, after them, those they co-wrote.
async function pageLaunches(db, doc, viewer, env, memberId) {
  const readerId = ownEntryId(doc, viewer);
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const own = (await launchesBy(db, memberId, readerId)).map(({ memberId: owner, ...line }) => line);
  const others = [];
  for (const id of await coauthoredIds(db, memberId)) {
    const found = await launchFor(db, id, readerId);
    if (!found || !members.has(found.memberId) || found.memberId === memberId) continue;
    const { body, tree, updates, links, memberId: owner, revision, voted, ...line } = found;
    others.push({ ...line, coauthored: true, author: members.get(owner).name });
  }
  return withCoauthors(db, [...own, ...others], members, identities, readerId);
}

// The vouches on a member's page, and what the reader may do: write or change theirs, or (on their
// own page) take any off.
async function pageVouches(db, doc, viewer, env, memberId, own) {
  const readerId = doc.demo ? null : ownEntryId(doc, viewer);
  const members = await membersFor(doc, viewer, env);
  const shared = await allSharedProfileUrls(db, await profileIndex(doc));
  const byline = bylineMaker(members, shared);
  const rows = (await vouchesFor(db, memberId, readerId)).filter((row) => members.has(row.memberId));
  const vouches = rows.map(({ memberId: writer, ...row }) => ({ ...row, ...byline(writer), ...(writer === readerId ? { you: true } : {}) }));
  const page = await pageFor(db, memberId);
  return {
    vouches,
    canVouch: Boolean(readerId && !own && page.visibility !== 'private'),
    ...(own ? { canDismiss: true } : {}),
  };
}

async function launchOwnerInput(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return { refusal };
  if (!env.DB) return { refusal: json({ message: 'Saving is unavailable.' }, 503) };
  const { problem, input } = await readJson(request);
  if (problem) return { refusal: problem };
  const { doc } = await storedDirectory(request, env);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!ownId) return { refusal: json({ message: 'You need a catalog entry of your own for this.' }, 403) };
  return { viewer, input, doc, ownId, db: await database(env) };
}

// The author invites a member by page key ({ key, invite: true }) or takes them off ({ key, invite: false }).
async function coauthorInvite(request, env, launchId) {
  const { refusal, viewer, input, doc, ownId, db } = await launchOwnerInput(request, env);
  if (refusal) return refusal;
  if (typeof input.invite !== 'boolean') return json({ message: 'Reload and try again.' }, 400);
  const memberId = await resolveProfile(doc, input.key);
  const members = await membersFor(doc, viewer, env);
  if (!memberId || !members.has(memberId)) return json({ message: 'This member is unavailable.' }, 404);
  const { status, ...result } = await setCoauthor(db, ownId, launchId, memberId, input.invite);
  if (status !== 200) return json(result, status);
  const found = await launchFor(db, launchId, ownId);
  const [line] = await withCoauthors(db, [{ id: launchId, you: true, memberId: found.memberId }], members, await profileIndex(doc), ownId, true);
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
  const members = await membersFor(doc, viewer, env);
  if (!memberId || !members.has(memberId)) return json({ message: 'This member is unavailable.' }, 404);
  const { status, ...result } = input.remove === true ? await deleteVouch(db, ownId, memberId) : await saveVouch(db, ownId, memberId, input);
  return json(result, status);
}

// ---------- notifications ----------

const NO_INBOX = { notices: [], unread: 0, digest: false, canUse: false };

// The member's inbox: GET lists it (or only counts what is unread), POST marks it read or changes
// whether the weekly ship log comes. Only members with an entry of their own have one.
async function inbox(request, env, saving) {
  const { refusal, viewer, asked } = await allow(request, env, saving ? env.DETAIL_LIMITER : env.RATE_LIMITER, saving ? 'edit' : 'list');
  if (refusal) return refusal;
  if (!env.DB) return json(NO_INBOX);
  const { doc } = await storedDirectory(request, env);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  if (!ownId) return saving ? json({ message: 'You need a catalog entry of your own for an inbox.' }, 403) : json(NO_INBOX);
  const db = await database(env);
  if (saving) {
    const { problem, input } = await readJson(request);
    if (problem) return problem;
    if (typeof input.digest === 'boolean') await setDigest(db, ownId, input.digest);
    if (input.read === 'all') await markRead(db, ownId);
    else if (Number.isSafeInteger(input.read) && input.read > 0) await markRead(db, ownId, input.read);
    return json({ unread: await unreadCount(db, ownId), digest: await digestWanted(db, ownId) });
  }
  if (asked.get('only') === 'count') return json({ unread: await unreadCount(db, ownId) });

  const rows = await noticesFor(db, ownId);
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const ids = (kind) => [...new Set(rows.filter((row) => row.targetKind === kind).map((row) => Number(row.targetId)).filter(Number.isSafeInteger))];
  const launchIds = [...new Set([...ids('launch'), ...rows.map((row) => Number(row.meta?.launchId)).filter((id) => Number.isSafeInteger(id) && id > 0)])];
  const lookup = async (sql, list, ...more) => (list.length
    ? (await db.prepare(sql.replace('(?)', '(' + list.map(() => '?').join(',') + ')')).bind(...list, ...more).all()).results : []);
  // Titles only of what the reader may still see: their own, or what is on a page members can see.
  const visibleTo = (alias, kind) => `(${alias}.member_id = ? OR (NOT EXISTS (SELECT 1 FROM member_pages g WHERE g.member_id = ${alias}.member_id AND g.visibility = 'private')
    AND ${notHidden(kind, alias + '.id')}))`;
  const launchTitles = new Map((await lookup(`SELECT l.id, l.title FROM member_launches l WHERE l.id IN (?) AND ${visibleTo('l', 'launch')}`, launchIds, ownId)).map((r) => [String(r.id), r.title]));
  const askTitles = new Map((await lookup(`SELECT a.id, a.title FROM member_asks a WHERE a.id IN (?) AND ${visibleTo('a', 'ask')}`, ids('ask'), ownId)).map((r) => [String(r.id), r.title]));
  const playbookTitles = new Map((await lookup(`SELECT b.id, b.title, b.member_id FROM member_playbooks b WHERE b.id IN (?) AND ${visibleTo('b', 'playbook')}`, ids('playbook'), ownId)).map((r) => [String(r.id), r.title]));
  const bountyTitles = new Map((await lookup(`SELECT t.id, t.title, t.member_id FROM member_bounties t WHERE t.id IN (?) AND ${visibleTo('t', 'bounty')}`, ids('bounty'), ownId)).map((r) => [String(r.id), r.title]));
  const postComments = new Map((await lookup('SELECT id, kind, target_id FROM post_comments WHERE id IN (?)', ids('post-comment'))).map((r) => [String(r.id), r]));
  const updateOwners = new Map((await lookup('SELECT seq, member_id FROM profile_updates WHERE seq IN (?)', ids('update'))).map((r) => [String(r.seq), r.member_id]));
  const introLabels = new Map((await lookup('SELECT id, target_label FROM intro_requests WHERE id IN (?) AND (requester_id = ? OR connector_id = ?)', ids('intro'), ownId, ownId))
    .map((r) => [String(r.id), r.target_label]));
  const profileOf = (memberId) => (identities.byMember.has(memberId) ? '/profile#' + identities.byMember.get(memberId) : null);

  const notices = rows.map((row) => {
    const launchId = row.targetKind === 'launch' ? row.targetId : row.meta?.launchId ? String(row.meta.launchId) : null;
    let url = null;
    let title = null;
    if (launchId) {
      url = '/launches#' + launchId + (row.targetKind === 'launch' && ['comment', 'mention'].includes(row.kind) ? '-comments' : '');
      title = launchTitles.get(launchId) || null;
    }
    if (row.targetKind === 'ask' || row.targetKind === 'ask-comment') { url = '/asks'; title = askTitles.get(row.targetId) || null; }
    if (row.targetKind === 'update') url = profileOf(updateOwners.get(row.targetId));
    if (row.targetKind === 'page') url = profileOf(ownId);
    if (row.targetKind === 'intro') { url = '/network#requests'; title = introLabels.get(row.targetId) || null; }
    if (row.targetKind === 'week') url = '/sunday#' + row.targetId;
    if (row.targetKind === 'member') url = profileOf(row.targetId);
    if (row.targetKind === 'playbook') { url = '/playbooks#' + row.targetId; title = playbookTitles.get(row.targetId) || null; }
    if (row.targetKind === 'bounty') { url = '/bounties#' + row.targetId; title = bountyTitles.get(row.targetId) || null; }
    if (row.targetKind === 'vouch' && row.kind === 'vouch') url = profileOf(ownId);
    if (row.targetKind === 'guest') { url = '/guests#' + row.targetId; title = row.meta && row.meta.name ? String(row.meta.name) : null; }
    if (row.targetKind === 'reachout') { url = '/guests#requests'; title = row.meta && row.meta.name ? String(row.meta.name) : null; }
    if (row.targetKind === 'post-comment' && postComments.has(row.targetId)) {
      const { kind, target_id: postId } = postComments.get(row.targetId);
      url = (kind === 'bounty' ? '/bounties#' : '/playbooks#') + postId;
    }
    const actor = row.actorId ? members.get(row.actorId) : null;
    return {
      id: row.id, kind: row.kind, about: row.targetKind, count: row.count, read: row.read, created: row.created,
      ...(row.actorId ? { actor: actor ? { name: actor.name, ...bylineIdentity(actor) } : { name: 'A member' } } : {}),
      ...(title ? { title } : {}), ...(url ? { url } : {}),
      ...(row.kind === 'digest' || row.kind === 'intro-answer' || row.kind === 'intro-request' ? { meta: row.meta } : {}),
    };
  });
  return json({ notices, unread: await unreadCount(db, ownId), digest: await digestWanted(db, ownId), canUse: true });
}

// What the shared navigation needs on every page: the unread count, the member's own page, and
// for staff and moderators the organizer link (with how many reports wait, for moderators).
async function navigation(request, env) {
  const { refusal, viewer } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const { doc } = await storedDirectory(request, env);
  const ownId = doc.demo ? null : ownEntryId(doc, viewer);
  const roles = rolesFor(env);
  const organizing = canOrganize(viewer.id, roles);
  const db = env.DB ? await database(env) : null;
  const identities = ownId ? await profileIndex(doc) : null;
  return json({
    canUse: Boolean(ownId && db),
    unread: ownId && db ? await unreadCount(db, ownId) : 0,
    myPage: ownId && identities.byMember.has(ownId) ? '/profile#' + identities.byMember.get(ownId) : null,
    ...(organizing ? { organizer: true, openReports: isModerator(viewer.id, roles) && db ? await openReportCount(db).catch(() => 0) : 0 } : {}),
  });
}

// Hourly upkeep, and on Sunday evening the weekly digest. Returns what it did, for the logs.
async function upkeep(env, now = Date.now(), digest = false) {
  if (!env.DB) return {};
  const db = await database(env);
  const { doc } = await storedDirectory(new Request('https://upkeep.invalid/'), env);
  const members = listedMembers(doc, {}, rolesFor(env));
  const done = { pruned: await pruneNotices(db, now) };
  await db.prepare('DELETE FROM revoked_sessions WHERE expires <= ?').bind(now).run().catch(() => {});
  // Radar stays current: a "Now" line nobody has touched in 30 days is cleared (the city stays),
  // and trips are deleted 30 days after they end.
  const month = 30 * 24 * 60 * 60 * 1000;
  done.staleStatuses = Number((await db.prepare("UPDATE member_status SET building = '', looking_for = '' WHERE updated < ? AND (building <> '' OR looking_for <> '')")
    .bind(now - month).run()).meta?.changes || 0);
  const cutoff = new Date(now - month).toISOString().slice(0, 10);
  done.oldTrips = Number((await db.prepare('DELETE FROM member_trips WHERE end_day < ?').bind(cutoff).run()).meta?.changes || 0);
  if (doc.demo) return done;
  done.reminders = await askReminders(db, members, notHidden('ask', 'a.id'), now);
  if (digest) {
    const week = sundayWeekOf(pacificTodayDate(now)).week;
    const issue = await sundayIssue(db, null, members, () => ({}), { week, now });
    done.digest = issue.status === 200 ? await weeklyDigest(db, members, week, issue.stats, now) : 0;
  }
  console.log('Upkeep: ' + JSON.stringify(done));
  return done;
}

// ---------- launches ----------

// Byline fields come from the current directory even for launches written before a handle changed.
function bylined({ memberId, revision, ...line }, members, shared, ownId) {
  const { name, discord, subjects } = members.get(memberId);
  return { ...line, author: name, authorDiscord: discord, ...bylineIdentity(members.get(memberId)), subjects: subjects.slice(0, 4), ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    ...(memberId === ownId ? { you: true, revision } : {}) };
}

// The same, with its body: the tree for everyone, the markdown only for its author.
async function launchInFull({ body, tree, ...line }, env, members, identities, ownId) {
  const own = line.memberId === ownId;
  const shared = await sharedProfileUrls(env.DB, identities, [line.memberId]);
  return { ...bylined(line, members, shared, ownId), tree: await proxied(tree, env), ...(own ? { body } : {}),
    // Only its author can change an update, so only they are told which version each is.
    updates: own ? line.updates : line.updates.map(({ revision, ...update }) => update) };
}

// Everyone's launches, newest or most upvoted first, a page at a time.
async function launches(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ launches: [], next: null, mine: null });
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const db = await database(env);
  const members = await membersFor(doc, viewer, env);
  // A search also finds launches by the name of who wrote them.
  const q = (asked.get('q') || '').trim().slice(0, MAX_SEARCH);
  const authors = q ? [...members].filter(([, member]) => member.name.toLowerCase().includes(q.toLowerCase())).map(([id]) => id) : [];
  const { status, message, launches: found, next } = await launchFeed(db, ownId, { sort: asked.get('sort'), next: asked.get('next'), q, authors });
  if (status !== 200) return json({ message }, status);
  const identities = await profileIndex(doc);
  const shared = await sharedProfileUrls(db, identities, found.map(line => line.memberId));
  return json({
    // Only people who are in the directory now: a launch does not outlast its author's entry.
    launches: await withCoauthors(db, found.filter((line) => members.has(line.memberId)).map((line) => bylined(line, members, shared, ownId)),
      members, identities, ownId),
    next,
    // What a member needs in order to write one: their own page, and the projects it can be about.
    mine: ownId ? { profileUrl: '/profile#' + identities.byMember.get(ownId),
      projects: (await projectsFor(db, ownId)).map(({ id, title }) => ({ id, title })) } : null,
  });
}

// One launch, in full.
async function launch(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  const unavailable = () => json({ message: 'This launch is unavailable.' }, 404);
  if (!env.DB) return unavailable();
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const members = await membersFor(doc, viewer, env);
  const db = await database(env);
  const found = await launchFor(db, asked.get('id'), ownId);
  if (!found || !members.has(found.memberId)) return unavailable();
  const identities = await profileIndex(doc);
  const [full] = await withCoauthors(db, [await launchInFull(found, env, members, identities, ownId)], members, identities, ownId, true);
  const shown = { launch: full };
  // Upvotes come from members with an entry of their own, on launches that are not theirs.
  if (found.memberId !== ownId) return json({ ...shown, canVote: Boolean(ownId) });
  // For its author: the projects it can be about, and whether their page's switch is hiding it.
  return json({ ...shown, projects: (await projectsFor(db, ownId)).map(({ id, title }) => ({ id, title })),
    onlyYou: (await pageFor(db, ownId)).visibility === 'private' });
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

async function networkDirectory(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const empty = { contacts: [], categories: Object.fromEntries(CATEGORIES.map((c) => [c, 0])), totalContacts: 0,
    wishlistMatches: [], pendingInboxCount: 0, onlyYou: false, mine: null, choices: { categories: CATEGORIES, warmths: WARMTHS } };
  if (!env.DB) return json(empty);
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const members = await membersFor(doc, viewer, env);
  const db = await database(env);
  const allContacts = await visibleContacts(db, ownId, members);
  const allWishlist = await visibleWishlist(db, ownId, members);
  const ownWishlist = ownId ? allWishlist.filter((w) => w.memberId === ownId) : [];
  const memberIds = [...new Set([...allContacts.map((c) => c.memberId), ...allWishlist.map((w) => w.memberId)])];
  const identities = await profileIndex(doc);
  const shared = await sharedProfileUrls(db, identities, memberIds);
  const byline = networkByline(members, shared);

  const mineOnly = asked.get('mine') === '1' && Boolean(ownId);
  const contacts = groupContacts(allContacts, byline, {
    q: asked.get('q') || '',
    category: asked.get('category') || '',
    mine: mineOnly,
    ownId,
  });
  const baseForCounts = mineOnly ? allContacts.filter((c) => c.memberId === ownId) : allContacts;
  const inboxCount = ownId && !doc.demo ? await pendingInboxCount(db, ownId, members) : 0;
  const onlyYou = ownId ? (await pageFor(db, ownId)).visibility === 'private' : false;
  return json({
    contacts,
    categories: categoryCounts(baseForCounts),
    totalContacts: allContacts.length,
    wishlistMatches: ownId ? wishlistPathsFor(ownWishlist, allContacts, byline) : [],
    pendingInboxCount: inboxCount,
    onlyYou,
    mine: ownId && !doc.demo ? {
      profileUrl: '/profile#' + identities.byMember.get(ownId),
      contactCount: allContacts.filter((c) => c.memberId === ownId).length,
      wishlistCount: ownWishlist.length,
    } : null,
    choices: { categories: CATEGORIES, warmths: WARMTHS },
  });
}

async function networkWishlist(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  if (!env.DB) return json({ wishlist: [], categories: Object.fromEntries(CATEGORIES.map((c) => [c, 0])), pendingInboxCount: 0, mine: null });
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const members = await membersFor(doc, viewer, env);
  const db = await database(env);
  const allWishlist = await visibleWishlist(db, ownId, members);
  const allContacts = await visibleContacts(db, ownId, members);
  const identities = await profileIndex(doc);
  const shared = await sharedProfileUrls(db, identities, [...new Set(allWishlist.map((w) => w.memberId))]);
  const byline = networkByline(members, shared);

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
    const matchCount = wish.fulfilled ? 0 : allContacts.filter((c) => contactMatchesWish(c, wish)).length;
    return {
      id: wish.id,
      day: wish.day,
      target: wish.target,
      handle: wish.handle,
      org: wish.org,
      category: wish.category,
      why: wish.why,
      fulfilled: wish.fulfilled,
      matchCount,
      ...byline(wish.memberId),
      ...(own ? { you: true, revision: wish.revision } : {}),
    };
  });

  const inboxCount = ownId && !doc.demo ? await pendingInboxCount(db, ownId, members) : 0;
  return json({
    wishlist,
    categories: categoryCounts(baseForCounts),
    pendingInboxCount: inboxCount,
    mine: ownId && !doc.demo ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : null,
  });
}

async function networkRequests(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  if (!env.DB) return json({ incoming: [], outgoing: [], canWrite: false, pendingInboxCount: 0 });
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  if (!ownId || doc.demo) return json({ incoming: [], outgoing: [], canWrite: false, pendingInboxCount: 0 });
  const members = await membersFor(doc, viewer, env);
  const db = await database(env);
  const identities = await profileIndex(doc);
  const { results: involved } = await db.prepare(
    'SELECT requester_id, connector_id FROM intro_requests WHERE requester_id = ? OR connector_id = ?'
  ).bind(ownId, ownId).all();
  const ids = [...new Set(involved.flatMap((r) => [r.requester_id, r.connector_id]).filter((id) => members.has(id)))];
  const shared = await sharedProfileUrls(db, identities, ids);
  const { incoming, outgoing } = await requestsFor(db, ownId, members, networkByline(members, shared));
  const pending = incoming.filter((item) => item.status === 'pending').length;
  return json({ incoming, outgoing, canWrite: true, pendingInboxCount: pending });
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
      myTrips: [],
      totals: { nowCount: 0, cityCount: 0, tripCount: 0, overlapCount: 0 },
      onlyYou: false,
      mine: null,
    });
  }
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const db = await database(env);
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const shared = await allSharedProfileUrls(db, identities);
  const byline = (memberId) => {
    const { name, discord, subjects } = members.get(memberId);
    return {
      author: name,
      authorDiscord: discord,
      ...bylineIdentity(members.get(memberId)),
      subjects: subjects.slice(0, 4),
      ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    };
  };
  const feed = await radarFeed(db, ownId, members, byline, {
    city: asked.get('city') || '',
    q: asked.get('q') || '',
    openToMeet: asked.get('meet') === '1',
  });
  const onlyYou = ownId ? (await pageFor(db, ownId)).visibility === 'private' : false;
  return json({
    ...feed,
    onlyYou,
    mine: ownId && !doc.demo ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : null,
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
      issue: { ...meta, number: 0, totalIssues: 0, prevWeek: null, nextWeek: null },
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
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const db = await database(env);
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const shared = await allSharedProfileUrls(db, identities);
  const byline = (memberId) => {
    const { name, discord, subjects } = members.get(memberId);
    return {
      author: name,
      authorDiscord: discord,
      ...bylineIdentity(members.get(memberId)),
      subjects: subjects.slice(0, 4),
      ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    };
  };
  const { status, ...result } = await sundayIssue(db, ownId, members, byline, { week: asked.get('week') || '' });
  if (status !== 200) return json(result, status);
  const onlyYou = ownId ? (await pageFor(db, ownId)).visibility === 'private' : false;
  return json({
    ...result,
    onlyYou,
    mine: ownId && !doc.demo ? { profileUrl: '/profile#' + identities.byMember.get(ownId) } : null,
  });
}

// ---------- asks & offers ----------

async function allSharedProfileUrls(db, identities) {
  const urls = new Map();
  if (!db) return urls;
  const { results } = await db.prepare(`SELECT p.member_id FROM member_pages p
    WHERE p.visibility = 'sqs'
    AND NOT EXISTS (SELECT 1 FROM catalog_omissions o WHERE o.member_id = p.member_id)`).all();
  for (const row of results || []) {
    const key = identities.byMember.get(row.member_id);
    if (key) urls.set(row.member_id, '/profile#' + key);
  }
  return urls;
}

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
  const { doc } = await storedDirectory(request, env);
  const ownId = ownEntryId(doc, viewer);
  const db = await database(env);
  const members = await membersFor(doc, viewer, env);
  const identities = await profileIndex(doc);
  const shared = await allSharedProfileUrls(db, identities);
  const byline = (memberId) => {
    const { name, discord, subjects } = members.get(memberId);
    return {
      author: name,
      authorDiscord: discord,
      ...bylineIdentity(members.get(memberId)),
      subjects: subjects.slice(0, 4),
      ...(shared.has(memberId) ? { profileUrl: shared.get(memberId) } : {}),
    };
  };
  const feed = await asksFeed(db, ownId, members, byline, {
    kind: asked.get('kind') || '',
    q: asked.get('q') || '',
    state: asked.get('state') || 'open',
    mine: asked.get('mine') === '1',
  });
  const onlyYou = ownId ? (await pageFor(db, ownId)).visibility === 'private' : false;
  return json({
    ...feed,
    onlyYou,
    mine: ownId && !doc.demo ? {
      profileUrl: '/profile#' + identities.byMember.get(ownId),
      projects: (await projectsFor(db, ownId)).map(({ id, title }) => ({ id, title })),
    } : null,
    choices: { kinds: ASK_KINDS },
  });
}

const proxied = (tree, env) => withProxiedImages(tree, (address) => proxiedImagePath(address, env.SESSION_SECRET));

// Everything a member changes on their own page comes through here. Whose page it is comes from
// their session, never from what was sent.
async function profileWrite(request, env, action, id) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ message: 'Send changes as JSON.' }, 415);
  }
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { doc } = await storedDirectory(request, env);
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
    case 'preview':
      // Shows a README (or the body of a launch, where videos play) as it would look, without saving it.
      if (typeof input.readme !== 'string' || input.readme.length > MAX_README) return json({ message: 'That is too long to show.' }, 400);
      return json({ tree: await proxied(renderReadme(input.readme, { videos: input.videos === true }).tree, env) });
    case 'page':
      result = await savePage(db, memberId, input);
      if (result.page) result.page.tree = await proxied(result.page.tree, env);
      break;
    case 'new-project': result = await createProject(db, memberId, input); break;
    case 'project': result = await changeProject(db, memberId, id, input, deleting); break;
    case 'new-launch':
    case 'launch':
      result = action === 'new-launch' ? await createLaunch(db, memberId, input) : await changeLaunch(db, memberId, id, input, deleting);
      if (action === 'new-launch' && result.launch) await tellFollowers(db, memberId, result.launch.id);
      if (result.launch) result.launch = await launchInFull(result.launch, env, await membersFor(doc, viewer, env), await profileIndex(doc), memberId);
      break;
    case 'new-ask':
    case 'ask':
      result = action === 'new-ask' ? await createAsk(db, memberId, input) : await changeAsk(db, memberId, id, input, deleting);
      if (result.ask) result.ask = await askBylined(result.ask, env, await membersFor(doc, viewer, env), await profileIndex(doc), memberId);
      break;
    case 'new-playbook':
    case 'playbook':
    case 'helpful':
      result = action === 'new-playbook' ? await createPlaybook(db, memberId, input)
        : action === 'helpful' ? await markHelpful(db, memberId, id, input) : await changePlaybook(db, memberId, id, input, deleting);
      if (result.playbook) result.playbook = await playbookShown(result.playbook, env, doc, viewer, memberId);
      break;
    case 'new-bounty':
    case 'bounty':
    case 'offer':
      if (action === 'bounty' && typeof input.assign === 'string') {
        input.assign = await resolveProfile(doc, input.assign);
        if (!input.assign) return json({ message: 'Choose one of the members who offered to take it.' }, 400);
      }
      result = action === 'new-bounty' ? await createBounty(db, memberId, input)
        : action === 'offer' ? await offerOnBounty(db, memberId, id, input) : await changeBounty(db, memberId, id, input, deleting);
      if (result.bounty) result.bounty = (await bountiesShown([result.bounty], env, doc, viewer, memberId))[0];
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
    case 'new-intro-request': result = await createIntroRequest(db, memberId, await membersFor(doc, viewer, env), input); break;
    case 'intro-request': result = await updateIntroRequest(db, memberId, id, input); break;
    case 'post':
    case 'update':
      result = action === 'post' ? await postUpdate(db, memberId, input) : await changeUpdate(db, memberId, id, input, deleting);
      // Updates are shown oldest first with the introduction, numbered by their place in the list.
      if (result.status === 200) result.updates = await updatesFor(db, memberId, true);
      break;
  }
  const { status, ...body } = result;
  return json(body, status);
}

// A picture from a member's README, fetched by this site on the reader's behalf. Members only,
// like everything else. Whether the session was signed out since is not looked up here: a page
// can hold forty pictures, and all any of them shows is a picture from the public web.
async function image(request, env, ctx) {
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  // Members, and guests for the pictures in what members show them.
  const session = await readSession(request, env, false);
  const guest = session ? null : await readGuestCookie(request, env);
  if (!session && !guest) return new Response(null, { status: 401 });
  const limiter = env.IMAGE_LIMITER;
  return serveImage(request, env.SESSION_SECRET, {
    ctx,
    limit: limiter ? async () => (await limiter.limit({ key: 'image:' + (session ? session.id || 'unknown' : 'guest-' + guest.g) })).success : null,
  });
}

// One person's full intro and contact details, on request and counted separately.
async function entry(request, env) {
  const { refusal, viewer, asked } = await allow(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;

  const key = asked.get('key') || '';
  if (!/^\d{1,6}$/.test(key)) return json({ error: 'not_found' }, 404);
  const { version, doc } = await storedDirectory(request, env);
  // The page's list is out of date: it has to reload before a position means anything.
  if (asked.get('v') !== version) return json({ error: 'stale' }, 409);
  const detail = detailView(doc, viewer, Number(key), await hiddenChoices(env));
  if (!detail) return json({ error: 'not_found' }, 404);
  const additions = await additionsFor(env, [detail.memberId]);
  const response = detail.build(additions.get(detail.memberId));
  const updates = await updatesFor(env.DB, detail.memberId, detail.memberId === ownEntryId(doc, viewer));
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
  let removed;
  try { removed = cleanHide(JSON.parse((stored && stored.hide) || '[]')) || []; } catch { removed = [...HIDEABLE]; }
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

  const tokenResponse = await fetch(DISCORD_API + '/oauth2/token', {
    method: 'POST',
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
  const token = (await tokenResponse.json()).access_token;
  if (!token) return deny('failed');

  // The membership check. Discord answers 404 when the account is not in the server.
  const memberResponse = await fetch(
    `${DISCORD_API}/users/@me/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/member`,
    { headers: { Authorization: 'Bearer ' + token } },
  );
  if (memberResponse.status === 403 || memberResponse.status === 404) return deny('not_member');
  if (!memberResponse.ok) return deny('failed');
  const member = await memberResponse.json();
  // `pending` means they clicked the invite but have not passed the server's membership screening.
  if (member.pending) return deny('pending');
  // Optionally, being in the server is not enough: they must also hold one particular role.
  if (env.DISCORD_ROLE_ID && !(member.roles || []).includes(env.DISCORD_ROLE_ID)) return deny('no_role');

  // A member with an entry: keep the hash of their Discord profile picture so it can be shown with
  // their name. Signing in never fails because of this.
  try {
    const memberId = member.user && String(member.user.id || '');
    if (memberId && env.DB) {
      const { doc } = await storedDirectory(request, env);
      if (!doc.demo && ownEntryId(doc, { id: memberId })) {
        await saveAvatar(await database(env), memberId, (await profileIndex(doc)).byMember.get(memberId), member.user.avatar);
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
      role: env.DISCORD_ROLE_ID || '',
      exp: Date.now() + SESSION_SECONDS * 1000,
    },
    env,
  );
  return redirect('/', [clearState, cookie(SESSION_COOKIE, session, SESSION_SECONDS, url)]);
}

// ---------- guests ----------
//
// Members nominate and cosign guests (investors, angels, people hiring, mentors) on /guests. A guest
// who is in signs in with a private link instead of Discord, gets a cookie of their own (never the
// member cookie: every member route still treats them as signed out), and reads /guest: only what
// members chose to show guests, and nothing about anyone else.

const GUEST_COOKIE = 'sqs_guest';
const GUEST_SECONDS = 7 * 24 * 60 * 60;

// Names for the members who cosign a guest. Cosigners who left the directory are not named.
function guestShown(guest, members, ownId, moderator) {
  const { cosigners, lastSeen, ...rest } = guest;
  const named = cosigners.filter((id) => members.has(id)).map((id) => members.get(id).name);
  return { ...rest, cosigners: named, cosignCount: cosigners.length,
    // When the guest last read the site: for the members who let them in, and for moderators.
    ...((guest.cosigned || moderator) && lastSeen ? { lastSeen } : {}) };
}

// The list of guests, what the reader shares with guests, and what the reader may do.
async function guestsPage(request, env) {
  const { refusal, viewer } = await allow(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const moderator = isModerator(viewer.id, rolesFor(env));
  const choices = { kinds: GUEST_KINDS, shareKinds: SHARE_KINDS, maxCosigns: MAX_COSIGNS };
  if (!env.DB) return json({ guests: [], sharing: null, canNominate: false, moderator, ...choices, board: [], reachouts: [] });
  const { doc, ownId, db, members } = await readerContext(request, env, viewer);
  const guests = await guestList(db, ownId || '');
  return json({
    guests: guests.map((guest) => guestShown(guest, members, ownId, moderator)),
    sharing: ownId ? await guestSharing(db, ownId) : null,
    canNominate: Boolean(ownId && !doc.demo), moderator, ...choices,
    // The board of what guests offer, and the requests guests sent this member.
    board: (await openingBoard(db, ownId, GUEST_ACTIVE)).map(({ guestId, ...opening }) => opening),
    reachouts: ownId ? (await reachoutsTo(db, ownId, GUEST_ACTIVE)).map(({ guestId, memberId, ...reachout }) => reachout) : [],
  });
}

// What the reader shows guests: { shares: ['page', 'launches', 'asks', 'playbooks'], age: true | false }.
async function saveSharing(request, env) {
  const { refusal, input, ownId, db } = await launchOwnerInput(request, env);
  if (refusal) return refusal;
  const { status, ...result } = await saveGuestSharing(db, ownId, input);
  return json(result, status);
}

// { action: 'nominate', name, firm, kind, looking, site, requestId } | { action, id } where action is
// cosign, uncosign or link for members, and approve, unapprove or remove for moderators and staff.
async function guestAction(request, env) {
  const { refusal, viewer } = await allow(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  if (!env.DB) return json({ message: 'Saving is unavailable.' }, 503);
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const { doc, ownId, db, members } = await readerContext(request, env, viewer);
  const moderator = isModerator(viewer.id, rolesFor(env));
  const shown = (result) => (result.guest ? { ...result, guest: guestShown(result.guest, members, ownId, moderator) } : result);
  const action = String(input.action || '');
  if (['approve', 'unapprove', 'remove'].includes(action)) {
    if (!moderator) return json({ message: 'Only moderators and Academy staff can do this.' }, 403);
    const result = action === 'remove' ? await removeGuest(db, input.id) : await approveGuest(db, viewer.id, input.id, action === 'approve');
    if (result.status === 200) {
      await db.prepare('INSERT INTO moderation_log (actor_id, action, kind, target_id, note, created) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(viewer.id, action, 'guest', String(input.id), '', Date.now()).run().catch(() => {});
      if (result.became) await guestIn(db, result.guest, viewer.id);
    }
    const { status, became, ...rest } = shown(result);
    return json(rest, status);
  }
  if (action === 'link') {
    const result = await makeSignInLink(db, ownId || '', input.id, moderator);
    if (result.status !== 200) return json({ message: result.message }, result.status);
    return json({ link: new URL(request.url).origin + '/guest#' + result.token });
  }
  if (!ownId || doc.demo) return json({ message: 'You need a catalog entry of your own for this.' }, 403);
  let result;
  if (action === 'nominate') result = await nominateGuest(db, ownId, input);
  else if (action === 'cosign' || action === 'uncosign') result = await cosignGuest(db, ownId, input.id, action === 'cosign');
  else if (action === 'answer') {
    const { status, reachout, ...rest } = await answerReachout(db, ownId, input.id, input);
    return json(reachout ? { reachout: { id: reachout.id, status: reachout.status, ...(reachout.reply ? { reply: reachout.reply } : {}) } } : rest, status);
  } else if (action === 'interest') {
    const { status, ...rest } = await setInterest(db, ownId, input.id, input, GUEST_ACTIVE);
    return json(rest, status);
  } else return json({ message: 'Reload and try again.' }, 400);
  if (result.status === 200 && result.became) await guestIn(db, result.guest, ownId);
  const { status, became, ...rest } = shown(result);
  return json(rest, status);
}

// Tells everyone who cosigns a guest that the guest is in, so one of them can send the sign-in link.
async function guestIn(db, guest, actorId) {
  const { results } = await db.prepare('SELECT member_id FROM guest_cosigns WHERE guest_id = ?').bind(guest.id).all();
  for (const { member_id: memberId } of results) {
    await notify(db, { memberId, kind: 'guest-in', actorId, targetKind: 'guest', targetId: guest.id, meta: { name: guest.name } });
  }
}

async function sealGuest(data, env) {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(data)));
  // Signed over a different text than a member session, so neither cookie can pass for the other.
  const signature = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode('guest:' + payload));
  return payload + '.' + toBase64Url(new Uint8Array(signature));
}

async function readGuestCookie(request, env) {
  const [payload, signature] = (readCookie(request, GUEST_COOKIE) || '').split('.');
  if (!payload || !signature) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await sessionKey(env), fromBase64Url(signature), new TextEncoder().encode('guest:' + payload));
    if (!valid) return null;
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return data.kind === 'guest' && Number.isSafeInteger(data.g) && data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

// The checks for a guest's own requests: the page's own request, a guest still let in whose link
// has not changed, and an allowance per minute.
async function allowGuest(request, env, limiter, what) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  const origin = request.headers.get('Origin');
  if (request.headers.get('X-Catalog-Page') !== '1' || (fetchSite && fetchSite !== 'same-origin')
      || (origin && origin !== new URL(request.url).origin)) {
    return { refusal: json({ error: 'page_only' }, 403) };
  }
  const cookieData = await readGuestCookie(request, env);
  if (!cookieData || !env.DB) return { refusal: json({ error: 'sign_in_required' }, 401) };
  const db = await database(env);
  const guest = await guestForSession(db, cookieData.g, cookieData.v);
  if (!guest) return { refusal: json({ error: 'sign_in_required' }, 401) };
  if (limiter) {
    const { success } = await limiter.limit({ key: `guest-${what}:${guest.id}` });
    if (!success) {
      console.log(`Rate limit reached by guest ${guest.id} (${what})`);
      return { refusal: json({ error: 'slow_down' }, 429, { 'Retry-After': '60' }) };
    }
  }
  return { guest, db, asked: new URLSearchParams(request.headers.get('X-Catalog-Query') || '') };
}

// { token } from the sign-in link: a guest cookie if the guest is still in.
async function guestEnter(request, env, url) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('X-Catalog-Page') !== '1' || (fetchSite && fetchSite !== 'same-origin')) return json({ error: 'page_only' }, 403);
  if (!env.DB) return json({ message: 'Signing in is unavailable.' }, 503);
  if (env.DETAIL_LIMITER) {
    const { success } = await env.DETAIL_LIMITER.limit({ key: 'guest-enter:' + (request.headers.get('CF-Connecting-IP') || 'unknown') });
    if (!success) return json({ message: 'Wait a minute and try again.' }, 429, { 'Retry-After': '60' });
  }
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  const found = await guestForToken(await database(env), input.token);
  if (!found) return json({ message: 'This link no longer works. Ask the member who sent it for a new one.' }, 404);
  const sealed = await sealGuest({ kind: 'guest', g: found.id, v: found.version, sid: randomToken(), exp: Date.now() + GUEST_SECONDS * 1000 }, env);
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(GUEST_COOKIE, sealed, GUEST_SECONDS, url) } });
}

function guestLogout(request, url) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('X-Catalog-Page') !== '1' || (fetchSite && fetchSite !== 'same-origin')) return json({ error: 'page_only' }, 403);
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(GUEST_COOKIE, '', 0, url) } });
}

// Who may be shown to guests, for each kind of post: listed members who turned that kind on.
async function guestReach(request, env, db) {
  const { doc } = await storedDirectory(request, env);
  const members = listedMembers(doc, {}, rolesFor(env));
  const identities = await profileIndex(doc);
  const sharing = {};
  for (const kind of SHARE_KINDS) {
    sharing[kind] = new Map([...await sharingMembers(db, kind)].filter(([id]) => members.has(id)));
  }
  // A guest's byline: the name, and the page key only if the member shows guests their page.
  const byline = (memberId) => ({
    author: members.get(memberId).name,
    ...(sharing.page.has(memberId) ? { authorKey: identities.byMember.get(memberId) } : {}),
  });
  return { doc, members, identities, sharing, byline };
}

// Who the guest is and who let them in.
async function guestMe(request, env) {
  const { refusal, guest } = await allowGuest(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const { doc } = await storedDirectory(request, env);
  const members = listedMembers(doc, {}, rolesFor(env));
  return json({ guest: { name: guest.name, firm: guest.firm, kind: guest.kind, cosigners: guest.cosigners.filter((id) => members.has(id)).map((id) => members.get(id).name) } });
}

// Everything guests may read, newest first: people, launches, open asks and playbooks.
async function guestView(request, env) {
  const { refusal, guest, db, asked } = await allowGuest(request, env, env.RATE_LIMITER, 'list');
  if (refusal) return refusal;
  const { members, sharing, byline } = await guestReach(request, env, db);
  const tab = asked.get('tab') || 'people';
  if (tab === 'people') {
    const people = [...sharing.page.keys()].map((memberId) => ({ ...byline(memberId), subjects: members.get(memberId).subjects.slice(0, 4),
      ...(sharing.reach.has(memberId) ? { canReach: true } : {}) }))
      .sort((a, b) => a.author.localeCompare(b.author));
    return json({ people });
  }
  if (tab === 'launches') {
    const { status, message, launches: found, next } = await launchFeed(db, '', { sort: asked.get('sort') === 'top' ? 'top' : 'new', next: asked.get('next') });
    if (status !== 200) return json({ message }, status);
    return json({ next, launches: found.filter((line) => sharing.launches.has(line.memberId))
      .map(({ memberId, revision, voted, ...line }) => ({ ...line, ...byline(memberId) })) });
  }
  if (tab === 'asks') {
    const feed = await asksFeed(db, null, sharing.asks, byline, { state: 'open' });
    return json({ asks: feed.asks });
  }
  if (tab === 'playbooks') {
    const { status, message, playbooks: found, next } = await playbookList(db, '', { sort: asked.get('sort') === 'top' ? 'top' : 'new', next: asked.get('next') });
    if (status !== 200) return json({ message }, status);
    return json({ next, playbooks: found.filter((line) => sharing.playbooks.has(line.memberId))
      .map(({ memberId, revision, marked, ...line }) => ({ ...line, ...byline(memberId) })) });
  }
  if (tab === 'mine') {
    // The guest's own requests and posts. Members who left the directory are not named.
    const named = (memberId) => (members.has(memberId) ? byline(memberId) : { author: 'A former member' });
    const reachouts = (await reachoutsFrom(db, guest.id)).map(({ guestId, memberId, ...reachout }) => ({ ...reachout, ...named(memberId) }));
    const openings = (await openingsOf(db, guest.id)).map(({ guestId, interest, ...opening }) => ({ ...opening,
      interest: interest.filter((row) => members.has(row.memberId)).map(({ memberId, ...row }) => ({ ...row, ...byline(memberId) })) }));
    return json({ reachouts, openings, openingKinds: OPENING_KINDS });
  }
  return json({ message: 'Reload and try again.' }, 400);
}

// What a guest does: { action: 'reach', key, body, requestId } asks to reach a member who allows it;
// 'withdraw' { id } takes back an unanswered request; 'open' { kind, title, body, requestId } posts
// on the board; 'close' and 'delete' { id } take a post off it.
async function guestAct(request, env) {
  const { refusal, guest, db } = await allowGuest(request, env, env.DETAIL_LIMITER, 'edit');
  if (refusal) return refusal;
  const { problem, input } = await readJson(request);
  if (problem) return problem;
  let result;
  if (input.action === 'reach') {
    const { doc, sharing } = await guestReach(request, env, db);
    const memberId = await resolveProfile(doc, input.key);
    if (!memberId || !sharing.reach.has(memberId)) return json({ message: 'This member does not take requests from guests.' }, 404);
    result = await createReachout(db, guest.id, memberId, input);
    if (result.created) await notify(db, { memberId, kind: 'guest-reachout', targetKind: 'reachout', targetId: result.reachout.id, meta: { name: guest.name } });
    if (result.reachout) result = { status: 200, reachout: { id: result.reachout.id, status: result.reachout.status } };
  } else if (input.action === 'withdraw') result = await withdrawReachout(db, guest.id, input.id);
  else if (input.action === 'open') {
    result = await createOpening(db, guest.id, input);
    if (result.opening) result = { status: 200, opening: { id: result.opening.id } };
  } else if (input.action === 'close' || input.action === 'delete') result = await closeOpening(db, guest.id, input.id, input.action === 'delete');
  else return json({ message: 'Reload and try again.' }, 400);
  const { status, ...rest } = result;
  return json(rest, status);
}

// One person's page, launch or playbook in full, if its member shows that to guests.
async function guestItem(request, env) {
  const { refusal, db, asked } = await allowGuest(request, env, env.DETAIL_LIMITER, 'detail');
  if (refusal) return refusal;
  const { doc, members, sharing, byline } = await guestReach(request, env, db);
  const kind = asked.get('kind');
  const unavailable = () => json({ message: 'This is unavailable.' }, 404);
  if (kind === 'person') {
    const memberId = await resolveProfile(doc, asked.get('key'));
    if (!memberId || !sharing.page.has(memberId)) return unavailable();
    const page = await pageFor(db, memberId);
    const pageHidden = Boolean(await db.prepare("SELECT 1 AS hidden FROM moderation_hides WHERE kind = 'page' AND target_id = ?").bind(memberId).first());
    const age = sharing.page.get(memberId).age ? ageFor(doc, memberId, await hiddenChoices(env)) : null;
    const launches = sharing.launches.has(memberId)
      ? (await launchesBy(db, memberId, '')).map(({ memberId: _, revision, voted, ...line }) => line) : [];
    return json({ person: {
      ...byline(memberId), subjects: members.get(memberId).subjects, ...(age !== null ? { age } : {}), ...(sharing.reach.has(memberId) ? { canReach: true } : {}),
      tree: pageHidden ? [] : await proxied(page.tree, env),
      projects: (await projectsFor(db, memberId)).map(({ revision, ...project }) => project),
      launches,
    } });
  }
  if (kind === 'launch') {
    const found = await launchFor(db, asked.get('id'), '');
    if (!found || !sharing.launches.has(found.memberId)) return unavailable();
    const { memberId, revision, voted, body, tree, updates, ...line } = found;
    return json({ launch: { ...line, ...byline(memberId), tree: await proxied(tree, env), updates: updates.map(({ revision: _, ...update }) => update) } });
  }
  if (kind === 'playbook') {
    const found = await playbookFor(db, asked.get('id'), '');
    if (!found || !sharing.playbooks.has(found.memberId)) return unavailable();
    const { memberId, revision, marked, body, tree, ...line } = found;
    return json({ playbook: { ...line, ...byline(memberId), tree: await proxied(tree, env) } });
  }
  return unavailable();
}

// ---------- sessions: a signed cookie plus a revocation list ----------

async function sealSession(data, env) {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(data)));
  const signature = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode(payload));
  return payload + '.' + toBase64Url(new Uint8Array(signature));
}

async function readSession(request, env, checkRevocation = true) {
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
    const sameRule = data.guild === env.DISCORD_GUILD_ID && (data.role || '') === (env.DISCORD_ROLE_ID || '');
    if (!sameRule || data.exp <= Date.now() || !/^[A-Za-z0-9_-]{20,64}$/.test(String(data.sid || ''))) return null;
    if (checkRevocation && env.DB) {
      const db = await database(env);
      const revoked = await db.prepare('SELECT session_id FROM revoked_sessions WHERE session_id = ? AND expires > ?')
        .bind(data.sid, Date.now()).all();
      if ((revoked.results || []).length) return null;
    }
    return data;
  } catch {
    return null;
  }
}

async function logout(request, env, url) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('X-Catalog-Page') !== '1' || (fetchSite && fetchSite !== 'same-origin')) {
    return json({ error: 'page_only' }, 403);
  }
  const session = await readSession(request, env, false);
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

function sessionKey(env) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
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
  // Nothing is kept by browsers or anything in between, except pictures, which say so themselves.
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
