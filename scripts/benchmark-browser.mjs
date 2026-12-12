// Isolated member journeys. Use an installed Chromium-based browser, an in-memory
// SQLite catalog and loopback HTTP. No cookies or credentials from the operator.
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readFileSync } from 'node:fs';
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
const searchOnly = process.argv.includes('--search');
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
const posts = Number(process.env.BENCH_POSTS ?? 1);
const sample = await workload({ published: true, storedTrees: process.env.BENCH_REBUILD !== '1', posts, bindingMs, assets });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
globalThis.caches = { default: { match: async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }) } };
globalThis.fetch = async () => { throw new Error('Outbound traffic is disabled for benchmarks.'); };
const routes = [
  ['Directory', '/', '#list > li:nth-child(20)'],
  ['Feed', '/feed', '#feed > li'],
  ['Launches', '/launches', '#list > li'],
  ['Profile', '/profile#' + sample.key, '#who:not([hidden]) #name'],
  ['Asks', '/asks', '#list > li:nth-child(' + posts + ')'],
  ['Return', '/', '#list > li:nth-child(20)'],
];
if (process.argv.includes('--extended')) routes.splice(-1, 0,
  ['Network', '/network', '#network-list > li'],
  ['Local', '/local', '#now-list > li'],
  ['Times', '/times', '#issue-content:not([hidden])'],
  ['Discussion', '/launches#1-comments', '#launch-discussion .comment-list > li'],
);
const searches = [
  ['Directory', '/', '#empty', 'directory'],
  ['Feed', '/feed', '#empty', 'search'],
  ['Launches', '/launches', '#empty', 'launches'],
  ['Asks', '/asks', '#empty', 'asks'],
  ['Network', '/network', '#network-empty', 'network'],
  ['Local', '/local', '#now-empty', 'radar'],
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
// Time an explicit submission after the initial list is usable. Search for
// something absent so every page has a distinct, observable result to paint.
async function measureSearch(page, path, selector, api) {
  await page.goto(origin + path, { waitUntil: 'networkidle' });
  const input = page.locator('#q');
  await input.waitFor({ state: 'visible', timeout: 8000 });
  await page.evaluate(selector => {
    const empty = document.querySelector(selector);
    if (!empty?.hidden) throw new Error('The initial list should have results.');
    document.querySelector('#q').addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      const submitted = performance.now();
      const observer = new MutationObserver(() => {
        if (empty.hidden) return;
        observer.disconnect();
        requestAnimationFrame(() => { window.searchTiming = { submitted, ready: performance.now() - submitted }; });
      });
      observer.observe(empty, { attributes: true });
    }, { capture: true });
    performance.clearResourceTimings();
  }, selector);
  trace = [];
  await input.fill('unfindable');
  await input.press('Enter');
  await page.waitForFunction(() => window.searchTiming, null, { timeout: 8000 });
  await page.waitForLoadState('networkidle');
  const stats = await page.evaluate(() => {
    const { submitted, ready } = window.searchTiming;
    const request = performance.getEntriesByType('resource').find(item => item.initiatorType === 'fetch');
    return { dispatch: request.startTime - submitted, ready };
  });
  assert.ok(!page.url().includes('unfindable'));
  assert.deepEqual(trace.filter(r => r.path.startsWith('/api/')).map(r => r.path), ['/api/' + api]);
  assert.equal(trace.some(r => r.status >= 400), false);
  if (check) assert.ok(stats.dispatch < 100, path + ' delayed an explicit search');
  return { ...stats, requests: trace.length, bytes: trace.reduce((n, r) => n + r.bytes, 0) };
}

// Keep interaction checks out of the timing samples. Exercise the built
// modules and actual focus, hash navigation, scrolling and abort behavior.
async function checkActions(page) {
  page.setDefaultTimeout(8000);
  const wait = fn => page.waitForFunction(fn);
  const visible = selector => page.locator(selector).first().waitFor({ state: 'visible' });
  const fits = async name => assert.equal(await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, name);
  const checkFollow = async () => {
    const follow = page.locator('.name-line > .follow').first();
    await follow.scrollIntoViewIfNeeded();
    const metrics = await follow.evaluate(button => {
      const name = button.previousElementSibling;
      const title = name.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      const firstLine = title.top + parseFloat(getComputedStyle(name).lineHeight) / 2;
      return { gap: box.left - title.right, offset: Math.abs(box.top + box.height / 2 - firstLine),
        height: box.height, size: parseFloat(getComputedStyle(button).fontSize) };
    });
    assert.ok(metrics.gap >= 4 && metrics.gap <= 12 && metrics.offset <= 4, 'Follow sits beside the first line of the name');
    assert.ok(metrics.height <= 24 && metrics.size >= 12 && metrics.size <= 13, 'compact Follow button');
  };
  assert.ok(await page.locator('#member-tags select option').count() > 40, 'the complete tag picker is available');
  await checkFollow();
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
    if (path.startsWith('/profile#')) await checkFollow();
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
  if (posts > 1) {
    await page.goto(origin + '/asks');
    const last = page.locator('#list > .entry').last();
    await last.scrollIntoViewIfNeeded();
    assert.equal(await page.locator('#list > .entry').count(), posts);
    assert.equal(await page.locator('#list form').count(), 0);
    await last.locator('.report-open').click();
    await last.locator('.report-form input').fill('Unsent');
    await last.locator('.report-form button', { hasText: 'Cancel' }).click();
    await last.locator('.report-open').click();
    assert.equal(await last.locator('.report-form input').inputValue(), 'Unsent');
    await last.locator('.discussion summary').click();
    await last.getByRole('button', { name: 'Add a comment' }).click();
    const draft = last.locator('.discussion textarea');
    await draft.fill('Draft');
    await last.locator('.discussion summary').click();
    await last.locator('.discussion summary').click();
    assert.equal(await draft.inputValue(), 'Draft');
    assert.equal(await page.locator('#list form').count(), 2);
    await fits('long board');
  }
}

// Stop the page module in transit while the user types and opens the
// menu. The first unfiltered response is already allowed to finish.
async function checkEarlyInput(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const gate = Promise.withResolvers();
  const feed = Promise.withResolvers();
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
    await page.route(/\/home\.[a-f0-9]{20}\.js$/, async route => {
      await feed.promise;
      await route.continue();
    });
    trace = [];
    await page.goto(origin + '/feed', { waitUntil: 'commit' });
    await page.locator('#q').fill('robotics');
    feed.resolve();
    await page.locator('#results .people li').first().waitFor({ state: 'visible' });
    await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('#q').inputValue(), 'robotics');
    assert.equal(page.url(), origin + '/feed');
    assert.deepEqual(trace.filter(item => item.path.startsWith('/api/')).map(item => item.path), ['/api/home', '/api/search']);
    assert.deepEqual(errors, []);
  } finally {
    gate.resolve();
    feed.resolve();
    await page.close();
  }
}

// Simulate a release between opening the guest page and loading the module
// that is only needed after admission. A fresh tab must never need the alias.
async function checkGuestImport(browser, stale) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  try {
    const imports = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/catalog-posts.')) imports.push(path);
    });
    await page.route('**/api/guest/me', route => route.fulfill({ json: { guest: { name: 'Guest', cosigners: [] } } }));
    await page.route('**/api/guest/view', route => route.fulfill({ json: { people: [] } }));
    if (stale) {
      const old = '/catalog-posts.' + '0'.repeat(20) + '.js';
      await page.route(/\/guest\.[a-f0-9]{20}\.js$/, route => {
        const file = new URL(route.request().url()).pathname.slice(1);
        const code = readFileSync(new URL(file, assets), 'utf8').replace(/\/catalog-posts\.[a-f0-9]{20}\.js/, old);
        return route.fulfill({ body: code, contentType: 'text/javascript' });
      });
      await page.route('**' + old, route => route.fulfill({ status: 404 }));
    }
    await page.goto(origin + '/guest');
    await page.locator('#view:not([hidden]) > *').first().waitFor({ timeout: 5000 });
    assert.equal(imports.length, stale ? 3 : 1);
    assert.equal(imports.includes('/catalog-posts.js'), stale);
  } finally {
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
    if (searchOnly) {
      for (const [name, ...args] of searches) {
        const stats = await measureSearch(page, ...args);
        assert.deepEqual(errors, []);
        runs.push({ name, stats, ...(i === 0 && { trace }) });
      }
      await context.close();
      continue;
    }
    await page.addInitScript(selectors => {
      const selector = selectors[location.pathname + location.hash];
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
    }, Object.fromEntries(routes.map(([, url, selector]) => [url, selector])));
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
  if (check && !searchOnly) {
    await checkEarlyInput(browser);
    await checkGuestImport(browser, false);
    await checkGuestImport(browser, true);
  }
} finally {
  await browser.close();
  server.close();
  sample.close();
}
const medians = {};
for (const [name] of searchOnly ? searches : routes) {
  const rows = runs.filter(run => run.name === name).map(run => run.stats);
  medians[name] = Object.fromEntries(Object.keys(rows[0]).map(key => {
    const values = rows.map(row => row[key]).sort((a, b) => a - b);
    return [key, Math.round(values[Math.floor(values.length / 2)] * 1000) / 1000];
  }));
}
if (check && !searchOnly) {
  for (const [name, result] of Object.entries(medians)) {
    assert.ok(result.shift <= 0.1, name + ' layout shift was ' + result.shift);
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ browser: browser.version(), rounds, rtt, bindingMs, width, slowdown, kbps, posts, built: !!assets, medians, runs }, null, 2));
else console.table(medians);
