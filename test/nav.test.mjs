// The site navigation every page builds with mountNav: grouped links, search, and the Menu button.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';

globalThis.document = parseHTML('<html><body></body></html>').document;
const { mountNav, searchHash } = await import('../public/catalog-client.js');

async function page(name, path, nav = { canUse: true, unread: 3, myPage: '/profile#' + 'a'.repeat(64) }) {
  const { document } = parseHTML(readFileSync(new URL('../public/' + name + '.html', import.meta.url), 'utf8'));
  globalThis.document = document;
  globalThis.location = { pathname: path, hash: '', href: path };
  globalThis.fetch = async () => ({ ok: true, json: async () => nav });
  await mountNav(document.getElementById('theme'));
  return { document, nav: document.querySelector('.site-nav') };
}
const groups = (nav) => [...nav.querySelectorAll('.nav-group')].filter((group) => !group.hidden).map((group) =>
  [group.querySelector('.nav-label')?.textContent || '', [...group.querySelectorAll('.nav-links > *')].filter((link) => !link.hidden).map((link) => link.textContent)]);

test('every page gets the same groups, with the current page marked', async () => {
  const { nav } = await page('asks', '/asks');
  assert.deepEqual(groups(nav), [
    ['', ['Home', 'Directory']],
    ['Build', ['Launches', 'Ship log', 'Playbooks']],
    ['Connect', ['Network', 'Asks', 'Bounties', 'Radar', 'Guests']],
    ['You', ['Inbox (3)', 'My page']],
  ]);
  assert.equal(nav.querySelector('[aria-current="page"]').textContent, 'Asks');
  // The theme button is kept, after the groups.
  assert.equal(nav.querySelector('.nav-page #theme').tagName, 'BUTTON');
});

test('the You group stays hidden for someone without an entry, and moderators see Organizer', async () => {
  assert.equal(groups((await page('playbooks', '/playbooks', { canUse: false })).nav).length, 3);
  const { nav } = await page('playbooks', '/playbooks', { canUse: true, unread: 0, organizer: true, openReports: 2 });
  assert.deepEqual(groups(nav)[3], ['You', ['Inbox', 'Organizer (2 reports)']]);
});

test('the search box opens Home, except on Home, which has its own', async () => {
  const { nav, document } = await page('bounties', '/bounties');
  const input = nav.querySelector('#site-search');
  input.value = '  robot arms ';
  nav.querySelector('form').dispatchEvent(new document.defaultView.Event('submit', { cancelable: true }));
  assert.equal(location.href, '/home' + searchHash('robot arms'));
  assert.equal(searchHash('a&b #c'), '#q=a%26b%20%23c');
  assert.equal((await page('home', '/home')).nav.querySelector('#site-search'), null);
});

test('the Menu button opens and closes the groups on a phone', async () => {
  const { nav } = await page('radar', '/radar');
  const toggle = nav.querySelector('.nav-toggle');
  const menu = nav.querySelector('#nav-menu');
  assert.equal(menu.dataset.open, 'false');
  toggle.click();
  assert.equal(menu.dataset.open, 'true');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  toggle.click();
  assert.equal(menu.dataset.open, 'false');
});
