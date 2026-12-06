import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { mountNav, sectionOf, handoffSearch, SEARCH_HANDOFF_KEY, pageLink, RETURNABLE } from '../public/catalog-client.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const SIGNED_IN = ['index.html', 'home.html', 'launches.html', 'sunday.html', 'asks.html', 'network.html', 'guests.html', 'radar.html', 'profile.html', 'organizer.html'];
const PRIMARY = ['Directory', 'Feed', 'Launches', 'Asks', 'Networking'];
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Runs mountNav on a page's own nav markup, at `path`, with /api/me/nav answered by `view`.
// `hold` keeps that answer back until the test releases it.
function mount(path, { file = 'asks.html', view = {}, hold = false } = {}) {
  const html = read(file);
  const { window, document } = parseHTML(html);
  let release;
  const answered = new Promise((resolve) => { release = resolve; });
  const location = { pathname: path, hash: '', assigned: null, assign(url) { this.assigned = url; } };
  Object.assign(globalThis, { window, document, location, HTMLElement: window.HTMLElement });
  globalThis.fetch = async (url) => {
    assert.equal(url, '/api/me/nav');
    if (hold) await answered;
    return Response.json(view);
  };
  const done = mountNav(document.getElementById('theme'));
  const nav = document.querySelector('.topnav');
  const sideNav = document.querySelector('.site-nav');
  return { window, document, location, nav, sideNav, done, release };
}

const primaryLinks = (nav) => [...nav.querySelectorAll('.nav-primary a')];
const current = (nav) => primaryLinks(nav).filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.textContent);

test('five primary places, in order, mounted in the horizontal topnav with nothing from dropped pages', async () => {
  const { document, nav, sideNav, done } = mount('/asks');
  await done;
  // Calling mountNav again (as index.html does on every render) must be a complete no-op.
  await mountNav(document.getElementById('theme'));
  await mountNav(document.getElementById('theme'));
  assert.equal(document.querySelectorAll('nav.topnav').length, 1, 'repeated mountNav never duplicates topnav');
  assert.equal(document.querySelectorAll('.nav-meta').length, 1, 'repeated mountNav never nests nav-meta');
  assert.ok(document.querySelector('header.top > .main > nav.topnav'), 'primary links live in top of right column');
  assert.equal(sideNav.querySelector('.nav-primary'), null, 'left sidebar holds only compact utility links');
  assert.deepEqual(primaryLinks(nav).map((link) => link.textContent), PRIMARY);
  assert.deepEqual(primaryLinks(nav).map((link) => link.getAttribute('href')), ['/', '/feed', '/launches', '/asks', '/network']);
  const words = nav.textContent + ' ' + sideNav.textContent;
  for (const gone of ['Inbox', 'Playbooks', 'Bounties', 'Radar', 'Ship log', 'Home']) assert.ok(!words.includes(gone), gone + ' is not in the nav');
  for (const link of [...nav.querySelectorAll('a'), ...sideNav.querySelectorAll('a')]) assert.doesNotMatch(link.getAttribute('href') || '', /inbox|playbooks|bounties/);
});

test('sub-views light up their parent', () => {
  const cases = {
    '/': 'Directory', '/local': 'Directory', '/radar': 'Directory',
    '/feed': 'Feed', '/home': 'Feed',
    '/launches': 'Launches', '/times': 'Launches', '/sunday': 'Launches',
    '/asks': 'Asks', '/network': 'Networking', '/guests': 'Networking',
  };
  for (const [path, name] of Object.entries(cases)) {
    const { nav } = mount(path);
    assert.deepEqual(current(nav), [name], path);
    assert.equal(sectionOf(path), primaryLinks(nav).find((link) => link.textContent === name).getAttribute('href'));
  }
  const { nav } = mount('/profile');
  assert.deepEqual(current(nav), [], 'a member page is none of the five');
});

test('the masthead switchers mark the sub-view each page is', () => {
  const marked = (file) => {
    const { document } = parseHTML(read(file));
    const links = [...document.querySelectorAll('.subnav a')];
    return { all: links.map((link) => link.getAttribute('href')), on: links.filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.textContent.trim()) };
  };
  assert.deepEqual(marked('index.html'), { all: ['/', '/local'], on: ['Members'] });
  assert.deepEqual(marked('radar.html'), { all: ['/', '/local'], on: ['Local'] });
  assert.deepEqual(marked('launches.html'), { all: ['/launches', '/times'], on: ['All launches'] });
  assert.deepEqual(marked('sunday.html'), { all: ['/launches', '/times'], on: ['The Sidequest Times'] });
});

test('My page gets its real address before it is shown, and never a stand-in', async () => {
  const myPage = '/profile#' + 'a'.repeat(64);
  const page = mount('/asks', { view: { myPage }, hold: true });
  const mine = page.document.getElementById('my-page');
  assert.ok(mine, 'the nav makes its own My page link');
  assert.equal(mine.hidden, true);
  assert.equal(mine.getAttribute('href'), null, 'no placeholder address while waiting');
  assert.ok(mine.parentElement.classList.contains('nav-meta'), 'below the rule');
  const hidden = Object.getOwnPropertyDescriptor(page.window.HTMLElement.prototype, 'hidden');
  let hrefWhenShown = 'never shown';
  Object.defineProperty(mine, 'hidden', {
    get() { return hidden.get.call(this); },
    set(value) { if (!value) hrefWhenShown = this.getAttribute('href'); hidden.set.call(this, value); },
  });
  page.release();
  await page.done;
  assert.equal(hrefWhenShown, myPage);
  assert.equal(mine.hidden, false);
});

test('My page stays hidden when the answer has no usable address', async () => {
  const page = mount('/asks', { view: { myPage: '/' } });
  await page.done;
  const mine = page.document.getElementById('my-page');
  assert.equal(mine.hidden, true);
  assert.equal(mine.getAttribute('href'), null);
});

test('Organizer shows only for moderators and Academy staff, with open reports', async () => {
  const member = mount('/asks', { view: {} });
  await member.done;
  assert.equal(member.document.getElementById('organizer-link').hidden, true);

  const moderator = mount('/asks', { view: { organizer: true, openReports: 3 } });
  await moderator.done;
  const link = moderator.document.getElementById('organizer-link');
  assert.equal(link.hidden, false);
  assert.equal(link.textContent, 'Organizer (3 reports)');
  assert.equal(link.getAttribute('href'), '/organizer');
  assert.ok(link.parentElement.classList.contains('nav-meta'));
});

test('the page’s own controls are kept, with the theme button, in the left utility column', async () => {
  const { document, sideNav, done } = mount('/launches', { file: 'launches.html' });
  await done;
  const meta = sideNav.querySelector('.nav-meta');
  assert.ok(meta.contains(document.getElementById('write')), 'Write a launch');
  assert.ok(meta.contains(document.getElementById('theme')));
  assert.equal(document.getElementById('all'), null, 'All launches lives in the masthead now');
});

test('the directory keeps Edit my profile in place of My page', async () => {
  const { document, sideNav, done } = mount('/', { file: 'index.html', view: { myPage: '/profile#' + 'b'.repeat(64) } });
  await done;
  assert.equal(document.getElementById('my-page'), null);
  const meta = sideNav.querySelector('.nav-meta');
  assert.ok(meta.contains(document.getElementById('edit-profile')));
  assert.ok(meta.contains(document.getElementById('shot')));
});

test('no double search bars: nav search appears only on pages without their own search box, and "/" reaches it', async () => {
  for (const path of ['/times', '/guests', '/profile', '/organizer']) {
    const { nav } = mount(path, { file: 'guests.html' });
    assert.equal(nav.querySelectorAll('.nav-search input').length, 1, path);
  }
  const ownSearchPages = [
    ['/', 'index.html'], ['/feed', 'home.html'], ['/home', 'home.html'],
    ['/local', 'radar.html'], ['/launches', 'launches.html'], ['/asks', 'asks.html'], ['/network', 'network.html'],
  ];
  for (const [path, file] of ownSearchPages) {
    const { document, nav } = mount(path, { file });
    assert.equal(nav.querySelector('.nav-search'), null, path + ' has its own box');
    assert.equal(document.querySelectorAll('input[type="search"]').length, 1, 'one search box on ' + path);
  }

  const { window, document, location } = mount('/times', { file: 'sunday.html' });
  const input = document.getElementById('nav-q');
  let focused = 0;
  input.focus = () => { focused++; };
  const press = (target) => {
    const event = new window.Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'key', { value: '/' });
    target.dispatchEvent(event);
    return event;
  };
  assert.equal(press(document.body).defaultPrevented, true);
  assert.equal(focused, 1);
  press(input);
  assert.equal(focused, 1, 'typing "/" into a field is just typing');

  const stored = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => (stored.has(k) ? stored.get(k) : null),
    setItem: (k, v) => stored.set(k, String(v)),
    removeItem: (k) => stored.delete(k),
  };
  input.value = '  rust & robots ';
  input.closest('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.equal(location.assigned, '/feed');
  assert.equal(stored.get(SEARCH_HANDOFF_KEY), 'rust & robots');
  assert.equal(handoffSearch('a b'), '/feed');
  assert.equal(stored.get(SEARCH_HANDOFF_KEY), 'a b');
});

test('pageLink rejects non-internal paths and Directory does not render separate Academy team strip', () => {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  globalThis.document = document;
  assert.equal(pageLink('Good', '/profile#' + 'a'.repeat(64)).tagName, 'A');
  assert.equal(pageLink('Evil', 'https://evil.example').tagName, 'SPAN');
  assert.equal(pageLink('JS', 'javascript:alert(1)').tagName, 'SPAN');
  assert.equal(pageLink('Proto', '//evil.example').tagName, 'SPAN');
  assert.doesNotMatch(read('index.html'), /Not part of peer matching/i);
  assert.doesNotMatch(read('index.html'), /id="team"/i);
});

test('on a narrow screen, Menu folds the list away and opens it', async () => {
  const { nav, done } = mount('/times', { file: 'sunday.html' });
  await done;
  const bar = nav.querySelector('.nav-bar');
  const menu = bar.querySelector('.nav-menu');
  assert.ok(bar.querySelector('.nav-search'), 'search and Menu share one line');
  assert.equal(menu.textContent, 'Menu');
  assert.equal(menu.getAttribute('aria-controls'), 'nav-panel');
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
  assert.equal(nav.classList.contains('open'), false);
  menu.click();
  assert.equal(menu.getAttribute('aria-expanded'), 'true');
  assert.equal(nav.classList.contains('open'), true);
  menu.click();
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
  assert.equal(nav.classList.contains('open'), false);

  const css = read('nav.css');
  assert.match(css, /@media \(max-width: 599px\)[\s\S]*\.topnav:not\(\.open\) \.nav-panel \{ display: none; \}/);
  assert.match(css, /\.topnav \.nav-menu \{ display: none; \}/, 'no Menu button on wide screens');
});

test('every signed-in page loads nav.css; the Inbox is gone', () => {
  for (const file of readdirSync(new URL('../public/', import.meta.url)).filter(name => !name.endsWith('.png'))) {
    assert.doesNotMatch(read(file), /playbooks|bounties|inbox/i, file);
  }
  for (const file of SIGNED_IN) {
    const html = read(file);
    assert.match(html, /<link rel="stylesheet" href="\/nav\.css">/, file);
    assert.doesNotMatch(html, /inbox/i, file);
    assert.doesNotMatch(html, /href="\/(?:sunday|radar|home)"/, file + ' links to the new addresses');
  }
  assert.equal(existsSync(new URL('../public/inbox.html', import.meta.url)), false);
  assert.equal(existsSync(new URL('../public/inbox.js', import.meta.url)), false);
  assert.doesNotMatch(read('catalog-client.js'), /inbox|showUnread/i);
});

test('one list of pages to return to after signing in, in all three places', () => {
  const fromLogin = read('login.html').match(/if \((\/\^\\\/\(\?:profile[^\n]*?\$\/)\.test\(returnTo\)\)/)[1];
  const fromDirectory = read('index.html').match(/if \((\/\^\\\/\(\?:profile[^\n]*?\$\/)\.test\(returnTo \|\| ''\)\)/)[1];
  assert.equal(fromLogin, String(RETURNABLE));
  assert.equal(fromDirectory, String(RETURNABLE));
  const hex = 'c'.repeat(64);
  for (const ok of ['/profile#' + hex, '/launches', '/launches#new', '/launches#new-12', '/launches#7', '/launches#7-comments',
    '/times', '/times#2026-11-29', '/sunday#2026-11-29', '/local', '/local#trips', '/radar#me', '/asks', '/asks#archive',
    '/guests', '/guests#board', '/guests#requests', '/guests#waiting', '/guests#new', '/guests#12', '/asks#new', '/asks#new-3', '/network', '/network#wishlist', '/network#add-wish', '/feed', '/feed#saved', '/home#following', '/organizer']) {
    assert.ok(RETURNABLE.test(ok), ok);
  }
  for (const no of ['/inbox', '/playbooks', '/bounties', '/feed#q=secret', '/asks#mine', '//evil.example', '/profile#abc']) {
    assert.ok(!RETURNABLE.test(no), no);
  }
});

test('the Feed consumes a sessionStorage search handoff without putting words in the address', async () => {
  const html = read('home.html');
  const { window, document } = parseHTML(html);
  const requests = [];
  const stored = new Map([[SEARCH_HANDOFF_KEY, 'solar boats']]);
  const location = { pathname: '/feed', hash: '' };
  Object.assign(globalThis, {
    window, document, location, HTMLElement: window.HTMLElement,
    sessionStorage: {
      getItem: (k) => (stored.has(k) ? stored.get(k) : null),
      setItem: (k, v) => stored.set(k, String(v)),
      removeItem: (k) => stored.delete(k),
    },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  });
  globalThis.fetch = async (url, options = {}) => {
    const query = options.headers && options.headers['X-Catalog-Query'];
    requests.push(url + (query ? '?' + query : ''));
    if (url === '/api/search') return Response.json({ query: 'solar boats', members: [], launches: [], asks: [], updates: [], projects: [] });
    if (url === '/api/home') return Response.json({ items: [], next: null, canFollow: true, following: 4 });
    if (url === '/api/sunday') return Response.json({ issue: { label: 'Nov 23 – 29, 2026' }, issues: [{ week: '2026-11-29' }] });
    return Response.json({});
  };
  await import('../public/home.js?feed=' + Date.now());
  await settle(); await settle(); await settle();
  assert.equal(stored.has(SEARCH_HANDOFF_KEY), false);
  assert.equal(document.getElementById('q').value, 'solar boats');
  assert.ok(requests.includes('/api/search?q=solar+boats'), requests.join(', '));
  assert.equal(document.querySelector('[data-scope="following"]').textContent, 'Following (4)');
  assert.equal(document.getElementById('times-link').getAttribute('href'), '/times');
  assert.equal(document.getElementById('times-label').textContent, 'Latest edition: Nov 23 – 29, 2026.');
  assert.equal(document.querySelector('h1').textContent, 'Feed');
});

test('mountNav renders the one-time changelog dialog, keeps it open to retry on failed POST, and dismisses once saved', async () => {
  const html = read('asks.html');
  const { window, document } = parseHTML(html);
  const posted = [];
  let failNext = true;
  Object.assign(globalThis, {
    window, document, HTMLElement: window.HTMLElement,
    location: { pathname: '/asks', hash: '', assigned: null, assign(url) { this.assigned = url; } },
  });
  globalThis.fetch = async (url, opts = {}) => {
    if (url === '/api/me/nav') {
      return Response.json({
        changelog: { version: '2026-12-06', date: 'Dec 2026', title: 'What’s new', items: [{ title: 'Rogues', body: 'Welcome.', href: '/feed', link: 'Open Feed' }] },
      });
    }
    posted.push({ url, method: opts.method, body: JSON.parse(opts.body) });
    if (failNext) { failNext = false; return new Response('slow down', { status: 429 }); }
    return Response.json({ dismissed: true });
  };
  await mountNav(document.getElementById('theme'));
  const dialog = document.getElementById('changelog-dialog');
  assert.ok(dialog, 'changelog dialog is shown');
  assert.match(dialog.textContent, /What’s new/);
  assert.equal(dialog.querySelector('a').getAttribute('href'), '/feed');
  // First click hits 429: dialog stays open with an error and button re-enabled for retry.
  dialog.querySelector('.changelog-dismiss').click();
  await settle(); await settle();
  assert.ok(document.getElementById('changelog-dialog'), 'dialog stays open on failed dismiss');
  assert.equal(dialog.querySelector('.changelog-dismiss').disabled, false);
  // Retry succeeds and removes dialog.
  dialog.querySelector('.changelog-dismiss').click();
  await settle(); await settle();
  assert.equal(document.getElementById('changelog-dialog'), null);
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[1], { url: '/api/me/changelog', method: 'POST', body: { version: '2026-12-06' } });
});
