// Run in a fresh process with --expose-gc. No network or private fixtures.
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { workload } from '../test-support/catalog-workload.mjs';
import { strict as assert } from 'node:assert';

const rounds = Number(process.env.BENCH_ROUNDS || 40);
const count = Number(process.env.BENCH_MEMBERS || 169);
const posts = Number(process.env.BENCH_POSTS ?? 1);
assert.ok(Number.isInteger(rounds) && rounds >= 5 && rounds <= 500);
assert.ok(Number.isInteger(count) && count >= 32 && count <= 5000);
const round = n => Math.round(n * 1000) / 1000;
const quantile = (times, p) => round(times.slice().sort((a, b) => a - b)[Math.ceil(times.length * p) - 1]);
const workerd = process.argv.includes('--workerd');
let trace, runtime;
const sample = await workload({ published: true, storedTrees: process.env.BENCH_REBUILD !== '1', count, posts,
  dispatch: workerd ? (url, init) => runtime.dispatchFetch(url, init) : undefined,
  onRead(event) {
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
  },
});
async function benchmark() {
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
    trace = workerd ? null : { calls: 0, statements: 0, kvChecks: 0, kvBytes: 0, dbBytes: 0 };
    const data = await run();
    const io = trace;
    trace = null;
    global.gc?.();
    const durations = [];
    const cpu = !workerd && process.cpuUsage();
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      await run();
      durations.push(performance.now() - start);
    }
    const used = cpu && process.cpuUsage(cpu);
    stats[name] = {
      p50: quantile(durations, .5), p95: quantile(durations, .95),
      ...(used && { cpuMs: round((used.user + used.system) / (1000 * rounds)) }),
      ...io, bodyBytes: data.length, gzipBytes: gzipSync(data).length,
    };
  }
  global.gc?.();
  const memory = process.memoryUsage();
  return {
    node: process.version, engine: workerd ? 'workerd' : 'Node', rounds, members: count, posts, coldDirectoryMs: round(coldMs),
    fixtureBytes: sample.raw.length,
    // The parent process cannot measure the separate workerd process's CPU or heap.
    ...(!workerd && {
      sqliteBytes: sample.sqlite.serialize?.().length ||
        sample.sqlite.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get().bytes,
      heapBytes: memory.heapUsed, rssBytes: memory.rss, externalBytes: memory.external,
    }),
    stats,
  };
}

let result;
try {
  if (workerd) runtime = await (await import('../test-support/workerd.mjs')).benchmarkWorker(sample);
  result = await benchmark();
} finally {
  sample.close();
  await runtime?.dispose();
}
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
else {
  console.log((workerd ? 'Local workerd + D1 emulator.' : 'Local Node + SQLite.') + ' Time in milliseconds, payloads in bytes. Warm routes after four untimed calls.');
  const { stats, ...meta } = result;
  console.table(meta);
  console.table(stats);
}
