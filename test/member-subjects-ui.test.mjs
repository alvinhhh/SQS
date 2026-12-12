import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPage } from '../test-support/dom.mjs';
import { parseHTML } from 'linkedom';

// Execute the actual catalog page with its network boundary replaced by a small fixture.
async function catalog(subjects = ['Robotics', 'Physics']) {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const { window, document } = parseHTML(html);
  const requests = [];
  const own = { name: 'One', you: true, subjects, subjectRevision: 7, links: [], excerpt: 'I build robots.' };
  const other = { name: 'Two', profileKey: 'fictional', following: false, now: { building: '<robot>', lookingFor: 'Parts', openToMeet: true, city: 'Example' }, networkContactCount: 2, subjects: ['Music'], links: [], excerpt: 'I make music.' };
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const storage = new Map();
  const context = {
    window, document, HTMLElement: window.HTMLElement, URLSearchParams,
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} }, navigator: {},
    sessionStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    setTimeout() {}, clearTimeout() {},
    // Keep unrelated navigation and discussion requests out of this fixture.
    avatar: () => document.createElement('span'), flair: () => null, commentThread: () => document.createElement('details'), reportControl: () => document.createElement('span'), mountNav: () => {},
    fetch: async (path, options = {}) => {
      requests.push({ path, ...options });
      if (path === '/api/me/follows') return Response.json({ following: JSON.parse(options.body).follow });
      if (path === '/api/me/subjects') {
        const body = JSON.parse(options.body);
        own.subjects = body.subjects;
        own.subjectRevision++;
        return Response.json({ subjects: own.subjects, revision: own.subjectRevision });
      }
      assert.equal(path, '/api/directory');
      return Response.json({ entries: [own, other], total: 2, matched: 2, more: false,
        page: 0, version: String(own.subjectRevision), canEdit: true, listed: true,
        sort: 'new', subjects: [['Music', 1], ['Physics', 1], ['Robotics', 1]],
        subjectChoices: ['AI', 'Art', 'Music', 'Physics', 'Robotics'] });
    },
  };
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  runPage(script, context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const rows = () => [...document.querySelectorAll('#list > li')];
  const add = () => rows()[0].querySelector('select[aria-label="Add tag"]');
  const select = async (value) => {
    const pick = add();
    // linkedom exposes select.value as read-only; selecting an option matches browser behavior.
    const option = [...pick.options].find(option => option.value === value);
    assert.ok(option, value + ' is available to add');
    option.selected = true;
    pick.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
  };
  return { document, requests, rows, add, select, settle, storage };
}

test('owners remove and add tags inline, saving each choice with the latest revision', async () => {
  const page = await catalog();
  assert.ok(page.add(), 'Add tag is available without opening Add');
  assert.ok(page.rows()[0].querySelector('button[aria-label="Remove Robotics"]'));
  assert.ok(page.rows()[0].querySelector('button[aria-label="Remove Physics"]'));
  assert.ok(page.add().closest('.tags'), 'Add tag follows the inline tags');
  assert.equal(page.add().closest('.tags').lastElementChild.contains(page.add()), true);
  assert.equal([...page.add().options].some(option => option.value === 'Robotics'), false);

  page.rows()[0].querySelector('button[aria-label="Remove Physics"]').click();
  await page.settle();
  let saves = page.requests.filter(request => request.path === '/api/me/subjects');
  assert.deepEqual(JSON.parse(saves[0].body), { subjects: ['Robotics'], revision: 7 });
  assert.equal(page.rows()[0].querySelector('button[aria-label="Remove Physics"]'), null);

  await page.select('AI');
  saves = page.requests.filter(request => request.path === '/api/me/subjects');
  assert.deepEqual(JSON.parse(saves[1].body), { subjects: ['Robotics', 'AI'], revision: 8 });
  assert.equal(saves[1].method, 'POST');
  assert.ok(page.rows()[0].querySelector('button[aria-label="Remove AI"]'));
  assert.equal(page.document.querySelector('#entry-add-panel .tag-box'), null);
});

test('four tags disable Add tag, while an empty entry still offers it', async () => {
  const full = await catalog(['Robotics', 'Physics', 'AI', 'Art']);
  assert.equal(full.add().disabled, true);
  full.rows()[0].querySelector('button[aria-label="Remove Art"]').click();
  await full.settle();
  assert.equal(full.add().disabled, false);
  await full.select('Art');
  assert.equal(full.add().disabled, true);

  const empty = await catalog([]);
  assert.ok(empty.add());
  assert.equal(empty.add().disabled, false);
  await empty.select('Music');
  assert.deepEqual(JSON.parse(empty.requests.find(request => request.path === '/api/me/subjects').body),
    { subjects: ['Music'], revision: 7 });
});

test('other members keep subject filters and never receive tag editing controls', async () => {
  const page = await catalog();
  const other = page.rows()[1];
  assert.equal(other.querySelector('[aria-label="Add tag"], [aria-label^="Remove "]'), null);
  const filter = other.querySelector('.tags button.subject');
  assert.equal(filter.textContent, 'Music');
  filter.click();
  await page.settle();
  const latest = page.requests.filter(request => request.path === '/api/directory').at(-1);
  assert.equal(new URLSearchParams(latest.headers['X-Catalog-Query']).get('s'), 'Music');
  assert.equal(page.requests.some(request => request.path === '/api/me/subjects'), false);
});

test('a tag edit preserves a contact detail being drafted on the same entry', async () => {
  const page = await catalog();
  const button = text => [...page.rows()[0].querySelectorAll('button')].find(item => item.textContent === text);
  button('Add').click();
  button('Links or contact details').click();
  const field = () => page.rows()[0].querySelector('input[aria-label="Address or contact detail"]');
  field().value = 'one@example.test';
  field().dispatchEvent(new page.document.defaultView.Event('input'));
  await page.select('AI');
  assert.ok(page.rows()[0].querySelector('button[aria-label="Remove AI"]'));
  assert.equal(field().value, 'one@example.test');
});

test('directory Follow toggles in both directions', async () => {
  const page = await catalog();
  assert.equal(page.rows()[0].querySelector('.directory-follow'), null);
  const button = page.rows()[1].querySelector('.directory-follow');
  assert.equal(button, page.rows()[1].querySelector('.name-line > h2 + button'));
  const name = page.rows()[1].querySelector('h2').textContent;
  assert.equal(button.getAttribute('aria-label'), 'Follow ' + name);
  for (const following of [false, true, false]) {
    assert.equal(page.rows()[1].querySelector('h2').textContent, name);
    assert.equal(button.textContent, following ? 'Following' : 'Follow');
    assert.equal(button.getAttribute('aria-pressed'), String(following));
    if (page.requests.filter(r => r.path === '/api/me/follows').length === 2) break;
    button.click();
    await page.settle();
    assert.deepEqual(JSON.parse(page.requests.at(-1).body), { key: 'fictional', follow: !following });
  }
});

test('directory cards render status text, Local and Networking links with connector handoff', async () => {
  const page = await catalog();
  const [own, other] = page.rows();
  const strip = other.querySelector('.now-strip');
  assert.match(strip.textContent, /Building: <robot>/);
  assert.match(strip.textContent, /Looking for: Parts/);
  assert.equal(strip.querySelector('robot'), null);
  assert.equal(strip.querySelector('a[href="/local"]').textContent, 'Open to meet · Example');
  const netLink = other.querySelector('a[href="/network"]');
  assert.equal(netLink.textContent, '2 warm-intro contacts');
  netLink.click();
  assert.equal(page.storage.get('sqs-network-connector'), 'fictional');
  assert.ok(own.querySelector('a[href="/local#me"]'));
});

test('directory Follow preserves pending and updated state across subject-filter rerenders', async () => {
  let resolveFollow;
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const { window, document } = parseHTML(html);
  let followCalls = 0;
  const own = { name: 'One', you: true, subjects: ['Robotics'], subjectRevision: 1, links: [], excerpt: 'Hi.' };
  const other = { name: 'Two', profileKey: 'fictional', following: false, subjects: ['Music'], links: [], excerpt: 'Yo.' };
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const context = {
    window, document, HTMLElement: window.HTMLElement, URLSearchParams,
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} }, navigator: {},
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    setTimeout() {}, clearTimeout() {},
    avatar: () => document.createElement('span'), flair: () => null, commentThread: () => document.createElement('details'), reportControl: () => document.createElement('span'), mountNav: () => {},
    fetch: async (path) => {
      if (path === '/api/me/follows') {
        followCalls++;
        return new Promise((resolve) => { resolveFollow = () => resolve(Response.json({ following: true })); });
      }
      return Response.json({ entries: [own, other], total: 2, matched: 2, more: false,
        page: 0, version: '1', canEdit: true, listed: true, sort: 'new', subjects: [['Music', 1], ['Robotics', 1]],
        subjectChoices: ['Music', 'Robotics'] });
    },
  };
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  runPage(script, context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  document.querySelectorAll('#list > li')[1].querySelector('.directory-follow').click();
  await settle();
  // Trigger a rerender by filtering to Music while POST /api/me/follows is still in flight.
  [...document.querySelectorAll('#subjects button')].find(b => b.textContent.startsWith('Music')).click();
  await settle();
  const rebuilt = document.querySelectorAll('#list > li')[1].querySelector('.directory-follow');
  assert.equal(rebuilt.disabled, true);
  rebuilt.click();
  assert.equal(followCalls, 1);
  resolveFollow();
  await settle();
  assert.equal(rebuilt.disabled, false);
  assert.equal(rebuilt.textContent, 'Following');
  assert.equal(rebuilt.getAttribute('aria-pressed'), 'true');
});
