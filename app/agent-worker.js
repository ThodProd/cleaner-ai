#!/usr/bin/env node
'use strict';

/**
 * Agent worker: the process that actually deletes things.
 *
 * It watches the request queue produced by the web UI, deletes the selected
 * paths (Recycle Bin by default), and writes the result back. The UI polls
 * the same files, so any agent can play this role — see AGENTS.md.
 *
 * Usage:
 *   node app/agent-worker.js            # watch forever
 *   node app/agent-worker.js --once     # process pending requests and exit
 *   node app/agent-worker.js --elevated # marker used by "run as admin"
 */

const path = require('path');
const queue = require('./lib/agent-queue');
const { deletePaths } = require('./lib/delete');
const { isAdmin, hostName } = require('./lib/win');

const APP_ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const once = args.includes('--once');
const elevated = args.includes('--elevated');

const IDLE_MESSAGE = 'Жду вашего выбора для удаления';

let shuttingDown = false;
let busy = false;
let admin = false;
let lastResult = null;
let lastRequestId = null;
let currentState = { state: 'idle', message: 'Жду вашего выбора для удаления' };

function statusPayload(state, message) {
  return {
    protocol: 1,
    pid: process.pid,
    host: hostName(),
    elevated,
    admin,
    state,
    message,
    lastRequestId,
    lastResult,
    startedAt: startedAt,
    updatedAt: new Date().toISOString()
  };
}

const startedAt = new Date().toISOString();

async function publish(state, message) {
  currentState = { state, message };
  await queue.writeStatus(statusPayload(state, message)).catch(() => {});
}

function permissionProblem(result) {
  if (!result || result.failed === 0) return false;
  if (result.deleted > 0) return false;
  const texts = result.results.map((r) => String(r.error || '').toLowerCase()).join(' ');
  return /access|denied|eperm|eacces|отказано|запрещ/.test(texts) || !admin;
}

async function processRequest(req) {
  busy = true;
  lastRequestId = req.id;

  // Requests with per-item instructions are not deleted blindly.
  // They are handed over to an intelligent agent (see AGENTS.md).
  const hasNotes = (req.items || []).some((i) => i.note && i.note.trim()) || !!(req.note && req.note.trim());
  if (hasNotes) {
    await publish('needs_agent', `Заявка ${req.id}: есть уточнения — нужен ИИ-агент`);
    await queue.finishRequest(req.id, {
      status: 'needs_agent',
      error: 'Есть уточнения к элементам — автоматическое удаление остановлено',
      result: null
    });
    busy = false;
    setTimeout(() => {
      if (!busy && !shuttingDown) publish('idle', IDLE_MESSAGE);
    }, 8000);
    return { needsAgent: true };
  }

  await publish('working', `Выполняю заявку ${req.id}: ${req.totalCount} поз., ${req.totalSize} Б`);

  const result = await deletePaths(
    req.items.map((i) => i.path),
    {
      mode: req.mode,
      driveRoot: req.driveRoot || undefined,
      appDir: APP_ROOT
    }
  );

  lastResult = {
    id: req.id,
    deleted: result.deleted,
    failed: result.failed,
    freedBytes: result.freedBytes,
    blocked: result.blocked
  };

  const blockedCount = result.blocked.length;
  const success = result.deleted > 0 || (result.requested > 0 && result.failed === 0 && blockedCount === 0);

  await queue.finishRequest(req.id, {
    status: success ? 'done' : 'failed',
    result: {
      deleted: result.deleted,
      failed: result.failed,
      freedBytes: result.freedBytes,
      blocked: result.blocked,
      nestedSkipped: result.nestedSkipped,
      mode: result.mode,
      items: result.results
    },
    error: success ? null : permissionProblem(result) ? 'Нужны права администратора' : 'Не удалось удалить'
  });

  if (success) {
    const mb = (result.freedBytes / (1024 * 1024)).toFixed(1).replace('.', ',');
    await publish('done', `Готово: удалено ${result.deleted}, освобождено ${mb} МБ`);
  } else if (permissionProblem(result)) {
    await publish('error', 'Нужны права администратора — перезапусти агента от имени администратора');
  } else {
    await publish('error', `Заявка ${req.id}: удалено ${result.deleted}, ошибок ${result.failed}`);
  }

  busy = false;

  // Return to idle after showing the result for a moment.
  setTimeout(() => {
    if (!busy && !shuttingDown) publish('idle', IDLE_MESSAGE);
  }, 6000);

  return result;
}

async function tick() {
  if (busy || shuttingDown) return;
  let req = null;
  try {
    req = await queue.claimNext({ pid: process.pid, admin, host: hostName() });
  } catch {
    return;
  }
  if (!req) return;
  try {
    await processRequest(req);
  } catch (err) {
    await queue
      .finishRequest(req.id, { status: 'failed', error: err.message, result: null })
      .catch(() => {});
    await publish('error', 'Ошибка агента: ' + err.message);
    busy = false;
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
  await queue.ensureDirs();
  await publish('idle', IDLE_MESSAGE);

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (once) {
    await tick();
    const pending = await queue.listRequests(10);
    if (!pending.some((r) => r.status === 'pending')) {
      await publish('idle', IDLE_MESSAGE);
      process.exit(0);
    }
    // Continue the loop below if more work appeared.
  }

  setInterval(() => {
    if (!shuttingDown && !busy) publish(currentState.state, currentState.message).catch(() => {});
  }, 3000).unref?.();

  setInterval(tick, 1200);

  const label = admin ? 'с правами администратора' : 'с обычными правами';
  console.log(`[cleaner-ai] агент запущен (pid ${process.pid}, ${label})`);
  console.log(`[cleaner-ai] ${IDLE_MESSAGE}`);
}

main().catch((err) => {
  console.error('[cleaner-ai] fatal:', err);
  process.exit(1);
});
