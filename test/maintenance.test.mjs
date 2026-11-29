import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { acquireMaintenanceLock } from '../scripts/maintenance-lock.mjs';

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
