'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const { movePaths } = require('../app/lib/move');

async function makeFile(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, text, 'utf8');
}

test('movePaths moves folders and files into one target', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-move-'));
  try {
    const srcA = path.join(dir, 'a');
    const srcB = path.join(dir, 'b.txt');
    const target = path.join(dir, 'sorted');
    await makeFile(path.join(srcA, 'one.txt'), 'one');
    await makeFile(srcB, 'two');

    const result = await movePaths([srcA, srcB], target, {});
    assert.equal(result.moved, 2);
    assert.equal(result.failed, 0);
    assert.ok(!fs.existsSync(srcA));
    assert.ok(!fs.existsSync(srcB));
    assert.equal(await fsp.readFile(path.join(target, 'a', 'one.txt'), 'utf8'), 'one');
    assert.equal(await fsp.readFile(path.join(target, 'b.txt'), 'utf8'), 'two');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('movePaths refuses to move a folder inside itself', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-move-'));
  try {
    const src = path.join(dir, 'src');
    await makeFile(path.join(src, 'file.txt'), 'x');
    const result = await movePaths([src], path.join(src, 'inside'), {});
    assert.equal(result.moved, 0);
    assert.ok(result.blocked.some((b) => /самой себя/.test(b.reason)));
    assert.ok(fs.existsSync(path.join(src, 'file.txt')));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('movePaths keeps protected paths in place', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-move-'));
  try {
    const target = path.join(dir, 'sorted');
    const result = await movePaths([dir], target, { appDir: dir });
    assert.equal(result.moved, 0);
    assert.ok(result.blocked.length > 0);
    assert.ok(fs.existsSync(dir));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
