'use strict';

/**
 * Task queue between the web UI and the agent.
 *
 * The UI never touches the disk. It only creates tasks:
 *   { type: 'scan',    payload: { drive, root, prompt } }
 *   { type: 'execute', payload: { action, items, target, prompt } }
 *
 * The agent claims a task, does the work (scan / analyze / delete / move /
 * anything the user asked) and writes the result back. Any external AI agent
 * can take this role — see AGENTS.md.
 */

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const HEARTBEAT_STALE_MS = 20 * 1000;
const KEEP_FINISHED = 100;

function dataDir() {
  return process.env.CLEANER_DATA_DIR || path.join(__dirname, '..', 'data');
}

function tasksDir() {
  return path.join(dataDir(), 'tasks');
}

function statusFile() {
  return path.join(dataDir(), 'agent-status.json');
}

async function ensureDirs() {
  await fsp.mkdir(tasksDir(), { recursive: true });
}

async function writeJsonAtomic(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function newId() {
  const t = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `${t}-${crypto.randomBytes(3).toString('hex')}`;
}

async function createTask(type, payload = {}) {
  await ensureDirs();
  const id = newId();
  const task = {
    id,
    protocol: 2,
    type,
    status: 'pending',
    createdAt: new Date().toISOString(),
    claimedAt: null,
    finishedAt: null,
    worker: null,
    payload,
    progress: { percent: 0, message: 'Задача создана' },
    log: [{ at: new Date().toISOString(), message: 'Задача создана' }],
    result: null,
    error: null,
    cancelRequested: false
  };
  await writeJsonAtomic(path.join(tasksDir(), `task-${id}.json`), task);
  return task;
}

async function listFiles() {
  await ensureDirs();
  try {
    return (await fsp.readdir(tasksDir())).filter((f) => /^task-.+\.json$/.test(f));
  } catch {
    return [];
  }
}

async function listTasks(limit = 50) {
  const all = [];
  for (const f of await listFiles()) {
    const t = await readJson(path.join(tasksDir(), f));
    if (t) all.push(t);
  }
  return all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}

async function getTask(id) {
  if (!id || !/^[0-9a-zA-Z-]+$/.test(id)) return null;
  for (const f of await listFiles()) {
    if (!f.includes(id)) continue;
    const t = await readJson(path.join(tasksDir(), f));
    if (t && t.id === id) return t;
  }
  return null;
}

function workingName(file) {
  return file.replace(/\.json$/, '.working.json');
}

/** Atomically claim the oldest pending task. */
async function claimNext(worker) {
  const pending = [];
  for (const f of await listFiles()) {
    if (f.endsWith('.working.json')) continue;
    const t = await readJson(path.join(tasksDir(), f));
    if (t && t.status === 'pending' && !t.cancelRequested) pending.push({ file: f, task: t });
  }
  pending.sort((a, b) => String(a.task.createdAt).localeCompare(String(b.task.createdAt)));

  for (const { file, task } of pending) {
    const from = path.join(tasksDir(), file);
    const to = path.join(tasksDir(), workingName(file));
    try {
      await fsp.rename(from, to);
    } catch {
      continue;
    }
    task.status = 'working';
    task.claimedAt = new Date().toISOString();
    task.worker = { pid: worker.pid, admin: !!worker.admin, host: worker.host || '', mode: worker.mode || 'local' };
    task.progress = { percent: 0, message: 'Агент взял задачу' };
    task.log.push({ at: new Date().toISOString(), message: 'Агент взял задачу' });
    await writeJsonAtomic(to, task);
    return task;
  }
  return null;
}

async function saveWorking(task) {
  const file = path.join(tasksDir(), `task-${task.id}.working.json`);
  await writeJsonAtomic(file, task);
}

async function progressTask(id, percent, message) {
  const task = await getTask(id);
  if (!task || task.status !== 'working') return null;
  task.progress = { percent: Math.max(0, Math.min(100, Math.round(percent))), message: String(message || '') };
  task.log.push({ at: new Date().toISOString(), message: String(message || '') });
  if (task.log.length > 200) task.log = task.log.slice(-200);
  await saveWorking(task);
  return task;
}

async function finishTask(id, patch) {
  const task = await getTask(id);
  if (!task) return null;
  const updated = {
    ...task,
    ...patch,
    progress: { percent: 100, message: patch.message || patch.error || 'Готово' },
    finishedAt: new Date().toISOString(),
    cancelRequested: false
  };
  if (patch.message) updated.log.push({ at: new Date().toISOString(), message: patch.message });
  const finalFile = path.join(tasksDir(), `task-${id}.json`);
  await writeJsonAtomic(finalFile, updated);
  const workingFile = path.join(tasksDir(), `task-${id}.working.json`);
  await fsp.unlink(workingFile).catch(() => {});
  await prune();
  return updated;
}

async function cancelTask(id) {
  const task = await getTask(id);
  if (!task) return null;
  if (task.status === 'pending') {
    return finishTask(id, { status: 'cancelled', message: 'Задача отменена' });
  }
  if (task.status === 'working') {
    task.cancelRequested = true;
    task.log.push({ at: new Date().toISOString(), message: 'Запрошена отмена' });
    await saveWorking(task);
    return task;
  }
  return task;
}

async function prune() {
  const done = [];
  for (const f of await listFiles()) {
    if (f.endsWith('.working.json')) continue;
    const t = await readJson(path.join(tasksDir(), f));
    if (t && ['done', 'failed', 'needs_agent', 'cancelled'].includes(t.status)) {
      done.push({ f, at: t.finishedAt || t.createdAt });
    }
  }
  done.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  for (const { f } of done.slice(KEEP_FINISHED)) {
    fsp.unlink(path.join(tasksDir(), f)).catch(() => {});
  }
}

async function writeStatus(status) {
  await ensureDirs();
  await writeJsonAtomic(statusFile(), status);
}

async function readStatus() {
  const s = await readJson(statusFile());
  if (!s) return { alive: false };
  const age = Date.now() - new Date(s.updatedAt || 0).getTime();
  return { ...s, alive: age < HEARTBEAT_STALE_MS, ageMs: age };
}

module.exports = {
  dataDir,
  tasksDir,
  ensureDirs,
  createTask,
  listTasks,
  getTask,
  claimNext,
  progressTask,
  finishTask,
  cancelTask,
  writeStatus,
  readStatus,
  HEARTBEAT_STALE_MS
};
