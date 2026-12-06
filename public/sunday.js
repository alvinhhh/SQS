import { authorAvatar, commentLabel, element, flair, linkedText, pageLink, requestJSON, showMessage, wireChrome } from './catalog-client.js';

// The Sidequest Times, a weekly edition of what members shipped (at /times; /sunday still works):
//   #              the latest edition
//   #YYYY-MM-DD    the edition for the Monday-to-Sunday week containing that date
// Upvotes on launches inside the edition read and write the exact same /api/me/launches/:id/vote
// store as /launches.
const byId = (id) => document.getElementById(id);
const PROFILE_URL = /^\/profile#[0-9a-f]{64}$/;
const WEEK_HASH = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID = /^[1-9]\d{0,15}$/;
const TITLE = 'The Sidequest Times';
const weekLabel = (issue) => (issue && (issue.weekLabel || issue.label)) || '';

let shown = null;
let loading = null;

const notice = (message) => showMessage(byId('notice'), message);
const plural = (count, singular, many) => count + ' ' + (count === 1 ? singular : many);

function safeProfileUrl(value) {
  return typeof value === 'string' && PROFILE_URL.test(value) ? value : null;
}

function safeLaunchUrl(id, suffix = '') {
  const text = String(id);
  return SAFE_ID.test(text) ? '/launches#' + text + suffix : null;
}

function safeWeekHash(value) {
  return typeof value === 'string' && WEEK_HASH.test(value) ? '#' + value : null;
}

function authorByline(entry) {
  const wrap = element('span', 'byline');
  const name = entry.author || 'A member';
  const profileUrl = safeProfileUrl(entry.profileUrl);
  wrap.append(authorAvatar(entry), profileUrl ? pageLink(name, profileUrl, 'who') : element('span', 'who', name));
  const role = flair(entry);
  if (role) wrap.append(role);
  if (entry.authorDiscord) wrap.append(element('span', 'handle', '@' + entry.authorDiscord));
  if (entry.you) wrap.append(element('span', 'you', 'You'));
  return wrap;
}

// Interactive upvote control linked directly to POST /api/me/launches/:id/vote (same store as /launches).
function voteControl(launch, canVote, onConfirmed) {
  const control = element('button', 'vote');
  control.type = 'button';
  control.disabled = !canVote || Boolean(launch.you);
  const count = element('span', 'count');
  control.append(element('span', 'caret'), count);
  function paint() {
    const votes = Number(launch.votes || 0);
    count.textContent = String(votes);
    control.setAttribute('aria-pressed', String(Boolean(launch.voted)));
    control.title = launch.you ? 'Your own launch' : !canVote ? 'Upvoting needs an entry of your own' : launch.voted ? 'Take your upvote back' : 'Upvote';
    control.setAttribute('aria-label', plural(votes, 'upvote', 'upvotes') + '. ' + control.title);
  }
  let away = false;
  control.addEventListener('click', async () => {
    if (away) return;
    away = true;
    const current = shown;
    const before = { votes: Number(launch.votes || 0), voted: Boolean(launch.voted) };
    launch.voted = !before.voted;
    launch.votes = Math.max(0, before.votes + (launch.voted ? 1 : -1));
    paint();
    try {
      const now = await requestJSON('/api/me/launches/' + launch.id + '/vote', { method: 'POST', body: { up: launch.voted } });
      launch.votes = now.votes;
      launch.voted = now.voted;
      paint();
      if (shown === current && onConfirmed) onConfirmed(control);
    } catch (error) {
      Object.assign(launch, before);
      paint();
      if (shown === current) notice(error.message || 'Could not update your upvote.');
    }
    away = false;
  });
  paint();
  return control;
}

function renderNav(issue, issues) {
  const nav = byId('issue-nav');
  const prev = byId('prev-issue');
  const next = byId('next-issue');
  const pickerWrap = byId('picker-wrap');
  const picker = byId('issue-picker');

  const prevHash = safeWeekHash(issue.prevWeek);
  if (prevHash) { prev.href = prevHash; prev.hidden = false; }
  else { prev.removeAttribute('href'); prev.hidden = true; }

  const nextHash = safeWeekHash(issue.nextWeek);
  if (nextHash) { next.href = nextHash; next.hidden = false; }
  else { next.removeAttribute('href'); next.hidden = true; }

  const list = Array.isArray(issues) ? issues : [];
  picker.replaceChildren();
  if (list.length) {
    if (!list.some((item) => item.week === issue.week)) {
      const placeholder = new Option(weekLabel(issue) + ' (nothing shipped)', '');
      placeholder.disabled = true;
      placeholder.selected = true;
      picker.append(placeholder);
    }
    for (const item of list) {
      const opt = new Option(weekLabel(item), item.week);
      if (item.week === issue.week) opt.selected = true;
      picker.append(opt);
    }
    pickerWrap.hidden = false;
  } else {
    pickerWrap.hidden = true;
  }

  nav.hidden = prev.hidden && next.hidden && pickerWrap.hidden;
}

function launchCard(launch, canVote, onConfirmed) {
  const item = element('li', 'launch-card');
  item.dataset.launchId = String(launch.id);
  item.append(voteControl(launch, canVote, onConfirmed));

  const body = element('div');
  const heading = element('h3');
  const launchUrl = safeLaunchUrl(launch.id);
  heading.append(launchUrl ? pageLink(launch.title, launchUrl) : document.createTextNode(launch.title));
  body.append(heading);

  if (launch.project) body.append(element('p', 'about', 'Project: ' + launch.project));
  if (launch.tagline) body.append(element('p', 'tagline', launch.tagline));

  const meta = element('div', 'card-meta');
  meta.append(authorByline(launch));
  if (launch.day) meta.append(element('span', 'day', launch.day));
  if (Array.isArray(launch.subjects) && launch.subjects.length) meta.append(element('span', '', launch.subjects.join(' · ')));
  const comments = Number(launch.commentCount || 0);
  const commentsUrl = comments > 0 ? safeLaunchUrl(launch.id, '-comments') : null;
  if (commentsUrl) meta.append(pageLink(commentLabel(comments), commentsUrl));
  body.append(meta);

  const ask = launch.openAsk;
  if (ask && typeof ask.title === 'string' && ask.title) {
    const line = element('p', 'open-ask', 'Open ask: ');
    line.append(pageLink(ask.title, '/asks'));
    body.append(line);
  }

  item.append(body);
  return item;
}

function launchUpdateCard(update) {
  const item = element('li', 'update-card');
  const head = element('div', 'update-head');
  const launchUrl = safeLaunchUrl(update.launchId);
  const label = update.launchTitle || 'Launch';
  head.append(launchUrl ? pageLink(label, launchUrl, 'launch-ref') : element('span', 'launch-ref', label));
  head.append(authorByline(update));
  if (update.day) head.append(element('span', 'day', update.day));
  const comments = Number(update.commentCount || 0);
  if (comments > 0 && launchUrl) head.append(pageLink(commentLabel(comments), launchUrl));

  const body = element('p', 'update-body');
  body.append(linkedText(update));
  item.append(head, body);
  return item;
}

function progressUpdateCard(update) {
  const item = element('li', 'update-card');
  const head = element('div', 'update-head');
  head.append(authorByline(update));
  if (update.day) head.append(element('span', 'day', update.day));
  const comments = Number(update.commentCount || 0);
  const pageUrl = safeProfileUrl(update.profileUrl);
  if (pageUrl) head.append(pageLink(comments > 0 ? commentLabel(comments) : 'Comment', pageUrl));
  else if (comments > 0) head.append(element('span', '', commentLabel(comments)));

  const body = element('p', 'update-body');
  body.append(linkedText(update));
  item.append(head, body);
  return item;
}

function builderShipCounts(builder) {
  const parts = [];
  const launches = Number(builder.launchCount || 0);
  const updates = Number(builder.updateCount || 0);
  if (launches > 0) parts.push(plural(launches, 'launch', 'launches'));
  if (updates > 0) parts.push(plural(updates, 'update', 'updates'));
  return parts.join(', ');
}

function builderItem(builder) {
  const item = element('li');
  const name = builder.author || 'A member';
  const profileUrl = safeProfileUrl(builder.profileUrl);
  item.append(authorAvatar(builder), profileUrl ? pageLink(name, profileUrl, 'who') : element('span', 'who', name));
  const role = flair(builder);
  if (role) item.append(role);
  item.append(element('span', 'ship-count', '(' + builderShipCounts(builder) + ')'));
  return item;
}

function renderIssue(data) {
  const { issue, stats = {}, launches = [], launchUpdates = [], progressUpdates = [], builders = [], issues = [], onlyYou, mine, canVote } = data;
  const hasItems = launches.length > 0 || launchUpdates.length > 0 || progressUpdates.length > 0;
  const label = weekLabel(issue);

  byId('heading').textContent = TITLE;
  byId('week-range').textContent = label || 'Monday to Sunday';
  const summaryParts = [];
  if (stats.launchCount) summaryParts.push(plural(stats.launchCount, 'launch', 'launches'));
  if (stats.totalUpdates) summaryParts.push(plural(stats.totalUpdates, 'update', 'updates'));
  if (stats.builderCount) summaryParts.push(plural(stats.builderCount, 'builder', 'builders'));
  byId('summary-line').textContent = summaryParts.join(' · ');
  document.title = (label ? label + ' · ' : '') + TITLE + ' · SQS Catalog';

  const writeLaunch = byId('write-launch');
  if (writeLaunch) writeLaunch.hidden = !mine;
  renderNav(issue, issues);
  byId('only-you').hidden = !onlyYou;

  const emptyState = byId('empty-state');
  const launchesSection = byId('launches-section');
  const launchUpdatesSection = byId('launch-updates-section');
  const progressUpdatesSection = byId('progress-updates-section');
  const buildersSection = byId('builders-section');

  if (!hasItems) {
    launchesSection.hidden = true;
    launchUpdatesSection.hidden = true;
    progressUpdatesSection.hidden = true;
    buildersSection.hidden = true;
    byId('empty-message').textContent = issues.length
      ? 'No launches or updates were posted during ' + label + '.'
      : 'Nothing has shipped yet. Post a launch or progress update to start the first edition.';
    byId('empty-back').hidden = !issues.length;
    emptyState.hidden = false;
  } else {
    emptyState.hidden = true;

    launchesSection.hidden = launches.length === 0;
    if (!launchesSection.hidden) {
      byId('launches-meta').textContent = plural(launches.length, 'launch', 'launches') + ', ranked by upvotes.';
      const listEl = byId('launches-list');
      const cards = new Map();
      const reorder = (focused) => {
        const ordered = [...launches].sort((a, b) => Number(b.votes || 0) - Number(a.votes || 0) || Number(b.id) - Number(a.id));
        const wasFocused = focused && document.activeElement === focused;
        listEl.replaceChildren(...ordered.map((l) => cards.get(l.id)));
        if (wasFocused) focused.focus();
      };
      for (const launch of launches) cards.set(launch.id, launchCard(launch, Boolean(canVote), reorder));
      reorder(null);
    }

    launchUpdatesSection.hidden = launchUpdates.length === 0;
    if (!launchUpdatesSection.hidden) {
      byId('launch-updates-meta').textContent = plural(launchUpdates.length, 'follow-up', 'follow-ups');
      byId('launch-updates-list').replaceChildren(...launchUpdates.map(launchUpdateCard));
    }

    progressUpdatesSection.hidden = progressUpdates.length === 0;
    if (!progressUpdatesSection.hidden) {
      byId('progress-updates-meta').textContent = plural(progressUpdates.length, 'note', 'notes');
      byId('progress-updates-list').replaceChildren(...progressUpdates.map(progressUpdateCard));
    }

    buildersSection.hidden = builders.length === 0;
    if (!buildersSection.hidden) {
      byId('builders-list').replaceChildren(...builders.map(builderItem));
    }

    const visible = [launchesSection, launchUpdatesSection, progressUpdatesSection, buildersSection].filter((sec) => !sec.hidden);
    visible.forEach((sec, index) => sec.classList.toggle('first', index === 0));
  }

  byId('loading').hidden = true;
  byId('issue-content').hidden = false;
}

byId('issue-picker').addEventListener('change', (event) => {
  const hash = safeWeekHash(event.currentTarget.value);
  if (hash) location.hash = hash;
});

async function route() {
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  const current = Symbol('times');
  shown = current;

  const rawHash = location.hash.slice(1).trim();
  const week = WEEK_HASH.test(rawHash) ? rawHash : '';

  notice('');
  byId('loading-text').textContent = 'Loading';
  byId('error-back').hidden = true;
  byId('loading').hidden = false;
  byId('issue-content').hidden = true;

  try {
    const data = await requestJSON('/api/sunday', { query: week ? { week } : undefined, signal });
    if (shown !== current) return;
    renderIssue(data);
  } catch (error) {
    if (error.name === 'AbortError' || shown !== current) return;
    byId('loading-text').textContent = error.message || 'Could not load this edition. Try again.';
    byId('error-back').hidden = !week;
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
