import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { atomicWrite } from '../scripts/atomic-write.mjs';
import { acquireMaintenanceLock, maintenanceResults } from '../scripts/maintenance-lock.mjs';

test('directory maintenance commands cannot overlap', () => {
  const original = process.cwd();
  const temporary = mkdtempSync(join(tmpdir(), 'sqs-maintenance-'));
  try {
    process.chdir(temporary);
    const release = acquireMaintenanceLock('first command');
    assert.equal(existsSync('private/.maintenance.lock'), true);
    assert.match(readFileSync('private/.maintenance.lock', 'utf8'), /first command; pid \d+/);
    assert.throws(() => acquireMaintenanceLock('second command'), /already running.*first command/s);
    release();
    assert.equal(existsSync('private/.maintenance.lock'), false);
  } finally {
    process.chdir(original);
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('linked worktrees share a maintenance lock', t => {
  const original = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'sqs-worktrees-'));
  t.after(() => { process.chdir(original); rmSync(root, { recursive: true, force: true }); });
  const primary = join(root, 'primary');
  const linked = join(root, 'linked');
  execFileSync('git', ['init', '-q', primary]);
  execFileSync('git', ['-C', primary, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'Test fixture']);
  execFileSync('git', ['-C', primary, 'worktree', 'add', '--quiet', '--detach', linked]);
  process.chdir(primary);
  const release = acquireMaintenanceLock('publish');
  try {
    process.chdir(linked);
    assert.throws(() => acquireMaintenanceLock('forget'), /already running/);
  } finally { release(); }
  acquireMaintenanceLock('forget')();
});

function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'sqs-maintenance-'));
  const original = process.cwd();
  t.after(() => { process.chdir(original); rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  mkdirSync('private');
  return root;
}

test('staged writes preserve the old file on partial writes, sync or rename failure', t => {
  temporaryRoot(t);
  for (const name of ['directory.json', 'mesh-scores.json']) {
    const path = 'private/' + name;
    writeFileSync(path, 'original');
    for (const method of ['writeFileSync', 'fsyncSync', 'renameSync']) {
      const fault = t.mock.method(fs, method, fd => {
        if (method === 'writeFileSync') writeFileSync(fd, 'partial');
        throw new Error('disk error');
      });
      try { assert.throws(() => atomicWrite(path, 'replacement'), /disk error/); }
      finally { fault.mock.restore(); }
      assert.equal(readFileSync(path, 'utf8'), 'original');
      assert.deepEqual(readdirSync('private'), [name]);
    }
    atomicWrite(path, 'replacement');
    assert.equal(readFileSync(path, 'utf8'), 'replacement');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    rmSync(path);
  }
});

test('only the lock holder clears abandoned stages and never unlinks a replacement lock', t => {
  temporaryRoot(t);
  const file = 'private/.maintenance.lock';
  const stage = 'private/.sqs-write-12345678-1234-1234-1234-123456789abc.tmp';
  const unrelated = 'private/.sqs-write-personal.tmp';
  const counts = () => ['exit', 'SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
  const before = counts();
  const release = acquireMaintenanceLock('original');
  writeFileSync(stage, 'abandoned');
  writeFileSync('private/.forget.json', 'interrupted upload');
  writeFileSync(unrelated, 'keep');
  assert.throws(() => acquireMaintenanceLock('blocked'), /already running/);
  assert.ok(existsSync(stage));
  rmSync(file);
  writeFileSync(file, 'replacement');
  release();
  release();
  assert.equal(readFileSync(file, 'utf8'), 'replacement');
  rmSync(file);
  acquireMaintenanceLock('next')();
  assert.equal(existsSync(stage), false);
  assert.equal(existsSync('private/.forget.json'), false);
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep');
  assert.deepEqual(counts(), before);
});

test('failure writing the lock owner releases the file, descriptor and handlers', t => {
  temporaryRoot(t);
  const before = process.listenerCount('SIGINT');
  let descriptor;
  const fault = t.mock.method(fs, 'writeFileSync', fd => { descriptor = fd; throw new Error('disk full'); });
  try { assert.throws(() => acquireMaintenanceLock('failed'), /disk full/); }
  finally { fault.mock.restore(); }
  assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
  assert.equal(process.listenerCount('SIGINT'), before);
  assert.deepEqual(readdirSync('private'), []);
  acquireMaintenanceLock('retry')();
});

test('SIGINT during a replacement exits with a complete document and releases the lock', t => {
  const cwd = temporaryRoot(t);
  const target = 'private/directory.json';
  writeFileSync(target, '{"old":true}');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { acquireMaintenanceLock } from '${new URL('../scripts/maintenance-lock.mjs', import.meta.url)}';
    import { atomicWrite } from '${new URL('../scripts/atomic-write.mjs', import.meta.url)}';
    acquireMaintenanceLock('test interrupt');
    const rename = fs.renameSync;
    fs.renameSync = (...args) => { process.kill(process.pid, 'SIGINT'); rename(...args); };
    atomicWrite('${target}', '{"new":true}');
    setTimeout(() => process.exit(2), 5000);
  `], { cwd, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  assert.ifError(child.error);
  assert.equal(child.status, 130, child.stderr);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { new: true });
  assert.deepEqual(readdirSync('private'), ['directory.json']);
});

test('malformed or partially failed D1 replies cannot be read as empty results', () => {
  for (const output of ['', '[]', '{}', 'null', '{broken', '{"results":{}}', '{"success":0,"results":[]}',
    '[{"success":false,"results":[]},{"success":true,"results":[]}]']) {
    assert.throws(() => maintenanceResults(output), /maintenance database response/);
  }
  assert.deepEqual(maintenanceResults('[{"success":true,"results":[]}]'), [[]]);
});
