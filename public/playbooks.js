import { authorAvatar, button, commentThread, confirming, element, field, flair, hiddenNotice, issueLine, pageLink, renderTree, reportControl, requestJSON, sending, setBusy, showMessage, submitButton, wireChrome } from './catalog-client.js';

// One page, several hashes:
//   nothing / #     every playbook, newest first
//   #top            most helpful first
//   #new            write a playbook
//   #12             playbook 12 in full
//   #edit-12        change playbook 12 (its author only)
const byId = (id) => document.getElementById(id);
const VIEWS = ['board-view', 'detail-view', 'editor-view'];
const MAX_SUBJECTS = 3;

let shown = null;       // replaced on every route so late answers are dropped
let loading = null;
let sort = 'new';
let subject = '';
let searchQuery = '';
let items = [];
let next = null;
let subjects = [];
let canWrite = false;
let flash = '';

const notice = (message) => showMessage(byId('notice'), message);
const helpfulText = (count) => (count === 1 ? '1 member found this helpful' : (count || 0) + ' members found this helpful');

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
}

function goTo(hash) {
  if (location.hash === hash || (!hash && !location.hash)) { route(); return; }
  if (hash) location.hash = hash;
  else { history.pushState(null, '', location.pathname); route(); }
}

function byline(item) {
  const by = element('p', 'by');
  const name = item.author || 'A member';
  by.append(authorAvatar(item), item.profileUrl ? pageLink(name, item.profileUrl, 'who') : element('span', 'who', name));
  const role = flair(item);
  if (role) by.append(role);
  if (item.authorDiscord) by.append(element('span', 'handle', '@' + item.authorDiscord));
  if (item.you) by.append(element('span', 'you', 'You'));
  return by;
}

function sideFacts(item) {
  const side = element('div', 'side');
  side.append(byline(item));
  const facts = element('div', 'facts');
  if (item.day) facts.append(element('span', '', item.day));
  facts.append(element('span', 'count', helpfulText(item.helpful)));
  if (item.subjects && item.subjects.length) {
    const tags = element('div', 'tags');
    for (const name of item.subjects) tags.append(element('span', '', name));
    facts.append(tags);
  }
  side.append(facts);
  return side;
}

// ---------- the list ----------

function card(item) {
  const entry = element('li', 'entry row');
  const main = element('div', 'main');
  const title = element('h2');
  title.append(pageLink(item.title, '#' + item.id));
  main.append(title);
  if (item.summary) main.append(element('p', 'summary', item.summary));
  if (item.hidden) main.append(hiddenNotice());
  entry.append(sideFacts(item), main);
  return entry;
}

function paintList() {
  byId('tab-new').setAttribute('aria-pressed', String(sort === 'new'));
  byId('tab-top').setAttribute('aria-pressed', String(sort === 'top'));
  const select = byId('subject');
  if (select.options.length === 1 && subjects.length) select.append(...subjects.map((name) => new Option(name, name)));
  select.value = subject;
  byId('list').replaceChildren(...items.map(card));
  const filtered = Boolean(subject || searchQuery);
  byId('empty').hidden = items.length > 0;
  byId('clear-filters').hidden = !filtered;
  byId('empty-text').textContent = filtered ? 'No playbooks match those filters.' : 'No playbooks yet. Write the first one.';
  byId('more-row').hidden = next === null;
}

async function loadList(current, signal, more = false) {
  const query = { sort };
  if (subject) query.subject = subject;
  if (searchQuery) query.q = searchQuery;
  if (more && next !== null) query.next = String(next);
  const result = await requestJSON('/api/playbooks', { query, signal });
  if (shown !== current) return;
  items = more ? items.concat(result.playbooks) : result.playbooks;
  next = result.next;
  subjects = result.subjects || subjects;
  canWrite = Boolean(result.canWrite);
  heading('Playbooks', 'How members did it: guides to share what worked, step by step. Mark the ones that helped you.');
  paintList();
  show('board-view');
}

async function refresh(more = false) {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = shown = {};
  try {
    await loadList(current, signal, more);
  } catch (error) {
    if (shown === current && !signal.aborted) notice(error.message);
  }
}

// ---------- one playbook ----------

async function showDetail(id, current, signal) {
  const result = await requestJSON('/api/playbook', { query: { id: String(id) }, signal });
  if (shown !== current) return;
  const item = result.playbook;
  canWrite = canWrite || Boolean(item.you);
  heading(item.title, item.summary || '');
  const view = byId('detail-view');
  const main = element('div', 'main');
  main.append(pageLink('← All playbooks', '#', 'back'));
  if (item.hidden) main.append(hiddenNotice());
  const count = element('span', 'count', helpfulText(item.helpful));
  const actions = element('div', 'actions');
  const issue = issueLine();
  if (result.canMark) {
    let marked = item.marked;
    const mark = button(marked ? 'Helpful ✓' : 'Mark as helpful', async () => {
      mark.disabled = true;
      showMessage(issue);
      try {
        const saved = await requestJSON('/api/me/playbooks/' + item.id + '/helpful', { method: 'POST', body: { up: !marked } });
        if (shown !== current) return;
        marked = saved.marked;
        item.helpful = saved.helpful;
        mark.textContent = marked ? 'Helpful ✓' : 'Mark as helpful';
        mark.setAttribute('aria-pressed', String(marked));
        count.textContent = helpfulText(saved.helpful);
      } catch (error) {
        showMessage(issue, error.message);
      } finally {
        mark.disabled = false;
      }
    }, 'helpful-button');
    mark.setAttribute('aria-pressed', String(marked));
    actions.append(mark);
  }
  if (item.you) {
    actions.append(
      pageLink('Edit', '#edit-' + item.id),
      button('Delete', () => confirming(actions, 'Delete this playbook? It is removed for everyone.', 'Delete playbook', async () => {
        await requestJSON('/api/me/playbooks/' + item.id, { method: 'DELETE', body: { revision: item.revision } });
        if (shown !== current) return;
        flash = 'Playbook deleted.';
        goTo('');
      }, () => showDetail(id, current, signal), () => shown === current)),
    );
  } else {
    actions.append(reportControl('playbook', item.id));
  }
  const post = element('div', 'post');
  post.append(renderTree(item.tree));
  main.append(actions, issue, post, commentThread('playbook', item, true));
  const side = sideFacts(item);
  side.querySelector('.count').replaceWith(count);
  view.replaceChildren(side, main);
  show('detail-view');
}

// ---------- write or change a playbook ----------

function subjectPicker(chosen) {
  const picked = new Set(chosen);
  const group = element('div', 'subject-picker');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Subjects');
  const paint = () => {
    for (const control of group.children) {
      const on = picked.has(control.dataset.subject);
      control.setAttribute('aria-pressed', String(on));
      control.disabled = !on && picked.size >= MAX_SUBJECTS;
    }
  };
  for (const name of subjects) {
    const control = element('button', '', name);
    control.type = 'button';
    control.dataset.subject = name;
    control.addEventListener('click', () => {
      if (picked.has(name)) picked.delete(name);
      else if (picked.size < MAX_SUBJECTS) picked.add(name);
      paint();
      group.dispatchEvent(new Event('input', { bubbles: true }));
    });
    group.append(control);
  }
  paint();
  return { node: group, value: () => subjects.filter((name) => picked.has(name)), repaint: paint };
}

function playbookForm(existing, current) {
  const form = element('form');
  let requestId = crypto.randomUUID();
  const title = field(form, 'Title', element('input', 'title'));
  title.required = true;
  title.maxLength = 140;
  title.placeholder = 'How I got my first 100 users';
  title.value = existing ? existing.title : '';
  const summary = field(form, 'One-line summary (optional)', element('input'));
  summary.maxLength = 260;
  summary.placeholder = 'Who this is for and what they will be able to do after reading it';
  summary.value = existing ? existing.summary : '';
  const body = field(form, 'The playbook', element('textarea'));
  body.required = true;
  body.maxLength = 10000;
  body.spellcheck = true;
  body.style.minHeight = '18em';
  body.placeholder = '## Who this is for\n\n## What I did\n\n1. First step\n2. Second step\n\n## What I would do differently';
  body.value = existing ? existing.body : '';
  form.append(element('span', 'field-label', `Subjects (up to ${MAX_SUBJECTS})`));
  const picker = subjectPicker(existing ? existing.subjects : []);
  form.append(picker.node);
  form.addEventListener('input', () => { requestId = crypto.randomUUID(); });

  const issue = issueLine();
  const preview = element('div', 'post preview');
  preview.hidden = true;
  const actions = element('div', 'actions');
  actions.append(
    submitButton(existing ? 'Save playbook' : 'Publish playbook'),
    button('Preview', async () => {
      const seen = await sending(form, issue, () => requestJSON('/api/me/readme-preview', { method: 'POST', body: { readme: body.value } }), () => shown === current);
      if (!seen) return;
      setBusy(form, false);
      picker.repaint();
      preview.replaceChildren(renderTree(seen.tree));
      preview.hidden = false;
    }),
    button('Cancel', () => goTo(existing ? '#' + existing.id : '')),
  );
  form.append(
    element('p', 'note', 'Markdown, as in a README: headings, lists, tables, code, links, and pictures by their https address. Up to 10,000 characters.'),
    issue, actions, preview);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!title.value.trim() || !body.value.trim()) {
      showMessage(issue, 'Add a title and the playbook itself before publishing.');
      return;
    }
    const content = { title: title.value, summary: summary.value, body: body.value, subjects: picker.value() };
    const saved = await sending(form, issue, () => (existing
      ? requestJSON('/api/me/playbooks/' + existing.id, { method: 'PATCH', body: { ...content, revision: existing.revision } })
      : requestJSON('/api/me/playbooks', { method: 'POST', body: { ...content, requestId } })), () => shown === current);
    if (!saved) return;
    flash = existing ? 'Playbook saved.' : 'Playbook published.';
    goTo('#' + saved.playbook.id);
  });
  return { form, title };
}

async function showEditor(id, current, signal) {
  let existing = null;
  if (id) {
    const result = await requestJSON('/api/playbook', { query: { id: String(id) }, signal });
    if (shown !== current) return;
    existing = result.playbook;
    subjects = result.subjects || subjects;
    if (!existing.you) throw new Error('Only the author can change this playbook.');
  } else {
    const result = await requestJSON('/api/playbooks', { signal });
    if (shown !== current) return;
    subjects = result.subjects || subjects;
    canWrite = Boolean(result.canWrite);
    if (!canWrite) throw new Error('You need a catalog entry of your own to write a playbook.');
  }
  heading(existing ? 'Edit playbook' : 'Write a playbook', 'Seen by signed-in SQS members.');
  const { form, title } = playbookForm(existing, current);
  byId('editor').replaceChildren(form);
  show('editor-view');
  title.focus();
}

// ---------- routing and controls ----------

byId('tab-new').addEventListener('click', () => goTo(''));
byId('tab-top').addEventListener('click', () => goTo('#top'));
byId('more').addEventListener('click', () => refresh(true));
byId('subject').addEventListener('change', (event) => { subject = event.target.value; refresh(); });
byId('clear-filters').addEventListener('click', () => {
  subject = '';
  searchQuery = '';
  byId('q').value = '';
  refresh();
});
let typing = null;
byId('q').addEventListener('input', (event) => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    const words = event.target.value.trim();
    if (words === searchQuery) return;
    searchQuery = words;
    refresh();
  }, 250);
});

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
  window.scrollTo(0, 0);
  try {
    if (!hash || hash === 'top') { sort = hash || 'new'; await loadList(current, signal); }
    else if (hash === 'new') await showEditor(null, current, signal);
    else if (/^edit-\d{1,16}$/.test(hash)) await showEditor(Number(hash.slice(5)), current, signal);
    else if (/^\d{1,16}$/.test(hash)) await showDetail(Number(hash), current, signal);
    else throw new Error('This view is unavailable.');
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    heading('Playbooks');
    byId('loading-text').textContent = error.message;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
