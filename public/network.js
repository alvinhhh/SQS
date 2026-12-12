import { afterSave, authorAvatar, button, confirming, element, externalLink, field, flair, issueLine, pageLink, requestJSON, sending, showMessage, showRetry, submitButton, wireChrome } from './catalog-client.js';

// Networking: one page, five views chosen by the hash. Everything is entered by hand; nothing is
// imported from any other service.
//   (empty)        contacts: who members know, the cohort's warm-intro network
//   #wishlist      who SQS members want to meet
//   #requests      private intro requests and offers
//   #add-contact   add someone you know
//   #add-wish      add someone you want to meet
const byId = (id) => document.getElementById(id);
const VIEWS = ['network-view', 'wishlist-view', 'requests-view', 'editor-view'];

const CATEGORIES = ['investor', 'founder', 'engineer', 'researcher', 'operator', 'mentor', 'other'];
const CATEGORY_LABELS = {
  investor: 'Investor',
  founder: 'Founder',
  engineer: 'Engineer',
  researcher: 'Researcher',
  operator: 'Operator',
  mentor: 'Mentor',
  other: 'Other',
};
const WARMTHS = ['close', 'warm', 'met'];
const WARMTH_LABELS = { close: 'Close', warm: 'Warm', met: 'Met' };
const WARMTH_OPTIONS = {
  close: 'Close — know well, can intro directly',
  warm: 'Warm — happy to reach out',
  met: 'Met — met or loosely connected',
};
const STATUS_LABELS = { pending: 'Pending', accepted: 'Accepted', declined: 'Declined', withdrawn: 'Withdrawn' };
const PRIVACY_NOTE = "Share public names, handles, roles, and how you know them — never someone else's private email or phone number.";

let shown = null;     // replaced on every route/refresh so stale responses are ignored
let loading = null;
let activeTab = 'network';
let canWrite = false;
let pendingIntros = 0;
let flash = '';
let contactPrefill = null;

const filterState = {
  // `paths`: the exact contacts a wishlist entry's warm paths run through, and whom they reach.
  // `connector`: one member's contacts when arriving from their Directory card or Profile.
  network: { q: '', category: '', mine: false, paths: null, connector: null },
  wishlist: { q: '', category: '', mine: false },
};
const CONNECTOR_HANDOFF_KEY = 'sqs-network-connector';

const notice = (message) => showMessage(byId('notice'), message);
// A handle a member typed for a contact: shown as written, as a way to recognise them. Not a link.
const handleText = (handle, className = 'handle-link') => element('span', className, '@' + handle);
const LEDE = 'Who SQS members know, who they want to meet, and warm intros between them.';

function shortUrlLabel(address) {
  try {
    const u = new URL(address);
    const host = u.hostname.replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '');
    if (!path) return host;
    const text = host + path;
    return text.length > 34 ? text.slice(0, 31) + '…' : text;
  } catch {
    return address;
  }
}

function goTo(hash) {
  const clean = hash ? (hash.startsWith('#') ? hash : '#' + hash) : '';
  if ((clean && location.hash === clean) || (!clean && (!location.hash || location.hash === '#'))) {
    route();
    return;
  }
  if (clean) location.hash = clean;
  else {
    history.pushState(null, '', location.pathname);
    route();
  }
}

function setHeading(title, lede = '') {
  byId('heading').textContent = title;
  showMessage(byId('lede'), lede);
  document.title = (title === 'Networking' ? 'Networking' : title + ' · Networking') + ' · SQS Catalog';
}

function updateSectionCounts(data) {
  const count = data.pendingIntroCount ?? data.incoming?.filter(item => item.status === 'pending').length;
  byId('tab-guests').textContent = data.pendingGuestCount > 0 ? 'Guests (' + data.pendingGuestCount + ')' : 'Guests';
  pendingIntros = Math.max(0, Number(count) || 0);
  const tab = byId('tab-requests');
  tab.classList.toggle('has-pending', pendingIntros > 0);
  if (pendingIntros > 0) {
    tab.replaceChildren('Intros ', element('span', 'pending-count', '(' + pendingIntros + ')'));
  } else {
    tab.textContent = 'Intros';
  }
}

function updateNav(routeName) {
  const tabMap = {
    network: 'tab-network',
    wishlist: 'tab-wishlist',
    requests: 'tab-requests',
  };
  for (const [name, id] of Object.entries(tabMap)) {
    const link = byId(id);
    if (routeName === name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  byId('action-add-contact').hidden = !canWrite || routeName === 'add-contact';
  byId('action-add-wish').hidden = !canWrite || routeName === 'add-wish';
}

function showView(viewId, routeName) {
  for (const id of VIEWS) byId(id).hidden = id !== viewId;
  byId('loading').hidden = true;
  const hasFilters = routeName === 'network' || routeName === 'wishlist';
  byId('controls').hidden = !hasFilters;
  updateNav(routeName);
}

// Renders a member's name (linked to their catalog profile if public) and @discord handle.
function memberByline(person) {
  const frag = document.createDocumentFragment();
  const name = (person && person.author) || 'A member';
  const node = person && person.profileUrl ? pageLink(name, person.profileUrl, 'who') : element('span', 'who', name);
  frag.append(authorAvatar(person), node);
  const role = flair(person);
  if (role) frag.append(role);
  if (person && person.authorDiscord) frag.append(element('span', 'handle', '@' + person.authorDiscord));
  return frag;
}

// ---------- shared search, category pills & "Mine only" controls ----------

function renderControls(kind, counts) {
  const state = filterState[kind];
  const input = byId('q');
  if (input.value !== state.q) input.value = state.q;
  input.placeholder = kind === 'network'
    ? 'Search people, orgs, handles, notes'
    : 'Search who members want to meet';
  input.setAttribute('aria-label', kind === 'network' ? 'Search contacts' : 'Search the wishlist');

  const mineBtn = byId('mine-only');
  mineBtn.hidden = !canWrite;
  mineBtn.setAttribute('aria-pressed', String(state.mine));

  const bar = byId('categories');
  bar.replaceChildren();
  const total = Object.values(counts || {}).reduce((sum, n) => sum + Number(n || 0), 0);

  function pill(value, label, count) {
    const control = element('button', 'subject', label);
    control.type = 'button';
    control.setAttribute('aria-pressed', String(state.category === value));
    if (count > 0) control.append(element('sup', '', String(count)));
    control.addEventListener('click', () => {
      if (state.category === value) return;
      state.category = value;
      refreshActive();
    });
    return control;
  }

  bar.append(pill('', 'All', total));
  for (const cat of CATEGORIES) {
    bar.append(pill(cat, CATEGORY_LABELS[cat], Number((counts && counts[cat]) || 0)));
  }
}

async function refreshActive(reportError = true) {
  clearTimeout(searchTimer);
  if (activeTab !== 'network' && activeTab !== 'wishlist') return;
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  try {
    if (activeTab === 'network') await loadNetwork({}, signal);
    else await loadWishlist({}, signal);
    if (!signal.aborted && byId('notice').querySelector('.retry')) notice('');
  } catch (error) {
    if (signal.aborted) return;
    if (reportError) showRetry(byId('notice'), error.message, refreshActive);
    return false;
  }
}

let searchTimer = null;
byId('q').addEventListener('input', (event) => {
  const state = filterState[activeTab];
  const trimmed = event.target.value.trim();
  if (!state || state.q === trimmed) return;
  clearTimeout(searchTimer);
  loading?.abort();
  state.q = trimmed;
  if (activeTab === 'network') { state.paths = null; state.connector = null; }
  searchTimer = setTimeout(refreshActive, 250);
});

byId('mine-only').addEventListener('click', () => {
  if (activeTab !== 'network' && activeTab !== 'wishlist') return;
  const state = filterState[activeTab];
  state.mine = !state.mine;
  if (activeTab === 'network' && state.mine) state.connector = null;
  refreshActive();
});

byId('tab-network').addEventListener('click', (event) => {
  event.preventDefault();
  // The tab itself means every contact.
  filterState.network.paths = null;
  filterState.network.connector = null;
  goTo('');
});

// ---------- shared inline intro composer (request or offer) ----------

function introComposer({ mode, contactId, wishlistId, targetName, recipientName, onClose, onSent, isCurrent }) {
  const box = element('div', 'inline-box');
  const form = element('form');
  let requestId = crypto.randomUUID();
  const isOffer = mode === 'offer';
  const labelText = isOffer
    ? 'Offer an intro to ' + targetName + ' for ' + recipientName
    : 'Write a short, forwardable blurb for ' + recipientName;
  const blurb = field(form, labelText, element('textarea'));
  blurb.required = true;
  blurb.maxLength = 1200;
  blurb.placeholder = isOffer
    ? 'How you know them, and how you can help connect the two of you.'
    : 'Who you are, what you are building, and why you would love to meet ' + targetName + '. Write it so ' + recipientName + ' can forward it directly.';
  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });

  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(
    submitButton(isOffer ? 'Send intro offer' : 'Send intro request'),
    button('Cancel', onClose),
  );
  form.append(
    element('p', 'note', 'Private between you and ' + recipientName + '. Up to 1,200 characters.'),
    issue,
    actions,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!blurb.value.trim()) return;
    const payload = isOffer
      ? { wishlistId, blurb: blurb.value, requestId }
      : { contactId, blurb: blurb.value, requestId };
    const saved = await sending(form, issue, () => requestJSON('/api/me/network/requests', {
      method: 'POST', validate: result => Number.isSafeInteger(result.request?.id),
      body: payload,
    }), isCurrent);
    if (!saved) return;
    onSent();
  });
  box.append(form);
  return { box, focus: () => blurb.focus() };
}

// ---------- contact form builder (used for both #add-contact and inline edit) ----------

function categoryPicker(selected) {
  const picker = element('fieldset', 'category-picker');
  picker.append(element('legend', '', 'Choose a category'));
  for (const cat of CATEGORIES) {
    const label = element('label', 'subject');
    const radio = element('input');
    radio.type = 'radio';
    radio.name = 'category';
    radio.value = cat;
    radio.required = true;
    radio.checked = selected === cat;
    label.append(radio, CATEGORY_LABELS[cat]);
    picker.append(label);
  }
  return picker;
}

function buildContactForm(existing, { onCancel, onSaved, isCurrent }) {
  const form = element('form');
  let requestId = crypto.randomUUID();

  const name = field(form, 'Name', element('input'));
  name.required = true;
  name.maxLength = 100;
  name.placeholder = 'Full name or person';
  name.value = (existing && existing.name) || '';

  const pair1 = element('div', 'form-pair');
  const cellHandle = element('div', 'cell');
  const handle = field(cellHandle, 'Handle (optional)', element('input'));
  handle.maxLength = 60;
  handle.placeholder = '@handle';
  handle.value = existing && existing.handle ? '@' + existing.handle : '';

  const cellOrg = element('div', 'cell');
  const org = field(cellOrg, 'Organization (optional)', element('input'));
  org.maxLength = 100;
  org.placeholder = 'Company, fund, lab, university';
  org.value = (existing && existing.org) || '';
  pair1.append(cellHandle, cellOrg);
  form.append(pair1);

  const role = field(form, 'Role (optional)', element('input'));
  role.maxLength = 100;
  role.placeholder = 'Partner, Founder, Staff Engineer, Professor…';
  role.value = (existing && existing.role) || '';

  const pair2 = element('div', 'form-pair');
  const cellCat = element('div', 'cell');
  cellCat.append(categoryPicker(existing?.category));

  const cellWarmth = element('div', 'cell');
  const warmth = field(cellWarmth, 'How well do you know them?', element('select'));
  for (const w of WARMTHS) warmth.append(new Option(WARMTH_OPTIONS[w], w));
  warmth.value = existing && WARMTHS.includes(existing.warmth) ? existing.warmth : 'warm';
  pair2.append(cellCat, cellWarmth);
  form.append(pair2);

  const url = field(form, 'Public link (optional)', element('input'));
  url.type = 'url';
  url.maxLength = 2048;
  url.placeholder = 'https://… (LinkedIn, site, GitHub, etc.)';
  url.value = (existing && existing.url) || '';

  const note = field(form, 'Context note (optional)', element('textarea'));
  note.maxLength = 500;
  note.placeholder = 'How you know them, what they care about, and good reasons to ask for an intro.';
  note.value = (existing && existing.note) || '';

  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });

  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton(existing && existing.id ? 'Save contact' : 'Add to network'), button('Cancel', onCancel));
  form.append(element('p', 'note', PRIVACY_NOTE), issue, actions);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!name.value.trim()) return;
    const payload = {
      name: name.value,
      handle: handle.value,
      org: org.value,
      role: role.value,
      category: form.querySelector('input[name="category"]:checked')?.value || form.elements.category?.value || '',
      warmth: warmth.value,
      url: url.value,
      note: note.value,
    };
    const saved = await sending(form, issue, () => (existing && existing.id
      ? requestJSON('/api/me/network/contacts/' + existing.id, { method: 'PATCH', validate: result => result.contact?.id === existing.id, body: { ...payload, revision: existing.revision } })
      : requestJSON('/api/me/network/contacts', { method: 'POST', validate: result => Number.isSafeInteger(result.contact?.id), body: { ...payload, requestId } })), isCurrent);
    if (!saved) return;
    if (existing?.id) {
      notice('Contact saved.');
      await afterSave(form, issue, () => refreshActive(false), 'Contact saved.');
    } else onSaved(saved);
  });

  return { form, focus: () => name.focus() };
}

// ---------- wish form builder (used for both #add-wish and inline edit) ----------

function buildWishForm(existing, { onCancel, onSaved, isCurrent }) {
  const form = element('form');
  let requestId = crypto.randomUUID();

  const target = field(form, 'Who do you want to meet?', element('input'));
  target.required = true;
  target.maxLength = 120;
  target.placeholder = 'Specific person or archetype (e.g. Jane Doe or seed robotics investor)';
  target.value = (existing && existing.target) || '';

  const pair = element('div', 'form-pair');
  const cellHandle = element('div', 'cell');
  const handle = field(cellHandle, 'Handle (optional)', element('input'));
  handle.maxLength = 60;
  handle.placeholder = '@handle';
  handle.value = existing && existing.handle ? '@' + existing.handle : '';

  const cellOrg = element('div', 'cell');
  const org = field(cellOrg, 'Organization (optional)', element('input'));
  org.maxLength = 100;
  org.placeholder = 'Company, fund, lab';
  org.value = (existing && existing.org) || '';
  pair.append(cellHandle, cellOrg);
  form.append(pair);

  const category = field(form, 'Category', element('select'));
  for (const cat of CATEGORIES) category.append(new Option(CATEGORY_LABELS[cat], cat));
  category.value = existing && CATEGORIES.includes(existing.category) ? existing.category : 'other';

  const why = field(form, 'Why do you want to meet them?', element('textarea'));
  why.required = true;
  why.maxLength = 600;
  why.placeholder = 'What you are working on and what you would love to talk about.';
  why.value = (existing && existing.why) || '';

  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });

  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton(existing && existing.id ? 'Save wishlist entry' : 'Add to wishlist'), button('Cancel', onCancel));
  form.append(element('p', 'note', 'Visible to signed-in SQS members. Warm paths from the cohort network surface automatically.'), issue, actions);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!target.value.trim() || !why.value.trim()) return;
    const payload = {
      target: target.value,
      handle: handle.value,
      org: org.value,
      category: category.value,
      why: why.value,
    };
    const saved = await sending(form, issue, () => (existing && existing.id
      ? requestJSON('/api/me/network/wishlist/' + existing.id, {
        method: 'PATCH', validate: result => result.wish?.id === existing.id,
        body: { ...payload, fulfilled: Boolean(existing.fulfilled), revision: existing.revision },
      })
      : requestJSON('/api/me/network/wishlist', { method: 'POST', validate: result => Number.isSafeInteger(result.wish?.id), body: { ...payload, requestId } })), isCurrent);
    if (!saved) return;
    if (existing?.id) {
      notice('Wishlist entry saved.');
      await afterSave(form, issue, () => refreshActive(false), 'Wishlist entry saved.');
    } else onSaved(saved);
  });

  return { form, focus: () => target.focus() };
}

// ---------- View 1: Network (#) ----------

function renderWishlistMatches(matches, current) {
  const container = byId('wishlist-matches');
  const state = filterState.network;
  const hidden = !matches.length || Boolean(state.q || state.category || state.mine);
  container.hidden = hidden;
  if (hidden) {
    container.replaceChildren();
    return;
  }

  const list = element('ul', 'match-list');
  for (const match of matches) {
    const group = element('li', 'match-group');
    const header = element('p', 'match-wish');
    header.append('For your wish: ', element('strong', '', match.target));
    if (match.handle) header.append(' @' + match.handle);
    if (match.org) header.append(' — ' + match.org);

    const pathList = element('ul', 'path-list');
    for (const path of match.paths || []) {
      const item = element('li', 'path-item');
      const line = element('div', 'path-line');
      line.append(element('strong', '', path.name));
      if (path.handle) line.append(handleText(path.handle, 'handle'));
      const sub = [path.role, path.org].filter(Boolean).join(' @ ');
      if (sub) line.append(element('span', 'handle', sub));
      line.append(element('span', 'handle', 'via'), memberByline(path));
      line.append(element('span', 'pill ' + path.warmth, WARMTH_LABELS[path.warmth] || path.warmth));

      const slot = element('div');
      if (canWrite) {
        let open = false;
        const reqBtn = button('Request intro', () => {
          if (slot.querySelector('[aria-busy="true"]')) return;
          open = !open;
          if (!open) { slot.replaceChildren(); return; }
          const composer = introComposer({
            mode: 'request',
            contactId: path.contactId,
            targetName: path.name,
            recipientName: path.author || 'this member',
            isCurrent: () => shown === current,
            onClose: () => { open = false; slot.replaceChildren(); reqBtn.focus(); },
            onSent: () => {
              open = false;
              slot.replaceChildren();
              notice('Intro request sent to ' + (path.author || 'the connector') + '. Track it in Intros.');
            },
          });
          slot.replaceChildren(composer.box);
          composer.focus();
        });
        line.append(reqBtn);
      }
      item.append(line);
      if (path.note) item.append(element('p', 'path-note', path.note));
      item.append(slot);
      pathList.append(item);
    }
    group.append(header, pathList);
    list.append(group);
  }

  container.replaceChildren(element('p', 'callout-title', 'Warm paths for your wishlist'), list);
}

function connectorItem(group, connector, current) {
  const item = element('li', 'connector');
  const isCurrent = () => shown === current;

  function renderRead() {
    const head = element('div', 'connector-head');
    head.append(memberByline(connector));
    if (connector.you) head.append(element('span', 'you', 'You'));
    head.append(
      element('span', 'pill ' + connector.warmth, WARMTH_LABELS[connector.warmth] || connector.warmth),
      element('span', 'day', connector.day),
    );

    const nodes = [head];
    if (connector.note) nodes.push(element('p', 'copy', connector.note));

    const slot = element('div');
    if (connector.you) {
      const actions = element('div', 'actions');
      actions.append(
        button('Edit', () => {
          const editBox = element('div', 'inline-box');
          const { form, focus } = buildContactForm(connector, {
            isCurrent,
            onCancel: renderRead,
          });
          editBox.append(form);
          item.replaceChildren(editBox);
          focus();
        }),
        button('Delete', () => confirming(actions, 'Remove this contact from your network?', 'Delete contact', async () => {
          await requestJSON('/api/me/network/contacts/' + connector.id, {
            method: 'DELETE', validate: result => result.ok === true,
            body: { revision: connector.revision },
          });
          if (!isCurrent()) return;
          item.remove();
          notice('Contact removed.');
          await refreshActive();
        }, renderRead, isCurrent)),
      );
      nodes.push(actions);
    } else if (canWrite) {
      const actions = element('div', 'actions');
      let open = false;
      const reqBtn = button('Request intro', () => {
        if (slot.querySelector('[aria-busy="true"]')) return;
        open = !open;
        if (!open) { slot.replaceChildren(); return; }
        const composer = introComposer({
          mode: 'request',
          contactId: connector.id,
          targetName: group.name,
          recipientName: connector.author || 'this member',
          isCurrent,
          onClose: () => { open = false; slot.replaceChildren(); reqBtn.focus(); },
          onSent: () => {
            open = false;
            slot.replaceChildren();
            notice('Intro request sent to ' + (connector.author || 'the connector') + '. Track it in Intros.');
          },
        });
        slot.replaceChildren(composer.box);
        composer.focus();
      });
      actions.append(reqBtn);
      nodes.push(actions, slot);
    }

    item.replaceChildren(...nodes);
  }

  renderRead();
  return item;
}

function contactGroupItem(group, current) {
  const li = element('li', 'entry row');

  const side = element('div', 'side');
  const facts = element('div', 'facts');
  const count = group.connectors.length;
  const bestWarmth = group.connectors[0] ? (WARMTH_LABELS[group.connectors[0].warmth] || group.connectors[0].warmth) : '';
  facts.append(
    element('span', 'cat', CATEGORY_LABELS[group.category] || 'Other'),
    element('span', '', count === 1 ? '1 connector' : count + ' connectors'),
  );
  if (bestWarmth) facts.append(element('span', '', count > 1 ? 'Closest: ' + bestWarmth : bestWarmth));

  if (group.url) {
    const ext = externalLink(shortUrlLabel(group.url), group.url);
    ext.className = 'ext';
    facts.append(ext);
  } else if (group.handle) {
    const ext = handleText(group.handle, 'ext');
    ext.className = 'ext';
    facts.append(ext);
  }
  side.append(facts);

  const main = element('div', 'main');
  const title = element('h2', '', group.name);
  if (group.handle) {
    title.append(' ', handleText(group.handle));
  }
  main.append(title);

  const sub = [group.role, group.org].filter(Boolean).join(' @ ');
  if (sub) main.append(element('p', 'about', sub));

  const connectors = element('ul', 'connectors');
  for (const connector of group.connectors) connectors.append(connectorItem(group, connector, current));
  main.append(connectors);

  li.append(side, main);
  return li;
}

async function loadNetwork(current, signal) {
  activeTab = 'network';
  const state = filterState.network;
  const query = {};
  if (state.q) query.q = state.q;
  if (state.category) query.category = state.category;
  if (state.mine) query.mine = '1';
  if (state.paths) query.contactIds = state.paths.ids.join(',');
  if (state.connector) query.connector = state.connector.key;

  const data = await requestJSON('/api/network', { query, signal, validate: result => Array.isArray(result.contacts) });
  if (signal.aborted) return;
  shown = current;
  if (state.connector) state.connector.name = (data.connector && data.connector.name) || state.connector.name || '';
  const contacts = onPaths(data.contacts || [], state.paths);

  canWrite = Boolean(data.mine);
  updateSectionCounts(data);
  setHeading('Networking', LEDE);
  renderControls('network', data.categories);
  byId('only-you').hidden = !data.onlyYou;
  renderWishlistMatches(data.wishlistMatches || [], current);

  const list = byId('network-list');
  list.replaceChildren(...contacts.map((group) => contactGroupItem(group, current)));
  paintPathFilter();

  const empty = byId('network-empty');
  const hasFilter = Boolean(state.q || state.category || state.mine || state.paths || state.connector);
  byId('network-empty-text').textContent = state.paths
    ? 'Those warm paths are no longer listed. Clear the path filter to see every contact.'
    : state.connector
      ? 'No visible contacts listed for this member. Clear the filter to see every contact.'
      : hasFilter
        ? 'No contacts match that filter.'
        : 'Nobody has added contacts to the network yet.';
  empty.hidden = contacts.length > 0;

  showView('network-view', 'network');
}

// ---------- View 2: Want to meet (#wishlist) ----------

// "N warm paths": the contacts tab, narrowed to exactly the contacts the server matched, not to
// a search for the wish's words (which found other people or none at all).
function jumpToWarmPaths(wish) {
  const ids = Array.isArray(wish.matchingContactIds)
    ? wish.matchingContactIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : [];
  const state = filterState.network;
  state.category = '';
  state.mine = false;
  state.connector = null;
  if (ids.length) {
    state.q = '';
    state.paths = { ids, target: wish.target || '' };
  } else {
    state.paths = null;
    state.q = wish.handle || wish.target || wish.org || '';
  }
  goTo('');
}

function clearPathFilter() {
  filterState.network.paths = null;
  filterState.network.connector = null;
  refreshActive();
}

// Only the matched contacts, and within each person only those connectors.
function onPaths(groups, paths) {
  if (!paths) return groups;
  const wanted = new Set(paths.ids);
  return groups
    .map((group) => ({ ...group, connectors: (group.connectors || []).filter((connector) => wanted.has(Number(connector.id))) }))
    .filter((group) => group.connectors.length > 0);
}

function paintPathFilter() {
  const host = byId('path-filter');
  const paths = filterState.network.paths;
  const connector = filterState.network.connector;
  if (!paths && !connector) { host.hidden = true; host.replaceChildren(); return; }
  if (paths) {
    const label = element('span', 'path-label', paths.ids.length === 1 ? '1 warm path' : paths.ids.length + ' warm paths');
    if (paths.target) label.append(' to ', element('strong', '', paths.target));
    host.replaceChildren(label, button('Clear path filter', clearPathFilter, 'path-clear'));
  } else {
    const label = element('span', 'path-label', connector.name ? 'Contacts from ' : 'Filtered to one member');
    if (connector.name) label.append(element('strong', '', connector.name));
    host.replaceChildren(label, button('Show all contacts', clearPathFilter, 'path-clear'));
  }
  host.hidden = false;
}

function wishItem(wish, current) {
  const li = element('li', 'entry row');
  const isCurrent = () => shown === current;

  function renderRead() {
    const side = element('div', 'side');
    const facts = element('div', 'facts');
    facts.append(
      element('span', 'cat', CATEGORY_LABELS[wish.category] || 'Other'),
      element('span', '', wish.day),
    );
    if (wish.fulfilled) {
      facts.append(element('span', 'badge', 'Met'));
    } else if (wish.matchCount > 0) {
      facts.append(button(
        wish.matchCount === 1 ? '1 warm path' : wish.matchCount + ' warm paths',
        () => jumpToWarmPaths(wish),
        'warm-match',
      ));
    }
    side.append(facts);

    const main = element('div', 'main');
    const title = element('h2', '', wish.target);
    if (wish.handle) {
      title.append(' ', handleText(wish.handle));
    }
    main.append(title);
    if (wish.org) main.append(element('p', 'about', wish.org));
    main.append(element('p', 'copy', wish.why));

    const by = element('p', 'by');
    by.append(memberByline(wish));
    if (wish.you) by.append(element('span', 'you', 'You'));
    main.append(by);

    const slot = element('div');
    const actions = element('div', 'actions');

    if (wish.you) {
      const issue = issueLine();
      const toggleBtn = button(wish.fulfilled ? 'Reopen' : 'Mark met', async () => {
        const saved = await sending(actions, issue, () => requestJSON('/api/me/network/wishlist/' + wish.id, {
          method: 'PATCH',
          body: {
            target: wish.target, handle: wish.handle, org: wish.org, category: wish.category,
            why: wish.why, fulfilled: !wish.fulfilled, revision: wish.revision,
          },
          validate: result => result.wish?.fulfilled === !wish.fulfilled,
        }), isCurrent);
        if (!saved) return;
        const message = wish.fulfilled ? 'Wishlist entry reopened.' : 'Marked as met.';
        notice(message);
        actions.replaceChildren();
        await afterSave(actions, issue, () => refreshActive(false), message);
      });

      actions.append(
        toggleBtn,
        button('Edit', () => {
          const editBox = element('div', 'inline-box');
          const { form, focus } = buildWishForm(wish, {
            isCurrent,
            onCancel: renderRead,
          });
          editBox.append(form);
          main.replaceChildren(editBox);
          focus();
        }),
        button('Delete', () => confirming(actions, 'Delete this wishlist entry?', 'Delete', async () => {
          await requestJSON('/api/me/network/wishlist/' + wish.id, {
            method: 'DELETE', validate: result => result.ok === true,
            body: { revision: wish.revision },
          });
          if (!isCurrent()) return;
          li.remove();
          notice('Wishlist entry deleted.');
          await refreshActive();
        }, renderRead, isCurrent)),
      );
      main.append(actions, issue);
    } else if (!wish.fulfilled && canWrite) {
      let open = false;
      const offerBtn = button('Offer intro', () => {
        if (slot.querySelector('[aria-busy="true"]')) return;
        open = !open;
        if (!open) { slot.replaceChildren(); return; }
        const composer = introComposer({
          mode: 'offer',
          wishlistId: wish.id,
          targetName: wish.target,
          recipientName: wish.author || 'this member',
          isCurrent,
          onClose: () => { open = false; slot.replaceChildren(); offerBtn.focus(); },
          onSent: () => {
            open = false;
            slot.replaceChildren();
            notice('Intro offer sent to ' + (wish.author || 'the member') + '. Track it in Intros.');
          },
        });
        slot.replaceChildren(composer.box);
        composer.focus();
      });

      actions.append(
        offerBtn,
        button('Add to my network', () => {
          contactPrefill = {
            name: wish.target,
            handle: wish.handle,
            org: wish.org,
            category: wish.category,
          };
          goTo('#add-contact');
        }),
      );
      main.append(actions, slot);
    }

    li.replaceChildren(side, main);
  }

  renderRead();
  return li;
}

async function loadWishlist(current, signal) {
  activeTab = 'wishlist';
  const state = filterState.wishlist;
  const query = {};
  if (state.q) query.q = state.q;
  if (state.category) query.category = state.category;
  if (state.mine) query.mine = '1';

  const data = await requestJSON('/api/network/wishlist', { query, signal, validate: result => Array.isArray(result.wishlist) });
  if (signal.aborted) return;
  shown = current;

  canWrite = Boolean(data.mine);
  updateSectionCounts(data);
  setHeading('Networking', LEDE);
  renderControls('wishlist', data.categories);

  const list = byId('wishlist-list');
  list.replaceChildren(...(data.wishlist || []).map((wish) => wishItem(wish, current)));

  const empty = byId('wishlist-empty');
  const hasFilter = Boolean(state.q || state.category || state.mine);
  byId('wishlist-empty-text').textContent = hasFilter
    ? 'No wishlist entries match that filter.'
    : 'Nobody has added anyone to the wishlist yet.';
  empty.hidden = (data.wishlist || []).length > 0;

  showView('wishlist-view', 'wishlist');
}

// ---------- View 3: Private Intros (#requests) ----------

// Copies "@handle" for pasting into Discord's search, and says so in place.
function copyHandle(discord) {
  const label = 'Copy @' + discord;
  let reset = 0;
  const control = button(label, async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText('@' + discord);
      control.textContent = 'Copied';
    } catch {
      control.textContent = 'Could not copy — @' + discord;
    }
    reset = setTimeout(() => { control.textContent = label; }, 2000);
  }, 'copy-handle');
  return control;
}

function requestItem(item, isIncoming, current) {
  const li = element('li', 'entry row');
  const isCurrent = () => shown === current;

  function renderRead() {
    const side = element('div', 'side');
    const facts = element('div', 'facts');
    facts.append(
      element('span', 'cat', item.kind === 'request' ? 'Intro request' : 'Intro offer'),
      element('span', 'pill ' + item.status, STATUS_LABELS[item.status] || item.status),
      element('span', '', item.day),
    );
    if (item.updatedDay && item.updatedDay !== item.day) {
      facts.append(element('span', '', 'Updated ' + item.updatedDay));
    }
    side.append(facts);

    const main = element('div', 'main');
    main.append(element('h3', '', item.targetLabel));

    const by = element('p', 'by');
    const relation = isIncoming
      ? (item.kind === 'request' ? 'Requested by' : 'Offered by')
      : (item.kind === 'request' ? 'Asked' : 'Offered to');
    by.append(element('span', '', relation), memberByline(item.other));
    main.append(by);

    main.append(element('p', 'copy', item.blurb));

    if (item.responseNote) {
      main.append(element('p', 'reply-note', 'Reply: ' + item.responseNote));
    }

    if (item.status === 'accepted') {
      const discord = item.otherDiscord || (item.other && item.other.authorDiscord) || '';
      const who = discord ? '@' + discord : ((item.other && item.other.author) || 'them');
      const followup = element('p', 'followup', 'Accepted — follow up with ' + who + ' on Discord.');
      if (discord) followup.append(' ', copyHandle(discord));
      main.append(followup);
    }

    if (isIncoming && item.status === 'pending') {
      const form = element('form', 'reply-form');
      const reply = field(form, 'Reply note (optional)', element('input'));
      reply.maxLength = 600;
      reply.placeholder = 'Optional note (e.g. happy to intro — DM me on Discord)';
      const issue = issueLine();

      async function respond(nextStatus) {
        const saved = await sending(form, issue, () => requestJSON('/api/me/network/requests/' + item.id, {
          method: 'PATCH',
          validate: result => result.request?.status === nextStatus,
          body: { status: nextStatus, responseNote: reply.value, revision: item.revision },
        }), isCurrent);
        if (!saved) return;
        flash = nextStatus === 'accepted' ? 'Intro accepted.' : 'Intro declined.';
        route();
      }

      const actions = element('div', 'actions');
      actions.append(submitButton('Accept'), button('Decline', () => respond('declined')));
      form.append(issue, actions);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        respond('accepted');
      });
      main.append(form);
    } else if (!isIncoming && item.status === 'pending') {
      const actions = element('div', 'actions');
      actions.append(button('Withdraw', () => confirming(actions, 'Withdraw this intro?', 'Withdraw', async () => {
        await requestJSON('/api/me/network/requests/' + item.id, {
          method: 'PATCH',
          validate: result => result.request?.status === 'withdrawn',
          body: { status: 'withdrawn', revision: item.revision },
        });
        if (!isCurrent()) return;
        flash = 'Intro withdrawn.';
        route();
      }, renderRead, isCurrent)));
      main.append(actions);
    }

    li.replaceChildren(side, main);
  }

  renderRead();
  return li;
}

function introSection(headingText, items, isIncoming, emptyMessage, current) {
  const section = element('div', 'intro-section');
  section.append(element('h2', 'section-title', headingText));
  if (!items.length) {
    const empty = element('p', 'row');
    empty.append(element('span', 'side'), element('span', 'main quiet', emptyMessage));
    section.append(empty);
    return section;
  }
  const list = element('ol', 'list');
  for (const item of items) list.append(requestItem(item, isIncoming, current));
  section.append(list);
  return section;
}

async function loadRequests(current, signal) {
  activeTab = 'requests';
  const data = await requestJSON('/api/network/requests', {
    signal, validate: result => Array.isArray(result.incoming) && Array.isArray(result.outgoing),
  });
  if (shown !== current) return;

  canWrite = Boolean(data.canWrite);
  updateSectionCounts(data);
  setHeading('Networking', LEDE);

  const body = byId('requests-body');
  if (!canWrite) {
    const msg = element('p', 'row');
    msg.append(element('span', 'side'), element('span', 'main quiet', 'You need a catalog entry of your own to send or receive intro requests.'));
    body.replaceChildren(msg);
  } else {
    body.replaceChildren(
      introSection('Incoming', data.incoming || [], true, 'No incoming intro requests or offers yet.', current),
      introSection('Outgoing', data.outgoing || [], false, 'You have not sent any intro requests or offers yet.', current),
    );
  }

  showView('requests-view', 'requests');
}

// ---------- View 4 & 5: Add Contact (#add-contact) and Add Wish (#add-wish) ----------

async function ensureWriteAccess(current, signal) {
  const data = await requestJSON('/api/network', { signal });
  if (shown !== current) return false;
  canWrite = Boolean(data.mine);
  updateSectionCounts(data);
  if (!canWrite) throw new Error('You need a catalog entry of your own to add to the network.');
  return true;
}

async function showAddContact(current, signal) {
  activeTab = 'add-contact';
  const ok = await ensureWriteAccess(current, signal);
  if (!ok) return;

  const prefill = contactPrefill;
  contactPrefill = null;
  setHeading('Add someone I know');
  byId('editor-note').textContent = PRIVACY_NOTE;

  const { form, focus } = buildContactForm(prefill, {
    isCurrent: () => shown === current,
    onCancel: () => goTo(''),
    onSaved: () => {
      flash = 'Contact added to your network.';
      goTo('');
    },
  });
  byId('editor').replaceChildren(form);
  showView('editor-view', 'add-contact');
  focus();
}

async function showAddWish(current, signal) {
  activeTab = 'add-wish';
  const ok = await ensureWriteAccess(current, signal);
  if (!ok) return;

  setHeading('Add to wishlist');
  byId('editor-note').textContent = 'List a specific person or an archetype you want to meet. When another member knows a match, warm paths surface automatically.';

  const { form, focus } = buildWishForm(null, {
    isCurrent: () => shown === current,
    onCancel: () => goTo('#wishlist'),
    onSaved: () => {
      flash = 'Added to your wishlist.';
      goTo('#wishlist');
    },
  });
  byId('editor').replaceChildren(form);
  showView('editor-view', 'add-wish');
  focus();
}

// ---------- routing ----------

async function route() {
  clearTimeout(searchTimer);
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  const hash = location.hash.replace(/^#/, '');

  for (const id of VIEWS) byId(id).hidden = true;
  byId('controls').hidden = true;
  byId('loading').hidden = false;
  byId('loading-text').textContent = 'Loading';
  notice(flash);
  flash = '';

  try {
    if (!hash) await loadNetwork(current, signal);
    else if (hash === 'wishlist') await loadWishlist(current, signal);
    else if (hash === 'requests') await loadRequests(current, signal);
    else if (hash === 'add-contact') await showAddContact(current, signal);
    else if (hash === 'add-wish') await showAddWish(current, signal);
    else throw new Error('This network view is unavailable.');
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    setHeading('Networking');
    updateNav('');
    showRetry(byId('loading-text'), error.message, route);
  }
}

function takeConnectorHandoff() {
  let key = '';
  try {
    key = (sessionStorage.getItem(CONNECTOR_HANDOFF_KEY) || '').trim();
    if (key) sessionStorage.removeItem(CONNECTOR_HANDOFF_KEY);
  } catch { /* storage unavailable */ }
  if (/^[0-9a-f]{64}$/.test(key)) {
    filterState.network.paths = null;
    filterState.network.mine = false;
    filterState.network.q = '';
    filterState.network.category = '';
    filterState.network.connector = { key, name: '' };
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
takeConnectorHandoff();
route();
