import { button, commentThread, confirming, element, externalLink, field, hiddenNotice, issueLine, linkedText,
  reportControl, requestJSON, sending, submitButton } from './catalog-client.js';
export * from './catalog-client.js';

// Launches and Times each have one active list or detail read. A vote can
// finish before that read returns. Only the next read can supersede it.
const confirmedVotes = new Map();
export function readLaunches(path, options) {
  confirmedVotes.clear();
  return requestJSON(path, options);
}

// A replacement control also joins any write still in flight.
const pendingVotes = new Map();
export function voteControl(launch, canVote, notice, current, onConfirmed) {
  Object.assign(launch, confirmedVotes.get(launch.id));
  const control = element('button', 'vote');
  control.type = 'button';
  const count = element('span', 'count');
  control.append(element('span', 'caret'), count);
  const allowed = canVote && !launch.you;
  function paint() {
    const votes = Number(launch.votes || 0);
    count.textContent = String(votes);
    control.disabled = !allowed || pendingVotes.has(launch.id);
    control.setAttribute('aria-pressed', String(Boolean(launch.voted)));
    control.title = launch.you ? 'Your own launch' : !canVote ? 'Upvoting needs an entry of your own' : launch.voted ? 'Take your upvote back' : 'Upvote';
    control.setAttribute('aria-label', (votes === 1 ? '1 upvote' : votes + ' upvotes') + '. ' + control.title);
  }
  async function reflect(change) {
    const before = { votes: Number(launch.votes || 0), voted: Boolean(launch.voted) };
    launch.voted = change.up;
    launch.votes = Math.max(0, before.votes + Number(change.up) - Number(before.voted));
    paint();
    let confirmed = false;
    try {
      const result = await change.request;
      launch.votes = result.votes;
      launch.voted = result.voted;
      confirmedVotes.set(launch.id, { votes: result.votes, voted: result.voted });
      confirmed = true;
    } catch (error) {
      Object.assign(launch, before);
      if (current() && control.isConnected) notice(error.message);
    } finally {
      if (pendingVotes.get(launch.id) === change) pendingVotes.delete(launch.id);
      paint();
    }
    if (confirmed && current() && control.isConnected) onConfirmed?.(control);
  }
  control.addEventListener('click', () => {
    if (!allowed || control.disabled || pendingVotes.has(launch.id) || !current()) return;
    notice('');
    const up = !launch.voted;
    const request = requestJSON('/api/me/launches/' + launch.id + '/vote', {
      method: 'POST', body: { up },
      validate: result => typeof result.voted === 'boolean' && Number.isSafeInteger(result.votes) && result.votes >= 0,
    });
    const change = { up, request };
    pendingVotes.set(launch.id, change);
    reflect(change);
  });
  const pending = pendingVotes.get(launch.id);
  if (allowed && pending) reflect(pending);
  else paint();
  return control;
}

// ---------- dated updates, under an introduction or under a launch ----------
//
// "update #3 (12/1/26)" in italics, a plain dash, then the words. The number is the update's place
// in the list, oldest first. `at` says where they are kept and what to do when they change:
//   { canEdit, path: '/api/me/updates', changed(updates, message), current() }
// Every change answers with the whole list, so the numbers are always right.

const hasUpdates = result => Array.isArray(result.updates) && result.updates.every(update => typeof update?.body === 'string');

export function updateItem(update, place, at) {
  const item = element('li');
  const number = place + 1;
  function show() {
    const line = element('p', 'update');
    line.append(element('em', '', 'update #' + number + ' (' + update.day + ')'), ' - ', linkedText(update));
    const kind = at.path.endsWith('/launch-updates') ? 'launch-update' : 'update';
    item.replaceChildren(line);
    if (update.hidden) item.append(hiddenNotice());
    if (!at.canEdit) item.append(reportControl(kind, update.id));
    item.append(commentThread(kind, update));
    if (!at.canEdit) return;
    const actions = element('div', 'actions');
    actions.append(button('Edit', edit), button('Delete', () => confirming(actions, 'Delete this update? Later updates are renumbered.', 'Delete update', async () => {
      const saved = await requestJSON(at.path + '/' + update.id, { method: 'DELETE', validate: hasUpdates, body: { revision: update.revision } });
      if (at.current()) at.changed(saved.updates, 'Update deleted.');
    }, show, at.current)));
    item.append(actions);
  }
  function edit() {
    const form = element('form');
    const input = field(form, 'Update #' + number, element('textarea'));
    input.required = true;
    input.maxLength = 4000;
    input.value = update.body;
    const issue = issueLine();
    const actions = element('div', 'actions');
    actions.append(submitButton('Save update'), button('Cancel', show));
    form.append(issue, actions);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      const saved = await sending(form, issue, () => requestJSON(at.path + '/' + update.id, {
        method: 'PATCH', validate: hasUpdates, body: { text: input.value, revision: update.revision },
      }), at.current);
      if (saved) at.changed(saved.updates, 'Update saved.');
    });
    item.replaceChildren(form);
    input.focus();
  }
  show();
  return item;
}

// The form for a new one. `to` is where it is posted; `note` says where it will show.
export function updateComposer(number, to, note, cancel, at) {
  const form = element('form');
  let requestId = crypto.randomUUID();
  const input = field(form, 'Update #' + number, element('textarea'));
  input.required = true;
  input.maxLength = 4000;
  // The same words sent twice are one post; changed words are a new one.
  input.addEventListener('input', () => { requestId = crypto.randomUUID(); });
  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton('Post update'), button('Cancel', cancel));
  form.append(element('p', 'note', 'Plain text, up to 4,000 characters. Web addresses become links. It is dated and numbered for you. ' + note), issue, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    const saved = await sending(form, issue, () => requestJSON(to, { method: 'POST', validate: hasUpdates, body: { text: input.value, requestId } }), at.current);
    if (saved) at.changed(saved.updates, 'Update posted.');
  });
  return form;
}

// ---------- a README ----------
//
// The server sends a README as a tree of plain data: strings, and { t: tag, a: attributes,
// c: children }. Only the tags below are ever made, each with only the attributes handled here,
// so whatever the tree says, it cannot produce a script, a style, a frame or an event handler.
const TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code',
  'em', 'strong', 'del', 'kbd', 'sub', 'sup', 'hr', 'br', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'details', 'summary', 'a', 'img', 'check', 'video']);
const ALIGNED = ['left', 'center', 'right'];
// Pictures only ever come from this site's own picture address.
const PICTURE = /^\/g?img\/\d{1,6}\/[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]{1,4000}$/;
const SIZE = /^\d{1,4}%?$/;

// A video in a launch. Nothing is loaded from YouTube or Google Drive until the reader presses
// play: until then it is a still (fetched by this site, like any picture) and a button. The
// player's address is built here from the video's id, never taken from the tree.
function videoNode(a) {
  const youtube = a.kind === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(a.id);
  if (!youtube && !(a.kind === 'drive' && /^[A-Za-z0-9_-]{10,100}$/.test(a.id))) return document.createTextNode('');
  const host = youtube ? 'YouTube' : 'Google Drive';
  const start = youtube && Number.isInteger(a.start) && a.start > 0 ? a.start : 0;
  const box = element('figure', 'video');
  const frame = element('div', 'frame');
  if (typeof a.poster === 'string' && PICTURE.test(a.poster)) {
    const still = document.createElement('img');
    still.src = a.poster;
    still.alt = '';
    still.loading = 'lazy';
    still.addEventListener('error', () => still.remove());
    frame.append(still);
  }
  frame.append(button('Play video from ' + host, () => {
    const player = document.createElement('iframe');
    player.title = 'Video from ' + host;
    // YouTube refuses to play for a page that will not say what site it is; it is told the site, nothing more.
    player.referrerPolicy = youtube ? 'strict-origin' : 'no-referrer';
    player.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-presentation');
    player.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    player.src = youtube
      ? 'https://www.youtube-nocookie.com/embed/' + a.id + '?autoplay=1' + (start ? '&start=' + start : '')
      : 'https://drive.google.com/file/d/' + a.id + '/preview';
    frame.replaceChildren(player);
  }, 'play'));
  const caption = element('figcaption', '', 'Playing loads the video from ' + host + ', which then sees your IP address and browser. ');
  caption.append(externalLink('Open it on ' + host, youtube
    ? 'https://www.youtube.com/watch?v=' + a.id + (start ? '&t=' + start + 's' : '')
    : 'https://drive.google.com/file/d/' + a.id + '/view'));
  box.append(frame, caption);
  return box;
}

function treeNode(item) {
  if (typeof item === 'string') return document.createTextNode(item);
  if (!item || typeof item !== 'object' || !TAGS.has(item.t)) return document.createTextNode('');
  const a = item.a && typeof item.a === 'object' ? item.a : {};

  if (item.t === 'check') {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.disabled = true;
    box.checked = Boolean(a.checked);
    return box;
  }
  if (item.t === 'video') return videoNode(a);
  if (item.t === 'img') {
    const alt = typeof a.alt === 'string' ? a.alt : '';
    if (typeof a.src !== 'string' || !PICTURE.test(a.src)) return document.createTextNode(alt);
    const picture = document.createElement('img');
    picture.src = a.src;
    picture.alt = alt;
    picture.loading = 'lazy';
    picture.decoding = 'async';
    if (typeof a.title === 'string') picture.title = a.title;
    if (SIZE.test(a.width)) picture.setAttribute('width', a.width);
    // A height on its own would be undone by the rule that keeps pictures in proportion.
    else if (SIZE.test(a.height) && !String(a.height).endsWith('%')) { picture.style.height = a.height + 'px'; picture.style.width = 'auto'; }
    if (ALIGNED.includes(a.align) && a.align !== 'center') picture.className = a.align;
    return picture;
  }

  let node;
  if (item.t === 'a') {
    let url = null;
    try { url = new URL(a.href); } catch { /* not a link */ }
    node = document.createElement(url && ['http:', 'https:', 'mailto:'].includes(url.protocol) ? 'a' : 'span');
    if (node.tagName === 'A') {
      node.href = url.href;
      node.target = '_blank';
      node.rel = 'noopener noreferrer nofollow';
    }
  } else {
    node = document.createElement(item.t);
  }
  if (ALIGNED.includes(a.align)) node.className = a.align;
  if (item.t === 'ol' && Number.isInteger(a.start)) node.setAttribute('start', String(a.start));
  if (item.t === 'td' || item.t === 'th') {
    if (Number.isInteger(a.colspan)) node.setAttribute('colspan', String(a.colspan));
    if (Number.isInteger(a.rowspan)) node.setAttribute('rowspan', String(a.rowspan));
  }
  if (item.t === 'details' && a.open) node.setAttribute('open', '');
  const children = Array.isArray(item.c) ? item.c : [];
  // A task-list item starts with its checkbox, directly or inside its first paragraph.
  const lead = children[0] && children[0].t === 'p' && Array.isArray(children[0].c) ? children[0].c[0] : children[0];
  if (item.t === 'li' && lead && lead.t === 'check') node.className = 'task';
  for (const child of children) node.append(treeNode(child));
  return node;
}

export function renderTree(tree) {
  const out = document.createDocumentFragment();
  for (const item of Array.isArray(tree) ? tree : []) out.append(treeNode(item));
  return out;
}
