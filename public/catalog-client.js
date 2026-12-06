// Small shared browser primitives. Member content always enters the DOM as text, or as elements
// this file makes itself from a short list of tags. Nothing a member writes is parsed as HTML.
export function element(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function button(text, action, className = '') {
  const control = element('button', className, text);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

export function externalLink(text, address) {
  let url;
  try { url = new URL(address); } catch { return element('span', '', text); }
  if (!['http:', 'https:'].includes(url.protocol)) return element('span', '', text);
  const link = element('a', '', text);
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// A member's Discord profile picture, or their initials when they have none or it cannot load.
// Only this site's own /avatar/ addresses are used. Decorative: the name always stands beside it.
const AVATAR = /^\/avatar\/[0-9a-f]{64}\/(?:a_)?[0-9a-f]{32}$/;
export function avatar(name, address, size = '') {
  const holder = element('span', 'avatar' + (size ? ' ' + size : ''));
  holder.setAttribute('aria-hidden', 'true');
  const initials = String(name || '').trim().split(/\s+/).slice(0, 2).map((word) => [...word][0] || '').join('') || '?';
  if (typeof address === 'string' && AVATAR.test(address)) {
    const picture = element('img');
    picture.alt = '';
    picture.loading = 'lazy';
    picture.decoding = 'async';
    picture.addEventListener('error', () => { holder.textContent = initials; }, { once: true });
    picture.src = address;
    holder.append(picture);
  } else {
    holder.textContent = initials;
  }
  return holder;
}

// A role's flair beside a name, as on a forum: { flair, mod, staff } from a directory entry, or
// { authorFlair, authorMod, authorStaff } from a byline. Academy staff without a role are shown as
// "Academy team". Returns null for everyone else.
export function flair(who) {
  if (!who) return null;
  const text = who.flair || who.authorFlair || ((who.staff || who.authorStaff) ? 'Academy team' : '');
  if (!text) return null;
  const kind = (who.staff || who.authorStaff) ? ' staff' : (who.mod || who.authorMod) ? ' mod' : '';
  const tag = element('span', 'flair' + kind, String(text).slice(0, 40));
  tag.title = kind === ' staff' ? 'Horowitz Andreessen Academy team' : kind === ' mod' ? 'Catalog moderator' : '';
  return tag;
}

// The picture that goes before a byline's name.
export const authorAvatar = (item, size = '') => avatar(item && item.author, item && item.authorAvatar, size);

// ---------- reporting a post to the moderators ----------

const REASON_LABELS = {
  spam: 'Spam or self-promotion',
  harassment: 'Harassment or bullying',
  'personal-info': 'Shares someone’s personal information',
  inappropriate: 'Not appropriate for SQS',
  other: 'Something else',
};

// A small "Report" button that opens a reason and an optional note in place. `kind` and `id` name
// the post as the server knows it (a page is named by its page key). Not for the reader's own posts.
export function reportControl(kind, id) {
  const wrap = element('span', 'report');
  const form = element('form', 'report-form');
  const open = button('Report', () => { open.hidden = true; form.hidden = false; reason.focus(); }, 'report-open');
  const reason = element('select');
  reason.required = true;
  reason.setAttribute('aria-label', 'Why are you reporting this?');
  reason.append(new Option('Why are you reporting this?', ''), ...Object.entries(REASON_LABELS).map(([value, label]) => new Option(label, value)));
  const note = element('input');
  note.type = 'text';
  note.maxLength = 500;
  note.placeholder = 'Anything a moderator should know (optional)';
  note.setAttribute('aria-label', 'Note for the moderators');
  const issue = issueLine();
  const close = () => { form.hidden = true; open.hidden = false; showMessage(issue); open.focus(); };
  form.append(reason, note, submitButton('Send report'), button('Cancel', close), issue);
  form.hidden = true;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const done = await sending(form, issue, () => requestJSON('/api/me/reports', { method: 'POST', body: { kind, id, reason: reason.value, note: note.value } }),
      () => wrap.isConnected);
    if (done) wrap.replaceChildren(element('span', 'report-done', 'Reported. A moderator will look at it. Who sent it is not shown to them.'));
  });
  wrap.append(open, form);
  return wrap;
}

// Shown to an author on their own post when a moderator has hidden it from everyone else.
export const hiddenNotice = () => element('p', 'hidden-notice', 'A moderator hid this. Only you can see it. Edit or delete it, or ask a moderator about it.');

// A link to another page of this site.
export function pageLink(text, path, className = '') {
  const link = element('a', className, text);
  link.href = path;
  return link;
}

export function showMessage(node, message = '') {
  node.textContent = message;
  node.hidden = !message;
}

export function setBusy(form, busy) {
  form.querySelectorAll('input, textarea, select, button').forEach(control => { control.disabled = busy; });
  form.setAttribute('aria-busy', String(busy));
}

// The pages someone can be taken back to after signing in again: a member's page, launches, the network, the ship log, radar, asks, playbooks, bounties or the organizer view.
export const RETURNABLE = /^\/(?:profile#[0-9a-f]{64}|launches(?:#(?:\d{1,16}(?:-comments)?|new(?:-\d{1,16})?))?|network(?:#(?:wishlist|requests|add-contact|add-wish))?|sunday(?:#\d{4}-\d{2}-\d{2})?|radar(?:#(?:cities|trips|me))?|asks(?:#(?:archive|new(?:-\d{1,16})?))?|organizer|inbox|home(?:#(?:following|saved))?|playbooks(?:#(?:top|new|(?:edit-)?\d{1,16}))?|bounties(?:#(?:finished|new|\d{1,16}))?|guests(?:#(?:waiting|new|board|requests|\d{1,16}))?)$/;

export async function requestJSON(path, { method = 'GET', query, body, signal } = {}) {
  const headers = { 'X-Catalog-Page': '1' };
  if (query) headers['X-Catalog-Query'] = new URLSearchParams(query).toString();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method,
    headers,
    signal,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401) {
    const returnTo = location.pathname + location.hash;
    if (RETURNABLE.test(returnTo)) {
      try { sessionStorage.setItem('sqs-return', returnTo); } catch { /* Storage is optional. */ }
    }
    location.reload();
    throw new Error('Sign in again to continue.');
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(response.status === 429
      ? 'Wait a minute and try again.'
      : result.message || 'The request could not be completed. Try again.');
  }
  return result;
}

// ---------- the pieces every form on these pages uses ----------

export function field(form, text, control) {
  const label = element('label', '', text);
  control.id = 'f' + crypto.randomUUID();
  label.htmlFor = control.id;
  form.append(label, control);
  return control;
}

export function issueLine() {
  const issue = element('p', 'issue');
  issue.hidden = true;
  issue.setAttribute('role', 'alert');
  return issue;
}

export function submitButton(text) {
  const control = element('button', '', text);
  control.type = 'submit';
  return control;
}

// Runs a save, with the form locked while it is away and the reason shown if it is refused.
// `current` says whether the page still shows what the save was started from.
export async function sending(form, issue, work, current = () => true) {
  setBusy(form, true);
  showMessage(issue);
  try {
    const result = await work();
    return current() ? result : null;
  } catch (error) {
    if (current()) { showMessage(issue, error.message); setBusy(form, false); }
    return null;
  }
}

// Asks before deleting, in place of the controls that were pressed.
export function confirming(actions, question, label, work, restore, current) {
  const box = element('div');
  const issue = issueLine();
  const controls = element('div', 'actions');
  const cancel = button('Cancel', restore);
  controls.append(button(label, async () => { await sending(box, issue, work, current); }), cancel);
  box.append(element('p', 'quiet', question), issue, controls);
  actions.replaceWith(box);
  cancel.focus();
}

// ---------- dated updates, under an introduction or under a launch ----------
//
// "update #3 (12/1/26)" in italics, a plain dash, then the words. The number is the update's place
// in the list, oldest first. `at` says where they are kept and what to do when they change:
//   { canEdit, path: '/api/me/updates', changed(updates, message), current() }
// Every change answers with the whole list, so the numbers are always right.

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
      const saved = await requestJSON(at.path + '/' + update.id, { method: 'DELETE', body: { revision: update.revision } });
      at.changed(saved.updates, 'Update deleted.');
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
        method: 'PATCH', body: { text: input.value, revision: update.revision },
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
    const saved = await sending(form, issue, () => requestJSON(to, { method: 'POST', body: { text: input.value, requestId } }), at.current);
    if (saved) at.changed(saved.updates, 'Update posted.');
  });
  return form;
}

// The light and dark switch and the sign-out button, which every page has.
export function wireChrome(theme, logout, notice) {
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');
  const labelTheme = () => { theme.textContent = currentTheme() === 'dark' ? 'Light mode' : 'Dark mode'; };
  theme.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('sqs-theme', next); } catch { /* Storage is optional. */ }
    labelTheme();
  });
  systemDark.addEventListener('change', labelTheme);
  labelTheme();
  mountNav(theme);

  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try {
      const response = await fetch('/auth/logout', { method: 'POST', headers: { 'X-Catalog-Page': '1' }, credentials: 'same-origin' });
      if (!response.ok) throw new Error('not signed out');
      location.href = '/';
    } catch {
      notice('Could not sign out. Try again.');
      logout.disabled = false;
    }
  });
}

// The site navigation, the same on every page. Each page's HTML holds a few links and its own
// controls; this rebuilds them into groups: Home and Directory; Build (Launches, Ship log,
// Playbooks); Connect (Network, Asks, Bounties, Radar, Guests); You (Inbox, My page, Organizer). A search
// box above them searches everything on Home; "/" jumps to it from anywhere. On a phone the groups
// fold behind a Menu button. Elements with an id (the theme button, "Write a launch" and the like)
// are kept, with their listeners. Links that depend on who is signed in stay hidden until
// /api/me/nav answers. The look is in nav.css.
const NAV_GROUPS = [
  ['', [['/home', 'Home'], ['/', 'Directory']]],
  ['Build', [['/launches', 'Launches'], ['/sunday', 'Ship log'], ['/playbooks', 'Playbooks']]],
  ['Connect', [['/network', 'Network'], ['/asks', 'Asks'], ['/bounties', 'Bounties'], ['/radar', 'Radar'], ['/guests', 'Guests']]],
];

// What the search box on other pages hands to Home: `/home#q=<words>`.
export const searchHash = (words) => '#q=' + encodeURIComponent(words);

export async function mountNav(theme, { linkClass = '' } = {}) {
  const nav = theme && theme.parentElement;
  if (!nav || theme.closest('[data-mounted]')) return;
  nav.dataset.mounted = '1';
  nav.classList.add('site-nav');
  const kept = [...nav.children].filter((node) => node.id);
  const byId = new Map(kept.map((node) => [node.id, node]));
  const placed = new Set();
  const take = (id) => { const node = byId.get(id); if (node) placed.add(node); return node; };
  const link = (href, text, id = '') => {
    const node = element('a', linkClass, text);
    if (id) node.id = id;
    if (href) node.href = href;
    if (href && location.pathname === href) node.setAttribute('aria-current', 'page');
    return node;
  };
  const group = (label, nodes) => {
    const box = element('div', 'nav-group');
    if (label) box.append(element('span', 'nav-label', label));
    const links = element('div', 'nav-links');
    links.append(...nodes.filter(Boolean));
    box.append(links);
    return box;
  };

  const groups = NAV_GROUPS.map(([label, links]) => group(label, links.flatMap(([href, text]) => {
    // The launches page has its own two links in place of "Launches".
    if (href === '/launches' && byId.has('all')) return [take('all'), take('write')];
    return [link(href, text)];
  })));
  const inbox = link('/inbox', 'Inbox', 'inbox-link');
  inbox.hidden = true;
  // The directory has its own "Edit my profile" link, which goes to the same page.
  let mine = take('my-page');
  if (!mine && !byId.has('edit-profile')) { mine = link('', 'My page', 'my-page'); mine.hidden = true; }
  let organizer = take('organizer-link');
  if (!organizer) { organizer = link('/organizer', 'Organizer', 'organizer-link'); organizer.hidden = true; }
  const you = group('You', [inbox, mine, take('edit-profile'), organizer]);
  you.hidden = true;
  groups.push(you);

  const menu = element('div', 'nav-menu');
  menu.id = 'nav-menu';
  menu.dataset.open = 'false';
  menu.append(...groups);
  const toggle = button('Menu', () => {
    const open = menu.dataset.open !== 'true';
    menu.dataset.open = String(open);
    toggle.setAttribute('aria-expanded', String(open));
  }, 'nav-toggle');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'nav-menu');

  const bar = element('div', 'nav-bar');
  // Home has its own big search box; everywhere else the nav has one that opens Home's results.
  if (location.pathname !== '/home') {
    const form = element('form', 'nav-search');
    form.setAttribute('role', 'search');
    const input = element('input');
    input.id = 'site-search';
    input.type = 'search';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.maxLength = 80;
    input.placeholder = 'Search everything  /';
    input.setAttribute('aria-label', 'Search members, launches, asks, playbooks and more');
    input.setAttribute('aria-keyshortcuts', '/');
    form.append(input);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const words = input.value.trim();
      if (words) location.href = '/home' + searchHash(words);
    });
    bar.append(form);
  }
  bar.append(toggle);

  // Everything else the page put there (the theme button, page tools) keeps its order, after.
  const pageTools = element('div', 'nav-page');
  pageTools.append(...kept.filter((node) => !placed.has(node)));
  nav.replaceChildren(bar, menu, pageTools);

  try {
    const response = await fetch('/api/me/nav', { headers: { 'X-Catalog-Page': '1' }, credentials: 'same-origin' });
    if (!response.ok) return;
    const view = await response.json();
    if (view.canUse && typeof view.unread === 'number') { showUnread(view.unread); inbox.hidden = false; }
    if (mine && view.myPage) {
      if (!mine.getAttribute('href')) mine.href = view.myPage;
      if (location.pathname + location.hash === view.myPage) mine.setAttribute('aria-current', 'page');
      mine.hidden = false;
    }
    if (view.organizer) {
      organizer.textContent = 'Organizer' + (view.openReports ? ' (' + view.openReports + (view.openReports === 1 ? ' report)' : ' reports)') : '');
      organizer.hidden = false;
    }
  } catch { /* The rest of the page works without these links. */ }
  you.hidden = ![inbox, mine, byId.get('edit-profile'), organizer].some((node) => node && !node.hidden);
}

// "/" jumps to the search box, unless someone is typing. (Only in a browser: tests import this file.)
if (typeof document !== 'undefined') document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
  const at = document.activeElement;
  if (at && (at.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(at.tagName))) return;
  const box = document.getElementById('site-search') || (location.pathname === '/home' ? document.getElementById('q') : null);
  if (!box) return;
  event.preventDefault();
  box.focus();
  box.select();
});

export function showUnread(unread) {
  const link = document.getElementById('inbox-link');
  if (!link) return;
  link.textContent = unread > 0 ? 'Inbox (' + unread + ')' : 'Inbox';
  link.setAttribute('aria-label', unread > 0 ? 'Inbox, ' + unread + ' unread' : 'Inbox');
}

// The text of an update, with the web addresses the server found in it made into links.
export function linkedText(update) {
  const text = document.createDocumentFragment();
  let cursor = 0;
  for (const link of update.links || []) {
    text.append(update.body.slice(cursor, link.start), externalLink(update.body.slice(link.start, link.end), link.href));
    cursor = link.end;
  }
  text.append(update.body.slice(cursor));
  return text;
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
const PICTURE = /^\/img\/\d{1,6}\/[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]{1,3000}$/;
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

export const commentLabel = count => count === 1 ? '1 comment' : (count || 0) + ' comments';
const commentTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// Each disclosure owns its draft and loads only when opened. The same update in the
// directory and on the profile uses the same kind and ID to reach its discussion.
export function commentThread(kind, parent, expanded = false) {
  const root = element('details', 'discussion');
  const summary = element('summary', '', commentLabel(parent.commentCount));
  const panel = element('div');
  const list = element('ol', 'comment-list');
  const issue = issueLine();
  const earlier = button('Show earlier comments', () => load(true));
  const retry = button('Try again', () => load(false));
  const add = button('Add a comment', () => compose());
  const form = element('form');
  const input = element('textarea');
  input.required = true;
  input.maxLength = 1000;
  input.rows = 2;
  input.setAttribute('aria-label', kind === 'launch' ? 'Comment on launch' : kind === 'playbook' ? 'Comment on playbook' : kind === 'bounty' ? 'Comment on bounty' : kind === 'ask' ? 'Comment on post' : 'Comment on update');
  const post = submitButton('Post');
  const cancel = button('Cancel', () => closeEditor(true));
  form.append(input, post, cancel);
  panel.append(earlier, list, issue, retry, add, form);
  root.append(summary, panel);
  earlier.hidden = add.hidden = retry.hidden = form.hidden = true;
  let canPost = false;
  let busy = false;
  let loaded = false;
  let comments = [];
  let before = null;
  let prefix = '';
  let requestId;
  const target = { kind, id: parent.id };

  function closeEditor(focus) {
    input.value = '';
    prefix = '';
    form.hidden = true;
    add.hidden = !canPost;
    if (focus && canPost) add.focus();
  }
  function compose(username) {
    if (busy) return;
    const draft = prefix && input.value.startsWith(prefix + ' ') ? input.value.slice(prefix.length + 1) : input.value;
    prefix = username ? '@' + username : '';
    input.value = (prefix ? prefix + ' ' : '') + draft;
    requestId = crypto.randomUUID();
    form.hidden = false;
    add.hidden = true;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  function row(comment) {
    const item = element('li');
    const by = element('div', 'byline');
    const time = element('time', '', commentTime.format(comment.created));
    time.dateTime = new Date(comment.created).toISOString();
    by.append(avatar(comment.username, comment.authorAvatar), element('strong', '', '@' + comment.username));
    const role = flair(comment);
    if (role) by.append(role);
    by.append(time);
    if (canPost && !comment.mine) by.append(button('Reply', () => compose(comment.username)));
    if (!comment.mine) by.append(reportControl(kind === 'ask' ? 'ask-comment' : kind === 'playbook' || kind === 'bounty' ? 'post-comment' : 'comment', comment.id));
    if (comment.canDelete) {
      by.append(button('Delete', () => confirming(by, 'Delete this comment?', 'Delete comment', async () => {
        if (busy) return;
        busy = true;
        try {
          const result = await requestJSON('/api/me/comments', { method: 'DELETE', body: { ...target, commentId: comment.id } });
          accept(result, false);
          summary.focus();
        } finally { busy = false; }
      }, () => { item.replaceWith(row(comment)); }, () => root.isConnected)));
    }
    item.append(element('p', 'comment-text', comment.body), by);
    return item;
  }
  function accept(result, prepend) {
    loaded = true;
    canPost = result.canPost;
    comments = prepend ? [...result.comments, ...comments] : result.comments;
    before = result.before;
    parent.commentCount = result.count;
    summary.textContent = commentLabel(result.count);
    list.replaceChildren(...comments.map(row));
    earlier.hidden = !before;
    add.hidden = !canPost || !form.hidden;
    retry.hidden = true;
    showMessage(issue);
  }
  async function load(older) {
    if (busy) return;
    busy = true;
    earlier.disabled = retry.disabled = true;
    if (!loaded) summary.textContent = 'Loading comments…';
    try {
      const query = older ? { ...target, before } : target;
      accept(await requestJSON('/api/comments', { query }), older);
    } catch (error) {
      summary.textContent = commentLabel(parent.commentCount);
      showMessage(issue, error.message);
      retry.hidden = loaded;
    } finally {
      busy = false;
      earlier.disabled = retry.disabled = false;
    }
  }
  input.addEventListener('input', () => { requestId = crypto.randomUUID(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (busy || !text || text === prefix) return;
    busy = true;
    const result = await sending(form, issue, () => requestJSON('/api/me/comments', {
      method: 'POST', body: { ...target, text, requestId },
    }));
    busy = false;
    if (result) {
      accept(result, false);
      setBusy(form, false);
      closeEditor(true);
    }
  });
  root.addEventListener('toggle', () => { if (root.open && !loaded) load(false); });
  root.open = expanded;
  return root;
}
