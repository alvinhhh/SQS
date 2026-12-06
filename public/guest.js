// The guests' page. A guest arrives with a sign-in link, /guest#<token>: the token is sent once to
// /api/guest/enter, which answers with a guest cookie, and is then wiped from the address bar.
// Everything after that reads /api/guest/*, which shows only what members chose to show guests.
//
// Hashes once signed in:
//   nothing / #           people
//   #launches, #asks, #playbooks
//   #person-<page key>, #launch-<id>, #playbook-<id>
const byId = (id) => document.getElementById(id);
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/;
const KIND_LABELS = { investor: 'Investor', angel: 'Angel', hiring: 'Hiring', mentor: 'Mentor' };
const ASK_LABELS = { ask: 'Ask', offer: 'Offer' };
const OPENING_LABELS = { role: 'Role', investing: 'Investing', mentoring: 'Mentoring', other: 'Other' };
const STATUS_LABELS = { open: 'Waiting for an answer', accepted: 'Accepted', declined: 'Declined' };
const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

let ui = null;          // catalog-client.js, loaded once the guest is signed in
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

async function guestJSON(path, query) {
  const headers = { 'X-Catalog-Page': '1' };
  if (query) headers['X-Catalog-Query'] = new URLSearchParams(query).toString();
  const response = await fetch(path, { headers, credentials: 'same-origin' });
  if (response.status === 401) throw new SignedOut();
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(response.status === 429 ? 'Wait a minute and try again.' : result.message || 'This could not be loaded. Try again.');
  return result;
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'X-Catalog-Page': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(response.status === 429 ? 'Wait a minute and try again.' : result.message || 'That did not work. Try again.');
  }
  return response.status === 204 ? null : response.json().catch(() => ({}));
}

// One of the guest's own actions (see guestAct in worker.js); a form shows why it was refused.
async function act(form, issue, body) {
  ui.setBusy(form, true);
  ui.showMessage(issue);
  try {
    return await post('/api/guest/act', body);
  } catch (error) {
    ui.showMessage(issue, error.message);
    ui.setBusy(form, false);
    return null;
  }
}

function signedOut() {
  for (const id of ['view', 'loading', 'tabs', 'who', 'logout']) byId(id).hidden = true;
  byId('signed-out').hidden = false;
}

// ---------- pieces ----------

const el = (tag, className, text) => ui.element(tag, className, text);

function personLink(item) {
  return item.authorKey ? Object.assign(el('a', '', item.author), { href: '#person-' + item.authorKey }) : el('span', '', item.author);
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

async function launches(current) {
  const { launches: found } = await guestJSON('/api/guest/view', { tab: 'launches' });
  if (shown !== current) return null;
  if (!found.length) return [empty('No launches are shown to guests yet.')];
  return [list(found.map((launch) => entry(byline(launch, [launch.day, launch.votes ? launch.votes + (launch.votes === 1 ? ' upvote' : ' upvotes') : '']),
    [titled(launch.title, '#launch-' + launch.id), ...(launch.tagline ? [el('p', 'summary', launch.tagline)] : [])])))];
}

async function asks(current) {
  const { asks: found } = await guestJSON('/api/guest/view', { tab: 'asks' });
  if (shown !== current) return null;
  if (!found.length) return [empty('No open asks or offers are shown to guests right now.')];
  return [list(found.map((ask) => {
    const badges = el('div', 'badges');
    badges.append(el('span', 'badge-kind' + (ask.kind === 'offer' ? ' is-offer' : ''), ASK_LABELS[ask.kind] || ask.kind));
    return entry(byline(ask, [ask.project ? 'For ' + ask.project : '']), [badges, el('h2', '', ask.title), el('p', 'ask-body', ask.body)]);
  }))];
}

async function playbooks(current) {
  const { playbooks: found } = await guestJSON('/api/guest/view', { tab: 'playbooks' });
  if (shown !== current) return null;
  if (!found.length) return [empty('No playbooks are shown to guests yet.')];
  return [list(found.map((book) => entry(byline(book, [book.day, book.subjects.join(' · ')]),
    [titled(book.title, '#playbook-' + book.id), ...(book.summary ? [el('p', 'summary', book.summary)] : [])])))];
}

async function person(current, key) {
  const { person: found } = await guestJSON('/api/guest/item', { kind: 'person', key });
  if (shown !== current) return null;
  const main = [back('', 'People'), el('h2', '', found.author)];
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
      if (project.links.length) {
        const links = el('div', 'tags');
        for (const address of project.links) links.append(ui.externalLink(address.replace(/^https?:\/\//, ''), address));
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
  document.title = found.author + ' · SQS for guests';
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
    for (const address of found.links) links.append(ui.externalLink(address.replace(/^https?:\/\//, ''), address));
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

async function playbook(current, id) {
  const { playbook: found } = await guestJSON('/api/guest/item', { kind: 'playbook', id });
  if (shown !== current) return null;
  const main = [back('#playbooks', 'Playbooks'), el('h2', '', found.title)];
  if (found.summary) main.push(el('p', 'summary', found.summary));
  const by = el('p', 'about');
  by.append('By ', personLink(found), ' · ' + found.day);
  main.push(by, readme(found.tree));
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
  box.append(ui.button('Ask to reach ' + found.author, () => {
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

function openingForm(kinds) {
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
  actions.append(ui.submitButton('Post to the board'));
  form.append(el('p', 'note', 'Every SQS member can read this. Members who are interested write you a note saying how to reach them; only you see it.'), issue, actions);
  const requestId = crypto.randomUUID();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (await act(form, issue, { action: 'open', kind: kind.value, title: title.value, body: body.value, requestId })) { notice('Posted.'); route(); }
  });
  return form;
}

function openingCard(opening) {
  const side = [el('p', 'by', OPENING_LABELS[opening.kind] || opening.kind), el('div', 'facts', 'Posted ' + when.format(opening.created) + (opening.closed ? ' · closed' : ''))];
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
  if (reachout.reply) main.push(el('p', 'said', 'Their answer: ' + reachout.reply));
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
  if (openings.filter((opening) => !opening.closed).length < 3) parts.push(openingForm(openingKinds));
  else parts.push(el('p', 'quiet', 'You have three open posts. Close one to post another.'));
  if (openings.length) parts.push(list(openings.map(openingCard)));
  parts.push(el('h2', 'board-title', 'Your requests to reach members'));
  parts.push(reachouts.length ? list(reachouts.map(reachoutCard)) : empty('None yet. Members who take requests have “Ask to reach” on their page.'));
  const box = el('div', 'body');
  box.append(...parts);
  return [box];
}

// ---------- routing ----------

const TABS = { '': people, launches, asks, playbooks, mine };

async function route() {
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
    else if ((match = /^person-([0-9a-f]{64})$/.exec(hash))) parts = await person(current, match[1]);
    else if ((match = /^launch-(\d{1,16})$/.exec(hash))) parts = await launch(current, match[1]);
    else if ((match = /^playbook-(\d{1,16})$/.exec(hash))) parts = await playbook(current, match[1]);
    else throw new Error('This view is unavailable.');
    if (!parts || shown !== current) return;
    byId('view').replaceChildren(...parts);
    byId('view').hidden = false;
    byId('loading').hidden = true;
    window.scrollTo(0, 0);
  } catch (error) {
    if (shown !== current) return;
    if (error instanceof SignedOut) { signedOut(); return; }
    byId('loading-text').textContent = error.message;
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
  byId('logout').disabled = true;
  try {
    await post('/api/guest/logout');
    signedOut();
  } catch (error) {
    notice(error.message);
    byId('logout').disabled = false;
  }
});

async function start() {
  // A sign-in link: trade it for a cookie, then take it out of the address bar and the history.
  const fragment = location.hash.slice(1);
  if (TOKEN.test(fragment)) {
    history.replaceState(null, '', location.pathname);
    try {
      await post('/api/guest/enter', { token: fragment });
    } catch (error) {
      signedOut();
      notice(error.message);
      return;
    }
  }
  let me;
  try {
    me = (await guestJSON('/api/guest/me')).guest;
  } catch (error) {
    if (error instanceof SignedOut) signedOut();
    else byId('loading-text').textContent = error.message;
    return;
  }
  ui = await import('/catalog-client.js');
  const who = byId('who');
  who.textContent = 'Signed in as ' + me.name + (me.firm ? ', ' + me.firm : '') + ' (' + (KIND_LABELS[me.kind] || me.kind).toLowerCase() + ')'
    + (me.cosigners.length ? '. Let in by ' + me.cosigners.join(', ') + '.' : '.');
  who.hidden = false;
  byId('tabs').hidden = false;
  byId('logout').hidden = false;
  window.addEventListener('hashchange', route);
  route();
}

start();
