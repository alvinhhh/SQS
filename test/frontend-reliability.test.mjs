import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, settle } from '../test-support/dom.mjs';

const directory = (name = 'Example', version = 'one') => ({
  entries: [{ key: 1, name, subjects: [], excerpt: 'Excerpt', more: true, hasContact: true, links: [] }],
  version, listed: true, sort: 'new', subjects: [['Music', 1]], total: 1, matched: 1, more: false, page: 0,
});
const home = { next: null, items: [{ type: 'ask', id: 7, author: 'Example', title: 'Sample post' }], canFollow: true };
const search = query => ({ query, members: [], asks: [], projects: [], updates: [], launches: [] });
const launch = { id: 2, title: 'Sample launch', author: 'Example', votes: 9, voted: false, tree: [], updates: [], day: '12/1/26' };
const profile = (name, extra = {}) => ({
  person: { name, intro: 'Intro', links: [], subjects: [] }, canEdit: false, following: false,
  page: { tree: [], layout: ['readme', 'projects', 'launches', 'intro'] },
  projects: [], launches: [], updates: [], vouches: [], ...extra,
});
const badGateway = () => new Response('<html>proxy</html>', { status: 502 });

test('scroll pagination observes each new end once and never overrides a search or a failed read', async () => {
  let notify, observed, checks = 0;
  class Observer {
    constructor(callback, options) {
      notify = (...states) => callback(states.map(isIntersecting => ({ isIntersecting })));
      assert.equal(options.rootMargin, '800px 0px');
    }
    observe(node) { observed = node; checks++; }
    unobserve() { observed = null; }
    takeRecords() { return []; }
  }
  const page = openPage('index', { IntersectionObserver: Observer });
  const path = '/api/directory';
  const pager = page.find('#pager');
  pager.getBoundingClientRect = () => assert.fail('scroll forced a geometry read');
  await page.answer(path, { ...directory(), more: true });
  assert.equal(observed, pager);
  for (let i = 0; i < 20; i++) page.fire(page.window, 'scroll');
  notify(true, false);
  assert.equal(page.requests(path).length, 1);
  notify(true);
  notify(true);
  assert.equal(page.requests(path).length, 2);
  assert.equal(page.last(path).query.get('page'), '1');
  await page.answer(path, { ...directory('Second'), more: true, page: 1 });
  assert.equal(checks, 2);
  notify(true);
  await page.answer(path, badGateway());
  notify(true);
  assert.equal(page.requests(path).length, 3);
  page.button('Retry').click();
  await page.answer(path, { ...directory('Third'), more: true, page: 2 });
  page.input('new search');
  notify(true);
  assert.equal(page.requests(path).length, 4);
  page.tick(250);
  assert.equal(page.last(path).query.get('q'), 'new search');
  await page.answer(path, directory('Filtered'));
  assert.equal(observed, null);
  notify(true);
  assert.equal(page.requests(path).length, 5);
});

test('Enter dispatches the latest catalog search once on every list', () => {
  for (const [name, endpoint] of Object.entries({
    index: 'directory', home: 'search', network: 'network', launches: 'launches', asks: 'asks', radar: 'radar',
  })) {
    const page = openPage(name);
    const input = page.find('#q'), path = '/api/' + endpoint;
    const before = page.requests(path).length;
    page.input('search');
    page.input('search words');
    page.fire(input, 'keydown', { key: 'Enter', isComposing: true });
    page.fire(input, 'keydown', { key: 'Enter', keyCode: 229 });
    assert.equal(page.requests(path).length, before, name);
    page.fire(input, 'keydown', { key: 'Enter' });
    assert.equal(page.requests(path).length, before + 1, name);
    assert.equal(page.last(path).query.get('q'), 'search words', name);
    page.fire(input, 'keydown', { key: 'Enter' });
    for (const ms of [0, 250, 300]) page.tick(ms);
    assert.equal(page.requests(path).length, before + 1, name);
    assert.ok(page.navigations.every(url => !url.includes('words')));
  }
});

test('paste, clear and completed input compositions submit once and skip intermediate text', () => {
  const page = openPage('index');
  const input = page.find('#q');
  const requests = () => page.requests('/api/directory');
  page.input('unfinished');
  page.fire(input, 'compositionstart');
  input.value = '学';
  page.fire(input, 'input', { isComposing: true });
  page.fire(input, 'keydown', { key: 'Enter' });
  page.tick(250);
  assert.equal(requests().length, 1);
  input.value = '学校';
  page.fire(input, 'input', { isComposing: true });
  page.fire(input, 'compositionend');
  page.tick(0);
  assert.equal(requests().at(-1).query.get('q'), '学校');
  input.value = 'full query';
  page.fire(input, 'input', { inputType: 'insertFromPaste' });
  page.tick(0);
  assert.equal(requests().at(-1).query.get('q'), 'full query');
  page.input('');
  page.tick(0);
  assert.equal(requests().at(-1).query.get('q'), null);
  page.tick(250);
  assert.equal(requests().length, 4);
});

test('directory cancels on input, sort and filter, ignores late 401s and sends words only in headers', async () => {
  const page = openPage('index');
  const initial = page.last('/api/directory');
  page.input('private query');
  assert.ok(initial.signal.aborted);
  assert.equal(page.calls.length, 1);
  page.tick(250);
  const search = page.last('/api/directory');
  assert.equal(search.query.get('q'), 'private query');
  assert.equal(search.headers['X-Catalog-Page'], '1');
  page.find('[data-sort="az"]').click();
  assert.ok(search.signal.aborted);
  await page.answer('/api/directory', directory('Latest'));
  await page.answer(initial, {}, 401);
  await page.answer(search, directory('Obsolete'));
  assert.match(page.find('#list').textContent, /Latest/);
  assert.doesNotMatch(page.find('#list').textContent, /Obsolete/);
  page.find('#subjects button').click();
  const filtered = page.last('/api/directory');
  assert.equal(filtered.query.get('s'), 'Music');
  page.input('new words');
  assert.ok(filtered.signal.aborted);
  assert.ok(page.calls.every(req => !req.url.includes('?')));
  assert.ok(page.navigations.every(url => !/private|query|words|reload/.test(url)));
});

test('Read more and Contact share one detail request, recover from a refusal and render inert text', async () => {
  const page = openPage('index');
  await page.answer('/api/directory', directory());
  const more = page.button('Read more'), contact = page.button('Contact');
  more.click(); contact.click(); more.click();
  assert.equal(page.requests('/api/entry').length, 1);
  await page.answer('/api/entry', {}, 429);
  assert.ok(!more.disabled && !contact.disabled);
  assert.match(page.find('.detail-issue').textContent, /Wait a minute/);
  contact.click(); more.click();
  assert.equal(page.requests('/api/entry').length, 2);
  const detail = page.last('/api/entry');
  assert.equal(detail.query.get('v'), 'one');
  assert.equal(detail.query.get('key'), '1');
  await page.answer(detail, { intro: '<img src=x>', contact: [{ label: 'Other', value: '<b>test</b>' }] });
  const list = page.find('#list');
  assert.match(list.textContent, /<img src=x>/);
  assert.match(list.textContent, /<b>test<\/b>/);
  assert.equal(list.querySelector('img, b, .detail-issue'), null);
  page.button('Show less').click(); page.button('Read more').click();
  assert.equal(page.requests('/api/entry').length, 2);
});

test('a same-version refresh forgets removed contact and intro text, even if another detail finishes late', async () => {
  const page = openPage('index');
  const list = directory();
  await page.answer('/api/directory', list);
  page.button('Read more').click();
  page.button('Contact').click();
  await page.answer('/api/entry', { intro: 'Former location', contact: [{ label: 'Email', value: 'removed@example.org' }] });
  assert.match(page.find('#list').textContent, /Former location/);
  assert.match(page.find('#list').textContent, /removed@example.org/);
  page.find('[data-sort="az"]').click();
  list.entries[0].hasContact = false;
  await page.answer('/api/directory', list);
  assert.doesNotMatch(page.find('#list').textContent, /Former location|removed@example.org/);
  page.button('Read more').click();
  assert.equal(page.requests('/api/entry').length, 2);
  const pending = page.last('/api/entry');
  page.find('[data-sort="new"]').click();
  await page.answer('/api/directory', list);
  await page.answer(pending, { intro: 'Former location', contact: [] });
  assert.doesNotMatch(page.find('#list').textContent, /Former location/);
});

test('directory drops old-version details, and failed pagination waits for an explicit retry', async () => {
  const page = openPage('index');
  await page.answer('/api/directory', directory());
  page.button('Read more').click();
  const stale = page.last('/api/entry');
  page.input('latest');
  page.tick(250);
  assert.ok(stale.signal.aborted);
  await page.answer('/api/directory', { ...directory('New row', 'two'), more: true });
  await page.answer(stale, { intro: 'Stale', contact: [] });
  assert.doesNotMatch(page.find('#list').textContent, /Stale/);
  page.tick(0);
  assert.equal(page.last('/api/directory').query.get('page'), '1');
  await page.answer('/api/directory', badGateway());
  page.fire(page.window, 'scroll'); page.fire(page.window, 'resize');
  assert.equal(page.requests('/api/directory').length, 3);
  page.button('Retry').click();
  assert.equal(page.requests('/api/directory').length, 4);
  await page.answer('/api/directory', { ...directory('Restarted', 'three'), page: 1 });
  assert.equal(page.last('/api/directory').query.get('page'), null);
  await page.answer('/api/directory', directory('Restarted', 'three'));
  assert.equal(page.find('#list').children.length, 1);
  assert.match(page.find('#list').textContent, /Restarted/);
});

test('feed aborts paging and search before debounce and never paints a stale error over a new scope', async () => {
  const page = openPage('home');
  await page.answer('/api/home', { ...home, next: 'older' });
  page.find('#more').click(); page.find('#more').click();
  assert.equal(page.requests('/api/home').length, 2);
  const more = page.last('/api/home');
  page.input('three words here');
  assert.ok(more.signal.aborted);
  page.tick(300);
  const old = page.last('/api/search');
  assert.equal(old.query.get('q'), 'three words here');
  page.input('new search');
  assert.ok(old.signal.aborted);
  page.tick(300);
  const newest = page.last('/api/search');
  page.find('[data-scope="saved"]').click();
  assert.ok(newest.signal.aborted);
  await page.answer('/api/home', { ...home, next: 8 });
  await page.answer(old, search('three words here'));
  await page.answer(newest, badGateway());
  await page.answer(more, {}, 401);
  assert.equal(page.find('#list-heading').textContent, 'Saved');
  assert.equal(page.find('#more').disabled, false);
  assert.equal(page.find('#notice').textContent, '');
  assert.deepEqual(page.navigations, ['/feed#saved']);
  assert.ok(page.calls.every(req => !req.url.includes('?')));
});

test('bookmark and starter hide lock pending buttons and recover after malformed, offline or rate-limited replies', async () => {
  const page = openPage('home');
  const starter = { steps: [{ label: 'Example', url: '/', done: false }], done: 0, total: 1 };
  await page.answer('/api/home', { ...home, starter });
  const save = page.button('Save'), hide = page.button('Hide');
  save.click(); save.click();
  assert.equal(page.requests('/api/me/bookmarks').length, 1);
  await page.answer('/api/me/bookmarks', new Response('not-json'));
  assert.equal(save.disabled, false);
  assert.equal(save.getAttribute('aria-pressed'), 'false');
  assert.match(page.find('#notice').textContent, /unreadable/);
  save.click();
  page.last('/api/me/bookmarks').reject(new TypeError('offline'));
  await settle();
  assert.match(page.find('#notice').textContent, /connection/);
  save.click();
  await page.answer('/api/me/bookmarks', { saved: true });
  assert.equal(save.textContent, 'Saved');
  hide.click(); hide.click();
  assert.equal(page.requests('/api/me/starter').length, 1);
  await page.answer('/api/me/starter', {}, 429);
  assert.ok(!hide.disabled && !page.find('#starter').hidden);
  hide.click();
  await page.answer('/api/me/starter', { starter: null });
  assert.ok(page.find('#starter').hidden);
});

test('a slow search cannot reverse a confirmed bookmark, and a later fresh result can supersede it', async () => {
  const page = openPage('home');
  await page.answer('/api/home', home);
  page.button('Save').click();
  page.input('sample');
  page.tick(300);
  await page.answer('/api/me/bookmarks', { saved: true });
  const result = { ...search('sample'), asks: home.items, launches: [{ ...home.items[0], type: 'launch' }] };
  await page.answer('/api/search', result);
  assert.equal(page.button('Saved', page.find('#results')).getAttribute('aria-pressed'), 'true');
  assert.equal(page.button('Save', page.find('#results')).getAttribute('aria-pressed'), 'false');
  page.input('sample again');
  page.tick(300);
  await page.answer('/api/search', result);
  assert.equal(page.find('#results').querySelectorAll('[aria-pressed="true"]').length, 0);
  assert.equal(page.requests('/api/me/bookmarks').length, 1);
});

test('member 401 restores only a known route, logout recovers after 5xx and never sets a return', async () => {
  const page = openPage('network', { hash: '#requests' });
  await page.answer('/api/network/requests', {}, 401);
  assert.equal(page.storage.get('sqs-return'), '/network#requests');
  assert.deepEqual(page.navigations, ['reload']);
  const feed = openPage('home', { hash: '#invalid-words' });
  await feed.answer('/api/home', {}, 401);
  assert.equal(feed.storage.has('sqs-return'), false);
  const logout = feed.find('#logout');
  logout.click(); logout.click();
  assert.equal(feed.requests('/auth/logout').length, 1);
  await feed.answer('/auth/logout', badGateway());
  assert.ok(!logout.disabled);
  assert.match(feed.find('#notice').textContent, /sign out.*temporarily/);
  logout.click();
  await feed.answer('/auth/logout', {}, 401);
  assert.equal(feed.navigations.at(-1), '/');
  assert.equal(feed.storage.has('sqs-return'), false);
});

test('a timeout covers body reads, releases controls and does not automatically replay a write', async () => {
  const page = openPage('home');
  await page.answer('/api/home', home);
  const save = page.button('Save');
  save.click();
  const req = page.last('/api/me/bookmarks');
  const body = Promise.withResolvers();
  req.resolve({ ok: true, status: 200, json: () => body.promise });
  await settle();
  page.tick(20000);
  assert.equal(req.signal.aborted, true);
  body.reject(new Error('aborted'));
  await settle();
  assert.equal(save.disabled, false);
  assert.match(page.find('#notice').textContent, /timed out/);
  assert.equal(page.requests('/api/me/bookmarks').length, 1);
  assert.equal(page.timers.size, 0);
});

test('a title edit preserves stored project links while explicitly clearing the list removes them', async () => {
  const page = openPage('profile', { hash: '#' + 'a'.repeat(64) });
  const address = new URL('https://example.org/' + '星'.repeat(250)).href;
  const project = { id: 3, title: 'Example', description: '', revision: 1, links: [{ label: 'Site', url: address }] };
  await page.answer('/api/profile', profile('Owner', { canEdit: true, projects: [project] }));
  const edit = () => {
    page.button('Edit', page.find('#projects')).click();
    const form = page.find('#projects form');
    form.querySelector('input').value = 'New title';
    return form;
  };
  const form = edit();
  page.fire(form, 'submit');
  const call = page.last('/api/me/projects/3');
  assert.equal('links' in JSON.parse(call.body), false);
  await page.answer(call, { projects: [{ ...project, title: 'New title', revision: 2 }] });
  assert.equal(new URL(page.find('#projects .links a').getAttribute('href')).href, address);
  const changed = edit();
  changed.querySelectorAll('textarea')[1].value = '';
  page.fire(changed, 'submit');
  assert.deepEqual(JSON.parse(page.last('/api/me/projects/3').body).links, []);
});

test('switching from a peer to your own profile replaces Follow with private counts in facts', async () => {
  const page = openPage('profile', { hash: '#' + 'a'.repeat(64) });
  await page.answer('/api/profile', profile('First'));
  assert.equal(page.button('Follow'), page.find('.name-line > .follow'));
  page.go('#' + 'b'.repeat(64));
  await page.answer('/api/profile', profile('Second', { followers: 3, followingCount: 1 }));
  assert.equal(page.find('.name-line').textContent, 'Second');
  assert.equal(page.find('#facts .followers').textContent, '3 followers · 1 following');
  assert.equal(page.find('#facts .followers a').getAttribute('href'), '/feed#following');
});

test('a failed follow or vouch dismissal cannot change the newly selected profile', async () => {
  const page = openPage('profile', { hash: '#' + 'a'.repeat(64) });
  const vouch = { id: 4, author: 'Sample', text: 'Remark', day: '12/1/26' };
  await page.answer('/api/profile', profile('First'));
  const follow = page.button('Follow');
  assert.equal(page.find('.name-line > #name + button'), follow);
  assert.equal(follow.getAttribute('aria-label'), 'Follow First');
  follow.click(); follow.click();
  assert.equal(page.requests('/api/me/follows').length, 1);
  await page.answer('/api/me/follows', {}, 429);
  assert.equal(follow.disabled, false);
  follow.click();
  page.go('#' + 'b'.repeat(64));
  await page.answer('/api/profile', profile('Second', { canDismiss: true, vouches: [vouch] }));
  await page.answer('/api/me/follows', { following: true });
  assert.equal(page.find('.follow').textContent, 'Follow');
  const dismiss = page.button('Take off my page');
  dismiss.click(); dismiss.click();
  assert.equal(page.requests('/api/me/vouches').length, 1);
  page.go('#' + 'c'.repeat(64));
  await page.answer('/api/profile', profile('Third', { vouches: [vouch] }));
  await page.answer('/api/me/vouches', { dismissed: true });
  assert.equal(page.find('#name').textContent, 'Third');
  assert.match(page.find('#vouches').textContent, /Remark/);
  assert.equal(page.find('#notice').textContent, '');
});

test('vouch retry after a saved change only reloads the original member, and navigation aborts that read', async () => {
  const key = 'd'.repeat(64);
  const page = openPage('profile', { hash: '#' + key });
  await page.answer('/api/profile', profile('First', { canVouch: true }));
  const form = page.find('#vouch-form form');
  page.input('Sample feedback', page.find('textarea', form));
  page.fire(form, 'submit'); page.fire(form, 'submit');
  assert.equal(page.requests('/api/me/vouches').length, 1);
  await page.answer('/api/me/vouches', { saved: true });
  await page.answer('/api/profile', badGateway());
  assert.match(form.textContent, /saved.*could not refresh/);
  page.button('Retry', form).click();
  assert.equal(page.requests('/api/me/vouches').length, 1);
  const reload = page.last('/api/profile');
  assert.equal(reload.query.get('key'), key);
  page.go('#' + 'e'.repeat(64));
  assert.ok(reload.signal.aborted);
  await page.answer('/api/profile', profile('Second'));
  await page.answer(reload, { vouches: [{ id: 9, text: 'Stale' }] });
  assert.equal(page.find('#name').textContent, 'Second');
  assert.equal(page.find('#vouches').textContent, '');
});

test('launch votes survive a list redraw, roll back a refusal and accept authoritative counts on retry', async () => {
  const page = openPage('launches');
  const feed = { launches: [launch], mine: {}, next: 'cursor' };
  await page.answer('/api/launches', feed);
  const vote = page.find('.vote');
  vote.click(); vote.click();
  assert.equal(page.requests('/api/me/launches/2/vote').length, 1);
  assert.equal(vote.textContent, '10');
  page.find('#more').click();
  const more = page.last('/api/launches');
  page.input('sample');
  assert.ok(more.signal.aborted);
  page.tick(250);
  await page.answer('/api/launches', feed);
  const replacement = page.find('.vote');
  assert.ok(replacement.disabled);
  assert.equal(replacement.textContent, '10');
  await page.answer(more, { launches: [{ ...launch, id: 5 }] });
  await page.answer('/api/me/launches/2/vote', badGateway());
  assert.equal(page.find('#list').children.length, 1);
  assert.equal(replacement.disabled, false);
  assert.equal(replacement.textContent, '9');
  assert.equal(replacement.getAttribute('aria-pressed'), 'false');
  replacement.click();
  await page.answer('/api/me/launches/2/vote', { voted: true, votes: 12 });
  assert.equal(replacement.textContent, '12');
  assert.equal(replacement.getAttribute('aria-pressed'), 'true');
  assert.equal(page.find('#list h2 a').getAttribute('href'), '/launches#2');
});

test('a vote that finishes during a slow read survives the redraw but not a subsequent fresh read', async () => {
  for (const name of ['launches', 'sunday']) {
    const page = openPage(name);
    const path = '/api/' + name;
    const data = { issue: { week: '2026-12-07' }, canVote: true, mine: {}, launches: [launch] };
    await page.answer(path, data);
    page.find('.vote').click();
    const refresh = words => {
      if (name === 'sunday') page.go(words ? '#2026-12-07' : '');
      else { page.input(words); page.tick(words ? 250 : 0); }
    };
    refresh('sample');
    await page.answer('/api/me/launches/2/vote', { voted: true, votes: 12 });
    await page.answer(path, data);
    assert.equal(page.find('.vote').textContent, '12');
    assert.equal(page.find('.vote').getAttribute('aria-pressed'), 'true');
    refresh('');
    await page.answer(path, data);
    assert.equal(page.find('.vote').textContent, '9');
    assert.equal(page.find('.vote').getAttribute('aria-pressed'), 'false');
    assert.equal(page.requests('/api/me/launches/2/vote').length, 1);
  }
});

test('Times cancels earlier editions, rolls back invalid vote data and keeps own launches disabled', async () => {
  const page = openPage('sunday');
  const first = page.last('/api/sunday');
  page.go('#2026-12-07');
  assert.ok(first.signal.aborted);
  await page.answer('/api/sunday', { issue: { week: '2026-12-07' }, canVote: true, launches: [launch, { ...launch, id: 3, you: true, votes: 2 }] });
  await page.answer(first, badGateway());
  const [vote, own] = page.document.querySelectorAll('.vote');
  own.click(); vote.click();
  assert.ok(own.disabled);
  assert.equal(page.requests('/api/me/launches/3/vote').length, 0);
  await page.answer('/api/me/launches/2/vote', { votes: -1 });
  assert.equal(vote.textContent, '9');
  assert.equal(vote.disabled, false);
  assert.match(page.find('#notice').textContent, /unreadable/);
  vote.click();
  await page.answer('/api/me/launches/2/vote', { voted: true, votes: 11 });
  assert.equal(vote.textContent, '11');
});

test('a co-author can see and retry a failed Leave action', async () => {
  const page = openPage('launches', { hash: '#2' });
  await page.answer('/api/launch', { launch: { ...launch, coauthor: 'accepted' } });
  const leave = page.button('Leave');
  leave.click();
  await page.answer('/api/me/coauthors', badGateway());
  assert.match(page.find('#coauthor-invite').textContent, /temporarily/);
  assert.equal(leave.disabled, false);
  leave.click();
  await page.answer('/api/me/coauthors', { coauthor: null });
  assert.equal(page.requests('/api/launch').length, 2);
});

test('co-author accept and decline are exclusive, and a late accept cannot redirect another launch', async () => {
  const page = openPage('launches', { hash: '#2' });
  await page.answer('/api/launch', { launch: { ...launch, coauthor: 'invited' } });
  const accept = page.button('Accept'), decline = page.button('Decline');
  accept.click(); decline.click();
  assert.equal(page.requests('/api/me/coauthors').length, 1);
  await page.answer('/api/me/coauthors', badGateway());
  assert.ok(!accept.disabled && !decline.disabled);
  assert.match(page.find('#coauthor-invite').textContent, /temporarily/);
  accept.click();
  page.go('#3');
  await page.answer('/api/launch', { launch: { ...launch, id: 3, title: 'Other' } });
  await page.answer('/api/me/coauthors', { coauthor: 'accepted' });
  assert.equal(page.requests('/api/launch').length, 2);
  assert.equal(page.find('#heading').textContent, 'Other');
  assert.equal(page.find('#notice').textContent, '');
});

test('co-author search drops stale name suggestions, keeps refused choices and cancels on navigation', async () => {
  const page = openPage('launches', { hash: '#2' });
  await page.answer('/api/launch', { launch: { ...launch, you: true } });
  const input = page.find('#coauthor-tools input');
  page.input('first name', input); page.tick(300);
  const old = page.last('/api/search');
  page.input('next name', input);
  assert.ok(old.signal.aborted);
  page.tick(300);
  assert.equal(page.last('/api/search').query.get('q'), 'next name');
  await page.answer('/api/search', { members: [{ key: 'sample', name: '<em>New</em>' }] });
  await page.answer(old, { members: [{ key: 'old', name: 'Earlier' }] });
  const invite = page.button('Invite <em>New</em>');
  assert.equal(invite.querySelector('em'), null);
  invite.click(); invite.click();
  assert.equal(page.requests('/api/me/launches/2/coauthors').length, 1);
  await page.answer('/api/me/launches/2/coauthors', {}, 429);
  assert.equal(invite.disabled, false);
  assert.equal(input.value, 'next name');
  page.input('new query', input); page.tick(300);
  page.go('');
  assert.ok(page.last('/api/search').signal.aborted);
  assert.ok(page.calls.every(req => !req.url.includes('?')));
});

test('Networking discards a pending search before switching tabs and blocks competing replies', async () => {
  const page = openPage('network');
  await page.answer('/api/network', { contacts: [], mine: {} });
  page.input('do not send');
  page.go('#requests');
  page.tick(250);
  assert.equal(page.requests('/api/network').length, 1);
  const incoming = [{ id: 6, kind: 'request', status: 'pending', revision: 3, targetLabel: 'Example', other: { author: 'Example' } }];
  await page.answer('/api/network/requests', { canWrite: true, incoming, outgoing: [] });
  const form = page.find('.reply-form');
  const decline = page.button('Decline');
  page.fire(form, 'submit'); decline.click(); page.fire(form, 'submit');
  assert.equal(page.requests('/api/me/network/requests/6').length, 1);
  await page.answer('/api/me/network/requests/6', {}, 429);
  assert.ok(!decline.disabled && !page.button('Accept').disabled);
  assert.match(form.textContent, /Wait a minute/);
  decline.click();
  page.go('#wishlist');
  await page.answer('/api/network/wishlist', { wishlist: [], mine: {} });
  await page.answer('/api/me/network/requests/6', { request: { status: 'declined' } });
  assert.equal(page.requests('/api/network/wishlist').length, 1);
  assert.equal(page.find('#notice').textContent, '');
});

test('a failed board refresh keeps visible controls live and a saved resolve retries only the read', async () => {
  const page = openPage('asks');
  const ask = { id: 4, title: 'Sample', body: 'Text', you: true, revision: 1, kind: 'offer', day: '12/1/26' };
  await page.answer('/api/asks', { asks: [ask], mine: {} });
  page.input('changed'); page.tick(250);
  await page.answer('/api/asks', badGateway());
  const resolve = page.button('Mark resolved');
  resolve.click(); resolve.click();
  assert.equal(page.requests('/api/me/asks/4').length, 1);
  await page.answer('/api/me/asks/4', {}, 429);
  assert.equal(resolve.disabled, false);
  resolve.click();
  await page.answer('/api/me/asks/4', { ask: { ...ask, resolved: true } });
  await page.answer('/api/asks', badGateway());
  page.button('Retry', page.find('#list')).click();
  await page.answer('/api/asks', { asks: [], mine: {} });
  assert.equal(page.requests('/api/me/asks/4').length, 2);
  assert.equal(page.find('#list').children.length, 0);
});

test('a late Local search and a failed status change both preserve an unsaved draft', async () => {
  const page = openPage('radar');
  const data = { nowItems: [], trips: [], cities: [], mine: {}, myStatus: { building: 'Original', lookingFor: '', revision: 3 } };
  await page.answer('/api/radar', data);
  page.input('sample city'); page.tick(250);
  const stale = page.last('/api/radar');
  page.go('#me');
  assert.ok(stale.signal.aborted);
  const draft = page.find('#me-view textarea');
  page.input('New draft', draft);
  await page.answer(stale, data);
  assert.equal(page.find('#me-view textarea').value, 'New draft');
  const clear = page.button('Clear status');
  clear.click(); clear.click();
  assert.equal(page.requests('/api/me/status').length, 1);
  await page.answer('/api/me/status', badGateway());
  assert.equal(clear.disabled, false);
  assert.equal(draft.value, 'New draft');
});

test('member guest actions lock conflicting replies, and retrying a failed reload never submits the decision again', async () => {
  const page = openPage('guests');
  const guest = { name: 'Sample', kind: 'mentor' };
  const board = { reachouts: [{ id: 1, guest, status: 'open', body: '<span>Example</span>' }], board: [], guests: [] };
  await page.answer('/api/guests', board);
  const decline = page.button('Decline');
  const block = page.button('Decline & block');
  decline.click(); block.click();
  assert.equal(page.requests('/api/me/guests').length, 1);
  assert.ok(page.button('Reply').disabled && block.disabled);
  await page.answer('/api/me/guests', badGateway());
  assert.ok(!decline.disabled && !block.disabled);
  decline.click();
  await page.answer('/api/me/guests', { reachout: { id: 1, status: 'declined' } });
  await page.answer('/api/guests', badGateway());
  assert.match(page.find('#requests').textContent, /Saved.*could not refresh/);
  page.button('Retry').click();
  await page.answer('/api/guests', { ...board, reachouts: [] });
  assert.equal(page.requests('/api/me/guests').length, 2);
  assert.equal(page.document.querySelector('#requests'), null);
});

test('a guest link is generated once and only a same-site single-use address can be displayed', async () => {
  const page = openPage('guests');
  const guest = { id: 9, name: 'Test', active: true, approved: true, cosigners: [], cosignCount: 0 };
  await page.answer('/api/guests', { moderator: true, guests: [guest], board: [], reachouts: [] });
  const make = page.button('Make single-use link');
  make.click(); make.click(); page.button('Suspend').click();
  assert.equal(page.requests('/api/me/guests').length, 1);
  await page.answer('/api/me/guests', { url: '//example.invalid' });
  assert.equal(page.document.querySelector('.link-box input'), null);
  assert.ok(!make.disabled && !page.button('Suspend').disabled);
  make.click();
  const url = '/guest#t=' + 'z'.repeat(43);
  await page.answer('/api/me/guests', { url });
  assert.equal(page.find('.link-box input').value, 'https://example.test' + url);
});

const guestAccount = { guest: { name: 'Guest', cosigners: [] } };
test('guest sign-in strips the fragment before exchanging it and a malformed account has a safe retry', async () => {
  const token = 'q'.repeat(43);
  const page = openPage('guest', { hash: '#t=' + token });
  assert.deepEqual(page.navigations, ['/guest']);
  assert.equal(JSON.parse(page.last('/api/guest/enter').body).token, token);
  await page.answer('/api/guest/enter', new Response(null, { status: 204 }));
  await page.answer('/api/guest/me', { guest: {} });
  assert.equal(page.requests('/api/guest/view').length, 0);
  page.button('Retry').click();
  await page.answer('/api/guest/me', guestAccount);
  assert.equal(page.requests('/api/guest/enter').length, 1);
  await page.answer('/api/guest/view', { people: [] });
  assert.equal(page.find('#view').hidden, false);
  assert.ok(page.calls.every(call => !call.url.includes(token) && call.headers['X-Catalog-Page'] === '1'));
  assert.ok(!page.document.body.textContent.includes(token));
});

test('guest pagination cancels on navigation and a session expiry clears all guest content', async () => {
  const page = openPage('guest', { hash: '#launches' });
  await page.answer('/api/guest/me', guestAccount);
  await page.answer('/api/guest/view', { launches: [launch], next: 2 });
  const more = page.button('Show more');
  more.click(); more.click();
  const stale = page.last('/api/guest/view');
  assert.equal(page.requests('/api/guest/view').length, 2);
  page.go('#mine');
  assert.ok(stale.signal.aborted);
  await page.answer('/api/guest/view', { openings: [{ id: 3, kind: 'role', title: 'Sample', created: 1, interest: [] }], reachouts: [] });
  await page.answer(stale, {}, 401);
  assert.equal(page.find('#signed-out').hidden, true);
  const close = page.button('Close');
  close.click(); page.button('Delete').click();
  assert.equal(page.requests('/api/guest/act').length, 1);
  await page.answer('/api/guest/act', badGateway());
  assert.equal(close.disabled, false);
  close.click();
  await page.answer('/api/guest/act', {}, 401);
  assert.equal(page.find('#signed-out').hidden, false);
  assert.equal(page.find('#view').textContent, '');
  assert.equal(page.find('#who').textContent, '');
  assert.equal(page.storage.has('sqs-return'), false);
  page.go('#asks');
  assert.equal(page.requests('/api/guest/view').length, 3);
});

test('guest logout stays available after an offline error and cancels an outstanding read on success', async () => {
  const page = openPage('guest');
  await page.answer('/api/guest/me', guestAccount);
  const read = page.last('/api/guest/view');
  const logout = page.find('#logout');
  logout.click(); logout.click();
  assert.equal(page.requests('/api/guest/logout').length, 1);
  page.last('/api/guest/logout').reject(new TypeError('offline'));
  await settle();
  assert.equal(logout.disabled, false);
  assert.match(page.find('#notice').textContent, /connection/);
  logout.click();
  await page.answer('/api/guest/logout', new Response(null, { status: 204 }));
  assert.ok(read.signal.aborted);
  await page.answer(read, { people: [{ name: 'Stale', subjects: [] }] });
  assert.equal(page.find('#view').textContent, '');
  assert.ok(page.find('#logout').hidden);
});

test('duplicate moderation controls share one write and lost permissions remove the old queue', async () => {
  const page = openPage('organizer');
  const item = { kind: 'ask', id: 4, hidden: true, text: '<b>Sample</b>', throughReportId: 19 };
  await page.answer('/api/organizer', { reports: [item], hidden: [item], moderator: true, statsError: true, log: [] });
  const restore = page.button('Show it again', page.find('#reports'));
  const other = page.button('Show it again', page.find('#hidden-posts'));
  restore.click(); other.click(); page.button('Dismiss reports').click();
  assert.equal(page.requests('/api/mod/actions').length, 1);
  await page.answer('/api/mod/actions', {}, 429);
  assert.ok(!restore.disabled && !other.disabled);
  page.button('Dismiss reports').click();
  assert.equal(JSON.parse(page.last('/api/mod/actions').body).throughReportId, 19);
  await page.answer('/api/mod/actions', { ok: true });
  await page.answer('/api/organizer', badGateway());
  assert.ok(restore.disabled && other.disabled && page.button('Dismiss reports').disabled);
  page.button('Dismiss reports').click();
  other.click();
  assert.equal(page.requests('/api/mod/actions').length, 2);
  page.button('Retry').click();
  await page.answer('/api/organizer', { moderator: false, statsError: true });
  assert.equal(page.requests('/api/mod/actions').length, 2);
  assert.ok(page.find('#moderation').hidden && page.find('#hidden-section').hidden);
  assert.equal(page.find('#reports').textContent, '');
  assert.equal(page.find('#hidden-posts').textContent, '');
});

test('changelog dismiss and escape share a single request and preserve the dialog on HTTP errors', async () => {
  const page = openPage('home', { nav: { changelog: { version: 'test', title: 'Sample', items: [] } } });
  await settle();
  const ok = page.button('Got it');
  ok.click(); ok.click(); page.fire(page.find('#changelog-dialog'), 'cancel');
  assert.equal(page.requests('/api/me/changelog').length, 1);
  await page.answer('/api/me/changelog', new Response('<html>error</html>', { status: 429 }));
  assert.equal(ok.disabled, false);
  assert.match(page.find('#changelog-dialog').textContent, /Wait a minute/);
  ok.click();
  await page.answer('/api/me/changelog', { dismissed: true });
  assert.equal(page.document.querySelector('#changelog-dialog'), null);
});

test('appending another directory page keeps the original card and its pending detail callback', async () => {
  const page = openPage('index');
  await page.answer('/api/directory', { ...directory(), more: true });
  const card = page.find('#list li');
  page.button('Read more', card).click();
  page.tick(0);
  const next = directory('Another');
  next.entries[0].key = 2;
  await page.answer('/api/directory', { ...next, page: 1 });
  assert.equal(page.find('#list li'), card);
  assert.equal(page.find('#list').children.length, 2);
  await page.answer('/api/entry', { intro: 'Full text', contact: [] });
  assert.match(card.textContent, /Full text/);
  assert.doesNotMatch(page.find('#list li:last-child').textContent, /Full text/);
});

test('a confirmed privacy removal clears the row and stale details even when the reload fails', async () => {
  const page = openPage('index');
  const data = directory();
  Object.assign(data.entries[0], { you: true, location: 'Example city', canHide: ['location'], editRevision: 2 });
  await page.answer('/api/directory', { ...data, canEdit: true });
  page.button('Contact').click();
  const pending = page.last('/api/entry');
  page.find('[aria-label="Remove my location"]').click();
  const remove = page.button('Remove', page.find('.pop'));
  remove.click(); remove.click();
  assert.equal(page.requests('/api/me').length, 1);
  await page.answer('/api/me', { hide: ['location'] });
  assert.ok(pending.signal.aborted);
  await page.answer('/api/directory', badGateway());
  await page.answer(pending, { intro: 'Example city', contact: [] });
  assert.doesNotMatch(page.find('#list').textContent, /Example city/);
  page.button('Retry').click();
  assert.equal(page.requests('/api/me').length, 1);
});

test('search can display results before optional feed metadata and restores saves when it arrives', async () => {
  const page = openPage('home', { hash: '#q=example' });
  assert.deepEqual(page.navigations, ['/feed']);
  await page.answer('/api/search', { ...search('example'), asks: home.items });
  assert.match(page.find('#results').textContent, /Sample post/);
  assert.equal(page.find('#results .bookmark').hidden, true);
  await page.answer('/api/home', home);
  assert.equal(page.find('#results .bookmark').hidden, false);
  assert.equal(page.requests('/api/search').length, 1);
});

test('an incomplete delete acknowledgement keeps the launch and a confirmed late delete cannot navigate', async () => {
  const page = openPage('launches', { hash: '#2' });
  await page.answer('/api/launch', { launch: { ...launch, you: true, revision: 7 } });
  page.button('Delete').click();
  const remove = page.button('Delete launch');
  remove.click(); remove.click();
  assert.equal(page.requests('/api/me/launches/2').length, 1);
  await page.answer('/api/me/launches/2', {});
  assert.match(page.find('#post-tools').textContent, /unreadable/);
  assert.equal(remove.disabled, false);
  remove.click();
  page.go('#3');
  await page.answer('/api/launch', { launch: { ...launch, id: 3, title: 'Another' } });
  await page.answer('/api/me/launches/2', { ok: true });
  assert.equal(page.find('#heading').textContent, 'Another');
  assert.equal(page.requests('/api/launches').length, 0);
});

test('a rejected guest link leaves a signed-out page without an automatic redemption loop', async () => {
  const page = openPage('guest', { hash: '#t=' + 'x'.repeat(43) });
  await page.answer('/api/guest/enter', { message: 'Ask for a new link.' }, 404);
  await page.answer('/api/guest/me', {}, 401);
  assert.equal(page.find('#signed-out').hidden, false);
  assert.match(page.find('#notice').textContent, /new link/);
  assert.equal(page.requests('/api/guest/enter').length, 1);
  assert.equal(page.requests('/api/guest/view').length, 0);
  assert.equal(page.storage.has('sqs-return'), false);
});

test('member labels appear once and comment actions survive wrapping and cancellation', async () => {
  const index = openPage('index');
  const data = directory();
  Object.assign(data.entries[0], { badge: 'Contributor', flair: 'Contributor' });
  await index.answer('/api/directory', data);
  assert.equal(index.find('.entry .side').textContent.split('Contributor').length - 1, 1);
  assert.equal(index.find('.entry .flair').className, 'flair');

  const page = openPage('asks');
  const ask = { id: 8, title: 'Example', author: 'Sample', profileUrl: '/profile#' + 'a'.repeat(64), body: 'Text', kind: 'offer', day: '12/1/26' };
  await page.answer('/api/asks', { asks: [ask], mine: {} });
  assert.equal(page.find('.by .author-label a').getAttribute('href'), ask.profileUrl);
  const thread = page.find('.discussion');
  thread.open = true;
  page.fire(thread, 'toggle');
  const comment = { id: 3, created: Date.now(), username: 'sample_member', authorFlair: 'Contributor', body: 'Example', canDelete: true };
  await page.answer('/api/comments', { count: 1, comments: [comment], canPost: true });
  const label = page.find('.byline .author-label', thread);
  assert.equal(page.find('strong', label).textContent, '@sample_member');
  assert.equal(page.find('.avatar', label).getAttribute('aria-hidden'), 'true');
  assert.equal(page.find('.byline .flair', thread).textContent, 'Contributor');
  const meta = page.find('.comment-meta', thread);
  assert.ok(page.find('time', meta).dateTime);
  page.button('Report', meta).click();
  assert.equal(page.find('.report-form', meta).hidden, false);
  page.button('Cancel', meta).click();
  page.button('Delete', meta).click();
  page.button('Cancel', page.find('.comment-list', thread)).click();
  assert.equal(page.find('.byline .author-label strong', thread).textContent, '@sample_member');
  assert.equal(page.requests('/api/me/comments').length, 0);
});

test('a long board only builds editors when used and preserves drafts across repeated opens', async () => {
  const page = openPage('asks');
  const asks = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1, title: 'Sample ' + i, body: 'Text', kind: 'offer', day: '12/1/26', commentCount: i,
  }));
  await page.answer('/api/asks', { asks, mine: {} });
  const list = page.find('#list');
  assert.equal(list.querySelectorAll('.discussion summary').length, 100);
  assert.equal(list.querySelectorAll('.report-open').length, 100);
  assert.equal(list.querySelectorAll('form, textarea, .comment-list').length, 0);
  const report = page.find('.report', list);
  page.button('Report', report).click();
  const note = page.find('input', report);
  note.value = 'Details for the moderator';
  page.button('Cancel', report).click();
  page.button('Report', report).click();
  assert.equal(page.find('input', report).value, 'Details for the moderator');
  assert.equal(list.querySelectorAll('.report-form').length, 1);
  assert.equal(page.requests('/api/comments').length, 0);
  const thread = page.find('.discussion', list);
  const toggle = open => { thread.open = open; page.fire(thread, 'toggle'); };
  toggle(true);
  await page.answer('/api/comments', { comments: [], count: 0, canPost: true });
  const text = page.find('textarea', thread);
  text.setSelectionRange = () => {};
  page.button('Add a comment', thread).click();
  page.input('Unfinished', text);
  toggle(false);
  toggle(true);
  assert.equal(page.find('textarea', thread).value, 'Unfinished');
  assert.equal(list.querySelectorAll('.comment-list').length, 1);
  assert.equal(page.requests('/api/comments').length, 1);
});

test('malformed comment data leaves retry available and a failed comment save preserves the draft', async () => {
  const page = openPage('asks');
  const ask = { id: 8, title: 'Example', body: 'Text', kind: 'offer', day: '12/1/26' };
  await page.answer('/api/asks', { asks: [ask], mine: {} });
  const thread = page.find('.discussion');
  thread.open = true;
  page.fire(thread, 'toggle');
  await page.answer('/api/comments', { count: 0 });
  const retry = page.button('Try again', thread);
  assert.ok(!retry.hidden && !retry.disabled);
  retry.click();
  await page.answer('/api/comments', { count: 0, comments: [], canPost: true, before: null });
  const text = page.find('textarea', thread);
  text.setSelectionRange = () => {};
  page.button('Add a comment', thread).click();
  page.input('Comment draft', text);
  page.fire(text.closest('form'), 'submit');
  await page.answer('/api/me/comments', {});
  assert.equal(text.value, 'Comment draft');
  assert.ok(!text.disabled && !text.closest('form').hidden);
  assert.match(thread.textContent, /unreadable/);
});
