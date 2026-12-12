import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

// A sibling file keeps the rename on the same volume. Never open the last
// complete copy for writing, even for an empty replacement.
function stage(directory, text, mode) {
  const temporary = join(directory, '.sqs-write-' + randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return temporary;
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export function atomicWrite(file, text, mode = 0o600) {
  const directory = dirname(file);
  const temporary = stage(directory, text, mode);
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  // Persist the rename as well as the bytes. Windows cannot open a directory this way.
  if (process.platform !== 'win32') {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

// Wrangler reads a path synchronously. Give it exactly the validated bytes.
export function withPrivateFile(text, use) {
  fs.mkdirSync('private', { recursive: true });
  const file = stage('private', text, 0o600);
  try { return use(file); } finally { fs.rmSync(file, { force: true }); }
}

// SIGKILL cannot run a finally block. Only a new holder of the local
// maintenance lock may discard abandoned stages.
export function clearInterruptedWrites() {
  let names;
  try { names = fs.readdirSync('private'); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    // Earlier versions used three fixed names for the same temporary KV uploads.
    if (['.forget.json', '.previous.json', '.removals.json'].includes(name) ||
        /^\.sqs-write-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(name)) {
      fs.rmSync(join('private', name), { force: true });
    }
  }
}
