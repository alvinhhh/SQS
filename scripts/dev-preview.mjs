// Local-only preview adapter: fictional records, an isolated SQLite file, no cloud credentials.
// This file is never imported by or deployed with the Cloudflare Worker.
import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker, { DIGEST_CRON } from '../worker.js';
import { ensureCatalog } from '../catalog-storage.js';
import { README_VERSION, renderReadme } from '../readme.js';
import { profileKey } from '../profile-identity.js';
import { createPlaybook, markHelpful } from '../playbooks.js';
import { changeBounty, createBounty, offerOnBounty } from '../bounties.js';
import { cosignGuest, nominateGuest, saveGuestSharing } from '../guests.js';
import { createOpening, createReachout, setInterest } from '../guest-board.js';
import { d1Adapter } from './sqlite-adapter.mjs';
import { previewBanner, previewRequestAllowed } from './preview-http.mjs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
mkdirSync('private', { recursive: true });
const sqlite = new DatabaseSync('private/preview.sqlite');
const db = d1Adapter(sqlite);
await ensureCatalog(db);

const directory = JSON.parse(readFileSync('public/demo.json', 'utf8'));
const identifiers = new Map(directory.students.map((person, index) => [person.id, String(900000000000000001n + BigInt(index))]));
directory.demo = false; // Allow editing only inside this isolated adapter.
directory.students.forEach(person => {
  person.id = identifiers.get(person.id);
  person.matches = (person.matches || []).map(id => identifiers.get(id));
});
const first = directory.students[0], second = directory.students[1];
// A sentinel prevents sample content from being restored after you delete it in the preview.
sqlite.exec('CREATE TABLE IF NOT EXISTS preview_seed (version INTEGER PRIMARY KEY)');
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 2').get()) {
  const readme = [
    '<h1 align="center">Making neural networks a little less mysterious</h1>',
    '<p align="center"><img src="https://img.shields.io/badge/status-building-ffe500" alt="status: building"> <img src="https://img.shields.io/badge/ask%20me-interpretability-0c0c0b" alt="ask me about interpretability"></p>',
    '',
    'I’m building a **small, visual guide** to what happens inside a neural network. The goal: help someone understand a feature *before* they have to read the paper.',
    '',
    '## Right now',
    '',
    '- [x] Reproduce the toy-model experiment',
    '- [x] First interactive prototype',
    '- [ ] A diagram a first-timer can follow',
    '',
    '| When | What |',
    '| --- | --- |',
    '| Mondays | Paper-reading group |',
    '| Weekends | Diagrams, then more diagrams |',
    '',
    '> Ask me too many questions. I like them.',
    '',
    '```python',
    'feature = trace(model, "curve detector")',
    '```',
  ].join('\n');
  sqlite.prepare('INSERT OR REPLACE INTO member_pages (member_id, readme, tree, rendered, visibility) VALUES (?, ?, ?, ?, ?)')
    .run(first.id, readme, JSON.stringify(renderReadme(readme).tree), README_VERSION, 'sqs');
  const project = sqlite.prepare('INSERT OR IGNORE INTO member_projects (member_id, request_id, title, description, links) VALUES (?, ?, ?, ?, ?)');
  const guide = project.run(first.id, 'preview-guide', 'A visual guide to features', 'Follow a single feature from input to output, step by step.', JSON.stringify([{ label: 'GitHub', url: 'https://github.com/' }, { label: 'Google Docs', url: 'https://docs.google.com/' }])).lastInsertRowid;
  project.run(first.id, 'preview-group', 'Paper-reading group', 'One paper a week, and nobody has to pretend they understood it.', '[]');
  const sky = project.run(second.id, 'preview-sky', 'A backyard window into space', 'A low-cost astrophotography setup, built and documented one clear night at a time.', JSON.stringify([{ label: 'Google Drive', url: 'https://drive.google.com/' }])).lastInsertRowid;
  const note = sqlite.prepare('INSERT OR IGNORE INTO profile_updates (member_id, request_id, day, body) VALUES (?, ?, ?, ?)');
  note.run(first.id, 'preview-group-note', '11/20/26', 'Started a paper-reading group. Looking for people who like asking too many questions!');
  note.run(first.id, 'preview-first', '11/25/26', 'First milestone: reproduced the toy-model experiment! I can now track a feature through the network instead of guessing what it means.\n\nNotes: https://docs.google.com/');
  note.run(second.id, 'preview-space', '11/27/26', 'Finally got a clear night. The new mount is much steadier.');
  note.run(first.id, 'preview-latest', '11/28/26', 'The first interactive prototype is ready for feedback. Demo and code: https://github.com/');
  sqlite.prepare('INSERT INTO preview_seed VALUES (2)').run();
}
// Launches came later than the rest of the sample content, so they are seeded on their own.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 3').get()) {
  const projectId = (member, requestId) => sqlite.prepare('SELECT id FROM member_projects WHERE member_id = ? AND request_id = ?').get(member, requestId)?.id ?? null;
  const launch = sqlite.prepare('INSERT OR IGNORE INTO member_launches (member_id, request_id, day, title, tagline, body, tree, rendered, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const post = (member, requestId, day, title, tagline, lines, project) => {
    const body = lines.join('\n');
    launch.run(member, requestId, day, title, tagline, body, JSON.stringify(renderReadme(body).tree), README_VERSION, project);
  };
  post(second.id, 'preview-launch-sky', '11/27/26', 'Backyard Window: deep-sky photos for under $300',
    'A parts list, a build log and the first clear-night results.', [
      'I wanted to photograph a galaxy without a telescope that costs more than a car. This is what it took.',
      '',
      '## What it is',
      '',
      'A used DSLR, a 3D-printed tracking mount and a lot of patience. Everything is documented so you can build one too.',
      '',
      '| Part | Cost |',
      '| --- | --- |',
      '| Used camera body | $140 |',
      '| Lens | $90 |',
      '| Mount, printed | $35 |',
      '',
      '## What I need',
      '',
      '- Someone who knows stepper motors',
      '- Dark-sky spots within an hour of the city',
    ], projectId(second.id, 'preview-sky'));
  post(first.id, 'preview-launch-guide', '11/28/26', 'Feature Tracer: watch one idea move through a neural network',
    'An interactive guide for people who have not read the paper yet.', [
      '<p align="center"><img src="https://img.shields.io/badge/prototype-live-ffe500" alt="prototype: live"></p>',
      '',
      'Most explanations of what happens inside a neural network start with the maths. This one starts with **one feature** and follows it from the input to the answer.',
      '',
      '## What you can do with it',
      '',
      '1. Pick a feature, such as a curve detector.',
      '2. Step through the layers and see what changes.',
      '3. Break it on purpose and watch what the model gets wrong.',
      '',
      '```python',
      'feature = trace(model, "curve detector")',
      'feature.step()',
      '```',
      '',
      '## The ask',
      '',
      'Try it and tell me where you got lost. [Code and demo](https://github.com/). I am also looking for one person to help with the diagrams.',
    ], projectId(first.id, 'preview-guide'));
  sqlite.prepare('INSERT INTO preview_seed VALUES (3)').run();
}

// And later still: a launch with a video in it, an update to a launch, and some upvotes.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 4').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const body = [
    'My robots fall over. This one fell over slightly later than the others, so I am calling it a launch.',
    '',
    'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    '',
    '## What changed',
    '',
    '- A lower centre of mass',
    '- Embedded Rust instead of the Arduino sketch',
    '- Feet that are, technically, feet',
    '',
    'If you know anything about gait control, I would like to ask you too many questions.',
  ].join('\n');
  sqlite.prepare('INSERT OR IGNORE INTO member_launches (member_id, request_id, day, title, tagline, body, tree, rendered) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(fourth.id, 'preview-launch-walker', '11/29/26', 'Walker Mk IV: it takes six steps now', 'A small walking robot, and a video of it not falling over.',
      body, JSON.stringify(renderReadme(body, { videos: true }).tree), README_VERSION);
  const launchId = (member, requestId) => sqlite.prepare('SELECT id FROM member_launches WHERE member_id = ? AND request_id = ?').get(member, requestId)?.id;
  const sky = launchId(second.id, 'preview-launch-sky'), guide = launchId(first.id, 'preview-launch-guide'), walker = launchId(fourth.id, 'preview-launch-walker');
  if (sky) {
    sqlite.prepare('INSERT OR IGNORE INTO launch_updates (launch_id, member_id, request_id, day, body) VALUES (?, ?, ?, ?, ?)')
      .run(sky, second.id, 'preview-launch-sky-note', '11/29/26', 'Two people asked for the mount files, so they are up now: https://drive.google.com/');
  }
  const vote = sqlite.prepare('INSERT OR IGNORE INTO launch_votes (launch_id, member_id) VALUES (?, ?)');
  for (const [launch, voters] of [[sky, [first, third, fourth]], [guide, [second, third]], [walker, [second]]]) {
    if (launch) for (const voter of voters) vote.run(launch, voter.id);
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (4)').run();
}

// Warm-intro network: sample contacts (including shared connectors), wishlists, and an intro request.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 5').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const contact = sqlite.prepare(
    'INSERT OR IGNORE INTO network_contacts (member_id, request_id, day, name, handle, org, role, category, warmth, url, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  contact.run(second.id, 'preview-net-1', '12/1/26', 'Elena Vance', 'elenavance', 'Northstar Ventures', 'Seed Partner', 'investor', 'close', 'https://x.com/elenavance', 'Advised my robotics club and backs technical student founders in AI + hardware.');
  contact.run(fourth.id, 'preview-net-2', '12/2/26', 'Elena Vance', 'elenavance', 'Northstar Ventures', 'Seed Partner', 'investor', 'warm', 'https://x.com/elenavance', 'Met at a hardware demo night; super responsive to crisp prototypes.');
  contact.run(third.id, 'preview-net-3', '12/2/26', 'Kenji Sato', 'kenjisato', 'Anthropic', 'Research Scientist', 'researcher', 'close', 'https://x.com/kenjisato', 'Worked on mech interp tooling together last summer. Loves clean visualizers.');
  contact.run(first.id, 'preview-net-4', '12/3/26', 'Devon Brooks', 'devonb', 'Foundry Labs', 'Co-founder & CTO', 'founder', 'warm', '', 'Built embedded Rust firmware from scratch; happy to jam with folks doing robotics.');
  contact.run(fourth.id, 'preview-net-5', '12/3/26', 'Nadia Patel', 'nadiapatel', 'Orbital Optics', 'Lead Mechanical Engineer', 'engineer', 'close', '', 'Former mentor on precision mounts and stepper drive control.');

  const wish = sqlite.prepare(
    'INSERT OR IGNORE INTO network_wishlist (member_id, request_id, day, target, handle, org, category, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  wish.run(first.id, 'preview-wish-1', '12/2/26', 'Interpretability researcher', 'kenjisato', 'Anthropic', 'researcher', 'Want candid feedback on my Feature Tracer diagrams before demo day.');
  wish.run(second.id, 'preview-wish-2', '12/3/26', 'Stepper motor / precision mount engineer', '', 'Orbital Optics', 'engineer', 'Trying to cut tracking backlash on the $300 astrophotography rig.');
  wish.run(third.id, 'preview-wish-3', '12/4/26', 'Elena Vance', 'elenavance', 'Northstar Ventures', 'investor', 'Exploring summer grants and early feedback for our developer tools sidequest.');

  const elenaId = sqlite.prepare('SELECT id FROM network_contacts WHERE member_id = ? AND request_id = ?').get(second.id, 'preview-net-1')?.id;
  const devonId = sqlite.prepare('SELECT id FROM network_contacts WHERE member_id = ? AND request_id = ?').get(first.id, 'preview-net-4')?.id;
  const intro = sqlite.prepare(
    'INSERT OR IGNORE INTO intro_requests (request_id, day, updated_day, requester_id, connector_id, initiated_by, contact_id, wishlist_id, target_label, blurb, status, response_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  if (devonId) {
    intro.run('preview-intro-1', '12/4/26', '12/4/26', fourth.id, first.id, 'requester', devonId, null,
      'Devon Brooks @devonb — Co-founder & CTO @ Foundry Labs',
      'Hey! I am moving Walker Mk IV onto embedded Rust and would love 15 minutes with Devon on real-time motor loops. Happy to send a 2-sentence forwardable blurb + demo video.',
      'pending', '');
  }
  if (elenaId) {
    intro.run('preview-intro-2', '12/3/26', '12/4/26', first.id, second.id, 'requester', elenaId, null,
      'Elena Vance @elenavance — Seed Partner @ Northstar Ventures',
      'Would love to share Feature Tracer with Elena — we have 400 students using the interactive walkthrough and would appreciate her take on developer education tools.',
      'accepted', 'Happy to intro! DM me your email on Discord and I will send the double opt-in note tonight.');
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (5)').run();
}

// And later still: sample asks & offers with a couple of replies and one resolved post.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 6').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const projectId = (member, requestId) => sqlite.prepare('SELECT id FROM member_projects WHERE member_id = ? AND request_id = ?').get(member, requestId)?.id ?? null;
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const insertAsk = sqlite.prepare(
    'INSERT OR IGNORE INTO member_asks (member_id, request_id, day, created, expires, kind, title, body, project_id, resolved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insertAsk.run(
    first.id, 'preview-ask-feedback', '12/4/26', now - 2 * dayMs, now + 12 * dayMs, 'feedback',
    'Roast the onboarding flow on Feature Tracer',
    'I rewrote the first two interactive steps so you do not need to read the paper first. Looking for 2–3 people to click through and tell me the exact spot where it stops making sense.\n\nDemo: https://github.com/',
    projectId(first.id, 'preview-guide'), 0
  );
  insertAsk.run(
    second.id, 'preview-ask-collab', '12/3/26', now - 3 * dayMs, now + 11 * dayMs, 'collaborator',
    'Looking for someone who knows stepper drivers for a $35 star tracker',
    'The printed mount works, but the stepper hums at low speeds and blurs exposures past 45 seconds. Would love to pair for an hour with anyone who has tuned TMC2209 microstepping.',
    projectId(second.id, 'preview-sky'), 0
  );
  insertAsk.run(
    third.id, 'preview-ask-offer', '12/5/26', now - dayMs, now + 13 * dayMs, 'offer',
    'Happy to review cold emails, demo scripts, or 60-second pitch videos',
    'I have spent the last year editing launch videos and founder decks. Drop a link in the thread or DM me and I will leave concrete notes within a day.',
    null, 0
  );
  insertAsk.run(
    fourth.id, 'preview-ask-intro', '12/5/26', now - dayMs, now + 13 * dayMs, 'intro',
    'Intro to anyone building small quadrupeds or legged robotics in Rust',
    'Walker Mk IV takes six steps now, and I want to compare notes on actuator backlash and cheap IMUs with someone who has shipped hardware.',
    null, 0
  );
  insertAsk.run(
    first.id, 'preview-ask-resolved', '11/28/26', now - 7 * dayMs, now + 7 * dayMs, 'other',
    'Found a venue for Sunday study session — thanks everyone',
    'We booked a quiet room near the library. Marking this closed so it stays out of the active board.',
    projectId(first.id, 'preview-group'), 1
  );
  const feedbackAskId = sqlite.prepare('SELECT id FROM member_asks WHERE member_id = ? AND request_id = ?').get(first.id, 'preview-ask-feedback')?.id;
  if (feedbackAskId) {
    sqlite.prepare('INSERT OR IGNORE INTO ask_comments (ask_id, member_id, request_id, username, body, created) VALUES (?, ?, ?, ?, ?, ?)')
      .run(feedbackAskId, second.id, 'preview-ask-comment-1', second.discord, 'Tried step 1 — the color scale makes total sense, though I missed the reset button at first.', now - dayMs);
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (6)').run();
}

// And later still: sample live "Now" statuses, current cities, and overlapping upcoming trips.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 7').get()) {
  const [third, fourth, fifth] = [directory.students[2], directory.students[3], directory.students[4]];
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const isoDay = (offsetDays) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(now + offsetDays * dayMs));
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${map.year}-${map.month}-${map.day}`;
  };
  const insertStatus = sqlite.prepare(
    'INSERT OR IGNORE INTO member_status (member_id, building, looking_for, city, city_key, open_to_meet, updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insertStatus.run(
    first.id,
    'Interactive layer-by-layer diagrams for Feature Tracer',
    'Beta testers who have never read an interpretability paper',
    'San Francisco, CA', 'san francisco', 1, now - dayMs
  );
  insertStatus.run(
    second.id,
    '3D-printed $35 star tracker mount v2',
    'Anyone who knows TMC2209 stepper tuning or dark-sky spots',
    'Toronto, ON', 'toronto', 1, now - 2 * dayMs
  );
  insertStatus.run(
    third.id,
    'Short launch video essays for student hardware projects',
    'Founders shipping a demo this month who want 60-second feedback',
    'NYC', 'new york', 1, now - 3 * dayMs
  );
  insertStatus.run(
    fourth.id,
    'Walker Mk IV gait controller in embedded Rust',
    'Mechanical engineers who have built cheap planetary actuators',
    'SF', 'san francisco', 1, now - 6 * 60 * 60 * 1000
  );
  if (fifth) {
    insertStatus.run(
      fifth.id,
      'Local-first notes graph for research papers',
      'Collaborators interested in keyboard-first UI',
      'New York, NY', 'new york', 0, now - 4 * dayMs
    );
  }
  const insertTrip = sqlite.prepare(
    'INSERT OR IGNORE INTO member_trips (member_id, request_id, city, city_key, start_day, end_day, note) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insertTrip.run(first.id, 'preview-trip-first-nyc', 'New York, NY', 'new york', isoDay(5), isoDay(10), 'Visiting campus & open for coffee in Manhattan');
  insertTrip.run(second.id, 'preview-trip-second-sf', 'SF', 'san francisco', isoDay(3), isoDay(8), 'In town for a hardware hackathon — happy to meet up');
  insertTrip.run(third.id, 'preview-trip-third-sf', 'San Francisco, CA', 'san francisco', isoDay(4), isoDay(9), 'Filming cohort demos around Mission & Hayes Valley');
  insertTrip.run(fourth.id, 'preview-trip-fourth-nyc', 'NYC', 'new york', isoDay(7), isoDay(12), 'Demoing the walker robot at a robotics meetup');
  sqlite.prepare('INSERT INTO preview_seed VALUES (7)').run();
}

// Two fictional reports on another member's launch, so the moderator (the first member) has a queue.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 8').get()) {
  const sky = sqlite.prepare('SELECT id FROM member_launches WHERE member_id = ? AND request_id = ?').get(second.id, 'preview-launch-sky')?.id;
  if (sky) {
    const report = sqlite.prepare("INSERT OR IGNORE INTO reports (kind, target_id, reporter_id, reason, note, created, status) VALUES ('launch', ?, ?, ?, ?, ?, 'open')");
    report.run(String(sky), directory.students[4].id, 'spam', 'Looks like an ad.', Date.now() - 3600000);
    report.run(String(sky), directory.students[5].id, 'other', '', Date.now() - 600000);
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (8)').run();
}

// A filled-in inbox for the first member: comments, a mention, upvotes, intros, a reminder, a digest.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 9').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const id = (sql, ...args) => sqlite.prepare(sql).get(...args)?.id;
  const guide = id('SELECT id FROM member_launches WHERE member_id = ? AND request_id = ?', first.id, 'preview-launch-guide');
  const ask = id('SELECT id FROM member_asks WHERE member_id = ? AND request_id = ?', first.id, 'preview-ask-feedback');
  const asked = id('SELECT id FROM intro_requests WHERE request_id = ?', 'preview-intro-1');
  const answered = id('SELECT id FROM intro_requests WHERE request_id = ?', 'preview-intro-2');
  const now = Date.now(), hour = 3600000;
  const add = sqlite.prepare('INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, meta, count, read, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  if (guide) {
    add.run(first.id, 'comment', second.id, 'launch', String(guide), JSON.stringify({ launchId: guide }), 2, 0, now - hour / 2);
    add.run(first.id, 'upvote', null, 'launch', String(guide), null, 3, 0, now - 2 * hour);
    add.run(first.id, 'mention', third.id, 'launch', String(guide), JSON.stringify({ launchId: guide }), 1, 0, now - 5 * hour);
  }
  if (asked) add.run(first.id, 'intro-request', fourth.id, 'intro', String(asked), JSON.stringify({ offer: false }), 1, 0, now - 20 * hour);
  if (answered) add.run(first.id, 'intro-answer', second.id, 'intro', String(answered), JSON.stringify({ status: 'accepted' }), 1, 1, now - 30 * hour);
  if (ask) add.run(first.id, 'ask-expiring', null, 'ask', String(ask), null, 1, 1, now - 40 * hour);
  const lastSunday = new Date(now - ((new Date(now).getUTCDay() || 7) * 24 * hour)).toISOString().slice(0, 10);
  add.run(first.id, 'digest', null, 'week', lastSunday, JSON.stringify({ launches: 3, updates: 5, builders: 4 }), 1, 1, now - 3 * 24 * hour);
  sqlite.prepare('INSERT INTO preview_seed VALUES (9)').run();
}

// Follows and saved posts: the first member follows two others and has saved one launch, and two
// members follow the first, so the Following feed and the follower count have something to show.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 10').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const now = Date.now(), hour = 3600000;
  const follow = sqlite.prepare('INSERT OR IGNORE INTO follows (follower_id, followee_id, created) VALUES (?, ?, ?)');
  follow.run(first.id, second.id, now - 50 * hour);
  follow.run(first.id, fourth.id, now - 40 * hour);
  follow.run(second.id, first.id, now - 30 * hour);
  follow.run(third.id, first.id, now - 3 * hour);
  const sky = sqlite.prepare('SELECT id FROM member_launches WHERE member_id = ? AND request_id = ?').get(second.id, 'preview-launch-sky')?.id;
  if (sky) {
    sqlite.prepare('INSERT OR IGNORE INTO bookmarks (member_id, kind, target_id, created) VALUES (?, ?, ?, ?)').run(first.id, 'launch', String(sky), now - 20 * hour);
    sqlite.prepare("INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, created) VALUES (?, 'followed-launch', ?, 'launch', ?, ?)").run(first.id, second.id, String(sky), now - 45 * hour);
  }
  sqlite.prepare("INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, created) VALUES (?, 'follow', ?, 'member', ?, ?)").run(first.id, third.id, third.id, now - 3 * hour);
  sqlite.prepare('INSERT INTO preview_seed VALUES (10)').run();
}

// Co-authors and vouches: the walker launch names the first member (accepted), the sky launch has
// invited the first member (waiting), and two members vouch for the first.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 11').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const now = Date.now(), hour = 3600000;
  const launchId = (member, request) => sqlite.prepare('SELECT id FROM member_launches WHERE member_id = ? AND request_id = ?').get(member, request)?.id;
  const walker = launchId(fourth.id, 'preview-launch-walker'), sky = launchId(second.id, 'preview-launch-sky');
  const coauthor = sqlite.prepare('INSERT OR IGNORE INTO launch_coauthors (launch_id, member_id, status, created) VALUES (?, ?, ?, ?)');
  if (walker) coauthor.run(walker, first.id, 'accepted', now - 30 * hour);
  if (sky) {
    coauthor.run(sky, first.id, 'invited', now - 2 * hour);
    sqlite.prepare("INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, created) VALUES (?, 'coauthor-invite', ?, 'launch', ?, ?)").run(first.id, second.id, String(sky), now - 2 * hour);
  }
  const vouch = sqlite.prepare('INSERT OR IGNORE INTO vouches (voucher_id, vouchee_id, body, day, created, updated) VALUES (?, ?, ?, ?, ?, ?)');
  vouch.run(second.id, first.id, 'Explained sparse autoencoders to me in ten minutes with a whiteboard and zero jargon. Patient, precise, and ships demos people actually use.', '12/2/26', now - 90 * hour, now - 90 * hour);
  vouch.run(fourth.id, first.id, 'Debugged my walker’s IMU drift over a weekend call. Asks the right questions before touching code.', '12/4/26', now - 40 * hour, now - 40 * hour);
  sqlite.prepare('INSERT INTO preview_seed VALUES (11)').run();
}

// Playbooks and bounties: three playbooks (two marked helpful), and three bounties: the first
// member's open one with two offers, one the first member offered on, and one already done.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 12').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const key = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const guide = await createPlaybook(db, first.id, { requestId: key(1201), title: 'How I got my first 100 users without ads',
    summary: 'For anyone with a working demo and no audience yet: the four channels that worked, in order.', subjects: ['Startups', 'Marketing'],
    body: '## Who this is for\n\nYou have a demo that works and nobody using it.\n\n## What I did\n\n1. **Wrote down 20 people by name** who had the problem. Not personas: names.\n2. Sent each one a 3-line message with a 40-second screen recording.\n3. Posted a build log every Sunday on the ship log and linked it everywhere.\n4. Asked every user who stayed a week for one intro.\n\n## What did not work\n\n- Launch-day posts with no follow-up.\n- Cold email to people who had never heard of the problem.\n\n## Numbers\n\n| Week | Users | Source |\n| --- | --- | --- |\n| 1 | 12 | Messages |\n| 3 | 41 | Intros |\n| 6 | 104 | Ship log + intros |\n' });
  const essays = await createPlaybook(db, second.id, { requestId: key(1202), title: 'What I learned writing my Academy application',
    summary: 'Draft early, cut hard, and show the thing you built.', subjects: ['Education', 'Writing'],
    body: '## Start with the project\n\nReaders remember one concrete thing. Lead with what you built and what broke.\n\n## Cut to the word limit, then cut 10% more\n\n> If a sentence could be in anyone else\'s essay, delete it.\n\n## Get two readers\n\nOne who knows you, one who does not.\n' });
  await createPlaybook(db, third.id, { requestId: key(1203), title: 'Setting up a cheap GPU box for side projects',
    summary: 'A used workstation card, a quiet case, and the three settings that matter.', subjects: ['AI', 'Hardware'],
    body: '## Parts\n\n- A used 24 GB card\n- Any case with two front fans\n\n## Settings that matter\n\n```\nnvidia-smi -pl 250\n```\n\nPower-limit it. You lose 5% speed and half the noise.\n' });
  if (guide.playbook) {
    await markHelpful(db, second.id, guide.playbook.id, { up: true });
    await markHelpful(db, fourth.id, guide.playbook.id, { up: true });
  }
  if (essays.playbook) await markHelpful(db, first.id, essays.playbook.id, { up: true });

  const due = new Date(Date.now() + 9 * 24 * 3600000).toISOString().slice(0, 10);
  const landing = await createBounty(db, first.id, { requestId: key(1211), title: 'Review my landing page copy', reward: '$40 or a coffee chat', due,
    body: 'I need a sharp read of the hero and pricing sections. Tell me what is unclear in the first 10 seconds. Draft: https://example.com/draft' });
  if (landing.bounty) {
    await offerOnBounty(db, second.id, landing.bounty.id, { offer: true, note: 'I rewrote two landing pages this fall. Can send notes by Friday.' });
    await offerOnBounty(db, third.id, landing.bounty.id, { offer: true, note: '' });
  }
  const android = await createBounty(db, fourth.id, { requestId: key(1212), title: 'Test my walker robot app on Android', reward: 'A shout-out in my launch',
    body: 'Install the beta, pair with the simulator, and tell me where it crashes. 20 minutes.' });
  if (android.bounty) await offerOnBounty(db, first.id, android.bounty.id, { offer: true, note: 'I have a Pixel 6 and can do it tonight.' });
  const icons = await createBounty(db, second.id, { requestId: key(1213), title: 'Draw five icons for my sky map', reward: '$25',
    body: 'Simple line icons: star, planet, moon, comet, galaxy. SVG.' });
  if (icons.bounty) {
    await offerOnBounty(db, fourth.id, icons.bounty.id, { offer: true, note: 'Done icons like these before.' });
    const taken = await changeBounty(db, second.id, icons.bounty.id, { assign: fourth.id, revision: icons.bounty.revision });
    if (taken.bounty) await changeBounty(db, second.id, icons.bounty.id, { status: 'done', revision: taken.bounty.revision });
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (12)').run();
}

// Comments under the first member's playbook and bounty, with the notices they send.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 13').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  const now = Date.now(), hour = 3600000;
  const own = (table, request) => sqlite.prepare(`SELECT id FROM ${table} WHERE member_id = ? AND request_id = ?`).get(first.id, request)?.id;
  const guide = own('member_playbooks', '00000000-0000-4000-8000-000000001201');
  const landing = own('member_bounties', '00000000-0000-4000-8000-000000001211');
  const say = sqlite.prepare('INSERT OR IGNORE INTO post_comments (member_id, request_id, username, body, created, kind, target_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const tell = sqlite.prepare("INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, count, created) VALUES (?, 'comment', ?, ?, ?, ?, ?)");
  if (guide) {
    say.run(second.id, 'preview-post-comment-1', second.discord, 'The names-not-personas step is the whole thing. I did 12 and got 5 users.', now - 6 * hour, 'playbook', guide);
    say.run(fourth.id, 'preview-post-comment-2', fourth.discord, 'What did your 3-line message say? Would love the template.', now - 3 * hour, 'playbook', guide);
    tell.run(first.id, fourth.id, 'playbook', String(guide), 2, now - 3 * hour);
  }
  if (landing) {
    say.run(third.id, 'preview-post-comment-3', third.discord, 'Is the pricing table in scope, or just the hero?', now - hour, 'bounty', landing);
    tell.run(first.id, third.id, 'bounty', String(landing), 1, now - hour);
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (13)').run();
}

// Guests: three members show guests some of their work, the first with their age. One guest is
// in (two cosigns) with a fixed sign-in link printed below; another waits for a second cosign.
const PREVIEW_GUEST_TOKEN = 'preview-guest-link-only-works-on-this-machine';
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 14').get()) {
  const [third, fourth] = [directory.students[2], directory.students[3]];
  await saveGuestSharing(db, first.id, { shares: ['page', 'launches', 'asks', 'playbooks'], age: true });
  await saveGuestSharing(db, second.id, { shares: ['page', 'launches'], age: false });
  await saveGuestSharing(db, third.id, { shares: ['launches', 'playbooks'], age: false });
  const dana = await nominateGuest(db, second.id, { requestId: '00000000-0000-4000-8000-000000001401', name: 'Dana Reyes', firm: 'Northbeam Ventures',
    kind: 'investor', looking: 'Pre-seed teams building tools for students and teachers. Happy to give feedback on a deck.', site: 'https://example.com' });
  if (dana.guest) {
    await cosignGuest(db, fourth.id, dana.guest.id, true);
    sqlite.prepare('UPDATE guests SET token_hash = ?, token_version = 1 WHERE id = ?').run(createHash('sha256').update(PREVIEW_GUEST_TOKEN).digest('hex'), dana.guest.id);
    sqlite.prepare("INSERT INTO notifications (member_id, kind, actor_id, target_kind, target_id, meta, created) VALUES (?, 'guest-in', ?, 'guest', ?, ?, ?)")
      .run(second.id, fourth.id, String(dana.guest.id), JSON.stringify({ name: 'Dana Reyes' }), Date.now() - 3600000);
  }
  await nominateGuest(db, third.id, { requestId: '00000000-0000-4000-8000-000000001402', name: 'Sam Okafor', firm: 'Lumen Robotics',
    kind: 'hiring', looking: 'Two summer interns who have shipped something with hardware. Remote is fine.', site: '' });
  sqlite.prepare('INSERT INTO preview_seed VALUES (14)').run();
}

// The printed sign-in link keeps working across restarts even after new links were made in the
// preview (making one replaces the stored hash). Sessions from other links are left alone.
sqlite.prepare("UPDATE guests SET token_hash = ? WHERE request_id = '00000000-0000-4000-8000-000000001401'")
  .run(createHash('sha256').update(PREVIEW_GUEST_TOKEN).digest('hex'));

// The guest board: the first member takes requests from guests and has one from Dana waiting;
// Dana has a post on the board with one member interested.
if (!sqlite.prepare('SELECT version FROM preview_seed WHERE version = 15').get()) {
  const third = directory.students[2];
  const dana = sqlite.prepare("SELECT id FROM guests WHERE request_id = '00000000-0000-4000-8000-000000001401'").get();
  await saveGuestSharing(db, first.id, { shares: ['page', 'launches', 'asks', 'playbooks', 'reach'], age: true });
  if (dana) {
    const asked = await createReachout(db, dana.id, first.id, { requestId: '00000000-0000-4000-8000-000000001501',
      body: 'I back student founders at pre-seed. Feature Tracer looks like a real teaching tool. Could we talk for 20 minutes?' });
    if (asked.reachout) {
      sqlite.prepare("INSERT INTO notifications (member_id, kind, target_kind, target_id, meta, created) VALUES (?, 'guest-reachout', 'reachout', ?, ?, ?)")
        .run(first.id, String(asked.reachout.id), JSON.stringify({ name: 'Dana Reyes' }), Date.now() - 1800000);
    }
    const role = await createOpening(db, dana.id, { requestId: '00000000-0000-4000-8000-000000001502', kind: 'role', title: 'Summer engineering intern at a portfolio company',
      body: 'One of our companies builds classroom software and wants an intern who has shipped something real. Remote, paid, 10 weeks.' });
    if (role.opening) {
      const { ACTIVE } = await import('../guests.js');
      await setInterest(db, third.id, role.opening.id, { on: true, note: 'I shipped Backyard Window and want to work on edtech. DM me on Discord or third@example.com.' }, ACTIVE);
    }
  }
  sqlite.prepare('INSERT INTO preview_seed VALUES (15)').run();
}

// Runs the scheduled upkeep once, as the hourly cron would (add ?digest=1 for the Sunday digest).
async function runUpkeep(digest) {
  const jobs = [];
  await worker.scheduled({ scheduledTime: Date.now(), cron: digest ? DIGEST_CRON : '0 * * * *' }, env, { waitUntil(promise) { jobs.push(promise); } });
  await Promise.all(jobs);
}

const secret = randomBytes(32).toString('hex');
const env = {
  DISCORD_CLIENT_ID: 'local-fictional-preview', DISCORD_CLIENT_SECRET: 'unused-local-preview',
  DISCORD_GUILD_ID: 'local-preview', SESSION_SECRET: secret, DB: db,
  // Fictional members stand in for the real roles in roles.js: one moderator and two Academy staff.
  PREVIEW_ROLES: {
    [directory.students[0].id]: { flair: 'Contributor', group: 'mod' },
    [directory.students[2].id]: { flair: 'Guide', group: 'staff' },
    [directory.students[3].id]: { flair: 'CEO, The Academy', group: 'staff' },
  },
  DIRECTORY: { get: async key => key === 'directory' ? JSON.stringify(directory) : null },
  ASSETS: { fetch: async input => {
    const path = new URL(input).pathname;
    if (!['/index.html', '/profile.html', '/login.html', '/privacy.html', '/demo.json', '/embed.png', '/profile.js', '/comments.css', '/identity.css', '/nav.css', '/catalog-client.js', '/launches.html', '/launches.js', '/network.html', '/network.js', '/asks.html', '/asks.js', '/radar.html', '/radar.js', '/sunday.html', '/sunday.js', '/organizer.html', '/organizer.js', '/inbox.html', '/inbox.js', '/home.html', '/home.js', '/playbooks.html', '/playbooks.js', '/bounties.html', '/bounties.js', '/guests.html', '/guests.js', '/guest.html', '/guest.js'].includes(path)) return new Response(null, { status: 404 });
    return new Response(readFileSync('public' + path));
  } },
};
function session(person) {
  const payload = Buffer.from(JSON.stringify({ id: person.id, name: person.discord, sid: randomBytes(24).toString('base64url'), guild: env.DISCORD_GUILD_ID, role: '', exp: Date.now() + 86400000 })).toString('base64url');
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}
const port = Number(process.env.PORT || 8787);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
const origin = 'http://localhost:' + port;
const server = createServer(async (incoming, outgoing) => {
  try {
    if (incoming.headers.host === '127.0.0.1:' + port && incoming.method === 'GET') {
      outgoing.writeHead(308, { Location: origin + incoming.url }).end();
      return;
    }
    if (!previewRequestAllowed(incoming.headers, origin)) {
      outgoing.writeHead(403).end('Local preview only.');
      return;
    }
    const url = new URL(incoming.url, origin);
    if (url.pathname === '/__preview/upkeep' && incoming.method === 'GET') {
      await runUpkeep(url.searchParams.get('digest') === '1');
      outgoing.writeHead(302, { Location: '/inbox' }).end(); return;
    }
    const previewIndex = /^\/__preview\/as\/(\d+)$/.exec(url.pathname);
    if (previewIndex) {
      const index = Number(previewIndex[1]);
      if (!directory.students[index]) { outgoing.writeHead(404).end(); return; }
      const requested = url.searchParams.get('return') || '/';
      const destination = /^\/(?:profile#[0-9a-f]{64}|launches(?:#(?:\d{1,16}(?:-comments)?|new(?:-\d{1,16})?))?|network(?:#(?:wishlist|requests|add-contact|add-wish))?|sunday(?:#\d{4}-\d{2}-\d{2})?|radar(?:#(?:cities|trips|me))?|asks(?:#(?:archive|new(?:-\d{1,16})?))?|organizer|inbox|home(?:#(?:following|saved))?|playbooks(?:#(?:top|new|(?:edit-)?\d{1,16}))?|bounties(?:#(?:finished|new|\d{1,16}))?|guests(?:#(?:waiting|new|board|requests|\d{1,16}))?)$/.test(requested) ? requested : '/';
      outgoing.writeHead(302, { 'Set-Cookie': 'sqs_preview_member=' + index + '; HttpOnly; SameSite=Lax; Path=/', Location: destination }).end(); return;
    }
    const selected = Number(/(?:^|;\s*)sqs_preview_member=(\d+)/.exec(incoming.headers.cookie || '')?.[1] || 0);
    const person = directory.students[selected] || first;
    const headers = new Headers(incoming.headers);
    // The guest cookie the browser holds is passed on; the guests' own page and API get only that,
    // as a guest's browser would send, and every other address gets the chosen member's session too.
    const guestCookie = /(?:^|;\s*)(sqs_guest=[^;]*)/.exec(incoming.headers.cookie || '')?.[1];
    const asGuest = url.pathname === '/guest' || url.pathname === '/guest.js' || url.pathname.startsWith('/api/guest/');
    headers.set('Cookie', [asGuest ? null : 'sqs_session=' + session(person), guestCookie].filter(Boolean).join('; '));
    if (!headers.get('Cookie')) headers.delete('Cookie');
    const chunks = []; let length = 0;
    for await (const chunk of incoming) { length += chunk.length; if (length > 128 * 1024) { outgoing.writeHead(413).end(); return; } chunks.push(chunk); }
    const request = new Request(url, { method: incoming.method, headers, ...(['GET', 'HEAD'].includes(incoming.method) ? {} : { body: Buffer.concat(chunks) }) });
    const response = await worker.fetch(request, env, { waitUntil(promise) { promise.catch(console.error); } });
    let body = Buffer.from(await response.arrayBuffer());
    if ((response.headers.get('Content-Type') || '').startsWith('text/html') && !asGuest) {
      const nonce = /'nonce-([^']+)'/.exec(response.headers.get('Content-Security-Policy') || '')?.[1] || '';
      const banner = previewBanner(directory.students, person.id, nonce);
      body = Buffer.from(body.toString().replace('<body>', '<body>' + banner));
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(body);
  } catch (error) { console.error(error); outgoing.writeHead(500).end('Local preview error.'); }
});
server.listen(port, '127.0.0.1', async () => {
  console.log('Fictional local preview: ' + origin);
  console.log('A filled-in page: ' + origin + '/profile#' + await profileKey(first.id));
  console.log('Sign-in link for a fictional guest (Dana Reyes, an investor): ' + origin + '/guest#' + PREVIEW_GUEST_TOKEN);
  console.log('Local edits persist in private/preview.sqlite. No Discord or Cloudflare connection is used.');
});
