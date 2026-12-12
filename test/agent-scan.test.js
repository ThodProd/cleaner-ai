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

test('game folder outside launchers stays one item and is not split', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-game-'));
  try {
    const gameDir = path.join(root, 'Torrent', 'TorrentGame');
    await fsp.mkdir(gameDir, { recursive: true });
    await fsp.writeFile(path.join(gameDir, 'steam_api64.dll'), 'x');
    await makeFile(path.join(gameDir, 'game.pak'), 70 * MB);
    await makeFile(path.join(gameDir, 'setup.iso'), 80 * MB);
    await makeFile(path.join(gameDir, 'model.gguf'), 90 * MB);
    await makeFile(path.join(gameDir, 'saves', 'slot1.sav'), 2048);

    const repackDir = path.join(root, 'Torrent', 'RepackGame');
    await fsp.mkdir(repackDir, { recursive: true });
    await fsp.writeFile(path.join(repackDir, 'setup.exe'), 'x');
    await makeFile(path.join(repackDir, 'data.bin'), 65 * MB);

    const result = await analyze(root, { drive: { letter: 'T', root }, onProgress: () => {} });
    const byId = Object.fromEntries(result.groups.map((g) => [g.id, g]));
    const allPaths = result.groups.flatMap((g) => g.items.map((i) => i.path));

    const game = ((byId.games && byId.games.items) || []).find((i) => i.name === 'TorrentGame');
    assert.ok(game, 'torrent game recognised by folder markers');
    assert.equal(game.path, gameDir, 'the whole game folder is one item');
    assert.ok(!allPaths.some((p) => p.endsWith('setup.iso')), 'no split into installer file');
    assert.ok(!allPaths.some((p) => p.endsWith('model.gguf')), 'no split into model file');
    assert.ok(game.hasSaves, 'saves inside a game folder are detected and flagged');
    assert.ok((game.saves || []).some((p) => p.endsWith('saves')), 'saves path is reported');

    const repack = ((byId.installers && byId.installers.items) || []).find((i) => i.name === 'RepackGame');
    assert.ok(repack, 'repack folder shown as one item');
    assert.equal(repack.path, repackDir);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('all top-level folders are visible: programs get their own category', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-universal-'));
  try {
    await makeFile(path.join(root, 'Programs', 'AppOne', 'app.exe'), 25 * MB);
    await makeFile(path.join(root, 'RandomFolder', 'notes.bin'), 10 * MB);
    await makeFile(path.join(root, 'Torrent', 'Game1', 'steam_api64.dll'), 1);
    await makeFile(path.join(root, 'Torrent', 'Game1', 'game.pak'), 60 * MB);

    const result = await analyze(root, { drive: { letter: 'T', root }, onProgress: () => {} });
    const byId = Object.fromEntries(result.groups.map((g) => [g.id, g]));
    const allPaths = result.groups.flatMap((g) => g.items.map((i) => i.path));

    assert.ok((byId.apps.items || []).some((i) => i.name === 'Programs'), 'Programs folder is visible');
    assert.ok(allPaths.some((p) => p.endsWith('RandomFolder')), 'unclassified folder is still visible');
    assert.ok(!allPaths.some((p) => p.includes(`${path.sep}Game1${path.sep}`)), 'game folder is one item, not files inside');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('old untouched files form their own group, personal folders stay out', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-old-'));
  try {
    const backup = path.join(root, 'Backups', 'old-backup.bak');
    const doc = path.join(root, 'Documents', 'thesis.docx');
    const photo = path.join(root, 'Documents', 'old-photo.jpg');
    await makeFile(backup, 120 * MB);
    await makeFile(doc, 120 * MB);
    await makeFile(photo, 120 * MB);

    const fiveYearsAgo = new Date(Date.now() - 5 * 365 * 24 * 60 * 60 * 1000);
    for (const file of [backup, doc, photo]) await fsp.utimes(file, fiveYearsAgo, fiveYearsAgo);

    const result = await analyze(root, { drive: { letter: 'T', root }, onProgress: () => {} });
    const byId = Object.fromEntries(result.groups.map((g) => [g.id, g]));
    const oldPaths = (byId.old && byId.old.items) || [];

    assert.ok(byId.old, 'old group exists');
    assert.ok(oldPaths.some((i) => i.name === 'old-backup.bak'), 'old backup is offered');
    assert.ok(
      !oldPaths.some((i) => i.path.toLowerCase().includes(`${path.sep}documents${path.sep}`)),
      'personal documents and photos are never in the old group'
    );
    assert.ok(result.machine.oldThresholdDays >= 60, 'threshold depends on OS age and is never tiny');
    assert.ok(result.machine.oldThresholdDays <= 1095, 'threshold is capped at three years');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('portable program is shown as one folder, not as its inner heavy file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-app-'));
  try {
    const appDir = path.join(root, 'VendorApp');
    await makeFile(path.join(appDir, 'app.exe'), 1 * MB);
    await makeFile(path.join(appDir, 'core.dll'), 1 * MB);
    await makeFile(path.join(appDir, 'data.bin'), 700 * MB);

    const result = await analyze(root, { drive: { letter: 'T', root }, onProgress: () => {} });
    const byId = Object.fromEntries(result.groups.map((g) => [g.id, g]));
    const allPaths = result.groups.flatMap((g) => g.items.map((i) => i.path));

    assert.ok((byId.apps.items || []).some((i) => i.name === 'VendorApp'), 'program folder is one apps item');
    assert.ok(!allPaths.some((p) => p.endsWith('data.bin')), 'inner data file is not a separate item');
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
