import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';

// Run the actual shared client in each page's own DOM and network context.
const pageSource = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const client = buildSync({
  entryPoints: [fileURLToPath(new URL('../public/catalog-posts.js', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'catalog', target: 'es2022',
}).outputFiles[0].text + '\ncatalog;';

export function runPage(script, globals) {
  const context = createContext({ AbortController, URL, URLSearchParams, crypto, ...globals });
  const api = runInContext(client, context);
  context.client = { ...api };
  for (const name of Object.keys(api)) if (name in globals) context.client[name] = globals[name];
  runInContext("'use strict';\n" + script.replace(/^import \{ (.+) \} from ['"].*catalog-(?:client|posts)\.js['"];$/m,
    (_, bindings) => 'const { ' + bindings.replaceAll(' as ', ': ') + ' } = client;')
    .replace("await import('/catalog-posts.js')", 'await Promise.resolve(client)'), context);
  return api;
}

export const settle = () => new Promise(resolve => setImmediate(resolve));

// No real timers or network. A late response can still be delivered after an
// abort, as when the browser has already finished receiving the response.
export function openPage(name, { hash = '', nav = {}, IntersectionObserver } = {}) {
  const html = pageSource(name + '.html');
  const { document, window: dom } = parseHTML(html);
  const path = { index: '/', home: '/feed', radar: '/local', sunday: '/times' }[name] || '/' + name;
  const calls = [], navigations = [], storage = new Map(), timers = new Map();
  const location = {
    pathname: path, origin: 'https://example.test', search: '', hash,
    assign: url => navigations.push(url), reload: () => navigations.push('reload'),
  };
  const replaceState = (_, __, url) => {
    navigations.push(url);
    location.hash = new URL(url, location.origin + path).hash;
  };
  const sessionStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  const matchMedia = () => ({ matches: false, addEventListener() {} });
  const window = Object.assign(new dom.EventTarget(), {
    matchMedia, scrollTo() {}, confirm: () => true, innerHeight: 900,
  });
  function Option(label, value) {
    const option = document.createElement('option');
    option.textContent = label;
    option.value = value;
    return option;
  }
  const script = name === 'index' ? html.match(/<script type="module">([\s\S]*?)<\/script>/)[1] : pageSource(name + '.js');
  const client = runPage(script, {
    window, document, location, matchMedia, HTMLElement: dom.HTMLElement, Option, navigator: {}, IntersectionObserver,
    sessionStorage, localStorage: sessionStorage, history: { replaceState, pushState: replaceState },
    setTimeout(fn, delay) { const id = { fn }; timers.set(id, delay); return id; },
    clearTimeout: id => timers.delete(id),
    fetch(url, options) {
      const { promise, resolve, reject } = Promise.withResolvers();
      const request = { url, ...options, resolve, reject, query: new URLSearchParams(options.headers['X-Catalog-Query']) };
      calls.push(request);
      if (url === '/api/me/nav') resolve(Response.json(nav));
      if (name === 'home' && url === '/api/sunday') resolve(Response.json({ issues: [] }));
      return promise;
    },
  });
  const requests = url => calls.filter(call => call.url === url);
  const last = url => {
    const call = requests(url).at(-1);
    assert.ok(call, 'Expected ' + url + ', got ' + calls.map(call => call.url).join(', '));
    return call;
  };
  const answer = async (request, data, status = 200) => {
    const call = typeof request === 'string' ? last(request) : request;
    call.resolve(data instanceof Response ? data : Response.json(data, { status }));
    await settle();
  };
  const fire = (node, type, fields) => node.dispatchEvent(Object.assign(new dom.Event(type, { bubbles: true, cancelable: true }), fields));
  const find = (selector, root = document) => {
    const node = root.querySelector(selector);
    assert.ok(node, 'Missing ' + selector + ' on ' + name + ' ' + (document.querySelector('#loading-text, #loading')?.textContent || ''));
    return node;
  };
  function button(label, root = document) {
    const node = [...root.querySelectorAll('button')].find(button => button.textContent === label);
    assert.ok(node, 'Missing button ' + label + ' on ' + name);
    return node;
  }
  function input(words, node = find('#q')) {
    node.value = words;
    fire(node, 'input');
  }
  function tick(delay) {
    for (const [id, due] of [...timers]) if (due === delay && timers.delete(id)) id.fn();
  }
  function go(hash) { location.hash = hash; fire(window, 'hashchange'); }
  return { document, window, client, storage, navigations, calls, timers, requests, last, answer, find, button, fire, input, tick, go };
}
