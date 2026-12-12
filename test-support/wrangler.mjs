// Only used by the serial CLI tests. Reuse Node's module cache for dependencies
// but run each command afresh with its own arguments, SQLite store and exit hooks.
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { catalogSchema } from '../catalog-storage.js';

let commandNumber = 0;
const stateFile = 'kv-state.json';
function kv(args, options) {
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const [, , , action, key] = args;
  if (action === 'get') {
    if (!Object.hasOwn(state, key)) throw Object.assign(new Error('Missing key'), { stderr: 'not found' });
    return state[key];
  }
  if (action === 'list') {
    const prefix = args[args.indexOf('--prefix') + 1];
    return JSON.stringify(Object.keys(state).filter(key => key.startsWith(prefix)).map(name => ({ name })));
  }
  if (action === 'put') {
    if (options.FAIL_BACKUP && key.startsWith('backup:')) throw new Error('Backup upload error');
    state[key] = readFileSync(args[args.indexOf('--path') + 1], 'utf8');
    writeFileSync(stateFile, JSON.stringify(state));
    return '';
  }
  throw new Error('Unexpected KV operation');
}

function query(db, sql, options) {
  const reply = results => JSON.stringify([{ results, success: true }]);
  if (options.SQL_LOG) appendFileSync('d1-sql.log', sql + '\n');
  if (sql.startsWith('INSERT INTO catalog_maintenance') && options.BUSY) return reply([]);
  if (sql.startsWith('SELECT member_id FROM catalog_omissions') && options.OMITTED) {
    return reply(JSON.parse(options.OMITTED).map(member_id => ({ member_id })));
  }
  if (options.FAIL_D1 && !sql.includes('catalog_maintenance') && !sql.includes('catalog_omissions')) {
    throw new Error('D1 unavailable');
  }
  if (/FROM additions WHERE hide/.test(sql) && options.REMOVALS !== undefined) return options.REMOVALS;
  if (/^SELECT| RETURNING /i.test(sql)) return reply(db.prepare(sql).all());
  db.exec(sql);
  return reply([]);
}

export async function runCommand(root, script, args, options = {}) {
  const db = new DatabaseSync(options.REAL_SQLITE || ':memory:');
  if (!options.REAL_SQLITE) db.exec(catalogSchema.join('; '));
  const cwd = process.cwd();
  const { argv, exitCode } = process;
  const exits = new Set(process.rawListeners('exit'));
  const result = { stdout: '', stderr: '', status: 0, calls: 0 };
  const exit = Symbol('exit');
  const capture = stream => (...args) => { result[stream] += format(...args) + '\n'; };
  const stubs = [
    mock.method(childProcess, 'execFileSync', (command, args) => {
      result.calls++;
      if (command === 'npx' && args[0] === 'wrangler') {
        if (args[1] === 'kv' && args[2] === 'key') {
          if (args[3] === 'put' && args[4] === options.DROP_WRITE) return '';
          return kv(args, options);
        }
        if (args[1] === 'd1' && args[2] === 'execute') {
          const sql = args[args.indexOf('--command') + 1];
          const reply = query(db, sql, options);
          return options.d1Reply ? options.d1Reply(sql, reply) : reply;
        }
      }
      throw new Error('Unexpected external command');
    }),
    mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network access'); }),
    mock.method(console, 'log', capture('stdout')),
    mock.method(console, 'error', capture('stderr')),
    mock.method(console, 'warn', capture('stderr')),
    mock.method(process, 'exit', code => { process.exitCode = code; throw exit; }),
  ];
  try {
    syncBuiltinESMExports();
    process.chdir(root);
    process.exitCode = 0;
    process.argv = [process.execPath, script, ...args];
    try {
      await import(pathToFileURL(script).href + '?run=' + ++commandNumber);
    } catch (error) {
      if (error !== exit) {
        console.error(error);
        process.exitCode = 1;
      }
    }
    // Run only exit handlers registered by this command, including lock release.
    for (const listener of process.rawListeners('exit')) if (!exits.has(listener)) listener.call(process, process.exitCode);
    result.status = process.exitCode;
    return result;
  } finally {
    process.chdir(cwd);
    process.argv = argv;
    process.exitCode = exitCode;
    for (const stub of stubs) stub.mock.restore();
    syncBuiltinESMExports();
    db.close();
  }
}
