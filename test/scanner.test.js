'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

const { scanRoot } = require('../app/lib/scanner');
const { groupItems } = require('../app/lib/categorize');

async function makeFixture(root) {
  const mkdir = (p) => fsp.mkdir(path.join(root, p), { recursive: true });
  const write = async (p, bytes) => {
    await mkdir(path.dirname(p));
    await fsp.writeFile(path.join(root, p), Buffer.alloc(bytes, 7));
  };

  await write('Steam/steamapps/common/Game/data.bin', 2 * 1024 * 1024);
  await write('Steam/steamapps/common/Game/readme.txt', 100);
  await write('cache/temp/a.tmp', 1000);
  await write('Models/model.gguf', 3 * 1024 * 1024);
  await mkdir('Projects/Thod/.git');
  await write('Projects/Thod/src/index.js', 500);
  await write('Projects/Thod/package.json', 50);
  await mkdir('emptyFolder');
  await write('win.iso', 4 * 1024 * 1024);
}

test('scanner builds a tree with sizes and categories', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dc-scan-'));
  try {
    await makeFixture(root);
    const items = await scanRoot(root, { maxDepth: 4 });
    const byName = new Map(items.map((i) => [i.name, i]));

    assert.ok(byName.has('Steam'));
    assert.strictEqual(byName.get('Steam').size, 2 * 1024 * 1024 + 100);

    // Tree goes deeper than one level.
    const steam = byName.get('Steam');
    assert.ok(steam.children.some((c) => c.name === 'steamapps'));
    const steamapps = steam.children.find((c) => c.name === 'steamapps');
    assert.ok(steamapps.children.some((c) => c.name === 'common'));

    // Zero-byte folder is kept and classified separately.
    assert.ok(byName.has('emptyFolder'));
    assert.strictEqual(byName.get('emptyFolder').size, 0);

    const groups = groupItems(items);
    const byId = new Map(groups.map((g) => [g.id, g]));

    assert.ok(byId.get('games').items.some((i) => i.name === 'Steam'));
    assert.ok(byId.get('cache').items.some((i) => i.name === 'cache'));
    assert.ok(byId.get('ai').items.some((i) => i.name === 'Models'));
    assert.ok(byId.get('dev').items.some((i) => i.name === 'Projects'));
    assert.ok(byId.get('installers').items.some((i) => i.name === 'win.iso'));
    assert.ok(byId.get('empty').items.some((i) => i.name === 'emptyFolder'));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('children sizes never exceed parent size', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dc-scan2-'));
  try {
    await makeFixture(root);
    const items = await scanRoot(root, { maxDepth: 3 });

    const check = (node) => {
      const childrenSum = (node.children || []).reduce((s, c) => s + c.size, 0);
      assert.ok(childrenSum <= node.size, `${node.path}: ${childrenSum} > ${node.size}`);
      for (const c of node.children || []) check(c);
    };
    for (const item of items) check(item);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
