#!/usr/bin/env node
'use strict';

/**
 * CleanerAI agent.
 *
 * The web UI never scans or deletes anything itself. It only creates tasks in
 * app/data/tasks/. This process is the agent: it claims a task, does the work
 * (scan / delete / move / hand off to an external AI) and writes progress and
 * the result back. Any external AI agent can take the same role — the protocol
 * is documented in AGENTS.md.
 *
 * Usage:
 *   node app/agent-worker.js            # watch tasks forever
 *   node app/agent-worker.js --once     # handle the queue once and exit
 *   node app/agent-worker.js --elevated # launched through UAC
 */

const path = require('path');

const tasks = require('./lib/tasks');
const { analyze } = require('./lib/agent-scan');
const { deletePaths } = require('./lib/delete');
const { movePaths } = require('./lib/move');
const { isAdmin, hostName } = require('./lib/win');

const APP_ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const once = args.includes('--once');
const elevated = args.includes('--elevated');

const IDLE_MESSAGE = 'Жду вашего выбора — выбери диск и нажми «Сканировать»';
const startedAt = new Date().toISOString();

let shuttingDown = false;
let busy = false;
let admin = false;
let current = null; // { id, type, percent, message }
let lastFinished = null;

function statusPayload(state, message) {
  return {
    protocol: 2,
    pid: process.pid,
    host: hostName(),
    elevated,
    admin,
    state,
    message,
    taskId: current ? current.id : (lastFinished ? lastFinished.id : null),
    taskType: current ? current.type : null,
    percent: current ? current.percent : null,
    lastFinished,
    startedAt,
    updatedAt: new Date().toISOString()
  };
}

let lastState = 'idle';
let lastMessage = IDLE_MESSAGE;

async function publish(state, message) {
  lastState = state;
  lastMessage = message;
  await tasks.writeStatus(statusPayload(state, message)).catch(() => {});
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' Б';
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let v = b;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2).replace('.', ',')} ${units[i]}`;
}

function permissionProblem(result) {
  const failed = result.failed || 0;
  if (!failed) return false;
  const texts = (result.results || []).map((r) => String(r.error || '')).join(' ').toLowerCase();
  return /access|denied|eperm|eacces|отказано|запрещ/.test(texts);
}

/* ------------------------------- scan --------------------------------- */

async function runScan(task) {
  const payload = task.payload || {};
  const drive = payload.drive || {};
  const root = payload.root || drive.root;
  if (!root) throw new Error('Не указан диск для сканирования');

  const signal = { cancelled: false };
  let lastWrite = 0;

  const cancelTimer = setInterval(async () => {
    const fresh = await tasks.getTask(task.id).catch(() => null);
    if (fresh && fresh.cancelRequested) signal.cancelled = true;
  }, 900);

  const onProgress = (percent, message) => {
    current.percent = percent;
    current.message = message;
    const now = Date.now();
    if (now - lastWrite < 500 && percent < 100) return;
    lastWrite = now;
    tasks.progressTask(task.id, percent, message).catch(() => {});
    publish('working', message).catch(() => {});
  };

  try {
    const analysis = await analyze(root, {
      drive,
      prompt: payload.prompt || '',
      maxDepth: payload.maxDepth || 6,
      signal,
      onProgress,
      shouldCancel: () => signal.cancelled
    });

    if (signal.cancelled) {
      const err = new Error('Задача отменена');
      err.code = 'CANCELLED';
      throw err;
    }

    const summary = `Готово: ${analysis.groups.length} разделов, ${analysis.totals.items} пунктов, ${fmtBytes(analysis.totals.candidateSize)}`;
    return { status: 'done', result: analysis, message: summary };
  } finally {
    clearInterval(cancelTimer);
  }
}

/* ------------------------------ execute ------------------------------- */

async function runExecute(task) {
  const payload = task.payload || {};
  const action = payload.action || 'delete';
  const items = Array.isArray(payload.items) ? payload.items : [];
  const paths = items.map((i) => String(i.path || '')).filter(Boolean);
  const driveRoot = payload.driveRoot || (payload.drive && payload.drive.root) || undefined;
  const prompt = String(payload.prompt || '').trim();

  if (!paths.length) throw new Error('Ничего не выбрано');

  // Any prompt means the agent must read it first. The built-in worker cannot
  // reason about free text, so it hands the task to an external AI agent
  // instead of deleting or moving blindly.
  const notes = items.map((i) => String(i.note || '').trim()).filter(Boolean);
  const instructions = [...notes, prompt].filter(Boolean);

  if (action === 'custom' || action === 'ai' || instructions.length) {
    const headline = instructions.join(' · ');
    return {
      status: 'needs_agent',
      result: {
        handedToAgent: true,
        priority: notes.length ? 'item-note' : 'global',
        prompt: instructions.join('\n'),
        items,
        message: instructions.length
          ? 'Задача с промптом передана внешнему ИИ-агенту'
          : 'Задача передана внешнему ИИ-агенту'
      },
      message: instructions.length
        ? 'Передаю задачу ИИ-агенту: ' + (headline.length > 160 ? headline.slice(0, 157) + '…' : headline)
        : 'Нужен ИИ-агент для этой задачи'
    };
  }

  if (action === 'move') {
    const target = String(payload.target || '').trim();
    if (!target) throw new Error('Не указана папка назначения');

    current.percent = 10;
    await tasks.progressTask(task.id, 10, `Переношу ${paths.length} поз. в ${target}`).catch(() => {});
    await publish('working', `Переношу в ${target}`);

    const result = await movePaths(paths, target, { driveRoot, appDir: APP_ROOT });
    const ok = !result.error && result.moved > 0;
    return {
      status: ok ? 'done' : 'failed',
      result,
      error: result.error || null,
      message: result.error
        ? 'Не удалось переместить: ' + result.error
        : `Перемещено ${result.moved} поз. (${fmtBytes(result.movedBytes)}) в ${result.target}`
    };
  }

  // Default action: delete (Recycle Bin unless the user chose permanent).
  const mode = payload.mode === 'permanent' ? 'permanent' : 'recycle';
  current.percent = 10;
  await tasks.progressTask(task.id, 10, `Удаляю ${paths.length} поз. (${mode === 'permanent' ? 'навсегда' : 'в корзину'})`).catch(() => {});
  await publish('working', `Удаляю ${paths.length} поз.`);

  const total = paths.length;
  let done = 0;
  const seen = new Set();

  const result = await deletePaths(paths, {
    mode,
    driveRoot,
    appDir: APP_ROOT,
    onProgress: (r) => {
      if (!seen.has(r.path)) {
        seen.add(r.path);
        done++;
      }
      current.percent = Math.min(95, 10 + Math.round((done / total) * 85));
      tasks.progressTask(task.id, current.percent, `Обработано: ${path.basename(r.path)}`).catch(() => {});
    }
  });

  const success = result.deleted > 0 || (result.requested > 0 && result.failed === 0 && result.blocked.length === 0);
  const error = success
    ? null
    : permissionProblem(result)
      ? 'Нужны права администратора'
      : result.blocked.length
        ? 'Все пути защищены'
        : 'Не удалось удалить';

  return {
    status: success ? 'done' : 'failed',
    result: {
      ...result,
      prompt,
      note: prompt ? 'Промпт пользователя: ' + prompt : ''
    },
    error,
    message: success
      ? `Удалено ${result.deleted} поз., освобождено ${fmtBytes(result.freedBytes)}`
      : `Удалено ${result.deleted}, ошибок ${result.failed}`
  };
}

/* ------------------------------ lifecycle ----------------------------- */

async function processTask(task) {
  busy = true;
  current = { id: task.id, type: task.type, percent: 0, message: 'Агент взял задачу' };

  await publish('working', task.type === 'scan' ? 'Сканирую диск…' : 'Выполняю задачу…');

  let out;
  try {
    if (task.type === 'scan') out = await runScan(task);
    else if (task.type === 'execute') out = await runExecute(task);
    else throw new Error('Неизвестный тип задачи: ' + task.type);
  } catch (err) {
    if (err.code === 'CANCELLED') {
      await tasks.finishTask(task.id, { status: 'cancelled', message: 'Задача отменена' }).catch(() => {});
      lastFinished = { id: task.id, status: 'cancelled', message: 'Задача отменена' };
      await publish('idle', IDLE_MESSAGE);
      busy = false;
      current = null;
      return;
    }
    await tasks.finishTask(task.id, { status: 'failed', error: err.message, message: 'Ошибка: ' + err.message }).catch(() => {});
    lastFinished = { id: task.id, status: 'failed', message: err.message };
    await publish('error', 'Ошибка агента: ' + err.message);
    busy = false;
    current = null;
    return;
  }

  current.percent = 100;
  const updated = await tasks.finishTask(task.id, out).catch(() => null);
  lastFinished = {
    id: task.id,
    status: out.status,
    message: out.message || '',
    at: new Date().toISOString()
  };

  if (out.status === 'needs_agent') {
    await publish('needs_agent', out.message || 'Нужен ИИ-агент');
  } else {
    await publish('done', out.message || 'Готово');
  }

  busy = false;
  current = null;

  setTimeout(() => {
    if (!busy && !shuttingDown) publish('idle', IDLE_MESSAGE).catch(() => {});
  }, 5000);

  return updated;
}

async function tick() {
  if (busy || shuttingDown) return;
  let task = null;
  try {
    task = await tasks.claimNext({ pid: process.pid, admin, host: hostName() });
  } catch {
    return;
  }
  if (!task) return;

  try {
    await processTask(task);
  } catch (err) {
    await tasks.finishTask(task.id, { status: 'failed', error: err.message }).catch(() => {});
    await publish('error', 'Ошибка агента: ' + err.message);
    busy = false;
    current = null;
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await publish('offline', 'Агент остановлен').catch(() => {});
  process.exit(0);
}

async function main() {
  admin = await isAdmin();
  await tasks.ensureDirs();
  await publish('idle', IDLE_MESSAGE);

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (once) {
    // Drain everything that is already queued, then exit.
    for (let i = 0; i < 20; i++) {
      const list = await tasks.listTasks(50);
      if (!list.some((t) => t.status === 'pending')) break;
      await tick();
    }
    await publish('idle', IDLE_MESSAGE);
    process.exit(0);
  }

  setInterval(() => {
    if (!shuttingDown && !busy) publish(lastState, lastMessage).catch(() => {});
  }, 3000).unref?.();

  setInterval(tick, 900);

  const label = admin ? 'с правами администратора' : 'с обычными правами';
  console.log(`[cleaner-ai] агент запущен (pid ${process.pid}, ${label})`);
  console.log(`[cleaner-ai] ${IDLE_MESSAGE}`);
}

main().catch((err) => {
  console.error('[cleaner-ai] fatal:', err);
  process.exit(1);
});
