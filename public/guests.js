import { afterSave, button, element, externalLink, field, issueLine, reportControl, requestJSON, sending, showMessage, showRetry, submitButton, wireChrome } from './catalog-client.js';

const byId = (id) => document.getElementById(id);
const notice = (message) => showMessage(byId('notice'), message);
const post = (body) => requestJSON('/api/me/guests', {
  method: 'POST', body,
  validate: result => {
    if (body.action === 'link') return /^\/guest#t=[A-Za-z0-9_-]{43}$/.test(result.url);
    if (body.action === 'interest') return result.interested === body.interested;
    if (body.action === 'answer' || body.action === 'retract-reply') return result.reachout?.id === body.id;
    return result.removed === true || Boolean(result.guest);
  },
});
const GUEST_KIND_LABELS = { investor: 'Investor', angel: 'Angel', hiring: 'Hiring', mentor: 'Mentor' };
const OPENING_KIND_LABELS = { role: 'Role', investing: 'Investing', mentoring: 'Mentoring', other: 'Other' };
const REQUEST_STATUS_LABELS = { accepted: 'Accepted', declined: 'Declined', blocked: 'Blocked' };
const SHARE_LABELS = { page: 'Page & projects', launches: 'Launches', asks: 'Asks', reach: 'Reach-outs' };
const byline = (guest) => [guest.name, GUEST_KIND_LABELS[guest.kind] || guest.kind, guest.firm].filter(Boolean).join(' · ');

let view;
let loading;

// A refresh replaces the whole board. Finish this decision before accepting
// another one, including a competing reply or block on the same card.
async function saveAndReload(control, issue, work) {
  const card = control.closest('article') || control;
  const board = byId('content');
  const done = await sending(board, issue, work, () => control.isConnected);
  if (!done) return;
  card.replaceChildren(issue);
  await afterSave(board, issue, load);
}

function action(label, payload, confirmMessage) {
  const control = button(label, async () => {
    if (confirmMessage && !window.confirm(confirmMessage)) return;
    const card = control.closest('article');
    if (!card) return;
    const issue = card.querySelector('.action-issue') || issueLine();
    issue.classList.add('action-issue');
    card.append(issue);
    await saveAndReload(control, issue, () => post(payload));
  });
  return control;
}

function formFor(label, build, save, onCancel) {
  const form = element('form', 'answer');
  const values = build(form);
  const issue = issueLine();
  const controls = [issue, submitButton(label)];
  if (onCancel) controls.push(button('Cancel', onCancel));
  form.append(...controls);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    await saveAndReload(form, issue, () => save(values));
  });
  return form;
}

function toggleForm(triggerLabel, submitLabel, build, save, startOpen = false) {
  const host = element('div');
  const showTrigger = () => {
    host.replaceChildren(button(triggerLabel, showForm));
  };
  const showForm = () => {
    const form = formFor(submitLabel, build, save, showTrigger);
    host.replaceChildren(form);
    form.querySelector('input, textarea')?.focus();
  };
  if (startOpen) showForm();
  else showTrigger();
  return host;
}

function input(form, label, limit, value = '', multiline = false) {
  const box = field(form, label, element(multiline ? 'textarea' : 'input'));
  box.maxLength = limit;
  box.value = value;
  return box;
}

function requestCard(req) {
  const card = element('article', 'entry');
  card.append(element('h3', '', byline(req.guest)));
  if (req.status !== 'open') card.append(element('span', 'badge-status', REQUEST_STATUS_LABELS[req.status] || req.status));
  card.append(element('p', 'looking', req.body));
  if (req.status === 'open') {
    const replyHost = element('div');
    const row = element('div');
    row.append(
      button('Reply', () => {
        const form = formFor('Accept & send reply', (form) => {
          const box = input(form, 'Private reply (how to reach you)', 300, '', true);
          box.required = true;
          return box;
        }, (box) => post({ action: 'answer', id: req.id, accept: true, reply: box.value }), () => replyHost.replaceChildren());
        replyHost.replaceChildren(form);
        form.querySelector('textarea')?.focus();
      }),
      action('Decline', { action: 'answer', id: req.id, accept: false }),
      action('Decline & block', { action: 'answer', id: req.id, accept: false, block: true }),
      reportControl('guest-reachout', req.id),
    );
    card.append(row, replyHost);
    return card;
  }
  if (req.status === 'accepted' && req.reply && !req.retracted) {
    card.append(element('p', 'said', req.reply), action('Retract reply', { action: 'retract-reply', id: req.id }));
  } else if (req.status === 'accepted' && req.retracted) {
    card.append(element('p', 'quiet', 'Reply retracted.'));
  }
  card.append(reportControl('guest-reachout', req.id));
  return card;
}

function openingCard(posting) {
  const card = element('article', 'entry');
  const { id, guest, title, kind, body, closed } = posting;
  const note = posting.myNote ?? posting.note ?? '';
  const count = posting.interestCount ?? posting.interested;
  const parts = [];
  if (kind) parts.push(element('span', 'badge-kind', OPENING_KIND_LABELS[kind] || kind));
  parts.push(element('h3', '', title));
  if (guest) parts.push(element('p', 'by', byline(guest)));
  if (body) parts.push(element('p', 'looking', body));
  const fact = count != null ? count + ' interested' + (closed ? ' · Closed' : '') : (closed ? 'Closed' : 'Unavailable');
  parts.push(element('p', 'facts', fact));
  card.append(...parts);
  if (note) card.append(element('p', 'said', note));
  const row = element('div');
  const formHost = element('div');
  if (!closed && guest && view.canNominate) {
    row.append(button(note ? 'Edit note' : 'I’m interested', () => {
      const form = formFor(note ? 'Update note' : 'Send note', (form) => {
        const box = input(form, 'Your note to this guest (how to reach you)', 300, note, true);
        box.required = true;
        return box;
      }, (box) => post({ action: 'interest', id, interested: true, note: box.value }), () => formHost.replaceChildren());
      formHost.replaceChildren(form);
      form.querySelector('textarea')?.focus();
    }));
  }
  if (note) row.append(action('Withdraw note', { action: 'interest', id, interested: false }));
  if (!closed && guest) row.append(reportControl('guest-opening', id));
  if (row.childNodes.length) card.append(row, formHost);
  return card;
}

function guestCard(guest) {
  const card = element('article', 'entry');
  const { id, active, suspended, approved, cosigned } = guest;
  card.id = String(id);
  card.append(element('h3', '', byline(guest)), element('span', 'badge-status', suspended ? 'Suspended' : active ? 'Active' : 'Waiting'));
  if (guest.needsLink) card.append(element('span', 'badge-status', 'Needs sign-in link'));
  if (guest.looking) card.append(element('p', 'looking', guest.looking));
  if (guest.site) {
    const siteLine = element('p', 'facts');
    siteLine.append(externalLink(guest.site.replace(/^https?:\/\//, ''), guest.site));
    card.append(siteLine);
  }
  const cosignText = guest.cosignCount + (guest.cosignCount === 1 ? ' cosign' : ' cosigns')
    + (guest.cosigners.length ? ' · ' + guest.cosigners.join(', ') : '');
  card.append(element('p', 'facts', cosignText));
  if (view.canNominate) {
    const confirmRemove = cosigned && guest.cosignCount <= 1
      ? 'You are the only cosigner. Removing your cosign will revoke and remove ' + guest.name + '?'
      : null;
    card.append(action(cosigned ? 'Remove cosign' : 'Cosign', { action: cosigned ? 'uncosign' : 'cosign', id }, confirmRemove));
  }
  if (active && !suspended && ((guest.nominated && cosigned) || view.moderator)) {
    const box = element('div', 'link-box');
    const make = button('Make single-use link', async () => {
      box.replaceChildren();
      const issue = issueLine();
      box.append(issue);
      const res = await sending(byId('content'), issue, () => post({ action: 'link', id }), () => card.isConnected);
      if (!res) return;
      const url = location.origin + res.url;
      const address = element('input');
      address.value = url;
      address.readOnly = true;
      address.setAttribute('aria-label', 'Single-use sign-in link');
      box.replaceChildren(address, button('Copy link', async () => {
        try { await navigator.clipboard.writeText(url); notice('Link copied.'); }
        catch { address.focus(); address.select?.(); notice('Select and copy the link.'); }
      }));
    });
    const days = view.linkDays || 7;
    card.append(make, element('p', 'note', `Single-use link, expires in ${days} days. Making a new link signs out any older session for this guest.`), box);
  }
  if (view.moderator) {
    card.append(
      action(approved ? 'Unapprove' : 'Approve', { action: approved ? 'unapprove' : 'approve', id }),
      action(suspended ? 'Unsuspend' : 'Suspend', { action: 'suspend', id, suspended: !suspended }),
      action('Remove', { action: 'remove', id }, 'Remove ' + guest.name + ' and revoke their access?'),
    );
  }
  return card;
}

function nomination(startOpen = false) {
  const requestId = crypto.randomUUID();
  const kinds = view.kinds || Object.keys(GUEST_KIND_LABELS);
  const host = toggleForm('+ Nominate a guest', 'Nominate a guest', (form) => {
    const name = input(form, 'Name', 80);
    name.required = true;
    const firm = input(form, 'Firm or organization (optional)', 80);
    const kind = field(form, 'Kind', element('select'));
    for (const value of kinds) {
      const opt = element('option', '', GUEST_KIND_LABELS[value] || value);
      opt.value = value;
      kind.append(opt);
    }
    const looking = input(form, 'What they are looking for / why invite them', 400, '', true);
    looking.required = true;
    const site = input(form, 'Website (optional, https://...)', 200);
    return { name, firm, kind, looking, site };
  }, (fields) => post({
    action: 'nominate',
    requestId,
    name: fields.name.value,
    firm: fields.firm.value,
    kind: fields.kind.value,
    looking: fields.looking.value,
    site: fields.site.value,
  }), startOpen);
  host.id = 'new';
  return host;
}

function sharingSummary(sharing) {
  const labels = (sharing.shares || []).map((key) => SHARE_LABELS[key] || key);
  if (labels.length && sharing.age) labels.push('Age');
  return labels.length ? labels.join(', ') : 'Nothing';
}

function sharingControl(sharing) {
  const host = element('div');
  const showSummary = () => {
    const line = element('p', 'facts');
    line.append('Showing guests: ' + sharingSummary(sharing) + ' · ', button('Edit', showEditor));
    host.replaceChildren(line);
  };
  const showEditor = () => {
    const form = formFor('Save sharing', (form) => {
      form.append(element('p', 'note', 'Outside guests are not in the SQS Discord. Anything you write in a shared README, project link, launch, reach-out reply, or board note can identify you to them. Cosigning a guest also shows your name to that guest.'));
      const boxes = {};
      for (const [key, label] of Object.entries({ page: 'My page & projects', launches: 'My launches', asks: 'My asks', reach: 'Guests can ask to reach me', age: 'Include my age if on my entry — off by default' })) {
        const row = element('label');
        const box = element('input');
        box.type = 'checkbox';
        box.checked = key === 'age' ? sharing.age : sharing.shares.includes(key);
        row.append(box, label);
        form.append(row);
        boxes[key] = box;
      }
      boxes.reach.addEventListener('change', () => { if (boxes.reach.checked) boxes.page.checked = true; });
      boxes.page.addEventListener('change', () => { if (!boxes.page.checked) boxes.reach.checked = false; });
      return boxes;
    }, (boxes) => requestJSON('/api/me/guest-sharing', { method: 'POST', validate: result => Array.isArray(result.sharing?.shares), body: {
      shares: Object.keys(boxes).filter((key) => key !== 'age' && boxes[key].checked), age: boxes.age.checked,
    } }), showSummary);
    host.replaceChildren(form);
  };
  showSummary();
  return host;
}

function section(id, title, children, empty) {
  const row = element('section', 'row body');
  row.id = id;
  const side = element('div', 'side');
  side.append(element('h2', 'board-title', title));
  const main = element('div', 'main');
  main.append(...(children.length ? children : [element('p', 'quiet', empty)]));
  row.append(side, main);
  return row;
}

function scrollToSection() {
  byId(location.hash.slice(1))?.scrollIntoView?.();
}

async function load() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  notice('');
  try {
    const data = await requestJSON('/api/guests', {
      signal, validate: result => ['reachouts', 'board', 'guests'].every(key => Array.isArray(result[key]))
        && result.guests.every(guest => Array.isArray(guest?.cosigners)),
    });
    if (signal.aborted) return true;
    view = data;
    const guestTab = byId('tab-guests');
    if (guestTab) guestTab.textContent = view.pendingGuestCount ? `Guests (${view.pendingGuestCount})` : 'Guests';
    const sections = [];
    if (view.reachouts.length) sections.push(section('requests', 'Requests for you', view.reachouts.map(requestCard)));
    const openIds = new Set(view.board.map((item) => item.id));
    // Include notes on closed, hidden, or out-of-board openings so members can always withdraw them.
    const offBoardNotes = (view.interest || []).filter((item) => !openIds.has(item.id));
    const boardCards = [...view.board.map(openingCard), ...offBoardNotes.map(openingCard)];
    sections.push(section('board', 'Guest board', boardCards, 'No guest openings.'));
    const activeGuests = view.guests.filter((g) => g.active && !g.suspended);
    const waitingGuests = view.guests.filter((g) => !g.active || g.suspended);
    const guestNodes = [...activeGuests.map(guestCard), ...waitingGuests.map(guestCard)];
    if (view.canNominate) guestNodes.push(nomination(location.hash === '#new'));
    sections.push(section('guests-list', 'Guests', guestNodes, 'No guests yet.'));
    if (view.sharing) sections.push(section('sharing', 'What guests see of you', [sharingControl(view.sharing)]));
    byId('content').replaceChildren(...sections);
    scrollToSection();
    return true;
  } catch (error) {
    if (signal.aborted) return true;
    if (!byId('content').childElementCount) showRetry(byId('notice'), error.message, load);
    return false;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', scrollToSection);
load();
