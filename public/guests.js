import { button, confirming, element, externalLink, field, issueLine, requestJSON, sending, setBusy, showMessage, submitButton, wireChrome } from './catalog-client.js';

// One page, a few hashes:
//   nothing / #     guests who are in
//   #waiting        guests waiting for a second cosign or a moderator's approval
//   #new            nominate a guest
//   #12             guest 12, on whichever list they are on
const byId = (id) => document.getElementById(id);
const VIEWS = ['board-view', 'editor-view'];
const KIND_LABELS = new Map([['investor', 'Investor'], ['angel', 'Angel'], ['hiring', 'Hiring'], ['mentor', 'Mentor']]);
const SHARE_LABELS = new Map([['page', 'My page and projects'], ['launches', 'My launches'], ['asks', 'My asks and offers'], ['playbooks', 'My playbooks'], ['reach', 'Guests can ask to reach me (from my page)']]);
const OPENING_LABELS = new Map([['role', 'Role'], ['investing', 'Investing'], ['mentoring', 'Mentoring'], ['other', 'Other']]);
const guestLine = (guest) => guest.name + (guest.firm ? ', ' + guest.firm : '') + ' (' + (KIND_LABELS.get(guest.kind) || guest.kind).toLowerCase() + ')';
const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

let shown = null;       // replaced on every route so late answers are dropped
let loading = null;
let data = null;
let flash = '';

const notice = (message) => showMessage(byId('notice'), message);
const names = (list) => (list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1]);

function show(view) {
  for (const id of VIEWS) byId(id).hidden = id !== view;
  byId('board-controls').hidden = view !== 'board-view';
  byId('sharing-view').hidden = view !== 'board-view' || !data || !data.sharing;
  byId('loading').hidden = true;
  byId('post-cta').hidden = !(data && data.canNominate);
}

function goTo(hash) {
  if (location.hash === hash || (!hash && !location.hash)) { route(); return; }
  if (hash) location.hash = hash;
  else { history.pushState(null, '', location.pathname); route(); }
}

// ---------- what the reader shows guests ----------

function sharingForm(sharing) {
  const form = element('form', 'sharing');
  form.append(element('h2', '', 'What guests see of you'));
  const checks = element('div', 'checks');
  const boxes = new Map();
  for (const [kind, label] of SHARE_LABELS) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = sharing.shares.includes(kind);
    const line = element('label');
    line.append(box, label);
    checks.append(line);
    boxes.set(kind, box);
  }
  const ageBox = document.createElement('input');
  ageBox.type = 'checkbox';
  ageBox.checked = sharing.age;
  const ageLine = element('label');
  ageLine.append(ageBox, 'My age, with my page');
  const ageChecks = element('div', 'checks');
  ageChecks.append(ageLine);
  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton('Save'));
  form.append(checks, ageChecks,
    element('p', 'note', 'Your age is shown only if your entry gives it, you have not removed it from your entry, and you tick this. Guests never see your Discord name, picture or contact details.'),
    issue, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const shares = [...boxes].filter(([, box]) => box.checked).map(([kind]) => kind);
    const result = await sending(form, issue, () => requestJSON('/api/me/guest-sharing', { method: 'POST', body: { shares, age: ageBox.checked } }));
    if (!result) return;
    data.sharing = result.sharing;
    byId('sharing').replaceChildren(sharingForm(result.sharing));
    notice(result.sharing.shares.length ? 'Saved. Guests see what you ticked.' : 'Saved. Guests see nothing of yours.');
  });
  return form;
}

// ---------- one guest ----------

function guestCard(guest) {
  const item = element('li', 'entry row');
  item.id = 'guest-' + guest.id;
  const side = element('div', 'side');
  const by = element('p', 'by');
  by.append(element('span', 'who', guest.cosigners.length ? 'Cosigned by ' + names(guest.cosigners) : 'Cosigned by ' + guest.cosignCount + (guest.cosignCount === 1 ? ' member' : ' members')));
  side.append(by);
  const facts = element('div', 'facts');
  facts.append(element('span', '', 'Nominated ' + when.format(guest.created)));
  if (guest.approved) facts.append(element('span', '', 'Approved by a moderator'));
  if (guest.lastSeen) facts.append(element('span', '', 'Last here ' + when.format(guest.lastSeen)));
  side.append(facts);

  const main = element('div', 'main');
  const badges = element('div', 'badges');
  badges.append(element('span', 'badge-kind', KIND_LABELS.get(guest.kind) || guest.kind));
  badges.append(element('span', 'badge-status' + (guest.active ? ' status-in' : ''), guest.active ? 'In' : 'Waiting'));
  if (guest.nominated) badges.append(element('span', 'you', 'You nominated'));
  else if (guest.cosigned) badges.append(element('span', 'you', 'You cosign'));
  main.append(badges, element('h2', '', guest.name));
  if (guest.firm || guest.site) {
    const about = element('p', 'about');
    if (guest.firm) about.append(guest.firm);
    if (guest.firm && guest.site) about.append(' · ');
    if (guest.site) about.append(externalLink(guest.site.replace(/^https:\/\//, ''), guest.site));
    main.append(about);
  }
  main.append(element('p', 'looking', guest.looking));
  if (!guest.active) main.append(element('p', 'note quiet', 'Waiting for a second cosign, or approval from a moderator or Academy staff.'));

  const issue = issueLine();
  const actions = element('div', 'actions');
  const act = async (action, form = main) => {
    const result = await sending(form, issue, () => requestJSON('/api/me/guests', { method: 'POST', body: { action, id: guest.id } }));
    if (!result) return null;
    return result;
  };
  const reload = (message) => { flash = message; route(); };
  if (data.canNominate && !guest.cosigned) {
    actions.append(button('Cosign', async () => {
      const result = await act('cosign');
      if (result) reload(result.guest && result.guest.active && !guest.active ? 'Cosigned. ' + guest.name + ' is in now.' : 'Cosigned.');
    }));
  }
  if (guest.cosigned) {
    const takeBack = button('Take back my cosign', () => confirming(actions,
      guest.cosignCount === 1 ? 'You are their only cosign: taking it back removes ' + guest.name + ' and ends their sign-in.' : 'Take back your cosign for ' + guest.name + '?',
      'Take it back', async () => { const result = await act('uncosign'); if (result) reload(result.removed ? guest.name + ' is removed.' : 'Your cosign is taken back.'); },
      () => route(), () => true));
    actions.append(takeBack);
  }
  if (guest.active && (guest.cosigned || data.moderator)) {
    actions.append(button('Make a sign-in link', async () => {
      const result = await act('link');
      if (!result) return;
      setBusy(main, false);
      const box = element('div', 'link-box');
      const input = document.createElement('input');
      input.readOnly = true;
      input.value = result.link;
      input.setAttribute('aria-label', 'Sign-in link for ' + guest.name);
      box.append(input, button('Copy', async () => {
        try { await navigator.clipboard.writeText(result.link); notice('Copied. Send it to ' + guest.name + ' yourself.'); } catch { input.select(); }
      }));
      main.querySelector('.link-box')?.remove();
      main.querySelector('.link-note')?.remove();
      main.append(box, element('p', 'note quiet link-note', 'Send it to them yourself. It is shown once. Making a new link ends the old one and signs them out everywhere.'));
      input.select();
    }));
  }
  if (data.moderator) {
    actions.append(button(guest.approved ? 'Take back approval' : 'Approve', async () => {
      const result = await act(guest.approved ? 'unapprove' : 'approve');
      if (result) reload(guest.approved ? 'Approval taken back.' : 'Approved.');
    }));
    actions.append(button('Remove', () => confirming(actions, 'Remove ' + guest.name + '? Their cosigns go and they are signed out.', 'Remove',
      async () => { const result = await act('remove'); if (result) reload(guest.name + ' is removed.'); }, () => route(), () => true)));
  }
  main.append(issue);
  if (actions.childNodes.length) main.append(actions);
  item.append(side, main);
  return item;
}

// ---------- the board and requests ----------

// A short form in place of the actions: one text box and a button.
function noteForm(place, label, value, send, restore) {
  const form = element('form', 'answer');
  const box = field(form, label, element('textarea'));
  box.maxLength = 300;
  box.required = true;
  box.value = value || '';
  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton('Send'), button('Cancel', restore));
  form.append(issue, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await sending(form, issue, () => send(box.value));
    if (result) { flash = result; route(); }
  });
  place.replaceWith(form);
  box.focus();
}

function openingCard(opening) {
  const item = element('li', 'entry row');
  const side = element('div', 'side');
  const by = element('p', 'by');
  by.append(element('span', 'who', guestLine(opening.guest)));
  const facts = element('div', 'facts');
  facts.append(element('span', '', 'Posted ' + when.format(opening.created)),
    element('span', '', opening.interested === 1 ? '1 member interested' : opening.interested + ' members interested'));
  side.append(by, facts);
  const main = element('div', 'main');
  const badges = element('div', 'badges');
  badges.append(element('span', 'badge-kind', OPENING_LABELS.get(opening.kind) || opening.kind));
  main.append(badges, element('h2', '', opening.title), element('p', 'looking', opening.body));
  const actions = element('div', 'actions');
  const send = (note) => requestJSON('/api/me/guests', { method: 'POST', body: { action: 'interest', id: opening.id, on: true, note } })
    .then(() => 'Sent. Only ' + opening.guest.name + ' sees your note.');
  if (opening.note) {
    main.append(element('p', 'said', 'Your note to them: ' + opening.note));
    actions.append(button('Change my note', () => noteForm(actions, 'Your note', opening.note, send, () => route())),
      button('Take it back', async () => {
        try {
          await requestJSON('/api/me/guests', { method: 'POST', body: { action: 'interest', id: opening.id, on: false } });
        } catch (error) { notice(error.message); return; }
        flash = 'Taken back.'; route();
      }));
  } else if (data.canNominate) {
    actions.append(button('I’m interested', () => noteForm(actions, 'Why, and how they can reach you (only they see this)', '', send, () => route())));
  }
  if (actions.childNodes.length) main.append(actions);
  item.append(side, main);
  return item;
}

function reachoutCard(reachout) {
  const item = element('li', 'entry row');
  const side = element('div', 'side');
  const by = element('p', 'by');
  by.append(element('span', 'who', guestLine(reachout.guest)));
  const facts = element('div', 'facts');
  facts.append(element('span', '', 'Sent ' + when.format(reachout.created)));
  side.append(by, facts);
  const main = element('div', 'main');
  const badges = element('div', 'badges');
  badges.append(element('span', 'badge-status' + (reachout.status === 'open' ? ' status-in' : ''),
    { open: 'Waiting for you', accepted: 'Accepted', declined: 'Declined' }[reachout.status]));
  main.append(badges, element('p', 'looking', reachout.body));
  if (reachout.status === 'accepted') main.append(element('p', 'said', 'They see: ' + reachout.reply));
  if (reachout.status === 'open') {
    const actions = element('div', 'actions');
    const answer = (accept, reply = '') => requestJSON('/api/me/guests', { method: 'POST', body: { action: 'answer', id: reachout.id, accept, reply } });
    actions.append(button('Accept', () => noteForm(actions, 'How they can reach you (only they see this)', '',
      (reply) => answer(true, reply).then(() => 'Accepted. ' + reachout.guest.name + ' sees your reply.'), () => route())),
    button('Decline', () => confirming(actions, 'Decline? They see only that you declined.', 'Decline',
      async () => { await answer(false); flash = 'Declined.'; route(); }, () => route(), () => true)));
    main.append(actions);
  }
  item.append(side, main);
  return item;
}

// ---------- the lists ----------

async function showBoard(current, signal, state, target = null) {
  data = await requestJSON('/api/guests', { signal });
  if (shown !== current) return;
  // A guest asked for by number is shown on whichever list they are on.
  const wanted = target === null ? null : data.guests.find((guest) => guest.id === target);
  if (target !== null && !wanted) throw new Error('This guest is no longer here.');
  if (wanted) state = wanted.active ? 'in' : 'waiting';
  for (const tab of ['in', 'waiting', 'board', 'requests']) byId('tab-' + tab).setAttribute('aria-pressed', String(state === tab));
  const waiting = data.guests.filter((guest) => !guest.active).length;
  byId('tab-waiting').textContent = waiting ? 'Waiting (' + waiting + ')' : 'Waiting';
  const asking = data.reachouts.filter((reachout) => reachout.status === 'open').length;
  byId('tab-requests').textContent = asking ? 'Requests (' + asking + ')' : 'Requests';
  byId('tab-board').textContent = data.board.length ? 'Board (' + data.board.length + ')' : 'Board';
  if (data.sharing) byId('sharing').replaceChildren(sharingForm(data.sharing));
  let cards;
  let none;
  if (state === 'board') { cards = data.board.map(openingCard); none = 'Guests have not posted anything yet.'; }
  else if (state === 'requests') {
    cards = data.reachouts.map(reachoutCard);
    none = data.sharing && data.sharing.shares.includes('reach') ? 'No guest has asked to reach you yet.' : 'Guests cannot ask to reach you. Tick “Guests can ask to reach me” below to let them.';
  } else {
    cards = data.guests.filter((guest) => guest.active === (state === 'in')).map(guestCard);
    none = state === 'in' ? 'No guests are in yet.' : 'Nobody is waiting.';
  }
  byId('list').replaceChildren(...cards);
  byId('empty').hidden = cards.length > 0;
  byId('empty-text').textContent = none;
  show('board-view');
  if (wanted) {
    const card = byId('guest-' + wanted.id);
    card.classList.add('is-target');
    card.scrollIntoView({ block: 'start' });
  }
}

async function showComposer(current, signal) {
  data = await requestJSON('/api/guests', { signal });
  if (shown !== current) return;
  if (!data.canNominate) throw new Error('You need a catalog entry of your own to nominate a guest.');
  const form = element('form');
  const name = field(form, 'Their name', element('input', 'title'));
  name.maxLength = 80;
  name.required = true;
  const firm = field(form, 'Firm or company (optional)', element('input'));
  firm.maxLength = 80;
  const kind = field(form, 'What kind of guest', element('select'));
  for (const [value, label] of KIND_LABELS) {
    const option = element('option', '', label);
    option.value = value;
    kind.append(option);
  }
  const looking = field(form, 'What they look for here', element('textarea'));
  looking.maxLength = 400;
  looking.required = true;
  looking.placeholder = 'Pre-seed AI tools; hiring two summer interns who ship; happy to review decks.';
  const site = field(form, 'Their website (optional)', element('input'));
  site.type = 'url';
  site.maxLength = 200;
  site.placeholder = 'https://';
  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton('Nominate'), button('Cancel', () => goTo('')));
  form.append(element('p', 'note', 'You can cosign up to ' + data.maxCosigns + ' guests at a time. Only nominate people you know.'), issue, actions);
  const requestId = crypto.randomUUID();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await sending(form, issue, () => requestJSON('/api/me/guests', { method: 'POST', body: {
      action: 'nominate', requestId, name: name.value, firm: firm.value, kind: kind.value, looking: looking.value, site: site.value.trim() === 'https://' ? '' : site.value,
    } }));
    if (!result) return;
    flash = 'Nominated. ' + result.guest.name + ' gets in once a second member cosigns or a moderator approves.';
    goTo('#' + result.guest.id);
  });
  byId('heading').textContent = 'Nominate a guest';
  byId('editor').replaceChildren(form);
  show('editor-view');
  name.focus();
}

// ---------- routing and controls ----------

byId('tab-in').addEventListener('click', () => goTo(''));
byId('tab-waiting').addEventListener('click', () => goTo('#waiting'));
byId('tab-board').addEventListener('click', () => goTo('#board'));
byId('tab-requests').addEventListener('click', () => goTo('#requests'));

async function route() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  const hash = location.hash.slice(1);
  for (const id of VIEWS) byId(id).hidden = true;
  byId('board-controls').hidden = true;
  byId('sharing-view').hidden = true;
  byId('loading').hidden = false;
  byId('loading-text').textContent = 'Loading';
  byId('heading').textContent = 'Guests';
  notice(flash);
  flash = '';
  try {
    if (!hash) await showBoard(current, signal, 'in');
    else if (hash === 'waiting') await showBoard(current, signal, 'waiting');
    else if (hash === 'board' || hash === 'requests') await showBoard(current, signal, hash);
    else if (hash === 'new') await showComposer(current, signal);
    else if (/^\d{1,16}$/.test(hash)) await showBoard(current, signal, 'in', Number(hash));
    else throw new Error('This view is unavailable.');
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    byId('loading-text').textContent = error.message;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
