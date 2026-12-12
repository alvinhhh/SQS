import { afterSave, avatar, button, confirming as confirmingWhile, element, externalLink, field, flair, hiddenNotice, issueLine, pageLink, renderTree, reportControl, requestJSON, sending as sendingWhile, setBusy, showMessage, showRetry, submitButton, updateComposer, updateItem, wireChrome } from './catalog-posts.js';

const byId = (id) => document.getElementById(id);
const MAX_PROJECTS = 12;
let profile = null;   // what the server last sent for the page being shown
let key = '';         // whose page: the part of the address after the #
let loading = null;

const notice = (message) => showMessage(byId('notice'), message);
const hasPage = result => Array.isArray(result.page?.tree) && Array.isArray(result.page?.layout);
const hasProjects = result => Array.isArray(result.projects);

// A save or a delete counts only while the page still shows what it was started from.
function sending(form, issue, work) {
  const current = profile;
  return sendingWhile(form, issue, work, () => profile === current);
}
function confirming(actions, question, label, work, restore) {
  const current = profile;
  confirmingWhile(actions, question, label, work, restore, () => profile === current);
}

const shortDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function parseIsoDay(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function formatDayRange(startDay, endDay) {
  const start = parseIsoDay(startDay);
  const end = parseIsoDay(endDay);
  if (!start || !end) return startDay && endDay ? `${startDay} – ${endDay}` : startDay || endDay || '';
  const nowYear = new Date().getUTCFullYear();
  const showYear = start.getUTCFullYear() !== nowYear || end.getUTCFullYear() !== nowYear;
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const sameMonth = sameYear && start.getUTCMonth() === end.getUTCMonth();
  if (sameMonth && start.getUTCDate() === end.getUTCDate()) return (showYear ? fullDay : shortDay).format(start);
  if (sameMonth) return `${shortDay.format(start)}–${end.getUTCDate()}${showYear ? ', ' + end.getUTCFullYear() : ''}`;
  if (sameYear) return `${shortDay.format(start)} – ${shortDay.format(end)}${showYear ? ', ' + end.getUTCFullYear() : ''}`;
  return `${fullDay.format(start)} – ${fullDay.format(end)}`;
}

// ---------- who they are ----------

function paintWho() {
  const person = profile.person;
  document.title = person.name + ' · SQS Catalog';
  byId('owner').hidden = !person.you;
  byId('name').textContent = person.name;
  byId('face').replaceChildren(avatar(person.name, person.avatar, 'huge'));
  const facts = byId('facts');
  facts.replaceChildren();
  const role = flair(person);
  if (role) facts.append(role);
  if (person.discord) facts.append(element('span', 'handle', '@' + person.discord));
  for (const fact of [person.age ? person.age + ' years old' : '', person.grade, person.location]) {
    if (fact) facts.append(element('span', '', fact));
  }
  const count = profile.networkContactCount;
  if (count > 0) {
    const netLink = pageLink(count + ' warm-intro contact' + (count === 1 ? '' : 's'), '/network');
    if (key) {
      netLink.addEventListener('click', () => {
        try { sessionStorage.setItem('sqs-network-connector', key); } catch { /* storage optional */ }
      });
    }
    facts.append(netLink);
  }
  byId('subjects').replaceChildren(...(person.subjects || []).map((subject) => element('span', '', subject)));
  const follow = followControl();
  const heading = byId('profile-name');
  heading.replaceChildren(byId('name'));
  if (follow) (follow.matches('button') ? heading : facts).append(follow);
  paintSeen();
  paintLive();
  byId('who').hidden = false;
}

// Follow or unfollow this member; on your own page, how many members follow you and how many you
// follow (only you see these).
function followControl() {
  if (typeof profile.followers === 'number') {
    const counts = element('span', 'followers', profile.followers === 1 ? '1 follower' : profile.followers + ' followers');
    const followingCount = Number(profile.followingCount);
    if (Number.isFinite(followingCount) && followingCount >= 0) {
      counts.append(' · ', followingCount > 0 ? pageLink(followingCount + ' following', '/feed#following') : '0 following');
    }
    return counts;
  }
  if (typeof profile.following !== 'boolean') return null;
  const current = profile;
  const targetKey = key;
  const control = button(profile.following ? 'Following' : 'Follow', async () => {
    if (profile !== current) return;
    notice('');
    control.disabled = true;
    try {
      const after = await requestJSON('/api/me/follows', { method: 'POST', body: { key: targetKey, follow: !current.following }, validate: result => typeof result.following === 'boolean' });
      if (profile !== current) return;
      current.following = after.following;
      control.textContent = after.following ? 'Following' : 'Follow';
      control.setAttribute('aria-pressed', String(after.following));
    } catch (error) {
      if (profile !== current) return;
      showMessage(byId('notice'), error.message || 'Could not save that. Try again.');
    } finally {
      if (profile === current) control.disabled = false;
    }
  }, 'follow');
  control.setAttribute('aria-label', 'Follow ' + current.person.name);
  control.setAttribute('aria-pressed', String(profile.following));
  control.title = 'Their posts come to your Following feed.';
  return control;
}

function paintLive() {
  const host = byId('live');
  const status = profile.status;
  const trips = profile.trips || [];
  const hasStatus = Boolean(status && (status.building || status.lookingFor || status.city || status.openToMeet));
  const hasTrips = trips.length > 0;
  if (!hasStatus && !hasTrips) {
    if (!profile.canEdit) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    host.className = 'live-edit';
    host.replaceChildren(pageLink('Update Now & trips', '/local#me'));
    host.hidden = false;
    return;
  }
  host.className = 'live';
  const nodes = [];
  const head = element('div', 'live-head');
  head.append(element('span', 'live-label', 'Now'));
  // Open to meet stands with or without a city.
  if (status && (status.city || status.openToMeet)) {
    const city = element('span', 'live-city' + (status.openToMeet ? ' open' : ''),
      [status.openToMeet ? 'Open to meet' : '', status.city || ''].filter(Boolean).join(' · '));
    head.append(city);
  }
  nodes.push(head);
  if (status && status.building) {
    const line = element('p', 'live-line');
    line.append(element('strong', '', 'Building: '), status.building);
    nodes.push(line);
  }
  if (status && status.lookingFor) {
    const line = element('p', 'live-line');
    line.append(element('strong', '', 'Looking for: '), status.lookingFor);
    nodes.push(line);
  }
  if (hasTrips) {
    const list = element('ul', 'live-trips');
    for (const trip of trips) {
      const item = element('li');
      item.append(element('strong', '', trip.city), ' · ' + formatDayRange(trip.startDay, trip.endDay));
      if (trip.note) item.append(' — ' + trip.note);
      list.append(item);
    }
    nodes.push(list);
  }
  if (profile.canEdit) {
    const edit = element('p', 'live-edit');
    edit.append(pageLink('Update Now & trips', '/local#me'));
    nodes.push(edit);
  }
  host.replaceChildren(...nodes);
  host.hidden = false;
}

// The page's own switch. Shown only to the member whose page it is.
function paintSeen() {
  const seen = byId('seen');
  seen.hidden = !profile.canEdit;
  if (seen.hidden) return;
  const choice = (value, text) => {
    const control = button(text, async () => {
      if (profile.page.visibility === value) return;
      const current = profile;
      seen.querySelectorAll('button').forEach((each) => { each.disabled = true; });
      try {
        const { page } = await requestJSON('/api/me/page', {
          method: 'POST', validate: hasPage, body: { readme: current.page.readme, visibility: value, layout: current.page.layout, revision: current.page.revision },
        });
        if (profile !== current) return;
        current.page = page;
        notice(value === 'private' ? 'Only you can see your page now.' : 'SQS members can see your page now.');
      } catch (error) {
        if (profile === current) notice(error.message);
      }
      if (profile === current) paintSeen();
    });
    control.setAttribute('aria-pressed', String(profile.page.visibility === value));
    return control;
  };
  seen.replaceChildren(element('span', '', profile.page.revision ? 'Your page is seen by' : 'Your page is visible to SQS members by default'),
    choice('sqs', 'SQS members'), choice('private', 'Only you'));
}

// ---------- the order of the page ----------

// Puts the sections in the order the page's owner chose, and gives the owner the means to change it.
function paintLayout(focus) {
  const host = byId('profile');
  const order = profile.page.layout;
  const sections = new Map([...host.querySelectorAll(':scope > section')].map((section) => [section.dataset.section, section]));
  order.forEach((name) => host.append(sections.get(name)));
  // The first section shown gets the heavy rule, as the first entry in the directory does.
  let first = true;
  order.forEach((name, place) => {
    const section = sections.get(name);
    section.classList.toggle('first', first && !section.hidden);
    if (!section.hidden) first = false;
    const controls = section.querySelector('.move');
    controls.replaceChildren();
    if (!profile.canEdit) return;
    if (place > 0) controls.append(button('Move up', () => move(name, -1)));
    if (place < order.length - 1) controls.append(button('Move down', () => move(name, 1)));
  });
  if (!focus) return;
  const again = [...sections.get(focus.name).querySelectorAll('.move button')];
  (again.find((control) => control.textContent === focus.label) || again[0])?.focus({ preventScroll: true });
}

async function move(name, by) {
  const current = profile;
  const page = current.page;
  const layout = [...page.layout];
  const from = layout.indexOf(name);
  layout.splice(from + by, 0, layout.splice(from, 1)[0]);
  document.querySelectorAll('.move button').forEach((control) => { control.disabled = true; });
  try {
    const saved = await requestJSON('/api/me/page', {
      method: 'POST', validate: hasPage, body: { readme: page.readme, visibility: page.visibility, layout, revision: page.revision },
    });
    if (profile !== current) return;
    current.page = saved.page;
    notice('');
  } catch (error) {
    if (profile === current) notice(error.message);
  }
  if (profile !== current) return;
  paintLayout({ name, label: by < 0 ? 'Move up' : 'Move down' });
  document.querySelector('[data-section="' + name + '"]').scrollIntoView({ block: 'nearest' });
}

// ---------- README ----------

function paintReadme() {
  const empty = !profile.page.tree.length;
  byId('readme-section').hidden = empty && !profile.canEdit;
  byId('readme-editor').replaceChildren();
  byId('readme').hidden = empty;
  byId('readme').replaceChildren(...(profile.page.hidden ? [hiddenNotice()] : []), renderTree(profile.page.tree),
    ...(!empty && !profile.person.you ? [reportControl('page', key)] : []));
  byId('readme-empty').hidden = !(empty && profile.canEdit);
  byId('readme-tools').replaceChildren();
  if (profile.canEdit) byId('readme-tools').append(button(empty ? 'Write a README' : 'Edit README', editReadme));
}

function editReadme() {
  const form = element('form');
  const source = field(form, 'README', element('textarea', 'source'));
  source.value = profile.page.readme;
  source.maxLength = 10000;
  source.spellcheck = false;
  const issue = issueLine();
  const preview = element('div', 'readme preview');
  preview.hidden = true;
  const actions = element('div', 'actions');
  actions.append(submitButton('Save README'), button('Preview', async () => {
    const shown = await sending(form, issue, () => requestJSON('/api/me/readme-preview', { method: 'POST', validate: result => Array.isArray(result.tree), body: { readme: source.value } }));
    if (!shown) return;
    setBusy(form, false);
    preview.replaceChildren(renderTree(shown.tree));
    preview.hidden = false;
  }), button('Cancel', paintReadme));
  form.append(
    element('p', 'note', 'Markdown, written the way a GitHub profile README is: headings, lists, tables, code, links, and pictures by their https address. Up to 10,000 characters.'),
    issue, actions, preview);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const page = profile.page;
    const saved = await sending(form, issue, () => requestJSON('/api/me/page', {
      method: 'POST', validate: hasPage, body: { readme: source.value, visibility: page.visibility, layout: page.layout, revision: page.revision },
    }));
    if (!saved) return;
    profile.page = saved.page;
    paintReadme();
    paintSeen();
    notice('README saved.');
  });
  byId('readme-editor').replaceChildren(form);
  byId('readme').hidden = true;
  byId('readme-empty').hidden = true;
  byId('readme-tools').replaceChildren();
  source.focus();
}

// ---------- projects ----------

function paintProjects() {
  const projects = profile.projects;
  byId('projects-section').hidden = !projects.length && !profile.canEdit;
  byId('project-editor').replaceChildren();
  byId('projects').replaceChildren(...projects.map(projectItem));
  byId('projects-empty').hidden = !(profile.canEdit && !projects.length);
  byId('projects-tools').replaceChildren();
  if (profile.canEdit && projects.length < MAX_PROJECTS) {
    byId('projects-tools').append(button('Add project', () => {
      byId('project-editor').replaceChildren(projectForm(null, paintProjects));
      byId('project-editor').querySelector('input').focus();
    }));
  }
}

function projectForm(project, close) {
  const form = element('form');
  const requestId = crypto.randomUUID();
  const title = field(form, 'Project', element('input'));
  title.required = true;
  title.maxLength = 120;
  title.value = project ? project.title : '';
  const description = field(form, 'What it is', element('textarea'));
  description.maxLength = 2000;
  description.value = project ? project.description : '';
  const links = field(form, 'Links, one on each line', element('textarea'));
  const originalLinks = project ? project.links.map((link) => link.url).join('\n') : '';
  links.value = originalLinks;
  links.spellcheck = false;
  const issue = issueLine();
  const actions = element('div', 'actions');
  actions.append(submitButton(project ? 'Save project' : 'Add project'), button('Cancel', close));
  form.append(element('p', 'note', 'Up to six links. A linked file keeps whatever sharing it already has.'), issue, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = { title: title.value, description: description.value };
    if (!project || links.value !== originalLinks) body.links = links.value.split('\n').map((line) => line.trim()).filter(Boolean);
    const saved = await sending(form, issue, () => (project
      ? requestJSON('/api/me/projects/' + project.id, { method: 'PATCH', validate: hasProjects, body: { ...body, revision: project.revision } })
      : requestJSON('/api/me/projects', { method: 'POST', validate: hasProjects, body: { ...body, requestId } })));
    if (!saved) return;
    profile.projects = saved.projects;
    paintProjects();
    notice(project ? 'Project saved.' : 'Project added.');
    // Launches about it carry the project's name.
    if (project) {
      const title = saved.projects.find((each) => each.id === project.id)?.title;
      for (const launch of profile.launches) if (launch.projectId === project.id && title) launch.project = title;
      paintLaunches();
    }
  });
  return form;
}

function projectItem(project) {
  const item = element('li', 'project');
  function show() {
    item.replaceChildren(element('h3', '', project.title));
    if (project.description) item.append(element('p', 'copy', project.description));
    if (project.links.length) {
      const links = element('div', 'links');
      for (const link of project.links) links.append(externalLink(link.label, link.url));
      item.append(links);
    }
    const about = profile.launches.filter((launch) => launch.projectId === project.id);
    if (about.length) {
      const line = element('p', 'about', 'Launches: ');
      about.forEach((launch, place) => line.append(place ? ', ' : '', pageLink(launch.title, '/launches#' + launch.id), ' (' + launch.day + ')'));
      item.append(line);
    }
    if (!profile.canEdit) return;
    const actions = element('div', 'actions');
    actions.append(
      pageLink('Write a launch', '/launches#new-' + project.id),
      pageLink('Post an ask', '/asks#new-' + project.id),
      button('Edit', () => { item.replaceChildren(projectForm(project, show)); item.querySelector('input').focus(); }),
      button('Delete', () => confirming(actions, 'Delete this project? Launches about it stay on your page.', 'Delete project', async () => {
        const current = profile;
        const saved = await requestJSON('/api/me/projects/' + project.id, { method: 'DELETE', validate: hasProjects, body: { revision: project.revision } });
        if (profile !== current) return;
        profile.projects = saved.projects;
        for (const launch of profile.launches) if (launch.projectId === project.id) { delete launch.projectId; delete launch.project; }
        paintProjects();
        paintLaunches();
        notice('Project deleted.');
      }, show)));
    item.append(actions);
  }
  show();
  return item;
}

// ---------- launches ----------

function paintLaunches() {
  const launches = profile.launches;
  byId('launches-section').hidden = !launches.length && !profile.canEdit;
  byId('launches').replaceChildren(...launches.map((launch) => {
    const item = element('li', 'launch');
    const title = element('h3');
    title.append(pageLink(launch.title, '/launches#' + launch.id));
    item.append(title);
    if (launch.project) item.append(element('p', 'about', 'Project: ' + launch.project));
    if (launch.tagline) item.append(element('p', 'copy', launch.tagline));
    const people = launch.coauthors || [];
    if (launch.coauthored || people.length) {
      const others = people.map((person) => person.name).filter((name) => name !== profile.person.name);
      item.append(element('p', 'with', launch.coauthored ? 'Co-authored with ' + [launch.author, ...others].join(', ') : 'With ' + others.join(', ')));
    }
    const facts = element('div', 'facts');
    facts.append(element('span', '', launch.day + (launch.updateDays ? ' (updated ' + launch.updateDays.at(-1) + ')' : '')));
    if (launch.votes) facts.append(element('span', '', launch.votes === 1 ? '1 upvote' : launch.votes + ' upvotes'));
    item.append(facts);
    return item;
  }));
  byId('launches-empty').hidden = !(profile.canEdit && !launches.length);
  byId('launches-tools').replaceChildren();
  if (profile.canEdit) byId('launches-tools').append(pageLink('Write a launch', '/launches#new'));
}

// ---------- vouches ----------

function paintVouches() {
  const section = byId('vouches-section');
  const vouches = profile.vouches || [];
  section.hidden = !vouches.length && !profile.canVouch;
  byId('vouches-empty').hidden = vouches.length > 0;
  byId('vouches').replaceChildren(...vouches.map((vouch) => {
    const item = element('li');
    item.append(avatar(vouch.author, vouch.authorAvatar));
    const body = element('div');
    const by = element('div', 'by');
    by.append(vouch.profileUrl ? pageLink(vouch.author, vouch.profileUrl, 'name') : element('span', 'name', vouch.author));
    const role = flair(vouch);
    if (role) by.append(role);
    by.append(element('span', 'day', vouch.day));
    body.append(by);
    if (vouch.hidden) body.append(hiddenNotice());
    body.append(element('p', 'text', vouch.text));
    const actions = element('div', 'actions');
    if (profile.canDismiss) {
      const current = profile;
      const issue = issueLine();
      actions.append(button('Take off my page', async () => {
        const result = await sendingWhile(actions, issue, () => requestJSON('/api/me/vouches', {
          method: 'POST', body: { id: vouch.id, dismiss: true }, validate: result => result.dismissed === true,
        }), () => current === profile);
        if (!result) return;
        current.vouches = current.vouches.filter(each => each.id !== vouch.id);
        item.remove();
        section.hidden = !current.vouches.length && !current.canVouch;
        byId('vouches-empty').hidden = current.vouches.length > 0;
      }), issue);
    }
    if (!vouch.you) actions.append(reportControl('vouch', vouch.id));
    if (actions.childNodes.length) body.append(actions);
    item.append(body);
    return item;
  }));
  paintVouchForm();
}

// The reader's own vouch for this member: write it, change it, or delete it.
function paintVouchForm() {
  const host = byId('vouch-form');
  if (!profile.canVouch) return host.replaceChildren();
  const issue = issueLine();
  const mine = (profile.vouches || []).find((vouch) => vouch.you);
  if (mine && !host.dataset.editing) {
    const actions = element('div', 'actions');
    actions.append(
      button('Change my vouch', () => { host.dataset.editing = '1'; paintVouchForm(); }),
      button('Delete my vouch', () => saveVouch(actions, issue, { remove: true })), issue);
    return host.replaceChildren(actions);
  }
  const form = element('form');
  const text = element('textarea');
  text.maxLength = 400;
  text.required = true;
  text.value = mine ? mine.text : '';
  text.placeholder = 'What is ' + profile.person.name + ' good at? What was working with them like?';
  text.setAttribute('aria-label', 'Your vouch for ' + profile.person.name);
  const actions = element('div', 'actions');
  const save = element('button', '', mine ? 'Save' : 'Vouch for ' + profile.person.name);
  save.type = 'submit';
  actions.append(save);
  if (mine) actions.append(button('Cancel', () => { delete host.dataset.editing; paintVouchForm(); }));
  form.append(text, element('p', 'quiet small', 'Up to 400 characters. It shows on their page with your name; they can take it off.'), issue, actions);
  form.addEventListener('submit', (event) => { event.preventDefault(); saveVouch(form, issue, { text: text.value }); });
  host.replaceChildren(form);
}

async function saveVouch(form, issue, body) {
  const current = profile;
  const targetKey = key;
  const { signal } = loading;
  const result = await sending(form, issue, () => requestJSON('/api/me/vouches', {
    method: 'POST', body: { key: targetKey, ...body }, validate: result => result.saved === !body.remove,
  }));
  if (!result) return;
  const message = body.remove ? 'Your vouch is deleted.' : 'Your vouch is saved.';
  // Once saved, only the read may be retried, even if this tab is offline.
  form.replaceChildren(issue);
  await afterSave(form, issue, async () => {
    if (profile !== current) return;
    const fresh = await requestJSON('/api/profile', {
      query: { key: targetKey }, signal, validate: result => Array.isArray(result.vouches),
    });
    if (profile !== current) return;
    delete byId('vouch-form').dataset.editing;
    current.vouches = fresh.vouches;
    paintVouches();
    notice(message);
  }, message);
}

// ---------- the introduction they posted in Discord, and the updates added to it since ----------
//
// As in the directory: the dates of the updates in italics above the introduction, then each
// update below it, "update #3 (12/1/26)" in italics, a plain dash, and the words.

function paintIntro() {
  const person = profile.person;
  const updates = profile.updates;
  byId('update-dates').hidden = !updates.length;
  byId('update-dates').replaceChildren(element('em', '', 'updates: ' + updates.map((update) => update.day).join(', ')));
  byId('intro').textContent = person.intro;
  byId('updates').hidden = !updates.length;
  const at = updatesAt();
  byId('updates').replaceChildren(...updates.map((update, place) => updateItem(update, place, at)));
  byId('update-editor').replaceChildren();
  byId('intro-tools').replaceChildren();
  if (profile.canEdit) byId('intro-tools').append(button('Add update', composeUpdate));
  const links = byId('links');
  links.replaceChildren(...(person.links || []).map((link) => externalLink(link.label, link.url)));
  if (/^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/.test(person.introUrl || '')) links.append(externalLink('Introduction', person.introUrl));
  if (/^https:\/\/discord\.com\/users\/\d+$/.test(person.profileUrl || '')) links.append(externalLink('Add friend on Discord', person.profileUrl));
  links.hidden = !links.childNodes.length;
}

// Where a page's updates are kept, and what happens when they change.
function updatesAt() {
  const current = profile;
  return {
    canEdit: profile.canEdit,
    path: '/api/me/updates',
    current: () => profile === current,
    changed(updates, message) { profile.updates = updates; paintIntro(); notice(message); },
  };
}

function composeUpdate() {
  const form = updateComposer(profile.updates.length + 1, '/api/me/updates', 'It shows with your introduction, here and in the directory.', paintIntro, updatesAt());
  byId('update-editor').replaceChildren(form);
  byId('intro-tools').replaceChildren();
  form.scrollIntoView({ block: 'nearest' });
  form.querySelector('textarea').focus();
}

// ---------- loading ----------

async function load() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  key = location.hash.slice(1);
  profile = null;
  delete byId('vouch-form').dataset.editing;
  byId('vouch-form').replaceChildren();
  byId('profile').hidden = true;
  byId('vouches-section').hidden = true;
  byId('who').hidden = true;
  byId('loading').hidden = false;
  byId('loading').textContent = 'Loading';
  notice('');
  if (!/^[0-9a-f]{64}$/.test(key)) {
    byId('loading').textContent = 'This profile is unavailable. Choose someone from the catalog.';
    return;
  }
  try {
    const result = await requestJSON('/api/profile', {
      query: { key }, signal,
      validate: result => result.person && hasPage(result) && hasProjects(result) && Array.isArray(result.launches) && Array.isArray(result.updates),
    });
    if (signal.aborted) return;
    profile = result;
    paintWho();
    paintReadme();
    paintProjects();
    paintLaunches();
    paintIntro();
    paintLayout();
    paintVouches();
    byId('profile').hidden = false;
    byId('loading').hidden = true;
  } catch (error) {
    if (signal.aborted) return;
    profile = null;
    byId('who').hidden = byId('profile').hidden = byId('vouches-section').hidden = true;
    showRetry(byId('loading'), error.message, load);
  }
}

wireChrome(byId('theme'), byId('logout'), notice);

window.addEventListener('hashchange', load);
load();
