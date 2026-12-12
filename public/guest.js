let signInToken = location.hash.startsWith('#t=') ? location.hash.slice(3) : null;
if (signInToken !== null) history.replaceState(null, '', '/guest');

const byId = (id) => document.getElementById(id);
const ASK_LABELS = new Map([['feedback', 'Feedback'], ['intro', 'Intro'], ['collaborator', 'Collaborator'], ['offer', 'Offer'], ['other', 'Ask']]);
const GUEST_KIND_LABELS = { investor: 'Investor', angel: 'Angel', hiring: 'Hiring', mentor: 'Mentor' };
const OPENING_LABELS = { role: 'Role', investing: 'Investing', mentoring: 'Mentoring', other: 'Other' };
const STATUS_LABELS = { open: 'Waiting for an answer', accepted: 'Accepted', declined: 'Declined', blocked: 'Declined' };
const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

let ui = null;          // catalog-client.js, loaded once the guest is signed in
let loading;
let shown = null;       // replaced on every route so late answers are dropped

function notice(message = '') {
  byId('notice').textContent = message;
  byId('notice').hidden = !message;
}

// ---------- light and dark ----------

const systemDark = matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');
const labelTheme = () => { byId('theme').textContent = currentTheme() === 'dark' ? 'Light mode' : 'Dark mode'; };
byId('theme').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('sqs-theme', next); } catch { /* Storage is optional. */ }
  labelTheme();
});
systemDark.addEventListener('change', labelTheme);
labelTheme();

// ---------- talking to the site ----------

class SignedOut extends Error {}

// This page has to exchange its single-use token before the shared client is
// available. An expired guest session must never start the member sign-in flow.
async function request(path, { query, body, signal } = {}) {
  const headers = { 'X-Catalog-Page': '1' };
  if (query) headers['X-Catalog-Query'] = new URLSearchParams(query).toString();
  if (body) headers['Content-Type'] = 'application/json';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 20000);
  let response, result;
  try {
    response = await fetch(path, {
      headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      credentials: 'same-origin', redirect: 'error', signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    if (![204, 401, 429].includes(response.status) && response.status < 500) {
      try { result = await response.json(); } catch { /* Empty or non-JSON body. */ }
    } else response.body?.cancel().catch(() => {});
    controller.signal.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    throw new Error(controller.signal.aborted ? 'The request timed out. Try again.' : 'Check your connection and try again.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
  if (response.status === 401) throw new SignedOut('This guest session has ended.');
  if (response.status === 204 && (path === '/api/guest/enter' || path === '/api/guest/logout')) return {};
  if (path === '/api/guest/enter' && response.status === 404) {
    throw new SignedOut(result?.message || 'This sign-in link has expired. Ask for a new one.');
  }
  if (response.status === 429) throw new Error('Wait a minute and try again.');
  if (response.status >= 500) throw new Error('The service is temporarily unavailable. Try again.');
  if (!response.ok) throw new Error(typeof result?.message === 'string' ? result.message : 'That did not work. Try again.');
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.keys(result).length
      || (path === '/api/guest/act' && !confirmed(body, result))) {
    throw new Error('The server sent an unreadable response. Try again.');
  }
  return result;
}

function confirmed(body, result) {
  switch (body.action) {
    case 'open': return Number.isSafeInteger(result.opening?.id);
    case 'reach': return Number.isSafeInteger(result.reachout?.id);
    case 'close': return result.closed === true;
    case 'delete': return result.closed === true || result.removed === true;
    case 'withdraw': return result.removed === true;
    default: return false;
  }
}

const guestJSON = (path, query) => request(path, { query, signal: loading?.signal });
const post = (path, body = {}) => request(path, { body });

async function act(form, issue, body) {
  const current = shown;
  return ui.sending(form, issue, async () => {
    try {
      return await post('/api/guest/act', body);
    } catch (error) {
      if (error instanceof SignedOut) signedOut();
      throw error;
    }
  }, () => current === shown && form.isConnected);
}

function signedOut() {
  loading?.abort();
  shown = null;
  window.removeEventListener('hashchange', route);
  document.title = 'SQS for guests';
  notice();
  byId('who').textContent = '';
  byId('view').replaceChildren();
  for (const id of ['view', 'loading', 'tabs', 'who', 'logout']) byId(id).hidden = true;
  byId('signed-out').hidden = false;
}

// ---------- pieces ----------

const el = (tag, className, text) => ui.element(tag, className, text);

function personLink(item) {
  const key = item.guestKey ?? item.authorKey;
  const name = item.name ?? item.author;
  return key ? Object.assign(el('a', '', name), { href: '#person-' + key }) : el('span', '', name);
}

function entry(side, main) {
  const item = el('li', 'entry row');
  const left = el('div', 'side');
  left.append(...side);
  const right = el('div', 'main');
  right.append(...main);
  item.append(left, right);
  return item;
}

function byline(item, extra = []) {
  const by = el('p', 'by');
  const who = el('span', 'who');
  who.append(personLink(item));
  by.append(who);
  const facts = el('div', 'facts');
  for (const fact of extra) if (fact) facts.append(el('span', '', fact));
  return [by, facts];
}

function list(items) {
  const out = el('ol', 'entries');
  out.append(...items);
  return out;
}

function empty(text) {
  return el('p', 'quiet', text);
}

function readme(tree) {
  const body = el('div', 'post');
  body.append(ui.renderTree(tree));
  return body;
}

function back(hash, text) {
  return Object.assign(el('a', 'back', '← ' + text), { href: hash || '#' });
}

function linkTo(text, hash) {
  return Object.assign(el('a', '', text), { href: hash });
}

function titled(text, hash) {
  const title = el('h2');
  title.append(linkTo(text, hash));
  return title;
}

// ---------- views ----------

async function people(current) {
  const { people: found } = await guestJSON('/api/guest/view', { tab: 'people' });
  if (shown !== current) return null;
  if (!found.length) return [empty('No members show their page to guests yet.')];
  const grid = el('ul', 'people');
  for (const person of found) {
    const li = el('li');
    li.append(personLink(person), el('div', 'tags', person.subjects.join(' · ')));
    if (person.canReach) li.append(el('div', 'tags', 'Takes requests from guests'));
    grid.append(li);
  }
  return [grid];
}

async function paged(current, tab, row) {
  const rows = list([]);
  const more = ui.button('Show more', async () => {
    if (current !== shown || more.hidden) return;
    more.disabled = true;
    notice();
    try { await load(); } catch (error) {
      if (current !== shown) return;
      if (error instanceof SignedOut) { signedOut(); return; }
      notice(error.message);
    }
    finally { more.disabled = false; }
  });
  let next = null;
  async function load() {
    const page = await guestJSON('/api/guest/view', { tab, ...(next === null ? {} : { next }) });
    if (current !== shown) return;
    rows.append(...page[tab].map(row));
    next = page.next ?? null;
    more.hidden = next === null;
  }
  await load();
  return rows.children.length ? [rows, more] : [empty('No shared ' + tab + '.')];
}

function launches(current) {
  return paged(current, 'launches', launch => entry(byline(launch, [launch.day]),
    [titled(launch.title, '#launch-' + launch.id), el('p', 'summary', launch.tagline)]));
}

function asks(current) {
  return paged(current, 'asks', ask => entry(byline(ask), [el('span', 'badge-kind', ASK_LABELS.get(ask.kind) || ask.kind),
    el('h2', '', ask.title), el('p', 'ask-body', ask.body)]));
}

async function person(current, key) {
  const { person: found } = await guestJSON('/api/guest/item', { kind: 'person', id: key });
  if (shown !== current) return null;
  const main = [back('', 'People'), el('h2', '', (found.name ?? found.author))];
  const facts = [found.subjects.join(' · '), found.age ? 'Age ' + found.age : ''].filter(Boolean);
  if (facts.length) main.push(el('p', 'about', facts.join(' · ')));
  if (found.canReach) main.push(reachControl(found, key));
  if (found.tree.length) main.push(readme(found.tree));
  if (found.projects.length) {
    const projects = el('ul', 'projects');
    for (const project of found.projects) {
      const li = el('li');
      li.append(el('strong', '', project.title));
      if (project.description) li.append(el('p', '', project.description));
      if (project.links && project.links.length) {
        const links = el('div', 'tags');
        for (const item of project.links) {
          const url = typeof item === 'string' ? item : item && item.url;
          if (!url) continue;
          const label = (typeof item === 'object' && item.label) || url.replace(/^https?:\/\//, '');
          links.append(ui.externalLink(label, url));
        }
        li.append(links);
      }
      projects.append(li);
    }
    main.push(el('h3', 'section-title', 'Projects'), projects);
  }
  if (found.launches.length) {
    const launched = el('ul', 'projects');
    for (const launch of found.launches) {
      const li = el('li');
      li.append(linkTo(launch.title, '#launch-' + launch.id));
      if (launch.tagline) li.append(el('p', '', launch.tagline));
      launched.append(li);
    }
    main.push(el('h3', 'section-title', 'Launches'), launched);
  }
  const box = el('div', 'body row');
  const side = el('div', 'side');
  const right = el('div', 'main');
  right.append(...main);
  box.append(side, right);
  document.title = (found.name ?? found.author) + ' · SQS for guests';
  return [box];
}

async function launch(current, id) {
  const { launch: found } = await guestJSON('/api/guest/item', { kind: 'launch', id });
  if (shown !== current) return null;
  const main = [back('#launches', 'Launches'), el('h2', '', found.title)];
  if (found.tagline) main.push(el('p', 'summary', found.tagline));
  const by = el('p', 'about');
  by.append('By ', personLink(found), ' · ' + found.day);
  main.push(by);
  if (found.links && found.links.length) {
    const links = el('div', 'tags');
    for (const item of found.links) {
      const url = typeof item === 'string' ? item : item && item.url;
      if (!url) continue;
      const label = (typeof item === 'object' && item.label) || url.replace(/^https?:\/\//, '');
      links.append(ui.externalLink(label, url));
    }
    main.push(links);
  }
  main.push(readme(found.tree));
  if (found.updates && found.updates.length) {
    const updates = el('ul', 'updates');
    for (const update of found.updates) updates.append(el('li', '', update.day + ' — ' + update.body));
    main.push(el('h3', 'section-title', 'Updates'), updates);
  }
  const box = el('div', 'body row detail');
  const right = el('div', 'main');
  right.append(...main);
  box.append(el('div', 'side'), right);
  document.title = found.title + ' · SQS for guests';
  return [box];
}

// ---------- reaching members and the board ----------

// "Ask to reach" on a member's page: the member answers on their side, and the answer shows under Yours.
function reachControl(found, key) {
  const box = el('div', 'actions');
  box.append(ui.button('Ask to reach ' + (found.name ?? found.author), () => {
    const form = el('form', 'answer');
    const text = ui.field(form, 'Who you are and why you want to reach them', el('textarea'));
    text.maxLength = 600;
    text.required = true;
    const issue = ui.issueLine();
    const actions = el('div', 'actions');
    actions.append(ui.submitButton('Send'), ui.button('Cancel', () => form.replaceWith(reachControl(found, key))));
    form.append(el('p', 'note', 'They see your name, firm and this message. If they accept, they write how to reach them, and you see it under Yours.'), issue, actions);
    const requestId = crypto.randomUUID();
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const result = await act(form, issue, { action: 'reach', key, body: text.value, requestId });
      if (!result) return;
      const sent = el('p', 'said', 'Sent. Their answer shows under ');
      sent.append(linkTo('Yours', '#mine'), '.');
      form.replaceWith(sent);
    });
    box.replaceWith(form);
    text.focus();
  }));
  return box;
}

function openingForm(kinds, onCancel) {
  const form = el('form');
  const kind = ui.field(form, 'What you offer', el('select'));
  for (const value of kinds) {
    const option = el('option', '', OPENING_LABELS[value] || value);
    option.value = value;
    kind.append(option);
  }
  const title = ui.field(form, 'Title', el('input', 'title'));
  title.maxLength = 100;
  title.required = true;
  title.placeholder = 'Summer engineering intern, remote';
  const body = ui.field(form, 'Details', el('textarea'));
  body.maxLength = 1500;
  body.required = true;
  const issue = ui.issueLine();
  const actions = el('div', 'actions');
  actions.append(ui.submitButton('Post an opening'));
  if (onCancel) actions.append(ui.button('Cancel', onCancel));
  form.append(el('p', 'note', 'Every SQS member can read this. Members who are interested write you a note saying how to reach them.'), issue, actions);
  const requestId = crypto.randomUUID();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (await act(form, issue, { action: 'open', kind: kind.value, title: title.value, body: body.value, requestId })) { notice('Posted.'); route(); }
  });
  return form;
}

function openingComposer(kinds) {
  const box = el('div', 'actions');
  box.append(ui.button('+ Post an opening', () => {
    const form = openingForm(kinds, () => form.replaceWith(openingComposer(kinds)));
    box.replaceWith(form);
    form.querySelector('input')?.focus();
  }));
  return box;
}

function openingCard(opening) {
  const side = [el('p', 'by', OPENING_LABELS[opening.kind] || opening.kind), el('div', 'facts', 'Posted ' + when.format(opening.created) + (opening.closed ? ' · closed' : '') + (opening.hidden ? ' · hidden by a moderator' : ''))];
  const main = [el('h2', '', opening.title), el('p', 'ask-body', opening.body)];
  if (opening.interest.length) {
    const notes = el('ul', 'projects');
    for (const row of opening.interest) {
      const li = el('li');
      li.append(personLink(row), el('p', '', row.note));
      notes.append(li);
    }
    main.push(el('h3', 'section-title', opening.interest.length === 1 ? '1 member is interested' : opening.interest.length + ' members are interested'), notes);
  } else main.push(el('p', 'quiet', 'Nobody has said they are interested yet.'));
  const actions = el('div', 'actions');
  const issue = ui.issueLine();
  const box = el('div');
  if (!opening.closed) actions.append(ui.button('Close', async () => { if (await act(box, issue, { action: 'close', id: opening.id })) route(); }));
  actions.append(ui.button('Delete', async () => { if (await act(box, issue, { action: 'delete', id: opening.id })) route(); }));
  box.append(issue, actions);
  main.push(box);
  return entry(side, main);
}

function reachoutCard(reachout) {
  const side = [el('p', 'by'), el('div', 'facts', 'Sent ' + when.format(reachout.created))];
  side[0].append('To ', personLink(reachout));
  const main = [el('p', 'badge-status', STATUS_LABELS[reachout.status] || reachout.status), el('p', 'ask-body', reachout.body)];
  if (reachout.status === 'accepted' && !reachout.retracted && reachout.reply) main.push(el('p', 'said', 'Their answer: ' + reachout.reply));
  else if (reachout.status === 'accepted' && reachout.retracted) main.push(el('p', 'quiet', 'The member retracted their reply.'));
  if (reachout.status === 'open') {
    const box = el('div', 'actions');
    const issue = ui.issueLine();
    box.append(ui.button('Withdraw', async () => { if (await act(box, issue, { action: 'withdraw', id: reachout.id })) route(); }));
    main.push(issue, box);
  }
  return entry(side, main);
}

async function mine(current) {
  const { reachouts, openings, openingKinds } = await guestJSON('/api/guest/view', { tab: 'mine' });
  if (shown !== current) return null;
  const parts = [el('h2', 'board-title', 'Your posts on the board')];
  parts.push(openingComposer(openingKinds || Object.keys(OPENING_LABELS)));
  parts.push(openings.length ? list(openings.map(openingCard)) : empty('No posts on the board yet.'));
  parts.push(el('h2', 'board-title', 'Your requests to reach members'));
  parts.push(reachouts.length ? list(reachouts.map(reachoutCard)) : empty('None yet. Members who take requests have “Ask to reach” on their page.'));
  const box = el('div', 'body');
  box.append(...parts);
  return [box];
}

// ---------- routing ----------

const TABS = { '': people, launches, asks, mine };

async function route() {
  loading?.abort();
  loading = new AbortController();
  const current = shown = {};
  const hash = location.hash.slice(1);
  byId('view').hidden = true;
  byId('loading').hidden = false;
  byId('loading-text').textContent = 'Loading';
  document.title = 'SQS for guests';
  const tab = Object.hasOwn(TABS, hash) ? hash : null;
  for (const control of byId('tabs').querySelectorAll('button')) control.setAttribute('aria-pressed', String(control.dataset.tab === tab));
  try {
    let parts;
    let match;
    if (tab !== null) parts = await TABS[tab](current);
    else if ((match = /^person-([A-Za-z0-9_-]{1,128})$/.exec(hash))) parts = await person(current, match[1]);
    else if ((match = /^launch-(\d{1,16})$/.exec(hash))) parts = await launch(current, match[1]);
    else throw new Error('This view is unavailable.');
    if (!parts || shown !== current) return;
    byId('view').replaceChildren(...parts);
    byId('view').hidden = false;
    byId('loading').hidden = true;
    window.scrollTo(0, 0);
  } catch (error) {
    if (shown !== current) return;
    if (error instanceof SignedOut) { signedOut(); return; }
    ui.showRetry(byId('loading-text'), error.message, route);
  }
}

for (const control of byId('tabs').querySelectorAll('button')) {
  control.addEventListener('click', () => {
    const hash = control.dataset.tab ? '#' + control.dataset.tab : '';
    if (location.hash.slice(1) === control.dataset.tab) route();
    else if (hash) location.hash = hash;
    else { history.pushState(null, '', location.pathname); route(); }
  });
}

byId('logout').addEventListener('click', async () => {
  const control = byId('logout');
  if (control.disabled || control.hidden) return;
  control.disabled = true;
  try {
    await post('/api/guest/logout');
    signedOut();
  } catch (error) {
    if (error instanceof SignedOut) signedOut();
    else if (!control.hidden) notice(error.message);
  } finally {
    control.disabled = false;
  }
});

async function start() {
  const line = byId('loading-text');
  line.textContent = 'Loading';
  byId('signed-out').hidden = true;
  byId('loading').hidden = false;
  try {
    // An already-used link can still arrive in a tab with a live session.
    let enterError;
    if (signInToken !== null) {
      try {
        await post('/api/guest/enter', { token: signInToken });
        signInToken = null;
      } catch (error) { enterError = error; }
    }
    let me;
    try {
      me = (await guestJSON('/api/guest/me')).guest;
    } catch (error) {
      if (!(error instanceof SignedOut)) throw error;
      if (enterError && !(enterError instanceof SignedOut)) throw enterError;
      signInToken = null;
      signedOut();
      if (enterError) notice(enterError.message);
      return;
    }
    if (!me || typeof me.name !== 'string' || !Array.isArray(me.cosigners)) {
      throw new Error('Could not load the guest account. Try again.');
    }
    signInToken = null;
    try {
      ui = await import('/catalog-client.js');
    } catch {
      throw new Error('Could not load the page. Reload and try again.');
    }
    const who = byId('who');
    who.textContent = 'Signed in as ' + [me.name, GUEST_KIND_LABELS[me.kind] || me.kind, me.firm].filter(Boolean).join(' · ')
      + (me.cosigners.length ? '. Let in by ' + me.cosigners.join(', ') + '.' : '.');
    who.hidden = false;
    byId('tabs').hidden = false;
    byId('logout').hidden = false;
    window.addEventListener('hashchange', route);
    await route();
  } catch (error) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Retry';
    retry.addEventListener('click', start, { once: true });
    line.replaceChildren(error.message + ' ', retry);
  }
}

start();
