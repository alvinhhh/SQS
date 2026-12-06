import { afterSave, authorAvatar, button, commentThread, confirming, element, field, flair, hiddenNotice, issueLine, linkedText, pageLink, reportControl, requestJSON, sending, showMessage, submitButton, wireChrome } from './catalog-client.js';

// One page, three hashes:
//   nothing / #     open asks & offers
//   #archive        resolved and expired posts
//   #new / #new-12  composer for a new ask or offer (optionally linked to project 12)
const byId = (id) => document.getElementById(id);
const VIEWS = ['board-view', 'editor-view'];
const KIND_ORDER = ['feedback', 'intro', 'collaborator', 'offer', 'other'];
const KIND_LABELS = new Map([
  ['feedback', 'Feedback'],
  ['intro', 'Intro needed'],
  ['collaborator', 'Collaborator'],
  ['offer', 'Offer'],
  ['other', 'Other'],
]);

let shown = null;       // replaced on every route/refresh so late responses are dropped
let loading = null;
let feed = null;        // last /api/asks response
let mine = null;        // { profileUrl, projects } when reader has a catalog entry
let boardState = 'open';
let activeKind = '';
let searchQuery = '';
let mineOnly = false;
let flash = '';

const notice = (message) => showMessage(byId('notice'), message);
const kindLabel = (kind) => KIND_LABELS.get(kind) || 'Other';

function heading(title, lede = '') {
  byId('heading').textContent = title;
  showMessage(byId('lede'), lede);
  document.title = title + ' · SQS Catalog';
}

// "My page" in the nav is the nav's own (mountNav sets it from /api/me/nav).
function updateMineChrome() {
  byId('post-cta').hidden = !mine;
  byId('mine-toggle').hidden = !mine;
}

function show(view) {
  for (const id of VIEWS) byId(id).hidden = id !== view;
  byId('board-controls').hidden = view !== 'board-view';
  byId('loading').hidden = true;
  updateMineChrome();
}

function goTo(hash) {
  if (location.hash === hash || (!hash && !location.hash)) { route(); return; }
  if (hash) location.hash = hash;
  else { history.pushState(null, '', location.pathname); route(); }
}

// ---------- reusable form builder (composer & inline edit) ----------

function kindPicker(initialKind, onChange) {
  let selected = KIND_LABELS.has(initialKind) ? initialKind : 'feedback';
  const group = element('div', 'kind-picker');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Category');
  const buttons = KIND_ORDER.map((kind) => {
    const control = element('button', 'kind-option' + (kind === 'offer' ? ' is-offer' : ''), kindLabel(kind));
    control.type = 'button';
    control.dataset.kind = kind;
    control.setAttribute('aria-pressed', String(kind === selected));
    control.addEventListener('click', () => {
      if (selected === kind) return;
      selected = kind;
      for (const item of buttons) item.setAttribute('aria-pressed', String(item.dataset.kind === selected));
      if (onChange) onChange(selected);
    });
    return control;
  });
  group.append(...buttons);
  return { node: group, value: () => selected };
}

function askForm({ existing = null, projects = [], preselectedProjectId = null, submitLabel, onSubmit, onCancel }) {
  const form = element('form');
  let requestId = crypto.randomUUID();
  const bumpRequest = () => { requestId = crypto.randomUUID(); };

  form.append(element('span', 'field-label', 'Category'));
  const picker = kindPicker(existing ? existing.kind : 'feedback', bumpRequest);
  form.append(picker.node);

  const title = field(form, 'Title', element('input', 'title'));
  title.required = true;
  title.maxLength = 140;
  title.placeholder = 'Be specific so the right people spot it';
  title.value = existing ? existing.title : '';

  let projectSelect = null;
  if (projects.length) {
    projectSelect = field(form, 'Linked project (optional)', element('select'));
    const chosen = existing ? existing.projectId : preselectedProjectId;
    const noneOption = element('option', '', 'None');
    noneOption.value = '';
    noneOption.selected = !projects.some((project) => project.id === chosen);
    projectSelect.append(noneOption);
    for (const project of projects) {
      const option = element('option', '', project.title);
      option.value = String(project.id);
      option.selected = project.id === chosen;
      projectSelect.append(option);
    }
  }

  const body = field(form, 'Details', element('textarea'));
  body.required = true;
  body.maxLength = 2000;
  body.spellcheck = true;
  body.placeholder = 'Context, what would help most, or how you can help. Web addresses become clickable links.';
  body.value = existing ? existing.body : '';

  // Only regenerate requestId when form content changes, preserving it across retries on network error.
  form.addEventListener('input', bumpRequest);
  form.addEventListener('change', bumpRequest);

  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton(submitLabel), button('Cancel', onCancel));
  form.append(
    element('p', 'note', 'Plain text, up to 2,000 characters. Web addresses become links. Open posts stay active for 14 days.'),
    issue,
    actions,
  );

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!title.value.trim() || !body.value.trim()) {
      showMessage(issue, 'Add both a title and details before posting.');
      return;
    }
    const payload = {
      kind: picker.value(),
      title: title.value,
      body: body.value,
      projectId: projectSelect && projectSelect.value ? Number(projectSelect.value) : null,
    };
    await onSubmit({ form, issue, payload, requestId });
  });

  return { form, title };
}

// ---------- post cards ----------

function authorByline(ask) {
  const by = element('p', 'by');
  const name = ask.author || 'A member';
  by.append(authorAvatar(ask), ask.profileUrl ? pageLink(name, ask.profileUrl, 'who') : element('span', 'who', name));
  const role = flair(ask);
  if (role) by.append(role);
  if (ask.authorDiscord) by.append(element('span', 'handle', '@' + ask.authorDiscord));
  if (ask.you) by.append(element('span', 'you', 'You'));
  return by;
}

function statusPill(ask) {
  if (ask.resolved) return element('span', 'badge-status', 'Resolved');
  if (ask.expired) return element('span', 'badge-status', 'Expired');
  const soon = ask.daysLeft <= 2;
  return element('span', 'badge-status' + (soon ? ' is-soon' : ''), ask.daysLeft + 'd left');
}

function askCard(ask) {
  const item = element('li', 'entry row');
  const current = shown;

  function renderView() {
    const side = element('div', 'side');
    const badges = element('div', 'badges');
    badges.append(
      element('span', 'badge-kind' + (ask.kind === 'offer' ? ' is-offer' : ''), kindLabel(ask.kind)),
      statusPill(ask),
    );
    side.append(badges, authorByline(ask));

    const facts = element('div', 'facts');
    if (ask.day) facts.append(element('span', '', ask.day));
    if (ask.renewedDay) facts.append(element('span', 'renewed', 'Renewed ' + ask.renewedDay));
    const subjects = (ask.subjects || []).slice(0, 4);
    if (subjects.length) {
      const tags = element('div', 'tags');
      for (const subject of subjects) tags.append(element('span', '', subject));
      facts.append(tags);
    }
    side.append(facts);

    const main = element('div', 'main');
    main.append(element('h2', '', ask.title));
    if (ask.project) {
      const about = element('p', 'about');
      about.append('Project: ', element('span', 'project-chip', ask.project));
      main.append(about);
    }
    const body = element('p', 'ask-body');
    body.append(linkedText(ask));
    main.append(body);
    if (ask.hidden) main.append(hiddenNotice());
    if (!ask.you) main.append(reportControl('ask', ask.id));

    if (ask.you) {
      const cardIssue = issueLine();
      cardIssue.classList.add('card-issue');
      const actions = element('div', 'actions');
      const isArchived = Boolean(ask.resolved || ask.expired);

      async function quickPatch(patch, doneMessage) {
        const controls = [...actions.querySelectorAll('button')];
        for (const control of controls) control.disabled = true;
        showMessage(cardIssue);
        try {
          await requestJSON('/api/me/asks/' + ask.id, { method: 'PATCH', body: { ...patch, revision: ask.revision } });
          if (shown !== current) return;
          notice(doneMessage);
          if (await refresh() === false && item.isConnected) {
            // Saved, but the board did not redraw: never leave these buttons locked.
            showMessage(cardIssue, doneMessage + ' The board could not refresh. ');
            cardIssue.append(button('Retry', () => refresh(), 'retry'));
            for (const control of controls) control.disabled = false;
          }
        } catch (error) {
          if (shown !== current) return;
          showMessage(cardIssue, error.message);
          for (const control of controls) control.disabled = false;
        }
      }

      if (isArchived) {
        actions.append(button('Renew 14d', () => quickPatch({ renew: true }, 'Post renewed for 14 days.')));
      } else {
        actions.append(button('Mark resolved', () => quickPatch({ resolved: true }, 'Marked as resolved.')));
      }

      actions.append(
        button('Edit', renderEdit),
        button('Delete', () => confirming(
          actions,
          'Delete this post? It is removed for everyone.',
          'Delete post',
          async () => {
            await requestJSON('/api/me/asks/' + ask.id, { method: 'DELETE', body: { revision: ask.revision } });
            if (shown !== current) return;
            notice('Post deleted.');
            await refresh();
          },
          renderView,
          () => shown === current,
        )),
      );
      main.append(actions, cardIssue);
    }

    main.append(commentThread('ask', ask, false));
    item.replaceChildren(side, main);
  }

  function renderEdit() {
    const side = element('div', 'side');
    side.append(element('p', 'quiet', 'Editing your post'));
    const main = element('div', 'main');
    const { form, title } = askForm({
      existing: ask,
      projects: (mine && mine.projects) || [],
      submitLabel: 'Save changes',
      onCancel: renderView,
      onSubmit: async ({ form: editForm, issue, payload }) => {
        const saved = await sending(
          editForm,
          issue,
          () => requestJSON('/api/me/asks/' + ask.id, { method: 'PATCH', body: { ...payload, revision: ask.revision } }),
          () => shown === current,
        );
        if (!saved) return;
        notice('Post saved.');
        await afterSave(editForm, issue, refresh, 'Post saved.');
      },
    });
    main.append(form);
    item.replaceChildren(side, main);
    title.focus();
  }

  renderView();
  return item;
}

// ---------- board controls & feed ----------

// The counts are the server's, already narrowed to the other filters in use (search, Mine, the
// tab); they are shown as sent, never recounted from the page.
function paintKindPills() {
  const counts = (feed && feed.counts) || {};
  const total = Number.isFinite(Number(counts.all)) && counts.all !== undefined
    ? Number(counts.all)
    : KIND_ORDER.reduce((sum, kind) => sum + Number(counts[kind] || 0), 0);
  const host = byId('kinds');

  function pill(kind, label, count) {
    const control = element('button', 'kind-pill', label);
    control.type = 'button';
    control.setAttribute('aria-pressed', String(activeKind === kind));
    control.append(element('sup', '', String(count)));
    control.addEventListener('click', () => {
      activeKind = kind && activeKind === kind ? '' : kind;
      refresh();
    });
    return control;
  }

  host.replaceChildren(
    pill('', 'All', total),
    ...KIND_ORDER.map((kind) => pill(kind, kindLabel(kind), Number(counts[kind] || 0))),
  );
}

function paintBoard() {
  const openTab = byId('tab-open');
  const archiveTab = byId('tab-archive');
  openTab.textContent = 'Open (' + (feed.openTotal || 0) + ')';
  archiveTab.textContent = 'Archive (' + (feed.archiveTotal || 0) + ')';
  openTab.setAttribute('aria-pressed', String(boardState === 'open'));
  archiveTab.setAttribute('aria-pressed', String(boardState === 'archive'));

  const mineButton = byId('mine-toggle');
  mineButton.setAttribute('aria-pressed', String(mineOnly));

  paintKindPills();

  const onlyYouWrap = byId('only-you-wrap');
  onlyYouWrap.hidden = !feed.onlyYou;
  if (feed.onlyYou && mine && mine.profileUrl) {
    byId('only-you-link').href = mine.profileUrl;
  }

  const list = byId('list');
  list.replaceChildren(...feed.asks.map(askCard));

  const hasFilters = Boolean(activeKind || searchQuery || mineOnly);
  byId('empty').hidden = feed.asks.length > 0;
  byId('clear-filters').hidden = !hasFilters;
  byId('empty-text').textContent = hasFilters
    ? 'No posts match those filters.'
    : boardState === 'archive'
      ? 'No resolved or expired posts yet.'
      : 'No open asks or offers yet.';
}

async function showBoard(state, current, signal) {
  boardState = state;
  const query = { state: boardState };
  if (activeKind) query.kind = activeKind;
  if (searchQuery) query.q = searchQuery;
  if (mineOnly) query.mine = '1';

  const result = await requestJSON('/api/asks', { query, signal });
  if (shown !== current) return;
  feed = result;
  mine = result.mine || null;
  if (!mine && mineOnly) mineOnly = false;

  heading(
    'Asks & Offers',
    'Ask for feedback, intros, or collaborators — or offer how you can help the cohort.',
  );
  paintBoard();
  show('board-view');
}

// Re-fetches the board in place without blanking the page during search or filtering. Resolves
// false when the board could not be fetched.
async function refresh() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  try {
    await showBoard(boardState, current, signal);
    return true;
  } catch (error) {
    if (shown === current && !signal.aborted) notice(error.message);
    return false;
  }
}

// ---------- composer (#new / #new-<projectId>) ----------

async function showComposer(projectId, current, signal) {
  if (!mine) {
    const result = await requestJSON('/api/asks', { signal });
    if (shown !== current) return;
    feed = result;
    mine = result.mine || null;
  }
  if (!mine) throw new Error('You need a catalog entry of your own to post an ask or offer.');

  heading('Post an ask or offer', 'Visible to signed-in SQS members for 14 days.');
  const { form, title } = askForm({
    projects: mine.projects || [],
    preselectedProjectId: projectId,
    submitLabel: 'Post to board',
    onCancel: () => goTo(''),
    onSubmit: async ({ form: composerForm, issue, payload, requestId }) => {
      const saved = await sending(
        composerForm,
        issue,
        () => requestJSON('/api/me/asks', { method: 'POST', body: { ...payload, requestId } }),
        () => shown === current,
      );
      if (!saved) return;
      if (activeKind && activeKind !== saved.ask.kind) activeKind = '';
      if (searchQuery) {
        searchQuery = '';
        byId('q').value = '';
      }
      flash = 'Post published.';
      goTo('');
    },
  });
  byId('editor').replaceChildren(form);
  show('editor-view');
  title.focus();
}

// ---------- routing & controls ----------

byId('tab-open').addEventListener('click', () => goTo(''));
byId('tab-archive').addEventListener('click', () => goTo('#archive'));

byId('mine-toggle').addEventListener('click', () => {
  mineOnly = !mineOnly;
  refresh();
});

byId('clear-filters').addEventListener('click', () => {
  activeKind = '';
  searchQuery = '';
  mineOnly = false;
  byId('q').value = '';
  refresh();
});

let typing = null;
byId('q').addEventListener('input', (event) => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    typing = null;
    // Only the board searches; a late timer never pulls a writer back from the composer.
    if (location.hash.startsWith('#new')) return;
    const next = event.target.value.trim();
    if (next === searchQuery) return;
    searchQuery = next;
    refresh();
  }, 250);
});

async function route() {
  // A search still waiting to run belongs to the view being left.
  clearTimeout(typing);
  typing = null;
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
    if (!hash) await showBoard('open', current, signal);
    else if (hash === 'archive') await showBoard('archive', current, signal);
    else if (/^new(?:-\d{1,16})?$/.test(hash)) await showComposer(Number(hash.slice(4)) || null, current, signal);
    else throw new Error('This view is unavailable.');
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    heading('Asks & Offers');
    byId('loading-text').textContent = error.message;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
