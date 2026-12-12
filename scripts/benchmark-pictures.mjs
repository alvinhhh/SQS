// Local simulation of a validated cached response with normal stream backpressure.
// The consumer counts bytes without making an extra copy of the whole image.
import { strict as assert } from 'node:assert';
import { servePicture } from '../image-proxy.js';

const rounds = Number(process.env.BENCH_ROUNDS || 40);
assert.ok(Number.isInteger(rounds) && rounds >= 5 && rounds <= 250);
const request = new Request('https://example.org/img/example');
const block = new Uint8Array(64 * 1024).fill(77);
const median = times => +times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(4);
const stats = {};
for (const size of [16 * 1024, 1024 * 1024, 5 * 1024 * 1024]) {
  let processed = 0;
  globalThis.caches = { default: {
    async match() {
      let remaining = size;
      const stream = new ReadableStream({
        pull(controller) {
          const part = block.subarray(0, Math.min(block.length, remaining));
          controller.enqueue(part);
          processed += part.length;
          remaining -= part.length;
          if (!remaining) controller.close();
        },
      }, { highWaterMark: 0 });
      return new Response(stream, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(size) } });
    },
  } };
  const first = [], complete = [], memory = [];
  let beforeHeaders = 0, cpu = 0;
  for (let i = -4; i < rounds; i++) {
    if (i <= 0 || i % 10 === 0) global.gc?.();
    processed = 0;
    const allocated = process.memoryUsage().arrayBuffers;
    const initial = process.cpuUsage();
    const start = performance.now();
    const response = await servePicture(request, 'https://images.example.org/picture.png', { cacheControl: 'no-store' });
    beforeHeaders = processed;
    const delta = Math.max(0, process.memoryUsage().arrayBuffers - allocated);
    const reader = response.body.getReader();
    const head = await reader.read();
    const firstMs = performance.now() - start;
    assert.equal(head.value[0], 77);
    let count = head.value.length;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
    }
    assert.equal(count, size);
    const elapsed = performance.now() - start;
    const used = process.cpuUsage(initial);
    if (i < 0) continue;
    first.push(firstMs);
    complete.push(elapsed);
    memory.push(delta);
    cpu += used.user + used.system;
  }
  if (process.argv.includes('--check')) assert.equal(beforeHeaders, 0, 'cached image drained before headers');
  stats[size] = { firstMs: median(first), completeMs: median(complete), cpuMs: +(cpu / (1000 * rounds)).toFixed(4),
    readBeforeHeaders: beforeHeaders, bufferDelta: median(memory) };
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ node: process.version, rounds, stats }, null, 2));
else console.table(stats);
