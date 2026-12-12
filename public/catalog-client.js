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
  control.addEventListener('click', event => { if (!control.disabled) return action(event); });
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

// Keep the picture and its label together when the rest of a byline wraps.
export function authorLabel(item, label) {
  const group = element('span', 'author-label');
  const name = item?.author || item?.username || 'A member';
  group.append(avatar(name, item?.authorAvatar), label ||
    (item?.profileUrl ? pageLink(name, item.profileUrl, 'who') : element('span', 'who', name)));
  return group;
}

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
  let show;
  const open = button('Report', () => {
    show ??= reportForm(wrap, open, kind, id);
    show();
  }, 'report-open');
  wrap.append(open);
  return wrap;
}

// A long board needs one button per post, but only the forms people open.
// Keep an opened form so closing it does not discard a note.
function reportForm(wrap, open, kind, id) {
  const form = element('form', 'report-form');
  const reason = element('select');
  reason.required = true;
  reason.setAttribute('aria-label', 'Why are you reporting this?');
  reason.append(new Option('Why are you reporting this?', ''), ...Object.entries(REASON_LABELS).map(([value, label]) => new Option(label, value)));
  const note = element('input');
  note.type = 'text';
  note.maxLength = 500;
  note.placeholder = 'Optional note';
  note.setAttribute('aria-label', 'Note for the moderators');
  const issue = issueLine();
  const close = () => { form.hidden = true; open.hidden = false; showMessage(issue); open.focus(); };
  form.append(reason, note, submitButton('Send report'), button('Cancel', close), issue);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const done = await sending(form, issue, () => requestJSON('/api/me/reports', { method: 'POST', validate: result => result.ok === true, body: { kind, id, reason: reason.value, note: note.value } }),
      () => wrap.isConnected);
    if (done) wrap.replaceChildren(element('span', 'report-done', 'Reported. A moderator will look at it. Who sent it is not shown to them.'));
  });
  wrap.append(form);
  return () => { open.hidden = true; form.hidden = false; reason.focus(); };
}

// Shown to an author on their own post when a moderator has hidden it from everyone else.
// `editable` says whether the author can still change it; comments, for one, can only be deleted.
export const hiddenNotice = (editable = true) => element('p', 'hidden-notice', 'Hidden by a moderator. Only you can see this. '
  + (editable ? 'You can edit or delete it, or ask a moderator about it.' : 'You can delete it, or ask a moderator about it.'));

// A link to another page of this site. Falls back to plain text if the path is not an internal route.
const SAFE_INTERNAL_PATH = /^\/(?!\/)[A-Za-z0-9/_#-]*$/;
export function pageLink(text, path, className = '') {
  if (typeof path !== 'string' || !SAFE_INTERNAL_PATH.test(path)) return element('span', className, text);
  const link = element('a', className, text);
  link.href = path;
  return link;
}

export function showMessage(node, message = '') {
  node.textContent = message;
  node.hidden = !message;
}

export function showRetry(node, message, retry) {
  showMessage(node, message + ' ');
  const again = button('Retry', async () => {
    again.disabled = true;
    try { await retry(); }
    catch (error) { if (again.isConnected) showRetry(node, error.message, retry); }
    finally { again.disabled = false; }
  }, 'retry');
  node.append(again);
}

// Restore only controls we disabled. A read-only option must stay unavailable.
const busyForms = new WeakMap();
export function setBusy(form, busy) {
  if (busy) {
    if (busyForms.has(form)) return;
    const controls = [...form.querySelectorAll('input, textarea, select, button')].filter(control => !control.disabled);
    busyForms.set(form, controls);
    for (const control of controls) control.disabled = true;
  } else {
    for (const control of busyForms.get(form) || []) control.disabled = false;
    busyForms.delete(form);
  }
  form.setAttribute('aria-busy', String(busy));
}

// The pages someone can be taken back to after signing in again: a member's page, launches, The
// Sidequest Times, Local, asks, networking, the feed or the organizer view. login.html and the
// directory check the same list; test/nav.test.mjs keeps the three in step.
export const RETURNABLE = /^\/(?:profile#[0-9a-f]{64}|launches(?:#(?:\d{1,16}(?:-comments)?|new(?:-\d{1,16})?))?|(?:times|sunday)(?:#\d{4}-\d{2}-\d{2})?|(?:local|radar)(?:#(?:cities|trips|me))?|asks(?:#(?:archive|new(?:-\d{1,16})?))?|guests(?:#(?:board|requests|waiting|new|\d{1,16}))?|network(?:#(?:wishlist|requests|add-contact|add-wish))?|(?:feed|home)(?:#(?:following|saved))?|organizer)$/;

class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function requestJSON(path, { method = 'GET', query, body, signal, validate } = {}) {
  const headers = { 'X-Catalog-Page': '1' };
  if (query) headers['X-Catalog-Query'] = new URLSearchParams(query).toString();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  signal?.throwIfAborted();
  const early = globalThis.sqsFirstRead;
  // Typing while the module loads can supersede the first result. The
  // replacement list can still supply navigation and feed metadata.
  const initial = method === 'GET' && body === undefined && early &&
    (early.path === path || (early.path === '/api/home' && path === '/api/search'));
  const reuse = initial && early.path === path && early.params === (headers['X-Catalog-Query'] || '');
  if (early && path !== '/api/me/nav') {
    delete globalThis.sqsFirstRead;
    if (!reuse) {
      if (initial) headers['X-Catalog-Start'] = '1';
      else early.finish(null);
      early.controller.abort();
      clearTimeout(early.timer);
    }
  }
  const request = reuse ? early.controller : new AbortController();
  const cancel = () => request.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  // Cover both the connection and reading the body. A timed-out write may
  // already have been saved, so never replay it automatically.
  const timer = reuse ? early.timer : setTimeout(cancel, 20000);
  try {
    const response = reuse ? await early.response : await fetch(path, {
      method, headers, signal: request.signal, credentials: 'same-origin', redirect: 'error',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    request.signal.throwIfAborted();
    const status = response.status;
    if (status === 401) {
      const returnTo = location.pathname + location.hash;
      if (path !== '/auth/logout' && RETURNABLE.test(returnTo)) {
        try { sessionStorage.setItem('sqs-return', returnTo); } catch { /* Storage is optional. */ }
      }
      if (path === '/auth/logout') location.assign('/');
      else location.reload();
      throw new RequestError('Sign in again to continue.', status);
    }
    if (status === 204 && path === '/auth/logout') return {};
    if (status === 429 || status >= 500) {
      response.body?.cancel().catch(() => {});
      throw new RequestError(status === 429 ? 'Wait a minute and try again.' : 'The service is temporarily unavailable. Try again.', status);
    }
    let result;
    try { result = await response.json(); } catch { /* Proxies can return HTML or an empty body. */ }
    request.signal.throwIfAborted();
    if (!response.ok) {
      const message = typeof result?.message === 'string' && result.message.trim() ? result.message
        : 'The request could not be completed. Try again.';
      throw new RequestError(message, status);
    }
    if (!result || typeof result !== 'object' || Array.isArray(result) || (validate && !validate(result))) {
      throw new RequestError('The server sent an unreadable response. Try again.', status);
    }
    if (initial) early.finish(result.navigation ?? null);
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (request.signal.aborted) throw new Error('The request timed out. Try again.');
    if (error instanceof RequestError) throw error;
    throw new Error('Check your connection and try again.');
  } finally {
    if (initial) early.finish(null);
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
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
  if (busyForms.has(form) || !current()) return null;
  setBusy(form, true);
  showMessage(issue);
  try {
    const result = await work();
    return current() ? result : null;
  } catch (error) {
    if (current()) showMessage(issue, error?.message || 'Could not save. Try again.');
    return null;
  } finally {
    setBusy(form, false);
  }
}

// Retry only the refresh after a successful write.
export async function afterSave(form, issue, refresh, saved = 'Saved.') {
  setBusy(form, true);
  let fresh;
  try { fresh = await refresh(); }
  catch { fresh = false; }
  finally { setBusy(form, false); }
  if (fresh !== false || !form.isConnected) return true;
  showRetry(issue, saved + ' The page could not refresh.', () => afterSave(form, issue, refresh, saved));
  return false;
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
  mountNav(theme, { initial: globalThis.sqsFirstRead?.navigation });

  wireLogout(logout, notice);
}

export function wireLogout(control, notice) {
  control.addEventListener('click', async () => {
    if (control.disabled) return;
    const label = control.textContent;
    control.disabled = true;
    control.textContent = 'Signing out…';
    try {
      await requestJSON('/auth/logout', { method: 'POST' });
      location.assign('/');
    } catch (error) {
      if (error.status !== 401) notice('Could not sign out. ' + error.message);
    } finally {
      control.disabled = false;
      control.textContent = label;
    }
  });
}

// ---------- the site navigation, the same on every page ----------
//
// Five places, in one calm list: Directory, Feed, Launches, Asks, Networking. Each has its sub-views
// (Local under Directory, The Sidequest Times under Launches), which light up their parent here and
// have their own switcher in the masthead. Below a thin rule: the reader's own page, the organizer
// view for moderators and Academy staff, and whatever the page itself put in the nav (the theme
// button, "Write a launch" and the like), kept with their listeners. Above the list, a search box
// for the whole catalog, except on the Feed, which has its own. Links that depend on who is signed
// in stay hidden until /api/me/nav answers.
export const PRIMARY_LINKS = [
  ['/', 'Directory', ['/', '/local', '/radar']],
  ['/feed', 'Feed', ['/feed', '/home']],
  ['/launches', 'Launches', ['/launches', '/times', '/sunday']],
  ['/asks', 'Asks', ['/asks']],
  ['/network', 'Networking', ['/network', '/guests']],
];
// Pages that already have their own prominent search box omit the top-nav search box so no page
// ever shows a double search bar.
const OWN_SEARCH_PATHS = ['/', '/feed', '/home', '/local', '/radar', '/launches', '/asks', '/network'];
const MY_PAGE = /^\/profile#[0-9a-f]{64}$/;

// Which of the five a path belongs to, by the href of its link; null for pages outside them.
export function sectionOf(path) {
  const hit = PRIMARY_LINKS.find(([, , paths]) => paths.includes(path));
  return hit ? hit[0] : null;
}

// Hand off a search from the nav to the Feed via tab-scoped sessionStorage so the words never
// appear in an address or browser history.
export const SEARCH_HANDOFF_KEY = 'sqs-search';
export function handoffSearch(words) {
  const clean = String(words || '').trim().slice(0, 80);
  if (!clean) return '/feed';
  try { sessionStorage.setItem(SEARCH_HANDOFF_KEY, clean); } catch { /* Feed still opens focused. */ }
  return '/feed';
}

// Cancel obsolete work on the first edit. Briefly group ordinary keystrokes,
// but dispatch a submitted, pasted or cleared search without that delay.
export function wireSearch(input, edit, submit, delay = 250) {
  let timer, pending = false, composing = false;
  function cancel() {
    clearTimeout(timer);
    pending = false;
  }
  function flush() {
    if (!pending || composing) return;
    cancel();
    submit();
  }
  input.addEventListener('compositionstart', () => {
    composing = true;
    clearTimeout(timer);
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    if (pending) timer = setTimeout(flush, 0);
  });
  input.addEventListener('input', event => {
    if (edit(input.value) === false) return;
    clearTimeout(timer);
    pending = true;
    if (composing || event.isComposing) return;
    const complete = !input.value.trim() || ['insertFromPaste', 'insertFromDrop', 'insertReplacementText'].includes(event.inputType);
    timer = setTimeout(flush, complete ? 0 : delay);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) flush();
  });
  return { cancel, get pending() { return pending; } };
}

const typingInto = (target) => target instanceof HTMLElement && (target.isContentEditable || Boolean(target.closest('input, textarea, select')));

// Assemble the fixed links at build time so search and the page heading
// stay in place while data loads. Unbuilt development pages use the same markup.
export function layoutNav(nav, path, linkClass = '') {
  // The production builder has already run this function on every header.
  if (typeof SQS_STATIC_NAV !== 'undefined') return document.querySelector('nav.topnav');
  const make = (tag, className, text) => {
    const node = nav.ownerDocument.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  nav.classList.add('site-nav');
  if (nav.tagName !== 'NAV') nav.setAttribute('role', 'navigation');
  nav.setAttribute('aria-label', 'Tools');
  // "All launches" was the launches page's own link to itself; the masthead switcher has it now.
  const kept = [...nav.children].filter((node) => node.id && node.id !== 'all');
  const byId = new Map(kept.map((node) => [node.id, node]));
  const placed = new Set();
  const take = (id) => { const node = byId.get(id); if (node) placed.add(node); return node; };
  const link = (href, text, id = '') => {
    const node = make('a', linkClass, text);
    if (id) node.id = id;
    if (href) node.href = href;
    return node;
  };

  // Row 1: five primary destinations, mounted horizontally across the top of the right column.
  const primary = make('div', 'nav-primary');
  const section = sectionOf(path);
  for (const [href, text] of PRIMARY_LINKS) {
    const node = link(href, text);
    if (href === section) node.setAttribute('aria-current', 'page');
    primary.append(node);
  }

  // Left column: compact personal and page utility links, keeping the sidebar short like main.
  const meta = make('div', 'nav-meta');
  // The directory has its own "Edit my profile" link, which goes to the same page.
  const editProfile = take('edit-profile');
  let mine = take('my-page') || null;
  if (!mine && !editProfile) mine = link('', 'My page', 'my-page');
  if (mine) {
    // Never a stand-in address: the link stays hidden, with no href, until the real one is known.
    mine.hidden = true;
    mine.removeAttribute('href');
    meta.append(mine);
  }
  if (editProfile) meta.append(editProfile);
  let organizer = take('organizer-link');
  if (!organizer) {
    organizer = link('/organizer', 'Organizer', 'organizer-link');
    organizer.hidden = true;
  }
  if (path === '/organizer') organizer.setAttribute('aria-current', 'page');
  meta.append(organizer);
  // Everything else the page put there (the theme button, page tools) keeps its order, after.
  meta.append(...kept.filter((node) => !placed.has(node)));

  const bar = make('div', 'nav-bar');
  if (!OWN_SEARCH_PATHS.includes(path)) {
    const form = make('form', 'nav-search');
    form.setAttribute('role', 'search');
    const input = make('input');
    input.type = 'search';
    input.id = 'nav-q';
    input.maxLength = 80;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'Search';
    input.setAttribute('aria-label', 'Search the whole catalog');
    input.setAttribute('aria-keyshortcuts', '/');
    const hint = make('kbd', 'nav-key', '/');
    hint.setAttribute('aria-hidden', 'true');
    form.append(input, hint);
    bar.append(form);
  }

  const topnav = make('nav', 'topnav');
  topnav.setAttribute('aria-label', 'Site');
  const panel = make('div', 'nav-panel');
  panel.id = 'nav-panel';
  panel.append(primary);
  // On a narrow screen the five links fold behind one button, beside the search box.
  const menu = make('button', 'nav-menu', 'Menu');
  menu.type = 'button';
  menu.setAttribute('aria-expanded', 'false');
  menu.setAttribute('aria-controls', panel.id);
  bar.append(menu);
  topnav.append(bar, panel);

  nav.replaceChildren(meta);
  const headerMain = nav.closest('header.top')?.querySelector(':scope > .main');
  if (headerMain) headerMain.prepend(topnav);
  else nav.prepend(topnav);
  return topnav;
}

// The directory header can appear before the deferred page module.
export function connectMenu(topnav) {
  const menu = topnav.querySelector('.nav-menu');
  if (menu.dataset.wired) return;
  menu.dataset.wired = '1';
  menu.addEventListener('click', () => {
    const open = !topnav.classList.contains('open');
    topnav.classList.toggle('open', open);
    menu.setAttribute('aria-expanded', String(open));
  });
}

export async function mountNav(theme, { linkClass = '', initial } = {}) {
  const nav = theme?.closest('.site-nav') || theme?.parentElement;
  if (!nav || nav.dataset.mounted) return;
  nav.dataset.mounted = '1';
  const path = location.pathname;
  const topnav = document.querySelector('nav.topnav') || layoutNav(nav, path, linkClass);
  const mine = nav.querySelector('#my-page');
  const organizer = nav.querySelector('#organizer-link');
  connectMenu(topnav);
  const form = topnav.querySelector('.nav-search');
  if (form) {
    const input = form.querySelector('input');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const words = input.value.trim();
      if (words) location.assign(handoffSearch(words));
    });
    // "/" anywhere outside a field. On the window, so a page's own "/" (the directory's search,
    // Local's) is handled first and wins.
    window.addEventListener('keydown', (event) => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (typingInto(event.target)) return;
      event.preventDefault();
      input.focus();
    });

  }

  try {
    const view = (initial && await initial) || await requestJSON('/api/me/nav');
    if (mine && typeof view.myPage === 'string' && MY_PAGE.test(view.myPage)) {
      // The real address first, then the link: it is never shown pointing anywhere else.
      mine.href = view.myPage;
      if (path + location.hash === view.myPage) mine.setAttribute('aria-current', 'page');
      mine.hidden = false;
    }
    if (view.organizer) {
      organizer.textContent = 'Organizer' + (view.openReports ? ' (' + view.openReports + (view.openReports === 1 ? ' report)' : ' reports)') : '');
      organizer.hidden = false;
    }
    if (view.changelog && typeof view.changelog.version === 'string') {
      showChangelog(view.changelog);
    }
  } catch { /* The rest of the page works without these links. */ }
}

function showChangelog(changelog) {
  if (typeof document === 'undefined' || !document.body || document.getElementById('changelog-dialog')) return;
  const dialog = element('dialog', 'changelog-dialog');
  dialog.id = 'changelog-dialog';
  dialog.setAttribute('aria-labelledby', 'changelog-heading');

  const issue = issueLine();
  let busy = false;
  let ok;

  const dismiss = async (navigateTo = null) => {
    if (busy) return false;
    busy = true;
    if (ok) ok.disabled = true;
    showMessage(issue, '');
    try {
      await requestJSON('/api/me/changelog', {
        method: 'POST', body: { version: changelog.version }, validate: result => result.dismissed === true,
      });
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      dialog.remove();
      if (navigateTo) location.assign(navigateTo);
      return true;
    } catch (error) {
      busy = false;
      if (ok) ok.disabled = false;
      showMessage(issue, error.message || 'Could not save dismissal. Try again.');
      return false;
    }
  };

  const head = element('div', 'changelog-head');
  if (changelog.date) head.append(element('span', 'changelog-kicker', 'What’s new · ' + changelog.date));
  const heading = element('h2', '', changelog.title || 'What’s new');
  heading.id = 'changelog-heading';
  head.append(heading);

  const list = element('ul', 'changelog-list');
  for (const item of changelog.items || []) {
    const li = element('li');
    li.append(element('strong', '', item.title || ''));
    if (item.body) li.append(element('p', '', item.body));
    if (item.href && item.link) {
      const a = pageLink(item.link, item.href);
      if (a.tagName === 'A') {
        a.addEventListener('click', (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          dismiss(a.getAttribute('href'));
        });
      }
      li.append(a);
    }
    list.append(li);
  }

  const actions = element('div', 'changelog-actions');
  ok = button('Got it', () => dismiss(), 'changelog-dismiss');
  ok.autofocus = true;
  actions.append(ok, element('span', 'changelog-note', 'Won’t show again until the next update.'), issue);

  dialog.append(head, list, actions);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); dismiss(); });
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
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

export const commentLabel = count => count === 1 ? '1 comment' : (count || 0) + ' comments';
let dateFormatter;
const commentTime = () => dateFormatter ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// Each disclosure owns its draft and loads only when opened. The same update in the
// directory and on the profile uses the same kind and ID to reach its discussion.
export function commentThread(kind, parent, expanded = false, initial = null) {
  const root = element('details', 'discussion');
  const summary = element('summary', '', commentLabel(parent.commentCount));
  root.append(summary);
  let show = expanded || initial ? discussionPanel(root, summary, kind, parent, initial) : null;
  root.addEventListener('toggle', () => {
    if (!root.open) return;
    show ??= discussionPanel(root, summary, kind, parent, null);
    show();
  });
  root.open = expanded;
  return root;
}

function discussionPanel(root, summary, kind, parent, initial) {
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
  input.setAttribute('aria-label', kind === 'launch' ? 'Comment on launch' : kind === 'ask' ? 'Comment on post' : 'Comment on update');
  const post = submitButton('Post');
  const cancel = button('Cancel', () => closeEditor(true));
  form.append(input, post, cancel);
  panel.append(earlier, list, issue, retry, add, form);
  root.append(panel);
  earlier.hidden = add.hidden = retry.hidden = form.hidden = true;
  let canPost = false;
  let busy = false;
  let loaded = false;
  let comments = [];
  let before = null;
  let prefix = '';
  let requestId;
  const target = { kind, id: parent.id };
  const validThread = result => Number.isSafeInteger(result.count) && Array.isArray(result.comments)
    && result.comments.every(comment => Number.isFinite(new Date(comment?.created).getTime()));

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
    const meta = element('span', 'comment-meta');
    const time = element('time', '', commentTime().format(comment.created));
    time.dateTime = new Date(comment.created).toISOString();
    by.append(authorLabel(comment, element('strong', '', '@' + comment.username)));
    const role = flair(comment);
    if (role) by.append(role);
    by.append(meta);
    meta.append(time);
    if (canPost && !comment.mine) meta.append(button('Reply', () => compose(comment.username)));
    if (!comment.mine) meta.append(reportControl(kind === 'ask' ? 'ask-comment' : 'comment', comment.id));
    if (comment.canDelete) {
      meta.append(button('Delete', () => confirming(by, 'Delete this comment?', 'Delete comment', async () => {
        if (busy) return;
        busy = true;
        try {
          const result = await requestJSON('/api/me/comments', { method: 'DELETE', validate: validThread, body: { ...target, commentId: comment.id } });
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
      accept(await requestJSON('/api/comments', { query, validate: validThread }), older);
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
      method: 'POST', validate: validThread, body: { ...target, text, requestId },
    }));
    busy = false;
    if (result) {
      accept(result, false);
      setBusy(form, false);
      closeEditor(true);
    }
  });
  if (initial && validThread(initial)) accept(initial, false);
  return () => { if (!loaded) load(false); };
}
