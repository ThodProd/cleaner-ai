'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { protectionReason, prepareDeletion } = require('../app/lib/safety');

const isWin = process.platform === 'win32';

test('drive root and system paths are protected', { skip: !isWin }, () => {
  assert.ok(protectionReason('C:\\'));
  assert.ok(protectionReason('C:\\Windows'));
  assert.ok(protectionReason('C:\\Windows\\System32'));
  assert.ok(protectionReason('C:\\Program Files\\Something'));
  assert.ok(protectionReason('C:\\Users\\Thod'));
  assert.ok(protectionReason('C:\\pagefile.sys'));
});

test('ordinary folders are allowed inside the selected drive', { skip: !isWin }, () => {
  assert.strictEqual(protectionReason('D:\\Steam\\steamapps', { driveRoot: 'D:\\' }), null);
  assert.strictEqual(protectionReason('D:\\Torrent\\Game', { driveRoot: 'D:\\' }), null);
});

test('paths outside the selected drive are rejected', { skip: !isWin }, () => {
  assert.ok(protectionReason('D:\\Steam', { driveRoot: 'C:\\' }));
  assert.ok(protectionReason('C:\\Temp', { driveRoot: 'D:\\' }));
});

test('tool directory and its parents are protected', { skip: !isWin }, () => {
  const appDir = 'D:\\Projects\\cleaner-ai';
  assert.ok(protectionReason('D:\\Projects\\cleaner-ai', { appDir }));
  assert.ok(protectionReason('D:\\Projects\\cleaner-ai\\app', { appDir }));
  assert.ok(protectionReason('D:\\Projects', { appDir }));
  assert.strictEqual(protectionReason('D:\\Projects\\other', { appDir }), null);
});

test('prepareDeletion deduplicates nested paths', { skip: !isWin }, () => {
  const appDir = 'D:\\Projects\\cleaner-ai';
  const result = prepareDeletion(['D:\\Temp\\a', 'D:\\Temp\\a\\b', 'D:\\Temp\\a\\c'], { appDir });
  assert.strictEqual(result.allowed.length, 1);
  assert.strictEqual(result.nestedSkipped, 2);
});

test('prepareDeletion reports blocked items with reasons', { skip: !isWin }, () => {
  const result = prepareDeletion(['C:\\Windows', 'D:\\Temp\\ok'], { appDir: 'D:\\Projects\\cleaner-ai' });
  assert.strictEqual(result.blocked.length, 1);
  assert.match(result.blocked[0].reason, /Защищ/);
  assert.strictEqual(result.allowed.length, 1);
});

test('posix roots are protected', { skip: isWin }, () => {
  assert.ok(protectionReason('/'));
  assert.ok(protectionReason('/etc'));
  assert.ok(protectionReason('/usr/lib'));
  assert.strictEqual(protectionReason('/tmp/foo'), null);
});

test('rejects relative and empty paths', () => {
  assert.ok(protectionReason(''));
  assert.ok(protectionReason('relative/path'));
  assert.ok(protectionReason('bad\0path'));
});
