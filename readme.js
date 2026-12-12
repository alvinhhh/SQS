// A member's README: GitHub-flavoured markdown turned into a small tree of plain data.
//
// Nothing a member writes is ever sent to a browser as HTML. The markdown (and the little HTML
// GitHub allows inside it) is parsed here, reduced to the tags and attributes listed below, and
// sent as data; the page builds its own elements from that. Pictures are never loaded from where
// the member said: every address is swapped for one on this site (see image-proxy.js).

import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { imageAddress } from './image-proxy.js';

// Stored trees carry this number. Raise it when the rules below change, and older trees are
// rebuilt from their markdown the next time they are read.
export const README_VERSION = 1;
// Turning markdown into a tree is the most processor time anything on this site takes: a few
// milliseconds per thousand characters, more the first time after the Worker starts. So it is done
// only when a README is saved or previewed, never when one is read.
export const MAX_README = 10000;
export const MAX_IMAGES = 40;
export const MAX_VIDEOS = 6;
const MAX_NODES = 4000;
const MAX_DEPTH = 24;

const ALIGNABLE = ['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'img'];
const PLAIN = ['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code',
  'em', 'strong', 'del', 'kbd', 'sub', 'sup', 'hr', 'br', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'details', 'summary', 'a', 'img'];
export const README_TAGS = [...PLAIN, 'check', 'video'];
const SAME_AS = { b: 'strong', i: 'em', s: 'del', strike: 'del', center: 'div', span: null, section: null, tfoot: 'tbody' };
// Left out along with everything inside them. Any other unknown tag is dropped but its words stay.
const DISCARD = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'noscript',
  'textarea', 'select', 'button', 'form', 'title', 'head', 'canvas', 'audio', 'video', 'picture', 'source']);
// Line breaks between these are layout in the markdown, not words.
const NO_LOOSE_TEXT = new Set(['ul', 'ol', 'table', 'thead', 'tbody', 'tr', 'details']);

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw).use(rehypeSanitize, { ...defaultSchema, tagNames: [...defaultSchema.tagNames, 'center'], strip: [...DISCARD] });

export function linkAddress(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol === 'mailto:') return url.href;
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url.href;
}

// A video that can be played in place: { kind: 'youtube' | 'drive', id, start? } for the address
// of a YouTube video or a Google Drive file, or null for anything else. Only the id is kept; the
// player's address is built from it by the page, never taken from what was typed.
export function videoAddress(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
  if (host === 'drive.google.com') {
    const id = /^\/file\/d\/([A-Za-z0-9_-]{10,100})(?:\/|$)/.exec(url.pathname)?.[1] || (url.pathname === '/open' ? url.searchParams.get('id') : null);
    return id && /^[A-Za-z0-9_-]{10,100}$/.test(id) ? { kind: 'drive', id } : null;
  }
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:embed|shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  // Where to start: "90", "90s" or "1m30s".
  const at = /^(?:(\d{1,2})h)?(?:(\d{1,3})m)?(?:(\d{1,5})s?)?$/.exec(url.searchParams.get('t') || url.searchParams.get('start') || '');
  const start = at ? Number(at[1] || 0) * 3600 + Number(at[2] || 0) * 60 + Number(at[3] || 0) : 0;
  return { kind: 'youtube', id, ...(start > 0 && start < 86400 ? { start } : {}) };
}

const size = (value) => (/^\d{1,4}%?$/.test(String(value ?? '')) ? String(value) : null);
const span = (value) => (Number.isInteger(Number(value)) && Number(value) > 1 && Number(value) <= 20 ? Number(value) : null);
const text = (node) => (node.type === 'text' ? node.value : (node.children || []).map(text).join(''));

// { tree, images }: the tree is a list of nodes, each either a string or { t: tag, a: attributes, c: children }.
// With `videos`, the address of a YouTube video or a Google Drive file on a line of its own becomes
// a player, as a bare video address does in a GitHub README.
export function renderReadme(markdown, { videos = false } = {}) {
  const source = String(markdown || '');
  if (!source.trim()) return { tree: [], images: 0 };
  const root = parser.runSync(parser.parse(source));
  const count = { nodes: 0, images: 0, videos: 0 };

  // The video a paragraph stands for: it holds one link and nothing else, and the link's words are
  // its own address (so "[watch this](address)" stays a link).
  function videoIn(node) {
    if (!videos || node.tagName !== 'p' || count.videos >= MAX_VIDEOS) return null;
    const parts = (node.children || []).filter((child) => !(child.type === 'text' && !child.value.trim()));
    if (parts.length !== 1 || parts[0].type !== 'element' || parts[0].tagName !== 'a') return null;
    const href = String((parts[0].properties || {}).href || '');
    const shown = text(parts[0]).trim();
    if (!href || (shown !== href && 'https://' + shown !== href)) return null;
    return videoAddress(href);
  }

  function children(parent, depth, tag) {
    const out = [];
    for (const child of parent.children || []) {
      if (count.nodes >= MAX_NODES) break;
      const made = convert(child, depth);
      for (const node of Array.isArray(made) ? made : [made]) {
        if (node == null || node === '') continue;
        if (typeof node === 'string' && NO_LOOSE_TEXT.has(tag) && !node.trim()) continue;
        if (typeof node === 'string' && typeof out.at(-1) === 'string') out[out.length - 1] += node;
        else out.push(node);
      }
    }
    return out;
  }

  function convert(node, depth) {
    if (node.type === 'text') { count.nodes += 1; return node.value; }
    if (node.type !== 'element') return null;
    const name = node.tagName;
    if (DISCARD.has(name)) return null;
    // Too deep to be anyone's real formatting: keep the words, drop the structure.
    if (depth >= MAX_DEPTH) return text(node);
    const props = node.properties || {};

    if (name === 'input') {
      if (props.type !== 'checkbox') return null;
      count.nodes += 1;
      return { t: 'check', a: props.checked ? { checked: true } : {}, c: [] };
    }
    const tag = Object.hasOwn(SAME_AS, name) ? SAME_AS[name] : (PLAIN.includes(name) ? name : null);
    if (!tag) return children(node, depth + 1);
    count.nodes += 1;
    const video = videoIn(node);
    if (video) {
      count.videos += 1;
      // YouTube's still for the video, which reaches the reader through this site like any picture.
      return { t: 'video', a: video.kind === 'youtube' ? { ...video, poster: 'https://i.ytimg.com/vi/' + video.id + '/hqdefault.jpg' } : video, c: [] };
    }

    const a = {};
    if (name === 'center') a.align = 'center';
    if (ALIGNABLE.includes(tag) && ['left', 'center', 'right'].includes(props.align)) a.align = props.align;
    if (tag === 'a') {
      const href = linkAddress(props.href);
      if (!href) return children(node, depth + 1);
      a.href = href;
    }
    if (tag === 'img') {
      const alt = typeof props.alt === 'string' ? props.alt.slice(0, 300) : '';
      const address = imageAddress(props.src);
      if (!address || count.images >= MAX_IMAGES) return alt;
      count.images += 1;
      a.src = address.href;
      if (alt) a.alt = alt;
      if (typeof props.title === 'string' && props.title) a.title = props.title.slice(0, 300);
      if (size(props.width)) a.width = size(props.width);
      if (size(props.height)) a.height = size(props.height);
      return { t: 'img', a, c: [] };
    }
    if (tag === 'ol' && Number.isInteger(Number(props.start)) && Number(props.start) >= 0) a.start = Number(props.start);
    if (tag === 'td' || tag === 'th') {
      if (span(props.colSpan)) a.colspan = span(props.colSpan);
      if (span(props.rowSpan)) a.rowspan = span(props.rowSpan);
    }
    if (tag === 'details' && props.open) a.open = true;
    return { t: tag, a, c: tag === 'hr' || tag === 'br' ? [] : children(node, depth + 1, tag) };
  }

  const tree = children(root, 0).filter((node) => typeof node !== 'string' || node.trim());
  return { tree, images: count.images };
}

// Stored trees are a rendering cache. Check the nested structure before walking
// it or signing picture URLs. Corrupt entries can be rebuilt from the original text.
function validTree(tree, videos) {
  let nodes = 0, images = 0, players = 0;
  function valid(children, depth) {
    if (!Array.isArray(children) || depth > MAX_DEPTH) return false;
    return children.every(node => {
      if (++nodes > MAX_NODES) return false;
      if (typeof node === 'string') return true;
      if (!node || !README_TAGS.includes(node.t) || !node.a || typeof node.a !== 'object' || Array.isArray(node.a)) return false;
      const { t, a, c } = node;
      if (Object.values(a).some(value => !['string', 'number', 'boolean'].includes(typeof value))) return false;
      if (t === 'img' && (!imageAddress(a.src) || ++images > MAX_IMAGES)) return false;
      if (t === 'a' && !linkAddress(a.href)) return false;
      if (t === 'video') {
        if (!videos || ++players > MAX_VIDEOS || !['youtube', 'drive'].includes(a.kind)
            || typeof a.id !== 'string' || !/^[a-zA-Z0-9_-]{10,100}$/.test(a.id)
            || (a.poster && !imageAddress(a.poster))) return false;
      }
      if ((t === 'img' || t === 'video') && c?.length !== 0) return false;
      return valid(c, depth + 1);
    });
  }
  return valid(tree, 0);
}

export function storedTree(text, version, markdown, { videos = false } = {}) {
  if (Number(version) === README_VERSION) {
    try {
      const tree = JSON.parse(text);
      if (validTree(tree, videos)) return tree;
    } catch { /* rebuild from markdown */ }
  }
  if (typeof markdown !== 'string' || markdown.length > MAX_README) return [];
  try { return renderReadme(markdown, { videos }).tree; } catch { return []; }
}

// The same tree with each picture's address replaced by this site's own address for it.
export async function withProxiedImages(tree, proxied) {
  const out = [];
  for (const node of tree || []) {
    if (typeof node === 'string') { out.push(node); continue; }
    if (node.t === 'img') out.push({ ...node, a: { ...node.a, src: await proxied(node.a.src) } });
    else if (node.t === 'video') out.push(node.a.poster ? { ...node, a: { ...node.a, poster: await proxied(node.a.poster) } } : node);
    else out.push({ ...node, c: await withProxiedImages(node.c, proxied) });
  }
  return out;
}
