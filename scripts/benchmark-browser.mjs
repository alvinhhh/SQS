// Isolated member journeys. Use an installed Chromium-based browser, an in-memory
// SQLite catalog and loopback HTTP. No cookies or credentials from the operator.
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { previewRequestAllowed } from './preview-http.mjs';
import { workload } from '../test-support/catalog-workload.mjs';

const rounds = Number(process.env.BENCH_ROUNDS || 5);
const rtt = Number(process.env.BENCH_RTT ?? 70);
const bindingMs = Number(process.env.BENCH_DB_MS ?? 5);
const width = Number(process.env.BENCH_WIDTH ?? 390);
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 100);
assert.ok([rtt, bindingMs].every(n => Number.isFinite(n) && n >= 0 && n <= 1000));
const executablePath = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', chromium.executablePath()].find(path => path && existsSync(path));
assert.ok(executablePath, 'Set CHROME_PATH to the installed Chrome or Chromium executable.');
const built = new URL('../.wrangler/site/', import.meta.url);
const assets = existsSync(new URL('index.html', built)) ? built : undefined;
const sample = await workload({ bindingMs, assets });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
globalThis.caches = { default: { match: async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }) } };
globalThis.fetch = async () => { throw new Error('Outbound traffic is disabled for benchmarks.'); };
const routes = [
  ['Directory', '/', '#list > li:nth-child(20)'],
  ['Feed', '/feed', '#feed > li'],
  ['Launches', '/launches', '#list > li'],
  ['Profile', '/profile#' + sample.key, '#who:not([hidden]) #name'],
  ['Asks', '/asks', '#list > li'],
  ['Return', '/', '#list > li:nth-child(20)'],
];
let origin, trace;
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' || !previewRequestAllowed(req.headers, origin) || !/^\/(?!\/)/.test(req.url)) {
      res.writeHead(403).end();
      return;
    }
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    const log = trace;
    if (rtt) await delay(rtt / 2);
    const response = await sample.request(new URL(req.url, origin), req.headers);
    const headers = Object.fromEntries(response.headers);
    let data = Buffer.from(await response.arrayBuffer());
    if (data.length > 256 && !headers['content-type']?.startsWith('image/')) {
      data = gzipSync(data);
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = data.length;
    if (rtt) await delay(rtt / 2);
    log?.push({ path: req.url, bytes: data.length, status: response.status });
    res.writeHead(response.status, headers).end(data);
  } catch (error) {
    console.error(error.message);
    res.writeHead(500).end();
  }
});
const browser = await chromium.launch({ executablePath, headless: true, args: [
  '--no-first-run', '--disable-background-networking', '--enable-precise-memory-info',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
] });
const runs = [];
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://localhost:' + server.address().port;
  for (let i = 0; i < rounds; i++) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
    const errors = [];
    const page = await context.newPage();
    const client = await context.newCDPSession(page);
    await client.send('Performance.enable');
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(selectors => {
      const selector = selectors[location.pathname];
      if (!selector) return;
      new PerformanceObserver(list => {
        window.lastPaint = list.getEntries().at(-1).startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      const observer = new MutationObserver(() => {
        if (!document.querySelector(selector)?.textContent.trim()) return;
        observer.disconnect();
        requestAnimationFrame(() => { window.readyAt = performance.now(); });
      });
      observer.observe(document, { childList: true, subtree: true, attributes: true });
    }, Object.fromEntries(routes.map(([, url, selector]) => [url.split('#')[0], selector])));
    const metrics = async () => Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    for (const [name, path] of routes) {
      trace = [];
      await page.goto(origin + path);
      try {
        await page.waitForFunction(() => window.readyAt > 0 && performance.getEntriesByName('first-contentful-paint').length, null, { timeout: 8000 });
      } catch (error) {
        console.error({ name, errors, trace, text: (await page.locator('body').innerText()).slice(0, 240) });
        throw error;
      }
      await page.waitForLoadState('networkidle');
      const result = await page.evaluate(() => {
        const [nav] = performance.getEntriesByType('navigation');
        return {
          ttfb: nav.responseStart, interactive: nav.domInteractive,
          fcp: performance.getEntriesByName('first-contentful-paint')[0].startTime,
          ready: window.readyAt, lcp: window.lastPaint, elements: document.getElementsByTagName('*').length,
          transfer: nav.transferSize + performance.getEntriesByType('resource').reduce((sum, r) => sum + r.transferSize, 0),
        };
      });
      const after = await metrics();
      await client.send('HeapProfiler.collectGarbage');
      const heap = await client.send('Runtime.getHeapUsage');
      assert.deepEqual(errors, []);
      assert.deepEqual(trace.filter(r => r.status >= 400), []);
      const stats = { ...result, taskMs: after.TaskDuration * 1000, heap: heap.usedSize,
        requests: trace.length, bytes: trace.reduce((n, r) => n + r.bytes, 0) };
      runs.push({ name, stats, ...(i === 0 && { trace }) });
    }
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
  sample.close();
}
const medians = {};
for (const [name] of routes) {
  const rows = runs.filter(run => run.name === name).map(run => run.stats);
  medians[name] = Object.fromEntries(Object.keys(rows[0]).map(key => {
    const values = rows.map(row => row[key]).sort((a, b) => a - b);
    return [key, Math.round(values[Math.floor(values.length / 2)] * 10) / 10];
  }));
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ browser: browser.version(), rounds, rtt, bindingMs, width, built: !!assets, medians, runs }, null, 2));
else console.table(medians);
