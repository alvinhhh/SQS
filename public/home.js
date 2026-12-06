import { avatar, button, element, flair, requestJSON, showMessage, wireChrome } from './catalog-client.js';

// Home: the feed (everyone, following, saved) and one search box for the whole catalog.
const byId = (id) => document.getElementById(id);
const notice = (message) => showMessage(byId('notice'), message);
wireChrome(byId('theme'), byId('logout'), notice);

const SCOPES = ['all', 'following', 'saved'];
const HEADINGS = { all: 'Latest', following: 'Following', saved: 'Saved' };
const NOTES = {
  all: 'Launches, updates, playbooks, open asks and open bounties from every member, newest first.',
  following: 'Posts from the members you follow. Follow someone from their page.',
  saved: 'Posts you saved, latest first. Only you see this list.',
};
const EMPTY = {
  all: 'Nothing posted yet.',
  following: 'Nothing here yet. Open a member’s page and choose Follow to see their posts here.',
  saved: 'Nothing saved yet. Choose Save on a post to keep it here.',
};
const KINDS = { launch: 'Launch', 'launch-update': 'Launch update', update: 'Update', ask: 'Ask', project: 'Project', playbook: 'Playbook', bounty: 'Bounty' };
const ASK_KINDS = new Map([['feedback', 'Feedback'], ['intro', 'Intro'], ['collaborator', 'Collaborator'], ['offer', 'Offer'], ['other', 'Ask']]);
// Only addresses on this site, in the forms the server makes.
const safeUrl = (url) => (typeof url === 'string' && /^\/(?:launches#\d{1,16}|profile#[0-9a-f]{64}|asks|playbooks#\d{1,16}|bounties#\d{1,16})$/.test(url) ? url : null);

let scope = SCOPES.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'all';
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
  if (item.type === 'playbook') meta.append(element('span', '', (item.votes || 0) + ' found it helpful'));
  if (item.type === 'bounty' && item.reward) meta.append(element('span', '', 'Offers: ' + item.reward));
  if (!['project', 'playbook', 'bounty'].includes(item.type)) meta.append(element('span', '', item.comments === 1 ? '1 comment' : (item.comments || 0) + ' comments'));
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
  for (const control of byId('scopes').querySelectorAll('button')) {
    control.setAttribute('aria-pressed', String(control.dataset.scope === scope));
    if (control.dataset.scope !== 'all') control.hidden = !canFollow;
  }
  byId('list-heading').textContent = HEADINGS[scope];
  byId('list-note').textContent = NOTES[scope];
}

async function loadFeed(more = false) {
  const mine = ++generation;
  byId('results').hidden = true;
  byId('feed').hidden = false;
  byId('more').hidden = true;
  if (!more) { next = null; byId('feed').replaceChildren(); }
  try {
    const view = await requestJSON('/api/home', { query: { scope, ...(more && next !== null ? { next: String(next) } : {}) } });
    if (mine !== generation) return;
    canFollow = view.canFollow;
    if (!canFollow && scope !== 'all') { scope = 'all'; return loadFeed(); }
    paintScopes();
    byId('loading').hidden = true;
    byId('feed').append(...view.items.map(postRow));
    next = view.next;
    byId('more').hidden = next === null;
    byId('empty').textContent = EMPTY[scope];
    byId('empty').hidden = byId('feed').children.length > 0;
  } catch (error) {
    if (mine === generation) byId('loading').textContent = error.message || 'Could not load the feed. Reload the page to try again.';
  }
}

async function runSearch(words) {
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
    group('Playbooks', (view.playbooks || []).map(postRow), 'feed');
    group('Bounties', (view.bounties || []).map(postRow), 'feed');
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
  typing = setTimeout(() => (words.length >= 2 ? runSearch(words) : loadFeed()), words ? 300 : 0);
});

byId('scopes').addEventListener('click', (event) => {
  const control = event.target.closest('button[data-scope]');
  if (!control || control.dataset.scope === scope) return;
  scope = control.dataset.scope;
  history.replaceState(null, '', scope === 'all' ? '/home' : '/home#' + scope);
  byId('q').value = '';
  loadFeed();
});

byId('more').addEventListener('click', () => loadFeed(true));

// The search box on every other page opens Home at #q=<words>.
function searchFromHash() {
  if (!location.hash.startsWith('#q=')) return false;
  let words = '';
  try { words = decodeURIComponent(location.hash.slice(3)).trim().slice(0, 80); } catch { /* a broken address searches nothing */ }
  history.replaceState(null, '', '/home');
  if (words.length < 2) return false;
  byId('q').value = words;
  runSearch(words);
  return true;
}
window.addEventListener('hashchange', searchFromHash);
if (!searchFromHash()) loadFeed();

// ---------- the starter checklist ----------
//
// A few steps that make a member easy to find and work with, ticked off from what they already did.
// It goes away once all are done, or for good when they choose Hide this.
const STARTER_URL = /^\/(?:profile#[0-9a-f]{64}|radar#me|launches#new|asks#new)?$/;

function showStarter(starter) {
  byId('starter').hidden = !starter;
  if (!starter) return;
  byId('starter-count').textContent = starter.done + ' of ' + starter.total + ' done';
  byId('starter-steps').replaceChildren(...starter.steps.map((step) => {
    const item = element('li', step.done ? 'done' : '');
    const box = element('span', 'box', step.done ? '✓' : '');
    if (step.done) { box.setAttribute('role', 'img'); box.setAttribute('aria-label', 'Done:'); } else box.setAttribute('aria-hidden', 'true');
    const label = step.done || !STARTER_URL.test(step.url) ? element('span', '', step.label) : element('a', '', step.label);
    if (label.tagName === 'A') label.href = step.url;
    item.append(box, label);
    return item;
  }));
}

byId('starter-hide').addEventListener('click', async () => {
  byId('starter-hide').disabled = true;
  try {
    showStarter((await requestJSON('/api/me/starter', { method: 'POST', body: { hide: true } })).starter);
    notice('Hidden. You will not see the starter list again.');
  } catch (error) {
    notice(error.message);
  } finally {
    byId('starter-hide').disabled = false;
  }
});

requestJSON('/api/me/starter').then((result) => showStarter(result.starter)).catch(() => { /* Home works without it. */ });
