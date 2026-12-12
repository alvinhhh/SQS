// Build only the catalog's known static assets. No directory data or
// environment values are inputs to the browser build.
import { transform } from 'esbuild';
import { parseHTML } from 'linkedom';
import { layoutNav } from '../public/catalog-client.js';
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
const minify = async (code, loader = 'js', format) => (await transform(code, {
  loader, format, minify: true, charset: 'utf8', legalComments: 'inline', target: ['es2020', 'safari15'],
})).code.trim();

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
    const shared = hashed('catalog-client', 'js', await minify(read('catalog-client.js'), 'js', 'esm'));
    // Old tabs can still import the unversioned addresses.
    save('catalog-client.js', 'export * from "' + shared + '";');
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
        code = code.replace(/(['"])\.?\/catalog-client\.js\1/g, JSON.stringify(shared));
        const src = hashed(page, 'js', await minify(code, 'js', 'esm'));
        if (module[1]) save(module[1], 'import "' + src + '";');
        html = html.replace(module[0], '');
        if (member) {
          const early = firstRead(page);
          head.push('<script>' + early + '</script>', '<link rel="modulepreload" href="' + shared + '">');
        }
        head.push('<script type="module" src="' + src + '"></script>');
      }
      const css = [];
      html = html.replace(/<link rel="stylesheet" href="\/([\w-]+\.css)">/g, (_, file) => {
        if (!styles.includes(file)) throw new Error('Unknown stylesheet.');
        css.push(read(file));
        return '';
      });
      const style = html.match(/<style>([\s\S]*?)<\/style>/);
      if (style) {
        const content = await minify([...css, style[1]].join('\n'), 'css');
        const link = member ? '<link rel="stylesheet" href="' + hashed(page, 'css', content) + '">' : '<style>' + content + '</style>';
        html = html.replace(style[0], () => [...head, link].join('\n'));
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
