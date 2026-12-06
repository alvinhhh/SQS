import { SEARCH_HANDOFF_KEY, avatar, button, element, flair, pageLink, requestJSON, showMessage, wireChrome } from './catalog-client.js';

// Feed: the posts (everyone, following, saved) and one search box for the whole catalog. A search
// from the nav box on any other page arrives via tab-scoped sessionStorage.
const byId = (id) => document.getElementById(id);
const notice = (message) => showMessage(byId('notice'), message);
wireChrome(byId('theme'), byId('logout'), notice);

const SCOPES = ['all', 'following', 'saved'];
const HEADINGS = { all: 'Latest', following: 'Following', saved: 'Saved' };
const NOTES = {
  all: 'Launches, updates and open asks from every member, newest first.',
  following: 'Posts from the members you follow. Follow someone from their page.',
  saved: 'Posts you saved, latest first. Only you see this list.',
};
const EMPTY = {
  all: 'Nothing posted yet.',
  following: 'Nothing here yet. Open a member’s page and choose Follow to see their posts here.',
  saved: 'Nothing saved yet. Choose Save on a post to keep it here.',
};
const KINDS = { launch: 'Launch', 'launch-update': 'Launch update', update: 'Update', ask: 'Ask', project: 'Project' };
const ASK_KINDS = new Map([['feedback', 'Feedback'], ['intro', 'Intro'], ['collaborator', 'Collaborator'], ['offer', 'Offer'], ['other', 'Ask']]);
// Only addresses on this site, in the forms the server makes.
const safeUrl = (url) => (typeof url === 'string' && /^\/(?:launches#\d{1,16}|profile#[0-9a-f]{64}|asks)$/.test(url) ? url : null);

let scope = SCOPES.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'all';
let following = 0;
let next = null;
let canFollow = false;
let generation = 0;     // a newer request makes the answer to an older one go unused

function linkOr(text, url, className = '') {
  const safe = safeUrl(url);
  const node = element(safe ? 'a' : 'span', className, text);
  if (safe) node.href = safe;
  return node;
}

function saveButton(item) {
  const control = button(item.saved ? 'Saved' : 'Save', async () => {
    control.disabled = true;
    try {
      const after = await requestJSON('/api/me/bookmarks', { method: 'POST', body: { kind: item.type, id: item.id, saved: !item.saved } });
      item.saved = after.saved;
      control.textContent = item.saved ? 'Saved' : 'Save';
      control.setAttribute('aria-pressed', String(item.saved));
    } catch (error) {
      notice(error.message || 'Could not save that. Try again.');
    } finally {
      control.disabled = false;
    }
  });
  control.setAttribute('aria-pressed', String(Boolean(item.saved)));
  return control;
}

function postRow(item) {
  const li = element('li');
  const face = avatar(item.author, item.authorAvatar);
  const body = element('div');
  const by = element('div', 'by');
  by.append(linkOr(item.author, item.profileUrl, 'name'));
  const tag = flair(item);
  if (tag) by.append(tag);
  by.append(element('span', 'kind', item.type === 'ask' ? ASK_KINDS.get(item.askKind) || 'Ask' : KINDS[item.type] || 'Post'));
  if (item.day) by.append(element('span', 'day', item.day));
  body.append(by);
  if (item.title) body.append(linkOr(item.title, item.url, 'title'));
  if (item.text) body.append(element('p', 'text', item.text));
  const meta = element('div', 'meta');
  if (item.type === 'launch') meta.append(element('span', '', '▲ ' + (item.votes || 0)));
  if (item.type !== 'project') meta.append(element('span', '', item.comments === 1 ? '1 comment' : (item.comments || 0) + ' comments'));
  if (!item.title && safeUrl(item.url)) meta.append(linkOr(item.type === 'update' ? 'On their page' : 'Open', item.url));
  if (canFollow && item.type !== 'project') meta.append(saveButton(item));
  body.append(meta);
  li.append(face, body);
  return li;
}

function personRow(person) {
  const li = element('li');
  li.append(avatar(person.name, person.avatar));
  const text = element('div');
  const name = linkOr(person.name, person.profileUrl, 'name');
  text.append(name);
  const tag = flair(person);
  if (tag) text.append(' ', tag);
  text.append(element('span', 'sub', ['@' + person.discord, ...(person.subjects || [])].filter(Boolean).join(' · ')));
  li.append(text);
  return li;
}

function paintScopes() {
  paintScopeButtons();
  byId('list-heading').textContent = HEADINGS[scope];
  byId('list-note').textContent = NOTES[scope];
}

function paintScopeButtons() {
  for (const control of byId('scopes').querySelectorAll('button')) {
    control.setAttribute('aria-pressed', String(control.dataset.scope === scope));
    if (control.dataset.scope !== 'all') control.hidden = !canFollow;
    if (control.dataset.scope === 'following') control.textContent = following > 0 ? 'Following (' + following + ')' : 'Following';
  }
}

function showStarter(starter) {
  const card = byId('starter');
  card.hidden = !starter || starter.hidden || starter.done >= starter.total || scope !== 'all' || byId('q').value.trim().length >= 2;
  if (card.hidden) return;
  const details = element('details');
  const list = element('ol');
  for (const step of starter.steps) {
    const item = element('li');
    item.append(step.done ? element('del', '', step.label) : pageLink(step.label, step.url));
    list.append(item);
  }
  details.append(element('summary', '', 'All steps'), list);
  const next = starter.steps.find(step => !step.done);
  const hide = button('Hide', async () => {
    hide.disabled = true;
    try {
      await requestJSON('/api/me/starter', { method: 'POST', body: { hide: true } });
      card.hidden = true;
    } catch (error) { notice(error.message); hide.disabled = false; }
  });
  card.replaceChildren(element('strong', '', 'Starter · ' + starter.done + ' of ' + starter.total), pageLink(next.label, next.url), details, hide);
}

async function loadFeed(more = false) {
  const mine = ++generation;
  byId('results').hidden = true;
  byId('feed').hidden = false;
  if (!more) showStarter(null);
  if (more) {
    byId('more').disabled = true;
    byId('more').textContent = 'Loading…';
  } else {
    byId('more').hidden = true;
    next = null;
    byId('feed').replaceChildren();
  }
  notice('');
  try {
    const view = await requestJSON('/api/home', { query: { scope, ...(more && next !== null ? { next: String(next) } : {}) } });
    if (mine !== generation) return;
    canFollow = view.canFollow;
    following = Math.max(0, Number(view.following) || 0);
    if (!canFollow && scope !== 'all') { scope = 'all'; return loadFeed(); }
    paintScopes();
    if (!more) showStarter(view.starter);
    byId('loading').hidden = true;
    byId('feed').append(...view.items.map(postRow));
    next = view.next;
    byId('more').disabled = false;
    byId('more').textContent = 'Show more';
    byId('more').hidden = next === null;
    byId('empty').textContent = EMPTY[scope];
    byId('empty').hidden = byId('feed').children.length > 0;
  } catch (error) {
    if (mine !== generation) return;
    const message = error.message || 'Could not load the feed. Try again.';
    notice(message);
    if (more) {
      byId('more').disabled = false;
      byId('more').textContent = 'Try loading more again';
      byId('more').hidden = false;
    } else {
      byId('loading').hidden = false;
      byId('loading').textContent = message;
      byId('empty').hidden = true;
    }
  }
}

async function runSearch(words) {
  showStarter(null);
  const mine = ++generation;
  try {
    const view = await requestJSON('/api/search', { query: { q: words } });
    if (mine !== generation) return;
    byId('loading').hidden = true;
    byId('feed').hidden = true;
    byId('more').hidden = true;
    const host = byId('results');
    host.replaceChildren();
    const group = (title, nodes, className) => {
      if (!nodes.length) return;
      const list = element('ul', className);
      list.append(...nodes);
      host.append(element('h3', '', title), list);
    };
    group('Members', view.members.map(personRow), 'people');
    group('Launches', view.launches.map(postRow), 'feed');
    group('Asks & offers', view.asks.map(postRow), 'feed');
    group('Updates', view.updates.map(postRow), 'feed');
    group('Projects', view.projects.map(postRow), 'feed');
    host.hidden = false;
    byId('list-heading').textContent = 'Search';
    byId('list-note').textContent = 'The best few of each kind for “' + view.query + '”.';
    byId('empty').textContent = 'Nothing matched “' + view.query + '”.';
    byId('empty').hidden = host.children.length > 0;
  } catch (error) {
    if (mine === generation) notice(error.message || 'Could not search. Try again.');
  }
}

let typing = 0;
byId('q').addEventListener('input', () => {
  clearTimeout(typing);
  const words = byId('q').value.trim();
  if (words.length >= 2) showStarter(null);
  typing = setTimeout(() => (words.length >= 2 ? runSearch(words) : loadFeed()), words ? 300 : 0);
});

byId('scopes').addEventListener('click', (event) => {
  const control = event.target.closest('button[data-scope]');
  if (!control || control.dataset.scope === scope) return;
  clearTimeout(typing);
  scope = control.dataset.scope;
  history.replaceState(null, '', scope === 'all' ? '/feed' : '/feed#' + scope);
  byId('q').value = '';
  loadFeed();
});

byId('more').addEventListener('click', () => loadFeed(true));

// Words handed over from the nav search box arrive in tab-scoped sessionStorage (never in the URL).
// Defensively strip any #q= fragment if pasted manually.
function takeSearchHandoff() {
  let words = '';
  try {
    words = (sessionStorage.getItem(SEARCH_HANDOFF_KEY) || '').trim().slice(0, 80);
    if (words) sessionStorage.removeItem(SEARCH_HANDOFF_KEY);
  } catch { /* Storage unavailable. */ }
  if (!words && location.hash.startsWith('#q=')) {
    try { words = decodeURIComponent(location.hash.slice(3).replace(/\+/g, ' ')).trim().slice(0, 80); } catch { words = ''; }
    history.replaceState(null, '', location.pathname === '/home' ? '/feed' : location.pathname);
  }
  if (words.length < 2) return false;
  scope = 'all';
  byId('q').value = words;
  loadFeedQuietly().then(() => { if (byId('q').value.trim() === words) runSearch(words); });
  return true;
}
window.addEventListener('hashchange', () => { if (takeSearchHandoff()) clearTimeout(typing); });

document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
  event.preventDefault();
  byId('q').focus();
});

// The latest edition of The Sidequest Times, named by its dates. The line works without it.
async function paintTimesLine() {
  try {
    const view = await requestJSON('/api/sunday');
    if (!view || !Array.isArray(view.issues) || !view.issues.length) return;
    const label = view.issue && (view.issue.weekLabel || view.issue.label);
    if (typeof label === 'string' && label) byId('times-label').textContent = 'Latest edition: ' + label + '.';
  } catch { /* The plain link stays. */ }
}

if (!takeSearchHandoff()) loadFeed();
paintTimesLine();

// After a search from the address, the scopes still need to know who can follow.
async function loadFeedQuietly() {
  try {
    const view = await requestJSON('/api/home', { query: { scope: 'all' } });
    canFollow = view.canFollow;
    following = Math.max(0, Number(view.following) || 0);
    paintScopeButtons();
  } catch { /* The search results stand on their own. */ }
}
