import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { ensureCatalog } from '../catalog-storage.js';

// Use the same bundle and local Cloudflare bindings for the integration checks
// and timing runs. No credentials or storage are loaded from the operator.
export async function localWorker(options) {
  const compiled = await build({
    entryPoints: ['worker.js'], platform: 'neutral', mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker'], bundle: true, write: false, format: 'esm', minify: true, target: 'es2022',
  });
  return new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'catalog', modules: true, script: compiled.outputFiles[0].text, compatibilityDate: '2025-09-01',
    d1Databases: ['DB'], kvNamespaces: ['DIRECTORY'],
    outboundService() { throw new Error('Outbound requests are disabled for benchmarks.'); },
    ...options,
  }] }));
}

export async function benchmarkWorker({ env, sqlite, raw }) {
  const { SESSION_SECRET, DISCORD_GUILD_ID, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET } = env;
  const worker = await localWorker({
    bindings: { SESSION_SECRET, DISCORD_GUILD_ID, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET },
  });
  try {
    const kv = await worker.getKVNamespace('DIRECTORY');
    const sha256 = createHash('sha256').update(raw).digest('hex');
    await kv.put('directory', raw, { metadata: { sha256 } });
    const db = await worker.getD1Database('DB');
    await ensureCatalog(db);
    // Copy only the in-memory fictional workload. Keep setup outside all timings.
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const writes = [];
    for (const { name } of tables) {
      if (!/^[a-z_]+$/.test(name)) throw new Error('Invalid fixture table.');
      for (const row of sqlite.prepare('SELECT * FROM ' + name).all()) {
        const values = Object.values(row);
        const sql = 'INSERT OR REPLACE INTO ' + name + ' VALUES (' + values.map(() => '?').join(',') + ')';
        writes.push(db.prepare(sql).bind(...values));
      }
    }
    for (let i = 0; i < writes.length; i += 75) await db.batch(writes.slice(i, i + 75));
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}
