#!/usr/bin/env node
'use strict';

/**
 * CleanerAI server.
 *
 * A thin local layer between the browser and the agent:
 *   - serves the UI from app/public,
 *   - exposes drives and Windows quick actions,
 *   - creates tasks for the agent (app/data/tasks) and reports their progress.
 *
 * The server itself never scans or deletes. It only queues work and validates
 * paths. The actual work is done by app/agent-worker.js (or any external AI
 * agent that follows AGENTS.md). Binds to 127.0.0.1 only.
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const { execFile, spawn } = require('child_process');

const { expandDir } = require('./lib/scanner');
const { listDrives, getDrive } = require('./lib/drives');
const { isAdmin, psQuote } = require('./lib/win');
const tasks = require('./lib/tasks');
const system = require('./lib/system');
const { protectionReason } = require('./lib/safety');

const APP_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SERVER_FILE = path.join(__dirname, 'server.js');
const WORKER_FILE = path.join(__dirname, 'agent-worker.js');
const VERSION = require('../package.json').version;

const argv = process.argv.slice(2);
function argValue(name) {
  const i = argv.indexOf(name);
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  const withEq = argv.find((a) => a.startsWith(name + '='));
  return withEq ? withEq.slice(name.length + 1) : null;
}

const PORT = Number(argValue('--port') || process.env.PORT || 7777);
const HOST = '127.0.0.1';
const ELEVATED_FLAG = argv.includes('--elevated');
const DEV_ROOT = process.env.CLEANER_DEV_ROOT || null;
const NO_ELEVATE =
  process.env.CLEANER_NO_ELEVATE === '1' || argv.includes('--no-elevate') || !!DEV_ROOT;

let actualPort = PORT;
let elevating = false;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendText(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------ open path ---------------------------- */

/**
 * Opens a path in the system file manager. Read-only: it never touches files,
 * so it deliberately skips the delete protection rules. The path only has to
 * exist and be absolute.
 */
async function openInFileManager(res, target) {
  if (!target || typeof target !== 'string') {
    return sendJson(res, 400, { ok: false, error: 'Нет пути' });
  }
  if (!path.isAbsolute(target)) {
    return sendJson(res, 400, { ok: false, error: 'Нужен абсолютный путь' });
  }
  let stats;
  try {
    stats = await fsp.stat(target);
  } catch {
    return sendJson(res, 404, { ok: false, error: 'Путь не найден' });
  }
  const isDir = stats.isDirectory();
  try {
    if (process.platform === 'win32') {
      const args = isDir ? [target] : ['/select,' + target];
      spawn('explorer.exe', args, { detached: true, stdio: 'ignore' }).unref();
    } else {
      const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(cmd, [isDir ? target : path.dirname(target)], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: 'Не удалось открыть: ' + err.message });
  }
  return sendJson(res, 200, {
    ok: true,
    message: isDir ? 'Открыл папку в проводнике' : 'Открыл папку с файлом',
    path: target
  });
}

/* ------------------------------ shutdown ----------------------------- */

/**
 * Stops the agent and closes tasks that would otherwise wait forever.
 * The HTTP server itself is closed after the response is flushed.
 */
async function shutdownApp() {
  // Stop the worker so it does not keep polling the task queue.
  try {
    const status = await tasks.readStatus();
    if (status && status.alive && status.pid) {
      try {
        process.kill(status.pid);
      } catch {
        if (process.platform === 'win32') {
          execFile('taskkill', ['/PID', String(status.pid), '/T', '/F'], { windowsHide: true }, () => {});
        }
      }
    }
  } catch {
    /* status may be unreadable, nothing to stop */
  }

  // Pending/running tasks have nobody to finish them now.
  try {
    const list = await tasks.listTasks(50);
    for (const t of list) {
      if (t.status === 'pending' || t.status === 'working') {
        await tasks.finishTask(t.id, { status: 'cancelled', message: 'Приложение остановлено' }).catch(() => {});
      }
    }
  } catch {
    /* best effort */
  }

  return { ok: true, message: 'Агент остановлен, сервер закрывается' };
}

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

/* ------------------------------ drives ------------------------------- */

async function devDrive() {
  const root = path.resolve(DEV_ROOT);
  let total = 0;
  let free = 0;
  try {
    const st = await fsp.statfs(root);
    total = st.blocks * st.bsize;
    free = st.bavail * st.bsize;
  } catch {
    /* keep zeroes */
  }
  return {
    letter: 'T',
    root,
    label: 'TEST',
    type: 'fixed',
    total,
    free,
    used: Math.max(0, total - free),
    percent: total ? Math.round(((total - free) / total) * 100) : 0
  };
}

async function resolveDrive(letter) {
  if (DEV_ROOT) return devDrive();
  return getDrive(letter);
}

/* ------------------------------ agent ------------------------------- */

async function startWorker(elevated) {
  if (elevated) {
    const ps =
      `Start-Process -FilePath ${psQuote(process.execPath)} ` +
      `-ArgumentList ${psQuote(`"${WORKER_FILE}" --elevated`)} ` +
      `-WorkingDirectory ${psQuote(APP_ROOT)} -Verb RunAs`;
    await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, (err) => resolve(err));
    });
    return { ok: true, elevated: true };
  }

  const child = spawn(process.execPath, [WORKER_FILE], {
    cwd: APP_ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
  return { ok: true, pid: child.pid };
}

async function ensureWorker() {
  if (elevating) return { started: false, pendingElevation: true };
  const status = await tasks.readStatus();
  const admin = await isAdmin();

  // An old worker may still run without administrator rights. If the server
  // has them and the worker is idle, replace it so deletions do not fail.
  if (status.alive && admin && !status.admin && status.state !== 'working' && status.pid) {
    try {
      process.kill(status.pid);
      await new Promise((r) => setTimeout(r, 350));
    } catch {
      /* the worker may already be gone */
    }
  } else if (status.alive) {
    return { started: false, status };
  }

  try {
    const started = await startWorker(false);
    return { started: true, status: started };
  } catch {
    return { started: false, status };
  }
}

/* ------------------------------ tasks ------------------------------- */

async function handleCreateTask(req, res) {
  const body = await readBody(req);
  const type = String(body.type || (body.payload && body.payload.type) || '').trim();
  const payload = body.payload || body;

  if (type === 'scan') {
    const letter = String(payload.drive && payload.drive.letter ? payload.drive.letter : payload.drive || '').replace(':', '');
    const drive = await resolveDrive(letter);
    if (!drive) return sendJson(res, 400, { ok: false, error: 'Диск не найден' });
    const root = DEV_ROOT ? path.resolve(DEV_ROOT) : drive.root;

    try {
      await fsp.access(root);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Нет доступа к диску' });
    }

    const task = await tasks.createTask('scan', {
      drive,
      root,
      prompt: String(payload.prompt || '').slice(0, 4000),
      maxDepth: clamp(payload.maxDepth, 3, 8, 6)
    });
    const worker = await ensureWorker();
    return sendJson(res, 201, {
      ok: true,
      task: { id: task.id, type: task.type, status: task.status, progress: task.progress },
      worker
    });
  }

  if (type !== 'execute') {
    return sendJson(res, 400, { ok: false, error: 'Неизвестный тип задачи' });
  }

  if (body.confirm !== 'DELETE') {
    return sendJson(res, 400, { ok: false, error: 'Нет подтверждения (confirm: DELETE)' });
  }

  const action = ['delete', 'move', 'custom'].includes(payload.action) ? payload.action : 'delete';
  const drive = payload.drive ? await resolveDrive(String(payload.drive.letter || payload.drive).replace(':', '')) : null;
  const driveRoot = payload.driveRoot || (drive && drive.root) || undefined;

  const incoming = Array.isArray(payload.items) ? payload.items : [];
  if (!incoming.length) return sendJson(res, 400, { ok: false, error: 'Ничего не выбрано' });

  const allowed = [];
  const blocked = [];
  for (const raw of incoming) {
    const p = String(raw.path || '');
    const reason = protectionReason(p, { driveRoot, appDir: APP_ROOT });
    if (reason) {
      blocked.push({ path: p, reason });
      continue;
    }
    allowed.push({
      path: p,
      name: String(raw.name || path.basename(p)).slice(0, 300),
      size: Number(raw.size) || 0,
      group: String(raw.group || '').slice(0, 80),
      note: String(raw.note || '').slice(0, 2000)
    });
  }

  if (!allowed.length) {
    return sendJson(res, 400, { ok: false, error: 'Все пути защищены', blocked });
  }

  const target = String(payload.target || '').slice(0, 1000);
  if (action === 'move' && !target) {
    return sendJson(res, 400, { ok: false, error: 'Не указана папка назначения' });
  }

  const task = await tasks.createTask('execute', {
    action,
    mode: payload.mode === 'permanent' ? 'permanent' : 'recycle',
    drive: drive || payload.drive || null,
    driveRoot,
    target,
    prompt: String(payload.prompt || '').slice(0, 6000),
    items: allowed,
    blocked
  });
  const worker = await ensureWorker();

  return sendJson(res, 201, {
    ok: true,
    task: { id: task.id, type: task.type, status: task.status, progress: task.progress },
    blocked,
    worker
  });
}

function publicTask(task) {
  if (!task) return null;
  return {
    id: task.id,
    type: task.type,
    status: task.status,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt,
    progress: task.progress,
    payload: task.payload,
    result: task.result,
    error: task.error,
    log: (task.log || []).slice(-40)
  };
}

async function handleTaskRoutes(req, res, url, pathname) {
  if (pathname === '/api/tasks' && req.method === 'POST') {
    return handleCreateTask(req, res);
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    const limit = clamp(url.searchParams.get('limit'), 1, 200, 30);
    const list = await tasks.listTasks(limit);
    return sendJson(res, 200, { ok: true, tasks: list.map((t) => ({ ...publicTask(t), result: undefined })) });
  }

  if (pathname === '/api/history' && req.method === 'GET') {
    const limit = clamp(url.searchParams.get('limit'), 1, 200, 20);
    const list = await tasks.listTasks(200);
    const finished = list
      .filter((t) => ['done', 'failed', 'needs_agent', 'cancelled'].includes(t.status))
      .slice(0, limit)
      .map(publicTask);
    return sendJson(res, 200, { ok: true, tasks: finished });
  }

  const match = pathname.match(/^\/api\/tasks\/([0-9a-zA-Z-]+)$/);
  if (match && req.method === 'GET') {
    const task = await tasks.getTask(match[1]);
    if (!task) return sendJson(res, 404, { ok: false, error: 'Задача не найдена' });
    return sendJson(res, 200, { ok: true, task: publicTask(task) });
  }

  const cancel = pathname.match(/^\/api\/tasks\/([0-9a-zA-Z-]+)\/cancel$/);
  if (cancel && req.method === 'POST') {
    const task = await tasks.cancelTask(cancel[1]);
    if (!task) return sendJson(res, 404, { ok: false, error: 'Задача не найдена' });
    return sendJson(res, 200, { ok: true, task: publicTask(task) });
  }

  const result = pathname.match(/^\/api\/tasks\/([0-9a-zA-Z-]+)\/result$/);
  if (result && req.method === 'POST') {
    // Used by external AI agents to close a task they handled themselves.
    const body = await readBody(req);
    if (!['done', 'failed', 'needs_agent'].includes(body.status)) {
      return sendJson(res, 400, { ok: false, error: 'Некорректный статус' });
    }
    const updated = await tasks.finishTask(result[1], {
      status: body.status,
      result: body.result || null,
      error: body.error || null,
      message: body.message || ''
    });
    if (!updated) return sendJson(res, 404, { ok: false, error: 'Задача не найдена' });
    return sendJson(res, 200, { ok: true, task: publicTask(updated) });
  }

  return false;
}

/* ---------------------------- elevation ----------------------------- */

function findFreePort(start) {
  return new Promise((resolve) => {
    let port = start;
    const attempt = () => {
      const srv = net.createServer();
      srv.once('error', () => {
        port++;
        if (port > start + 20) resolve(null);
        else attempt();
      });
      srv.once('listening', () => {
        srv.close(() => resolve(port));
      });
      srv.listen(port, HOST);
    };
    attempt();
  });
}

function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/api/status', timeout: 700 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function spawnElevated(extraArgs) {
  const port = await findFreePort(actualPort + 1);
  if (!port) return null;
  const argLine = [`"${SERVER_FILE}"`, '--port', String(port), '--elevated', ...extraArgs].join(' ');
  const ps =
    `Start-Process -FilePath ${psQuote(process.execPath)} ` +
    `-ArgumentList ${psQuote(argLine)} ` +
    `-WorkingDirectory ${psQuote(APP_ROOT)} -Verb RunAs`;
  await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, () => resolve());
  });
  return port;
}

async function elevateServer(res) {
  if (await isAdmin()) return sendJson(res, 200, { ok: true, already: true });
  const port = await spawnElevated(['--open']);
  if (!port) return sendJson(res, 500, { ok: false, error: 'Нет свободного порта' });

  for (let i = 0; i < 40; i++) {
    if (await probe(port)) {
      sendJson(res, 200, { ok: true, port });
      setTimeout(() => process.exit(0), 900);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  sendJson(res, 200, { ok: false, error: 'UAC отменён или окно закрыто' });
}

async function autoElevateIfNeeded() {
  if (NO_ELEVATE || ELEVATED_FLAG || process.platform !== 'win32') return false;
  if (await isAdmin()) return false;

  console.log('[cleaner-ai] запускаю второй экземпляр с правами администратора (UAC)…');
  const port = await spawnElevated(['--open']);
  if (!port) return false;

  for (let i = 0; i < 30; i++) {
    if (await probe(port)) {
      console.log(`[cleaner-ai] администратор: http://${HOST}:${port}`);
      setTimeout(() => process.exit(0), 700);
      return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  console.log('[cleaner-ai] UAC не подтверждён — продолжаю с обычными правами');
  return false;
}

/* ------------------------------ routing ----------------------------- */

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${HOST}:${actualPort}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname === '/api/status') {
      const [drives, admin, agent] = await Promise.all([
        DEV_ROOT ? devDrive().then((d) => [d]) : listDrives(url.searchParams.has('refresh')),
        isAdmin(),
        tasks.readStatus()
      ]);
      return sendJson(res, 200, {
        app: 'cleaner-ai',
        version: VERSION,
        platform: process.platform,
        admin,
        elevatedInstance: ELEVATED_FLAG,
        autoElevate: !NO_ELEVATE,
        port: actualPort,
        drives,
        agent,
        elevating,
        devMode: !!DEV_ROOT,
        actions: system.listActions()
      });
    }

    if (pathname.startsWith('/api/tasks') || pathname === '/api/history') {
      const handled = await handleTaskRoutes(req, res, url, pathname);
      if (handled !== false) return;
    }

    if (pathname === '/api/agent/status') {
      return sendJson(res, 200, await tasks.readStatus());
    }

    if (pathname === '/api/agent/start' && req.method === 'POST') {
      const body = await readBody(req);
      const status = await tasks.readStatus();
      if (status.alive && !body.elevated) {
        return sendJson(res, 200, { ok: true, already: true, status });
      }
      const started = await startWorker(!!body.elevated);
      return sendJson(res, 200, { ok: true, ...started });
    }

    if (pathname === '/api/expand' && req.method === 'GET') {
      const p = url.searchParams.get('path');
      const drive = await resolveDrive(url.searchParams.get('drive'));
      const driveRoot = DEV_ROOT || (drive && drive.root);
      if (!p) return sendJson(res, 400, { ok: false, error: 'Нет пути' });
      const reason = protectionReason(p, { driveRoot, appDir: APP_ROOT });
      if (reason) return sendJson(res, 400, { ok: false, error: reason });
      const children = await expandDir(p, {});
      return sendJson(res, 200, {
        ok: true,
        children: children.map((c) => ({
          name: c.name,
          path: c.path,
          kind: c.kind,
          size: c.size,
          files: c.files,
          children: (c.children || []).map((x) => ({
            name: x.name,
            path: x.path,
            kind: x.kind,
            size: x.size
          }))
        }))
      });
    }

    if (pathname === '/api/open' && req.method === 'POST') {
      const body = await readBody(req);
      return openInFileManager(res, body.path);
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      const result = await shutdownApp();
      sendJson(res, 200, result);
      setTimeout(() => {
        try {
          server.close();
        } catch {
          /* already closing */
        }
        process.exit(0);
      }, 300);
      return;
    }

    if (pathname.startsWith('/api/system/') && req.method === 'POST') {
      const id = pathname.slice('/api/system/'.length);
      const body = await readBody(req);
      const result = await system.runAction(id, { drive: body.drive });
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === '/api/elevate' && req.method === 'POST') {
      return elevateServer(res);
    }

    // ---------------- static ---------------------------------------------
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'Method not allowed');
    }

    let file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, file);
    if (!resolved.startsWith(path.resolve(PUBLIC_DIR))) {
      return sendText(res, 403, 'Forbidden');
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return sendText(res, 404, 'Not found');
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(resolved).pipe(res);
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
    else res.end();
  }
}

const server = http.createServer(handleRequest);

function listen(attempt = 0) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 10) {
      actualPort = PORT + attempt + 1;
      setTimeout(() => listen(attempt + 1), 600);
    } else {
      console.error('[cleaner-ai] не удалось запустить сервер:', err.message);
      process.exit(1);
    }
  });
  server.listen(actualPort, HOST, async () => {
    const admin = await isAdmin();
    console.log(`[cleaner-ai] v${VERSION} → http://${HOST}:${actualPort}`);
    console.log(`[cleaner-ai] права: ${admin ? 'администратор' : 'обычные'}${ELEVATED_FLAG ? ' (elevated)' : ''}`);

    if (argv.includes('--open')) {
      execFile('cmd', ['/c', 'start', '', `http://${HOST}:${actualPort}`], { windowsHide: true }, () => {});
    }

    // Default: start with administrator rights. UAC is requested once; if it
    // is declined, the app continues normally. The elevated instance starts
    // its own agent, so the worker is not launched before this decision.
    const needsElevation = !NO_ELEVATE && !ELEVATED_FLAG && process.platform === 'win32' && !admin;
    if (needsElevation) {
      elevating = true;
      const elevatedOk = await autoElevateIfNeeded().catch(() => false);
      elevating = false;
      if (!elevatedOk) ensureWorker().catch(() => {});
    } else {
      ensureWorker().catch(() => {});
    }
  });
}

listen();

// Closing the console window / Ctrl+C should not leave a detached agent
// polling an empty queue.
let shuttingDown = false;
async function stopFromSignal() {
  if (shuttingDown) return;
  shuttingDown = true;
  await shutdownApp().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', stopFromSignal);
process.on('SIGTERM', stopFromSignal);
