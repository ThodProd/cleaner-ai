'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

const { deletePaths } = require('../app/lib/delete');

async function fixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dc-del-'));
  const appDir = path.join(root, 'app');
  await fsp.mkdir(path.join(root, 'junk', 'deep'), { recursive: true });
  await fsp.writeFile(path.join(root, 'junk', 'deep', 'file.bin'), Buffer.alloc(1024 * 1024, 3));
  await fsp.writeFile(path.join(root, 'junk', 'small.txt'), 'hello');
  await fsp.writeFile(path.join(root, 'keep.txt'), 'keep');
  await fsp.mkdir(appDir, { recursive: true });
  return { root, appDir };
}

test('permanent deletion removes the tree and reports freed bytes', async () => {
  const { root, appDir } = await fixture();
  try {
    const res = await deletePaths([path.join(root, 'junk')], {
      mode: 'permanent',
      driveRoot: root,
      appDir
    });

    assert.strictEqual(res.deleted, 1);
    assert.strictEqual(res.failed, 0);
    assert.ok(res.freedBytes >= 1024 * 1024);
    await assert.rejects(fsp.access(path.join(root, 'junk')));
    await fsp.access(path.join(root, 'keep.txt'));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('missing paths are reported, not silently ignored', async () => {
  const { root, appDir } = await fixture();
  try {
    const res = await deletePaths([path.join(root, 'nope')], { mode: 'permanent', driveRoot: root, appDir });
    assert.strictEqual(res.deleted, 0);
    assert.strictEqual(res.failed, 1);
    assert.match(res.results[0].error, /не найден/i);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('app directory cannot be deleted', async () => {
  const { root, appDir } = await fixture();
  try {
    const res = await deletePaths([appDir], { mode: 'permanent', driveRoot: root, appDir });
    assert.strictEqual(res.deleted, 0);
    assert.strictEqual(res.blocked.length, 1);
    await fsp.access(appDir);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('nested selections are collapsed to the parent', async () => {
  const { root, appDir } = await fixture();
  try {
    const parent = path.join(root, 'junk');
    const res = await deletePaths([parent, path.join(parent, 'deep')], {
      mode: 'permanent',
      driveRoot: root,
      appDir
    });
    assert.strictEqual(res.nestedSkipped, 1);
    assert.strictEqual(res.deleted, 1);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
