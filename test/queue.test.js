'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

process.env.CLEANER_DATA_DIR = path.join(os.tmpdir(), 'dc-queue-' + process.pid);

const queue = require('../app/lib/agent-queue');

test.after(async () => {
  await fsp.rm(process.env.CLEANER_DATA_DIR, { recursive: true, force: true }).catch(() => {});
});

test('request lifecycle: create, claim, finish', async () => {
  const req = await queue.createRequest({
    paths: [{ path: 'D:\\Temp\\a', name: 'a', size: 1024, note: 'только кэш' }],
    mode: 'recycle',
    driveRoot: 'D:\\'
  });

  assert.ok(req.id);
  assert.strictEqual(req.status, 'pending');
  assert.strictEqual(req.totalCount, 1);
  assert.strictEqual(req.items[0].note, 'только кэш');

  const list = await queue.listRequests();
  assert.ok(list.some((r) => r.id === req.id));

  const claimed = await queue.claimNext({ pid: 1, admin: false, host: 'test' });
  assert.ok(claimed);
  assert.strictEqual(claimed.status, 'working');
  assert.strictEqual(claimed.id, req.id);

  const second = await queue.claimNext({ pid: 2, admin: false, host: 'test' });
  assert.strictEqual(second, null);

  const done = await queue.finishRequest(req.id, {
    status: 'done',
    result: { deleted: 1, failed: 0, freedBytes: 1024 }
  });
  assert.strictEqual(done.status, 'done');
  assert.strictEqual(done.result.freedBytes, 1024);

  const fetched = await queue.getRequest(req.id);
  assert.strictEqual(fetched.status, 'done');
});

test('agent status heartbeat', async () => {
  await queue.writeStatus({
    pid: 42,
    state: 'idle',
    message: 'Жду вашего выбора для удаления',
    updatedAt: new Date().toISOString()
  });
  const status = await queue.readStatus();
  assert.strictEqual(status.alive, true);
  assert.strictEqual(status.message, 'Жду вашего выбора для удаления');
});

test('stale heartbeat is reported as dead', async () => {
  const old = new Date(Date.now() - 60 * 1000).toISOString();
  await queue.writeStatus({ pid: 43, state: 'idle', message: 'old', updatedAt: old });
  const status = await queue.readStatus();
  assert.strictEqual(status.alive, false);
});
