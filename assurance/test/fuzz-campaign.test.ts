import {strict as assert} from 'node:assert';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'bin', 'fuzz-campaign.sh');
const coverage = join(here, '..', 'bin', 'corpus-coverage.mjs');

const suite = (status = 'Success', runs = 500) =>
  JSON.stringify({'t.sol:InvariantVault': {test_results: {'invariant_a()': {status, kind: {Invariant: {runs, calls: runs * 150}}}}}});

/** Run the script with a stand-in forge. `shard4` is what the last shard writes, or null for no file. */
function campaign(shard4: string | null, {total = '2000', shards = '4', exit4 = 0, env = {}} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-campaign-'));
  writeFileSync(join(dir, 'good.json'), suite());
  if (shard4 !== null) writeFileSync(join(dir, 'shard4.json'), shard4);
  writeFileSync(join(dir, 'out.4.json'), suite()); // left over from an earlier run
  writeFileSync(
    join(dir, 'forge'),
    `#!/bin/bash
[ "$1" = test ] || exit 0
while [ $# -gt 0 ]; do case $1 in --fuzz-seed) seed=$2;; --json-file) file=$2;; esac; shift; done
echo "$seed \${FOUNDRY_INVARIANT_DEPTH:-profile}" >> calls
echo "| VaultHandler | deposit | 60 | 0 | 0 |"
case $file in
  *.4.json) [ -f shard4.json ] && cp shard4.json "$file"; exit ${exit4};;
  *) cp good.json "$file";;
esac
`,
    {mode: 0o755},
  );
  const result = spawnSync('bash', [script, 'ci', total, shards, 'out'], {
    cwd: dir, encoding: 'utf8', input: '', env: {...process.env, ...env, PATH: `${dir}:${process.env.PATH}`},
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [];
  return {dir, calls, ...result};
}

test('merges four healthy shards into one document with every call', () => {
  const run = campaign(suite());
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const merged: Record<string, any> = JSON.parse(readFileSync(join(run.dir, 'out.json'), 'utf8'));
  const calls = Object.values(merged).map((s) => s.test_results['invariant_a()'].kind.Invariant.calls);
  assert.deepEqual(calls, [75000, 75000, 75000, 75000]);
});

for (const [name, content] of Object.entries({
  'an empty file': '', 'no matching test': '{}', 'an empty list': '[]', 'invalid JSON': '{"a":',
  'no file, with an old one present': null, 'a failed invariant': suite('Failure'), 'too few runs': suite('Success', 499),
})) {
  test(`fails when a shard exits 0 but leaves ${name}`, () => {
    const run = campaign(content);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /out\.4\.json does not report 500 successful invariant runs/);
    assert.ok(!existsSync(join(run.dir, 'out.json')));
  });
}

test('fails when a shard exits non-zero, whatever its JSON says', () => {
  assert.equal(campaign(suite(), {exit4: 1}).status, 1);
});

test('gives each shard its own seed and the profile depth, whatever the environment sets', () => {
  const {calls} = campaign(suite(), {env: {FOUNDRY_FUZZ_SEED: '0x1234', FOUNDRY_INVARIANT_DEPTH: '1'}});
  assert.equal(new Set(calls).size, 4);
  for (const call of calls) assert.match(call, /^0x[0-9a-f]{18} profile$/);
});

test('rejects run and shard counts that cannot be split', () => {
  for (const [total, shards] of [['2000', '-4'], ['0', '4'], ['2000', '0'], ['2001', '4'], ['x', '4']]) {
    const run = campaign(suite(), {total, shards});
    assert.equal(run.status, 2, `${total}/${shards}`);
    assert.equal(run.calls.length, 0);
  }
});

test('corpus coverage adds up the shards and refuses one with no metrics table', () => {
  const {dir} = campaign(suite());
  const files = [1, 2, 3, 4].map((i) => join(dir, `out.${i}.txt`));
  const check = (min: string) => spawnSync('node', [coverage, ...files, '--min-calls', min], {encoding: 'utf8'}).status;
  assert.equal(check('240'), 0); // 4 x 60
  assert.equal(check('241'), 1);
  writeFileSync(files[2], 'no table\n');
  assert.equal(check('1'), 2);
});
