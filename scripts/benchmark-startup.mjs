// Measure module initialization separately from the first database read or
// first Markdown parse. Each process imports one newly built Worker bundle.
import { build } from 'esbuild';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const rounds = Number(process.env.BENCH_ROUNDS || 25);
assert.ok(Number.isInteger(rounds) && rounds >= 5 && rounds <= 100);
const folder = mkdtempSync(join(tmpdir(), 'sqs-startup-'));
const outfile = join(folder, 'worker.mjs');
const measure = `
  global.gc();
  const before = process.memoryUsage(), start = performance.now(), cpu = process.cpuUsage();
  const worker = await import(process.argv[1]);
  const ms = performance.now() - start, used = process.cpuUsage(cpu);
  if (!worker.default.fetch) throw new Error('No Worker entry point.');
  global.gc();
  const after = process.memoryUsage();
  console.log(JSON.stringify({ ms, cpuMs: (used.user + used.system) / 1000,
    heapBytes: after.heapUsed - before.heapUsed, rssBytes: after.rss - before.rss }));
`;
try {
  await build({
    entryPoints: ['worker.js'], platform: 'neutral', mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker'], bundle: true, format: 'esm', minify: true, target: 'es2022', outfile,
  });
  const samples = Array.from({ length: rounds }, () => JSON.parse(execFileSync(process.execPath,
    ['--expose-gc', '--input-type=module', '-e', measure, pathToFileURL(outfile).href], { encoding: 'utf8' })));
  const median = Object.fromEntries(Object.keys(samples[0]).map(key => {
    const sorted = samples.map(sample => sample[key]).sort((a, b) => a - b);
    return [key, +sorted[Math.floor(rounds / 2)].toFixed(3)];
  }));
  const result = { node: process.version, rounds, bytes: statSync(outfile).size, median, samples };
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else console.table(median);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
