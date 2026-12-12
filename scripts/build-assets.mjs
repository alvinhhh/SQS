// Build only the catalog's known static assets. No directory data or
// environment values are inputs to the browser build.
import { build, transform } from 'esbuild';
import { parseHTML } from 'linkedom';
import { subjectNames, subjectVersion } from '../introduction-fields.js';
import { connectMenu, layoutNav } from '../public/catalog-client.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { firstRead } from './first-read.mjs';

const source = fileURLToPath(new URL('../public/', import.meta.url));
const output = fileURLToPath(new URL('../.wrangler/site', import.meta.url));
const read = name => readFileSync(join(source, name), 'utf8');
const pages = ['index', 'home', 'launches', 'asks', 'profile', 'sunday', 'radar', 'network', 'organizer', 'guests', 'guest', 'login', 'privacy'];
const styles = ['identity.css', 'nav.css', 'comments.css'];
const browserOptions = { minify: true, charset: 'utf8', legalComments: 'inline', target: ['es2020', 'safari15'] };
const minify = async (code, loader = 'js', format, define) =>
  (await transform(code, { ...browserOptions, loader, format, define })).code.trim();

export async function buildAssets(dest = output) {
  const stage = dest + '-stage-' + process.pid;
  mkdirSync(stage, { recursive: true });
  const save = (name, content) => writeFileSync(join(stage, name), content);
  const hashed = (name, extension, content) => {
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 20);
    const file = name + '.' + hash + '.' + extension;
    save(file, content);
    return '/' + file;
  };
  try {
    for (const file of ['demo.json', 'embed.png']) save(file, readFileSync(join(source, file)));
    for (const file of styles) save(file, await minify(read(file), 'css'));
    const common = hashed('catalog-client', 'css', await minify(
      ['comments.css', 'identity.css', 'nav.css'].map(read).join('\n'), 'css'));
    const shared = hashed('catalog-client', 'js', await minify(read('catalog-client.js'), 'js', 'esm',
      { SQS_STATIC_NAV: 'true' }));
    const posts = hashed('catalog-posts', 'js', await minify(
      read('catalog-posts.js').replaceAll('./catalog-client.js', shared), 'js', 'esm'));
    // Old tabs need the complete client, including the unbuilt navigation fallback.
    const legacy = await build({ ...browserOptions, format: 'esm', bundle: true, write: false,
      entryPoints: [join(source, 'catalog-posts.js')] });
    save('catalog-client.js', legacy.outputFiles[0].contents);
    save('catalog-posts.js', 'export * from "' + posts + '";');
    for (const page of pages) {
      let html = read(page + '.html');
      const member = !['guest', 'login', 'privacy'].includes(page);
      const module = html.match(/<script type="module"(?: src="\/([\w-]+\.js)")?>([\s\S]*?)<\/script>/);
      const head = [];
      if (member) {
        const path = { index: '/', home: '/feed', sunday: '/times', radar: '/local' }[page] || '/' + page;
        const header = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0];
        const { document } = parseHTML(header || '');
        const nav = document.getElementById('theme')?.parentElement;
        if (!nav) throw new Error('Missing member navigation for ' + page);
        layoutNav(nav, path);
        html = html.replace(header, () => document.querySelector('header').outerHTML)
          .replace('<div class="page">', '<div class="page"><div class="page-content">')
          .replace('<footer', '</div><footer');
      }
      if (module) {
        let code = module[1] ? read(module[1]) : module[2];
        const tags = page === 'index' ? { SQS_TAGS: JSON.stringify({ names: subjectNames, version: subjectVersion }) } : undefined;
        const usesPosts = code.includes('/catalog-posts.js');
        code = code.replace(/(['"])\.?\/catalog-(client|posts)\.js\1/g,
          (_, quote, name) => JSON.stringify(name === 'posts' ? posts : shared));
        // A guest may sign in from a tab opened before a deployment. Keep
        // the fast versioned import and resolve the live alias only on failure.
        if (page === 'guest') {
          const lazy = 'import("' + posts + '")';
          code = code.replace(lazy, lazy + '.catch(() => import("/catalog-posts.js"))');
        }
        const src = hashed(page, 'js', await minify(code, 'js', 'esm', tags));
        if (module[1]) save(module[1], 'import "' + src + '";');
        html = html.replace(module[0], '');
        if (member) {
          const early = firstRead(page, page === 'index' ? subjectVersion : '');
          // Restore the theme before the browser waits for page styles.
          const theme = html.match(/<script>[\s\S]*?<\/script>/)?.[0];
          if (!theme?.includes('sqs-theme')) throw new Error('Missing theme for ' + page);
          html = html.replace(theme, '');
          head.push('<script>' + early + '</script>', theme, '<link rel="modulepreload" href="' + shared + '">');
          if (usesPosts) head.push('<link rel="modulepreload" href="' + posts + '">');
        }
        head.push('<script type="module" src="' + src + '"></script>');
      }
      const headerStyle = html.match(/<style data-header>([\s\S]*?)<\/style>/);
      if (headerStyle) html = html.replace(headerStyle[0], '');
      const css = [];
      html = html.replace(/<link rel="stylesheet" href="\/([\w-]+\.css)">/g, (_, file) => {
        if (!styles.includes(file)) throw new Error('Unknown stylesheet.');
        if (headerStyle && file !== 'nav.css') css.push(read(file));
        return '';
      });
      const style = html.match(/<style>([\s\S]*?)<\/style>/);
      if (style) {
        const content = await minify([...css, style[1]].join('\n'), 'css');
        const link = member ? '<link rel="stylesheet" href="' + hashed(page, 'css', content) + '">' : '<style>' + content + '</style>';
        if (headerStyle) {
          // The directory search box can paint immediately. The normal
          // stylesheet still precedes all results and works without JS.
          const header = await minify(read('nav.css') + '\n' + headerStyle[1], 'css');
          head.unshift(link.replace('rel="stylesheet"', 'rel="preload" as="style"'));
          head.splice(3, 0, '<style>' + header + '</style>');
          const menu = '<script>(' + connectMenu.toString() + ')(document.querySelector("nav.topnav"))</script>';
          html = html.replace('</header>', () => '</header>' + menu + link);
        } else if (member) head.splice(2, 0, '<link rel="stylesheet" href="' + common + '">', link);
        else head.push(link);
        html = html.replace(style[0], () => head.join('\n'));
      } else if (head.length || css.length) throw new Error('Expected a page stylesheet.');
      for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
        const js = await minify(script[1]);
        html = html.replace(script[0], () => '<script>' + js + '</script>');
      }
      save(page + '.html', html.replace(/<!--([\s\S]*?)-->/g, '').replace(/^\s*\n/gm, ''));
    }
    rmSync(dest, { recursive: true, force: true });
    renameSync(stage, dest);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildAssets();
