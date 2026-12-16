import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const minimumPatchedVersion = [8, 3, 7];

function versionTuple(value) {
  const match = value.match(/^(?:\^)?(\d+)\.(\d+)\.(\d+)$/);
  assert.ok(match, `expected an exact or caret Vite version, received ${value}`);
  return match.slice(1).map(Number);
}

function assertPatchedViteVersion(value, source) {
  const version = versionTuple(value);
  assert.equal(version[0], minimumPatchedVersion[0], `${source} must remain on Vite major 8`);
  assert.ok(
    version[1] > minimumPatchedVersion[1]
      || (version[1] === minimumPatchedVersion[1] && version[2] >= minimumPatchedVersion[2]),
    `${source} must use Vite 8.3.7 or newer within major 8; received ${value}`,
  );
}

test('manifest and lockfile require a patched Vite 8 release', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const lockfile = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));

  assertPatchedViteVersion(manifest.dependencies.vite, 'package.json');
  assertPatchedViteVersion(lockfile.packages[''].dependencies.vite, 'package-lock.json root');
  assertPatchedViteVersion(lockfile.packages['node_modules/vite'].version, 'package-lock.json resolution');
});
