import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const check = fileURLToPath(new URL('../scripts/check-publication.mjs', import.meta.url));
const fixture = readFileSync(new URL('../public/demo.json', import.meta.url), 'utf8');
const ignore = readFileSync(new URL('../.gitignore', import.meta.url));

test('publication checks use the staged configuration, public assets and demo profiles', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'sqs-publication-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const stage = (path, content) => {
    writeFileSync(join(cwd, path), content);
    git('add', '--force', '--', path);
  };
  const run = () => spawnSync(process.execPath, [check], { cwd, encoding: 'utf8' });

  git('init', '--quiet');
  mkdirSync(join(cwd, 'public'));
  stage('.gitignore', ignore);
  for (const path of ['.env.local', '.dev.vars.production']) assert.equal(git('check-ignore', path).trim(), path);
  stage('.dev.vars.example', 'SESSION_SECRET=\n');
  const demo = JSON.parse(fixture);
  demo.students[0].matches = [demo.students[1].id];
  stage('public/demo.json', JSON.stringify(demo));
  assert.equal(run().status, 0);

  const sentence = 'This fictional fixture is long enough to test the publication filter.';
  mkdirSync(join(cwd, 'private'));
  writeFileSync(join(cwd, 'private/directory.json'), JSON.stringify({students: [{intro: sentence}]}));
  stage('fixture.js', JSON.stringify(sentence));
  const matchesPrivate = run();
  assert.equal(matchesPrivate.status, 1);
  assert.ok(matchesPrivate.stderr.includes('fixture.js'));
  assert.ok(!matchesPrivate.stderr.includes(sentence));
  stage('fixture.js', 'export default [];');

  demo.students[0].intro = 'Changed profile text for this test';
  stage('public/demo.json', JSON.stringify(demo));
  writeFileSync(join(cwd, 'public/demo.json'), fixture);
  stage('.dev.vars.example', 'SESSION_SECRET=test-value\n');
  stage('.env.local', '');
  stage('public/roster.csv', '');
  stage('public/profile.js', 'export default { intro: "sample" };');
  const rejected = run();
  assert.equal(rejected.status, 1);
  for (const path of ['public/demo.json', '.dev.vars.example', '.env.local', 'public/roster.csv', 'public/profile.js']) {
    assert.ok(rejected.stderr.includes(path), rejected.stderr);
  }
});
