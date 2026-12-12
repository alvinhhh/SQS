// Everything about the directory that is allowed to leave the server is produced here:
// a page of summaries for the list, and one person's full intro and contact details on request.
// Dates, the opt-out list, sync bookkeeping and other people's rankings never go out. A Discord id
// goes out in one place only: the address of that person's Discord profile, for adding them there.
// It also checks and merges the links and contact details members add to their own entries, and
// leaves out the age, school year or location of anyone who has chosen to hide it.

import { MATCH_REASONS, reasonLabels } from './match-reasons.js';
import { ROLES, flairOf, isStaffEntry } from './roles.js';

export const PAGE_SIZE = 20;
export const TOP_PEERS = 5;   // how many people the "Top 5 peers" picture names

// An intro at least this much longer than its opening is cut, and the rest is fetched on request.
const EXCERPT_MIN = 140;
const EXCERPT_MAX = 420;
const WORTH_HIDING = 80;

const isHttp = (url) => /^https?:\/\//i.test(String(url || ''));
const hasDiscordId = (student) => /^\d+$/.test(String(student.id || ''));

// Lowercase and strip accents, so "sofia" finds "Sofía".
const fold = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// A cheap fingerprint of the stored directory. The page sends it back when it asks for one person's
// details, so a position in the list can never be mistaken for someone else after an update.
export function versionOf(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

// The opening of an intro: its first paragraph. A first paragraph that is only a greeting pulls in
// the next one, and a wall of text is cut at a sentence. Returns null when the intro is short
// enough to show whole.
export function excerptOf(text) {
  const paragraphs = text.split(/\n\s*\n/);
  let out = paragraphs.shift();
  while (out.length < EXCERPT_MIN && paragraphs.length) out += '\n\n' + paragraphs.shift();
  let ellipsis = false;
  if (out.length > EXCERPT_MAX) {
    const cut = out.slice(0, EXCERPT_MAX);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('\n'));
    if (stop >= EXCERPT_MAX / 2) {
      out = cut.slice(0, stop + 1).trimEnd();
    } else {
      out = cut.slice(0, Math.max(cut.lastIndexOf(' '), EXCERPT_MAX / 2)).trimEnd();
      ellipsis = true;
    }
  }
  if (text.length - out.length < WORTH_HIDING) return null;
  return { text: out, ellipsis };
}

// ---------- age, school year and location a member has removed ----------

// What a member can remove from their own entry. A removal is permanent: the member cannot bring
// it back here, and scripts/removals.mjs deletes the words from the stored catalog for good.
export const HIDEABLE = ['age', 'grade', 'location'];
const EVERYTHING_HIDDEN = new Set(HIDEABLE);
const NOTHING_HIDDEN = new Set();
// How a set of kinds is written as one key, such as "age+location".
export const keyOf = (kinds) => HIDEABLE.filter((kind) => kinds.has(kind)).join('+');

// A member's removals as they are stored and sent: the kinds from HIDEABLE, in that order, each once.
// Returns null when nothing usable was given, so "not said" can be told apart from "nothing".
export function cleanHide(input) {
  if (!Array.isArray(input)) return null;
  return HIDEABLE.filter((kind) => input.includes(kind));
}

// Persisted removals are permanent. A malformed value cannot mean consent to
// restore details on the next read or on a later edit to unrelated fields.
export function storedHide(text) {
  try {
    const raw = JSON.parse(text);
    if (Array.isArray(raw) && raw.every(kind => typeof kind === 'string')) {
      const known = cleanHide(raw);
      if (!raw.length || known.length) return known;
    }
  } catch { /* unreadable */ }
  return [...HIDEABLE];
}

// choices: Map of Discord id -> kinds that member has removed. null means the choices could not
// be read, and then everything removable is left out for everyone: showing an age someone removed
// would be worse than leaving a few out for a moment.
function hiddenFor(choices, student) {
  if (choices === null) return EVERYTHING_HIDDEN;
  const kinds = choices && choices.get(student.id);
  return kinds && kinds.length ? new Set(kinds) : NOTHING_HIDDEN;
}

// The parts of an intro that state the age, the school year or the location are labelled when the
// intro is filed: student.cuts = { age: [[words, replacement], ...], grade: [...], location: [...] }.
// Each pair is an exact piece of the intro and what to put in its place (usually nothing). A key
// that joins kinds with "+", such as "age+location", holds the wording for when all of those are
// removed together and the separate pieces would overlap or not read right side by side.
//
// Which pieces apply when `hides` is removed, as { from, to, instead } on the intro, in order.
// Pieces for more kinds at once are placed first, and a piece that overlaps one already placed is
// left out: its words are dealt with by the wider piece. scripts/cuts.mjs checks that this never
// leaves a removed kind's words standing.
export function piecesToCut(intro, cuts, hides) {
  if (!cuts || typeof cuts !== 'object' || !hides.size) return [];
  const keys = Object.keys(cuts)
    .map((key) => ({ key, kinds: key.split('+') }))
    .filter(({ kinds }) => kinds.every((kind) => HIDEABLE.includes(kind) && hides.has(kind)))
    .sort((a, b) => b.kinds.length - a.kinds.length || HIDEABLE.indexOf(a.kinds[0]) - HIDEABLE.indexOf(b.kinds[0]));
  const placed = [];
  for (const { key } of keys) {
    for (const pair of Array.isArray(cuts[key]) ? cuts[key] : []) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0]) continue;
      const from = intro.indexOf(pair[0]);
      if (from === -1) continue;
      const to = from + pair[0].length;
      if (placed.some((other) => from < other.to && other.from < to)) continue;
      placed.push({ from, to, instead: typeof pair[1] === 'string' ? pair[1] : '', key });
    }
  }
  return placed.sort((a, b) => a.from - b.from);
}

// An intro with the labelled pieces for `hides` taken out. Where a piece goes and nothing takes
// its place, the join is tidied so no doubled space or emptied line is left. Nothing else is touched.
function cutFrom(whole, cuts, hides) {
  let out = '';
  let at = 0;
  for (const piece of piecesToCut(whole, cuts, hides)) {
    let before = out + whole.slice(at, piece.from);
    let after = whole.slice(piece.to);
    const rest = after.length;
    if (piece.instead === '') {
      if (before === '' || before.endsWith('\n')) {
        // The words opened a line: the rest of it moves up, and a line left empty goes altogether.
        after = after.replace(/^[ \t]+/, '');
        if (after === '' || after.startsWith('\n')) {
          after = after.replace(/^\n/, '');
          if (before === '' || before.endsWith('\n\n')) after = after.replace(/^\n+/, '');
        }
      } else if (/^[ \t]*(\n|$)/.test(after)) {
        // The words closed a line: no space is left hanging at its end.
        before = before.replace(/[ \t]+$/, '');
        after = after.replace(/^[ \t]+/, '');
      } else if (/[ \t]$/.test(before) && /^[ \t]/.test(after)) {
        after = after.replace(/^[ \t]+/, '');
      }
    }
    out = before + piece.instead;
    at = piece.to + (rest - after.length);
  }
  return out + whole.slice(at);
}

// Once a removal has been made permanent in the stored catalog, the words are gone from the
// intro and so are the labels that pointed at them. What can still be removed is then kept as
// whole texts instead: student.texts = { grade: '...', location: '...', 'grade+location': '...' },
// the intro as it reads with those kinds gone too.
const textKinds = (student) => HIDEABLE.filter((kind) => student.texts && typeof student.texts[kind] === 'string');

// An empty list explicitly means the field never appeared in the prose.
// A missing label gives us no safe way to remove it. The words can differ
// from the field value, for instance "junior" and "11".
export function missingLabel(student, kind) {
  return student[kind] != null && student[kind] !== '' && !Array.isArray(student.cuts?.[kind])
    && typeof student.texts?.[kind] !== 'string';
}

// The intro as other members may read it.
function introOf(student, hides) {
  for (const kind of hides) if (missingLabel(student, kind)) return '';
  let text = String(student.intro || '');
  if (hides.size && student.texts && typeof student.texts === 'object') {
    const left = new Set(textKinds(student).filter((kind) => hides.has(kind)));
    // A combination that should be there and is not: show nothing rather than the wrong text.
    if (left.size) text = typeof student.texts[keyOf(left)] === 'string' ? student.texts[keyOf(left)] : '';
  } else if (hides.size) {
    text = cutFrom(text, student.cuts, hides);
  }
  // Selected Discord messages have not been marked for redaction. Withhold those
  // portions while a privacy choice applies, including when choices cannot be read.
  if (!hides.size && !student.privateSelection && student.selectedIntro) text = [text, student.selectedIntro].filter(Boolean).join('\n\n');
  return text.trim();
}
// Which words of `words` are not in `instead`, as [{ from, to }] within `words`: the words that
// actually go when one replaces the other. Words are compared without their case or the
// punctuation around them, so "18," and "18." count as the same word.
function wordsGone(words, instead) {
  const split = (text) => {
    const found = [];
    const pattern = /\S+/g;
    let match;
    while ((match = pattern.exec(text))) {
      found.push({ from: match.index, to: match.index + match[0].length, word: match[0].toLowerCase().replace(/^[.,!?;:()]+|[.,!?;:()]+$/g, '') || match[0] });
    }
    return found;
  };
  const a = split(words);
  const b = split(instead);
  // The same words at either end stay; only the middle needs comparing.
  let head = 0;
  while (head < a.length && head < b.length && a[head].word === b[head].word) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail].word === b[b.length - 1 - tail].word) tail++;
  const left = a.slice(head, a.length - tail);
  const right = b.slice(head, b.length - tail);
  // Longest run of words the two middles share, in order; what is not on it has gone.
  const kept = new Set();
  if (left.length * right.length <= 250000) {
    const table = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        table[i][j] = left[i].word === right[j].word ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    for (let i = 0, j = 0; i < left.length && j < right.length;) {
      if (left[i].word === right[j].word) { kept.add(i); i++; j++; } else if (table[i + 1][j] >= table[i][j + 1]) i++; else j++;
    }
  }
  const spans = [];
  left.forEach((token, i) => {
    if (kept.has(i)) return;
    const last = spans[spans.length - 1];
    if (last && last.through === i - 1) { last.to = token.to; last.through = i; } else spans.push({ from: token.from, to: token.to, through: i });
  });
  return spans.map(({ from, to }) => ({ from, to }));
}

// For the viewer's own entry: where, in the intro as it is shown to them, the words stand that
// each kind they could still remove would take out. The page underlines these and offers to
// remove them. Returns [{ from, to, kind }], in order and without overlaps.
export function marksOn(student, hides) {
  const shown = introOf({ ...student, selectedIntro: undefined }, hides);
  const marks = [];
  // The words that go, without the commas and spaces around them. A piece whose replacement
  // keeps none of its words apart is marked whole.
  const add = (at, words, instead, kind) => {
    const spans = wordsGone(words, instead);
    for (const span of spans.length ? spans : [{ from: 0, to: words.length }]) {
      let from = at + span.from;
      let to = at + span.to;
      while (from < to && /[\s,]/.test(shown[from])) from++;
      while (to > from && /[\s,]/.test(shown[to - 1])) to--;
      if (to > from) marks.push({ from, to, kind });
    }
  };
  for (const kind of HIDEABLE) {
    if (hides.has(kind)) continue;
    if (student.texts && typeof student.texts === 'object') {
      // No labels left: the words are where the intro and the text without them differ.
      if (typeof student.texts[kind] === 'string') add(0, shown, student.texts[kind].trim(), kind);
    } else {
      for (const pair of (student.cuts && Array.isArray(student.cuts[kind]) && student.cuts[kind]) || []) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0]) continue;
        const at = shown.indexOf(pair[0]);
        if (at !== -1) add(at, pair[0], typeof pair[1] === 'string' ? pair[1] : '', kind);
      }
    }
  }
  // Where two kinds' words run into each other, the later mark starts where the earlier one ends.
  marks.sort((a, b) => a.from - b.from || b.to - a.to);
  const apart = [];
  let end = 0;
  for (const mark of marks) {
    let from = Math.max(mark.from, end);
    while (from < mark.to && /[\s,]/.test(shown[from])) from++;
    if (from >= mark.to) continue;
    apart.push({ from, to: mark.to, kind: mark.kind });
    end = mark.to;
  }
  return apart;
}

// What the intro would read like after each removal the viewer could still make: the sentences
// that change, so they can see the result before deciding. '' means sentences are only taken out.
function previewsOf(student, hides) {
  const sentences = (text) => text.split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
  const now = introOf({ ...student, selectedIntro: undefined }, hides);
  const before = new Set(sentences(now));
  const previews = {};
  for (const kind of HIDEABLE) {
    if (hides.has(kind)) continue;
    const then = introOf({ ...student, selectedIntro: undefined }, new Set([...hides, kind]));
    if (then === now) continue;
    const changed = sentences(then).filter((sentence) => !before.has(sentence)).slice(0, 2).join(' … ');
    previews[kind] = changed.length > 240 ? changed.slice(0, 240).trimEnd() + '…' : changed;
  }
  return previews;
}

// The marks for the whole intro and for the opening of it that the list shows.
function ownMarks(student, hides, excerpt) {
  const marks = marksOn(student, hides);
  const whole = introOf(student, hides);
  let excerptMarks;
  if (whole.startsWith(excerpt)) {
    excerptMarks = marks.filter((mark) => mark.to <= excerpt.length);
  } else {
    // The opening was put together from paragraphs with different spacing: find the words again.
    excerptMarks = [];
    let from = 0;
    for (const mark of marks) {
      const words = whole.slice(mark.from, mark.to);
      const at = excerpt.indexOf(words, from);
      if (at === -1) break;
      excerptMarks.push({ from: at, to: at + words.length, kind: mark.kind });
      from = at + words.length;
    }
  }
  return { marks, excerptMarks, previews: previewsOf(student, hides) };
}

// The same, for tools that label intros: what the intro reads like with the given kinds removed.
export const introWithout = (student, kinds) => introOf(student, new Set(kinds));

const ageOf = (student, hides) => (Number.isInteger(student.age) && !hides.has('age') ? student.age : null);
const locationOf = (student, hides) => (student.location && !hides.has('location') ? String(student.location) : null);
// A school year under the name, when an entry has one (a short text such as "11th grade").
const gradeOf = (student, hides) => (student.grade && !hides.has('grade') ? String(student.grade).slice(0, 60) : null);
// Which of the three this entry has at all, under the name or in the words of the intro.
export const hideableOn = (student) => HIDEABLE.filter((kind) => student.selectedIntro
  || (kind === 'age' && Number.isInteger(student.age)) || (kind === 'location' && Boolean(student.location))
  || (kind === 'grade' && Boolean(student.grade))
  || (student.cuts && Array.isArray(student.cuts[kind]) && student.cuts[kind].length > 0)
  || textKinds(student).includes(kind));

// Only opt in documents owned by the Worker. The CLI and the public view
// helpers also operate on editable documents, which must stay uncached.
const snapshots = new WeakMap();
export function indexSnapshot(doc) {
  if (!snapshots.has(doc)) snapshots.set(doc, null);
  return doc;
}

function rosterIndex(doc) {
  const cached = snapshots.get(doc);
  if (cached) return cached;
  const optOut = new Set(doc.optOut || []);
  const kept = (doc.students || [])
    .filter(student => student && !optOut.has(student.id) && !optOut.has(student.discord))
    .sort((a, b) => String(b.posted || '').localeCompare(String(a.posted || '')));
  const position = new Map();
  kept.forEach((student, i) => { if (!position.has(student.id)) position.set(student.id, i); });
  const channel = String(doc.source?.channelUrl || '');
  const channelUrl = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/?$/.test(channel) ? channel.replace(/\/$/, '') : null;
  const index = { kept, position, channelUrl };
  if (cached === null) snapshots.set(doc, index);
  return index;
}

function prepare(doc, viewer) {
  const index = rosterIndex(doc || {});
  const { kept, position, channelUrl } = index;
  let mine = viewer?.id ? position.get(viewer.id) ?? -1 : -1;
  const standIn = mine === -1 && Boolean(doc?.demo) && kept.length > 0;
  if (standIn) mine = 0;
  return { index, kept, mine, standIn, channelUrl };
}

function subjectTotals(kept) {
  const counts = new Map();
  for (const student of kept) {
    for (const name of student.subjects || []) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// Cache only the text that can be searched, and bind it to the exact set
// of removals. Added contact details are deliberately never indexed.
function searchable(index, at, choices) {
  const student = index.kept[at];
  const hides = hiddenFor(choices, student);
  const mask = hides.size ? HIDEABLE.reduce((n, kind, i) => n | (Number(hides.has(kind)) << i), 0) : 0;
  const records = index.search || (index.search = []);
  if (records[at]?.mask !== mask) {
    const text = fold([student.name, student.discord, locationOf(student, hides), (student.subjects || []).join(' '),
      introOf(student, hides), linksOf(student).map(link => link.label).join(' '), badgeOf(student)].join(' '));
    records[at] = { mask, text };
  }
  return records[at].text;
}

// The Discord id of the viewer's own entry, or null if they have none. This is what a member's own
// additions are stored under, so the demo stand-in does not count.
export function ownEntryId(doc, viewer) {
  const { kept, mine, standIn } = prepare(doc, viewer);
  return mine !== -1 && !standIn ? kept[mine].id : null;
}

// ---------- links and contact details members add themselves ----------

// An entry shows at most this many links in all. The links from someone's introduction come first
// and a member cannot remove them here; what they add themselves fills whatever room is left.
export const MAX_LINKS = 6;
export const MAX_ADDED_CONTACT = 5;
export const CONTACT_KINDS = ['Email', 'Instagram', 'X', 'Telegram', 'Phone', 'Other'];

const SITES = [
  [/(^|\.)github\.com$/, 'GitHub'], [/(^|\.)linkedin\.com$/, 'LinkedIn'], [/(^|\.)(x|twitter)\.com$/, 'X'],
  [/(^|\.)instagram\.com$/, 'Instagram'], [/(^|\.)(youtube\.com|youtu\.be)$/, 'YouTube'], [/(^|\.)substack\.com$/, 'Substack'],
  [/(^|\.)tiktok\.com$/, 'TikTok'], [/(^|\.)tumblr\.com$/, 'Tumblr'], [/^scholar\.google\.com$/, 'Google Scholar'],
  [/(^|\.)medium\.com$/, 'Medium'], [/(^|\.)devpost\.com$/, 'Devpost'], [/(^|\.)huggingface\.co$/, 'Hugging Face'],
  [/(^|\.)bsky\.app$/, 'Bluesky'], [/(^|\.)linktr\.ee$/, 'Linktree'],
];
// What a link is called on the page: the site's name if it is a well-known one, otherwise its address.
export function labelFor(url) {
  const host = new URL(url).hostname.toLowerCase();
  const known = SITES.find(([pattern]) => pattern.test(host));
  return known ? known[1] : host.replace(/^www\./, '');
}
function isProfileOrSite(url) {
  try {
    const at = new URL(url);
    return SITES.some(([pattern]) => pattern.test(at.hostname.toLowerCase())) || at.pathname.replace(/\/+$/, '') === '';
  } catch {
    return false;
  }
}
const linkKey = (url) => String(url).replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase();

// Checks what a member sent (or what was stored) and returns it in a known-good shape:
// { value: { links: [{ label, url }], contact: [{ label, value }] } }, or { error } saying why not.
// introLinks: the links the member's entry already has from their introduction.
// stored: the input is what was saved earlier, not what a member just sent. More links than there
// is room for (the introduction may have gained some since) are then left out, not refused.
export function cleanAdditions(input, introLinks = [], { stored = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Nothing to save.' };
  const rawLinks = Array.isArray(input.links) ? input.links : [];
  const rawContact = Array.isArray(input.contact) ? input.contact : [];
  if (!stored && rawLinks.length > MAX_LINKS) return { error: `An entry can have up to ${MAX_LINKS} links.` };
  if (rawContact.length > MAX_ADDED_CONTACT) return { error: `You can add up to ${MAX_ADDED_CONTACT} contact details.` };

  const links = [];
  for (const item of rawLinks) {
    let text = String(typeof item === 'string' ? item : (item && item.url) || '').trim();
    if (!text) continue;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = 'https://' + text;   // "example.com/me" is fine
    let url;
    try { url = new URL(text); } catch { return { error: 'That link is not a web address.' }; }
    if (!/^https?:$/.test(url.protocol) || !url.hostname.includes('.') || url.username || url.password || text.length > 300) {
      return { error: 'Links have to be ordinary web addresses, like https://example.com/you.' };
    }
    const href = url.toString();
    // A link the introduction already has is not an addition, and neither is the same link twice.
    const known = [...introLinks, ...links].some((link) => linkKey(link.url) === linkKey(href));
    if (!known) links.push({ label: labelFor(href), url: href });
  }
  const room = Math.max(0, MAX_LINKS - introLinks.length);
  if (links.length > room && stored) links.length = room;
  if (links.length > room) {
    return { error: room
      ? `An entry can have up to ${MAX_LINKS} links in all, counting the ones from your introduction. You have room for ${room}.`
      : `Your introduction already gives your entry ${introLinks.length} links, and ${MAX_LINKS} is the most an entry can have.` };
  }

  const contact = [];
  for (const item of rawContact) {
    const label = item && CONTACT_KINDS.includes(item.label) ? item.label : null;
    const value = String((item && item.value) || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!label || !value) return { error: 'Each contact detail needs a kind and a value.' };
    if (value.length > 100) return { error: 'A contact detail can be at most 100 characters.' };
    if (label === 'Email' && !/^[^\s@?&#]+@[^\s@?&#]+\.[^\s@?&#]+$/.test(value)) return { error: 'That email address does not look right.' };
    if (!contact.some((other) => other.value.toLowerCase() === value.toLowerCase())) contact.push({ label, value });
  }
  return { value: { links, contact } };
}

const NOTHING_ADDED = { links: [], contact: [] };
// What someone added, read defensively: anything stored that no longer passes the checks is
// dropped, and only as many of their links as the entry has room for are kept.
const addedBy = (extra, introLinks) => (extra && cleanAdditions(extra, introLinks, { stored: true }).value) || NOTHING_ADDED;
// The introduction's links come first and are all kept; what was added follows.
const mergeLinks = (own, added) => [...own, ...added];
const mergeContact = (own, added) => [...own, ...added.filter((item) => !own.some((other) => other.value.toLowerCase() === item.value.toLowerCase()))];

// A label the person who runs the catalog gives an entry, such as "Academy Staff". It is not a
// subject: it is never sent for matching, only shown and searchable.
const badgeOf = (student) => (typeof student.badge === 'string' ? student.badge.trim().slice(0, 40) : '');

const contactOf = (student) =>
  (student.contact || [])
    .filter((item) => item && item.value)
    .map((item) => ({ label: item.label ? String(item.label) : '', value: String(item.value) }));

// The links from someone's introduction, at most MAX_LINKS of them. When an introduction has more,
// the ones that say who the person is are kept before the rest: profiles on the well-known sites
// (GitHub, X, Instagram, LinkedIn and so on) and the front page of a site, which is usually their
// own. Pages inside a site (one project, paper or listing) go first. Order of writing is kept.
const linksOf = (student) => {
  const links = (student.links || [])
    .filter((link) => link && isHttp(link.url))
    .map((link) => ({ label: String(link.label || 'Link'), url: String(link.url) }));
  if (links.length <= MAX_LINKS) return links;
  const keep = new Set(links
    .map((link, index) => ({ index, rest: isProfileOrSite(link.url) ? 0 : 1 }))
    .sort((a, b) => a.rest - b.rest || a.index - b.index)
    .slice(0, MAX_LINKS)
    .map((entry) => entry.index));
  return links.filter((_, index) => keep.has(index));
};

// One page of the list: who matches the search, in the order asked for, as summaries.
// query: { q, subject, sort: 'you' | 'new' | 'az', page }
// choices: who hides their age or location (see hiddenFor).
// roles: who has a role (roles.js). Everyone — including Academy staff and moderators — appears in
// the main register with their role flair and is ranked like everyone else.
export function listView(doc, viewer, query = {}, choices = new Map(), roles = ROLES, ranking = null) {
  const { kept, mine, channelUrl, index } = prepare(doc, viewer);
  const { position } = index;
  const mineRanked = mine !== -1 && (ranking || kept[mine]);
  const ranked = [...new Set((mineRanked?.matches || [])
    .filter(id => position.has(id) && position.get(id) !== mine)
    .map(id => position.get(id)))];
  const canRank = ranked.length > 0;
  const asked = String(query.sort || '');
  const sort = asked === 'az' || asked === 'new' ? asked : canRank ? 'you' : 'new';
  const terms = fold(query.q).split(/\s+/).filter(Boolean).slice(0, 8);
  const subject = String(query.subject || '');
  const page = Math.max(0, Math.floor(Number(query.page) || 0));
  const start = page * PAGE_SIZE;
  const stop = start + PAGE_SIZE;
  const filtered = Boolean(subject || terms.length);
  const place = new Set(sort === 'you' ? ranked : []);
  const slice = [];
  let matched = 0;

  // For an unfiltered first page the top recommendations are usually
  // sufficient. Count the whole directory without traversing the tail.
  function consider(at) {
    if (subject && !kept[at].subjects?.includes(subject)) return;
    if (terms.length) {
      const text = searchable(index, at, choices);
      if (!terms.every(term => text.includes(term))) return;
    }
    if (matched >= start && matched < stop) slice.push(at);
    matched++;
  }
  if (mine !== -1) consider(mine);
  for (const at of place) consider(at);
  if (filtered || matched < stop) {
    if (sort === 'az') index.alphabetical ||= kept.map((_, i) => i)
      .sort((a, b) => String(kept[a].name).localeCompare(String(kept[b].name)));
    for (let i = 0; i < kept.length; i++) {
      const at = sort === 'az' ? index.alphabetical[i] : i;
      if (at !== mine && !place.has(at)) consider(at);
      if (!filtered && matched >= stop) break;
    }
  }
  if (!filtered) matched = kept.length;
  index.subjects ||= subjectTotals(kept);

  const around = {
    demo: Boolean(doc && doc.demo),
    total: kept.length,
    teamTotal: 0,
    matched,
    subjects: index.subjects,
    canRank,
    // The first five people of the viewer's own ranking, for the picture they can save of it:
    // first names and handles, and their own handle. Only when the ranking has five.
    top5: ranked.length >= TOP_PEERS ? {
      you: String(kept[mine].discord || (viewer && viewer.username) || '') || null,
      peers: ranked.slice(0, TOP_PEERS).map((index) => ({
        name: String(kept[index].name || ''),
        discord: kept[index].discord ? String(kept[index].discord) : null,
      })),
    } : null,
    listed: mine !== -1,
    sort,
    page,
    more: stop < matched,
  };
  return {
    // The Discord ids of the people on this page, for the server to look up what they added to
    // their entries. These stay on the server.
    memberIds: slice.map((index) => kept[index].id),
    teamIds: [],
    // additions: Map of Discord id -> { links, contact } that the member added themselves.
    // avatars: Map of Discord id -> the page's address for their profile picture.
    build(additions = new Map(), avatars = new Map()) {
      const one = (index) => {
        const extra = additions.get(kept[index].id);
        const entry = summary(kept[index], index, channelUrl, terms, index === mine,
          addedBy(extra, linksOf(kept[index])), Number.isInteger(extra && extra.revision) ? extra.revision : 0,
          hiddenFor(choices, kept[index]), identityOf(kept[index], roles, avatars), choices === null);
        if (sort === 'you' && viewer?.id === kept[mine].id && place.has(index)) {
          const reason = mineRanked.matchReasons?.[kept[index].id];
          if (reason !== reasonLabels.wants && MATCH_REASONS.includes(reason)) entry.matchReason = reason;
        }
        return entry;
      };
      return { ...around, entries: slice.map(one), team: [] };
    },
  };
}

// What is shown with a name wherever it appears: a role's flair, whether the person is on the
// Academy team, and the page's address for their Discord profile picture. Never the Discord ID.
function identityOf(student, roles, avatars) {
  const role = flairOf(student.id, roles);
  // Contributor is also a display badge. Only configured roles grant moderation access.
  const flair = role.flair || (badgeOf(student) === 'Contributor' ? 'Contributor' : '');
  const avatar = avatars && avatars.get(student.id);
  return {
    ...(flair ? { flair } : {}),
    ...(role.mod ? { mod: true } : {}),
    ...(isStaffEntry(student, roles) ? { staff: true } : {}),
    ...(avatar ? { avatar } : {}),
  };
}

function summary(student, index, channelUrl, terms, isViewer, added, editRevision, hides = NOTHING_HIDDEN, identity = {}, failClosed = false) {
  const intro = introOf(student, hides);
  const cut = excerptOf(intro);
  const shown = cut ? cut.text : intro;
  const links = mergeLinks(linksOf(student), added.links);
  const firstMessage = String((student.messageIds || [])[0] || '');
  const badge = badgeOf(student);
  const visible = cut && terms.length ? fold([student.name, student.discord, locationOf(student, hides), (student.subjects || []).join(' '),
    shown, links.map((link) => link.label).join(' '), badge].join(' ')) : '';
  return {
    key: index,
    name: String(student.name || ''),
    discord: student.discord ? String(student.discord) : null,
    age: ageOf(student, hides),
    ...(gradeOf(student, hides) ? { grade: gradeOf(student, hides) } : {}),
    location: locationOf(student, hides),
    subjects: (student.subjects || []).map(String),
    excerpt: shown + (cut && cut.ellipsis ? '…' : ''),
    more: Boolean(cut),
    // Something that was searched for is only in the part of the intro that is not shown yet.
    hit: Boolean(cut) && terms.some((term) => !visible.includes(term)),
    links,
    introUrl: channelUrl && /^\d+$/.test(firstMessage) ? `${channelUrl}/${firstMessage}` : null,
    // Their profile in Discord, which is where someone is added as a friend. Not on your own entry.
    profileUrl: hasDiscordId(student) && !isViewer ? `https://discord.com/users/${student.id}` : null,
    hasContact: contactOf(student).length + added.contact.length > 0,
    ...(badge ? { badge } : {}),
    ...identity,
    // Only on the viewer's own entry: what they added themselves, so they can change it, how many
    // more links there is room for, what they have removed and what they still could, and whether
    // they have messages saved from Discord (which a removal deletes).
    ...(isViewer ? {
      you: true, added, editRevision, linkRoom: Math.max(0, MAX_LINKS - links.length),
      hide: failClosed ? [] : HIDEABLE.filter((kind) => hides.has(kind)),
      canHide: hideableOn(student).filter((kind) => !hides.has(kind)),
      ...ownMarks(student, hides, shown),
      ...(student.selectedIntro ? { savedMessages: true } : {}),
    } : {}),
  };
}

// One person's full intro and contact details, fetched only when a reader asks for them.
export function detailView(doc, viewer, key, choices = new Map()) {
  const { kept } = prepare(doc, viewer);
  const student = Number.isInteger(key) ? kept[key] : null;
  if (!student) return null;
  return {
    memberId: student.id,   // for the server only
    build(extra) {
      return fullDetails(student, choices, extra);
    },
  };
}

function fullDetails(student, choices, extra) {
  return {
    intro: introOf(student, hiddenFor(choices, student)),
    contact: mergeContact(contactOf(student), addedBy(extra).contact),
  };
}

// Directory fields for bylines, indexed by the author's member ID. `identity` holds the flair,
// team and picture fields (see identityOf) that the server copies onto each byline.
export function listedMembers(doc, viewer, roles = ROLES, avatars = new Map()) {
  const index = rosterIndex(doc || {});
  const roleKey = roles.size ? JSON.stringify([...roles]) : '';
  if (index.roleKey !== roleKey) {
    index.roleKey = roleKey;
    index.byId = new Map(index.kept.map(student => [student.id, {
      name: String(student.name || ''),
      discord: String(student.discord || '').trim().replace(/^@/, '') || null,
      subjects: (student.subjects || []).map(String),
      identity: identityOf(student, roles),
    }]));
  }
  // Never attach a request's picture to a shared identity.
  const members = new Map(index.byId);
  attachAvatars(members, avatars);
  return members;
}

export function attachAvatars(members, avatars) {
  for (const [id, avatar] of avatars) {
    const member = members.get(id);
    if (member && avatar) members.set(id, { ...member, identity: { ...member.identity, avatar } });
  }
}

// A listed member's age as guests may see it, or null: never once the member removed it from their
// entry (`choices`, as from hiddenChoices; null hides every age). Whether the member chose to show
// guests their age at all is the caller's to check first.
export function ageFor(doc, memberId, choices) {
  const { kept, position } = rosterIndex(doc);
  const student = kept[position.get(memberId)];
  return student ? ageOf(student, hiddenFor(choices, student)) : null;
}

// The byline fields for one listed member's identity.
export function bylineIdentity(member) {
  const identity = (member && member.identity) || {};
  return {
    ...(identity.flair ? { authorFlair: identity.flair } : {}),
    ...(identity.mod ? { authorMod: true } : {}),
    ...(identity.staff ? { authorStaff: true } : {}),
    ...(identity.avatar ? { authorAvatar: identity.avatar } : {}),
  };
}

// Resolve profiles against the same opt-out and privacy boundary as the directory.
export function memberProfile(doc, viewer, memberId, choices, extra, roles = ROLES, avatars = new Map()) {
  const { kept, mine, channelUrl, index: roster } = prepare(doc, viewer);
  const index = roster.position.get(memberId);
  if (index == null) return null;
  const student = kept[index];
  return {
    ...summary(student, index, channelUrl, [], index === mine, addedBy(extra, linksOf(student)),
      Number(extra?.revision) || 0, hiddenFor(choices, student), identityOf(student, roles, avatars), choices === null),
    // Contact details are not part of a profile: they are given on the entry, when asked for.
    intro: introOf(student, hiddenFor(choices, student)),
  };
}

// What the viewer's own entry shows once their additions are merged in. Used to answer a save.
export function ownSummary(doc, viewer, extra, editRevision = 0) {
  const { kept, mine, standIn } = prepare(doc, viewer);
  if (mine === -1 || standIn) return null;
  const added = addedBy(extra, linksOf(kept[mine]));
  const links = mergeLinks(linksOf(kept[mine]), added.links);
  return {
    added,
    hide: cleanHide(extra && extra.hide) || [],
    editRevision,
    links,
    linkRoom: Math.max(0, MAX_LINKS - links.length),
    hasContact: contactOf(kept[mine]).length + added.contact.length > 0,
  };
}

// What the viewer could remove from their own entry: the kinds it has at all.
export function ownRemovable(doc, viewer) {
  const { kept, mine, standIn } = prepare(doc, viewer);
  return mine !== -1 && !standIn ? hideableOn(kept[mine]) : [];
}

// The links the viewer's own entry has from their introduction. These are fixed: saving additions
// can neither remove nor replace them.
export function ownIntroLinks(doc, viewer) {
  const { kept, mine, standIn } = prepare(doc, viewer);
  return mine !== -1 && !standIn ? linksOf(kept[mine]) : [];
}
