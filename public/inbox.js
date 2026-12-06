import { avatar, element, flair, requestJSON, showMessage, showUnread, wireChrome } from './catalog-client.js';

// The member's inbox. Reading the page marks what it shows as read.
const byId = (id) => document.getElementById(id);
const notice = (message) => showMessage(byId('notice'), message);
wireChrome(byId('theme'), byId('logout'), notice);

const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
// Only addresses on this site, in the forms the server makes.
const safeUrl = (url) => (typeof url === 'string'
  && /^\/(?:launches#\d{1,16}(?:-comments)?|profile#[0-9a-f]{64}|asks|network#requests|sunday#\d{4}-\d{2}-\d{2}|playbooks#\d{1,16}|bounties#\d{1,16}|guests#(?:\d{1,16}|requests))$/.test(url) ? url : null);
const GLYPHS = { upvote: '▲', 'ask-expiring': '⏳', hidden: '!', digest: '☀', 'guest-in': '→', 'guest-reachout': '✉' };
const plural = (n, one, many) => (n === 1 ? one : n + ' ' + many);

function linked(text, url) {
  const safe = safeUrl(url);
  if (!safe) return document.createTextNode(text);
  const link = element('a', '', text);
  link.href = safe;
  return link;
}

const THINGS = new Map([
  ['launch', 'your launch'], ['launch-update', 'your launch update'], ['update', 'your progress update'], ['ask', 'your ask'],
  ['ask-comment', 'your comment'], ['comment', 'your comment'], ['page', 'your README'], ['intro', 'an intro'], ['vouch', 'your vouch'], ['playbook', 'your playbook'], ['bounty', 'your bounty'], ['post-comment', 'your comment'],
]);
const thing = (item) => THINGS.get(item.about) || 'your post';

// One sentence for a notification, as a list of text and links.
function sentence(item) {
  // The name with its flair, as in bylines elsewhere.
  const who = document.createDocumentFragment();
  who.append(item.actor ? item.actor.name : 'Someone');
  const tag = item.actor ? flair(item.actor) : null;
  if (tag) who.append(' ', tag);
  const others = item.count > 1 ? ' and ' + plural(item.count - 1, '1 more', 'more') : '';
  const target = item.title ? '“' + item.title + '”' : thing(item);
  switch (item.kind) {
    case 'comment': return [who, others + ' commented on ', linked(target, item.url)];
    case 'mention': return [who, others + ' mentioned you in a comment on ', linked(item.title ? target : 'a post', item.url)];
    case 'upvote': return item.about === 'playbook'
      ? [plural(item.count, 'A member', 'members') + ' found ', linked(target, item.url), ' helpful']
      : [plural(item.count, 'A member', 'members') + ' upvoted ', linked(target, item.url)];
    case 'intro-request': return [who, (item.meta && item.meta.offer ? ' offered you an intro to ' : ' asked you for an intro to '), linked(item.title || 'one of your contacts', item.url)];
    case 'intro-answer': return [who, (item.meta && item.meta.status === 'accepted' ? ' accepted' : ' declined') + ' your intro for ', linked(item.title || 'a contact', item.url)];
    case 'follow': return [who, others + ' started following you. ', linked(item.count > 1 ? 'See the latest' : 'See their page', item.url)];
    case 'followed-launch': return [who, ' launched ', linked(item.title ? '“' + item.title + '”' : 'something new', item.url)];
    case 'coauthor-invite': return [who, ' invited you to be named as a co-author of ', linked(item.title ? '“' + item.title + '”' : 'a launch', item.url), '. Accept or decline on the launch.'];
    case 'coauthor-answer': return [who, ' accepted your invitation to co-author ', linked(target, item.url)];
    case 'vouch': return [who, others + ' vouched for you. ', linked('See it on your page', item.url)];
    case 'bounty-offer': return [who, others + ' offered to take your bounty ', linked(target, item.url)];
    case 'bounty-taken': return [who, ' gave you the bounty ', linked(item.title ? '“' + item.title + '”' : 'a bounty', item.url)];
    case 'bounty-done': return [who, ' marked ', linked(item.title ? '“' + item.title + '”' : 'a bounty', item.url), ' done, crediting you.'];
    case 'guest-in': return ['Your guest ', linked(item.title || 'a guest', item.url), ' is in. Make their sign-in link and send it to them.'];
    case 'guest-reachout': return [(item.title || 'A guest') + ' asked to reach you. ', linked('Accept or decline', item.url), '. They see nothing about how to reach you unless you accept.'];
    case 'ask-expiring': return ['Your ask ', linked(target, item.url), ' leaves the open board within two days. Resolve it, or post it again to keep it up.'];
    case 'hidden': return ['A moderator hid ', linked(thing(item), item.url), '. Only you can see it now. Edit it, or ask a moderator on Discord.'];
    case 'digest': {
      const m = item.meta || {};
      return ['This week’s ', linked('ship log', item.url), ' is out: ' + plural(m.launches || 0, '1 launch', 'launches') + ', ' + plural(m.updates || 0, '1 update', 'updates') + ' from ' + plural(m.builders || 0, '1 builder', 'builders') + '.'];
    }
    default: return ['Something happened to ', linked(target, item.url)];
  }
}

function row(item) {
  const li = element('li', item.read ? '' : 'unread');
  const side = item.actor && item.kind !== 'upvote'
    ? avatar(item.actor.name, item.actor.authorAvatar)
    : element('span', 'glyph', GLYPHS[item.kind] || '•');
  if (!item.actor || item.kind === 'upvote') side.setAttribute('aria-hidden', 'true');
  const body = element('div');
  const what = element('p', 'what');
  what.append(...sentence(item));
  const time = element('time', '', when.format(new Date(item.created)));
  time.dateTime = new Date(item.created).toISOString();
  body.append(what, time);
  li.append(side, body);
  return li;
}

async function load() {
  try {
    const view = await requestJSON('/api/me/notifications');
    byId('loading').hidden = true;
    if (!view.canUse) { byId('no-entry').hidden = false; return; }
    byId('notices').replaceChildren(...view.notices.map(row));
    byId('empty').hidden = view.notices.length > 0;
    byId('settings').hidden = false;
    byId('digest').checked = view.digest;
    showUnread(view.unread);
    // Seeing them counts as reading them; the highlight stays until the next visit.
    const newest = view.notices.find((item) => !item.read);
    if (newest) {
      const top = Math.max(...view.notices.map((item) => item.id));
      const after = await requestJSON('/api/me/notifications', { method: 'POST', body: { read: top } });
      showUnread(after.unread);
      byId('mark-all').hidden = after.unread === 0;
    }
  } catch (error) {
    byId('loading').textContent = error.message || 'Could not load the inbox. Reload the page to try again.';
  }
}

byId('digest').addEventListener('change', async (event) => {
  const box = event.target;
  box.disabled = true;
  try {
    const after = await requestJSON('/api/me/notifications', { method: 'POST', body: { digest: box.checked } });
    box.checked = after.digest;
    notice(after.digest ? 'The weekly ship log will come to your inbox.' : 'The weekly ship log will not come to your inbox.');
  } catch (error) {
    box.checked = !box.checked;
    notice(error.message || 'Could not save that. Try again.');
  } finally {
    box.disabled = false;
  }
});

byId('mark-all').addEventListener('click', async () => {
  try {
    const after = await requestJSON('/api/me/notifications', { method: 'POST', body: { read: 'all' } });
    showUnread(after.unread);
    byId('mark-all').hidden = true;
  } catch (error) {
    notice(error.message || 'Could not mark them read. Try again.');
  }
});

load();
