import { authorAvatar, commentLabel, element, flair, linkedText, pageLink, requestJSON, showMessage, wireChrome } from './catalog-client.js';

// Weekly Sidequest Sundays ship log:
//   #              latest compiled weekly issue
//   #YYYY-MM-DD    issue for the Monday-to-Sunday week containing that date
const byId = (id) => document.getElementById(id);
const PROFILE_URL = /^\/profile#[0-9a-f]{64}$/;
const WEEK_HASH = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID = /^[1-9]\d{0,15}$/;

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

function subjectTags(subjects) {
  if (!Array.isArray(subjects) || !subjects.length) return null;
  const row = element('div', 'tags-inline');
  for (const subject of subjects) row.append(element('span', 'tag', subject));
  return row;
}

function statCell(value, label) {
  const item = element('li', 'stat');
  item.append(element('span', 'stat-value', String(value)), element('span', 'stat-name', label));
  return item;
}

function renderStats(stats) {
  const band = byId('stats-band');
  const grid = byId('stats-grid');
  const items = [
    statCell(stats.launchCount, stats.launchCount === 1 ? 'launch' : 'launches'),
    statCell(stats.totalUpdates, stats.totalUpdates === 1 ? 'update' : 'updates'),
    statCell(stats.builderCount, stats.builderCount === 1 ? 'builder shipped' : 'builders shipped'),
  ];
  if (stats.upvoteCount > 0) items.push(statCell(stats.upvoteCount, stats.upvoteCount === 1 ? 'upvote' : 'upvotes'));
  if (stats.commentCount > 0) items.push(statCell(stats.commentCount, stats.commentCount === 1 ? 'comment' : 'comments'));
  grid.replaceChildren(...items);
  band.hidden = false;
}

function renderNav(issue, issues) {
  const nav = byId('issue-nav');
  const prev = byId('prev-issue');
  const next = byId('next-issue');
  const pickerWrap = byId('picker-wrap');
  const picker = byId('issue-picker');

  const prevHash = safeWeekHash(issue.prevWeek);
  if (prevHash) {
    prev.href = prevHash;
    prev.hidden = false;
  } else {
    prev.removeAttribute('href');
    prev.hidden = true;
  }

  const nextHash = safeWeekHash(issue.nextWeek);
  if (nextHash) {
    next.href = nextHash;
    next.hidden = false;
  } else {
    next.removeAttribute('href');
    next.hidden = true;
  }

  const list = Array.isArray(issues) ? issues : [];
  picker.replaceChildren();
  if (list.length) {
    const hasCurrent = list.some((item) => item.week === issue.week);
    if (!hasCurrent) {
      const placeholder = new Option(issue.label + ' (no entries)', '');
      placeholder.disabled = true;
      placeholder.selected = true;
      picker.append(placeholder);
    }
    for (const item of list) {
      const text = 'Issue #' + item.number + ' — ' + item.label
        + ' (' + plural(item.launchCount, 'launch', 'launches') + ', ' + plural(item.updateCount, 'update', 'updates') + ')';
      const opt = new Option(text, item.week);
      if (item.week === issue.week) opt.selected = true;
      picker.append(opt);
    }
    pickerWrap.hidden = false;
  } else {
    pickerWrap.hidden = true;
  }

  nav.hidden = prev.hidden && next.hidden && pickerWrap.hidden;
}

function renderMine(mine) {
  const myPage = byId('my-page');
  const ctaBar = byId('cta-bar');
  const ctaUpdate = byId('cta-update');
  const profileUrl = mine ? safeProfileUrl(mine.profileUrl) : null;

  if (profileUrl) {
    myPage.href = profileUrl;
    myPage.hidden = false;
    ctaUpdate.href = profileUrl;
    ctaUpdate.hidden = false;
  } else {
    myPage.removeAttribute('href');
    myPage.hidden = true;
    ctaUpdate.removeAttribute('href');
    ctaUpdate.hidden = true;
  }

  ctaBar.hidden = !mine;
}

function launchCard(launch) {
  const item = element('li', 'launch-card');
  const head = element('div', 'launch-head');
  const titleCol = element('div', 'launch-title-col');

  const heading = element('h3');
  const launchUrl = safeLaunchUrl(launch.id);
  heading.append(launchUrl ? pageLink(launch.title, launchUrl) : document.createTextNode(launch.title));
  titleCol.append(heading);

  if (launch.project) titleCol.append(element('p', 'project-badge', 'Project: ' + launch.project));
  if (launch.tagline) titleCol.append(element('p', 'tagline', launch.tagline));

  const pills = element('div', 'pills');
  const votes = Number(launch.votes || 0);
  const votePill = element('span', votes > 0 ? 'vote-pill has-votes' : 'vote-pill', '▲ ' + votes);
  votePill.setAttribute('aria-label', plural(votes, 'upvote', 'upvotes'));
  pills.append(votePill);

  const comments = Number(launch.commentCount || 0);
  const commentsUrl = comments > 0 ? safeLaunchUrl(launch.id, '-comments') : null;
  if (commentsUrl) pills.append(pageLink(commentLabel(comments), commentsUrl, 'comment-pill'));

  head.append(titleCol, pills);
  item.append(head);

  const meta = element('div', 'card-meta');
  meta.append(authorByline(launch));
  if (launch.day) meta.append(element('span', 'day', launch.day));
  item.append(meta);

  const tags = subjectTags(launch.subjects);
  if (tags) item.append(tags);

  return item;
}

function launchUpdateCard(update) {
  const item = element('li', 'update-card');
  const head = element('div', 'update-head');
  const launchUrl = safeLaunchUrl(update.launchId);
  const label = update.launchTitle || 'Launch';
  head.append(launchUrl ? pageLink(label, launchUrl, 'launch-ref') : element('span', 'launch-ref', label));
  if (update.day) head.append(element('span', 'day', update.day));
  const comments = Number(update.commentCount || 0);
  if (comments > 0 && launchUrl) head.append(pageLink(commentLabel(comments), launchUrl, 'comment-pill'));

  const sub = element('div', 'update-sub');
  sub.append(authorByline(update));

  const body = element('p', 'update-body');
  body.append(linkedText(update));

  item.append(head, sub, body);
  return item;
}

function progressUpdateCard(update) {
  const item = element('li', 'update-card');
  const head = element('div', 'update-head');
  head.append(authorByline(update));
  if (update.day) head.append(element('span', 'day', update.day));

  const body = element('p', 'update-body');
  body.append(linkedText(update));

  item.append(head, body);
  const tags = subjectTags(update.subjects);
  if (tags) item.append(tags);
  return item;
}

function builderShipCounts(builder) {
  const parts = [];
  const launches = Number(builder.launchCount || 0);
  const updates = Number(builder.updateCount || 0);
  if (launches > 0) parts.push(plural(launches, 'launch', 'launches'));
  if (updates > 0) parts.push(plural(updates, 'update', 'updates'));
  return parts.join(' · ');
}

function builderCard(builder) {
  const item = element('li', 'builder-card');
  const top = element('div', 'builder-top');
  const name = builder.author || 'A member';
  const profileUrl = safeProfileUrl(builder.profileUrl);
  top.append(authorAvatar(builder, 'large'), profileUrl ? pageLink(name, profileUrl, 'who') : element('span', 'who', name));
  const role = flair(builder);
  if (role) top.append(role);
  if (builder.you) top.append(element('span', 'you', 'You'));
  item.append(top);
  if (builder.authorDiscord) item.append(element('span', 'builder-handle', '@' + builder.authorDiscord));
  item.append(element('span', 'ship-count', builderShipCounts(builder)));
  return item;
}

function renderIssue(data) {
  const { issue, stats, launches = [], launchUpdates = [], progressUpdates = [], builders = [], issues = [], onlyYou, mine } = data;
  const hasItems = launches.length > 0 || launchUpdates.length > 0 || progressUpdates.length > 0;

  const eyebrow = byId('eyebrow');
  if (issue.number > 0) {
    eyebrow.textContent = 'SIDEQUEST SUNDAYS · ISSUE #' + issue.number;
    eyebrow.classList.add('active');
  } else {
    eyebrow.textContent = 'WEEKLY SHIP LOG';
    eyebrow.classList.remove('active');
  }

  showMessage(byId('week-range'), issue.label || '');
  byId('heading').textContent = issue.sundayLabel || 'Sunday Ship Log';
  if (issue.number > 0) {
    const ofTotal = issue.totalIssues > 1 ? 'Issue #' + issue.number + ' of ' + issue.totalIssues + ' · ' : '';
    byId('lede').textContent = ofTotal + 'Shipped during the week of ' + issue.label + '.';
    document.title = 'Issue #' + issue.number + ' · ' + issue.sundayLabel + ' · SQS Catalog';
  } else {
    byId('lede').textContent = issue.label ? 'Week of ' + issue.label + '.' : 'Every Monday-to-Sunday week of launches and progress updates.';
    document.title = 'Ship log · SQS Catalog';
  }

  renderNav(issue, issues);
  renderMine(mine);
  byId('only-you').hidden = !onlyYou;

  const emptyState = byId('empty-state');
  const launchesSection = byId('launches-section');
  const launchUpdatesSection = byId('launch-updates-section');
  const progressUpdatesSection = byId('progress-updates-section');
  const buildersSection = byId('builders-section');

  if (!hasItems) {
    byId('stats-band').hidden = true;
    launchesSection.hidden = true;
    launchUpdatesSection.hidden = true;
    progressUpdatesSection.hidden = true;
    buildersSection.hidden = true;
    byId('empty-message').textContent = issues.length
      ? 'No launches or updates were logged during ' + issue.label + '.'
      : 'Nothing has shipped in the log yet. Post a launch or a progress update to start Issue #1.';
    byId('empty-back').hidden = !issues.length;
    emptyState.hidden = false;
  } else {
    emptyState.hidden = true;
    renderStats(stats);

    launchesSection.hidden = launches.length === 0;
    if (!launchesSection.hidden) {
      byId('launches-meta').textContent = plural(launches.length, 'launch', 'launches') + ', ranked by upvotes.';
      byId('launches-list').replaceChildren(...launches.map(launchCard));
    }

    launchUpdatesSection.hidden = launchUpdates.length === 0;
    if (!launchUpdatesSection.hidden) {
      byId('launch-updates-meta').textContent = plural(launchUpdates.length, 'follow-up', 'follow-ups') + ' on existing launches.';
      byId('launch-updates-list').replaceChildren(...launchUpdates.map(launchUpdateCard));
    }

    progressUpdatesSection.hidden = progressUpdates.length === 0;
    if (!progressUpdatesSection.hidden) {
      byId('progress-updates-meta').textContent = plural(progressUpdates.length, 'note', 'notes') + ' from member profiles.';
      byId('progress-updates-list').replaceChildren(...progressUpdates.map(progressUpdateCard));
    }

    buildersSection.hidden = builders.length === 0;
    if (!buildersSection.hidden) {
      byId('builders-meta').textContent = plural(builders.length, 'member', 'members') + ' shipped this week.';
      byId('builders-list').replaceChildren(...builders.map(builderCard));
    }

    // Number visible sections sequentially (01, 02, ...) and mark the first one.
    const visible = [launchesSection, launchUpdatesSection, progressUpdatesSection, buildersSection].filter((sec) => !sec.hidden);
    visible.forEach((sec, index) => {
      sec.classList.toggle('first', index === 0);
      const num = sec.querySelector('[data-section-num]');
      if (num) num.textContent = String(index + 1).padStart(2, '0');
    });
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
  const current = shown = {};
  const hash = location.hash.slice(1);

  notice('');
  byId('issue-content').hidden = true;
  byId('error-back').hidden = true;
  byId('loading-text').textContent = 'Loading';
  byId('loading').hidden = false;

  try {
    if (hash && !WEEK_HASH.test(hash)) throw new Error('That issue date could not be read.');
    const data = hash
      ? await requestJSON('/api/sunday', { query: { week: hash }, signal })
      : await requestJSON('/api/sunday', { signal });
    if (shown !== current) return;
    renderIssue(data);
  } catch (error) {
    if (shown !== current || signal.aborted) return;
    byId('eyebrow').textContent = 'WEEKLY SHIP LOG';
    byId('eyebrow').classList.remove('active');
    showMessage(byId('week-range'), '');
    byId('heading').textContent = 'Sunday Ship Log';
    byId('lede').textContent = '';
    byId('issue-nav').hidden = true;
    byId('only-you').hidden = true;
    byId('loading-text').textContent = error.message;
    byId('error-back').hidden = !hash;
    document.title = 'Ship log · SQS Catalog';
  }
}

wireChrome(byId('theme'), byId('logout'), notice);
window.addEventListener('hashchange', route);
route();
