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
const slowdown = Number(process.env.BENCH_CPU ?? 1);
const kbps = Number(process.env.BENCH_KBPS ?? 0);
const check = process.argv.includes('--check');
assert.ok(Number.isInteger(width) && width >= 320 && width <= 3840);
assert.ok(Number.isFinite(slowdown) && slowdown >= 1 && slowdown <= 12);
assert.ok(Number.isFinite(kbps) && kbps >= 0 && kbps <= 100000);
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 100);
assert.ok([rtt, bindingMs].every(n => Number.isFinite(n) && n >= 0 && n <= 1000));
const executablePath = [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', chromium.executablePath()].find(path => path && existsSync(path));
assert.ok(executablePath, 'Set CHROME_PATH to the installed Chrome or Chromium executable.');
const built = new URL('../.wrangler/site/', import.meta.url);
const assets = existsSync(new URL('index.html', built)) ? built : undefined;
const sample = await workload({ published: true, storedTrees: process.env.BENCH_REBUILD !== '1', bindingMs, assets });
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
// Keep interaction checks out of the timing samples. Exercise the built
// modules and actual focus, hash navigation, scrolling and abort behavior.
async function checkActions(page) {
  page.setDefaultTimeout(8000);
  const wait = fn => page.waitForFunction(fn);
  const visible = selector => page.locator(selector).first().waitFor({ state: 'visible' });
  const fits = async name => assert.equal(await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, name);
  assert.ok(await page.locator('#member-tags select option').count() > 40, 'the complete tag picker is available');
  if (width < 600) {
    await page.locator('.nav-menu').click();
    await visible('.nav-panel');
    await page.locator('.nav-menu').click();
  }
  await page.locator('#theme').click();
  await wait(() => document.documentElement.dataset.theme === 'dark');
  await page.locator('#theme').click();
  await page.locator('#q').fill('builder 13');
  await page.locator('#q').press('Enter');
  await wait(() => document.querySelector('#count').textContent.includes(' of '));
  assert.ok(!page.url().includes('builder'));
  await page.locator('#clear').click();
  await wait(() => !document.querySelector('#count').textContent.includes(' of '));
  await page.locator('[data-sort="az"]').click();
  await visible('[data-sort="az"][aria-pressed="true"]');
  const robotics = page.locator('#subjects button').filter({ hasText: 'Robotics' });
  await robotics.click();
  await visible('#subjects button[aria-pressed="true"]');
  await robotics.click();
  await wait(() => !document.querySelector('#subjects button[aria-pressed="true"]'));
  await page.locator('#list .more').first().click();
  await visible('#list .more:has-text("Show less")');
  for (let i = 0; i < 12; i++) {
    const count = await page.locator('#list > li').count();
    if (count === 169) break;
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForFunction(previous => document.querySelectorAll('#list > li').length > previous, count);
  }
  assert.equal(await page.locator('#list > li').count(), 169);
  assert.equal(await page.locator('#list > li h2').evaluateAll(rows => new Set(rows.map(row => row.textContent)).size), 169);
  assert.equal(await page.locator('#list .more:has-text("Show less")').count(), 1);
  await fits('long directory');
  for (const [path, selector, api] of [
    ['/launches#1-comments', '#post-view', 'launch'], ['/asks#archive', '#board-controls', 'asks'],
    ['/network', '#network-view', 'network'], ['/times', '#issue-content', 'sunday'],
    ['/local', '#now-view', 'radar'], ['/guests', '#content > *', 'guests'],
    ['/profile#' + sample.key, '#who', 'profile'],
  ]) {
    trace = [];
    await page.goto(origin + path);
    await visible(selector);
    await page.waitForLoadState('networkidle');
    await fits(path.split('#')[0]);
    assert.deepEqual(trace.filter(r => r.path.startsWith('/api/')).map(r => r.path), ['/api/' + api]);
  }
  trace = [];
  await page.locator('#nav-q').fill('robotics');
  await page.locator('#nav-q').press('Enter');
  await visible('#results .people li');
  await page.waitForLoadState('networkidle');
  assert.equal(page.url(), origin + '/feed');
  assert.deepEqual(trace.filter(r => r.path.startsWith('/api/')).map(r => r.path), ['/api/search']);
  assert.equal(await page.locator('#q').inputValue(), 'robotics');
  await fits('search');
}

// Stop the page module in transit while the user types and opens the
// menu. The first unfiltered response is already allowed to finish.
async function checkEarlyInput(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const gate = Promise.withResolvers();
  try {
    await page.route(/\/index\.[a-f0-9]{20}\.js$/, async route => {
      await gate.promise;
      await route.continue();
    });
    await page.goto(origin + '/', { waitUntil: 'commit' });
    await page.locator('#q').fill('builder 13');
    await page.locator('.nav-menu').click();
    await page.locator('.nav-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#list > li').count(), 0);
    gate.resolve();
    await page.waitForFunction(() => document.querySelector('#count').textContent.includes(' of '));
    assert.equal(await page.locator('#q').inputValue(), 'builder 13');
    assert.ok(await page.locator('#list h2 mark').count() > 0);
    await page.locator('.nav-menu').click();
    await page.locator('.nav-panel').waitFor({ state: 'hidden' });
    assert.equal(page.url(), origin + '/');
    assert.deepEqual(errors, []);
  } finally {
    gate.resolve();
    await page.close();
  }
}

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
    if (slowdown > 1) await client.send('Emulation.setCPUThrottlingRate', { rate: slowdown });
    if (kbps) await client.send('Network.emulateNetworkConditions', { offline: false, latency: 0,
      downloadThroughput: kbps * 125, uploadThroughput: kbps * 125 });
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(selectors => {
      const selector = selectors[location.pathname];
      if (!selector) return;
      window.layoutShift = 0;
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.layoutShift += entry.value;
      }).observe({ type: 'layout-shift', buffered: true });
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
          ready: window.readyAt, lcp: window.lastPaint, shift: window.layoutShift,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          elements: document.getElementsByTagName('*').length,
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
      if (check) {
        assert.equal(stats.overflow, 0, name + ' overflows the viewport');
        assert.equal(trace.filter(r => r.path.startsWith('/api/')).length, 1, name + ' duplicated a read');
        if (name === 'Return') {
          assert.equal(trace.filter(r => /\.(?:css|js)$/.test(r.path)).length, 0, 'code should be cached');
          assert.ok(stats.bytes < 9000, 'repeat directory transfer');
        }
        if (name === 'Directory') assert.ok(stats.bytes < 28000, 'first directory transfer');
      }
      runs.push({ name, stats, ...(i === 0 && { trace }) });
    }
    if (check && i === rounds - 1) {
      await checkActions(page);
      assert.deepEqual(errors, []);
    }
    await context.close();
  }
  if (check) await checkEarlyInput(browser);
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
    return [key, Math.round(values[Math.floor(values.length / 2)] * 1000) / 1000];
  }));
}
if (check) {
  for (const [name, result] of Object.entries(medians)) {
    assert.ok(result.shift <= 0.1, name + ' layout shift was ' + result.shift);
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ browser: browser.version(), rounds, rtt, bindingMs, width, slowdown, kbps, built: !!assets, medians, runs }, null, 2));
else console.table(medians);
