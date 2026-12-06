import { button, element, issueLine, pageLink, requestJSON, sending, showMessage, wireChrome } from './catalog-client.js';

const byId = (id) => document.getElementById(id);
const notice = (message) => showMessage(byId('notice'), message);
wireChrome(byId('theme'), byId('logout'), notice);

const KIND_LABELS = {
  launch: 'Launch', 'launch-update': 'Launch update', update: 'Progress update', ask: 'Ask or offer',
  comment: 'Comment', 'ask-comment': 'Comment on an ask', page: 'README', vouch: 'Vouch', playbook: 'Playbook', bounty: 'Bounty', 'post-comment': 'Comment', guest: 'Guest',
};
const REASON_LABELS = {
  spam: 'spam', harassment: 'harassment', 'personal-info': 'personal information', inappropriate: 'not appropriate', other: 'other',
};
const SERIES = [['launches', 'Launches'], ['launchUpdates', 'Launch updates'], ['progressUpdates', 'Progress updates'], ['asks', 'Asks'], ['comments', 'Comments']];
const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const safeUrl = (url) => (typeof url === 'string' && /^\/(?:launches#\d{1,16}(?:-comments)?|profile#[0-9a-f]{64}|asks)$/.test(url) ? url : null);
const title = (text) => text.charAt(0).toUpperCase() + text.slice(1);

let loaded = 0;

function figures(host, pairs) {
  host.replaceChildren(...pairs.map(([label, value]) => {
    const item = element('div');
    item.append(element('dt', '', label), element('dd', '', String(value)));
    return item;
  }));
}

function bars(host, pairs) {
  const top = Math.max(1, ...pairs.map(([, n]) => n));
  host.replaceChildren(...pairs.map(([label, n]) => {
    const item = element('li');
    const track = element('span', 'track');
    const fill = element('span', 'fill');
    fill.style.width = Math.round((n / top) * 100) + '%';
    if (!n) fill.style.minWidth = '0';
    track.append(fill);
    track.setAttribute('aria-hidden', 'true');
    item.append(element('span', '', label), track, element('span', 'n', String(n)));
    return item;
  }));
}

function activityTable(stats) {
  const table = byId('activity');
  const caption = element('caption', 'sr-only', 'Posts per week');
  const head = element('thead');
  const headRow = element('tr');
  headRow.append(element('th', '', 'Week ending'), ...SERIES.map(([, label]) => element('th', '', label)));
  head.append(headRow);
  const body = element('tbody');
  [...stats.weeks].reverse().forEach((week, back) => {
    const at = stats.weeks.length - 1 - back;
    const row = element('tr');
    row.append(element('td', '', week.label), ...SERIES.map(([name]) => element('td', '', String(stats.series[name][at]))));
    body.append(row);
  });
  table.replaceChildren(caption, head, body);
}

function paintStats(stats) {
  figures(byId('members'), [
    ['SQS members', stats.members.students], ['Academy team', stats.members.team],
    ['Shared pages', stats.members.withPages], ['Posted in the last month', stats.members.activeLastMonth],
  ]);
  activityTable(stats);
  const top = byId('top-launches');
  top.replaceChildren(...stats.topLaunches.map((launch) => {
    const item = element('li');
    item.append(pageLink(launch.title, '/launches#' + launch.id), ' by ' + launch.author + ' · ' + launch.votes + (launch.votes === 1 ? ' upvote' : ' upvotes'));
    return item;
  }));
  byId('no-launches').hidden = stats.topLaunches.length > 0;
  bars(byId('subjects'), stats.subjects);
  bars(byId('asks'), Object.entries(stats.asks.open).map(([kind, n]) => [title(kind), n]));
  byId('asks-resolved').textContent = stats.asks.resolved + ' resolved in all.';
  bars(byId('contacts'), Object.entries(stats.network.contactCategories).map(([category, n]) => [title(category), n]));
  byId('wishes').textContent = stats.network.contacts + ' contacts listed. ' + stats.network.wishesOpen + ' of ' + stats.network.wishes + ' wishlist entries still open.';
  figures(byId('radar'), [['Live “Now” statuses', stats.radar.nowCount], ['Cities', stats.radar.cityCount], ['Upcoming trips', stats.radar.tripCount]]);
  bars(byId('cities'), stats.radar.cities.map((city) => [city.city, city.totalCount]));
}

// One post in the queue or the hidden list, with the moderator's buttons.
function postItem(item, actions) {
  const li = element('li');
  const head = element('div', 'head');
  head.append(element('span', 'kind', KIND_LABELS[item.kind] || item.kind));
  if (item.author) head.append(element('span', '', 'by ' + item.author));
  if (item.count) head.append(element('span', 'count', item.count + (item.count === 1 ? ' report' : ' reports')));
  if (item.hidden) head.append(element('span', 'status', 'Hidden'));
  const url = safeUrl(item.url);
  if (url) head.append(pageLink('Open', url));
  li.append(head, element('p', 'text', item.gone ? 'This post has since been deleted.' : item.text || ''));
  if (item.reasons) {
    li.append(element('p', 'reasons', 'Reasons: ' + Object.entries(item.reasons)
      .map(([reason, n]) => (REASON_LABELS[reason] || reason) + (n > 1 ? ' ×' + n : '')).join(', ')));
  }
  if (item.notes && item.notes.length) {
    const notes = element('ul', 'notes');
    notes.append(...item.notes.map((note) => element('li', '', '“' + note + '”')));
    li.append(notes);
  }
  if (item.note) li.append(element('p', 'reasons', 'Moderator’s note: ' + item.note));
  li.append(actionBar(item, actions));
  return li;
}

function actionBar(item, actions) {
  const form = element('form', 'actions');
  const note = element('input');
  note.type = 'text';
  note.maxLength = 300;
  note.placeholder = 'Note for the log (optional)';
  note.setAttribute('aria-label', 'Note for the moderation log');
  const issue = issueLine();
  const run = (action) => async () => {
    const done = await sending(form, issue, () => requestJSON('/api/mod/actions', { method: 'POST', body: { action, kind: item.kind, id: item.id, note: note.value } }));
    if (done) {
      notice({ hide: 'Post hidden.', restore: 'Post shown again.', dismiss: 'Reports dismissed.' }[action]);
      load();
    }
  };
  form.append(note, ...actions.map(([label, action]) => button(label, run(action))), issue);
  form.addEventListener('submit', (event) => event.preventDefault());
  return form;
}

function paintModeration(result) {
  byId('moderation').hidden = false;
  const reports = byId('reports');
  reports.replaceChildren(...result.reports.map((item) => postItem(item, item.hidden
    ? [['Dismiss reports', 'dismiss'], ['Show it again', 'restore']]
    : [['Hide post', 'hide'], ['Dismiss reports', 'dismiss']])));
  if (!result.reports.length) reports.append(element('li', 'empty', 'No reports waiting.'));

  byId('hidden-section').hidden = false;
  const hidden = byId('hidden-posts');
  hidden.replaceChildren(...result.hidden.map((item) => postItem(item, [['Show it again', 'restore']])));
  if (!result.hidden.length) hidden.append(element('li', 'empty', 'Nothing is hidden.'));

  byId('log-section').hidden = false;
  const log = byId('log');
  log.replaceChildren(...result.log.map((entry) => element('li', '', when.format(entry.created) + ' · ' + entry.actor + ' '
    + { hide: 'hid', restore: 'showed again', dismiss: 'dismissed reports on', approve: 'approved', unapprove: 'took back approval of', remove: 'removed' }[entry.action] + ' a ' + (KIND_LABELS[entry.kind] || entry.kind).toLowerCase()
    + (entry.note ? ': “' + entry.note + '”' : ''))));
  if (!result.log.length) log.append(element('li', 'empty', 'No actions yet.'));
}

async function load() {
  const current = ++loaded;
  try {
    const result = await requestJSON('/api/organizer');
    if (current !== loaded) return;
    paintStats(result.stats);
    if (result.moderator && result.reports) paintModeration(result);
    byId('loading').hidden = true;
    byId('content').hidden = false;
  } catch (error) {
    if (current !== loaded) return;
    byId('loading').textContent = error.message;
  }
}

load();
