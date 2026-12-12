import { InvalidDirectory, parseRoster } from './catalog-storage.js';
import { indexSnapshot, versionOf } from './public-view.js';
import { digest } from './match-matrix.js';

// A KV read still happens on every request. On a warm isolate we only need
// the metadata of an identical, previously verified value. No TTL on member data.
let last;
export async function baseDirectory(request, env) {
  const kv = env.DIRECTORY;
  let text, fingerprint;
  if (kv.getWithMetadata) {
    const { value, metadata } = await kv.getWithMetadata('directory', { type: 'stream' });
    const sha = metadata?.sha256;
    if (value && typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha)) {
      if (sha === last?.fingerprint) {
        await value.cancel();
        return last;
      }
      fingerprint = sha;
    }
    if (value) {
      // Check the exact bytes KV supplied. Re-encoding a decoded catalog
      // for the digest would allocate a second copy of the entire file.
      const bytes = await new Response(value).arrayBuffer();
      if (fingerprint && fingerprint !== await digest(bytes)) throw new InvalidDirectory();
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { throw new InvalidDirectory(); }
    }
  } else text = await kv.get('directory');
  if (text == null) {
    if (!request) throw new InvalidDirectory();
    text = await (await env.ASSETS.fetch(new URL('/demo.json', request.url))).text();
  }
  if (!fingerprint && text === last?.text) return last;
  const checked = fingerprint || await digest(text);
  const { doc, complete } = parseRoster(text);
  last = {
    version: fingerprint ? checked.slice(0, 16) : versionOf(text), doc: indexSnapshot(doc),
    fingerprint: checked, complete, text: fingerprint ? undefined : text,
  };
  return last;
}
