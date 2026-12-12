import { SEARCH_HANDOFF_KEY, avatar, button, element, flair, pageLink, requestJSON, showMessage, showRetry, wireChrome, wireSearch } from './catalog-client.js';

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
let canFollow;
let loading;
let hidingStarter = false;
let starterHidden = false;
const saving = new Map();
const confirmedSaves = new Map();

function beginRead() {
  loading?.abort();
  // Keep saves that finish during this read, then trust the next fresh one.
  confirmedSaves.clear();
  loading = new AbortController();
  byId('more').hidden = true;
  byId('empty').hidden = true;
  byId('loading').textContent = 'Loading…';
  byId('loading').hidden = false;
  notice('');
  return loading.signal;
}

function linkOr(text, url, className = '') {
  const safe = safeUrl(url);
  const node = element(safe ? 'a' : 'span', className, text);
  if (safe) node.href = safe;
  return node;
}

function saveButton(item) {
  const key = item.type + ':' + item.id;
  if (confirmedSaves.has(key)) item.saved = confirmedSaves.get(key);
  const control = button(item.saved ? 'Saved' : 'Save', () => {
    if (saving.has(key) || !control.isConnected) return;
    notice('');
    const request = requestJSON('/api/me/bookmarks', {
      method: 'POST', body: { kind: item.type, id: item.id, saved: !item.saved },
      validate: result => typeof result.saved === 'boolean',
    });
    saving.set(key, request);
    reflect(request);
  });
  async function reflect(request) {
    control.disabled = true;
    try {
      const after = await request;
      item.saved = after.saved;
      confirmedSaves.set(key, after.saved);
      control.textContent = item.saved ? 'Saved' : 'Save';
      control.setAttribute('aria-pressed', String(item.saved));
    } catch (error) {
      if (control.isConnected && !control.closest('[hidden]')) notice(error.message);
    } finally {
      if (saving.get(key) === request) saving.delete(key);
      control.disabled = false;
    }
  }
  control.setAttribute('aria-pressed', String(Boolean(item.saved)));
  if (saving.has(key)) reflect(saving.get(key));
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
  if (canFollow !== false && item.type !== 'project') {
    const save = saveButton(item);
    save.classList.add('bookmark');
    save.hidden = !canFollow;
    meta.append(save);
  }
  body.append(meta);
  li.append(face, body);
  return li;
}

function personRow(person) {
  const li = element('li');
  li.append(avatar(person.name, person.avatar));
  const text = element('div');
  const by = element('div', 'by');
  by.append(linkOr(person.name, person.profileUrl, 'name'));
  const tag = flair(person);
  if (tag) by.append(tag);
  text.append(by);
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
  const next = Array.isArray(starter?.steps) && starter.steps.find(step => step && !step.done);
  card.hidden = starterHidden || !next || starter.hidden || starter.done >= starter.total
    || scope !== 'all' || byId('q').value.trim().length >= 2;
  if (card.hidden) return;
  const details = element('details');
  const list = element('ol');
  for (const step of starter.steps) {
    const item = element('li');
    item.append(step.done ? element('del', '', step.label) : pageLink(step.label, step.url));
    list.append(item);
  }
  details.append(element('summary', '', 'All steps'), list);
  const hide = button('Hide', async () => {
    if (hidingStarter) return;
    hidingStarter = hide.disabled = true;
    notice('');
    try {
      await requestJSON('/api/me/starter', {
        method: 'POST', body: { hide: true }, validate: result => result.starter === null,
      });
      starterHidden = card.hidden = true;
    } catch (error) {
      if (!card.hidden) notice(error.message);
    } finally {
      hidingStarter = false;
      const current = card.querySelector('button');
      if (current) current.disabled = false;
    }
  });
  hide.disabled = hidingStarter;
  card.replaceChildren(element('strong', '', 'Starter · ' + starter.done + ' of ' + starter.total), pageLink(next.label, next.url), details, hide);
}

async function loadFeed(more = false) {
  if (more && (next === null || byId('more').disabled || byId('more').hidden)) return;
  const signal = beginRead();
  byId('results').hidden = true;
  byId('feed').hidden = false;
  if (!more) showStarter(null);
  if (more) {
    byId('loading').hidden = true;
    byId('more').hidden = false;
    byId('more').disabled = true;
    byId('more').textContent = 'Loading…';
  } else {
    byId('more').hidden = true;
    next = null;
    byId('feed').replaceChildren();
  }
  try {
    const view = await requestJSON('/api/home', {
      signal, query: { scope, ...(more ? { next: String(next) } : {}) },
      validate: result => Array.isArray(result.items) && typeof result.canFollow === 'boolean' && 'next' in result,
    });
    if (signal.aborted) return;
    canFollow = view.canFollow;
    following = Math.max(0, Number(view.following) || 0);
    if (!canFollow && scope !== 'all') { scope = 'all'; return loadFeed(); }
    paintScopes();
    if (!more) showStarter(view.starter);
    if (!more) updateTimes(view);
    byId('loading').hidden = true;
    byId('feed').append(...view.items.map(postRow));
    next = view.next;
    byId('more').disabled = false;
    byId('more').textContent = 'Show more';
    byId('more').hidden = next === null;
    byId('empty').textContent = EMPTY[scope];
    byId('empty').hidden = byId('feed').children.length > 0;
  } catch (error) {
    if (signal.aborted) return;
    const message = error.message || 'Could not load the feed. Try again.';
    if (more) {
      notice(message);
      byId('more').disabled = false;
      byId('more').textContent = 'Try loading more again';
      byId('more').hidden = false;
    } else {
      showRetry(byId('loading'), message, () => loadFeed());
      byId('empty').hidden = true;
    }
  }
}

async function runSearch(words) {
  showStarter(null);
  const signal = beginRead();
  byId('feed').hidden = byId('results').hidden = true;
  try {
    const view = await requestJSON('/api/search', {
      signal, query: { q: words },
      validate: result => ['members', 'launches', 'asks', 'updates', 'projects'].every(key => Array.isArray(result[key])),
    });
    if (signal.aborted) return;
    if (typeof view.canFollow === 'boolean') {
      canFollow = view.canFollow;
      following = Math.max(0, Number(view.following) || 0);
      paintScopeButtons();
    } else if (canFollow === undefined) loadFeedQuietly(signal);
    updateTimes(view);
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
    if (!signal.aborted) showRetry(byId('loading'), error.message, () => runSearch(words));
  }
}

const typing = wireSearch(byId('q'), value => {
  loading?.abort();
  byId('loading').hidden = byId('more').hidden = true;
  if (value.trim().length >= 2) showStarter(null);
}, () => {
  const words = byId('q').value.trim();
  if (words.length >= 2) runSearch(words);
  else loadFeed();
}, 300);

byId('scopes').addEventListener('click', (event) => {
  const control = event.target.closest('button[data-scope]');
  if (!control || (control.dataset.scope === scope && !byId('q').value)) return;
  typing.cancel();
  scope = control.dataset.scope;
  history.replaceState(null, '', scope === 'all' ? '/feed' : '/feed#' + scope);
  byId('q').value = '';
  loadFeed();
});

byId('more').addEventListener('click', () => loadFeed(true));

// Words handed over from the nav search box arrive in tab-scoped sessionStorage (never in the URL).
// Defensively strip any #q= fragment if pasted manually.
function takeSearchHandoff(typed = '') {
  let words = '';
  try {
    words = (sessionStorage.getItem(SEARCH_HANDOFF_KEY) || '').trim().slice(0, 80);
    if (words) sessionStorage.removeItem(SEARCH_HANDOFF_KEY);
  } catch { /* Storage unavailable. */ }
  if (location.hash.startsWith('#q=')) {
    try { words ||= decodeURIComponent(location.hash.slice(3).replace(/\+/g, ' ')).trim().slice(0, 80); } catch { words = ''; }
    history.replaceState(null, '', location.pathname === '/home' ? '/feed' : location.pathname);
  }
  if (typed) words = typed.trim().slice(0, 80);
  if (words.length < 2) return false;
  scope = 'all';
  if (!typed) byId('q').value = words;
  runSearch(words);
  return true;
}
window.addEventListener('hashchange', () => {
  typing.cancel();
  if (takeSearchHandoff()) return;
  scope = SCOPES.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'all';
  byId('q').value = '';
  loadFeed();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
  event.preventDefault();
  byId('q').focus();
});

// The latest edition of The Sidequest Times, named by its dates. The line works without it.
function showTimesLabel(label) {
  if (typeof label === 'string' && label) byId('times-label').textContent = 'Latest edition: ' + label + '.';
}

async function paintTimesLine() {
  try {
    const view = await requestJSON('/api/sunday');
    if (!view || !Array.isArray(view.issues) || !view.issues.length) return;
    const label = view.issue && (view.issue.weekLabel || view.issue.label);
    showTimesLabel(label);
  } catch { /* The plain link stays. */ }
}

let timesLoaded = false;
function updateTimes(view) {
  if (timesLoaded) return;
  timesLoaded = true;
  if ('latest' in view) showTimesLabel(view.latest);
  else paintTimesLine();
}

if (!takeSearchHandoff(byId('q').value)) loadFeed();

// After a search from the address, the scopes still need to know who can follow.
async function loadFeedQuietly(signal) {
  try {
    const view = await requestJSON('/api/home', { signal, query: { scope: 'all' } });
    if (signal.aborted) return;
    canFollow = view.canFollow;
    following = Math.max(0, Number(view.following) || 0);
    paintScopeButtons();
    for (const save of byId('results').querySelectorAll('.bookmark')) save.hidden = !canFollow;
  } catch { /* The search results stand on their own. */ }
}
