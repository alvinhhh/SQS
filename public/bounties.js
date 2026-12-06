import { authorAvatar, button, commentThread, confirming, element, field, flair, hiddenNotice, issueLine, linkedText, pageLink, reportControl, requestJSON, sending, showMessage, submitButton, wireChrome } from './catalog-client.js';

// One page, a few hashes:
//   nothing / #     open and taken bounties
//   #finished       done and closed bounties
//   #new            post a bounty
//   #12             the open board, scrolled to bounty 12
const byId = (id) => document.getElementById(id);
const VIEWS = ['board-view', 'editor-view'];
const STATUS_LABELS = new Map([['open', 'Open'], ['taken', 'Taken'], ['done', 'Done'], ['closed', 'Closed']]);

let shown = null;       // replaced on every route so late answers are dropped
let loading = null;
let state = 'open';
let mineOnly = false;
let canWrite = false;
let flash = '';

const notice = (message) => showMessage(byId('notice'), message);
const offerCount = (count) => (count === 1 ? '1 offer' : (count || 0) + ' offers');

function heading(title, lede = '') {
  byId('heading').textContent = title;
  showMessage(byId('lede'), lede);
  document.title = title + ' · SQS Catalog';
}

function show(view) {
  for (const id of VIEWS) byId(id).hidden = id !== view;
  byId('board-controls').hidden = view !== 'board-view';
  byId('loading').hidden = true;
  byId('post-cta').hidden = !canWrite;
  byId('mine-toggle').hidden = !canWrite;
}

function goTo(hash) {
  if (location.hash === hash || (!hash && !location.hash)) { route(); return; }
  if (hash) location.hash = hash;
  else { history.pushState(null, '', location.pathname); route(); }
}

function person(who, className = 'by') {
  const by = element('p', className);
  const name = who.author || 'A member';
  by.append(authorAvatar(who), who.profileUrl ? pageLink(name, who.profileUrl, 'who') : element('span', 'who', name));
  const role = flair(who);
  if (role) by.append(role);
  if (who.authorDiscord) by.append(element('span', 'handle', '@' + who.authorDiscord));
  if (who.you) by.append(element('span', 'you', 'You'));
  return by;
}

// ---------- the form for a new bounty or a change ----------

function bountyForm(existing, onSubmit, onCancel) {
  const form = element('form');
  let requestId = crypto.randomUUID();
  const title = field(form, 'What needs doing', element('input', 'title'));
  title.required = true;
  title.maxLength = 140;
  title.placeholder = 'Review my landing page copy';
  title.value = existing ? existing.title : '';
  const reward = field(form, 'What you offer for it', element('input'));
  reward.required = true;
  reward.maxLength = 80;
  reward.placeholder = '$40, a coffee chat, a shout-out in my launch';
  reward.value = existing ? existing.reward : '';
  const due = field(form, 'Needed by (optional)', element('input'));
  due.type = 'date';
  due.value = existing && existing.due ? existing.due : '';
  const body = field(form, 'Details', element('textarea'));
  body.required = true;
  body.maxLength = 2000;
  body.spellcheck = true;
  body.placeholder = 'What done looks like, what you will share, and anything the member needs to know. Web addresses become links.';
  body.value = existing ? existing.body : '';
  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });
  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton(existing ? 'Save bounty' : 'Post bounty'), button('Cancel', onCancel));
  form.append(
    element('p', 'note', 'The site holds no money. What you offer is a promise between you and the member who takes it.'),
    issue, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!title.value.trim() || !reward.value.trim() || !body.value.trim()) {
      showMessage(issue, 'Say what needs doing, what you offer, and the details.');
      return;
    }
    await onSubmit({ form, issue, requestId, content: { title: title.value, reward: reward.value, due: due.value, body: body.value } });
  });
  return { form, title };
}

// ---------- one bounty ----------

function card(bounty) {
  const item = element('li', 'entry row');
  item.id = 'bounty-' + bounty.id;
  const current = shown;

  async function change(method, path, body, done) {
    showMessage(cardIssue);
    const controls = [...item.querySelectorAll('button')];
    for (const control of controls) control.disabled = true;
    try {
      await requestJSON(path, { method, body });
      if (shown !== current) return;
      notice(done);
      await refresh();
    } catch (error) {
      if (shown !== current) return;
      showMessage(cardIssue, error.message);
      for (const control of controls) control.disabled = false;
    }
  }
  const cardIssue = issueLine();
  cardIssue.classList.add('card-issue');
  const patch = (body, done) => change('PATCH', '/api/me/bounties/' + bounty.id, { ...body, revision: bounty.revision }, done);

  function offerForm() {
    const form = element('form', 'offer-form');
    const note = field(form, 'A note for the poster (optional)', element('textarea'));
    note.maxLength = 300;
    note.placeholder = 'Why you are a good fit, and when you could have it done';
    const issue = issueLine();
    const actions = element('div', 'actions');
    actions.append(submitButton('Send offer'), button('Cancel', renderView));
    form.append(issue, actions);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const saved = await sending(form, issue, () => requestJSON('/api/me/bounties/' + bounty.id + '/offer', { method: 'POST', body: { offer: true, note: note.value } }), () => shown === current);
      if (!saved) return;
      notice('Offer sent. The poster sees your name and note.');
      await refresh();
    });
    return { form, note };
  }

  function posterTools(main) {
    const actions = element('div', 'actions');
    if (bounty.status === 'open' || bounty.status === 'taken') {
      if (bounty.status === 'taken') {
        actions.append(
          button('Mark done', () => patch({ status: 'done' }, 'Marked done.')),
          button('Take it back', () => patch({ assign: null }, 'The bounty is open again.')),
        );
      }
      actions.append(button('Edit', renderEdit), button('Close', () => patch({ status: 'closed' }, 'Bounty closed.')));
    } else if (bounty.status === 'closed') {
      actions.append(button('Open again', () => patch({ status: 'open' }, 'The bounty is open again.')));
    }
    actions.append(button('Delete', () => confirming(actions, 'Delete this bounty? It and its offers are removed for everyone.', 'Delete bounty', async () => {
      await requestJSON('/api/me/bounties/' + bounty.id, { method: 'DELETE', body: { revision: bounty.revision } });
      if (shown !== current) return;
      notice('Bounty deleted.');
      await refresh();
    }, renderView, () => shown === current)));
    main.append(actions);

    const offers = bounty.offerList || [];
    if (bounty.status === 'open' || bounty.status === 'taken') {
      main.append(element('p', 'about', offers.length ? 'Members who offered to take it. Only you see this list.' : 'No offers yet.'));
    }
    if (offers.length && bounty.status === 'open') {
      const list = element('ul', 'offers');
      for (const offer of offers) {
        const row = element('li');
        row.append(person(offer));
        if (offer.note) row.append(element('p', 'note', offer.note));
        if (offer.key) {
          const choose = element('div', 'actions');
          choose.append(button('Give it to ' + (offer.author || 'this member'), () => patch({ assign: offer.key }, 'Given to ' + (offer.author || 'the member') + '. They have been told.')));
          row.append(choose);
        }
        list.append(row);
      }
      main.append(list);
    }
  }

  function memberTools(main) {
    const actions = element('div', 'actions');
    if (bounty.taker && bounty.taker.you) {
      main.append(element('p', 'about', bounty.status === 'done' ? 'You did this one. Thank you.' : 'This one is yours. Tell the poster when it is done.'));
    } else if (bounty.offered) {
      main.append(element('p', 'about', 'You offered to take this' + (bounty.offered.note ? ': “' + bounty.offered.note + '”' : '.')));
      if (bounty.status === 'open') {
        actions.append(button('Withdraw my offer', () => change('POST', '/api/me/bounties/' + bounty.id + '/offer', { offer: false }, 'Offer withdrawn.')));
      }
    } else if (bounty.status === 'open' && canWrite) {
      actions.append(button('Offer to take it', () => {
        const { form, note } = offerForm();
        actions.replaceWith(form);
        note.focus();
      }));
    }
    actions.append(reportControl('bounty', bounty.id));
    main.append(actions);
  }

  function renderView() {
    const side = element('div', 'side');
    const badges = element('div', 'badges');
    badges.append(element('span', 'badge-kind', STATUS_LABELS.get(bounty.status) || 'Open'));
    if (bounty.status === 'open') badges.append(element('span', 'badge-status', offerCount(bounty.offers)));
    side.append(badges, person(bounty));
    const facts = element('div', 'facts');
    if (bounty.day) facts.append(element('span', '', 'Posted ' + bounty.day));
    if (bounty.due) facts.append(element('span', '', 'Needed by ' + bounty.due));
    side.append(facts);

    const main = element('div', 'main');
    main.append(element('h2', '', bounty.title));
    const offered = element('p', 'about');
    offered.append('Offers: ', element('span', 'reward', bounty.reward));
    main.append(offered);
    const body = element('p', 'ask-body');
    body.append(linkedText(bounty));
    main.append(body);
    if (bounty.taker) {
      const taken = element('div', 'about');
      taken.append(element('span', '', bounty.status === 'done' ? 'Done by' : 'Taken by'), person(bounty.taker));
      main.append(taken);
    }
    if (bounty.hidden) main.append(hiddenNotice());
    if (bounty.you) posterTools(main);
    else memberTools(main);
    main.append(cardIssue, commentThread('bounty', bounty, false));
    item.replaceChildren(side, main);
  }

  function renderEdit() {
    const side = element('div', 'side');
    side.append(element('p', 'quiet', 'Changing your bounty'));
    const main = element('div', 'main');
    const { form, title } = bountyForm(bounty, async ({ form: editForm, issue, content }) => {
      const saved = await sending(editForm, issue, () => requestJSON('/api/me/bounties/' + bounty.id, { method: 'PATCH', body: { ...content, revision: bounty.revision } }), () => shown === current);
      if (!saved) return;
      notice('Bounty saved.');
      await refresh();
    }, renderView);
    main.append(form);
    item.replaceChildren(side, main);
    title.focus();
  }

  renderView();
  return item;
}

// ---------- the board ----------

async function showBoard(current, signal, target = null) {
  const query = { state };
  if (mineOnly) query.mine = '1';
  const result = await requestJSON('/api/bounties', { query, signal });
  if (shown !== current) return;
  canWrite = Boolean(result.canWrite);
  if (!canWrite) mineOnly = false;
  heading('Bounties', 'Small tasks members want done, and what they offer for them. Offer to take one; the poster chooses who does it.');
  byId('tab-open').setAttribute('aria-pressed', String(state === 'open'));
  byId('tab-finished').setAttribute('aria-pressed', String(state === 'finished'));
  byId('mine-toggle').setAttribute('aria-pressed', String(mineOnly));
  byId('list').replaceChildren(...result.bounties.map(card));
  byId('empty').hidden = result.bounties.length > 0;
  byId('empty-text').textContent = mineOnly ? 'None of your bounties or offers are here.'
    : state === 'finished' ? 'No finished bounties yet.' : 'No open bounties. Post the first one.';
  show('board-view');
  if (target) {
    const entry = byId('bounty-' + target);
    if (entry) {
      entry.classList.add('is-target');
      entry.scrollIntoView({ block: 'start' });
    } else if (state === 'open' && !mineOnly) {
      state = 'finished';
      await showBoard(current, signal, target);
    } else {
      notice('That bounty is unavailable.');
    }
  }
}

async function refresh() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  try {
    await showBoard(current, signal);
  } catch (error) {
    if (shown === current && !signal.aborted) notice(error.message);
  }
}

async function showComposer(current, signal) {
  const result = await requestJSON('/api/bounties', { signal });
  if (shown !== current) return;
  canWrite = Boolean(result.canWrite);
  if (!canWrite) throw new Error('You need a catalog entry of your own to post a bounty.');
  heading('Post a bounty', 'Seen by signed-in SQS members until you finish or close it.');
  const { form, title } = bountyForm(null, async ({ form: composer, issue, requestId, content }) => {
    const saved = await sending(composer, issue, () => requestJSON('/api/me/bounties', { method: 'POST', body: { ...content, requestId } }), () => shown === current);
    if (!saved) return;
    flash = 'Bounty posted.';
    goTo('#' + saved.bounty.id);
  }, () => goTo(''));
  byId('editor').replaceChildren(form);
  show('editor-view');
  title.focus();
}

// ---------- routing and controls ----------

byId('tab-open').addEventListener('click', () => goTo(''));
byId('tab-finished').addEventListener('click', () => goTo('#finished'));
byId('mine-toggle').addEventListener('click', () => { mineOnly = !mineOnly; refresh(); });

async function route() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  const hash = location.hash.slice(1);
  for (const id of VIEWS) byId(id).hidden = true;
  byId('board-controls').hidden = true;
  byId('loading').hidden = false;
  byId('loading-text').textContent = 'Loading';
  notice(flash);
  flash = '';
  try {
    if (!hash) { state = 'open'; await showBoard(current, signal); }
    else if (hash === 'finished') { state = 'finished'; await showBoard(current, signal); }
    else if (hash === 'new') await showComposer(current, signal);
    else if (/^\d{1,16}$/.test(hash)) { state = 'open'; await showBoard(current, signal, Number(hash)); }
    else throw new Error('This view is unavailable.');
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    heading('Bounties');
    byId('loading-text').textContent = error.message;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
