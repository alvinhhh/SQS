// Deterministic, fictional members at the observed directory and saved-introduction sizes.
// This fixture never connects to Cloudflare, Discord, or the operator's working copy.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { d1Adapter } from '../scripts/sqlite-adapter.mjs';
import { ensureCatalog } from '../catalog-storage.js';
import { profileKey } from '../profile-identity.js';
import { MATCH_REASONS } from '../match-reasons.js';
import { CHANGELOG } from '../changelog.js';
import worker from '../worker.js';

const topics = ['Physics', 'Robotics', 'Mathematics', 'Film', 'Engineering', 'Music', 'Biology', 'Research', 'Design', 'Writing', 'Art', 'Software'];
const words = ('learn share teach build making tools creative library research work practice time project looking people together study team game summer space science design prototype early city week growing school past group learning interest computing students artist making outdoor travel').split(' ');
const id = i => String(800000000000000000n + BigInt(i));
const stamp = i => new Date(Date.UTC(2026, 0, 1 + i * 37 % 280)).toISOString().slice(0, 10);
function generator() {
  let seed = 13;
  return n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * n);
  };
}

export function sampleCatalog(count = 169) {
  const rand = generator();
  const saved = [], students = [], messageMatches = {}, messageMatchReasons = {};
  const text = n => Array.from({ length: n }, () => words[rand(words.length)]).join(' ');
  const bulk = count - Math.max(1, Math.round(count * 18 / 169));
  for (let i = 0; i < count; i++) {
    const subjects = Array.from({ length: 2 + rand(3) }, (_, j) => topics[(i + j * 5) % topics.length]);
    const peers = new Set();
    while (peers.size < Math.min(25, count - 1)) {
      const other = rand(count);
      if (other !== i) peers.add(id(other));
    }
    const matches = [...peers];
    const matchReasons = Object.fromEntries(matches.slice(0, 16).map(key => [key, MATCH_REASONS[rand(MATCH_REASONS.length)]]));
    const name = 'Builder ' + i, discord = 'member' + i, posted = stamp(i);
    const location = 'City ' + i, age = 18 + i % 7;
    const intro = 'I am ' + age + ' in ' + location + '. ' + subjects[0] + '. ' + text(58 + rand(150));
    if (i >= bulk) {
      messageMatches[id(i)] = matches;
      messageMatchReasons[id(i)] = matchReasons;
      saved.push({ id: id(i), name, discord, posted, intro, subjects });
      continue;
    }
    const cuts = { location: [[' in ' + location, '']], age: [['I am ' + age, 'I live']] };
    students.push({ id: id(i), name, discord, subjects, intro, age, location, posted, matches, matchReasons, cuts,
      links: i % 5 < 3 ? [{ label: 'Website', url: 'https://example.org/member/' + i }] : [],
      messageIds: [id(i + count)], contact: [], ...(i === 1 && { badge: 'Contributor' }) });
  }
  return { doc: { students, messageMatches, messageMatchReasons, optOut: [] }, saved };
}

async function populate(sqlite, saved, storedTrees, posts) {
  const record = sqlite.prepare('INSERT INTO catalog_messages VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [i, p] of saved.entries()) {
    const ids = [id(50000 + i)];
    if (!i) ids.push(id(60000));
    for (const [j, key] of ids.entries()) record.run(key, p.id, p.discord, p.name, j ? 'Another project.' : p.intro,
      p.posted, JSON.stringify({ messages: ids, subjects: p.subjects }));
  }
  const now = Date.now(), day = '12/2/26';
  for (let i = 0; i < 19; i++) {
    sqlite.prepare('INSERT INTO member_avatars VALUES (?, ?, ?, ?)').run(id(i), await profileKey(id(i)), 'a'.repeat(32), day);
    if (i < 17) sqlite.prepare('INSERT INTO changelog_seen VALUES (?, ?)').run(id(i), CHANGELOG.version);
    if (i < 7) sqlite.prepare('INSERT INTO member_subjects VALUES (?, ?, 1)').run(id(i), '["Robotics","Design"]');
    if (i < 6) sqlite.prepare("INSERT INTO additions VALUES (?, '[]', '[]', 1, ?)").run(id(i), i === 3 ? '["location"]' : '[]');
    if (i < 2) {
      // The normal read uses an existing rendered tree. Set BENCH_REBUILD
      // to exercise older posts whose Markdown needs to be parsed again.
      const rendered = storedTrees ? 1 : 0;
      sqlite.prepare('INSERT INTO member_pages(member_id, readme, tree, rendered) VALUES (?, ?, ?, ?)')
        .run(id(i), i ? '# Example project' : '', i ? '[{"t":"h1","a":{},"c":["Example project"]}]' : '[]', rendered);
      sqlite.prepare("INSERT INTO member_launches(member_id, request_id, day, title, body, tree, rendered) VALUES (?, 'one', ?, ?, 'Test release', ?, ?)")
        .run(id(i), day, 'New tool ' + i, '[{"t":"p","a":{},"c":["Test release"]}]', rendered);
      sqlite.prepare("INSERT INTO profile_updates(member_id, request_id, day, body) VALUES (?, 'one', ?, 'Testing the first build')").run(id(i), day);
    }
    if (i < 3) {
      sqlite.prepare('INSERT INTO launch_votes VALUES (1, ?)').run(id(i + 1));
      sqlite.prepare("INSERT INTO comments(member_id, request_id, username, body, created, launch_id) VALUES (?, 'one', ?, 'Nice work', ?, 1)").run(id(i), 'member' + i, now);
    }
  }
  for (let i = 0; i < 33; i++) {
    sqlite.prepare('INSERT INTO network_contacts(member_id, request_id, day, name) VALUES (?, ?, ?, ?)').run(id(i % 6), 'c' + i, day, 'Contact ' + i);
    if (i < 4) sqlite.prepare('INSERT INTO network_wishlist(member_id, request_id, day, target) VALUES (?, ?, ?, ?)').run(id(i), 'w' + i, day, 'Contact ' + i);
  }
  sqlite.prepare("INSERT INTO member_projects(member_id,request_id,title) VALUES (?, 'one', 'Robotics')").run(id(1));
  const ask = sqlite.prepare("INSERT INTO member_asks(member_id,request_id,day,created,expires,kind,title,body) VALUES (?, 'one', ?, ?, ?, 'feedback', 'Feedback', 'Test this')");
  for (let i = 1; i <= posts; i++) ask.run(id(i), day, now, now + 86400000);
  sqlite.prepare("INSERT INTO ask_comments(member_id,request_id,username,body,created,ask_id) VALUES (?, 'one', 'member2', 'Interesting', ?, 1)").run(id(2), now);
  sqlite.prepare("INSERT INTO member_status(member_id, building, updated) VALUES (?, 'An example project', ?)").run(id(1), now);
  sqlite.prepare('INSERT INTO follows VALUES (?, ?, ?)').run(id(0), id(1), now);
}

export async function workload({ count = 169, onRead, dispatch, bindingMs = 0, published = false, storedTrees = true,
  posts = 1, assets = new URL('../public/', import.meta.url) } = {}) {
  if (!Number.isInteger(posts) || posts < 1 || posts >= count) throw new Error('Expected one post per distinct peer.');
  const sqlite = new DatabaseSync(':memory:');
  const db = d1Adapter(sqlite);
  await ensureCatalog(db);
  const { doc, saved } = sampleCatalog(count);
  await populate(sqlite, saved, storedTrees, posts);
  const raw = Buffer.from(JSON.stringify(doc));
  const sha256 = createHash('sha256').update(raw).digest('hex');
  // Keep the same rankings on both sides of a release comparison, but pay
  // for reading the signed-in viewer's real overlay when the schema has one.
  if (published && sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='member_matches'").get()) {
    const publish = sqlite.prepare('INSERT INTO member_matches VALUES (?, ?, ?)');
    for (const member of [...doc.students, ...saved]) {
      const matches = member.matches || doc.messageMatches[member.id];
      const reasons = member.matchReasons || doc.messageMatchReasons[member.id];
      publish.run(member.id, sha256, JSON.stringify(matches.map(peer => [peer, MATCH_REASONS.indexOf(reasons[peer]) + 1])));
    }
    sqlite.exec("INSERT INTO catalog_meta VALUES ('match_generation', 'aabbccdd00112233445566778899aabb')");
  }
  const files = new Map();
  async function query(statements, method, fn) {
    if (bindingMs) await delay(bindingMs);
    const result = await fn();
    if (onRead) onRead({ statements, method, result });
    return result;
  }
  const env = {
    SESSION_SECRET: randomBytes(32).toString('hex'),
    DISCORD_CLIENT_ID: 'example', DISCORD_CLIENT_SECRET: 'unused', DISCORD_GUILD_ID: 'example',
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        const wrap = { sql, stmt, bind(...args) { stmt.bind(...args); return wrap; } };
        for (const method of ['first', 'all', 'run']) wrap[method] = () => query([sql], method, () => stmt[method]());
        return wrap;
      },
      batch: statements => query(statements.map(s => s.sql), 'batch', () => db.batch(statements.map(s => s.stmt))),
    },
    DIRECTORY: {
      async get(key) {
        if (bindingMs) await delay(bindingMs);
        if (key !== 'directory') return null;
        onRead?.({ kv: raw.length });
        return raw.toString();
      },
      async getWithMetadata(key, options) {
        if (bindingMs) await delay(bindingMs);
        if (key !== 'directory' || options.type !== 'stream') throw new Error('Unexpected directory read.');
        onRead?.({ kv: 0 });
        return { metadata: { sha256 }, value: new ReadableStream({
          pull(controller) {
            onRead?.({ kv: raw.length, body: true });
            controller.enqueue(raw);
            controller.close();
          },
        }, { highWaterMark: 0 }) };
      },
    },
    ASSETS: { async fetch(input) {
      const name = new URL(input).pathname.slice(1);
      if (!/^[\w.-]+$/.test(name)) return new Response(null, { status: 404 });
      if (!files.has(name)) files.set(name, readFileSync(new URL(name, assets)));
      return new Response(files.get(name));
    } },
  };
  const payload = Buffer.from(JSON.stringify({ id: id(0), name: 'member0', sid: 't'.repeat(24), guild: 'example', exp: Date.now() + 3600000 })).toString('base64url');
  const signature = createHmac('sha256', env.SESSION_SECRET).update(payload).digest('base64url');
  const request = (url, headers = {}) => {
    const href = new URL(url, 'http://localhost').href;
    const init = { headers: { ...headers, Cookie: 'sqs_session=' + payload + '.' + signature } };
    return dispatch ? dispatch(href, init) : worker.fetch(new Request(href, init), env);
  };
  const api = (path, params = {}) => request(path, {
    'X-Catalog-Page': '1', 'Sec-Fetch-Site': 'same-origin', 'X-Catalog-Query': new URLSearchParams(params).toString(),
  });
  return { api, request, env, sqlite, raw, key: await profileKey(id(1)), close: () => sqlite.close() };
}
