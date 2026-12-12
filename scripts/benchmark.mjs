// Run in a fresh process with --expose-gc. No network or private fixtures.
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { workload } from '../test-support/catalog-workload.mjs';
import { strict as assert } from 'node:assert';

const rounds = Number(process.env.BENCH_ROUNDS || 40);
const count = Number(process.env.BENCH_MEMBERS || 169);
assert.ok(Number.isInteger(rounds) && rounds >= 5 && rounds <= 500);
assert.ok(Number.isInteger(count) && count >= 32 && count <= 5000);
const round = n => Math.round(n * 1000) / 1000;
const quantile = (times, p) => round(times.slice().sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]);
let trace;
const sample = await workload({ published: true, storedTrees: process.env.BENCH_REBUILD !== '1', count, onRead(event) {
  if (!trace) return;
  if (event.kv != null) {
    trace.kvBytes += event.kv;
    if (!event.body) trace.kvChecks++;
  }
  else {
    trace.statements += event.statements.length;
    trace.calls++;
    trace.dbBytes += Buffer.byteLength(JSON.stringify(event.result));
  }
} });
const { api, key } = sample;
const start = performance.now();
const first = await (await api('/api/directory')).json();
const coldMs = performance.now() - start;
assert.equal(first.total, count);
assert.equal(first.entries.length, 20);
const cases = [
  ['Directory', '/api/directory'],
  ['Page 2', '/api/directory', { page: 1 }],
  ['Filter', '/api/directory', { s: 'Robotics' }],
  ['Find', '/api/directory', { q: 'builder 13' }],
  ['No matches', '/api/directory', { q: 'unfindable' }],
  ['Entry', '/api/entry', { key: first.entries[1].key, v: first.version }],
  ['Navigation', '/api/me/nav'],
  ['Profile', '/api/profile', { key }],
  ['Feed', '/api/home', { scope: 'all' }],
  ['Launches', '/api/launches'],
  ['Launch', '/api/launch', { id: 1 }],
  ['Asks', '/api/asks'],
  ['Networking', '/api/network'],
  ['Search', '/api/search', { q: 'robotics' }],
  ['Local', '/api/radar'],
  ['Times', '/api/sunday'],
];
const stats = {};
for (const [name, path, params] of cases) {
  const run = async () => {
    const response = await api(path, params);
    assert.equal(response.status, 200, name);
    return new Uint8Array(await response.arrayBuffer());
  };
  for (let i = 0; i < 4; i++) await run();
  trace = { calls: 0, statements: 0, kvChecks: 0, kvBytes: 0, dbBytes: 0 };
  const data = await run();
  const io = trace;
  trace = null;
  global.gc?.();
  const durations = [];
  const cpu = process.cpuUsage();
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    await run();
    durations.push(performance.now() - start);
  }
  const used = process.cpuUsage(cpu);
  stats[name] = {
    p50: quantile(durations, .5), p95: quantile(durations, .95),
    cpuMs: round((used.user + used.system) / (1000 * rounds)),
    ...io, bodyBytes: data.length, gzipBytes: gzipSync(data).length,
  };
}
global.gc?.();
const memory = process.memoryUsage();
const result = {
  node: process.version, rounds, members: count, coldDirectoryMs: round(coldMs),
  fixtureBytes: sample.raw.length, sqliteBytes: sample.sqlite.serialize?.().length ||
    sample.sqlite.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get().bytes,
  heapBytes: memory.heapUsed, rssBytes: memory.rss, externalBytes: memory.external,
  stats,
};
sample.close();
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
else {
  console.log('Local Node + SQLite. Time in milliseconds, payloads in bytes. Warm routes after four untimed calls.');
  const { stats, ...meta } = result;
  console.table(meta);
  console.table(stats);
}
