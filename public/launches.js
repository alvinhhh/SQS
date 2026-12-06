import { authorAvatar, button, commentLabel, commentThread, confirming, element, externalLink, field, flair, hiddenNotice, issueLine, pageLink, renderTree, reportControl, requestJSON, sending, setBusy, showMessage, submitButton, updateComposer, updateItem, wireChrome } from './catalog-client.js';

// One page, three things it can show, chosen by the part of the address after the #:
//   nothing      everyone's launches, newest first
//   a number     that launch, in full
//   new          a blank launch to write ("new-12": about the member's project 12)
const byId = (id) => document.getElementById(id);
const VIEWS = ['list-view', 'post-view', 'editor-view'];
let shown = null;     // replaced on every change of address, so late answers to old questions are dropped
let loading = null;
let feed = null;      // what the list last got: { launches, next, mine }
let sort = 'new';     // the order of the list: 'new' or 'top'
let query = '';       // what the list is narrowed to
let flash = '';       // said once, on the next thing shown
let canWrite = false; // whether the reader has an entry of their own, and so can write a launch

const notice = (message) => showMessage(byId('notice'), message);

// The title, and under it the project it is about (if any) and its tagline.
function heading(title, lede = '', project = '') {
  byId('heading').textContent = title;
  showMessage(byId('about'), project ? 'Project: ' + project : '');
  showMessage(byId('lede'), lede);
  document.title = title + ' · SQS Catalog';
}

function show(view) {
  for (const id of VIEWS) byId(id).hidden = id !== view;
  byId('sort').hidden = byId('q').hidden = view !== 'list-view';
  byId('loading').hidden = true;
  // On the list itself, a link to the list is noise; so is "write a launch" while writing one.
  byId('all').hidden = view === 'list-view';
  byId('write').hidden = !canWrite || view === 'editor-view';
}

function goTo(hash) {
  if (location.hash === hash || (!hash && !location.hash)) { route(); return; }
  if (hash) location.hash = hash;
  else { history.pushState(null, '', location.pathname); route(); }
}

// ---------- upvotes ----------

// As on Launch YC: one small control, an up-caret over the count, leading the row. Pressing it
// upvotes; pressing it again takes the upvote back. The count moves at once, and the server's
// answer then settles it. On your own launch, or without an entry of your own, it shows the count
// and cannot be pressed.
function voteControl(launch, canVote) {
  const control = element('button', 'vote');
  control.type = 'button';
  control.disabled = !canVote || Boolean(launch.you);
  // The caret is its own piece, so that an upvote given can mark the caret alone.
  const count = element('span', 'count');
  control.append(element('span', 'caret'), count);
  function paint() {
    count.textContent = String(launch.votes);
    control.setAttribute('aria-pressed', String(Boolean(launch.voted)));
    control.title = launch.you ? 'Your own launch' : !canVote ? 'Upvoting needs an entry of your own' : launch.voted ? 'Take your upvote back' : 'Upvote';
    control.setAttribute('aria-label', (launch.votes === 1 ? '1 upvote' : launch.votes + ' upvotes') + '. ' + control.title);
  }
  let away = false;
  control.addEventListener('click', async () => {
    if (away) return;
    away = true;
    const current = shown;
    const before = { votes: launch.votes, voted: launch.voted };
    launch.voted = !before.voted;
    launch.votes = Math.max(0, before.votes + (launch.voted ? 1 : -1));
    paint();
    try {
      const now = await requestJSON('/api/me/launches/' + launch.id + '/vote', { method: 'POST', body: { up: launch.voted } });
      launch.votes = now.votes;
      launch.voted = now.voted;
    } catch (error) {
      Object.assign(launch, before);
      if (shown === current) notice(error.message);
    }
    away = false;
    paint();
  });
  paint();
  return control;
}

// When a launch was posted and, if its author has added updates since, when the last one was:
// "11/27/26 (updated 11/29/26)".
const dated = (day, updateDays) => day + (updateDays && updateDays.length ? ' (updated ' + updateDays.at(-1) + ')' : '');

function authorName(launch) {
  const name = launch.author || 'A member';
  const byline = document.createDocumentFragment();
  byline.append(authorAvatar(launch), launch.profileUrl ? pageLink(name, launch.profileUrl, 'who') : element('span', 'who', name));
  const role = flair(launch);
  if (role) byline.append(role);
  if (launch.authorDiscord) byline.append(' ', element('span', 'handle', '@' + launch.authorDiscord));
  return byline;
}

// "with Ana, Ben": the co-authors who accepted, linked to their pages.
function withNames(launch) {
  const people = launch.coauthors || [];
  if (!people.length) return null;
  const line = document.createDocumentFragment();
  line.append('with ');
  people.forEach((person, place) => {
    if (place) line.append(place === people.length - 1 ? ' and ' : ', ');
    line.append(person.profileUrl ? pageLink(person.name, person.profileUrl) : element('span', '', person.name));
  });
  return line;
}

// For an invited member: accept or decline. For a co-author: leave.
function paintInvitation(launch) {
  const host = byId('coauthor-invite');
  host.hidden = !launch.coauthor;
  if (!launch.coauthor) return host.replaceChildren();
  const answer = (accept) => async () => {
    try {
      const after = await requestJSON('/api/me/coauthors', { method: 'POST', body: { launchId: launch.id, accept } });
      flash = after.coauthor === 'accepted' ? 'You are named on this launch, and it is listed on your page.' : 'You are no longer named on this launch.';
      route();
    } catch (error) {
      showMessage(byId('notice'), error.message || 'Could not save that. Try again.');
    }
  };
  const actions = element('div', 'actions');
  if (launch.coauthor === 'invited') {
    host.replaceChildren(element('span', '', (launch.author || 'Its author') + ' invited you to be named as a co-author. It would be listed on your page too.'), actions);
    actions.append(button('Accept', answer(true)), button('Decline', answer(false)));
  } else {
    host.replaceChildren(element('span', '', 'You are named as a co-author.'), actions);
    actions.append(button('Leave', answer(false)));
  }
}

// For the author: who is named or invited, and a box to invite someone by name.
function paintCoauthorTools(launch) {
  const host = byId('coauthor-tools');
  host.hidden = !launch.you;
  if (!launch.you) return host.replaceChildren();
  const list = element('ul');
  const people = [...(launch.coauthors || []).map((person) => ({ ...person, state: '' })), ...(launch.invited || []).map((person) => ({ ...person, state: 'invited' }))];
  const change = async (key, invite) => {
    try {
      const after = await requestJSON('/api/me/launches/' + launch.id + '/coauthors', { method: 'POST', body: { key, invite } });
      launch.coauthors = after.coauthors;
      launch.invited = after.invited;
      paintCoauthorTools(launch);
      const names = withNames(launch);
      byId('coauthors').replaceChildren(...(names ? [names] : []));
      byId('coauthors').hidden = !names;
    } catch (error) {
      showMessage(byId('notice'), error.message || 'Could not save that. Try again.');
    }
  };
  for (const person of people) {
    const item = element('li');
    item.append(element('span', '', person.name));
    if (person.state) item.append(element('span', 'state', 'invited'));
    if (person.key) item.append(button('Remove', () => change(person.key, false)));
    list.append(item);
  }
  const box = element('input');
  box.type = 'search';
  box.placeholder = 'Name or @username';
  box.setAttribute('aria-label', 'Invite a co-author by name');
  const picks = element('div', 'picks');
  let typing = 0;
  box.addEventListener('input', () => {
    clearTimeout(typing);
    const words = box.value.trim();
    if (words.length < 2) return picks.replaceChildren();
    typing = setTimeout(async () => {
      try {
        const found = await requestJSON('/api/search', { query: { q: words } });
        const choices = found.members.filter((person) => person.key && !person.you);
        picks.replaceChildren(...(choices.length ? choices.map((person) => button('Invite ' + person.name, () => { box.value = ''; picks.replaceChildren(); change(person.key, true); }))
          : [element('span', 'state', 'No member with a page members can see matches.')]));
      } catch { picks.replaceChildren(); }
    }, 300);
  });
  host.replaceChildren(element('h3', '', 'Co-authors'), ...(people.length ? [list] : []),
    element('p', 'state', 'Up to 5. Each one is named after they accept.'), box, picks);
}

// ---------- everyone's launches ----------

function listItem(launch) {
  const item = element('li', 'entry row');
  // The upvote leads the row, in the narrow column.
  const side = element('div', 'side');
  side.append(voteControl(launch, Boolean(feed.mine)));
  const main = element('div', 'main');
  const title = element('h2');
  title.append(pageLink(launch.title, '#' + launch.id));
  main.append(title);
  // The project it is about belongs with the title, not among the tags.
  if (launch.project) main.append(element('p', 'about', 'Project: ' + launch.project));
  if (launch.tagline) main.append(element('p', 'tagline', launch.tagline));
  // When, and the subjects its author is filed under; then who.
  const meta = element('p', 'meta');
  meta.append(element('span', '', dated(launch.day, launch.updateDays)));
  for (const subject of launch.subjects || []) meta.append(element('span', '', subject));
  const by = element('p', 'by');
  by.append(authorName(launch));
  const names = withNames(launch);
  if (names) { const span = element('span', 'with'); span.append(names); by.append(span); }
  if (launch.you) by.append(element('span', 'you', 'You'));
  meta.append(pageLink(commentLabel(launch.commentCount), '#' + launch.id + '-comments'));
  main.append(meta, by);
  if (launch.hidden) main.append(hiddenNotice());
  item.append(side, main);
  return item;
}

async function showList(current, signal) {
  const result = await requestJSON('/api/launches', { query: { sort, q: query }, signal });
  if (shown !== current) return;
  feed = result;
  canWrite = Boolean(feed.mine);
  heading('Launches', 'What SQS members have made and want you to see.');
  byId('empty-text').textContent = query ? 'No launches match that.' : 'Nobody has launched anything yet.';
  byId('sort').querySelectorAll('button').forEach((control) => control.setAttribute('aria-pressed', String(control.dataset.sort === sort)));
  byId('list').replaceChildren(...feed.launches.map(listItem));
  byId('empty').hidden = feed.launches.length > 0;
  byId('more').hidden = !feed.next;
  show('list-view');
}

byId('more').addEventListener('click', async (event) => {
  const control = event.currentTarget;
  const current = shown;
  control.disabled = true;
  try {
    const older = await requestJSON('/api/launches', { query: { sort, q: query, next: feed.next } });
    if (shown !== current) return;
    const known = new Set(feed.launches.map((launch) => launch.id));
    const fresh = older.launches.filter((launch) => !known.has(launch.id));
    feed.launches.push(...fresh);
    feed.next = older.next;
    byId('list').append(...fresh.map(listItem));
    control.hidden = !feed.next;
  } catch (error) {
    if (shown === current) notice(error.message);
  } finally {
    control.disabled = false;
  }
});

// A new order or a new search redraws the list where it stands, without the page going blank.
async function refresh() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  try {
    await showList(current, signal);
  } catch (error) {
    if (shown === current && !signal.aborted) notice(error.message);
  }
}

byId('sort').querySelectorAll('button').forEach((control) => control.addEventListener('click', () => {
  if (sort === control.dataset.sort) return;
  sort = control.dataset.sort;
  refresh();
}));

let typing = null;
byId('q').addEventListener('input', (event) => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    const words = event.target.value.trim();
    if (words === query) return;
    query = words;
    refresh();
  }, 250);
});

// ---------- one launch ----------

// The updates its author has added since: below the launch, with the latest one's date beside the launch's own.
function paintUpdates(launch) {
  const current = shown;
  const at = {
    canEdit: Boolean(launch.you),
    path: '/api/me/launch-updates',
    current: () => shown === current,
    changed(updates, message) { launch.updates = updates; paintUpdates(launch); notice(message); },
  };
  const updates = launch.updates || [];
  byId('post-day').textContent = dated(launch.day, updates.map((update) => update.day));
  byId('post-updates').hidden = !updates.length;
  byId('post-updates').replaceChildren(...updates.map((update, place) => updateItem(update, place, at)));
  byId('post-update-editor').replaceChildren();
  return at;
}

function paintOne(launch, projects, onlyYou, canVote) {
  const current = shown;
  // Anyone who can upvote, or who wrote this, has an entry of their own.
  canWrite = Boolean(launch.you || canVote);
  heading(launch.title, launch.tagline, launch.project);
  const facts = byId('facts');
  const day = element('span');
  day.id = 'post-day';
  facts.replaceChildren(day);
  for (const subject of launch.subjects || []) facts.append(element('span', '', subject));
  byId('author').replaceChildren(authorName(launch));
  byId('author-you').hidden = !launch.you;
  const names = withNames(launch);
  byId('coauthors').replaceChildren(...(names ? [names] : []));
  byId('coauthors').hidden = !names;
  paintInvitation(launch);
  paintCoauthorTools(launch);
  // Where the thing itself is: the links of the project the launch is about.
  const links = byId('post-links');
  links.replaceChildren(...(launch.links || []).map((link) => externalLink(link.label, link.url)));
  links.hidden = !links.childNodes.length;
  byId('post-votes').replaceChildren(voteControl(launch, canVote));
  byId('only-you').hidden = !onlyYou;
  byId('post').replaceChildren(...(launch.hidden ? [hiddenNotice()] : []), renderTree(launch.tree),
    ...(launch.you ? [] : [reportControl('launch', launch.id)]));
  byId('launch-discussion').replaceChildren(commentThread('launch', launch, true));
  const restore = () => paintOne(launch, projects, onlyYou, canVote);
  const at = paintUpdates(launch);

  const tools = byId('post-tools');
  tools.replaceChildren();
  if (launch.you) {
    const actions = element('div', 'actions');
    actions.append(
      button('Add update', () => {
        const form = updateComposer(launch.updates.length + 1, '/api/me/launches/' + launch.id + '/updates', 'It shows below this launch.', () => byId('post-update-editor').replaceChildren(), at);
        byId('post-update-editor').replaceChildren(form);
        form.scrollIntoView({ block: 'nearest' });
        form.querySelector('textarea').focus();
      }),
      button('Edit', () => edit(launch, projects, null, restore)),
      button('Delete', () => confirming(actions, 'Delete this launch? It is removed for everyone.', 'Delete launch', async () => {
        await requestJSON('/api/me/launches/' + launch.id, { method: 'DELETE', body: { revision: launch.revision } });
        flash = 'Launch deleted.';
        goTo('');
      }, restore, () => shown === current)));
    tools.append(actions);
  }
  show('post-view');
}

async function showOne(id, current, signal) {
  const result = await requestJSON('/api/launch', { query: { id }, signal });
  if (shown !== current) return;
  paintOne(result.launch, result.projects || [], Boolean(result.onlyYou), Boolean(result.canVote));
}

// ---------- writing one ----------

// `launch` is the one being changed, or null for a new one. `cancel` puts back what was there.
function edit(launch, projects, projectId, cancel) {
  const current = shown;
  heading(launch ? 'Edit launch' : 'Write a launch');
  const form = element('form');
  let requestId = crypto.randomUUID();
  const title = field(form, 'Title: its name, then what it does', element('input', 'title'));
  title.required = true;
  title.maxLength = 140;
  title.value = launch ? launch.title : '';
  const tagline = field(form, 'Tagline: one line saying what it is', element('input'));
  tagline.maxLength = 260;
  tagline.value = launch ? launch.tagline : '';
  let about = null;
  if (projects.length) {
    about = field(form, 'Project', element('select'));
    about.append(new Option('None', ''));
    for (const project of projects) about.append(new Option(project.title, String(project.id)));
    const chosen = launch ? launch.projectId : projectId;
    about.value = projects.some((project) => project.id === chosen) ? String(chosen) : '';
  }
  const body = field(form, 'The launch', element('textarea'));
  body.required = true;
  body.maxLength = 10000;
  body.spellcheck = true;
  // The shape most launches on Launch YC take.
  body.placeholder = '**TL;DR** One or two sentences: what it is, and who it is for.\n\n## The problem\n\n## What I built\n\nhttps://www.youtube.com/watch?v=...\n\n## The ask\n\nWhat you want from the people reading.';
  body.value = launch ? launch.body : '';
  // The same launch sent twice is one launch; a changed one is new.
  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });
  const issue = issueLine();
  const preview = element('div', 'post preview');
  preview.hidden = true;
  const actions = element('div', 'actions');
  actions.append(submitButton(launch ? 'Save launch' : 'Post launch'), button('Preview', async () => {
    const seen = await sending(form, issue, () => requestJSON('/api/me/readme-preview', { method: 'POST', body: { readme: body.value, videos: true } }), () => shown === current);
    if (!seen) return;
    setBusy(form, false);
    preview.replaceChildren(renderTree(seen.tree));
    preview.hidden = false;
  }), button('Cancel', cancel));
  form.append(
    element('p', 'note', 'Markdown, as in a README: headings, lists, tables, code, links, and pictures by their https address. A YouTube or Google Drive video address on a line of its own becomes a player. Up to 10,000 characters. Say what it is, show it, and say what you want from people reading.'),
    issue, actions, preview);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!title.value.trim() || !body.value.trim()) return;
    const content = { title: title.value, tagline: tagline.value, body: body.value, projectId: about && about.value ? Number(about.value) : null };
    const saved = await sending(form, issue, () => (launch
      ? requestJSON('/api/me/launches/' + launch.id, { method: 'PATCH', body: { ...content, revision: launch.revision } })
      : requestJSON('/api/me/launches', { method: 'POST', body: { ...content, requestId } })), () => shown === current);
    if (!saved) return;
    flash = launch ? 'Launch saved.' : 'Launch posted.';
    goTo('#' + saved.launch.id);
  });
  byId('editor').replaceChildren(form);
  show('editor-view');
  title.focus();
}

async function showNew(projectId, current, signal) {
  const result = await requestJSON('/api/launches', { signal });
  if (shown !== current) return;
  if (!result.mine) throw new Error('You need a catalog entry of your own to write a launch.');
  edit(null, result.mine.projects, projectId, () => goTo(''));
}

// ---------- which of the three ----------

async function route() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  const hash = location.hash.slice(1);
  for (const id of VIEWS) byId(id).hidden = true;
  byId('sort').hidden = true;
  byId('loading').hidden = false;
  byId('loading-text').textContent = 'Loading';
  notice(flash);
  flash = '';
  try {
    if (!hash) await showList(current, signal);
    else if (/^\d{1,16}(?:-comments)?$/.test(hash)) {
      await showOne(hash.split('-')[0], current, signal);
      if (shown === current && hash.endsWith('-comments')) byId('launch-discussion').querySelector('summary')?.focus();
    }
    else if (/^new(?:-\d{1,16})?$/.test(hash)) await showNew(Number(hash.slice(4)) || null, current, signal);
    else throw new Error('This launch is unavailable.');
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    heading('Launches');
    byId('all').hidden = false;
    byId('loading-text').textContent = error.message;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
