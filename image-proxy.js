// Pictures in a member's README are fetched by this site, never by the reader's browser.
//
// A picture loaded straight from the address a member typed would tell that address who is
// reading the page (their IP address, their browser, and when). So the page only ever asks this
// site for a picture, and this site fetches it with nothing attached: no cookies, no referrer,
// nothing about the reader.
//
// The address a picture is served from carries a signature made with the site's secret. Only
// addresses this site wrote into a page can be fetched, so it cannot be used as a general proxy.

const WEEK = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_HOPS = 3;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml']);

// An address a picture may be fetched from, as a URL, or null. Only ordinary public https
// addresses: no logins in the address, no odd ports, no bare IP addresses or local names.
export function imageAddress(value, ownHost = '') {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host)) return null;
  if (ownHost && host === ownHost.toLowerCase()) return null;
  url.hash = '';
  return url;
}

const keys = new Map();
function signingKey(secret) {
  if (!keys.has(secret)) {
    keys.set(secret, crypto.subtle.importKey('raw', new TextEncoder().encode('image-proxy:' + secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  }
  return keys.get(secret);
}

const toBase64Url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64Url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const memberSigned = (period, payload) => new TextEncoder().encode('mimg:' + period + '\n' + payload);
export const MEMBER_IMAGE_KINDS = ['page', 'launches', 'preview'];

// This site's address for a member's picture. Signed over who owns it and which page, launch or
// unsaved preview it belongs to, so the server rechecks live visibility, moderation hides,
// omissions, and session revocation on every request. Stops working after one to two weeks.
export async function memberImagePath(address, { owner, kind, item = null }, secret, now = Date.now()) {
  const period = Math.floor(now / WEEK);
  const body = kind === 'preview'
    ? { url: address, owner, kind }
    : { ref: await pictureRef(address, secret), owner, kind, ...(item !== null ? { item } : {}) };
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(body)));
  const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), memberSigned(period, payload));
  return '/img/' + period + '/' + toBase64Url(new Uint8Array(signature)) + '/' + payload;
}

// What a member /img/ address was signed for: { owner, kind, ref?, item?, url? }, or null.
export async function memberImageRequest(pathname, secret, now = Date.now()) {
  const match = /^\/img\/(\d{1,6})\/([A-Za-z0-9_-]{43})\/([A-Za-z0-9_-]{1,4000})$/.exec(pathname);
  if (!match) return null;
  const period = Number(match[1]);
  const current = Math.floor(now / WEEK);
  if (period !== current && period !== current - 1) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), fromBase64Url(match[2]), memberSigned(period, match[3]));
    if (!valid) return null;
    const signed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(match[3])));
    if (!signed || !/^[0-9a-f]{64}$/.test(String(signed.owner || '')) || !MEMBER_IMAGE_KINDS.includes(signed.kind)) return null;
    if (signed.kind === 'preview') {
      if (!imageAddress(signed.url)) return null;
      return { owner: signed.owner, kind: 'preview', url: signed.url };
    }
    if (!/^[0-9a-f]{64}$/.test(String(signed.ref || ''))) return null;
    if (signed.kind === 'launches' && !(Number.isSafeInteger(signed.item) && signed.item > 0)) return null;
    return { owner: signed.owner, kind: signed.kind, ref: signed.ref, ...(signed.kind === 'launches' ? { item: signed.item } : {}) };
  } catch {
    return null;
  }
}

const refused = (status) => new Response(null, { status });

async function fetchPicture(address, ownHost, signal) {
  let url = imageAddress(address, ownHost);
  for (let hop = 0; url && hop <= MAX_HOPS; hop += 1) {
    const response = await fetch(url.href, {
      redirect: 'manual',
      signal,
      headers: { Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8', 'User-Agent': 'Mozilla/5.0 (compatible; image-proxy)' },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      await response.body?.cancel().catch(() => {});
      // Every stop on the way is held to the same rules as the first address.
      if (!location?.trim()) return null;
      try { url = imageAddress(new URL(location, url).href, ownHost); } catch { return null; }
      continue;
    }
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return null; }
    const type = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    const stated = Number(response.headers.get('Content-Length'));
    if (!TYPES.has(type) || (Number.isFinite(stated) && stated > MAX_BYTES) || !response.body) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    // Finish checking the size before serving any untrusted origin bytes.
    // One immutable body can back both the cache write and the response.
    return { type, body: new Blob(chunks, { type }) };
  }
  return null;
}

function pictureResponse({ type, body }, cacheControl) {
  return new Response(body, { headers: {
    'Content-Type': type,
    'Cache-Control': cacheControl,
    // A picture can be an SVG, which is a document. Opened on its own it runs nothing and can
    // reach nothing, and it is never treated as part of this site.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Content-Disposition': 'inline; filename="image"',
    'Cross-Origin-Resource-Policy': 'same-origin',
  } });
}

// ---------- pictures for guests ----------
//
// Guests never get /img/ addresses: those prove only that a page once held the picture. A guest's
// address (/gimg/) is signed over who the picture belongs to and what it is part of, so the
// server can check, on every request, that the member still shows that to guests.

const guestKeys = new Map();
function guestSigningKey(secret) {
  if (!guestKeys.has(secret)) {
    guestKeys.set(secret, crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  }
  return guestKeys.get(secret);
}
const guestSigned = (period, payload) => new TextEncoder().encode('gimg:' + period + '\n' + payload);
export const GUEST_IMAGE_KINDS = ['page', 'launches'];

export async function pictureRef(address, secret) {
  const sig = await crypto.subtle.sign('HMAC', await guestSigningKey(secret), new TextEncoder().encode('gimg-ref:' + String(address || '')));
  return Array.from(new Uint8Array(sig), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// `owner` is the member's guest key (guests.js), never their Discord ID; `kind` is 'page' or
// 'launches'; `item` the launch's number. Only a keyed HMAC `ref` of the upstream URL is carried
// in the path, so upstream image addresses are never disclosed or verifiable by external guests.
export async function guestImagePath(address, { owner, kind, item = null }, secret, now = Date.now()) {
  const period = Math.floor(now / WEEK);
  const ref = await pictureRef(address, secret);
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({ ref, owner, kind, ...(item !== null ? { item } : {}) })));
  const signature = await crypto.subtle.sign('HMAC', await guestSigningKey(secret), guestSigned(period, payload));
  return '/gimg/' + period + '/' + toBase64Url(new Uint8Array(signature)) + '/' + payload;
}

// What a /gimg/ address was signed for, { ref, owner, kind, item? }, or null.
export async function guestImageRequest(pathname, secret, now = Date.now()) {
  const match = /^\/gimg\/(\d{1,6})\/([A-Za-z0-9_-]{43})\/([A-Za-z0-9_-]{1,4000})$/.exec(pathname);
  if (!match) return null;
  const period = Number(match[1]);
  const current = Math.floor(now / WEEK);
  if (period !== current && period !== current - 1) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await guestSigningKey(secret), fromBase64Url(match[2]), guestSigned(period, match[3]));
    if (!valid) return null;
    const signed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(match[3])));
    if (!signed || !/^[0-9a-f]{64}$/.test(String(signed.ref || '')) || typeof signed.owner !== 'string' || !GUEST_IMAGE_KINDS.includes(signed.kind)) return null;
    if (signed.kind === 'launches' && !(Number.isSafeInteger(signed.item) && signed.item > 0)) return null;
    return signed;
  } catch {
    return null;
  }
}

// Fetches (or finds at the edge) the picture at `address` and answers with it.
export async function servePicture(request, address, { limit, ctx, signal, cacheControl = 'private, max-age=86400' } = {}) {
  const url = new URL(request.url);

  // One copy is kept at Cloudflare's edge for a day so a popular page is not fetched again for
  // every reader. The copy is filed under the picture's own address, not the signed one.
  const store = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKey = new Request(url.origin + '/img-cache/' + toBase64Url(new TextEncoder().encode(address)));
  if (store) {
    try {
      const kept = await store.match(cacheKey);
      // Only validated pictures enter this cache. Pass the stream through
      // with fresh per-request headers instead of copying up to 5 MiB.
      if (kept?.ok && kept.body) return pictureResponse({ type: kept.headers.get('Content-Type'), body: kept.body }, cacheControl);
    } catch { /* the edge copy is a convenience: fetch instead */ }
  }
  if (limit && !(await limit())) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });

  let picture;
  try { picture = await fetchPicture(address, url.hostname, signal || AbortSignal.timeout(10000)); } catch { picture = null; }
  if (!picture) return refused(502);
  if (store) {
    const keeping = store.put(cacheKey, pictureResponse(picture, 'public, max-age=86400')).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(keeping);
  }
  return pictureResponse(picture, cacheControl);
}
