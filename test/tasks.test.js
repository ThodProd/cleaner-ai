'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const tasks = require('../app/lib/tasks');

function tempData() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleaner-ai-tasks-'));
  process.env.CLEANER_DATA_DIR = dir;
  return dir;
}

function worker() {
  return { pid: process.pid, admin: false, host: 'test', mode: 'local' };
}

test('task lifecycle: create, claim, progress, finish', async () => {
  const dir = tempData();
  try {
    const task = await tasks.createTask('scan', { drive: { letter: 'T' }, root: dir });
    assert.equal(task.status, 'pending');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', `task-${task.id}.json`)));

    const claimed = await tasks.claimNext(worker());
    assert.ok(claimed);
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.status, 'working');
    assert.ok(fs.existsSync(path.join(dir, 'tasks', `task-${task.id}.working.json`)));

    await tasks.progressTask(task.id, 42, 'Сканирую');
    const mid = await tasks.getTask(task.id);
    assert.equal(mid.progress.percent, 42);
    assert.equal(mid.progress.message, 'Сканирую');

    await tasks.finishTask(task.id, {
      status: 'done',
      result: { ok: true },
      message: 'Готово'
    });
    const done = await tasks.getTask(task.id);
    assert.equal(done.status, 'done');
    assert.equal(done.result.ok, true);
    assert.equal(done.progress.percent, 100);
    assert.ok(!fs.existsSync(path.join(dir, 'tasks', `task-${task.id}.working.json`)));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('pending task can be cancelled before the agent claims it', async () => {
  const dir = tempData();
  try {
    const task = await tasks.createTask('execute', { action: 'delete', items: [] });
    const cancelled = await tasks.cancelTask(task.id);
    assert.equal(cancelled.status, 'cancelled');
    const claimed = await tasks.claimNext(worker());
    assert.equal(claimed, null);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('working task receives a cancellation flag', async () => {
  const dir = tempData();
  try {
    const task = await tasks.createTask('scan', {});
    await tasks.claimNext(worker());
    const cancelled = await tasks.cancelTask(task.id);
    assert.equal(cancelled.status, 'working');
    assert.equal(cancelled.cancelRequested, true);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('agent heartbeat is fresh, then stale', async () => {
  const dir = tempData();
  try {
    await tasks.writeStatus({ pid: 1, state: 'idle', message: 'Жду', updatedAt: new Date().toISOString() });
    const fresh = await tasks.readStatus();
    assert.equal(fresh.alive, true);
    assert.equal(fresh.message, 'Жду');

    await tasks.writeStatus({ pid: 1, state: 'idle', message: 'Старый', updatedAt: new Date(Date.now() - 60_000).toISOString() });
    const stale = await tasks.readStatus();
    assert.equal(stale.alive, false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
