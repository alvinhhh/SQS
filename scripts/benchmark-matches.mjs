// Measure the ordering step independently of model and network latency.
// Both paths see identical directional scores, staff roles, ties and reasons.
import { strict as assert } from 'node:assert';
import { rankMatches } from './match-score.mjs';
import { sampleCatalog } from '../test-support/catalog-workload.mjs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

const n = Number(process.env.BENCH_MEMBERS || 169);
const rounds = Number(process.env.BENCH_ROUNDS || 25);
assert.ok(Number.isInteger(n) && n >= 32 && n <= 1500);
assert.ok(Number.isInteger(rounds) && rounds >= 3 && rounds <= 100);
const { doc, saved } = sampleCatalog(n);
const people = [...doc.students, ...saved].map(({ id, subjects, intro }, index) => ({ id, subjects, intro, index }));
const roles = new Map(people.filter(p => p.index % 13 === 0).map(p => [p.id, { group: 'staff' }]));
let seed = 54321;
function value() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return (seed % 21) / 20;
}
const pool = Array.from({ length: 4096 }, () => ({
  topic: value(), ground: value(), firstWants: value(), secondWants: value(), firstHelped: value(), secondHelped: value(),
}));
const answers = (a, b) => pool[(Math.min(a.index, b.index) * n + Math.max(a.index, b.index)) % pool.length];
const median = values => +values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(4);
const stats = {};
async function bench(name, work) {
  const wall = [], heap = [];
  let result, cpu = 0;
  for (let i = -3; i < rounds; i++) {
    if (i <= 0 || i % 10 === 0) global.gc?.();
    const allocated = process.memoryUsage().heapUsed;
    const start = performance.now(), initial = process.cpuUsage();
    result = await work();
    const elapsed = performance.now() - start, used = process.cpuUsage(initial);
    if (i < 0) continue;
    cpu += used.system + used.user;
    wall.push(elapsed);
    heap.push(Math.max(0, process.memoryUsage().heapUsed - allocated));
  }
  stats[name] = { p50: median(wall), cpuMs: +(cpu / (1000 * rounds)).toFixed(3), heapDelta: median(heap) };
  return result;
}
const reference = await bench('manual', () => rankMatches(people, answers, roles));
const result = { members: n, rounds, pairs: n * (n - 1) / 2,
  checksum: createHash('sha256').update(JSON.stringify([...reference])).digest('hex'), stats };
if (existsSync(new URL('../match-matrix.js', import.meta.url))) {
  const { matchMatrix, packRanking, rankingOverlay } = await import('../match-matrix.js');
  const first = await matchMatrix(people);
  for (const pair of first.gaps()) pair.fill(answers(pair.a, pair.b));
  const saved = first.changes();
  result.storedBytes = Buffer.byteLength(JSON.stringify(saved));
  const matrix = await bench('load', () => matchMatrix(people, saved));
  const automatic = await bench('order', () => matrix.rankings(roles));
  assert.deepEqual(automatic, reference);
  assert.equal(matrix.gaps().next().done, true);
  assert.deepEqual(matrix.changes(), []);
  const newcomer = { id: '900000000000000001', index: n, subjects: ['Music'], intro: 'Music.' };
  const changed = await matchMatrix([...people, newcomer], saved);
  result.newPairs = [...changed.gaps()].length;
  assert.equal(result.newPairs, n);
  if (rankingOverlay) {
    const { mergePublished } = await import('./snapshots.mjs');
    const encode = (rows, relative) => rows.map(([member_id, list]) => ({ member_id, items: JSON.stringify(list), relative }));
    const full = rankings => encode([...rankings].map(([id, list]) => [id, packRanking(list)]), false);
    const bytes = rows => rows.reduce((sum, row) => sum + Buffer.byteLength(row.items), 0);
    mergePublished(doc, full(automatic));
    assert.deepEqual(rankingOverlay(doc, automatic), []);
    for (const pair of changed.gaps()) pair.fill(answers(pair.a, pair.b));
    const refreshed = changed.rankings(roles);
    const rows = full(refreshed), overlay = encode(rankingOverlay(doc, refreshed), true);
    result.publication = { completeBytes: bytes(rows), changedBytes: bytes(overlay), changedLists: overlay.length };
    assert.deepEqual(mergePublished(structuredClone(doc), overlay), mergePublished(structuredClone(doc), rows));
    if (n >= 100) assert.ok(bytes(overlay) < bytes(rows) / 4, 'one new member duplicated too many existing rankings');
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
else {
  console.table(stats);
  if (result.publication) console.table(result.publication);
}
