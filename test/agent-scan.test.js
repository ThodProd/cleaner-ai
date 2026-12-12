'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const { analyze } = require('../app/lib/agent-scan');

const MB = 1024 * 1024;

async function makeFile(file, size) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, '');
  await fsp.truncate(file, size);
}

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-scan-'));
  await makeFile(path.join(root, 'SteamLibrary', 'steamapps', 'common', 'GameA', 'game.bin'), 60 * MB);
  await makeFile(path.join(root, 'SteamLibrary', 'steamapps', 'common', 'GameB', 'game.bin'), 55 * MB);
  await makeFile(path.join(root, 'Models', 'model.gguf'), 85 * MB);
  await makeFile(path.join(root, 'Projects', 'app', 'node_modules', 'pkg', 'index.js'), 16 * MB);
  await makeFile(path.join(root, 'Cache', 'blob.tmp'), 85 * MB);
  await fsp.mkdir(path.join(root, 'Empty', 'Nested'), { recursive: true });
  return root;
}

test('agent scan splits games into separate items and finds empty folders', async () => {
  const root = await fixture();
  try {
    const result = await analyze(root, { drive: { letter: 'T', root }, onProgress: () => {} });
    const byId = Object.fromEntries(result.groups.map((g) => [g.id, g]));
    assert.ok(byId.games, 'games group exists');
    assert.equal(byId.games.items.length, 2, 'each game is its own item');
    assert.ok(byId.games.items.some((i) => i.name === 'GameA'));
    assert.ok(byId.games.items.some((i) => i.name === 'GameB'));
    assert.ok(byId.ai, 'ai group exists');
    assert.ok(byId.dev, 'dev group exists');
    assert.ok(byId.empty, 'empty group exists');
    assert.ok(byId.empty.items.some((i) => i.name === 'Empty'));
    assert.ok(result.totals.candidateSize > 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('global prompt can hide groups without hiding everything', async () => {
  const root = await fixture();
  try {
    const result = await analyze(root, {
      drive: { letter: 'T', root },
      prompt: 'игры не трогать, покажи только кэш и сборочный мусор',
      onProgress: () => {}
    });
    assert.ok(!result.groups.some((g) => g.id === 'games'));
    assert.ok(result.groups.length > 0);
    assert.ok(result.notes.some((n) => /промпт/i.test(n)));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('agent scan is cancellable', async () => {
  const root = await fixture();
  try {
    const signal = { cancelled: true };
    await assert.rejects(
      () => analyze(root, { drive: { letter: 'T', root }, signal, onProgress: () => {} }),
      /отмен|cancel/i
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
